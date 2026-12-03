import type { Database } from "bun:sqlite";
import { projectColumn } from "./db-audit";
import type { AuditCandidate, AuditRow, FetchAuditRow } from "./types";

export const SINCE_PATTERN = /^(\d+[hdwmy]|\d{4}-\d{2}-\d{2}([T ].+)?)$/;

export interface SkillStat {
  skill_id: string;
  /** Resolves in the window whose shortlist named the skill. */
  candidate_count: number;
  /** fetch_skill calls for the skill in the window. Absent from servers before the placement view. */
  fetch_count?: number;
  /** Newest resolve in the window that shortlisted the skill. Absent from older servers. */
  last_candidate_at?: string | null;
  /** Newest fetch of the skill in the window. Absent from older servers. */
  last_fetch_at?: string | null;
}

export interface EmptyShortlistQuery {
  query: string;
  count: number;
}

/** A query whose fetched skill was returned below first place, or not returned at all. */
export interface RankedLowQuery {
  query: string;
  /** The best-ranked skill fetched after the resolve. */
  skill_id: string;
  /** Its 1-based place in the shortlist, or null when the shortlist did not include it. */
  rank: number | null;
  count: number;
}

/**
 * Resolves that did not lead to a first-place fetch, split by what the agent did next. Splitting
 * needs fetches that carry the request_id of their resolve; without any, it is unavailable.
 */
export type WeakMatches =
  | { available: false }
  | {
      available: true;
      /**
       * No correlated fetch followed the resolve, shortlist empty or not: perhaps no skill fits.
       * Resolves from the last NO_FIT_GRACE_MS of the window are left out, since their fetch may
       * still be on its way.
       */
      no_fit: EmptyShortlistQuery[];
      /**
       * Fetches in the window without the request_id of a resolve. Each may belong to a resolve
       * listed in no_fit, so a non-zero count means some of those queries were in fact served.
       */
      uncorrelated_fetch_count: number;
      /** A skill was fetched, but it ranked below first or was not shortlisted: its description may be weak. */
      ranked_low: RankedLowQuery[];
    };

/** Usage by the project label callers sent. `project` null gathers what arrived without one. */
export interface ProjectUsage {
  project: string | null;
  resolves: number;
  fetches: number;
  /** Skills fetched for the project, most fetched first, at most PROJECT_TOP_SKILLS. */
  skills: { skill_id: string; fetch_count: number }[];
  /**
   * Resolves and fetches by where their label came from: the connection (configured, so reliable),
   * the tool argument (chosen by the model), or, for a fetch sent without one, its resolve
   * (inherited). Rows recorded before sources existed count as unknown. Zero for every source when
   * `project` is null. Absent from servers before sources existed.
   */
  label_sources?: ProjectLabelSources;
}

export const PROJECT_TOP_SKILLS = 10;

export interface RetrievalTotals {
  exact: number;
  reranked: number;
  hybrid: number;
  lexical: number;
}

export type AcceptanceSignal =
  | { available: false; uncorrelated_fetch_count: number }
  | {
      available: true;
      resolves_with_candidates: number;
      accepted_count: number;
      acceptance_rate: number;
      observed_mrr: number;
      top1_acceptance_rate: number;
      uncorrelated_fetch_count: number;
    };

export interface ContextSavings {
  /** How the token numbers were estimated, including the error range. */
  method: string;
  /** Skills reached only through MCP, which a native-only setup would have to load. */
  unpinned_skill_count: number;
  /**
   * Tokens a native-only client spends at the start of every session on the
   * name and description of each skill that is not pinned.
   */
  baseline_tokens: number;
  /** Tokens the resolve_skill and fetch_skill definitions cost at the start of every session. */
  tool_definition_tokens: number;
  /** Per session start: baseline_tokens minus tool_definition_tokens. Negative means skillmux costs more. */
  session_start_savings_tokens: number;
  /** resolve_skill calls in the window. */
  resolve_calls: number;
  /** Tokens of every resolve_skill shortlist returned in the window. */
  shortlist_tokens: number;
  /** shortlist_tokens per resolve call, 0 when there were none. */
  average_shortlist_tokens: number;
  /**
   * Tokens of the SKILL.md bodies fetched in the window. Not overhead: a native
   * client loads the same body when it uses the skill.
   */
  fetch_body_tokens: number;
}

export interface StatsResponse {
  since: string;
  until: string;
  total_requests: number;
  empty_shortlist_count: number;
  empty_shortlist_rate: number;
  retrieval_totals: RetrievalTotals;
  degraded_count: number;
  average_latency_ms: number;
  skills: SkillStat[];
  /**
   * True when `skills` carries fetch counts and last-use times. Set on every response that has
   * them, even with no skills, so a client can tell an empty list from a server that predates them.
   */
  skill_fetch_counts?: boolean;
  top_empty_shortlist_queries: EmptyShortlistQuery[];
  acceptance: AcceptanceSignal;
  top_unused_shortlist_queries: EmptyShortlistQuery[];
  /** Absent from servers before the split. */
  weak_matches?: WeakMatches;
  /**
   * Resolves and fetches per project, most active first, with unattributed usage last. A fetch
   * without its own project takes the project of the resolve it names. Absent from older servers.
   */
  projects?: ProjectUsage[];
  /** Present when the vault was readable alongside the audit data; absent for `report --db`. */
  context_savings?: ContextSavings;
}

const RELATIVE_WINDOW = /^(\d+)([hdwmy])$/;
const UNIT_MS: Record<string, number> = {
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  m: 2_592_000_000,
  y: 31_536_000_000,
};

export function parseSince(since: string, now: Date = new Date()): Date {
  if (!SINCE_PATTERN.test(since)) throw new Error(`invalid --since window: ${since}`);

  const relative = RELATIVE_WINDOW.exec(since);
  if (relative) {
    const amount = Number(relative[1]);
    const unitMs = UNIT_MS[relative[2]!]!;
    return new Date(now.getTime() - amount * unitMs);
  }

  const parsed = new Date(since);
  if (Number.isNaN(parsed.getTime())) throw new Error(`invalid --since window: ${since}`);
  return parsed;
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function newer(ts: string, than: string | undefined): boolean {
  return than === undefined || Date.parse(ts) > Date.parse(than);
}

export function computeStats(
  rows: AuditRow[],
  since: Date,
  until: Date,
  fetchRows: FetchAuditRow[] = [],
  /** Resolves before the window that fetches in it name, read only for their project. */
  earlierResolves: AuditRow[] = [],
): StatsResponse {
  const retrieval_totals: RetrievalTotals = { exact: 0, reranked: 0, hybrid: 0, lexical: 0 };
  const skillCounts = new Map<string, number>();
  const lastCandidateAt = new Map<string, string>();
  const emptyShortlistCounts = new Map<string, number>();
  const resolvesWithCandidates = new Map<number, AuditRow>();
  let empty_shortlist_count = 0;
  let degraded_count = 0;
  let total_latency_ms = 0;

  for (const row of rows) {
    if (row.retrieval in retrieval_totals) {
      retrieval_totals[row.retrieval]++;
    }

    if (row.degraded_from || row.degradation_reason) {
      degraded_count++;
    }

    total_latency_ms += row.latency_ms;

    if (row.candidates.length === 0) {
      empty_shortlist_count++;
      emptyShortlistCounts.set(row.query, (emptyShortlistCounts.get(row.query) ?? 0) + 1);
    } else {
      resolvesWithCandidates.set(row.id, row);
      const seenInRow = new Set<string>();
      for (const candidate of row.candidates) {
        if (!candidate.skill_id) continue;
        if (seenInRow.has(candidate.skill_id)) continue;
        seenInRow.add(candidate.skill_id);
        skillCounts.set(candidate.skill_id, (skillCounts.get(candidate.skill_id) ?? 0) + 1);
        if (newer(row.ts, lastCandidateAt.get(candidate.skill_id))) lastCandidateAt.set(candidate.skill_id, row.ts);
      }
    }
  }

  // Every fetch counts toward its skill, correlated or not, and a skill fetched by id without a
  // shortlist in the window still gets an entry.
  const fetchCounts = new Map<string, number>();
  const lastFetchAt = new Map<string, string>();
  for (const fetch of fetchRows) {
    fetchCounts.set(fetch.skill_id, (fetchCounts.get(fetch.skill_id) ?? 0) + 1);
    if (newer(fetch.ts, lastFetchAt.get(fetch.skill_id))) lastFetchAt.set(fetch.skill_id, fetch.ts);
  }

  let uncorrelated_fetch_count = 0;
  const firstFetchByResolve = new Map<number, FetchAuditRow>();
  for (const fetch of fetchRows) {
    if (fetch.resolve_audit_id === null) {
      uncorrelated_fetch_count++;
      continue;
    }
    if (!resolvesWithCandidates.has(fetch.resolve_audit_id)) continue;
    const existing = firstFetchByResolve.get(fetch.resolve_audit_id);
    if (!existing || fetch.ts < existing.ts) {
      firstFetchByResolve.set(fetch.resolve_audit_id, fetch);
    }
  }

  const acceptedResolveIds = new Set(firstFetchByResolve.keys());
  const accepted_count = acceptedResolveIds.size;
  const acceptance: AcceptanceSignal =
    accepted_count > 0
      ? (() => {
          let reciprocalRankSum = 0;
          let top1Count = 0;
          for (const fetch of firstFetchByResolve.values()) {
            const rank = fetch.rank_at_resolve;
            if (rank !== null) {
              reciprocalRankSum += 1 / rank;
              if (rank === 1) top1Count++;
            }
          }
          return {
            available: true as const,
            resolves_with_candidates: resolvesWithCandidates.size,
            accepted_count,
            acceptance_rate: accepted_count / resolvesWithCandidates.size,
            observed_mrr: reciprocalRankSum / accepted_count,
            top1_acceptance_rate: top1Count / accepted_count,
            uncorrelated_fetch_count,
          };
        })()
      : { available: false as const, uncorrelated_fetch_count };

  const unusedShortlistCounts = new Map<string, number>();
  for (const [id, row] of resolvesWithCandidates) {
    if (acceptedResolveIds.has(id)) continue;
    unusedShortlistCounts.set(row.query, (unusedShortlistCounts.get(row.query) ?? 0) + 1);
  }

  const weak_matches = splitWeakMatches(rows, fetchRows, until);
  const projects = usageByProject(rows, fetchRows, earlierResolves);

  const total_requests = rows.length;
  const empty_shortlist_rate = total_requests > 0 ? empty_shortlist_count / total_requests : 0;
  const average_latency_ms = total_requests > 0 ? total_latency_ms / total_requests : 0;

  const skills: SkillStat[] = [...new Set([...skillCounts.keys(), ...fetchCounts.keys()])]
    .map((skill_id) => ({
      skill_id,
      candidate_count: skillCounts.get(skill_id) ?? 0,
      fetch_count: fetchCounts.get(skill_id) ?? 0,
      last_candidate_at: lastCandidateAt.get(skill_id) ?? null,
      last_fetch_at: lastFetchAt.get(skill_id) ?? null,
    }))
    .sort((a, b) => {
      if (b.candidate_count !== a.candidate_count) {
        return b.candidate_count - a.candidate_count;
      }
      if (b.fetch_count !== a.fetch_count) return b.fetch_count - a.fetch_count;
      return compareCodeUnits(a.skill_id, b.skill_id);
    });

  const top_empty_shortlist_queries = topQueryCounts(emptyShortlistCounts);
  const top_unused_shortlist_queries = topQueryCounts(unusedShortlistCounts);

  return {
    since: since.toISOString(),
    until: until.toISOString(),
    total_requests,
    empty_shortlist_count,
    empty_shortlist_rate,
    retrieval_totals,
    degraded_count,
    average_latency_ms,
    skills,
    skill_fetch_counts: true,
    top_empty_shortlist_queries,
    acceptance,
    top_unused_shortlist_queries,
    weak_matches,
    projects,
  };
}

/** Counts of a project's rows by where their label came from. */
export interface ProjectLabelSources {
  connection: number;
  argument: number;
  inherited: number;
  unknown: number;
}

export function usageByProject(
  rows: AuditRow[],
  fetchRows: FetchAuditRow[],
  earlierResolves: AuditRow[] = [],
): ProjectUsage[] {
  type Label = { project: string | null; source: keyof ProjectLabelSources };
  const labelOf = (row: { project?: string; project_source?: "connection" | "argument" }): Label =>
    row.project ? { project: row.project, source: row.project_source ?? "unknown" } : { project: null, source: "unknown" };
  const resolveLabel = new Map([...earlierResolves, ...rows].map((row) => [row.id, labelOf(row)]));
  const byProject = new Map<
    string | null,
    { resolves: number; fetches: number; skills: Map<string, number>; sources: ProjectLabelSources }
  >();
  const entry = (label: Label) => {
    let found = byProject.get(label.project);
    if (!found) {
      found = { resolves: 0, fetches: 0, skills: new Map(), sources: { connection: 0, argument: 0, inherited: 0, unknown: 0 } };
      byProject.set(label.project, found);
    }
    if (label.project !== null) found.sources[label.source]++;
    return found;
  };
  for (const row of rows) entry(labelOf(row)).resolves++;
  for (const fetch of fetchRows) {
    const own = labelOf(fetch);
    const inherited = fetch.resolve_audit_id === null ? undefined : resolveLabel.get(fetch.resolve_audit_id);
    const usage = entry(
      own.project !== null || inherited?.project == null ? own : { project: inherited.project, source: "inherited" },
    );
    usage.fetches++;
    usage.skills.set(fetch.skill_id, (usage.skills.get(fetch.skill_id) ?? 0) + 1);
  }
  return [...byProject.entries()]
    .map(([project, usage]) => ({
      project,
      resolves: usage.resolves,
      fetches: usage.fetches,
      skills: [...usage.skills.entries()]
        .map(([skill_id, fetch_count]) => ({ skill_id, fetch_count }))
        .sort((a, b) => b.fetch_count - a.fetch_count || compareCodeUnits(a.skill_id, b.skill_id))
        .slice(0, PROJECT_TOP_SKILLS),
      label_sources: usage.sources,
    }))
    .sort(
      (a, b) =>
        Number(a.project === null) - Number(b.project === null) ||
        b.resolves + b.fetches - (a.resolves + a.fetches) ||
        compareCodeUnits(a.project ?? "", b.project ?? ""),
    );
}

/** The by-project view: one line per project with its counts and most fetched skills. */
export function renderProjectsText(stats: StatsResponse): string {
  const lines = [`window: ${stats.since} .. ${stats.until}`];
  if (!stats.projects) {
    lines.push("projects: not sent by this server; upgrade it to see usage by project");
    return lines.join("\n");
  }
  const attributed = stats.projects.filter((usage) => usage.project !== null);
  const sum = (list: ProjectUsage[], key: "resolves" | "fetches") => list.reduce((n, usage) => n + usage[key], 0);
  lines.push(
    `projects: ${attributed.length} (attributed ${sum(attributed, "resolves")} of ${sum(stats.projects, "resolves")} ` +
      `resolves, ${sum(attributed, "fetches")} of ${sum(stats.projects, "fetches")} fetches)`,
  );
  if (stats.projects.length === 0) lines.push("  (none)");
  const width = Math.max(14, ...stats.projects.map((usage) => (usage.project ?? "").length));
  for (const usage of stats.projects) {
    const name = (usage.project ?? "(unattributed)").padEnd(width);
    const top = usage.skills.map((skill) => `${skill.skill_id} (${skill.fetch_count})`).join(", ");
    const sources = usage.label_sources
      ? Object.entries(usage.label_sources)
          .filter(([, n]) => n > 0)
          .map(([source, n]) => `${source} ${n}`)
          .join(", ")
      : "";
    lines.push(
      `  ${name}  resolves ${usage.resolves}  fetches ${usage.fetches}` +
        `${sources ? `  labels: ${sources}` : ""}${top ? `  fetched: ${top}` : ""}`,
    );
  }
  return lines.join("\n");
}

/** Lower is better; a skill that was not shortlisted ranks after every shortlisted one. */
function rankOrder(rank: number | null): number {
  return rank ?? Number.POSITIVE_INFINITY;
}

/** A resolve this close to the end of the window may still be waiting for its fetch. */
export const NO_FIT_GRACE_MS = 120_000;

/**
 * Sorts every resolve in the window that did not end in a fetch of its first candidate. A
 * resolve with no correlated fetch goes to no_fit. One whose first fetch ranked below first, or
 * named a skill the shortlist lacked, goes to ranked_low. The first fetch decides, as it does
 * for the acceptance signal, so both sections agree about each resolve.
 */
export function splitWeakMatches(rows: AuditRow[], fetchRows: FetchAuditRow[], until: Date): WeakMatches {
  const resolveIds = new Set(rows.map((row) => row.id));
  const firstFetch = new Map<number, FetchAuditRow>();
  let uncorrelated_fetch_count = 0;
  for (const fetch of fetchRows) {
    if (fetch.resolve_audit_id === null) {
      uncorrelated_fetch_count++;
      continue;
    }
    if (!resolveIds.has(fetch.resolve_audit_id)) continue;
    const first = firstFetch.get(fetch.resolve_audit_id);
    if (!first || fetch.ts < first.ts || (fetch.ts === first.ts && fetch.id < first.id)) {
      firstFetch.set(fetch.resolve_audit_id, fetch);
    }
  }
  if (firstFetch.size === 0) return { available: false };

  const graceStart = until.getTime() - NO_FIT_GRACE_MS;
  const noFit = new Map<string, number>();
  const rankedLow = new Map<string, RankedLowQuery>();
  for (const row of rows) {
    const fetch = firstFetch.get(row.id);
    if (!fetch) {
      if (Date.parse(row.ts) < graceStart) noFit.set(row.query, (noFit.get(row.query) ?? 0) + 1);
      continue;
    }
    if (fetch.rank_at_resolve === 1) continue;
    const key = JSON.stringify([row.query, fetch.skill_id, fetch.rank_at_resolve]);
    const entry = rankedLow.get(key);
    if (entry) entry.count++;
    else rankedLow.set(key, { query: row.query, skill_id: fetch.skill_id, rank: fetch.rank_at_resolve, count: 1 });
  }
  const ranked_low = [...rankedLow.values()]
    .sort(
      (a, b) =>
        b.count - a.count ||
        compareCodeUnits(a.query, b.query) ||
        rankOrder(a.rank) - rankOrder(b.rank) ||
        compareCodeUnits(a.skill_id, b.skill_id),
    )
    .slice(0, 20);
  return { available: true, no_fit: topQueryCounts(noFit), uncorrelated_fetch_count, ranked_low };
}

function topQueryCounts(counts: Map<string, number>): EmptyShortlistQuery[] {
  return [...counts.entries()]
    .map(([query, count]) => ({ query, count }))
    .sort((a, b) => {
      if (b.count !== a.count) {
        return b.count - a.count;
      }
      return compareCodeUnits(a.query, b.query);
    })
    .slice(0, 20);
}

interface AuditTableRow {
  id: number;
  ts: string;
  request_id: string | null;
  query: string;
  retrieval: AuditRow["retrieval"];
  degraded_from: string | null;
  degradation_reason: string | null;
  candidates: string;
  latency_ms: number;
  project: string | null;
  project_source: string | null;
}

/** Validates a resolve row's decoded candidate list, from the database or an export file. */
export function parseAuditCandidates(parsed: unknown, rowId: number): AuditCandidate[] {
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid candidates JSON for audit row ${rowId}: expected array, got ${typeof parsed}`);
  }
  return parsed.map((c: any, index: number) => {
    if (!c || typeof c !== "object" || Array.isArray(c) || typeof c.skill_id !== "string") {
      throw new Error(`Invalid candidate at index ${index} for audit row ${rowId}: missing or invalid skill_id`);
    }
    const score = c.score;
    if (score !== null && (typeof score !== "number" || !Number.isFinite(score))) {
      throw new Error(`Invalid candidate at index ${index} for audit row ${rowId}: missing or invalid score`);
    }
    return {
      skill_id: c.skill_id,
      score,
    };
  });
}

const AUDIT_COLUMNS =
  "id, ts, request_id, query, retrieval, degraded_from, degradation_reason, candidates, latency_ms";

function decodeAuditRow(row: AuditTableRow): AuditRow {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.candidates);
  } catch {
    throw new Error(`Failed to parse candidates JSON for audit row ${row.id}`);
  }
  const candidates = parseAuditCandidates(parsed, row.id);

  const result: AuditRow = {
    id: row.id,
    ts: row.ts,
    request_id: row.request_id,
    query: row.query,
    retrieval: row.retrieval,
    candidates,
    latency_ms: row.latency_ms,
  };
  if (row.degraded_from !== null && row.degraded_from !== undefined) {
    result.degraded_from = row.degraded_from as AuditRow["degraded_from"];
  }
  if (row.degradation_reason !== null && row.degradation_reason !== undefined) {
    result.degradation_reason = row.degradation_reason as AuditRow["degradation_reason"];
  }
  if (row.project !== null && row.project !== undefined) {
    result.project = row.project;
    if (row.project_source === "connection" || row.project_source === "argument") result.project_source = row.project_source;
  }
  return result;
}

export function queryAuditRows(db: Database, sinceIso: string): AuditRow[] {
  const rows = db
    .query(`SELECT ${AUDIT_COLUMNS}, ${projectColumn(db, "audit")} FROM audit WHERE ts >= ? ORDER BY ts ASC`)
    .all(sinceIso) as AuditTableRow[];
  return rows.map(decodeAuditRow);
}

export function queryAuditRowsById(db: Database, ids: number[]): AuditRow[] {
  if (ids.length === 0) return [];
  const rows = db
    .query(
      `SELECT ${AUDIT_COLUMNS}, ${projectColumn(db, "audit")} FROM audit ` +
        "WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id ASC",
    )
    .all(JSON.stringify(ids)) as AuditTableRow[];
  return rows.map(decodeAuditRow);
}

export function queryFetchRows(db: Database, sinceIso: string): FetchAuditRow[] {
  const rows = db
    .query(
      `SELECT id, ts, skill_id, request_id, resolve_audit_id, rank_at_resolve, ${projectColumn(db, "fetch")} ` +
        "FROM fetch WHERE ts >= ? ORDER BY ts ASC",
    )
    .all(sinceIso) as RawFetchRow[];
  return rows.map(decodeFetchRow);
}

/** A fetch row as SQL returns it, with the project columns possibly null. */
export type RawFetchRow = Omit<FetchAuditRow, "project" | "project_source"> & {
  project?: string | null;
  project_source?: string | null;
};

/** Ids of resolves that fetches in the window name but the window's resolves do not include. */
export function earlierResolveIds(rows: AuditRow[], fetchRows: FetchAuditRow[]): number[] {
  const inWindow = new Set(rows.map((row) => row.id));
  return [
    ...new Set(
      fetchRows.map((fetch) => fetch.resolve_audit_id).filter((id): id is number => id !== null && !inWindow.has(id)),
    ),
  ];
}

/** Drops a null project, so a fetch without one reads the same as before the columns existed. */
export function decodeFetchRow(row: RawFetchRow): FetchAuditRow {
  const { project, project_source, ...rest } = row;
  if (project === null || project === undefined) return rest;
  return project_source === "connection" || project_source === "argument"
    ? { ...rest, project, project_source }
    : { ...rest, project };
}

export function getStats(db: Database, since: string, now: Date = new Date()): StatsResponse {
  const sinceDate = parseSince(since, now);
  const rows = queryAuditRows(db, sinceDate.toISOString());
  const fetchRows = queryFetchRows(db, sinceDate.toISOString());
  return computeStats(rows, sinceDate, now, fetchRows, queryAuditRowsById(db, earlierResolveIds(rows, fetchRows)));
}

export function renderStatsText(stats: StatsResponse): string {
  const lines: string[] = [];
  lines.push(`window: ${stats.since} .. ${stats.until}`);
  lines.push(
    `requests: total=${stats.total_requests} empty_shortlist=${stats.empty_shortlist_count} ` +
      `(empty_shortlist_rate=${stats.empty_shortlist_rate.toFixed(3)}) ` +
      `degraded=${stats.degraded_count} avg_latency_ms=${stats.average_latency_ms.toFixed(1)}`,
  );
  lines.push(
    `retrieval: exact=${stats.retrieval_totals.exact} reranked=${stats.retrieval_totals.reranked} ` +
      `hybrid=${stats.retrieval_totals.hybrid} lexical=${stats.retrieval_totals.lexical}`,
  );

  lines.push("skills:");
  if (stats.skills.length === 0) {
    lines.push("  (none)");
  } else {
    for (const skill of stats.skills) {
      const fetches = skill.fetch_count === undefined ? "" : ` fetch=${skill.fetch_count}`;
      lines.push(`  ${skill.skill_id} candidate=${skill.candidate_count}${fetches}`);
    }
  }

  lines.push("top empty shortlist queries:");
  if (stats.top_empty_shortlist_queries.length === 0) {
    lines.push("  (none)");
  } else {
    for (const entry of stats.top_empty_shortlist_queries) {
      lines.push(`  ${JSON.stringify(entry.query)} (${entry.count})`);
    }
  }

  if (stats.acceptance.available) {
    lines.push(
      `acceptance: acceptance_rate=${stats.acceptance.acceptance_rate.toFixed(3)} ` +
        `observed_mrr=${stats.acceptance.observed_mrr.toFixed(3)} ` +
        `top1_acceptance_rate=${stats.acceptance.top1_acceptance_rate.toFixed(3)} ` +
        `(accepted=${stats.acceptance.accepted_count}/${stats.acceptance.resolves_with_candidates}, ` +
        `uncorrelated_fetch_count=${stats.acceptance.uncorrelated_fetch_count})`,
    );
  } else {
    lines.push(`acceptance: unavailable (uncorrelated_fetch_count=${stats.acceptance.uncorrelated_fetch_count})`);
  }

  lines.push("top unused shortlist queries:");
  if (stats.top_unused_shortlist_queries.length === 0) {
    lines.push("  (none)");
  } else {
    for (const entry of stats.top_unused_shortlist_queries) {
      lines.push(`  ${JSON.stringify(entry.query)} (${entry.count})`);
    }
  }

  const weak = stats.weak_matches;
  if (weak && !weak.available) {
    lines.push("weak matches: unavailable (no fetch in the window carries the request_id of its resolve)");
  } else if (weak) {
    lines.push("weak matches, nothing fetched (missing skill?):");
    if (weak.no_fit.length === 0) lines.push("  (none)");
    for (const entry of weak.no_fit) lines.push(`  ${JSON.stringify(entry.query)} (${entry.count})`);
    if (weak.no_fit.length > 0 && weak.uncorrelated_fetch_count > 0) {
      lines.push(
        `  note: ${weak.uncorrelated_fetch_count} fetches in the window carry no request_id, ` +
          "so some of these queries may have been served",
      );
    }
    lines.push("weak matches, fetched skill ranked low (weak description?):");
    if (weak.ranked_low.length === 0) lines.push("  (none)");
    for (const entry of weak.ranked_low) {
      const place = entry.rank === null ? ", not shortlisted" : ` at rank ${entry.rank}`;
      lines.push(`  ${JSON.stringify(entry.query)} -> ${entry.skill_id}${place} (${entry.count})`);
    }
  }

  const savings = stats.context_savings;
  if (savings) {
    lines.push("context savings (estimated tokens):");
    lines.push(
      `  native only, each session start: ${savings.baseline_tokens} ` +
        `(name and description of ${savings.unpinned_skill_count} unpinned skills)`,
    );
    lines.push(`  with skillmux, each session start: ${savings.tool_definition_tokens} (tool definitions)`);
    lines.push(`  saved at each session start: ${savings.session_start_savings_tokens}`);
    lines.push(
      `  shortlists in this window: ${savings.shortlist_tokens} over ${savings.resolve_calls} resolve calls ` +
        `(average ${savings.average_shortlist_tokens})`,
    );
    lines.push(`  skill bodies fetched in this window: ${savings.fetch_body_tokens} (not overhead, a native client loads them too)`);
    lines.push(`  method: ${savings.method}`);
  }

  return lines.join("\n");
}
