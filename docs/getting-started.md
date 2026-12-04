# Getting started

Skillmux supports three setup paths. Pick the result you want before choosing
an installation.

```mermaid
flowchart LR
    Q{What do you need?}
    Q -->|Managed links in agent skill directories| A[Manage native skills]
    Q -->|Local stdio MCP| B[Add local MCP retrieval]
    Q -->|Streamable HTTP MCP for several clients| C[Run a shared MCP service]
    A --> A1[Skillmux CLI]
    B --> B1[Skillmux CLI]
    C --> C1[Skillmux server, full image]
```

| Goal | Skill delivery | Recommended installation |
| --- | --- | --- |
| [Manage native skills](#manage-native-skills) | Managed links in agent skill directories | Skillmux CLI |
| [Add local MCP retrieval](#add-local-mcp-retrieval) | Local stdio MCP | Skillmux CLI |
| [Run a shared MCP service](#run-a-shared-mcp-service) | Streamable HTTP MCP | Skillmux server (full image) |

Native management and local MCP retrieval can run together. Complete both
recipes if you want pinned skills plus on-demand access to the rest of the
vault.

## Install the CLI

Skillmux ships as a native executable for each supported platform, so no
runtime needs to be present. Use whichever package manager you already have:

```sh
npm install -g @klhapp/skillmux
bun add -g @klhapp/skillmux
npx @klhapp/skillmux --help
```

The package declares one `optionalDependencies` entry per platform, each
marked with its `os` and `cpu`. npm and bun install the single entry that
matches the current machine and skip the rest, so an install fetches one
executable rather than five.

Native skill sync needs permission to create directory symlinks on Windows.

### Platform support

| Platform | Executable | Local embedding inference |
| --- | --- | --- |
| macOS Apple Silicon | Yes | Yes |
| macOS Intel | Yes | No, lexical recall only |
| Linux x86-64 | Yes | Yes |
| Linux ARM64 | Yes | Yes |
| Windows x86-64 | Yes | Yes |

Intel macOS is the one gap, and it is not a deliberate one. `onnxruntime-node`
stopped shipping its Intel macOS binding in the 1.23 series, so there is no
ONNX Runtime to embed for that platform. Everything else works there; only the
embedding lane falls back to lexical recall. Configure
[remote inference](configuration.md) if you need ranked retrieval on an Intel
Mac. Skillmux detects the binding at build time rather than consulting a fixed
list, so the platform regains local inference as soon as upstream restores it.

### Standalone executable

Every release also attaches one executable per platform, which skips package
managers entirely. This example selects the right Linux or macOS build for
your architecture, downloads the pinned `v1.20.4` release, verifies the
SHA-256 digest published for that release, and installs to the user-writable
default `~/.local/bin`:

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
itself instead of relying on the latter. On Windows, install with npm, bun, or
npx instead, or download `skillmux-win32-x64.exe` directly from the
[release page](https://github.com/klhq/skillmux/releases/tag/v1.20.4).

Ensure `~/.local/bin` is on `PATH`. To use another user-writable location, set
`SKILLMUX_BIN_DIR` before the command. A system-wide installation is an
explicit choice: `sudo install -m755 "$asset" /usr/local/bin/skillmux`.

### Install with GitHub CLI attestation

If you want GitHub build-provenance verification, use the GitHub CLI instead.
This keeps the same pinned release and user-writable install location:

```sh
version=v1.20.4
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64|Linux-amd64) asset=skillmux-linux-amd64 ;;
  Linux-aarch64|Linux-arm64) asset=skillmux-linux-arm64 ;;
  Darwin-arm64) asset=skillmux-darwin-arm64 ;;
  Darwin-x86_64) asset=skillmux-darwin-x64 ;;
  *) echo "Unsupported platform: $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
bin_dir="${SKILLMUX_BIN_DIR:-$HOME/.local/bin}"
mkdir -p "$bin_dir"
gh release download "$version" --repo klhq/skillmux --pattern "$asset" --dir "$bin_dir"
gh attestation verify "$bin_dir/$asset" --repo klhq/skillmux
install -m755 "$bin_dir/$asset" "$bin_dir/skillmux"
```

Every installation path delivers the same executable and the same commands.

## Prepare a vault checkout

Skillmux defaults to the `~/skills` vault checkout. Each direct child directory
represents one skill:

```text
~/skills/
├── code-context/
│   └── SKILL.md
└── csv-formatter/
    ├── SKILL.md
    └── references/
```

Each `SKILL.md` needs valid Agent Skills frontmatter. With the Skillmux CLI,
you can install a skill from Git:

```sh
skillmux install owner/repo
skillmux install owner/repo/path/to/skill
```

`install` scans the skill, shows what it found, and asks before writing to
the vault. Add `--yes` to approve up front, which a non-interactive run
requires. See [Managing skills](skill-management.md#install-from-git).

Or create a small skill:

```sh
mkdir -p ~/skills/csv-formatter
cat > ~/skills/csv-formatter/SKILL.md <<'EOF'
---
name: CSV Formatter
description: Convert CSV or spreadsheet data into clean Markdown tables.
---

# CSV Formatter

Read the first row as headers. Right-align numbers and left-align text.
EOF
```

Run `skillmux scan ~/skills` before adopting an existing collection.

## Manage native skills

Run the guided setup on the machine that owns the agent skill directories:

```sh
skillmux init
```

The planner:

1. validates the vault;
2. detects agents from filesystem evidence;
3. asks which skills belong in the core tier;
4. shows the config, agent, instruction, and sync plan;
5. applies the plan after confirmation.

Skillmux writes machine config, including your `agents`, under
`~/.config/skillmux`, stores tier policy in the configured vault checkout's
`skillmux.toml`, and records its entries in each agent directory's `.skillmux`
marker. It preserves unmanaged files and existing
instruction text.

Use explicit flags for automation:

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

Verify native delivery:

```sh
skillmux sync
skillmux doctor
skillmux skill which csv-formatter
```

Repeated syncs are idempotent. Add project-specific skills from a repository
root:

```sh
skillmux project init
```

The noninteractive form accepts repeatable agent and skill flags:

```sh
skillmux project init ~/code/my-project \
  --name my-project \
  --agent claude-code \
  --agent codex \
  --skill code-context \
  --yes
```

To have the group follow the repository rather than one directory, tell this
machine where it clones projects, then record the repository's remote:

```sh
skillmux config set project_roots "~/code" --context local
skillmux project add-remote my-project ~/code/my-project --yes
skillmux sync --yes
```

`add-remote` only records the remote, so the sync links the checkouts it
finds.

Continue with [Managing skills](skill-management.md) for pinning, directory
ownership, overlays, recovery, and using routing data to decide what to pin.

## Add local MCP retrieval

Run this recipe on the same machine as the MCP client. The default inference
configuration uses quantized GTE-small embeddings on CPU.

Prefetch the model, build the index, and check readiness:

```sh
skillmux models download
skillmux index
skillmux doctor
```

The model cache lives at `~/.cache/skillmux/models`. If you skip
`models download`, Skillmux downloads the model when local inference first
loads it.

Start the stdio server:

```sh
skillmux serve
```

Register it with your MCP client:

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

The client launches the process and closes it with the MCP session. Continue
with [MCP routing](mcp-routing.md) for client behavior and ranked candidate retrieval.

For `claude-code` and `codex`, `skillmux init --register-mcp` runs this
registration for you via the agent's own CLI instead of editing config by
hand — see [Setup planner](cli.md#setup-planner-skillmux-init). To register a
shared HTTP server instead of a local process, see
[Connect to a shared HTTP server](cli.md#connect-to-a-shared-http-server).

## Run a shared MCP service

Use the full image when you want local embeddings without configuring an
external inference endpoint:

```sh
docker run -d \
  --name skillmux \
  -v ~/skills:/vault:ro \
  -v skillmux-data:/data \
  -p 3000:3000 \
  ghcr.io/klhq/skillmux:latest
```

The full image includes GTE-small and is the shared-service default. The slim
image is an advanced option for configured remote embeddings or intentional
lexical-only retrieval; it contains no model files. Neither image includes a
local reranker. Configure remote embeddings on slim when you need hybrid
retrieval. Docker Hub publishes the same tags under `docker.io/klhq/skillmux`.

Check the service:

```sh
curl http://127.0.0.1:3000/health/ready
```

Register `http://127.0.0.1:3000/mcp` as a Streamable HTTP MCP endpoint. Enable
authentication before exposing the service beyond a trusted host. Continue
with [Deployment](deployment.md) for remote inference, network policy,
monitoring, and backups.

The server keeps its two HTTP surfaces separate:

| Surface | User | Token | Purpose |
| --- | --- | --- | --- |
| `/health`, `/health/live`, `/health/ready`, `/metrics` | Probes and monitoring | None | Liveness, readiness, version, and counters |
| `/mcp`, `GET /stats`, `GET /status` | AI clients, dashboards, operators | Server token, when `server.auth_enabled` | Resolve and fetch skills, usage statistics, version and retrieval settings |
| `/admin/v1/*` | Operators, through named CLI contexts | Admin token, when `server.admin.enabled` | Inspect and change config, audit prune, evaluation, and vault push |

Configure separate server and admin tokens. Agents get the server token, which
never reaches `/admin/v1/*`; the admin token passes every tier. Named CLI contexts can administer this deployed server,
but cannot install, pin, synchronize, or otherwise manage skill directories on
remote agent machines. See [Deployment](deployment.md#http-surfaces).

Manage the mounted vault on the host. A retrieval-only container should mount
it read-only.

## Combine native pins with shared retrieval

Use this topology when users need native core or project pins and also one
shared MCP endpoint. Keep one Git-backed vault source of truth. A vault
checkout is its physical copy; on one machine, `~/skills` can be both:

- each machine that owns agent skill directories keeps its own checkout and
  runs the Skillmux CLI for `init`, pinning, and `sync`;
- the shared server mounts its own checkout and serves routed retrieval over
  HTTP;
- MCP-only clients connect to the shared server and do not need the CLI.

Git carries the vault between checkouts. Set `vault_url` on each agent
machine so `skillmux sync` clones or fast-forwards its checkout, and let the
server pull its own with `vault_pull_interval`. When the vault has no git
remote, enable `server.admin.vault_push` on the server and push to it with
`skillmux vault push`, which replaces its skills with the local vault's. See
[Deployment](deployment.md#native-pins-with-shared-retrieval).

## Next steps

- [Concepts](concepts.md) explains delivery, deployment, and inference terms.
- [Managing skills](skill-management.md#use-routing-data-to-tune-tiers) shows
  how to read usage reports and decide what to pin.
- [Configuration](configuration.md) documents local and remote inference.
- [Troubleshooting](troubleshooting.md) lists common `doctor`, model, and
  transport failures.
