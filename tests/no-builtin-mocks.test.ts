import { builtinModules } from "node:module";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `mock.module` replaces the module for the rest of the run, across test files, so a mock of a
 * Node built-in (node:os homedir, node:fs) makes a test pass or fail depending on file order.
 * Pass the dependency in explicitly instead, or point HOME at a temporary directory and read it
 * through `homeDirectory()`.
 */
describe("tests do not mock Node built-ins", () => {
  const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
  const testsDir = import.meta.dir;
  const files = [...new Bun.Glob("**/*.ts").scanSync(testsDir)].filter((file) => file !== "no-builtin-mocks.test.ts");

  test("scans some files", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  test("no file calls mock.module on a built-in", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(testsDir, file), "utf-8");
      for (const match of text.matchAll(/\bmock\.module\(\s*["'`]([^"'`]+)["'`]/g)) {
        if (builtins.has(match[1]!)) offenders.push(`${file}: mock.module("${match[1]}")`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
