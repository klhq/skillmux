import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAuditExport, readAuditExport, serializeAuditExport, statsFromExport } from "../src/audit-export";
import { insertAudit, insertFetch, openAudit } from "../src/db";
import { normalizeProjectLabel, PROJECT_LABEL_MAX } from "../src/project-label";
import { computeStats, getStats, renderProjectsText, usageByProject } from "../src/stats";
import type { AuditRow, FetchAuditRow } from "../src/types";

describe("project label", () => {
  test("keeps only the last path segment and folds case, spaces and underscores", () => {
    expect(normalizeProjectLabel("/home/someone/Code/Billing_API")).toBe("billing-api");
    expect(normalizeProjectLabel("C:\\Users\\someone\\web app\\")).toBe("web-app");
    expect(normalizeProjectLabel("  skillmux  ")).toBe("skillmux");
    expect(normalizeProjectLabel("my.repo--v2")).toBe("my.repo-v2");
  });

  test("keeps letters of any script, and tells c++ from c#", () => {
    expect(normalizeProjectLabel("專案_工具")).toBe("專案-工具");
    expect(normalizeProjectLabel("Café")).toBe("café");
    expect(normalizeProjectLabel("c++")).toBe("c++");
    expect(normalizeProjectLabel("c#")).toBe("c#");
    expect(normalizeProjectLabel("🚀")).toBeNull();
    expect([...normalizeProjectLabel("專".repeat(100))!]).toHaveLength(PROJECT_LABEL_MAX);
  });

  test("drops what cannot be a name", () => {
    expect(normalizeProjectLabel(undefined)).toBeNull();
    expect(normalizeProjectLabel("")).toBeNull();
    expect(normalizeProjectLabel("///")).toBeNull();
    expect(normalizeProjectLabel("x".repeat(200))).toHaveLength(PROJECT_LABEL_MAX);
  });
});

const since = new Date("2026-12-01T00:00:00.000Z");
const until = new Date("2026-12-02T00:00:00.000Z");

function resolve(id: number, project?: string): AuditRow {
  return { id, ts: "2026-12-01T01:00:00.000Z", request_id: null, query: `q${id}`, retrieval: "lexical", candidates: [], latency_ms: 1, ...(project ? { project } : {}) };
}

function fetchOf(id: number, skill_id: string, resolve_audit_id: number | null, project?: string): FetchAuditRow {
  return { id, ts: "2026-12-01T01:00:01.000Z", skill_id, request_id: null, resolve_audit_id, rank_at_resolve: null, ...(project ? { project } : {}) };
}

describe("usage by project", () => {
  test("a fetch in the window takes the project of a resolve from before it", () => {
    const dir = mkdtempSync(join(tmpdir(), "skillmux-project-earlier-"));
    try {
      const db = openAudit(dir);
      insertAudit(db, { ts: "2026-11-30T23:59:00.000Z", query: "q", retrieval: "lexical", candidates: [], latency_ms: 1, project: "api" });
      const fetchTs = new Date().toISOString();
      insertFetch(db, { ts: fetchTs, skill_id: "sql", resolve_audit_id: 1 });
      const fromDb = getStats(db, "1d");
      const fromExport = statsFromExport(parseAuditExport(serializeAuditExport(readAuditExport(db, fetchTs))), "1d");
      db.close();
      for (const stats of [fromDb, fromExport]) {
        expect(stats.projects).toEqual([{ project: "api", resolves: 0, fetches: 1, skills: [{ skill_id: "sql", fetch_count: 1 }], label_sources: { connection: 0, argument: 0, inherited: 1, unknown: 0 } }]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a fetch without its own project takes its resolve's, and unattributed usage comes last", () => {
    const rows = [resolve(1, "api"), resolve(2, "api"), resolve(3, "web"), resolve(4)];
    const fetches = [
      fetchOf(1, "sql", 1),
      fetchOf(2, "sql", 2),
      fetchOf(3, "docker", 1, "api"),
      fetchOf(4, "a11y", 3),
      fetchOf(5, "lone", null),
      fetchOf(6, "named", null, "web"),
    ];
    expect(usageByProject(rows, fetches)).toEqual([
      { project: "api", resolves: 2, fetches: 3, skills: [{ skill_id: "sql", fetch_count: 2 }, { skill_id: "docker", fetch_count: 1 }], label_sources: { connection: 0, argument: 0, inherited: 2, unknown: 3 } },
      { project: "web", resolves: 1, fetches: 2, skills: [{ skill_id: "a11y", fetch_count: 1 }, { skill_id: "named", fetch_count: 1 }], label_sources: { connection: 0, argument: 0, inherited: 1, unknown: 2 } },
      { project: null, resolves: 1, fetches: 1, skills: [{ skill_id: "lone", fetch_count: 1 }], label_sources: { connection: 0, argument: 0, inherited: 0, unknown: 0 } },
    ]);
    const text = renderProjectsText(computeStats(rows, since, until, fetches));
    expect(text).toContain("projects: 2 (attributed 3 of 4 resolves, 5 of 6 fetches)");
    expect(text).toMatch(/api +resolves 2 +fetches 3 +labels: inherited 2, unknown 3 +fetched: sql \(2\), docker \(1\)/);
    expect(text).toMatch(/\(unattributed\) +resolves 1 +fetches 1/);
  });

  test("a server without projects says so", () => {
    const stats = { ...computeStats([], since, until), projects: undefined };
    expect(renderProjectsText(stats)).toContain("projects: not sent by this server");
  });
});

describe("project column on older logs and exports", () => {
  test("a log written before the column reads read-only, with every row unattributed", () => {
    const dir = mkdtempSync(join(tmpdir(), "skillmux-project-legacy-"));
    try {
      const path = join(dir, "audit.sqlite3");
      const legacy = new Database(path);
      legacy.run(`CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, request_id TEXT, query TEXT NOT NULL,
        retrieval TEXT NOT NULL DEFAULT 'lexical', degraded_from TEXT, degradation_reason TEXT, candidates TEXT NOT NULL, latency_ms INTEGER NOT NULL)`);
      legacy.run(`CREATE TABLE fetch (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, skill_id TEXT NOT NULL, request_id TEXT,
        resolve_audit_id INTEGER, rank_at_resolve INTEGER)`);
      legacy.run(`CREATE TABLE file_fetch (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, skill_id TEXT NOT NULL, path TEXT NOT NULL,
        content_sha256 TEXT NOT NULL, byte_length INTEGER NOT NULL, request_id TEXT, parent_fetch_id INTEGER)`);
      legacy.run("INSERT INTO audit (ts, query, candidates, latency_ms) VALUES (?, 'old', '[]', 1)", [new Date().toISOString()]);
      legacy.run("INSERT INTO fetch (ts, skill_id, resolve_audit_id) VALUES (?, 'sql', 1)", [new Date().toISOString()]);
      legacy.close();

      const readOnly = new Database(path, { readonly: true });
      const stats = getStats(readOnly, "1d");
      const exported = readAuditExport(readOnly, null);
      readOnly.close();
      expect(stats.projects).toEqual([
        { project: null, resolves: 1, fetches: 1, skills: [{ skill_id: "sql", fetch_count: 1 }], label_sources: { connection: 0, argument: 0, inherited: 0, unknown: 0 } },
      ]);
      expect(exported.fetches[0]).not.toHaveProperty("project");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an export carries projects, and an export written before them still parses", () => {
    const dir = mkdtempSync(join(tmpdir(), "skillmux-project-export-"));
    try {
      const db = openAudit(dir);
      const ts = new Date().toISOString();
      insertAudit(db, { ts, query: "q", retrieval: "lexical", candidates: [], latency_ms: 1, project: "api", project_source: "connection" });
      insertFetch(db, { ts, skill_id: "sql", resolve_audit_id: 1, project: "web", project_source: "argument" });
      const text = serializeAuditExport(readAuditExport(db, null));
      db.close();

      const parsed = parseAuditExport(text);
      expect(parsed.resolves[0]!.project).toBe("api");
      expect(parsed.fetches[0]!.project).toBe("web");
      expect(parsed.resolves[0]!.project_source).toBe("connection");
      expect(parsed.fetches[0]!.project_source).toBe("argument");
      expect(statsFromExport(parsed, "1d").projects![0]!.label_sources).toEqual({ connection: 1, argument: 0, inherited: 0, unknown: 0 });
      // A source a later version adds reads as unknown, as it does from the database.
      expect(parseAuditExport(text.replace('"project_source":"connection"', '"project_source":"gateway"')).resolves[0]!.project_source).toBeUndefined();
      expect(() => parseAuditExport(text.replace('"project_source":"connection"', '"project_source":7'))).toThrow(
        'invalid "project_source"',
      );
      expect(statsFromExport(parsed, "1d").projects!.map((usage) => usage.project)).toEqual(["api", "web"]);

      const older = text
        .split("\n")
        .map((line) => (line.includes('"kind"') ? JSON.stringify({ ...JSON.parse(line), project: undefined }) : line))
        .join("\n");
      expect(parseAuditExport(older).resolves[0]!.project).toBeUndefined();
      expect(() => parseAuditExport(text.replace('"project":"api"', '"project":7'))).toThrow('invalid "project"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
