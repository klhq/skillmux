import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDirs, tempDir } from "./git-remote-fixture";

const CLI_PATH = join(process.cwd(), "src/cli.ts");

let embeddings: ReturnType<typeof Bun.serve>;
let env: Record<string, string>;

beforeAll(() => {
  embeddings = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { input: string[] | string };
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return Response.json({ data: inputs.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] })) });
    },
  });

  const root = tempDir();
  const vault = join(root, "vault");
  mkdirSync(join(vault, "demo-skill"), { recursive: true });
  writeFileSync(join(vault, "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Debug a container that stopped.\n---\nBody\n");
  const configPath = join(root, "config.toml");
  writeFileSync(
    configPath,
    [
      `vault_path = "${vault}"`,
      `state_dir = "${join(root, "state")}"`,
      "agents = []",
      "[recall]",
      "k_lexical = 30",
      "k_vector = 30",
      "k_rerank = 50",
      "[inference]",
      'mode = "remote"',
      "timeout_ms = 500",
      "[inference.embedding]",
      'provider = "openai"',
      `endpoint = "http://127.0.0.1:${embeddings.port}/v1/embeddings"`,
      'model = "test-embedding"',
      "dimension = 3",
      "[inference.reranker]",
      'adapter = "jina-v1"',
      'endpoint = "http://127.0.0.1:9/rerank"',
      'model = "test-reranker"',
      "",
    ].join("\n"),
  );
  env = { ...process.env, HOME: root, SKILLMUX_CONFIG: configPath, SKILLMUX_EVAL_READY_TIMEOUT_MS: "0" } as Record<string, string>;
});

afterAll(() => {
  embeddings.stop(true);
  cleanupTempDirs();
});

async function run(args: string[]) {
  const proc = Bun.spawn(["bun", CLI_PATH, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("skillmux eval with an unreachable reranker", () => {
  test("warns above the metrics and exits 1", async () => {
    const idx = await run(["index"]);
    expect({ code: idx.exitCode, err: idx.stderr }).toEqual({ code: 0, err: "" });
    const result = await run(["eval"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toMatch(/WARNING: \d+ of \d+ cases used degraded retrieval \(reranker_\w+=\d+/);
    expect(result.stdout.indexOf("WARNING")).toBeLessThan(result.stdout.indexOf("holdout queries"));
  });

  test("--allow-degraded exits 0 as the first argument and still reports the count", async () => {
    const result = await run(["eval", "--allow-degraded", "--json"]);
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout).data;
    expect(report.degraded_cases).toBeGreaterThan(0);
    expect(Object.keys(report.degradation_reasons).every((r) => r.startsWith("reranker_"))).toBe(true);
  });

  test("an unknown option is rejected even in first position", async () => {
    const result = await run(["eval", "--bogus"]);
    expect(result.exitCode).toBe(2);
  });
});
