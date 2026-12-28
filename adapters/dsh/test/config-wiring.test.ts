import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { resolveAdapterConfig } from "../runtime.ts";

function writeTempToml(t: { after: (fn: () => void) => void }, toml: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-dsh-cfg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "config.toml");
  fs.writeFileSync(filePath, toml, { encoding: "utf8", mode: 0o600 });
  return filePath;
}

describe("DSH resolveAdapterConfig: unified TOML config wiring & five-layer precedence", () => {
  it("loads common sections and all advanced fields (watcher/extractor/client/session_search/bootstrap/recall.limit) from config.toml", (t) => {
    const configPath = writeTempToml(
      t,
      `
schema_version = 1

[server]
host = "127.0.0.1"
port = 2940

[storage]
skill_assets_dir = "~/custom-skills"

[workspace]
read_only_dirs = ["~/ro-one", "/opt/ro-two"]

[bootstrap]
max_tokens = 4200
title_map_limit = 12

[recall]
mode = "heuristic"
limit = 9
gate_candidate_limit = 14
gate_timeout_ms = 9000
gate_provider = "custom-provider"
gate_model = "gate-small"
gate_reasoning_effort = "low"

[reminder]
enabled = false
timeout_ms = 12000
max_continuations = 1

[sidecar]
mode = "parallel_shadow"
parallel_shadow_model_patterns = ["gemini", "claude"]
shadow_provider = "shadow-prov"
shadow_model = "shadow-mod"
shadow_reasoning_effort = "medium"
shadow_max_context_tokens = 64000
compaction_trigger_ratio = 0.8
compaction_target_ratio = 0.45

[watcher]
step_interval = 6
max_rounds = 4
max_selected = 5
timeout_ms = 18000

[extractor]
max_rounds = 7
timeout_ms = 32000
writer_lease_ttl_ms = 75000
writer_lease_wait_ms = 15000
throttle_user_turns = 8
idle_flush_ms = 120000

[consolidator]
enabled = false
state_path = "~/state/consolidator.json"
write_threshold = 30
min_interval_ms = 3600000
weekly_interval_ms = 172800000
max_clusters = 8
max_writes = 12
max_deletes = 1
timeout_ms = 240000
review_cooldown_ms = 86400000

[session_search]
enabled = false
sessions_dir = "~/dsh-sessions"
db_path = "~/cache/sessions.sqlite"
default_max_tokens = 2048
sync_budget_ms = 1200

[client]
http_timeout_ms = 9500
skip_subagent_sessions = false
activity_store_path = "~/state/activity.json"
`,
    );

    const cfg = resolveAdapterConfig({}, { LITEMEM_CONFIG_PATH: configPath });
    const home = os.homedir();

    assert.equal(cfg.baseUrl, "http://127.0.0.1:2940");
    assert.equal(cfg.skillAssetsDir, path.join(home, "custom-skills"));
    assert.deepEqual(cfg.readOnlyDirectories, [path.join(home, "ro-one"), "/opt/ro-two"]);

    assert.equal(cfg.bootstrapMaxTokens, 4200);
    assert.equal(cfg.bootstrapTitleMapLimit, 12);

    assert.equal(cfg.recallMode, "heuristic");
    assert.equal(cfg.recallLimit, 9);
    assert.equal(cfg.recallGateCandidateLimit, 14);
    assert.equal(cfg.recallGateTimeoutMs, 9000);
    assert.equal(cfg.recallGateProvider, "custom-provider");
    assert.equal(cfg.recallGateModel, "gate-small");
    assert.equal(cfg.recallGateReasoningEffort, "low");

    assert.equal(cfg.enableReminder, false);
    assert.equal(cfg.reminderTimeoutMs, 12000);
    assert.equal(cfg.reminderMaxContinuations, 1);

    assert.equal(cfg.sidecarMode, "parallel_shadow");
    assert.deepEqual(cfg.parallelShadowModelPatterns, ["gemini", "claude"]);
    assert.equal(cfg.shadowProvider, "shadow-prov");
    assert.equal(cfg.shadowModel, "shadow-mod");
    assert.equal(cfg.shadowReasoningEffort, "medium");
    assert.equal(cfg.shadowMaxContextTokens, 64000);
    assert.equal(cfg.shadowCompactionTriggerRatio, 0.8);
    assert.equal(cfg.shadowCompactionTargetRatio, 0.45);
    assert.equal(cfg.forkReasoningPolicy, "inherit_main_effort");

    assert.equal(cfg.readWatcherStepInterval, 6);
    assert.equal(cfg.readWatcherMaxRounds, 4);
    assert.equal(cfg.readWatcherMaxSelected, 5);
    assert.equal(cfg.readWatcherTimeoutMs, 18000);

    assert.equal(cfg.writeExtractorMaxRounds, 7);
    assert.equal(cfg.writeExtractorTimeoutMs, 32000);
    assert.equal(cfg.writerLeaseTtlMs, 75000);
    assert.equal(cfg.writerLeaseWaitMs, 15000);
    assert.equal(cfg.writeThrottleUserTurns, 8);
    assert.equal(cfg.idleFlushMs, 120000);

    assert.equal(cfg.enableAutoConsolidation, false);
    assert.equal(cfg.consolidatorStatePath, path.join(home, "state/consolidator.json"));
    assert.equal(cfg.consolidateWriteThreshold, 30);
    assert.equal(cfg.consolidateMinIntervalMs, 3600000);
    assert.equal(cfg.consolidateWeeklyIntervalMs, 172800000);
    assert.equal(cfg.consolidateMaxClustersPerRun, 8);
    assert.equal(cfg.consolidateMaxWritesPerRun, 12);
    assert.equal(cfg.consolidateMaxDeletesPerRun, 1);
    assert.equal(cfg.consolidateTimeoutMs, 240000);
    assert.equal(cfg.consolidateReviewCooldownMs, 86400000);

    assert.equal(cfg.enableSessionSearch, false);
    assert.equal(cfg.sessionsDir, path.join(home, "dsh-sessions"));
    assert.equal(cfg.sessionSearchDbPath, path.join(home, "cache/sessions.sqlite"));
    assert.equal(cfg.sessionSearchDefaultMaxTokens, 2048);
    assert.equal(cfg.sessionSearchSyncBudgetMs, 1200);

    assert.equal(cfg.httpTimeoutMs, 9500);
    assert.equal(cfg.skipSubagentSessions, false);
    assert.equal(cfg.activityStorePath, path.join(home, "state/activity.json"));
  });

  it("applies [adapters.dsh] overrides over common sections without leaking [adapters.codex], while honoring env > file:adapter > file and plugin > env", (t) => {
    const configPath = writeTempToml(
      t,
      `
schema_version = 1

[server]
url = "http://127.0.0.1:2100"

[recall]
mode = "heuristic"
limit = 6

[consolidator]
enabled = true
write_threshold = 25

[watcher]
step_interval = 5

[adapters.dsh.server]
url = "http://127.0.0.1:2200"

[adapters.dsh.recall]
mode = "session_gate"
limit = 8

[adapters.dsh.consolidator]
enabled = false
write_threshold = 15

[adapters.dsh.watcher]
step_interval = 3

[adapters.codex]
idle_exit_ms = 5000

[adapters.codex.server]
url = "http://127.0.0.1:2300"

[adapters.codex.consolidator]
write_threshold = 99
`,
    );

    // file:adapter ([adapters.dsh]) beats file (common), ignores [adapters.codex]
    const fromFileAdapter = resolveAdapterConfig({}, {}, { configPath });
    assert.equal(fromFileAdapter.baseUrl, "http://127.0.0.1:2200");
    assert.equal(fromFileAdapter.recallMode, "session_gate");
    assert.equal(fromFileAdapter.recallLimit, 8);
    assert.equal(fromFileAdapter.enableAutoConsolidation, false);
    assert.equal(fromFileAdapter.consolidateWriteThreshold, 15);
    assert.equal(fromFileAdapter.readWatcherStepInterval, 3);

    // env beats file:adapter
    const fromEnv = resolveAdapterConfig(
      {},
      {
        LITEMEM_CONFIG_PATH: configPath,
        LITEMEM_URL: "http://127.0.0.1:2400/",
        LITEMEM_RECALL_MODE: "off",
        LITEMEM_AUTO_CONSOLIDATION: "true",
        LITEMEM_CONSOLIDATE_WRITE_THRESHOLD: "40",
        LITEMEM_READ_ONLY_DIRS: "",
      },
    );
    assert.equal(fromEnv.baseUrl, "http://127.0.0.1:2400");
    assert.equal(fromEnv.recallMode, "off");
    assert.equal(fromEnv.enableAutoConsolidation, true);
    assert.equal(fromEnv.consolidateWriteThreshold, 40);
    assert.deepEqual(fromEnv.readOnlyDirectories, []);

    // plugin input beats env and preserves idleFlushMs=0
    const fromPlugin = resolveAdapterConfig(
      {
        baseUrl: "http://127.0.0.1:2500",
        recallMode: "heuristic",
        consolidateWriteThreshold: 10,
        idleFlushMs: 0,
        consolidatorStatePath: null,
        activityStorePath: null,
      },
      {
        LITEMEM_CONFIG_PATH: configPath,
        LITEMEM_URL: "http://127.0.0.1:2400",
        LITEMEM_RECALL_MODE: "off",
        LITEMEM_CONSOLIDATE_WRITE_THRESHOLD: "40",
      },
    );
    assert.equal(fromPlugin.baseUrl, "http://127.0.0.1:2500");
    assert.equal(fromPlugin.recallMode, "heuristic");
    assert.equal(fromPlugin.consolidateWriteThreshold, 10);
    assert.equal(fromPlugin.idleFlushMs, 0);
    assert.equal(fromPlugin.consolidatorStatePath, null);
    assert.equal(fromPlugin.activityStorePath, null);
  });
});
