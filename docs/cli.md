# CLI reference and automation

Every installation path delivers the same Skillmux CLI executable. For a
package-manager-free install, use the [pinned checksum-verified download](getting-started.md#standalone-executable)
or, when provenance verification is required, the
[attested GitHub CLI path](getting-started.md#install-with-github-cli-attestation).
Native management belongs on the machine that owns the agent skill directories:
use the built-in `local` target for `init`, `install`, pinning, and `sync`.
Named remote contexts administer shared-server configuration through its
administrative API only; they do not install, pin, synchronize, or otherwise
manage skill directories on remote agent machines.

In this guide, **local target** means the filesystem and process selected by
the built-in CLI context. It does not describe local inference. A local target
can call remote inference endpoints.

Run `skillmux --help` for the full command list, or `skillmux <command> --help`
(`-h` also works) for one command's usage and flags.

For task-oriented workflows, start with [Getting started](getting-started.md)
or [Managing skills](skill-management.md).

## Running inside the Skillmux server image

The Docker image is a shared-server runtime, not a replacement for the host
CLI. Its `skillmux --help` surface is intentionally limited to `serve`,
`index`, `doctor`, `report`, `audit prune`, `eval promote`, `scan`,
`skill which`, and read-only `config` inspection (`show`, `get`, `validate`,
`diff`, and `status`). Run `init`, `install`, pinning, `sync`, project or
agent management, model downloads, contexts, and bare `eval` (vault ranking
evaluation, which needs an embeddings client and the vault) on the host.

When the image rejects one of those commands, it exits with code 2. JSON mode
uses `CONTAINER_COMMAND_UNSUPPORTED` and includes `rejected_command`,
`recommended_host_command`, and a deployment-guide URL. See [the container
command contract](deployment.md#container-command-contract) for examples.

## Local-only commands and remote context rejection

Commands that operate directly on the local vault checkout reject `--context` and
`--server` (or a configured remote default context) with exit code 2. These 14
commands are local-only: `install`, `update`, `outdated`, `sync`, `core`,
`project`, `agent`, `local-vault`, `index`, `models`, `scan`, `init`, `serve`,
and `skill which`.

When one of these commands receives a remote context, it exits with code 2.
Human-mode output reports:

```
error: `<command>` operates on the local vault only; --context/--server isn't supported here.
The target "prod" (https://prod.example.com) came from the default context in ~/.config/skillmux/contexts.toml.
To run it on this machine, pass --context local, or switch the default with "skillmux context use local".
```

The second line names the input that selected the remote target: the
`--context` or `--server` flag, the `SKILLMUX_CONTEXT` or `SKILLMUX_SERVER`
environment variable, or the default context. The third line is the matching
way back to local, and a final line explains why the command has no remote form.

In `--json` mode, the CLI emits a structured error envelope with `code: "REMOTE_CONTEXT_UNSUPPORTED"`
and includes `rejected_command`, `reason`, the rejected `target` (`name` and `server`), and its `source` (`{"kind": "flag" | "env" | "default", ...}`).

## Global options and target resolution

Every target-aware command resolves its execution target deterministically in this order:

1. Explicit flags: `--context <name>` or `--server <url>`
2. Environment variables: `SKILLMUX_CONTEXT` or `SKILLMUX_SERVER`
3. Default context configured in `~/.config/skillmux/contexts.toml`
4. Built-in `local` context

> [!IMPORTANT]
> Supplying both `--context` and `--server` (or both `SKILLMUX_CONTEXT` and `SKILLMUX_SERVER`) is rejected as ambiguous. Plaintext HTTP admin targets on non-loopback addresses are rejected unless `--allow-insecure` is supplied or the selected context sets `allow_insecure = true`.

| Flag | Description |
|------|-------------|
| `--context <name>` | Select a target context stored in `contexts.toml` |
| `--server <url>` | Select an explicit remote server URL |
| `--json` | Emit line-stable JSON envelopes (schema version 1) to stdout |
| `--allow-insecure` | Allow plaintext HTTP admin requests to non-loopback addresses |
| `--no-color` | Turn off terminal color, like setting `NO_COLOR` |
| `--verbose` | Output diagnostic stack traces for errors |

`--context`/`--server` selects which Skillmux admin instance a command talks to
over `/admin/v1/*` — nothing more. That's one of three independent axes in this
system:

1. Which vault checkout backs Core/Project pinning — always a local Git checkout
   on the machine running the CLI. `install`/`update`/`sync`/`core`/`project`/
   `agent`/`local-vault`/`index`/`models`/`scan`/`init`/`outdated`/`serve`/
   `skill which` operate on it. There is no remote version of this — Git and the
   deployment process move content between checkouts, not Skillmux's own
   commands.
2. Which MCP server an agent queries for Routed retrieval — the agent's own MCP
   client configuration (local stdio vs. remote HTTP), entirely separate from
   `skillmux context`.
3. Which Skillmux instance the CLI's admin commands act on — `config`, `report`,
   `audit prune`, `eval`/`eval promote`, and `doctor`. This is the only thing
   `--context`/`--server` actually selects.

The commands above belong entirely to axis 1. `--context` has no meaning for
them — not "risky," a category error, the same way `--context prod` wouldn't
mean anything on `ls`.

---

## Context management (`skillmux context`)

Contexts store named deployed-server targets without embedding raw credentials.
An associated token environment variable name (`token_env`) supplies only the
administrative bearer token; it is not an MCP token and cannot authenticate an
AI client to `/mcp`.

```sh
# List all configured contexts (includes reserved 'local' context)
skillmux context list

# View the currently active context
skillmux context current

# Add a remote context
skillmux context add prod --server https://skillmux.internal:3000 --token-env PROD_ADMIN_TOKEN

# Add a plaintext context on a private network, such as a tailnet, so its
# commands no longer need --allow-insecure
skillmux context add lan --server http://100.64.0.10:4317 --token-env LAN_TOKEN --allow-insecure

# Switch default context
skillmux context use prod

# Remove a context (reserved 'local' context cannot be removed)
skillmux context remove prod
```

In `contexts.toml` the same setting is one key on the context:

```toml
[contexts.lan]
server = "http://100.64.0.10:4317"
token_env = "LAN_TOKEN"
allow_insecure = true
```

`allow_insecure = true` applies only when that context is selected, through
`--context`, `SKILLMUX_CONTEXT` or the default context. An ad hoc `--server`
target never inherits it. Set it only for a network that already protects the
traffic, because the bearer token travels in plaintext over HTTP.

---

## Configuration management (`skillmux config`)

Local and remote targets share the server configuration read and status
subcommands. `config init` is local-only because it creates machine
configuration and selects a local vault.

```sh
# Create the machine config after validating a populated vault
skillmux config init --vault ~/skills --yes

# View current configuration and source attribution (default, toml, environment)
skillmux config show

# Get a specific schema-known dotted key value
skillmux config get recall.k_lexical

# Validate effective configuration schema and runtime readiness
skillmux config validate

# View effective configuration diff against defaults
skillmux config diff

# Set a dotted key value (previews diff and validates before saving)
skillmux config set recall.k_lexical 30

# Point this machine's vault at a git remote (see configuration.md#vault-remote)
skillmux config set vault_url git@github.com:you/skills.git
skillmux config set project_roots "~/code,~/work" --context local

# Perform dry-run validation without writing or activating changes
skillmux config set recall.k_lexical 30 --dry-run

# Inspect runtime status, deployment identity, revision hashes, and readiness
skillmux config status
```

`config status` reports the service runtime separately from the deployment
identity: `runtime` says whether the target is running, while
`deployment_runtime` and `image_variant` match `doctor` and `/health/ready`.
The JSON response contains no credential, API-key, or token values.

Against a remote context, `config show` and `config get` report the
configuration the server runs. When its config file has moved ahead, after a
failed reload or with a key that waits for a restart, `config show` prints a
note on stderr, and so it does when the server cannot read the file at all.
`config status` prints the last reload error and the keys that wait for a
restart. `config diff`, `--sources` and the prior value in
`config set --dry-run` describe the file, which is what `config set` edits.

`config init` writes only `vault_path`. It leaves an existing config unchanged
and does not add `local_vault_paths`. Remote contexts administer the deployed
server configuration; they never administer agent skill installation, pins,
sync, or any other remote-agent directory operation.

---

## Setup planner (`skillmux init`)

Run `skillmux init` with no arguments in a terminal to start guided setup.
On a machine with no config yet, it first asks for the skill vault path
(defaulting to `~/skills`) rather than assuming it silently — the vault
must already exist there (`skillmux scan`/`install` create it). Skillmux
preselects agents it can detect from filesystem evidence, asks for core
skills, prints one complete review, and applies after one confirmation.
The prompt stays line-oriented and does not use an alternate terminal screen.

Select agents by product name:

```sh
skillmux init --agent claude-code --agent codex --core csv-formatter --dry-run
skillmux init --agent claude-code --agent codex --core csv-formatter --yes
```

Skillmux supports these agent IDs:

| Agent | Skill delivery |
|--------|----------------|
| `claude-code` | `~/.claude/skills` |
| `codex`, `opencode`, `github-copilot`, `windsurf`, `goose`, `hermes`, `pi`, `deepseek-harness`, `openclaw`, `cursor`, `amp`, `factory-droid`, `junie`, `roo-code`, `omp`, `antigravity` | Shared `~/.agents/skills` |
| `grok-build` | `~/.grok/skills` |
| `kiro` | `~/.kiro/skills` (IDE only) |

`init` records the selected agents in `agents` in `config.toml`, merged with
any already listed there, and adopts their directories. There's no agent ID
for "just MCP": pass `--show-mcp-setup` to also print the MCP registration
snippet, independent of which (if any) agents you select. Skillmux does not
support a tool missing from this table yet. Add it to the agent registry
rather than pointing skillmux at a directory by hand.

`--show-mcp-setup` only prints the snippet; it never registers anything.
For `claude-code` and `codex`, `--register-mcp` goes further and runs that
agent's own CLI (`claude mcp add` / `codex mcp add`) to register skillmux as
an MCP server directly, so you don't have to paste the snippet yourself. In
guided mode, if any selected agent supports it, skillmux asks before
registering; noninteractive runs only register when `--register-mcp` is
passed explicitly. It is a no-op for agents with no known registration
command (skip it and use `--show-mcp-setup` instead).

### Connect to a shared HTTP server

When a shared Skillmux server already runs, point agents at it instead of
spawning a local `skillmux serve` process:

```sh
export SKILLMUX_TOKEN=...
skillmux init --agent claude-code --agent codex \
  --mcp-url https://skills.example.com/mcp --mcp-token-env SKILLMUX_TOKEN --yes
```

`--mcp-url` implies `--register-mcp`. For `claude-code` this runs
`claude mcp add --transport http`, and for `codex` it runs `codex mcp add --url`.
A bare host such as `https://skills.example.com` gets `/mcp` appended.
`--mcp-context <name>` takes the URL and token variable from a context in
`contexts.toml` instead.

`--mcp-token-env` takes the name of an environment variable, never the token.
Skillmux stores only the name. Claude Code expands `${SKILLMUX_TOKEN}` in the
header and Codex reads the variable, both when they connect, so the secret stays
out of their config files and off the command line. Set the variable wherever the
agent runs. Plain `http` is accepted only for a loopback host, or when no token is
sent. Credentials, a query string, or a fragment in the URL are rejected.

There are two client shapes:

- A hybrid client has a vault (a config file, or `--vault`). It keeps native pins
  and `skillmux sync` as before and registers the HTTP server for retrieval.
- A zero-vault client has neither. `init` writes the instruction block and
  registers the server, and creates no config file, vault, or skill directory.
  It also skips `--core`, `--manage-skill`, and sync, since nothing is pinned
  locally.

An agent that skillmux cannot register, such as `opencode`, gets the HTTP
snippet to paste. A skill fetched from the shared server lists its supporting
files in `files`, and the instruction block tells agents to read one with
`fetch_skill` and `path` instead of from disk. It also tells them to pass a
shortlist's `request_id` when they fetch from it, and the main fetch's
`fetch_id` as `parent_fetch_id` when they read a supporting file, so the audit
links each fetch to what led to it.

The managed instruction block only teaches an agent to call `resolve_skill`/
`fetch_skill` (MCP tools), so `init` only writes it for an agent actually
getting MCP this run — one you passed `--register-mcp` for, or any agent at
all when `--show-mcp-setup` is set. A purely native run (neither flag) writes
no instruction files, by design; `--no-instructions` forces that off even
when MCP flags are present.

The MCP server sends the same paragraph as its `instructions` on every
connection, less the sentence about `project` when the connection already
carries a label. An agent that reads MCP `instructions`, as Claude Code does,
and also has the block in its instruction file reads the rules twice. That
costs a little context and nothing else. To avoid it, pass
`--no-instructions`, which writes no block, and delete an existing one by
hand: everything from `<!-- skillmux:discovery:start -->` to
`<!-- skillmux:discovery:end -->`. Keep the block for agents that ignore
`instructions`. `init` still does the rest of its work either way: it records
agents, pins and syncs core skills, and registers MCP, so a machine with
native skills still runs it.

`--dry-run` prints the config, agent, instruction, and core plan without
prompting or writing. `--json` emits one schema-versioned plan or result
object. Noninteractive writes require `--yes`. `--interactive` forces the
wizard and seeds it with supplied flags. `--no-sync` saves setup without
materializing links.

Skillmux rejects an agent directory that currently links to the whole vault.
Convert it only after reviewing the smaller post-sync skill set:

```sh
skillmux init --agent claude-code --migrate-full-vault \
  --core csv-formatter --dry-run
skillmux init --agent claude-code --migrate-full-vault \
  --core csv-formatter --yes
```

Agent instruction adapters append one managed discovery block and preserve
the rest of each file. Skillmux uses `.hermes.md` for Hermes and refuses
`SOUL.md` or Hermes's installed-source `AGENTS.md`. An agent without a safe
user-level convention reports manual setup. `skillmux init --register-mcp`
runs the agent's own CLI for `claude-code`, `codex`, `pi` and `amp` (stdio only); for the others it
prints the snippet to add by hand.

---

## Project setup (`skillmux project init`)

Run the guided flow from a project directory:

```sh
skillmux project init
```

Skillmux resolves the project directory from an explicit positional path, then
the current Git root, then the current directory. It suggests the directory
basename as the project-group name.

The noninteractive form accepts repeatable agent and skill flags:

```sh
skillmux project init ~/code/skillmux \
  --name skillmux \
  --agent claude-code \
  --agent codex \
  --skill sdd-tdd \
  --skill code-context \
  --yes
```

`--agent` names the agents that should see the project's skills; Skillmux
stores them in `[project.<group>].agents` in the shared manifest. Without
`--agent`, the project takes this machine's own `agents`, and `project init`
fails when that list is empty too, so a project never records an agent list
that syncs nowhere. Re-running the command merges missing paths, skills, and
agents. It validates the complete manifest before an atomic write and runs
`sync` by default. Use `--no-sync` when another process will materialize the
links.

`--register-mcp` is the project-local counterpart to `skillmux init
--register-mcp`, narrowed to `claude-code` — the only agent whose own CLI
has a project MCP scope (`codex mcp add` has no scope flag at all, so codex
stays global-only regardless). It runs `claude mcp add -s project` with this
project directory as the working directory, which writes a committed
`.mcp.json` shared with your team rather than the global, personal
registration `skillmux init` makes. Same instruction-writing rule as `init`:
a project-root `CLAUDE.md` is written only for an agent actually getting
registered this run, never unconditionally. Guided mode asks before
registering, when the selected agents include one that supports it.
For Claude Code the registration sets `SKILLMUX_PROJECT` to the project
directory's name, so `report --by-project` attributes the project's calls
without relying on the model to name it. An existing `skillmux` entry is not
replaced; the error says how to remove it and register again.

Direct project commands support later maintenance:

```sh
skillmux project list
skillmux project show skillmux
skillmux project add-path skillmux ~/code/skillmux --yes
skillmux project remove-path skillmux ~/old/skillmux --yes
skillmux project add-remote skillmux --yes
skillmux project add-remote skillmux git@github.com:klhq/skillmux.git --yes
skillmux project remove-remote skillmux github.com/klhq/skillmux --yes
skillmux project pin skillmux sdd-tdd code-context --yes
skillmux project pin skillmux writing-plans --yes --no-sync
skillmux project unpin skillmux old-skill --yes
skillmux project attach skillmux --agent claude-code --agent codex --yes
skillmux project detach skillmux --agent codex --yes
```

`add-path` and `remove-path` detect the current Git root when the path is
omitted. `add-remote` and `remove-remote` take a remote (`host/owner/name` or a
clone URL) or a checkout, the current Git root by default, whose `origin`
remote, or only remote, they use. A group named by remote follows the
repository through renames and onto machines that clone it elsewhere; see
[project roots](configuration.md#project-roots). `project init` records a
checkout by remote instead of path when this machine's `project_roots` reach
it. `attach` and `detach` edit `[project.<group>].agents`. On each machine,
`sync` pins the group into every configured agent directory that one of those
agents reads, matched by directory, so `opencode` and `hermes` reach the same
`~/.agents/skills`. Mutating commands validate the complete manifest and replace
it atomically. `pin` and `unpin` then run a full sync, as `core pin` does, and
`--no-sync` skips it when batching several pins. A checkout this machine has
never synced is listed under `not_approved` until `skillmux sync --yes` creates
its directory. Run `skillmux sync` after the other maintenance commands to
materialize the new state.

### One checkout (`skillmux project sync`)

```sh
skillmux project sync [path] [--dry-run] [--json]
```

`sync` places project pins only in checkouts that exist when it runs, so a git
worktree created afterwards has none until the next sync. `project sync` fills
that gap for one checkout: the Git root of `path`, or of the current directory.
It does not pull the vault, sync core skills or search `project_roots`, so it
is cheap enough to run every time a worktree is created.

A group owns the checkout when one of the checkout's remotes is in the group's
`remotes`, or when one of the group's `paths` is this checkout or another
worktree of the same repository. The checkout does not have to sit under
`project_roots`. Each owning group's skills land in the checkout for every
configured agent the group is attached to, exactly as `sync` would place them,
and the pin directory is added to `.git/info/exclude` when git does not already
ignore it. Linked worktrees share that file with their main checkout.

Naming the checkout approves creating its pin directory, so `--yes` is not
needed. When the directory is outside git, or no group owns it, the command
changes nothing and exits 0, which lets a hook run it on every new checkout.
The JSON `status` is `synced`, `no_match`, `not_git` or `no_manifest`.

Pins are copies. Each pin directory's line counts copies added (`+`), removed
(`-`) and replaced because the vault's skill changed (`~`). A copy edited in the
checkout is left as it is, with a warning, and appears under `modified` in the
JSON output.

A Claude Code `SessionStart` hook can call it for the session's directory:

```sh
skillmux project sync "$CLAUDE_PROJECT_DIR" >/dev/null 2>&1 || true
```

---

## Sync (`skillmux sync`)

```sh
skillmux sync [--dry-run] [--no-pull] [--restore-monolith] [--install-hook] [--yes] [--verbose] [--json]
```

`sync` applies the manifest to the skill directory of each configured agent.
When `vault_url` is set in `config.toml`, it first clones the vault into
`vault_path` or fast-forwards it from that remote; `--no-pull` skips that step.
If the remote is unreachable, sync warns and delivers from the existing clone.
If tracked files are modified, local commits prevent a fast-forward, or the
checkout has no upstream (including a detached HEAD), sync delivers from the
existing clone, reports the checkout problem, and exits 1.
Inspect the reported changes before discarding them; do not edit the vault.
The same exit behavior applies when another command invokes sync. `--no-pull`
skips the checkout check. `--dry-run` changes neither the vault nor any skill
directory. With `vault_url` it updates a temporary copy of the vault and plans
from that, so the plan includes what is on the remote. If the remote is
unreachable or the checkout cannot be updated, it warns, plans from the local
vault and exits 0 unless the plan itself fails. `--dry-run --no-pull` plans from
the local vault without contacting the remote.
The output lists each directory that changes, with the skills added (`+`),
removed (`-`) or recopied (`~`), and counts the unchanged ones on the last
line. `--verbose` lists every directory and the groups behind each skill.
With `--json`, `data.vault_update` carries `status`
(`cloned`, `updated`, `up-to-date`, `skipped` or `failed`) plus `reason`
(`no-vault-url`, `no-agents`, `no-pull`, `dry-run` or `nested`), `would` or
`warning` or `error` when they apply. A dry run also carries
`includes_remote_changes`; its `would` (`clone` or `update`) is absent when
there is nothing to pull. See
[Vault remote](configuration.md#vault-remote) and
[Synchronize agent directories](skill-management.md#synchronize-agent-directories).

---

## Agents (`skillmux agent`)

`skillmux agent` edits `agents` in this machine's `config.toml`:

```sh
skillmux agent list
skillmux agent add claude-code codex --yes
skillmux agent remove codex --yes
skillmux agent rehome --yes
```

`agent list` prints one line per directory with the agents that read it and
whether skillmux manages it yet. `agent add` rewrites the `agents` line in
place, keeps your comments, adopts each new directory with the same ownership
and rollback checks as `init`, and syncs. Pass `--no-sync` to only record the
agents. `agent remove` stops syncing a directory and leaves its files and
marker where they are, so cleanup stays an explicit step. `agent rehome`
re-points managed links after `vault_path` moves.

`skillmux target` no longer exists. Running it prints a pointer to `skillmux
agent`. See [Migrating from targets](configuration.md#migrating-from-targets).

---

## Core skills (`skillmux core`)

Pin or unpin skills into `[core]`, the tier every agent directory receives by
default, capped at 25 skills unless `[core].limit` raises it:

```sh
skillmux core pin csv-formatter --yes
skillmux core pin csv-formatter pdf-extractor terraform-plans --yes
skillmux core unpin csv-formatter --yes
skillmux core pin csv-formatter --yes --no-sync   # manifest only; sync later
```

One or more `skill_id` arguments are accepted per call and applied
atomically against a single in-memory manifest: if any one of them is
already pinned elsewhere (or, for `unpin`, not currently pinned), the
whole call fails and the manifest file is left untouched. Both commands
then sync, so a pin reaches every agent directory in one command; `--json`
returns the per-directory result in the same envelope. Pass `--no-sync` to
write the manifest alone. A project directory this machine has never synced
still needs its own approval, so a pin never creates one. To pin into a
`[project.<group>]` tier instead, use `skillmux project pin` (see
[Project Setup](#project-setup-skillmux-project-init)).

### Reloadable and restart-required keys

Config changes are categorized into live-reloadable and restart-required settings:

- **Reloadable**: `config.environment_overrides`, `vault_path`, `recall.k_lexical`, `recall.k_vector`, `recall.k_rerank`, `output.top_k`, `output.max_top_k`, `inference.embedding.endpoint`, `inference.embedding.api_key_env`, `inference.reranker.adapter`, `inference.reranker.endpoint`, `inference.reranker.model`, `inference.reranker.api_key_env`, `inference.timeout_ms`, `server.rate_limit.enabled`, `server.rate_limit.requests_per_minute`, `server.rate_limit.trust_proxy`
- **Restart Required**: `server.hostname`, `server.auth_enabled`, `server.auth_token_env`, `server.admin.enabled`, `server.admin.token_env`, `inference.mode`, `inference.bundle`, `inference.models_dir`, `state_dir`, `inference.embedding.model`, `inference.embedding.dimension`, `inference.embedding.device`, `inference.embedding.dtype`

The config file is optional. `skillmux serve` starts with defaults if its
config path or parent directory is absent. In that case reload is inactive
until a restart finds a watchable parent directory; malformed updates to an
active watched config are reported without replacing the last known good values.

---

## Skill introspection (`skillmux skill list`, `skill which`, `status`)

List every skill in the vault with its placement:

```sh
skillmux skill list
skillmux skill list --placement core --json
```

Each entry has the skill ID, description, and a placement: `core` (synced to
every agent), `project` (synced to the groups named in `project_groups`), or
`mcp-only` (reached through `resolve_skill` and `fetch_skill`). `--placement`
filters to one of them. Skills whose `SKILL.md` cannot be read are reported
under `invalid` rather than dropped.

Show which root actually serves a skill_id, and every root it shadows:

```sh
skillmux skill which csv-formatter
skillmux skill which csv-formatter --json
```

With `--json` the data carries `found`, `serving_from`, and `shadows`. A skill
that is not found reports `found: false` and still exits `1`.

> [!NOTE]
> `skill which` performs local vault-checkout shadow resolution (which root
> wins on the local filesystem) and is unrelated to semantic MCP skill routing
> (`resolve_skill`/`fetch_skill`).

Summarize this machine's setup in one read-only call:

```sh
skillmux status [--json]
```

It reports the vault path, core usage against its limit, project groups, each
configured agent's skill directory (`managed`, `missing`, or `unmanaged`) and
whether `init --register-mcp` can register it, and the state of the built-in
`skillmux-manage` skill. Any problem appears under `checks` with the command
that fixes it. `status` reuses `doctor`'s vault checks and leaves the slower
ones, such as embeddings, to `skillmux doctor`.

---

## Observability and evaluation (`skillmux report`, `audit`, `eval`)

`resolve_skill` records every request to an audit log; `fetch_skill` records
what was actually opened and, when the caller passes back the `request_id`
from a prior resolve, correlates the fetch to that resolve and its rank in
the shortlist. `skillmux report` summarizes this data, `skillmux audit prune`
reclaims space, and `skillmux eval promote` turns correlated fetches into
eval cases.

```sh
# Summarize activity from the local state or a remote server
skillmux report --since 7d
skillmux report --server https://skillmux.internal:3000 --since 24h
skillmux report --db ~/.local/state/skillmux/audit.sqlite3 --since 2026-08-01
skillmux report --from audit.jsonl --since 7d

# Prune audit rows older than the configured retention window (default 90 days)
skillmux audit prune --yes
skillmux audit prune --older-than 30d --dry-run
skillmux audit prune --older-than 30d --json

# Export audit rows as JSON lines, for a database the CLI cannot reach
skillmux audit export --since 30d > audit.jsonl
skillmux audit export --since 30d --out ~/private/audit.jsonl

# Promote observed, correlated fetches into an eval case file
skillmux eval promote --since 7d --dry-run
skillmux eval promote --since 7d --yes
skillmux eval promote --since 7d --out eval/observed.json --yes
skillmux eval promote --from audit.jsonl --since 7d --yes
```

`report` reads `--server <url>`, `--db <path>` (an explicit SQLite file,
opened read-only), `--from <path>` (a file written by `audit export`), or the
configured local `state_dir` by default. Only one of them can be given. Alongside request totals,
empty-shortlist rate, retrieval-lane totals, degradation counts, and
per-skill candidate counts, `report` prints an acceptance signal derived
from correlated fetches: `acceptance_rate`, `observed_mrr` (reciprocal rank
of the first fetched candidate), and `top1_acceptance_rate`, each computed
over resolves that returned at least one candidate. When a window has no
correlated fetches, `report` marks the signal `unavailable` and states the
uncorrelated fetch count instead of printing a misleading `0.000`. It also
lists the top queries that returned candidates but received no correlated
fetch, distinct from the existing top empty-shortlist list.
It then splits weak matches by what the agent fetched next: queries after
which nothing was fetched (a skill may be missing) and queries whose fetched
skill ranked below first or was not shortlisted (its description may be weak).
See [Use routing data to tune tiers](skill-management.md#use-routing-data-to-tune-tiers).

`report --placement` lists each skill of this machine's vault under its tier,
with its shortlist and fetch counts and last use, and flags MCP-only skills
fetched often and pinned skills with no routed use. See [Use routing data to
tune tiers](skill-management.md#use-routing-data-to-tune-tiers).

`report --by-project` groups resolves and fetches by the `project` label
agents send, with each project's most fetched skills.

A report with no resolves or fetches in the window looks the same as one read
from the wrong place, so `report` then prints a warning on stderr that names
the database, export or server it read. For a database it also looks at every
row, read-only, and says whether its newest record is older than the window
(widen `--since`), dated after it (check the writer's clock), or whether it
holds no records at all. When the local database is read, or a `--db` file
that holds nothing, it suggests where routing may run instead: a shared server
(`--context` or `--server`), or a stdio MCP server in a container or on
another host, whose audit log stays where it runs (`audit export` there, then
`--from`). The JSON report carries what was read as `source`: `{ "kind":
"local" | "db" | "export" | "server", ... }` with the path or the server URL.

`report` also prints a context savings section that compares two setups for
the same vault. A client that loads every skill natively spends tokens at the
start of each session on the name and description of every skill that is not
pinned. With skillmux, the session starts with the `resolve_skill` and
`fetch_skill` tool definitions instead, and each `resolve_skill` call adds a
shortlist. The section reports the native baseline, the tool definition cost,
and the difference at each session start. It also reports the tokens spent on
shortlists in the window, with the average per call, and the tokens of the
`SKILL.md` bodies that were fetched. Fetched bodies are listed apart from the
overhead, because a native client loads the same body when it uses the skill.
`--json` carries the same numbers under `context_savings`.

Token counts are estimates. The method counts ASCII characters at a quarter
token each and every other character at one token, and it can differ from a
real tokenizer by up to 30 percent. Clients use different tokenizers, so a
documented estimate is more honest than an exact figure for one model. Shortlist
and body sizes use the vault as it is now, so a skill edited after the window
shifts them slightly. Numbers are per session start or per window, never per
session, because the HTTP transport is stateless and cannot identify sessions.
`report --db` reads only an audit file, so it has no vault to measure and omits
the section.

`audit export` writes resolve, fetch and attachment rows as JSON lines. The
first line is a header with the format version, the export time, and the
`--since` lower bound (null when every row was exported). Without `--out` the
rows go to stdout. `--out` creates a new file readable only by its owner and
refuses to overwrite one that exists; `--json` prints a row-count summary and
requires `--out`. The command reads the configured `state_dir`, or `--db
<path>`, read-only, and fails rather than create a missing database. It does
not take `--context` or `--server`. Run it where the database lives, such as
inside the container of a stdio deployment, as described in
[Reading audit data from a stdio deployment](deployment.md#reading-audit-data-from-a-stdio-deployment).
A fetch in the window keeps its resolve row even when that resolve is older,
so promotion from the file finds the query. Exports carry raw user queries,
and the command always prints a stderr warning.

`report --from` and `eval promote --from` read an export instead of a
database. A relative `--since` window such as `7d` counts back from the time of
the export, not from now, so a file read later still covers the same window.
When the export starts after the requested window, both commands warn that
they see only the exported rows. `report --from` omits the context savings
section, as `report --db` does.

`audit prune` deletes resolve and fetch rows older than `--older-than` (same
window syntax as `--since`), or `audit.retention_days` from configuration
(default 90; `0` disables pruning). `--dry-run` reports counts without
writing. Non-interactive runs require `--yes`. The server also prunes
automatically once at startup and at most once per 24 hours while running;
manual pruning is for on-demand cleanup or a tighter window.

`eval promote` reads correlated fetches since `--since`, deduplicates them by
normalized query, and writes `{ query, split: "observed", relevant_skill_ids
}` cases to `--out` (or deprecated alias `--target`; default an `eval-observed.json` file under
`state_dir`; never the hand-curated `eval/queries.json` unless given
explicitly). It never rewrites a case for a query already present in the
target file; skipped counts are reported in the summary. Because promoted
cases carry raw user queries, `eval promote` always prints a stderr warning.
Both `--dry-run` and `--yes` behave as elsewhere in the CLI.

### Ranking evaluation (`skillmux eval`)

`skillmux eval` runs each case's query through retrieval and scores where the
relevant skills land, for the lexical lane and for the delivered (hybrid)
ranking. It reports recall@5, recall@10, MRR and nDCG@10.

```sh
# Run the bundled eval/queries.json, or your own case file
skillmux eval
skillmux eval --cases eval/observed.json

# Tune a description: save a report, edit, then compare
skillmux eval --cases my-cases.json --json > before.json
skillmux eval --cases my-cases.json --baseline before.json
```

A case file is a JSON array of `{ query, relevant_skill_ids, split }` objects.
`split` is optional. With a remote context, the CLI reads the file and sends
the cases to the server.

The report scores all judged cases together, and `by_split` scores each split
on its own. Cases without a split are grouped under `unsplit`, together with
any case that names that split. Keep the cases
you tune descriptions against in one split, such as `tune`, and the ones you
check them with in another, such as `holdout`. A change that lifts `tune` but
not `holdout` fits the tuned queries rather than the skill.

`--baseline <report.json>` takes a report written by `skillmux eval --json`
and lists every case whose best relevant rank moved, such as `11 -> 1`. The
rank is the position of the first relevant skill in the delivered ranking, and
`-` means no relevant skill was ranked. Cases are matched by query text, with
whitespace and case ignored. A case found in only one of the runs is listed as
`added` or `removed`. The human output prints the baseline's metrics under
each of this run's, and the JSON output adds `baseline` and `changes`. A
baseline from a version before `--baseline` is refused, since it lacks the
per-case ranks.

---

## Pushing a vault (`skillmux vault push`)

```sh
skillmux vault push --context prod --dry-run
skillmux vault push --context prod --yes
```

This is for a server whose vault has no git remote. If you can host a remote,
set `vault_url` and `vault_pull_interval` on the server instead and push to
that remote; it is simpler and gives you history. See
[Server pulls](configuration.md#server-pulls).

The command reads `vault_path` from your `config.toml` (or `--vault <path>`),
packs every directory named like a skill id plus `skillmux.toml`, and uploads it
with the context's admin token. It lists anything it left out, such as a `.git`
directory or loose files. A symlink in what would be sent stops the command
before anything leaves your machine, and so does a vault with no skills.

The upload replaces the server's skills. A skill that exists there and not in
your vault is deleted, so the command asks for confirmation and needs `--yes`
when it is not run interactively. `--dry-run` has the server validate and scan
the pack and report what it would do, and it changes nothing. The server must
set `server.admin.vault_push.enabled = true`, which is off by default, and it
scans the pack and rejects it at its `fail_on` severity. A rejection prints each
finding and exits 2. A server that pulls its vault from `vault_url` answers
with a conflict and exit code 4. See
[Vault push](configuration.md#vault-push) for the checks the server makes and
the security considerations of enabling it.

## Administrative HTTP API (`/admin/v1/*`)

The HTTP server has two separate surfaces:

| Surface | User | Token | Purpose |
| --- | --- | --- | --- |
| `/health`, `/health/live`, `/health/ready`, `/metrics` | Probes and monitoring | None | Liveness, readiness, version, and counters |
| `/mcp`, `GET /stats`, `GET /status` | AI clients, dashboards, operators | Server token, when `server.auth_enabled` | Resolve and fetch skills, usage statistics, version and retrieval settings |
| `/admin/v1/*` | Operators, through named CLI contexts | Admin token, when `server.admin.enabled` | Inspect and change config, audit prune, evaluation, and vault push |

The server token opens `/mcp`, `/stats` and `/status` and never `/admin/v1/*`.
The admin token passes every tier, so a named context holds only the admin
token and can run every command. A context sends its token when the variable
it names (`--token-env`, `SKILLMUX_ADMIN_TOKEN` by default) has a value, and
sends none otherwise; the server decides, and a refusal names the variable to
set. Named contexts administer the deployed server, not any remote agent skill
directory.

Remote servers expose administrative control endpoints under `/admin/v1/*` when enabled in configuration:

```toml
[server.admin]
enabled = true
token_env = "SKILLMUX_ADMIN_TOKEN"
```

Requests require `Authorization: Bearer <token>` where `<token>` matches the environment variable named by `server.admin.token_env`. `SKILLMUX_HTTP_ADMIN_ENABLED` and `SKILLMUX_HTTP_ADMIN_TOKEN_ENV` set the same two keys from the environment.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/admin/v1/capabilities` | `GET` | Advertises server features (`config_read`, `config_write`, `persistence`) |
| `/admin/v1/config` | `GET` | Returns desired/effective config, sources, and `ETag` revision hash |
| `/admin/v1/config` | `PATCH` | Applies dotted-key updates; requires matching `If-Match` header |
| `/admin/v1/audit/prune` | `POST` | Prunes audit/fetch/admin_audit rows older than cutoff; requires `confirm: true` unless `dry_run: true` |
| `/admin/v1/vault` | `POST` | Replaces the served vault with an uploaded pack (`Content-Type: application/vnd.skillmux.vault-pack`); `?dry_run=1` validates and scans only. Off unless `server.admin.vault_push.enabled` is set |
| `/admin/v1/eval` | `POST` | Runs vault ranking evaluation server-side and returns `EvalReport`; an optional `{ "cases": [...] }` body replaces the bundled cases |
| `/admin/v1/eval/promote` | `POST` | Returns candidate promoted eval cases from the server's audit database; requires `since` |

### Remote command capabilities

Named CLI contexts (`--context <name>` or `--server <url>`) support the following administrative and diagnostic operations:

- `skillmux config` (`show`, `get`, `set`, `validate`, `diff`, `status`): inspect and modify remote server configuration over `/admin/v1/*`.
- `skillmux report --since <window>`: fetches usage and retrieval metrics from the remote server's `GET /stats`.
- `skillmux audit prune [--older-than <window>] [--dry-run] [--yes]`: prunes or dry-run counts audit records on the remote server via `POST /admin/v1/audit/prune`.
- `skillmux vault push [--vault <path>] [--dry-run] [--yes]`: packs the local vault and replaces the server's vault with it via `POST /admin/v1/vault`. See [Pushing a vault](#pushing-a-vault-skillmux-vault-push).
- `skillmux eval`: executes ranking evaluation against the remote server's in-process runtime via `POST /admin/v1/eval`. `--cases` sends the local case file in the request, and `--baseline` compares on the client.
- `skillmux eval promote --since <window>`: fetches promotable candidates from the remote server's audit db via `POST /admin/v1/eval/promote`, dedups against the local fixture file, and writes locally.
- `skillmux doctor`: checks the remote server's three route tiers (`/health/ready`, `/status`, `/admin/v1/config`) one at a time, then compares the server's version and retrieval settings with this client's. It needs no local vault. See [Keeping client and server in step](deployment.md#keeping-client-and-server-in-step).

`doctor` prints failing checks first and ends with a one-line tally. The per-key
`config_source:*` checks collapse into one count by source (`environment`, `toml`,
`default`), so an environment override still shows; pass `--verbose` to list
every key. `--json` always carries every check.

The `embedding_format` check names the embedding preset in use. For a model
without a preset, it lists each prefix and, for local inference, the pooling
that is still on its default. The check is advisory and always passes, because
the defaults can be right. See
[Fine-tuned and other models](configuration.md#fine-tuned-and-other-models).

Run on a host, `doctor` also reports `sync_drift`: a planned-but-never-performed sync naming every agent directory whose contents no longer match what the manifest pins. A machine with no `agents` gets an `agents` note instead. `doctor` omits the check in a container, which serves skills without owning an agent directory.

---

## Color

Interactive terminal output uses color to mark labels and statuses, never whole
sentences, and the words always say the same thing without it:

| Color | Used for |
|-------|----------|
| Bold red | the `error:` label and `scan` `[high]` findings |
| Red | `doctor` failures and an invalid configuration |
| Bold yellow | the `warning:` label |
| Yellow | `scan` `[medium]` findings, agent directories that are `missing` or `unmanaged` |
| Green | `ok` checks, a valid configuration, `managed` agent directories, a clean `scan` |
| Cyan | the `note:` label in `sync` |
| Dim | `scan` `[low]` findings and `--verbose` stack traces |
| Bold | help headings, command names in help, and table headers |

Color is automatic and decided per stream. Normal output is colored only when
stdout is a TTY, and error and warning text only when stderr is a TTY, so
`skillmux install x 2>err.log` writes no escape codes to `err.log`. Color is off
whenever `--no-color` is passed, `NO_COLOR` is set, or the stream is piped or
redirected. `--json` output never includes color codes.

---

## Automation and JSON output (`--json`)

When `--json` or `SKILLMUX_JSON=true` is set, all output is emitted to `stdout` in a stable envelope:

```json
{
  "schema_version": 1,
  "ok": true,
  "context": "local",
  "target": "local",
  "data": { ... },
  "error": null
}
```

The `context` field identifies the execution context (`"local"` or `{ "name": "<context>", "server": "<url>" }`). The `target` field carries identical content but is deprecated; consumers should read `context`. It stays in the payload as a compatibility alias so existing automation keeps parsing, and no removal is planned.

`skillmux init` additionally repeats its payload as deprecated top-level
`command`, `phase`, `dry_run`, `applied`, `plan`, and `result` keys, which
predate this envelope. They carry exactly the same content as `data` and are
kept only so existing automation keeps working. Read `data` instead. The
duplicated keys stay for the same reason as `target` above, and no removal
is planned.

`skillmux scan --format json` is the one exception to the envelope. It
predates this contract and prints a bare `{"scanned": N, "findings": [...]}`
object instead. It is deprecated and warns on stderr, which leaves stdout
parseable for existing consumers. Use the global `--json` for anything new,
and read `data` for the same fields.

### Exit codes

| Code | Meaning | Examples |
|------|---------|----------|
| `0` | Success | Command completed cleanly |
| `2` | Usage / Validation Error | Unknown key, malformed value, missing option, invalid command |
| `3` | Target Unreachable / Unauthenticated | Connection refused, HTTP 401 Unauthorized, HTTP 403 Forbidden |
| `4` | Conflict / Governance Gate | HTTP 409 `CONFIG_REVISION_CONFLICT` or `CONFIG_EXTERNALLY_MANAGED` |

A missing argument or an unrecognized option exits `2` with the problem on the
first line and the command's usage on the next. An unrecognized option also
suggests the closest documented flag. In `--json` mode these errors carry
`code: "USAGE_ERROR"`, with the usage line in `details.usage` (or the
suggested flag in `details.suggestion`). Other failures carry a
semantic code: `VALIDATION_ERROR` for other exit-`2` failures, `TARGET_UNREACHABLE`
for exit `3`, `CONFLICT` for exit `4`, and `COMMAND_FAILED` for anything else.
An unknown command or subcommand is a `USAGE_ERROR` with the closest match in
`details.suggestion`. No error uses an `EXIT_<n>` code any more.

### Discovering commands (`--help --json`)

`skillmux --help --json` prints the command registry in the usual envelope, so
an agent never has to parse the help text. Each command lists its description,
`subcommands`, documented `flags`, full `help` text, and whether it writes:
`writes` is true when every form writes, and `writing_subcommands` names the
subcommands that write when the rest only read. `skillmux <command> --help
--json` describes just that command.

### Built-in management skill

`skillmux init --manage-skill` writes the `skillmux-manage` skill into the vault
and pins it as core. It teaches an agent to use the commands above with
`--json`, run `--dry-run` before writes, and pass `--yes` only after the user
confirms. The text is stamped with the skillmux version, so re-running the
command after an upgrade refreshes it, and `skillmux status` reports
`manage_skill: "stale"` until you do. Interactive `init` offers it.

---

## Shell completions (`skillmux completions`)

Generate tab-completions for `bash`, `zsh`, or `fish`:

```sh
# Bash
skillmux completions bash > ~/.local/share/bash-completion/completions/skillmux

# Zsh
skillmux completions zsh > ~/.zsh/completion/_skillmux

# Fish
skillmux completions fish > ~/.config/fish/completions/skillmux.fish
```

Completion covers commands, subcommands, and flags. After a command, pressing
Tab on a word starting with `-` offers the flags that command documents in its
`--help`, plus `--json`, `--verbose`, `--no-color`, and `--help`. The
`--context`, `--server`, and `--allow-insecure` flags are offered only for the
commands that can target a remote server (`config`, `report`, `audit`, `eval`,
and `doctor`), since the local-only commands reject them. Deprecated flags such
as `scan --format` are accepted but not suggested.
