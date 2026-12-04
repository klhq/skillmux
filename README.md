<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/klhq/skillmux/main/docs/assets/logo-dark.png">
    <img class="mx-auto" src="https://raw.githubusercontent.com/klhq/skillmux/main/docs/assets/logo-light.png" alt="skillmux" width="400">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/klhq/skillmux/actions/workflows/ci.yml"><img class="inline" alt="CI" src="https://github.com/klhq/skillmux/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/klhq/skillmux/releases/latest"><img class="inline" alt="GitHub release" src="https://img.shields.io/github/v/release/klhq/skillmux"></a>
  <a href="https://www.npmjs.com/package/@klhapp/skillmux"><img class="inline" alt="npm" src="https://img.shields.io/npm/v/@klhapp/skillmux"></a>
  <a href="https://hub.docker.com/r/klhq/skillmux"><img class="inline" alt="Docker pulls" src="https://img.shields.io/docker/pulls/klhq/skillmux"></a>
  <a href="LICENSE"><img class="inline" alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
</p>

<p align="center"><strong>One skill vault. Every AI coding agent. Nothing lost in translation.</strong></p>

Every AI coding agent wants its own skill folder and its own format. Skillmux
manages [`SKILL.md`](https://agentskills.io) collections across all of them
from one place. Keep one **vault source of truth** (the logical skill
collection), pin a small set into native skill directories, and retrieve the
rest through MCP. A **vault checkout** is a physical copy of that collection.
On one machine, `~/skills` can be both the source of truth and its checkout.

For a shared topology, the Git-backed vault source of truth has a checkout on
each agent machine, where the Skillmux CLI creates native pins, and a checkout
on the server, where Skillmux server exposes HTTP MCP. See
[native pins with shared retrieval](docs/deployment.md#native-pins-with-shared-retrieval).

Git carries the vault between checkouts, and Skillmux can drive it. With
`vault_url` set, `skillmux sync` clones the agent machine's checkout or
fast-forwards it. A server can pull its own checkout on an interval. When
the vault has no git remote, a server that enables
`server.admin.vault_push` can receive `skillmux vault push`, which replaces
the server's skills with the local vault's. Skillmux never
merges, rebases, or pushes to the vault's git remote; see
[vault remote](docs/configuration.md#vault-remote).

The same Skillmux CLI manages native skills and can serve local stdio MCP.
Most individual users need only the CLI. Add Docker when you need a shared or
always-on HTTP service.

`skillmux serve` starts local stdio without a config file. `skillmux serve
--transport http` likewise starts on loopback with safe defaults; create a
config only when you need to customize the vault, inference, or server policy.
See [Configuration](docs/configuration.md#machine-config-bootstrap) and
[Deployment](docs/deployment.md) for those next steps.

Choose a setup by the job:

1. Need native skills or local MCP for one agent? Install the **Skillmux CLI**.
2. Want a single file and no package manager? Download the **standalone
   executable**; it is the same Skillmux CLI.
3. Need one shared HTTP MCP service? Deploy the **full image**, the
   self-contained default with GTE-small.
4. Already have remote embeddings, or intentionally want lexical-only
   retrieval? Use the **slim image**; see [Deployment](docs/deployment.md).

For native pins and shared retrieval, run the Skillmux CLI on the machines that own
   agent directories and one shared server for routed retrieval. MCP-only
clients connect over HTTP and do not need the Skillmux CLI.

Server images serve their vault checkout and never manage host agent
directories. Keep that checkout current with the server's own pull, with
`skillmux vault push`, or with your deployment process.
If a server image rejects a management command, its error names the host CLI
command to run; see the [container command contract](docs/deployment.md#container-command-contract).

## One vault source of truth, three ways to use it

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
    <img src="docs/assets/architecture-light.svg" alt="Three ways to use Skillmux: manage native skills, add local MCP retrieval, or run a shared MCP service" width="100%">
  </picture>
</p>

“Local” describes where Skillmux runs. “Local inference” means the embedding
model runs in the Skillmux process. Both stdio and HTTP expose the same
`resolve_skill` and `fetch_skill` MCP tools.

## Install the CLI

Skillmux ships as a native executable, so there is no runtime to install
alongside it. Any of these works on macOS, Linux, and Windows:

```sh
npm install -g @klhapp/skillmux
bun add -g @klhapp/skillmux
npx @klhapp/skillmux --help
```

Installing pulls exactly one platform-specific executable through
`optionalDependencies`, so you download the build for your machine and not the
other four. Native skill sync needs permission to create directory symlinks
on Windows.

Local embedding inference is included on every platform except Intel macOS.
See [platform support](docs/getting-started.md#platform-support) for what that
costs and why.

You can also install a standalone executable and skip package managers
entirely. Every release attaches one per platform. This path needs no GitHub
CLI. It selects the right Linux or macOS build for your architecture,
downloads the pinned `v1.20.4` release, and verifies the SHA-256 digest
published for that release:

```sh
version=v1.20.4
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64|Linux-amd64) asset=skillmux-linux-amd64; sha256=0d00517f55b3e28fc8eab421c7fb21e750f2a8c04ce33e6718e794a19672715b ;;
  Linux-aarch64|Linux-arm64) asset=skillmux-linux-arm64; sha256=2fed102f6a9f03f7cd014a6f9c0995ff2e6eaf0a739a9bd46d6ef4c779b8c8a3 ;;
  Darwin-arm64) asset=skillmux-darwin-arm64; sha256=b7b6385efd50f0cf344e281e08d01111b7127133eab82b992ee227043a496145 ;;
  Darwin-x86_64) asset=skillmux-darwin-x64; sha256=76141aafd1776b832416c24440200f6ef2aab84c6bc12d6f3e0acb7b8ed1ff16 ;;
  *) echo "Unsupported platform: $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
bin_dir="${SKILLMUX_BIN_DIR:-$HOME/.local/bin}"
curl --fail --location --output "$asset" "https://github.com/klhq/skillmux/releases/download/$version/$asset"
if command -v sha256sum >/dev/null 2>&1; then
  printf '%s  %s\n' "$sha256" "$asset" | sha256sum --check -
else
  printf '%s  %s\n' "$sha256" "$asset" | shasum -a 256 --check -
fi
mkdir -p "$bin_dir"
install -m755 "$asset" "$bin_dir/skillmux"
```

macOS ships `shasum` instead of `sha256sum` and its `install` lacks GNU's `-D`
flag, so the snippet detects the former and creates the target directory
itself instead of relying on the latter. On Windows, use one of the
package-manager installs above, or download `skillmux-win32-x64.exe` directly
from the [release page](https://github.com/klhq/skillmux/releases/tag/v1.20.4).

Ensure `~/.local/bin` is on `PATH`. To install system-wide, explicitly choose
the target: `sudo install -m755 "$asset" /usr/local/bin/skillmux`. For GitHub
build-provenance verification, use the [attested GitHub CLI procedure](docs/getting-started.md#install-with-github-cli-attestation).
See [Deployment](docs/deployment.md) for the full and slim images of Skillmux
server.

## Quick starts

Skillmux uses `~/skills` as its default vault:

```text
~/skills/
└── csv-formatter/
    └── SKILL.md
```

### Manage native skills

Run the setup planner, then verify its managed links:

```sh
skillmux init
skillmux sync
skillmux doctor
```

The planner detects agents, asks which skills belong in the core tier, and
shows every write before confirmation. Use explicit flags for automation:

```sh
skillmux init \
  --agent claude-code \
  --agent codex \
  --core csv-formatter \
  --dry-run

skillmux init \
  --agent claude-code \
  --agent codex \
  --core csv-formatter \
  --yes
```

`init` records the agents in `agents` in `config.toml`. Core pins apply to
each configured agent's directory and stay capped at 25 skills, or at
`[core].limit` when the manifest sets one. Add
project-specific skills from a repository root:

```sh
skillmux project init
```

### Add local MCP retrieval

Prefetch the default GTE-small model, index the vault, and start stdio MCP:

```sh
skillmux models download
skillmux index
skillmux doctor
skillmux serve
```

The model cache lives at `~/.cache/skillmux/models`. If you skip the prefetch,
Skillmux downloads the model when local inference first needs it.

### Run a shared MCP service

The full image includes GTE-small and serves Streamable HTTP on `/mcp`:

```sh
docker run -d \
  --name skillmux \
  -v ~/skills:/vault:ro \
  -v skillmux-data:/data \
  -p 3000:3000 \
  ghcr.io/klhq/skillmux:latest
```

Use `ghcr.io/klhq/skillmux:latest-slim` when you want remote embeddings or
lexical fallback instead of a bundled model. Docker Hub mirrors both variants
under `docker.io/klhq/skillmux`.

The [getting-started guide](docs/getting-started.md) provides complete recipes
for all three setups.

### HTTP surfaces

| Surface | User | Token | Purpose |
| --- | --- | --- | --- |
| `/health`, `/health/live`, `/health/ready`, `/metrics` | Probes and monitoring | None | Liveness, readiness, version, and counters |
| `/mcp`, `GET /stats`, `GET /status` | AI clients, dashboards, operators | Server token, when `server.auth_enabled` | Resolve and fetch skills, usage statistics, version and retrieval settings |
| `/admin/v1/*` | Operators, through named CLI contexts | Admin token, when `server.admin.enabled` | Inspect and change config, audit prune, evaluation, and vault push |

Agents hold the server token, which never reaches `/admin/v1/*`. The admin
token passes every tier, so an operator's context needs only that one. Keep the
two tokens different. Named CLI contexts administer the deployed server
only. They never install, pin, synchronize, or otherwise manage skill
directories on remote agent machines. See [Deployment](docs/deployment.md#http-surfaces)
for configuration and examples.

## Add and inspect skills

Install a skill from a Git repository:

```sh
skillmux install owner/repo
skillmux install owner/repo/path/to/skill
```

Skillmux validates `SKILL.md` and scans candidate content before copying it
into the vault, then asks before writing. Pass `--yes` to approve up front;
a non-interactive run needs it, because `install` refuses to write unattended.

A high-severity finding aborts the install by default. `--fail-on
low|medium|high|none` moves that threshold, and it names the lowest severity
that still aborts, so a lower value is stricter: `low` aborts on low, medium
and high, while `none` installs despite any finding.

Useful management commands:

```sh
skillmux scan ~/skills
skillmux outdated
skillmux core pin csv-formatter --yes
skillmux project pin my-project code-context --yes
skillmux project add-remote my-project ~/code/my-project --yes
skillmux skill which csv-formatter
skillmux report --since 30d --placement
skillmux report --since 30d --by-project
```

`core pin` and `project pin` sync themselves. A project group can name its
repository by git remote, so it follows the checkout through renames and onto
other machines; run `skillmux sync` after `add-remote` to link the checkouts
it finds. The
report shows which skills agents actually fetch, per tier and per project, so
you can decide what to pin.

Read [Managing skills](docs/skill-management.md) for directory ownership, project groups, local overrides, recovery, and reporting.

## MCP retrieval

Register it with an MCP client:

```json
{
  "mcpServers": {
    "skillmux": {
      "command": "skillmux",
      "args": ["serve"]
    }
  }
}
```

Skillmux exposes two tools:

| Tool | Input | Result |
| --- | --- | --- |
| `resolve_skill` | Natural-language task description | A ranked shortlist of candidates |
| `fetch_skill` | Exact `skill_id` | The current `SKILL.md` body, SHA-256 digest, and supporting-file paths |

Skillmux uses the best available capability:

1. SQLite FTS5 provides lexical retrieval and offline fallback.
2. Local or remote embeddings add semantic recall.
3. An optional reranker scores and reorders candidates.

Skillmux returns a ranked shortlist and lets the calling model choose. Endpoint failures degrade to a healthy lower retrieval mode instead of taking the MCP server down.

Read [MCP routing](docs/mcp-routing.md) for transports, client instructions, retrieval modes, and the wire contract.

## Supported agents

| Agent | Native skill delivery | `init --register-mcp` |
| --- | --- | --- |
| Claude Code (`claude-code`) | `~/.claude/skills` | Yes |
| Codex (`codex`) | `$CODEX_HOME/skills` or `~/.codex/skills` | Yes |
| Pi (`pi`) | Shared `~/.agents/skills` | Yes |
| Amp (`amp`) | Shared `~/.agents/skills` | Local stdio only |
| OpenCode, GitHub Copilot, Windsurf, Goose, Hermes, DeepSeek Harness, OpenClaw, Cursor, Factory Droid, Junie, Roo Code, omp | Shared `~/.agents/skills` | No, register in the agent |
| Grok Build (`grok-build`) | `~/.grok/skills` | No, register in the agent |
| Kiro (`kiro`) | `~/.kiro/skills`, IDE only | No, register in the agent |
| Antigravity (`antigravity`) | `~/.gemini/config/skills` | No, register in the agent |

[Concepts](docs/concepts.md#agents) lists every agent ID. Other tools are not
supported yet; each new one needs an entry in the agent registry. Skillmux preserves existing instruction files and unmanaged content
in agent directories. Run `skillmux init --dry-run` to inspect every planned filesystem change.

## Guarantees

- **Controlled sources:** pins come from the configured vault checkout, while routed delivery follows the configured overlay order.
- **Scoped writes:** management commands write only to documented config, vault, state, and adopted agent directories.
- **Managed ownership:** sync removes only entries recorded in the directory's `.skillmux` marker.
- **Current bytes:** MCP delivery hashes the file on disk and never serves a stale indexed body.
- **Graceful retrieval:** embedding and reranker failures fall back without hiding the active capability.
- **Auditable decisions:** each `resolve_skill` call records its query, retrieval capability, candidates, scores, and latency in the state database.

## Documentation

Start with the [documentation hub](docs/README.md).

| Guide | Covers |
| --- | --- |
| [Getting started](docs/getting-started.md) | Native management, local MCP, and shared-service recipes |
| [Concepts](docs/concepts.md) | Delivery tiers, deployment topologies, retrieval modes, and ownership |
| [Managing skills](docs/skill-management.md) | Install, scan, pin, sync, report, overlays, and recovery |
| [MCP routing](docs/mcp-routing.md) | Tools, ranked candidate retrieval, transports, fallback, and integrity |
| [Deployment](docs/deployment.md) | Docker, container command boundaries, HTTP surfaces and auth, CORS, rate limits, and comparable CLI, health, and metrics status |
| [Configuration](docs/configuration.md) | Machine config, inference, HTTP surfaces, manifests, overlays, and container read-only configuration |
| [CLI reference](docs/cli.md) | Host and container command surfaces, administrative contexts, automation, JSON output, and exit codes |
| [Ranked-shortlist migration](docs/ranked-shortlist-migration.md) | Upgrade guide for the ranked-only contract |
| [Troubleshooting](docs/troubleshooting.md) | `doctor`, deployment identity, common failures, and migration notes |
| [MCP schema](docs/schema.json) | JSON Schema 2020-12 tool contract |

## Development

Skillmux uses Bun for development:

```sh
bun install --frozen-lockfile
bun test
bun run build
```

Read [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow and [SECURITY.md](SECURITY.md) for vulnerability reporting.

## License

[MIT](LICENSE)
