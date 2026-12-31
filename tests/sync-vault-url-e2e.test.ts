import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, createRemote, git, tempDir } from "./git-remote-fixture";

const CLI_PATH = join(process.cwd(), "src/cli.ts");

afterEach(() => cleanupTempDirs());

/** A remote holding a manifest that pins one core skill, and a machine that has never cloned it. */
function setup(configExtra: string) {
  const remote = createRemote();
  remote.publish("skillmux.toml", '[core]\nskills = ["demo-skill"]\n');
  remote.publish("demo-skill/SKILL.md", "---\nname: demo-skill\ndescription: A demo.\n---\nBody\n");

  const root = tempDir();
  const home = join(root, "home");
  const vault = join(root, "vault");
  mkdirSync(home, { recursive: true });
  const configPath = join(root, "config.toml");
  writeFileSync(
    configPath,
    `vault_path = "${vault}"\nvault_url = "${remote.url}"\nstate_dir = "${join(root, "state")}"\n${configExtra}`,
  );
  return { home, vault, configPath, remote };
}

async function runSync(setupResult: ReturnType<typeof setup>, ...args: string[]) {
  return runSyncWithEnv(setupResult, {}, ...args);
}

async function runSyncWithEnv(
  setupResult: ReturnType<typeof setup>,
  extraEnv: Record<string, string>,
  ...args: string[]
) {
  const proc = Bun.spawn(["bun", CLI_PATH, "sync", ...args], {
    env: { ...process.env, HOME: setupResult.home, SKILLMUX_CONFIG: setupResult.configPath, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("skillmux sync with vault_url", () => {
  test("a detached vault exits non-zero after delivering skills", async () => {
    const machine = setup('agents = ["opencode"]\n');
    git(machine.home, "clone", "--quiet", machine.remote.url, machine.vault);
    git(machine.vault, "checkout", "--detach", "-q");
    machine.remote.publish("remote.txt", "new\n");

    const result = await runSync(machine, "--yes");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(machine.vault);
    expect(result.stderr).toContain("detached HEAD");
    expect(lstatSync(join(machine.home, ".agents", "skills", "demo-skill")).isSymbolicLink()).toBe(true);
  });
  test("a dirty vault reports an error after delivering skills", async () => {
    const machine = setup('agents = ["opencode"]\n');
    git(machine.home, "clone", "--quiet", machine.remote.url, machine.vault);
    writeFileSync(join(machine.vault, "first.txt"), "local edit\n");
    machine.remote.publish("remote.txt", "new\n");

    const result = await runSync(machine, "--yes");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(machine.vault);
    expect(result.stderr).toContain("first.txt");
    expect(result.stderr).toContain("behind");
    expect(lstatSync(join(machine.home, ".agents", "skills", "demo-skill")).isSymbolicLink()).toBe(true);
  });

  test("a diverged vault reports counts after delivering skills", async () => {
    const machine = setup('agents = ["opencode"]\n');
    git(machine.home, "clone", "--quiet", machine.remote.url, machine.vault);
    writeFileSync(join(machine.vault, "local.txt"), "local\n");
    git(machine.vault, "add", "local.txt");
    git(machine.vault, "commit", "-qm", "local");
    machine.remote.publish("remote.txt", "remote\n");
    const result = await runSync(machine, "--yes");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(machine.vault);
    expect(result.stderr).toContain("1 ahead, 1 behind");
    expect(result.stderr).toContain("git -C");
    expect(lstatSync(join(machine.home, ".agents", "skills", "demo-skill")).isSymbolicLink()).toBe(true);
  });

  test("JSON reports a vault error and exits non-zero after delivery", async () => {
    const machine = setup('agents = ["opencode"]\n');
    git(machine.home, "clone", "--quiet", machine.remote.url, machine.vault);
    writeFileSync(join(machine.vault, "first.txt"), "local\n");
    const result = await runSync(machine, "--json", "--yes");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).data.vault_update.error).toContain("first.txt");
    expect(lstatSync(join(machine.home, ".agents", "skills", "demo-skill")).isSymbolicLink()).toBe(true);
  });

  test("dry-run and no-pull skip checking a dirty vault", async () => {
    const machine = setup('agents = ["opencode"]\n');
    git(machine.home, "clone", "--quiet", machine.remote.url, machine.vault);
    writeFileSync(join(machine.vault, "first.txt"), "local\n");
    expect((await runSync(machine, "--dry-run", "--yes")).exitCode).toBe(0);
    expect((await runSync(machine, "--no-pull", "--yes")).exitCode).toBe(0);
  });
  test("clones the vault and delivers its core skills to the agent directory in one command", async () => {
    const machine = setup('agents = ["opencode"]\n');

    const { exitCode } = await runSync(machine, "--yes");

    expect(exitCode).toBe(0);
    expect(existsSync(join(machine.vault, "skillmux.toml"))).toBe(true);
    expect(lstatSync(join(machine.home, ".agents", "skills", "demo-skill")).isSymbolicLink()).toBe(true);
  });

  test("--no-pull leaves an absent vault absent and syncs nothing", async () => {
    const machine = setup('agents = ["opencode"]\n');

    const { exitCode, stdout } = await runSync(machine, "--no-pull", "--yes");

    expect(exitCode).toBe(0);
    expect(existsSync(machine.vault)).toBe(false);
    expect(stdout).toContain("nothing to sync");
  });

  test("a host with no agents prints the no-agents note and does not clone", async () => {
    const machine = setup("agents = []\n");

    const { exitCode, stdout } = await runSync(machine, "--yes");

    expect(exitCode).toBe(0);
    expect(existsSync(machine.vault)).toBe(false);
    expect(stdout).toContain("no agents configured");
  });

  test("--dry-run says it would clone and does not", async () => {
    const machine = setup('agents = ["opencode"]\n');

    const { exitCode, stdout } = await runSync(machine, "--dry-run");

    expect(exitCode).toBe(0);
    expect(stdout).toContain(`vault: would clone ${machine.remote.url} (dry-run)`);
    expect(existsSync(machine.vault)).toBe(false);
  });

  test("an unreachable remote warns and still exits 0, leaving delivered skills in place", async () => {
    const machine = setup('agents = ["opencode"]\n');
    await runSync(machine, "--yes");
    rmSync(machine.remote.url.replace("file://", ""), { recursive: true, force: true });

    const { exitCode, stderr } = await runSync(machine, "--yes");

    expect(exitCode).toBe(0);
    expect(stderr).toContain("git fetch failed");
    expect(lstatSync(join(machine.home, ".agents", "skills", "demo-skill")).isSymbolicLink()).toBe(true);
  });

  test("says why it did not pull when SKILLMUX_SYNC_ACTIVE marks it as started by a vault pull", async () => {
    const machine = setup('agents = ["opencode"]\n');

    const { exitCode, stdout } = await runSyncWithEnv(machine, { SKILLMUX_SYNC_ACTIVE: "1" }, "--yes");

    expect(exitCode).toBe(0);
    expect(existsSync(machine.vault)).toBe(false);
    expect(stdout).toContain("vault: not pulling, this sync was started by a vault pull (SKILLMUX_SYNC_ACTIVE is set)");
  });

  test("--json reports the vault update as data.vault_update", async () => {
    const machine = setup('agents = ["opencode"]\n');

    const { stdout } = await runSync(machine, "--json", "--yes");

    expect(JSON.parse(stdout).data.vault_update).toEqual({ status: "cloned" });
  });

  test("--json reports a skipped update with its reason, and a failed one with its warning", async () => {
    const machine = setup('agents = ["opencode"]\n');
    const skipped = await runSync(machine, "--json", "--no-pull");
    expect(JSON.parse(skipped.stdout).data.vault_update).toEqual({ status: "skipped", reason: "no-pull" });

    await runSync(machine, "--yes");
    rmSync(machine.remote.url.replace("file://", ""), { recursive: true, force: true });
    const failed = await runSync(machine, "--json", "--yes");

    const update = JSON.parse(failed.stdout).data.vault_update;
    expect(update.status).toBe("failed");
    expect(update.warning).toContain("git fetch failed");
  });

  /** A machine already in sync, after which the remote pins one more core skill. */
  async function behindByOnePin() {
    const machine = setup('agents = ["opencode"]\n');
    await runSync(machine, "--yes");
    machine.remote.publish("new-skill/SKILL.md", "---\nname: new-skill\ndescription: New.\n---\nBody\n");
    machine.remote.publish("skillmux.toml", '[core]\nskills = ["demo-skill", "new-skill"]\n');
    return { machine, skills: join(machine.home, ".agents", "skills") };
  }

  test("--dry-run plans from the remote vault and changes neither the vault nor the agent directory", async () => {
    const { machine, skills } = await behindByOnePin();
    const head = git(machine.vault, "rev-parse", "HEAD");

    const { exitCode, stdout } = await runSync(machine, "--dry-run");

    expect(exitCode).toBe(0);
    expect(stdout).toContain(`vault: would update ${machine.remote.url} (dry-run)`);
    expect(stdout).toContain("  + new-skill\n");
    expect(git(machine.vault, "rev-parse", "HEAD")).toBe(head);
    expect(existsSync(join(skills, "new-skill"))).toBe(false);
  });

  test("--dry-run fails on a collision that only the remote's new pin would cause", async () => {
    const { machine, skills } = await behindByOnePin();
    mkdirSync(join(skills, "new-skill"));

    const { exitCode, stderr } = await runSync(machine, "--dry-run");

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("unmanaged entry collisions");
    expect(stderr).toContain("new-skill");
  });

  test("--dry-run on a machine without a vault plans from the remote", async () => {
    const machine = setup('agents = ["opencode"]\n');

    const { stdout } = await runSync(machine, "--dry-run");

    expect(stdout).toContain("  + demo-skill\n");
    expect(existsSync(machine.vault)).toBe(false);
    expect(existsSync(join(machine.home, ".agents"))).toBe(false);
  });

  test("--dry-run says the vault is up to date when nothing is pending", async () => {
    const machine = setup('agents = ["opencode"]\n');
    await runSync(machine, "--yes");

    const { stdout } = await runSync(machine, "--dry-run", "--json");

    expect(JSON.parse(stdout).data.vault_update).toEqual({
      status: "skipped",
      reason: "dry-run",
      includes_remote_changes: true,
    });
  });

  test("--dry-run warns that the plan may be out of date when the remote is unreachable", async () => {
    const machine = setup('agents = ["opencode"]\n');
    await runSync(machine, "--yes");
    rmSync(machine.remote.url.replace("file://", ""), { recursive: true, force: true });

    const human = await runSync(machine, "--dry-run");
    const json = await runSync(machine, "--dry-run", "--json");

    expect(human.exitCode).toBe(0);
    expect(human.stderr).toContain("git fetch failed");
    expect(human.stderr).toContain("may be out of date");
    expect(human.stderr).toContain(machine.vault);
    expect(JSON.parse(json.stdout).data.vault_update.includes_remote_changes).toBe(false);
  });

  test("--dry-run plans from the local vault and says why when the checkout cannot be updated", async () => {
    const { machine } = await behindByOnePin();
    writeFileSync(join(machine.vault, "first.txt"), "local edit\n");

    const { exitCode, stdout, stderr } = await runSync(machine, "--dry-run");

    expect(exitCode).toBe(0);
    expect(stdout).toContain("1 directory unchanged (dry-run)");
    expect(stderr).toContain(machine.vault);
    expect(stderr).toContain("uncommitted changes");
  });

  test("--dry-run does not run the vault's post-merge hook", async () => {
    const { machine } = await behindByOnePin();
    const proof = join(machine.home, "hook-ran");
    writeFileSync(join(machine.vault, ".git", "hooks", "post-merge"), `#!/bin/sh\ntouch '${proof}'\n`, { mode: 0o755 });

    await runSync(machine, "--dry-run");

    expect(existsSync(proof)).toBe(false);
  });

  test("--dry-run removes its temporary copy", async () => {
    const { machine } = await behindByOnePin();
    const scratch = join(machine.home, "tmp");
    mkdirSync(scratch);

    await runSyncWithEnv(machine, { TMPDIR: scratch }, "--dry-run");

    expect(readdirSync(scratch)).toEqual([]);
  });
});

describe("skillmux sync output", () => {
  test("names each changed skill and counts the unchanged directories", async () => {
    const machine = setup('agents = ["opencode", "claude-code"]\n');

    const first = await runSync(machine, "--yes");
    const again = await runSync(machine);
    const verbose = await runSync(machine, "--verbose");

    expect(first.stdout).toContain("~/.agents/skills (opencode)\n  + demo-skill\n");
    expect(first.stdout).toContain("2 directories changed (+2 -0 ~0), 0 unchanged");
    expect(again.stdout).toContain("2 directories unchanged");
    expect(again.stdout).not.toContain("~/.agents/skills");
    expect(verbose.stdout).toContain("~/.agents/skills (opencode)\n  unchanged\n");
  });

  test("a dry run says what would change", async () => {
    const machine = setup('agents = ["opencode"]\n');
    await runSync(machine, "--yes");
    machine.remote.publish("skillmux.toml", "[core]\nskills = []\n");

    const { stdout } = await runSync(machine, "--dry-run");

    expect(stdout).toContain("  - demo-skill\n");
    expect(stdout).toContain("1 directory would change (+0 -1 ~0), 0 unchanged (dry-run)");
  });
});

describe("skillmux sync --dry-run with flags that write", () => {
  test("--restore-monolith only says what it would restore", async () => {
    const machine = setup('agents = ["opencode"]\n');
    await runSync(machine, "--yes");
    const skills = join(machine.home, ".agents", "skills");

    const { exitCode, stdout } = await runSync(machine, "--restore-monolith", "--dry-run");

    expect(exitCode).toBe(0);
    expect(stdout).toContain("would restore to a vault symlink (dry-run)");
    expect(lstatSync(skills).isDirectory()).toBe(true);
    expect(lstatSync(join(skills, "demo-skill")).isSymbolicLink()).toBe(true);
  });

  test("--install-hook only says it would install the hook", async () => {
    const machine = setup('agents = ["opencode"]\n');
    await runSync(machine, "--yes");

    const { stdout } = await runSync(machine, "--install-hook", "--dry-run");
    const json = await runSync(machine, "--install-hook", "--dry-run", "--json");

    expect(stdout).toContain("would install post-merge hook (dry-run)");
    expect(JSON.parse(json.stdout).data.hook_installed).toBe(false);
    expect(existsSync(join(machine.vault, ".git", "hooks", "post-merge"))).toBe(false);
  });
});
