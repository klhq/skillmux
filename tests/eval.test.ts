import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bestRelevantRank,
  buildPromotedCases,
  compareWithBaseline,
  computeRankingMetrics,
  computeSplitMetrics,
  parseBaselineReport,
  type EvalCaseResult,
  type EvalReport,
  evalVault,
  summarizeDegradation,
  waitForRetrievalReady,
  excludeExistingCases,
  loadEvalCases,
  normalizeQuery,
  parseEvalCases,
  queryPromotableFetches,
  type EvalCase,
} from "../src/eval";
import { getAuditRowByRequestId, insertAudit, insertFetch, openAudit } from "../src/db";
import { backfillEmbeddings, configure, rebuildIndex } from "../src/router-core";
import { renderEvalReport } from "../src/commands/eval";
import type { Config } from "../src/types";

const tmp = mkdtempSync(join(tmpdir(), "skillmux-eval-"));
const vault = join(tmp, "vault");
const config: Config = {
  vault_path: vault,
  local_vault_paths: [],
  agents: [],
  state_dir: join(tmp, "state"),
  recall: { k_lexical: 5, k_vector: 5, k_rerank: 5 },
  output: { top_k: 5, max_top_k: 50 },
  inference: {
    mode: "local",
    bundle: "gte-small-v1",
    models_dir: join(tmp, "models"),
    embedding: { model: "Xenova/gte-small", dimension: 3, device: "cpu", dtype: "q8" },
  },
};

const vector = (text: string) => text.includes("stopped") || text.includes("runtime")
  ? Float32Array.from([1, 0, 0])
  : Float32Array.from([0, 1, 0]);

beforeAll(async () => {
  for (const [id, description] of [
    ["docker-manager", "Inspect failed runtime services and container logs."],
    ["image-processing", "Resize and convert image files."],
  ] as const) {
    const dir = join(vault, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: ${description}\n---\nbody`);
  }
  configure({ config, clients: { embed: async (texts) => texts.map(vector) } });
  await rebuildIndex();
  await backfillEmbeddings();
});

afterAll(() => {
  configure({});
  rmSync(tmp, { recursive: true, force: true });
});

describe("ranking evaluation dataset parsing", () => {
  test("accepts valid dataset with query, split, and relevant_skill_ids", () => {
    const path = join(tmp, "valid-queries.json");
    writeFileSync(
      path,
      JSON.stringify([
        { query: "run docker logs", split: "tune", relevant_skill_ids: ["docker-manager"] },
        { query: "unjudged query", split: "test", relevant_skill_ids: [] },
      ]),
    );
    const cases = loadEvalCases(path);
    expect(cases).toEqual([
      { query: "run docker logs", split: "tune", relevant_skill_ids: ["docker-manager"] },
      { query: "unjudged query", split: "test", relevant_skill_ids: [] },
    ]);
  });

  test("rejects legacy 'expected' field with actionable migration error", () => {
    const path = join(tmp, "legacy-expected.json");
    writeFileSync(path, JSON.stringify([{ query: "run docker logs", expected: ["docker-manager"] }]));
    expect(() => loadEvalCases(path)).toThrow(/expected.*relevant_skill_ids/i);
  });

  test("rejects legacy 'expected_outcome' field with actionable migration error", () => {
    const path = join(tmp, "legacy-outcome.json");
    writeFileSync(
      path,
      JSON.stringify([
        { query: "run docker logs", expected_outcome: "matched", relevant_skill_ids: ["docker-manager"] },
      ]),
    );
    expect(() => loadEvalCases(path)).toThrow(/expected_outcome/i);
  });

  test("rejects malformed evaluation fixtures", () => {
    const path = join(tmp, "invalid-queries.json");
    writeFileSync(path, JSON.stringify([{ query: "", relevant_skill_ids: [] }]));
    expect(() => loadEvalCases(path)).toThrow();
  });

  test("rejects an empty split", () => {
    expect(() => parseEvalCases([{ query: "q", split: " ", relevant_skill_ids: ["x"] }])).toThrow(/split/);
  });

  test("rejects empty or duplicate relevant skill IDs", () => {
    expect(() => parseEvalCases([
      { query: "empty label", relevant_skill_ids: [""] },
    ])).toThrow(/non-empty/i);
    expect(() => parseEvalCases([
      { query: "duplicate label", relevant_skill_ids: ["skill-a", "skill-a"] },
    ])).toThrow(/duplicate/i);
  });
});

describe("normalizeQuery", () => {
  test("trims, collapses internal whitespace, and lowercases", () => {
    expect(normalizeQuery("  Run   Docker Logs  ")).toBe("run docker logs");
  });
});

describe("buildPromotedCases (AC17)", () => {
  test("groups fetched skill ids by normalized query, deduplicated, as split: observed", () => {
    const fetches = [
      { query: "run docker logs", skill_id: "docker-manager" },
      { query: "Run   Docker Logs", skill_id: "docker-manager" },
      { query: "Run   Docker Logs", skill_id: "log-viewer" },
      { query: "write clearly", skill_id: "writing-clearly" },
    ];

    const cases = buildPromotedCases(fetches);

    expect(cases).toEqual([
      { query: "run docker logs", split: "observed", relevant_skill_ids: ["docker-manager", "log-viewer"] },
      { query: "write clearly", split: "observed", relevant_skill_ids: ["writing-clearly"] },
    ]);
  });
});

describe("excludeExistingCases (AC18)", () => {
  test("skips cases whose normalized query already exists in the target file rather than rewriting them", () => {
    const candidates: EvalCase[] = [
      { query: "run docker logs", split: "observed", relevant_skill_ids: ["docker-manager"] },
      { query: "new query", split: "observed", relevant_skill_ids: ["writing-clearly"] },
    ];
    const existing: EvalCase[] = [{ query: "Run Docker Logs", split: "tune", relevant_skill_ids: ["docker-manager"] }];

    const result = excludeExistingCases(candidates, existing);

    expect(result.cases).toEqual([{ query: "new query", split: "observed", relevant_skill_ids: ["writing-clearly"] }]);
    expect(result.skipped).toBe(1);
  });
});

describe("queryPromotableFetches (AC17)", () => {
  test("joins fetches to their resolve's query, ignoring uncorrelated fetches and fetches before the window", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "skillmux-eval-promote-"));
    const db = openAudit(stateDir);
    insertAudit(db, {
      ts: "2026-07-10T00:00:00.000Z",
      request_id: "req-1",
      query: "run docker logs",
      retrieval: "reranked",
      candidates: [{ skill_id: "docker-manager", score: 0.9 }],
      latency_ms: 12,
    });
    const resolveId = getAuditRowByRequestId(db, "req-1")!.id;
    insertFetch(db, {
      ts: "2026-07-10T00:00:01.000Z",
      skill_id: "docker-manager",
      request_id: "req-1",
      resolve_audit_id: resolveId,
      rank_at_resolve: 1,
    });
    insertFetch(db, { ts: "2026-07-10T00:00:02.000Z", skill_id: "orphan-skill", resolve_audit_id: null, rank_at_resolve: null });
    insertFetch(db, { ts: "2026-01-01T00:00:00.000Z", skill_id: "docker-manager", resolve_audit_id: resolveId, rank_at_resolve: 1 });

    const rows = queryPromotableFetches(db, "2026-06-01T00:00:00.000Z");

    expect(rows).toEqual([{ query: "run docker logs", skill_id: "docker-manager" }]);

    db.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
});

describe("ranking metrics computation", () => {
  test("computes recall@5, recall@10, MRR, and nDCG@10 accurately for single-relevant cases", () => {
    const cases: EvalCase[] = [
      { query: "q1", relevant_skill_ids: ["skill-a"] },
      { query: "q2", relevant_skill_ids: ["skill-b"] },
    ];
    // q1: skill-a at rank 1 (recall@5=1, recall@10=1, MRR=1, nDCG@10=1)
    // q2: skill-b at rank 2 (recall@5=1, recall@10=1, MRR=0.5, nDCG@10=1/log2(3) / 1)
    const rankings = [
      ["skill-a", "x", "y"],
      ["x", "skill-b", "y"],
    ];
    const metrics = computeRankingMetrics(rankings, cases);
    expect(metrics.recall_at_5).toBe(1);
    expect(metrics.recall_at_10).toBe(1);
    expect(metrics.mrr).toBe((1 + 0.5) / 2);
    const expectedNdcgQ2 = (1 / Math.log2(3)) / (1 / Math.log2(2));
    expect(metrics.ndcg_at_10).toBeCloseTo((1 + expectedNdcgQ2) / 2, 5);
  });

  test("computes multi-relevant cases with partial recall and proper IDCG normalization", () => {
    const cases: EvalCase[] = [
      { query: "multi", relevant_skill_ids: ["skill-a", "skill-b"] },
    ];
    // skill-a at rank 1, skill-b at rank 3
    const rankings = [["skill-a", "x", "skill-b", "y"]];
    const metrics = computeRankingMetrics(rankings, cases);
    expect(metrics.recall_at_5).toBe(1.0);
    expect(metrics.recall_at_10).toBe(1.0);
    expect(metrics.mrr).toBe(1.0); // first relevant is rank 1 -> 1/1
    const dcg = 1 / Math.log2(2) + 1 / Math.log2(4); // 1 + 0.5 = 1.5
    const idcg = 1 / Math.log2(2) + 1 / Math.log2(3); // 1 + 1/log2(3)
    expect(metrics.ndcg_at_10).toBeCloseTo(dcg / idcg, 5);
  });

  test("excludes unjudged queries from metric denominator and reports zero for all-unjudged", () => {
    const mixedCases: EvalCase[] = [
      { query: "judged", relevant_skill_ids: ["skill-a"] },
      { query: "unjudged", relevant_skill_ids: [] },
    ];
    const rankings = [
      ["skill-a"],
      ["other"],
    ];
    const metrics = computeRankingMetrics(rankings, mixedCases);
    expect(metrics.recall_at_5).toBe(1);
    expect(metrics.recall_at_10).toBe(1);
    expect(metrics.mrr).toBe(1);
    expect(metrics.ndcg_at_10).toBe(1);

    const allUnjudged: EvalCase[] = [
      { query: "unjudged1", relevant_skill_ids: [] },
      { query: "unjudged2", relevant_skill_ids: [] },
    ];
    const unjudgedMetrics = computeRankingMetrics([["a"], ["b"]], allUnjudged);
    expect(unjudgedMetrics).toEqual({
      recall_at_5: 0,
      recall_at_10: 0,
      mrr: 0,
      ndcg_at_10: 0,
    });
  });
});

describe("local labeled evaluation", () => {
  test("reports lexical and hybrid recall@5, recall@10, MRR, nDCG@10, and queries breakdown without a reranker", async () => {
    const report = await evalVault([
      { query: "why did my container stop", relevant_skill_ids: ["docker-manager"] },
      { query: "unlabelled query", relevant_skill_ids: [] },
    ]);
    expect(report.queries).toBe(2);
    expect(report.judged_queries).toBe(1);
    expect(report.unjudged_queries).toBe(1);
    expect(report.degraded_cases).toBe(0);
    expect(report.degradation_reasons).toEqual({});
    expect(report.hybrid.recall_at_5).toBe(1);
    expect(report.hybrid.recall_at_10).toBe(1);
    expect(report.hybrid.mrr).toBe(1);
    expect(report.hybrid.ndcg_at_10).toBe(1);
    expect(report.lexical.recall_at_5).toBe(1);
    expect(report.lexical.recall_at_10).toBe(1);
    expect(report.lexical.mrr).toBe(1);
    expect(report.lexical.ndcg_at_10).toBe(1);
  });

  test("records case details including candidates, relevant_skill_ids, latency, recall settings, and degradation state without outcome", async () => {
    const remoteConfig: Config = {
      ...config,
      recall: { k_lexical: 5, k_vector: 5, k_rerank: 2 },
      inference: {
        mode: "remote",
        timeout_ms: 2000,
        embedding: {
          provider: "openai",
          endpoint: "http://127.0.0.1:9/v1/embeddings",
          model: "test-embedding",
          dimension: 3,
        },
        reranker: {
          adapter: "jina-v1",
          endpoint: "http://127.0.0.1:9/rerank",
          model: "test-reranker",
        },
      },
    };
    configure({
      config: remoteConfig,
      clients: {
        embed: async (texts) => texts.map(vector),
        rerank: async (_query, docs) => docs.map((doc) => doc.skill_id === "docker-manager" ? 0.99 : 0.1),
      },
    });

    const report = await evalVault([{ query: "why did my container stop", relevant_skill_ids: ["docker-manager"] }]);
    expect(report.cases).toBeDefined();
    expect(report.cases!.length).toBe(1);
    const c = report.cases![0]!;
    expect(c.query).toBe("why did my container stop");
    expect(c.relevant_skill_ids).toEqual(["docker-manager"]);
    expect((c as any).expected).toBeUndefined();
    expect((c as any).outcome).toBeUndefined();
    expect(c.recall_settings.k_lexical).toBe(5);
    expect(c.recall_settings.k_vector).toBe(5);
    expect(c.recall_settings.k_rerank).toBe(2);
    expect(c.candidates.length).toBeGreaterThan(0);
    expect(c.candidates[0]!.fused_rank).toBe(1);
    expect(c.candidates[0]!.reranked_rank).toBe(1);
    expect(c.retrieval).toBe("reranked");

    configure({ config, clients: { embed: async (texts) => texts.map(vector) } });
  });

  test("uses delivered fused order when reranker degrades", async () => {
    const remoteConfig: Config = {
      ...config,
      recall: { k_lexical: 5, k_vector: 5, k_rerank: 2 },
      inference: {
        mode: "remote",
        timeout_ms: 2000,
        embedding: {
          provider: "openai",
          endpoint: "http://127.0.0.1:9/v1/embeddings",
          model: "test-embedding",
          dimension: 3,
        },
        reranker: {
          adapter: "jina-v1",
          endpoint: "http://127.0.0.1:9/rerank",
          model: "test-reranker",
        },
      },
    };
    configure({
      config: remoteConfig,
      clients: {
        embed: async (texts) => texts.map(vector),
        rerank: async () => {
          throw new Error("Reranker unreachable");
        },
      },
    });

    const report = await evalVault(
      [{ query: "why did my container stop", relevant_skill_ids: ["docker-manager"] }],
      { readyTimeoutMs: 0 },
    );
    expect(report.cases).toBeDefined();
    expect(report.cases![0]!.retrieval).toBe("hybrid");
    expect(report.cases![0]!.degraded_from).toBe("reranked");
    expect(report.hybrid.recall_at_5).toBe(1);
    expect(report.hybrid.mrr).toBe(1);
    expect(report.degraded_cases).toBe(1);
    expect(report.degradation_reasons).toEqual({ reranker_unavailable: 1 });

    configure({ config, clients: { embed: async (texts) => texts.map(vector) } });
  });
});

describe("eval degradation summary and readiness", () => {
  const base = { relevant_skill_ids: [], latency_ms: 0, recall_settings: { k_lexical: 1, k_vector: 1, k_rerank: 1 }, candidates: [] };

  test("summarizeDegradation counts degraded cases by reason", () => {
    const summary = summarizeDegradation([
      { ...base, query: "a", retrieval: "reranked" },
      { ...base, query: "b", retrieval: "hybrid", degraded_from: "reranked", degradation_reason: "reranker_timeout" },
      { ...base, query: "c", retrieval: "hybrid", degraded_from: "reranked", degradation_reason: "reranker_timeout" },
      { ...base, query: "d", retrieval: "lexical", degraded_from: "hybrid", degradation_reason: "embedding_unavailable" },
    ]);
    expect(summary).toEqual({
      degraded_cases: 3,
      degradation_reasons: { reranker_timeout: 2, embedding_unavailable: 1 },
    });
  });

  test("waitForRetrievalReady retries until both endpoints answer", async () => {
    let embedCalls = 0;
    let rerankCalls = 0;
    await waitForRetrievalReady(
      {
        embed: async () => {
          if (++embedCalls < 3) throw new Error("warming up");
          return [];
        },
        rerank: async () => {
          if (++rerankCalls < 2) throw new Error("warming up");
          return [];
        },
      },
      { timeoutMs: 2000, intervalMs: 5 },
    );
    expect(embedCalls).toBe(3);
    expect(rerankCalls).toBe(2);
  });

  test("waitForRetrievalReady gives up at the timeout without throwing, and skips an absent reranker", async () => {
    await waitForRetrievalReady({ embed: async () => { throw new Error("down"); } }, { timeoutMs: 30, intervalMs: 5 });
    let embedCalls = 0;
    await waitForRetrievalReady({ embed: async () => { embedCalls++; return []; } }, { timeoutMs: 1000, intervalMs: 5 });
    expect(embedCalls).toBe(1);
  });
});

describe("per-split metrics", () => {
  const cases: EvalCase[] = [
    { query: "a", split: "tune", relevant_skill_ids: ["x"] },
    { query: "b", split: "tune", relevant_skill_ids: ["y"] },
    { query: "c", split: "holdout", relevant_skill_ids: ["z"] },
    { query: "d", relevant_skill_ids: ["x"] },
    { query: "e", relevant_skill_ids: [] },
  ];
  const hybrid = [["x"], ["w", "y"], ["w"], ["w", "w2", "x"], ["x"]];
  const lexical = [["w", "x"], ["y"], ["z"], [], []];

  test("scores each split on its own and groups cases without a split under unsplit", () => {
    const bySplit = computeSplitMetrics(lexical, hybrid, cases);
    expect(Object.keys(bySplit).sort()).toEqual(["holdout", "tune", "unsplit"]);
    expect(bySplit.tune!.queries).toBe(2);
    expect(bySplit.tune!.hybrid.mrr).toBeCloseTo((1 + 1 / 2) / 2);
    expect(bySplit.tune!.lexical.mrr).toBeCloseTo((1 / 2 + 1) / 2);
    expect(bySplit.holdout!.hybrid.recall_at_5).toBe(0);
    expect(bySplit.holdout!.lexical.recall_at_5).toBe(1);
    expect(bySplit.unsplit).toMatchObject({ queries: 2, judged_queries: 1 });
    expect(bySplit.unsplit!.hybrid.mrr).toBeCloseTo(1 / 3);
  });

  test("leaves the overall metrics as the whole case set scores them", () => {
    const overall = computeRankingMetrics(hybrid, cases);
    expect(overall.mrr).toBeCloseTo((1 + 1 / 2 + 0 + 1 / 3) / 4);
  });

  test("evalVault reports by_split and each case's split and best rank", async () => {
    const report = await evalVault([
      { query: "why did my container stop", split: "tune", relevant_skill_ids: ["docker-manager"] },
      { query: "resize an image file", split: "holdout", relevant_skill_ids: ["image-processing"] },
      { query: "unlabelled query", relevant_skill_ids: [] },
    ]);
    expect(Object.keys(report.by_split!).sort()).toEqual(["holdout", "tune", "unsplit"]);
    expect(report.by_split!.tune!.hybrid.mrr).toBe(1);
    expect(report.cases![0]).toMatchObject({ split: "tune", best_rank: 1 });
    expect(report.cases![2]!.split).toBeUndefined();
    expect(report.cases![2]!.best_rank).toBeNull();
  });
});

describe("baseline comparison", () => {
  const result = (query: string, best_rank: number | null, split?: string): EvalCaseResult => ({
    query,
    ...(split ? { split } : {}),
    relevant_skill_ids: ["x"],
    best_rank,
    retrieval: "hybrid",
    latency_ms: 0,
    recall_settings: { k_lexical: 1, k_vector: 1, k_rerank: 1 },
    candidates: [],
  });

  test("bestRelevantRank is 1-based and null when no relevant skill is ranked", () => {
    expect(bestRelevantRank(["a", "b", "x"], ["x", "y"])).toBe(3);
    expect(bestRelevantRank(["a"], ["x"])).toBeNull();
    expect(bestRelevantRank(["a"], [])).toBeNull();
  });

  test("lists moved cases, skips equal ranks, and reports added and removed cases", () => {
    const changes = compareWithBaseline(
      [result("moved up", 1, "tune"), result("same", 2), result("new case", 4), result("dropped out", null)],
      [result("Moved  Up", 11, "tune"), result("same", 2), result("old case", 5), result("dropped out", 3)],
    );
    expect(changes).toEqual([
      { query: "moved up", split: "tune", change: "changed", baseline_rank: 11, rank: 1 },
      { query: "new case", change: "added", baseline_rank: null, rank: 4 },
      { query: "dropped out", change: "changed", baseline_rank: 3, rank: null },
      { query: "old case", change: "removed", baseline_rank: 5, rank: null },
    ]);
  });

  test("pairs repeated queries in file order", () => {
    const changes = compareWithBaseline([result("q", 1), result("q", 2), result("q", 3)], [result("q", 1), result("q", 5)]);
    expect(changes).toEqual([
      { query: "q", change: "changed", baseline_rank: 5, rank: 2 },
      { query: "q", change: "added", baseline_rank: null, rank: 3 },
    ]);
  });

  test("refuses a baseline that is not a report or predates per-case ranks", () => {
    expect(() => parseBaselineReport([])).toThrow("not an eval report");
    const metrics = { recall_at_5: 0, recall_at_10: 0, mrr: 0, ndcg_at_10: 0 };
    const old = { queries: 1, lexical: metrics, hybrid: metrics, cases: [{ query: "q", candidates: [] }] };
    expect(() => parseBaselineReport(old)).toThrow("predates per-case ranks");
    const current = { ...old, by_split: {}, cases: [{ query: "q", best_rank: null }] };
    expect(() => parseBaselineReport(current)).not.toThrow();
    expect(parseBaselineReport({ ok: true, context: "local", data: current }).cases?.[0]?.query).toBe("q");
    expect(() => parseBaselineReport({ ok: true, data: old })).toThrow("predates per-case ranks");
    // Shapes that would otherwise pass and then crash the output after a full run.
    expect(() => parseBaselineReport({ ...current, lexical: {} })).toThrow("not an eval report");
    expect(() => parseBaselineReport({ ...current, by_split: { tune: { lexical: metrics } } })).toThrow('split "tune"');
    expect(() => parseBaselineReport({ ...current, cases: [{ query: "q", best_rank: "3" }] })).toThrow("invalid best_rank");
  });

  test("the human report shows both runs per split and the moved cases", () => {
    const metrics = (mrr: number) => ({ recall_at_5: 1, recall_at_10: 1, mrr, ndcg_at_10: 1 });
    const report = (mrr: number, splits: string[]): EvalReport => ({
      queries: 1,
      judged_queries: 1,
      unjudged_queries: 0,
      degraded_cases: 0,
      degradation_reasons: {},
      lexical: metrics(mrr),
      hybrid: metrics(mrr),
      by_split: Object.fromEntries(splits.map((s) => [s, { queries: 1, judged_queries: 1, lexical: metrics(mrr), hybrid: metrics(mrr) }])),
    });
    const lines = renderEvalReport(report(1, ["unsplit", "tune"]), report(0.5, ["tune", "holdout"]), [
      { query: "moved up", split: "tune", change: "changed", baseline_rank: 11, rank: 1 },
      { query: "gone", change: "removed", baseline_rank: 5, rank: null },
    ]);
    const text = lines.join("\n");
    expect(lines).toContain("hybrid MRR:        1.000 (baseline 0.500)");
    expect(text.indexOf("split holdout: not in this run")).toBeLessThan(text.indexOf("split tune:"));
    expect(text.indexOf("split tune:")).toBeLessThan(text.indexOf("split unsplit:"));
    expect(text).toContain("  hybrid baseline    recall@5 1.000  recall@10 1.000  MRR 0.500");
    expect(text).toMatch(/11 -> 1 +\[tune\] moved up/);
    expect(text).toMatch(/5 -> - +removed gone/);
  });
});
