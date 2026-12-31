import { documentedFlags } from "./command-help";
import { COMMANDS, findCommand } from "./command-registry";
import { SUPPORTED_AGENT_IDS } from "./init-agents";

export type ShellType = "bash" | "zsh" | "fish";

const TOP_LEVEL_COMMANDS = COMMANDS.map(({ name, description }) => ({ name, description }));

/** Space-separated subcommands for a registry command, for embedding in a script. */
function subs(command: string): string {
  const found = findCommand(command)?.subcommands;
  if (!found) throw new Error(`no subcommands registered for ${command}`);
  return found.join(" ");
}

/** Accepted by every command, whether or not its help text mentions them. */
const UNIVERSAL_FLAGS = ["--json", "--verbose", "--no-color", "--help"];
/** Only meaningful where the command can target a remote server. */
const REMOTE_FLAGS = ["--context", "--server", "--allow-insecure"];
/** Still accepted for compatibility, but not worth suggesting. */
const DEPRECATED_FLAGS = new Set(["--format", "--target"]);

/** Every flag worth offering after a command: its documented ones plus the global ones that apply. */
export function flagsFor(command: string): string[] {
  const remote = findCommand(command)?.contextSupport === "remote-capable";
  return [
    ...new Set([
      ...documentedFlags(command),
      ...UNIVERSAL_FLAGS,
      ...(remote ? REMOTE_FLAGS : []),
    ]),
  ].filter((flag) => !DEPRECATED_FLAGS.has(flag));
}

const FLAG_DESCRIPTIONS: Record<string, string> = {
  "--json": "Emit a JSON envelope",
  "--verbose": "Show more detail",
  "--no-color": "Turn off terminal color",
  "--help": "Show help",
  "--dry-run": "Print the plan without writing",
  "--yes": "Apply without prompts",
  "--context": "Target context name",
  "--server": "Target server URL",
  "--allow-insecure": "Allow plaintext HTTP to non-loopback hosts",
};

/** Flags every command accepts, declared once with no command condition. */
function fishGlobalFlags(): string {
  return UNIVERSAL_FLAGS.map(
    (flag) => `complete -c skillmux -l ${flag.slice(2)} -d "${FLAG_DESCRIPTIONS[flag] ?? ""}"`,
  ).join("\n");
}

const FISH_VALUE_FLAGS = new Set(["--context", "--server"]);

/**
 * Per-command flags for everything the hand-written lines above and the
 * global flags do not already cover, so each command completes the flags its
 * own help documents (and --context/--server only where it can use them).
 * `handWritten` is the script so far, used to avoid declaring a flag twice.
 */
function fishCommandFlags(handWritten: string): string {
  const global = new Set(UNIVERSAL_FLAGS);
  const lines: string[] = [];
  for (const { name: command } of COMMANDS) {
    for (const flag of flagsFor(command)) {
      if (global.has(flag)) continue;
      const name = flag.slice(2);
      const declared = handWritten
        .split("\n")
        .some((line) => line.includes(`__fish_seen_subcommand_from ${command}`) && line.includes(` -l ${name} `));
      if (declared) continue;
      const value = FISH_VALUE_FLAGS.has(flag) ? " -x" : "";
      lines.push(
        `complete -c skillmux -n "__fish_seen_subcommand_from ${command}" -l ${name}${value} -d "${FLAG_DESCRIPTIONS[flag] ?? ""}"`,
      );
    }
  }
  return lines.join("\n");
}

export function generateCompletions(shell: ShellType): string {
  if (shell === "bash") {
    const COMMANDS_FLAG_CASES = COMMANDS.map(
      (c) => `            ${c.name}) flags="${flagsFor(c.name).join(" ")}" ;;`,
    ).join("\n");
    const opts = [...TOP_LEVEL_COMMANDS.map((c) => c.name), "--context", "--server", "--json", "--allow-insecure", "--verbose", "--dry-run", "--no-color", "--help"].join(" ");
    return `# bash completion for skillmux
_skillmux_completions() {
    local cur prev opts
    COMPREPLY=()
    cur="\${COMP_WORDS[COMP_CWORD]}"
    prev="\${COMP_WORDS[COMP_CWORD-1]}"
    opts="${opts}"

    if [ "$COMP_CWORD" -eq 1 ]; then
        COMPREPLY=( $(compgen -W "$opts" -- "$cur") )
        return 0
    fi

    case "$prev" in
        context)
            COMPREPLY=( $(compgen -W "${subs("context")}" -- "$cur") )
            ;;
        config)
            COMPREPLY=( $(compgen -W "${subs("config")}" -- "$cur") )
            ;;
        completions)
            COMPREPLY=( $(compgen -W "${subs("completions")}" -- "$cur") )
            ;;
        core)
            COMPREPLY=( $(compgen -W "${subs("core")}" -- "$cur") )
            ;;
        skill)
            COMPREPLY=( $(compgen -W "${subs("skill")}" -- "$cur") )
            ;;
        project)
            COMPREPLY=( $(compgen -W "${subs("project")}" -- "$cur") )
            ;;
        agent)
            COMPREPLY=( $(compgen -W "${subs("agent")}" -- "$cur") )
            ;;
        local-vault)
            COMPREPLY=( $(compgen -W "${subs("local-vault")}" -- "$cur") )
            ;;
        eval)
            COMPREPLY=( $(compgen -W "${subs("eval")}" -- "$cur") )
            ;;
        audit)
            COMPREPLY=( $(compgen -W "${subs("audit")}" -- "$cur") )
            ;;
        vault)
            COMPREPLY=( $(compgen -W "${subs("vault")}" -- "$cur") )
            ;;
        models)
            COMPREPLY=( $(compgen -W "${subs("models")}" -- "$cur") )
            ;;
        --agent|add|remove)
            COMPREPLY=( $(compgen -W "${SUPPORTED_AGENT_IDS.join(" ")}" -- "$cur") )
            ;;
    esac
    if [ "\${#COMPREPLY[@]}" -eq 0 ] && [[ "$cur" == -* ]]; then
        local flags=""
        case "\${COMP_WORDS[1]}" in
${COMMANDS_FLAG_CASES}
        esac
        COMPREPLY=( $(compgen -W "$flags" -- "$cur") )
    fi
}
complete -F _skillmux_completions skillmux
`;
  }

  if (shell === "zsh") {
    const ZSH_FLAG_CASES = COMMANDS.map(
      (c) => `            ${c.name}) flags=(${flagsFor(c.name).join(" ")}) ;;`,
    ).join("\n");
    const commands = TOP_LEVEL_COMMANDS.map((c) => `        '${c.name}:${c.description}'`).join("\n");
    return `#compdef skillmux
_skillmux() {
    local -a commands
    commands=(
${commands}
    )
    if (( CURRENT == 2 )); then
        _describe -t commands 'skillmux command' commands
    elif [[ "$words[2]" == "init" ]]; then
        _arguments \\
          '*--agent[select an agent]:agent:(${SUPPORTED_AGENT_IDS.join(" ")})' \\
          '--vault[vault directory]:directory:_directories' \\
          '*--core[seed a core skill]:skill id:' \\
          '--migrate-full-vault[convert a full-vault symlink to managed pins]' \\
          '--show-mcp-setup[also print the MCP registration snippet]' \\
          '--register-mcp[register skillmux via the agent own CLI]' \\
          '--mcp-url[register a shared HTTP MCP server]:url:' \\
          '--mcp-token-env[environment variable holding the bearer token]:env var name:' \\
          '--mcp-context[take the MCP server from a context]:context:' \\
          '--no-instructions[skip managed instruction files]' \\
          '--no-sync[save setup without synchronizing]' \\
          '--interactive[force guided setup]' \\
          '--yes[apply without prompts]' \\
          '--dry-run[print the plan without writing]' \\
          '--json[emit a JSON envelope]' \\
          '--verbose[show more detail]' \\
          '--no-color[turn off terminal color]'
    elif [[ "$words[2]" == "project" && "$words[3]" == "init" ]]; then
        _arguments \\
          '1:project directory:_directories' \\
          '--name[project group name]:group:' \\
          '*--skill[project skill]:skill id:' \\
          '*--agent[select an agent]:agent:(${SUPPORTED_AGENT_IDS.join(" ")})' \\
          '--register-mcp[register a project-scoped MCP server for claude-code]' \\
          '--no-sync[save setup without synchronizing]' \\
          '--interactive[force guided setup]' \\
          '--yes[apply without prompts]' \\
          '--dry-run[print the plan without writing]' \\
          '--json[emit a JSON envelope]' \\
          '--verbose[show more detail]' \\
          '--no-color[turn off terminal color]'
    elif [[ "$words[2]" == "project" && CURRENT == 3 ]]; then
        _values 'project command' ${subs("project")}
    elif [[ "$words[2]" == "eval" && "$words[3]" == "promote" ]]; then
        _arguments \
          '--since[time window]:window:' \
          '--out[output file]:file:_files' \
          '--from[audit export file]:file:_files' \
          '--dry-run[print the plan without writing]' \
          '--yes[apply without prompts]' \
          '--json[emit a JSON envelope]' \\
          '--verbose[show more detail]' \\
          '--no-color[turn off terminal color]'
    elif [[ "$words[2]" == "eval" && CURRENT == 3 ]]; then
        _values 'eval command' ${subs("eval")}
    elif [[ "$words[2]" == "agent" && CURRENT == 3 ]]; then
        _values 'agent command' ${subs("agent")}
    elif [[ "$words[2]" == "agent" && ( "$words[3]" == "add" || "$words[3]" == "remove" ) ]]; then
        _values 'agent' ${SUPPORTED_AGENT_IDS.join(" ")}
    elif [[ "$words[2]" == "skill" && CURRENT == 3 ]]; then
        _values 'skill command' ${subs("skill")}
    elif [[ "$words[2]" == "core" && CURRENT == 3 ]]; then
        _values 'core command' ${subs("core")}
    elif [[ "$words[2]" == "context" && CURRENT == 3 ]]; then
        _values 'context command' ${subs("context")}
    elif [[ "$words[2]" == "config" && CURRENT == 3 ]]; then
        _values 'config command' ${subs("config")}
    elif [[ "$words[2]" == "completions" && CURRENT == 3 ]]; then
        _values 'shell' ${subs("completions")}
    elif [[ "$words[2]" == "audit" && CURRENT == 3 ]]; then
        _values 'audit command' ${subs("audit")}
    elif [[ "$words[2]" == "vault" && CURRENT == 3 ]]; then
        _values 'vault command' ${subs("vault")}
    elif [[ "$words[2]" == "models" && CURRENT == 3 ]]; then
        _values 'models command' ${subs("models")}
    elif [[ "$words[2]" == "local-vault" && CURRENT == 3 ]]; then
        _values 'local-vault command' ${subs("local-vault")}
    elif [[ "$words[CURRENT]" == -* ]]; then
        local -a flags
        case "$words[2]" in
${ZSH_FLAG_CASES}
        esac
        compadd -- $flags
    fi
}
_skillmux "$@"
`;
  }

  if (shell === "fish") {
    const topLevel = TOP_LEVEL_COMMANDS.map(
      (c) => `complete -c skillmux -n "__fish_use_subcommand" -a ${c.name} -d "${c.description}"`,
    ).join("\n");
    const base = `# fish completion for skillmux
complete -c skillmux -f
${topLevel}
complete -c skillmux -n "__fish_seen_subcommand_from init" -l agent -x -a "${SUPPORTED_AGENT_IDS.join(" ")}" -d "Select an agent"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l vault -r -d "Vault directory"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l core -x -d "Seed a core skill"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l migrate-full-vault -d "Convert a full-vault symlink"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l show-mcp-setup -d "Also print the MCP registration snippet"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l register-mcp -d "Register skillmux via the agent's own CLI"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l mcp-url -x -d "Register a shared HTTP MCP server"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l mcp-token-env -x -d "Environment variable holding the bearer token"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l mcp-context -x -d "Take the MCP server from a context"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l no-instructions -d "Skip managed instruction files"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l no-sync -d "Save without synchronizing"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l interactive -d "Force guided setup"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l yes -d "Apply without prompts"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l dry-run -d "Print the plan without writing"
complete -c skillmux -n "__fish_seen_subcommand_from init" -l json -d "Emit a JSON envelope"
complete -c skillmux -n "__fish_seen_subcommand_from project" -a "${subs("project")}" -d "Manage projects"
complete -c skillmux -n "__fish_seen_subcommand_from project" -l name -x -d "Project group name"
complete -c skillmux -n "__fish_seen_subcommand_from project" -l skill -x -d "Project skill"
complete -c skillmux -n "__fish_seen_subcommand_from project" -l agent -x -a "${SUPPORTED_AGENT_IDS.join(" ")}" -d "Select an agent"
complete -c skillmux -n "__fish_seen_subcommand_from project" -l register-mcp -d "Register a project-scoped MCP server for claude-code"
complete -c skillmux -n "__fish_seen_subcommand_from project" -l no-sync -d "Save without synchronizing"
complete -c skillmux -n "__fish_seen_subcommand_from project" -l interactive -d "Force guided setup"
complete -c skillmux -n "__fish_seen_subcommand_from project" -l yes -d "Apply without prompts"
complete -c skillmux -n "__fish_seen_subcommand_from eval" -a "${subs("eval")}" -d "Promote correlated fetches into eval cases"
complete -c skillmux -n "__fish_seen_subcommand_from eval; and __fish_seen_subcommand_from promote" -l since -x -d "Time window"
complete -c skillmux -n "__fish_seen_subcommand_from eval; and __fish_seen_subcommand_from promote" -l out -r -d "Output file"
complete -c skillmux -n "__fish_seen_subcommand_from eval; and __fish_seen_subcommand_from promote" -l from -r -d "Audit export file"
complete -c skillmux -n "__fish_seen_subcommand_from eval; and not __fish_seen_subcommand_from promote" -l allow-degraded -d "Exit 0 even when retrieval degraded"
complete -c skillmux -n "__fish_seen_subcommand_from eval; and not __fish_seen_subcommand_from promote" -l cases -r -d "Case file"
complete -c skillmux -n "__fish_seen_subcommand_from eval; and not __fish_seen_subcommand_from promote" -l baseline -r -d "Report to compare with"
complete -c skillmux -n "__fish_seen_subcommand_from eval; and __fish_seen_subcommand_from promote" -l dry-run -d "Print the plan without writing"
complete -c skillmux -n "__fish_seen_subcommand_from eval; and __fish_seen_subcommand_from promote" -l yes -d "Apply without prompts"
complete -c skillmux -n "__fish_seen_subcommand_from eval; and __fish_seen_subcommand_from promote" -l json -d "Emit a JSON envelope"
complete -c skillmux -n "__fish_seen_subcommand_from agent; and not __fish_seen_subcommand_from ${subs("agent")}" -a "${subs("agent")}" -d "Manage agents"
complete -c skillmux -n "__fish_seen_subcommand_from agent; and __fish_seen_subcommand_from add remove" -a "${SUPPORTED_AGENT_IDS.join(" ")}" -d "Agent"
complete -c skillmux -n "__fish_seen_subcommand_from core" -a "${subs("core")}" -d "Manage [core] pins"
complete -c skillmux -n "__fish_seen_subcommand_from skill" -a "${subs("skill")}" -d "Show which root resolves a skill_id"
complete -c skillmux -n "__fish_seen_subcommand_from context" -a "${subs("context")}" -d "Manage contexts"
complete -c skillmux -n "__fish_seen_subcommand_from config" -a "${subs("config")}" -d "Manage configuration"
complete -c skillmux -n "__fish_seen_subcommand_from completions" -a "${subs("completions")}" -d "Shell"
complete -c skillmux -n "__fish_seen_subcommand_from audit" -a "${subs("audit")}" -d "Prune or export the audit database"
complete -c skillmux -n "__fish_seen_subcommand_from vault" -a "${subs("vault")}" -d "Push a local vault to a server"
complete -c skillmux -n "__fish_seen_subcommand_from models" -a "${subs("models")}" -d "Download local models"
complete -c skillmux -n "__fish_seen_subcommand_from local-vault" -a "${subs("local-vault")}" -d "Initialize a local_vault_paths marker"
`;
    return `${base}${fishGlobalFlags()}\n${fishCommandFlags(base)}\n`;
  }

  throw new Error(`Unsupported shell: ${shell}`);
}
