import { expect, test } from "bun:test";
import packageJson from "../package.json" with { type: "json" };
import { computeConfigHash } from "../src/config-service";
import { buildServerStatus } from "../src/server-status";
import type { Config } from "../src/types";

const config = {
  vault_path: "/vault",
  local_vault_paths: [],
  agents: [],
  state_dir: "/state",
  recall: { k_lexical: 20, k_vector: 20, k_rerank: 10 },
  output: { top_k: 5, max_top_k: 50 },
  inference: { mode: "local", bundle: "b", models_dir: "/m", embedding: { model: "bge", dimension: 3 } },
} as Config;

const readiness = {
  status: "ready" as const,
  retrieval: "hybrid" as const,
  skills: 3,
  index_current: true,
  embedding: "ready" as const,
  reranker: "not_configured" as const,
};

test("buildServerStatus describes the running config, deployment and readiness", () => {
  const status = buildServerStatus(config, readiness, { RUNNING_IN_DOCKER: "true", SKILLMUX_IMAGE_VARIANT: "slim" });
  expect(status).toEqual({
    version: packageJson.version,
    deployment: { runtime: "docker", image_variant: "slim" },
    readiness,
    active_revision: computeConfigHash(config),
    retrieval_settings: {
      "inference.mode": "local",
      "output.top_k": 5,
      "output.max_top_k": 50,
      "recall.k_lexical": 20,
      "recall.k_vector": 20,
      "recall.k_rerank": 10,
      "inference.embedding.model": "bge",
      "inference.reranker.model": null,
    },
  });
});

test("buildServerStatus carries no endpoint, token or path", () => {
  const text = JSON.stringify(buildServerStatus(config, readiness, {}));
  expect(text).not.toContain("/vault");
  expect(text).not.toContain("/state");
});
