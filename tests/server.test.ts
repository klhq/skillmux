import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Remote endpoints point at a dead port — startup and resolve_skill must still
// work (AC7: fully offline model host).
const tmp = mkdtempSync(join(tmpdir(), "skillmux-server-"));
const vaultDir = join(tmp, "vault");
const configPath = join(tmp, "config.toml");

function writeSkill(id: string, description: string, files: Record<string, string> = {}) {
  const dir = join(vaultDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${id}\ndescription: ${description}\n---\n\n# ${id}\n\nBody of ${id}.\n`,
  );
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
  }
}

let client: Client;

beforeAll(async () => {
  writeSkill("stdio-skill", "Answers stdio transport questions.", {
    "references/notes.md": "notes\n",
  });
  writeSkill("other-skill", "Another indexed skill for listing.");
  writeFileSync(
    configPath,
    [
      `vault_path = "${vaultDir}"`,
      `state_dir = "${join(tmp, "state")}"`,
      `[recall]`,
      `k_lexical = 50`,
      `k_vector = 50`,
      `k_rerank = 50`,
      ``,
      `[output]`,
      `top_k = 10`,
      `max_top_k = 50`,
      ``,
      `[inference]`,
      `mode = "remote"`,
      `timeout_ms = 200`,
      ``,
      `[inference.embedding]`,
      `provider = "openai"`,
      `endpoint = "http://127.0.0.1:9/v1/embeddings"`,
      `model = "microsoft/harrier-oss-v1-0.6b"`,
      `dimension = 1024`,
      ``,
      `[inference.reranker]`,
      `adapter = "jina-v1"`,
      `endpoint = "http://127.0.0.1:9/rerank"`,
      `model = "BAAI/bge-reranker-v2-m3"`,
      ``,
    ].join("\n"),
  );

  const transport = new StdioClientTransport({
    command: "bun",
    args: ["run", join(import.meta.dir, "..", "src", "server.ts")],
    env: { ...(process.env as Record<string, string>), SKILLMUX_CONFIG: configPath },
  });
  client = new Client({ name: "skillmux-test", version: "0.0.0" });
  await client.connect(transport);
});

afterAll(async () => {
  await client?.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("MCP stdio server", () => {
  test("exposes exactly the two contract tools", async () => {
    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name).sort()).toEqual(["fetch_skill", "resolve_skill"]);
    const resolveTool = tools.find((t) => t.name === "resolve_skill");
    expect(resolveTool?.inputSchema.properties).toHaveProperty("query");
    expect(resolveTool?.inputSchema.properties).toHaveProperty("top_k");
    const topKSchema = resolveTool?.inputSchema.properties?.top_k as Record<string, unknown>;
    expect(topKSchema?.maximum).not.toBe(500);
  });

  test("fetch_skill returns the body exactly once as text, then metadata as JSON text, with no structuredContent", async () => {
    const result = await client.callTool({
      name: "fetch_skill",
      arguments: { skill_id: "stdio-skill" },
    });

    expect(result.isError).toBeFalsy();
    // Claude Code shows the model only structuredContent when a result has it,
    // dropping the body (anthropics/claude-code#79944).
    expect(result).not.toHaveProperty("structuredContent");
    const texts = (result.content as { type: string; text: string }[]).filter((c) => c.type === "text");
    expect(texts).toHaveLength(2);
    expect(texts[0]!.text).toStartWith("---\nname: stdio-skill\n");
    expect(texts[0]!.text).toEndWith("Body of stdio-skill.\n");
    const meta = JSON.parse(texts[1]!.text) as Record<string, unknown>;
    expect(meta.skill_id).toBe("stdio-skill");
    expect(meta.title).toBe("stdio-skill");
    expect(meta.content_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(meta.files).toEqual(["references/notes.md"]);
    expect(meta).not.toHaveProperty("body");
  });

  test("resolve_skill answers degraded with model host fully offline (AC7)", async () => {
    const result = await client.callTool({
      name: "resolve_skill",
      arguments: { query: "stdio transport questions" },
    });

    expect(result.isError).toBeFalsy();
    const payload = result.structuredContent as Record<string, unknown>;
    expect(payload.retrieval).toBe("lexical");
    expect(payload).not.toHaveProperty("outcome");
    expect(payload).not.toHaveProperty("body");
    expect(Array.isArray(payload.candidates)).toBe(true);
    const candidates = payload.candidates as Array<{ rank: number; skill_id: string; description: string }>;
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates[0]!.rank).toBe(1);
    expect(candidates[0]!.skill_id).toBe("stdio-skill");
  });

  test("resolve_skill honors top_k override over MCP wire", async () => {
    const result = await client.callTool({
      name: "resolve_skill",
      arguments: { query: "stdio transport questions", top_k: 1 },
    });

    expect(result.isError).toBeFalsy();
    const payload = result.structuredContent as Record<string, unknown>;
    const candidates = payload.candidates as Array<{ rank: number; skill_id: string }>;
    expect(candidates.length).toBe(1);
    expect(candidates[0]!.rank).toBe(1);
  });

  test("resolve_skill validates top_k against configured max_top_k rather than an independent 500 cap", async () => {
    // top_k > 500 reaches resolveSkill and fails against configured max_top_k instead of an MCP schema cap
    const resultLarge = await client.callTool({
      name: "resolve_skill",
      arguments: { query: "stdio transport questions", top_k: 600 },
    });

    expect(resultLarge.isError).toBe(true);
    const largeTexts = (resultLarge.content as { type: string; text: string }[]).map((c) => c.text).join(" ");
    expect(largeTexts).toContain("Invalid top_k: 600 exceeds max_top_k of 50");

    // top_k <= 500 but > configured max_top_k (50) fails identically against configured max_top_k
    const resultConfigLimit = await client.callTool({
      name: "resolve_skill",
      arguments: { query: "stdio transport questions", top_k: 51 },
    });

    expect(resultConfigLimit.isError).toBe(true);
    const limitTexts = (resultConfigLimit.content as { type: string; text: string }[]).map((c) => c.text).join(" ");
    expect(limitTexts).toContain("Invalid top_k: 51 exceeds max_top_k of 50");
  });

  test("resolve_skill and fetch_skill record the project label, normalized and without its path", async () => {
    const resolveResult = await client.callTool({
      name: "resolve_skill",
      arguments: { query: "stdio transport project label", project: "/home/someone/Code/Billing_API" },
    });
    expect(resolveResult.isError).toBeFalsy();
    const requestId = (resolveResult.structuredContent as Record<string, unknown>).request_id as string;
    const fetched = await client.callTool({
      name: "fetch_skill",
      arguments: { skill_id: "stdio-skill", request_id: requestId, project: "web app" },
    });
    expect(fetched.isError).toBeFalsy();

    const { Database } = await import("bun:sqlite");
    const auditDb = new Database(join(tmp, "state", "audit.sqlite3"));
    const resolve = auditDb.query("SELECT project FROM audit WHERE request_id = ?").get(requestId) as { project: string | null };
    const fetch = auditDb.query("SELECT project FROM fetch WHERE request_id = ?").get(requestId) as { project: string | null };
    auditDb.close();
    expect(resolve.project).toBe("billing-api");
    expect(fetch.project).toBe("web-app");
  });

  test("a long project path never fails the call it rides on", async () => {
    const result = await client.callTool({
      name: "resolve_skill",
      arguments: { query: "stdio transport long project path", project: `/${"deep/".repeat(80)}billing-api` },
    });
    expect(result.isError).toBeFalsy();
  });

  test("fetch_skill accepts an optional request_id and links the recorded fetch to its resolve (AC5, AC7)", async () => {
    const resolveResult = await client.callTool({
      name: "resolve_skill",
      arguments: { query: "stdio transport questions" },
    });
    const requestId = (resolveResult.structuredContent as Record<string, unknown>).request_id as string;

    const correlated = await client.callTool({
      name: "fetch_skill",
      arguments: { skill_id: "stdio-skill", request_id: requestId },
    });
    expect(correlated.isError).toBeFalsy();

    const malformed = await client.callTool({
      name: "fetch_skill",
      arguments: { skill_id: "stdio-skill", request_id: "not-a-real-request-id" },
    });
    expect(malformed.isError).toBeFalsy();

    const { Database } = await import("bun:sqlite");
    const auditDb = new Database(join(tmp, "state", "audit.sqlite3"));
    const rows = auditDb.query("SELECT request_id, resolve_audit_id FROM fetch ORDER BY id ASC").all() as {
      request_id: string | null;
      resolve_audit_id: number | null;
    }[];
    auditDb.close();

    const correlatedRow = rows.find((r) => r.request_id === requestId);
    expect(correlatedRow?.resolve_audit_id).not.toBeNull();

    const malformedRow = rows.find((r) => r.request_id === "not-a-real-request-id");
    expect(malformedRow?.resolve_audit_id).toBeNull();
  });

  test("fetch_skill with unknown skill_id returns a SKILL_NOT_FOUND tool error", async () => {
    const result = await client.callTool({
      name: "fetch_skill",
      arguments: { skill_id: "does-not-exist" },
    });

    expect(result.isError).toBe(true);
    const texts = (result.content as { type: string; text: string }[]).map((c) => c.text).join(" ");
    expect(texts).toContain("SKILL_NOT_FOUND");
  });
});
