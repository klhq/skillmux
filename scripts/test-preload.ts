// Runs before every `bun test` (see bunfig.toml). A stale node_modules otherwise shows up as
// failures that look like regressions.
import { afterAll } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeMismatches, findMismatches } from "./check-deps";

const root = process.cwd();
const lockfile = Bun.file(join(root, "bun.lock"));
if (await lockfile.exists()) {
  const message = describeMismatches(findMismatches(await lockfile.text(), root));
  if (message) {
    console.error(message);
    process.exit(1);
  }
}

// Temp directories land in one directory per test process, removed when the run ends, so a test
// that forgets to clean up leaves nothing behind. On a machine whose /tmp is a small tmpfs, the
// leftovers used to fill it within a few dozen runs. Under --parallel each test file has its own
// process and so its own directory. Child processes see it only when they inherit process.env:
// node:child_process, Bun.$, or Bun.spawn with env: process.env. Bun.spawn without env, or with a
// hand-built env, uses the TMPDIR the run started with. SKILLMUX_KEEP_TEST_TMP=1 keeps it.
const RUN_PREFIX = "skillmux-test-run-";
const STALE_MS = 6 * 60 * 60 * 1000;
const baseTmp = tmpdir();

/** Deletes a run directory, making read-only leftovers writable first; never fails the run. */
function removeRunDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    return;
  } catch {
    // A test that made a directory read-only and failed before restoring it blocks rm.
  }
  try {
    Bun.spawnSync(["chmod", "-R", "u+w", dir]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    console.error(`could not remove test temp directory ${dir}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// A run cut short (--bail, Ctrl-C, a kill) never reaches afterAll. Sweep what such runs left,
// once they are old enough that no live run can own them.
for (const name of readdirSync(baseTmp)) {
  if (!name.startsWith(RUN_PREFIX)) continue;
  const dir = join(baseTmp, name);
  try {
    if (Date.now() - statSync(dir).mtimeMs > STALE_MS) removeRunDir(dir);
  } catch {
    // Gone already, or not ours to read.
  }
}

const runTmp = mkdtempSync(join(baseTmp, RUN_PREFIX));
process.env.TMPDIR = runTmp;
// A preload's afterAll is global: it runs once, after every test file of this process. bun test
// fires no process "exit" event, so that hook would never run.
afterAll(() => {
  if (process.env.SKILLMUX_KEEP_TEST_TMP === "1") {
    console.error(`kept test temp directory: ${runTmp}`);
    return;
  }
  removeRunDir(runTmp);
});
