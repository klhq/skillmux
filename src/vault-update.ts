import { cpSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { expandHome } from "./config";
import { assertHostAllowed } from "./install";
import type { Config } from "./types";

export type VaultUpdateStatus = "cloned" | "updated" | "up-to-date" | "failed";

export interface VaultUpdateResult {
  status: VaultUpdateStatus;
  /** Set when the vault could not be brought current; sync carries on with whatever is on disk. */
  warning?: string;
  /** A checkout problem that should make sync fail after delivering existing skills. */
  error?: string;
}

export interface VaultUpdateParams {
  vaultPath: string;
  vaultUrl: string;
  /** `[egress] allowed_hosts`; when set, vaultUrl's host must be listed. */
  allowedHosts?: string[];
}

/**
 * Set on every git call made for a vault update. The post-merge hook that
 * `skillmux sync --install-hook` writes runs `skillmux sync`, and git hands it
 * this environment, so that nested sync can see it was started by a pull and
 * must not pull again.
 */
export const SYNC_ACTIVE_ENV = "SKILLMUX_SYNC_ACTIVE";

/** Git must never stop to ask a question: sync runs unattended from chezmoi and hooks. */
function gitEnv(): Record<string, string | undefined> {
  return {
    ...process.env,
    [SYNC_ACTIVE_ENV]: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes -o ConnectTimeout=10",
    // Abort an http transfer that stays under 1000 B/s for 30 s, so a stalled remote cannot hang sync.
    GIT_HTTP_LOW_SPEED_LIMIT: process.env.GIT_HTTP_LOW_SPEED_LIMIT ?? "1000",
    GIT_HTTP_LOW_SPEED_TIME: process.env.GIT_HTTP_LOW_SPEED_TIME ?? "30",
  };
}

async function runGit(args: string[], cwd?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: gitEnv() });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: exitCode === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}

/** Refuses a vault_url the config must not fetch, or a checkout that belongs to another remote. Touches no network. */
async function assertVaultTarget({ vaultPath, vaultUrl, allowedHosts }: VaultUpdateParams): Promise<void> {
  assertHostAllowed(vaultUrl, allowedHosts);
  if (!existsSync(join(vaultPath, ".git"))) return;
  const origin = await runGit(["remote", "get-url", "origin"], vaultPath);
  if (!origin.ok || origin.stdout !== vaultUrl) {
    throw new Error(
      `${vaultPath} has origin ${origin.ok ? origin.stdout : "(none)"}, but vault_url is ${vaultUrl}; refusing to update it`,
    );
  }
}

export async function updateVault(params: VaultUpdateParams): Promise<VaultUpdateResult> {
  const { vaultPath, vaultUrl } = params;
  await assertVaultTarget(params);
  if (existsSync(join(vaultPath, ".git"))) {
    const dirty = await runGit(["status", "--porcelain", "--untracked-files=no"], vaultPath);
    const fetch = await runGit(["fetch", "--quiet"], vaultPath);
    const counts = await runGit(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], vaultPath);
    const match = counts.ok ? /^(\d+)\s+(\d+)$/.exec(counts.stdout) : null;
    const distance = match ? `${match[1]} ahead, ${match[2]} behind ${fetch.ok ? "origin" : "last fetched upstream"}` : "upstream distance unknown";
    const quotedPath = `'${vaultPath.replaceAll("'", "'\\''")}'`;
    const fix = `Don't edit the vault. Inspect with git -C ${quotedPath} diff; if changes are disposable, use git -C ${quotedPath} checkout -- . or reset to origin.`;
    const branch = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], vaultPath);
    const checkout = branch.ok ? `branch ${branch.stdout}` : "detached HEAD";
    const checkoutFix = "Check out the default branch tracking origin, or re-clone the vault.";
    if (dirty.stdout !== "") {
      return { status: "failed", error: `${vaultPath} (${checkout}) has uncommitted changes:\n${dirty.stdout}\n${distance}. ${fix} ${checkoutFix}` };
    }
    if (match && Number(match[1]) > 0) {
      return { status: "failed", error: `${vaultPath} (${checkout}) cannot fast-forward: ${distance}. ${fix} ${checkoutFix}` };
    }
    if (!fetch.ok) return { status: "failed", warning: `git fetch failed in ${vaultPath}: ${fetch.stderr}` };
    const checkoutError = (detail: string): VaultUpdateResult => ({
      status: "failed",
      error: `${vaultPath} (${checkout}) cannot update: ${detail}. ${distance}. ${checkoutFix}`,
    });
    if (!dirty.ok) return checkoutError(`git status failed: ${dirty.stderr}`);
    if (!match) return checkoutError(`cannot determine upstream: ${counts.stderr || "invalid ahead/behind counts"}`);
    const before = await runGit(["rev-parse", "HEAD"], vaultPath);
    if (!before.ok) return checkoutError(`cannot read HEAD: ${before.stderr}`);
    const merge = await runGit(["merge", "--ff-only", "--quiet", "@{upstream}"], vaultPath);
    if (!merge.ok) return checkoutError(`fast-forward failed: ${merge.stderr}`);
    const after = await runGit(["rev-parse", "HEAD"], vaultPath);
    if (!after.ok) return checkoutError(`cannot read HEAD: ${after.stderr}`);
    return { status: before.stdout === after.stdout ? "up-to-date" : "updated" };
  }
  mkdirSync(dirname(vaultPath), { recursive: true });
  const clone = await runGit(["clone", "--quiet", "--", vaultUrl, vaultPath]);
  if (!clone.ok) return { status: "failed", warning: `git clone failed for ${vaultUrl}: ${clone.stderr}` };
  return { status: "cloned" };
}

export type VaultSkipReason = "no-vault-url" | "no-agents" | "no-pull" | "dry-run" | "nested";

export type RefreshVaultResult =
  | VaultUpdateResult
  | { status: "skipped"; reason: Exclude<VaultSkipReason, "dry-run"> }
  | DryRunVaultResult;

export interface DryRunVaultResult {
  status: "skipped";
  reason: "dry-run";
  /** Absent when the checkout is already current, or when it cannot be brought current. */
  would?: "clone" | "update";
  /** False when the plan is made from the local vault and may miss what is on the remote. */
  includes_remote_changes: boolean;
  /** What a real sync would report about the vault. */
  warning?: string;
  error?: string;
}

export interface RefreshVaultOptions {
  dryRun: boolean;
  noPull: boolean;
  /** An empty directory a dry run may write into; the caller removes it after planning. */
  scratchDir?: string;
}

/**
 * Runs the real update on a copy of the vault, so a dry run meets the same dirty, diverged or
 * unreachable cases a sync would. `contentPath` is the tree to plan from.
 */
async function previewVault(
  target: VaultUpdateParams,
  scratchDir: string,
): Promise<{ result: DryRunVaultResult; contentPath: string }> {
  await assertVaultTarget(target);
  const { vaultPath } = target;
  const copy = join(scratchDir, "vault");
  const checkout = existsSync(join(vaultPath, ".git"));
  const local = (problem: { warning?: string; error?: string }) => ({
    result: { status: "skipped" as const, reason: "dry-run" as const, includes_remote_changes: false, ...problem },
    contentPath: vaultPath,
  });

  if (checkout) {
    // A linked worktree or submodule keeps its git data elsewhere, so a merge in a copy would
    // write to the real repository.
    if (!lstatSync(join(vaultPath, ".git")).isDirectory()) {
      return local({ warning: `${vaultPath}/.git is not a directory, so a dry run cannot preview the update` });
    }
    const hooks = join(vaultPath, ".git", "hooks");
    cpSync(vaultPath, copy, { recursive: true, verbatimSymlinks: true, filter: (source) => source !== hooks });
    // The merge below must not run a post-merge hook: the one skillmux installs syncs for real.
    const disabled = await runGit(["config", "core.hooksPath", "/dev/null"], copy);
    if (!disabled.ok) return local({ warning: `cannot preview the update: ${disabled.stderr}` });
  }

  const update = await updateVault({ ...target, vaultPath: copy });
  if (update.status === "failed") {
    const asVault = (message?: string) => message?.replaceAll(copy, vaultPath);
    return local({
      ...(update.warning ? { warning: asVault(update.warning) } : {}),
      ...(update.error ? { error: asVault(update.error) } : {}),
    });
  }
  const would = update.status === "cloned" ? "clone" : update.status === "updated" ? "update" : undefined;
  return {
    result: { status: "skipped", reason: "dry-run", includes_remote_changes: true, ...(would ? { would } : {}) },
    contentPath: copy,
  };
}

/**
 * Decides whether `skillmux sync` should bring the vault current, and does it.
 * A host without vault_url, or without agents to deliver skills to, is left
 * exactly as it was. `contentPath` is set only for a dry run that read the remote.
 */
export async function refreshVault(
  config: Pick<Config, "vault_path" | "vault_url" | "agents" | "egress">,
  options: RefreshVaultOptions,
): Promise<RefreshVaultResult & { contentPath?: string }> {
  if (config.vault_url === undefined) return { status: "skipped", reason: "no-vault-url" };
  if (config.agents.length === 0) return { status: "skipped", reason: "no-agents" };
  if (process.env[SYNC_ACTIVE_ENV] === "1") return { status: "skipped", reason: "nested" };
  if (options.noPull) return { status: "skipped", reason: "no-pull" };
  const vaultPath = expandHome(config.vault_path);
  const target = { vaultPath, vaultUrl: config.vault_url, allowedHosts: config.egress?.allowed_hosts };
  if (options.dryRun) {
    if (options.scratchDir === undefined) throw new Error("a dry run needs a scratch directory");
    const { result, contentPath } = await previewVault(target, options.scratchDir);
    return { ...result, contentPath };
  }
  return updateVault(target);
}
