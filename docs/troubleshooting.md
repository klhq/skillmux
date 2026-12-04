# Troubleshooting

Start with:

```sh
skillmux doctor
skillmux config show
skillmux config validate
```

Add `--json` when you need machine-readable diagnostics.

## Startup without configuration

`skillmux serve` and `skillmux serve --transport http` do not require a config
file or an existing `~/.config/skillmux` directory. If you need a specific
vault, remote inference, or HTTP policy, create a config with `skillmux config
init --vault ~/skills --yes`; otherwise the server uses its defaults. A missing
optional config parent disables live reload until the next server start. For a
malformed watched config, check the reported reload error: the running server
continues with its last known good configuration.

## Docker rejected a CLI command

The server image can inspect and serve a mounted vault, but it cannot manage
agent directories or mutate host configuration. Its help lists the supported
server commands. For `init`, `sync`, install or pin management, model
downloads, contexts, evaluation, project/agent/local-vault
management, or `config init`/`config set`, install and use the host CLI:

```sh
npm install -g @klhapp/skillmux
skillmux <the-command Docker rejected>
```

The rejection exits 2. With `--json`, check
`error.code == "CONTAINER_COMMAND_UNSUPPORTED"`, then use
`error.details.recommended_host_command`; see the
[container command contract](deployment.md#container-command-contract).

## Installation failures

### Standalone executable checksum verification fails

Do not install the downloaded file. Confirm that the command still uses the
pinned release and that the detected architecture is correct:

```sh
uname -m
sha256sum skillmux-linux-amd64
```

Download the file again with the [standalone installation procedure](getting-started.md#standalone-executable).
For GitHub build-provenance verification instead of the published SHA-256
digest, use the [GitHub CLI attestation procedure](getting-started.md#install-with-github-cli-attestation).

### `no native executable for <platform>-<arch>`

The launcher could not find the platform package that carries the executable.
This usually means the install skipped optional dependencies, which is what
`npm install --no-optional` and `npm ci --omit=optional` do. Reinstall without
that flag:

```sh
npm install -g @klhapp/skillmux
```

If the platform genuinely has no published build, install the
[standalone executable](getting-started.md#standalone-executable) for it, or
point `SKILLMUX_BINARY` at an executable you already have.

### `skillmux: command not found` after installation

The standalone installer defaults to `~/.local/bin`. Add it to the shell's
`PATH`, restart the shell, then run `skillmux --version`. Alternatively,
install to a user-writable directory already on `PATH` with
`SKILLMUX_BIN_DIR=/path/on/PATH`; use `sudo install` only when you explicitly
want a system-wide installation.

## Vault failures

### Checkouts are out of date

With `vault_url` set, `skillmux sync` fast-forwards the checkout before it
syncs. It never merges or discards local work, so it reports these as errors,
delivers the checkout already on disk, and exits non-zero:

- uncommitted changes in the vault;
- local commits the remote does not have;
- a detached HEAD, or a branch without an upstream.

The error names the checkout and how to fix it. An unreachable remote only
warns, and while it stays unreachable a detached HEAD or a missing upstream is
not reported. Without `vault_url`, update the checkout with Git yourself, then rerun
`skillmux sync`. A server pulls its own checkout only with
`vault_pull_interval`; see [server pulls](configuration.md#server-pulls).

### Vault path does not exist

Check the effective path and its source:

```sh
skillmux config show
```

Create the directory or initialize config against a populated vault:

```sh
skillmux config init --vault ~/skills --yes
```

`config init` requires at least one valid `SKILL.md`.

### A skill does not appear

Each skill must sit one directory below the vault:

```text
~/skills/<skill-id>/SKILL.md
```

Run:

```sh
skillmux scan ~/skills/<skill-id>
skillmux index
skillmux skill which <skill-id>
```

The scanner reports invalid frontmatter and unreadable content. `skill which`
also reveals local-overlay shadowing.

## Sync failures

### Agent directory has no ownership marker

Skillmux will not change an existing unmarked directory. Adopt it first:

```sh
skillmux init --agent claude-code --dry-run
skillmux init --agent claude-code --yes
```

### Agent directory points to the full vault

Review the smaller pinned set before converting:

```sh
skillmux init --agent claude-code \
  --migrate-full-vault \
  --core code-context \
  --dry-run
```

Apply the same command with `--yes` after checking the plan.

### Unmanaged file collides with a pin

Skillmux preserves unmanaged content in agent directories. Rename or remove the conflicting
entry yourself, then rerun `skillmux sync`.

### Sync does nothing on a new machine

`sync` prints `note: no agents configured in config.toml` when this machine
lists no agents. Add the agents you run:

```sh
skillmux agent add claude-code opencode --yes
```

If a dotfiles manager renders `config.toml`, set `agents` in its template
instead.

### skillmux.toml still has `[targets]`

skillmux moved agent selection out of the shared manifest, and `sync`
refuses a manifest that still has `[targets.*]` tables. Follow
[Migrating from targets](configuration.md#migrating-from-targets): list each
machine's agents in its `config.toml`, move project attachments to
`[project.<group>].agents`, and delete the `[targets.*]` tables.

### A project's skills are missing

Run `skillmux doctor --json` and read the `project_paths` check. It names
paths that do not exist on this machine, remotes with no checkout under
`project_roots`, and listed paths a remote could replace. Then:

- If a group lists remotes and sync warns that no `project_roots` is set, add
  the directories you clone into:
  `skillmux config set project_roots "~/code" --context local`.
- If a directory moved or a repository was renamed, record its remote with
  `skillmux project add-remote <group> <path> --yes`, so the group follows it.
- If a pin lists the directory under `not_approved`, this machine has never
  synced that checkout.

Neither command syncs, and a checkout this machine has not synced before needs
approval, so finish with `skillmux sync --yes`.

### A local-overlay skill cannot be pinned

Core and project pins must exist in the configured `vault_path` checkout. Copy
or commit the skill there before pinning it. Routed lookup can still serve the
overlay.

## Retrieval failures

### Candidates are missing or irrelevant

`resolve_skill` returns ranked candidate summaries for the calling model to
review. If the shortlist is empty (`candidates: []`) or missing an expected skill:

- write a concrete skill description with specific task vocabulary and user intents in `SKILL.md`;
- verify embeddings are active with `skillmux doctor`;
- check the `embedding_format` line in `skillmux doctor`: a model without a
  preset runs with plain input and, locally, mean pooling, which ranks badly
  for models such as Qwen3-Embedding (see
  [Fine-tuned and other models](configuration.md#fine-tuned-and-other-models));
- increase candidate recall depth in `[recall]` (`k_lexical`, `k_vector`, or `k_rerank`);
- compare `acceptance_rate` and `observed_mrr` in `skillmux report` before and
  after a change. To check a description edit against your own cases, run
  `skillmux eval --cases <file> --json > before.json` before the edit and
  `skillmux eval --cases <file> --baseline before.json` after it (see
  [Ranking evaluation](cli.md#ranking-evaluation-skillmux-eval)).

### The report shows no usage

A report with no resolves or fetches in the window warns which database,
export, or server it read, and whether that database holds records outside
the window. Read the usage where routing runs:

- a shared server: `skillmux report --context <name> --since 7d`;
- another database on this machine: `skillmux report --db <path> --since 7d`;
- a stdio server inside a container: run `skillmux audit export --since 7d
  --out usage.jsonl` where its database lives, then `skillmux report --from
  usage.jsonl --since 7d`.

Exports carry raw user queries, so keep the file private.

If `report --by-project` puts most calls under no project, the agents are not
naming one. Let the connection carry the label instead of relying on the
model. For Claude Code, `skillmux project init <path> --name <group> --agent
claude-code --register-mcp --yes` writes a project `.mcp.json` that sets it;
name the existing group, or init creates a new one. It does not replace an
existing `skillmux` entry, so remove that first with `claude mcp remove -s
project skillmux`. Otherwise set `SKILLMUX_PROJECT` for a stdio
server, or send the `X-Skillmux-Project` header or `?project=` to an HTTP
server; see [MCP routing](mcp-routing.md).

### Server reports lexical mode

Lexical mode means Skillmux can query FTS5 but cannot use embeddings. The next
step depends on the installation:

| Installation | Expected action |
| --- | --- |
| Skillmux CLI with local inference | Download the local model and rebuild the index |
| Skillmux CLI on Intel macOS | Expected: no ONNX Runtime exists for that platform. Configure remote embeddings |
| Skillmux server (full image) | Inspect `doctor`, `/health/ready`, or `skill_router_deployment_info` for `image_variant=full`; do not infer it from the tag |
| Skillmux server (slim image) | Configure remote embeddings or keep lexical fallback |

For a Skillmux CLI installation, run:

```sh
skillmux doctor
skillmux models download
skillmux index
```

For remote inference, verify the endpoint, model, dimension, API-key
environment variable, and network path. The slim image does not contain
GTE-small, so `models download` is not its recovery path.

### Reranker is unavailable

Skillmux keeps the hybrid shortlist when a reranker probe or request fails.
Check `inference.reranker.endpoint`, `adapter`, `model`, and the environment
variable named by `api_key_env`.

Use the complete request URL. Skillmux does not append `/rerank` or infer an
adapter from the endpoint.

### Delivered content changed after indexing

Skillmux checks the file before delivery and refreshes stale metadata. If a
skill cannot be parsed during a live edit, the index keeps the previous good
metadata but does not serve stale body bytes. Finish the write with valid
frontmatter and retry.

## HTTP failures

### Another machine cannot connect

The Skillmux CLI binds HTTP to `127.0.0.1`. Set `server.hostname` or
`HTTP_HOSTNAME` to a reachable interface, then restart the server. Docker
binds `0.0.0.0` inside the container, but the host still needs a published
port. Enable authentication before exposing either deployment.

### Browser receives `403`

Add the browser origin to `server.allowed_origins`. The value must match the
request's `Origin` header. Curl and server-to-server clients omit this header
and do not use the CORS list.

### MCP client receives `401`

Confirm `server.auth_enabled = true`, export the environment variable named by
`auth_token_env`, and send `Authorization: Bearer <token>`.

An enabled server with an empty token environment variable returns a server
configuration error rather than accepting an empty token.

### Operator receives `401` from `/admin/v1/*`

Administrative authentication is separate from MCP authentication. Confirm
`server.admin.enabled = true`, export the environment variable named by
`server.admin.token_env`, and configure the named CLI context with that same
environment-variable name:

```sh
export SKILLMUX_PROD_ADMIN_TOKEN="replace-with-admin-token"
skillmux context add prod \
  --server https://skillmux.example.com \
  --token-env SKILLMUX_PROD_ADMIN_TOKEN
skillmux --context prod config status
```

An MCP token for `/mcp` cannot authenticate this request, and the administrative
token cannot authenticate an MCP client. A named context administers the
deployed server configuration only; use Skillmux CLI on the machine that owns
agent directories for `install`, pinning, or `sync`.

### Client receives `429`

The rate limiter rejected the request. Read `Retry-After` and the
`X-RateLimit-*` response headers. Increase `requests_per_minute` only after
checking for a retry loop or shared-token traffic.

## Configuration migration errors

Skillmux rejects removed fields with migration guidance:

- replace obsolete `[thresholds]` table and `inference.thresholds` with `[output]` and `top_k`;
- replace obsolete `output.ambiguous_candidate_limit` with `output.top_k`;
- remove obsolete `inference.calibration` and use `skillmux eval` for ranking evaluation;
- remove `[targets.*]` from `skillmux.toml`, set `agents` in each machine's `config.toml`, and set `[project.<group>].agents`;
- rename `[project.<group>].repos` to `paths`;
- use `skillmux core pin|unpin` instead of removed `manifest pin|unpin`;
- replace legacy reranker base-URL variables with
  `SKILLMUX_RERANK_ENDPOINT` and `SKILLMUX_RERANK_ADAPTER`.

Run `skillmux config validate` after editing TOML.

## Collect diagnostics

For a bug report, include:

```sh
skillmux --help
skillmux config show
skillmux doctor --json
```

Remove tokens, private endpoint credentials, local usernames, and raw audit
queries before posting output. Open an issue at
<https://github.com/klhq/skillmux/issues>.
