import { unknownOptionError, usageError } from "../arg-errors";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expandHome, loadConfig } from "../config";
import { auditActivity, auditActivityAt, type AuditActivity } from "../db-audit";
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
  | { kind: "local"; path: string }
  | { kind: "db"; path: string }
  | { kind: "export"; path: string }
  /** `context` is absent for a --server URL, which names no context. */
  | { kind: "server"; url: string; context?: string };

/** What a direct look at an audit database found, or why it could not look. */
export type ActivityProbe = AuditActivity | { error: string };

/**
 * Whether the window holds nothing. A database that could be opened answers for itself, counting
 * every resolve and fetch; otherwise the stats decide. A server before the acceptance signal sends
 * no `acceptance`, which counts as no fetches.
 */
export function isEmptyReport(stats: StatsResponse, probe: ActivityProbe | null): boolean {
  if (probe && !("error" in probe)) return probe.in_window === 0;
  return stats.total_requests === 0 && (stats.acceptance?.uncorrelated_fetch_count ?? 0) === 0;
}

const ROUTING_ADVICE =
  "If agents route through a shared server, run report with --context <name> or --server <url>. " +
  "If they use a stdio MCP server in a container or on another host, run `skillmux audit export` there " +
  "and read the file with --from.";

/**
 * Explains an empty report, which otherwise reads the same as zero usage: what was read, whether
 * it holds records outside the window, and where routing may run instead.
 */
export function emptyReportHint(source: ReportSource, stats: StatsResponse, probe: ActivityProbe | null): string[] {
  const window = `between ${stats.since} and ${stats.until}`;
  if (source.kind === "server") {
    const named = source.context ? ` (context ${source.context})` : "";
    return [
      `no resolves or fetches ${window} on ${source.url}${named}.`,
      "Agents may route through another server, or a stdio MCP server whose audit log stays where it runs.",
    ];
  }
  if (source.kind === "export") return [`no resolves or fetches ${window} in the export ${source.path}.`];

  const lines = [`no resolves or fetches ${window} in ${source.path}.`];
  let neverUsed = false;
  if (!probe) {
    // Not looked at; say nothing about its contents.
  } else if ("error" in probe) {
    lines.push(`Its older records could not be read: ${probe.error}.`);
  } else if (probe.newest === null) {
    neverUsed = true;
    lines.push("It holds no resolves or fetches at all, so nothing has routed through it.");
  } else if (Date.parse(probe.newest) < Date.parse(stats.since)) {
    lines.push(`Its newest record is from ${probe.newest}; widen --since to include it.`);
  } else {
    lines.push(`Its newest record, ${probe.newest}, is dated after the window; check the clock of the host that wrote it.`);
  }
  if (source.kind === "local" || neverUsed) lines.push(ROUTING_ADVICE);
  return lines;
}

function probeActivity(look: () => AuditActivity): ActivityProbe {
  try {
    return look();
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function emitReport(
  isJson: boolean,
  stats: StatsResponse,
  source: ReportSource,
  probe: () => ActivityProbe | null,
): void {
  emitSuccess({ isJson }, { ...stats, source }, () => console.log(renderStatsText(stats)));
  const looked = probe();
  if (isEmptyReport(stats, looked)) warn(emptyReportHint(source, stats, looked).join("\n  "));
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
      const stats = getStats(db, since);
      emitReport(options.isJson, stats, { kind: "db", path: dbPath }, () =>
        probeActivity(() => auditActivity(db, stats.since)),
      );
    } finally {
      db.close();
    }
    return;
  }

  if (options.context.type === "remote") {
    const stats = await options.adapter.getStats(since);
    // resolveContext names a bare --server URL "custom"; there is no such context to point at.
    const source: ReportSource =
      options.context.name === "custom"
        ? { kind: "server", url: options.context.server }
        : { kind: "server", url: options.context.server, context: options.context.name };
    emitReport(options.isJson, stats, source, () => null);
    return;
  }

  const path = join(expandHome((await loadConfig()).state_dir), "audit.sqlite3");
  const stats = await options.adapter.getStats(since);
  emitReport(options.isJson, stats, { kind: "local", path }, () => probeActivity(() => auditActivityAt(path, stats.since)));
}
