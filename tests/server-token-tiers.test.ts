import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContextAdapter } from "../src/adapters";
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
  delete process.env.TIER_TEST_SERVER_TOKEN;
  delete process.env.TIER_TEST_ADMIN_TOKEN;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(server: { auth: boolean; admin: boolean }): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "skillmux-token-tiers-"));
  dirs.push(root);
  mkdirSync(join(root, "vault"), { recursive: true });
  process.env.TIER_TEST_SERVER_TOKEN = SERVER_TOKEN;
  process.env.TIER_TEST_ADMIN_TOKEN = ADMIN_TOKEN;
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
      auth_enabled: server.auth,
      auth_token_env: "TIER_TEST_SERVER_TOKEN",
      allowed_origins: [],
      admin: { enabled: server.admin, token_env: "TIER_TEST_ADMIN_TOKEN" },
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

async function statusOf(url: string, token?: string, init: RequestInit = {}): Promise<number> {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const res = await fetch(url, { ...init, headers });
  await res.arrayBuffer();
  return res.status;
}

const mcpList: RequestInit = {
  method: "POST",
  headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
};

describe("token tiers", () => {
  test("with auth and admin on and two different tokens, each token reaches its own tiers", async () => {
    const base = await start({ auth: true, admin: true });

    // Open tier.
    expect(await statusOf(`${base}/health`)).toBe(200);
    expect(await statusOf(`${base}/metrics`)).toBe(200);

    // Server-token tier: the agent token and the admin token both pass.
    expect(await statusOf(`${base}/status`)).toBe(401);
    expect(await statusOf(`${base}/status`, SERVER_TOKEN)).toBe(200);
    expect(await statusOf(`${base}/status`, ADMIN_TOKEN)).toBe(200);
    expect(await statusOf(`${base}/stats?since=30d`, ADMIN_TOKEN)).toBe(200);
    expect(await statusOf(`${base}/mcp`, SERVER_TOKEN, mcpList)).toBe(200);
    expect(await statusOf(`${base}/mcp`, ADMIN_TOKEN, mcpList)).toBe(200);

    // Admin tier: only the admin token. Before the tiers, this needed both tokens in one
    // header, so it answered 401 to either unless the two were equal.
    expect(await statusOf(`${base}/admin/v1/config`)).toBe(401);
    expect(await statusOf(`${base}/admin/v1/config`, SERVER_TOKEN)).toBe(401);
    expect(await statusOf(`${base}/admin/v1/config`, ADMIN_TOKEN)).toBe(200);
  });

  test("an agent token is told it needs the admin token", async () => {
    const base = await start({ auth: true, admin: true });
    const res = await fetch(`${base}/admin/v1/capabilities`, { headers: { Authorization: `Bearer ${SERVER_TOKEN}` } });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("needs the admin token");
  });

  test("without auth, the server-token tier is open and the admin tier still needs the admin token", async () => {
    const base = await start({ auth: false, admin: true });
    expect(await statusOf(`${base}/status`)).toBe(200);
    expect(await statusOf(`${base}/admin/v1/config`)).toBe(401);
    expect(await statusOf(`${base}/admin/v1/config`, ADMIN_TOKEN)).toBe(200);
  });

  test("with the admin API off, the admin token grants nothing beyond any other string", async () => {
    const base = await start({ auth: true, admin: false });
    expect(await statusOf(`${base}/admin/v1/config`, ADMIN_TOKEN)).toBe(403);
    expect(await statusOf(`${base}/status`, ADMIN_TOKEN)).toBe(401);
    expect(await statusOf(`${base}/status`, SERVER_TOKEN)).toBe(200);
    // The refusal does not offer a token the server ignores.
    expect(await (await fetch(`${base}/status`)).text()).not.toContain("admin token");
  });

  test("an empty admin token variable refuses every admin request, even an empty bearer", async () => {
    const base = await start({ auth: false, admin: true });
    process.env.TIER_TEST_ADMIN_TOKEN = "";
    const res = await fetch(`${base}/admin/v1/config`, { headers: { Authorization: "Bearer " } });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("is empty");
  });
});

describe("remote adapter tokens", () => {
  test("sends no Authorization header when its token variable is empty, and the server decides", async () => {
    const base = await start({ auth: false, admin: true });
    const seen: (string | null)[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization"));
      return originalFetch(url, init);
    }) as typeof fetch;
    try {
      const adapter = createContextAdapter({ type: "remote", name: "t", server: base, token_env: "TIER_TEST_UNSET_TOKEN" });
      // /stats is open on a server without auth, so a missing token is not an error.
      await adapter.getStats("30d");
      expect(seen).toEqual([null]);
      // The admin API still refuses, and the error names the variable to set.
      await expect(adapter.getCapabilities()).rejects.toThrow(/No token was sent because TIER_TEST_UNSET_TOKEN is empty/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("for statistics, an empty token variable points at the server token, not only the admin one", async () => {
    const base = await start({ auth: true, admin: true });
    const adapter = createContextAdapter({ type: "remote", name: "t", server: base, token_env: "TIER_TEST_UNSET_TOKEN" });
    await expect(adapter.getStats("30d")).rejects.toThrow(/set it to the server token or the admin token/);
    await expect(adapter.getCapabilities()).rejects.toThrow(/set it to the server's admin token/);
  });

  test("a 403 names the admin switch only when the admin API is what refused", async () => {
    const base = await start({ auth: false, admin: false });
    const adapter = createContextAdapter({ type: "remote", name: "t", server: base, token_env: "TIER_TEST_ADMIN_TOKEN" });
    await expect(adapter.getCapabilities()).rejects.toThrow(/SKILLMUX_HTTP_ADMIN_ENABLED=true/);

    const cors = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("CORS origin not allowed", { status: 403 }) });
    try {
      const other = createContextAdapter({ type: "remote", name: "t", server: `http://127.0.0.1:${cors.port}` });
      const error = await other.getCapabilities().catch((e: Error) => e);
      expect(String(error)).toContain("CORS origin not allowed");
      expect(String(error)).not.toContain("admin API");
    } finally {
      cors.stop(true);
    }
  });

  test("an operator context holding only the admin token reaches every tier", async () => {
    const base = await start({ auth: true, admin: true });
    const adapter = createContextAdapter({ type: "remote", name: "t", server: base, token_env: "TIER_TEST_ADMIN_TOKEN" });
    expect((await adapter.getStats("30d")).total_requests).toBe(0);
    expect((await adapter.getCapabilities()).config_read).toBe(true);
  });

  test("a context holding the agent token is told its token was refused for admin routes", async () => {
    const base = await start({ auth: true, admin: true });
    const adapter = createContextAdapter({ type: "remote", name: "t", server: base, token_env: "TIER_TEST_SERVER_TOKEN" });
    expect((await adapter.getStats("30d")).total_requests).toBe(0);
    await expect(adapter.getCapabilities()).rejects.toThrow(/token in TIER_TEST_SERVER_TOKEN was not accepted/);
  });
});
