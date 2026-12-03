import { unknownOptionError, usageError } from "../arg-errors";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expandHome, loadConfig } from "../config";
import { exportWindow, parseAuditExport, promotableFetchesFromExport } from "../audit-export";
import {
  buildPromotedCases,
  excludeExistingCases,
  parseEvalCases,
  UNSPLIT,
  type EvalCase,
  type EvalChange,
  type EvalMetrics,
  type EvalReport,
} from "../eval";
import { emitSuccess, warn } from "../output";
import { parseSince } from "../stats";
import { confirmIfNeeded } from "./shared";
import type { ContextAdapter } from "../adapters";
import { isGlobalFlag, isGlobalFlagWithValue } from "../global-flags";

export async function runEvalPromote(
  args: string[],
  options: { isJson: boolean; dryRun: boolean; adapter: ContextAdapter; isLocalContext: boolean },
): Promise<void> {
  let since: string | undefined;
  let out: string | undefined;
  let from: string | undefined;
  let target: string | undefined;
  let dryRun = options.dryRun;
  let yes = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--since") since = args[++i];
    else if (arg === "--out") out = args[++i];
    else if (arg === "--from") from = args[++i];
    else if (arg === "--target") target = args[++i];
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--yes") yes = true;
    else if (isGlobalFlag(arg, "--json", "--allow-insecure", "--verbose")) {
      // handled globally by main()'s isJson flag; recognized here so it isn't rejected
    } else if (isGlobalFlagWithValue(arg)) {
      i++; // skip flag value
    } else if (arg?.startsWith("--")) {
      throw unknownOptionError("eval promote", arg);
    }
  }
  if (!since) {
    throw usageError(
      "missing required option --since <window>",
      "usage: skillmux eval promote --since <window> [--from <export.jsonl>] [--out <path>] [--dry-run] [--yes] [--json]",
    );
  }

  if (out !== undefined && target !== undefined && out !== target) {
    throw new Error("cannot specify conflicting --out and --target");
  }

  if (target !== undefined) {
    warn("--target is deprecated, use --out instead");
  }

  const config = await loadConfig();
  const stateDir = expandHome(config.state_dir);
  const targetPath = out ?? target ?? join(stateDir, "eval-observed.json");
  let sinceIso: string;
  let candidates: EvalCase[];
  if (from !== undefined) {
    if (!options.isLocalContext) {
      throw new Error("--from cannot be combined with --context or --server");
    }
    const data = parseAuditExport(readFileSync(from, "utf-8"));
    const window = exportWindow(data, since);
    if (!window.covered) {
      warn(
        `the export starts at ${data.header.since}, after the start of the requested window; ` +
          "only exported fetches can be promoted",
      );
    }
    sinceIso = window.since.toISOString();
    candidates = buildPromotedCases(promotableFetchesFromExport(data, sinceIso));
  } else {
    sinceIso = parseSince(since).toISOString();
    candidates = await options.adapter.evalPromote(since);
  }

  const existing = existsSync(targetPath) ? parseEvalCases(JSON.parse(readFileSync(targetPath, "utf-8"))) : [];
  const { cases: newCases, skipped } = excludeExistingCases(candidates, existing);

  warn("promoted eval cases contain raw user queries");

  if (dryRun) {
    emitSuccess(
      { isJson: options.isJson },
      { dry_run: true, since: sinceIso, target_path: targetPath, promoted: newCases.length, skipped_existing: skipped },
      () => console.log(`promote: would write ${newCases.length} case(s) to ${targetPath} (skipped_existing=${skipped})`),
    );
    return;
  }

  if (
    !(await confirmIfNeeded({
      confirmed: yes,
      isJson: options.isJson,
      prompt: `promote ${newCases.length} eval case(s) to ${targetPath}?`,
      nonInteractiveError: "skillmux eval promote requires --yes when run non-interactively",
    }))
  )
    return;

  if (newCases.length > 0) {
    writeFileSync(targetPath, JSON.stringify([...existing, ...newCases], null, 2) + "\n");
  }

  emitSuccess(
    { isJson: options.isJson },
    { dry_run: false, since: sinceIso, target_path: targetPath, promoted: newCases.length, skipped_existing: skipped },
    () => console.log(`promote: wrote ${newCases.length} case(s) to ${targetPath} (skipped_existing=${skipped})`),
  );
}

export const EVAL_USAGE =
  "usage: skillmux eval [--cases <path>] [--baseline <report.json>] [--allow-degraded] [--json] | " +
  "skillmux eval promote --since <window> [--from <export.jsonl>] [--out <path>] [--dry-run] [--yes] [--json]";

const OVERALL_METRICS: [string, keyof EvalMetrics][] = [
  ["recall@5", "recall_at_5"],
  ["recall@10", "recall_at_10"],
  ["MRR", "mrr"],
  ["nDCG@10", "ndcg_at_10"],
];

function metricLine(label: string, metrics: EvalMetrics): string {
  return (
    `${label.padEnd(18)} recall@5 ${metrics.recall_at_5.toFixed(3)}  recall@10 ${metrics.recall_at_10.toFixed(3)}  ` +
    `MRR ${metrics.mrr.toFixed(3)}  nDCG@10 ${metrics.ndcg_at_10.toFixed(3)}`
  );
}

/** Named splits in order, with cases that carry no split last. */
function splitOrder(...reports: (EvalReport | undefined)[]): string[] {
  const names = new Set(reports.flatMap((report) => Object.keys(report?.by_split ?? {})));
  return [...names].sort((a, b) => Number(a === UNSPLIT) - Number(b === UNSPLIT) || a.localeCompare(b));
}

function formatRank(rank: number | null): string {
  return rank === null ? "-" : String(rank);
}

/**
 * Human eval output: the overall metrics in the format eval has printed since before splits
 * (the first line once read "holdout queries:"), then each split, with the baseline's numbers beside or under each when there is one, then the cases
 * whose best relevant rank moved.
 */
export function renderEvalReport(report: EvalReport, baseline?: EvalReport, changes?: EvalChange[]): string[] {
  const lines = [
    `queries:           ${report.queries}`,
    `judged queries:    ${report.judged_queries}`,
    `unjudged queries:  ${report.unjudged_queries}`,
  ];
  for (const lane of ["lexical", "hybrid"] as const) {
    for (const [name, key] of OVERALL_METRICS) {
      const label = `${lane} ${name}:`.padEnd(19);
      const value = report[lane][key].toFixed(3);
      lines.push(baseline ? `${label}${value} (baseline ${baseline[lane][key].toFixed(3)})` : `${label}${value}`);
    }
  }
  for (const split of splitOrder(report, baseline)) {
    const current = report.by_split?.[split];
    const before = baseline?.by_split?.[split];
    lines.push("");
    lines.push(
      current
        ? `split ${split}: ${current.queries} queries, ${current.judged_queries} judged`
        : `split ${split}: not in this run`,
    );
    if (current) lines.push(`  ${metricLine("lexical", current.lexical)}`);
    if (before) lines.push(`  ${metricLine("lexical baseline", before.lexical)}`);
    if (current) lines.push(`  ${metricLine("hybrid", current.hybrid)}`);
    if (before) lines.push(`  ${metricLine("hybrid baseline", before.hybrid)}`);
  }
  if (changes) {
    lines.push("");
    if (changes.length === 0) {
      lines.push("changes: no case moved from the baseline");
    } else {
      lines.push(`changes: ${changes.length} (best relevant hybrid rank, baseline -> this run; - means not ranked)`);
      for (const change of changes) {
        const ranks = `${formatRank(change.baseline_rank)} -> ${formatRank(change.rank)}`;
        const label = change.change === "changed" ? "" : ` ${change.change}`;
        const split = change.split === undefined ? "" : ` [${change.split}]`;
        lines.push(`  ${ranks.padEnd(10)}${label}${split} ${change.query}`);
      }
    }
  }
  return lines;
}
