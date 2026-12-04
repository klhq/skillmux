import { existsSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import packageJson from "../package.json" with { type: "json" };
import { expandHomeFrom, homeDirectory } from "./config";
import {
  planAgentSurfaces,
  SUPPORTED_AGENT_IDS,
  type AgentId,
  type SurfaceId,
} from "./init-agents";
import { resolveSkillRoot, SKILL_ID_PATTERN } from "./vault";
import { findCheckouts, isRemoteId } from "./project-remotes";

export const MANIFEST_FILENAME = "skillmux.toml";
export const LEGACY_MANIFEST_FILENAME = "skr.toml";

export function resolveManifestPath(vaultPath: string): string | null {
  const newPath = join(vaultPath, MANIFEST_FILENAME);
  if (existsSync(newPath)) return newPath;
  const legacyPath = join(vaultPath, LEGACY_MANIFEST_FILENAME);
  if (existsSync(legacyPath)) return legacyPath;
  return null;
}

const groupNameSchema = z.string().regex(/^[a-z][a-z0-9_-]*$/).max(64);
const skillIdSchema = z.string().regex(SKILL_ID_PATTERN);

const remoteIdSchema = z.string().refine(isRemoteId, {
  message: 'a remote is written as host/owner/name in lowercase, such as "github.com/klhq/skillmux"',
});

const projectGroupSchema = z.object({
  paths: z.array(z.string().min(1)).default([]),
  /** Git remotes whose checkouts belong to the group, found under each machine's project_roots. */
  remotes: z.array(remoteIdSchema).optional(),
  skills: z.array(skillIdSchema),
  agents: z.array(z.enum(SUPPORTED_AGENT_IDS)).default([]),
}).strict();

const manifestSchema = z.object({
  /** Semver range of skillmux binaries allowed to read this manifest, such as ">=1.20.4". */
  requires: z.string().min(1).optional(),
  core: z.object({
    skills: z.array(skillIdSchema),
    limit: z.number().int().positive().optional(),
  }).strict(),
  project: z.record(groupNameSchema, projectGroupSchema).optional(),
}).strict();

export type ProjectGroup = z.infer<typeof projectGroupSchema>;
export type Manifest = z.infer<typeof manifestSchema>;

declare const pathsResolved: unique symbol;
/**
 * A manifest whose project paths are absolute for this machine. Only `loadManifest` makes
 * one, so a function that takes this type cannot be handed raw `~/...` strings. Each group's
 * `paths` already holds the checkouts its `remotes` matched, so every consumer syncs them alike.
 */
export type LoadedManifest = Manifest & {
  readonly [pathsResolved]: true;
  /** Where each group's entries resolved on this machine, for reporting. */
  readonly locations: Record<string, ProjectLocations>;
  /** The project roots searched, expanded. Empty when the machine configures none. */
  readonly projectRoots: readonly string[];
};

/** How one group's entries resolved on this machine. */
export interface ProjectLocations {
  /** The group's own `paths`, expanded. */
  paths: string[];
  /** Each remote and the checkouts of it found under the project roots. */
  remotes: Record<string, string[]>;
}

export const LEGACY_TARGETS_ERROR =
  "skillmux.toml: [targets] is no longer supported. Each machine now lists its agents in " +
  'config.toml (agents = ["claude-code", ...]) and each project lists its agents in ' +
  "[project.<group>].agents. Delete the [targets.*] tables from skillmux.toml; see " +
  "docs/configuration.md#migrating-from-targets.";

export interface SyncSurface {
  id: SurfaceId;
  dir: string;
  /** Configured agents on this machine that read this directory. */
  agents: AgentId[];
  /** Project groups whose agents share this directory. */
  projectGroups: Record<string, ProjectGroup>;
}

/**
 * Everything one machine syncs: a directory per distinct surface its
 * configured agents read, carrying the project groups that surface should
 * receive. A project reaches a surface when any of its agents reads that
 * directory. Matching goes by directory, not agent name, because the files land in
 * the same place whichever reader asked for them. Shared by sync and doctor's
 * drift check so the two can never disagree about what this machine owns.
 *
 * Takes a LoadedManifest, so project paths are already absolute for this machine.
 */
export function resolveSyncSurfaces(
  manifest: LoadedManifest,
  agents: readonly string[],
  options: { home?: string; codexHome?: string } = {},
): SyncSurface[] {
  const groups = Object.entries(manifest.project ?? {}).map(([name, group]) => ({
    name,
    group,
    dirs: new Set(planAgentSurfaces(group.agents, options).surfaces.map((surface) => surface.path)),
  }));
  return planAgentSurfaces(agents, options).surfaces.map((surface) => ({
    id: surface.id,
    dir: surface.path,
    agents: surface.agents,
    projectGroups: Object.fromEntries(
      groups.filter(({ dirs }) => dirs.has(surface.path)).map(({ name, group }) => [name, group]),
    ),
  }));
}

/**
 * Refuses a manifest written for a newer skillmux than `version`. A binary that does not
 * understand a manifest feature would otherwise skip it without a word.
 */
export function assertVersionRequirement(requires: string | undefined, version: string): void {
  if (requires === undefined) return;
  let satisfied: boolean;
  try {
    // A prerelease of 1.21.0 is newer than 1.20.4, but semver ranges rank it below 1.21.0 itself,
    // so compare the release it is heading for.
    satisfied = Bun.semver.satisfies(version.replace(/[-+].*$/, ""), requires);
  } catch {
    throw new Error(`skillmux.toml: requires = ${JSON.stringify(requires)} is not a valid version range`);
  }
  if (!satisfied) {
    throw new Error(
      `skillmux.toml requires skillmux ${requires}, but this is ${version}. ` +
        "Upgrade skillmux, or lower requires in the manifest.",
    );
  }
}

/**
 * Parses a manifest as written, `~` and all. Use it where the manifest is edited and written
 * back, because expanding `~` there would bake this machine's home into a file shared across
 * machines. Anything that acts on project paths goes through `loadManifest` instead.
 */
export function parseManifest(toml: string, options: { version?: string } = {}): Manifest {
  const manifest = parseManifestUnchecked(toml);
  assertVersionRequirement(manifest.requires, options.version ?? packageJson.version);
  return manifest;
}

/**
 * Parses a manifest and resolves every project group to directories on this machine, once, so
 * every consumer (sync's approval gate, syncProjectTargets, doctor's drift check, agent rehome)
 * sees the same absolute paths. A leading ~ in a path is expanded, so one "~/code/repo1" entry
 * serves every machine that keeps the checkout at that place under its home. Each remote is
 * matched against the checkouts found under `projectRoots` (this machine's `project_roots`), so
 * a repository keeps its group wherever it is cloned and whatever its directory is called.
 */
export function loadManifest(
  toml: string,
  options: { home?: string; version?: string; projectRoots: readonly string[] },
): LoadedManifest {
  const manifest = parseManifest(toml, options);
  const home = options.home ?? homeDirectory();
  const projectRoots = [...new Set(options.projectRoots.map((root) => expandHomeFrom(root, home)))];
  const groups = Object.entries(manifest.project ?? {});
  // Scan only when some group names a remote: a manifest of paths costs nothing extra.
  const checkouts =
    projectRoots.length > 0 && groups.some(([, group]) => (group.remotes ?? []).length > 0)
      ? findCheckouts(projectRoots, { home })
      : new Map<string, string[]>();
  const locations: Record<string, ProjectLocations> = {};
  const project = Object.fromEntries(
    groups.map(([name, group]) => {
      const paths = group.paths.map((path) => expandHomeFrom(path, home));
      const remotes = Object.fromEntries((group.remotes ?? []).map((remote) => [remote, checkouts.get(remote) ?? []]));
      locations[name] = { paths, remotes };
      return [name, { ...group, paths: uniqueDirectories([...paths, ...Object.values(remotes).flat()]) }];
    }),
  );
  return {
    ...manifest,
    ...(manifest.project ? { project } : {}),
    locations,
    projectRoots,
  } as unknown as LoadedManifest;
}

/**
 * Drops a directory already listed in another spelling: a trailing slash, a `..`, or a symlink to
 * it. A path and a remote that reach one checkout then sync it once. The first spelling is kept.
 */
function uniqueDirectories(paths: string[]): string[] {
  const seen = new Set<string>();
  return paths.filter((path) => {
    let key = resolve(path);
    try {
      key = realpathSync(key);
    } catch {
      // A path that does not exist here keeps its resolved spelling.
    }
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Parses and validates the shape only, without the version gate. For a reader that never acts on the manifest. */
export function parseManifestUnchecked(toml: string): Manifest {
  const parsed = Bun.TOML.parse(toml) as Record<string, unknown>;
  if ("targets" in parsed) throw new Error(LEGACY_TARGETS_ERROR);
  try {
    return manifestSchema.parse(parsed);
  } catch (error) {
    if (error instanceof z.ZodError) {
      for (const issue of error.issues) {
        if (
          issue.code === "unrecognized_keys" &&
          issue.path[0] === "project" &&
          issue.keys.includes("repos")
        ) {
          throw new Error(
            `[project.${String(issue.path[1])}] uses the removed field "repos" — replace it with "paths".`,
          );
        }
      }
    }
    throw error;
  }
}

function tomlStringArray(values: string[]): string {
  return `[${values.map((v) => JSON.stringify(v)).join(", ")}]`;
}

/** Purpose-built serializer for this manifest's fixed shape — not a general TOML writer. */
export function serializeManifest(manifest: Manifest): string {
  // An absent limit is left out rather than written as the default, so the file keeps saying
  // "unset" and a future change to CORE_SKILL_LIMIT still reaches manifests that never opted in.
  const coreLimit = manifest.core.limit === undefined ? "" : `\nlimit = ${manifest.core.limit}`;
  const requires = manifest.requires === undefined ? "" : `requires = ${JSON.stringify(manifest.requires)}\n\n`;
  const sections: string[] = [`${requires}[core]\nskills = ${tomlStringArray(manifest.core.skills)}${coreLimit}`];

  for (const [name, group] of Object.entries(manifest.project ?? {})) {
    // remotes is written only when set, so a manifest that uses none keeps its exact bytes.
    const remotes = group.remotes?.length ? `\nremotes = ${tomlStringArray(group.remotes)}` : "";
    sections.push(
      `[project.${name}]\npaths = ${tomlStringArray(group.paths)}${remotes}\nskills = ${tomlStringArray(group.skills)}\nagents = ${tomlStringArray(group.agents)}`,
    );
  }

  return `${sections.join("\n\n")}\n`;
}

export function writeManifestAtomic(path: string, manifest: Manifest): void {
  const temporaryPath = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, serializeManifest(manifest), "utf8");
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

function findExistingPin(manifest: Manifest, skillId: string): string | null {
  if (manifest.core.skills.includes(skillId)) return "[core]";
  for (const [groupName, group] of Object.entries(manifest.project ?? {})) {
    if (group.skills.includes(skillId)) return `[project.${groupName}]`;
  }
  return null;
}

export function pinCore(manifest: Manifest, skillId: string): Manifest {
  const existing = findExistingPin(manifest, skillId);
  if (existing) {
    throw new Error(`skill "${skillId}" already pinned in ${existing}`);
  }
  return { ...manifest, core: { ...manifest.core, skills: [...manifest.core.skills, skillId] } };
}

export function unpinCore(manifest: Manifest, skillId: string): Manifest {
  if (!manifest.core.skills.includes(skillId)) {
    throw new Error(`skill "${skillId}" is not pinned in [core]`);
  }
  return { ...manifest, core: { ...manifest.core, skills: manifest.core.skills.filter((id) => id !== skillId) } };
}

export function pinProject(manifest: Manifest, skillId: string, group: string, paths?: string[]): Manifest {
  if (!groupNameSchema.safeParse(group).success) {
    throw new Error(`invalid group name "${group}" — must match /^[a-z][a-z0-9_-]*$/ (max 64 chars)`);
  }
  const existingGroup = manifest.project?.[group];

  if (!existingGroup) {
    if (!paths || paths.length === 0) {
      throw new Error(`group "${group}" does not exist — pass --path <path> at least once to create it`);
    }
    const existing = findExistingPin(manifest, skillId);
    if (existing) {
      throw new Error(`skill "${skillId}" already pinned in ${existing}`);
    }
    return {
      ...manifest,
      project: { ...manifest.project, [group]: { paths, skills: [skillId], agents: [] } },
    };
  }

  if (paths && paths.length > 0) {
    throw new Error(`group "${group}" already exists — --path is only used when creating a new group`);
  }
  const existing = findExistingPin(manifest, skillId);
  if (existing) {
    throw new Error(`skill "${skillId}" already pinned in ${existing}`);
  }
  return {
    ...manifest,
    project: { ...manifest.project, [group]: { ...existingGroup, skills: [...existingGroup.skills, skillId] } },
  };
}

export function unpinProject(manifest: Manifest, skillId: string, group: string): Manifest {
  const existingGroup = manifest.project?.[group];
  if (!existingGroup) {
    throw new Error(`[project.${group}] does not exist`);
  }
  if (!existingGroup.skills.includes(skillId)) {
    throw new Error(`skill "${skillId}" is not pinned in [project.${group}]`);
  }
  return {
    ...manifest,
    project: {
      ...manifest.project,
      [group]: { ...existingGroup, skills: existingGroup.skills.filter((id) => id !== skillId) },
    },
  };
}

export interface UpsertProjectOptions {
  name: string;
  paths: string[];
  remotes?: string[];
  skills: string[];
  agents: AgentId[];
}

export function upsertProject(manifest: Manifest, options: UpsertProjectOptions): Manifest {
  if (!groupNameSchema.safeParse(options.name).success) {
    throw new Error(
      `invalid group name "${options.name}" — must match /^[a-z][a-z0-9_-]*$/ (max 64 chars)`,
    );
  }

  const existingGroup = manifest.project?.[options.name] ?? { paths: [], skills: [], agents: [] };
  for (const skillId of options.skills) {
    if (!skillIdSchema.safeParse(skillId).success) {
      throw new Error(`invalid skill ID "${skillId}"`);
    }
    if (existingGroup.skills.includes(skillId)) continue;
    const existing = findExistingPin(manifest, skillId);
    if (existing) throw new Error(`skill "${skillId}" already pinned in ${existing}`);
  }

  return {
    ...manifest,
    project: {
      ...manifest.project,
      [options.name]: {
        paths: [...new Set([...existingGroup.paths, ...options.paths])],
        ...remoteList([...(existingGroup.remotes ?? []), ...(options.remotes ?? [])]),
        skills: [...new Set([...existingGroup.skills, ...options.skills])],
        agents: [...new Set([...existingGroup.agents, ...options.agents])],
      },
    },
  };
}

export function updateProjectPaths(
  manifest: Manifest,
  group: string,
  changes: { add?: string[]; remove?: string[] },
): Manifest {
  const existingGroup = manifest.project?.[group];
  if (!existingGroup) throw new Error(`[project.${group}] does not exist`);
  const removed = new Set(changes.remove ?? []);
  const paths = [...new Set([...existingGroup.paths, ...(changes.add ?? [])])]
    .filter((path) => !removed.has(path));
  return {
    ...manifest,
    project: {
      ...manifest.project,
      [group]: { ...existingGroup, paths },
    },
  };
}

export function updateProjectRemotes(
  manifest: Manifest,
  group: string,
  changes: { add?: string[]; remove?: string[] },
): Manifest {
  const existingGroup = manifest.project?.[group];
  if (!existingGroup) throw new Error(`[project.${group}] does not exist`);
  for (const remote of changes.remove ?? []) {
    if (!(existingGroup.remotes ?? []).includes(remote)) throw new Error(`${remote} is not in [project.${group}].remotes`);
  }
  const removed = new Set(changes.remove ?? []);
  const { remotes: _previous, ...rest } = existingGroup;
  const remotes = [...(existingGroup.remotes ?? []), ...(changes.add ?? [])].filter((remote) => !removed.has(remote));
  return { ...manifest, project: { ...manifest.project, [group]: { ...rest, ...remoteList(remotes) } } };
}

/** A group's remotes field: left out when empty, so the group reads as it did before remotes. */
function remoteList(remotes: string[]): { remotes?: string[] } {
  const unique = [...new Set(remotes)];
  return unique.length > 0 ? { remotes: unique } : {};
}

export function updateProjectAgents(
  manifest: Manifest,
  group: string,
  changes: { attach?: AgentId[]; detach?: AgentId[] },
): Manifest {
  const existingGroup = manifest.project?.[group];
  if (!existingGroup) throw new Error(`[project.${group}] does not exist`);
  const detach = new Set(changes.detach ?? []);
  const agents = [...new Set([...existingGroup.agents, ...(changes.attach ?? [])])]
    .filter((agent) => !detach.has(agent));
  return {
    ...manifest,
    project: { ...manifest.project, [group]: { ...existingGroup, agents } },
  };
}

export interface ProjectPathSummary {
  group: string;
  /** The group's paths and remotes. */
  configured: number;
  /** Configured paths that exist on this host, and remotes with a checkout under the project roots. */
  present: number;
  /** Paths that do not exist on this host. */
  missing_paths: string[];
  /** Remotes with no checkout under the project roots. */
  missing_remotes: string[];
}

/** How many of each project group's paths and remotes resolve on this host, and which do not. */
export function summarizeProjectPaths(manifest: LoadedManifest): ProjectPathSummary[] {
  return Object.entries(manifest.locations).map(([group, { paths, remotes }]) => {
    const missingPaths = paths.filter((path) => !existsSync(path));
    const missingRemotes = Object.keys(remotes).filter((remote) => remotes[remote]!.length === 0);
    const configured = paths.length + Object.keys(remotes).length;
    return {
      group,
      configured,
      present: configured - missingPaths.length - missingRemotes.length,
      missing_paths: missingPaths,
      missing_remotes: missingRemotes,
    };
  });
}

/** Remotes in the manifest that can match nothing, because this machine searches no project roots. */
export function remotesWithoutRoots(manifest: LoadedManifest, groups?: Iterable<string>): boolean {
  if (manifest.projectRoots.length > 0) return false;
  const names = groups ? [...groups] : Object.keys(manifest.locations);
  return names.some((name) => Object.keys(manifest.locations[name]?.remotes ?? {}).length > 0);
}

export const NO_PROJECT_ROOTS_MESSAGE =
  "skillmux.toml lists project remotes, but config.toml sets no project_roots, so no checkout of them is found. " +
  'Add the directories you clone into, for example with skillmux config set project_roots "~/code" --context local.';

/**
 * One missing path or remote is normal, since not every repo is cloned on every machine. When
 * some are configured and none resolve, a bug (a wrong `~`, a typo, a missing project root) is far
 * more likely than a machine with no checkouts, and sync would otherwise report success while
 * doing nothing.
 */
export function everyProjectPathMissing(summaries: readonly ProjectPathSummary[]): boolean {
  return summaries.some((s) => s.configured > 0) && summaries.every((s) => s.present === 0);
}

export const NO_PROJECT_PATHS_MESSAGE =
  "none of the project paths or remotes in skillmux.toml resolve on this host, so no project skills sync. " +
  "Check the paths (a wrong ~ or a typo is the usual cause) and project_roots; " +
  "ignore this on a machine that has none of these repos checked out.";

export interface ManifestValidationResult {
  notes: string[];
}

export const CORE_SKILL_LIMIT = 25;

/**
 * The limit is a budget on how much skill frontmatter every agent carries in its system
 * prompt, not a structural constraint, so whoever hits it needs to know the number is
 * theirs to move. Naming the key beats making them go read the schema. Shared by
 * validateManifest and planInitManifest so the two paths cannot drift apart.
 */
export function coreLimitExceeded(count: number, explicitLimit: number | undefined): Error {
  const effectiveLimit = explicitLimit ?? CORE_SKILL_LIMIT;
  const remedy =
    explicitLimit === undefined
      ? `unpin a skill, or set "limit" under [core] to raise the default`
      : `unpin a skill, or raise "limit" under [core]`;
  return new Error(
    `[core] has ${count} skills, exceeding the limit of ${effectiveLimit} — ${remedy}`,
  );
}

function requireCoreVaultRoot(skillId: string, vaultPath: string, localVaultPaths: string[], location: string): void {
  const root = resolveSkillRoot(skillId, vaultPath, localVaultPaths);
  if (root === null) {
    throw new Error(`${location} skill "${skillId}" does not exist in the vault`);
  }
  if (root !== vaultPath) {
    throw new Error(
      `${location} skill "${skillId}" only exists in a local vault path (${root}) — pins in the shared ` +
        `manifest must be backed by the canonical vault_path (${vaultPath}) to stay portable across machines`,
    );
  }
}

export function validateManifest(
  manifest: Manifest,
  vaultPath: string,
  localVaultPaths: string[] = [],
  options: { home?: string } = {},
): ManifestValidationResult {
  const effectiveLimit = manifest.core.limit ?? CORE_SKILL_LIMIT;
  if (manifest.core.skills.length > effectiveLimit) {
    throw coreLimitExceeded(manifest.core.skills.length, manifest.core.limit);
  }

  const coreSet = new Set(manifest.core.skills);
  for (const skillId of manifest.core.skills) {
    requireCoreVaultRoot(skillId, vaultPath, localVaultPaths, "[core]");
  }

  const notes: string[] = [];
  for (const [groupName, group] of Object.entries(manifest.project ?? {})) {
    for (const skillId of group.skills) {
      requireCoreVaultRoot(skillId, vaultPath, localVaultPaths, `[project.${groupName}]`);
      if (coreSet.has(skillId)) {
        throw new Error(`skill "${skillId}" appears in both [core] and [project.${groupName}]`);
      }
    }
    for (const path of group.paths) {
      if (!existsSync(expandHomeFrom(path, options.home ?? homeDirectory()))) {
        notes.push(`[project.${groupName}] paths entry not found locally, skipped: ${path}`);
      }
    }
  }

  return { notes };
}
