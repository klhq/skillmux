import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { insertAudit, openAudit } from "../src/db-audit";
import { join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { cleanupTempDirs, tempDir } from "./git-remote-fixture";

const CLI_PATH = join(process.cwd(), "src/cli.ts");

let server: ReturnType<typeof Bun.serve>;
let serverVersion = "";
/** top_k in the server's config file. */
let serverTopK = 10;
/** top_k the server runs, when it differs from its config file. */
let runningTopK: number | null = null;
/** "missing" models a server older than /status. */
let statusRoute: "ok" | "missing" = "ok";
let adminRoute: "ok" | "disabled" = "ok";
let ready = true;
/** Models a server older than the token tiers, where the admin token does not pass /status. */
let preTiers = false;
/** Models a --stats-port surface: /health and /stats only. */
let statsOnly = false;
/** When set, /status wants this bearer token or the admin one. */
let requiredToken: string | null = null;
/** When set, /admin/v1/* wants this bearer token instead of requiredToken. */
let adminToken: string | null = null;
let env: Record<string, string>;
let stateDir = "";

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

const readiness = { status: "ready", retrieval: "reranked", skills: 1 };

function resetServer() {
  serverVersion = packageJson.version;
  serverTopK = 10;
  runningTopK = null;
  statusRoute = "ok";
  adminRoute = "ok";
  requiredToken = null;
  adminToken = null;
  ready = true;
  preTiers = false;
  statsOnly = false;
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (statsOnly && !["/health", "/stats"].includes(path)) return new Response("Not Found", { status: 404 });
      if (path === "/health") return Response.json({ status: "ok" });
      if (path === "/health/ready") {
        const body = { ...readiness, ...(ready ? {} : { status: "not_ready", retrieval: null }) };
        return Response.json({ ...body, version: serverVersion, runtime: "docker", image_variant: "full" }, { status: ready ? 200 : 503 });
      }
      const bearer = req.headers.get("authorization");
      const admitted = (token: string | null): boolean => token !== null && bearer === `Bearer ${token}`;
      const isAdmin = admitted(adminToken ?? requiredToken);
      if (path === "/status" && statusRoute === "ok") {
        // A server older than the token tiers checks /status against the server token only.
        const passes = admitted(requiredToken) || (!preTiers && isAdmin);
        if (requiredToken !== null && !passes) return new Response("Unauthorized: this route needs the server token (server.auth_token_env)", { status: 401 });
        const settings = { "inference.mode": "remote", "output.top_k": runningTopK ?? serverTopK, "output.max_top_k": 50 };
        return Response.json({
          version: serverVersion,
          deployment: { runtime: "docker", image_variant: "full" },
          readiness,
          active_revision: "r1",
          retrieval_settings: settings,
        });
      }
      if (path.startsWith("/admin/v1/")) {
        // The real server answers both refusals in plain text.
        if (adminRoute === "disabled") return new Response("Admin endpoints disabled", { status: 403 });
        if ((adminToken ?? requiredToken) !== null && !isAdmin) return new Response("Unauthorized: this route needs the admin token (server.admin.token_env)", { status: 401 });
      }
      if (path === "/admin/v1/capabilities") {
        return Response.json({ persistence: "durable", config_read: true, config_write: false });
      }
      if (path === "/admin/v1/config") {
        return Response.json({
          effective: effective(runningTopK ?? serverTopK),
          sources: {},
          active_revision: "r1",
          runtime: {
            version: serverVersion,
            deployment_runtime: "docker",
            image_variant: "full",
            runtime: "running",
            readiness,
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
  stateDir = join(root, "state");
  env = { ...process.env, HOME: root, SKILLMUX_CONFIG: configPath, SKILLMUX_ADMIN_TOKEN: "test-token" } as Record<string, string>;
});

afterAll(() => {
  server.stop(true);
  cleanupTempDirs();
});

async function doctor(...extra: string[]) {
  return doctorWith({}, ...extra);
}

async function doctorWith(overrides: Record<string, string>, ...extra: string[]) {
  const proc = Bun.spawn(["bun", CLI_PATH, "doctor", "--server", `http://127.0.0.1:${server.port}`, ...extra], {
    env: { ...env, ...overrides },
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

/** Records a query this machine's own router answered, `daysAgo` days back. */
function recordLocalResolve(daysAgo: number) {
  const db = openAudit(stateDir);
  insertAudit(db, {
    ts: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
    query: "local query",
    retrieval: "lexical",
    candidates: [],
    latency_ms: 1,
  });
  db.close();
}

describe("skillmux doctor against a remote server", () => {
  beforeEach(() => {
    resetServer();
    rmSync(stateDir, { recursive: true, force: true });
  });

  test("reports each tier and says nothing about drift when versions and settings match", async () => {
    const result = await doctor();
    expect({ code: result.exitCode, err: result.stderr }).toEqual({ code: 0, err: "" });
    expect(result.stdout).toContain("open: ok - /health/ready answered.");
    expect(result.stdout).toContain("server token: ok - /status answered.");
    expect(result.stdout).toContain("admin: ok - /admin/v1/config answered.");
    expect(result.stdout).not.toContain("warning:");
    expect(result.stdout).not.toContain("info:");
    expect(result.stdout).toContain("readiness: ready (retrieval: reranked)");
    expect(result.stdout).toContain("runtime: running");
  });

  test("a settings difference is a warning when this machine answered a query recently", async () => {
    runningTopK = 7;
    recordLocalResolve(1);
    const result = await doctor();
    expect(result.stdout).toContain("warning: output.top_k differs: client 10, server 7");
  });

  test("a settings difference is information when this machine has not answered a query lately", async () => {
    runningTopK = 7;
    recordLocalResolve(30);
    const result = await doctor("--json");
    const data = JSON.parse(result.stdout).data;
    expect(data.settings_severity).toBe("info");
    expect(data.local_use.recent).toBe(false);

    const text = await doctor();
    expect(text.stdout).toContain("info: output.top_k differs: client 10, server 7");
    expect(text.stdout).toContain("has not answered a query in the last 7 days");
    expect(text.stdout).not.toContain("warning:");
  });

  test("doctor does not create an audit log on a machine that has none", async () => {
    await doctor();
    expect(existsSync(join(stateDir, "audit.sqlite3"))).toBe(false);
  });

  test("compares against the settings the server runs, not its config file", async () => {
    serverTopK = 10;
    runningTopK = 7;
    recordLocalResolve(0);
    const result = await doctor();
    expect(result.stdout).toContain("warning: output.top_k differs: client 10, server 7");
  });

  test("with the admin API off, /status still gives the version and settings", async () => {
    adminRoute = "disabled";
    const [major, minor] = packageJson.version.split(".").map(Number);
    serverVersion = minor === 0 ? `${major! - 1}.9.0` : `${major}.${minor! - 1}.0`;
    serverTopK = 5;
    recordLocalResolve(0);
    const result = await doctor();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("admin: not enabled - Admin endpoints disabled. The server has the admin API turned off");
    expect(result.stdout).toContain("warning: the server is older than this client");
    expect(result.stdout).toContain("warning: output.top_k differs: client 10, server 5");
    expect(result.stdout).not.toContain("runtime: running");
  });

  test("a server older than /status falls back to the admin API for settings", async () => {
    statusRoute = "missing";
    serverTopK = 5;
    recordLocalResolve(0);
    const result = await doctor();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("server token: not served - /status answered 404");
    expect(result.stdout).toContain("warning: output.top_k differs: client 10, server 5");
  });

  test("without a token, the open tier still gives the version, and each refusal says what to set", async () => {
    requiredToken = "the-token";
    const [major, minor] = packageJson.version.split(".").map(Number);
    serverVersion = `${major! + 1}.${minor}.0`;
    const result = await doctorWith({ SKILLMUX_ADMIN_TOKEN: "" });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("open: ok");
    expect(result.stdout).toContain(
      "server token: refused - /status answered 401: Unauthorized: this route needs the server token (server.auth_token_env). " +
        "No token was sent because SKILLMUX_ADMIN_TOKEN is empty; set it to the server token or the admin token.",
    );
    expect(result.stdout).toContain("admin: refused - /admin/v1/config answered 401");
    expect(result.stdout).toContain("set it to the server's admin token.");
    expect(result.stdout).toContain("warning: the server is newer than this client");
    expect(result.stdout).toContain("settings comparison skipped: it needs /status or the admin API");
  });

  test("a token that passes /status but not the admin API is not a failure", async () => {
    requiredToken = "server-token";
    adminToken = "admin-token";
    const result = await doctorWith({ SKILLMUX_ADMIN_TOKEN: "server-token" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("server token: ok");
    expect(result.stdout).toContain(
      "admin: refused - /admin/v1/config answered 401: Unauthorized: this route needs the admin token (server.admin.token_env). " +
        "The token in SKILLMUX_ADMIN_TOKEN was not accepted for this route.",
    );

    const asAdmin = await doctorWith({ SKILLMUX_ADMIN_TOKEN: "admin-token" });
    expect(asAdmin.stdout).toContain("server token: ok");
    expect(asAdmin.stdout).toContain("admin: ok");
  });

  test("a server that answers 503 while not ready still passes the open tier", async () => {
    ready = false;
    statusRoute = "missing";
    adminRoute = "disabled";
    const result = await doctor();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("open: ok - /health/ready answered; the server is not ready.");
    expect(result.stdout).toContain("readiness: not_ready (retrieval: none yet)");
  });

  test("against a server older than the token tiers, a working admin tier covers a refused /status", async () => {
    preTiers = true;
    requiredToken = "server-token";
    adminToken = "admin-token";
    recordLocalResolve(0);
    serverTopK = 5;
    const result = await doctorWith({ SKILLMUX_ADMIN_TOKEN: "admin-token" }, "--json");
    expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.stdout).data;
    expect(data.tiers[1].state).toBe("refused");
    expect(data.tiers[2].state).toBe("ok");
    expect(data.failed_tiers).toEqual([]);
    expect(data.settings_drift).toEqual([{ key: "output.top_k", local: 10, remote: 5 }]);
  });

  test("a --stats-port surface passes the open tier through /health", async () => {
    statsOnly = true;
    const result = await doctor();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("open: ok - /health answered, but this port does not serve /health/ready");
    expect(result.stdout).toContain("version: unknown");
  });

  test("--json names the tiers that make doctor fail", async () => {
    requiredToken = "the-token";
    const result = await doctorWith({ SKILLMUX_ADMIN_TOKEN: "" }, "--json");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).data.failed_tiers).toEqual(["server_token"]);
  });

  test("a patch-only gap is shown but not warned about, and --json carries tiers and drift", async () => {
    const [major, minor, patch] = packageJson.version.split(".").map(Number);
    serverVersion = `${major}.${minor}.${patch! + 1}`;
    const result = await doctor("--json");
    const data = JSON.parse(result.stdout).data;
    expect(data.version_drift).toMatchObject({ drift: "patch", direction: "server_newer" });
    expect(data.settings_drift).toEqual([]);
    expect(data.tiers.map((t: { tier: string; state: string }) => [t.tier, t.state])).toEqual([
      ["open", "ok"],
      ["server_token", "ok"],
      ["admin", "ok"],
    ]);
  });
});
