import { parseTrustProxyValue, trustProxyEntryError } from "./trusted-proxies";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { SUPPORTED_AGENT_IDS } from "./agent-ids";
import { isGitUrl } from "./git-url";
import { resolveEmbeddingPooling, resolveEmbeddingPrefixes } from "./embedding-format";
import type { Config, ONNXDevice, ONNXDtype } from "./types";

/** A project root is absolute or under ~: a relative one would depend on where skillmux runs. */
export function isProjectRoot(root: string): boolean {
  return root.startsWith("/") || root === "~" || root.startsWith("~/");
}

export const PROJECT_ROOT_MESSAGE =
  'project_roots entries must be absolute or start with "~/"; a relative one would depend on where skillmux runs';

const onnxDeviceSchema = z.enum([
  "cpu", "auto", "gpu", "wasm", "webgpu", "cuda", "dml", "coreml",
  "webnn", "webnn-npu", "webnn-gpu", "webnn-cpu",
]);
const onnxDtypeSchema = z.enum([
  "q8", "auto", "fp32", "fp16", "int8", "uint8", "q4", "bnb4", "q4f16",
  "q2", "q2f16", "q1", "q1f16",
]);

const modelSchema = z.object({
  model: z.string().min(1),
  query_prefix: z.string().optional(),
  document_prefix: z.string().optional(),
  pooling: z.enum(["mean", "cls", "last_token"]).optional(),
  device: onnxDeviceSchema.optional(),
  dtype: onnxDtypeSchema.optional(),
}).strict();

const remoteThresholdsSchema = z.object({
  match_score: z.number(),
  match_margin: z.number().nonnegative(),
  candidate_floor: z.number(),
}).strict();

const PULL_INTERVAL_PATTERN = /^(\d+)([smh])$/;
const PULL_INTERVAL_UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000 } as const;
/** A shorter interval would turn the server into a polling load on the vault's git host. */
const MIN_PULL_INTERVAL_MS = 10_000;

/** Reads a `vault_pull_interval` such as "30s", "10m" or "2h" as milliseconds. */
export function parsePullInterval(value: string): number {
  const match = PULL_INTERVAL_PATTERN.exec(value);
  const ms = match ? Number(match[1]) * PULL_INTERVAL_UNIT_MS[match[2] as keyof typeof PULL_INTERVAL_UNIT_MS] : 0;
  if (ms < MIN_PULL_INTERVAL_MS) {
    throw new Error(`vault_pull_interval must be a number plus s, m or h ("30s", "10m", "2h") and at least 10s, got "${value}"`);
  }
  return ms;
}

const configSchema = z.object({
  config: z.object({
    environment_overrides: z.boolean().default(true),
  }).strict().optional(),
  vault_path: z.string().min(1),
  vault_url: z.string().min(1).refine(isGitUrl, {
    message: "vault_url must be a git URL (https://, ssh://, git://, file://) or user@host:path",
  }).optional(),
  vault_pull_interval: z.string().refine((value) => {
    try {
      parsePullInterval(value);
      return true;
    } catch {
      return false;
    }
  }, {
    message: 'vault_pull_interval must be a number plus s, m or h ("30s", "10m", "2h") and at least 10s',
  }).optional(),
  local_vault_paths: z.array(z.string()),
  project_roots: z.array(z.string().min(1).refine(isProjectRoot, { message: PROJECT_ROOT_MESSAGE })),
  state_dir: z.string().min(1),
  agents: z.array(z.enum(SUPPORTED_AGENT_IDS)).default([]),
  recall: z.object({
    k_lexical: z.number().int().positive(),
    k_vector: z.number().int().positive(),
    k_rerank: z.number().int().positive().optional(),
  }).strict().transform((r) => ({
    ...r,
    k_rerank: r.k_rerank ?? Math.min(10, r.k_lexical + r.k_vector),
  })).refine((r) => r.k_rerank <= r.k_lexical + r.k_vector, {
    message: "recall.k_rerank cannot exceed k_lexical + k_vector",
  }),
  output: z.object({
    top_k: z.number().int().positive().default(10),
    max_top_k: z.number().int().positive().default(50),
  }).strict().refine((o) => o.top_k <= o.max_top_k, {
    message: "output.top_k cannot exceed output.max_top_k",
  }).default({ top_k: 10, max_top_k: 50 }),
  inference: z.discriminatedUnion("mode", [
    z.object({
      mode: z.literal("local"),
      bundle: z.string().min(1),
      models_dir: z.string().min(1),
      embedding: modelSchema.extend({ dimension: z.number().int().positive() }),
    }).strict(),
    z.object({
      mode: z.literal("remote"),
      timeout_ms: z.number().int().min(100),
      embedding: z.object({
        provider: z.literal("openai"),
        endpoint: z.url(),
        model: z.string().min(1),
        dimension: z.number().int().positive(),
        api_key_env: z.string().min(1).optional(),
        query_prefix: z.string().optional(),
        document_prefix: z.string().optional(),
      }).strict(),
      reranker: z.object({
        adapter: z.enum(["jina-v1", "bifrost-v1"]),
        endpoint: z.url(),
        model: z.string().min(1),
        api_key_env: z.string().min(1).optional(),
      }).strict().optional(),
    }).strict(),
  ]),
  server: z.object({
    auth_enabled: z.boolean(),
    auth_token_env: z.string().min(1),
    allowed_origins: z.array(z.string()),
    hostname: z.string().min(1).optional(),
    rate_limit: z.object({
      enabled: z.boolean(),
      requests_per_minute: z.number().int().positive(),
      trust_proxy: z.union([
        z.boolean(),
        z.array(z.string().superRefine((entry, ctx) => {
          const error = trustProxyEntryError(entry);
          if (error) ctx.addIssue({ code: "custom", message: error });
        })),
      ]).optional(),
    }).strict().optional(),
    admin: z.object({
      enabled: z.boolean(),
      token_env: z.string().min(1),
      vault_push: z.object({
        enabled: z.boolean(),
        max_bytes: z.number().int().positive().max(512 * 1024 * 1024).optional(),
        fail_on: z.enum(["low", "medium", "high", "none"]).optional(),
      }).strict().optional(),
    }).strict().optional(),
    max_body_bytes: z.number().int().positive().optional(),
    max_concurrent_requests: z.number().int().min(0).optional(),
  }).strict().optional(),
  audit: z.object({
    retention_days: z.number().int().min(0).default(90),
  }).strict().default({ retention_days: 90 }),
  egress: z.object({
    allowed_hosts: z.array(z.string().min(1)).optional(),
  }).strict().optional(),
}).strict().refine((cfg) => cfg.vault_pull_interval === undefined || cfg.vault_url !== undefined, {
  message: "vault_pull_interval needs vault_url: there is no remote to pull from",
  path: ["vault_pull_interval"],
}).refine((cfg) => {
  const hasReranker = cfg.inference.mode === "remote" && !!cfg.inference.reranker;
  if (hasReranker && cfg.output.max_top_k > cfg.recall.k_rerank) {
    return false;
  }
  return true;
}, {
  message: "output.max_top_k cannot exceed recall.k_rerank when reranking is enabled",
});

// Fallback values only; a config.toml (SKILLMUX_CONFIG or default path)
// overrides them. The local bundle is the zero-config OSS path.
export const LOCAL_BUNDLE_ID = "gte-small-v1";

const DEFAULTS: Config = {
  config: {
    environment_overrides: true,
  },
  vault_path: "~/skills",
  local_vault_paths: [],
  project_roots: [],
  state_dir: "~/.local/state/skillmux",
  agents: [],
  recall: { k_lexical: 20, k_vector: 20, k_rerank: 10 },
  output: { top_k: 10, max_top_k: 50 },
  inference: {
    mode: "local",
    bundle: LOCAL_BUNDLE_ID,
    models_dir: "~/.cache/skillmux/models",
    embedding: {
      model: "Xenova/gte-small",
      dimension: 384,
      device: "cpu",
      dtype: "q8",
    },
  },
  server: {
    auth_enabled: false,
    auth_token_env: "SKILLMUX_AUTH_TOKEN",
    // Deny-by-default CORS: only requests that send no Origin header (curl,
    // MCP clients, server-to-server) pass; browser-issued cross-origin
    // requests are rejected until an origin is explicitly allow-listed.
    allowed_origins: [],
    // Loopback-only by default so a zero-config `skillmux serve --transport http`
    // isn't reachable from the network. Docker overrides this to 0.0.0.0
    // below since the container's own loopback isn't reachable through
    // port-mapping.
    hostname: "127.0.0.1",
    rate_limit: {
      enabled: false,
      requests_per_minute: 60,
    },
  },
  audit: {
    retention_days: 90,
  },
};

export const DEFAULT_CONFIG_PATH = "~/.config/skillmux/config.toml";

export function embeddingDimension(config: Config): number {
  return config.inference.embedding.dimension;
}

export function embeddingFingerprint(config: Config): string {
  const inference = config.inference;
  const implementation =
    inference.mode === "local" ? `local:${inference.bundle}` : `remote:${inference.embedding.provider}`;
  const model = `${implementation}:${inference.embedding.model}:${inference.embedding.dimension}`;
  // Mean pooling keeps the legacy fingerprint so existing local vectors stay valid.
  const pooling = inference.mode === "local" ? resolveEmbeddingPooling(inference.embedding) : "mean";
  const base = pooling === "mean" ? model : `${model}:pooling:${pooling}`;
  const prefix = resolveEmbeddingPrefixes(inference.embedding).document_prefix;
  if (prefix === "") return base;
  const hash = new Bun.CryptoHasher("sha256").update(prefix).digest("hex");
  return `${base}:document-prefix:${hash}`;
}

export function rerankerFingerprint(config: Config): string | undefined {
  const inference = config.inference;
  if (inference.mode !== "remote" || !inference.reranker) return undefined;
  return `remote:${inference.reranker.adapter}:${inference.reranker.model}`;
}

export function expandHome(path: string): string {
  return expandHomeFrom(path, homeDirectory());
}

/**
 * The user's home directory. Reads HOME at call time, because under Bun `os.homedir()` is
 * fixed when the process starts and ignores a later `process.env.HOME` change. That lets
 * tests point home at a temporary directory without `mock.module("node:os")`, which leaks
 * into every other test file in the run.
 */
export function homeDirectory(): string {
  return process.env.HOME || homedir();
}

/** expandHome against an explicit home directory, for callers that take one as an option. */
export function expandHomeFrom(path: string, home: string): string {
  return path.startsWith("~") ? join(home, path.slice(1)) : path;
}

/**
 * True only for hostnames the HTTP server can bind while staying unreachable
 * from outside this machine. Deliberately narrower than adapters.ts's
 * isLoopbackHost, which treats "0.0.0.0" as loopback for a different question
 * (whether an admin *client* is talking to the local machine) — here "0.0.0.0"
 * (and any other wildcard/public address) must read as non-loopback, since
 * binding it is exactly what makes the server reachable from outside (SMX-91).
 */
export function isLoopbackBindHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "::1" || hostname === "127.0.0.1" || hostname.startsWith("127.");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : override) as T;
  }
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    out[key] = deepMerge((base as Record<string, unknown>)[key], value);
  }
  return out as T;
}

export const warnedEnv = new Set<string>();

export type ConfigNoticeKind = "warning" | "note";

/**
 * Deprecation warnings and migration notes go through a replaceable handler
 * rather than straight to a CLI output module. This file is also the root of
 * the Docker model-prefetch stage's minimal source set, so importing the
 * (frequently edited) CLI output code here would invalidate that cached
 * layer and re-download the model bundle on unrelated changes. The default
 * prints the plain "warning: ..." form; the CLI installs one that colors it.
 */
let notify: (kind: ConfigNoticeKind, line: string) => void = (kind, line) => {
  console.error(`${kind}: ${line}`);
};

export function setConfigNoticeHandler(handler: (kind: ConfigNoticeKind, line: string) => void): void {
  notify = handler;
}

function notice(kind: ConfigNoticeKind, line: string): void {
  notify(kind, line);
}

function migrateLegacyDir(legacy: string, next: string): void {
  const legacyPath = expandHome(legacy);
  const nextPath = expandHome(next);
  if (existsSync(nextPath) || !existsSync(legacyPath)) return;
  mkdirSync(dirname(nextPath), { recursive: true });
  renameSync(legacyPath, nextPath);
  notice("note", `migrated ${legacyPath} -> ${nextPath}`);
}

export function migrateLegacyPaths(): void {
  migrateLegacyDir("~/.config/skill-router", "~/.config/skillmux");
  migrateLegacyDir("~/.local/state/skill-router", "~/.local/state/skillmux");
  migrateLegacyDir("~/.cache/skill-router", "~/.cache/skillmux");
}

export function resolveConfigPath(path?: string): string {
  let configEnv = process.env.SKILLMUX_CONFIG;
  if (configEnv === undefined && process.env.SKILL_ROUTER_CONFIG !== undefined) {
    if (!warnedEnv.has("SKILL_ROUTER_CONFIG")) {
      warnedEnv.add("SKILL_ROUTER_CONFIG");
      notice("warning", "SKILL_ROUTER_CONFIG is deprecated, use SKILLMUX_CONFIG instead");
    }
    configEnv = process.env.SKILL_ROUTER_CONFIG;
  }
  return expandHome(path ?? configEnv ?? DEFAULT_CONFIG_PATH);
}

export async function loadConfig(path?: string): Promise<Config> {
  migrateLegacyPaths();
  const removedRerankerEnv = [
    "SKILLMUX_RERANK_BASE_URL",
    "SKILL_ROUTER_RERANK_BASE_URL",
    "RERANK_BASE_URL",
  ].find((name) => process.env[name] !== undefined);
  if (removedRerankerEnv) {
    throw new Error(
      `${removedRerankerEnv} is no longer supported. Configure ` +
        "inference.reranker.endpoint with the complete request URL and " +
        'inference.reranker.adapter (for example, "jina-v1"). The old client appended /rerank.',
    );
  }
  const removedEmbeddingEnv = [
    "SKILLMUX_EMBED_BASE_URL",
    "SKILL_ROUTER_EMBED_BASE_URL",
    "EMBED_BASE_URL",
  ].find((name) => process.env[name] !== undefined);
  if (removedEmbeddingEnv) {
    throw new Error(
      `${removedEmbeddingEnv} is no longer supported. Configure ` +
        "inference.embedding.endpoint with the complete OpenAI-compatible embeddings request URL. " +
        "The old client appended /v1/embeddings.",
    );
  }
  const removedLegacyOutputEnv = [
    "SKILLMUX_OUTPUT_AMBIGUOUS_CANDIDATE_LIMIT",
    "AMBIGUOUS_CANDIDATE_LIMIT",
    "SKILLMUX_CANDIDATE_LIMIT",
    "CANDIDATE_LIMIT",
  ].find((name) => process.env[name] !== undefined);
  if (removedLegacyOutputEnv) {
    throw new Error(
      `${removedLegacyOutputEnv} is no longer supported. Use SKILLMUX_OUTPUT_TOP_K instead.`,
    );
  }

  const configPath = resolveConfigPath(path);
  const file = Bun.file(expandHome(configPath));

  const baseConfig = structuredClone(DEFAULTS);
  if (process.env.RUNNING_IN_DOCKER === "true") {
    baseConfig.vault_path = "/vault";
    baseConfig.state_dir = "/data";
    if (baseConfig.inference.mode === "local") baseConfig.inference.models_dir = "/models";
    if (baseConfig.server) baseConfig.server.hostname = "0.0.0.0";
  }

  let merged: Config;
  if (!(await file.exists())) {
    merged = baseConfig;
  } else {
    const parsed = Bun.TOML.parse(await file.text()) as Record<string, unknown>;
    if ("thresholds" in parsed) {
      throw new Error(
        "The [thresholds] table is obsolete. Threshold calibration was removed; use [output] with top_k.",
      );
    }
    if (isPlainObject(parsed.output) && "ambiguous_candidate_limit" in parsed.output) {
      throw new Error(
        "output.ambiguous_candidate_limit is obsolete. Use output.top_k instead.",
      );
    }
    if (isPlainObject(parsed.inference) && "thresholds" in parsed.inference) {
      throw new Error(
        "inference.thresholds is obsolete. Threshold calibration was removed.",
      );
    }
    if (isPlainObject(parsed.inference) && "calibration" in parsed.inference) {
      throw new Error(
        "inference.calibration is obsolete and should be deleted. Threshold calibration was removed; use skillmux eval for ranking evaluation.",
      );
    }
    if ("embedding" in parsed || "rerank" in parsed || "remote_timeout_ms" in parsed) {
      throw new Error(
        "Legacy inference config is not supported. Move [embedding], [rerank], and remote_timeout_ms under [inference] using config.remote.example.toml.",
      );
    }
    const rawReranker = isPlainObject(parsed.inference)
      ? parsed.inference.reranker
      : undefined;
    const rawEmbedding = isPlainObject(parsed.inference)
      ? parsed.inference.embedding
      : undefined;
    if (
      isPlainObject(rawReranker) &&
      ("provider" in rawReranker || "base_url" in rawReranker)
    ) {
      throw new Error(
        "inference.reranker.provider and inference.reranker.base_url are no longer supported. " +
          "Use adapter and the complete endpoint URL instead; the old client appended /rerank.",
      );
    }
    if (isPlainObject(rawEmbedding) && "base_url" in rawEmbedding) {
      throw new Error(
        "inference.embedding.base_url is no longer supported. Use inference.embedding.endpoint " +
          "with the complete OpenAI-compatible embeddings request URL; the old client appended /v1/embeddings.",
      );
    }
    if (isPlainObject(parsed.inference) && parsed.inference.mode === "remote") {
      if (!isPlainObject(parsed.inference.embedding)) {
        throw new Error("Remote inference requires an inference.embedding section.");
      }
    }

    if (parsed.inference && typeof parsed.inference === "object" && "mode" in parsed.inference) {
      if (parsed.inference.mode === "remote") {
        const withoutInference = { ...parsed };
        delete withoutInference.inference;
        merged = {
          ...deepMerge(baseConfig, withoutInference),
          inference: configSchema.shape.inference.parse(parsed.inference),
        };
      } else {
        merged = deepMerge(baseConfig, parsed);
      }
    } else {
      merged = deepMerge(baseConfig, parsed);
    }
  }

  if (!merged.output) {
    merged.output = { top_k: 10, max_top_k: 50 };
  }

  // Warn about deprecated generic environment variables regardless of override policy
  const GENERIC_ENV_MAPPINGS: Record<string, string> = {
    VAULT_PATH: "SKILLMUX_VAULT_PATH",
    STATE_DIR: "SKILLMUX_STATE_DIR",
    RECALL_K_LEXICAL: "SKILLMUX_RECALL_K_LEXICAL",
    RECALL_K_VECTOR: "SKILLMUX_RECALL_K_VECTOR",
    RECALL_K_RERANK: "SKILLMUX_RECALL_K_RERANK",
    OUTPUT_TOP_K: "SKILLMUX_OUTPUT_TOP_K",
    OUTPUT_MAX_TOP_K: "SKILLMUX_OUTPUT_MAX_TOP_K",
    EMBED_MODEL: "SKILLMUX_EMBED_MODEL",
    EMBED_ENDPOINT: "SKILLMUX_EMBED_ENDPOINT",
    EMBED_DIMENSION: "SKILLMUX_EMBED_DIMENSION",
    EMBED_DEVICE: "SKILLMUX_EMBED_DEVICE",
    EMBED_DTYPE: "SKILLMUX_EMBED_DTYPE",
    RERANK_MODEL: "SKILLMUX_RERANK_MODEL",
    RERANK_ENDPOINT: "SKILLMUX_RERANK_ENDPOINT",
    RERANK_ADAPTER: "SKILLMUX_RERANK_ADAPTER",
    HTTP_AUTH_ENABLED: "SKILLMUX_HTTP_AUTH_ENABLED",
    HTTP_AUTH_TOKEN_ENV: "SKILLMUX_HTTP_AUTH_TOKEN_ENV",
    HTTP_ALLOWED_ORIGINS: "SKILLMUX_HTTP_ALLOWED_ORIGINS",
    HTTP_HOSTNAME: "SKILLMUX_HTTP_HOSTNAME",
    HTTP_RATE_LIMIT_ENABLED: "SKILLMUX_HTTP_RATE_LIMIT_ENABLED",
    HTTP_RATE_LIMIT_RPM: "SKILLMUX_HTTP_RATE_LIMIT_RPM",
    HTTP_RATE_LIMIT_TRUST_PROXY: "SKILLMUX_HTTP_RATE_LIMIT_TRUST_PROXY",
  };
  for (const [generic, preferred] of Object.entries(GENERIC_ENV_MAPPINGS)) {
    if (process.env[generic] !== undefined && !warnedEnv.has(generic)) {
      warnedEnv.add(generic);
      notice("warning", `${generic} is deprecated, use ${preferred} instead`);
    }
  }

  const allowEnvOverrides = merged.config?.environment_overrides !== false;

  const getEnv = (newPrefixed: string, unprefixed: string) => {
    if (!allowEnvOverrides) return undefined;
    const legacyPrefixed = newPrefixed.replace(/^SKILLMUX_/, "SKILL_ROUTER_");
    if (process.env[newPrefixed] !== undefined) return process.env[newPrefixed];
    if (process.env[legacyPrefixed] !== undefined) {
      if (!warnedEnv.has(legacyPrefixed)) {
        warnedEnv.add(legacyPrefixed);
        notice("warning", `${legacyPrefixed} is deprecated, use ${newPrefixed} instead`);
      }
      return process.env[legacyPrefixed];
    }
    return process.env[unprefixed];
  };

  // Environment variable overrides.
  if (allowEnvOverrides) {
    const vaultPath = getEnv("SKILLMUX_VAULT_PATH", "VAULT_PATH");
    if (vaultPath) merged.vault_path = vaultPath;
    const stateDir = getEnv("SKILLMUX_STATE_DIR", "STATE_DIR");
    if (stateDir) merged.state_dir = stateDir;
    const kLexicalStr = getEnv("SKILLMUX_RECALL_K_LEXICAL", "RECALL_K_LEXICAL");
    if (kLexicalStr) {
      const k = Number(kLexicalStr);
      if (!Number.isInteger(k) || k < 1) throw new Error(`Invalid recall.k_lexical: ${kLexicalStr}`);
      merged.recall.k_lexical = k;
    }
    const kVectorStr = getEnv("SKILLMUX_RECALL_K_VECTOR", "RECALL_K_VECTOR");
    if (kVectorStr) {
      const k = Number(kVectorStr);
      if (!Number.isInteger(k) || k < 1) throw new Error(`Invalid recall.k_vector: ${kVectorStr}`);
      merged.recall.k_vector = k;
    }
    const kRerankStr = getEnv("SKILLMUX_RECALL_K_RERANK", "RECALL_K_RERANK");
    if (kRerankStr) {
      const k = Number(kRerankStr);
      if (!Number.isInteger(k) || k < 1) throw new Error(`Invalid recall.k_rerank: ${kRerankStr}`);
      merged.recall.k_rerank = k;
    }
    const topKStr = getEnv("SKILLMUX_OUTPUT_TOP_K", "OUTPUT_TOP_K");
    if (topKStr) {
      const k = Number(topKStr);
      if (!Number.isInteger(k) || k < 1) throw new Error(`Invalid output.top_k: ${topKStr}`);
      merged.output.top_k = k;
    }
    const maxTopKStr = getEnv("SKILLMUX_OUTPUT_MAX_TOP_K", "OUTPUT_MAX_TOP_K");
    if (maxTopKStr) {
      const k = Number(maxTopKStr);
      if (!Number.isInteger(k) || k < 1) throw new Error(`Invalid output.max_top_k: ${maxTopKStr}`);
      merged.output.max_top_k = k;
    }
  }

  if (merged.inference.mode === "local") {
    if (allowEnvOverrides) {
      let modelsDirEnv = process.env.SKILLMUX_MODELS_DIR;
      if (modelsDirEnv === undefined && process.env.SKILL_ROUTER_MODELS_DIR !== undefined) {
        if (!warnedEnv.has("SKILL_ROUTER_MODELS_DIR")) {
          warnedEnv.add("SKILL_ROUTER_MODELS_DIR");
          notice("warning", "SKILL_ROUTER_MODELS_DIR is deprecated, use SKILLMUX_MODELS_DIR instead");
        }
        modelsDirEnv = process.env.SKILL_ROUTER_MODELS_DIR;
      }
      if (modelsDirEnv) merged.inference.models_dir = modelsDirEnv;
      const embedDevice = getEnv("SKILLMUX_EMBED_DEVICE", "EMBED_DEVICE");
      if (embedDevice) merged.inference.embedding.device = embedDevice as ONNXDevice;
      const embedDtype = getEnv("SKILLMUX_EMBED_DTYPE", "EMBED_DTYPE");
      if (embedDtype) merged.inference.embedding.dtype = embedDtype as ONNXDtype;
    }
  } else if (merged.inference.mode === "remote") {
    if (!merged.inference.embedding) {
      throw new Error("Remote inference requires an inference.embedding section.");
    }
    if (merged.inference.embedding?.provider !== "openai") {
      throw new Error('Remote inference.embedding.provider must be "openai".');
    }
    if (!Number.isInteger(merged.inference.timeout_ms) || merged.inference.timeout_ms < 100) {
      throw new Error("Remote inference.timeout_ms must be an integer of at least 100.");
    }
    if (!merged.inference.embedding?.endpoint || !merged.inference.embedding.model || !merged.inference.embedding.dimension) {
      throw new Error("Remote inference requires inference.embedding endpoint, model, and dimension.");
    }
    if (merged.inference.reranker && (!merged.inference.reranker.endpoint || !merged.inference.reranker.model)) {
      throw new Error("Configured inference.reranker requires adapter, endpoint, and model.");
    }
    const embedEndpoint = getEnv("SKILLMUX_EMBED_ENDPOINT", "EMBED_ENDPOINT");
    const embedModel = getEnv("SKILLMUX_EMBED_MODEL", "EMBED_MODEL");
    const embedDimStr = getEnv("SKILLMUX_EMBED_DIMENSION", "EMBED_DIMENSION");
    const rerankEndpoint = getEnv("SKILLMUX_RERANK_ENDPOINT", "RERANK_ENDPOINT");
    const rerankAdapter = getEnv("SKILLMUX_RERANK_ADAPTER", "RERANK_ADAPTER");
    const rerankModel = getEnv("SKILLMUX_RERANK_MODEL", "RERANK_MODEL");
    if (embedEndpoint) merged.inference.embedding.endpoint = embedEndpoint;
    if (embedModel) merged.inference.embedding.model = embedModel;
    if (rerankEndpoint && merged.inference.reranker) merged.inference.reranker.endpoint = rerankEndpoint;
    if (rerankAdapter && merged.inference.reranker) {
      merged.inference.reranker.adapter = rerankAdapter as "jina-v1" | "bifrost-v1";
    }
    if (rerankModel && merged.inference.reranker) merged.inference.reranker.model = rerankModel;
    if (embedDimStr) {
      const dimension = Number(embedDimStr);
      if (!Number.isInteger(dimension) || dimension < 1) throw new Error(`Invalid embedding dimension: ${embedDimStr}`);
      merged.inference.embedding.dimension = dimension;
    }
    for (const [name, value, exactEndpoint] of [
      ["inference.embedding.endpoint", merged.inference.embedding.endpoint, true],
      ...(merged.inference.reranker
        ? [["inference.reranker.endpoint", merged.inference.reranker.endpoint, true] as const]
        : []),
    ] as const) {
      try {
        const url = new URL(value);
        if (!["http:", "https:"].includes(url.protocol)) throw new Error();
        if (exactEndpoint && (url.username || url.password || url.hash)) throw new Error();
      } catch {
        throw new Error(
          exactEndpoint
            ? `${name} must be an absolute HTTP(S) URL without userinfo or a fragment.`
            : `${name} must be an HTTP(S) URL.`,
        );
      }
    }
    for (const [name, apiKeyEnv] of [
      ["inference.embedding.api_key_env", merged.inference.embedding.api_key_env],
      ...(merged.inference.reranker
        ? [["inference.reranker.api_key_env", merged.inference.reranker.api_key_env] as const]
        : []),
    ] as const) {
      if (
        apiKeyEnv !== undefined &&
        (process.env[apiKeyEnv] === undefined || process.env[apiKeyEnv] === "")
      ) {
        throw new Error(
          `${name} names environment variable "${apiKeyEnv}", but it is unset or empty.`,
        );
      }
    }
  } else {
    throw new Error(`Invalid inference.mode: ${(merged.inference as { mode?: unknown }).mode}`);
  }

  // A variable that belongs to the other inference mode is otherwise dropped
  // silently, which looks like a working override.
  if (allowEnvOverrides) {
    const localOnly = ["SKILLMUX_MODELS_DIR", "SKILLMUX_EMBED_DEVICE", "SKILLMUX_EMBED_DTYPE"];
    const remoteOnly = [
      "SKILLMUX_EMBED_MODEL",
      "SKILLMUX_EMBED_ENDPOINT",
      "SKILLMUX_EMBED_DIMENSION",
      "SKILLMUX_RERANK_ENDPOINT",
      "SKILLMUX_RERANK_ADAPTER",
      "SKILLMUX_RERANK_MODEL",
    ];
    const mode = merged.inference.mode;
    const ignored = mode === "local" ? remoteOnly : localOnly;
    for (const name of ignored) {
      if (process.env[name] === undefined || warnedEnv.has(`${mode}:${name}`)) continue;
      warnedEnv.add(`${mode}:${name}`);
      notice(
        "warning",
        `${name} is ignored with inference.mode = "${mode}"; ` +
          (mode === "local"
            ? "set it in [inference.embedding] / [inference.reranker] in config.toml instead"
            : "it only applies to local inference"),
      );
    }
  }

  // HTTP server environment overrides
  if (merged.server) {
    if (allowEnvOverrides) {
      const authEnabledStr = getEnv("SKILLMUX_HTTP_AUTH_ENABLED", "HTTP_AUTH_ENABLED");
      if (authEnabledStr !== undefined) {
        merged.server.auth_enabled = authEnabledStr === "true";
      }
      const authTokenEnv = getEnv("SKILLMUX_HTTP_AUTH_TOKEN_ENV", "HTTP_AUTH_TOKEN_ENV");
      if (authTokenEnv !== undefined) {
        merged.server.auth_token_env = authTokenEnv;
      }
      const allowedOriginsStr = getEnv("SKILLMUX_HTTP_ALLOWED_ORIGINS", "HTTP_ALLOWED_ORIGINS");
      if (allowedOriginsStr !== undefined) {
        merged.server.allowed_origins = allowedOriginsStr.split(",").map((o) => o.trim());
      }
      const hostname = getEnv("SKILLMUX_HTTP_HOSTNAME", "HTTP_HOSTNAME");
      if (hostname !== undefined) {
        merged.server.hostname = hostname;
      }

      if (!merged.server.rate_limit) {
        merged.server.rate_limit = { enabled: false, requests_per_minute: 60 };
      }

      const rateLimitEnabledStr = getEnv("SKILLMUX_HTTP_RATE_LIMIT_ENABLED", "HTTP_RATE_LIMIT_ENABLED");
      if (rateLimitEnabledStr) {
        merged.server.rate_limit.enabled = rateLimitEnabledStr === "true";
      }

      const rateLimitRPMStr = getEnv("SKILLMUX_HTTP_RATE_LIMIT_RPM", "HTTP_RATE_LIMIT_RPM");
      if (rateLimitRPMStr) {
        const rpm = Number(rateLimitRPMStr);
        if (!Number.isInteger(rpm)) {
          throw new Error(`Invalid rate limit RPM: ${rateLimitRPMStr}`);
        }
        merged.server.rate_limit.requests_per_minute = rpm;
      }

      // A container can turn the admin API on without a config file, like the rest of [server].
      const adminEnabledStr = process.env.SKILLMUX_HTTP_ADMIN_ENABLED;
      const adminTokenEnv = process.env.SKILLMUX_HTTP_ADMIN_TOKEN_ENV;
      // An empty value, such as a compose default of "", is no override, like the rate-limit flags.
      if (adminEnabledStr || adminTokenEnv) {
        merged.server.admin ??= { enabled: false, token_env: "SKILLMUX_ADMIN_TOKEN" };
        if (adminEnabledStr) merged.server.admin.enabled = adminEnabledStr === "true";
        if (adminTokenEnv) merged.server.admin.token_env = adminTokenEnv;
      }

      const rateLimitTrustProxyStr = getEnv("SKILLMUX_HTTP_RATE_LIMIT_TRUST_PROXY", "HTTP_RATE_LIMIT_TRUST_PROXY");
      if (rateLimitTrustProxyStr) {
        merged.server.rate_limit.trust_proxy = parseTrustProxyValue(rateLimitTrustProxyStr);
      }
    }

    if (merged.server.rate_limit && merged.server.rate_limit.enabled && merged.server.rate_limit.requests_per_minute === undefined) {
      merged.server.rate_limit.requests_per_minute = 60;
    }
  }

  return configSchema.parse(merged) as Config;
}
