import { existsSync } from "node:fs";
import { PROJECT_ENV, PROJECT_HEADER_NAME } from "./project-label";
import { homeDirectory } from "./config";
import { join } from "node:path";
import { isAgentId, SUPPORTED_AGENT_IDS, type AgentId } from "./agent-ids";
import { remoteAuthorizationHeader, type McpRemote } from "./mcp-remote";

export { isAgentId, SUPPORTED_AGENT_IDS, type AgentId };

/**
 * The directory an agent reads skills from. Internal: users only ever name
 * agents, and several agents share one surface (opencode, github-copilot,
 * windsurf, goose and hermes all read ~/.agents/skills). The id is what a
 * directory's .skillmux marker records as its owner.
 */
export type SurfaceId = "agent-skills" | "claude-code" | "codex" | "antigravity" | "openclaw" | "grok" | "kiro";

export interface DetectedAgent {
  agent: AgentId;
  evidence: string;
}

export type McpRegistrationScope = "user" | "project";

export interface McpRegistrationCommand {
  command: string;
  /**
   * Returns undefined when this agent's CLI has no way to register at the requested scope.
   * `projectLabel`, for a project-scoped local server, labels every call with the project.
   */
  buildArgs: (scope: McpRegistrationScope, remote?: McpRemote, projectLabel?: string) => string[] | undefined;
}

interface AgentPathOptions {
  home: string;
  codexHome: string;
}

interface AgentInstructionOptions extends AgentPathOptions {
  claudeConfigDir: string;
}

/**
 * The single source of truth for what each agent supports. Every other
 * module (detection, skill-surface planning, readiness reporting, MCP
 * registration, instruction files, shell completions, CLI help text) reads
 * from this record instead of keeping its own copy — see git history for
 * what it looked like before consolidation (agent support was duplicated
 * across 6+ files and could silently drift, e.g. shell completions offering
 * goose/hermes for `project init` when they can't actually be attached).
 */
interface AgentDefinition {
  id: AgentId;
  /**
   * Every directory the agent reads skills from, in the agent's own precedence order:
   * `global` under the home directory, `workspace` under a checkout (the same relative
   * path, such as .agents/skills). `workspace` defaults to `global`. Record what the agent
   * was seen to read, not what its docs promise: planning relies on these lists to give
   * every agent each skill exactly once.
   */
  reads: { global: readonly SurfaceId[]; workspace?: readonly SurfaceId[] };
  /**
   * The agent was seen to load one copy when the same skill name sits in two directories it
   * reads, so writing both is harmless. Without it, an agent that reads two written
   * directories shows every skill twice.
   */
  dedupes?: true;
  /** Filesystem evidence used by guided-mode agent detection. */
  detectionPath?: (options: AgentPathOptions) => string;
  instructions?: {
    global?: (options: AgentInstructionOptions) => string;
    project?: (projectRoot: string) => string;
  };
  /**
   * Only set for agents whose own CLI's exact registration command was
   * verified against its own --help, not guessed from docs. Every other
   * agent falls back to printing the registration snippet (see
   * printLastMile in init.ts) rather than a guessed command.
   */
  mcpRegistration?: McpRegistrationCommand;
}

export interface PlannedAgentSurface {
  id: SurfaceId;
  path: string;
  agents: AgentId[];
}

export interface AgentSurfacePlan {
  agents: AgentDefinition[];
  surfaces: PlannedAgentSurface[];
}

type ReadinessStatus = "ready" | "planned" | "manual" | "not-applicable";

export interface ReadinessAxis {
  status: ReadinessStatus;
  detail: string;
}

export interface AgentReadiness {
  agent: AgentId;
  skillSurface: ReadinessAxis;
  mcpRegistration: ReadinessAxis;
  instructionSetup: ReadinessAxis;
}

const AGENTS: Record<AgentId, AgentDefinition> = {
  "claude-code": {
    id: "claude-code",
    reads: { global: ["claude-code"] },
    detectionPath: ({ home }) => join(home, ".claude"),
    instructions: {
      global: ({ claudeConfigDir }) => join(claudeConfigDir, "CLAUDE.md"),
      project: (projectRoot) => join(projectRoot, "CLAUDE.md"),
    },
    mcpRegistration: {
      command: "claude",
      // claude mcp add --scope: local (default, unshared), project (writes a
      // committed .mcp.json), or user (global). "project" is the only shared
      // option, so that's what a project-scoped registration means here.
      // For a remote endpoint the header option is variadic, so it has to come
      // after the name and URL or it would take them as header values.
      // --env is variadic too, so it also follows the name.
      buildArgs: (scope, remote, projectLabel) => {
        const claudeScope = scope === "project" ? "project" : "user";
        if (remote) {
          return [
            "mcp", "add", "--transport", "http", "-s", claudeScope, "skillmux", remote.url,
            ...(remote.tokenEnv ? ["-H", `Authorization: ${remoteAuthorizationHeader(remote.tokenEnv)}`] : []),
            ...(scope === "project" && projectLabel ? ["-H", `${PROJECT_HEADER_NAME}: ${projectLabel}`] : []),
          ];
        }
        const label = scope === "project" && projectLabel ? ["-e", `${PROJECT_ENV}=${projectLabel}`] : [];
        return ["mcp", "add", "-s", claudeScope, "skillmux", ...label, "--", "skillmux", "serve"];
      },
    },
  },
  codex: {
    id: "codex",
    // Codex 0.177 loads skills from $CODEX_HOME/skills and ~/.agents/skills, and in a checkout
    // from .codex/skills and .agents/skills. It shows a skill found in two of them twice.
    reads: { global: ["agent-skills", "codex"] },
    detectionPath: ({ codexHome }) => codexHome,
    instructions: {
      global: ({ codexHome }) => join(codexHome, "AGENTS.md"),
    },
    mcpRegistration: {
      command: "codex",
      // codex mcp add has no --scope flag at all — it always writes to the
      // global ~/.codex/config.toml, so project scope is not representable.
      buildArgs: (scope, remote) => {
        if (scope === "project") return undefined;
        if (remote) {
          return [
            "mcp", "add", "skillmux", "--url", remote.url,
            ...(remote.tokenEnv ? ["--bearer-token-env-var", remote.tokenEnv] : []),
          ];
        }
        return ["mcp", "add", "skillmux", "--", "skillmux", "serve"];
      },
    },
  },
  opencode: {
    id: "opencode",
    reads: { global: ["agent-skills"] },
    detectionPath: ({ home }) => join(home, ".config", "opencode"),
    instructions: {
      global: ({ home }) => join(home, ".config", "opencode", "AGENTS.md"),
    },
  },
  "github-copilot": {
    id: "github-copilot",
    reads: { global: ["agent-skills"] },
    detectionPath: ({ home }) => join(home, ".config", "github-copilot"),
  },
  windsurf: {
    id: "windsurf",
    reads: { global: ["agent-skills"] },
    detectionPath: ({ home }) => join(home, ".codeium", "windsurf"),
  },
  antigravity: {
    id: "antigravity",
    // Agy 1.5 reads ~/.gemini/config/skills and ~/.agents/skills (the first wins a name
    // collision). In a workspace it reads only .agents/skills, not .gemini or .claude.
    reads: { global: ["antigravity", "agent-skills"], workspace: ["agent-skills"] },
    instructions: {
      global: ({ home }) => join(home, ".gemini", "GEMINI.md"),
    },
  },
  goose: {
    id: "goose",
    // goose 1.63 reads ~/.claude/skills and ~/.agents/skills, and keeps one copy of a name
    // found in both, so a machine that also runs Claude Code is fine.
    reads: { global: ["agent-skills", "claude-code"] },
    dedupes: true,
    detectionPath: ({ home }) => join(home, ".config", "goose"),
    instructions: {
      global: ({ home }) => join(home, ".config", "goose", ".goosehints"),
    },
  },
  hermes: {
    id: "hermes",
    reads: { global: ["agent-skills"] },
    detectionPath: ({ home }) => join(home, ".hermes"),
    instructions: {
      global: ({ home }) => join(home, ".hermes.md"),
    },
  },
  pi: {
    id: "pi",
    reads: { global: ["agent-skills"] },
    detectionPath: ({ home }) => join(home, ".pi", "agent"),
    instructions: {
      global: ({ home }) => join(home, ".pi", "agent", "AGENTS.md"),
    },
    mcpRegistration: {
      command: "pi",
      // pi mcp add writes ~/.pi/agent/mcp.json. Its -l flag writes .pi/mcp.json,
      // but project init's registration is the shared .mcp.json flow, so only
      // user scope is offered. Verified against `pi mcp add --help` (pi 0.99).
      buildArgs: (scope, remote) => {
        if (scope === "project") return undefined;
        if (remote) {
          return [
            "mcp", "add", "skillmux", "--url", remote.url,
            ...(remote.tokenEnv ? ["--bearer-token-env-var", remote.tokenEnv] : []),
          ];
        }
        return ["mcp", "add", "skillmux", "--", "skillmux", "serve"];
      },
    },
  },
  openclaw: {
    id: "openclaw",
    // Its own directory first, then the shared one. Both hold the same skill
    // names, so a pin in each would trigger OpenClaw's precedence rules; the
    // planner writes only the shared directory.
    reads: { global: ["openclaw", "agent-skills"] },
    detectionPath: ({ home }) => join(home, ".openclaw"),
  },
  "grok-build": {
    id: "grok-build",
    reads: { global: ["grok"] },
    detectionPath: ({ home }) => join(home, ".grok"),
  },
  "deepseek-harness": {
    id: "deepseek-harness",
    reads: { global: ["agent-skills"] },
    detectionPath: ({ home }) => join(home, ".dsh"),
  },
  cursor: {
    id: "cursor",
    // Also reads ~/.cursor/skills; the shared directory is documented as read.
    reads: { global: ["agent-skills"] },
    detectionPath: ({ home }) => join(home, ".cursor"),
  },
  amp: {
    id: "amp",
    // Reads ~/.config/agents/skills, ~/.agents/skills and ~/.config/amp/skills.
    reads: { global: ["agent-skills"] },
    detectionPath: ({ home }) => join(home, ".config", "amp"),
    mcpRegistration: {
      command: "amp",
      // `amp mcp add <name> -- <command>` writes amp.mcpServers in the user
      // settings (ampcode.com/docs/customize/mcp). The documented URL form has
      // no header option, so a shared HTTP server is left to the printed snippet.
      buildArgs: (scope, remote) => {
        if (scope === "project" || remote) return undefined;
        return ["mcp", "add", "skillmux", "--", "skillmux", "serve"];
      },
    },
  },
  kiro: {
    id: "kiro",
    // The docs list ~/.kiro/skills only, and say the CLI and Web do not read it.
    reads: { global: ["kiro"] },
    detectionPath: ({ home }) => join(home, ".kiro"),
  },
  "factory-droid": {
    id: "factory-droid",
    // Also reads ~/.factory/skills.
    reads: { global: ["agent-skills"] },
    detectionPath: ({ home }) => join(home, ".factory"),
  },
  junie: {
    id: "junie",
    // Also reads ~/.junie/skills.
    reads: { global: ["agent-skills"] },
    detectionPath: ({ home }) => join(home, ".junie"),
  },
  "roo-code": {
    id: "roo-code",
    // Also reads ~/.roo/skills, which outranks the shared directory.
    reads: { global: ["agent-skills"] },
    detectionPath: ({ home }) => join(home, ".roo"),
  },
  omp: {
    id: "omp",
    // oh-my-pi, a Pi fork. Its agents provider reads .agent[s]/skills at user
    // level and has its own toggle, separate from the Claude, Codex and Pi ones.
    // Its MCP servers are added inside a session (/mcp add), so there is no CLI to run.
    reads: { global: ["agent-skills"] },
    detectionPath: ({ home }) => join(home, ".omp"),
  },
};

export function getAgentDefinition(agent: AgentId): AgentDefinition {
  return AGENTS[agent];
}

export function detectInstalledAgents(
  options: {
    home?: string;
    codexHome?: string;
    exists?: (path: string) => boolean;
  } = {},
): DetectedAgent[] {
  const home = options.home ?? homeDirectory();
  const codexHome = options.codexHome ?? join(home, ".codex");
  const exists = options.exists ?? existsSync;
  return SUPPORTED_AGENT_IDS.flatMap((agent) => {
    const evidence = AGENTS[agent].detectionPath?.({ home, codexHome });
    return evidence && exists(evidence) ? [{ agent, evidence }] : [];
  });
}

function surfacePath(
  surfaceId: SurfaceId,
  options: { home: string; codexHome?: string },
): string {
  if (surfaceId === "agent-skills") return join(options.home, ".agents", "skills");
  if (surfaceId === "claude-code") return join(options.home, ".claude", "skills");
  if (surfaceId === "codex") return join(options.codexHome ?? join(options.home, ".codex"), "skills");
  if (surfaceId === "openclaw") return join(options.home, ".openclaw", "skills");
  if (surfaceId === "grok") return join(options.home, ".grok", "skills");
  if (surfaceId === "kiro") return join(options.home, ".kiro", "skills");
  if (surfaceId === "antigravity") return join(options.home, ".gemini", "config", "skills");
  throw new Error(`unknown surface "${surfaceId satisfies never}"`);
}

function defaultCodexHome(): string | undefined {
  const value = process.env.CODEX_HOME;
  if (!value) return undefined;
  return value.startsWith("~") ? join(homeDirectory(), value.slice(1)) : value;
}

function agentReads(agent: AgentDefinition, scope: "global" | "workspace"): readonly SurfaceId[] {
  return scope === "workspace" ? (agent.reads.workspace ?? agent.reads.global) : agent.reads.global;
}

/**
 * The one directory sync writes for this agent. It must be read both under home and in a
 * checkout, because a project pin goes to the same relative path inside the checkout. The
 * shared ~/.agents/skills wins whenever the agent reads it, because that covers every other
 * reader of it at once; otherwise the agent's own first directory is used.
 */
function chooseSurface(agent: AgentDefinition): SurfaceId {
  const workspace = agentReads(agent, "workspace");
  const candidates = agent.reads.global.filter((id) => workspace.includes(id));
  if (candidates.length === 0) throw new Error(`agent "${agent.id}" reads no directory both under home and in a checkout`);
  return candidates.includes("agent-skills") ? "agent-skills" : candidates[0]!;
}

const ALL_SURFACES: readonly SurfaceId[] = ["agent-skills", "claude-code", "codex", "antigravity", "openclaw", "grok", "kiro"];

/** Every surface sync writes for some agent. The rest are retired: sync only ever empties them. */
const WRITTEN_SURFACES: ReadonlySet<SurfaceId> = new Set(Object.values(AGENTS).map(chooseSurface));

/**
 * Agents that would see a skill twice: they read two directories that sync writes, and are
 * not known to keep one copy. Planning is correct only while this is empty; a test holds it
 * there, so a registry change that breaks it fails before it ships.
 */
export function surfaceOverlaps(): { agent: AgentId; scope: "global" | "workspace"; surfaces: SurfaceId[] }[] {
  return Object.values(AGENTS).flatMap((agent) =>
    agent.dedupes
      ? []
      : (["global", "workspace"] as const).flatMap((scope) => {
          const surfaces = agentReads(agent, scope).filter((id) => WRITTEN_SURFACES.has(id));
          return surfaces.length > 1 ? [{ agent: agent.id, scope, surfaces }] : [];
        }),
  );
}

/**
 * Directories an older skillmux wrote and this one never does, such as ~/.codex/skills
 * before Codex moved to the shared directory. Sync empties what it left in them, or the
 * agents that read both would see every skill twice.
 */
export function retiredSurfaces(options: { home?: string; codexHome?: string } = {}): { id: SurfaceId; path: string }[] {
  const home = options.home ?? homeDirectory();
  const codexHome = options.codexHome ?? defaultCodexHome();
  return ALL_SURFACES.filter((id) => !WRITTEN_SURFACES.has(id)).map((id) => ({
    id,
    path: surfacePath(id, { home, codexHome }),
  }));
}

/** Every directory sync writes for some agent, configured on this machine or not. */
export function writtenSurfaces(options: { home?: string; codexHome?: string } = {}): { id: SurfaceId; path: string }[] {
  const home = options.home ?? homeDirectory();
  const codexHome = options.codexHome ?? defaultCodexHome();
  return ALL_SURFACES.filter((id) => WRITTEN_SURFACES.has(id)).map((id) => ({
    id,
    path: surfacePath(id, { home, codexHome }),
  }));
}

/**
 * The directories under home an agent reads skills from, whether or not sync writes them.
 * Doctor uses this to find a skill the agent would load twice.
 */
export function agentReadDirs(
  agent: AgentId,
  options: { home?: string; codexHome?: string } = {},
): { dirs: string[]; dedupes: boolean } {
  const home = options.home ?? homeDirectory();
  const codexHome = options.codexHome ?? defaultCodexHome();
  const definition = AGENTS[agent];
  return {
    dirs: definition.reads.global.map((id) => surfacePath(id, { home, codexHome })),
    dedupes: definition.dedupes === true,
  };
}

/**
 * Resolves agent ids to the directories sync writes into, one entry per
 * distinct directory. Agents that share a directory collapse into one
 * surface, so ~/.agents/skills is synced once however many of its readers
 * are configured.
 */
export function planAgentSurfaces(
  requestedAgents: readonly string[],
  options: { home?: string; codexHome?: string } = {},
): AgentSurfacePlan {
  const agents = [...new Set(requestedAgents)].map((id) => {
    if (!isAgentId(id)) {
      throw new Error(
        `unsupported agent "${id}"; supported agents: ${SUPPORTED_AGENT_IDS.join(", ")}`,
      );
    }
    return AGENTS[id];
  });
  const home = options.home ?? homeDirectory();
  const codexHome = options.codexHome ?? defaultCodexHome();
  const surfaces = new Map<string, PlannedAgentSurface>();

  for (const agent of agents) {
    const surfaceId = chooseSurface(agent);
    const path = surfacePath(surfaceId, { home, codexHome });
    const existing = surfaces.get(path);
    if (existing) {
      if (!existing.agents.includes(agent.id)) existing.agents.push(agent.id);
      continue;
    }
    surfaces.set(path, { id: surfaceId, path, agents: [agent.id] });
  }

  return { agents, surfaces: [...surfaces.values()] };
}

export function assessAgentReadiness(
  plan: AgentSurfacePlan,
  instructionReadiness: Partial<Record<AgentId, ReadinessAxis>> = {},
): AgentReadiness[] {
  return plan.agents.map((agent) => {
    const surface = plan.surfaces.find((candidate) => candidate.agents.includes(agent.id))!;
    return {
      agent: agent.id,
      skillSurface: { status: "planned", detail: surface.path },
      mcpRegistration: { status: "not-applicable", detail: "native skill loading" },
      instructionSetup: instructionReadiness[agent.id] ?? {
        status: "manual",
        detail: "instruction adapter not applied",
      },
    };
  });
}
