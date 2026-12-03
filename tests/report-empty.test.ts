import { describe, expect, test } from "bun:test";
import { emptyReportHint, isEmptyReport } from "../src/commands/report";
import { computeStats } from "../src/stats";

const since = new Date("2026-12-01T00:00:00.000Z");
const until = new Date("2026-12-02T00:00:00.000Z");
const empty = computeStats([], since, until);

describe("empty report hint", () => {
  test("a window with an uncorrelated fetch is not empty", () => {
    expect(isEmptyReport(empty)).toBe(true);
    const withFetch = computeStats([], since, until, [
      { ts: "2026-12-01T01:00:00.000Z", skill_id: "a", resolve_audit_id: null, rank_at_resolve: null } as never,
    ]);
    expect(isEmptyReport(withFetch)).toBe(false);
  });

  test("a local database this report created says nothing here has routed", () => {
    const lines = emptyReportHint({ kind: "local", path: "/s/audit.sqlite3", existed: false }, empty, null);
    expect(lines[0]).toBe(
      "no requests between 2026-12-01T00:00:00.000Z and 2026-12-02T00:00:00.000Z in /s/audit.sqlite3.",
    );
    expect(lines[1]).toContain("did not exist before this report");
    expect(lines[2]).toContain("--context <name> or --server <url>");
  });

  test("a local database with older records suggests a wider window and still names other contexts", () => {
    const lines = emptyReportHint({ kind: "local", path: "/s/audit.sqlite3", existed: true }, empty, "2026-11-01T00:00:00.000Z");
    expect(lines[1]).toBe("Its newest request is from 2026-11-01T00:00:00.000Z; widen --since to include it.");
    expect(lines[2]).toContain("audit export");
  });

  test("an empty --db file gets the routing advice, an empty export does not", () => {
    expect(emptyReportHint({ kind: "db", path: "/x.sqlite3" }, empty, null).join("\n")).toContain("audit export");
    const exportLines = emptyReportHint({ kind: "export", path: "/a.jsonl" }, empty, null);
    expect(exportLines).toEqual([
      "no requests between 2026-12-01T00:00:00.000Z and 2026-12-02T00:00:00.000Z in the export /a.jsonl.",
    ]);
  });
});
