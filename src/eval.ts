import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  backfillEmbeddings,
  getRuntime,
  retrieveAndRerank,
} from "./router-core";

export interface EvalCase {
  query: string;
  split?: string;
  relevant_skill_ids: string[];
}

export function parseEvalCases(raw: unknown): EvalCase[] {
  if (!Array.isArray(raw)) throw new Error("Eval cases file must contain a JSON array");
  const result: EvalCase[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "object" || item === null) {
      throw new Error(`Eval case at index ${i} must be an object`);
    }
    if ("expected" in item) {
      throw new Error(
        `Legacy 'expected' field at case ${i} is no longer supported in eval datasets; use 'relevant_skill_ids' instead.`,
      );
    }
    if ("expected_outcome" in item) {
      throw new Error(
        `Legacy 'expected_outcome' field at case ${i} is no longer supported in eval datasets; remove it and provide 'relevant_skill_ids' instead.`,
      );
    }
    if (typeof (item as any).query !== "string" || (item as any).query.trim().length === 0) {
      throw new Error(`Eval case at index ${i} has invalid 'query': must be a non-empty string`);
    }
    if (
      !Array.isArray((item as any).relevant_skill_ids) ||
      (item as any).relevant_skill_ids.some((id: unknown) => typeof id !== "string")
    ) {
      throw new Error(`Eval case at index ${i} has invalid 'relevant_skill_ids': must be an array of strings`);
    }
    const relevantSkillIds = (item as any).relevant_skill_ids as string[];
    if (relevantSkillIds.some((id) => id.trim().length === 0)) {
      throw new Error(`Eval case at index ${i} has invalid 'relevant_skill_ids': IDs must be non-empty strings`);
    }
    if (new Set(relevantSkillIds).size !== relevantSkillIds.length) {
      throw new Error(`Eval case at index ${i} has invalid 'relevant_skill_ids': duplicate IDs are not allowed`);
    }
    if (
      "split" in item &&
      (item as any).split !== undefined &&
      (typeof (item as any).split !== "string" || (item as any).split.trim().length === 0)
    ) {
      throw new Error(`Eval case at index ${i} has invalid 'split': must be a non-empty string if present`);
    }
    result.push({
      query: (item as any).query,
      ...((item as any).split !== undefined ? { split: (item as any).split } : {}),
      relevant_skill_ids: relevantSkillIds,
    });
  }
  return result;
}

/** AC17: dedup key for promoted cases. Collapses whitespace and case differences that are not meaningfully distinct queries. */
export function normalizeQuery(query: string): string {
  return query.trim().replace(/\s+/g, " ").toLowerCase();
}

export interface ObservedFetch {
  query: string;
  skill_id: string;
}

/** AC17: groups fetched skill ids by normalized query into observed-split eval cases. */
export function buildPromotedCases(fetches: ObservedFetch[]): EvalCase[] {
  const byQuery = new Map<string, { query: string; skillIds: string[]; seen: Set<string> }>();
  for (const fetch of fetches) {
    const key = normalizeQuery(fetch.query);
    if (!key) continue;
    let entry = byQuery.get(key);
    if (!entry) {
      entry = { query: fetch.query, skillIds: [], seen: new Set() };
      byQuery.set(key, entry);
    }
    if (!entry.seen.has(fetch.skill_id)) {
      entry.seen.add(fetch.skill_id);
      entry.skillIds.push(fetch.skill_id);
    }
  }
  return [...byQuery.values()].map((entry) => ({
    query: entry.query,
    split: "observed",
    relevant_skill_ids: entry.skillIds,
  }));
}

/** AC18: never rewrites a case whose normalized query already exists in the target file. */
export function excludeExistingCases(
  cases: EvalCase[],
  existing: EvalCase[],
): { cases: EvalCase[]; skipped: number } {
  const existingKeys = new Set(existing.map((c) => normalizeQuery(c.query)));
  const kept: EvalCase[] = [];
  let skipped = 0;
  for (const c of cases) {
    if (existingKeys.has(normalizeQuery(c.query))) {
      skipped++;
    } else {
      kept.push(c);
    }
  }
  return { cases: kept, skipped };
}

/**
 * AC17: joins fetches to the resolve that produced them for promotion. Only
 * correlated fetches (a known resolve_audit_id) carry a query to promote;
 * uncorrelated fetches have no resolve to join against and are excluded.
 */
export function queryPromotableFetches(db: Database, sinceIso: string): ObservedFetch[] {
  return db
    .query(
      `SELECT audit.query AS query, fetch.skill_id AS skill_id
       FROM fetch
       JOIN audit ON fetch.resolve_audit_id = audit.id
       WHERE fetch.ts >= ?
       ORDER BY fetch.ts ASC`,
    )
    .all(sinceIso) as ObservedFetch[];
}

export interface EvalMetrics {
  recall_at_5: number;
  recall_at_10: number;
  mrr: number;
  ndcg_at_10: number;
}

export interface CandidateEvalDetail {
  skill_id: string;
  lexical_rank: number | null;
  fused_rank: number | null;
  reranked_rank?: number | null;
}

export interface EvalCaseResult {
  query: string;
  split?: string;
  relevant_skill_ids: string[];
  /**
   * 1-based position of the first relevant skill in the delivered (hybrid) ranking, or null when
   * none was delivered or the case is unjudged. Absent in reports from servers before by_split.
   */
  best_rank?: number | null;
  retrieval: string;
  degraded_from?: string | null;
  degradation_reason?: string | null;
  latency_ms: number;
  recall_settings: {
    k_lexical: number;
    k_vector: number;
    k_rerank: number;
  };
  candidates: CandidateEvalDetail[];
}

export interface EvalReport {
  queries: number;
  judged_queries: number;
  unjudged_queries: number;
  /** Cases whose retrieval fell back from the configured pipeline. Their metrics are not comparable to a healthy run. */
  degraded_cases: number;
  /** Count of degraded cases per degradation_reason. */
  degradation_reasons: Record<string, number>;
  lexical: EvalMetrics;
  hybrid: EvalMetrics;
  /**
   * Metrics per case split; cases without one are grouped under "unsplit", together with any case
   * that names that split. Absent from older servers.
   */
  by_split?: Record<string, SplitReport>;
  cases?: EvalCaseResult[];
}

export const UNSPLIT = "unsplit";

export interface SplitReport {
  queries: number;
  judged_queries: number;
  lexical: EvalMetrics;
  hybrid: EvalMetrics;
}

function isJudged(c: EvalCase): boolean {
  return Array.isArray(c.relevant_skill_ids) && c.relevant_skill_ids.length > 0;
}

/** Scores each split on its own, with the same metrics as the whole run. */
export function computeSplitMetrics(
  lexicalRankings: string[][],
  hybridRankings: string[][],
  cases: EvalCase[],
): Record<string, SplitReport> {
  const groups = new Map<string, number[]>();
  cases.forEach((c, i) => {
    const key = c.split ?? UNSPLIT;
    const group = groups.get(key);
    if (group) group.push(i);
    else groups.set(key, [i]);
  });
  const result: Record<string, SplitReport> = {};
  for (const [split, indices] of groups) {
    const subset = indices.map((i) => cases[i]!);
    result[split] = {
      queries: subset.length,
      judged_queries: subset.filter(isJudged).length,
      lexical: computeRankingMetrics(indices.map((i) => lexicalRankings[i] ?? []), subset),
      hybrid: computeRankingMetrics(indices.map((i) => hybridRankings[i] ?? []), subset),
    };
  }
  return result;
}

/** 1-based rank of the first relevant skill, or null when none is ranked or the case is unjudged. */
export function bestRelevantRank(ranking: string[], relevantSkillIds: string[]): number | null {
  const relevant = new Set(relevantSkillIds);
  const index = ranking.findIndex((id) => relevant.has(id));
  return index >= 0 ? index + 1 : null;
}

export interface EvalChange {
  query: string;
  split?: string;
  /** changed: in both runs with a different best rank; added or removed: in one run only. */
  change: "changed" | "added" | "removed";
  baseline_rank: number | null;
  rank: number | null;
}

/**
 * Reads a report written by `skillmux eval --json` for use as a baseline. It needs the per-case
 * best_rank and by_split that this version records, so a report from an older version is refused
 * rather than compared as if every case had moved.
 */
function isMetrics(value: unknown): value is EvalMetrics {
  if (typeof value !== "object" || value === null) return false;
  const metrics = value as Record<string, unknown>;
  return (["recall_at_5", "recall_at_10", "mrr", "ndcg_at_10"] as const).every((key) => typeof metrics[key] === "number");
}

export function parseBaselineReport(raw: unknown): EvalReport {
  // `eval --json` wraps the report in the CLI's { ok, data } envelope; a bare report is accepted too.
  const unwrapped = typeof raw === "object" && raw !== null && "data" in raw && "ok" in raw ? (raw as { data: unknown }).data : raw;
  const report = unwrapped as Partial<EvalReport> | null;
  if (
    typeof report !== "object" ||
    report === null ||
    !Array.isArray(report.cases) ||
    !isMetrics(report.lexical) ||
    !isMetrics(report.hybrid)
  ) {
    throw new Error("baseline is not an eval report; write one with skillmux eval --json");
  }
  if (
    typeof report.by_split !== "object" ||
    report.by_split === null ||
    report.cases.some((c) => typeof c?.query !== "string" || c.best_rank === undefined)
  ) {
    throw new Error("baseline predates per-case ranks; rerun the baseline with this version of skillmux eval --json");
  }
  for (const [split, entry] of Object.entries(report.by_split)) {
    if (!isMetrics(entry?.lexical) || !isMetrics(entry?.hybrid)) {
      throw new Error(`baseline split "${split}" is missing its metrics`);
    }
  }
  for (const c of report.cases) {
    if (c.best_rank !== null && !(Number.isInteger(c.best_rank) && c.best_rank! > 0)) {
      throw new Error(`baseline case "${c.query}" has an invalid best_rank`);
    }
  }
  return report as EvalReport;
}

/**
 * Lists the cases whose best relevant rank moved between the baseline and this run, in the
 * order of this run, followed by baseline cases this run no longer has. Cases are matched by
 * query text, after the whitespace and case normalization promote uses; repeated queries pair
 * up in file order.
 */
export function compareWithBaseline(current: EvalCaseResult[], baseline: EvalCaseResult[]): EvalChange[] {
  const pending = new Map<string, EvalCaseResult[]>();
  for (const c of baseline) {
    const key = normalizeQuery(c.query);
    const group = pending.get(key);
    if (group) group.push(c);
    else pending.set(key, [c]);
  }
  const changes: EvalChange[] = [];
  const split = (c: EvalCaseResult) => (c.split !== undefined ? { split: c.split } : {});
  for (const c of current) {
    const rank = c.best_rank ?? null;
    const before = pending.get(normalizeQuery(c.query))?.shift();
    if (!before) {
      changes.push({ query: c.query, ...split(c), change: "added", baseline_rank: null, rank });
    } else if ((before.best_rank ?? null) !== rank) {
      changes.push({ query: c.query, ...split(c), change: "changed", baseline_rank: before.best_rank ?? null, rank });
    }
  }
  for (const left of pending.values()) {
    for (const c of left) {
      changes.push({ query: c.query, ...split(c), change: "removed", baseline_rank: c.best_rank ?? null, rank: null });
    }
  }
  return changes;
}

export function computeRankingMetrics(rankings: string[][], cases: EvalCase[]): EvalMetrics {
  const judgedIndices: number[] = [];
  for (let i = 0; i < cases.length; i++) {
    if (cases[i]!.relevant_skill_ids && cases[i]!.relevant_skill_ids.length > 0) {
      judgedIndices.push(i);
    }
  }

  if (judgedIndices.length === 0) {
    return {
      recall_at_5: 0,
      recall_at_10: 0,
      mrr: 0,
      ndcg_at_10: 0,
    };
  }

  let totalRecall5 = 0;
  let totalRecall10 = 0;
  let totalMRR = 0;
  let totalNDCG10 = 0;

  for (const idx of judgedIndices) {
    const c = cases[idx]!;
    const ranking = rankings[idx] ?? [];
    const relevantSet = new Set(c.relevant_skill_ids);
    const numRelevant = c.relevant_skill_ids.length;

    // Recall@5: fraction of relevant skill IDs present in the first 5 results
    const top5 = ranking.slice(0, 5);
    const count5 = top5.filter((id) => relevantSet.has(id)).length;
    totalRecall5 += count5 / numRelevant;

    // Recall@10: fraction of relevant skill IDs present in the first 10 results
    const top10 = ranking.slice(0, 10);
    const count10 = top10.filter((id) => relevantSet.has(id)).length;
    totalRecall10 += count10 / numRelevant;

    // MRR: reciprocal rank of the first relevant result (1-based), 0 if missing
    const firstRelevantRank = ranking.findIndex((id) => relevantSet.has(id));
    if (firstRelevantRank >= 0) {
      totalMRR += 1 / (firstRelevantRank + 1);
    }

    // nDCG@10: binary relevance, DCG gain 1/log2(rank+1), IDCG over min(numRelevant, 10)
    let dcg10 = 0;
    for (let r = 0; r < Math.min(10, ranking.length); r++) {
      if (relevantSet.has(ranking[r]!)) {
        dcg10 += 1 / Math.log2(r + 2);
      }
    }
    let idcg10 = 0;
    const idealCount = Math.min(numRelevant, 10);
    for (let r = 0; r < idealCount; r++) {
      idcg10 += 1 / Math.log2(r + 2);
    }
    if (idcg10 > 0) {
      totalNDCG10 += dcg10 / idcg10;
    }
  }

  const judgedCount = judgedIndices.length;
  return {
    recall_at_5: totalRecall5 / judgedCount,
    recall_at_10: totalRecall10 / judgedCount,
    mrr: totalMRR / judgedCount,
    ndcg_at_10: totalNDCG10 / judgedCount,
  };
}

export function loadEvalCases(path = join(import.meta.dir, "..", "eval", "queries.json")): EvalCase[] {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return parseEvalCases(raw);
}

export function summarizeDegradation(results: EvalCaseResult[]): {
  degraded_cases: number;
  degradation_reasons: Record<string, number>;
} {
  const degradation_reasons: Record<string, number> = {};
  let degraded_cases = 0;
  for (const result of results) {
    if (!result.degraded_from && !result.degradation_reason) continue;
    degraded_cases++;
    const reason = result.degradation_reason ?? "unknown";
    degradation_reasons[reason] = (degradation_reasons[reason] ?? 0) + 1;
  }
  return { degraded_cases, degradation_reasons };
}

/**
 * Polls the embedding and reranker endpoints until each answers, or until the timeout.
 * A reranker that is not configured counts as ready. Never throws: a stage that stays down
 * shows up as degraded cases in the report instead.
 */
export async function waitForRetrievalReady(
  clients: { embed: (texts: string[]) => Promise<unknown>; rerank?: (query: string, docs: { skill_id: string; text: string }[]) => Promise<unknown> },
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs! : 30_000;
  const intervalMs = options.intervalMs ?? 1_000;
  const deadline = Date.now() + timeoutMs;
  let embedReady = false;
  let rerankReady = !clients.rerank;
  for (;;) {
    if (!embedReady) {
      embedReady = await clients.embed(["skillmux eval readiness probe"]).then(() => true, () => false);
    }
    if (!rerankReady && clients.rerank) {
      rerankReady = await clients
        .rerank("skillmux eval readiness probe", [{ skill_id: "readiness", text: "Routes tasks to relevant skills." }])
        .then(() => true, () => false);
    }
    if ((embedReady && rerankReady) || Date.now() >= deadline) return;
    await Bun.sleep(intervalMs);
  }
}

export async function evalVault(
  cases = loadEvalCases(),
  options: { readyTimeoutMs?: number } = {},
): Promise<EvalReport> {
  const { config, clients } = await getRuntime();
  const envTimeout = Number(process.env.SKILLMUX_EVAL_READY_TIMEOUT_MS);
  await waitForRetrievalReady(clients, {
    timeoutMs: options.readyTimeoutMs ?? (Number.isFinite(envTimeout) && envTimeout >= 0 ? envTimeout : 30_000),
  });
  // Backfill after the endpoint answers, so a warming embedding service cannot leave vectors missing.
  await backfillEmbeddings();

  const lexicalRankings: string[][] = [];
  const hybridRankings: string[][] = [];
  const caseResults: EvalCaseResult[] = [];
  const kRerank = config.recall.k_rerank ?? Math.min(10, config.recall.k_lexical + config.recall.k_vector);

  for (const evalCase of cases) {
    const start = performance.now();
    const retrievalResult = await retrieveAndRerank({ query: evalCase.query });

    // lexical metrics use lexical rank
    lexicalRankings.push(
      retrievalResult.trace
        .filter((candidate) => candidate.lexical_rank !== null)
        .sort((a, b) => a.lexical_rank! - b.lexical_rank!)
        .map((candidate) => candidate.skill_id),
    );

    // retrieveAndRerank returns candidates in the exact order delivered to the
    // caller: reranked when available, otherwise fused or lexical fallback.
    hybridRankings.push(
      retrievalResult.candidates.map((candidate) => candidate.skill_id),
    );

    const latency_ms = Math.round(performance.now() - start);
    const candidateDetails: CandidateEvalDetail[] = retrievalResult.trace;

    caseResults.push({
      query: evalCase.query,
      ...(evalCase.split !== undefined ? { split: evalCase.split } : {}),
      relevant_skill_ids: evalCase.relevant_skill_ids,
      best_rank: bestRelevantRank(hybridRankings[hybridRankings.length - 1]!, evalCase.relevant_skill_ids),
      retrieval: retrievalResult.retrieval,
      degraded_from: retrievalResult.degraded_from ?? null,
      degradation_reason: retrievalResult.degradation_reason ?? null,
      latency_ms,
      recall_settings: {
        k_lexical: config.recall.k_lexical,
        k_vector: config.recall.k_vector,
        k_rerank: kRerank,
      },
      candidates: candidateDetails,
    });
  }

  const judged_queries = cases.filter(isJudged).length;
  const unjudged_queries = cases.length - judged_queries;

  return {
    queries: cases.length,
    judged_queries,
    unjudged_queries,
    ...summarizeDegradation(caseResults),
    lexical: computeRankingMetrics(lexicalRankings, cases),
    hybrid: computeRankingMetrics(hybridRankings, cases),
    by_split: computeSplitMetrics(lexicalRankings, hybridRankings, cases),
    cases: caseResults,
  };
}
