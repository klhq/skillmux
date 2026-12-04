#!/usr/bin/env bun
import { serverInstructions } from "./discovery";
import { createHash, timingSafeEqual } from "node:crypto";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { normalizeProjectLabel, PROJECT_ENV, projectFromRequest } from "./project-label";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import packageJson from "../package.json" with { type: "json" };
import { createClients } from "./clients";
import { expandHome, isLoopbackBindHost, loadConfig, parsePullInterval, resolveConfigPath } from "./config";
import { describeDeployment } from "./deployment";
import { ConfigWatcher, type ReloadStatus } from "./config-watcher";
import { RuntimeSnapshotManager } from "./snapshot";
import { buildServerStatus } from "./server-status";
import {
  backfillEmbeddings,
  configure,
  fetchSkill,
  pruneAuditIfDue,
  resolveSkill,
} from "./router-core";
import { closeRuntime, getRuntime, pauseVaultWatcher, startVaultWatcher, syncVaultIfNeeded } from "./router-core";
import { startVaultPuller } from "./vault-puller";
import { handleVaultPush, vaultPushBodyLimit } from "./vault-push-endpoint";
import { skillCount } from "./db-index";
import { computeNativeBaseline, getStatsWithSavings } from "./context-savings";
import { parseSince, SINCE_PATTERN } from "./stats";
import { countPrunable, insertAdminAuditRow, pruneAuditBefore, type AdminAuditChange } from "./db";
import { buildPromotedCases, evalVault, parseEvalCases, queryPromotableFetches, type EvalCase } from "./eval";
import { MetricsRegistry } from "./metrics";
import { FETCH_SKILL_TOOL, RESOLVE_SKILL_TOOL } from "./tool-defs";
import { ReadinessState } from "./readiness";
import { initializeRuntime } from "./lifecycle";
import { buildRedactor } from "./redact";
import { redactedErrorLog } from "./logger";
import type { Clients, Config } from "./types";
import {
  computeHash,
  getEffectiveConfig,
  getLocalConfigStatus,
  setDottedKey,
  RELOADABLE_KEYS,
  RESTART_REQUIRED_KEYS,
} from "./config-service";

export const metricsRegistry = new MetricsRegistry();

const BASELINE_CACHE_MS = 60_000;
let baselineCache: { at: number; tokens: number | null } | null = null;

/**
 * Scraping /metrics must stay cheap, and the baseline scans every SKILL.md, so
 * the figure is cached briefly. A vault that cannot be read yields no gauge.
 */
async function nativeBaselineTokens(now = Date.now()): Promise<number | null> {
  if (baselineCache && now - baselineCache.at < BASELINE_CACHE_MS) return baselineCache.tokens;
  let tokens: number | null = null;
  try {
    const { config } = await getRuntime();
    tokens = (await computeNativeBaseline(config)).baseline_tokens;
  } catch {
    tokens = null;
  }
  baselineCache = { at: now, tokens };
  return tokens;
}
export const readinessState = new ReadinessState();

/**
 * Brings the index up to date with the vault on disk and reports the new skill
 * count on /health/ready. Readiness is written once at startup, so a vault
 * that changes while the server runs (a pull, a push) would otherwise keep
 * showing the count it started with.
 */
async function reindexVaultAndRefreshReadiness(): Promise<void> {
  await syncVaultIfNeeded();
  const { db } = await getRuntime();
  readinessState.set({ ...readinessState.get(), skills: skillCount(db) });
  metricsRegistry.setReadiness(readinessState.get());
}

// runtime-resource-hardening: positive defaults so the http transport is
// never unbounded by omission, unlike the opt-in [egress] allowlist.
const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MiB
const DEFAULT_MAX_CONCURRENT_REQUESTS = 100;

export interface ServerHandle {
  port?: number;
  managementPort?: number;
  reloadStatus(): ReloadStatus;
  stop(): Promise<void>;
}

/**
 * Docker's documented deployment mode auto-switches hostname to "0.0.0.0"
 * (config.ts's RUNNING_IN_DOCKER override) while server.auth_enabled still
 * defaults to false and allowed_origins defaults to [] — which only blocks
 * requests that carry an Origin header, so a plain server-to-server/curl
 * request sails through unauthenticated. That default combination leaves MCP
 * tools (resolve_skill/fetch_skill) and /stats (raw historical query text)
 * open to anyone who can reach the port — the documented common case, not an
 * edge case (SMX-91). Refuse to start rather than silently exposing it;
 * SKILLMUX_ALLOW_INSECURE_BIND is the explicit, logged escape hatch for
 * operators who rely on network-level isolation instead of application auth.
 */
export function assertSafeBindPosture(
  hostname: string,
  authEnabled: boolean,
  env: Record<string, string | undefined> = process.env,
): void {
  if (isLoopbackBindHost(hostname) || authEnabled) return;
  const message =
    `refusing to bind "${hostname}" (reachable beyond this machine) with server.auth_enabled=false — ` +
    "MCP tools (resolve_skill/fetch_skill) and /stats would be open to anyone who can reach this port. " +
    "Set server.auth_enabled=true (with SKILLMUX_AUTH_TOKEN) or bind a loopback hostname instead. " +
    "To start anyway — e.g. when network isolation is the intended boundary — set SKILLMUX_ALLOW_INSECURE_BIND=true.";
  if (env.SKILLMUX_ALLOW_INSECURE_BIND !== "true") {
    throw new Error(`skillmux: ${message}`);
  }
  console.error(`skillmux: WARNING — ${message}`);
}

let warnedAuthToken = false;
function resolveAuthToken(envName: string): string {
  const value = process.env[envName];
  if (value) return value;
  if (
    envName === "SKILLMUX_AUTH_TOKEN" &&
    process.env.SKILL_ROUTER_AUTH_TOKEN
  ) {
    if (!warnedAuthToken) {
      warnedAuthToken = true;
      console.error(
        "skillmux: SKILL_ROUTER_AUTH_TOKEN is deprecated, set SKILLMUX_AUTH_TOKEN instead",
      );
    }
    return process.env.SKILL_ROUTER_AUTH_TOKEN;
  }
  return "";
}

// SMX-94: comparing raw buffers made length itself observable — a
// mismatched-length pair returns before ever reaching timingSafeEqual.
// Hashing both sides to a fixed 32-byte digest first means every
// comparison takes the same constant-time path regardless of input length.
export function safeTokenEquals(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

// The tool set is fixed for the life of the process, so clients may cache it.
const TOOLS_LIST_TTL_MS = 3_600_000;

/**
 * Called once per stdio connection and once per HTTP request, so it must stay
 * cheap and side-effect-free: runtime state (index, embedder, audit DB) lives
 * in router-core, not here.
 */
export function createMcpServer(
  options: {
    onToolCall?: (tool: string) => void;
    /** The project label set on the connection: a request header or URL parameter, or the stdio environment. */
    connectionProject?: string;
  } = {},
): McpServer {
  const server = new McpServer(
    { name: "skillmux", version: packageJson.version },
    {
      // McpServer defaults listChanged to true; the tool set never changes.
      capabilities: { tools: { listChanged: false } },
      // The same rules init writes into instruction files, for clients that never ran init.
      instructions: serverInstructions(normalizeProjectLabel(options.connectionProject) !== null),
      cacheHints: { "tools/list": { ttlMs: TOOLS_LIST_TTL_MS, cacheScope: "private" } },
    },
  );

  // Transport rule from schema.json: the SKILL.md body appears exactly once on
  // the wire — verbatim as text content. fetch_skill sends its metadata as a
  // second text block, not structuredContent: Claude Code shows the model only
  // structuredContent when a result has it (anthropics/claude-code#79944).
  server.registerTool(
    RESOLVE_SKILL_TOOL.name,
    {
      description: RESOLVE_SKILL_TOOL.description,
      inputSchema: RESOLVE_SKILL_TOOL.inputSchema,
    },
    async ({ query, top_k, project }) => {
      options.onToolCall?.(RESOLVE_SKILL_TOOL.name);
      const startTime = performance.now();
      try {
        const result = await resolveSkill({ query, top_k, project, connection_project: options.connectionProject });
        const duration = (performance.now() - startTime) / 1000;
        metricsRegistry.recordResolveLatencySeconds(duration);
        metricsRegistry.recordResolveResult(result.candidates.length);
        if (result.degradation_reason) {
          const stage = result.degradation_reason.startsWith("embedding_") ? "embedding" : "reranker";
          metricsRegistry.recordDegradation(stage, result.degradation_reason);
        }

        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent: { ...result },
        };
      } catch (err) {
        metricsRegistry.recordError();
        throw err;
      }
    },
  );

  server.registerTool(
    FETCH_SKILL_TOOL.name,
    {
      description: FETCH_SKILL_TOOL.description,
      inputSchema: FETCH_SKILL_TOOL.inputSchema,
    },
    async ({ skill_id, request_id, path, parent_fetch_id, project }) => {
      options.onToolCall?.(FETCH_SKILL_TOOL.name);
      try {
        const result = await fetchSkill({
          skill_id,
          request_id,
          path,
          parent_fetch_id,
          project,
          connection_project: options.connectionProject,
        });
        const { body, correlation, ...meta } = result;
        if (correlation) metricsRegistry.recordFetch(correlation);
        return {
          content: [
            { type: "text" as const, text: body },
            { type: "text" as const, text: JSON.stringify(meta) },
          ],
        };
      } catch (err) {
        metricsRegistry.recordError();
        throw err;
      }
    },
  );

  return server;
}

// Metric labels are client-supplied and recorded before the SDK validates the
// request, so only known values pass through; anything else counts as "unknown".
const METRIC_TOOL_NAMES = new Set(["resolve_skill", "fetch_skill"]);
const METRIC_METHODS = new Set([
  "initialize",
  "ping",
  "server/discover",
  "notifications/initialized",
  "notifications/cancelled",
  "notifications/progress",
  "notifications/roots/list_changed",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "prompts/list",
  "prompts/get",
  "completion/complete",
  "logging/setLevel",
]);

function metricLabel(method: unknown, toolName: unknown): string {
  if (typeof method !== "string" || !METRIC_METHODS.has(method)) return "unknown";
  if (method !== "tools/call" || !toolName) return method;
  return typeof toolName === "string" && METRIC_TOOL_NAMES.has(toolName) ? toolName : "unknown";
}

// 2025-era clients send no Mcp-Method / Mcp-Name headers; fall back to the body.
async function mcpMetricMethod(req: Request): Promise<string> {
  const headerMethod = req.headers.get("mcp-method");
  if (headerMethod) return metricLabel(headerMethod, req.headers.get("mcp-name"));
  try {
    const body = await req.clone().json();
    return metricLabel(body.method, body.params?.name);
  } catch {
    return "unknown"; // Non-JSON or parsing error
  }
}

export async function startServer(opts?: {
  transport?: "stdio" | "http";
  port?: number;
  managementPort?: number;
  /** "stats" is the surface the deprecated --stats-port flag always had: /health and /stats only. */
  managementSurface?: "full" | "stats";
  config?: Config;
  clients?: Partial<Clients>;
  configPath?: string;
}): Promise<ServerHandle> {
  const configPath = resolveConfigPath(opts?.configPath);
  const config = opts?.config ?? (await loadConfig(configPath));
  const redact = buildRedactor(config);
  const initialClients = { ...createClients(config), ...opts?.clients };
  const snapshots = RuntimeSnapshotManager.create(config, initialClients);
  const inactiveReloadStatus: ReloadStatus = {
    last_successful_reload_at: null,
    last_reload_error: null,
    restart_required_keys: [],
  };
  /** The configuration the process runs now. A hot reload replaces it; the config file can be ahead of it. */
  const runningConfig = (): Config => {
    const handle = snapshots.acquire();
    try {
      return handle.snapshot.config;
    } finally {
      handle.release();
    }
  };
  configure({ config, clients: initialClients });
  metricsRegistry.setDeployment(describeDeployment(config));
  // An injected config has no guaranteed file source. Watch it only when the
  // caller explicitly supplies that source; normal server startup always watches.
  const watcherPath =
    opts?.configPath ?? (opts?.config ? undefined : configPath);
  const configWatcher = watcherPath
    ? await ConfigWatcher.start(watcherPath, {
        onReload: (nextConfig) => {
          const nextClients = {
            ...createClients(nextConfig),
            ...opts?.clients,
          };
          snapshots.replace(nextConfig, nextClients);
          configure({ config: nextConfig, clients: nextClients });
        },
        onError: (error) =>
          console.error(...redactedErrorLog("skillmux config reload error:", error, redact)),
      })
    : undefined;
  // vault_pull_interval makes this server the owner of its checkout. The first
  // pull runs before the watcher starts so a fresh deployment indexes a cloned
  // vault instead of an empty one; a failed pull never blocks startup.
  const vaultPuller =
    config.vault_url !== undefined && config.vault_pull_interval !== undefined
      ? startVaultPuller({
          vaultPath: expandHome(config.vault_path),
          vaultUrl: config.vault_url,
          allowedHosts: config.egress?.allowed_hosts,
          intervalMs: parsePullInterval(config.vault_pull_interval),
          pauseWatcher: pauseVaultWatcher,
          resync: reindexVaultAndRefreshReadiness,
          onResult: (status) => metricsRegistry.recordVaultPull(status),
          warn: (message) => console.error(redact(`skillmux ${message}`)),
        })
      : undefined;
  if (vaultPuller) {
    metricsRegistry.enableVaultPull();
    await vaultPuller.pullNow();
  }
  const stopWatcher = await startVaultWatcher();
  const initPromise = initializeRuntime(readinessState)
    .then(() => metricsRegistry.setReadiness(readinessState.get()))
    .catch((err) => console.error(...redactedErrorLog("skillmux runtime init error:", err, redact)));

  // AC14: fire-and-forget so this never delays readiness or blocks a resolve;
  // not chained onto initPromise, which is awaited below for HTTP transport.
  const runAuditPrune = () =>
    pruneAuditIfDue().catch((err) => console.error(...redactedErrorLog("skillmux audit prune error:", err, redact)));
  runAuditPrune();
  const auditPruneInterval = setInterval(runAuditPrune, 24 * 60 * 60 * 1000);
  auditPruneInterval.unref();

  const transportType = opts?.transport ?? "stdio";
  const managementPort = opts?.managementPort;
  const managementSurface = opts?.managementSurface ?? "full";
  if (managementPort !== undefined && transportType === "http") {
    const flag = managementSurface === "stats" ? "--stats-port" : "--management-port";
    throw new Error(
      `skillmux: ${flag} is not supported with --transport http; the http transport already serves the management routes on --port`,
    );
  }

  const maxBodyBytes = config.server?.max_body_bytes ?? DEFAULT_MAX_BODY_BYTES;
  // Vault push uploads a whole vault, so Bun's own body ceiling has to admit
  // it. MCP requests keep the smaller maxBodyBytes: the MCP handler applies
  // its own cap, and the push route checks its own limit.
  const vaultPushSettings = config.server?.admin?.enabled ? config.server.admin.vault_push : undefined;
  const { RateLimiter } = await import("./rate-limiter");
  const { ConcurrencyLimiter, releaseOnStreamClose } = await import("./concurrency-limiter");

  /**
   * Starts an HTTP listener. Both the http transport and a stdio server's management port
   * come through here, so the two serve the same health, metrics, stats and admin routes
   * under the same bind, auth, rate and concurrency rules. Without an `mcpHandler` the
   * listener has no MCP endpoint and answers 404 where the http transport would serve one.
   * The "stats" surface is what --stats-port has always served: /health and /stats, with
   * no origin check. An upgrade must not widen a port an operator opened as read-only.
   */
  const listen = (
    port: number,
    mcpHandler?: ReturnType<typeof createMcpHandler>,
    surface: "full" | "stats" = "full",
  ) => {
    // Read on every request, so a reload of server.rate_limit applies without a restart.
    const rateLimiter = new RateLimiter(
      () => runningConfig().server?.rate_limit || { enabled: false, requests_per_minute: 60 },
    );
    const concurrencyLimiter = new ConcurrencyLimiter(
      config.server?.max_concurrent_requests ?? DEFAULT_MAX_CONCURRENT_REQUESTS,
    );
    const hostname = config.server?.hostname ?? "127.0.0.1";
    assertSafeBindPosture(hostname, config.server?.auth_enabled ?? false);
    const bunServer = Bun.serve({
      port,
      hostname,
      maxRequestBodySize: Math.max(maxBodyBytes, vaultPushBodyLimit(vaultPushSettings)),
      async fetch(req, server) {
        // AC3: a positive bound on in-flight requests, checked before any other
        // work — protects against connection exhaustion the same way
        // maxRequestBodySize protects against a single oversized request.
        if (!concurrencyLimiter.tryAcquire()) {
          return new Response("Service Unavailable", {
            status: 503,
            headers: { "Retry-After": "1" },
          });
        }
        try {
          // Raising Bun's body ceiling for vault push must not raise it for
          // every other route, so refuse a declared oversize body up front.
          if (
            vaultPushSettings?.enabled &&
            !(req.method === "POST" && new URL(req.url).pathname === "/admin/v1/vault")
          ) {
            const declared = Number(req.headers.get("content-length"));
            if (Number.isFinite(declared) && declared > maxBodyBytes) {
              concurrencyLimiter.release();
              return new Response("Payload Too Large", { status: 413 });
            }
          }
          const res = await handleHttpRequest(req, server);
          // Defer the release until the response body actually finishes —
          // a buffered body drains almost immediately, but an open SSE
          // stream (the MCP transport's notification channel and streaming
          // replies) can stay open long after this async function returns,
          // and the slot must reflect that real connection lifetime.
          const body = releaseOnStreamClose(res.body, () => concurrencyLimiter.release());
          return new Response(body, {
            status: res.status,
            statusText: res.statusText,
            headers: res.headers,
          });
        } catch (error) {
          concurrencyLimiter.release();
          throw error;
        }

        async function handleHttpRequest(
          req: Request,
          server: { requestIP(request: Request): { address: string } | null },
        ): Promise<Response> {
          const serverConfig = config.server || {
            auth_enabled: false,
            auth_token_env: "SKILLMUX_AUTH_TOKEN",
            allowed_origins: [],
          };
          const origin = req.headers.get("origin") || "";
          const allowedOrigins = serverConfig.allowed_origins || [];
          const isAllowed =
            allowedOrigins.includes("*") || allowedOrigins.includes(origin);
          const allowOriginHeader = isAllowed
            ? allowedOrigins.includes("*")
              ? "*"
              : origin
            : "";

          if (origin && !isAllowed && surface === "full") {
            return new Response("CORS origin not allowed", { status: 403 });
          }

          if (req.method === "OPTIONS") {
            return new Response(null, {
              headers: {
                "Access-Control-Allow-Origin": allowOriginHeader,
                "Access-Control-Allow-Methods": "POST, OPTIONS",
                "Access-Control-Allow-Headers":
                  "Content-Type, Authorization, MCP-Protocol-Version, Mcp-Method, Mcp-Name, X-Skillmux-Project",
              },
            });
          }

          // The token settings come from the startup config: they need a restart, unlike
          // server.rate_limit, which the limiter reads from the running config.
          // Check the presented token before rate limiting, so only a verified token picks a
          // bucket. Keyed on the raw string, a client sending a new random token each time
          // would get a fresh bucket each time.
          const authHeader = req.headers.get("authorization") || "";
          const presented = authHeader.startsWith("Bearer ")
            ? authHeader.slice(7)
            : authHeader;
          const adminTokenEnv = serverConfig.admin?.token_env || "SKILLMUX_ADMIN_TOKEN";
          const expectedAdminToken = serverConfig.admin?.enabled
            ? process.env[adminTokenEnv] || ""
            : "";
          const isAdmin =
            !!presented &&
            !!expectedAdminToken &&
            safeTokenEquals(presented, expectedAdminToken);

          const isServerToken =
            !isAdmin &&
            !!presented &&
            serverConfig.auth_enabled &&
            safeTokenEquals(presented, resolveAuthToken(serverConfig.auth_token_env) || "");

          const rateLimitResult = rateLimiter.check({
            nowMs: Date.now(),
            req,
            server,
            verified_token: isAdmin ? "admin" : isServerToken ? "server" : null,
          });

          if (!rateLimitResult.allowed) {
            metricsRegistry.recordRateLimitExceeded();

            // Count the request in requests_total under the method if possible
            if (mcpHandler) metricsRegistry.recordRequest(await mcpMetricMethod(req));

            const headers = new Headers(rateLimitResult.headers);
            if (allowOriginHeader) {
              headers.set("Access-Control-Allow-Origin", allowOriginHeader);
            }
            return new Response("Too Many Requests", {
              status: 429,
              headers,
            });
          }

          const url = new URL(req.url);
          if (surface === "stats" && !["/health", "/health/live", "/stats"].includes(url.pathname)) {
            return new Response("Not Found", { status: 404 });
          }
          if (req.method === "GET") {
            if (url.pathname === "/health" || url.pathname === "/health/live") {
              const headers = new Headers({ "Content-Type": "application/json" });
              if (allowOriginHeader) {
                headers.set("Access-Control-Allow-Origin", allowOriginHeader);
              }
              for (const [key, value] of Object.entries(
                rateLimitResult.headers,
              )) {
                headers.set(key, value);
              }
              return new Response(JSON.stringify({ status: "ok" }), {
                status: 200,
                headers,
              });
            }
            if (url.pathname === "/health/ready") {
              const readiness = readinessState.get();
              const deployment = describeDeployment(config);
              const headers = new Headers({ "Content-Type": "application/json" });
              if (allowOriginHeader)
                headers.set("Access-Control-Allow-Origin", allowOriginHeader);
              return new Response(JSON.stringify({
                ...readiness,
                version: deployment.version,
                runtime: deployment.runtime,
                image_variant: deployment.image_variant,
              }), {
                status: readiness.status === "ready" ? 200 : 503,
                headers,
              });
            }
            if (url.pathname === "/metrics") {
              const headers = new Headers({
                "Content-Type": "text/plain; version=0.0.4",
              });
              if (allowOriginHeader) {
                headers.set("Access-Control-Allow-Origin", allowOriginHeader);
              }
              for (const [key, value] of Object.entries(
                rateLimitResult.headers,
              )) {
                headers.set(key, value);
              }
              metricsRegistry.setNativeBaselineTokens(await nativeBaselineTokens());
              return new Response(metricsRegistry.render(), {
                status: 200,
                headers,
              });
            }
          }

          // Three tiers. The routes above are open. /stats, /status and MCP need the server
          // token when server.auth_enabled is set. /admin/v1/* needs the admin token. The
          // admin token passes every tier, so an operator's context needs only that one,
          // while agents hold the server token and never gain admin rights.
          if (serverConfig.auth_enabled && !isAdmin && !url.pathname.startsWith("/admin/v1/")) {
            const expectedToken = resolveAuthToken(serverConfig.auth_token_env);
            if (!expectedToken) {
              return new Response(
                "Server authentication configured but token environment variable is empty",
                { status: 500 },
              );
            }
            if (!presented || !safeTokenEquals(presented, expectedToken)) {
              return new Response(
                serverConfig.admin?.enabled
                  ? "Unauthorized: this route needs the server token (server.auth_token_env) or the admin token"
                  : "Unauthorized: this route needs the server token (server.auth_token_env)",
                { status: 401 },
              );
            }
          }

          // GET /stats — placed after the Token Auth Check above (unlike /health and /metrics,
          // which return earlier and stay open) since audit queries carry raw user text.
          if (req.method === "GET" && url.pathname === "/stats") {
            const since = url.searchParams.get("since") ?? "";
            if (!SINCE_PATTERN.test(since)) {
              return new Response(
                JSON.stringify({
                  error:
                    "since must be a relative window (e.g. 30d) or an absolute ISO-8601 date",
                }),
                { status: 400, headers: { "Content-Type": "application/json" } },
              );
            }
            const { config, auditDb } = await getRuntime();
            const headers = new Headers({ "Content-Type": "application/json" });
            if (allowOriginHeader)
              headers.set("Access-Control-Allow-Origin", allowOriginHeader);
            for (const [key, value] of Object.entries(rateLimitResult.headers))
              headers.set(key, value);
            return new Response(JSON.stringify(await getStatsWithSavings(config, auditDb, since)), {
              status: 200,
              headers,
            });
          }

          // GET /status shares the /stats tier: it names the version and retrieval settings,
          // which an agent holding the ordinary token may read, but nothing an admin guards.
          if (req.method === "GET" && url.pathname === "/status") {
            const headers = new Headers({ "Content-Type": "application/json" });
            if (allowOriginHeader)
              headers.set("Access-Control-Allow-Origin", allowOriginHeader);
            for (const [key, value] of Object.entries(rateLimitResult.headers))
              headers.set(key, value);
            return new Response(JSON.stringify(buildServerStatus(runningConfig(), readinessState.get())), {
              status: 200,
              headers,
            });
          }

          // Admin HTTP API (/admin/v1/*)
          if (url.pathname.startsWith("/admin/v1/")) {
            if (!serverConfig.admin?.enabled) {
              return new Response("Admin endpoints disabled", { status: 403 });
            }

            if (!isAdmin) {
              return new Response(
                expectedAdminToken
                  ? "Unauthorized: this route needs the admin token (server.admin.token_env)"
                  : "Unauthorized: the server's admin token variable (server.admin.token_env) is empty",
                { status: 401 },
              );
            }

            const headers = new Headers({ "Content-Type": "application/json" });
            if (allowOriginHeader)
              headers.set("Access-Control-Allow-Origin", allowOriginHeader);

            if (
              req.method === "GET" &&
              url.pathname === "/admin/v1/capabilities"
            ) {
              const isExternallyManaged =
                process.env.SKILLMUX_CONFIG_READONLY === "true";
              return new Response(
                JSON.stringify({
                  config_read: true,
                  config_write: !isExternallyManaged,
                  persistence: isExternallyManaged
                    ? "externally_managed"
                    : "writable",
                  reloadable_keys: RELOADABLE_KEYS,
                  restart_required_keys: RESTART_REQUIRED_KEYS,
                }),
                { status: 200, headers },
              );
            }

            if (req.method === "GET" && url.pathname === "/admin/v1/config") {
              // desired is the config file, which a PATCH edits and the ETag guards.
              // effective is what the process runs: a failed reload or a key that waits
              // for a restart leaves the two apart, and a reader must see the difference.
              // The file can be the very thing that failed to reload. Then the running config
              // is still worth reporting, beside the reason the file was refused.
              let desired: Config | null = null;
              let desiredError: string | null = null;
              let sources: Record<string, string> = {};
              try {
                ({ effective: desired, sources } = await getEffectiveConfig(configPath));
              } catch (error) {
                desiredError = redact(error instanceof Error ? error.message : String(error));
              }
              const desiredHash = desired ? computeHash(desired) : null;
              const running = runningConfig();
              const serverStatus = buildServerStatus(running, readinessState.get());
              const activeRevision = serverStatus.active_revision;
              const reload =
                configWatcher?.reloadStatus() ?? inactiveReloadStatus;
              // No ETag without a readable file: a PATCH could not apply to it anyway.
              if (desiredHash) headers.set("ETag", `"${desiredHash}"`);
              return new Response(
                JSON.stringify({
                  desired,
                  desired_error: desiredError,
                  effective: running,
                  sources,
                  active_revision: activeRevision,
                  status: serverStatus,
                  runtime: {
                    target: "local",
                    desired_source: configPath,
                    desired_source_hash: desiredHash,
                    active_revision: activeRevision,
                    active_source_hash: activeRevision,
                    ...reload,
                    readiness: serverStatus.readiness,
                    runtime: "running",
                    version: serverStatus.version,
                    deployment_runtime: serverStatus.deployment.runtime,
                    image_variant: serverStatus.deployment.image_variant,
                  },
                }),
                { status: 200, headers },
              );
            }

            if (req.method === "PATCH" && url.pathname === "/admin/v1/config") {
              if (process.env.SKILLMUX_CONFIG_READONLY === "true") {
                return new Response(
                  JSON.stringify({
                    error: "CONFIG_EXTERNALLY_MANAGED",
                    message: "Configuration is externally managed",
                  }),
                  { status: 409, headers },
                );
              }

              const ifMatch = req.headers.get("if-match") || "";
              const cleanIfMatch = ifMatch.replace(/^"|"$/g, "");
              const { effective } = await getEffectiveConfig(configPath);
              const currentHash = computeHash(effective);

              if (!ifMatch || cleanIfMatch !== currentHash) {
                return new Response(
                  JSON.stringify({
                    error: "CONFIG_REVISION_CONFLICT",
                    message: "Revision conflict",
                  }),
                  { status: 409, headers },
                );
              }

              const body = (await req.json()) as {
                changes: Record<string, string | number | boolean>;
              };
              let lastResult: any = null;
              const auditChanges: AdminAuditChange[] = [];
              for (const [k, v] of Object.entries(body.changes ?? {})) {
                lastResult = await setDottedKey(k, String(v), {
                  // The file this server watches, which the ETag above was taken from.
                  configPath,
                  contextName: "remote",
                });
                auditChanges.push({
                  key: k,
                  old_value: lastResult.prior_val,
                  new_value: lastResult.resulting_val,
                });
              }

              if (auditChanges.length > 0 && lastResult) {
                const { auditDb } = await getRuntime();
                insertAdminAuditRow(auditDb, {
                  ts: new Date().toISOString(),
                  changes: auditChanges,
                  resulting_revision: lastResult.resulting_revision,
                });
              }

              return new Response(JSON.stringify(lastResult ?? { ok: true }), {
                status: 200,
                headers,
              });
            }

            if (
              req.method === "POST" &&
              url.pathname === "/admin/v1/audit/prune"
            ) {
              let body: {
                older_than?: string;
                dry_run?: boolean;
                confirm?: boolean;
              } = {};
              try {
                const text = await req.text();
                if (text.trim()) {
                  body = JSON.parse(text);
                }
              } catch {
                return new Response(
                  JSON.stringify({
                    error: "INVALID_JSON",
                    message: "Request body must be valid JSON",
                  }),
                  { status: 400, headers },
                );
              }

              const dryRun = body.dry_run ?? false;
              const confirm = body.confirm ?? false;
              if (!dryRun && !confirm) {
                return new Response(
                  JSON.stringify({
                    error: "CONFIRMATION_REQUIRED",
                    message:
                      "Non-dry-run audit prune requires confirm: true",
                  }),
                  { status: 400, headers },
                );
              }

              const { effective } = await getEffectiveConfig(configPath);
              let cutoff: Date;
              if (body.older_than) {
                try {
                  cutoff = parseSince(body.older_than);
                } catch (err: any) {
                  return new Response(
                    JSON.stringify({
                      error: "INVALID_CUTOFF",
                      message: err.message,
                    }),
                    { status: 400, headers },
                  );
                }
              } else {
                const retentionDays = effective.audit?.retention_days ?? 90;
                if (retentionDays <= 0) {
                  return new Response(
                    JSON.stringify({
                      audit_deleted: 0,
                      fetch_deleted: 0,
                      file_fetch_deleted: 0,
                      admin_audit_deleted: 0,
                      dry_run: dryRun,
                      cutoff: null,
                    }),
                    { status: 200, headers },
                  );
                }
                cutoff = new Date(Date.now() - retentionDays * 86_400_000);
              }
              const cutoffIso = cutoff.toISOString();

              const { auditDb } = await getRuntime();
              if (dryRun) {
                const counts = countPrunable(auditDb, cutoffIso);
                return new Response(
                  JSON.stringify({
                    ...counts,
                    dry_run: true,
                    cutoff: cutoffIso,
                  }),
                  { status: 200, headers },
                );
              }

              const counts = pruneAuditBefore(auditDb, cutoffIso);
              return new Response(
                JSON.stringify({
                  ...counts,
                  dry_run: false,
                  cutoff: cutoffIso,
                }),
                { status: 200, headers },
              );
            }

            if (req.method === "POST" && url.pathname === "/admin/v1/vault") {
              const { auditDb } = await getRuntime();
              const { status, body } = await handleVaultPush(req, url, {
                config,
                settings: vaultPushSettings,
                auditDb,
                pauseWatcher: pauseVaultWatcher,
                reindex: reindexVaultAndRefreshReadiness,
                redact,
                warn: (message) => console.error(redact(`skillmux ${message}`)),
              });
              return new Response(JSON.stringify(body), { status, headers });
            }

            if (req.method === "POST" && url.pathname === "/admin/v1/eval") {
              // An empty body or {} runs the bundled cases; {"cases": [...]} runs the caller's own.
              // Anything else is refused, so a misshapen body never gets a report on the wrong cases.
              let cases: EvalCase[] | undefined;
              try {
                const text = await req.text();
                const body: unknown = text.trim() ? JSON.parse(text) : {};
                if (typeof body !== "object" || body === null || Array.isArray(body)) {
                  throw new Error('Request body must be an object: {} or {"cases": [...]}');
                }
                const keys = Object.keys(body);
                if (keys.some((key) => key !== "cases")) {
                  throw new Error(`Unknown field '${keys.find((key) => key !== "cases")}'; the body takes only 'cases'`);
                }
                if ("cases" in body) cases = parseEvalCases(body.cases);
              } catch (err: any) {
                return new Response(
                  JSON.stringify({
                    error: err instanceof SyntaxError ? "INVALID_JSON" : "INVALID_EVAL_CASES",
                    message: err instanceof SyntaxError ? "Request body must be valid JSON" : err.message,
                  }),
                  { status: 400, headers },
                );
              }
              const report = await evalVault(cases);
              return new Response(JSON.stringify(report), {
                status: 200,
                headers,
              });
            }

            if (
              req.method === "POST" &&
              url.pathname === "/admin/v1/eval/promote"
            ) {
              let body: { since?: string } = {};
              try {
                const text = await req.text();
                if (text.trim()) {
                  body = JSON.parse(text);
                }
              } catch {
                return new Response(
                  JSON.stringify({
                    error: "INVALID_JSON",
                    message: "Request body must be valid JSON",
                  }),
                  { status: 400, headers },
                );
              }

              if (!body.since || typeof body.since !== "string") {
                return new Response(
                  JSON.stringify({
                    error: "MISSING_SINCE",
                    message: "Field 'since' is required",
                  }),
                  { status: 400, headers },
                );
              }

              let sinceDate: Date;
              try {
                sinceDate = parseSince(body.since);
              } catch (err: any) {
                return new Response(
                  JSON.stringify({
                    error: "INVALID_SINCE",
                    message: err.message,
                  }),
                  { status: 400, headers },
                );
              }
              const sinceIso = sinceDate.toISOString();

              const { auditDb } = await getRuntime();
              const candidates = buildPromotedCases(
                queryPromotableFetches(auditDb, sinceIso),
              );
              return new Response(JSON.stringify({ candidates }), {
                status: 200,
                headers,
              });
            }

            return new Response("Not Found", { status: 404, headers });
          }

          if (!mcpHandler) return new Response("Not Found", { status: 404 });
          metricsRegistry.recordRequest(await mcpMetricMethod(req));

          const res = await mcpHandler.fetch(req);
          const headers = new Headers(res.headers);
          if (allowOriginHeader) {
            headers.set("Access-Control-Allow-Origin", allowOriginHeader);
          }
          for (const [key, value] of Object.entries(rateLimitResult.headers)) {
            headers.set(key, value);
          }
          return new Response(res.body, {
            status: res.status,
            statusText: res.statusText,
            headers,
          });
        }
      },
    });
    return { hostname, port: bunServer.port, stop: () => bunServer.stop(true) };
  };

  // The management listener is a convenience beside the MCP transport. A host that starts one
  // skillmux per session gives every process the same port, and all but the first would find
  // it taken. Losing the listener is then better than losing the MCP tools. An unsafe bind is
  // a different matter and stays fatal.
  let managementHandle: ReturnType<typeof listen> | undefined;
  if (managementPort !== undefined && transportType === "stdio") {
    try {
      managementHandle = listen(managementPort, undefined, managementSurface);
      // stderr, because stdout carries the MCP protocol.
      console.error(`skillmux: management listener on ${managementHandle.hostname}:${managementHandle.port}`);
    } catch (error) {
      if ((error as { code?: string }).code !== "EADDRINUSE") throw error;
      console.error(
        `skillmux: WARNING: management port ${managementPort} is already in use, so this process serves MCP without a management listener`,
      );
    }
  }

  if (transportType === "http") {
    // The handler applies its own body cap (4 MiB by default); keep it equal
    // to Bun.serve's above.
    // One server instance per request, so each takes the project label its request carries.
    const mcpHandler = createMcpHandler((ctx) => createMcpServer({ connectionProject: projectFromRequest(ctx.requestInfo) }), {
      maxRequestBodySize: maxBodyBytes,
      onerror: (err) => console.error(...redactedErrorLog("skillmux mcp error:", err, redact)),
    });
    const bunServer = listen(opts?.port ?? Number(process.env.PORT || 3000), mcpHandler);
    let stopped = false;
    await initPromise;
    console.log(`skillmux serving over HTTP on ${bunServer.hostname}:${bunServer.port}`);
    return {
      port: bunServer.port,
      managementPort: managementHandle?.port,
      reloadStatus: () =>
        configWatcher?.reloadStatus() ?? { ...inactiveReloadStatus },
      async stop() {
        if (stopped) return;
        stopped = true;
        clearInterval(auditPruneInterval);
        readinessState.set({ ...readinessState.get(), status: "stopping" });
        metricsRegistry.setReadiness(readinessState.get());
        bunServer.stop();
        managementHandle?.stop();
        configWatcher?.stop();
        vaultPuller?.stop();
        stopWatcher();
        snapshots.dispose();
        await mcpHandler.close();
        closeRuntime();
      },
    };
  } else {
    // The http transport counts requests at the HTTP layer. stdio has no such layer, so the
    // tool calls are counted here and /metrics on the management port still shows traffic.
    // A stdio server serves one client, so a label in its environment applies to every call.
    const connectionProject = process.env[PROJECT_ENV];
    const stdio = serveStdio(() => createMcpServer({ onToolCall: (tool) => metricsRegistry.recordRequest(tool), connectionProject }), {
      onerror: (err) => console.error(...redactedErrorLog("skillmux mcp error:", err, redact)),
    });
    let stopped = false;
    return {
      managementPort: managementHandle?.port,
      reloadStatus: () =>
        configWatcher?.reloadStatus() ?? { ...inactiveReloadStatus },
      async stop() {
        if (stopped) return;
        stopped = true;
        clearInterval(auditPruneInterval);
        readinessState.set({ ...readinessState.get(), status: "stopping" });
        metricsRegistry.setReadiness(readinessState.get());
        managementHandle?.stop();
        configWatcher?.stop();
        vaultPuller?.stop();
        stopWatcher();
        snapshots.dispose();
        await stdio.close();
        closeRuntime();
      },
    };
  }
}

if (import.meta.main) await startServer();
