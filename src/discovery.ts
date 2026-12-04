/**
 * How an agent should use skillmux's MCP tools. `init` writes it into agent instruction files, and
 * the MCP server sends it as its `instructions`, so a client that never ran `init`, such as one
 * that only connects to a shared server, gets the same rules. Keep it to one source, and keep it
 * true for both: a client may have pinned skills loaded, or none at all.
 */
export const DISCOVERY_RULES =
  "Skills: few or no skills are loaded statically; the rest are reachable " +
  "through skillmux. Before improvising a multi-step workflow, or when a task " +
  "falls in a domain you have no loaded skill for, call `resolve_skill` with " +
  "a one-line task description. `resolve_skill` returns a ranked shortlist; " +
  "inspect candidates, fetch one or more relevant skills with `fetch_skill`, " +
  "or ignore all and proceed normally when none are useful. When you call " +
  "`fetch_skill` for a candidate, pass that shortlist's `request_id`, so " +
  "usage reports can tell which shortlists were used. A fetched skill lists " +
  "its supporting files in `files`; read one by calling `fetch_skill` again " +
  "with that `path` and the main fetch's `fetch_id` as `parent_fetch_id`, " +
  "not from the local filesystem, because the skill may live on a remote server.";

/** Dropped where the connection already carries a project label, which wins over the argument. */
export const PROJECT_RULE =
  "Pass `project` with the directory name of the repository you are working in, so " +
  "usage reports can show which skills each project uses.";

export const DISCOVERY_PARAGRAPH = `${DISCOVERY_RULES} ${PROJECT_RULE}`;

/** The server's MCP `instructions`: the full paragraph, less the project rule on a labeled connection. */
export function serverInstructions(connectionLabeled: boolean): string {
  return connectionLabeled ? DISCOVERY_RULES : DISCOVERY_PARAGRAPH;
}
