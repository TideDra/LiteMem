import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  EMPTY_CONFIG_ETAG,
  MemoryStore,
  resolveConfig,
  startHttpServer,
  writeConfigFile,
} from "../src/index.ts";

const run = promisify(execFile);
const CLI_BIN = path.join(import.meta.dirname, "../bin/litemem.mjs");

interface MockEmbeddingServer {
  url: string;
  requests: Array<{ auth: string | undefined; model: string; input: string[] }>;
  setFail(fail: boolean, statusCode?: number, body?: string): void;
  setDims(dims: number): void;
  close(): Promise<void>;
}

async function startMockEmbeddingServer(t: TestContext): Promise<MockEmbeddingServer> {
  const requests: MockEmbeddingServer["requests"] = [];
  let shouldFail = false;
  let failStatus = 500;
  let failBody = "upstream boom";
  let dims = 4;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const parsed = raw ? (JSON.parse(raw) as { model?: string; input?: string | string[] }) : {};
    const input = Array.isArray(parsed.input)
      ? parsed.input
      : typeof parsed.input === "string"
        ? [parsed.input]
        : [];
    requests.push({
      auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      model: String(parsed.model ?? ""),
      input,
    });

    if (shouldFail) {
      res.writeHead(failStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: failBody } }));
      return;
    }

    const data = input.map((_, idx) => ({
      index: idx,
      embedding: Array.from({ length: dims }, (__, d) => (d === 0 ? 1 : 0)),
    }));
    const payload = JSON.stringify({ data, model: parsed.model ?? "mock" });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(payload);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  t.after(() => close());

  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    setFail(fail, statusCode = 500, body = "upstream boom") {
      shouldFail = fail;
      failStatus = statusCode;
      failBody = body;
    },
    setDims(d) {
      dims = d;
    },
    close,
  };
}

function makeTempDir(t: TestContext, prefix = "litemem-api-cli-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("MemoryStore.reloadMutableConfig & embeddingStatus", () => {
  it("hot-reloads mutable settings, rebuilds OpenAIEmbeddingClient, preserves immutable bindings, and updates D2D & embeddingStatus", async (t) => {
    const mockEmb = await startMockEmbeddingServer(t);
    const dir = makeTempDir(t);
    const cfgPath = path.join(dir, "config.toml");

    writeConfigFile(
      {
        embedding: {
          enabled: true,
          base_url: mockEmb.url,
          model: "model-alpha",
          api_key: "sk-initialkey123456",
        },
        d2d_calibration: { mode: "auto" },
      },
      { configPath: cfgPath },
    );

    const store = new MemoryStore({
      config: { dbPath: ":memory:", host: "127.0.0.1", port: 1940 },
      configPath: cfgPath,
    });
    t.after(() => store.close());

    assert.equal(store.health().embedding_model, "model-alpha");
    assert.equal(store.embeddingStatus().reindex_recommended, false);

    // Create one active memory embedded with model-alpha.
    const created = await store.create({
      kind: "fact",
      title: "Alpha fact",
      content: "Embedded with model-alpha",
    });
    assert.equal(created.status, "created");
    assert.equal(mockEmb.requests.at(-1)?.auth, "Bearer sk-initialkey123456");
    assert.equal(store.embeddingStatus().reindex_recommended, false);
    assert.deepEqual(store.embeddingStatus().active_embedding_models, { "model-alpha": 1 });

    // Reload with changed model, api key, immutable dbPath/host/port, and D2D overrides.
    const nextCfg = resolveConfig(
      {},
      {},
      {
        fileConfig: {
          server: { host: "0.0.0.0", port: 9999, max_body_bytes: 8192 },
          storage: { db_path: "/should/not/change.db", skill_assets_dir: path.join(dir, "skills") },
          embedding: {
            enabled: true,
            base_url: mockEmb.url,
            model: "model-beta",
            api_key: "sk-rotatedkey999999",
          },
          conflict_guard: { cosine_threshold: 0.91 },
          d2d_calibration: { mode: "off" },
        },
      },
    );
    store.reloadMutableConfig(nextCfg);

    // Immutable fields preserved:
    assert.equal(store.config.dbPath, ":memory:");
    assert.equal(store.config.host, "127.0.0.1");
    assert.equal(store.config.port, 1940);

    // Mutable fields hot-reloaded:
    assert.equal(store.config.maxBodyBytes, 8192);
    assert.equal(store.config.skillAssetsDir, path.join(dir, "skills"));
    assert.equal(store.health().embedding_model, "model-beta");
    assert.equal(store.config.explicitOverrides.conflictGuardCosine, true);
    assert.equal(store.stats().d2d_calibration?.mode, "off");
    assert.equal(store.stats().d2d_calibration?.effective_thresholds.conflict_guard, 0.91);

    // embeddingStatus now recommends reindex because active memory uses model-alpha while configured is model-beta.
    const embStatus = store.embeddingStatus();
    assert.equal(embStatus.configured_model, "model-beta");
    assert.equal(embStatus.active_memories, 1);
    assert.equal(embStatus.reindex_recommended, true);

    // Rebuilt OpenAIEmbeddingClient sends rotated key & new model on reindex!
    const reindexRes = await store.reindex({ force: true });
    assert.equal(reindexRes.embeddings_updated, 1);
    assert.equal(mockEmb.requests.at(-1)?.model, "model-beta");
    assert.equal(mockEmb.requests.at(-1)?.auth, "Bearer sk-rotatedkey999999");
    assert.equal(store.embeddingStatus().reindex_recommended, false);

    // Disabling embedding sets reindex_recommended to false.
    const disabledCfg = resolveConfig({}, {}, { fileConfig: { embedding: { enabled: false } } });
    store.reloadMutableConfig(disabledCfg);
    assert.equal(store.health().embedding_enabled, false);
    assert.equal(store.embeddingStatus().reindex_recommended, false);
  });
});

describe("Core HTTP /v1/config, /v1/config/test-embedding, and /v1/reindex", () => {
  it("supports GET/PATCH /v1/config with etag lock, secret masking, hot reload, restart hints, and dynamic max_body_bytes", async (t) => {
    const mockEmb = await startMockEmbeddingServer(t);
    const dir = makeTempDir(t);
    const cfgPath = path.join(dir, "config.toml");

    writeConfigFile(
      {
        embedding: {
          enabled: true,
          base_url: mockEmb.url,
          model: "embed-v1",
          api_key: "sk-savedkey123456abcd",
        },
      },
      { configPath: cfgPath },
    );

    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      configPath: cfgPath,
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0, configPath: cfgPath });
    t.after(async () => {
      await server.close();
      store.close();
    });

    await store.create({ kind: "fact", title: "Stored", content: "Vector with embed-v1" });

    // 1. GET /v1/config returns masked config, etag, sources, and embedding_status.
    const getRes = await fetch(`${server.url}/v1/config`);
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as Record<string, any>;
    assert.equal(getBody.ok, true);
    assert.equal(getBody.config_path, cfgPath);
    assert.equal(getBody.exists, true);
    assert.ok(String(getBody.etag).startsWith("sha256:"));
    assert.ok(!JSON.stringify(getBody).includes("sk-savedkey123456abcd"));
    assert.equal(getBody.file.embedding.api_key_configured, true);
    assert.equal(getBody.file.embedding.api_key_masked, "sk-****abcd");
    assert.equal(getBody.effective.core.embedding.api_key_masked, "sk-****abcd");
    assert.equal(getBody.embedding_status.configured_model, "embed-v1");
    assert.equal(getBody.embedding_status.reindex_recommended, false);

    // 2. PATCH /v1/config with stale etag returns 409 CONFIG_CONFLICT.
    const conflictRes = await fetch(`${server.url}/v1/config`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_etag: EMPTY_CONFIG_ETAG,
        patch: { reminder: { enabled: false } },
      }),
    });
    assert.equal(conflictRes.status, 409);
    const conflictBody = (await conflictRes.json()) as Record<string, any>;
    assert.equal(conflictBody.error, "CONFIG_CONFLICT");
    assert.equal(conflictBody.actual_etag, getBody.etag);

    // 3. PATCH /v1/config with invalid field returns 400 CONFIG_INVALID.
    const invalidRes = await fetch(`${server.url}/v1/config`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_etag: getBody.etag,
        patch: { embedding: { unknown_field: 123 } },
      }),
    });
    assert.equal(invalidRes.status, 400);
    const invalidBody = (await invalidRes.json()) as Record<string, any>;
    assert.equal(invalidBody.error, "CONFIG_INVALID");
    assert.ok(Array.isArray(invalidBody.issues) && invalidBody.issues.length > 0);

    // 4. Valid PATCH hot-reloads embedding.model + max_body_bytes, preserves saved api_key, flags restart & reindex.
    const patchRes = await fetch(`${server.url}/v1/config`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_etag: getBody.etag,
        patch: {
          server: { port: 2940, max_body_bytes: 2048 },
          embedding: { model: "embed-v2" },
          reminder: { enabled: false },
          adapters: { codex: { consolidator: { enabled: false } } },
        },
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchBody = (await patchRes.json()) as Record<string, any>;
    assert.equal(patchBody.ok, true);
    assert.notEqual(patchBody.etag, getBody.etag);
    assert.ok(!JSON.stringify(patchBody).includes("sk-savedkey123456abcd"));
    assert.equal(patchBody.file.embedding.api_key_configured, true);
    assert.equal(patchBody.effective.core.embedding.model, "embed-v2");
    assert.equal(patchBody.effective.adapters.dsh.reminder.enabled, false);
    assert.equal(patchBody.effective.adapters.codex.consolidator.enabled, false);
    assert.ok(patchBody.applied_immediately.includes("embedding.model"));
    assert.ok(patchBody.applied_immediately.includes("server.max_body_bytes"));
    assert.deepEqual(patchBody.restart_required, ["core", "dsh", "codex"]);
    assert.equal(patchBody.reindex_required, true);

    // Verify live Core health reflects hot-reloaded model immediately.
    const healthRes = await fetch(`${server.url}/v1/health`);
    const health = (await healthRes.json()) as Record<string, any>;
    assert.equal(health.embedding_model, "embed-v2");

    // Verify hot-reloaded server.max_body_bytes (2048) takes effect immediately.
    const oversizedRes = await fetch(`${server.url}/v1/search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "x".repeat(3000) }),
    });
    assert.equal(oversizedRes.status, 413);

    // 5. POST /v1/reindex rebuilds vectors for embed-v2 and clears reindex_recommended.
    const reindexRes = await fetch(`${server.url}/v1/reindex`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(reindexRes.status, 200);
    const reindexBody = (await reindexRes.json()) as Record<string, any>;
    assert.equal(reindexBody.ok, true);
    assert.equal(reindexBody.embeddings_updated, 1);
    assert.equal(reindexBody.embedding_status.reindex_recommended, false);
    assert.equal(mockEmb.requests.at(-1)?.auth, "Bearer sk-savedkey123456abcd");
  });

  it("tests candidate embeddings safely via POST /v1/config/test-embedding without leaking secrets", async (t) => {
    const mockEmb = await startMockEmbeddingServer(t);
    mockEmb.setDims(6);
    const dir = makeTempDir(t);
    const cfgPath = path.join(dir, "config.toml");

    writeConfigFile(
      {
        embedding: {
          enabled: true,
          base_url: mockEmb.url,
          model: "saved-model",
          api_key: "sk-persistedsecret4321",
        },
      },
      { configPath: cfgPath },
    );

    const store = new MemoryStore({ config: { dbPath: ":memory:" }, configPath: cfgPath });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0, configPath: cfgPath });
    t.after(async () => {
      await server.close();
      store.close();
    });

    // Reject non-http(s) URL.
    const badUrl = await fetch(`${server.url}/v1/config/test-embedding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ base_url: "file:///etc/passwd", model: "m" }),
    });
    assert.equal(badUrl.status, 400);

    // Disabled returns status: "disabled" without hitting network.
    const beforeCount = mockEmb.requests.length;
    const disabledRes = await fetch(`${server.url}/v1/config/test-embedding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false, model: "m" }),
    });
    assert.equal(disabledRes.status, 200);
    assert.equal(((await disabledRes.json()) as any).status, "disabled");
    assert.equal(mockEmb.requests.length, beforeCount);

    // use_saved_key: true uses store's resolved apiKey without echoing it.
    const savedKeyRes = await fetch(`${server.url}/v1/config/test-embedding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        base_url: mockEmb.url,
        model: "candidate-model",
        use_saved_key: true,
        query_instruction: "Search docs",
      }),
    });
    assert.equal(savedKeyRes.status, 200);
    const savedKeyBody = (await savedKeyRes.json()) as Record<string, any>;
    assert.equal(savedKeyBody.ok, true);
    assert.equal(savedKeyBody.status, "ready");
    assert.equal(savedKeyBody.model, "candidate-model");
    assert.equal(savedKeyBody.dims, 6);
    assert.equal(mockEmb.requests.at(-1)?.auth, "Bearer sk-persistedsecret4321");
    assert.deepEqual(mockEmb.requests.at(-1)?.input, [
      "Instruct: Search docs\nQuery: LiteMem embedding test",
    ]);
    assert.ok(!JSON.stringify(savedKeyBody).includes("sk-persistedsecret4321"));

    // Failure redacts any accidental secret echoed by upstream error.
    mockEmb.setFail(true, 401, "Invalid key sk-candidatekey7777");
    const failRes = await fetch(`${server.url}/v1/config/test-embedding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        base_url: mockEmb.url,
        model: "candidate-model",
        api_key: "sk-candidatekey7777",
      }),
    });
    assert.equal(failRes.status, 200);
    const failBody = (await failRes.json()) as Record<string, any>;
    assert.equal(failBody.ok, false);
    assert.equal(failBody.status, "failed");
    assert.ok(!JSON.stringify(failBody).includes("sk-candidatekey7777"));
    assert.ok(String(failBody.error).includes("[REDACTED]"));
  });

  it("enforces single-flight concurrency lock on POST /v1/reindex (409 REINDEX_IN_PROGRESS)", async (t) => {
    const releaseFirst = Promise.withResolvers<void>();
    const enteredFirst = Promise.withResolvers<void>();
    let embedCalls = 0;

    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      embeddingProvider: {
        enabled: true,
        model: "slow-model",
        async embed(texts) {
          embedCalls += 1;
          if (embedCalls === 2) {
            // Second embed call is inside reindex().
            enteredFirst.resolve();
            await releaseFirst.promise;
          }
          return texts.map(() => new Float32Array([1, 0]));
        },
      },
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    t.after(async () => {
      releaseFirst.resolve();
      await server.close();
      store.close();
    });

    await store.create({ kind: "fact", title: "Slow item", content: "Will block reindex" });

    // Start first reindex (holds single-flight lock).
    const firstPromise = fetch(`${server.url}/v1/reindex`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ force: true }),
    });
    await enteredFirst.promise;

    // Concurrent second reindex must immediately get 409 REINDEX_IN_PROGRESS.
    const secondRes = await fetch(`${server.url}/v1/reindex`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(secondRes.status, 409);
    const secondBody = (await secondRes.json()) as Record<string, any>;
    assert.equal(secondBody.error, "REINDEX_IN_PROGRESS");

    // Release first reindex and verify it completes, then a third reindex succeeds.
    releaseFirst.resolve();
    const firstRes = await firstPromise;
    assert.equal(firstRes.status, 200);

    const thirdRes = await fetch(`${server.url}/v1/reindex`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fts_only: true }),
    });
    assert.equal(thirdRes.status, 200);
  });
});

describe("CLI litemem config subcommands & setup integration", () => {
  it("supports path, init (--non-interactive), set, get, show, unset, validate, and edit", async (t) => {
    const mockEmb = await startMockEmbeddingServer(t);
    const dir = makeTempDir(t);
    const cfgPath = path.join(dir, "config.toml");
    const baseEnv = { ...process.env, LITEMEM_CONFIG_PATH: cfgPath };

    const cli = async (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
      const env: NodeJS.ProcessEnv = { ...baseEnv, ...extraEnv };
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
      }
      return await run(process.execPath, [CLI_BIN, ...args], { env });
    };

    // 1. config path
    const pathOut = await cli(["config", "path"]);
    assert.equal(pathOut.stdout.trim(), cfgPath);

    // 2. config validate before file exists
    const valMissing = await cli(["config", "validate", "--json"]);
    const valMissingJson = JSON.parse(valMissing.stdout);
    assert.equal(valMissingJson.valid, true);
    assert.equal(valMissingJson.exists, false);

    // 3. config init --non-interactive --preset ollama --embedding-url <mockEmb>
    const initOut = await cli([
      "config",
      "init",
      "--non-interactive",
      "--preset",
      "ollama",
      "--embedding-url",
      mockEmb.url,
      "--embedding-model",
      "qwen3-embedding:0.6b",
      "--json",
    ]);
    const initJson = JSON.parse(initOut.stdout);
    assert.equal(initJson.ok, true);
    assert.equal(initJson.config_path, cfgPath);
    assert.equal(initJson.embedding_test.status, "ready");
    assert.equal(initJson.embedding_test.dims, 4);
    assert.equal(initJson.file.schema_version, 1);
    assert.equal(initJson.file.embedding.model, "qwen3-embedding:0.6b");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
    }

    // 4. config set (secret is masked in output, adapter override works, invalid value fails)
    const setKeyOut = await cli([
      "config",
      "set",
      "embedding.api_key",
      "sk-clitestkey12345678",
      "--json",
    ]);
    assert.ok(!setKeyOut.stdout.includes("sk-clitestkey12345678"));
    assert.equal(JSON.parse(setKeyOut.stdout).value, "sk-****5678");

    const setCodexOut = await cli([
      "config",
      "set",
      "adapters.codex.consolidator.enabled",
      "false",
      "--json",
    ]);
    const setCodexJson = JSON.parse(setCodexOut.stdout);
    assert.equal(setCodexJson.value, false);
    assert.deepEqual(setCodexJson.restart_required, ["codex"]);

    await assert.rejects(cli(["config", "set", "server.port", "-1"]));

    // 5. config get (respects env override & masks api_key)
    const getModelEnv = await cli(["config", "get", "embedding.model", "--json"], {
      LITEMEM_EMBEDDING_MODEL: "override-from-env",
    });
    const getModelJson = JSON.parse(getModelEnv.stdout);
    assert.equal(getModelJson.value, "override-from-env");
    assert.equal(getModelJson.source, "env");
    assert.equal(getModelJson.envVar, "LITEMEM_EMBEDDING_MODEL");

    const getKeyOut = await cli(["config", "get", "embedding.api_key", "--json"], {
      LITEMEM_EMBEDDING_API_KEY: undefined,
    });
    assert.ok(!getKeyOut.stdout.includes("sk-clitestkey12345678"));
    const getKeyJson = JSON.parse(getKeyOut.stdout);
    assert.equal(getKeyJson.value, "sk-****5678");
    assert.equal(getKeyJson.configured, true);
    assert.equal(getKeyJson.source, "file");

    const getCodexOut = await cli([
      "config",
      "get",
      "adapters.codex.consolidator.enabled",
      "--json",
    ]);
    const getCodexJson = JSON.parse(getCodexOut.stdout);
    assert.equal(getCodexJson.value, false);
    assert.equal(getCodexJson.source, "file:adapter");

    // 6. config show (--file & --effective never expose plaintext api_key)
    const showFileOut = await cli(["config", "show", "--file", "--json"]);
    assert.ok(!showFileOut.stdout.includes("sk-clitestkey12345678"));
    const showFileJson = JSON.parse(showFileOut.stdout);
    assert.equal(showFileJson.file.embedding.api_key_masked, "sk-****5678");

    const showEffOut = await cli(["config", "show", "--effective", "--json"]);
    assert.ok(!showEffOut.stdout.includes("sk-clitestkey12345678"));
    const showEffJson = JSON.parse(showEffOut.stdout);
    assert.equal(showEffJson.effective.adapters.codex.consolidator.enabled, false);

    // 7. config unset removes override & prunes empty table
    const unsetOut = await cli([
      "config",
      "unset",
      "adapters.codex.consolidator.enabled",
      "--json",
    ]);
    assert.equal(JSON.parse(unsetOut.stdout).changed, true);
    assert.ok(!fs.readFileSync(cfgPath, "utf8").includes("[adapters.codex"));

    // 8. config validate catches invalid file
    const badPath = path.join(dir, "bad.toml");
    fs.writeFileSync(badPath, "[server]\nport = 99999\n", "utf8");
    await assert.rejects(
      cli(["config", "validate", "--json"], { LITEMEM_CONFIG_PATH: badPath }),
      (err: any) => {
        const parsed = JSON.parse(err.stdout);
        return parsed.valid === false && parsed.issues.some((i: any) => i.path === "server.port");
      },
    );

    // 9. config edit runs $EDITOR and validates on exit
    if (process.platform !== "win32") {
      const okEditor = path.join(dir, "ok-editor.sh");
      fs.writeFileSync(okEditor, '#!/bin/sh\necho "[reminder]\nenabled = false" > "$1"\n', {
        mode: 0o700,
      });
      const editOk = await cli(["config", "edit"], {
        VISUAL: okEditor,
        EDITOR: undefined,
      });
      assert.match(editOk.stdout, /Configuration valid/);

      const badEditor = path.join(dir, "bad-editor.sh");
      fs.writeFileSync(badEditor, '#!/bin/sh\necho "[server]\nunknown_bad_key = 1" > "$1"\n', {
        mode: 0o700,
      });
      await assert.rejects(
        cli(["config", "edit"], { VISUAL: badEditor, EDITOR: undefined }),
        /unknown_bad_key/,
      );
    }
  });

  it("reads server.url from config.toml during litemem setup when LITEMEM_URL is unset", async (t) => {
    const dir = makeTempDir(t, "litemem-setup-cfg-");
    const profile = path.join(dir, "profiles/web");
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(
      path.join(profile, "package.json"),
      JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: [] } } }),
    );

    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      embeddingProvider: {
        enabled: true,
        model: "cfg-setup-model",
        async embed(texts) {
          return texts.map(() => new Float32Array([1, 0, 0]));
        },
      },
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    t.after(async () => {
      await server.close();
      store.close();
    });

    const cfgPath = path.join(dir, "config.toml");
    writeConfigFile({ server: { url: server.url } }, { configPath: cfgPath });

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: dir,
      DSH_HOME: dir,
      LITEMEM_CONFIG_PATH: cfgPath,
    };
    delete env["LITEMEM_URL"];

    const { stdout } = await run(process.execPath, [CLI_BIN, "setup", "--json"], {
      cwd: dir,
      env,
    });
    const parsed = JSON.parse(stdout);
    assert.deepEqual(parsed.service, { status: "ready", model: "cfg-setup-model", dims: 3 });
  });

  it("A1 regression: HTTP /v1/config and CLI config validate/show never leak adjacent api_key on TOML parse error", async (t) => {
    const dir = makeTempDir(t, "litemem-a1-redact-");
    const cfgPath = path.join(dir, "config.toml");
    const secret = "sk-super-secret-leak-test";
    fs.writeFileSync(
      cfgPath,
      `[embedding]\napi_key = "${secret}"\n[broken\n`,
      { mode: 0o600, encoding: "utf8" },
    );

    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      embeddingProvider: {
        enabled: true,
        model: "m",
        async embed(texts) {
          return texts.map(() => new Float32Array([1, 0]));
        },
      },
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0, configPath: cfgPath });
    t.after(async () => {
      await server.close();
      store.close();
    });

    // HTTP GET /v1/config must return 400 CONFIG_PARSE_ERROR without secret or raw lines.
    const getRes = await fetch(`${server.url}/v1/config`);
    assert.equal(getRes.status, 400);
    const getRaw = await getRes.text();
    assert.ok(!getRaw.includes(secret), `GET /v1/config leaked secret: ${getRaw}`);
    assert.ok(!getRaw.includes("api_key"), `GET /v1/config leaked source line: ${getRaw}`);
    const getJson = JSON.parse(getRaw) as { error: string; line?: number; column?: number };
    assert.equal(getJson.error, "CONFIG_PARSE_ERROR");
    assert.equal(getJson.line, 3);

    // HTTP PATCH /v1/config must return 400 CONFIG_PARSE_ERROR without secret or raw lines.
    const patchRes = await fetch(`${server.url}/v1/config`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ patch: { reminder: { enabled: false } } }),
    });
    assert.equal(patchRes.status, 400);
    const patchRaw = await patchRes.text();
    assert.ok(!patchRaw.includes(secret), `PATCH /v1/config leaked secret: ${patchRaw}`);
    assert.ok(!patchRaw.includes("api_key"), `PATCH /v1/config leaked source line: ${patchRaw}`);
    assert.equal((JSON.parse(patchRaw) as { error: string }).error, "CONFIG_PARSE_ERROR");

    // CLI validate / validate --json / show / show --json must never leak secret.
    const env = { ...process.env, LITEMEM_CONFIG_PATH: cfgPath };
    for (const args of [
      ["config", "validate"],
      ["config", "validate", "--json"],
      ["config", "show"],
      ["config", "show", "--json"],
    ]) {
      await assert.rejects(
        run(process.execPath, [CLI_BIN, ...args], { env }),
        (err: any) => {
          const combined = `${String(err?.stdout ?? "")}\n${String(err?.stderr ?? "")}\n${String(err?.message ?? "")}`;
          assert.ok(!combined.includes(secret), `CLI ${args.join(" ")} leaked secret: ${combined}`);
          assert.ok(!combined.includes("api_key"), `CLI ${args.join(" ")} leaked source line: ${combined}`);
          assert.match(combined, /Invalid TOML syntax at line 3/);
          return true;
        },
      );
    }
  });

  it("A1 regression: PATCH /v1/config with explicit empty api_key/api_key_env persists blanks and blocks OPENAI_API_KEY fallback", async (t) => {
    const dir = makeTempDir(t, "litemem-a1-empty-key-");
    const cfgPath = path.join(dir, "config.toml");
    writeConfigFile({ embedding: { api_key: "sk-initial12345678" } }, { configPath: cfgPath });

    const prevOpenAI = process.env["OPENAI_API_KEY"];
    const prevEmbKey = process.env["LITEMEM_EMBEDDING_API_KEY"];
    process.env["OPENAI_API_KEY"] = "sk-openai-env-do-not-fallback";
    delete process.env["LITEMEM_EMBEDDING_API_KEY"];
    t.after(() => {
      if (prevOpenAI === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prevOpenAI;
      if (prevEmbKey === undefined) delete process.env["LITEMEM_EMBEDDING_API_KEY"];
      else process.env["LITEMEM_EMBEDDING_API_KEY"] = prevEmbKey;
    });

    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      configPath: cfgPath,
      embeddingProvider: {
        enabled: true,
        model: "m",
        async embed(texts) {
          return texts.map(() => new Float32Array([1, 0]));
        },
      },
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0, configPath: cfgPath });
    t.after(async () => {
      await server.close();
      store.close();
    });

    const patchRes = await fetch(`${server.url}/v1/config`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        patch: { embedding: { api_key: "", api_key_env: "" } },
      }),
    });
    assert.equal(patchRes.status, 200);
    const body = (await patchRes.json()) as Record<string, any>;
    assert.equal(body.file.embedding.api_key_configured, false);
    assert.equal(body.file.embedding.api_key_env, "");
    assert.equal(body.effective.core.embedding.api_key_configured, false);
    assert.equal(body.effective.core.embedding.api_key_masked, "");
    assert.equal(body.effective.core.embedding.api_key_source.source, "file");
    assert.equal(store.config.embedding.apiKey, "");
  });

  it("A2 support: POST /v1/config/test-embedding with use_saved_key=true and api_key_env='' skips stale file api_key_env while honoring CLI > LITEMEM_EMBEDDING_API_KEY > saved api_key > ''", async (t) => {
    const mockEmb = await startMockEmbeddingServer(t);
    const dir = makeTempDir(t, "litemem-a2-test-emb-");
    const cfgPath = path.join(dir, "config.toml");

    writeConfigFile(
      {
        embedding: {
          enabled: true,
          base_url: mockEmb.url,
          model: "probe-model",
          api_key: "sk-saved-direct-1234",
          api_key_env: "LITEMEM_TEST_OLD_ENV_KEY",
        },
      },
      { configPath: cfgPath },
    );

    const prevOldEnv = process.env["LITEMEM_TEST_OLD_ENV_KEY"];
    const prevPrimaryEnv = process.env["LITEMEM_EMBEDDING_API_KEY"];
    const prevOpenAI = process.env["OPENAI_API_KEY"];
    process.env["LITEMEM_TEST_OLD_ENV_KEY"] = "sk-old-env-9999";
    process.env["OPENAI_API_KEY"] = "sk-openai-no-fallback";
    delete process.env["LITEMEM_EMBEDDING_API_KEY"];
    t.after(() => {
      if (prevOldEnv === undefined) delete process.env["LITEMEM_TEST_OLD_ENV_KEY"];
      else process.env["LITEMEM_TEST_OLD_ENV_KEY"] = prevOldEnv;
      if (prevPrimaryEnv === undefined) delete process.env["LITEMEM_EMBEDDING_API_KEY"];
      else process.env["LITEMEM_EMBEDDING_API_KEY"] = prevPrimaryEnv;
      if (prevOpenAI === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prevOpenAI;
    });

    const store = new MemoryStore({ config: { dbPath: ":memory:" }, configPath: cfgPath });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0, configPath: cfgPath });
    t.after(async () => {
      await server.close();
      store.close();
    });

    // 1. use_saved_key=true alone uses current resolved key (LITEMEM_TEST_OLD_ENV_KEY).
    const r1 = await fetch(`${server.url}/v1/config/test-embedding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ base_url: mockEmb.url, model: "probe-model", use_saved_key: true }),
    });
    assert.equal(r1.status, 200);
    assert.equal(((await r1.json()) as any).status, "ready");
    assert.equal(mockEmb.requests.at(-1)?.auth, "Bearer sk-old-env-9999");

    // 2. use_saved_key=true + api_key_env="" skips stale file.embedding.api_key_env and uses saved direct api_key.
    const r2 = await fetch(`${server.url}/v1/config/test-embedding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        base_url: mockEmb.url,
        model: "probe-model",
        use_saved_key: true,
        api_key_env: "",
      }),
    });
    assert.equal(r2.status, 200);
    assert.equal(((await r2.json()) as any).status, "ready");
    assert.equal(mockEmb.requests.at(-1)?.auth, "Bearer sk-saved-direct-1234");

    // 3. LITEMEM_EMBEDDING_API_KEY still takes precedence over saved direct api_key.
    process.env["LITEMEM_EMBEDDING_API_KEY"] = "sk-primary-env-7777";
    const r3 = await fetch(`${server.url}/v1/config/test-embedding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        base_url: mockEmb.url,
        model: "probe-model",
        use_saved_key: true,
        api_key_env: "",
      }),
    });
    assert.equal(r3.status, 200);
    assert.equal(mockEmb.requests.at(-1)?.auth, "Bearer sk-primary-env-7777");
    delete process.env["LITEMEM_EMBEDDING_API_KEY"];

    // 4. Without saved direct api_key, use_saved_key=true + api_key_env="" resolves to "" (never leaks OPENAI_API_KEY).
    writeConfigFile(
      {
        embedding: {
          enabled: true,
          base_url: mockEmb.url,
          model: "probe-model",
          api_key_env: "LITEMEM_TEST_OLD_ENV_KEY",
        },
      },
      { configPath: cfgPath },
    );
    const r4 = await fetch(`${server.url}/v1/config/test-embedding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        base_url: mockEmb.url,
        model: "probe-model",
        use_saved_key: true,
        api_key_env: "",
      }),
    });
    assert.equal(r4.status, 200);
    assert.equal(mockEmb.requests.at(-1)?.auth, undefined);

    // 5. CLI --embedding-key override still beats everything (including LITEMEM_EMBEDDING_API_KEY).
    process.env["LITEMEM_EMBEDDING_API_KEY"] = "sk-primary-env-7777";
    const cliStore = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { apiKey: "sk-cli-override-8888" } },
      configPath: cfgPath,
    });
    const cliServer = await startHttpServer(cliStore, {
      host: "127.0.0.1",
      port: 0,
      configPath: cfgPath,
    });
    t.after(async () => {
      await cliServer.close();
      cliStore.close();
    });
    const r5 = await fetch(`${cliServer.url}/v1/config/test-embedding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        base_url: mockEmb.url,
        model: "probe-model",
        use_saved_key: true,
        api_key_env: "",
      }),
    });
    assert.equal(r5.status, 200);
    assert.equal(mockEmb.requests.at(-1)?.auth, "Bearer sk-cli-override-8888");
  });
});
