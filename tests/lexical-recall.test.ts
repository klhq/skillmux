import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { ftsSearch, openIndex, replaceSkills, upsertSkill, type SkillRow } from "../src/db";

function skill(skill_id: string, overrides: Partial<SkillRow> = {}): SkillRow {
  return { skill_id, title: "Tool", description: "Instructions", aliases: "", content_sha256: "hash", ...overrides };
}

function withIndex(run: (db: ReturnType<typeof openIndex>) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "skillmux-lexical-"));
  const db = openIndex(dir);
  try {
    run(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("lexical search recalls single-character language and numeric terms", () => {
  withIndex((db) => {
    replaceSkills(db, [
      skill("r-help", { title: "R statistics" }),
      skill("c-help", { title: "C programming" }),
      skill("version-help", { description: "Version 7 migration" }),
    ]);
    expect(ftsSearch(db, "R", 5).map((row) => row.skill_id)).toEqual(["r-help"]);
    expect(ftsSearch(db, "7", 5).map((row) => row.skill_id)).toEqual(["version-help"]);
    expect(ftsSearch(db, "   ", 5)).toEqual([]);
    expect(ftsSearch(db, "!?", 5)).toEqual([]);
  });
});

test("opening a legacy index rebuilds searchable IDs and preserves canonical rows, vectors and metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "skillmux-legacy-fts-"));
  const legacy = new Database(join(dir, "index.sqlite3"));
  legacy.run(`CREATE TABLE skills (
    skill_id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
    aliases TEXT NOT NULL, content_sha256 TEXT NOT NULL
  )`);
  legacy.run(`CREATE VIRTUAL TABLE skills_fts USING fts5(
    skill_id UNINDEXED, title, description, aliases,
    tokenize = 'unicode61 remove_diacritics 2'
  )`);
  legacy.run(`CREATE TABLE vectors (
    skill_id TEXT PRIMARY KEY, content_sha256 TEXT NOT NULL,
    embedding_fingerprint TEXT NOT NULL DEFAULT '', dim INTEGER NOT NULL, vec BLOB NOT NULL
  )`);
  legacy.run("CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  legacy.run("INSERT INTO skills VALUES (?, ?, ?, ?, ?)", ["zebra-widget", "Tool", "Instructions", "helper", "sha-original"]);
  legacy.run("INSERT INTO skills_fts VALUES (?, ?, ?, ?)", ["zebra-widget", "Tool", "Instructions", "helper"]);
  legacy.run("INSERT INTO skills_fts VALUES ('deleted-ghost', 'Ghost', '', '')");
  legacy.run("INSERT INTO vectors VALUES (?, ?, ?, ?, ?)", ["zebra-widget", "sha-original", "model:2", 2, new Float32Array([0.25, 0.75])]);
  legacy.run("INSERT INTO index_meta VALUES ('last_indexed_mtime', '123456')");
  const rows = legacy.query("SELECT * FROM skills").all();
  const vectors = legacy.query("SELECT * FROM vectors").all();
  legacy.close();

  let db: Database | undefined;
  try {
    db = openIndex(dir);
    expect(ftsSearch(db, "zebra-widget", 5).map((row) => row.skill_id)).toEqual(["zebra-widget"]);
    expect(ftsSearch(db, "ghost", 5)).toEqual([]);
    expect(db.query("SELECT * FROM skills").all()).toEqual(rows);
    expect(db.query("SELECT * FROM vectors").all()).toEqual(vectors);
    expect(db.query("SELECT value FROM index_meta WHERE key = 'last_indexed_mtime'").get()).toEqual({ value: "123456" });
    db.close();
    db = openIndex(dir);
    expect(ftsSearch(db, "widget", 5).map((row) => row.skill_id)).toEqual(["zebra-widget"]);
    expect(db.query("SELECT * FROM vectors").all()).toEqual(vectors);
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("technical names keep C++, C# and C distinct across migration and incremental indexing", () => {
  const dir = mkdtempSync(join(tmpdir(), "skillmux-symbol-fts-"));
  let db = openIndex(dir);
  try {
    const rows = [
      skill("cpp-help", { title: "C++ programming" }),
      skill("csharp-help", { aliases: "C#" }),
      skill("c-help", { description: "C programming" }),
    ];
    replaceSkills(db, rows);
    // Emulate the preceding ID-indexed schema to verify the tokenizer upgrade.
    db.run("DROP TABLE skills_fts");
    db.run("CREATE VIRTUAL TABLE skills_fts USING fts5(skill_id, title, description, aliases, tokenize = 'unicode61 remove_diacritics 2')");
    db.run("INSERT INTO skills_fts SELECT skill_id, title, description, aliases FROM skills");
    db.run("UPDATE index_meta SET value = '1' WHERE key = 'lexical_schema_version'");
    db.close();
    db = openIndex(dir);
    expect(ftsSearch(db, "C++", 5).map((row) => row.skill_id)).toEqual(["cpp-help"]);
    expect(ftsSearch(db, "C#", 5).map((row) => row.skill_id)).toEqual(["csharp-help"]);
    expect(ftsSearch(db, "C", 5).map((row) => row.skill_id)).toEqual(["c-help"]);
    expect(ftsSearch(db, "++ #", 5)).toEqual([]);
    replaceSkills(db, rows);
    upsertSkill(db, { ...rows[0]!, aliases: ["cpp"], body: "Instructions" });
    expect(ftsSearch(db, "help with C++!", 5).map((row) => row.skill_id)).toContain("cpp-help");
    expect(ftsSearch(db, "C#", 5).map((row) => row.skill_id)).toEqual(["csharp-help"]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("complete IDs precede complete titles and BM25-only candidates within the lexical budget", () => {
  withIndex((db) => {
    const longDescription = "General instructions ".repeat(100);
    replaceSkills(db, [
      skill("zebra-widget", { description: longDescription }),
      skill("title-match", { title: "ZEBRA-WIDGET", description: longDescription }),
      skill("mentions-only", { title: "zebra widget", description: "zebra widget" }),
      skill("another-mention", { description: "zebra widget" }),
    ]);
    expect(ftsSearch(db, " ZEBRA-WIDGET ", 1).map((row) => row.skill_id)).toEqual(["zebra-widget"]);
    expect(ftsSearch(db, "zebra-widget", 2).map((row) => row.skill_id)).toEqual(["zebra-widget", "title-match"]);
    const all = ftsSearch(db, "zebra-widget", 4).map((row) => row.skill_id);
    expect(all.slice(0, 2)).toEqual(["zebra-widget", "title-match"]);
    expect(new Set(all).size).toBe(4);
    expect(ftsSearch(db, "zebra-widget", 0)).toEqual([]);
    expect(ftsSearch(db, "\" OR 1=1 --", 4)).toEqual([]);
    expect(db.query("SELECT count(*) AS n FROM skills").get()).toEqual({ n: 4 });
  });
});

function indexedTitles(db: Database): Record<string, string> {
  const rows = db.query("SELECT skill_id, title FROM skills_fts").all() as { skill_id: string; title: string }[];
  return Object.fromEntries(rows.map((row) => [row.skill_id, row.title]));
}

test("a title that repeats the skill ID is not indexed a second time", () => {
  withIndex((db) => {
    const rows = [
      skill("zebra-widget", { title: "zebra-widget" }),
      skill("otter-gadget", { title: "Otter Gadget" }),
      skill("heron-tool", { title: "Heron deployment helper" }),
      skill("lynx-tool", { title: "代码审计" }),
    ];
    const expected = { "zebra-widget": "", "otter-gadget": "", "heron-tool": "Heron deployment helper", "lynx-tool": "代码 审计" };

    replaceSkills(db, rows);
    expect(indexedTitles(db)).toEqual(expected);

    for (const row of rows) upsertSkill(db, { ...row, aliases: [], body: "Instructions" });
    expect(indexedTitles(db)).toEqual(expected);

    // Only the FTS copy is dropped: the stored title and title matching are unchanged.
    expect(ftsSearch(db, "Otter Gadget", 1).map((row) => row.title)).toEqual(["Otter Gadget"]);
    expect(ftsSearch(db, "deployment", 5).map((row) => row.skill_id)).toEqual(["heron-tool"]);
  });
});

test("opening a version 4 index drops the duplicated titles", () => {
  const dir = mkdtempSync(join(tmpdir(), "skillmux-dedup-fts-"));
  let db = openIndex(dir);
  try {
    replaceSkills(db, [skill("zebra-widget", { title: "zebra-widget" })]);
    db.run("UPDATE skills_fts SET title = 'zebra-widget'");
    db.run("UPDATE index_meta SET value = '4' WHERE key = 'lexical_schema_version'");
    db.close();
    db = openIndex(dir);
    expect(indexedTitles(db)).toEqual({ "zebra-widget": "" });
    expect(ftsSearch(db, "widget", 5).map((row) => row.title)).toEqual(["zebra-widget"]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
