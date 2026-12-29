import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { inspect, promisify } from "node:util";
import { pathToFileURL } from "node:url";
import {
  buildEffectiveConfigSnapshot,
  computeChangeEffects,
  computeConfigEtag,
  ConfigConflictError,
  ConfigParseError,
  ConfigValidationError,
  deriveServerUrl,
  EMPTY_CONFIG_ETAG,
  expandHomePath,
  getConfigValueByPath,
  loadConfigFile,
  maskConfigFile,
  maskSecret,
  mergeConfigPatch,
  parseConfigToml,
  parseConfigValueForPath,
  patchConfigFile,
  resolveClientServerUrl,
  resolveConfig,
  resolveConfigPath,
  resolveConfigWithSources,
  resolveEffectiveAdapterConfig,
  resolveEmbeddingApiKey,
  serializeConfigFile,
  setConfigValueByPath,
  unsetConfigValueByPath,
  validateConfigFileObject,
  writeConfigFile,
} from "../src/index.ts";
import { runtimeFiles } from "../src/setup.ts";

function makeTempConfigPath(t: TestContext, filename = "config.toml"): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-cfg-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, filename) };
}

describe("config-file path resolution & test isolation", () => {
  it("resolves config path with explicit > LITEMEM_CONFIG_PATH > default and expands ~/", () => {
    const home = os.homedir();
    assert.equal(expandHomePath("~/foo/bar", home), path.join(home, "foo/bar"));
    assert.equal(expandHomePath("~", home), home);
    assert.equal(expandHomePath("/abs/path", home), "/abs/path");

    const explicit = resolveConfigPath({
      configPath: "~/custom/litemem.toml",
      env: { LITEMEM_CONFIG_PATH: "/ignored/env.toml", NODE_TEST_CONTEXT: "1" },
      execArgv: ["--test"],
    });
    assert.equal(explicit.path, path.join(home, "custom/litemem.toml"));
    assert.equal(explicit.explicit, true);
    assert.equal(explicit.skippedByTestIsolation, false);

    const fromEnv = resolveConfigPath({
      env: { LITEMEM_CONFIG_PATH: "~/env-litemem.toml", NODE_TEST_CONTEXT: "1" },
      execArgv: ["--test"],
    });
    assert.equal(fromEnv.path, path.join(home, "env-litemem.toml"));
    assert.equal(fromEnv.explicit, true);
    assert.equal(fromEnv.skippedByTestIsolation, false);

    const defaultInTestCtx = resolveConfigPath({
      env: { NODE_TEST_CONTEXT: "child-v8" },
      execArgv: [],
    });
    assert.equal(defaultInTestCtx.path, path.join(home, ".litemem", "config.toml"));
    assert.equal(defaultInTestCtx.explicit, false);
    assert.equal(defaultInTestCtx.skippedByTestIsolation, true);

    const defaultWithTestFlag = resolveConfigPath({
      env: {},
      execArgv: ["--test"],
    });
    assert.equal(defaultWithTestFlag.skippedByTestIsolation, true);

    const defaultNormal = resolveConfigPath({
      env: {},
      execArgv: [],
    });
    assert.equal(defaultNormal.skippedByTestIsolation, false);

    // Passing a synthetic empty env without overriding execArgv still respects the host test runner.
    const syntheticEmptyEnvInTestRunner = resolveConfigPath({ env: {} });
    assert.equal(syntheticEmptyEnvInTestRunner.skippedByTestIsolation, true);
  });

  it("skips host default config.toml under NODE_TEST_CONTEXT / --test unless explicitly configured", (t) => {
    const { file } = makeTempConfigPath(t);
    writeConfigFile({ embedding: { model: "explicit-model" } }, { configPath: file });

    // Under test isolation without configPath or LITEMEM_CONFIG_PATH, skips default file.
    const skipped = loadConfigFile({ env: { NODE_TEST_CONTEXT: "1" }, execArgv: [] });
    assert.equal(skipped.skippedByTestIsolation, true);
    assert.equal(skipped.exists, false);
    assert.equal(skipped.etag, EMPTY_CONFIG_ETAG);
    assert.deepEqual(skipped.config, {});

    // Explicit LITEMEM_CONFIG_PATH IS read even under NODE_TEST_CONTEXT + --test.
    const loaded = loadConfigFile({
      env: { NODE_TEST_CONTEXT: "1", LITEMEM_CONFIG_PATH: file },
      execArgv: ["--test"],
    });
    assert.equal(loaded.skippedByTestIsolation, false);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.config.embedding?.model, "explicit-model");
  });
});

describe("config-file schema validation & TOML parsing", () => {
  it("parses and validates standard, advanced, and adapter override sections", () => {
    const toml = `
schema_version = 1

[server]
host = "127.0.0.1"
port = 2940
url = "http://127.0.0.1:2940"
max_body_bytes = 4194304

[storage]
db_path = "~/data/litemem.db"
skill_assets_dir = "~/data/skills"

[embedding]
enabled = true
base_url = "https://api.example.com/v1"
model = "qwen3-embedding:0.6b"
api_key_env = "CUSTOM_EMBED_KEY"
timeout_ms = 8000
batch_size = 16
query_instruction = "Retrieve memories"

[workspace]
read_only_dirs = ["~/tmp", "/var/empty"]

[recall]
mode = "session_gate"
limit = 7
gate_candidate_limit = 12
gate_timeout_ms = 20000
gate_provider = "copilot"
gate_model = "gpt-5-mini"
gate_reasoning_effort = "low"

[recall.heuristic]
consensus_min_vec = 0.45
strong_vec_threshold = 0.65
strong_bm25_threshold = 4.2
title_keyword_min_coverage = 0.55
cross_repo_consensus_min_vec = 0.52
cross_repo_strong_vec_threshold = 0.74
cross_repo_strong_bm25_threshold = 6.2
cross_repo_title_keyword_min_coverage = 0.68
embedding_timeout_ms = 1500

[reminder]
enabled = false
timeout_ms = 30000
max_continuations = 1

[sidecar]
mode = "parallel_shadow"
parallel_shadow_model_patterns = ["gemini", "claude"]
shadow_provider = "copilot"
shadow_model = "gpt-5-mini"
shadow_reasoning_effort = "medium"
shadow_max_context_tokens = 64000
compaction_trigger_ratio = 0.8
compaction_target_ratio = 0.45

[consolidator]
enabled = true
state_path = "~/state/consolidator.json"
write_threshold = 25
min_interval_ms = 3600000
weekly_interval_ms = 86400000
max_clusters = 4
max_writes = 8
max_deletes = 2
timeout_ms = 120000
review_cooldown_ms = 86400000

[session_search]
enabled = true
sessions_dir = "~/sessions"
db_path = "~/cache/sessions.sqlite"
default_max_tokens = 4000
sync_budget_ms = 3000

[bootstrap]
max_tokens = 6000
title_map_limit = 24
title_map_reserved_tokens = 1200

[retrieval]
rrf_k = 50
bm25_topk = 40
vec_topk = 40
scope_boost = 1.2
other_repo_boost = 0.75
default_search_limit = 12
max_query_tokens = 96

[conflict_guard]
cosine_threshold = 0.86
lexical_overlap_threshold = 0.6
title_overlap_threshold = 0.82
max_similar = 4

[d2d_calibration]
mode = "off"

[doctor]
stale_fact_days = 120
near_duplicate_cosine = 0.78
skill_promote_cosine = 0.7
skill_absorb_cosine = 0.72
usage_flush_interval_ms = 10000

[watcher]
step_interval = 6
max_rounds = 4
max_selected = 5
timeout_ms = 30000

[extractor]
max_rounds = 6
timeout_ms = 60000
writer_lease_ttl_ms = 90000
writer_lease_wait_ms = 40000
throttle_user_turns = 8
idle_flush_ms = 1800000

[client]
http_timeout_ms = 7000
skip_subagent_sessions = false
activity_store_path = "~/state/activity.json"

[adapters.dsh.consolidator]
enabled = true

[adapters.codex]
idle_exit_ms = 900000

[adapters.codex.server]
url = "http://127.0.0.1:2941"

[adapters.codex.consolidator]
enabled = false
`;
    const parsed = parseConfigToml(toml);
    assert.equal(parsed.schema_version, 1);
    assert.equal(parsed.server?.port, 2940);
    assert.equal(parsed.recall?.heuristic?.consensus_min_vec, 0.45);
    assert.equal(parsed.adapters?.codex?.idle_exit_ms, 900000);
    assert.equal(parsed.adapters?.codex?.consolidator?.enabled, false);
    assert.equal(parsed.adapters?.dsh?.consolidator?.enabled, true);
  });

  it("rejects unknown keys, invalid adapter overrides, out-of-range values, invalid URLs, and bad TOML", () => {
    assert.throws(
      () => parseConfigToml("[server]\nunknown_key = 1\n"),
      (err: unknown) =>
        err instanceof ConfigValidationError &&
        err.code === "CONFIG_INVALID" &&
        err.issues.some((i) => i.path === "server.unknown_key"),
    );

    assert.throws(
      () => parseConfigToml("[adapters.dsh]\nidle_exit_ms = 1000\n"),
      (err: unknown) =>
        err instanceof ConfigValidationError &&
        err.issues.some((i) => i.path === "adapters.dsh.idle_exit_ms"),
    );

    assert.throws(
      () => parseConfigToml("[adapters.dsh.server]\nhost = \"0.0.0.0\"\n"),
      (err: unknown) =>
        err instanceof ConfigValidationError &&
        err.issues.some((i) => i.path === "adapters.dsh.server.host"),
    );

    assert.throws(
      () => parseConfigToml("[adapters.codex.recall.heuristic]\nconsensus_min_vec = 0.5\n"),
      (err: unknown) =>
        err instanceof ConfigValidationError &&
        err.issues.some((i) => i.path === "adapters.codex.recall.heuristic"),
    );

    assert.throws(
      () =>
        validateConfigFileObject({
          schema_version: 2,
          server: { port: 70000, max_body_bytes: 512 },
          embedding: {
            base_url: "file:///etc/passwd",
            timeout_ms: 50,
            batch_size: 0,
            api_key_env: "bad-var-name",
          },
          sidecar: {
            mode: "invalid",
            compaction_trigger_ratio: 1,
            compaction_target_ratio: 0,
          },
          consolidator: {
            timeout_ms: 700000,
            review_cooldown_ms: 40_000_000_000,
          },
          session_search: { default_max_tokens: 128 },
          adapters: { codex: { idle_exit_ms: 2_147_483_648 } },
        }),
      (err: unknown) => {
        if (!(err instanceof ConfigValidationError)) return false;
        const paths = new Set(err.issues.map((i) => i.path));
        return (
          paths.has("schema_version") &&
          paths.has("server.port") &&
          paths.has("server.max_body_bytes") &&
          paths.has("embedding.base_url") &&
          paths.has("embedding.timeout_ms") &&
          paths.has("embedding.batch_size") &&
          paths.has("embedding.api_key_env") &&
          paths.has("sidecar.mode") &&
          paths.has("sidecar.compaction_trigger_ratio") &&
          paths.has("sidecar.compaction_target_ratio") &&
          paths.has("consolidator.timeout_ms") &&
          paths.has("consolidator.review_cooldown_ms") &&
          paths.has("session_search.default_max_tokens") &&
          paths.has("adapters.codex.idle_exit_ms")
        );
      },
    );

    assert.throws(
      () => parseConfigToml("[server\nbroken = "),
      (err: unknown) => err instanceof ConfigParseError && err.code === "CONFIG_PARSE_ERROR",
    );

    // Reject prototype pollution keys in untrusted JSON objects.
    const malicious = JSON.parse('{"__proto__":{"polluted":true}}');
    assert.throws(
      () => validateConfigFileObject(malicious),
      (err: unknown) => err instanceof ConfigValidationError,
    );
  });
});

describe("config-file sparse serialization, atomic write, permissions & etag lock", () => {
  it("writes sparse TOML atomically with 0600 permissions, prunes empty tables, and enforces etag", (t) => {
    const { dir, file } = makeTempConfigPath(t, "nested/config.toml");

    const before = loadConfigFile({ configPath: file });
    assert.equal(before.exists, false);
    assert.equal(before.etag, EMPTY_CONFIG_ETAG);

    // Stale etag fails before creating the file.
    assert.throws(
      () =>
        writeConfigFile(
          { embedding: { model: "m1" } },
          { configPath: file, expectedEtag: "sha256:deadbeef" },
        ),
      (err: unknown) =>
        err instanceof ConfigConflictError &&
        err.code === "CONFIG_CONFLICT" &&
        err.actualEtag === EMPTY_CONFIG_ETAG,
    );
    assert.equal(fs.existsSync(file), false);

    // Write with expectedEtag="empty" succeeds.
    const first = writeConfigFile(
      { embedding: { model: "qwen3-embedding:0.6b" }, reminder: {} },
      { configPath: file, expectedEtag: EMPTY_CONFIG_ETAG },
    );
    assert.ok(first.etag.startsWith("sha256:"));
    assert.equal(first.etag, computeConfigEtag(first.raw));
    assert.ok(!first.raw.includes("[reminder]"));

    if (process.platform !== "win32") {
      const fileStat = fs.statSync(file);
      assert.equal(fileStat.mode & 0o777, 0o600);
      const parentStat = fs.statSync(path.dirname(file));
      assert.equal(parentStat.mode & 0o777, 0o700);
    }

    // No temp files left behind.
    const siblings = fs.readdirSync(path.dirname(file));
    assert.deepEqual(siblings, ["config.toml"]);

    // Patching with valid etag works and preserves unrelated fields.
    const patched = patchConfigFile({
      configPath: file,
      expectedEtag: first.etag,
      patch: {
        embedding: { api_key: "sk-secret1234567890abcd" },
        reminder: { enabled: false },
      },
    });
    assert.notEqual(patched.etag, first.etag);
    assert.deepEqual(patched.changedPaths, ["embedding.api_key", "reminder.enabled"]);
    assert.deepEqual(patched.effects.appliedImmediately, ["embedding.api_key"]);
    assert.deepEqual(patched.effects.restartRequired, ["dsh"]);

    // Concurrent patch using old etag fails with CONFIG_CONFLICT.
    assert.throws(
      () =>
        patchConfigFile({
          configPath: file,
          expectedEtag: first.etag,
          patch: { reminder: { enabled: true } },
        }),
      (err: unknown) =>
        err instanceof ConfigConflictError &&
        err.expectedEtag === first.etag &&
        err.actualEtag === patched.etag,
    );

    // Updating another field without embedding.api_key preserves the saved key!
    const preserved = patchConfigFile({
      configPath: file,
      expectedEtag: patched.etag,
      patch: { embedding: { timeout_ms: 9000 } },
      unset: ["reminder.enabled"],
    });
    assert.equal(preserved.config.embedding?.api_key, "sk-secret1234567890abcd");
    assert.equal(preserved.config.embedding?.timeout_ms, 9000);
    assert.equal(preserved.config.reminder, undefined);
    assert.ok(!preserved.raw.includes("[reminder]"));

    // Explicit null deletes saved api_key from file.
    const cleared = patchConfigFile({
      configPath: file,
      expectedEtag: preserved.etag,
      patch: { embedding: { api_key: null } },
    });
    assert.equal(cleared.config.embedding?.api_key, undefined);
    assert.ok(!cleared.raw.includes("sk-secret"));

    // Ensure dir exists and no lingering temp files.
    assert.ok(fs.existsSync(dir));
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["config.toml"]);
  });

  it("supports dot-path get/set/unset, CLI value parsing, and change effect classification", () => {
    assert.equal(parseConfigValueForPath("reminder.enabled", "false"), false);
    assert.equal(parseConfigValueForPath("server.port", "2020"), 2020);
    assert.equal(parseConfigValueForPath("sidecar.compaction_trigger_ratio", "0.8"), 0.8);
    assert.deepEqual(parseConfigValueForPath("workspace.read_only_dirs", "~/a, ~/b"), ["~/a", "~/b"]);
    assert.deepEqual(
      parseConfigValueForPath("workspace.read_only_dirs", '["~/x,1","/y"]'),
      ["~/x,1", "/y"],
    );
    assert.throws(() => parseConfigValueForPath("server.port", "not-a-number"), ConfigValidationError);
    assert.throws(() => parseConfigValueForPath("unknown.field", "1"), ConfigValidationError);

    let cfg = setConfigValueByPath({}, "adapters.codex.consolidator.enabled", false);
    cfg = setConfigValueByPath(cfg, "adapters.codex.idle_exit_ms", 60000);
    assert.equal(getConfigValueByPath(cfg, "adapters.codex.consolidator.enabled"), false);
    assert.equal(getConfigValueByPath(cfg, "adapters.codex.idle_exit_ms"), 60000);
    cfg = unsetConfigValueByPath(cfg, "adapters.codex.consolidator.enabled");
    cfg = unsetConfigValueByPath(cfg, "adapters.codex.idle_exit_ms");
    assert.equal(serializeConfigFile(cfg), "");

    const { changedPaths } = mergeConfigPatch(
      { embedding: { model: "old" } },
      { embedding: { model: "new" }, server: { port: 2940 }, adapters: { codex: { idle_exit_ms: 1000 } } },
    );
    const effects = computeChangeEffects(changedPaths);
    assert.deepEqual(effects.appliedImmediately, ["embedding.model"]);
    assert.deepEqual(effects.restartRequired, ["core", "codex"]);
    assert.deepEqual(effects.restartFields, {
      "adapters.codex.idle_exit_ms": ["codex"],
      "server.port": ["core"],
    });
    assert.equal(effects.mayTriggerReindex, true);
  });

  it("filters adapter override restartTargets against base descriptor targets (DSH-only fields under adapters.codex do not require Codex restart)", () => {
    // DSH-only fields under adapters.codex.* must not report restartRequired: ["codex"]
    const codexNoOpEffects = computeChangeEffects([
      "adapters.codex.recall.gate_provider",
      "adapters.codex.recall.gate_model",
      "adapters.codex.recall.gate_reasoning_effort",
      "adapters.codex.client.skip_subagent_sessions",
      "adapters.codex.reminder.enabled",
      "adapters.codex.sidecar.mode",
    ]);
    assert.deepEqual(codexNoOpEffects.restartRequired, []);
    assert.deepEqual(codexNoOpEffects.restartFields, {});

    // Top-level DSH-only fields report only ["dsh"], never ["codex"]
    const topLevelDshOnly = computeChangeEffects([
      "recall.gate_provider",
      "recall.gate_model",
      "recall.gate_reasoning_effort",
      "client.skip_subagent_sessions",
    ]);
    assert.deepEqual(topLevelDshOnly.restartRequired, ["dsh"]);
    assert.deepEqual(topLevelDshOnly.restartFields, {
      "recall.gate_provider": ["dsh"],
      "recall.gate_model": ["dsh"],
      "recall.gate_reasoning_effort": ["dsh"],
      "client.skip_subagent_sessions": ["dsh"],
    });

    // DSH adapter overrides of those same fields still report ["dsh"]
    const dshAdapterEffects = computeChangeEffects([
      "adapters.dsh.recall.gate_provider",
      "adapters.dsh.client.skip_subagent_sessions",
    ]);
    assert.deepEqual(dshAdapterEffects.restartRequired, ["dsh"]);
    assert.deepEqual(dshAdapterEffects.restartFields, {
      "adapters.dsh.recall.gate_provider": ["dsh"],
      "adapters.dsh.client.skip_subagent_sessions": ["dsh"],
    });

    // Codex-effective adapter overrides still report ["codex"]
    const codexActiveEffects = computeChangeEffects([
      "adapters.codex.recall.mode",
      "adapters.codex.recall.gate_timeout_ms",
      "adapters.codex.recall.gate_candidate_limit",
      "adapters.codex.consolidator.state_path",
    ]);
    assert.deepEqual(codexActiveEffects.restartRequired, ["codex"]);
    assert.deepEqual(codexActiveEffects.restartFields, {
      "adapters.codex.recall.mode": ["codex"],
      "adapters.codex.recall.gate_timeout_ms": ["codex"],
      "adapters.codex.recall.gate_candidate_limit": ["codex"],
      "adapters.codex.consolidator.state_path": ["codex"],
    });
  });
});

describe("five-layer priority resolution, source provenance & D2D overrides", () => {
  it("resolves Core config with cli > env > file > default and tracks provenance + D2D explicitOverrides", (t) => {
    const { file } = makeTempConfigPath(t);
    writeConfigFile(
      {
        server: { host: "127.0.0.2", port: 2940, max_body_bytes: 4096 },
        storage: { db_path: "~/custom/litemem.db", skill_assets_dir: "~/custom/skills" },
        embedding: {
          base_url: "http://127.0.0.1:11434/v1/",
          model: "qwen3-embedding:0.6b",
          timeout_ms: 9000,
        },
        conflict_guard: { cosine_threshold: 0.88 },
        doctor: { near_duplicate_cosine: 0.79 },
        d2d_calibration: { mode: "off" },
      },
      { configPath: file },
    );

    const resolved = resolveConfigWithSources(
      { port: 3940 },
      {
        LITEMEM_EMBEDDING_MODEL: "env-model",
        LITEMEM_CONSOLIDATE_SKILL_PROMOTE_COSINE: "0.71",
      },
      { configPath: file },
    );

    const home = os.homedir();
    assert.equal(resolved.config.port, 3940);
    assert.deepEqual(resolved.sources["server.port"], { source: "cli" });

    assert.equal(resolved.config.host, "127.0.0.2");
    assert.deepEqual(resolved.sources["server.host"], { source: "file" });

    assert.equal(resolved.config.dbPath, path.join(home, "custom/litemem.db"));
    assert.deepEqual(resolved.sources["storage.db_path"], { source: "file" });
    assert.equal(resolved.config.skillAssetsDir, path.join(home, "custom/skills"));
    assert.deepEqual(resolved.sources["storage.skill_assets_dir"], { source: "file" });

    assert.equal(resolved.config.embedding.model, "env-model");
    assert.deepEqual(resolved.sources["embedding.model"], {
      source: "env",
      envVar: "LITEMEM_EMBEDDING_MODEL",
    });
    assert.equal(resolved.config.embedding.baseUrl, "http://127.0.0.1:11434/v1");
    assert.deepEqual(resolved.sources["embedding.base_url"], { source: "file" });
    assert.equal(resolved.config.embedding.batchSize, 32);
    assert.deepEqual(resolved.sources["embedding.batch_size"], { source: "default" });

    // D2D explicitOverrides locks file & env overrides, leaves unset threshold unlocked.
    assert.equal(resolved.config.explicitOverrides.conflictGuardCosine, true);
    assert.equal(resolved.config.explicitOverrides.nearDuplicateCosine, true);
    assert.equal(resolved.config.explicitOverrides.skillPromoteCosine, true);
    assert.equal(resolved.config.explicitOverrides.skillAbsorbCosine, false);
    assert.equal(resolved.config.d2dCalibration.mode, "off");

    // resolveConfig() returns identical config.
    const direct = resolveConfig(
      { port: 3940 },
      { LITEMEM_EMBEDDING_MODEL: "env-model", LITEMEM_CONSOLIDATE_SKILL_PROMOTE_COSINE: "0.71" },
      { configPath: file },
    );
    assert.deepEqual(direct, resolved.config);
  });

  it("resolves five-layer adapter precedence (plugin > env > file:adapter > file > default)", (t) => {
    const { file } = makeTempConfigPath(t);
    writeConfigFile(
      {
        server: { host: "127.0.0.1", port: 2940 },
        workspace: { read_only_dirs: ["~/ro-global"] },
        consolidator: { enabled: true, write_threshold: 25 },
        extractor: { idle_flush_ms: 1_200_000 },
        sidecar: { mode: "parallel_shadow" },
        adapters: {
          dsh: {
            recall: { limit: 8 },
          },
          codex: {
            idle_exit_ms: 600_000,
            server: { url: "http://127.0.0.1:2999/" },
            consolidator: { enabled: false },
          },
        },
      },
      { configPath: file },
    );

    const dsh = resolveEffectiveAdapterConfig("dsh", {
      configPath: file,
      env: { LITEMEM_CONSOLIDATE_WRITE_THRESHOLD: "40" },
      overrides: { consolidator: { max_clusters: 9 } },
    });
    assert.equal(dsh.config.server.url, "http://127.0.0.1:2940"); // derived from server.host + port
    assert.deepEqual(dsh.sources["server.url"], { source: "default" });
    assert.equal(dsh.config.reminder.enabled, false);
    assert.deepEqual(dsh.sources["reminder.enabled"], { source: "default" });
    assert.equal(dsh.config.consolidator.enabled, true);
    assert.deepEqual(dsh.sources["consolidator.enabled"], { source: "file" });
    assert.equal(dsh.config.consolidator.write_threshold, 40);
    assert.deepEqual(dsh.sources["consolidator.write_threshold"], {
      source: "env",
      envVar: "LITEMEM_CONSOLIDATE_WRITE_THRESHOLD",
    });
    assert.equal(dsh.config.consolidator.max_clusters, 9);
    assert.deepEqual(dsh.sources["consolidator.max_clusters"], { source: "plugin" });
    assert.equal(dsh.config.recall.limit, 8);
    assert.deepEqual(dsh.sources["recall.limit"], { source: "file:adapter" });
    assert.deepEqual(dsh.config.workspace.read_only_dirs, [path.join(os.homedir(), "ro-global")]);
    assert.equal(dsh.config.sidecar.mode, "parallel_shadow");
    assert.equal(dsh.config.bootstrap.title_map_limit, 18);

    const codex = resolveEffectiveAdapterConfig("codex", {
      configPath: file,
      env: {},
    });
    assert.equal(codex.config.server.url, "http://127.0.0.1:2999");
    assert.deepEqual(codex.sources["server.url"], { source: "file:adapter" });
    assert.equal(codex.config.consolidator.enabled, false);
    assert.deepEqual(codex.sources["consolidator.enabled"], { source: "file:adapter" });
    assert.equal(codex.config.idle_exit_ms, 600_000);
    assert.deepEqual(codex.sources["adapters.codex.idle_exit_ms"], { source: "file:adapter" });
    // Codex sidecar mode is fixed to fork.
    assert.equal(codex.config.sidecar.mode, "fork");

    // Env beats file:adapter for Codex idle_exit_ms & server.url.
    const codexEnv = resolveEffectiveAdapterConfig("codex", {
      configPath: file,
      env: { LITEMEM_CODEX_IDLE_MS: "12345", LITEMEM_URL: "http://127.0.0.1:4444/" },
    });
    assert.equal(codexEnv.config.idle_exit_ms, 12345);
    assert.deepEqual(codexEnv.sources["adapters.codex.idle_exit_ms"], {
      source: "env",
      envVar: "LITEMEM_CODEX_IDLE_MS",
    });
    assert.equal(codexEnv.config.server.url, "http://127.0.0.1:4444");
    assert.deepEqual(codexEnv.sources["server.url"], { source: "env", envVar: "LITEMEM_URL" });

    // deriveServerUrl handles wildcard and IPv6 addresses safely.
    assert.equal(deriveServerUrl("0.0.0.0", 1940), "http://127.0.0.1:1940");
    assert.equal(deriveServerUrl("::", 1940), "http://[::1]:1940");
    assert.equal(deriveServerUrl("::1", 1940), "http://[::1]:1940");
    assert.equal(resolveClientServerUrl({}, { configPath: file }), "http://127.0.0.1:2940");
    assert.equal(
      resolveClientServerUrl({}, { configPath: file, adapter: "codex" }),
      "http://127.0.0.1:2999",
    );
  });
});

describe("embedding API key resolution & secret masking", () => {
  it("enforces strict key precedence and never leaks OPENAI_API_KEY on explicit empty values", () => {
    // 1. CLI beats everything.
    const fromCli = resolveEmbeddingApiKey({
      cliApiKey: "sk-cli1234567890",
      env: { LITEMEM_EMBEDDING_API_KEY: "sk-env", OPENAI_API_KEY: "sk-openai" },
      fileEmbedding: { api_key_env: "CUSTOM_KEY", api_key: "sk-file" },
    });
    assert.equal(fromCli.value, "sk-cli1234567890");
    assert.equal(fromCli.source, "cli");

    // 2. LITEMEM_EMBEDDING_API_KEY="" explicitly disables key without OPENAI_API_KEY fallback.
    const emptyEnv = resolveEmbeddingApiKey({
      env: { LITEMEM_EMBEDDING_API_KEY: "", OPENAI_API_KEY: "sk-openai-secret" },
      fileEmbedding: { api_key: "sk-file-secret" },
    });
    assert.equal(emptyEnv.value, "");
    assert.equal(emptyEnv.configured, false);
    assert.equal(emptyEnv.source, "env");
    assert.equal(emptyEnv.envVar, "LITEMEM_EMBEDDING_API_KEY");

    // 3. file.embedding.api_key_env resolves referenced env var over file.embedding.api_key.
    const fromRefEnv = resolveEmbeddingApiKey({
      env: { MY_EMBED_KEY: "sk-custom9876543210", OPENAI_API_KEY: "sk-openai" },
      fileEmbedding: { api_key_env: "MY_EMBED_KEY", api_key: "sk-file" },
    });
    assert.equal(fromRefEnv.value, "sk-custom9876543210");
    assert.equal(fromRefEnv.source, "env");
    assert.equal(fromRefEnv.envVar, "MY_EMBED_KEY");

    // 4. Configured api_key_env whose var is unset does NOT leak OPENAI_API_KEY.
    const missingRefEnv = resolveEmbeddingApiKey({
      env: { OPENAI_API_KEY: "sk-openai-do-not-leak" },
      fileEmbedding: { api_key_env: "UNSET_LOCAL_KEY" },
    });
    assert.equal(missingRefEnv.value, "");
    assert.equal(missingRefEnv.configured, false);

    // 5. Explicit empty api_key = "" (with or without api_key_env = "") blocks OPENAI_API_KEY fallback.
    const explicitFileEmpty = resolveEmbeddingApiKey({
      env: { OPENAI_API_KEY: "sk-openai-do-not-leak" },
      fileEmbedding: { api_key_env: "", api_key: "" },
    });
    assert.equal(explicitFileEmpty.value, "");
    assert.equal(explicitFileEmpty.configured, false);
    assert.equal(explicitFileEmpty.source, "file");

    const explicitFileApiKeyEmptyOnly = resolveEmbeddingApiKey({
      env: { OPENAI_API_KEY: "sk-openai-do-not-leak" },
      fileEmbedding: { api_key: "" },
    });
    assert.equal(explicitFileApiKeyEmptyOnly.value, "");
    assert.equal(explicitFileApiKeyEmptyOnly.source, "file");

    // 6. When no CLI / LITEMEM_EMBEDDING_API_KEY / file key is set, falls back to OPENAI_API_KEY.
    const fallbackOpenAi = resolveEmbeddingApiKey({
      env: { OPENAI_API_KEY: "sk-openai12345678abcd" },
      fileEmbedding: { model: "text-embedding-3-small" },
    });
    assert.equal(fallbackOpenAi.value, "sk-openai12345678abcd");
    assert.equal(fallbackOpenAi.source, "env");
    assert.equal(fallbackOpenAi.envVar, "OPENAI_API_KEY");
    assert.equal(fallbackOpenAi.masked, "sk-****abcd");
  });

  it("masks secrets safely and never exposes plaintext api_key in snapshots", (t) => {
    assert.equal(maskSecret(""), "");
    assert.equal(maskSecret("short"), "****");
    assert.equal(maskSecret("123456789"), "****");
    assert.equal(maskSecret("sk-1234567890abcd"), "sk-****abcd");
    assert.equal(maskSecret("tok_abcdef123456"), "tok****3456");

    const { file } = makeTempConfigPath(t);
    writeConfigFile(
      { embedding: { api_key: "sk-supersecretvalue9999", model: "qwen3" } },
      { configPath: file },
    );

    const maskedFile = maskConfigFile({ embedding: { api_key: "sk-supersecretvalue9999" } });
    assert.equal(maskedFile.embedding?.api_key_configured, true);
    assert.equal(maskedFile.embedding?.api_key_masked, "sk-****9999");
    assert.ok(!("api_key" in (maskedFile.embedding ?? {})));

    const snapshot = buildEffectiveConfigSnapshot({}, {}, { configPath: file });
    const serialized = JSON.stringify(snapshot);
    assert.ok(!serialized.includes("sk-supersecretvalue9999"));
    assert.equal(snapshot.effective.core.embedding.api_key_configured, true);
    assert.equal(snapshot.effective.core.embedding.api_key_masked, "sk-****9999");
    assert.deepEqual(snapshot.effective.core.embedding.api_key_source, { source: "file" });
  });
});

describe("setup runtimeFiles() smol-toml materialization", () => {
  it("materializes smol-toml and src/config-file.ts for both DSH and Codex runtimes", () => {
    const dshRuntime = runtimeFiles(false);
    assert.ok(dshRuntime.files.has("src/config-file.ts"));
    assert.ok(dshRuntime.files.has("node_modules/smol-toml/package.json"));
    assert.ok(dshRuntime.files.has("node_modules/smol-toml/LICENSE"));
    assert.ok(dshRuntime.files.has("node_modules/smol-toml/dist/index.js"));
    assert.equal(dshRuntime.files.has("node_modules/ws/package.json"), false);

    const codexRuntime = runtimeFiles(true);
    assert.ok(codexRuntime.files.has("src/config-file.ts"));
    assert.ok(codexRuntime.files.has("node_modules/smol-toml/package.json"));
    assert.ok(codexRuntime.files.has("node_modules/smol-toml/LICENSE"));
    assert.ok(codexRuntime.files.has("node_modules/smol-toml/dist/index.js"));
    assert.ok(codexRuntime.files.has("node_modules/ws/package.json"));
  });
});

const runChild = promisify(execFile);
const CONFIG_FILE_MODULE_URL = pathToFileURL(
  path.join(import.meta.dirname, "../src/config-file.ts"),
).href;

describe("audit regressions: A1 parse-error secret redaction & A3 cross-process write lock", () => {
  it("A1: never leaks adjacent api_key lines or raw source context in ConfigParseError", () => {
    const secret = "sk-super-secret-leak-test";
    const brokenToml = [
      "[embedding]",
      `api_key = "${secret}"`,
      "[broken",
      "model = \"x\"",
    ].join("\n");

    let caught: unknown;
    try {
      parseConfigToml(brokenToml, "/tmp/fake-config.toml");
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof ConfigParseError);
    assert.equal(caught.code, "CONFIG_PARSE_ERROR");
    assert.equal(caught.line, 3);
    assert.ok(typeof caught.column === "number" && caught.column >= 1);
    assert.match(caught.message, /Invalid TOML syntax at line 3, column \d+/);
    assert.equal(caught.cause, undefined);

    const rendered = [caught.message, caught.stack ?? "", inspect(caught, { depth: 5 })].join("\n");
    assert.ok(!rendered.includes(secret), "ConfigParseError must never contain plaintext secret");
    assert.ok(!rendered.includes("api_key"), "ConfigParseError must never contain source file lines");
  });

  it("A1: preserves explicit empty embedding.api_key and api_key_env through patchConfigFile without falling back to OPENAI_API_KEY", (t) => {
    const { file } = makeTempConfigPath(t);
    writeConfigFile(
      { embedding: { api_key: "sk-oldsecret123456", model: "qwen3" } },
      { configPath: file },
    );

    // Explicitly blank api_key via patchConfigFile.
    const blanked = patchConfigFile({
      configPath: file,
      patch: { embedding: { api_key: "" } },
    });
    assert.equal(blanked.config.embedding?.api_key, "");
    assert.ok(blanked.raw.includes('api_key = ""'));

    // Subsequent unrelated patch must preserve explicit api_key = "".
    const afterUnrelated = patchConfigFile({
      configPath: file,
      patch: { reminder: { enabled: false } },
    });
    assert.equal(afterUnrelated.config.embedding?.api_key, "");

    const resolved1 = resolveConfigWithSources(
      {},
      { OPENAI_API_KEY: "sk-openai-should-not-leak" },
      { configPath: file },
    );
    assert.equal(resolved1.config.embedding.apiKey, "");
    assert.equal(resolved1.sources["embedding.api_key"]?.source, "file");

    // Explicitly blank api_key_env alone (with api_key unset) also blocks OPENAI_API_KEY fallback.
    const blankEnvOnly = patchConfigFile({
      configPath: file,
      patch: { embedding: { api_key_env: "" } },
      unset: ["embedding.api_key"],
    });
    assert.equal(blankEnvOnly.config.embedding?.api_key, undefined);
    assert.equal(blankEnvOnly.config.embedding?.api_key_env, "");
    assert.ok(blankEnvOnly.raw.includes('api_key_env = ""'));

    const resolved2 = resolveConfigWithSources(
      {},
      { OPENAI_API_KEY: "sk-openai-should-not-leak" },
      { configPath: file },
    );
    assert.equal(resolved2.config.embedding.apiKey, "");
    assert.equal(resolved2.sources["embedding.api_key"]?.source, "file");
  });

  it("A3: serializes concurrent multi-process patchConfigFile writes without lost updates and enforces expectedEtag", async (t) => {
    const { dir, file } = makeTempConfigPath(t);
    const init = writeConfigFile({ schema_version: 1 }, { configPath: file });

    // 1. Concurrent multi-process patches to distinct keys (no expectedEtag) must lose ZERO writes.
    const patches: Array<Record<string, unknown>> = [
      { server: { port: 2941 } },
      { embedding: { timeout_ms: 7100 } },
      { embedding: { batch_size: 24 } },
      { reminder: { max_continuations: 4 } },
      { consolidator: { write_threshold: 33 } },
      { adapters: { codex: { idle_exit_ms: 123_456 } } },
    ];

    const script = `
      import { patchConfigFile } from ${JSON.stringify(CONFIG_FILE_MODULE_URL)};
      const cfgPath = process.argv[1];
      const patch = JSON.parse(process.argv[2]);
      const expectedEtag = process.argv[3] || undefined;
      try {
        const res = patchConfigFile({ configPath: cfgPath, patch, expectedEtag });
        console.log(JSON.stringify({ ok: true, etag: res.etag }));
      } catch (err) {
        console.log(JSON.stringify({ ok: false, code: err?.code ?? "ERR", message: err?.message ?? String(err) }));
      }
    `;

    const multiResults = await Promise.all(
      patches.map((p) =>
        runChild(process.execPath, ["--input-type=module", "-e", script, file, JSON.stringify(p)]).then(
          ({ stdout }) => JSON.parse(stdout.trim()) as { ok: boolean; etag?: string; code?: string },
        ),
      ),
    );
    assert.ok(multiResults.every((r) => r.ok), `Expected all concurrent patches to succeed: ${JSON.stringify(multiResults)}`);

    const merged = loadConfigFile({ configPath: file });
    assert.equal(merged.config.server?.port, 2941);
    assert.equal(merged.config.embedding?.timeout_ms, 7100);
    assert.equal(merged.config.embedding?.batch_size, 24);
    assert.equal(merged.config.reminder?.max_continuations, 4);
    assert.equal(merged.config.consolidator?.write_threshold, 33);
    assert.equal(merged.config.adapters?.codex?.idle_exit_ms, 123_456);
    // No lingering lock or temp files.
    assert.deepEqual(fs.readdirSync(dir), ["config.toml"]);

    // 2. Concurrent multi-process patches with the SAME expectedEtag: exactly 1 succeeds, rest get CONFIG_CONFLICT.
    const sharedEtag = merged.etag;
    assert.notEqual(sharedEtag, init.etag);
    const raceResults = await Promise.all(
      [1001, 1002, 1003, 1004, 1005].map((timeoutMs) =>
        runChild(process.execPath, [
          "--input-type=module",
          "-e",
          script,
          file,
          JSON.stringify({ watcher: { timeout_ms: timeoutMs } }),
          sharedEtag,
        ]).then(
          ({ stdout }) => JSON.parse(stdout.trim()) as { ok: boolean; code?: string },
        ),
      ),
    );

    const winners = raceResults.filter((r) => r.ok);
    const conflicts = raceResults.filter((r) => !r.ok && r.code === "CONFIG_CONFLICT");
    assert.equal(winners.length, 1, `Expected exactly 1 winner, got ${JSON.stringify(raceResults)}`);
    assert.equal(conflicts.length, 4, `Expected 4 CONFIG_CONFLICT losers, got ${JSON.stringify(raceResults)}`);
    assert.deepEqual(fs.readdirSync(dir), ["config.toml"]);
  });

  it("A3: safely reclaims stale lock files left by dead processes or corrupt no-PID locks, but NEVER steals a live-PID lock", (t) => {
    const { dir, file } = makeTempConfigPath(t);
    const lockPath = path.join(dir, ".config.toml.lock");

    // 1. Dead-PID lock file is reclaimed.
    const deadDate = new Date(Date.now() - 5_000);
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 2_147_483_000, token: "deadbeef", createdAt: deadDate.getTime() }) + "\n",
      { mode: 0o600 },
    );
    fs.utimesSync(lockPath, deadDate, deadDate);

    const written1 = writeConfigFile({ reminder: { enabled: false } }, { configPath: file });
    assert.equal(written1.config.reminder?.enabled, false);
    assert.deepEqual(fs.readdirSync(dir), ["config.toml"]);

    // 2. Corrupt / no-PID lock file older than 60s is reclaimed.
    const oldDate = new Date(Date.now() - 120_000);
    fs.writeFileSync(lockPath, "{not-valid-json", { mode: 0o600 });
    fs.utimesSync(lockPath, oldDate, oldDate);

    const written2 = writeConfigFile({ reminder: { enabled: true } }, { configPath: file });
    assert.equal(written2.config.reminder?.enabled, true);
    assert.deepEqual(fs.readdirSync(dir), ["config.toml"]);

    // 3. Live-PID lock file (process.pid) with createdAt & mtime > 60s old MUST NOT be stolen!
    const livePayload =
      JSON.stringify({ pid: process.pid, token: "liveholder", createdAt: oldDate.getTime() }) + "\n";
    fs.writeFileSync(lockPath, livePayload, { mode: 0o600 });
    fs.utimesSync(lockPath, oldDate, oldDate);

    assert.throws(
      () =>
        writeConfigFile(
          { reminder: { enabled: false } },
          { configPath: file, lockTimeoutMs: 120 },
        ),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === "CONFIG_LOCK_TIMEOUT",
    );
    // Original live lock and config file remain completely untouched.
    assert.equal(fs.readFileSync(lockPath, "utf8"), livePayload);
    assert.equal(loadConfigFile({ configPath: file }).config.reminder?.enabled, true);
    fs.unlinkSync(lockPath);
  });
});
