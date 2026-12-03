import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SyncSurface } from "../src/manifest";
import { pinIgnoreCheck } from "../src/doctor";
import { ensurePinIgnored, inspectPinIgnore } from "../src/git-exclude";
import { cleanupTempDirs, git, tempDir } from "./git-remote-fixture";

afterEach(() => cleanupTempDirs());

function repo(): string {
  const dir = tempDir();
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

const exclude = (dir: string) => readFileSync(join(dir, ".git", "info", "exclude"), "utf-8");

describe("ensurePinIgnored", () => {
  test("adds an unignored pin directory to the clone's exclude file", () => {
    const dir = repo();
    mkdirSync(join(dir, ".claude", "skills"), { recursive: true });
    writeFileSync(join(dir, ".claude", "skills", "x"), "");

    expect(ensurePinIgnored(dir, ".claude/skills")).toBe("excluded");

    expect(exclude(dir)).toContain("/.claude/skills/\n");
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  test("is idempotent", () => {
    const dir = repo();
    ensurePinIgnored(dir, ".claude/skills");
    expect(ensurePinIgnored(dir, ".claude/skills")).toBe("ignored");
    expect(exclude(dir).match(/\/\.claude\/skills\//g)).toHaveLength(1);
  });

  test("leaves a directory alone when .gitignore already covers it", () => {
    const dir = repo();
    writeFileSync(join(dir, ".gitignore"), ".claude/\n");
    expect(ensurePinIgnored(dir, ".claude/skills")).toBe("ignored");
    expect(exclude(dir)).not.toContain(".claude");
  });

  test("leaves a directory that holds tracked files alone", () => {
    const dir = repo();
    mkdirSync(join(dir, ".claude", "skills", "own"), { recursive: true });
    writeFileSync(join(dir, ".claude", "skills", "own", "SKILL.md"), "x");
    git(dir, "add", ".");
    expect(ensurePinIgnored(dir, ".claude/skills")).toBe("tracked");
    expect(exclude(dir)).not.toContain(".claude");
  });

  test("does nothing outside a git work tree", () => {
    const dir = tempDir();
    expect(ensurePinIgnored(dir, ".claude/skills")).toBe("not_git");
    expect(inspectPinIgnore(join(dir, "missing"), ".claude/skills")).toBe("not_git");
  });

  test("a dry run reports without writing", () => {
    const dir = repo();
    const before = exclude(dir);
    expect(ensurePinIgnored(dir, ".claude/skills", { dryRun: true })).toBe("would_exclude");
    expect(exclude(dir)).toBe(before);
  });

  test("anchors the entry to the work tree root when the project is a subdirectory", () => {
    const dir = repo();
    const sub = join(dir, "services", "api");
    mkdirSync(sub, { recursive: true });
    expect(ensurePinIgnored(sub, ".claude/skills")).toBe("excluded");
    expect(exclude(dir)).toContain("/services/api/.claude/skills/\n");
    expect(inspectPinIgnore(sub, ".claude/skills")).toBe("ignored");
  });

  test("does not run a command embedded in the path or the directory name", () => {
    const dir = repo();
    expect(() => ensurePinIgnored(dir, "$(touch pwned)")).not.toThrow();
    expect(Bun.file(join(dir, "pwned")).size).toBe(0);
  });
});

describe("pinIgnoreCheck", () => {
  test("flags a pin directory git does not ignore, and passes once it is ignored", () => {
    const dir = repo();
    mkdirSync(join(dir, ".claude", "skills"), { recursive: true });
    const surfaces: SyncSurface[] = [
      {
        id: "claude-code",
        dir: join(homedir(), ".claude", "skills"),
        agents: ["claude-code"],
        projectGroups: { go: { paths: [dir], skills: [], agents: ["claude-code"] } },
      },
    ];

    const flagged = pinIgnoreCheck(surfaces);
    expect(flagged.ok).toBe(false);
    expect(flagged.detail).toContain(join(dir, ".claude", "skills"));

    ensurePinIgnored(dir, ".claude/skills");
    expect(pinIgnoreCheck(surfaces).ok).toBe(true);
  });
});
