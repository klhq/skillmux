import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRuntime } from "../src/router-core";
import { startServer, type ServerHandle } from "../src/server";
import type { Config } from "../src/types";

const dirs: string[] = [];
const ADMIN_TOKEN_ENV = "SKILLMUX_SERVER_WATCHER_ADMIN_TOKEN";
let handle: ServerHandle | undefined;

import { assertRemainsFalse, waitFor } from "./test-utils";


function writeToml(path: string, content: string): void {
  const temporaryPath = `${path}.tmp`;
  writeFileSync(temporaryPath, content);
  renameSync(temporaryPath, path);
}

function configToml(root: string, kLexical: number): string {
  return `vault_path = "${join(root, "vault")}"
state_dir = "${join(root, "state")}"

[recall]
k_lexical = ${kLexical}
k_vector = 20

[output]
top_k = 10
max_top_k = 50

[inference]
mode = "local"
bundle = "gte-small-v1"
models_dir = "${join(root, "models")}"

[inference.embedding]
model = "Xenova/gte-small"
dimension = 3

[server]
auth_enabled = false
auth_token_env = "SKILLMUX_AUTH_TOKEN"
allowed_origins = []

[server.admin]
enabled = true
token_env = "SKILLMUX_SERVER_WATCHER_ADMIN_TOKEN"
`;
}

function configFor(root: string): Config {
  return {
    vault_path: join(root, "vault"),
    local_vault_paths: [],
    agents: [],
    state_dir: join(root, "state"),
    recall: { k_lexical: 20, k_vector: 20, k_rerank: 10 },
    output: { top_k: 10, max_top_k: 50 },
    inference: {
      mode: "local",
      bundle: "gte-small-v1",
      models_dir: join(root, "models"),
      embedding: { model: "Xenova/gte-small", dimension: 3 },
    },
    server: {
      auth_enabled: false,
      auth_token_env: "SKILLMUX_AUTH_TOKEN",
      allowed_origins: [],
      hostname: "127.0.0.1",
      admin: { enabled: true, token_env: ADMIN_TOKEN_ENV },
    },
  };
}

afterEach(async () => {
  await handle?.stop();
  handle = undefined;
  delete process.env[ADMIN_TOKEN_ENV];
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("server config watcher lifecycle", () => {
  test("resolved prefix defaults do not create a false desired/active revision mismatch", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-server-prefix-revision-"));
    dirs.push(root);
    mkdirSync(join(root, "vault"), { recursive: true });
    const configPath = join(root, "config.toml");
    writeToml(configPath, configToml(root, 20));
    process.env[ADMIN_TOKEN_ENV] = "test-admin-token";
    handle = await startServer({
      transport: "http",
      port: 0,
      configPath,
      clients: { embed: async (texts) => texts.map(() => Float32Array.from([1, 0, 0])) },
    });

    const response = await fetch(`http://127.0.0.1:${handle.port}/admin/v1/config`, {
      headers: { Authorization: "Bearer test-admin-token" },
    });
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.desired.inference.embedding.query_prefix).toBe("");
    expect(data.desired.inference.embedding.document_prefix).toBe("");
    expect(data.runtime.active_revision).toBe(data.runtime.desired_source_hash);
  });

  test("applies allowlisted config changes to the active runtime", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-server-config-"));
    dirs.push(root);
    mkdirSync(join(root, "vault"), { recursive: true });
    const configPath = join(root, "config.toml");
    writeToml(configPath, configToml(root, 20));

    handle = await startServer({
      transport: "http",
      port: 0,
      config: configFor(root),
      configPath,
      clients: {
        embed: async (texts) => texts.map(() => Float32Array.from([1, 0, 0])),
      },
    });

    writeToml(configPath, configToml(root, 10));
    await waitFor(
      async () => (await getRuntime()).config.recall.k_lexical === 10,
    );

    expect((await getRuntime()).config.recall.k_lexical).toBe(10);
    process.env[ADMIN_TOKEN_ENV] = "test-admin-token";
    const response = await fetch(
      `http://127.0.0.1:${handle.port}/admin/v1/config`,
      {
        headers: { Authorization: "Bearer test-admin-token" },
      },
    );
    const status = (await response.json()).runtime;
    expect(status.last_successful_reload_at).toBeString();
    expect(status.last_reload_error).toBeNull();
    expect(status.restart_required_keys).toEqual([]);
  });

  test("keeps the last-known-good runtime for restart-required and invalid changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-server-config-"));
    dirs.push(root);
    mkdirSync(join(root, "vault"), { recursive: true });
    const configPath = join(root, "config.toml");
    writeToml(configPath, configToml(root, 20));

    handle = await startServer({
      transport: "http",
      port: 0,
      config: configFor(root),
      configPath,
      clients: {
        embed: async (texts) => texts.map(() => Float32Array.from([1, 0, 0])),
      },
    });

    writeToml(
      configPath,
      configToml(root, 20).replace(
        join(root, "vault"),
        join(root, "other-vault"),
      ),
    );
    await waitFor(
      () => handle!.reloadStatus().restart_required_keys.length > 0,
    );
    expect((await getRuntime()).config.vault_path).toBe(join(root, "vault"));
    expect(handle.reloadStatus().restart_required_keys).toEqual(["vault_path"]);

    writeToml(configPath, "this is [not valid toml = {{{");
    await waitFor(() => handle!.reloadStatus().last_reload_error !== null);
    expect((await getRuntime()).config.vault_path).toBe(join(root, "vault"));
    expect(handle.reloadStatus().last_successful_reload_at).toBeNull();
  });

  test("reports the running config as effective, and the file as desired, while a change waits for a restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-server-running-config-"));
    dirs.push(root);
    mkdirSync(join(root, "vault"), { recursive: true });
    const configPath = join(root, "config.toml");
    writeToml(configPath, configToml(root, 20));
    process.env[ADMIN_TOKEN_ENV] = "test-admin-token";
    handle = await startServer({
      transport: "http",
      port: 0,
      config: configFor(root),
      configPath,
      clients: { embed: async (texts) => texts.map(() => Float32Array.from([1, 0, 0])) },
    });

    // The embedding model needs a restart, so the watcher holds back the whole change,
    // k_lexical included. None of it may show up as running.
    writeToml(configPath, configToml(root, 10).replace('model = "Xenova/gte-small"', 'model = "Xenova/other"'));
    await waitFor(() => handle!.reloadStatus().restart_required_keys.length > 0);

    const base = `http://127.0.0.1:${handle.port}`;
    const admin = await (await fetch(`${base}/admin/v1/config`, { headers: { Authorization: "Bearer test-admin-token" } })).json();
    expect(admin.desired.inference.embedding.model).toBe("Xenova/other");
    expect(admin.effective.inference.embedding.model).toBe("Xenova/gte-small");
    expect(admin.desired.recall.k_lexical).toBe(10);
    expect(admin.effective.recall.k_lexical).toBe(20);
    expect(admin.status.retrieval_settings["inference.embedding.model"]).toBe("Xenova/gte-small");
    expect(admin.status.active_revision).toBe(admin.active_revision);
    expect(admin.runtime.desired_source_hash).not.toBe(admin.runtime.active_revision);

    const status = await (await fetch(`${base}/status`)).json();
    expect(status.retrieval_settings).toMatchObject({
      "recall.k_lexical": 20,
      "inference.embedding.model": "Xenova/gte-small",
    });
  });

  test("still reports the running config when the config file cannot be read", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-server-broken-file-"));
    dirs.push(root);
    mkdirSync(join(root, "vault"), { recursive: true });
    const configPath = join(root, "config.toml");
    writeToml(configPath, configToml(root, 20));
    process.env[ADMIN_TOKEN_ENV] = "test-admin-token";
    handle = await startServer({
      transport: "http",
      port: 0,
      config: configFor(root),
      configPath,
      clients: { embed: async (texts) => texts.map(() => Float32Array.from([1, 0, 0])) },
    });

    writeToml(configPath, "this is [not valid toml = {{{");
    await waitFor(() => handle!.reloadStatus().last_reload_error !== null);

    const response = await fetch(`http://127.0.0.1:${handle.port}/admin/v1/config`, {
      headers: { Authorization: "Bearer test-admin-token" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toBeNull();
    const data = await response.json();
    expect(data.desired).toBeNull();
    expect(data.desired_error).toBeString();
    expect(data.effective.recall.k_lexical).toBe(20);
    expect(data.status.retrieval_settings["recall.k_lexical"]).toBe(20);
  });

  test("a PATCH edits the config file the server watches, not SKILLMUX_CONFIG", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-server-patch-path-"));
    dirs.push(root);
    mkdirSync(join(root, "vault"), { recursive: true });
    const configPath = join(root, "config.toml");
    const decoyPath = join(root, "decoy.toml");
    writeToml(configPath, configToml(root, 20));
    writeToml(decoyPath, configToml(root, 20));
    const previous = process.env.SKILLMUX_CONFIG;
    process.env.SKILLMUX_CONFIG = decoyPath;
    process.env[ADMIN_TOKEN_ENV] = "test-admin-token";
    try {
      handle = await startServer({
        transport: "http",
        port: 0,
        config: configFor(root),
        configPath,
        clients: { embed: async (texts) => texts.map(() => Float32Array.from([1, 0, 0])) },
      });
      const base = `http://127.0.0.1:${handle.port}/admin/v1/config`;
      const auth = { Authorization: "Bearer test-admin-token" };
      const etag = (await fetch(base, { headers: auth })).headers.get("ETag")!;
      const patch = await fetch(base, {
        method: "PATCH",
        headers: { ...auth, "Content-Type": "application/json", "If-Match": etag },
        body: JSON.stringify({ changes: { "recall.k_lexical": 33 } }),
      });
      expect(patch.status).toBe(200);
      expect(await Bun.file(configPath).text()).toContain("k_lexical = 33");
      expect(await Bun.file(decoyPath).text()).not.toContain("k_lexical = 33");
    } finally {
      if (previous === undefined) delete process.env.SKILLMUX_CONFIG;
      else process.env.SKILLMUX_CONFIG = previous;
    }
  });

  test("stops the watcher during server shutdown", async () => {
    const root = mkdtempSync(join(tmpdir(), "skillmux-server-config-"));
    dirs.push(root);
    mkdirSync(join(root, "vault"), { recursive: true });
    const configPath = join(root, "config.toml");
    writeToml(configPath, configToml(root, 20));

    handle = await startServer({
      transport: "http",
      port: 0,
      config: configFor(root),
      configPath,
      clients: {
        embed: async (texts) => texts.map(() => Float32Array.from([1, 0, 0])),
      },
    });

    await handle.stop();
    const statusAfterStop = handle.reloadStatus();
    writeToml(configPath, configToml(root, 10));
    await assertRemainsFalse(
      () =>
        JSON.stringify(handle!.reloadStatus()) !==
        JSON.stringify(statusAfterStop),
      400,
    );

    expect(handle.reloadStatus()).toEqual(statusAfterStop);
  });
});
