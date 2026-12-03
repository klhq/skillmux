import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyReportHint, isEmptyReport } from "../src/commands/report";
import { auditActivity, auditActivityAt, insertAudit, insertFetch, openAudit } from "../src/db";
import { computeStats, type StatsResponse } from "../src/stats";

const since = new Date("2026-12-01T00:00:00.000Z");
const until = new Date("2026-12-02T00:00:00.000Z");
const empty = computeStats([], since, until);
const window = "between 2026-12-01T00:00:00.000Z and 2026-12-02T00:00:00.000Z";
const tmp = mkdtempSync(join(tmpdir(), "skillmux-report-empty-"));

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("audit activity", () => {
  test("counts a fetch in the window whose resolve came before it, and finds the newest row in any table", () => {
    const dir = join(tmp, "activity");
    const db = openAudit(dir);
    insertAudit(db, { ts: "2026-11-30T23:59:00.000Z", query: "q", retrieval: "lexical", candidates: [], latency_ms: 1 });
    insertFetch(db, { ts: "2026-12-01T00:01:00.000Z", skill_id: "a", resolve_audit_id: 1, rank_at_resolve: 1 });
    expect(auditActivity(db, since.toISOString())).toEqual({ in_window: 1, newest: "2026-12-01T00:01:00.000Z" });
    db.close();
  });

  test("looking at a missing log creates nothing", () => {
    const path = join(tmp, "absent", "audit.sqlite3");
    expect(auditActivityAt(path, since.toISOString())).toEqual({ in_window: 0, newest: null });
    expect(existsSync(path)).toBe(false);
  });
});

describe("empty report", () => {
  test("a database that could be read decides for itself; otherwise the stats do", () => {
    expect(isEmptyReport(empty, { in_window: 1, newest: null })).toBe(false);
    expect(isEmptyReport(empty, { in_window: 0, newest: null })).toBe(true);
    expect(isEmptyReport(empty, null)).toBe(true);
    expect(isEmptyReport(empty, { error: "locked" })).toBe(true);
  });

  test("a server report without the acceptance signal does not crash the check", () => {
    const old = { ...empty, acceptance: undefined } as unknown as StatsResponse;
    expect(isEmptyReport(old, null)).toBe(true);
  });

  test("a database with no rows at all says nothing has routed and where to look", () => {
    const lines = emptyReportHint({ kind: "local", path: "/s/audit.sqlite3" }, empty, { in_window: 0, newest: null });
    expect(lines).toEqual([
      `no resolves or fetches ${window} in /s/audit.sqlite3.`,
      "It holds no resolves or fetches at all, so nothing has routed through it.",
      expect.stringContaining("--context <name> or --server <url>"),
    ]);
  });

  test("older records suggest a wider window, and only the local database still gets routing advice", () => {
    const older = { in_window: 0, newest: "2026-11-01T00:00:00.000Z" };
    const local = emptyReportHint({ kind: "local", path: "/s/audit.sqlite3" }, empty, older);
    expect(local[1]).toBe("Its newest record is from 2026-11-01T00:00:00.000Z; widen --since to include it.");
    expect(local[2]).toContain("audit export");
    expect(emptyReportHint({ kind: "db", path: "/x.sqlite3" }, empty, older)).toHaveLength(2);
  });

  test("a record dated after the window points at the clock, not at --since", () => {
    const lines = emptyReportHint({ kind: "db", path: "/x.sqlite3" }, empty, { in_window: 0, newest: "2027-01-01T00:00:00.000Z" });
    expect(lines[1]).toContain("dated after the window; check the clock");
  });

  test("an unreadable database is not reported as empty of records", () => {
    const lines = emptyReportHint({ kind: "db", path: "/x.sqlite3" }, empty, { error: "database is locked" });
    expect(lines[1]).toBe("Its older records could not be read: database is locked.");
    expect(lines.join("\n")).not.toContain("no resolves or fetches at all");
  });

  test("a --server URL names no context, and an export gets one line", () => {
    expect(emptyReportHint({ kind: "server", url: "http://h:7777" }, empty, null)[0]).toBe(
      `no resolves or fetches ${window} on http://h:7777.`,
    );
    expect(emptyReportHint({ kind: "server", url: "http://h:7777", context: "innie" }, empty, null)[0]).toContain(
      "(context innie)",
    );
    expect(emptyReportHint({ kind: "export", path: "/a.jsonl" }, empty, null)).toEqual([
      `no resolves or fetches ${window} in the export /a.jsonl.`,
    ]);
  });
});
