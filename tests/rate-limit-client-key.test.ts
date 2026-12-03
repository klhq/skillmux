import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configure } from "../src/router-core";
import { startServer, type ServerHandle } from "../src/server";
import type { Config } from "../src/types";

const SERVER_TOKEN = "agent-token";
const ADMIN_TOKEN = "operator-token";
const dirs: string[] = [];
let handle: ServerHandle | undefined;

afterEach(async () => {
  await handle?.stop();
  handle = undefined;
  configure({});
  delete process.env.RL_TEST_SERVER_TOKEN;
  delete process.env.RL_TEST_ADMIN_TOKEN;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(trustProxy: boolean | string[] = false): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "skillmux-rate-key-"));
  dirs.push(root);
  mkdirSync(join(root, "vault"), { recursive: true });
  process.env.RL_TEST_SERVER_TOKEN = SERVER_TOKEN;
  process.env.RL_TEST_ADMIN_TOKEN = ADMIN_TOKEN;
  const config: Config = {
    vault_path: join(root, "vault"),
    local_vault_paths: [],
    agents: [],
    state_dir: join(root, "state"),
    recall: { k_lexical: 20, k_vector: 20, k_rerank: 10 },
    output: { top_k: 10, max_top_k: 50 },
    inference: {
      mode: "local",
      bundle: "gte-small-v1",
      models_dir: join(root, "models"),
      embedding: { model: "Xenova/gte-small", dimension: 3 },
    },
    server: {
      hostname: "127.0.0.1",
      auth_enabled: true,
      auth_token_env: "RL_TEST_SERVER_TOKEN",
      allowed_origins: [],
      admin: { enabled: true, token_env: "RL_TEST_ADMIN_TOKEN" },
      rate_limit: { enabled: true, requests_per_minute: 2, trust_proxy: trustProxy },
    },
  };
  handle = await startServer({
    transport: "http",
    port: 0,
    config,
    clients: { embed: async (texts) => texts.map(() => Float32Array.from([1, 0, 0])) },
  });
  return `http://127.0.0.1:${handle.port}`;
}

async function statusOf(url: string, token?: string, forwardedFor?: string): Promise<number> {
  const headers = new Headers();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (forwardedFor) headers.set("X-Forwarded-For", forwardedFor);
  const res = await fetch(url, { headers });
  await res.arrayBuffer();
  return res.status;
}

describe("rate limit client key", () => {
  test("a new random token on each request does not escape the limit", async () => {
    const base = await start();
    expect(await statusOf(`${base}/status`, "random-1")).toBe(401);
    expect(await statusOf(`${base}/status`, "random-2")).toBe(401);
    expect(await statusOf(`${base}/status`, "random-3")).toBe(429);
  });

  test("verified tokens keep their own buckets, apart from refused requests from the same address", async () => {
    const base = await start();
    expect(await statusOf(`${base}/status`, "random-1")).toBe(401);
    expect(await statusOf(`${base}/status`, "random-2")).toBe(401);
    expect(await statusOf(`${base}/status`, "random-3")).toBe(429);
    expect(await statusOf(`${base}/status`, SERVER_TOKEN)).toBe(200);
    expect(await statusOf(`${base}/status`, ADMIN_TOKEN)).toBe(200);
  });

  test("with trust_proxy, agents behind one gateway and one token get separate limits", async () => {
    const base = await start(["127.0.0.1"]);
    expect(await statusOf(`${base}/status`, SERVER_TOKEN, "198.51.100.1")).toBe(200);
    expect(await statusOf(`${base}/status`, SERVER_TOKEN, "198.51.100.1")).toBe(200);
    expect(await statusOf(`${base}/status`, SERVER_TOKEN, "198.51.100.1")).toBe(429);
    expect(await statusOf(`${base}/status`, SERVER_TOKEN, "198.51.100.2")).toBe(200);
  });

  test("without trust_proxy, the forwarded header changes nothing", async () => {
    const base = await start();
    expect(await statusOf(`${base}/status`, SERVER_TOKEN, "198.51.100.1")).toBe(200);
    expect(await statusOf(`${base}/status`, SERVER_TOKEN, "198.51.100.2")).toBe(200);
    expect(await statusOf(`${base}/status`, SERVER_TOKEN, "198.51.100.3")).toBe(429);
  });
});
