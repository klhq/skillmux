import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homeDirectory } from "./config";
import { basename, join, relative } from "node:path";
import { findSymlinks } from "./install";
import { resolveSkillRoot } from "./vault";

export const SKILLMUX_MARKER_FILENAME = ".skillmux";
export const LEGACY_MARKER_FILENAME = ".skr";

export interface SkillmuxMarker {
  schema_version?: 1;
  managed_by: "skillmux" | "skr";
  role: "target" | "local_vault";
  target?: string;
  vault_path?: string;
  managed_entries?: string[];
  created_at: string;
}

function normalizeMarker(raw: Omit<SkillmuxMarker, "role"> & { role?: SkillmuxMarker["role"] }): SkillmuxMarker {
  return { ...raw, role: raw.role ?? "target" };
}

function validateMarker(marker: SkillmuxMarker, path: string): SkillmuxMarker {
  if (marker.schema_version === undefined) return marker;
  if (marker.schema_version !== 1) throw new Error(`${path}: unsupported marker schema_version`);
  if (marker.managed_by !== "skillmux") throw new Error(`${path}: invalid managed_by`);
  if (marker.role !== "target" && marker.role !== "local_vault") {
    throw new Error(`${path}: invalid role`);
  }
  if (marker.role === "target") {
    if (typeof marker.target !== "string" || marker.target.length === 0) {
      throw new Error(`${path}: target marker is missing target`);
    }
    if (typeof marker.vault_path !== "string" || marker.vault_path.length === 0) {
      throw new Error(`${path}: target marker is missing vault_path`);
    }
    if (!Array.isArray(marker.managed_entries) || marker.managed_entries.some((entry) => typeof entry !== "string")) {
      throw new Error(`${path}: target marker is missing managed_entries`);
    }
  } else if (typeof marker.vault_path !== "string" || marker.vault_path.length === 0) {
    throw new Error(`${path}: local_vault marker is missing vault_path`);
  }
  if (typeof marker.created_at !== "string") throw new Error(`${path}: marker is missing created_at`);
  return marker;
}

export function readSkillmuxMarker(dir: string): SkillmuxMarker | null {
  const newPath = join(dir, SKILLMUX_MARKER_FILENAME);
  if (existsSync(newPath)) {
    return validateMarker(normalizeMarker(JSON.parse(readFileSync(newPath, "utf-8"))), newPath);
  }
  const legacyPath = join(dir, LEGACY_MARKER_FILENAME);
  if (existsSync(legacyPath)) {
    return validateMarker(normalizeMarker(JSON.parse(readFileSync(legacyPath, "utf-8"))), legacyPath);
  }
  return null;
}

function writeTargetMarker(
  dir: string,
  targetName: string,
  vaultPath: string,
  managedEntries: string[],
  createdAt = new Date().toISOString(),
): void {
  const marker: SkillmuxMarker = {
    schema_version: 1,
    managed_by: "skillmux",
    role: "target",
    target: targetName,
    vault_path: vaultPath,
    managed_entries: managedEntries,
    created_at: createdAt,
  };
  const markerPath = join(dir, SKILLMUX_MARKER_FILENAME);
  const serialized = JSON.stringify(marker, null, 2);
  if (!existsSync(markerPath) || readFileSync(markerPath, "utf-8") !== serialized) {
    writeFileAtomic(markerPath, serialized);
  }
}

function writeFileAtomic(path: string, contents: string): void {
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporaryPath, contents);
    renameSync(temporaryPath, path);
  } catch (error) {
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
}

function replaceSymlinkAtomic(path: string, target: string): void {
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    symlinkSync(target, temporaryPath);
    renameSync(temporaryPath, path);
  } catch (error) {
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
}

export function writeLocalVaultMarker(dir: string, vaultPath: string): void {
  const marker: SkillmuxMarker = {
    schema_version: 1,
    managed_by: "skillmux",
    role: "local_vault",
    vault_path: vaultPath,
    created_at: new Date().toISOString(),
  };
  writeFileSync(join(dir, SKILLMUX_MARKER_FILENAME), JSON.stringify(marker, null, 2));
}

export interface SyncTargetParams {
  vaultPath: string;
  targetDir: string;
  targetName: string;
  coreSkillIds: string[];
  localVaultPaths?: string[];
}

export interface SyncTargetResult {
  added: string[];
  removed: string[];
  /** Core skills whose directory contains an internal symlink and were refused —
   *  syncTarget symlinks the whole skill directory into the target, so an internal
   *  symlink would otherwise be exposed to the agent regardless of how it got into
   *  the vault (install/update already reject them, but a shared git-backed vault
   *  can still be tampered with directly). */
  skipped: string[];
  /** Set when the directory's marker carried an owner name from the old [targets] format
   *  (e.g. a hand-named target like "agents-albatron") and was rewritten to the
   *  directory's surface id. */
  renamedFrom?: string;
  /** Set when an existing directory without a marker was taken over (see
   *  SyncTargetOptions.adoptUnmarked). */
  adopted?: boolean;
}

export interface SyncTargetOptions {
  dryRun?: boolean;
  /**
   * Take ownership of an existing directory that has no marker instead of refusing it.
   * Only agent directories pass this: naming an agent in config.toml is the consent to
   * manage its directory, and some agents create theirs (with their own files, such as
   * Codex's .system/) before skillmux ever runs. Entries already there stay unmanaged,
   * and a same-named entry in the way of a core skill still fails as a collision.
   */
  adoptUnmarked?: boolean;
}

/** Splits `skillIds` into those safe to symlink into a target and those refused
 *  for containing an internal symlink (see SyncTargetResult.skipped). */
function partitionSyncable(
  skillIds: string[],
  skillSource: (skillId: string) => string,
): { syncable: string[]; skipped: string[] } {
  const syncable: string[] = [];
  const skipped: string[] = [];
  for (const skillId of skillIds) {
    if (findSymlinks(join(skillSource(skillId), skillId)).length > 0) skipped.push(skillId);
    else syncable.push(skillId);
  }
  return { syncable, skipped };
}

/** The same shape checks init applies before adopting a directory. */
function assertAdoptableDir(dir: string, vaultPath: string): void {
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink()) {
    throw new Error(`${dir} is a symbolic link; classify or migrate it before skillmux can manage it`);
  }
  if (!stat.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (realpathSync(dir) === realpathSync(vaultPath)) {
    throw new Error(`${dir} is the vault itself; it cannot be managed as an agent directory`);
  }
}

export function syncTarget(params: SyncTargetParams, options: SyncTargetOptions = {}): SyncTargetResult {
  const { vaultPath, targetDir, targetName, coreSkillIds, localVaultPaths = [] } = params;
  const { dryRun = false, adoptUnmarked = false } = options;
  const skillSource = (skillId: string) => resolveSkillRoot(skillId, vaultPath, localVaultPaths) ?? vaultPath;

  if (!existsSync(targetDir)) {
    const { syncable, skipped } = partitionSyncable(coreSkillIds, skillSource);
    if (dryRun) return { added: syncable, removed: [], skipped };
    mkdirSync(targetDir, { recursive: true });
    for (const skillId of syncable) {
      symlinkSync(join(skillSource(skillId), skillId), join(targetDir, skillId));
    }
    writeTargetMarker(targetDir, targetName, vaultPath, syncable);
    return { added: syncable, removed: [], skipped };
  }

  let marker = readSkillmuxMarker(targetDir);
  let adopted = false;
  if (!marker) {
    if (!adoptUnmarked) throw new Error(`not owned by skillmux — run skillmux init`);
    assertAdoptableDir(targetDir, vaultPath);
    marker = {
      schema_version: 1,
      managed_by: "skillmux",
      role: "target",
      target: targetName,
      vault_path: vaultPath,
      managed_entries: [],
      created_at: new Date().toISOString(),
    };
    adopted = true;
  }
  if (marker.role === "local_vault") {
    throw new Error(`${targetDir} has a local_vault marker, not target ownership`);
  }
  // Every directory now belongs to exactly one surface, so an owner name that
  // differs can only be a hand-picked name from the old [targets] format for this same
  // directory. The marker still proves skillmux owns it; adopt it under the
  // surface id instead of refusing.
  const renamedFrom = marker.target !== targetName ? marker.target : undefined;
  if (marker.schema_version === undefined) {
    const legacyEntries = readdirSync(targetDir).filter(
      (name) => name !== SKILLMUX_MARKER_FILENAME && name !== LEGACY_MARKER_FILENAME,
    );
    if (legacyEntries.length > 0) {
      throw new Error(
        `${targetDir} has a legacy marker with untracked entries; remove or migrate them before running skillmux sync`,
      );
    }
    marker = {
      schema_version: 1,
      managed_by: "skillmux",
      role: "target",
      target: targetName,
      vault_path: vaultPath,
      managed_entries: [],
      created_at: marker.created_at,
    };
    if (!dryRun) writeTargetMarker(targetDir, targetName, vaultPath, [], marker.created_at);
  }
  if (marker.vault_path !== vaultPath) {
    throw new Error(
      `${targetDir} marker recorded vault_path ${marker.vault_path}, currently configured vault_path is ${vaultPath}`,
    );
  }

  const desired = new Set(coreSkillIds);
  const existing = readdirSync(targetDir).filter((name) => name !== SKILLMUX_MARKER_FILENAME && name !== LEGACY_MARKER_FILENAME);
  const managedEntries = new Set(marker.managed_entries ?? []);
  const collisions = coreSkillIds.filter((skillId) => existing.includes(skillId) && !managedEntries.has(skillId));
  if (collisions.length > 0) {
    throw new Error(`unmanaged entry collisions in ${targetDir}: ${collisions.join(", ")}`);
  }

  const removed = [...managedEntries].filter((name) => existing.includes(name) && !desired.has(name));
  const addedCandidates = coreSkillIds.filter((skillId) => !existing.includes(skillId));
  const { syncable: added, skipped } = partitionSyncable(addedCandidates, skillSource);
  const renamed = {
    ...(renamedFrom === undefined ? {} : { renamedFrom }),
    ...(adopted ? { adopted } : {}),
  };
  if (dryRun) return { added, removed, skipped, ...renamed };

  for (const name of removed) unlinkSync(join(targetDir, name));
  for (const skillId of added) symlinkSync(join(skillSource(skillId), skillId), join(targetDir, skillId));
  writeTargetMarker(
    targetDir,
    targetName,
    vaultPath,
    coreSkillIds.filter((skillId) => !skipped.includes(skillId)),
    marker.created_at,
  );

  return { added, removed, skipped, ...renamed };
}

export interface AdoptTargetResult {
  adopted: boolean;
}

export function preflightAdoptTarget(dir: string, targetName: string, vaultPath: string): void {
  const marker = readSkillmuxMarker(dir);
  if (marker?.role === "local_vault") {
    throw new Error(`${dir} has a local_vault marker, not target ownership`);
  }
  if (!marker) return;
  if (marker.schema_version !== undefined && marker.vault_path !== vaultPath) {
    throw new Error(
      `${dir} marker recorded vault_path ${marker.vault_path}, currently configured vault_path is ${vaultPath}`,
    );
  }
}

export interface TargetMarkerRehomePlan {
  dir: string;
  markerPath: string;
  marker: SkillmuxMarker;
  /** Owner name written back; differs from marker.target for a legacy name. */
  targetName: string;
  links: TargetLinkRehomePlan[];
}

interface TargetLinkRehomePlan {
  entryPath: string;
  previousTarget: string;
  nextTarget: string;
}

/**
 * Proves every managed entry resolves either to its active source or exactly to
 * the vault recorded in its marker. Only the latter links are re-pointed.
 */
export function planTargetMarkerRehome(
  dir: string,
  targetName: string,
  vaultPath: string,
  localVaultPaths: string[] = [],
): TargetMarkerRehomePlan {
  const markerPath = join(dir, SKILLMUX_MARKER_FILENAME);
  if (!existsSync(markerPath)) {
    throw new Error(`${dir} has a legacy marker; rehome requires .skillmux ownership`);
  }
  const marker = readSkillmuxMarker(dir);
  if (!marker) throw new Error(`${dir} is not owned by skillmux`);
  if (marker.role !== "target") throw new Error(`${dir} has a local_vault marker, not target ownership`);
  if (marker.schema_version !== 1) {
    throw new Error(`${dir} has a legacy marker; rehome requires schema_version 1`);
  }

  const links: TargetLinkRehomePlan[] = [];
  for (const skillId of marker.managed_entries ?? []) {
    if (basename(skillId) !== skillId) {
      throw new Error(`${dir} marker has an invalid managed entry "${skillId}"`);
    }
    const entryPath = join(dir, skillId);
    if (!lstatSync(entryPath).isSymbolicLink()) {
      throw new Error(`${entryPath} is not the managed symlink recorded by ${dir}`);
    }
    const sourceRoot = resolveSkillRoot(skillId, vaultPath, localVaultPaths) ?? vaultPath;
    const expectedPath = join(sourceRoot, skillId);
    if (!existsSync(expectedPath)) {
      throw new Error(`${entryPath} cannot be proven to resolve from the configured vault's ${skillId}`);
    }
    const resolvedEntryPath = realpathSync(entryPath);
    if (resolvedEntryPath === realpathSync(expectedPath)) continue;

    const previousPath = join(marker.vault_path!, skillId);
    if (!existsSync(previousPath) || resolvedEntryPath !== realpathSync(previousPath)) {
      throw new Error(`${entryPath} does not resolve to the configured vault's ${skillId}`);
    }
    links.push({ entryPath, previousTarget: readlinkSync(entryPath), nextTarget: expectedPath });
  }

  return { dir, markerPath, marker, targetName, links };
}

/** Applies only preflighted rehome plans. All plans are validated before the first write. */
export function applyTargetMarkerRehome(plans: TargetMarkerRehomePlan[], vaultPath: string): void {
  const completedLinks: TargetLinkRehomePlan[] = [];
  const completedMarkers: TargetMarkerRehomePlan[] = [];
  try {
    for (const plan of plans) {
      for (const link of plan.links) {
        replaceSymlinkAtomic(link.entryPath, link.nextTarget);
        completedLinks.push(link);
      }
    }
    for (const plan of plans) {
      writeTargetMarker(
        plan.dir,
        plan.targetName,
        vaultPath,
        plan.marker.managed_entries ?? [],
        plan.marker.created_at,
      );
      completedMarkers.push(plan);
    }
  } catch (error) {
    for (const plan of completedMarkers.reverse()) {
      writeFileAtomic(plan.markerPath, JSON.stringify(plan.marker, null, 2));
    }
    for (const link of completedLinks.reverse()) {
      replaceSymlinkAtomic(link.entryPath, link.previousTarget);
    }
    throw error;
  }
}

/**
 * Marks an existing directory as skillmux-owned without touching its content —
 * the consented, one-time adoption skillmux init performs (see SkillmuxMarker in
 * schema.json: "the only path allowed to create a .skillmux marker on a
 * previously-unmarked directory"). syncTarget's fresh-dir case handles the
 * "doesn't exist yet" side of that rule; this handles "already exists".
 */
export function adoptTarget(dir: string, targetName: string, vaultPath: string): AdoptTargetResult {
  preflightAdoptTarget(dir, targetName, vaultPath);
  const marker = readSkillmuxMarker(dir);
  if (marker) {
    if (marker.schema_version === 1 && marker.target !== targetName) {
      writeTargetMarker(dir, targetName, vaultPath, marker.managed_entries ?? [], marker.created_at);
    }
    return { adopted: false };
  }
  writeTargetMarker(dir, targetName, vaultPath, []);
  return { adopted: true };
}

export interface RestoreMonolithResult {
  restored: boolean;
}

export function restoreMonolith(targetDir: string, vaultPath: string): RestoreMonolithResult {
  const marker = readSkillmuxMarker(targetDir);
  if (!marker) {
    return { restored: false };
  }
  if (marker.role === "local_vault") {
    throw new Error(`${targetDir} has a local_vault marker, not target ownership`);
  }
  if (marker.schema_version === undefined) {
    throw new Error(`${targetDir} has a legacy marker; migrate it before restoring full-vault delivery`);
  }
  if (marker.vault_path !== vaultPath) {
    throw new Error(
      `${targetDir} marker recorded vault_path ${marker.vault_path}, currently configured vault_path is ${vaultPath}`,
    );
  }
  const managedEntries = new Set(marker.managed_entries ?? []);
  const unmanagedEntries = readdirSync(targetDir).filter(
    (name) =>
      name !== SKILLMUX_MARKER_FILENAME &&
      name !== LEGACY_MARKER_FILENAME &&
      !managedEntries.has(name),
  );
  if (unmanagedEntries.length > 0) {
    throw new Error(`refusing to restore over unmanaged entries in ${targetDir}: ${unmanagedEntries.join(", ")}`);
  }
  rmSync(targetDir, { recursive: true, force: true });
  symlinkSync(vaultPath, targetDir);
  return { restored: true };
}

export function resolveProjectPinDir(targetDir: string, path: string): string {
  const rel = relative(homeDirectory(), targetDir);
  if (rel === "" || rel.startsWith("..")) {
    throw new Error(
      `target dir "${targetDir}" must be inside $HOME to compute a project pin dir (got relative path "${rel}")`,
    );
  }
  return join(path, rel);
}

export interface RetireTargetResult {
  dir: string;
  /** Managed links taken out (or, in a dry run, that would be). */
  removed: string[];
  /** Whether the directory itself went, because nothing else was left in it. */
  removedDir: boolean;
}

/**
 * Empties a directory this skillmux no longer writes, such as ~/.codex/skills now that Codex
 * reads ~/.agents/skills: it removes the links its marker lists, then the marker, then the
 * directory if nothing is left. Anything skillmux did not create stays. Returns undefined, and
 * touches nothing, unless the directory is a real directory whose target marker names this
 * vault: a symlink, an unmarked directory or one synced from another vault is not ours to empty.
 */
export function retireTarget(dir: string, vaultPath: string, options: { dryRun?: boolean } = {}): RetireTargetResult | undefined {
  if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) return undefined;
  const marker = readSkillmuxMarker(dir);
  if (!marker || marker.role !== "target" || marker.vault_path !== vaultPath) return undefined;
  // Sync only ever creates links, so a managed name that is now a real file was replaced by hand.
  const removed = (marker.managed_entries ?? []).filter(
    (name) => lstatSync(join(dir, name), { throwIfNoEntry: false })?.isSymbolicLink() === true,
  );
  const leftover = readdirSync(dir).filter(
    (name) => name !== SKILLMUX_MARKER_FILENAME && name !== LEGACY_MARKER_FILENAME && !removed.includes(name),
  );
  if (options.dryRun) return { dir, removed, removedDir: leftover.length === 0 };
  for (const name of removed) unlinkSync(join(dir, name));
  rmSync(join(dir, SKILLMUX_MARKER_FILENAME), { force: true });
  rmSync(join(dir, LEGACY_MARKER_FILENAME), { force: true });
  if (leftover.length === 0) rmdirSync(dir);
  return { dir, removed, removedDir: leftover.length === 0 };
}

export interface ProjectGroupInput {
  paths: string[];
  skills: string[];
}

export interface SyncProjectTargetsParams {
  vaultPath: string;
  targetDir: string;
  targetName: string;
  projectGroups: Record<string, ProjectGroupInput>;
  localVaultPaths?: string[];
}

export interface ProjectPinSyncResult extends SyncTargetResult {
  /** Every group whose skills this directory receives, in manifest order. */
  groups: string[];
  /** For each skill the directory should hold, the groups that pin it. */
  sources: Record<string, string[]>;
  path: string;
  pinDir: string;
}

/**
 * Syncs each project pin directory once. A path may appear in any number of groups, and its
 * directory receives the union of their skills. The wanted set is computed per directory
 * before anything is added or removed: syncing group by group would let each group prune
 * the links the previous one just made.
 */
export function syncProjectTargets(
  params: SyncProjectTargetsParams,
  options: SyncTargetOptions = {},
): ProjectPinSyncResult[] {
  const { vaultPath, targetDir, targetName, projectGroups, localVaultPaths = [] } = params;
  const wanted = new Map<string, { path: string; groups: string[]; sources: Record<string, string[]> }>();

  for (const [group, projectGroup] of Object.entries(projectGroups)) {
    for (const path of projectGroup.paths) {
      // Paths arrive resolved: loadManifest expanded any leading ~ already. An unexpanded one
      // would fail existsSync and be skipped without a word, so refuse it.
      if (path.startsWith("~")) throw new Error(`project path "${path}" was not expanded; load the manifest with loadManifest`);
      if (!existsSync(path)) continue;
      const pinDir = resolveProjectPinDir(targetDir, path);
      // No prototype, so a skill id such as "constructor" is an ordinary key.
      const entry = wanted.get(pinDir) ?? { path, groups: [], sources: Object.create(null) as Record<string, string[]> };
      wanted.set(pinDir, entry);
      if (!entry.groups.includes(group)) entry.groups.push(group);
      for (const skill of projectGroup.skills) {
        const sources = (entry.sources[skill] ??= []);
        if (!sources.includes(group)) sources.push(group);
      }
    }
  }

  return [...wanted].map(([pinDir, { path, groups, sources }]) => ({
    groups,
    sources,
    path,
    pinDir,
    ...syncTarget(
      { vaultPath, targetDir: pinDir, targetName, coreSkillIds: Object.keys(sources), localVaultPaths },
      // Never adoptUnmarked: a pin directory is created only after its own approval.
      { dryRun: options.dryRun },
    ),
  }));
}

export const HOOK_MARKER = "# managed-by: skillmux sync --install-hook";
export const LEGACY_HOOK_MARKER = "# managed-by: skr sync --install-hook";

export interface InstallHookResult {
  installed: boolean;
}

export function installPostMergeHook(vaultPath: string): InstallHookResult {
  const hookPath = join(vaultPath, ".git", "hooks", "post-merge");

  if (existsSync(hookPath)) {
    const existing = readFileSync(hookPath, "utf-8");
    if (existing.includes(HOOK_MARKER) || existing.includes(LEGACY_HOOK_MARKER)) return { installed: false };
    throw new Error(`${hookPath} already exists and is not managed by skillmux — refusing to overwrite`);
  }

  const script = `#!/bin/sh\n${HOOK_MARKER}\nskillmux sync\n`;
  writeFileSync(hookPath, script);
  chmodSync(hookPath, 0o755);
  return { installed: true };
}

export interface TargetDrift {
  target: string;
  targetDir: string;
  /** The project groups feeding this directory; absent for an agent directory. */
  groups?: string[];
  added: string[];
  removed: string[];
}

export interface SyncDriftReport {
  /** Targets whose contents do not match what the manifest pins. */
  drifted: TargetDrift[];
  /** Targets a dry-run could not plan, e.g. an unadopted or collided directory. */
  unplannable: { target: string; targetDir: string; reason: string }[];
}

/**
 * Plans every sync this host would perform without touching the filesystem, so callers
 * can tell whether the manifest and the target directories still agree.
 *
 * `skillmux core pin --no-sync` and `skillmux agent add --no-sync` write config and stop, which leaves
 * the two out of step until someone remembers to run `skillmux sync`. Nothing surfaced
 * that gap before: `outdated` reports skills whose upstream moved on, which is a different
 * axis entirely. This is the planner behind both the `doctor` drift check and the
 * next-step hint those two commands print.
 *
 * A target directory that does not exist yet is reported as drifted rather than
 * unplannable — `sync` is what creates it, behind its own approval gate, so "this host
 * has never synced that target" is exactly the drift worth reporting.
 */
export function planSyncDrift(params: {
  vaultPath: string;
  targets: {
    name: string;
    dir: string;
    projectGroups: Record<string, ProjectGroupInput>;
  }[];
  localVaultPaths?: string[];
  coreSkillIds: string[];
}): SyncDriftReport {
  const { vaultPath, targets, coreSkillIds, localVaultPaths = [] } = params;
  const report: SyncDriftReport = { drifted: [], unplannable: [] };

  for (const target of targets) {
    const record = (drift: TargetDrift) => {
      if (drift.added.length > 0 || drift.removed.length > 0) report.drifted.push(drift);
    };
    try {
      const core = syncTarget(
        {
          vaultPath,
          targetDir: target.dir,
          targetName: target.name,
          coreSkillIds,
          localVaultPaths,
        },
        { dryRun: true, adoptUnmarked: true },
      );
      record({ target: target.name, targetDir: target.dir, added: core.added, removed: core.removed });

      for (const result of syncProjectTargets(
        {
          vaultPath,
          targetDir: target.dir,
          targetName: target.name,
          projectGroups: target.projectGroups,
          localVaultPaths,
        },
        { dryRun: true },
      )) {
        record({
          target: target.name,
          targetDir: result.pinDir,
          groups: result.groups,
          added: result.added,
          removed: result.removed,
        });
      }
    } catch (error) {
      report.unplannable.push({
        target: target.name,
        targetDir: target.dir,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return report;
}
