import type { AgentId } from "./agent-ids";

export interface RecallConfig {
  k_lexical: number;
  k_vector: number;
  k_rerank?: number;
}

export interface OutputConfig {
  top_k: number;
  max_top_k: number;
}

export interface Thresholds {
  /** @deprecated Use output.top_k instead */
  candidate_limit?: number;
  match_score?: number;
  match_margin?: number;
  candidate_floor?: number;
}

export type ONNXDevice =
  | "cpu"
  | "auto"
  | "gpu"
  | "wasm"
  | "webgpu"
  | "cuda"
  | "dml"
  | "coreml"
  | "webnn"
  | "webnn-npu"
  | "webnn-gpu"
  | "webnn-cpu";

export type ONNXDtype =
  | "q8"
  | "auto"
  | "fp32"
  | "fp16"
  | "int8"
  | "uint8"
  | "q4"
  | "bnb4"
  | "q4f16"
  | "q2"
  | "q2f16"
  | "q1"
  | "q1f16";

export interface EmbeddingPrefixOverrides {
  /** Omit to use the model preset; an empty string disables the prefix. */
  query_prefix?: string;
  document_prefix?: string;
}

/** How local inference turns token states into one vector. */
export type EmbeddingPooling = "mean" | "cls" | "last_token";

export interface ModelConfig extends EmbeddingPrefixOverrides {
  model: string;
  /** Omit to use the model preset; unknown models use mean pooling. */
  pooling?: EmbeddingPooling;
  device?: ONNXDevice;
  dtype?: ONNXDtype;
}

export interface LocalInferenceConfig {
  mode: "local";
  bundle: string;
  models_dir: string;
  embedding: ModelConfig & { dimension: number };
}

export interface RemoteEmbeddingConfig extends EmbeddingPrefixOverrides {
  provider: "openai";
  endpoint: string;
  model: string;
  dimension: number;
  api_key_env?: string;
}

export interface RemoteRerankerConfig {
  adapter: "jina-v1" | "bifrost-v1";
  endpoint: string;
  model: string;
  api_key_env?: string;
}

export interface RemoteInferenceConfig {
  mode: "remote";
  timeout_ms: number;
  embedding: RemoteEmbeddingConfig;
  reranker?: RemoteRerankerConfig;
}

export type InferenceConfig = LocalInferenceConfig | RemoteInferenceConfig;

export interface RateLimitConfig {
  enabled: boolean;
  requests_per_minute: number;
  /** `true` trusts any peer, a list names proxy addresses or CIDR ranges. */
  trust_proxy?: boolean | string[];
}

/** `skillmux vault push` support. Off unless enabled, because it lets an admin token replace the served vault. */
export interface VaultPushConfig {
  enabled: boolean;
  /** Largest accepted push body, in bytes. Default 32 MiB. */
  max_bytes?: number;
  /** Scan findings at or above this severity reject a push. Default "high". */
  fail_on?: "low" | "medium" | "high" | "none";
}

export interface AdminConfig {
  enabled: boolean;
  token_env: string;
  vault_push?: VaultPushConfig;
}

export interface ServerConfig {
  auth_enabled: boolean;
  auth_token_env: string;
  allowed_origins: string[];
  hostname?: string;
  rate_limit?: RateLimitConfig;
  admin?: AdminConfig;
  max_body_bytes?: number;
  max_concurrent_requests?: number;
}

export interface ConfigPolicy {
  environment_overrides?: boolean;
}

export interface EgressConfig {
  allowed_hosts?: string[];
}

export interface AuditConfig {
  /** Age in days beyond which audit rows are pruned. 0 disables pruning. */
  retention_days: number;
}

export interface Config {
  config?: ConfigPolicy;
  vault_path: string;
  /** Git remote `skillmux sync` clones or fast-forwards vault_path from. Absent means sync never touches git. */
  vault_url?: string;
  /** How often `skillmux serve` pulls vault_url, such as "10m". Absent means the server never pulls. */
  vault_pull_interval?: string;
  local_vault_paths: string[];
  /**
   * Directories this machine searches for checkouts of the manifest's project `remotes`.
   * See docs/configuration.md#project-roots.
   */
  project_roots?: string[];
  state_dir: string;
  /** Agents this machine syncs skills to. See docs/configuration.md#agents. */
  agents: AgentId[];
  recall: RecallConfig;
  output: OutputConfig;
  inference: InferenceConfig;
  server?: ServerConfig;
  audit?: AuditConfig;
  egress?: EgressConfig;
}

export interface RankedCandidate {
  rank: number;
  skill_id: string;
  description: string;
  score: number | null;
}

export type RetrievalCapability = "exact" | "reranked" | "hybrid" | "lexical";

export type DegradationReason =
  | "embedding_timeout"
  | "embedding_unavailable"
  | "embedding_protocol_error"
  | "reranker_timeout"
  | "reranker_unavailable"
  | "reranker_protocol_error";

export interface ResolveResult {
  request_id: string;
  retrieval: RetrievalCapability;
  degraded_from?: "reranked" | "hybrid";
  degradation_reason?: DegradationReason;
  candidates: RankedCandidate[];
}

export interface ResolveSkillInput {
  query: string;
  top_k?: number;
  /** Test/ops escape hatch: use lexical retrieval only. Not exposed on the MCP wire. */
  forceLexical?: boolean;
  /** The caller's project, as sent; normalized before it is recorded. */
  project?: string;
  /** The project label set on the connection, which wins over `project`. */
  connection_project?: string;
}

export interface FetchSkillInput {
  skill_id: string;
  request_id?: string;
  path?: string;
  parent_fetch_id?: number;
  /** The caller's project, as sent; normalized before it is recorded. */
  project?: string;
  /** The project label set on the connection, which wins over `project`. */
  connection_project?: string;
}

export interface FetchSkillResult {
  skill_id: string;
  title: string;
  content_sha256: string;
  body: string;
  files: string[];
  path?: string;
  byte_length?: number;
  /** Main-file fetch row ID, available when path is absent. */
  fetch_id?: number;
  /** Validated same-skill parent for attachment reads, otherwise null. */
  parent_fetch_id?: number | null;
  /**
   * How this main-file fetch related to a resolve_skill call. Internal: the
   * MCP handler reads it for metrics and removes it before replying.
   */
  correlation?: FetchCorrelation;
}

export type FetchCorrelation =
  | { correlated: false }
  | { correlated: true; rank: number | null };

export interface AuditCandidate {
  skill_id: string;
  score: number | null;
}

export interface AuditRow {
  id: number;
  ts: string;
  /** Null for rows written before request_id existed (AC4). */
  request_id: string | null;
  query: string;
  retrieval: RetrievalCapability;
  degraded_from?: "reranked" | "hybrid" | null;
  degradation_reason?: DegradationReason | null;
  candidates: AuditCandidate[];
  latency_ms: number;
  /** Normalized project label the caller sent. Absent when it sent none. */
  project?: string;
  /** Where `project` came from. Absent with it, and on rows recorded before sources existed. */
  project_source?: "connection" | "argument";
}

export interface FetchAuditRow {
  id: number;
  ts: string;
  skill_id: string;
  /** Exactly as supplied by the caller, including an unknown value. Null when the caller sent none. */
  request_id: string | null;
  /** Null when the fetch is uncorrelated: no request_id, an unknown/malformed one, or a pruned resolve row. */
  resolve_audit_id: number | null;
  /** Rank of skill_id in the correlated resolve's shortlist. Null when uncorrelated or absent from the shortlist. */
  rank_at_resolve: number | null;
  /** Normalized project label the caller sent with the fetch. Absent when it sent none. */
  project?: string;
  /** Where `project` came from. Absent with it, and on rows recorded before sources existed. */
  project_source?: "connection" | "argument";
}

export type EmbeddingRole = "query" | "document";

export interface Clients {
  /** Omitted role preserves unformatted input for existing callers. */
  embed(texts: string[], role?: EmbeddingRole): Promise<Float32Array[]>;
  rerank?: (query: string, docs: { skill_id: string; text: string }[]) => Promise<number[]>;
}
