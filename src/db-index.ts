import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { segmentForFts } from "./fts-segment";
import type { VaultSkill } from "./vault";

export interface SkillRow {
  skill_id: string;
  title: string;
  description: string;
  aliases: string;
  content_sha256: string;
}

export function openIndex(stateDir: string): Database {
  mkdirSync(stateDir, { recursive: true });
  const db = new Database(join(stateDir, "index.sqlite3"), { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 2000");
  db.run(`CREATE TABLE IF NOT EXISTS skills (
    skill_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    aliases TEXT NOT NULL,
    content_sha256 TEXT NOT NULL
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS vectors (
    skill_id TEXT PRIMARY KEY,
    content_sha256 TEXT NOT NULL,
    embedding_fingerprint TEXT NOT NULL DEFAULT '',
    dim INTEGER NOT NULL,
    vec BLOB NOT NULL
  )`);
  const vectorColumns = db.query("PRAGMA table_info(vectors)").all() as { name: string }[];
  if (!vectorColumns.some((column) => column.name === "embedding_fingerprint")) {
    db.run("ALTER TABLE vectors ADD COLUMN embedding_fingerprint TEXT NOT NULL DEFAULT ''");
  }
  // Audit rows live in audit.sqlite3; openAudit adopts any left here.
  db.run(`CREATE TABLE IF NOT EXISTS index_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`);
  migrateLexicalIndex(db);
  return db;
}

/** Rebuild only the derived FTS data; canonical skills and vectors stay intact. */
function migrateLexicalIndex(db: Database): void {
  db.transaction(() => {
    const version = getIndexMeta(db, "lexical_schema_version");
    if (version === "5") return;
    db.run("DROP TABLE IF EXISTS skills_fts");
    db.run(`CREATE VIRTUAL TABLE skills_fts USING fts5(
      skill_id, title, description, aliases,
      tokenize = "porter unicode61 remove_diacritics 2 tokenchars '+#'"
    )`);
    for (const row of db.query("SELECT skill_id, title, description, aliases FROM skills").all() as SkillRow[]) {
      insertFts(db, row);
    }
    setIndexMeta(db, "lexical_schema_version", "5");
  })();
}

/** The words of an indexed value, for telling whether two columns say the same thing. */
function words(text: string): string {
  return text.toLowerCase().split(/[^\p{L}\p{N}+#]+/u).filter(Boolean).join(" ");
}

function insertFts(db: Database, row: Omit<SkillRow, "content_sha256">): void {
  // A title normally repeats the skill ID (it comes from the frontmatter name,
  // which names the skill's directory). Indexing both would count every name
  // match twice in BM25, so a repeated title is left out.
  const title = segmentForFts(row.title);
  db.run(
    "INSERT INTO skills_fts (skill_id, title, description, aliases) VALUES (?, ?, ?, ?)",
    [row.skill_id, words(title) === words(row.skill_id) ? "" : title, segmentForFts(row.description), segmentForFts(row.aliases)],
  );
}

export function upsertSkill(db: Database, skill: VaultSkill): void {
  const aliases = skill.aliases.join(" ");
  db.transaction(() => {
    db.run("DELETE FROM skills WHERE skill_id = ?", [skill.skill_id]);
    db.run("DELETE FROM skills_fts WHERE skill_id = ?", [skill.skill_id]);
    db.run(
      "INSERT INTO skills (skill_id, title, description, aliases, content_sha256) VALUES (?, ?, ?, ?, ?)",
      [skill.skill_id, skill.title, skill.description, aliases, skill.content_sha256],
    );
    insertFts(db, { skill_id: skill.skill_id, title: skill.title, description: skill.description, aliases });
  })();
}

export function toSkillRow(skill: VaultSkill): SkillRow {
  return {
    skill_id: skill.skill_id,
    title: skill.title,
    description: skill.description,
    aliases: skill.aliases.join(" "),
    content_sha256: skill.content_sha256,
  };
}

/** Replace the whole lexical index with `rows`; drops vectors of removed skills. */
export function replaceSkills(db: Database, rows: SkillRow[]): void {
  db.transaction(() => {
    db.run("DELETE FROM skills");
    db.run("DELETE FROM skills_fts");
    for (const row of rows) {
      db.run(
        "INSERT INTO skills (skill_id, title, description, aliases, content_sha256) VALUES (?, ?, ?, ?, ?)",
        [row.skill_id, row.title, row.description, row.aliases, row.content_sha256],
      );
      insertFts(db, row);
    }
    db.run("DELETE FROM vectors WHERE skill_id NOT IN (SELECT skill_id FROM skills)");
  })();
}

export function ingestVault(db: Database, skills: VaultSkill[]): void {
  replaceSkills(db, skills.map(toSkillRow));
}

export function deleteSkill(db: Database, skillId: string): void {
  db.transaction(() => {
    db.run("DELETE FROM skills WHERE skill_id = ?", [skillId]);
    db.run("DELETE FROM skills_fts WHERE skill_id = ?", [skillId]);
    db.run("DELETE FROM vectors WHERE skill_id = ?", [skillId]);
  })();
}

export function skillCount(db: Database): number {
  return (db.query("SELECT count(*) AS n FROM skills").get() as { n: number }).n;
}

export function getSkillRow(db: Database, skillId: string): SkillRow | null {
  return db.query("SELECT * FROM skills WHERE skill_id = ?").get(skillId) as SkillRow | null;
}

/**
 * Sanitize free text into an FTS5 OR-query; returns null when no usable terms
 * remain. Terms keep any Unicode letters/digits. Unspaced scripts (CJK, Thai)
 * are word-segmented first, exactly as at index time, because unicode61 would
 * otherwise treat a whole run as one token. Keep + and # to agree with the
 * index tokenizer and distinguish technical names like C++/C#.
 */
export function toFtsQuery(text: string): string | null {
  const terms = [
    ...new Set(
      segmentForFts(text.toLowerCase())
        .split(/[^\p{L}\p{N}+#]+/u)
        .filter((t) => /[\p{L}\p{N}]/u.test(t)),
    ),
  ];
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t}"`).join(" OR ");
}

export function ftsSearch(db: Database, text: string, k: number): SkillRow[] {
  if (k <= 0) return [];
  const query = toFtsQuery(text);
  if (query === null) return [];
  const name = text.trim().toLowerCase();
  const exact = db.query(`SELECT * FROM skills
    WHERE lower(skill_id) = ? OR lower(title) = ?
    ORDER BY CASE WHEN lower(skill_id) = ? THEN 0 ELSE 1 END, skill_id
    LIMIT ?`).all(name, name, name, k) as SkillRow[];
  if (exact.length === k) return exact;
  const ranked = db
    .query(
      `SELECT s.* FROM skills_fts f
       JOIN skills s ON s.skill_id = f.skill_id
       WHERE skills_fts MATCH ?
       ORDER BY bm25(skills_fts), s.skill_id LIMIT ?`,
    )
    .all(query, k) as SkillRow[];
  const seen = new Set(exact.map((row) => row.skill_id));
  return [...exact, ...ranked.filter((row) => !seen.has(row.skill_id))].slice(0, k);
}

export function findExactMatch(db: Database, query: string): SkillRow | null {
  const cleanQuery = query.trim().toLowerCase();
  return db
    .query(
      `SELECT * FROM skills 
       WHERE lower(skill_id) = ? 
          OR lower(title) = ? 
          OR ' ' || lower(aliases) || ' ' LIKE ?`,
    )
    .get(cleanQuery, cleanQuery, `% ${cleanQuery} %`) as SkillRow | null;
}

export function getIndexMeta(db: Database, key: string): string | null {
  const row = db
    .query("SELECT value FROM index_meta WHERE key = ?")
    .get(key) as { value: string } | null;
  return row ? row.value : null;
}

export function setIndexMeta(db: Database, key: string, value: string): void {
  db.run(
    `INSERT INTO index_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value],
  );
}

export function upsertVector(
  db: Database,
  skillId: string,
  contentSha256: string,
  embeddingFingerprint: string,
  vec: Float32Array,
): void {
  db.run(
    `INSERT INTO vectors (skill_id, content_sha256, embedding_fingerprint, dim, vec) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(skill_id) DO UPDATE SET
       content_sha256 = excluded.content_sha256,
       embedding_fingerprint = excluded.embedding_fingerprint,
       dim = excluded.dim,
       vec = excluded.vec`,
    [skillId, contentSha256, embeddingFingerprint, vec.length, new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)],
  );
}

/**
 * Skills with no usable stored vector: none at all, content changed since
 * embedding, or embedded at a different dimension than currently configured.
 */
export function skillsNeedingVectors(db: Database, dimension: number, embeddingFingerprint: string): SkillRow[] {
  return db
    .query(
      `SELECT s.* FROM skills s
       LEFT JOIN vectors v ON v.skill_id = s.skill_id
          AND v.content_sha256 = s.content_sha256
          AND v.dim = ?
          AND v.embedding_fingerprint = ?
        WHERE v.skill_id IS NULL`,
    )
    .all(dimension, embeddingFingerprint) as SkillRow[];
}

function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Brute-force cosine over current, compatible vectors (vault is ~100 skills; no ANN). */
export function vectorTopK(db: Database, query: Float32Array, k: number, embeddingFingerprint: string): SkillRow[] {
  const rows = db
    .query(
      `SELECT s.skill_id, s.title, s.description, s.aliases, s.content_sha256, v.vec
       FROM vectors v JOIN skills s ON s.skill_id = v.skill_id
       WHERE v.content_sha256 = s.content_sha256
         AND v.dim = ?
         AND v.embedding_fingerprint = ?`,
    )
    .all(query.length, embeddingFingerprint) as (SkillRow & { vec: Uint8Array })[];
  return rows
    .map(({ vec, ...row }) => ({
      row,
      score: cosine(query, new Float32Array(vec.buffer, vec.byteOffset, vec.byteLength / 4)),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map((r) => r.row);
}
