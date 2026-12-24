import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type PinIgnoreStatus =
  /** Git already ignores the directory, through a global ignore, .gitignore or an earlier exclude entry. */
  | "ignored"
  /** The directory was added to the clone's .git/info/exclude. */
  | "excluded"
  /** A dry run found the directory unignored and would add it. */
  | "would_exclude"
  /** The directory holds tracked files, so the repo commits its own skills there. */
  | "tracked"
  /** The path is not inside a git work tree. */
  | "not_git"
  /** Git or the filesystem failed, so the directory was neither inspected nor changed. Best effort: sync carries on. */
  | "error";

function git(cwd: string, args: string[]): { code: number | null; out: string } {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, out: result.stdout.toString() };
}

/** Where `relDir` sits relative to the work tree root, or undefined outside a work tree. */
function workTreePrefix(repoPath: string): string | undefined {
  if (!existsSync(repoPath)) return undefined;
  const inside = git(repoPath, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.out.trim() !== "true") return undefined;
  return git(repoPath, ["rev-parse", "--show-prefix"]).out.trim();
}

/**
 * Reports whether git ignores a project's pin directory. `relDir` is the pin directory
 * relative to `repoPath`, for example ".claude/skills". Runs no write.
 */
export function inspectPinIgnore(
  repoPath: string,
  relDir: string,
): Exclude<PinIgnoreStatus, "excluded" | "would_exclude"> | "unignored" {
  const prefix = workTreePrefix(repoPath);
  if (prefix === undefined) return "not_git";
  // The trailing slash makes check-ignore treat the path as a directory even before it exists,
  // so directory-only patterns such as "**/.claude/skills/" match.
  // Exit 1 means "not ignored". Anything else, such as 128 for a path beyond a symlink, is a
  // failure, and a failure must not be read as an invitation to write an exclude entry.
  const check = git(repoPath, ["check-ignore", "-q", `${relDir}/`]);
  if (check.code === 0) return "ignored";
  if (check.code !== 1) return "error";
  const tracked = git(repoPath, ["ls-files", "--", `:(literal)${relDir}`]);
  if (tracked.code !== 0) return "error";
  return tracked.out.trim() !== "" ? "tracked" : "unignored";
}

/**
 * Keeps a project's pin directory out of `git status` without any global setup. The entry
 * goes into the clone's own `.git/info/exclude`, which is never committed. A repo that
 * tracks files in the directory is left alone, and so is a path outside git.
 */
export function ensurePinIgnored(
  repoPath: string,
  relDir: string,
  options: { dryRun?: boolean } = {},
): PinIgnoreStatus {
  const status = inspectPinIgnore(repoPath, relDir);
  if (status !== "unignored") return status;
  if (options.dryRun) return "would_exclude";

  try {
    const prefix = workTreePrefix(repoPath) ?? "";
    const gitPath = git(repoPath, ["rev-parse", "--git-path", "info/exclude"]);
    if (gitPath.code !== 0 || gitPath.out.trim() === "") return "error";
    // Relative to the repo on every git version, so resolve it rather than ask for an absolute path.
    const excludeFile = resolve(repoPath, gitPath.out.trim());
    const entry = `/${escapeGitignore(`${prefix}${relDir}`)}/`;
    mkdirSync(dirname(excludeFile), { recursive: true });
    const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf-8") : "";
    const lead = existing === "" || existing.endsWith("\n") ? "" : "\n";
    appendFileSync(excludeFile, `${lead}${entry}\n`);
    return "excluded";
  } catch {
    return "error";
  }
}

/** Escapes characters a gitignore pattern would read as syntax, so the entry matches the literal path. */
function escapeGitignore(path: string): string {
  return path.replace(/[\\[\]*?]/g, "\\$&").replace(/^[!#]/, "\\$&").replace(/ +$/, (spaces) => spaces.replace(/ /g, "\\ "));
}
