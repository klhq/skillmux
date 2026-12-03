import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectPathsCheck } from "../src/doctor";
import { loadManifest, parseManifest, serializeManifest, summarizeProjectPaths, updateProjectRemotes } from "../src/manifest";
import {
  checkoutRemotes,
  findCheckouts,
  normalizeRemote,
  preferredRemote,
  reachableFromRoots,
} from "../src/project-remotes";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skillmux-remotes-"));
  dirs.push(dir);
  return dir;
}

/** A checkout with the given remotes, written as git writes .git/config. */
function checkout(dir: string, remotes: Record<string, string>): string {
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(
    join(dir, ".git", "config"),
    [
      "[core]",
      "\trepositoryformatversion = 0",
      ...Object.entries(remotes).flatMap(([name, url]) => [`[remote "${name}"]`, `\turl = ${url}`, `\tfetch = +refs/heads/*:refs/remotes/${name}/*`]),
      '[branch "main"]',
      "\tremote = origin",
      "",
    ].join("\n"),
  );
  return dir;
}

describe("normalizing a remote", () => {
  test("every form of one clone URL names the same remote", () => {
    for (const url of [
      "git@github.com:klhq/skillmux.git",
      "https://github.com/klhq/skillmux.git",
      "https://user:token@GitHub.com/KLHQ/skillmux/",
      "ssh://git@github.com:22/klhq/skillmux.git",
      "git+ssh://git@github.com/klhq/skillmux",
      "github.com/klhq/skillmux",
    ]) {
      expect(normalizeRemote(url)).toBe("github.com/klhq/skillmux");
    }
  });

  test("maps hosting services whose ssh and https paths differ to one form", () => {
    for (const url of [
      "https://dev.azure.com/org/proj/_git/repo",
      "https://org@dev.azure.com/org/proj/_git/repo",
      "git@ssh.dev.azure.com:v3/org/proj/repo",
      "https://org.visualstudio.com/proj/_git/repo",
      "https://org.visualstudio.com/DefaultCollection/proj/_git/repo",
      "org@vs-ssh.visualstudio.com:v3/org/proj/repo",
    ]) {
      expect(normalizeRemote(url)).toBe("dev.azure.com/org/proj/repo");
    }
    expect(normalizeRemote("https://git.corp.example/scm/team/repo.git")).toBe("git.corp.example/team/repo");
    expect(normalizeRemote("ssh://git@git.corp.example:7999/team/repo.git")).toBe("git.corp.example/team/repo");
    expect(normalizeRemote("ssh://git@ssh.github.com:443/klhq/skillmux.git")).toBe("github.com/klhq/skillmux");
  });

  test("keeps the host and nested groups, and refuses what names no shared remote", () => {
    expect(normalizeRemote("ssh://git@git.example.org:2222/team/sub/repo.git")).toBe("git.example.org/team/sub/repo");
    expect(normalizeRemote("file:///srv/git/repo.git")).toBeNull();
    expect(normalizeRemote("/srv/git/repo.git")).toBeNull();
    expect(normalizeRemote("../repo")).toBeNull();
    expect(normalizeRemote("github.com/only-owner")).toBeNull();
    expect(normalizeRemote("-oProxyCommand=x@host:a/b")).toBeNull();
  });
});

describe("reading a checkout's remotes", () => {
  test("prefers origin, and refuses to guess between other remotes", () => {
    const root = tempDir();
    const fork = checkout(join(root, "fork"), { upstream: "git@github.com:klhq/skillmux.git", origin: "git@github.com:me/skillmux.git" });
    expect(checkoutRemotes(fork)).toEqual(["github.com/klhq/skillmux", "github.com/me/skillmux"]);
    expect(preferredRemote(fork)).toBe("github.com/me/skillmux");
    const two = checkout(join(root, "two"), { a: "git@github.com:x/a.git", b: "git@github.com:x/b.git" });
    expect(preferredRemote(two)).toBeNull();
    const one = checkout(join(root, "one"), { upstream: "git@github.com:x/a.git" });
    expect(preferredRemote(one)).toBe("github.com/x/a");
  });

  test("applies insteadOf rules from the checkout and the global git config, as git does", () => {
    const home = tempDir();
    writeFileSync(join(home, ".gitconfig"), '[url "git@github.com:"]\n\tinsteadOf = gh:\n');
    const repo = checkout(join(home, "repo"), { origin: "gh:klhq/skillmux", upstream: "work:team/tool" });
    writeFileSync(
      join(repo, ".git", "config"),
      readFileSync(join(repo, ".git", "config"), "utf8") + '[url "https://git.corp.example/"]\n\tinsteadOf = work:\n',
    );
    expect(findCheckouts([home], { home }).get("github.com/klhq/skillmux")).toEqual([repo]);
    expect(findCheckouts([home], { home }).get("git.corp.example/team/tool")).toEqual([repo]);
  });

  test("a linked worktree reads its main checkout's remotes", () => {
    const root = tempDir();
    checkout(join(root, "main"), { origin: "git@github.com:klhq/skillmux.git" });
    const gitDir = join(root, "main", ".git", "worktrees", "feature");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, "commondir"), "../..\n");
    mkdirSync(join(root, "feature"));
    writeFileSync(join(root, "feature", ".git"), `gitdir: ${gitDir}\n`);
    expect(checkoutRemotes(join(root, "feature"))).toEqual(["github.com/klhq/skillmux"]);
  });
});

describe("finding checkouts under project roots", () => {
  test("finds every clone of a remote, and skips what the scan should not enter", () => {
    const root = tempDir();
    const url = "git@github.com:klhq/skillmux.git";
    checkout(join(root, "a", "skillmux"), { origin: url });
    checkout(join(root, "b", "c", "renamed"), { origin: url });
    checkout(join(root, ".hidden", "x"), { origin: url });
    checkout(join(root, "node_modules", "x"), { origin: url });
    checkout(join(root, "1", "2", "3", "4", "5"), { origin: url });
    checkout(join(root, "outer"), { origin: "git@github.com:klhq/outer.git" });
    checkout(join(root, "outer", "vendor", "inner"), { origin: url });
    const found = findCheckouts([root]);
    expect(found.get("github.com/klhq/skillmux")).toEqual([join(root, "a", "skillmux"), join(root, "b", "c", "renamed")]);
    expect(found.get("github.com/klhq/outer")).toEqual([join(root, "outer")]);
    for (const dir of [join(root, "a", "skillmux"), join(root, "b", "c", "renamed"), join(root, "outer")]) {
      expect(reachableFromRoots(dir, [root])).toBe(true);
    }
    for (const dir of [join(root, ".hidden", "x"), join(root, "node_modules", "x"), join(root, "1", "2", "3", "4", "5"), join(root, "outer", "vendor", "inner")]) {
      expect(reachableFromRoots(dir, [root])).toBe(false);
    }
    expect(reachableFromRoots("/elsewhere/repo", [root])).toBe(false);
  });

  test("a checkout reached through a symlink is neither found nor counted as reachable", () => {
    const root = tempDir();
    const outside = checkout(join(tempDir(), "app"), { origin: "git@github.com:a/app.git" });
    symlinkSync(outside, join(root, "app"));
    expect(findCheckouts([root]).size).toBe(0);
    expect(reachableFromRoots(join(root, "app"), [root])).toBe(false);
  });

  test("an unreadable .git file is skipped instead of failing the scan", () => {
    if (process.getuid?.() === 0) return; // root reads any file
    const root = tempDir();
    checkout(join(root, "ok"), { origin: "git@github.com:a/ok.git" });
    mkdirSync(join(root, "locked"));
    writeFileSync(join(root, "locked", ".git"), "gitdir: /somewhere\n");
    chmodSync(join(root, "locked", ".git"), 0o000);
    try {
      expect(findCheckouts([root]).get("github.com/a/ok")).toEqual([join(root, "ok")]);
    } finally {
      chmodSync(join(root, "locked", ".git"), 0o600);
    }
  });
});

describe("a manifest that names projects by remote", () => {
  const toml = (remotes: string) =>
    `[core]\nskills = []\n\n[project.go]\npaths = []\nremotes = ${remotes}\nskills = []\nagents = ["claude-code"]\n`;

  test("a group keeps its checkout through a rename", () => {
    const root = tempDir();
    checkout(join(root, "skillmux"), { origin: "https://github.com/klhq/skillmux" });
    const before = loadManifest(toml('["github.com/klhq/skillmux"]'), { projectRoots: [root] });
    expect(before.project!.go!.paths).toEqual([join(root, "skillmux")]);
    renameSync(join(root, "skillmux"), join(root, "router"));
    const after = loadManifest(toml('["github.com/klhq/skillmux"]'), { projectRoots: [root] });
    expect(after.project!.go!.paths).toEqual([join(root, "router")]);
    expect(after.locations.go).toEqual({ paths: [], remotes: { "github.com/klhq/skillmux": [join(root, "router")] } });
  });

  test("a directory a path and a remote both reach is listed once", () => {
    const root = tempDir();
    const repo = checkout(join(root, "repo"), { origin: "git@github.com:klhq/skillmux.git" });
    const manifest = loadManifest(
      `[core]\nskills = []\n\n[project.go]\npaths = ["${repo}/"]\nremotes = ["github.com/klhq/skillmux"]\nskills = []\nagents = []\n`,
      { projectRoots: [root] },
    );
    expect(manifest.project!.go!.paths).toEqual([`${repo}/`]);
  });

  test("expands ~ in project roots against the machine's home", () => {
    const home = tempDir();
    checkout(join(home, "code", "repo"), { origin: "git@github.com:klhq/skillmux.git" });
    const manifest = loadManifest(toml('["github.com/klhq/skillmux"]'), { home, projectRoots: ["~/code"] });
    expect(manifest.project!.go!.paths).toEqual([join(home, "code", "repo")]);
  });

  test("a remote must be written in canonical form", () => {
    expect(() => parseManifest(toml('["git@github.com:klhq/skillmux.git"]'))).toThrow("host/owner/name in lowercase");
    expect(() => parseManifest(toml('["GitHub.com/klhq/skillmux"]'))).toThrow("host/owner/name in lowercase");
  });

  test("remotes are written only when a group has some, so other manifests keep their bytes", () => {
    const plain = `[core]\nskills = []\n\n[project.go]\npaths = ["/x"]\nskills = []\nagents = []\n`;
    expect(serializeManifest(parseManifest(plain))).toBe(plain);
    const added = updateProjectRemotes(parseManifest(plain), "go", { add: ["github.com/klhq/skillmux"] });
    expect(serializeManifest(added)).toContain('paths = ["/x"]\nremotes = ["github.com/klhq/skillmux"]\n');
    expect(serializeManifest(updateProjectRemotes(added, "go", { remove: ["github.com/klhq/skillmux"] }))).toBe(plain);
    expect(() => updateProjectRemotes(added, "go", { remove: ["github.com/x/y"] })).toThrow("is not in [project.go].remotes");
  });

  test("doctor names what does not resolve, fails without project roots, and points out paths a remote could replace", () => {
    const root = tempDir();
    const listed = checkout(join(root, "listed"), { origin: "git@github.com:klhq/listed.git" });
    const manifestToml =
      `[core]\nskills = []\n\n[project.go]\npaths = ["${listed}", "/no/such/path"]\n` +
      `remotes = ["github.com/klhq/missing"]\nskills = []\nagents = []\n`;
    const manifest = loadManifest(manifestToml, { projectRoots: [root] });
    expect(summarizeProjectPaths(manifest)).toEqual([
      { group: "go", configured: 3, present: 1, missing_paths: ["/no/such/path"], missing_remotes: ["github.com/klhq/missing"] },
    ]);
    const check = projectPathsCheck(manifest)!;
    expect(check.ok).toBe(true);
    expect(check.detail).toContain("not on this host: go: path /no/such/path, go: remote github.com/klhq/missing");
    expect(check.detail).toContain(`could be listed by remote, to survive a rename or another layout (skillmux project add-remote): ${listed} (github.com/klhq/listed)`);
    // Without roots the remote cannot match, but the listed path still resolves, so it is a note.
    const noRoots = projectPathsCheck(loadManifest(manifestToml, { projectRoots: [] }))!;
    expect(noRoots.ok).toBe(true);
    expect(noRoots.detail).toContain("sets no project_roots");
    // Advice to list a remote is given only where the roots would then find the checkout.
    expect(noRoots.detail).not.toContain("could be listed by remote");
    const onlyRemote = `[core]\nskills = []\n\n[project.go]\nremotes = ["github.com/klhq/missing"]\nskills = []\nagents = []\n`;
    expect(projectPathsCheck(loadManifest(onlyRemote, { projectRoots: [] }))).toMatchObject({ ok: false, failure_kind: "configuration" });
    // A group this machine does not sync does not count.
    expect(projectPathsCheck(loadManifest(manifestToml, { projectRoots: [] }), [])!.detail).not.toContain("project_roots");
  });

  test("doctor suggests a checkout's origin, and nothing when it is already listed", () => {
    const root = tempDir();
    const fork = checkout(join(root, "fork"), { origin: "git@github.com:me/fork.git", upstream: "git@github.com:org/proj.git" });
    const toml = (remotes: string) =>
      `[core]\nskills = []\n\n[project.go]\npaths = ["${fork}"]\nremotes = ${remotes}\nskills = []\nagents = []\n`;
    expect(projectPathsCheck(loadManifest(toml("[]"), { projectRoots: [root] }))!.detail).toContain(`${fork} (github.com/me/fork)`);
    expect(projectPathsCheck(loadManifest(toml('["github.com/me/fork"]'), { projectRoots: [root] }))!.detail).not.toContain("could be listed");
  });
});

describe("the CLI with project remotes", () => {
  const CLI_PATH = join(process.cwd(), "src/cli.ts");

  function machine(options: { projectRoots?: boolean | string } = {}) {
    const root = tempDir();
    const home = join(root, "home");
    const vault = join(root, "vault");
    mkdirSync(join(vault, "demo-skill"), { recursive: true });
    writeFileSync(join(vault, "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: A demo.\n---\nBody\n");
    writeFileSync(join(vault, "skillmux.toml"), "[core]\nskills = []\n");
    const repo = checkout(join(home, "code", "billing"), { origin: "git@github.com:acme/billing.git" });
    const configPath = join(root, "config.toml");
    writeFileSync(
      configPath,
      `vault_path = "${vault}"\nstate_dir = "${join(root, "state")}"\nagents = ["claude-code"]\n` +
        (options.projectRoots === false ? "" : `project_roots = ["${typeof options.projectRoots === "string" ? options.projectRoots : "~/code"}"]\n`),
    );
    return {
      home,
      repo,
      manifest: () => readFileSync(join(vault, "skillmux.toml"), "utf8"),
      async run(args: string[], cwd?: string) {
        const proc = Bun.spawn(["bun", CLI_PATH, ...args], {
          cwd,
          env: { ...process.env, HOME: home, SKILLMUX_CONFIG: configPath },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { exitCode, stdout, stderr };
      },
    };
  }

  test("project init records a checkout under project_roots by remote, and sync pins it after a rename", async () => {
    const m = machine();
    const init = await m.run(["project", "init", m.repo, "--name", "billing", "--skill", "demo-skill", "--yes", "--no-sync"]);
    expect(init.exitCode).toBe(0);
    expect(m.manifest()).toContain('paths = []\nremotes = ["github.com/acme/billing"]');
    const renamed = join(m.home, "code", "billing-service");
    renameSync(m.repo, renamed);
    const sync = await m.run(["sync", "--yes"]);
    expect(sync.exitCode).toBe(0);
    expect(lstatSync(join(renamed, ".claude", "skills", "demo-skill")).isSymbolicLink()).toBe(true);
  });

  test("without project_roots, project init records the path", async () => {
    const m = machine({ projectRoots: false });
    expect((await m.run(["project", "init", m.repo, "--name", "billing", "--yes", "--no-sync"])).exitCode).toBe(0);
    expect(m.manifest()).toContain(`paths = ["${m.repo}"]`);
    expect(m.manifest()).not.toContain("remotes =");
  });

  test("add-remote takes the current checkout or a URL, and remove-remote takes it back", async () => {
    const m = machine();
    const notRepo = join(m.home, "plain");
    mkdirSync(notRepo);
    // A plain directory is recorded by path, which creates the group.
    expect((await m.run(["project", "init", notRepo, "--name", "billing", "--yes", "--no-sync"])).exitCode).toBe(0);
    const fromDir = await m.run(["project", "add-remote", "billing", "--yes", "--json"], m.repo);
    expect(fromDir.exitCode).toBe(0);
    expect(JSON.parse(fromDir.stdout).data.remote).toBe("github.com/acme/billing");
    // The first remote in the manifest says older machines need an upgrade.
    expect(JSON.parse(fromDir.stdout).data.notes.join(" ")).toContain("set requires");
    expect((await m.run(["project", "add-remote", "billing", "https://github.com/acme/ledger.git", "--yes"])).exitCode).toBe(0);
    expect(m.manifest()).toContain('remotes = ["github.com/acme/billing", "github.com/acme/ledger"]');
    const show = await m.run(["project", "show", "billing"]);
    expect(show.stdout).toContain("remotes: github.com/acme/billing, github.com/acme/ledger");
    expect((await m.run(["project", "remove-remote", "billing", "github.com/acme/ledger", "--yes"])).exitCode).toBe(0);
    expect(m.manifest()).toContain('remotes = ["github.com/acme/billing"]');
    const refused = await m.run(["project", "add-remote", "billing", notRepo, "--yes"]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("is not the top of a git checkout");
    expect(existsSync(notRepo)).toBe(true);
  });

  test("a relative directory that looks like host/owner/name is read as a checkout", async () => {
    const m = machine();
    const plain = join(m.home, "plain");
    mkdirSync(plain);
    expect((await m.run(["project", "init", plain, "--name", "web", "--yes", "--no-sync"])).exitCode).toBe(0);
    checkout(join(m.home, "sites.d", "acme", "web"), { origin: "git@github.com:acme/web.git" });
    const result = await m.run(["project", "add-remote", "web", "sites.d/acme/web", "--yes", "--json"], m.home);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).data.remote).toBe("github.com/acme/web");
  });

  test("project init records a checkout under a symlinked directory by path, since the scan would not find it", async () => {
    const m = machine();
    const outside = tempDir();
    checkout(join(outside, "app"), { origin: "git@github.com:acme/app.git" });
    symlinkSync(outside, join(m.home, "code", "linked"));
    const init = await m.run(["project", "init", join(m.home, "code", "linked", "app"), "--name", "app", "--yes", "--no-sync"]);
    expect(init.exitCode).toBe(0);
    expect(m.manifest()).not.toContain("remotes =");
  });

  test("a relative project root is refused", async () => {
    const m = machine({ projectRoots: "code" });
    const result = await m.run(["sync", "--yes"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr + result.stdout).toContain("project_roots entries must be absolute");
  });
});
