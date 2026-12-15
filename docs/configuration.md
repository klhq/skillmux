# Configuration

Skillmux manages one configured vault checkout and defaults to FTS5 plus
GTE-small running in the Skillmux process. The vault source of truth is the
logical collection; a vault checkout is its physical copy. Most users need no
config file.

Deployment and inference use separate terms:

- **local deployment**: Skillmux runs beside a client, usually over stdio;
- **shared deployment**: Skillmux serves clients over HTTP;
- **local inference**: the Skillmux process runs the embedding model;
- **remote inference**: Skillmux calls configured inference endpoints.

A shared HTTP deployment can use local inference. A local stdio deployment can
use remote inference.

Published server images set `SKILLMUX_IMAGE_VARIANT=full` or
`SKILLMUX_IMAGE_VARIANT=slim` themselves. It is an operational identity value,
not an inference setting; use `doctor`, `config status`, `/health/ready`, or
the deployment-info metric to inspect it. Do not put credentials or token
values in any of those outputs.

Read [Concepts](concepts.md#vault-source-of-truth-and-checkouts) for vault
terms and the delivery model. For detailed CLI
commands, target resolution, and automation envelopes, see
[CLI reference](cli.md). For Linux CLI installation, see the
[pinned checksum-verified download](getting-started.md#install-the-cli) or the
[attested GitHub CLI path](getting-started.md#install-with-github-cli-attestation).
For ranking evaluation and upgrading from earlier releases, see
[Ranked-shortlist migration](ranked-shortlist-migration.md).

## Machine config bootstrap

Configuration is optional: `skillmux serve` and `skillmux serve --transport
http` start with defaults even when `~/.config/skillmux` does not exist. The
optional config watcher does not create that directory; reload stays inactive
until the server starts with a watchable config parent. Once active, malformed
updates are reported and the last known good configuration remains in use.

Create `~/.config/skillmux/config.toml` from a populated vault:

```sh
skillmux config init --vault ~/skills --yes
```

The command writes:

```toml
vault_path = "/home/you/skills"
```

It validates that the path resolves to a directory with at least one
`SKILL.md`, preserves an existing config byte-for-byte, and leaves
`local_vault_paths` unset. `skillmux init --vault ~/skills --yes` uses the
same bootstrap when the machine config does not exist, then records the agents
you selected in `agents`.

## Vault remote

`vault_url` is optional. When it is set, `skillmux sync` keeps `vault_path`
current from that git remote, so nothing else has to clone or pull it:

```toml
vault_path = "~/.local/state/skills-vault"
vault_url = "git@github.com:you/skills.git"
agents = ["claude-code", "opencode"]
```

Each `sync` behaves as follows:

- If `vault_path` is not a checkout, sync clones `vault_url` into it.
- If it is a checkout whose `origin` is `vault_url`, sync runs
  `git pull --ff-only`.
- If its `origin` is anything else, sync stops with an error naming both URLs
  and changes nothing.
- If the checkout has uncommitted changes, has commits the remote lacks, is on
  a detached HEAD, or its branch has no upstream, sync reports an error, still
  delivers the clone already on disk, and exits non-zero. It never merges,
  rebases, or discards local work.
- If the remote is unreachable, sync warns and delivers the clone on disk.
  Uncommitted changes and local commits are still errors, but a detached HEAD
  or a missing upstream is reported only once the remote can be reached.
- If `agents` is empty, sync does not clone or pull, because there is nothing to
  deliver skills to.

Git runs without prompts (`GIT_TERMINAL_PROMPT=0`, ssh `BatchMode=yes`, unless
`GIT_SSH_COMMAND` is already set), so an unattended run fails fast instead of
waiting for input. `skillmux sync --no-pull` skips the fetch. `skillmux doctor`
adds a `vault_url` check that fails when the checkout's `origin` differs, or
when the vault has not been cloned yet.

You can set it without editing the file: `skillmux config set vault_url
git@github.com:you/skills.git` validates the value, previews the change and
writes it, and `skillmux config get vault_url` reads it back. A value that is
not a git URL is rejected and the file is left as it was.

`vault_url` must be an `https://`, `ssh://`, `git://` or `file://` URL, or
`user@host:path`. A value that git could read as an option is rejected when the
config loads. The URL comes only from this machine's `config.toml`, never from
the vault, and it is subject to the [egress allowlist](#egress-allowlist).

### Server pulls

`skillmux sync` is not the only way to keep a vault current. A server that runs
somewhere else, such as a container behind an MCP gateway, can pull its own
checkout:

```toml
vault_path = "/vault"
vault_url = "https://github.com/you/skills.git"
vault_pull_interval = "10m"
```

`vault_pull_interval` is a whole number followed by `s`, `m` or `h`, at least
`10s`. It needs `vault_url`, and leaving it out keeps the server read-only, so
existing deployments are unchanged. A change to this key takes effect after a
restart.

With it set, `skillmux serve` does the following:

- At startup it clones `vault_url` into `vault_path` if there is no checkout, or
  fast-forwards the one that is there, before it builds the index. A fresh
  deployment therefore starts with the vault already indexed. Startup waits for
  that first pull, and a failed pull never stops the server from starting.
- It repeats the pull every interval. A pull that is still running when the
  next one is due makes that one skip.
- When a pull changes the tree, the server pauses its file watcher for the
  length of the pull and then rebuilds the index once from the finished tree, so
  the index never reflects a checkout that git is halfway through writing.
- It uses the same rules as `sync` for everything that can go wrong. A dirty
  checkout, a diverged branch, a different `origin` or an unreachable remote
  logs a warning, leaves the checkout alone and keeps serving what is on disk.
  The [egress allowlist](#egress-allowlist) applies.

`/metrics` gains `skill_router_vault_pull_total{result="cloned|updated|up-to-date|failed"}`
and `skill_router_vault_last_pull_success_timestamp_seconds`, so an alert on a
stale timestamp tells you the server is stuck on old content. They appear only
when `vault_pull_interval` is set.

The server needs a writable `vault_path`. For a private remote, give it a
read-only deploy key or token, because git runs without prompts and fails fast
when it needs a password. A public remote needs no credentials. See
[Deployment](deployment.md#let-the-server-pull-its-vault) for a container
example.

## Agents

`agents` in `config.toml` lists the agents this machine syncs skills to:

```toml
vault_path = "~/skills"
agents = ["claude-code", "codex", "opencode"]
```

Each agent reads a fixed directory, and `sync` derives the directories from
this list. You never name a directory yourself:

| Agent | Directory |
|---|---|
| `claude-code` | `~/.claude/skills` |
| `codex`, `opencode`, `github-copilot`, `windsurf`, `goose`, `hermes`, `pi`, `deepseek-harness`, `openclaw`, `cursor`, `amp`, `factory-droid`, `junie`, `roo-code`, `omp`, `antigravity` | `~/.agents/skills` |
| `grok-build` | `~/.grok/skills` |
| `kiro` | `~/.kiro/skills` (IDE only) |

Some agents read more than one directory. `codex` reads `$CODEX_HOME/skills`,
`openclaw` reads `~/.openclaw/skills` and `antigravity` reads
`~/.gemini/config/skills`, and all three also read `~/.agents/skills`, which is
where Skillmux pins for them. Writing a skill to both would list it twice, so
Skillmux picks the shared directory whenever an agent can read it and uses an
agent's own directory only when it cannot. Older versions gave Codex and
Antigravity their own directories; `sync` now empties what it left there (see
[Concepts](concepts.md#agents)).

Agents that share a directory share one sync, so listing `opencode` and
`hermes` together fills `~/.agents/skills` once. An unknown name fails config
validation with the list of supported agents. To support a new tool, add it to
the agent registry in `src/init-agents.ts`; config has no custom-directory
escape hatch, which keeps one directory to one owner on every machine.

`agents` defaults to `[]`, and a machine with no agents syncs nothing.
`skillmux sync` and `skillmux doctor` both print a note in that case. Edit the
list with `skillmux agent add <agent>... --yes` and `skillmux agent remove
<agent>... --yes`, or by hand. Both commands rewrite the `agents` line in place
and leave the rest of the file, comments included, as you wrote it. If a
dotfiles manager renders `config.toml` from a template, set `agents` in the
template instead, since the next render replaces whatever the CLI wrote.

Because `agents` lives in this machine's own config, `sync` creates an agent
directory the first time without asking. Nothing in the shared vault can point
it somewhere new. If the directory already exists without a marker, for example
because another tool installed skills there, `sync` adopts it: it writes the
`.skillmux` marker, links the core skills, and leaves the entries it found
unmanaged. It still refuses a directory that is a symlink, and it refuses a
skill name that is already taken by an entry it does not manage.

## Project roots

`project_roots` lists the directories this machine clones repositories into:

```toml
project_roots = ["~/code", "~/work"]
```

`skillmux config set project_roots "~/code,~/work" --context local` writes the
same list. It takes a comma-separated list or a JSON array, and an empty value
removes the key. The key belongs to this machine, so `config set` refuses it
for a remote context, and a running server reloads without a restart when it
changes.

A project group in the manifest can name a repository by its git remote
(`remotes = ["github.com/acme/billing"]`) instead of by path. `sync`, `doctor`
and `agent rehome` then search these roots for checkouts of that remote, so the
group follows the repository wherever it is cloned and whatever its directory
is called. Each machine lists its own roots, because where repositories live is
a fact about the machine, like [`agents`](#agents).

Each entry is absolute or starts with `~/`. A relative root is refused, since
it would match different checkouts depending on where skillmux runs.

The search reads each checkout's `.git/config` and runs no git command. It goes
at most four levels below a root, stops at a checkout (repositories nested in
another are not found), and skips hidden directories, `node_modules`,
directories it cannot read, and symlinks below a root. A checkout reached only
through a symlink is therefore not found; list a root that contains it, or its
path. Linked worktrees are found like any checkout, but only those that exist
when `sync` runs; `skillmux project sync` pins a worktree created later. A
checkout matches when any of its remotes does, so a fork with an `upstream` remote also matches the
upstream repository. Every checkout that matches gets the group's skills, and a
new pin directory still asks for approval as it does for a path.

The default is no roots, so nothing is searched. When a group this machine
syncs lists remotes and the machine has no roots, `sync` warns and `doctor`
says so. `doctor` fails its `project_paths` check only when nothing in the
manifest resolves, as it does for paths.

## Local inference

```toml
[inference]
mode = "local"
```

The versioned `gte-small-v1` configuration uses normalized, mean-pooled
`Xenova/gte-small` embeddings with 384 dimensions, quantized to q8 on CPU.
Skillmux CLI installations download the model when inference first
loads it and cache it in `~/.cache/skillmux/models`. The full image
already contains the model.

Skillmux combines FTS5 and cosine result lists with reciprocal-rank fusion.
Skillmux returns the fused candidates as a ranked shortlist.

Advanced local overrides:

```toml
[inference]
mode = "local"
models_dir = "~/.cache/skillmux/models"

[inference.embedding]
model = "Xenova/gte-small"
dimension = 384
device = "cpu"
dtype = "q8"

```

Use `skillmux models download` to prefetch the model and `skillmux doctor` to
verify readiness.

### Inference environment variables

Each variable applies to one inference mode. Skillmux warns once when a variable
is set but ignored by the current mode, because it would otherwise have no
effect. The full image bundles only `Xenova/gte-small`; any other local model is
downloaded on first use.

| Variable | `inference.mode = "local"` | `inference.mode = "remote"` |
| --- | --- | --- |
| `SKILLMUX_MODELS_DIR` | Model cache directory | Ignored |
| `SKILLMUX_EMBED_DEVICE`, `SKILLMUX_EMBED_DTYPE` | ONNX device and dtype | Ignored |
| `SKILLMUX_EMBED_MODEL`, `SKILLMUX_EMBED_DIMENSION` | Ignored; set `model` and `dimension` under `[inference.embedding]` | Embedding model and dimension |
| `SKILLMUX_EMBED_ENDPOINT` | Ignored | Embedding endpoint URL |
| `SKILLMUX_RERANK_ENDPOINT`, `SKILLMUX_RERANK_ADAPTER`, `SKILLMUX_RERANK_MODEL` | Ignored | Reranker settings, when `[inference.reranker]` exists |

### Local pooling

Local inference turns the model's token states into one vector with a
pooling method. Omit `inference.embedding.pooling` to use the preset for the
configured model:

| Canonical model IDs | Pooling |
| --- | --- |
| `microsoft/harrier-oss-v1-270m`, `-0.6b`, `-27b` | `last_token` |
| `Qwen/Qwen3-Embedding-0.6B`, `-4B`, `-8B` | `last_token` |
| `intfloat/e5-*-v2`, `intfloat/multilingual-e5-*` | `mean` |
| `BAAI/bge-small-en-v1.5`, `bge-base-en-v1.5`, `bge-large-en-v1.5` | `cls` |
| Any other model, including the default GTE bundle | `mean` |

The published ONNX conversions listed below use the same preset as their
original. Set `pooling = "mean"`, `"cls"` or `"last_token"` explicitly for a
fine-tune or any other model name. Decoder-only models such as Qwen3-Embedding and Harrier need `last_token`.
With `last_token`, Skillmux pads batches on the left so the final position
always holds a real token.

A pooling change requires restart. A non-mean effective pooling participates
in the embedding fingerprint, so startup backfill regenerates vectors made
with another method. Mean pooling preserves the existing fingerprint. Remote
inference rejects the key because the inference service does the pooling.

## Remote inference

See [`config.remote.example.toml`](../config.remote.example.toml). Embeddings
must implement the OpenAI-compatible `{ model, input }` contract. Configure the
complete request URL as `inference.embedding.endpoint`; Skillmux does not append
or rewrite its path or query string.

### Embedding input formats

Both inference modes accept optional `inference.embedding.query_prefix` and
`inference.embedding.document_prefix` strings. An explicit value takes precedence
over the model preset. An explicit empty string disables that side's client
formatting. Omitting the field selects the verified preset for the configured
model name, or plain input when the name is unknown.

| Canonical model IDs | Query prefix | Document prefix |
| --- | --- | --- |
| `microsoft/harrier-oss-v1-270m`, `-0.6b`, `-27b` | Skill-retrieval task instruction below | Empty |
| `Qwen/Qwen3-Embedding-0.6B`, `-4B`, `-8B` | Skill-retrieval task instruction below | Empty |
| `intfloat/e5-small-v2`, `e5-base-v2`, `e5-large-v2` | `query: ` | `passage: ` |
| `intfloat/multilingual-e5-small`, `-base`, `-large` | `query: ` | `passage: ` |
| `BAAI/bge-small-en-v1.5`, `bge-base-en-v1.5`, `bge-large-en-v1.5` | `Represent this sentence for searching relevant passages: ` | Empty |

Provider-prefixed canonical names such as `infinity/microsoft/harrier-oss-v1-0.6b`
use the same preset. These published ONNX conversions also use their
original's preset, for both prefixes and local pooling:

| ONNX conversion | Original |
| --- | --- |
| `onnx-community/Qwen3-Embedding-0.6B-ONNX`, `-4B-ONNX`, `-8B-ONNX` | `Qwen/Qwen3-Embedding-*` |
| `onnx-community/harrier-oss-v1-270m-ONNX`, `-0.6b-ONNX` | `microsoft/harrier-oss-v1-*` |
| `Xenova/e5-small-v2`, `e5-base-v2`, `e5-large-v2` | `intfloat/e5-*-v2` |
| `Xenova/multilingual-e5-small`, `-base`, `-large` | `intfloat/multilingual-e5-*` |
| `Xenova/bge-small-en-v1.5`, `bge-base-en-v1.5`, `bge-large-en-v1.5` | `BAAI/bge-*-en-v1.5` |

The BGE preset uses CLS pooling as BAAI specifies, although some conversion
READMEs show mean pooling. The 4B and 8B Qwen3 conversions publish no q8
weights, so set `dtype` to a variant they provide. Prefer `dtype = "fp16"` for
the Qwen3 conversions in general: with q8, a text embedded alone and the same
text embedded in a batch measured a cosine similarity of only about 0.94 for
`Qwen3-Embedding-0.6B-ONNX`, while fp16 matched exactly. Skillmux embeds
documents in batches and queries one at a time, so that drift reaches ranking.
The default GTE bundle stays above 0.997 with q8.

Custom aliases, fine-tunes and other variants require
explicit prefixes when their format differs from plain text. For example,
`intfloat/multilingual-e5-large-instruct` does not inherit the base E5 preset.

### Fine-tuned and other models

Skillmux cannot tell how a fine-tune was trained, so it never applies a preset
by similarity to a known name. Start from the base model's row in the tables
above, then set every value explicitly, because a fine-tune may change the
prompt format even when it keeps the base pooling:

```toml
[inference.embedding]
model = "my-org/skill-embedder-onnx"
dimension = 1024
pooling = "last_token"   # local inference only
query_prefix = "Instruct: Given a task description, retrieve relevant skills that help complete the task.\nQuery: "
document_prefix = ""
```

`skillmux doctor` reports an `embedding_format` check. For a model without a
preset, it names each value still on its default. A wrong pooling or prefix
returns vectors of the right size and ranks worse without raising an error. To
compare settings, check the `acceptance_rate` and `observed_mrr` in
`skillmux report` before and after the change.
A preset selects text formatting and, for local inference only, the
[pooling method](#local-pooling). It does not configure the inference engine
or model dimensions. The default local GTE bundle keeps plain input.

The Harrier and Qwen3 preset prepends this instruction to each query:

```text
Instruct: Given a task description, retrieve relevant skills that help complete the task.
Query: <original query>
```

These defaults follow the documented query/document conventions for
[Harrier](https://huggingface.co/microsoft/harrier-oss-v1-0.6b#usage),
[Qwen3](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B#usage),
[E5](https://huggingface.co/intfloat/e5-base-v2#faq),
[multilingual E5](https://huggingface.co/intfloat/multilingual-e5-base#faq), and
[English BGE v1.5](https://huggingface.co/BAAI/bge-base-en-v1.5#frequently-asked-questions).
Measure ranking quality on your own queries before drawing performance conclusions.

For a custom alias, set the prefixes in its existing embedding table:

```toml
[inference.embedding]
# Keep the model, endpoint and other embedding settings here.
query_prefix = "Instruct: Retrieve relevant skills for this task.\nQuery: "
document_prefix = ""
```

When the inference service already handles query and document formatting, set
both prefixes to `""`. Skillmux preserves prefix whitespace and newlines.
`skillmux config show --sources` and `skillmux config get` report resolved values;
an automatic preset has source `default`, and an explicit override has source
`toml`. BM25 and reranking receive the original query.

`query_prefix` reloads live and does not invalidate stored document vectors.
`document_prefix` requires restart. The effective document prefix participates in
the embedding fingerprint, so vector search excludes old-format vectors until
startup backfill regenerates them. An empty effective document prefix preserves
the legacy fingerprint. Upgrading a base E5 configuration from plain documents to
the automatic `passage: ` format requires backfill; explicit `document_prefix = ""`
preserves its previous plain-document format.

Optional reranking uses a versioned wire-protocol adapter and a complete request URL:

```toml
[inference.reranker]
adapter = "jina-v1"
endpoint = "https://reranker.example.com/v1/rerank"
model = "BAAI/bge-reranker-v2-m3"
```

`jina-v1` sends documents as strings. `bifrost-v1` sends Bifrost document
objects and requires a Bifrost-style provider-prefixed model name. Skillmux
does not append `/rerank`, infer the adapter from the URL, or otherwise rewrite
the endpoint.

For embeddings and rerankers independently, omitting `api_key_env` sends no
`Authorization` header. If `api_key_env` is configured, the named environment
variable must be non-empty when configuration is loaded; Skillmux sends it as
a Bearer token. The variable name may appear in diagnostics, but its value
never does.

Remote embedding `dimension` is required. `endpoint`, `api_key_env`, and the
shared timeout reload live; model, dimension, device, and dtype require a
restart. Changing only endpoint does not invalidate stored vectors.

Reranker configuration pairs an adapter (such as `jina-v1` or `bifrost-v1`) with a
model name and a complete endpoint URL.

## Configuration authority

By default, Skillmux allows namespaced environment variables (`SKILLMUX_*`) to override values from `config.toml`. When deploying in strict environments where the TOML configuration must be authoritative against runtime container environment drift:

```toml
[config]
environment_overrides = false
```

When `config.environment_overrides = false`:
- Behavioral environment overrides (e.g. `SKILLMUX_VAULT_PATH`, `SKILLMUX_RECALL_K_RERANK`, `EMBED_MODEL`) are ignored and logged as masked by TOML policy.
- `SKILLMUX_CONFIG` (config path pointer), CLI flags (`--vault`, `--config`), and named secret variables referenced via `api_key_env` / `token_env` remain fully authoritative.
- Generic un-namespaced variables (`EMBED_*`, `RERANK_*`, `HTTP_*`, `VAULT_PATH`) are deprecated in 1.x and trigger warnings encouraging the preferred `SKILLMUX_*` namespace.

Inspect provenance and active policy with `skillmux config show --sources` or `skillmux doctor`.

## Advanced retrieval

Candidate-generation depth, reranking candidate budgets, and output candidate shortlist size are separate controls:

```toml
[recall]
k_lexical = 20
k_vector = 20
k_rerank = 10

[output]
top_k = 10
max_top_k = 50
```

- `recall.k_lexical` and `recall.k_vector` control initial candidate generation depth.
- `recall.k_rerank` bounds the candidate shortlist sent to the reranker adapter (defaults to `10`, cannot exceed `k_lexical + k_vector`).
- `output.top_k` sets the default maximum number of candidates returned by `resolve_skill` (defaults to `10`).
- `output.max_top_k` sets the upper bound for per-request `top_k` overrides (defaults to `50`).

When a remote reranker is configured, `output.max_top_k` must not exceed
`recall.k_rerank`. Set `max_top_k = 10` for the reranking budget shown above.

### Failure visibility and degraded retrieval

When remote embedding or reranking fails or times out, Skillmux gracefully falls back to the strongest surviving retrieval lane (`hybrid` or `lexical`). The response carries structured degradation metadata:

```json
{
  "retrieval": "hybrid",
  "degraded_from": "reranked",
  "degradation_reason": "reranker_timeout",
  "candidates": [...]
}
```

Stable degradation reason codes:
- `embedding_timeout`, `embedding_unavailable`, `embedding_protocol_error`
- `reranker_timeout`, `reranker_unavailable`, `reranker_protocol_error`

These safe reason codes are exposed via MCP and recorded in the audit database without logging credentials or raw upstream response bodies. Degraded retrieval count metrics are tracked under `skill_router_degraded_retrieval_total{stage,reason}`.

## HTTP server

The HTTP server provides separate MCP and administrative surfaces:

| Surface | User | Token | Purpose |
| --- | --- | --- | --- |
| `/health`, `/health/live`, `/health/ready`, `/metrics` | Probes and monitoring | None | Liveness, readiness, version, and counters |
| `/mcp`, `GET /stats`, `GET /status` | AI clients, dashboards, operators | Server token, when `server.auth_enabled` | Resolve and fetch skills, usage statistics, version and retrieval settings |
| `/admin/v1/*` | Operators, through named CLI contexts | Admin token, when `server.admin.enabled` | Inspect and change config, audit prune, evaluation, and vault push |

```toml
[server]
hostname = "127.0.0.1"
auth_enabled = false
auth_token_env = "SKILLMUX_AUTH_TOKEN"
allowed_origins = []
max_body_bytes = 1048576
max_concurrent_requests = 100

[server.rate_limit]
enabled = false
requests_per_minute = 60
trust_proxy = false

[server.admin]
enabled = false
token_env = "SKILLMUX_ADMIN_TOKEN"
```

Defaults are loopback-only (`hostname = "127.0.0.1"`) with CORS deny-by-default (`allowed_origins = []`), so a zero-config `skillmux serve --transport http` is not reachable from the network or from a browser tab on another origin. Docker sets `hostname` to `0.0.0.0` automatically (`RUNNING_IN_DOCKER=true`) since port-mapping needs the container to accept connections on all interfaces.

`max_body_bytes` (default 1 MiB) and `max_concurrent_requests` (default 100) are positive resource bounds on the `--transport http` listener: unlike `rate_limit`, which is opt-in and off by default, these apply out of the box so the transport is never unbounded by omission. A request whose body exceeds `max_body_bytes` is rejected with `413 Payload Too Large` before it's fully read; once `max_concurrent_requests` requests are in flight, an additional request is rejected with `503 Service Unavailable`. Both are unrelated to `rate_limit`, which bounds request *count* per client over time rather than body size or concurrency.

Before exposing HTTP beyond localhost, set `hostname` to a reachable interface, `auth_enabled = true` with a token, and populate `allowed_origins` with the specific origins that need browser access.

### Rate limiting and proxies

`rate_limit` gives each client a bucket of `requests_per_minute` requests that refills continuously. A request counts against one client, chosen in this order:

1. The client address a trusted proxy forwarded in `X-Forwarded-For`, when `trust_proxy` trusts the peer that connected.
2. The token, when the request carried the server token or the admin token. Each of the two has one bucket.
3. The peer address that connected.

A token that matches neither does not pick a bucket, so a client cannot escape the limit by sending a new random token on each request. Its requests count against its address.

`trust_proxy` takes three forms:

- `false`, the default, ignores `X-Forwarded-For`. A client that reaches skillmux directly can write anything in that header.
- `true` trusts whichever peer connects. Use it only when a single proxy is the only thing that can reach the port.
- A list of addresses and CIDR ranges, such as `["172.17.0.1", "10.0.5.0/29"]`, trusts only those peers.

List the proxies only. A trusted peer chooses its bucket through the header, so a client whose own address falls inside a listed range, such as an agent on the same Docker network as the gateway, can send a new address on each request and is never limited. Prefer single addresses, and keep any range narrow enough to hold nothing but proxies.

Each proxy appends the address it saw to `X-Forwarded-For`, and entries to the left are whatever the client sent. skillmux therefore reads the header from the right. With `true`, the client is the right-most entry. With a list, entries that are themselves listed proxies are skipped, so a chain of listed proxies still finds the client. A port after an address, as in `203.0.113.5:4711`, is dropped before matching. An entry that is not an IP address stops the walk, and the request falls back to its token or peer address. When the listener cannot report the peer address, only `true` reads the header. `SKILLMUX_HTTP_RATE_LIMIT_TRUST_PROXY` takes `true`, `false` (in any case) or a comma-separated list, and so does `config set`. Any other value, such as `yes`, stops the config from loading instead of silently meaning `false`.

**Behind an MCP gateway.** A gateway such as Bifrost connects to skillmux itself and usually sends one token for every agent behind it. If the gateway forwards each agent's address in `X-Forwarded-For`, list the gateway in `trust_proxy` and each agent gets its own bucket. If it forwards nothing, every agent behind it shares one bucket. Size `requests_per_minute` for the whole gateway then, or leave per-agent limits to the gateway's own rate limiter.

`rate_limit` reloads without a restart, so a changed limit or proxy list applies to the next request.

`server.auth_token_env` names the server token that AI clients use for `/mcp`,
and that also opens `/stats` and `/status`. `server.admin.token_env` names a
distinct admin token for operators calling `/admin/v1/*` when that API is
enabled. The admin token passes every route, and the server token never passes
`/admin/v1/*`, so do not give the two the same value: every agent's MCP config
holds the server token. The variables `SKILLMUX_HTTP_ADMIN_ENABLED` and
`SKILLMUX_HTTP_ADMIN_TOKEN_ENV` override `server.admin.enabled` and
`server.admin.token_env`. Named CLI contexts use the admin
token to inspect or update the deployed server configuration only; they cannot
install, pin, synchronize, or otherwise manage remote agent skill directories.
Docker images likewise do not manage host agent directories.
Inside the server image, only read-only `config show`, `get`, `validate`,
`diff`, and `status` are available. Run `config init` or `config set` with the
host CLI; the image returns `CONTAINER_COMMAND_UNSUPPORTED` with the exact host
command to run. See [Deployment](deployment.md#container-command-contract).

### Vault push

`skillmux vault push` uploads a local vault to a server that has no git remote
for it. The server accepts uploads only when you turn that on:

```toml
[server.admin]
enabled = true
token_env = "SKILLMUX_ADMIN_TOKEN"

[server.admin.vault_push]
enabled = true
max_bytes = 33554432   # default: 32 MiB of skill content
fail_on = "high"       # low, medium, high or none; default high
```

Leave `vault_push` out and `POST /admin/v1/vault` answers `403`. Turning it on
is a real change in what the admin token can do. Whoever holds that token can
replace every skill your agents are served, so give it the care you would give
a deploy key, and expose the admin API only over TLS or a loopback address.
Keep it a different token from `server.auth_token_env`.

What the server does with an upload:

- It reads a pack of regular files only. Every path must be either
  `skillmux.toml` or inside a directory named like a skill id, with no `..`,
  absolute path, backslash, control character or `.git` component. A pack with
  a duplicate path, a size or hash that does not match its bytes, more than
  5000 files, a file over 8 MiB, or more than `max_bytes` in total is refused
  before any byte is written.
- It checks that every skill has a `SKILL.md` that parses, and it refuses a pack
  with no skills so a mistaken push cannot empty the server.
- It writes the pack to a staging directory inside `vault_path` and runs the
  same scan as `skillmux install` on it, rejecting the push if any finding is at
  or above `fail_on`. Findings below it are accepted and listed in the response.
  `fail_on = "none"` accepts any content.
- It swaps the new skills in with renames and parks the old ones in a trash
  directory until the swap succeeds, then reindexes before queries resume.
  `resolve_skill` and `fetch_skill` wait for the swap, so no request sees part
  of the old vault and part of the new one. If a rename fails, the old vault is
  put back.
- It replaces skill directories and `skillmux.toml` and leaves other entries in
  `vault_path` alone.
- It refuses to push when `vault_url` is set or `vault_path` is a git checkout,
  so a server never has two sources of truth.
- It writes one row to the admin audit trail for every upload that it reads,
  whether the result was applied, rejected or a dry run. The row holds the
  outcome, the SHA-256 of the whole upload and of the pack content, and the
  counts, never the skill text.

`vault_path` must be writable by the server, so a vault mounted with `:ro`
cannot receive a push. Only one push runs at a time. While vault push is on,
the server's request body ceiling rises to `max_bytes` plus a 4 MiB header
allowance for the push route alone. Every other route still rejects a body
larger than `max_body_bytes` as soon as its declared length is known.

If the server crashes during the swap, the old vault is left in a
`.skillmux-trash-*` directory inside `vault_path`. Move its contents back
before you restart. Leftover `.skillmux-push-*` staging directories older than
an hour are removed by the next push.

## Secret redaction and the admin audit trail

Skillmux redacts resolved credential values before they can reach CLI
output or server logs. Every `*_env`-suffixed config key (`api_key_env`,
`token_env`, `auth_token_env`) names an environment variable rather than
storing the secret itself; when an error message would otherwise embed that
variable's current value — or a credential typed directly into a URL, e.g.
`https://user:TOKEN@host/repo.git` for private-repo git auth — it is
replaced with `[REDACTED]` before the CLI's error handler or the server's
exception logging writes it out. This applies in both human and `--json`
output and requires no configuration; with no `*_env` keys set, it is a
no-op.

Every successful `PATCH /admin/v1/config` mutation appends one row to an
`admin_audit` table in the same `audit.sqlite3` used for fetch/resolve
telemetry, recording the timestamp, changed keys with their old and new
values, and the resulting config revision hash. A rejected request (stale
`If-Match`, read-only config) writes no row. Each row's hash is chained to
the previous row's hash, so any row deleted or edited outside the running
server breaks the chain — detectable by walking the table and recomputing
the chain, without a dedicated query endpoint. `admin_audit` rows are
pruned by the same `[audit] retention_days` setting as the rest of
`audit.sqlite3`; there is no separate retention config for admin history.

## Egress allowlist

```toml
[egress]
allowed_hosts = ["github.com"]
```

Unset by default, matching Skillmux's opt-in security posture elsewhere.
When set, `skillmux install` and `skillmux update` refuse to fetch from any
git host not on the list, checked before the network call — see
[Managing skills](skill-management.md#restrict-which-hosts-install-and-update-can-reach).
`file://` sources are exempt (no network egress occurs; they're already
gated by `--allow-local-source`), and host matching is exact and
case-insensitive, with no glob support.

`skillmux sync` applies the same list to [`vault_url`](#vault-remote): a
remote whose host is not listed is refused before any clone or pull.

The same `allowed_hosts` list also gates remote-inference calls: when set,
a `[inference.embedding]` or `[inference.reranker]` `endpoint` host not on
the list is rejected before the HTTP request, surfaced the same way as any
other embedding/reranker configuration error (`resolve_skill` degrades to
the strongest available retrieval lane rather than failing outright). This
does not apply to `inference.mode = "local"`, which never makes a network
call.

## Tiers and the manifest

`skillmux init` and `skillmux sync` manage native delivery by pinning selected
skills as symlinks inside an agent's skill directory. Routed skills remain
available through `resolve_skill`. Read [Concepts](concepts.md#delivery-tiers)
for the model and [Managing skills](skill-management.md) for the workflow.
This section defines the manifest.

### `skillmux.toml`

Lives at the vault root (a legacy `skr.toml` is still read if present, never written):

```toml
requires = ">=1.20.4"                # optional: oldest skillmux that may read this manifest

[core]
skills = ["csv-formatter"]           # pinned into every configured agent's directory; capped at 25 by default
# limit = 30                        # optional: raise or lower that cap

[project.repo1]
paths = ["/Users/you/code/repo1"]    # only synced for paths that exist locally
remotes = ["github.com/you/repo2"]   # optional: checkouts of these found under project_roots
skills = ["pdf-extractor"]           # must not overlap [core]
agents = ["claude-code", "codex"]    # which agents see this project's skills; [] means none
```

The manifest holds what every machine shares: skill curation and project
associations. Which agents a machine runs lives in that machine's
[`agents`](#agents), never here, so the manifest carries no hostnames and no
directory paths.

- `requires` (optional, a semver range such as `">=1.20.4"`): a skillmux that does not satisfy it refuses to read the manifest and names the version it needs, instead of quietly ignoring features it does not understand. Put it first in the file, before any table. A binary that predates this key rejects the manifest as having an unknown key, which also stops it, though with a less specific message.
- `[core].skills`: symlinked into each configured agent's directory on `sync`. Capped at 25 skills unless `[core].limit` says otherwise; `sync` fails if a listed skill id isn't actually in the vault.
- `[core].limit` (optional, positive integer): the cap on `[core].skills`. Absent means 25. Exceeding it fails with an error naming this key, because the cap is a budget on how much skill frontmatter every agent carries in its system prompt, not a structural limit. It lives in the manifest rather than machine config so the same manifest validates identically on every machine.
- `[project.<group>].skills`: copied into `<path>/<agent directory relative to $HOME>` for each `paths` entry, for example `/Users/you/code/repo1/.claude/skills`. The agent directory must sit under `$HOME`, because `sync` derives the pin path from it. A skill can't appear in both `[core]` and the same `[project.*]` group.
- A path can appear in any number of groups. Its pin directory receives the union of the skills from every group that lists it, so a repo that uses Go and Rust belongs to both the `go` and `rust` groups and needs no hand-copied combination group. Give a repo its own group only for skills that are specific to it. The directory is synced once with the combined set, so no group removes the copies another group made. When a skill is pinned by more than one group it is copied once, and removing it from one group keeps the copy until every group has dropped it. Groups apply per agent: a directory receives a group's skills only through the agents that group lists. `sync` prints which groups feed a directory and, when there is more than one, which group pins each skill. `sync --json` reports one entry per project directory with `groups` and `sources`; `group`, the first of them, is kept for older readers and is deprecated, because a directory fed by several groups is no longer one row per group, and `doctor` names every group in a drift entry. Earlier versions treated a later group as replacing an earlier one for the same path, which is no longer the case.
- `[project.<group>].agents`: the agents that should see the group's skills. `sync` matches by directory: a machine pins the group into each of its own agent directories that one of these agents reads. A project listing `opencode` therefore also reaches a machine that only runs `hermes`, since both read `~/.agents/skills`. `project init` and `project attach` always write this list, so an empty or missing list means you removed it and the group syncs nowhere.
- `[project.<group>].paths` can list the same project's checkout on more than one machine (e.g. `["/home/alice/code/repo1", "/Users/alice/code/repo1"]`). `sync` silently skips any entry that doesn't exist on the machine it's running on (see below), so one shared manifest can span machines with different checkout locations without needing per-machine manifests.
- A `paths` entry that starts with `~` is expanded against the home directory of the machine running `sync`, so `"~/code/repo1"` names the checkout at the same place under each machine's home. One such entry replaces a list of per-machine absolute paths whenever the checkouts sit at the same relative location. The expansion happens once, when the manifest is loaded, so `sync`, `doctor` and `agent rehome` all see the same absolute path. The file itself keeps the `~`, so `skillmux project` and `skillmux core` commands never write one machine's home into a shared manifest.
- `[project.<group>].remotes` (optional) names repositories by git remote, written as `host/owner/name` in lowercase, such as `github.com/klhq/skillmux`. A clone URL becomes that form whether it is written as ssh, https or scp-like, with or without a user, port or `.git`, after the `insteadOf` rules in the checkout's and your global git config are applied, as git applies them. Hosting services whose ssh and https paths differ are mapped to one form: Azure DevOps (`dev.azure.com/org/project/repo`, from `ssh.dev.azure.com/v3/...`, `.../_git/...` and `*.visualstudio.com`), Bitbucket Server (the `scm/` prefix of https paths is dropped), and the `ssh.github.com`, `altssh.gitlab.com` and `altssh.bitbucket.org` ssh hosts. A server reachable under two unrelated host names gives two identities; list both. Each machine finds the checkouts under its own [`project_roots`](#project-roots), so the group survives a renamed directory and a different layout on another machine, and the manifest holds no per-machine path. `paths` and `remotes` add up: a directory that both reach is synced once. Use `paths` for a directory that is not a git checkout or has no remote. `skillmux project add-remote` and `remove-remote` edit this list, and `project init` records a checkout's `origin` remote instead of its path when this machine's project roots reach it. A binary before this field rejects the manifest as having an unknown key; set `requires` to say which version to install.
- One missing path or remote is normal, since not every repository is cloned on every machine, and a path alone cannot tell a renamed directory from one never cloned. If none of the paths and remotes in the manifest resolve on a machine, `sync` warns and `doctor` fails its `project_paths` check, because that almost always means a wrong path or a missing project root rather than a machine with no checkouts. `doctor` otherwise reports how many of each group's entries resolve, names the ones that do not, and points out listed paths that are checkouts with a remote, since listing the remote instead keeps the group through a rename.

**Pin/unpin without hand-editing.** `skillmux core pin`/`unpin` mutate `[core]` for you, and `skillmux project pin`/`unpin` mutate `[project.*]`, validating with the same rules `sync` enforces (skill must resolve from `vault_path`, no duplicate pins, `[core]` stays under its cap) before writing anything:

```sh
skillmux core pin csv-formatter --yes                                    # add to [core]
skillmux core pin csv-formatter pdf-extractor terraform-plans --yes      # pin several skills to [core] in one atomic call
skillmux project pin repo1 pdf-extractor --yes                           # add to an existing group
skillmux core unpin csv-formatter --yes                                  # remove from [core]
skillmux core unpin csv-formatter pdf-extractor --yes                    # unpin several skills from [core] in one atomic call
skillmux project unpin repo1 pdf-extractor --yes                         # remove from a group (group stays, even if empty)
```

Both commands accept one or more `skill_id` arguments per call; all of them are validated and applied against a single in-memory manifest before anything is written, so if any one of them is already pinned elsewhere (or, for unpin, not currently pinned), the whole call fails and the manifest file is left untouched: no partial pins.

Pinning syncs. Writing the manifest is only half the job, since the pin stays invisible to
every agent until the symlinks move, so both commands run the sync themselves and report
what each agent directory gained or lost. Under `--json` that arrives inside the same
envelope as a `dirs` array, never as a second document. Pass `--no-sync` to write the
manifest alone, which is what you want when batching several pins before one sync. The
pin's own `--yes` answers "pin this skill" and is deliberately not forwarded: a project
directory this machine has never synced still needs its own approval, so a pin can never
silently create one. Only `skillmux project init <path> --name <group>` creates a
`[project.<group>]` group, so run it first to pin into a group that doesn't exist yet;
`add-path` and `pin` both refuse a missing group and say so. Hand-editing `skillmux.toml` directly is still fully supported; these commands are a convenience layer over the same file, not a replacement for it.

> **Breaking change:** `skillmux manifest pin`/`unpin` is removed. `[core]` pinning is now `skillmux core pin`/`unpin`; `[project.*]` pinning was already available as `skillmux project pin`/`unpin` and is now the only way to do it. There's no more `--path`-based inline group creation from a pin call; use `project init` to create the group first.
>
> **Breaking change:** `[project.<group>].repos` has been renamed to `paths`. It was never required to be a git repository, just a local directory, and the old name collided in meaning with `skillmux install <repo>`'s unrelated git-source `repo` concept. A manifest still using `repos` fails to parse with an error pointing at `paths`; migrate by renaming the key (values are unchanged).

Every `[core]`/`[project.*]` skill_id must resolve from the configured
`vault_path` checkout. Pinning a skill that only exists in a
`local_vault_paths` entry (see below) fails `sync` with a distinct error, since
the manifest is meant to be portable across machines and a machine-local
override wouldn't exist elsewhere. `doctor` validates the manifest as part of
its checks, surfacing any violation without writing anything back. Its `sync_drift` check
goes one step further and plans (never performs) the sync this machine would run, naming
every agent directory whose contents no longer match what the manifest pins. A manifest
pulled in from another machine, a `--no-sync` pin, and a hand-edit can all produce that
gap. `doctor` skips the check in a container: agent directories are a local delivery
concern, and a container serving the MCP surface reads the vault to answer `resolve_skill`
and `fetch_skill` without owning an agent directory at all.

### Migrating from targets

skillmux no longer reads `[targets.*]` in `skillmux.toml`. A manifest that still
has one fails to parse, and `sync` and `doctor` report how to fix it. Migrate
in three steps:

1. On each machine, list the agents it runs in `config.toml`, for example
   `agents = ["claude-code", "opencode"]`. Run `skillmux agent add <agent>...
   --yes`, or set it in your dotfiles template.
2. For each `[project.<group>]`, replace the old `project_groups` references
   with `agents = [...]` on the group itself, naming the agents whose
   directories used to list that group.
3. Delete every `[targets.*]` table from `skillmux.toml` and push the vault.

Existing agent directories keep working. A `.skillmux` marker written under an
old hand-picked name, such as `agents-workhorse`, belongs to the same directory
the new agent maps to, so the next `sync` rewrites the owner name and prints
`adopted marker from legacy target "<name>"`. You don't need to recreate any
directory.

### Ownership marker

Every directory `sync` manages gets a versioned `.skillmux` marker. An agent
directory's marker records `schema_version: 1`, `managed_by: "skillmux"`,
`role: "target"`, the directory's owner (`agent-skills`, `claude-code`,
`codex`, `openclaw`, `grok` or `kiro`), `vault_path`, `created_at`, and
`managed_entries`. The last field is the exact list of directory entries
Skillmux created. Sync removes only those tracked entries, preserves unrelated
content, and rejects a desired skill that collides with an unmanaged entry
before changing anything.

A project pin directory holds copies, not links, and its marker records
`schema_version: 2`, `mode: "copy"`, and `entry_hashes`, the content hash of
each managed entry when Skillmux wrote it. Sync replaces or removes a copy only
while its content still matches that hash. A copy that no longer matches was
edited in place: sync leaves it, `project sync` warns, and `doctor` reports a
`modified_pin` check until you delete it. An older Skillmux stops at a schema 2
marker instead of treating the copies as links. The next sync turns the links
an older Skillmux pinned into copies.

`sync` refuses to touch a directory that exists but has no marker; run
`skillmux init --agent <name> --yes` or `skillmux agent add <name> --yes`
first, which either creates the directory fresh or adopts an existing one in
place (contents untouched).
`sync --restore-monolith` likewise refuses a `local_vault` marker or any
unmanaged content before replacing an agent directory with a symlink to the
vault.

The same `.skillmux` filename is used for `local_vault_paths` entries (see
below), distinguished by `role: "local_vault"` and never accepted as agent
directory ownership. Legacy unversioned markers are read for compatibility. An
empty legacy directory is upgraded safely on its next sync; one containing untracked
entries is rejected with a migration diagnostic because their ownership
cannot be inferred.

### Local vault overlays

`local_vault_paths` (in `config.toml`, alongside `vault_path`) lets one machine layer override-only skills on top of the shared vault (a skill being authored locally, a machine-specific script, or a patched copy of an upstream skill) without touching `vault_path` itself:

```toml
vault_path = "~/skills"                 # configured checkout; owns skillmux.toml and the sync git hook
local_vault_paths = ["~/skills-local"]   # optional, default []: override-only, checked first
```

- **Resolution order**: for any given `skill_id`, `local_vault_paths` entries are checked first, in array order; `vault_path` is the fallback. This applies everywhere a skill's on-disk location matters: indexing, `resolve_skill`/`fetch_skill` delivery, and `sync`'s symlink target.
- **`vault_path` keeps its exact existing meaning.** `skillmux.toml` and the `sync --install-hook` git hook only ever live in `vault_path`; `skillmux doctor` warns if it finds a stray manifest inside a `local_vault_paths` entry instead.
- **`[core]`/`[project.*]` pins must resolve from `vault_path`.** Since the manifest is meant to be portable, `sync`/`doctor` reject a pin backed only by a `local_vault_paths` entry; see the manifest section above.
- **Not yet covered**: `startVaultWatcher`'s live filesystem watch still only watches `vault_path`; a change inside a `local_vault_paths` entry is picked up lazily (on the next `resolve_skill`/`fetch_skill`/`sync` call, via the same mtime staleness check `vault_path` already uses), not instantly.

**Visibility.** A `skill_id` present in more than one root is silently resolved via the precedence above with no output during normal use. Two commands make that resolution visible on demand:

- `skillmux skill which <skill_id>`: prints which root actually serves that skill, and names every root it shadows:
  ```
  $ skillmux skill which my-skill
  my-skill: serving from /home/user/skills-local
    shadows: /home/user/skills
  ```
  Exits non-zero with `<skill_id>: not found in vault_path or local_vault_paths` if no root has it.
- `skillmux doctor` reports every shadowed skill_id as an informational check (`shadowed:<skill_id>`, always `ok`) alongside its existing vault/manifest/embedding checks, so a scan of `doctor` output surfaces every override in one place, not just the one you thought to ask about.

**Discoverability.** A `local_vault_paths` entry is otherwise just a bare directory. Nothing on disk says it belongs to skillmux or which `vault_path` it overlays. `skillmux local-vault init <path>` writes a `.skillmux` marker recording that relationship:

```sh
skillmux local-vault init ~/skills-local
# wrote /home/user/skills-local/.skillmux (role: local_vault, vault_path: /home/user/skills)
```

`<path>` must already be one of the configured `local_vault_paths` entries and must exist on disk; the command only ever writes the marker, it never adds the path to `config.toml` for you. `skillmux doctor` reports each entry's marker status (`local_vault_marker:<path>`): `ok: false` if no marker exists yet (with the exact `local-vault init` command to fix it), or if the marker's recorded `vault_path` no longer matches the one currently configured (drift: e.g. after copying the directory to a machine with a different `vault_path`).
