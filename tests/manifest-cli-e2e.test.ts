import { afterEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI_PATH = join(process.cwd(), "src/cli.ts");
// The staged model bundle. Without it, each fresh HOME downloads the model from HuggingFace.
const MODELS_DIR = join(import.meta.dir, "..", ".models");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Machine {
  home: string;
  repo: string;
  run(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

/** A vault, config and HOME in a temporary directory, with the CLI spawned against them. */
function machine(manifest: (home: string) => string, options: { repoExists?: boolean; skills?: string[] } = {}): Machine {
  const root = mkdtempSync(join(tmpdir(), "skillmux-manifest-e2e-"));
  roots.push(root);
  const home = join(root, "home");
  const vault = join(root, "vault");
  const repo = join(home, "code", "repo1");
  for (const id of options.skills ?? ["demo-skill"]) {
    mkdirSync(join(vault, id), { recursive: true });
    writeFileSync(join(vault, id, "SKILL.md"), `---\nname: ${id}\ndescription: A demo.\n---\nBody\n`);
  }
  writeFileSync(join(vault, "skillmux.toml"), manifest(home));
  if (options.repoExists !== false) mkdirSync(repo, { recursive: true });
  else mkdirSync(home, { recursive: true });
  const configPath = join(root, "config.toml");
  writeFileSync(
    configPath,
    `vault_path = "${vault}"\nstate_dir = "${join(root, "state")}"\nagents = ["claude-code"]\n`,
  );
  return {
    home,
    repo,
    async run(args) {
      const proc = Bun.spawn(["bun", CLI_PATH, ...args], {
        env: { ...process.env, HOME: home, SKILLMUX_CONFIG: configPath, SKILLMUX_MODELS_DIR: MODELS_DIR },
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

const tildeManifest = (extra = "") =>
  () =>
    `${extra}[core]\nskills = []\n\n[project.go]\npaths = ["~/code/repo1"]\nskills = ["demo-skill"]\nagents = ["claude-code"]\n`;

describe("a ~ project path reaches every command that reads the manifest", () => {
  test("sync --dry-run lists the project directory", async () => {
    const m = machine(tildeManifest());
    const result = await m.run(["sync", "--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("~/code/repo1/.claude/skills (go)\n  + demo-skill\n");
  });

  test("agent rehome plans the marker in the project directory", async () => {
    const m = machine(tildeManifest());
    expect((await m.run(["sync", "--yes"])).exitCode).toBe(0);
    const result = await m.run(["agent", "rehome", "--dry-run", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).data.marker_paths).toContain(join(m.repo, ".claude", "skills", ".skillmux"));
  });

  test("doctor counts the path as present", async () => {
    const m = machine(tildeManifest());
    const result = await m.run(["doctor", "--json"]);
    const check = JSON.parse(result.stdout).data.checks.find((c: { name: string }) => c.name === "project_paths");
    expect(check).toEqual({ name: "project_paths", ok: true, detail: "resolved on this host: go 1/1" });
  });
});

describe("a project group that resolves to nothing", () => {
  test("sync warns, since it would otherwise succeed while touching no project", async () => {
    const m = machine(tildeManifest(), { repoExists: false });
    const result = await m.run(["sync", "--yes"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("none of the project paths");
  });

  test("doctor fails the project_paths check", async () => {
    const m = machine(tildeManifest(), { repoExists: false });
    const result = await m.run(["doctor", "--json"]);
    const check = JSON.parse(result.stdout).data.checks.find((c: { name: string }) => c.name === "project_paths");
    expect(check).toMatchObject({ ok: false, failure_kind: "configuration" });
    expect(check.detail).toContain("go 0/1");
  });
});

describe("requires", () => {
  test("a binary older than the manifest requires refuses to run and names the version", async () => {
    const m = machine(tildeManifest('requires = ">=999.0.0"\n\n'));
    const result = await m.run(["sync", "--dry-run"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('requires skillmux >=999.0.0');
  });

  test("a satisfied requirement changes nothing", async () => {
    const m = machine(tildeManifest('requires = ">=1.0.0"\n\n'));
    const result = await m.run(["sync", "--dry-run"]);
    expect(result.exitCode).toBe(0);
  });
});

describe("a project path that belongs to several groups", () => {
  const manifest = () =>
    [
      "[core]\nskills = []",
      '[project.go]\npaths = ["~/code/repo1"]\nskills = ["go-practice"]\nagents = ["claude-code"]',
      '[project.rust]\npaths = ["~/code/repo1"]\nskills = ["rust-practice"]\nagents = ["claude-code"]',
    ].join("\n\n") + "\n";
  const skills = ["go-practice", "rust-practice"];

  test("sync pins the union into one directory and keeps it on the next run", async () => {
    const m = machine(manifest, { skills });
    const first = await m.run(["sync", "--yes", "--json"]);
    expect(first.exitCode).toBe(0);
    const project = JSON.parse(first.stdout).data.dirs.flatMap((d: { projects?: unknown[] }) => d.projects ?? []);
    expect(project).toHaveLength(1);
    expect(project[0]).toMatchObject({
      groups: ["go", "rust"],
      sources: { "go-practice": ["go"], "rust-practice": ["rust"] },
    });
    for (const id of skills) expect(lstatSync(join(m.repo, ".claude", "skills", id)).isDirectory()).toBe(true);

    const second = await m.run(["sync", "--yes", "--json"]);
    const again = JSON.parse(second.stdout).data.dirs.flatMap((d: { projects?: unknown[] }) => d.projects ?? []);
    expect(again[0]).toMatchObject({ added: [], removed: [] });
  });

  test("sync --dry-run names the group behind each link", async () => {
    const m = machine(manifest, { skills });
    const result = await m.run(["sync", "--dry-run"]);
    expect(result.stdout).toContain("~/code/repo1/.claude/skills (go, rust)\n");
    expect(result.stdout).toContain("go-practice (go)");
    expect(result.stdout).toContain("rust-practice (rust)");
  });

  test("agent rehome plans a shared pin directory once", async () => {
    const m = machine(manifest, { skills });
    await m.run(["sync", "--yes"]);
    const result = await m.run(["agent", "rehome", "--dry-run", "--json"]);
    const markers: string[] = JSON.parse(result.stdout).data.marker_paths;
    const pinMarker = join(m.repo, ".claude", "skills", ".skillmux");
    expect(markers.filter((path) => path === pinMarker)).toHaveLength(1);
    expect(new Set(markers).size).toBe(markers.length);
  });

  test("doctor reports no drift once synced, and names every group when it has drifted", async () => {
    const m = machine(manifest, { skills });
    const drifted = await m.run(["doctor", "--json"]);
    const detail = (r: { stdout: string }) =>
      JSON.parse(r.stdout).data.checks.find((c: { name: string }) => c.name === "sync_drift").detail as string;
    expect(detail(drifted)).toContain("[project.go, project.rust]");
    await m.run(["sync", "--yes"]);
    expect(detail(await m.run(["doctor", "--json"]))).toBe("agent directories match the manifest");
  });
});
