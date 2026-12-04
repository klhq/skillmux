---
name: skillmux-manage
description: Manage skillmux itself. Use when the user asks which skills they have, which skills are used and where they belong, wants a skill made core or project-scoped, wants skills installed from a Git repository, wants a project's skills to follow its repository, or asks about skillmux status, sync, usage reports, or updates.
skillmux_version: "{{version}}"
---

# Managing skillmux

This skill matches skillmux {{version}}. If `skillmux --version` prints a different version, run `skillmux --help --json` and trust its output over this text.

## Ground rules

1. Pass `--json` to every command and read the `data` field of the result. A failure has `ok: false` and an `error.code`; `USAGE_ERROR` means the arguments were wrong, and `error.message` shows the usage.
2. Before any command that writes, run it once with `--dry-run` and show the user what would change.
3. Pass `--yes` only after the user has confirmed that change. Never add it on your own to get past a prompt.
4. Do not edit `skillmux.toml`, `config.toml`, or agent skill directories by hand. The commands below keep them consistent, and `skillmux config set <key> <value>` changes a config key.
5. To learn which commands exist and which ones write, run `skillmux --help --json`. Each command lists its flags, its subcommands, and `writes` or `writing_subcommands`. `skillmux <command> --help` explains one command.

## Look before you change anything

- `skillmux status --json` shows the vault, core usage against its limit, project groups, each agent's skill directory, and any problem that needs fixing.
- `skillmux skill list --json` lists every skill with its description and placement: `core` (every agent sees it), `project` (only the groups in `project_groups`), or `mcp-only` (found through `resolve_skill` and `fetch_skill`). `--placement core` filters to one placement.
- `skillmux skill which <skill_id> --json` shows which vault root serves a skill and which roots it shadows.
- `skillmux project list --json`, `skillmux project show <group> --json` and `skillmux agent list --json` show project groups and configured agents.
- `skillmux doctor --json` runs the deeper checks. `sync_drift` lists pins that have not reached an agent directory, and `project_paths` lists project paths and remotes that do not resolve on this machine.

## Decide where a skill belongs

Read the usage before moving a skill between tiers. `--since` takes a window such as `7d` or `30d`.

```sh
skillmux report --since 30d --placement --json
```

Check `data.placement.fetch_counts_available` first. When it is false, the source predates fetch counts, so no skill gets a flag; tell the user the suggestions are unavailable rather than that nothing needs changing. `data.placement.skills` gives each skill's `placement`, `candidate_count` (times it was shortlisted), `fetch_count` and last use. Its `flag` is the suggestion:

- `fetched_often`: an MCP-only skill fetched at least `frequent_fetches` times. Suggest pinning it, to core if many projects use it and to a project group if one does.
- `no_routed_use`: a pinned skill that MCP never shortlisted or fetched. Native use is not recorded, so ask the user before unpinning it.

To see which project uses what, run `skillmux report --since 30d --by-project --json`. `data.projects` lists each project's resolves, fetches and most fetched `skills`. An entry with `project: null` gathers calls that arrived without a label.

`data.weak_matches` points at missing or poorly described skills. When its `available` is false, no fetch in the window names the resolve it followed, so it cannot tell them apart:

- `no_fit`: queries after which nothing was fetched. No skill may fit, so one may be worth installing or writing.
- `ranked_low`: queries whose fetched skill ranked below first or was not shortlisted. Its description may need clearer task words.

A report with no resolves or fetches warns which database it read. Routing may run elsewhere:

- On a shared server: pass `--context <name>`.
- In another database: pass `--db <path>`.
- In a stdio server inside a container: run `skillmux audit export --since 30d --out <file>` where its database lives, then `skillmux report --from <file> --since 30d`.

Exports carry raw user queries, so treat the file as private.

## Common tasks

Make a skill core. Core skills load into every session, so each one costs context. Check `status` first: `core.count` must stay below `core.limit`.

```sh
skillmux core pin <skill_id> --dry-run --json
skillmux core pin <skill_id> --yes --json
```

Remove a skill from core with `skillmux core unpin <skill_id>`. It goes back to `mcp-only` and stays reachable through `resolve_skill`.

Scope a skill to one project instead of every session:

```sh
skillmux project list --json
skillmux project pin <group> <skill_id> --dry-run --json
skillmux project pin <group> <skill_id> --yes --json
```

Pins and unpins sync themselves; `--no-sync` writes only the manifest, for batching several pins before one `skillmux sync`. Check `data.not_approved` in the result: a directory listed there did not receive the pin. Only `project init` creates a group:

```sh
skillmux project init <path> --name <group> --agent <agent> --skill <skill_id> --dry-run --json
```

## Make a project follow its repository

A group can name its repository by Git remote instead of by path, so it survives a renamed directory and finds the checkout on another machine. Each machine looks for checkouts under its `project_roots`, the directories it clones into:

```sh
skillmux config get project_roots --json
skillmux config set project_roots "~/code,~/work" --context local --dry-run --json
skillmux project add-remote <group> <path-or-remote> --dry-run --json
```

`add-remote` takes a remote (`host/owner/name` or a clone URL) or a checkout, and defaults to the current Git root, so pass the checkout explicitly. Relay every entry of `data.notes` to the user. The first remote in a manifest makes older skillmux releases reject it, so confirm that every machine syncing the vault is upgraded before running it with `--yes`. `add-remote` does not sync: run `skillmux sync --dry-run`, then `skillmux sync --yes` once the user agrees. `project_roots` belongs to this machine, so set it with `--context local` even when a remote context is the default. One checkout may belong to several groups; sync links the union of their skills.

## Install and update

Install skills from a Git repository. `<repo>` is `owner/repo`, `owner/repo/path` or a Git URL. A repository without a root `SKILL.md` installs every skill it holds; `--only <id>,<id>` limits that to the named ones. Each skill is scanned, and one that fails the scan is blocked while the rest install, so report every blocked, invalid or skipped skill to the user.

```sh
skillmux install <repo> --dry-run --json
skillmux install <repo> --yes --json
```

Check for upstream changes to installed skills, then update:

```sh
skillmux outdated --json
skillmux update <skill_id> --dry-run --json
skillmux update <skill_id> --yes --json
```

Sync pinned skills into the agents' directories after batching pins or after a vault update:

```sh
skillmux sync --dry-run
skillmux sync --yes
```

Add an agent to this machine with `skillmux agent add <agent> --yes`.

## When something looks wrong

- A skill is missing from `skill list`: look at `data.invalid` in the same result. It names skills whose `SKILL.md` could not be read, with the reason.
- A skill is missing from an agent: run `skillmux status --json` and look for an agent directory whose `state` is not `managed`, then run `skillmux sync`.
- A project's skills are missing: check `project_paths` in `skillmux doctor --json`. A path that moved or a remote with no checkout under `project_roots` shows there. A pin lists a checkout this machine has never synced under `not_approved`; ask the user before running `skillmux sync --yes` to create its directory.
- `REMOTE_CONTEXT_UNSUPPORTED`: the command only works on the machine that owns the agent directories. Drop `--context` and `--server`, or pass `--context local`.
- After a skillmux upgrade, run `skillmux init --manage-skill --yes` to refresh this skill.
