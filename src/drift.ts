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

function modelOf(config: Config, stage: "embedding" | "reranker"): string | null {
  const inference = config.inference;
  if (stage === "embedding") return inference.embedding.model;
  return inference.mode === "remote" ? (inference.reranker?.model ?? null) : null;
}

/**
 * The settings that change which skills a query returns. Endpoints and tokens are left out
 * on purpose: they legitimately differ between a workstation and a server. Model names are
 * compared only when both sides use the same inference mode, since a local bundle id never
 * equals a remote model name. A value the server does not report is skipped, not flagged.
 */
export function diffRetrievalSettings(local: Config, remote: Config): SettingDifference[] {
  const sameMode = local.inference.mode === remote.inference.mode;
  const pairs: [string, unknown, unknown][] = [
    ["inference.mode", local.inference.mode, remote.inference?.mode],
    ["output.top_k", local.output.top_k, remote.output?.top_k],
    ["output.max_top_k", local.output.max_top_k, remote.output?.max_top_k],
    ["recall.k_lexical", local.recall.k_lexical, remote.recall?.k_lexical],
    ["recall.k_vector", local.recall.k_vector, remote.recall?.k_vector],
    ["recall.k_rerank", local.recall.k_rerank ?? null, remote.recall ? (remote.recall.k_rerank ?? null) : undefined],
  ];
  if (sameMode) {
    pairs.push(
      ["inference.embedding.model", modelOf(local, "embedding"), remote.inference?.embedding?.model],
      ["inference.reranker.model", modelOf(local, "reranker"), modelOf(remote, "reranker")],
    );
  }
  return pairs
    .filter(([, l, r]) => r !== undefined && l !== r)
    .map(([key, l, r]) => ({ key, local: l, remote: r }));
}
