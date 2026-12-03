import { computeConfigHash } from "./config-service";
import { describeDeployment } from "./deployment";
import { retrievalSettings, type RetrievalSettings } from "./drift";
import type { ReadinessSnapshot } from "./readiness";
import type { Config } from "./types";

/**
 * What a running server is and how it answers a query. Built from the configuration the
 * process is running, not from the config file, which can hold a change that failed to
 * reload or waits for a restart. `GET /status` serves it, and `/admin/v1/config` embeds it.
 */
export interface ServerStatus {
  version: string;
  deployment: {
    runtime: "host" | "docker";
    image_variant: "full" | "slim" | null;
  };
  readiness: ReadinessSnapshot;
  /** Hash of the running configuration. */
  active_revision: string;
  retrieval_settings: Partial<RetrievalSettings>;
}

export function buildServerStatus(
  running: Config,
  readiness: ReadinessSnapshot,
  environment: Record<string, string | undefined> = process.env,
): ServerStatus {
  const deployment = describeDeployment(running, environment);
  return {
    version: deployment.version,
    deployment: { runtime: deployment.runtime, image_variant: deployment.image_variant },
    readiness,
    active_revision: computeConfigHash(running),
    retrieval_settings: retrievalSettings(running),
  };
}
