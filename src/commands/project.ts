import { unknownOptionError, usageError } from "../arg-errors";
import { existsSync, lstatSync } from "node:fs";
import { basename, resolve } from "node:path";
import { normalizeProjectLabel } from "../project-label";
import { expandHome, loadConfig } from "../config";
import { isAgentId, planAgentSurfaces, SUPPORTED_AGENT_IDS, type AgentId } from "../init-agents";
import {
  applyInstructionPlan,
  planProjectInstructionSetup,
} from "../init-instructions";
import {
  type Manifest,
  parseManifest,
  pinProject,
  unpinProject,
  updateProjectAgents,
  updateProjectPaths,
  updateProjectRemotes,
  upsertProject,
  validateManifest,
  writeManifestAtomic,
  missingGroupError,
} from "../manifest";
import {
  MCP_PROJECT_REGISTRABLE_AGENTS,
  registerMcpServer,
  type McpRegistrationResult,
} from "../mcp-registration";
import { resolveProjectDirectory, suggestProjectName } from "../project-setup";
import { isGitCheckout, normalizeRemote, preferredRemote, reachableFromRoots } from "../project-remotes";
import {
  parseCommaList,
  promptMultiSelect,
  promptText,
  shouldUseWizard,
} from "../prompts";
import { dryRunTag, emitSuccess, isInteractive, unknownSubcommandError, warn } from "../output";
import { syncProjectDirectory } from "../project-sync";
import { confirmAction, confirmIfNeeded, loadManifestContext } from "./shared";
import { modifiedPinsWarning, pinCounts, syncAfterPin, unapprovedPinDirs } from "./sync";
import { isGlobalFlag } from "../global-flags";
const PROJECT_INIT_USAGE =
  "usage: skillmux project init [path] [--name <group>] [--skill <id>...] [--agent <id>...] [--register-mcp] [--yes] [--no-sync]";

interface ProjectInitArgs {
  path: string;
  name: string;
  skills: string[];
  agents: string[];
  registerMcp: boolean;
  yes: boolean;
  sync: boolean;
}

const TARGET_FLAG_REMOVED =
  "--target was removed; name the agents that should see the project's skills with --agent";

function requireAgentIds(agents: readonly string[]): AgentId[] {
  for (const agent of agents) {
    if (!isAgentId(agent)) {
      throw new Error(
        `unsupported agent "${agent}"; supported agents: ${SUPPORTED_AGENT_IDS.join(", ")}`,
      );
    }
  }
  return [...new Set(agents as AgentId[])];
}

function describeAgents(agents: readonly AgentId[]): string {
  return planAgentSurfaces(agents)
    .surfaces.map((surface) => `${surface.agents.join(", ")} (${surface.path})`)
    .join("; ");
}

function parseProjectInitArgs(args: string[]): ProjectInitArgs {
  let projectPath: string | undefined;
  let name: string | undefined;
  const skills: string[] = [];
  const agents: string[] = [];
  let registerMcp = false;
  let yes = false;
  let sync = true;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--name") {
      name = args[++i];
      if (!name) throw new Error("--name requires a group name");
    } else if (arg === "--skill") {
      const skill = args[++i];
      if (!skill) throw new Error("--skill requires a skill_id");
      skills.push(skill);
    } else if (arg === "--target") {
      throw new Error(TARGET_FLAG_REMOVED);
    } else if (arg === "--agent") {
      const agent = args[++i];
      if (!agent) throw new Error("--agent requires a name");
      agents.push(agent);
    } else if (arg === "--register-mcp") {
      registerMcp = true;
    } else if (arg === "--yes") {
      yes = true;
    } else if (arg === "--no-sync") {
      sync = false;
    } else if (
      isGlobalFlag(arg, "--dry-run", "--json") ||
      arg === "--interactive"
    ) {
      continue;
    } else if (arg.startsWith("-")) {
      throw unknownOptionError("project init", arg);
    } else if (projectPath) {
      throw new Error(PROJECT_INIT_USAGE);
    } else {
      projectPath = arg;
    }
  }

  const path = resolveProjectDirectory(
    projectPath ? expandHome(projectPath) : undefined,
  );
  return {
    path,
    name: name ?? suggestProjectName(basename(path)),
    skills,
    agents,
    registerMcp,
    yes,
    sync,
  };
}

export async function runProject(
  subCommand: string,
  args: string[],
  options: {
    isJson: boolean;
    dryRun: boolean;
    sync: (args: string[]) => Promise<void>;
  },
): Promise<void> {
  if (subCommand === "list" || subCommand === "show") {
    if (subCommand === "show" && !args[0]) {
      throw usageError("missing <group> argument", "usage: skillmux project show <group>");
    }
    const { manifest } = await loadManifestContext();
    const names =
      subCommand === "show"
        ? [args[0] ?? ""]
        : Object.keys(manifest.project ?? {});
    if (subCommand === "show" && !manifest.project?.[names[0]!]) {
      throw missingGroupError(names[0]!);
    }
    const projects = names.map((name) => ({
      name,
      paths: manifest.project?.[name]!.paths ?? [],
      remotes: manifest.project?.[name]!.remotes ?? [],
      skills: manifest.project?.[name]!.skills ?? [],
      agents: manifest.project?.[name]!.agents ?? [],
    }));
    emitSuccess({ isJson: options.isJson }, { projects }, () => {
      if (projects.length === 0) {
        console.log("no project groups configured");
      } else {
        for (const project of projects) {
          console.log(`${project.name}:`);
          console.log(`  paths: ${project.paths.join(", ") || "(none)"}`);
          if (project.remotes.length > 0) console.log(`  remotes: ${project.remotes.join(", ")}`);
          console.log(`  skills: ${project.skills.join(", ") || "(none)"}`);
          console.log(`  agents: ${project.agents.join(", ") || "(none)"}`);
        }
      }
    });
    return;
  }
  if (subCommand === "add-path" || subCommand === "remove-path") {
    const group = args[0];
    if (!group)
      throw usageError(
        "missing <group> argument",
        `usage: skillmux project ${subCommand} <group> [path] --yes`,
      );
    const rawPath = args[1]?.startsWith("-") ? undefined : args[1];
    const projectPath = resolveProjectDirectory(
      rawPath ? expandHome(rawPath) : undefined,
    );
    const yes = args.includes("--yes");
    if (!existsSync(projectPath) || !lstatSync(projectPath).isDirectory()) {
      throw new Error(`project path is not a directory: ${projectPath}`);
    }
    const { config, vaultPath, manifestPath, manifest } =
      await loadManifestContext();
    const updated = updateProjectPaths(manifest, group, {
      ...(subCommand === "add-path"
        ? { add: [projectPath] }
        : { remove: [projectPath] }),
    });
    validateManifest(
      updated,
      vaultPath,
      config.local_vault_paths.map(expandHome),
    );
    if (options.dryRun) {
      emitSuccess(
        { isJson: options.isJson },
        { subcommand: subCommand, group, path: projectPath },
        () => console.log(`${subCommand}: [project.${group}] ${projectPath} ${dryRunTag()}`),
      );
      return;
    }
    if (
      !(await confirmIfNeeded({
        confirmed: yes,
        isJson: options.isJson,
        prompt: `${subCommand} ${projectPath} in [project.${group}]?`,
        nonInteractiveError: `skillmux project ${subCommand} requires --yes when run non-interactively`,
      }))
    )
      return;
    writeManifestAtomic(manifestPath, updated);
    emitSuccess(
      { isJson: options.isJson },
      { subcommand: subCommand, group, path: projectPath },
      () => console.log(`${subCommand}: [project.${group}] ${projectPath}`),
    );
    return;
  }
  if (subCommand === "add-remote" || subCommand === "remove-remote") {
    const usage = `usage: skillmux project ${subCommand} <group> [remote|path] --yes`;
    const group = args[0];
    if (!group) throw usageError("missing <group> argument", usage);
    const target = args[1]?.startsWith("-") ? undefined : args[1];
    const remote = resolveRemoteArgument(target);
    const yes = args.includes("--yes");
    const { config, vaultPath, manifestPath, manifest } = await loadManifestContext();
    const updated = updateProjectRemotes(manifest, group, subCommand === "add-remote" ? { add: [remote] } : { remove: [remote] });
    validateManifest(updated, vaultPath, config.local_vault_paths.map(expandHome));
    const roots = (config.project_roots ?? []).map(expandHome);
    const notes = [
      // Without a root to search, the remote matches no checkout on this machine.
      ...(subCommand === "add-remote" && roots.length === 0
        ? ['config.toml sets no project_roots, so this machine finds no checkout of it. Add the directories you clone into, for example with skillmux config set project_roots "~/code" --context local.']
        : []),
      ...firstRemoteNotes(manifest, updated),
    ];
    const result = { subcommand: subCommand, group, remote, ...(notes.length > 0 ? { notes } : {}) };
    if (options.dryRun) {
      emitSuccess({ isJson: options.isJson }, result, () => {
        console.log(`${subCommand}: [project.${group}] ${remote} ${dryRunTag()}`);
        for (const note of notes) console.log(`note: ${note}`);
      });
      return;
    }
    if (
      !(await confirmIfNeeded({
        confirmed: yes,
        isJson: options.isJson,
        prompt: `${subCommand} ${remote} in [project.${group}]?`,
        nonInteractiveError: `skillmux project ${subCommand} requires --yes when run non-interactively`,
      }))
    )
      return;
    writeManifestAtomic(manifestPath, updated);
    emitSuccess({ isJson: options.isJson }, result, () => {
      console.log(`${subCommand}: [project.${group}] ${remote}`);
      for (const note of notes) console.log(`note: ${note}`);
    });
    return;
  }
  if (subCommand === "pin" || subCommand === "unpin") {
    const group = args[0];
    const skills = args.slice(1).filter((arg) => !arg.startsWith("-"));
    if (!group || skills.length === 0) {
      throw usageError(
        !group ? "missing <group> argument" : "missing <skill_id> argument",
        `usage: skillmux project ${subCommand} <group> <skill_id>... --yes [--no-sync]`,
      );
    }
    const yes = args.includes("--yes");
    const sync = !args.includes("--no-sync");
    const { config, vaultPath, manifestPath, manifest } =
      await loadManifestContext();
    let updated = manifest;
    for (const skill of skills) {
      updated =
        subCommand === "pin"
          ? pinProject(updated, skill, group)
          : unpinProject(updated, skill, group);
    }
    validateManifest(
      updated,
      vaultPath,
      config.local_vault_paths.map(expandHome),
    );
    if (options.dryRun) {
      emitSuccess(
        { isJson: options.isJson },
        { subcommand: subCommand, group, skill_ids: skills },
        () =>
          console.log(
            `${subCommand}: [project.${group}] ${skills.join(", ")} ${dryRunTag()}`,
          ),
      );
      return;
    }
    if (
      !(await confirmIfNeeded({
        confirmed: yes,
        isJson: options.isJson,
        prompt: `${subCommand} ${skills.join(", ")} in [project.${group}]?`,
        nonInteractiveError: `skillmux project ${subCommand} requires --yes when run non-interactively`,
      }))
    )
      return;
    writeManifestAtomic(manifestPath, updated);
    if (!options.isJson) console.log(`${subCommand}: [project.${group}] ${skills.join(", ")}`);
    // As with core pin: the pin reaches no agent until the links move, so sync now unless
    // --no-sync asks to batch.
    const synced = sync ? await syncAfterPin({ config, isJson: options.isJson }) : undefined;
    // A checkout this machine never synced gets no directory from a pin, so say where it is
    // missing rather than let synced: true read as delivered.
    const notApproved = synced ? unapprovedPinDirs(synced, group) : [];
    emitSuccess(
      { isJson: options.isJson },
      {
        subcommand: subCommand,
        group,
        skill_ids: skills,
        synced: synced !== undefined,
        not_approved: notApproved,
        dirs: synced?.dirs ?? [],
      },
      () => {
        for (const dir of notApproved) {
          console.log(`note: ${dir} was not created; run "skillmux sync --yes" to approve it`);
        }
      },
    );
    return;
  }
  if (subCommand === "attach" || subCommand === "detach") {
    const group = args[0];
    const usage = `usage: skillmux project ${subCommand} <group> --agent <id>... --yes`;
    if (!group) throw usageError("missing <group> argument", usage);
    const requested: string[] = [];
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "--agent") {
        const value = args[++i];
        if (!value) throw new Error("--agent requires a name");
        requested.push(value);
      } else if (args[i] === "--target") {
        throw new Error(TARGET_FLAG_REMOVED);
      } else if (
        args[i] !== "--yes" &&
        args[i] !== "--dry-run" &&
        args[i] !== "--json"
      ) {
        throw unknownOptionError(`project ${subCommand}`, args[i]);
      }
    }
    if (requested.length === 0) throw usageError("missing --agent <id> option", usage);
    const agents = requireAgentIds(requested);
    const { config, vaultPath, manifestPath, manifest } =
      await loadManifestContext();
    const updated = updateProjectAgents(manifest, group, {
      ...(subCommand === "attach" ? { attach: agents } : { detach: agents }),
    });
    validateManifest(
      updated,
      vaultPath,
      config.local_vault_paths.map(expandHome),
    );
    // Several agents share one directory (e.g. opencode/windsurf both read
    // ~/.agents/skills), so show the directory too, making it clear at
    // confirmation time which folder inside the project this affects.
    const display = describeAgents(agents);
    const payload = {
      subcommand: subCommand,
      group,
      agents: updated.project![group]!.agents,
    };
    if (options.dryRun) {
      emitSuccess({ isJson: options.isJson }, payload, () =>
        console.log(`${subCommand}: [project.${group}] ${display} ${dryRunTag()}`),
      );
      return;
    }
    if (
      !(await confirmIfNeeded({
        confirmed: args.includes("--yes"),
        isJson: options.isJson,
        prompt: `${subCommand} [project.${group}] ${subCommand === "attach" ? "to" : "from"} ${display}?`,
        nonInteractiveError: `skillmux project ${subCommand} requires --yes when run non-interactively`,
      }))
    )
      return;
    writeManifestAtomic(manifestPath, updated);
    emitSuccess({ isJson: options.isJson }, payload, () =>
      console.log(`${subCommand}: [project.${group}] ${display}`),
    );
    return;
  }
  if (subCommand === "sync") {
    let target: string | undefined;
    for (const arg of args) {
      if (arg === "--dry-run" || arg === "--json") continue;
      if (arg.startsWith("-")) throw unknownOptionError("project sync", arg);
      if (target !== undefined) {
        throw usageError(`unexpected argument: ${arg}`, "usage: skillmux project sync [path] [--dry-run]");
      }
      target = arg;
    }
    const start = target === undefined ? process.cwd() : resolve(expandHome(target));
    if (!existsSync(start) || !lstatSync(start).isDirectory()) throw new Error(`not a directory: ${start}`);
    // A path inside a checkout means that checkout, as it does with no path at all.
    const path = resolveProjectDirectory(undefined, { cwd: start });
    const result = await syncProjectDirectory(path, { config: await loadConfig(), dryRun: options.dryRun });
    emitSuccess({ isJson: options.isJson }, result, () => {
      const suffix = options.dryRun ? ` ${dryRunTag()}` : "";
      if (result.status === "not_git") console.log(`${path}: not a git checkout, nothing to sync`);
      else if (result.status === "no_manifest") console.log("no skillmux.toml found at vault root, nothing to sync");
      else if (result.status === "no_match") console.log(`${path}: no project group owns this checkout`);
      else if (result.pins.length === 0) {
        console.log(`${path}: ${result.groups.join(", ")} feeds no agent this machine syncs`);
      } else {
        for (const pin of result.pins) {
          if (pin.adopted) {
            console.log(
              `${pin.groups.join(", ")} -> ${pin.pin_dir}: adopted existing directory; entries already there stay unmanaged${suffix}`,
            );
          }
          console.log(`${pin.groups.join(", ")} -> ${pin.pin_dir}: ${pinCounts(pin)}${suffix}`);
          if (pin.skipped.length > 0) warn(`refused to sync ${pin.skipped.join(", ")}: skill directory contains a symlink`);
          if (pin.modified.length > 0) warn(modifiedPinsWarning(pin.pin_dir, pin.modified));
        }
      }
      if (result.status === "synced") {
        for (const old of result.retired) {
          console.log(`${old.dir}: retired, no agent is synced here any more: -${old.removed.length}${old.removed_dir ? ", directory removed" : ""}${suffix}`);
        }
      }
    });
    return;
  }
  if (subCommand !== "init")
    throw unknownSubcommandError("project", subCommand, [
      "init",
      "sync",
      "list",
      "show",
      "add-path",
      "remove-path",
      "add-remote",
      "remove-remote",
      "pin",
      "unpin",
      "attach",
      "detach",
    ]);
  let request = parseProjectInitArgs(args);
  const guided = shouldUseWizard(args, {
    interactive: isInteractive(),
    json: options.isJson,
    dryRun: options.dryRun,
  });
  if (!existsSync(request.path))
    throw new Error(`project path does not exist: ${request.path}`);
  if (!lstatSync(request.path).isDirectory()) {
    throw new Error(`project path is not a directory: ${request.path}`);
  }

  const { config, vaultPath, manifestPath, manifest } =
    await loadManifestContext();
  const localVaultPaths = config.local_vault_paths.map(expandHome);
  if (guided) {
    const name = await promptText("Project group", request.name);
    const agents = await promptMultiSelect(
      "Which agents should receive project skills?",
      SUPPORTED_AGENT_IDS.map((agent) => ({
        value: agent,
        label: agent,
        selected:
          request.agents.length === 0
            ? config.agents.includes(agent)
            : request.agents.includes(agent),
      })),
    );
    const skills = parseCommaList(
      await promptText(
        "Project skill IDs, comma-separated",
        request.skills.join(","),
      ),
    );
    request = { ...request, name, agents, skills };
  }
  // Local MCP registration + instruction writing are independent of skill
  // pins — only offered for agents with a verified project-scoped CLI
  // command (currently just claude-code; see MCP_PROJECT_REGISTRABLE_AGENTS).
  const registrableAgents = request.agents.filter((agent) =>
    MCP_PROJECT_REGISTRABLE_AGENTS.includes(agent as AgentId),
  ) as AgentId[];
  if (guided && registrableAgents.length > 0) {
    request = {
      ...request,
      registerMcp: await confirmAction(
        `Also register skillmux as a project-scoped MCP server for ${registrableAgents.join(", ")}? ` +
          `This writes ${request.path}/.mcp.json, shared via git.`,
      ),
    };
  }
  // A project always records its agents explicitly: with no --agent, it
  // takes this machine's own agents rather than an empty list that would
  // silently sync nowhere.
  const projectAgents = requireAgentIds(
    request.agents.length > 0 ? request.agents : config.agents,
  );
  if (projectAgents.length === 0) {
    throw new Error(
      "project init needs --agent <id> (no agents are configured in config.toml to default to)",
    );
  }
  // A checkout this machine's project roots reach is recorded by its remote, which keeps the group
  // through a rename and on machines that clone it elsewhere. Anything else is recorded by path.
  const remote =
    isGitCheckout(request.path) && reachableFromRoots(request.path, (config.project_roots ?? []).map(expandHome))
      ? preferredRemote(request.path)
      : null;
  const updated = upsertProject(manifest, {
    name: request.name,
    paths: remote ? [] : [request.path],
    remotes: remote ? [remote] : [],
    skills: request.skills,
    agents: projectAgents,
  });
  const { notes } = validateManifest(updated, vaultPath, localVaultPaths);
  notes.push(...firstRemoteNotes(manifest, updated));

  // The project-local instruction block only teaches an agent to call
  // resolve_skill/fetch_skill (MCP tools) — write it only for agents that
  // are actually getting a project-scoped MCP registration this run.
  const mcpInstructionAgents = request.registerMcp ? registrableAgents : [];
  const instructionPlan = planProjectInstructionSetup(
    mcpInstructionAgents,
    request.path,
  );
  const hasInstructionWrites = instructionPlan.changes.some(
    (change) => change.status !== "unchanged",
  );

  const plan = {
    mode: "project",
    project: request.name,
    path: request.path,
    ...(remote ? { remote } : {}),
    skills: request.skills,
    agents: projectAgents,
    sync: request.sync,
    notes,
    instructions: instructionPlan.changes.map(({ path, agents, status }) => ({
      path,
      agents,
      status,
    })),
    register_mcp_for: mcpInstructionAgents,
  };

  if (options.dryRun) {
    emitSuccess({ isJson: options.isJson }, { plan }, () =>
      console.log(`project plan: ${JSON.stringify(plan)}`),
    );
    return;
  }
  if (!request.yes) {
    if (!options.isJson && isInteractive()) {
      if (guided) {
        console.log("\nReview");
        console.log(`  project: ${request.name}`);
        console.log(`  path: ${request.path}`);
        if (remote) console.log(`  recorded by remote: ${remote}`);
        console.log(`  agents: ${projectAgents.join(", ")}`);
        console.log(`  skills: ${request.skills.join(", ") || "(none)"}`);
        console.log(
          `  instructions: ${instructionPlan.changes.filter((change) => change.status !== "unchanged").length} file(s)`,
        );
        console.log(
          `  MCP registration: ${mcpInstructionAgents.join(", ") || "(none)"}`,
        );
        console.log(`  sync: ${request.sync ? "yes" : "no"}`);
      }
      if (
        !(await confirmAction(
          `apply project setup for ${request.name} at ${request.path}?`,
        ))
      ) {
        console.log("project setup cancelled");
        return;
      }
    } else {
      throw new Error(
        "skillmux project init requires --yes when run non-interactively",
      );
    }
  }

  writeManifestAtomic(manifestPath, updated);
  if (hasInstructionWrites) {
    try {
      applyInstructionPlan(instructionPlan);
    } catch (error) {
      throw new Error(
        `project configuration was saved, but writing instruction files failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  if (request.sync) {
    try {
      // Reaching here already required approval above (request.yes, or an
      // accepted interactive confirmAction), which covers the project
      // directories this setup implies, so sync's own project-path gate would
      // just be a redundant (and, non-interactively, silently-skipping) re-ask.
      await options.sync(["--yes"]);
    } catch (error) {
      throw new Error(
        `project configuration was saved, but sync failed; fix the reported issue and run "skillmux sync": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // Best-effort and outside the checks above: this mutates another tool's
  // own config, not skillmux's, so a registration failure is reported, never
  // rolled back — the successful project setup above still stands either way.
  const mcpRegistrations: McpRegistrationResult[] = [];
  if (request.registerMcp) {
    for (const agent of registrableAgents) {
      mcpRegistrations.push(
        await registerMcpServer(agent, {
          scope: "project",
          cwd: request.path,
          // The directory name, as an agent would send it, so both sources name the project alike.
          projectLabel: normalizeProjectLabel(basename(request.path)) ?? undefined,
        }),
      );
    }
  }

  emitSuccess(
    { isJson: options.isJson },
    {
      result: {
        ...plan,
        instructions_changed: instructionPlan.changes
          .filter((change) => change.status !== "unchanged")
          .map((change) => change.path),
        mcp_registrations: mcpRegistrations,
      },
    },
    () => {
      console.log(`project "${request.name}" ready at ${request.path}`);
      if (remote) console.log(`  recorded by remote: ${remote}`);
      for (const note of notes) console.log(`note: ${note}`);
      for (const registration of mcpRegistrations) {
        console.log(
          registration.ok
            ? `MCP registered: ${registration.agent} (project scope)`
            : `MCP registration failed for ${registration.agent}: ${registration.error}`,
        );
      }
    },
  );
}

/**
 * The remote an add-remote or remove-remote argument names: a clone URL or host/owner/name, or a
 * checkout directory (the current one when absent), whose origin or only remote is taken.
 */
function resolveRemoteArgument(target: string | undefined): string {
  // A URL or scp-like address is always a remote. A bare host/owner/name could also be a relative
  // directory, so an existing directory wins.
  const looksLikeUrl = target !== undefined && (/^[a-z][a-z0-9+.-]*:\/\//i.test(target) || /^[^/\s]+:/.test(target));
  const isDirectory = target !== undefined && existsSync(expandHome(target)) && lstatSync(expandHome(target)).isDirectory();
  const asRemote = target && (looksLikeUrl || !isDirectory) ? normalizeRemote(target) : null;
  if (asRemote) return asRemote;
  const dir = resolveProjectDirectory(target ? expandHome(target) : undefined);
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) {
    throw new Error(`not a git remote (host/owner/name or a clone URL) or a directory: ${target}`);
  }
  if (!isGitCheckout(dir)) throw new Error(`${dir} is not the top of a git checkout`);
  const remote = preferredRemote(dir);
  if (!remote) {
    throw new Error(`${dir} has no remote to use: it needs an "origin" remote or exactly one remote; or pass host/owner/name`);
  }
  return remote;
}

/**
 * When a manifest gains its first remote, machines on a skillmux without remotes stop reading it.
 * Say so, since `requires` is what turns their parse error into an upgrade message.
 */
function firstRemoteNotes(before: Manifest, after: Manifest): string[] {
  const hasRemotes = (manifest: Manifest) =>
    Object.values(manifest.project ?? {}).some((group) => (group.remotes ?? []).length > 0);
  if (hasRemotes(before) || !hasRemotes(after)) return [];
  return [
    "skillmux.toml now lists a project remote. A skillmux from before project remotes rejects it as an unknown key, " +
      "so upgrade every machine that syncs this vault, and set requires in skillmux.toml to the first release with remotes so older ones say which version they need.",
  ];
}
