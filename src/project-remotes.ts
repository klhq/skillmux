// Reads here are synchronous on purpose: loadManifest, which resolves remotes, is synchronous, and
// sync, doctor and agent rehome all rely on that. Bun.file has no synchronous text read.
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homeDirectory } from "./config";

/**
 * A project's identity across machines: its git remote as `host/owner/name`, such as
 * `github.com/klhq/skillmux`. It names the same repository whatever the clone URL's form (ssh,
 * https, scp-like), user or port, and whatever directory the checkout sits in.
 */
const REMOTE_ID_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(\/[a-z0-9._~-]+){2,}$/;

/** How deep below a project root the scan looks for checkouts. */
export const PROJECT_SCAN_DEPTH = 4;

/** Whether a string is already a remote identity in canonical form. */
export function isRemoteId(value: string): boolean {
  return REMOTE_ID_PATTERN.test(value) && !value.endsWith(".git") && !value.split("/").some((part) => part === "." || part === "..");
}

/** Hosts that serve ssh on another name, mapped to the name their https URLs use. */
const SSH_HOST_ALIASES: Record<string, string> = {
  "ssh.github.com": "github.com",
  "altssh.gitlab.com": "gitlab.com",
  "altssh.bitbucket.org": "bitbucket.org",
};

/**
 * Rewrites the hosting services whose ssh and https URLs differ in more than scheme, so every
 * clone of one repository has one identity:
 * - Azure DevOps: `ssh.dev.azure.com/v3/org/project/repo`, `dev.azure.com/org/project/_git/repo`
 *   and the older `org.visualstudio.com/project/_git/repo` all become `dev.azure.com/org/project/repo`.
 * - Bitbucket Server and Data Center: https paths start with `scm/`, ssh paths do not.
 */
function canonicalForm(host: string, segments: string[]): [string, string[]] {
  host = SSH_HOST_ALIASES[host] ?? host;
  if ((host === "ssh.dev.azure.com" || host === "vs-ssh.visualstudio.com") && segments[0] === "v3") {
    return ["dev.azure.com", segments.slice(1)];
  }
  const gitIndex = segments.indexOf("_git");
  if (host === "dev.azure.com" && gitIndex >= 0) {
    return [host, [...segments.slice(0, gitIndex), ...segments.slice(gitIndex + 1)]];
  }
  const visualStudio = /^([a-z0-9-]+)\.visualstudio\.com$/.exec(host);
  if (visualStudio && gitIndex >= 0) {
    const project = segments.slice(0, gitIndex).filter((segment) => segment !== "defaultcollection");
    return ["dev.azure.com", [visualStudio[1]!, ...project, ...segments.slice(gitIndex + 1)]];
  }
  if (segments[0] === "scm" && segments.length >= 3) return [host, segments.slice(1)];
  return [host, segments];
}

/**
 * The identity a clone URL or a written identity names, or null when it names no shareable
 * remote (a local path or file:// URL, which differs on every machine).
 */
export function normalizeRemote(raw: string): string | null {
  const value = raw.trim();
  let host: string;
  let path: string;
  const scpLike = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(value);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (!["http:", "https:", "ssh:", "git:", "git+ssh:", "ssh+git:"].includes(url.protocol)) return null;
    host = url.hostname;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
  } else if (scpLike && !value.startsWith("-")) {
    host = scpLike[1]!;
    path = scpLike[2]!;
  } else if (/^[^/\s@:]+\.[^/\s@:]+\//.test(value)) {
    // Already written as host/owner/name.
    [host, path] = [value.slice(0, value.indexOf("/")), value.slice(value.indexOf("/"))];
  } else {
    return null;
  }
  const segments = path
    .replace(/\.git\/?$/i, "")
    .toLowerCase()
    .split("/")
    .filter((segment) => segment.length > 0);
  const [canonicalHost, canonicalSegments] = canonicalForm(host.toLowerCase(), segments);
  const id = [canonicalHost, ...canonicalSegments].join("/");
  return isRemoteId(id) ? id : null;
}

/** A file's text, or null when it cannot be read: one unreadable file must not stop a scan. */
function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * The file holding a checkout's config: `.git/config`, or for a linked worktree or a submodule,
 * the config in the directory its `.git` file points to (or that one's common directory).
 */
function gitConfigPath(dir: string): string | null {
  const dotGit = join(dir, ".git");
  let stats;
  try {
    stats = statSync(dotGit);
  } catch {
    return null;
  }
  if (stats.isDirectory()) return join(dotGit, "config");
  if (!stats.isFile()) return null;
  const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readText(dotGit) ?? "");
  if (!pointer) return null;
  const gitDir = isAbsolute(pointer[1]!) ? pointer[1]! : resolve(dir, pointer[1]!);
  const commonDir = readText(join(gitDir, "commondir"))?.trim();
  return join(commonDir ? resolve(gitDir, commonDir) : gitDir, "config");
}

/**
 * The git directory a checkout shares with its linked worktrees, or null outside a checkout. A
 * main checkout and every worktree added from it give the same directory.
 */
export function gitCommonDir(dir: string): string | null {
  const configPath = gitConfigPath(dir);
  return configPath === null ? null : dirname(configPath);
}

/** Whether a directory is the top of a git checkout. */
export function isGitCheckout(dir: string): boolean {
  return gitConfigPath(dir) !== null;
}

/** One `key = value` entry of a git config file, with the section it sits in. */
interface ConfigEntry {
  section: string;
  subsection: string | null;
  key: string;
  value: string;
}

function parseGitConfig(text: string): ConfigEntry[] {
  const entries: ConfigEntry[] = [];
  let section = "";
  let subsection: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[\s*([^\s\]"]+)(?:\s+"([^"]*)")?\s*\]/.exec(line);
    if (header) {
      section = header[1]!.toLowerCase();
      subsection = header[2] ?? null;
      continue;
    }
    const entry = /^\s*([a-z][a-z0-9-]*)\s*=\s*"?([^"]*?)"?\s*$/i.exec(line);
    if (entry) entries.push({ section, subsection, key: entry[1]!.toLowerCase(), value: entry[2]! });
  }
  return entries;
}

/** `[url "<base>"] insteadOf = <prefix>` rules, longest prefix first, as git applies them. */
type UrlRewrite = { prefix: string; base: string };

function urlRewrites(entries: ConfigEntry[]): UrlRewrite[] {
  return entries
    .filter((entry) => entry.section === "url" && entry.subsection !== null && entry.key === "insteadof")
    .map((entry) => ({ prefix: entry.value, base: entry.subsection! }));
}

/** The insteadOf rules in this user's global git config, which apply to every checkout. */
export function globalUrlRewrites(home = homeDirectory()): UrlRewrite[] {
  const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config");
  return [join(home, ".gitconfig"), join(xdg, "git", "config")].flatMap((path) => {
    const text = readText(path);
    return text === null ? [] : urlRewrites(parseGitConfig(text));
  });
}

function applyRewrites(url: string, rewrites: UrlRewrite[]): string {
  const match = rewrites
    .filter((rewrite) => rewrite.prefix.length > 0 && url.startsWith(rewrite.prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
  return match ? match.base + url.slice(match.prefix.length) : url;
}

/**
 * A checkout's remotes by name, as identities, read from its git config without running git. A
 * URL is rewritten by insteadOf rules first, as git does, so an alias such as `gh:owner/repo`
 * names the same remote as the URL it stands for.
 */
function namedRemotes(dir: string, globalRewrites: UrlRewrite[] = globalUrlRewrites()): { name: string; id: string }[] {
  const configPath = gitConfigPath(dir);
  const text = configPath ? readText(configPath) : null;
  if (text === null) return [];
  const entries = parseGitConfig(text);
  const rewrites = [...urlRewrites(entries), ...globalRewrites];
  return entries.flatMap((entry) => {
    if (entry.section !== "remote" || entry.subsection === null || entry.key !== "url") return [];
    const id = normalizeRemote(applyRewrites(entry.value, rewrites));
    return id ? [{ name: entry.subsection, id }] : [];
  });
}

/** The remote identities of a checkout's remotes. */
export function checkoutRemotes(dir: string, globalRewrites?: UrlRewrite[]): string[] {
  return [...new Set(namedRemotes(dir, globalRewrites).map((remote) => remote.id))].sort();
}

/**
 * The remote that names a checkout: `origin`, or its only remote. Null when it has none, or
 * several and none called origin, since picking one would be a guess.
 */
export function preferredRemote(dir: string): string | null {
  const remotes = namedRemotes(dir);
  const origin = remotes.find((remote) => remote.name === "origin");
  if (origin) return origin.id;
  const ids = [...new Set(remotes.map((remote) => remote.id))];
  return ids.length === 1 ? ids[0]! : null;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether findCheckouts would reach this checkout from one of the roots. */
export function reachableFromRoots(dir: string, roots: readonly string[], depth = PROJECT_SCAN_DEPTH): boolean {
  const target = resolve(dir);
  return roots.some((root) => {
    const base = resolve(root);
    const rel = relative(base, target);
    if (rel.startsWith("..") || isAbsolute(rel)) return false;
    const segments = rel === "" ? [] : rel.split(sep);
    if (segments.length > depth) return false;
    if (segments.some((segment) => segment.startsWith(".") || segment === "node_modules")) return false;
    for (let i = 0; i < segments.length; i++) {
      // The scan stops at a checkout, so one between the root and this directory hides it.
      if (isGitCheckout(join(base, ...segments.slice(0, i)))) return false;
      // The scan follows no symlink below a root.
      if (isSymlink(join(base, ...segments.slice(0, i + 1)))) return false;
    }
    return true;
  });
}

/**
 * Finds every checkout below the roots and indexes it by each of its remotes. The scan stops at a
 * checkout (nested ones are not searched), skips hidden directories and node_modules, follows no
 * symlinks below a root, and goes at most PROJECT_SCAN_DEPTH levels below a root. A directory it
 * cannot read is skipped.
 */
export function findCheckouts(
  roots: readonly string[],
  options: { depth?: number; home?: string } = {},
): Map<string, string[]> {
  const depth = options.depth ?? PROJECT_SCAN_DEPTH;
  const rewrites = globalUrlRewrites(options.home);
  const byRemote = new Map<string, Set<string>>();
  const visit = (dir: string, level: number) => {
    if (isGitCheckout(dir)) {
      for (const id of checkoutRemotes(dir, rewrites)) {
        const found = byRemote.get(id) ?? new Set<string>();
        found.add(dir);
        byRemote.set(id, found);
      }
      return;
    }
    if (level >= depth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
      visit(join(dir, entry.name), level + 1);
    }
  };
  for (const root of new Set(roots)) visit(resolve(root), 0);
  return new Map([...byRemote].map(([id, dirs]) => [id, [...dirs].sort()]));
}
