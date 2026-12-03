// Runs before every `bun test` (see bunfig.toml). A stale node_modules otherwise shows up as
// failures that look like regressions.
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
