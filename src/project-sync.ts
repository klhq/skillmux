import { existsSync, realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import { expandHome } from "./config";
import { ensurePinIgnored, type PinIgnoreStatus } from "./git-exclude";
import { loadManifest, resolveManifestPath, resolveSyncSurfaces, type LoadedManifest } from "./manifest";
import { checkoutRemotes, gitCommonDir, isGitCheckout } from "./project-remotes";
import { syncProjectTargets, type ProjectGroupInput } from "./sync";
import type { Config } from "./types";

export interface ProjectDirSyncEntry {
  /** The agent directory these pins mirror, such as ~/.claude/skills. */
  dir: string;
  agents: string[];
  groups: string[];
  pin_dir: string;
  git_ignore: PinIgnoreStatus;
  added: string[];
  removed: string[];
  skipped: string[];
}

export type ProjectDirSyncResult =
  | { status: "not_git"; path: string }
  | { status: "no_manifest"; path: string }
  | { status: "no_match"; path: string }
  | { status: "synced"; path: string; groups: string[]; pins: ProjectDirSyncEntry[] };

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The groups that own one checkout. A group owns it when one of the checkout's remotes is among
 * the group's remotes, or when one of the group's paths is this checkout or another worktree of
 * the same repository. Nothing below project_roots is searched, so the checkout may live anywhere.
 */
export function matchProjectGroups(manifest: LoadedManifest, checkout: string): string[] {
  const remotes = new Set(checkoutRemotes(checkout));
  const self = canonical(checkout);
  const commonDir = gitCommonDir(checkout);
  const sharedRepo = commonDir === null ? null : canonical(commonDir);
  return Object.entries(manifest.locations)
    .filter(([, location]) => {
      if (Object.keys(location.remotes).some((remote) => remotes.has(remote))) return true;
      return location.paths.some((path) => {
        if (!existsSync(path)) return false;
        if (canonical(path) === self) return true;
        const other = gitCommonDir(path);
        return sharedRepo !== null && other !== null && canonical(other) === sharedRepo;
      });
    })
    .map(([name]) => name);
}

/**
 * Places the project pins of one checkout, as `sync` would, without pulling the vault, touching
 * core skills or searching project_roots. It is meant for a checkout that appeared after the last
 * sync, such as a fresh worktree. The caller names the directory, so a missing pin directory is
 * created without the approval `sync` asks for: the vault decides only which skills land there.
 */
export async function syncProjectDirectory(
  path: string,
  options: { config: Config; dryRun?: boolean },
): Promise<ProjectDirSyncResult> {
  const { config, dryRun = false } = options;
  if (!isGitCheckout(path)) return { status: "not_git", path };

  const vaultPath = expandHome(config.vault_path);
  const manifestPath = resolveManifestPath(vaultPath);
  if (!manifestPath) return { status: "no_manifest", path };
  // No roots: remotes are matched against this checkout alone, below.
  const manifest = loadManifest(await Bun.file(manifestPath).text(), { projectRoots: [] });

  const groups = matchProjectGroups(manifest, path);
  if (groups.length === 0) return { status: "no_match", path };

  // Every matched group now points at this checkout only, so the sync below writes nowhere else.
  const narrowed = {
    ...manifest,
    project: Object.fromEntries(groups.map((name) => [name, { ...manifest.project![name]!, paths: [path] }])),
  } as LoadedManifest;
  const localVaultPaths = config.local_vault_paths.map(expandHome);

  const pins: ProjectDirSyncEntry[] = [];
  for (const surface of resolveSyncSurfaces(narrowed, config.agents)) {
    const names = Object.keys(surface.projectGroups);
    if (names.length === 0) continue;
    const projectGroups: Record<string, ProjectGroupInput> = Object.fromEntries(
      names.map((name) => [name, { paths: [path], skills: surface.projectGroups[name]!.skills }]),
    );
    const results = syncProjectTargets(
      { vaultPath, targetDir: surface.dir, targetName: surface.id, projectGroups, localVaultPaths },
      { dryRun },
    );
    for (const result of results) {
      pins.push({
        dir: surface.dir,
        agents: surface.agents,
        groups: result.groups,
        pin_dir: result.pinDir,
        git_ignore: ensurePinIgnored(path, relative(path, result.pinDir), { dryRun }),
        added: result.added,
        removed: result.removed,
        skipped: result.skipped,
      });
    }
  }
  return { status: "synced", path, groups, pins };
}
