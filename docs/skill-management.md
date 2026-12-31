# Managing skills

Skillmux keeps skill content in a vault checkout and materializes selected
skills into agent directories. The vault source of truth is the logical
collection; a checkout is its physical copy. This guide covers the commands
that change or inspect that state.

Run these commands on the machine that owns the vault checkout and agent
directories. For a retrieval-only Docker service, manage the mounted checkout
on the host and keep the container mount read-only; the server image does not
manage host agent directories.

## Install from Git

`skillmux install` accepts a GitHub shorthand or a full Git URL:

```sh
skillmux install owner/repo
skillmux install owner/repo/path/to/skill
skillmux install https://git.example.com/team/skill.git
```

If the repository root contains `SKILL.md`, that one skill is installed. If it
does not, see [Install every skill in a repository](#install-every-skill-in-a-repository).
Add a path to install a single skill from a collection.

Skillmux clones into a temporary directory, validates the selected skill,
scans its text files, and copies it to `vault_path`. Existing skill IDs require
`--force`.

Nothing is written to the vault until you approve it. The scan result prints
first, then `install` asks for confirmation, so you decide with the findings
already on screen. Pass `--yes` to approve up front. A non-interactive run
(no TTY, or `--json`) fails instead of installing unattended, the same way
`skillmux update` behaves, so scripts and CI must opt in explicitly:

```sh
skillmux install owner/repo --yes
```

Preview the destination without copying. `--dry-run` writes nothing, so it
never asks for confirmation:

```sh
skillmux install owner/repo --dry-run
```

The scanner detects suspicious prompt-injection patterns, secrets, and risky
instructions. A high-severity finding aborts the install by default. Use
`--fail-on` to move that threshold, where a lower one is stricter, and
`--fail-on none` to install despite any finding:

```sh
skillmux install owner/repo --fail-on low     # also abort on low and medium
skillmux install owner/repo --fail-on none    # never abort on findings
```

### Install every skill in a repository

With no path and no `SKILL.md` at the root, `install` finds every directory
that contains a `SKILL.md`, at any depth, and installs them all from one clone:

```sh
skillmux install owner/skills --dry-run
skillmux install owner/skills --yes
skillmux install owner/skills --only csv-formatter,pdf-extract --yes
```

Each skill is checked on its own and the plan is shown before anything is
written. The directory name is the skill ID, so a directory whose name is not a
valid ID, or whose ID another directory already uses, is reported as invalid.
Symlinked directories are not followed, and a skill directory's own
subdirectories count as its supporting files, never as more skills.

The summary lists what was installed, skipped, blocked and invalid:

- A skill whose ID already exists in the vault is skipped and the reason is
  printed. `--force` overwrites it instead.
- A skill with a finding at or above `--fail-on` is blocked and the rest still
  install. The command then exits 1.
- A skill with a bad `SKILL.md` or a symlink is invalid and reported the same way.
- `--atomic` installs nothing if any skill is blocked or invalid.
- `--only` takes skill IDs, comma-separated or repeated, and fails if the
  repository has no skill with that ID.

Every skill gets its own `.skillmux-origin` with the repository URL, the
skill's path inside it, and the commit, so `outdated` and `update` track each
one. Skills the author adds later are not picked up yet; run the command again
to install them.

`install` refuses a `file://` source by default — a `file://` URL reaches the
local filesystem directly, so honoring one unconditionally would let anything
that can hand `skillmux install` a string (a webpage, another tool's output,
an instruction an agent was told to follow) pull an arbitrary local
repository into the shared vault. Pass `--allow-local-source` when installing
from a local repo is a deliberate, interactive choice:

```sh
skillmux install file:///path/to/local/repo --allow-local-source
```

### Restrict which hosts install and update can reach

By default `install` and `update` will fetch from any git host. Set
`[egress] allowed_hosts` in your config to restrict both to an explicit list:

```toml
[egress]
allowed_hosts = ["github.com", "git.example.com"]
```

A host not on the list is rejected before any network fetch, for both a new
`skillmux install <source>` and a `skillmux update` re-fetching a skill's
recorded origin. This doesn't apply to `file://` sources, which never leave
the local filesystem and are already gated by `--allow-local-source` above.
Leaving `allowed_hosts` unset (the default) leaves both commands unrestricted.

## Scan a vault or candidate

```sh
skillmux scan
skillmux scan ~/skills/candidate
skillmux scan --json
skillmux scan --fail-on medium
```

With no path, `scan` checks the configured vault. `--json` wraps the result in
the standard CLI automation envelope.

Unlike `install` and `update`, `scan` has no default threshold: it reports
what it finds and exits 0 regardless, so adding it to a pipeline never
changes that pipeline's exit code by itself. Pass `--fail-on` when you want
it to gate. The value names the lowest severity that still fails, so a lower
value is stricter.

`--format text|json` is deprecated. It still works, but it prints JSON
outside the standard envelope and now warns on stderr. Use `--json` instead.

## Check and pull upstream updates

Every skill `install` places in the vault gets a `.skillmux-origin` sidecar
recording the source repo, resolved commit, and a content hash. Check which
installed skills have moved upstream:

```sh
skillmux outdated
skillmux outdated --json
```

Skills you authored by hand, or installed before this sidecar existed, carry
no `.skillmux-origin` and are silently omitted — `outdated` only reports on
skills it can trace back to a source. A repo that has become unreachable is
reported per-skill as `check_failed` with a reason; it does not stop the rest
of the check.

Pull an update for one skill, or every outdated skill at once:

```sh
skillmux update csv-formatter --dry-run
skillmux update csv-formatter --yes
skillmux update --yes
```

`--dry-run` reports the old and new commit and whether content actually
changed, without writing anything. A real update re-runs the same scan
`install` does (`--fail-on` applies the same way) and refuses to overwrite a
skill whose on-disk content has drifted from what was last installed —
someone may have hand-edited it. Pass `--force` to overwrite anyway. Like
`audit prune`, a non-interactive or `--json` run needs `--yes`.

## Plan agent delivery

Name the agents this machine runs:

```sh
skillmux init --agent claude-code --agent codex --dry-run
```

`init` writes them to `agents` in `config.toml`. Add or remove one later
without rerunning setup:

```sh
skillmux agent add opencode --yes
skillmux agent remove codex --yes
```

If a dotfiles manager renders `config.toml`, set `agents` in its template
instead. The next render replaces whatever the CLI wrote.

Skillmux refuses to adopt an agent directory that points to the whole vault
because sync would reduce its visible skills. Review that migration first:

```sh
skillmux init --agent claude-code --migrate-full-vault \
  --core csv-formatter --dry-run
skillmux init --agent claude-code --migrate-full-vault \
  --core csv-formatter --yes
```

## Manage core pins

Core skills go to each configured agent's directory:

```sh
skillmux core pin csv-formatter --yes
skillmux core pin code-context systematic-debugging --yes
skillmux core unpin csv-formatter --yes
```

One command can change several skill IDs. Skillmux validates the complete
change before writing, so a conflict prevents the whole operation. Core stays
capped at 25 skills by default, which `[core].limit` overrides.

A pin or unpin runs the sync itself, so the change reaches each agent
directory in one command. Pass `--no-sync` to write the manifest alone when
batching several pins before one `skillmux sync`.

## Manage project groups

Create a group with the guided command:

```sh
skillmux project init
```

Maintain it with explicit commands:

```sh
skillmux project list
skillmux project show my-project
skillmux project add-path my-project ~/code/my-project --yes
skillmux project pin my-project code-context --yes
skillmux project attach my-project --agent claude-code --agent codex --yes
skillmux project unpin my-project code-context --yes
skillmux project detach my-project --agent codex --yes
skillmux project remove-path my-project ~/code/my-project --yes
skillmux project add-remote my-project ~/code/my-project --yes
skillmux project remove-remote my-project github.com/acme/my-project --yes
```

A group can name its repository by git remote as well as by path. A remote
follows the repository through renames and onto machines that clone it
elsewhere, because each machine finds its checkouts under the `project_roots`
in its own `config.toml`:

```sh
skillmux config set project_roots "~/code,~/work" --context local
```

`add-remote` takes a remote (`host/owner/name` or a clone URL) or a checkout,
the current Git root by default, and records its `origin` remote. One checkout
can belong to several groups; its directory then holds the union of their
skills, and sync names the group that asked for each one. `skillmux doctor`
reports paths and remotes that do not resolve on this machine under
`project_paths`. `add-remote` and `remove-remote` only edit the manifest, so
run `skillmux sync` afterwards. The first remote in a manifest is a key that
older skillmux releases reject, and the command says so in a note; upgrade
every machine that syncs the vault first. See
[project roots](configuration.md#project-roots).

`attach` and `detach` edit the group's `agents`. The vault shares that list, so
every machine that runs one of those agents, and has the project checked out,
gets the project's skills. Only `project init` creates a group; the other
commands refuse a group that does not exist.

`project init`, `pin` and `unpin` sync by default, and `--no-sync` turns that
off. A project directory this machine has never synced still needs its own
approval, which a pin's `--yes` does not give, so run `skillmux sync --yes`
once for a new checkout. The other maintenance commands update the manifest
and leave materialization to the next `skillmux sync`.

## Synchronize agent directories

```sh
skillmux sync --dry-run
skillmux sync
```

Sync compares the manifest with entries recorded in each agent directory's
`.skillmux` marker. It creates missing symlinks and removes stale managed
links.

With `vault_url` set in `config.toml` (see
[Vault remote](configuration.md#vault-remote)), sync first clones the vault
into `vault_path` or fast-forwards it from that remote, so one command fetches
and delivers. `--no-pull` skips the fetch and syncs what is on disk, and
`--dry-run` plans from a temporary copy brought up to date, leaving the vault
alone.

Install a vault-checkout Git hook when merges can change `skillmux.toml`:

```sh
skillmux sync --install-hook
```

The hook lives in the configured vault checkout and runs `skillmux sync` after
a merge. A sync that the hook starts from inside a pull does not pull again: skillmux
sets `SKILLMUX_SYNC_ACTIVE=1` for its own git calls, and a sync that sees it says
so and only delivers skills. If that variable is exported in your shell, plain
`skillmux sync` will not pull either, so unset it.
Without `vault_url`, Git and your deployment process, not Skillmux, keep
separate checkouts replicated and fresh.

## Inspect active state

Find which vault root serves a skill:

```sh
skillmux skill which code-context
```

If a local overlay shadows the configured checkout's copy, the output lists
both paths.

Inspect configuration and readiness:

```sh
skillmux config show
skillmux config diff
skillmux config status
skillmux doctor
```

## Use routing data to tune tiers

`resolve_skill` writes an audit row for each request. Summarize recent usage:

```sh
skillmux report --since 7d
skillmux report --server http://host:3000 --since 7d
skillmux report --context prod --since 7d
```

`skillmux report` aggregates total requests, empty shortlist count and rate,
retrieval totals across lanes (`exact`, `reranked`, `hybrid`, `lexical`), degraded
request counts, average latency in milliseconds, per-skill `candidate_count`, and
`top_empty_shortlist_queries`.

Skills with high candidate counts may belong in `[core]` or a project group.

A low score alone does not say whether a skill is missing or a description is
weak. The report splits weak matches by what the agent did after each resolve:

- `weak matches, nothing fetched`: no skill was fetched after the resolve,
  whether the shortlist was empty or not. These queries may need a skill that
  the vault does not have.
- `weak matches, fetched skill ranked low`: the agent fetched a skill that the
  shortlist placed below first, or did not include at all. That skill fits
  the query, so its description is the place to improve.

Each resolve is judged by its first fetch, the same rule the acceptance signal
uses. Resolves from the last two minutes of the window are left out of
`nothing fetched`, since their fetch may still be on its way.

The split relies on fetches that carry the `request_id` of their resolve.
Without any such fetch in the window, the report marks it unavailable. A fetch
without one cannot be matched to its resolve, so when the window has such
fetches the report notes their number under `nothing fetched`: some of those
queries may have been served after all.

`--placement` puts the numbers next to each skill's tier. It lists every skill
in this machine's vault under core, project groups or MCP only, with how often
it was shortlisted and fetched in the window and when it was last fetched and
shortlisted:

```sh
skillmux report --since 30d --placement
skillmux report --context prod --since 30d --placement
skillmux report --from audit.jsonl --since 30d --placement
```

Two flags mark the skills to look at first:

- `fetched often`: an MCP-only skill fetched at least 5 times in the window.
  Agents keep asking for it, so `[core]` or a project group may serve them
  better.
- `no routed use`: a core or project skill that no resolve shortlisted and no
  fetch requested in the window. Skillmux sees only MCP traffic, and an agent
  that reads a pinned skill from its own directory leaves no record. Treat the
  flag as a prompt to check whether the skill is still needed, not as proof
  that it is unused.

Skills that appear in the usage but not in this vault are listed last, which
shows usage of skills that were renamed or removed. The tiers always come from
the local vault and `skillmux.toml`, so run `--placement` where you change pins.
A server from before this view sends no fetch counts; the view then shows `?`
for them and flags no skill, since a pinned skill fetched by id would otherwise
look unused.

`--by-project` shows which skills each project uses, from the `project` label
agents pass to `resolve_skill` and `fetch_skill`:

```sh
skillmux report --since 30d --by-project
```

Each project gets its resolve and fetch counts and its most fetched skills.
Usage without a label is listed as `(unattributed)`, and the header says what
share of resolves and fetches carried one, so a low share reads as missing
labels rather than missing use. Each project also lists where its labels came
from: `connection` (a header, URL parameter or `SKILLMUX_PROJECT`, set in
configuration), `argument` (sent by the model), or `inherited` (a fetch sent
without a label, attributed to its resolve's project). Rows recorded before
sources existed count as `unknown`. See [MCP routing](mcp-routing.md) for how to set a
connection label. `report --json` always carries the same data as
`projects`, with or without `--by-project`.

`--since` accepts windows such as `1h`, `7d`, and `1m`, plus absolute dates and
timestamps.

Register a remote deployment once with `skillmux context add`, then reuse it by
name instead of retyping `--server` (and, if the deployment requires
authentication, its token) on every call:

```sh
skillmux context add prod --server http://host:3000 --token-env SKILLMUX_AUTH_TOKEN
skillmux report --context prod --since 7d
```

`--context` and bare `--server` both hit `GET /stats` on the target and require
an HTTP transport listening there. A stdio-only deployment (the common case
for an MCP server spawned by a host over stdin/stdout) has no such listener by
default. Give it a management port without switching its primary transport.
The port serves what the HTTP transport serves except the MCP endpoint:

```sh
skillmux serve --transport stdio --management-port 4317
```

The management port inherits the same `[server]` bind-posture rule as the `http`
transport (see [Configuration](configuration.md#http-server)): binding it
to anything other than a loopback address requires `server.auth_enabled =
true` with a token, or it refuses to start. `--management-port` is rejected
alongside `--transport http`, since that transport already serves the same
routes on `--port`. See
[Managing a stdio deployment](deployment.md#managing-a-stdio-deployment).

`--context`/`--server` work the same way for `audit prune`, `eval`, `eval
promote`, and `doctor` — each hits the matching `/admin/v1/*` route on the
named deployment instead of the local vault and audit db. See [CLI
reference](cli.md#administrative-http-api-adminv1) for the full remote
command surface and route table.

## Directory ownership and recovery

`skillmux agent remove <agent> --yes` stops syncing that agent's directory and
leaves the directory, marker, and files in place. Cleanup stays under your
control.

When a managed directory's marker still names a previous vault checkout after
a vault move, run `skillmux agent rehome --yes`. It covers every configured
agent directory and its existing project pins, validates each recorded managed
symlink, and then updates the `.skillmux` markers to the configured
`vault_path`. Use `--dry-run` first to inspect the marker paths. Rehome never
creates or removes skill links. It retargets a link only when it resolves
exactly to the previous `vault_path` recorded in its marker, and it refuses
legacy markers or any link that cannot be proven to belong to either the
previous or configured vault.

Restore managed agent directories to one symlink each that exposes the full
vault:

```sh
skillmux sync --restore-monolith
```

This operation removes the marker and per-skill links. It refuses to run when
unmanaged content makes the replacement unsafe. Re-adopt the directory with
`skillmux init` or `skillmux agent add` before running managed sync again.

Do not delete `.skillmux` markers by hand. The marker gives sync the ownership
record it needs to preserve unrelated content.

## Local overlays

Configure machine-specific override roots:

```toml
vault_path = "~/skills"
local_vault_paths = ["~/skills-local"]
```

Then record the relationship:

```sh
skillmux local-vault init ~/skills-local --yes
skillmux skill which my-skill
```

Read [Configuration](configuration.md#local-vault-overlays) for precedence,
pinning restrictions, and watcher behavior.
