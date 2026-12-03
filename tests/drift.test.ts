import { describe, expect, test } from "bun:test";
import { compareVersions, diffRetrievalSettings, isWarnableDrift, retrievalSettings } from "../src/drift";
import type { Config } from "../src/types";

describe("compareVersions", () => {
  test("classifies the gap and its direction", () => {
    expect(compareVersions("1.20.4", "1.20.4")).toEqual({ local: "1.20.4", remote: "1.20.4", drift: "none" });
    expect(compareVersions("1.20.4", "1.20.1")).toMatchObject({ drift: "patch", direction: "server_older" });
    expect(compareVersions("1.20.4", "1.18.0")).toMatchObject({ drift: "minor", direction: "server_older" });
    expect(compareVersions("1.20.4", "1.21.0")).toMatchObject({ drift: "minor", direction: "server_newer" });
    expect(compareVersions("2.0.0", "1.20.4")).toMatchObject({ drift: "major", direction: "server_older" });
  });

  test("warns only for minor or larger gaps", () => {
    expect(isWarnableDrift(compareVersions("1.20.4", "1.20.1"))).toBe(false);
    expect(isWarnableDrift(compareVersions("1.20.4", "1.19.9"))).toBe(true);
    expect(isWarnableDrift(compareVersions("1.20.4", "2.0.0"))).toBe(true);
  });

  test("an unparseable version is unknown, not a warning", () => {
    const result = compareVersions("1.20.4", "dev");
    expect(result.drift).toBe("unknown");
    expect(isWarnableDrift(result)).toBe(false);
  });
});

describe("diffRetrievalSettings", () => {
  const diff = (local: unknown, remote: unknown) =>
    diffRetrievalSettings(retrievalSettings(local as Config), retrievalSettings(remote as Config));
  const base = {
    output: { top_k: 10, max_top_k: 50 },
    recall: { k_lexical: 30, k_vector: 30, k_rerank: 50 },
    inference: {
      mode: "remote",
      timeout_ms: 1000,
      embedding: { provider: "openai", endpoint: "http://a/v1", model: "emb", dimension: 3 },
      reranker: { adapter: "jina-v1", endpoint: "http://a/r", model: "rr" },
    },
  } as unknown as Config;

  test("reports no difference for identical retrieval settings, even with other endpoints", () => {
    const remote = structuredClone(base) as any;
    remote.inference.embedding.endpoint = "http://other/v1";
    expect(diff(base, remote)).toEqual([]);
  });

  test("reports top_k and model differences", () => {
    const remote = structuredClone(base) as any;
    remote.output.top_k = 5;
    remote.inference.reranker.model = "rr2";
    expect(diff(base, remote)).toEqual([
      { key: "output.top_k", local: 10, remote: 5 },
      { key: "inference.reranker.model", local: "rr", remote: "rr2" },
    ]);
  });

  test("a server without a reranker differs from a client with one", () => {
    const remote = structuredClone(base) as any;
    delete remote.inference.reranker;
    expect(diff(base, remote)).toEqual([
      { key: "inference.reranker.model", local: "rr", remote: null },
    ]);
  });

  test("compares models only when both sides use the same inference mode", () => {
    const local = { ...structuredClone(base), inference: { mode: "local", bundle: "b", models_dir: "m", embedding: { model: "bge", dimension: 3 } } } as unknown as Config;
    expect(diff(local, base)).toEqual([
      { key: "inference.mode", local: "local", remote: "remote" },
    ]);
  });

  test("a value the server does not report is not a difference", () => {
    const remote = structuredClone(base) as any;
    delete remote.output.max_top_k;
    expect(diff(base, remote)).toEqual([]);
  });

  test("a config from an older server with a missing section is read, not thrown on", () => {
    const remote = { output: { top_k: 5 } };
    expect(retrievalSettings(remote as unknown as Config)).toEqual({ "output.top_k": 5 });
    expect(diff(base, remote)).toEqual([{ key: "output.top_k", local: 10, remote: 5 }]);
  });
});

test("compareVersions tolerates a non-string server version", () => {
  expect(compareVersions("1.20.4", undefined).drift).toBe("unknown");
});
