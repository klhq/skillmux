import { existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { agentReadDirs, planAgentSurfaces, retiredSurfaces, writtenSurfaces } from "./init-agents";
import { preferredRemote, reachableFromRoots } from "./project-remotes";
import { join, relative } from "node:path";
import { createClients, RemoteInferenceError } from "./clients";
import { embeddingDimension, expandHome, isLoopbackBindHost } from "./config";
import { describeDeployment, type DeploymentIdentity } from "./deployment";
import { inspectPinIgnore } from "./git-exclude";
import { hasEmbeddingPreset } from "./embedding-format";
import {
  everyProjectPathMissing,
  loadManifest,
  NO_PROJECT_PATHS_MESSAGE,
  NO_PROJECT_ROOTS_MESSAGE,
  remotesWithoutRoots,
  summarizeProjectPaths,
  resolveManifestPath,
  resolveSyncSurfaces,
  validateManifest,
  type LoadedManifest,
} from "./manifest";
import { planSyncDrift, readSkillmuxMarker, resolveProjectPinDir } from "./sync";
import type { Config } from "./types";
import { findShadowedSkills } from "./vault";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  failure_kind?: "configuration" | "availability" | "protocol" | "unexpected";
}

export interface DoctorReport {
  mode: Config["inference"]["mode"];
  capability: "hybrid" | "lexical-only" | "unavailable";
  retrieval_capability: "lexical" | "hybrid" | "reranked";
  version: DeploymentIdentity["version"];
  runtime: DeploymentIdentity["runtime"];
  image_variant: DeploymentIdentity["image_variant"];
  vault_path: DeploymentIdentity["vault_path"];
  state_dir: DeploymentIdentity["state_dir"];
  inference_mode: DeploymentIdentity["inference_mode"];
  local_embedding_bundle: DeploymentIdentity["local_embedding_bundle"];
  remote_embedding_configured: DeploymentIdentity["remote_embedding_configured"];
  remote_reranker_configured: DeploymentIdentity["remote_reranker_configured"];
  checks: DoctorCheck[];
}

export { describeDeployment };

/** Whether vault_path is the checkout of the remote vault_url names. Not a network check: sync reports fetch failures. */
export function checkVaultUrl(vaultPath: string, vaultUrl: string): DoctorCheck {
  if (!existsSync(join(vaultPath, ".git"))) {
    return { name: "vault_url", ok: false, detail: `${vaultPath} is not a git checkout yet; run skillmux sync to clone ${vaultUrl}` };
  }
  const origin = Bun.spawnSync(["git", "-C", vaultPath, "remote", "get-url", "origin"], { stdout: "pipe", stderr: "pipe" });
  const actual = origin.exitCode === 0 ? origin.stdout.toString().trim() : "(no origin)";
  if (actual !== vaultUrl) {
    return { name: "vault_url", ok: false, detail: `${vaultPath} has origin ${actual}, but vault_url is ${vaultUrl}` };
  }
  return { name: "vault_url", ok: true, detail: vaultUrl };
}

/**
 * An unknown model silently gets plain input (and mean pooling locally), which
 * still returns vectors but can rank badly. Advisory only: the defaults may be right.
 */
export function embeddingFormatCheck(config: Config): DoctorCheck {
  const embedding = config.inference.embedding;
  const name = "embedding_format";
  if (hasEmbeddingPreset(embedding.model)) return { name, ok: true, detail: `preset for ${embedding.model}` };

  const settings: Record<string, unknown> = {
    query_prefix: embedding.query_prefix,
    document_prefix: embedding.document_prefix,
  };
  if (config.inference.mode === "local") settings.pooling = config.inference.embedding.pooling;
  const defaulted = Object.keys(settings).filter((key) => settings[key] === undefined);
  if (defaulted.length === 0) return { name, ok: true, detail: `explicit settings for ${embedding.model}` };

  const keys = defaulted.map((key) => `inference.embedding.${key}`);
  const list = keys.length === 1 ? keys[0] : `${keys.slice(0, -1).join(", ")} and ${keys.at(-1)}`;
  const defaults = config.inference.mode === "local" ? "mean pooling and plain input" : "plain input";
  return {
    name,
    ok: true,
    detail: `no preset for ${embedding.model}; using ${defaults}. Set ${list} if the model needs other values`,
  };
}

export async function diagnose(
  config: Config,
  environment: Record<string, string | undefined> = process.env,
  sources: Record<string, "default" | "toml" | "environment" | "admin"> = {},
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const envOverrides = config.config?.environment_overrides !== false;
  checks.push({
    name: "config_authority",
    ok: true,
    detail: envOverrides
      ? "environment overrides enabled"
      : "TOML authoritative (environment overrides disabled)",
  });
  for (const [key, source] of Object.entries(sources)) {
    checks.push({ name: `config_source:${key}`, ok: true, detail: source });
  }
  checks.push({ name: "vault", ok: existsSync(expandHome(config.vault_path)), detail: expandHome(config.vault_path) });
  if (config.vault_url !== undefined) checks.push(checkVaultUrl(expandHome(config.vault_path), config.vault_url));

  // SMX-91: `serve --transport http` itself refuses to start over this combination
  // (assertSafeBindPosture in server.ts) unless SKILLMUX_ALLOW_INSECURE_BIND is set —
  // surface it here too so it's visible without having to start the HTTP server first.
  // An operator who has already set that env var has made an informed choice, so
  // doctor treats it the same way the server does (ok, not a standing failure) —
  // it doesn't re-litigate a decision the server itself already accepted.
  if (config.server) {
    const hostname = config.server.hostname ?? "127.0.0.1";
    const insecureBindAcknowledged = environment.SKILLMUX_ALLOW_INSECURE_BIND === "true";
    const bindIsSafe = isLoopbackBindHost(hostname) || config.server.auth_enabled || insecureBindAcknowledged;
    checks.push({
      name: "server_bind_posture",
      ok: bindIsSafe,
      detail: !bindIsSafe
        ? `${hostname} is reachable beyond this machine with auth_enabled=false — ` +
          "MCP tools and /stats would be open to anyone who can reach this port; " +
          "set server.auth_enabled=true, bind a loopback hostname, or set SKILLMUX_ALLOW_INSECURE_BIND=true"
        : insecureBindAcknowledged && !isLoopbackBindHost(hostname) && !config.server.auth_enabled
          ? `${hostname}, auth_enabled=false, acknowledged via SKILLMUX_ALLOW_INSECURE_BIND`
          : `${hostname}, auth_enabled=${config.server.auth_enabled}`,
      failure_kind: bindIsSafe ? undefined : "configuration",
    });
  }

  for (const localPath of config.local_vault_paths) {
    const expanded = expandHome(localPath);
    checks.push({ name: `local_vault:${localPath}`, ok: existsSync(expanded), detail: expanded });

    const strayManifest = resolveManifestPath(expanded);
    if (strayManifest) {
      checks.push({
        name: `local_vault_manifest:${localPath}`,
        ok: false,
        detail: `stray manifest at ${strayManifest} — skillmux.toml only ever lives in vault_path, never in local_vault_paths`,
      });
    }

    const marker = readSkillmuxMarker(expanded);
    const currentVaultPath = expandHome(config.vault_path);
    if (!marker || marker.role !== "local_vault") {
      checks.push({
        name: `local_vault_marker:${localPath}`,
        ok: false,
        detail: `no marker — run: skillmux local-vault init "${expanded}"`,
      });
    } else if (marker.vault_path !== currentVaultPath) {
      checks.push({
        name: `local_vault_marker:${localPath}`,
        ok: false,
        detail: `marker recorded vault_path ${marker.vault_path}, currently configured vault_path is ${currentVaultPath} — drift, re-run skillmux local-vault init`,
      });
    } else {
      checks.push({ name: `local_vault_marker:${localPath}`, ok: true, detail: expanded });
    }
  }

  for (const shadow of findShadowedSkills(expandHome(config.vault_path), config.local_vault_paths.map(expandHome))) {
    checks.push({
      name: `shadowed:${shadow.skill_id}`,
      ok: true,
      detail: `served from ${shadow.winner}; shadows ${shadow.shadowed.join(", ")}`,
    });
  }

  const deployment = describeDeployment(config, environment);
  const vaultPath = expandHome(config.vault_path);
  const manifestPath = resolveManifestPath(vaultPath);
  if (!manifestPath) {
    checks.push({ name: "manifest", ok: true, detail: "not yet initialized" });
  } else {
    try {
      const manifest = loadManifest(await Bun.file(manifestPath).text(), {
        home: environment.HOME,
        projectRoots: config.project_roots ?? [],
      });
      const localVaultPaths = config.local_vault_paths.map(expandHome);
      validateManifest(manifest, vaultPath, localVaultPaths, { home: environment.HOME });
      checks.push({ name: "manifest", ok: true, detail: manifestPath });

      // Agent directories are a local delivery concern: they say which directories on
      // this machine get symlinks. A container serving the MCP surface reads the vault and
      // returns skills; it syncs nothing and owns no agent directory, so planning one there
      // would report drift nobody in that deployment can or should act on.
      if (deployment.runtime === "host") {
        checks.push(...syncDriftChecks(vaultPath, manifest, config.agents, localVaultPaths, environment));
        checks.push(...surfaceHygieneChecks(vaultPath, config.agents, environment));
        // Only groups that reach this machine's agent directories count toward its warnings.
        const syncedGroups = resolveSyncSurfaces(manifest, config.agents, {
          home: environment.HOME,
          codexHome: environment.CODEX_HOME,
        }).flatMap((surface) => Object.keys(surface.projectGroups));
        const projectPaths = projectPathsCheck(manifest, syncedGroups);
        if (projectPaths) checks.push(projectPaths);
      }
    } catch (error) {
      checks.push({
        name: `manifest:${manifestPath}`,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  try {
    mkdirSync(expandHome(config.state_dir), { recursive: true });
    const probe = Bun.file(expandHome(`${config.state_dir}/.doctor`));
    await probe.write("");
    await probe.delete();
    checks.push({ name: "state", ok: true, detail: expandHome(config.state_dir) });
  } catch (error) {
    checks.push({ name: "state", ok: false, detail: String(error) });
  }

  if (config.inference.mode === "local") {
    try {
      mkdirSync(expandHome(config.inference.models_dir), { recursive: true });
      checks.push({ name: "models", ok: true, detail: expandHome(config.inference.models_dir) });
    } catch (error) {
      checks.push({ name: "models", ok: false, detail: String(error) });
    }
  }

  checks.push(embeddingFormatCheck(config));

  const inferenceFailure = (error: unknown): Pick<DoctorCheck, "detail" | "failure_kind"> =>
    error instanceof RemoteInferenceError
      ? { detail: error.message, failure_kind: error.kind }
      : { detail: "unexpected inference failure", failure_kind: "unexpected" };

  const lexicalOnlySlim = deployment.image_variant === "slim" && config.inference.mode === "local";
  if (lexicalOnlySlim) {
    checks.push({
      name: "retrieval",
      ok: true,
      detail: "lexical retrieval; Configure remote embeddings for hybrid retrieval",
    });
  } else {
    const clients = createClients(config);
    try {
      const vectors = await clients.embed(["skill router diagnostic"]);
      const actualDimension = vectors[0]?.length ?? 0;
      checks.push({
        name: "embedding",
        ok: actualDimension === embeddingDimension(config),
        detail: `dimension ${actualDimension}`,
      });
    } catch (error) {
      checks.push({ name: "embedding", ok: false, ...inferenceFailure(error) });
    }

    if (clients.rerank) {
      try {
        const scores = await clients.rerank("skill router diagnostic", [
          { skill_id: "doctor", text: "Routes a task to an appropriate skill." },
        ]);
        checks.push({ name: "reranker", ok: scores.length === 1 && Number.isFinite(scores[0]), detail: "one finite score" });
      } catch (error) {
        checks.push({ name: "reranker", ok: false, ...inferenceFailure(error) });
      }
    }
  }

  const inferenceReady = checks.some((check) => check.name === "embedding" && check.ok);
  const rerankerReady = checks.some((check) => check.name === "reranker" && check.ok);
  const coreReady = checks.some((check) => check.name === "vault" && check.ok)
    && checks.some((check) => check.name === "state" && check.ok);
  return {
    ...deployment,
    mode: config.inference.mode,
    capability: !coreReady ? "unavailable" : inferenceReady ? "hybrid" : "lexical-only",
    retrieval_capability: rerankerReady ? "reranked" : inferenceReady ? "hybrid" : "lexical",
    checks,
  };
}

/**
 * A valid manifest still says nothing about whether the target directories match it.
 * `skillmux core pin` and `skillmux agent add` now sync on their own, but a manifest
 * pulled in from another machine, a `--no-sync` pin, or a hand-edit can all still leave
 * the two out of step, and nothing else reports that (`outdated` covers a different axis:
 * skills whose upstream moved on).
 */
/**
 * What the per-directory drift check cannot see: a directory skillmux once wrote that no
 * configured agent is synced to any more, and a skill an agent would load twice. The first
 * goes stale without a word (an unsynced ~/.agents/skills keeps serving last season's skills
 * to every agent that reads it); the second costs context and lets the agent pick either copy.
 */
function surfaceHygieneChecks(
  vaultPath: string,
  agents: Config["agents"],
  environment: Record<string, string | undefined>,
): DoctorCheck[] {
  const options = { home: environment.HOME, codexHome: environment.CODEX_HOME };
  const planned = new Set(planAgentSurfaces(agents, options).surfaces.map((surface) => surface.path));
  const ours = (dir: string): boolean => {
    try {
      if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) return false;
      const marker = readSkillmuxMarker(dir);
      return marker?.role === "target" && marker.vault_path === vaultPath;
    } catch {
      return false;
    }
  };
  const checks: DoctorCheck[] = [];
  for (const { path } of retiredSurfaces(options)) {
    if (planned.has(path) || !ours(path)) continue;
    checks.push({
      name: `retired_dir:${path}`,
      ok: false,
      detail: `${path} holds skills an older skillmux synced, and no agent is synced there any more; run "skillmux sync" to empty it, or an agent that also reads the shared directory loads every skill twice`,
      failure_kind: "configuration",
    });
  }
  for (const { path } of writtenSurfaces(options)) {
    if (planned.has(path) || !ours(path)) continue;
    checks.push({
      name: `unsynced_dir:${path}`,
      ok: false,
      detail: `${path} is managed by skillmux, but no agent in config.toml is synced to it, so it no longer gets updates; add the agent that reads it ("skillmux agent add <agent> --yes") or delete the directory`,
      failure_kind: "configuration",
    });
  }
  for (const agent of agents) {
    const { dirs, dedupes } = agentReadDirs(agent, options);
    if (dedupes) continue;
    const seen = new Map<string, string[]>();
    for (const dir of dirs) {
      let names: string[];
      try {
        names = readdirSync(dir).filter((name) => !name.startsWith("."));
      } catch {
        continue;
      }
      for (const name of names) seen.set(name, [...(seen.get(name) ?? []), dir]);
    }
    const twice = [...seen].filter(([, where]) => where.length > 1);
    if (twice.length === 0) continue;
    checks.push({
      name: `duplicate_skills:${agent}`,
      ok: false,
      detail: `${agent} loads ${twice.length} skill(s) twice, from ${[...new Set(twice.flatMap(([, where]) => where))].join(" and ")}: ${twice.map(([name]) => name).join(", ")}`,
      failure_kind: "configuration",
    });
  }
  return checks;
}

function syncDriftChecks(
  vaultPath: string,
  manifest: LoadedManifest,
  agents: Config["agents"],
  localVaultPaths: string[],
  environment: Record<string, string | undefined>,
): DoctorCheck[] {
  if (agents.length === 0) {
    return [{
      name: "agents",
      ok: true,
      detail: 'none configured in config.toml, so sync has nothing to do (set agents = [...] if that is not intended)',
    }];
  }
  const surfaces = resolveSyncSurfaces(manifest, agents, {
    home: environment.HOME,
    codexHome: environment.CODEX_HOME,
  });
  const drift = planSyncDrift({
    vaultPath,
    targets: surfaces.map((surface) => ({
      name: surface.id,
      dir: surface.dir,
      projectGroups: surface.projectGroups,
    })),
    localVaultPaths,
    coreSkillIds: manifest.core.skills,
  });
  const checks: DoctorCheck[] = drift.unplannable.map((entry) => ({
    name: `sync_drift:${entry.targetDir}`,
    ok: false,
    detail: `cannot plan a sync for ${entry.targetDir} — ${entry.reason}`,
    failure_kind: "configuration" as const,
  }));
  checks.push({
    name: "sync_drift",
    ok: drift.drifted.length === 0,
    detail:
      drift.drifted.length === 0
        ? "agent directories match the manifest"
        : `${drift.drifted
            .map(
              (entry) =>
                `${entry.targetDir}${entry.groups ? ` [${entry.groups.map((group) => `project.${group}`).join(", ")}]` : ""} +${entry.added.length} -${entry.removed.length}${entry.updated.length > 0 ? ` ~${entry.updated.length}` : ""}`,
            )
            .join("; ")} — run: skillmux sync`,
    failure_kind: drift.drifted.length === 0 ? undefined : "configuration",
  });
  // Sync leaves an edited copy alone, so it would fall behind the vault without a word.
  for (const entry of drift.modified) {
    checks.push({
      name: `modified_pin:${entry.targetDir}`,
      ok: false,
      detail: `${entry.names.join(", ")} edited since skillmux copied it, so sync no longer updates it; move the change into the vault, then delete the copy and run: skillmux sync`,
      failure_kind: "configuration",
    });
  }
  checks.push(pinIgnoreCheck(surfaces));
  return checks;
}

/**
 * Reports how many of each project group's paths and remotes resolve on this host, naming the
 * ones that do not. A few missing is normal, since not every repo is cloned on every machine, so
 * only a manifest where none resolve fails: that is almost always a bug, and sync would otherwise
 * report success while doing nothing. Remotes in groups this machine syncs (`groups`, all when
 * absent) are named when there are no project roots to search, since they can never match here.
 * A listed path is pointed out when its checkout's own remote, which this machine's roots reach,
 * could replace it, because the remote keeps the group through a rename and on other machines.
 */
export function projectPathsCheck(manifest: LoadedManifest, groups?: Iterable<string>): DoctorCheck | undefined {
  const summaries = summarizeProjectPaths(manifest);
  if (summaries.length === 0) return undefined;
  const counts = summaries.map((s) => `${s.group} ${s.present}/${s.configured}`).join(", ");
  const missing = summaries.flatMap((s) => [
    ...s.missing_paths.map((path) => `${s.group}: path ${path}`),
    ...s.missing_remotes.map((remote) => `${s.group}: remote ${remote}`),
  ]);
  const listedRemotes = new Set(Object.values(manifest.locations).flatMap((group) => Object.keys(group.remotes)));
  const byRemote = [
    ...new Set(
      Object.values(manifest.locations).flatMap((group) =>
        group.paths.flatMap((path) => {
          // Only where following the advice keeps the group resolving on this machine.
          if (!existsSync(path) || !reachableFromRoots(path, manifest.projectRoots)) return [];
          const remote = preferredRemote(path);
          return remote && !listedRemotes.has(remote) ? [`${path} (${remote})`] : [];
        }),
      ),
    ),
  ];
  const withoutRoots = remotesWithoutRoots(manifest, groups);
  const detail = [
    counts,
    ...(missing.length > 0 ? [`not on this host: ${missing.join(", ")}`] : []),
    ...(byRemote.length > 0
      ? [`could be listed by remote, to survive a rename or another layout (skillmux project add-remote): ${byRemote.join(", ")}`]
      : []),
    ...(withoutRoots ? [NO_PROJECT_ROOTS_MESSAGE] : []),
  ].join("; ");
  if (everyProjectPathMissing(summaries)) {
    const message = withoutRoots ? NO_PROJECT_ROOTS_MESSAGE : NO_PROJECT_PATHS_MESSAGE;
    return { name: "project_paths", ok: false, detail: `${message} (${detail})`, failure_kind: "configuration" };
  }
  return { name: "project_paths", ok: true, detail: `resolved on this host: ${detail}` };
}

/**
 * A pin directory git does not ignore shows up as untracked in every pinned repo and is easy
 * to commit by accident. `sync` adds the ignore rule itself, so a failure here means the
 * directory was created before that, or by hand. Repos that track their own skills there,
 * and paths outside git, are not a problem.
 */
export function pinIgnoreCheck(surfaces: ReturnType<typeof resolveSyncSurfaces>): DoctorCheck {
  const unignored = new Set<string>();
  const seen = new Set<string>();
  for (const surface of surfaces) {
    for (const group of Object.values(surface.projectGroups)) {
      for (const path of group.paths) {
        let pinDir: string;
        try {
          pinDir = resolveProjectPinDir(surface.dir, path);
        } catch {
          continue;
        }
        if (seen.has(pinDir)) continue;
        seen.add(pinDir);
        if (existsSync(pinDir) && inspectPinIgnore(path, relative(path, pinDir)) === "unignored") {
          unignored.add(pinDir);
        }
      }
    }
  }
  return {
    name: "pin_dir_ignored",
    ok: unignored.size === 0,
    detail:
      unignored.size === 0
        ? "project pin directories are ignored by git"
        : `git does not ignore ${[...unignored].join(", ")} — run: skillmux sync`,
    failure_kind: unignored.size === 0 ? undefined : "configuration",
  };
}
