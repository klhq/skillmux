import { parseTrustProxyValue, trustProxyEntryError } from "./trusted-proxies";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_CONFIG_PATH, expandHome, isProjectRoot, loadConfig, PROJECT_ROOT_MESSAGE } from "./config";
import { resolveEmbeddingPooling, resolveEmbeddingPrefixes } from "./embedding-format";
import { describeDeployment } from "./deployment";
import { isGitUrl } from "./git-url";
import type { ReadinessSnapshot } from "./readiness";
import type { Config } from "./types";
import { stringifyToml } from "./toml-writer";

export type ConfigSource = "default" | "toml" | "environment";
export type ConfigSourceMap = Record<string, ConfigSource>;

export interface SetConfigResult {
  ok: boolean;
  key: string;
  prior_val: unknown;
  resulting_val: unknown;
  target: string;
  prior_revision: string;
  resulting_revision: string;
  persistence: "persisted" | "not_persisted" | "failed";
  application: "activated" | "restart_required" | "failed";
  readiness: Pick<ReadinessSnapshot, "status" | "retrieval">;
  restart_required_keys: string[];
}

export interface ConfigStatusResponse {
  target: string;
  desired_source: string;
  desired_source_hash: string;
  active_revision: string;
  active_source_hash: string;
  last_successful_reload_at: string | null;
  last_reload_error: string | null;
  /** A server sends its whole readiness snapshot. Only these two fields are read. */
  readiness: Pick<ReadinessSnapshot, "status" | "retrieval">;
  restart_required_keys: string[];
  runtime: "running" | "not_running";
  version: string;
  deployment_runtime: "host" | "docker";
  image_variant: "full" | "slim" | null;
}

export const RESTART_REQUIRED_KEYS = [
  "server.hostname",
  "server.auth_enabled",
  "server.auth_token_env",
  "server.admin.enabled",
  "server.admin.token_env",
  "inference.mode",
  "inference.bundle",
  "inference.models_dir",
  "state_dir",
  "inference.embedding.model",
  "inference.embedding.dimension",
  "inference.embedding.device",
  "inference.embedding.dtype",
  "inference.embedding.document_prefix",
  "inference.embedding.pooling",
];

export const RELOADABLE_KEYS = [
  "config.environment_overrides",
  "vault_path",
  "recall.k_lexical",
  "recall.k_vector",
  "recall.k_rerank",
  "output.top_k",
  "output.max_top_k",
  "inference.embedding.endpoint",
  "inference.embedding.api_key_env",
  "inference.embedding.query_prefix",
  "inference.reranker.adapter",
  "inference.reranker.endpoint",
  "inference.reranker.model",
  "inference.reranker.api_key_env",
  "inference.timeout_ms",
  "server.rate_limit.enabled",
  "server.rate_limit.requests_per_minute",
  "server.rate_limit.trust_proxy",
  "project_roots",
];

/**
 * Keys that describe the machine skillmux syncs on, which a server never reads. Setting one on a
 * remote deployment would change nothing there and leave this machine unset.
 */
export const MACHINE_LOCAL_KEYS = new Set(["project_roots"]);

export function machineLocalKeyError(key: string): Error {
  return new Error(
    `${key} belongs to the machine that runs sync, not to a server; set it with --context local`,
  );
}

export function getNestedValue(obj: Record<string, any>, path: string): unknown {
  const parts = path.split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === undefined || cur === null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

export function setNestedValue(obj: Record<string, any>, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (!cur[part] || typeof cur[part] !== "object") {
      cur[part] = {};
    }
    cur = cur[part];
  }
  const lastPart = parts[parts.length - 1]!;
  cur[lastPart] = value;
}

export function deleteNestedValue(obj: Record<string, any>, path: string): void {
  const parts = path.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (!cur[part]) return;
    cur = cur[part];
  }
  const lastPart = parts[parts.length - 1]!;
  delete cur[lastPart];
}

export function computeHash(data: unknown): string {
  const str = typeof data === "string" ? data : JSON.stringify(data);
  return createHash("sha256").update(str).digest("hex").slice(0, 16);
}

/** Fills the effective prefixes, and local pooling, that presets would select. */
function resolveEmbeddingDefaults(config: Config): void {
  Object.assign(config.inference.embedding, resolveEmbeddingPrefixes(config.inference.embedding));
  if (config.inference.mode === "local") {
    config.inference.embedding.pooling = resolveEmbeddingPooling(config.inference.embedding);
  }
}

/** Compare runtime and displayed configs using the same effective embedding values. */
export function computeConfigHash(config: Config): string {
  const normalized = structuredClone(config);
  resolveEmbeddingDefaults(normalized);
  return computeHash(normalized);
}

export async function getEffectiveConfig(configPath?: string): Promise<{
  effective: Config;
  sources: ConfigSourceMap;
  rawToml: Record<string, unknown>;
}> {
  const path = configPath ?? process.env.SKILLMUX_CONFIG ?? DEFAULT_CONFIG_PATH;
  const effective = await loadConfig(path);
  const rawToml: Record<string, unknown> = {};

  const fullPath = expandHome(path);
  if (existsSync(fullPath)) {
    try {
      const text = await Bun.file(fullPath).text();
      const parsed = Bun.TOML.parse(text);
      if (typeof parsed === "object" && parsed !== null) {
        Object.assign(rawToml, parsed);
      }
    } catch {
      // empty if unparseable
    }
  }

  const sources: ConfigSourceMap = {};
  const allowEnvOverrides = effective.config?.environment_overrides !== false;

  const allKeys = [
    "config.environment_overrides",
    "vault_path",
    "vault_url",
    "vault_pull_interval",
    "state_dir",
    "project_roots",
    "recall.k_lexical",
    "recall.k_vector",
    "recall.k_rerank",
    "output.top_k",
    "output.max_top_k",
    "inference.mode",
    "inference.bundle",
    "inference.models_dir",
    "inference.embedding.model",
    "inference.embedding.dimension",
    "inference.embedding.device",
    "inference.embedding.dtype",
    "inference.embedding.endpoint",
    "inference.embedding.api_key_env",
    "inference.embedding.query_prefix",
    "inference.embedding.document_prefix",
    "inference.embedding.pooling",
    "inference.reranker.adapter",
    "inference.reranker.endpoint",
    "inference.reranker.model",
    "inference.reranker.api_key_env",
    "inference.timeout_ms",
    "server.auth_enabled",
    "server.auth_token_env",
    "server.allowed_origins",
    "server.admin.enabled",
    "server.admin.token_env",
    "server.hostname",
    "server.rate_limit.enabled",
    "server.rate_limit.requests_per_minute",
    "server.rate_limit.trust_proxy",
  ];

  for (const key of allKeys) {
    if (isEnvMasked(key, allowEnvOverrides)) {
      sources[key] = "environment";
    } else if (getNestedValue(rawToml, key) !== undefined) {
      sources[key] = "toml";
    } else {
      sources[key] = "default";
    }
  }

  resolveEmbeddingDefaults(effective);
  return { effective, sources, rawToml };
}

export function isEnvMasked(key: string, allowEnvOverrides: boolean = true): boolean {
  if (!allowEnvOverrides) return false;
  if (key === "vault_path" && (process.env.SKILLMUX_VAULT_PATH || process.env.SKILL_ROUTER_VAULT_PATH || process.env.VAULT_PATH)) return true;
  if (key === "state_dir" && (process.env.SKILLMUX_STATE_DIR || process.env.SKILL_ROUTER_STATE_DIR || process.env.STATE_DIR)) return true;
  if (key === "recall.k_lexical" && (process.env.SKILLMUX_RECALL_K_LEXICAL || process.env.RECALL_K_LEXICAL)) return true;
  if (key === "recall.k_vector" && (process.env.SKILLMUX_RECALL_K_VECTOR || process.env.RECALL_K_VECTOR)) return true;
  if (key === "recall.k_rerank" && (process.env.SKILLMUX_RECALL_K_RERANK || process.env.RECALL_K_RERANK)) return true;
  if (key === "output.top_k" && (process.env.SKILLMUX_OUTPUT_TOP_K || process.env.OUTPUT_TOP_K)) return true;
  if (key === "output.max_top_k" && (process.env.SKILLMUX_OUTPUT_MAX_TOP_K || process.env.OUTPUT_MAX_TOP_K)) return true;
  if (key === "inference.models_dir" && (process.env.SKILLMUX_MODELS_DIR || process.env.SKILL_ROUTER_MODELS_DIR)) return true;
  if (key === "inference.embedding.device" && (process.env.SKILLMUX_EMBED_DEVICE || process.env.EMBED_DEVICE)) return true;
  if (key === "inference.embedding.dtype" && (process.env.SKILLMUX_EMBED_DTYPE || process.env.EMBED_DTYPE)) return true;
  if (key === "inference.embedding.endpoint" && (process.env.SKILLMUX_EMBED_ENDPOINT || process.env.SKILL_ROUTER_EMBED_ENDPOINT || process.env.EMBED_ENDPOINT)) return true;
  if (key === "inference.embedding.model" && (process.env.SKILLMUX_EMBED_MODEL || process.env.SKILL_ROUTER_EMBED_MODEL || process.env.EMBED_MODEL)) return true;
  if (key === "inference.embedding.dimension" && (process.env.SKILLMUX_EMBED_DIMENSION || process.env.SKILL_ROUTER_EMBED_DIMENSION || process.env.EMBED_DIMENSION)) return true;
  if (key === "inference.reranker.adapter" && (process.env.SKILLMUX_RERANK_ADAPTER || process.env.SKILL_ROUTER_RERANK_ADAPTER || process.env.RERANK_ADAPTER)) return true;
  if (key === "inference.reranker.endpoint" && (process.env.SKILLMUX_RERANK_ENDPOINT || process.env.SKILL_ROUTER_RERANK_ENDPOINT || process.env.RERANK_ENDPOINT)) return true;
  if (key === "inference.reranker.model" && (process.env.SKILLMUX_RERANK_MODEL || process.env.SKILL_ROUTER_RERANK_MODEL || process.env.RERANK_MODEL)) return true;
  if (key === "server.auth_enabled" && (process.env.SKILLMUX_HTTP_AUTH_ENABLED || process.env.HTTP_AUTH_ENABLED)) return true;
  if (key === "server.auth_token_env" && (process.env.SKILLMUX_HTTP_AUTH_TOKEN_ENV || process.env.HTTP_AUTH_TOKEN_ENV)) return true;
  if (key === "server.allowed_origins" && (process.env.SKILLMUX_HTTP_ALLOWED_ORIGINS || process.env.HTTP_ALLOWED_ORIGINS)) return true;
  if (key === "server.admin.enabled" && process.env.SKILLMUX_HTTP_ADMIN_ENABLED) return true;
  if (key === "server.admin.token_env" && process.env.SKILLMUX_HTTP_ADMIN_TOKEN_ENV) return true;
  if (key === "server.hostname" && (process.env.SKILLMUX_HTTP_HOSTNAME || process.env.HTTP_HOSTNAME)) return true;
  if (key === "server.rate_limit.enabled" && (process.env.SKILLMUX_HTTP_RATE_LIMIT_ENABLED || process.env.HTTP_RATE_LIMIT_ENABLED)) return true;
  if (key === "server.rate_limit.requests_per_minute" && (process.env.SKILLMUX_HTTP_RATE_LIMIT_RPM || process.env.HTTP_RATE_LIMIT_RPM)) return true;
  if (key === "server.rate_limit.trust_proxy" && (process.env.SKILLMUX_HTTP_RATE_LIMIT_TRUST_PROXY || process.env.HTTP_RATE_LIMIT_TRUST_PROXY)) return true;
  return false;
}

export function validateDottedKey(key: string): void {
  if (key === "output.ambiguous_candidate_limit") {
    throw new Error("output.ambiguous_candidate_limit is obsolete. Use output.top_k instead.");
  }
  if (key.startsWith("thresholds.") || key.startsWith("inference.thresholds.")) {
    throw new Error("thresholds are obsolete. Threshold calibration was removed; use output.top_k.");
  }
  const allowed = new Set([
    "config.environment_overrides",
    "vault_path",
    "vault_url",
    "vault_pull_interval",
    "state_dir",
    "project_roots",
    "recall.k_lexical",
    "recall.k_vector",
    "recall.k_rerank",
    "output.top_k",
    "output.max_top_k",
    "inference.mode",
    "inference.bundle",
    "inference.models_dir",
    "inference.embedding.model",
    "inference.embedding.dimension",
    "inference.embedding.device",
    "inference.embedding.dtype",
    "inference.embedding.endpoint",
    "inference.embedding.api_key_env",
    "inference.embedding.query_prefix",
    "inference.embedding.document_prefix",
    "inference.embedding.pooling",
    "inference.reranker.adapter",
    "inference.reranker.endpoint",
    "inference.reranker.model",
    "inference.reranker.api_key_env",
    "inference.timeout_ms",
    "server.auth_enabled",
    "server.auth_token_env",
    "server.admin.enabled",
    "server.admin.token_env",
    "server.hostname",
    "server.rate_limit.enabled",
    "server.rate_limit.requests_per_minute",
    "server.rate_limit.trust_proxy",
  ]);
  if (!allowed.has(key)) {
    throw new Error(`Unknown configuration key "${key}"`);
  }
}

export function parseDottedValue(key: string, valueStr: string): unknown {
  if (key === "inference.embedding.query_prefix" || key === "inference.embedding.document_prefix") {
    return valueStr;
  }
  if (key === "project_roots") {
    // A comma-separated list, or a JSON array; an empty value clears it.
    const trimmed = valueStr.trim();
    let roots: unknown;
    if (trimmed.startsWith("[")) {
      try {
        roots = JSON.parse(trimmed);
      } catch {
        throw new Error(`Key "${key}" expects a comma-separated list or a JSON array of directories, got "${valueStr}"`);
      }
      if (!Array.isArray(roots) || !roots.every((root) => typeof root === "string")) {
        throw new Error(`Key "${key}" expects a JSON array of strings, got "${valueStr}"`);
      }
    } else {
      roots = trimmed === "" ? [] : trimmed.split(",");
    }
    const list = (roots as string[]).map((root) => root.trim()).filter((root) => root.length > 0);
    const relative = list.find((root) => !isProjectRoot(root));
    if (relative !== undefined) throw new Error(`${PROJECT_ROOT_MESSAGE}, got "${relative}"`);
    return list;
  }
  if (key === "vault_url" && !isGitUrl(valueStr)) {
    throw new Error(
      `vault_url must be a git URL (https://, ssh://, git://, file://) or user@host:path, got "${valueStr}"`,
    );
  }
  if (key === "server.rate_limit.trust_proxy") {
    const setting = parseTrustProxyValue(valueStr);
    for (const entry of Array.isArray(setting) ? setting : []) {
      const error = trustProxyEntryError(entry);
      if (error) {
        throw new Error(`Key "${key}" expects true, false, or a comma-separated list of IP addresses and CIDR ranges: ${error}`);
      }
    }
    return setting;
  }
  if (valueStr === "true") return true;
  if (valueStr === "false") return false;
  if (/^-?\d+$/.test(valueStr)) return parseInt(valueStr, 10);
  if (/^-?\d+\.\d+$/.test(valueStr)) return parseFloat(valueStr);

  const numberKeys = new Set([
    "recall.k_lexical",
    "recall.k_vector",
    "recall.k_rerank",
    "output.top_k",
    "output.max_top_k",
    "inference.embedding.dimension",
    "inference.timeout_ms",
    "server.rate_limit.requests_per_minute",
  ]);

  if (numberKeys.has(key)) {
    const num = Number(valueStr);
    if (isNaN(num)) {
      throw new Error(`Key "${key}" expects a numeric value, got "${valueStr}"`);
    }
    return num;
  }

  const booleanKeys = new Set([
    "config.environment_overrides",
    "server.auth_enabled",
    "server.admin.enabled",
    "server.rate_limit.enabled",
  ]);

  if (booleanKeys.has(key)) {
    throw new Error(`Key "${key}" expects a boolean value ("true" or "false"), got "${valueStr}"`);
  }

  return valueStr;
}

export async function getDottedKey(key: string, configPath?: string): Promise<unknown> {
  validateDottedKey(key);
  const { effective } = await getEffectiveConfig(configPath);
  return getNestedValue(effective as Record<string, any>, key);
}

export async function setDottedKey(
  key: string,
  rawValStr: string,
  opts?: { configPath?: string; dryRun?: boolean; contextName?: string }
): Promise<SetConfigResult> {
  validateDottedKey(key);
  if (opts?.contextName === "remote" && MACHINE_LOCAL_KEYS.has(key)) throw machineLocalKeyError(key);
  if (isEnvMasked(key)) {
    throw new Error(`Cannot set environment-masked configuration key "${key}"`);
  }

  const path = opts?.configPath ?? process.env.SKILLMUX_CONFIG ?? DEFAULT_CONFIG_PATH;
  const contextName = opts?.contextName ?? "local";

  const { effective: priorEffective, rawToml } = await getEffectiveConfig(path);
  const priorVal = getNestedValue(priorEffective as Record<string, any>, key);
  const parsedVal = parseDottedValue(key, rawValStr);

  const updatedToml = structuredClone(rawToml);
  // An empty project root list means "unset": drop the key so its source reads as the default.
  if (key === "project_roots" && Array.isArray(parsedVal) && parsedVal.length === 0) {
    deleteNestedValue(updatedToml, key);
  } else {
    setNestedValue(updatedToml, key, parsedVal);
  }

  const priorRevision = computeHash(priorEffective);

  let resultingRevision = priorRevision;
  let persistence: "persisted" | "not_persisted" | "failed" = "not_persisted";

  if (!opts?.dryRun) {
    const fullPath = expandHome(path);
    const dir = dirname(fullPath);
    mkdirSync(dir, { recursive: true });

    let existingMode = 0o644;
    if (existsSync(fullPath)) {
      try {
        existingMode = statSync(fullPath).mode;
      } catch {
        // default
      }
    }

    const tmpPath = join(dir, `.config-${Math.random().toString(36).slice(2)}.tmp`);
    const newTomlText = stringifyToml(updatedToml);
    writeFileSync(tmpPath, newTomlText, { mode: existingMode, encoding: "utf-8" });
    // Validate before replacing, so a rejected value never reaches the real config.
    let newEffective: Config;
    try {
      ({ effective: newEffective } = await getEffectiveConfig(tmpPath));
    } catch (error) {
      rmSync(tmpPath, { force: true });
      throw error;
    }
    renameSync(tmpPath, fullPath);

    persistence = "persisted";
    resultingRevision = computeHash(newEffective);
  }

  const isRestartRequired = RESTART_REQUIRED_KEYS.some((k) => key === k || key.startsWith(k + "."));
  const application = isRestartRequired ? "restart_required" : "activated";

  return {
    ok: true,
    key,
    prior_val: priorVal,
    resulting_val: parsedVal,
    target: contextName,
    prior_revision: priorRevision,
    resulting_revision: resultingRevision,
    persistence,
    application,
    readiness: { status: "ready", retrieval: "hybrid" },
    restart_required_keys: isRestartRequired ? [key] : [],
  };
}


export async function getLocalConfigStatus(configPath?: string): Promise<ConfigStatusResponse> {
  const { effective } = await getEffectiveConfig(configPath);
  const hash = computeHash(effective);
  const deployment = describeDeployment(effective);

  return {
    target: "local",
    desired_source: configPath ?? process.env.SKILLMUX_CONFIG ?? DEFAULT_CONFIG_PATH,
    desired_source_hash: hash,
    active_revision: hash,
    active_source_hash: hash,
    last_successful_reload_at: new Date().toISOString(),
    last_reload_error: null,
    readiness: { status: "ready", retrieval: "hybrid" },
    restart_required_keys: [],
    runtime: "not_running",
    version: deployment.version,
    deployment_runtime: deployment.runtime,
    image_variant: deployment.image_variant,
  };
}
