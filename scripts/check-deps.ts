/**
 * Fails when node_modules does not match bun.lock. A stale install makes the suite fail in
 * ways that look like regressions, so say what is wrong before running it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface DependencyMismatch {
  name: string;
  expected: string;
  installed: string | null;
}

type LockEntry = [string, unknown?, { os?: unknown; cpu?: unknown }?, ...unknown[]];
interface Lockfile {
  workspaces?: Record<string, Record<string, unknown>>;
  packages?: Record<string, LockEntry>;
}

function nameOf(spec: string): string {
  return spec.slice(0, spec.lastIndexOf("@"));
}

/** Where a lock entry lives: `a` is node_modules/a, and `a/b` is node_modules/a/node_modules/b. */
function installDir(root: string, key: string, packages: Record<string, LockEntry>): string {
  const name = nameOf(packages[key]![0]);
  if (key === name) return join(root, "node_modules", name);
  if (!key.endsWith(`/${name}`) || packages[key.slice(0, -(name.length + 1))] === undefined) {
    throw new Error(`cannot place ${key}`);
  }
  const parentKey = key.slice(0, -(name.length + 1));
  return join(installDir(root, parentKey, packages), "node_modules", name);
}

/**
 * Packages whose installed version differs from the lockfile, plus any direct dependency that
 * is missing. Other missing packages are not flagged, because optional and platform-specific
 * packages are legitimately absent on some machines.
 */
export function findMismatches(lockText: string, root: string): DependencyMismatch[] {
  const lock = Bun.JSONC.parse(lockText) as Lockfile;
  const packages = lock.packages ?? {};
  const direct = new Set<string>();
  for (const workspace of Object.values(lock.workspaces ?? {})) {
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
      for (const name of Object.keys((workspace[field] as Record<string, string> | undefined) ?? {})) direct.add(name);
    }
  }

  const mismatches: DependencyMismatch[] = [];
  for (const [key, entry] of Object.entries(packages)) {
    const spec = entry[0];
    const expected = spec.slice(spec.lastIndexOf("@") + 1);
    // Only registry packages carry a plain version. File, git and workspace specs do not.
    if (!/^\d/.test(expected) || spec.includes("@npm:")) continue;
    if (entry[2]?.os !== undefined || entry[2]?.cpu !== undefined) continue;
    let manifest: string;
    try {
      manifest = join(installDir(root, key, packages), "package.json");
    } catch {
      continue; // A lock entry shaped unlike the ones understood here must not break the whole run.
    }
    const installed = existsSync(manifest) ? (JSON.parse(readFileSync(manifest, "utf-8")).version as string) : null;
    if (installed === expected) continue;
    if (installed === null && !direct.has(key)) continue;
    mismatches.push({ name: key, expected, installed });
  }
  return mismatches;
}

/** The message to show for a stale install, or undefined when node_modules matches bun.lock. */
export function describeMismatches(mismatches: DependencyMismatch[]): string | undefined {
  if (mismatches.length === 0) return undefined;
  const lines = mismatches
    .slice(0, 10)
    .map((m) => `  ${m.name}: bun.lock wants ${m.expected}, installed ${m.installed ?? "nothing"}`);
  return (
    `node_modules does not match bun.lock (${mismatches.length} package(s)):\n${lines.join("\n")}\n` +
    "Run: bun install --frozen-lockfile"
  );
}

if (import.meta.main) {
  const root = process.cwd();
  const message = describeMismatches(findMismatches(await Bun.file(join(root, "bun.lock")).text(), root));
  if (message) {
    console.error(message);
    process.exit(1);
  }
}
