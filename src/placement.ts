import type { SkillListEntry, SkillPlacement } from "./skill-list";
import type { StatsResponse } from "./stats";

/** An MCP-only skill fetched at least this often in the window is worth pinning. */
export const FREQUENT_FETCHES = 5;

export type PlacementFlag =
  /** MCP-only, but fetched often: a candidate for core or a project group. */
  | "fetched_often"
  /** Pinned, yet never shortlisted or fetched through MCP in the window. Native use is not recorded. */
  | "no_routed_use";

export interface PlacementEntry {
  skill_id: string;
  /** "not_in_vault" marks usage of a skill this machine's vault no longer has. */
  placement: SkillPlacement | "not_in_vault";
  project_groups: string[];
  candidate_count: number;
  /** Null when the source predates per-skill fetch counts. */
  fetch_count: number | null;
  last_candidate_at: string | null;
  last_fetch_at: string | null;
  flag: PlacementFlag | null;
}

export interface PlacementView {
  /** False when the stats came from a server before per-skill fetch counts; fetch_count is then null. */
  fetch_counts_available: boolean;
  frequent_fetches: number;
  skills: PlacementEntry[];
}

const PLACEMENT_ORDER: PlacementEntry["placement"][] = ["core", "project", "mcp-only", "not_in_vault"];

/**
 * Joins each skill's tier on this machine with its usage in the window. The tier comes from the
 * local vault and manifest because that is where pins are changed; the usage may come from a
 * server or an export.
 */
export function buildPlacementView(vaultSkills: readonly SkillListEntry[], stats: StatsResponse): PlacementView {
  const usage = new Map(stats.skills.map((skill) => [skill.skill_id, skill]));
  // A server before the placement view sends candidate counts only, and no marker.
  const fetch_counts_available = stats.skill_fetch_counts === true;
  const entry = (
    skill_id: string,
    placement: PlacementEntry["placement"],
    project_groups: string[],
  ): PlacementEntry => {
    const used = usage.get(skill_id);
    const candidate_count = used?.candidate_count ?? 0;
    const fetch_count = fetch_counts_available ? (used?.fetch_count ?? 0) : null;
    let flag: PlacementFlag | null = null;
    if (placement === "mcp-only" && fetch_count !== null && fetch_count >= FREQUENT_FETCHES) flag = "fetched_often";
    // Without fetch counts, a pinned skill fetched by id but never shortlisted would look unused.
    if ((placement === "core" || placement === "project") && candidate_count === 0 && fetch_count === 0) {
      flag = "no_routed_use";
    }
    return {
      skill_id,
      placement,
      project_groups,
      candidate_count,
      fetch_count,
      last_candidate_at: used?.last_candidate_at ?? null,
      last_fetch_at: used?.last_fetch_at ?? null,
      flag,
    };
  };

  const inVault = new Set(vaultSkills.map((skill) => skill.skill_id));
  const skills = [
    ...vaultSkills.map((skill) => entry(skill.skill_id, skill.placement, skill.project_groups)),
    ...stats.skills.filter((skill) => !inVault.has(skill.skill_id)).map((skill) => entry(skill.skill_id, "not_in_vault", [])),
  ].sort(
    (a, b) =>
      PLACEMENT_ORDER.indexOf(a.placement) - PLACEMENT_ORDER.indexOf(b.placement) ||
      (b.fetch_count ?? 0) - (a.fetch_count ?? 0) ||
      b.candidate_count - a.candidate_count ||
      a.skill_id.localeCompare(b.skill_id),
  );
  return { fetch_counts_available, frequent_fetches: FREQUENT_FETCHES, skills };
}

const HEADINGS: Record<PlacementEntry["placement"], string> = {
  core: "core",
  project: "project groups",
  "mcp-only": "MCP only",
  not_in_vault: "used but not in this vault",
};

function day(ts: string | null): string {
  return ts ? ts.slice(0, 10) : "-";
}

/** The placement view as text: one block per tier, a row per skill, and a note on each flag. */
export function renderPlacementView(view: PlacementView, stats: Pick<StatsResponse, "since" | "until">): string {
  const lines = [`window: ${stats.since} .. ${stats.until}`];
  if (!view.fetch_counts_available) {
    lines.push("fetch counts: not sent by this server; upgrade it to see fetches and to flag skills");
  }
  const width = Math.max(10, ...view.skills.map((skill) => skill.skill_id.length));
  for (const placement of PLACEMENT_ORDER) {
    const rows = view.skills.filter((skill) => skill.placement === placement);
    if (rows.length === 0) continue;
    lines.push("");
    lines.push(`${HEADINGS[placement]} (${rows.length}):`);
    lines.push(`  ${"skill".padEnd(width)}  shortlisted  fetched  last fetched  last shortlisted`);
    for (const skill of rows) {
      const groups = skill.project_groups.length > 0 ? ` [${skill.project_groups.join(", ")}]` : "";
      const fetched = skill.fetch_count === null ? "?" : String(skill.fetch_count);
      const note =
        skill.flag === "fetched_often"
          ? "  <- fetched often: consider core or a project group"
          : skill.flag === "no_routed_use"
            ? "  <- no routed use (native use is not recorded)"
            : "";
      lines.push(
        `  ${skill.skill_id.padEnd(width)}  ${String(skill.candidate_count).padStart(11)}  ${fetched.padStart(7)}  ` +
          `${day(skill.last_fetch_at).padEnd(12)}  ${day(skill.last_candidate_at).padEnd(16)}${groups}${note}`.trimEnd(),
      );
    }
  }
  if (view.skills.length === 0) lines.push("", "no skills in this vault and no usage in the window");
  return lines.join("\n");
}
