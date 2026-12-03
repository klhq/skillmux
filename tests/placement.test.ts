import { describe, expect, test } from "bun:test";
import { buildPlacementView, FREQUENT_FETCHES, renderPlacementView } from "../src/placement";
import type { SkillListEntry } from "../src/skill-list";
import { computeStats, type StatsResponse } from "../src/stats";

const since = new Date("2026-12-01T00:00:00.000Z");
const until = new Date("2026-12-08T00:00:00.000Z");

function vaultSkill(skill_id: string, placement: SkillListEntry["placement"], project_groups: string[] = []): SkillListEntry {
  return { skill_id, description: "", placement, project_groups, root: "/vault" };
}

const vault = [
  vaultSkill("core-used", "core"),
  vaultSkill("core-idle", "core"),
  vaultSkill("proj-idle", "project", ["python"]),
  vaultSkill("mcp-hot", "mcp-only"),
  vaultSkill("mcp-warm", "mcp-only"),
];

function statsWith(skills: StatsResponse["skills"]): StatsResponse {
  return { ...computeStats([], since, until), skills };
}

/** Stats as a server before the placement view sends them: candidate counts and no marker. */
function oldServerStats(skills: StatsResponse["skills"]): StatsResponse {
  const { skill_fetch_counts: _, ...rest } = computeStats([], since, until);
  return { ...rest, skills };
}

const usage = statsWith([
  { skill_id: "mcp-hot", candidate_count: 9, fetch_count: FREQUENT_FETCHES, last_candidate_at: "2026-12-07T00:00:00.000Z", last_fetch_at: "2026-12-06T00:00:00.000Z" },
  { skill_id: "mcp-warm", candidate_count: 3, fetch_count: FREQUENT_FETCHES - 1, last_candidate_at: null, last_fetch_at: null },
  { skill_id: "core-used", candidate_count: 1, fetch_count: 0, last_candidate_at: "2026-12-02T00:00:00.000Z", last_fetch_at: null },
  { skill_id: "removed", candidate_count: 2, fetch_count: 1, last_candidate_at: null, last_fetch_at: "2026-12-03T00:00:00.000Z" },
]);

describe("placement view", () => {
  test("joins tiers with usage, ordered by tier and then by use", () => {
    const view = buildPlacementView(vault, usage);
    expect(view.fetch_counts_available).toBe(true);
    expect(view.skills.map((skill) => [skill.skill_id, skill.placement])).toEqual([
      ["core-used", "core"],
      ["core-idle", "core"],
      ["proj-idle", "project"],
      ["mcp-hot", "mcp-only"],
      ["mcp-warm", "mcp-only"],
      ["removed", "not_in_vault"],
    ]);
    expect(view.skills.find((skill) => skill.skill_id === "mcp-hot")).toMatchObject({
      candidate_count: 9,
      fetch_count: FREQUENT_FETCHES,
      last_fetch_at: "2026-12-06T00:00:00.000Z",
    });
  });

  test("flags MCP-only skills fetched often and pinned skills with no routed use", () => {
    const flags = Object.fromEntries(buildPlacementView(vault, usage).skills.map((skill) => [skill.skill_id, skill.flag]));
    expect(flags).toEqual({
      "core-used": null,
      "core-idle": "no_routed_use",
      "proj-idle": "no_routed_use",
      "mcp-hot": "fetched_often",
      "mcp-warm": null,
      removed: null,
    });
  });

  test("a server without fetch counts leaves them unknown and flags nothing", () => {
    const old = oldServerStats([{ skill_id: "mcp-hot", candidate_count: 9 }]);
    const view = buildPlacementView(vault, old);
    expect(view.fetch_counts_available).toBe(false);
    // A pinned skill fetched by id but never shortlisted would otherwise look unused.
    expect(view.skills.every((skill) => skill.fetch_count === null && skill.flag === null)).toBe(true);
    expect(renderPlacementView(view, old)).toContain("fetch counts: not sent by this server");
  });

  test("an old server's empty skill list still reads as unknown fetch counts, and a new one's as zero", () => {
    expect(buildPlacementView(vault, oldServerStats([])).fetch_counts_available).toBe(false);
    const fresh = buildPlacementView(vault, statsWith([]));
    expect(fresh.fetch_counts_available).toBe(true);
    expect(fresh.skills.find((skill) => skill.skill_id === "core-idle")?.flag).toBe("no_routed_use");
  });

  test("the text view has a block per tier, the group names and a note on each flag", () => {
    const text = renderPlacementView(buildPlacementView(vault, usage), usage);
    expect(text).toContain("core (2):");
    expect(text).toContain("project groups (1):");
    expect(text).toContain("MCP only (2):");
    expect(text).toContain("used but not in this vault (1):");
    expect(text).toMatch(/proj-idle .*\[python\]\s+<- no routed use \(native use is not recorded\)/);
    expect(text).toMatch(/mcp-hot +9 +5 +2026-12-06 +2026-12-07 +<- fetched often/);
  });
});
