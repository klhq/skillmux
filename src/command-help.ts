import { SUPPORTED_AGENT_IDS } from "./init-agents";

/** Full per-command help text, keyed by the command names in command-registry.ts. */
export const COMMAND_HELP: Record<string, string> = {
  context: `context: manage named CLI contexts for remote administration

usage:
  skillmux context list
  skillmux context current
  skillmux context add <name> --server <url> [--token-env <env_name>] [--allow-insecure]
  skillmux context use <name>
  skillmux context remove <name>`,

  config: `config: inspect or update server/machine configuration

usage:
  skillmux config init --vault <path> --yes
  skillmux config show [--sources]
  skillmux config get <key>
  skillmux config set <key> <value> [--dry-run]
  skillmux config validate
  skillmux config diff
  skillmux config status

config init bootstraps this machine's config file from a populated vault. It
is not a prerequisite for anything: "skillmux init --vault <path>" runs the
same bootstrap when no config exists, so reach for config init only when you
are setting up the config without the guided init.

Accepts --context <name> / --server <url> to target a remote deployment.`,

  completions: `completions: generate a shell completion script

usage:
  skillmux completions <bash|zsh|fish>`,

  serve: `serve: start the MCP server

usage:
  skillmux serve [--transport stdio|http] [--port <port>] [--management-port <port>]
                 [--vault <path>] [--state-dir <path>] [--host <address>]

--transport defaults to stdio. --management-port opens an HTTP listener beside a
stdio transport. It serves what the http transport serves except the MCP
endpoint: health, readiness, metrics, stats and, when server.admin.enabled is
set, the admin API. The deprecated --stats-port opens the same listener with
only /health and /stats.

--vault, --state-dir and --host set the vault path, the state directory and the
HTTP bind address without a config file, for a shared server started under
systemd or similar. They take the place of SKILLMUX_VAULT_PATH,
SKILLMUX_STATE_DIR and SKILLMUX_HTTP_HOSTNAME. Binding an address that other
machines can reach still requires server.auth_enabled, as before.`,

  index: `index: rebuild the local retrieval index and backfill embeddings

usage:
  skillmux index`,

  sync: `sync: apply the manifest to the skill directories of this machine's agents

usage:
  skillmux sync [--dry-run] [--no-pull] [--restore-monolith] [--install-hook] [--yes] [--verbose] [--json]

Agents come from "agents" in config.toml; each one's skill directory is fixed
(several agents can share one, e.g. ~/.agents/skills). [core] goes into every
one, and a [project.*] group goes into <path>/<dir> for the directories its own
"agents" read.

With "vault_url" in config.toml, sync first clones the vault into vault_path
or fast-forwards it from that remote, so one command fetches and delivers. A
host with no agents is left alone, and an unreachable remote warns and syncs
the clone already on disk. --no-pull skips the fetch.
Only directories that change are listed; --verbose lists them all.

--dry-run prints what would change without writing. --yes approves creating
a project skill directory that does not exist yet (its path comes from the
shared vault); without it, an unseen one is skipped rather than created.

--install-hook installs a git post-merge hook in the vault checkout so a
"git pull" re-syncs automatically.

--restore-monolith undoes managed-pin delivery: instead of individual pinned
skills, each agent directory is replaced by a single
symlink to the whole vault. It refuses to touch a directory skillmux does
not own, one carrying a local_vault marker, or one whose marker points at a
different vault.`,

  init: `init: guided setup for native skill management

usage:
  skillmux init [--agent <name>...] [--vault <path>] [--core <skill_id>...]
                [--migrate-full-vault] [--show-mcp-setup] [--register-mcp]
                [--mcp-url <url> [--mcp-token-env <env_name>] | --mcp-context <name>]
                [--no-instructions] [--manage-skill] [--no-sync]
                [--interactive|--yes|--dry-run] [--json]

agents: ${SUPPORTED_AGENT_IDS.join(", ")}

Native pins and MCP are independent — skip both of the flags below for
native-only setup, and init writes no instruction files (the managed
block only teaches resolve_skill/fetch_skill, which are MCP tools).
--show-mcp-setup prints the MCP registration snippet to copy in yourself,
for any agent, and also writes the instruction block for every selected
agent. --register-mcp instead runs that agent's own CLI to register
skillmux automatically, but only for claude-code, codex, pi and amp (the only
agents with a verified registration command), and writes the instruction
block just for those; interactively, init asks about this only when
you've selected one of those four. --no-instructions forces instruction
writes off even when an MCP flag is set. A tool not in the agents list
above isn't supported yet. Add it to SUPPORTED_AGENT_IDS rather than
guessing a directory. Selected agents are written to "agents" in config.toml.

--mcp-url <url> registers a shared HTTP MCP server instead of a local
"skillmux serve" process, and implies --register-mcp. A bare host gets /mcp
appended. --mcp-token-env <env_name> names the environment variable that holds
the bearer token. Only the name is stored; the agent reads the value when it
connects, so the token never lands in its config file. --mcp-context <name>
takes the URL and token variable from a context in contexts.toml. Plain http
is accepted only for a loopback host, or with no token.

With --mcp-url or --mcp-context and no vault (no config file and no --vault),
init sets up a machine that only reads skills over HTTP: it writes the
instruction block and registers the server, and creates no config, vault, or
skill directories. With a vault it does the usual native setup and registers
the HTTP server in place of a local one.

--manage-skill writes the built-in skillmux-manage skill into the vault and
pins it as core, so every agent knows how to list, pin, install, and sync
skills with skillmux. Re-run it after upgrading skillmux to refresh the
skill; "skillmux status" reports when the vault copy is stale. Interactive
init asks about it.`,

  project: `project: manage project-scoped skill pins and sync groups

usage:
  skillmux project init [path] [--name <group>] [--skill <skill_id>...]
                [--agent <name>...] [--register-mcp]
                [--no-sync] [--interactive|--yes|--dry-run] [--json]
  skillmux project sync [path] [--dry-run] [--json]
  skillmux project list
  skillmux project show <group>
  skillmux project add-path <group> [path] --yes
  skillmux project remove-path <group> [path] --yes
  skillmux project add-remote <group> [remote|path] --yes
  skillmux project remove-remote <group> [remote|path] --yes
  skillmux project pin <group> <skill_id>... --yes [--no-sync]
  skillmux project unpin <group> <skill_id>... --yes [--no-sync]
  skillmux project attach <group> --agent <id>... --yes
  skillmux project detach <group> --agent <id>... --yes

A project lists the agents that should see its skills in
[project.<group>].agents, shared through the vault. On each machine the
group's skills land in <path>/<dir> for every configured agent directory
one of those agents reads; a machine without any of them skips the group.

Only project init creates a group. pin and unpin run a full sync afterwards,
like core pin; --no-sync writes the manifest alone, for batching several pins
before one sync. A project directory this machine has never synced still needs
its own approval: the pin names it under not_approved, and "skillmux sync
--yes" creates it.

A group names its projects by path, or by git remote (host/owner/name, such
as github.com/klhq/skillmux). A remote matches every checkout of it found
under this machine's project_roots in config.toml, so the group survives a
renamed directory and a different layout on another machine. add-remote takes
a remote, a clone URL, or a checkout (the current directory by default), whose
origin remote it records. project init records a checkout's remote instead of
its path when project_roots reach it.

project sync places the pins of one checkout (the current one by default)
without pulling the vault, syncing core skills or searching project_roots.
Run it in a checkout that appeared after the last sync, such as a new git
worktree. A group owns the checkout when one of its remotes matches, or when
one of its paths is this checkout or another worktree of the same repository,
so the checkout can live outside project_roots. Naming the checkout is the
approval sync otherwise asks for. A directory outside git, or one no group
owns, is left alone and the command still exits 0, so a hook can run it on
every new checkout.

--register-mcp is the project-local counterpart to "skillmux init
--register-mcp": only for claude-code (the only agent whose own CLI has a
project MCP scope — codex's mcp add has no scope flag, so it's always
global). It runs "claude mcp add -s project" for this project directory,
which writes a committed .mcp.json shared with your team, and writes a
project-root CLAUDE.md with the resolve_skill/fetch_skill discovery
paragraph — same reasoning as init: no instruction file is written unless
MCP is actually being registered.`,

  agent: `agent: choose which agents this machine syncs skills to

usage:
  skillmux agent list
  skillmux agent add <agent>... --yes [--no-sync]
  skillmux agent remove <agent>... --yes
  skillmux agent rehome --yes

agents: ${SUPPORTED_AGENT_IDS.join(", ")}

add/remove edit "agents" in config.toml. Each agent's skill directory is
fixed, and agents that read the same directory share it: codex, opencode,
github-copilot, windsurf, goose, hermes, pi, deepseek-harness, openclaw,
cursor, amp, factory-droid, junie, roo-code, omp and antigravity all use
~/.agents/skills, and a checkout's .agents/skills for project pins. codex,
openclaw and antigravity read a directory of their own too, but are pinned into
the shared one only, so a skill never shows up twice; sync empties what an older
version left in ~/.codex/skills. kiro reads ~/.kiro/skills, which only the Kiro
IDE loads. grok-build reads ~/.grok/skills. remove
leaves files in place. rehome re-points managed links after vault_path moves.`,

  core: `core: pin or unpin core-tier skills

usage:
  skillmux core pin <skill_id>... --yes [--no-sync]
  skillmux core unpin <skill_id>... --yes [--no-sync]

Pinning writes the manifest and then syncs, so the change reaches every agent
directory in one command. --no-sync writes the manifest alone, for batching
several pins before a single sync. A project directory this machine has never
synced still needs its own approval and is reported as skipped, so a pin never
creates one.`,

  report: `report: show routing/fetch-outcome audit statistics

usage:
  skillmux report [--context <name> | --server <url> | --db <path> | --from <export.jsonl>] --since <window> [--placement | --by-project] [--json]

--from reads a file written by "skillmux audit export". A relative --since
window counts back from the time of the export.

--placement prints each skill of this machine's vault under its tier (core,
project groups, MCP only) with its shortlist and fetch counts and when it was
last used, and flags MCP-only skills fetched often and pinned skills with no
routed use. The usage can come from any source above; the tiers come from the
local vault and skillmux.toml.

--by-project groups resolves and fetches by the project label agents pass to
resolve_skill and fetch_skill, with each project's most fetched skills and the
share that arrived without a label.`,

  audit: `audit: prune or export the audit database

usage:
  skillmux audit prune [--older-than <window>] [--dry-run] [--yes] [--json]
  skillmux audit export [--since <window>] [--db <path>] [--out <path>] [--json]

prune accepts --context <name> / --server <url> to prune a remote deployment's audit db.

export writes resolve, fetch and attachment rows as JSON lines, to stdout or
to a new owner-only --out file. It reads the local database read-only, so run
it where the database lives, for example through an MCP gateway container's
exec. "report --from" and "eval promote --from" read the file. Exports carry
raw user queries.`,

  vault: `vault: push a local vault to a server that has no git remote for it

usage:
  skillmux vault push --context <name> [--vault <path>] [--dry-run] [--yes] [--json]

Packs the skill directories and skillmux.toml in your vault, uploads them with
the context's admin token, and replaces the server's vault. The server scans
the upload first and rejects it at its configured severity. Skills on the
server that are not in your vault are deleted, so the command asks you to
confirm unless you pass --yes. --dry-run validates and scans on the server and
changes nothing. The server must set server.admin.vault_push.enabled = true,
and it refuses pushes when it pulls its vault from vault_url.`,

  scan: `scan: check the vault for install-time or integrity issues

usage:
  skillmux scan [path] [--fail-on low|medium|high|none] [--json]

Scans [path], or the configured vault when omitted. Reporting only: it
exits 0 whatever it finds unless --fail-on names a severity, which is why
it has no default threshold while install and update default to high.

--format text|json is deprecated: it emits JSON outside the standard
envelope. Use --json instead; --format will be removed in a future 1.x
release.`,

  install: `install: install a skill from a git source

usage:
  skillmux install <repo>[/path] [--only <id>[,<id>...]] [--atomic] [--yes] [--force] [--fail-on low|medium|high|none] [--dry-run] [--allow-local-source] [--json]

--yes approves writing the skill into the vault. Without it an interactive
run asks first, and a non-interactive one (no TTY, or --json) fails rather
than installing unattended, matching "skillmux update".

The fetched skill is scanned before it is written to the vault. --fail-on
sets the severity that aborts the install and defaults to high; pass
--fail-on none to install despite findings. A lower threshold is stricter:
low aborts on low, medium and high.

--force overwrites a skill that already exists in the vault instead of
refusing. --dry-run reports where the skill would land without writing.
--allow-local-source permits a file:// or local path source, which is
otherwise rejected.

With no path and no SKILL.md at the repository root, install finds every
skill directory in the repository and installs them all from one clone. Each
skill is scanned on its own: one that meets --fail-on is blocked, one with a
bad SKILL.md is invalid, and one already in the vault is skipped unless
--force. The rest still install, and the exit code is 1 if any was blocked or
invalid. --atomic installs nothing when any skill is blocked or invalid.
--only limits the run to the named skill ids.`,

  outdated: `outdated: list installed skills with a newer upstream version

usage:
  skillmux outdated [--allow-local-source] [--json]

Read-only: it reports what "skillmux update" would change and writes
nothing. --allow-local-source includes skills installed from a local or
file:// source, which are skipped by default because their upstream is a
path on this machine rather than a shared remote.`,

  update: `update: update one or all skills to their latest source version

usage:
  skillmux update [skill-id] [--yes] [--dry-run] [--force] [--allow-local-source] [--fail-on low|medium|high|none] [--json]

Updates every installed skill, or just <skill-id>. --yes is required to
apply non-interactively. --dry-run prints the plan without writing.

--fail-on works exactly as it does for install and defaults to high, so a
skill whose new version carries a high-severity finding is skipped rather
than updated; --fail-on none restores the old permissive behavior.

--force updates a skill whose local content no longer matches the hash
recorded at install time, which otherwise blocks the update to avoid
discarding local edits. --allow-local-source permits local/file:// sources.`,

  eval: `eval: run retrieval evaluation against a case file

usage:
  skillmux eval [--cases <path>] [--baseline <report.json>] [--allow-degraded] [--json]
  skillmux eval promote --since <window> [--from <export.jsonl>] [--out <path>] [--dry-run] [--yes] [--json]

Accepts --context <name> / --server <url> to evaluate a remote deployment.
--cases scores your own case file instead of the bundled one. --baseline takes a
report written by "skillmux eval --json" and lists the cases whose rank moved.
Waits for the embedding and reranker endpoints before scoring. When any case
falls back to a degraded retrieval, the report says so and the command exits 1;
--allow-degraded keeps exit 0 and still reports the count.
promote --from reads a file written by "skillmux audit export" instead.`,

  doctor: `doctor: check server/environment readiness

usage:
  skillmux doctor [--verbose] [--json]

Failing checks print first, and a final line tallies the result. The per-key
config source checks collapse into one count by source (environment, toml,
default); --verbose lists each key. --json always carries every check.

Accepts --context <name> / --server <url> to check a remote deployment.`,

  skill: `skill: list vault skills and inspect local vault skill resolution

usage:
  skillmux skill list [--placement mcp-only|core|project] [--json]
  skillmux skill which <skill_id> [--json]  (local vault shadow resolution; unrelated to MCP routing)

skill list shows every skill with its id, description, and placement: core
(synced to every agent), project (synced to the groups named in
project_groups), or mcp-only (reached through resolve_skill and fetch_skill).
--placement filters to one of them.`,

  status: `status: summarize this machine's skillmux setup

usage:
  skillmux status [--json]

Reports the vault path, core usage against its limit, project groups, each
configured agent's skill directory and whether it is managed, and which agents
skillmux init --register-mcp can register. It only reads. Run "skillmux
doctor" for deeper checks such as embeddings and the server.`,

  "local-vault": `local-vault: register an additional local vault checkout

usage:
  skillmux local-vault init <path> --yes`,

  models: `models: manage local embedding model downloads

usage:
  skillmux models download`,
};

/**
 * Flags a command documents in its own help text, in first-mention order.
 * Shell completions and "did you mean" suggestions both read this, so a flag
 * documented once is offered everywhere without a second list to maintain.
 */
export function documentedFlags(command: string): string[] {
  return [...new Set(COMMAND_HELP[command]?.match(/--[a-z][a-z-]*/g) ?? [])];
}

/**
 * The "usage:" block from a command's help text, for errors that should show
 * the full usage without a second copy of it living next to the parser.
 */
export function helpUsage(command: string): string {
  const lines = COMMAND_HELP[command]?.split("\n") ?? [];
  const start = lines.indexOf("usage:");
  if (start === -1) return `usage: skillmux ${command}`;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.trim() === "");
  return ["usage:", ...(end === -1 ? rest : rest.slice(0, end))].join("\n");
}
