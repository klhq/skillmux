import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DISCOVERY_PARAGRAPH, DISCOVERY_RULES } from "../src/discovery";
import { registerMcpServer } from "../src/mcp-registration";
import { chooseProjectLabel, projectFromRequest } from "../src/project-label";
import { usageByProject } from "../src/stats";
import { startServer, type ServerHandle } from "../src/server";
import { modernRequest, postModern, readMcpResponse, writeFixture } from "./helpers/mcp-wire";

describe("choosing the project label", () => {
  test("a connection label wins over the argument, and either alone is used", () => {
    expect(chooseProjectLabel("Web_App", "other")).toEqual({ project: "web-app", project_source: "connection" });
    expect(chooseProjectLabel(undefined, "/srv/api")).toEqual({ project: "api", project_source: "argument" });
    expect(chooseProjectLabel("   ", "api")).toEqual({ project: "api", project_source: "argument" });
    expect(chooseProjectLabel(undefined, undefined)).toBeNull();
  });

  test("a request carries its label in the header, else in the URL", () => {
    const both = new Request("http://h/mcp?project=from-url", { headers: { "X-Skillmux-Project": "from-header" } });
    expect(projectFromRequest(both)).toBe("from-header");
    expect(projectFromRequest(new Request("http://h/mcp?project=from-url"))).toBe("from-url");
    // Bun hands a header over as one character per byte, so a UTF-8 name arrives as mojibake.
    const bytes = String.fromCharCode(...new TextEncoder().encode("專案_工具"));
    expect(projectFromRequest(new Request("http://h/mcp", { headers: { "X-Skillmux-Project": bytes } }))).toBe("專案-工具");
    // Bytes that are not UTF-8 are kept as they came.
    expect(projectFromRequest(new Request("http://h/mcp", { headers: { "X-Skillmux-Project": "caf\u00e9" } }))).toBe("café");
    // A header that leaves no label does not hide the URL's.
    const empty = new Request("http://h/mcp?project=billing-api", { headers: { "X-Skillmux-Project": "/" } });
    expect(projectFromRequest(empty)).toBe("billing-api");
    expect(projectFromRequest(new Request("http://h/mcp"))).toBeUndefined();
    expect(projectFromRequest(undefined)).toBeUndefined();
  });
});

describe("project-scoped registration", () => {
  test("a remote project registration carries the label as a header", async () => {
    let captured: string[] = [];
    await registerMcpServer("claude-code", {
      scope: "project",
      projectLabel: "api",
      remote: { url: "http://host:3000/mcp" },
      spawn: (cmd) => {
        captured = cmd;
        return { exited: Promise.resolve(0), stderr: 0 };
      },
    });
    expect(captured.slice(-2)).toEqual(["-H", "X-Skillmux-Project: api"]);
  });

  test("an existing entry is not replaced, and the error says how to replace it", async () => {
    const result = await registerMcpServer("claude-code", {
      scope: "project",
      projectLabel: "api",
      spawn: () => ({
        exited: Promise.resolve(1),
        stderr: new Response("MCP server skillmux already exists in .mcp.json").body!,
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('run "claude mcp remove -s project skillmux" and register again');
  });

  test("claude-code's project registration sets the label after the server name; a user registration does not", async () => {
    const captured: string[][] = [];
    const spawn = (cmd: string[]) => {
      captured.push(cmd);
      return { exited: Promise.resolve(0), stderr: 0 };
    };
    await registerMcpServer("claude-code", { scope: "project", cwd: "/tmp/x", projectLabel: "billing-api", spawn });
    await registerMcpServer("claude-code", { scope: "user", projectLabel: "billing-api", spawn });
    expect(captured[0]).toEqual([
      "claude", "mcp", "add", "-s", "project", "skillmux", "-e", "SKILLMUX_PROJECT=billing-api", "--", "skillmux", "serve",
    ]);
    expect(captured[1]).toEqual(["claude", "mcp", "add", "-s", "user", "skillmux", "--", "skillmux", "serve"]);
  });
});

const tmp = mkdtempSync(join(tmpdir(), "skillmux-project-connection-"));
const { configPath } = writeFixture(tmp);
const auditPath = join(tmp, "state", "audit.sqlite3");
let handle: ServerHandle;
let url: string;

beforeAll(async () => {
  handle = await startServer({ transport: "http", port: 0, configPath });
  url = `http://127.0.0.1:${handle.port}/mcp`;
});

afterAll(async () => {
  await handle?.stop();
  rmSync(tmp, { recursive: true, force: true });
});

function auditRow(table: "audit" | "fetch", requestId: string) {
  const db = new Database(auditPath, { readonly: true });
  try {
    return db.query(`SELECT project, project_source FROM ${table} WHERE request_id = ?`).get(requestId) as {
      project: string | null;
      project_source: string | null;
    };
  } finally {
    db.close();
  }
}

async function resolveOver(client: Client, args: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name: "resolve_skill", arguments: { query: "wire protocol questions", ...args } });
  expect(result.isError).toBeFalsy();
  return (result.structuredContent as { request_id: string }).request_id;
}

test("a fetch sent without a label counts its resolve's as inherited, not as its own", () => {
  const resolve = { id: 1, ts: "t", query: "q", retrieval: "lexical", candidates: [], latency_ms: 1, project: "api", project_source: "argument" } as const;
  const fetch = { id: 1, ts: "t", skill_id: "sql", request_id: null, resolve_audit_id: 1, rank_at_resolve: 1 };
  expect(usageByProject([resolve as never], [fetch])[0]!.label_sources).toEqual({ connection: 0, argument: 1, inherited: 1, unknown: 0 });
});

describe("connection labels on a running server", () => {
  test("an HTTP header labels every call and wins over the argument", async () => {
    const client = new Client({ name: "skillmux-project-test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { "X-Skillmux-Project": "Web_App" } } }),
    );
    try {
      const requestId = await resolveOver(client, { project: "something-else" });
      await client.callTool({ name: "fetch_skill", arguments: { skill_id: "wire-skill", request_id: requestId } });
      expect(auditRow("audit", requestId)).toEqual({ project: "web-app", project_source: "connection" });
      expect(auditRow("fetch", requestId)).toEqual({ project: "web-app", project_source: "connection" });
    } finally {
      await client.close();
    }
  });

  test("a project parameter on the URL labels a modern request", async () => {
    const res = await postModern(
      `${url}?project=api`,
      modernRequest(1, "tools/call", { name: "resolve_skill", arguments: { query: "wire protocol questions" } }),
    );
    expect(res.status).toBe(200);
    const requestId = ((await readMcpResponse(res)) as { result: { structuredContent: { request_id: string } } }).result
      .structuredContent.request_id;
    expect(auditRow("audit", requestId)).toEqual({ project: "api", project_source: "connection" });
  });

  test("the server's instructions ask for project only when the connection carries no label", async () => {
    const labeled = new Client({ name: "skillmux-project-test", version: "0.0.0" });
    await labeled.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { "X-Skillmux-Project": "web-app" } } }),
    );
    const plain = new Client({ name: "skillmux-project-test", version: "0.0.0" });
    await plain.connect(new StreamableHTTPClientTransport(new URL(url)));
    try {
      expect(labeled.getInstructions()).toBe(DISCOVERY_RULES);
      expect(plain.getInstructions()).toBe(DISCOVERY_PARAGRAPH);
    } finally {
      await labeled.close();
      await plain.close();
    }
  });

  test("without a connection label the argument is recorded as such", async () => {
    const client = new Client({ name: "skillmux-project-test", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    try {
      const requestId = await resolveOver(client, { project: "arg-project" });
      expect(auditRow("audit", requestId)).toEqual({ project: "arg-project", project_source: "argument" });
    } finally {
      await client.close();
    }
  });

  test("a stdio server labels every call with SKILLMUX_PROJECT", async () => {
    const client = new Client({ name: "skillmux-project-test", version: "0.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: "bun",
        args: ["run", join(import.meta.dir, "..", "src", "server.ts")],
        env: { ...(process.env as Record<string, string>), SKILLMUX_CONFIG: configPath, SKILLMUX_PROJECT: "Billing API" },
      }),
    );
    try {
      const requestId = await resolveOver(client, {});
      expect(auditRow("audit", requestId)).toEqual({ project: "billing-api", project_source: "connection" });
    } finally {
      await client.close();
    }
  });
});
