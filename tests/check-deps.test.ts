import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describeMismatches, findMismatches } from "../scripts/check-deps";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function install(packages: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "skillmux-deps-"));
  roots.push(root);
  for (const [path, version] of Object.entries(packages)) {
    const manifest = join(root, "node_modules", path, "package.json");
    mkdirSync(dirname(manifest), { recursive: true });
    writeFileSync(manifest, JSON.stringify({ version }));
  }
  return root;
}

const lock = `{
  "workspaces": { "": { "dependencies": { "a": "^1.0.0" }, "devDependencies": { "@s/b": "2.0.0" } } },
  "packages": {
    "a": ["a@1.2.0", "", {}, "sha512-x"],
    "@s/b": ["@s/b@2.0.0", "", {}, "sha512-x"],
    "a/c": ["c@3.0.0", "", {}, "sha512-x"],
    "plat": ["plat@1.0.0", "", { "os": "darwin" }, "sha512-x"],
    "opt": ["opt@1.0.0", "", {}, "sha512-x"],
  },
}`;

describe("findMismatches", () => {
  test("accepts an install that matches the lockfile, including nested and scoped packages", () => {
    const root = install({ a: "1.2.0", "@s/b": "2.0.0", "a/node_modules/c": "3.0.0" });
    expect(findMismatches(lock, root)).toEqual([]);
  });

  test("names a package installed at a different version", () => {
    const root = install({ a: "1.1.0", "@s/b": "2.0.0", "a/node_modules/c": "3.0.0" });
    expect(findMismatches(lock, root)).toEqual([{ name: "a", expected: "1.2.0", installed: "1.1.0" }]);
  });

  test("flags a missing direct dependency but not a missing transitive or platform package", () => {
    const root = install({ "a/node_modules/c": "3.0.0" });
    expect(findMismatches(lock, root).map((m) => m.name).sort()).toEqual(["@s/b", "a"]);
  });

  test("skips an aliased entry instead of crashing the run", () => {
    const aliased = `{ "workspaces": { "": {} }, "packages": { "alias": ["alias@npm:real@1.0.0", "", {}, "x"], "x/y": ["z@1.0.0", "", {}, "x"] } }`;
    expect(findMismatches(aliased, install({}))).toEqual([]);
  });

  test("the message says how to fix it", () => {
    expect(describeMismatches([{ name: "a", expected: "1.2.0", installed: null }])).toContain(
      "bun install --frozen-lockfile",
    );
    expect(describeMismatches([])).toBeUndefined();
  });
});
