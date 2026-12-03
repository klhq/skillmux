import type { Config } from "./types";

export type VersionDrift = "none" | "patch" | "minor" | "major" | "unknown";

export interface VersionComparison {
  local: string;
  remote: string;
  drift: VersionDrift;
  /** The server is behind (older) or ahead of this client. Absent when unknown or equal. */
  direction?: "server_older" | "server_newer";
}

export interface SettingDifference {
  key: string;
  local: unknown;
  remote: unknown;
}

function parseSemver(version: unknown): [number, number, number] | undefined {
  if (typeof version !== "string") return undefined;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** Compares this client's version with a server's. Only a minor or larger gap is worth a warning. */
export function compareVersions(local: string, remote: unknown): VersionComparison {
  const a = parseSemver(local);
  const b = parseSemver(remote);
  if (!a || !b) return { local, remote: typeof remote === "string" ? remote : "unknown", drift: "unknown" };
  const level = a[0] !== b[0] ? "major" : a[1] !== b[1] ? "minor" : a[2] !== b[2] ? "patch" : "none";
  const remoteText = remote as string;
  if (level === "none") return { local, remote: remoteText, drift: "none" };
  const index = level === "major" ? 0 : level === "minor" ? 1 : 2;
  return { local, remote: remoteText, drift: level, direction: b[index]! < a[index]! ? "server_older" : "server_newer" };
}

export function isWarnableDrift(comparison: VersionComparison): boolean {
  return comparison.drift === "minor" || comparison.drift === "major";
}

/** The settings that change which skills a query returns, keyed by their dotted config path. */
export interface RetrievalSettings {
  "inference.mode": Config["inference"]["mode"];
  "output.top_k": number;
  "output.max_top_k": number;
  "recall.k_lexical": number;
  "recall.k_vector": number;
  "recall.k_rerank": number | null;
  "inference.embedding.model": string;
  "inference.reranker.model": string | null;
}

type PartialConfig = {
  inference?: { mode?: unknown; embedding?: { model?: unknown }; reranker?: { model?: unknown } | null };
  output?: { top_k?: unknown; max_top_k?: unknown };
  recall?: { k_lexical?: unknown; k_vector?: unknown; k_rerank?: unknown };
};

/**
 * Reads the retrieval settings from a config. Endpoints and tokens are left out on purpose:
 * they legitimately differ between a workstation and a server. A config from an older
 * server can lack a section, so a value it does not carry is left out rather than guessed.
 */
export function retrievalSettings(config: Config | PartialConfig): Partial<RetrievalSettings> {
  const c = config as PartialConfig;
  const mode = c.inference?.mode;
  const settings: Record<string, unknown> = {
    "inference.mode": mode,
    "output.top_k": c.output?.top_k,
    "output.max_top_k": c.output?.max_top_k,
    "recall.k_lexical": c.recall?.k_lexical,
    "recall.k_vector": c.recall?.k_vector,
    "recall.k_rerank": c.recall ? (c.recall.k_rerank ?? null) : undefined,
    "inference.embedding.model": c.inference?.embedding?.model,
    // Only remote inference has a reranker model. A local bundle carries its own.
    "inference.reranker.model": mode === undefined ? undefined : mode === "remote" ? (c.inference?.reranker?.model ?? null) : null,
  };
  for (const key of Object.keys(settings)) if (settings[key] === undefined) delete settings[key];
  return settings as Partial<RetrievalSettings>;
}

const MODEL_KEYS = new Set(["inference.embedding.model", "inference.reranker.model"]);

/**
 * Compares two sets of retrieval settings. Model names are compared only when both sides use
 * the same inference mode, since a local bundle id never equals a remote model name. A value
 * the server does not report is skipped, not flagged.
 */
export function diffRetrievalSettings(
  local: Partial<RetrievalSettings>,
  remote: Partial<RetrievalSettings>,
): SettingDifference[] {
  const sameMode = local["inference.mode"] === remote["inference.mode"];
  return (Object.keys(local) as (keyof RetrievalSettings)[])
    .filter((key) => sameMode || !MODEL_KEYS.has(key))
    .filter((key) => remote[key] !== undefined && local[key] !== remote[key])
    .map((key) => ({ key, local: local[key], remote: remote[key] }));
}
