import { unknownOptionError } from "../arg-errors";
import { existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expandHome, homeDirectory, loadConfig } from "../config";
import {
  everyProjectPathMissing,
  loadManifest,
  NO_PROJECT_PATHS_MESSAGE,
  NO_PROJECT_ROOTS_MESSAGE,
  remotesWithoutRoots,
  summarizeProjectPaths,
  resolveManifestPath,
  resolveSyncSurfaces,
  validateManifest,
  type LoadedManifest,
} from "../manifest";
import { ensurePinIgnored, type PinIgnoreStatus } from "../git-exclude";
import { bold, cyan, dim, dryRunTag, emitSuccess, green, isInteractive, red, warn, yellow } from "../output";
import { retiredSurfaces } from "../init-agents";
import {
  installPostMergeHook,
  resolveProjectPinDir,
  readSkillmuxMarker,
  restoreMonolith as restoreMonolithTarget,
  retireTarget,
  syncProjectTargets,
  syncTarget,
  type ProjectGroupInput,
} from "../sync";
import type { Config } from "../types";
import { refreshVault } from "../vault-update";
import { confirmAction } from "./shared";

function parseSyncArgs(args: string[]): {
  dryRun: boolean;
  restoreMonolith: boolean;
  installHook: boolean;
  noPull: boolean;
  yes: boolean;
  isJson: boolean;
  verbose: boolean;
} {
  let dryRun = false;
  let restoreMonolith = false;
  let installHook = false;
  let noPull = false;
  let yes = false;
  let isJson = false;
  let verbose = false;
  for (const arg of args) {
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--restore-monolith") restoreMonolith = true;
    else if (arg === "--install-hook") installHook = true;
    else if (arg === "--no-pull") noPull = true;
    else if (arg === "--yes") yes = true;
    else if (arg === "--json") isJson = true;
    else if (arg === "--verbose") verbose = true;
    else throw unknownOptionError("sync", arg);
  }
  return { dryRun, restoreMonolith, installHook, noPull, yes, isJson, verbose };
}

/**
 * A project pin directory that doesn't exist yet is about to be created by
 * `sync`. Its location comes from `[project.*].paths`, which is vault content:
 * readable and writable by whatever populated the vault (a shared git-backed
 * vault pulled in, or a hand-edit), and `sync` can run unattended via the
 * `--install-hook` post-merge hook. Without this gate, a tampered manifest
 * naming a new project path gets directories silently created there on the
 * next pull. Agent directories need no such gate: they are derived from
 * `agents` in this machine's own config.toml, which the vault cannot touch.
 */
async function confirmProjectDir(
  label: string,
  dir: string,
  kind: "create" | "adopt",
  yes: boolean,
  interactive: boolean,
  log: (line: string) => void,
): Promise<boolean> {
  if (yes) return true;
  if (!interactive) {
    if (kind === "adopt") {
      log(
        `${label}: skipped — ${dir} already exists and is not owned by skillmux; adopting it requires approval. Re-run "skillmux sync --yes", or run "skillmux sync" interactively, once you've confirmed this project path is expected.`,
      );
    } else {
      log(
        `${label}: skipped — ${dir} does not exist yet; creating it requires approval. Re-run "skillmux sync --yes", or run "skillmux sync" interactively, once you've confirmed this project path is expected.`,
      );
    }
    return false;
  }
  return kind === "adopt"
    ? confirmAction(`${label}: adopt existing project skill directory ${dir}? (existing entries stay unmanaged)`)
    : confirmAction(`${label}: create new project skill directory ${dir}?`);
}

interface SyncDirSummary {
  dir: string;
  agents: string[];
  status: "synced" | "restored" | "not_owned";
  added?: string[];
  removed?: string[];
  skipped?: string[];
  renamed_from?: string;
  adopted?: boolean;
  projects?: {
    /** The first group feeding the directory. Kept for consumers that predate multi-group paths. */
    group: string;
    /** Every group feeding the directory; a path may belong to several. */
    groups: string[];
    /** For each skill the directory holds, the groups that pin it. */
    sources?: Record<string, string[]>;
    pin_dir: string;
    status: "synced" | "skipped_not_approved";
    adopted?: boolean;
    /** Whether git ignores the pin directory; absent when the group was not approved. */
    git_ignore?: PinIgnoreStatus;
    added: string[];
    removed: string[];
    skipped: string[];
    /** Copies replaced with the vault's current version. */
    updated: string[];
    /** Copies edited in place, left as they are. */
    modified: string[];
  }[];
}

export interface ExecuteSyncOptions {
  dryRun?: boolean;
  restoreMonolith?: boolean;
  /** Approves creating project pin directories this machine has not synced before. */
  yes?: boolean;
  /**
   * Whether an unapproved new project directory may be asked about. Defaults to a terminal check;
   * a --json caller passes false, since a prompt would land in its JSON output.
   */
  interactive?: boolean;
  /** Where per-directory progress lines go. Omit to run silently, as a --json caller must. */
  log?: (line: string) => void;
  warn?: (line: string) => void;
  /** An already-loaded config, so a caller that needed one does not pay for a second read. */
  config?: Config;
  /** Lists unchanged directories too, and which groups pin each skill. */
  verbose?: boolean;
  /** A dry run's copy of the remote vault, to read the manifest and skills from. */
  contentPath?: string;
}

export interface ExecuteSyncResult {
  manifestFound: boolean;
  notes: string[];
  dirs: SyncDirSummary[];
  /** Directories an older skillmux wrote that this one emptied, such as ~/.codex/skills. */
  retired: RetiredDirSummary[];
}

interface RetiredDirSummary {
  dir: string;
  removed: string[];
  removed_dir: boolean;
}

/**
 * The pin directories an older skillmux wrote in each project checkout, under a surface this
 * one retired (<checkout>/.codex/skills once Codex moved to .agents/skills). A checkout with
 * one of ours already agreed to pins, so its new pin directory needs no second approval.
 */
function retiredPinDirs(manifest: LoadedManifest, retired: { path: string }[], vaultPath: string): Map<string, string[]> {
  const byCheckout = new Map<string, string[]>();
  for (const group of Object.values(manifest.project ?? {})) {
    for (const path of group.paths) {
      if (byCheckout.has(path) || !existsSync(path)) continue;
      const dirs = retired.flatMap(({ path: surfaceDir }) => {
        let pinDir: string;
        try {
          pinDir = resolveProjectPinDir(surfaceDir, path);
        } catch {
          return []; // a surface outside home, such as a custom CODEX_HOME, has no pin directory
        }
        const marker = existsSync(pinDir) ? readSkillmuxMarker(pinDir) : null;
        return marker?.role === "target" && marker.vault_path === vaultPath ? [pinDir] : [];
      });
      if (dirs.length > 0) byCheckout.set(path, dirs);
    }
  }
  return byCheckout;
}

/**
 * The sync a pin or unpin runs after writing the manifest. It is a full sync, as `skillmux sync`
 * would run. The pin's --yes is not forwarded: it approves the pin, not creating a project directory
 * this machine has never synced. The manifest is already written when this runs, so a failure says
 * so, or a retry would only meet "already pinned".
 */
export async function syncAfterPin(options: { config: Config; isJson: boolean }): Promise<ExecuteSyncResult> {
  try {
    return await executeSync({
      config: options.config,
      interactive: !options.isJson && isInteractive(),
      log: options.isJson ? undefined : (line: string) => console.log(line),
      warn: options.isJson ? undefined : (line: string) => warn(line),
    });
  } catch (error) {
    throw new Error(
      `the manifest was saved, but sync failed; fix the reported issue and run "skillmux sync": ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/** Pin directories of a group that the sync skipped for want of approval. */
export function unapprovedPinDirs(result: ExecuteSyncResult, group: string): string[] {
  return result.dirs.flatMap((dir) =>
    (dir.projects ?? [])
      .filter((project) => project.status === "skipped_not_approved" && project.groups.includes(group))
      .map((project) => project.pin_dir),
  );
}

export const NO_AGENTS_NOTE =
  'no agents configured in config.toml, so there is nothing to sync (set agents = [...] or run "skillmux agent add <agent> --yes")';

/** "+added -removed", then "~updated" when a copy was replaced. */
export function pinCounts(result: { added: string[]; removed: string[]; updated?: string[] }): string {
  const updated = result.updated?.length ? ` ~${result.updated.length}` : "";
  return `+${result.added.length} -${result.removed.length}${updated}`;
}

export function modifiedPinsWarning(pinDir: string, names: string[]): string {
  return `${pinDir}: left ${names.join(", ")} as is, edited since skillmux copied it; delete it to get the vault's version back`;
}

function tildify(path: string): string {
  const home = homeDirectory();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

interface DirChanges {
  added: string[];
  removed: string[];
  updated?: string[];
  /** Set for a directory several groups feed, to say which of them asked for each skill. */
  sources?: Record<string, string[]>;
}

/** Prints each directory that changes, and counts the ones that don't for a closing line. */
function changeReport(log: (line: string) => void, { dryRun, verbose }: { dryRun: boolean; verbose: boolean }) {
  const totals = { changed: 0, unchanged: 0, added: 0, removed: 0, updated: 0 };

  return {
    directory(dir: string, detail: string, changes: DirChanges, removedDir = false): void {
      const { added, removed, updated = [], sources } = changes;
      const changed = added.length + removed.length + updated.length > 0 || removedDir;
      totals[changed ? "changed" : "unchanged"] += 1;
      totals.added += added.length;
      totals.removed += removed.length;
      totals.updated += updated.length;
      if (!changed && !verbose) return;

      log(`${bold(tildify(dir))} ${dim(`(${detail})`)}`);
      const entry = (mark: string, name: string) => {
        const groups = sources?.[name];
        log(`  ${mark} ${name}${groups ? ` ${dim(`(${groups.join(", ")})`)}` : ""}`);
      };
      for (const name of added) entry(green("+"), name);
      for (const name of removed) entry(red("-"), name);
      for (const name of updated) entry(yellow("~"), name);
      if (verbose) {
        // The skills a sync leaves in place are only worth listing for their groups.
        const touched = new Set([...added, ...updated]);
        for (const name of Object.keys(sources ?? {})) if (!touched.has(name)) entry(" ", name);
      }
      if (!changed) log(`  ${dim("unchanged")}`);
      if (removedDir) log(`  ${dim("directory removed")}`);
    },

    summary(): void {
      const { changed, unchanged, added, removed, updated } = totals;
      if (changed + unchanged === 0) return;
      const directories = (count: number) => (count === 1 ? "directory" : "directories");
      const line = changed === 0
        ? `${unchanged} ${directories(unchanged)} unchanged`
        : `${changed} ${directories(changed)} ${dryRun ? "would change" : "changed"} (${green(`+${added}`)} ${red(`-${removed}`)} ${yellow(`~${updated}`)}), ${unchanged} unchanged`;
      if (changed > 0) log("");
      log(dryRun ? `${line} ${dryRunTag()}` : line);
    },
  };
}

function label(dir: string, agents: readonly string[]): string {
  return `${dir} (${agents.join(", ")})`;
}

/**
 * Performs the sync and returns what it did, leaving every rendering decision to the
 * caller. `skillmux sync` is one caller. `skillmux core pin` is the other: it needs the
 * summaries as data so it can fold them into its own `--json` envelope instead of
 * emitting a second document.
 */
export async function executeSync(options: ExecuteSyncOptions = {}): Promise<ExecuteSyncResult> {
  const { dryRun = false, restoreMonolith = false, yes = false, verbose = false } = options;
  const interactive = options.interactive ?? isInteractive();
  const log = options.log ?? (() => {});
  const warnLine = options.warn ?? (() => {});
  const config = options.config ?? (await loadConfig());
  const vaultPath = expandHome(config.vault_path);

  const contentPath = options.contentPath ?? vaultPath;

  const manifestPath = resolveManifestPath(contentPath);
  if (!manifestPath) return { manifestFound: false, notes: [], dirs: [], retired: [] };

  const manifest = loadManifest(await Bun.file(manifestPath).text(), { projectRoots: config.project_roots ?? [] });
  const localVaultPaths = config.local_vault_paths.map(expandHome);
  const { notes } = validateManifest(manifest, contentPath, localVaultPaths);
  if (config.agents.length === 0) notes.push(NO_AGENTS_NOTE);
  for (const note of notes) log(`${cyan("note:")} ${note}`);
  const surfaces = resolveSyncSurfaces(manifest, config.agents);
  const plannedDirs = new Set(surfaces.map((surface) => surface.dir));
  const retired = config.agents.length === 0
    ? []
    : retiredSurfaces().filter((surface) => !plannedDirs.has(surface.path));
  const retiredPins = retiredPinDirs(manifest, retired, vaultPath);
  // Remotes this machine syncs can match nothing without a root to search. Groups for agents this
  // machine does not run are none of its business.
  if (remotesWithoutRoots(manifest, surfaces.flatMap((surface) => Object.keys(surface.projectGroups)))) {
    warnLine(NO_PROJECT_ROOTS_MESSAGE);
  } else if (everyProjectPathMissing(summarizeProjectPaths(manifest))) {
    // Sync would otherwise finish "successfully" having touched no project at all.
    warnLine(NO_PROJECT_PATHS_MESSAGE);
  }

  const report = changeReport(log, { dryRun, verbose });
  const summaries: SyncDirSummary[] = [];
  for (const surface of surfaces) {
    const name = label(surface.dir, surface.agents);

    if (restoreMonolith) {
      const result = restoreMonolithTarget(surface.dir, vaultPath, { dryRun });
      const restored = dryRun ? `would restore to a vault symlink ${dryRunTag()}` : "restored to a vault symlink";
      log(result.restored ? `${name}: ${restored}` : `${name}: not owned by skillmux, left untouched`);
      summaries.push({ dir: surface.dir, agents: surface.agents, status: result.restored ? "restored" : "not_owned" });
      continue;
    }

    const suffix = dryRun ? ` ${dryRunTag()}` : "";
    const result = syncTarget(
      {
        vaultPath,
        contentPath,
        targetDir: surface.dir,
        targetName: surface.id,
        coreSkillIds: manifest.core.skills,
        localVaultPaths,
      },
      { dryRun, adoptUnmarked: true },
    );
    if (result.adopted) {
      log(`${name}: adopted existing directory; entries already there stay unmanaged${suffix}`);
    }
    if (result.renamedFrom !== undefined) {
      log(`${name}: adopted marker from legacy target "${result.renamedFrom}"${suffix}`);
    }
    report.directory(surface.dir, surface.agents.join(", "), result);
    if (result.skipped.length > 0) {
      warnLine(`refused to sync ${result.skipped.join(", ")} — skill directory contains a symlink`);
    }
    const summary: SyncDirSummary = {
      dir: surface.dir,
      agents: surface.agents,
      status: "synced",
      added: result.added,
      removed: result.removed,
      skipped: result.skipped,
      ...(result.renamedFrom === undefined ? {} : { renamed_from: result.renamedFrom }),
      ...(result.adopted ? { adopted: true } : {}),
    };

    const groupNames = Object.keys(surface.projectGroups);
    if (groupNames.length > 0) {
      const projectGroups: Record<string, ProjectGroupInput> = {};
      const unapproved: { groups: string[]; pinDir: string }[] = [];
      // A path in several groups is one directory, so ask about it once, naming every group.
      const dirGroups = new Map<string, string[]>();
      const migrating = new Set<string>();
      for (const groupName of groupNames) {
        for (const path of surface.projectGroups[groupName]!.paths) {
          // Mirror syncProjectTargets' own `if (!existsSync(path)) continue` so we
          // never prompt for a project path it would silently skip anyway.
          if (!existsSync(path)) continue;
          const pinDir = resolveProjectPinDir(surface.dir, path);
          if (retiredPins.has(path)) migrating.add(pinDir);
          const groups = dirGroups.get(pinDir) ?? [];
          if (!groups.includes(groupName)) groups.push(groupName);
          dirGroups.set(pinDir, groups);
        }
      }
      const approvedDirs = new Set<string>();
      for (const [pinDir, groups] of dirGroups) {
        const stat = lstatSync(pinDir, { throwIfNoEntry: false });
        const owned = Boolean(stat?.isDirectory() && readSkillmuxMarker(pinDir) !== null);
        // Only real directories can be adopted and only absent paths are created; anything else
        // (such as a regular file or symlink) goes straight to syncTarget so it fails loudly.
        if (dryRun || owned || migrating.has(pinDir) || (stat !== undefined && !stat.isDirectory())) {
          approvedDirs.add(pinDir);
          continue;
        }
        const approved = await confirmProjectDir(
          `${groups.join(", ")} -> ${pinDir}`,
          pinDir,
          stat ? "adopt" : "create",
          yes,
          interactive,
          log,
        );
        if (approved) approvedDirs.add(pinDir);
        else unapproved.push({ groups, pinDir });
      }
      for (const groupName of groupNames) {
        const group = surface.projectGroups[groupName]!;
        projectGroups[groupName] = {
          paths: group.paths.filter((path) => existsSync(path) && approvedDirs.has(resolveProjectPinDir(surface.dir, path))),
          skills: group.skills,
        };
      }
      const projectResults = syncProjectTargets(
        { vaultPath, contentPath, targetDir: surface.dir, targetName: surface.id, projectGroups, localVaultPaths },
        { dryRun, adoptUnmarked: true },
      );
      // Pin directories are created inside other people's repos. Without an ignore rule the
      // first sync dirties every pinned checkout, so add one to the clone's own exclude file.
      const ignoreStatuses = new Map<string, PinIgnoreStatus>();
      for (const projectResult of projectResults) {
        if (ignoreStatuses.has(projectResult.pinDir)) continue;
        const repoPath = expandHome(projectResult.path);
        const ignore = ensurePinIgnored(repoPath, relative(repoPath, projectResult.pinDir), { dryRun });
        ignoreStatuses.set(projectResult.pinDir, ignore);
        if (ignore === "excluded" || ignore === "would_exclude") {
          log(`${tildify(projectResult.pinDir)}: ${ignore === "excluded" ? "added to" : "would add to"} .git/info/exclude${suffix}`);
        }
      }
      summary.projects = [
        ...projectResults.map((projectResult) => ({
          group: projectResult.groups[0]!,
          groups: projectResult.groups,
          sources: projectResult.sources,
          pin_dir: projectResult.pinDir,
          status: "synced" as const,
          ...(projectResult.adopted ? { adopted: true } : {}),
          git_ignore: ignoreStatuses.get(projectResult.pinDir)!,
          added: projectResult.added,
          removed: projectResult.removed,
          skipped: projectResult.skipped,
          updated: projectResult.updated ?? [],
          modified: projectResult.modified ?? [],
        })),
        ...unapproved.map(({ groups, pinDir }) => ({
          group: groups[0]!,
          groups,
          pin_dir: pinDir,
          status: "skipped_not_approved" as const,
          added: [],
          removed: [],
          skipped: [],
          updated: [],
          modified: [],
        })),
      ];
      for (const projectResult of projectResults) {
        if (projectResult.adopted) {
          log(
            `${tildify(projectResult.pinDir)}: adopted existing directory; entries already there stay unmanaged${suffix}`,
          );
        }
        report.directory(projectResult.pinDir, projectResult.groups.join(", "), {
          ...projectResult,
          sources: projectResult.groups.length > 1 ? projectResult.sources : undefined,
        });
        if (projectResult.skipped.length > 0) {
          warnLine(
            `refused to sync ${projectResult.skipped.join(", ")} — skill directory contains a symlink`,
          );
        }
        if (projectResult.modified?.length) warnLine(modifiedPinsWarning(projectResult.pinDir, projectResult.modified));
      }
    }
    summaries.push(summary);
  }

  // Only after every planned directory synced, so a failed sync leaves the old copies in place.
  const retiredSummaries: RetiredDirSummary[] = [];
  if (!restoreMonolith) {
    const suffix = dryRun ? ` ${dryRunTag()}` : "";
    for (const dir of [...retired.map((surface) => surface.path), ...[...retiredPins.values()].flat()]) {
      const result = retireTarget(dir, vaultPath, { dryRun });
      if (!result) continue;
      report.directory(dir, "retired, no agent is synced here any more", { added: [], removed: result.removed }, result.removedDir);
      retiredSummaries.push({ dir, removed: result.removed, removed_dir: result.removedDir });
    }
  }

  if (!restoreMonolith) report.summary();

  return { manifestFound: true, notes, dirs: summaries, retired: retiredSummaries };
}

export async function runSync(args: string[]): Promise<void> {
  const parsed = parseSyncArgs(args);
  const scratchDir = parsed.dryRun ? mkdtempSync(join(tmpdir(), "skillmux-dry-run-")) : undefined;
  try {
    await syncCommand(parsed, scratchDir);
  } finally {
    if (scratchDir !== undefined) rmSync(scratchDir, { recursive: true, force: true });
  }
}

async function syncCommand(
  { dryRun, restoreMonolith, installHook, noPull, yes, isJson, verbose }: ReturnType<typeof parseSyncArgs>,
  scratchDir: string | undefined,
): Promise<void> {
  const config = await loadConfig();
  const log = isJson ? undefined : (line: string) => console.log(line);

  const { contentPath, ...vaultUpdate } = await refreshVault(config, { dryRun, noPull, scratchDir });
  if (vaultUpdate.status === "failed") {
    if (vaultUpdate.error) {
      process.exitCode = 1;
      if (!isJson) console.error(`error: ${vaultUpdate.error}`);
    } else if (!isJson) warn(vaultUpdate.warning ?? "could not update the vault");
  } else if (vaultUpdate.status === "skipped") {
    if (vaultUpdate.reason === "no-agents") log?.(`${cyan("note:")} ${NO_AGENTS_NOTE}`);
    if (vaultUpdate.reason === "nested") {
      log?.("vault: not pulling, this sync was started by a vault pull (SKILLMUX_SYNC_ACTIVE is set)");
    }
    if (vaultUpdate.reason === "dry-run") {
      const problem = vaultUpdate.error ?? vaultUpdate.warning;
      if (problem !== undefined) {
        if (!isJson) warn(`${problem}\nPlanning from the local vault, so the plan may be out of date.`);
      } else {
        const action = vaultUpdate.would ? `would ${vaultUpdate.would}` : "up-to-date";
        log?.(`vault: ${action} ${config.vault_url} ${dryRunTag()}`);
      }
    }
  } else {
    log?.(`vault: ${vaultUpdate.status} ${config.vault_url}`);
  }

  let hookInstalled: boolean | undefined;
  if (installHook) {
    const result = installPostMergeHook(expandHome(config.vault_path), { dryRun });
    hookInstalled = !dryRun && result.installed;
    const installed = dryRun ? `would install post-merge hook ${dryRunTag()}` : "installed post-merge hook";
    log?.(result.installed ? installed : "post-merge hook already installed");
  }

  const result = await executeSync({
    dryRun,
    restoreMonolith,
    yes,
    interactive: !isJson && isInteractive(),
    config,
    contentPath,
    verbose,
    log,
    warn: isJson ? undefined : (line: string) => warn(line),
  });
  if (!result.manifestFound) {
    emitSuccess({ isJson }, { hook_installed: hookInstalled ?? null, vault_update: vaultUpdate, dirs: [] }, () =>
      console.log("no skillmux.toml found at vault root — nothing to sync"),
    );
    return;
  }
  emitSuccess(
    { isJson },
    { hook_installed: hookInstalled ?? null, vault_update: vaultUpdate, notes: result.notes, dirs: result.dirs, retired: result.retired },
    () => {},
  );
}
