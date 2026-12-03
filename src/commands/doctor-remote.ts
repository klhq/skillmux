import { expandHome, resolveConfigPath } from "../config";
import packageJson from "../../package.json" with { type: "json" };
import { compareVersions, diffRetrievalSettings, isWarnableDrift, retrievalSettings, type SettingDifference } from "../drift";
import { getEffectiveConfig, type ConfigStatusResponse } from "../config-service";
import { lastResolveAt } from "../db-audit";
import type { Capabilities, RemoteAdapter, RouteProbe } from "../adapters";
import type { ResolvedContext } from "../context";
import type { ServerStatus } from "../server-status";
import type { Config } from "../types";
import { emitSuccess, green, red, renderContextBanner } from "../output";

/** A local resolve within this window makes a settings difference a warning. */
export const RECENT_LOCAL_USE_DAYS = 7;

export type TierName = "open" | "server_token" | "admin";
export type TierState = "ok" | "refused" | "disabled" | "not_served" | "error";

export interface TierResult {
  tier: TierName;
  route: string;
  state: TierState;
  http_status: number;
  detail: string;
}

const TIER_LABEL: Record<TierName, string> = { open: "open", server_token: "server token", admin: "admin" };
const STATE_LABEL: Record<TierState, string> = {
  ok: "ok",
  refused: "refused",
  disabled: "not enabled",
  not_served: "not served",
  error: "error",
};

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function serverMessage(data: unknown): string {
  if (isObject(data)) return String(data.message || data.error || JSON.stringify(data));
  return String(data).slice(0, 200);
}

/** The server answers this 403 in plain text. A JSON body is accepted too. */
function isAdminDisabled(probe: RouteProbe): boolean {
  if (probe.status !== 403) return false;
  const message = isObject(probe.data) ? probe.data.message : probe.data;
  return typeof message === "string" && message.trim() === "Admin endpoints disabled";
}

function classify(tier: TierName, route: string, probe: RouteProbe, okDetail: string): TierResult {
  const base = { tier, route, http_status: probe.status };
  if (isAdminDisabled(probe)) {
    return { ...base, state: "disabled", detail: probe.refusal ?? "the server has the admin API turned off." };
  }
  if (probe.refusal) return { ...base, state: "refused", detail: `${route} answered ${probe.status}: ${probe.refusal}` };
  if (probe.status === 404) {
    return { ...base, state: "not_served", detail: `${route} answered 404; the server is older than this route, or this port does not serve it.` };
  }
  if (probe.status >= 200 && probe.status < 300 && isObject(probe.data)) return { ...base, state: "ok", detail: okDetail };
  return { ...base, state: "error", detail: `${route} answered ${probe.status}: ${serverMessage(probe.data)}` };
}

/** Readiness answers 503 while the server is not ready, with the same body, so that still counts. */
function classifyReadiness(probe: RouteProbe): TierResult {
  if (probe.status === 503 && isObject(probe.data) && typeof probe.data.status === "string") {
    return { tier: "open", route: "/health/ready", state: "ok", http_status: 503, detail: "/health/ready answered; the server is not ready." };
  }
  return classify("open", "/health/ready", probe, "/health/ready answered.");
}

/**
 * A port opened with the deprecated --stats-port serves /health and /stats only. When
 * /health/ready is missing, /health still shows the server is up, though without a version.
 */
async function probeOpenTier(adapter: RemoteAdapter): Promise<{ result: TierResult; probe: RouteProbe }> {
  const ready = await adapter.probe("/health/ready");
  const result = classifyReadiness(ready);
  if (result.state !== "not_served") return { result, probe: ready };
  const live = await adapter.probe("/health");
  if (live.status !== 200) return { result, probe: ready };
  return {
    result: {
      tier: "open",
      route: "/health",
      state: "ok",
      http_status: 200,
      detail: "/health answered, but this port does not serve /health/ready; it is a --stats-port surface or an older server, and reports no version.",
    },
    probe: ready,
  };
}

interface LocalUse {
  last_resolve: string | null;
  recent: boolean;
}

function localUse(stateDir: string, now: Date): LocalUse {
  const last = lastResolveAt(expandHome(stateDir));
  const time = last ? Date.parse(last) : NaN;
  const recent = Number.isFinite(time) && now.getTime() - time <= RECENT_LOCAL_USE_DAYS * 86_400_000;
  return { last_resolve: last, recent };
}

export async function runRemoteDoctor(options: {
  isJson: boolean;
  context: Extract<ResolvedContext, { type: "remote" }>;
  adapter: RemoteAdapter;
  now?: Date;
}): Promise<void> {
  const { adapter, context } = options;
  // One tier at a time, so each answers for itself and a refusal does not hide the rest.
  const { result: open, probe: readyProbe } = await probeOpenTier(adapter);
  const statusProbe = await adapter.probe("/status");
  const configProbe = await adapter.probe("/admin/v1/config");

  const serverTier = classify("server_token", "/status", statusProbe, "/status answered.");
  const admin = classify("admin", "/admin/v1/config", configProbe, "/admin/v1/config answered.");

  const health = open.state === "ok" && open.route === "/health/ready" ? (readyProbe.data as Record<string, any>) : null;
  const server = serverTier.state === "ok" ? (statusProbe.data as ServerStatus) : null;
  const adminConfig = admin.state === "ok"
    ? (configProbe.data as { effective: Config; runtime: ConfigStatusResponse })
    : null;
  let capabilities: Capabilities | null = null;
  if (adminConfig) {
    const capsProbe = await adapter.probe("/admin/v1/capabilities");
    if (capsProbe.status === 200 && isObject(capsProbe.data)) capabilities = capsProbe.data as Capabilities;
  }
  const adminStatus = adminConfig?.runtime ?? null;

  // Each value comes from the lowest tier that serves it, so a token that only reaches /status
  // still gets the full comparison, and no token still gets the version.
  const version: unknown = server?.version ?? health?.version ?? adminStatus?.version;
  const versionDrift = version === undefined ? null : compareVersions(packageJson.version, version);
  const remoteSettings = server?.retrieval_settings ?? (adminConfig ? retrievalSettings(adminConfig.effective) : null);

  let settingsDrift: SettingDifference[] | null = null;
  let settingsNote: string | null = null;
  let use: LocalUse | null = null;
  if (!remoteSettings) {
    settingsNote = "settings comparison skipped: it needs /status or the admin API, and neither answered.";
  } else {
    try {
      const local = await getEffectiveConfig(resolveConfigPath());
      settingsDrift = diffRetrievalSettings(retrievalSettings(local.effective), remoteSettings);
      use = localUse(local.effective.state_dir, options.now ?? new Date());
    } catch (error) {
      settingsNote = `settings comparison skipped: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  // A difference matters when this machine also answers queries. Otherwise only the server's
  // settings shape a shortlist, and the local ones are information.
  const settingsSeverity = use?.recent ? "warning" : "info";

  const readiness = server?.readiness ?? (health ? { status: health.status, retrieval: health.retrieval ?? null } : null) ?? adminStatus?.readiness ?? null;
  const tiers = [open, serverTier, admin];
  // The open tier and the server-token tier are what any client of this server needs. The admin
  // tier is optional: an agent's context holds the server token and is refused there. A server
  // older than the token tiers refuses the admin token on /status, so a working admin tier
  // covers for that refusal.
  const failedTiers: TierName[] = [];
  if (open.state !== "ok") failedTiers.push("open");
  if ((serverTier.state === "refused" || serverTier.state === "error") && admin.state !== "ok") failedTiers.push("server_token");
  const report = {
    target: context.name || context.server,
    server: context.server,
    tiers,
    /** Tiers whose failure makes doctor exit with status 1. Empty when it exits 0. */
    failed_tiers: failedTiers,
    version: typeof version === "string" ? version : null,
    version_drift: versionDrift,
    settings_drift: settingsDrift,
    settings_severity: settingsDrift && settingsDrift.length > 0 ? settingsSeverity : null,
    settings_note: settingsNote,
    local_use: use,
    deployment_runtime: server?.deployment.runtime ?? health?.runtime ?? adminStatus?.deployment_runtime ?? null,
    image_variant: server?.deployment.image_variant ?? health?.image_variant ?? adminStatus?.image_variant ?? null,
    readiness,
    active_revision: server?.active_revision ?? adminStatus?.active_revision ?? null,
    // Admin API only.
    runtime: adminStatus?.runtime ?? null,
    capabilities,
    restart_required_keys: adminStatus?.restart_required_keys ?? null,
    last_reload_error: adminStatus?.last_reload_error ?? null,
  };

  emitSuccess({ isJson: options.isJson, target: context }, report, () => {
    renderContextBanner(context);
    console.log(`server: ${report.server}`);
    for (const tier of tiers) {
      const state = tier.state === "ok" ? green("ok") : tier.state === "disabled" ? STATE_LABEL.disabled : red(STATE_LABEL[tier.state]);
      console.log(`${TIER_LABEL[tier.tier]}: ${state} - ${tier.detail}`);
    }
    if (versionDrift) {
      console.log(`version: ${versionDrift.remote} (this client: ${versionDrift.local})`);
      if (isWarnableDrift(versionDrift)) {
        console.log(
          versionDrift.direction === "server_older"
            ? "warning: the server is older than this client by a minor version or more; " +
                "fixes released in between do not apply to routing until the server is upgraded."
            : "warning: the server is newer than this client by a minor version or more; " +
                "upgrade this client so its pins and local routing match the server.",
        );
      }
    } else {
      console.log("version: unknown (no tier reported one)");
    }
    for (const diff of settingsDrift ?? []) {
      console.log(`${settingsSeverity}: ${diff.key} differs: client ${JSON.stringify(diff.local)}, server ${JSON.stringify(diff.remote)}`);
    }
    if (settingsDrift && settingsDrift.length > 0 && settingsSeverity === "info") {
      console.log(
        `info: this machine has not answered a query in the last ${RECENT_LOCAL_USE_DAYS} days, ` +
          "so only the server's settings shape a shortlist.",
      );
    }
    if (settingsNote) console.log(settingsNote);
    if (report.deployment_runtime) console.log(`deployment runtime: ${report.deployment_runtime}`);
    if (report.deployment_runtime) console.log(`image variant: ${report.image_variant ?? "none"}`);
    if (readiness) console.log(`readiness: ${readiness.status} (retrieval: ${readiness.retrieval ?? "none yet"})`);
    if (report.active_revision) console.log(`active revision: ${report.active_revision}`);
    if (adminStatus) console.log(`runtime: ${adminStatus.runtime}`);
    if (capabilities) {
      console.log(`persistence: ${capabilities.persistence}`);
      console.log(`config read: ${capabilities.config_read}`);
      console.log(`config write: ${capabilities.config_write}`);
    }
    if (adminStatus?.last_reload_error) console.log(`last reload error: ${adminStatus.last_reload_error}`);
    if (adminStatus && adminStatus.restart_required_keys.length > 0) {
      console.log(`restart required for: ${adminStatus.restart_required_keys.join(", ")}`);
    }
  });

  if (failedTiers.length > 0) process.exitCode = 1;
}
