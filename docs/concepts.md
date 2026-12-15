# Concepts

Skillmux separates three decisions:

| Decision | Choices |
| --- | --- |
| Skill delivery | Native core/project pins or routed MCP retrieval |
| Process location | On the agent machine or as a shared HTTP service |
| Packaging | Skillmux CLI installation or Skillmux server deployment |

Retrieval capability is a fourth, independent concern: lexical, hybrid,
reranked, or exact retrieval.

These decisions are independent. A local CLI can manage native pins and serve
stdio MCP at the same time. A shared service uses HTTP MCP and can run local or
remote inference.

## Vault source of truth and checkouts

A **vault source of truth** is the logical skill collection for Skillmux. Each
direct child directory represents one skill and contains a `SKILL.md`. A
**vault checkout** is a physical copy of that collection on a machine.

The default vault checkout path is `~/skills`. Set `vault_path` in
`~/.config/skillmux/config.toml` when its checkout lives elsewhere. On one
machine, `~/skills` can be both the vault source of truth and its checkout.
In a shared topology, use a Git-backed vault source of truth, a checkout on
each agent machine for the Skillmux CLI, and a checkout on the server for
Skillmux server. Git carries the vault between them. With `vault_url` set,
`skillmux sync` clones or fast-forwards the agent machine's checkout, a server
with `vault_pull_interval` pulls its own, and a server whose vault has no git
remote can enable `server.admin.vault_push` to receive `skillmux vault push`,
which replaces its skills with the local vault's. Skillmux never merges, rebases, or
pushes to the vault's git remote.

Skillmux commands interact with the configured vault checkout in two ways:

- management commands such as `install` and explicit config operations write
  to documented paths;
- MCP retrieval reads skill content and stores indexes and audit records under
  `state_dir`.

MCP delivery reads the current file bytes. It does not copy an indexed
`SKILL.md` body from the state database.

## Delivery tiers

Skillmux applies three policies to one vault checkout:

| Tier | Scope | Delivery |
| --- | --- | --- |
| Core | Each configured agent on this machine | Native agent skill directory |
| Project | Selected project paths and agents | Project-local native skill directory |
| Routed | Full indexed vault | MCP on demand |

Core and project skills are **pinned**. `skillmux sync` creates managed
symlinks for them. Routed skills stay in the vault until an MCP client asks for
one.

One skill can serve different roles across machines or projects, but the
shared manifest prevents conflicting core and project assignments. Core stays
capped at 25 skills by default to protect agent startup context. Raise or lower that with
`limit` under `[core]` in the manifest.

Delivery tiers do not select a deployment. A local Skillmux process can serve
routed skills over stdio, while a shared Skillmux process can serve its server
checkout over HTTP.

## Deployment topologies

```mermaid
flowchart TD
    V[Git-backed vault source of truth]
    V -->|agent checkout| CLI[Skillmux CLI]
    V -->|server checkout| SRV[Skillmux server]
    CLI --> NM[Native management: filesystem links]
    CLI --> LM[Local MCP: stdio]
    SRV --> SM[Shared MCP: Streamable HTTP]
```

| Topology | Process location | Transport | Typical installation |
| --- | --- | --- | --- |
| Native management | Agent machine | Filesystem links | Skillmux CLI |
| Local MCP | Beside one client | stdio | Skillmux CLI |
| Shared MCP | Server or container host | Streamable HTTP | Skillmux server (full image) |

The **Skillmux CLI** is one native executable per platform, installed through
npm, bun, or a direct download; every path exposes the same commands. The **full image** is the
default Skillmux server deployment. The **slim image** is an
advanced variant for configured remote embeddings or intentional lexical-only
retrieval. The CLI can also serve HTTP, and Docker can serve stdio for clients
that support a container command. Those combinations use the same MCP tools;
the table lists the shortest setup for each use case.

### HTTP surfaces

An HTTP server has two separate surfaces:

| Surface | User | Token | Purpose |
| --- | --- | --- | --- |
| `/health`, `/health/live`, `/health/ready`, `/metrics` | Probes and monitoring | None | Liveness, readiness, version, and counters |
| `/mcp`, `GET /stats`, `GET /status` | AI clients, dashboards, operators | Server token, when `server.auth_enabled` | Resolve and fetch skills, usage statistics, version and retrieval settings |
| `/admin/v1/*` | Operators, through named CLI contexts | Admin token, when `server.admin.enabled` | Inspect and change config, audit prune, evaluation, and vault push |

The server token protects `/mcp`, `/stats` and `/status`, and the admin token
protects `/admin/v1/*`. The admin token also passes the server-token tier, so an
operator needs one token, while an agent's token never grants admin rights. A named CLI context is an operator connection to the deployed server,
not a way to manage skill directories on remote agent machines. The server
and its full/slim images never manage host agent directories. See
[Deployment](deployment.md#http-surfaces).

The full image bundles GTE-small. The slim image contains no model
files, so it uses configured remote embeddings or lexical fallback. The CLI
downloads and caches GTE-small when local inference first loads it;
`skillmux models download` prefetches it. Neither Skillmux server image
bundles a local reranker; configure one remotely when needed.

## Agents

An **agent** is a supported product name such as `claude-code` or `codex`.
Each machine lists the agents it runs in `agents` in its own `config.toml`.
Skillmux maps each agent to the product's skill directory and safe
instruction-file conventions:

| Agent | Directory |
| --- | --- |
| `claude-code` | `~/.claude/skills` |
| `codex`, `opencode`, `github-copilot`, `windsurf`, `goose`, `hermes`, `pi`, `deepseek-harness`, `openclaw`, `cursor`, `amp`, `factory-droid`, `junie`, `roo-code`, `omp`, `antigravity` | `~/.agents/skills` |
| `grok-build` | `~/.grok/skills` |
| `kiro` | `~/.kiro/skills` (IDE only) |

Several agents read `~/.agents/skills`, so Skillmux syncs that directory once
however many of them you list. You name agents, never directories, which keeps
one owner per directory on every machine.

The rule behind the table is that every agent sees each skill exactly once.
Codex also reads `$CODEX_HOME/skills` and Antigravity also reads
`~/.gemini/config/skills`, but both read `~/.agents/skills` too, and Codex lists a
skill found in two of its directories twice. So Skillmux writes the shared
directory for every agent that reads it, and an agent's own directory only when
it cannot, as with Claude Code. The same holds in a checkout: project pins go to
`.agents/skills` and `.claude/skills`, the two directories those agents read
there. Antigravity reads nothing else in a checkout.

A directory an older Skillmux wrote and this one no longer does, such as
`~/.codex/skills` or a checkout's `.codex/skills`, is retired: `sync` and
`project sync` remove the links and unedited copies they put there, and the
directory too once it is empty. `doctor` reports a retired directory that still holds them, a skill an
agent would load twice, and a managed directory no configured agent is synced
to, which would otherwise keep serving old skills without a word. The shared vault manifest describes
skills and projects and holds no hostnames or directory paths.

## Ownership markers

Each managed agent directory contains a `.skillmux` marker. The marker records
the directory's owner, vault, schema version, and entries created by Skillmux.
A project pin directory's marker also records a hash of each copy.

Sync removes only recorded entries. It refuses to adopt an unmarked directory,
overwrite unmanaged collisions, or treat a local overlay marker as an agent
directory marker. A marker written under an old hand-picked target name
belongs to the same directory, and the next sync rewrites the name in place.

Run `skillmux init --dry-run` before changing an agent directory. Read
[Managing skills](skill-management.md#directory-ownership-and-recovery) before
undoing an adopted directory.

## Project groups

A project group connects:

- the project's checkouts, named by path, by git remote, or both;
- a set of skill IDs;
- the agents that should see those skills.

Skillmux materializes each group inside the project, at each agent
directory's path relative to your home directory, for example
`<project>/.claude/skills`. A shared `skillmux.toml` can list checkout paths
from several machines. Sync skips paths that do not exist on the current
machine, and pins the group only into directories that this machine's own
agents read.

Pins are copies of the vault's skills, while agent directories under your home
hold links into the vault. Antigravity does not load a skill in a checkout that
links outside that checkout, and a copy also works in a container that mounts
the checkout without the vault. A copy does not follow the vault on its own:
`sync` or `project sync` replaces it when the vault's skill changes, and
`doctor` reports a pin that has fallen behind. The marker records a hash of
each copy, so a copy someone edited in the checkout is reported and left as it
is, pinned or not. Delete it to get the vault's version back.

A remote such as `github.com/acme/billing` names the repository rather than a
directory. Each machine lists the directories it clones into as
`project_roots` in its own `config.toml`, and sync finds the checkouts of each
remote under them. The group then survives a renamed directory and a different
layout on another machine. One checkout can belong to several groups, and its
directory holds the union of their skills.

Agents can name the project they work in when they call `resolve_skill` and
`fetch_skill`, or the MCP connection can carry it. `skillmux report
--by-project` then shows which skills each project uses, which is how you
decide what a group should pin.

## Local vault overlays

`local_vault_paths` layer machine-specific skill copies over the configured
vault checkout. Skillmux checks overlay paths in order, then falls back to
`vault_path`.

Use overlays for work in progress or machine-specific variants. Keep portable
core and project pins in the configured vault checkout because another machine
may not have the overlay.

## Inference and retrieval capabilities

Inference location and deployment location use separate settings. Local
inference runs GTE-small inside the Skillmux process. Remote inference calls
configured embedding and reranker endpoints. Either inference choice can back
an HTTP MCP deployment.

Skillmux reports the active retrieval capability:

| Capability | Behavior |
| --- | --- |
| `lexical` | SQLite FTS5 and BM25 produce an ordered shortlist |
| `hybrid` | Reciprocal-rank fusion combines lexical and embedding results |
| `reranked` | A configured reranker reorders the fused candidates |
| `exact` | An exact skill ID resolves directly |

A reranker scores and reorders the fused candidates. Reranking does not classify
outcomes or filter by score thresholds; Skillmux delivers the top-ranked candidates
directly to the calling model.

## Ranked shortlist retrieval

`resolve_skill` always returns a ranked candidate list:

- each candidate contains a `rank`, `skill_id`, `description`, and a nullable `score`;
- `top_k` controls the maximum candidate count returned, bounded by `output.max_top_k`;
- if no candidates match the query, `resolve_skill` returns an empty list (`candidates: []`);
- the calling model reviews the candidate shortlist and calls `fetch_skill` with the chosen `skill_id` to retrieve complete instructions.

Embedding or reranker failures reduce the active capability and return
structured degradation metadata. Vault and index failures make the server
unready because Skillmux can no longer guarantee valid retrieval.
