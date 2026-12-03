import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { insertAudit } from "../src/db";
import { configure, getRuntime } from "../src/router-core";
import { startServer } from "../src/server";
import type { Config } from "../src/types";

const dirs: string[] = [];

afterEach(() => {
  configure({});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeConfig(root: string, server?: Config["server"]): Config {
  const vault = join(root, "vault");
  const skill = join(vault, "example-skill");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: Example\ndescription: Example routing skill.\n---\nbody");
  return {
    vault_path: vault,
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
    ...(server ? { server } : {}),
  };
}

const clients = { embed: async (texts: string[]) => texts.map(() => Float32Array.from([1, 0, 0])) };

describe("startServer --management-port (stdio + management listener)", () => {
  test("refuses --management-port combined with the http transport", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-management-port-"));
    dirs.push(root);
    await expect(
      startServer({ transport: "http", port: 0, managementPort: 0, config: makeConfig(root), clients }),
    ).rejects.toThrow(/--management-port is not supported with --transport http/);
  });

  test("serves /health and /stats over stdio transport without opening the MCP surface", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-management-port-"));
    dirs.push(root);
    const config = makeConfig(root);
    const handle = await startServer({ transport: "stdio", managementPort: 0, config, clients });
    expect(handle.managementPort).toBeGreaterThan(0);

    const { auditDb: db } = await getRuntime();
    insertAudit(db, {
      ts: new Date().toISOString(),
      query: "in window",
      retrieval: "reranked",
      candidates: [{ skill_id: "example-skill", score: 0.9 }],
      latency_ms: 5,
    });

    const health = await fetch(`http://127.0.0.1:${handle.managementPort}/health`);
    expect(health.status).toBe(200);

    const stats = await fetch(`http://127.0.0.1:${handle.managementPort}/stats?since=30d`);
    const body = await stats.json();
    expect(stats.status).toBe(200);
    expect(body.total_requests).toBe(1);

    await handle.stop();
    await expect(fetch(`http://127.0.0.1:${handle.managementPort}/health`)).rejects.toThrow();
  });

  test("serves readiness, metrics and the admin API, the same as the http transport", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-management-port-"));
    dirs.push(root);
    process.env.TEST_MANAGEMENT_ADMIN_TOKEN = "adm1n";
    const config = makeConfig(root, {
      hostname: "127.0.0.1",
      auth_enabled: false,
      auth_token_env: "SKILLMUX_AUTH_TOKEN",
      allowed_origins: [],
      admin: { enabled: true, token_env: "TEST_MANAGEMENT_ADMIN_TOKEN" },
    });
    const handle = await startServer({ transport: "stdio", managementPort: 0, config, clients });
    const base = `http://127.0.0.1:${handle.managementPort}`;
    try {
      // Readiness is 200 or 503 depending on how far startup has got; either carries the version.
      const ready = await fetch(`${base}/health/ready`);
      expect(typeof (await ready.json()).version).toBe("string");

      const metrics = await fetch(`${base}/metrics`);
      expect(metrics.status).toBe(200);
      expect(await metrics.text()).toContain("skill_router_deployment_info");

      expect((await fetch(`${base}/admin/v1/config`)).status).toBe(401);
      const admin = await fetch(`${base}/admin/v1/config`, { headers: { Authorization: "Bearer adm1n" } });
      expect(admin.status).toBe(200);
      const body = await admin.json();
      expect(body.effective.output.top_k).toBe(10);
      expect(typeof body.runtime.version).toBe("string");
    } finally {
      await handle.stop();
      delete process.env.TEST_MANAGEMENT_ADMIN_TOKEN;
    }
  });

  test("keeps the admin API closed when server.admin is not enabled", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-management-port-"));
    dirs.push(root);
    const handle = await startServer({ transport: "stdio", managementPort: 0, config: makeConfig(root), clients });
    try {
      const admin = await fetch(`http://127.0.0.1:${handle.managementPort}/admin/v1/config`);
      expect(admin.status).toBe(403);
    } finally {
      await handle.stop();
    }
  });

  test("has no MCP endpoint", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-management-port-"));
    dirs.push(root);
    const handle = await startServer({ transport: "stdio", managementPort: 0, config: makeConfig(root), clients });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.managementPort}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(res.status).toBe(404);
    } finally {
      await handle.stop();
    }
  });

  test("requires a bearer token on the management port when server.auth_enabled is true", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-management-port-"));
    dirs.push(root);
    process.env.TEST_STATS_PORT_TOKEN = "s3cret";
    const config = makeConfig(root, {
      hostname: "127.0.0.1",
      auth_enabled: true,
      auth_token_env: "TEST_STATS_PORT_TOKEN",
      allowed_origins: [],
    });
    const handle = await startServer({ transport: "stdio", managementPort: 0, config, clients });

    const unauthed = await fetch(`http://127.0.0.1:${handle.managementPort}/stats?since=30d`);
    expect(unauthed.status).toBe(401);

    const authed = await fetch(`http://127.0.0.1:${handle.managementPort}/stats?since=30d`, {
      headers: { Authorization: "Bearer s3cret" },
    });
    expect(authed.status).toBe(200);

    const health = await fetch(`http://127.0.0.1:${handle.managementPort}/health`);
    expect(health.status).toBe(200);

    await handle.stop();
    delete process.env.TEST_STATS_PORT_TOKEN;
  });

  test("refuses a non-loopback bind without auth, same as the http transport (SMX-91)", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-management-port-"));
    dirs.push(root);
    const config = makeConfig(root, {
      hostname: "0.0.0.0",
      auth_enabled: false,
      auth_token_env: "SKILLMUX_AUTH_TOKEN",
      allowed_origins: [],
    });
    await expect(
      startServer({ transport: "stdio", managementPort: 0, config, clients }),
    ).rejects.toThrow(/refusing to bind/);
  });
});
