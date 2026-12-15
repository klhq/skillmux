import { createClients } from "./clients";
import { expandHome, loadConfig, resolveConfigPath } from "./config";
import { CliError } from "./output";
import {
  computeHash,
  getDottedKey,
  getEffectiveConfig,
  getLocalConfigStatus,
  getNestedValue,
  MACHINE_LOCAL_KEYS,
  machineLocalKeyError,
  parseDottedValue,
  RELOADABLE_KEYS,
  RESTART_REQUIRED_KEYS,
  setDottedKey,
  validateDottedKey,
  type ConfigStatusResponse,
  type SetConfigResult,
} from "./config-service";
import type { ResolvedContext } from "./context";
import { PACK_CONTENT_TYPE } from "./vault-pack";
import type { ScanFinding } from "./scan";
import type { ServerStatus } from "./server-status";
import type { Clients, Config } from "./types";
import { getStatsWithSavings } from "./context-savings";
import { parseSince, type StatsResponse } from "./stats";
import { countPrunable, openAudit, pruneAuditBefore, type PruneResult } from "./db";
import { buildPromotedCases, evalVault, queryPromotableFetches, type EvalCase, type EvalReport } from "./eval";

export interface Capabilities {
  config_read: boolean;
  config_write: boolean;
  persistence: "writable" | "externally_managed";
  reloadable_keys: string[];
  restart_required_keys: string[];
}

export interface ContextAdapterOptions {
  configPath?: string;
  allowInsecure?: boolean;
  clients?: Clients;
}

export interface AuditPruneOptions {
  older_than?: string;
  dry_run?: boolean;
  confirm?: boolean;
}

export interface AuditPruneResult extends PruneResult {
  dry_run: boolean;
  cutoff: string | null;
}

/**
 * Context adapter: `local` = this CLI process has the Skillmux runtime (vault, index,
 * audit db, embeddings/reranker clients) in-process; `remote` = thin network client to an external process.
 */
export interface ContextAdapter {
  getCapabilities(): Promise<Capabilities>;
  /**
   * `effective` is the configuration in use. A server also sends `desired`, its config file,
   * which `sources` describes and which can be ahead of `effective` until a reload or restart.
   */
  getConfigShow(): Promise<{
    effective: Config;
    desired?: Config | null;
    /** Why a server could not read its config file. `desired` is null then. */
    desired_error?: string | null;
    sources: Record<string, string>;
    active_revision: string;
  }>;
  getConfigGet(key: string): Promise<unknown>;
  configValidate(): Promise<{ valid: boolean; readiness: unknown }>;
  configDiff(): Promise<{ diff: Record<string, { prior: unknown; resulting: unknown }> }>;
  configSet(key: string, rawValStr: string, opts?: { dryRun?: boolean }): Promise<SetConfigResult>;
  configStatus(): Promise<ConfigStatusResponse>;
  /**
   * Status and effective config from one read, so a reload between two requests cannot mix
   * revisions. `server` is absent from a local context and from a server older than /status.
   */
  configSnapshot(): Promise<{ status: ConfigStatusResponse; effective: Config; server?: ServerStatus }>;
  getStats(since: string): Promise<StatsResponse>;
  auditPrune(opts?: AuditPruneOptions): Promise<AuditPruneResult>;
  auditCount(older_than?: string): Promise<AuditPruneResult>;
  /** Runs the given cases, or the bundled ones when omitted. */
  evalRun(cases?: EvalCase[]): Promise<EvalReport>;
  evalPromote(since: string): Promise<EvalCase[]>;
  /** Uploads a packed vault to a server. Only a remote context can do this. */
  vaultPush(body: Uint8Array, opts?: { dryRun?: boolean }): Promise<VaultPushResponse>;
}

export interface VaultPushResponse {
  status: "replaced" | "dry-run";
  content_sha256: string;
  skills: string[];
  files: number;
  bytes: number;
  findings: ScanFinding[];
}

export interface RouteProbe {
  status: number;
  headers: Headers;
  data: any;
  /** Set for a 401 or 403: the server's message and what to fix. */
  refusal: string | null;
}

export function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "0.0.0.0" ||
    hostname.startsWith("127.")
  );
}

export class LocalAdapter implements ContextAdapter {
  private configPath: string;
  private clients?: Clients;

  constructor(opts?: ContextAdapterOptions) {
    this.configPath = resolveConfigPath(opts?.configPath);
    this.clients = opts?.clients;
  }

  async getCapabilities(): Promise<Capabilities> {
    const isExternallyManaged = process.env.SKILLMUX_CONFIG_READONLY === "true";
    return {
      config_read: true,
      config_write: !isExternallyManaged,
      persistence: isExternallyManaged ? "externally_managed" : "writable",
      reloadable_keys: RELOADABLE_KEYS,
      restart_required_keys: RESTART_REQUIRED_KEYS,
    };
  }

  async getConfigShow(): Promise<{ effective: Config; sources: Record<string, string>; active_revision: string }> {
    const { effective, sources } = await getEffectiveConfig(this.configPath);
    return {
      effective,
      sources,
      active_revision: computeHash(effective),
    };
  }

  async getConfigGet(key: string): Promise<unknown> {
    return getDottedKey(key, this.configPath);
  }

  async configValidate(): Promise<{ valid: boolean; readiness: unknown }> {
    const { effective } = await getEffectiveConfig(this.configPath);
    return { valid: !!effective, readiness: { status: "ready", retrieval: "hybrid" } };
  }

  async configDiff(): Promise<{ diff: Record<string, { prior: unknown; resulting: unknown }> }> {
    const { effective, sources } = await getEffectiveConfig(this.configPath);
    const diff: Record<string, { prior: unknown; resulting: unknown }> = {};
    for (const [k, src] of Object.entries(sources)) {
      if (src !== "default") {
        diff[k] = { prior: "default", resulting: getNestedValue(effective as any, k) };
      }
    }
    return { diff };
  }

  async configSet(key: string, rawValStr: string, opts?: { dryRun?: boolean }): Promise<SetConfigResult> {
    const caps = await this.getCapabilities();
    if (caps.persistence === "externally_managed") {
      throw new CliError("Configuration is externally managed and cannot be modified", 4);
    }
    validateDottedKey(key);
    return setDottedKey(key, rawValStr, {
      configPath: this.configPath,
      dryRun: opts?.dryRun,
      contextName: "local",
    });
  }

  async configStatus(): Promise<ConfigStatusResponse> {
    return getLocalConfigStatus(this.configPath);
  }

  async configSnapshot(): Promise<{ status: ConfigStatusResponse; effective: Config }> {
    const [status, show] = await Promise.all([this.configStatus(), this.getConfigShow()]);
    return { status, effective: show.effective };
  }

  async getStats(since: string): Promise<StatsResponse> {
    const config = await loadConfig(this.configPath);
    const stateDir = expandHome(config.state_dir);
    const db = openAudit(stateDir);
    try {
      return await getStatsWithSavings(config, db, since);
    } finally {
      db.close();
    }
  }

  async auditPrune(opts?: AuditPruneOptions): Promise<AuditPruneResult> {
    const config = await loadConfig(this.configPath);
    const stateDir = expandHome(config.state_dir);
    const olderThan = opts?.older_than;
    const dryRun = opts?.dry_run ?? false;

    let cutoff: Date;
    if (olderThan) {
      cutoff = parseSince(olderThan);
    } else {
      const retentionDays = config.audit?.retention_days ?? 90;
      if (retentionDays <= 0) {
        return {
          audit_deleted: 0,
          fetch_deleted: 0,
          file_fetch_deleted: 0,
          admin_audit_deleted: 0,
          dry_run: dryRun,
          cutoff: null,
        };
      }
      cutoff = new Date(Date.now() - retentionDays * 86_400_000);
    }
    const cutoffIso = cutoff.toISOString();

    const db = openAudit(stateDir);
    try {
      if (dryRun) {
        const counts = countPrunable(db, cutoffIso);
        return { ...counts, dry_run: true, cutoff: cutoffIso };
      }
      const counts = pruneAuditBefore(db, cutoffIso);
      return { ...counts, dry_run: false, cutoff: cutoffIso };
    } finally {
      db.close();
    }
  }

  async auditCount(older_than?: string): Promise<AuditPruneResult> {
    return this.auditPrune({ older_than, dry_run: true });
  }

  async vaultPush(): Promise<VaultPushResponse> {
    throw new CliError(
      "vault push uploads to a server. Pass --context <name> or --server <url>.",
      2,
      "USAGE_ERROR",
    );
  }

  async evalRun(cases?: EvalCase[]): Promise<EvalReport> {
    return evalVault(cases);
  }

  async evalPromote(since: string): Promise<EvalCase[]> {
    const sinceDate = parseSince(since);
    const sinceIso = sinceDate.toISOString();
    const config = await loadConfig(this.configPath);
    const stateDir = expandHome(config.state_dir);
    const db = openAudit(stateDir);
    try {
      return buildPromotedCases(queryPromotableFetches(db, sinceIso));
    } finally {
      db.close();
    }
  }
}

export class RemoteAdapter implements ContextAdapter {
  private serverUrl: string;
  private tokenEnv?: string;
  private allowInsecure: boolean;

  constructor(target: { server: string; token_env?: string }, opts?: ContextAdapterOptions) {
    this.serverUrl = target.server.replace(/\/$/, "");
    this.tokenEnv = target.token_env;
    this.allowInsecure = opts?.allowInsecure ?? false;

    this.validateSecurity();
  }

  private validateSecurity(): void {
    try {
      const url = new URL(this.serverUrl);
      if (url.protocol === "http:" && !isLoopbackHost(url.hostname) && !this.allowInsecure) {
        throw new Error(
          `Plaintext HTTP admin targets are not allowed for non-loopback server "${this.serverUrl}". Pass --allow-insecure, or set allow_insecure = true on the context in contexts.toml, to bypass.`
        );
      }
    } catch (err: any) {
      if (err.message.includes("Plaintext HTTP")) throw err;
      throw new Error(`Invalid server URL "${this.serverUrl}"`);
    }
  }

  /** The variable the context reads its token from. The admin token passes every route. */
  private tokenVariable(): string {
    return this.tokenEnv || "SKILLMUX_ADMIN_TOKEN";
  }

  /**
   * The server decides what each route needs, so a request goes out with the configured
   * token or with none. Open routes answer either way, and a refusal says which token
   * was missing.
   */
  private getAuthHeader(): Record<string, string> {
    const token = process.env[this.tokenVariable()];
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  private refusalHint(path: string, status: number, message: unknown): string {
    const envVar = this.tokenVariable();
    if (status === 403) {
      // 403 also answers a disallowed Origin, so name the admin switch only when that is the cause.
      return message === "Admin endpoints disabled"
        ? " The server has the admin API turned off; set server.admin.enabled or SKILLMUX_HTTP_ADMIN_ENABLED=true there."
        : "";
    }
    if (process.env[envVar]) return ` The token in ${envVar} was not accepted for this route.`;
    // Statistics and status take the lower-privilege server token, so do not push the admin one.
    const needs = path.startsWith("/admin/v1/") ? "the server's admin token" : "the server token or the admin token";
    return ` No token was sent because ${envVar} is empty; set it to ${needs}.`;
  }

  private async fetchJson(path: string, options: RequestInit = {}): Promise<{ status: number; headers: Headers; data: any }> {
    const result = await this.probe(path, options);
    if (result.refusal) {
      throw new CliError(`Remote server rejected the request (${result.status}): ${result.refusal}`, 3);
    }
    return result;
  }

  /**
   * Requests a route and reports a 401 or 403 instead of throwing, so `doctor` can check
   * each tier on its own. `refusal` carries the server's message and what to fix. Only a
   * server that cannot be reached throws.
   */
  async probe(path: string, options: RequestInit = {}): Promise<RouteProbe> {
    const url = `${this.serverUrl}${path}`;
    const headers = new Headers(options.headers);
    for (const [k, v] of Object.entries(this.getAuthHeader())) {
      headers.set(k, v);
    }

    let res: Response;
    let text: string;
    try {
      res = await fetch(url, { ...options, headers });
      text = await res.text();
    } catch (err: any) {
      throw new CliError(`Failed to reach remote server "${this.serverUrl}": ${err.message}`, 3);
    }
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      // text
    }
    let refusal: string | null = null;
    if (res.status === 401 || res.status === 403) {
      const message = typeof data === "object" && data ? data.message || data.error || data : data;
      refusal = `${String(message).replace(/\.$/, "")}.${this.refusalHint(path, res.status, message)}`;
    }
    return { status: res.status, headers: res.headers, data, refusal };
  }

  async getCapabilities(): Promise<Capabilities> {
    const { status, data } = await this.fetchJson("/admin/v1/capabilities");
    if (status !== 200) {
      throw new Error(`Remote capability discovery failed (${status}): ${typeof data === "object" ? data.message || data.error : data}`);
    }
    return data as Capabilities;
  }

  async getConfigShow(): Promise<{
    effective: Config;
    desired?: Config | null;
    desired_error?: string | null;
    sources: Record<string, string>;
    active_revision: string;
  }> {
    const { status, data } = await this.fetchJson("/admin/v1/config");
    if (status !== 200) {
      throw new Error(`Remote config fetch failed (${status}): ${typeof data === "object" ? data.message || data.error : data}`);
    }
    return data;
  }

  async getConfigGet(key: string): Promise<unknown> {
    validateDottedKey(key);
    const { effective } = await this.getConfigShow();
    return getNestedValue(effective as any, key);
  }

  async configValidate(): Promise<{ valid: boolean; readiness: unknown }> {
    const show = await this.getConfigShow();
    return { valid: true, readiness: show.effective };
  }

  async configDiff(): Promise<{ diff: Record<string, { prior: unknown; resulting: unknown }> }> {
    // sources describe the config file, so read the values from the file's config too.
    const { effective, desired, sources } = await this.getConfigShow();
    const diff: Record<string, { prior: unknown; resulting: unknown }> = {};
    for (const [k, src] of Object.entries(sources)) {
      if (src !== "default") {
        diff[k] = { prior: "default", resulting: getNestedValue((desired ?? effective) as any, k) };
      }
    }
    return { diff };
  }

  async configSet(key: string, rawValStr: string, opts?: { dryRun?: boolean }): Promise<SetConfigResult> {
    validateDottedKey(key);
    if (MACHINE_LOCAL_KEYS.has(key)) throw machineLocalKeyError(key);
    // Parse here too, so a dry run shows the value the server would store and rejects a bad one.
    const parsedVal = parseDottedValue(key, rawValStr);
    const caps = await this.getCapabilities();
    if (!caps.config_write || caps.persistence === "externally_managed") {
      throw new CliError("Remote server configuration is externally managed or read-only", 4);
    }

    const { status: showStatus, headers: showHeaders, data: showData } = await this.fetchJson("/admin/v1/config");
    if (showStatus !== 200) {
      throw new Error(`Remote config fetch failed (${showStatus})`);
    }

    const etag = showHeaders.get("etag") || `"${showData.active_revision}"`;

    if (opts?.dryRun) {
      // A PATCH edits the config file, so the prior value is the file's. An older server
      // sends no desired config, and there effective was the file's anyway.
      const priorVal = getNestedValue(showData.desired ?? showData.effective, key);
      return {
        ok: true,
        key,
        prior_val: priorVal,
        resulting_val: parsedVal,
        target: "remote",
        prior_revision: showData.active_revision,
        resulting_revision: showData.active_revision,
        persistence: "not_persisted",
        application: "activated",
        readiness: { status: "ready", retrieval: "hybrid" },
        restart_required_keys: [],
      };
    }

    const { status, data } = await this.fetchJson("/admin/v1/config", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "If-Match": etag,
      },
      body: JSON.stringify({ changes: { [key]: rawValStr } }),
    });

    if (status === 409) {
      if (data?.error === "CONFIG_REVISION_CONFLICT") {
        throw new CliError(`Revision conflict: ${data.message || "Remote configuration was modified concurrently"}`, 4);
      }
      if (data?.error === "CONFIG_EXTERNALLY_MANAGED") {
        throw new CliError("Configuration is externally managed on the remote server", 4);
      }
    }

    if (status !== 200) {
      throw new Error(`Remote config set failed (${status}): ${data?.message || data?.error || data}`);
    }

    return data;
  }

  async configStatus(): Promise<ConfigStatusResponse> {
    const { status, data } = await this.fetchJson("/admin/v1/config");
    if (status !== 200) {
      throw new Error(`Remote status fetch failed (${status}): ${data?.message || data}`);
    }
    return data.runtime;
  }

  async configSnapshot(): Promise<{ status: ConfigStatusResponse; effective: Config; server?: ServerStatus }> {
    const { status, data } = await this.fetchJson("/admin/v1/config");
    if (status !== 200) {
      throw new Error(`Remote status fetch failed (${status}): ${data?.message || data}`);
    }
    return { status: data.runtime, effective: data.effective, server: data.status };
  }

  async getStats(since: string): Promise<StatsResponse> {
    const searchParams = new URLSearchParams({ since });
    const { status, data } = await this.fetchJson(`/stats?${searchParams.toString()}`);
    if (status !== 200) {
      throw new Error(`Remote stats fetch failed (${status}): ${typeof data === "object" ? data?.message || data?.error || JSON.stringify(data) : data}`);
    }
    return data as StatsResponse;
  }

  async vaultPush(body: Uint8Array, opts?: { dryRun?: boolean }): Promise<VaultPushResponse> {
    const { status, data } = await this.fetchJson(`/admin/v1/vault${opts?.dryRun ? "?dry_run=1" : ""}`, {
      method: "POST",
      headers: { "Content-Type": PACK_CONTENT_TYPE },
      body: body as BodyInit,
    });
    if (status === 200) return data as VaultPushResponse;
    const code = typeof data === "object" && data && typeof data.error === "string" ? data.error : "COMMAND_FAILED";
    const reason = typeof data === "object" && data ? data.message || data.error || JSON.stringify(data) : String(data);
    const findings: ScanFinding[] = typeof data === "object" && data && Array.isArray(data.findings) ? data.findings : [];
    const lines = findings.map(
      (f) => `  [${f.severity}] ${f.skill_id}/${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`,
    );
    const exitCode = status === 409 ? 4 : status >= 500 ? 1 : 2;
    throw new CliError(
      [`Server refused the vault (${status} ${code}): ${reason}`, ...lines].join("\n"),
      exitCode,
      code,
      findings.length > 0 ? { findings } : undefined,
    );
  }

  async auditPrune(opts?: AuditPruneOptions): Promise<AuditPruneResult> {
    const { status, data } = await this.fetchJson("/admin/v1/audit/prune", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(opts?.older_than ? { older_than: opts.older_than } : {}),
        ...(opts?.dry_run !== undefined ? { dry_run: opts.dry_run } : {}),
        ...(opts?.confirm !== undefined ? { confirm: opts.confirm } : {}),
      }),
    });
    if (status !== 200) {
      const message = typeof data === "object" ? data?.message || data?.error || JSON.stringify(data) : data;
      throw new Error(`Remote audit prune failed (${status}): ${message}`);
    }
    return data as AuditPruneResult;
  }

  async auditCount(older_than?: string): Promise<AuditPruneResult> {
    return this.auditPrune({ older_than, dry_run: true });
  }

  async evalRun(cases?: EvalCase[]): Promise<EvalReport> {
    const { status, data } = await this.fetchJson("/admin/v1/eval", {
      method: "POST",
      ...(cases ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cases }) } : {}),
    });
    if (status !== 200) {
      const message = typeof data === "object" ? data?.message || data?.error || JSON.stringify(data) : data;
      throw new Error(`Remote eval failed (${status}): ${message}`);
    }
    // A server without by_split also ignores the request body, so it ran its bundled cases.
    if (cases && !(data as EvalReport).by_split) {
      throw new Error("the server predates eval --cases and ran its bundled cases instead; upgrade the server");
    }
    return data as EvalReport;
  }

  async evalPromote(since: string): Promise<EvalCase[]> {
    const { status, data } = await this.fetchJson("/admin/v1/eval/promote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ since }),
    });
    if (status !== 200) {
      const message = typeof data === "object" ? data?.message || data?.error || JSON.stringify(data) : data;
      throw new Error(`Remote eval promote failed (${status}): ${message}`);
    }
    return data.candidates as EvalCase[];
  }
}

export function createContextAdapter(context: ResolvedContext, opts?: ContextAdapterOptions): ContextAdapter {
  if (context.type === "local") {
    return new LocalAdapter(opts);
  } else {
    return new RemoteAdapter({ server: context.server, token_env: context.token_env }, opts);
  }
}
