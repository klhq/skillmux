import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI_PATH = join(process.cwd(), "src/cli.ts");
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
function machine(manifest: (home: string) => string, options: { repoExists?: boolean } = {}): Machine {
  const root = mkdtempSync(join(tmpdir(), "skillmux-manifest-e2e-"));
  roots.push(root);
  const home = join(root, "home");
  const vault = join(root, "vault");
  const repo = join(home, "code", "repo1");
  mkdirSync(join(vault, "demo-skill"), { recursive: true });
  writeFileSync(join(vault, "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: A demo.\n---\nBody\n");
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

const tildeManifest = (extra = "") =>
  () =>
    `${extra}[core]\nskills = []\n\n[project.go]\npaths = ["~/code/repo1"]\nskills = ["demo-skill"]\nagents = ["claude-code"]\n`;

describe("a ~ project path reaches every command that reads the manifest", () => {
  test("sync --dry-run lists the project directory", async () => {
    const m = machine(tildeManifest());
    const result = await m.run(["sync", "--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(join(m.repo, ".claude", "skills"));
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
    expect(check).toEqual({ name: "project_paths", ok: true, detail: "paths present on this host: go 1/1" });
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
