import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { cleanupTempDirs, tempDir } from "./git-remote-fixture";

const CLI_PATH = join(process.cwd(), "src/cli.ts");

let server: ReturnType<typeof Bun.serve>;
let serverVersion = "";
let serverTopK = 10;
/** top_k the server runs, when it differs from its config file. Null for a server older than /status. */
let runningTopK: number | null = null;
let env: Record<string, string>;

function effective(topK: number) {
  return {
    output: { top_k: topK, max_top_k: 50 },
    recall: { k_lexical: 30, k_vector: 30, k_rerank: 50 },
    inference: {
      mode: "remote",
      timeout_ms: 500,
      embedding: { provider: "openai", endpoint: "http://127.0.0.1:9/v1/embeddings", model: "test-embedding", dimension: 3 },
      reranker: { adapter: "jina-v1", endpoint: "http://127.0.0.1:9/rerank", model: "test-reranker" },
    },
  };
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/admin/v1/capabilities") {
        return Response.json({ persistence: "durable", config_read: true, config_write: false });
      }
      if (path === "/admin/v1/config") {
        return Response.json({
          effective: effective(serverTopK),
          sources: {},
          active_revision: "r1",
          ...(runningTopK === null ? {} : { status: { retrieval_settings: { "output.top_k": runningTopK } } }),
          runtime: {
            version: serverVersion,
            deployment_runtime: "docker",
            image_variant: "full",
            runtime: "running",
            readiness: { status: "ready", retrieval: "reranked", skills: 1 },
            active_revision: "r1",
            restart_required_keys: [],
            last_reload_error: null,
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const root = tempDir();
  const configPath = join(root, "config.toml");
  writeFileSync(
    configPath,
    [
      `vault_path = "${join(root, "vault")}"`,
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
      'endpoint = "http://127.0.0.1:9/v1/embeddings"',
      'model = "test-embedding"',
      "dimension = 3",
      "[inference.reranker]",
      'adapter = "jina-v1"',
      'endpoint = "http://127.0.0.1:9/rerank"',
      'model = "test-reranker"',
      "",
    ].join("\n"),
  );
  env = { ...process.env, HOME: root, SKILLMUX_CONFIG: configPath, SKILLMUX_ADMIN_TOKEN: "test-token" } as Record<string, string>;
});

afterAll(() => {
  server.stop(true);
  cleanupTempDirs();
});

async function doctor(...extra: string[]) {
  const proc = Bun.spawn(["bun", CLI_PATH, "doctor", "--server", `http://127.0.0.1:${server.port}`, ...extra], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("skillmux doctor against a remote server", () => {
  test("says nothing about drift when versions and settings match", async () => {
    serverVersion = packageJson.version;
    serverTopK = 10;
    const result = await doctor();
    expect({ code: result.exitCode, err: result.stderr }).toEqual({ code: 0, err: "" });
    expect(result.stdout).not.toContain("warning:");
    expect(result.stdout).toContain("readiness: ready (retrieval: reranked)");
  });

  test("compares against the settings the server runs, not its config file", async () => {
    serverVersion = packageJson.version;
    serverTopK = 10;
    runningTopK = 7;
    try {
      const result = await doctor();
      expect(result.stdout).toContain("warning: output.top_k differs: client 10, server 7");
    } finally {
      runningTopK = null;
    }
  });

  test("warns when the server is a minor version behind and top_k differs", async () => {
    const [major, minor] = packageJson.version.split(".").map(Number);
    serverVersion = `${major}.${Math.max(0, minor! - 1)}.0`;
    if (minor === 0) serverVersion = `${major! - 1}.9.0`;
    serverTopK = 5;
    const result = await doctor();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("warning: the server is older than this client");
    expect(result.stdout).toContain('warning: output.top_k differs: client 10, server 5');
  });

  test("a patch-only gap is shown but not warned about, and --json carries the drift", async () => {
    const [major, minor, patch] = packageJson.version.split(".").map(Number);
    serverVersion = `${major}.${minor}.${patch! + 1}`;
    serverTopK = 10;
    const result = await doctor("--json");
    const data = JSON.parse(result.stdout).data;
    expect(data.version_drift).toMatchObject({ drift: "patch", direction: "server_newer" });
    expect(data.settings_drift).toEqual([]);
  });
});
