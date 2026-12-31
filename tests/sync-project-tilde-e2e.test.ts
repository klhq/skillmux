import { afterEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, createRemote, git, tempDir } from "./git-remote-fixture";

const CLI_PATH = join(process.cwd(), "src/cli.ts");

afterEach(() => cleanupTempDirs());

describe("skillmux sync with a ~ project path", () => {
  test("pins the group's skills into the checkout under this machine's home", async () => {
    const remote = createRemote();
    remote.publish(
      "skillmux.toml",
      '[core]\nskills = []\n\n[project.go]\npaths = ["~/code/repo1"]\nskills = ["demo-skill"]\nagents = ["claude-code"]\n',
    );
    remote.publish("demo-skill/SKILL.md", "---\nname: demo-skill\ndescription: A demo.\n---\nBody\n");

    const root = tempDir();
    const home = join(root, "home");
    const vault = join(root, "vault");
    const repo = join(home, "code", "repo1");
    mkdirSync(repo, { recursive: true });
    const configPath = join(root, "config.toml");
    writeFileSync(
      configPath,
      `vault_path = "${vault}"\nvault_url = "${remote.url}"\nstate_dir = "${join(root, "state")}"\nagents = ["claude-code"]\n`,
    );

    const proc = Bun.spawn(["bun", CLI_PATH, "sync", "--yes"], {
      env: { ...process.env, HOME: home, SKILLMUX_CONFIG: configPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: expect.not.stringContaining("error") });
    expect(stdout).toContain("~/code/repo1/.claude/skills (go)\n  + demo-skill\n");
    const pin = join(repo, ".claude", "skills", "demo-skill");
    expect(lstatSync(pin).isDirectory()).toBe(true);
    expect(readFileSync(join(pin, "SKILL.md"), "utf-8")).toBe(readFileSync(join(vault, "demo-skill", "SKILL.md"), "utf-8"));
  });

  test("keeps the pin directory out of git status in a pinned repo", async () => {
    const remote = createRemote();
    remote.publish(
      "skillmux.toml",
      '[core]\nskills = []\n\n[project.go]\npaths = ["~/code/repo1"]\nskills = ["demo-skill"]\nagents = ["claude-code"]\n',
    );
    remote.publish("demo-skill/SKILL.md", "---\nname: demo-skill\ndescription: A demo.\n---\nBody\n");

    const root = tempDir();
    const home = join(root, "home");
    const vault = join(root, "vault");
    const repo = join(home, "code", "repo1");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    const configPath = join(root, "config.toml");
    writeFileSync(
      configPath,
      `vault_path = "${vault}"\nvault_url = "${remote.url}"\nstate_dir = "${join(root, "state")}"\nagents = ["claude-code"]\n`,
    );
    const env = {
      ...process.env,
      HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      SKILLMUX_CONFIG: configPath,
    };

    const proc = Bun.spawn(["bun", CLI_PATH, "sync", "--yes", "--json"], { env, stdout: "pipe", stderr: "pipe" });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

    expect(exitCode).toBe(0);
    expect(lstatSync(join(repo, ".claude", "skills", "demo-skill")).isDirectory()).toBe(true);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(JSON.parse(stdout).data.dirs[0].projects[0].git_ignore).toBe("excluded");
  });
});
