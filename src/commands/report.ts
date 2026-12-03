import { unknownOptionError, usageError } from "../arg-errors";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expandHome, loadConfig } from "../config";
import { lastResolveAt } from "../db-audit";
import { exportWindow, parseAuditExport, statsFromExport } from "../audit-export";
import type { ContextAdapter } from "../adapters";
import type { ResolvedContext } from "../context";
import { emitSuccess, warn } from "../output";
import { getStats, renderStatsText, type StatsResponse } from "../stats";
import { isGlobalFlag, isGlobalFlagWithValue } from "../global-flags";

const REPORT_USAGE =
  "usage: skillmux report [--context <name> | --server <url> | --db <path> | --from <export.jsonl>] --since <window> [--json]";

function parseReportArgs(args: string[]): {
  db?: string;
  from?: string;
  since?: string;
} {
  let db: string | undefined;
  let from: string | undefined;
  let since: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    const value = args[i + 1];
    if (option === "--db") {
      if (!value) throw new Error("--db requires a path");
      db = value;
      i++;
    } else if (option === "--from") {
      if (!value) throw new Error("--from requires a path");
      from = value;
      i++;
    } else if (option === "--since") {
      if (!value) throw new Error("--since requires a window");
      since = value;
      i++;
    } else if (isGlobalFlag(option, "--json", "--allow-insecure")) {
      // handled globally by main()'s isJson/allowInsecure flags; recognized here so it isn't rejected
    } else if (isGlobalFlagWithValue(option)) {
      // handled globally by main()'s resolveContext(); recognized here so it isn't rejected
      i++;
    } else {
      throw unknownOptionError("report", option);
    }
  }
  return { db, from, since };
}

/** Where a report read its records from. The JSON report carries it as `source`. */
export type ReportSource =
  | { kind: "local"; path: string; existed: boolean }
  | { kind: "db"; path: string }
  | { kind: "export"; path: string }
  | { kind: "server"; context: string; url: string };

/** No resolve and no fetch fell in the window. */
export function isEmptyReport(stats: StatsResponse): boolean {
  return stats.total_requests === 0 && stats.acceptance.uncorrelated_fetch_count === 0;
}

/**
 * Explains an empty report, which otherwise reads the same as zero usage: what was read, whether
 * it holds older records, and where routing may run instead. `lastRecordAt` is the newest resolve
 * in the database, when the source is a database this process could open.
 */
export function emptyReportHint(source: ReportSource, stats: StatsResponse, lastRecordAt: string | null): string[] {
  const window = `between ${stats.since} and ${stats.until}`;
  const lines: string[] = [];
  if (source.kind === "server") {
    lines.push(`no requests ${window} on ${source.url} (context ${source.context}).`);
    lines.push("Agents may route through another server, or a stdio MCP server whose audit log stays where it runs.");
  } else if (source.kind === "export") {
    lines.push(`no requests ${window} in the export ${source.path}.`);
  } else {
    lines.push(`no requests ${window} in ${source.path}.`);
    if (source.kind === "local" && !source.existed) {
      lines.push("That database did not exist before this report: nothing on this machine has routed a query with this config.");
    } else if (lastRecordAt) {
      lines.push(`Its newest request is from ${lastRecordAt}; widen --since to include it.`);
    } else {
      lines.push("It holds no requests at all.");
    }
  }
  if (source.kind === "local" || (source.kind === "db" && !lastRecordAt)) {
    lines.push(
      "If agents route through a shared server, run report with --context <name> or --server <url>. " +
        "If they use a stdio MCP server in a container or on another host, run `skillmux audit export` there " +
        "and read the file with --from.",
    );
  }
  return lines;
}

function emitReport(
  isJson: boolean,
  stats: StatsResponse,
  source: ReportSource,
  lastRecordAt: () => string | null,
): void {
  emitSuccess({ isJson }, { ...stats, source }, () => console.log(renderStatsText(stats)));
  if (isEmptyReport(stats)) {
    warn(emptyReportHint(source, stats, lastRecordAt()).join("\n  "));
  }
}

export async function runReport(
  args: string[],
  options: { isJson: boolean; context: ResolvedContext; allowInsecure: boolean; adapter: ContextAdapter },
): Promise<void> {
  const { db: dbPath, from, since } = parseReportArgs(args);
  if (!since) throw usageError("missing required option --since <window>", REPORT_USAGE);
  if (dbPath && options.context.type === "remote")
    throw new Error("--db and --context/--server are mutually exclusive");
  if (from && (dbPath || options.context.type === "remote"))
    throw usageError("--from cannot be combined with --db, --context or --server", REPORT_USAGE);

  if (from) {
    const data = parseAuditExport(readFileSync(from, "utf-8"));
    if (!exportWindow(data, since).covered) {
      warn(
        `the export starts at ${data.header.since}, after the start of the requested window; ` +
          "counts cover only the exported rows",
      );
    }
    emitReport(options.isJson, statsFromExport(data, since), { kind: "export", path: from }, () => null);
    return;
  }

  if (dbPath) {
    const db = new Database(dbPath, { readonly: true });
    try {
      emitReport(options.isJson, getStats(db, since), { kind: "db", path: dbPath }, () => {
        const row = db.query("SELECT MAX(ts) AS ts FROM audit").get() as { ts: string | null } | null;
        return row?.ts ?? null;
      });
    } finally {
      db.close();
    }
    return;
  }

  if (options.context.type === "remote") {
    const stats = await options.adapter.getStats(since);
    const source: ReportSource = { kind: "server", context: options.context.name, url: options.context.server };
    emitReport(options.isJson, stats, source, () => null);
    return;
  }

  // Look before the adapter opens the log, since opening it creates an empty one.
  const stateDir = expandHome((await loadConfig()).state_dir);
  const path = join(stateDir, "audit.sqlite3");
  const existed = existsSync(path);
  const stats = await options.adapter.getStats(since);
  emitReport(options.isJson, stats, { kind: "local", path, existed }, () => lastResolveAt(stateDir));
}
