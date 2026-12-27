import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { normalizeVector, type EmbeddingProvider } from "../../../src/embedding.ts";
import { startHttpServer, type StartedServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import { WriterLeaseManager } from "../../../src/writer-lease.ts";
import {
  apply as applyLiteMemPlugin,
  DEFAULT_CONSOLIDATE_REVIEW_COOLDOWN_MS,
  DEFAULT_CONSOLIDATE_TIMEOUT_MS,
  DEFAULT_CONSOLIDATOR_HISTORY_LIMIT,
  DEFAULT_LITEMEM_DSH_CONFIG,
  formatConsolidatorSessionId,
  GlobalConsolidator,
  LITEMEM_CONSOLIDATOR_SERVICE_NAME,
  LiteMemClient,
  LiteMemDshAdapter,
  MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS,
  MAX_CONSOLIDATE_TIMEOUT_MS,
  resolveAdapterConfig,
  type ConsolidatorRunSummary,
  type ConsolidatorState,
  type DshAgentLike,
  type DshContextLike,
  type DshGenerateOptions,
  type DshLlmLike,
  type DshMessage,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshResolvedModelInfo,
  type DshSessionEvent,
  type DshSessionLike,
  type DshStreamChunk,
  type DshToolDefinition,
  type LiteMemConsolidatorService,
  type ManualConsolidationTriggerResult,
} from "../index.ts";

class DeterministicTagEmbedding implements EmbeddingProvider {
  readonly enabled = true;
  readonly model = "consolidator-test-embed";
  private nextAxis = 12;

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => {
      const v = new Float32Array(48);
      if (t.includes("[DUP_1]")) {
        v[0] = 0.97;
        v[1] = 0.24;
      } else if (t.includes("[DUP_2]")) {
        v[0] = 0.99;
        v[1] = 0.14;
      } else if (t.includes("[PROMO_A]")) {
        v[2] = 0.95;
        v[3] = 0.31;
      } else if (t.includes("[PROMO_B]")) {
        v[2] = 0.90;
        v[3] = 0.43;
      } else if (t.includes("[PROMO_C]")) {
        v[2] = 0.85;
        v[3] = 0.52;
      } else if (t.includes("[SKILL_BASE]")) {
        v[4] = 1.0;
      } else if (t.includes("[SKILL_EXP_1]")) {
        v[4] = 0.86;
        v[5] = 0.51;
      } else if (t.includes("[SKILL_EXP_2]")) {
        v[4] = 0.82;
        v[5] = -0.57;
      } else if (t.includes("[WATCH_HIT]")) {
        v[6] = 1.0;
      } else {
        const axis = this.nextAxis % 48;
        this.nextAxis++;
        v[axis] = 1.0;
      }
      return normalizeVector(v);
    });
  }
}

class MockSession implements DshSessionLike {
  readonly id: string;
  readonly header: { cwd: string; origin?: string };
  seq = 0;
  private messages: DshMessage[] = [];

  constructor(id: string, cwd: string, origin?: string) {
    this.id = id;
    this.header = { cwd, ...(origin ? { origin } : {}) };
  }

  deriveMessages(): readonly DshMessage[] {
    return this.messages;
  }

  push(msg: DshMessage): void {
    this.messages = [...this.messages, msg];
    this.seq++;
  }
}

class MockHost {
  readonly registeredTools = new Map<string, DshToolDefinition>();
  private readonly listeners = new Map<string, Array<(...args: any[]) => any>>();
  readonly llmCalls: DshGenerateOptions[] = [];
  modelInfoHandler?: (
    provider: string,
    model: string,
  ) => Promise<DshResolvedModelInfo | undefined> | DshResolvedModelInfo | undefined;
  llmHandler: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk> = async function* () {
    yield { type: "text-delta", index: 0, text: "Done." };
    yield { type: "finish", reason: { kind: "stop" } };
  };

  readonly llm: DshLlmLike = {
    stream: (options: DshGenerateOptions) => {
      this.llmCalls.push(options);
      return this.llmHandler(options);
    },
    resolveModelInfo: async (provider: string, model: string) => {
      if (this.modelInfoHandler) {
        return await this.modelInfoHandler(provider, model);
      }
      return undefined;
    },
  };

  readonly ctx: DshContextLike = {
    tools: {
      register: (tool: DshToolDefinition) => {
        this.registeredTools.set(tool.name, tool);
        return () => {
          this.registeredTools.delete(tool.name);
        };
      },
      getAll: () => [...this.registeredTools.values()],
    },
    llm: this.llm,
    on: (event: string, listener: (...args: any[]) => any, opts?: { prepend?: boolean }) => {
      const list = this.listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(listener);
      else list.push(listener);
      this.listeners.set(event, list);
      return () => {
        const cur = this.listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
  };

  emitLlmStreamTap(options: DshGenerateOptions): void {
    const chain = this.listeners.get("llm/stream") ?? [];
    let idx = 0;
    const next = (): AsyncIterable<unknown> => {
      const fn = chain[idx++];
      if (!fn) {
        return (async function* () {})();
      }
      return fn(options, next);
    };
    next();
  }

  emitSessionEvent(session: DshSessionLike, event: DshSessionEvent): void {
    const list = this.listeners.get("session/event") ?? [];
    for (const fn of [...list]) {
      fn(session, event);
    }
  }

  async runPreStep(payload: DshPreStepPayload): Promise<DshPreStepDecision> {
    const chain = this.listeners.get("agent/pre-step") ?? [];
    let idx = 0;
    const next = async (): Promise<DshPreStepDecision> => {
      const fn = chain[idx++];
      if (!fn) return { kind: "enter", messages: payload.messages };
      return fn(payload, next);
    };
    return next();
  }
}

function makeToolCallTurn(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
): AsyncIterable<DshStreamChunk> {
  return (async function* () {
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      yield {
        type: "block-end",
        index: i,
        block: {
          type: "tool-call",
          id: c.id,
          name: c.name,
          arguments: JSON.stringify(c.args),
        },
      };
    }
    yield { type: "finish", reason: { kind: "tool-calls" } };
  })();
}

function makeStopTurn(text: string): AsyncIterable<DshStreamChunk> {
  return (async function* () {
    yield { type: "text-delta", index: 0, text };
    yield { type: "finish", reason: { kind: "stop" } };
  })();
}

async function createTestHarness(options?: {
  now?: () => number;
  statePath?: string | null;
  minIntervalMs?: number;
  weeklyIntervalMs?: number;
  writeThreshold?: number;
  maxClustersPerRun?: number;
  maxDeletesPerRun?: number;
  maxWritesPerRun?: number;
  consolidateTimeoutMs?: number;
  consolidateReviewCooldownMs?: number;
  writerLeaseTtlMs?: number;
  leaseManager?: WriterLeaseManager;
  allowAutoConsolidationInTests?: boolean;
}): Promise<{
  dir: string;
  store: MemoryStore;
  server: StartedServer;
  host: MockHost;
  adapter: LiteMemDshAdapter;
  cleanup: () => Promise<void>;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-consolidator-test-"));
  const dbPath = path.join(dir, "litemem.db");
  const skillAssetsDir = path.join(dir, "skill-assets");
  const statePath =
    options?.statePath !== undefined ? options.statePath : path.join(dir, "consolidator-state.json");

  const store = new MemoryStore({
    config: { dbPath, skillAssetsDir, consolidation: { usageFlushIntervalMs: 60_000 } },
    embeddingProvider: new DeterministicTagEmbedding(),
  });
  const server = await startHttpServer(store, {
    host: "127.0.0.1",
    port: 0,
    ...(options?.leaseManager ? { leaseManager: options.leaseManager } : {}),
  });
  const host = new MockHost();
  const adapter = new LiteMemDshAdapter(host.ctx, {
    baseUrl: server.url,
    skillAssetsDir,
    enableSessionSearch: false,
    activityStorePath: null,
    consolidatorStatePath: statePath,
    ...(options?.now ? { now: options.now } : {}),
    ...(options?.minIntervalMs !== undefined ? { consolidateMinIntervalMs: options.minIntervalMs } : {}),
    ...(options?.weeklyIntervalMs !== undefined
      ? { consolidateWeeklyIntervalMs: options.weeklyIntervalMs }
      : {}),
    ...(options?.writeThreshold !== undefined
      ? { consolidateWriteThreshold: options.writeThreshold }
      : {}),
    ...(options?.maxClustersPerRun !== undefined
      ? { consolidateMaxClustersPerRun: options.maxClustersPerRun }
      : {}),
    ...(options?.maxDeletesPerRun !== undefined
      ? { consolidateMaxDeletesPerRun: options.maxDeletesPerRun }
      : {}),
    ...(options?.maxWritesPerRun !== undefined
      ? { consolidateMaxWritesPerRun: options.maxWritesPerRun }
      : {}),
    ...(options?.consolidateTimeoutMs !== undefined
      ? { consolidateTimeoutMs: options.consolidateTimeoutMs }
      : {}),
    ...(options?.consolidateReviewCooldownMs !== undefined
      ? { consolidateReviewCooldownMs: options.consolidateReviewCooldownMs }
      : {}),
    ...(options?.writerLeaseTtlMs !== undefined
      ? { writerLeaseTtlMs: options.writerLeaseTtlMs }
      : {}),
    ...(options?.allowAutoConsolidationInTests !== undefined
      ? { allowAutoConsolidationInTests: options.allowAutoConsolidationInTests }
      : {}),
  });
  adapter.mount();

  return {
    dir,
    store,
    server,
    host,
    adapter,
    cleanup: async () => {
      await adapter.dispose();
      await server.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Autonomous Background Global Consolidator, Guardrails, and Usage-Hit Wiring", () => {
  it("1. Zero-LLM noop_clean skip when doctor.needs_consolidation === false", async () => {
    const fixedNow = Date.UTC(2026, 3, 15, 12, 0, 0);
    const h = await createTestHarness({ now: () => fixedNow });
    try {
      await h.store.create({
        kind: "preference",
        scope: "global",
        pinned: true,
        title: "Clean preference",
        content: "Keep responses concise.",
        force: true,
      });

      const res = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
      });

      assert.equal(res.status, "noop_clean");
      assert.equal(res.clustersPresented, 0);
      assert.equal(h.host.llmCalls.length, 0, "Clean DB must incur ZERO LLM calls");

      const state = h.adapter.getConsolidatorState();
      assert.equal(state.lastDoctorAt, fixedNow);
      assert.equal(state.lastSummary?.status, "noop_clean");

      const onDisk = JSON.parse(
        fs.readFileSync(path.join(h.dir, "consolidator-state.json"), "utf8"),
      ) as ConsolidatorState;
      assert.equal(onDisk.lastDoctorAt, fixedNow);
      assert.equal(onDisk.lastSummary?.status, "noop_clean");
    } finally {
      await h.cleanup();
    }
  });

  it("2. Autonomous near-duplicate merge stamps litemem-consolidator-YYYY-MM-DD and supports lossless restore rollback", async () => {
    const fixedNow = Date.UTC(2026, 4, 2, 10, 0, 0);
    const expectedSession = formatConsolidatorSessionId(fixedNow);
    assert.equal(expectedSession, "litemem-consolidator-2026-05-02");

    const h = await createTestHarness({ now: () => fixedNow });
    try {
      const m1 = await h.store.create({
        kind: "experience",
        scope: "repo:alpha",
        title: "SQLite busy timeout note [DUP_1]",
        content: "Always configure PRAGMA busy_timeout = 5000 [DUP_1].",
        force: true,
      });
      const m2 = await h.store.create({
        kind: "experience",
        scope: "global",
        title: "SQLite busy timeout duplicate [DUP_2]",
        content: "Set busy_timeout to 5000ms and WAL mode [DUP_2].",
        force: true,
      });

      let round = 0;
      h.host.llmHandler = () => {
        round++;
        if (round === 1) {
          return makeToolCallTurn([
            {
              id: "call_merge",
              name: "memory_update",
              args: {
                id: m1.memory!.id,
                content: "Always configure WAL mode and PRAGMA busy_timeout = 5000 [DUP_1].",
                replaces: [m2.memory!.id],
                expected_updated_at: m1.memory!.updated_at,
                reason: "Merged duplicate SQLite WAL/busy_timeout notes",
              },
            },
          ]);
        }
        return makeStopTurn("Merged near-duplicate SQLite notes.");
      };

      const res = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
      });

      assert.equal(res.status, "completed");
      assert.equal(res.sourceSession, expectedSession);
      assert.deepEqual(res.updatedIds, [m1.memory!.id]);
      assert.deepEqual(res.supersededIds, [m2.memory!.id]);
      assert.equal(res.writesUsed, 1);

      // Verify only the 5 memory tools were exposed to LLM (zero host/fs/shell tools)
      assert.deepEqual(
        h.host.llmCalls[0]!.tools?.map((t) => t.name),
        ["memory_search", "memory_get", "memory_create", "memory_update", "memory_delete"],
      );

      // Verify source_session attribution in SQLite & revisions
      const updatedM1 = h.store.getById(m1.memory!.id)!;
      assert.equal(updatedM1.source_session, expectedSession);
      const supM2 = h.store.getById(m2.memory!.id)!;
      assert.equal(supM2.status, "superseded");
      assert.equal(supM2.superseded_by, m1.memory!.id);
      const m2Revs = h.store.getRevisions(m2.memory!.id);
      assert.equal(m2Revs[m2Revs.length - 1]!.source_session, expectedSession);

      // Lossless rollback via LiteMemClient.restoreMemory() restores superseded m2 back to active
      const restored = await h.adapter.client.restoreMemory(m2.memory!.id, "rollback consolidator merge");
      assert.equal(restored.status, "restored");
      assert.equal(restored.memory.status, "active");
      assert.equal(restored.memory.superseded_by, null);
      assert.equal(h.store.getById(m2.memory!.id)!.status, "active");
    } finally {
      await h.cleanup();
    }
  });

  it("3. Autonomous experience->skill promotion & skill absorption enforces code-level memory_get(id) prerequisite before updating existing skill", async () => {
    const fixedNow = Date.UTC(2026, 4, 3, 8, 0, 0);
    const h = await createTestHarness({ now: () => fixedNow });
    try {
      // Cluster A: 3 same-scope experiences for promote_new
      const longBody = "Verified cluster debugging steps with exact flags and checks. ".repeat(4);
      const p1 = await h.store.create({
        kind: "experience",
        scope: "repo:gpu",
        title: "NCCL hang check 1 [PROMO_A]",
        content: `${longBody} [PROMO_A]`,
        force: true,
      });
      const p2 = await h.store.create({
        kind: "experience",
        scope: "repo:gpu",
        title: "NCCL hang check 2 [PROMO_B]",
        content: `${longBody} [PROMO_B]`,
        force: true,
      });
      const p3 = await h.store.create({
        kind: "experience",
        scope: "repo:gpu",
        title: "NCCL hang check 3 [PROMO_C]",
        content: `${longBody} [PROMO_C]`,
        force: true,
      });

      // Cluster B: existing skill + 2 compatible experiences for absorb_into_skill
      const skill = await h.store.create({
        kind: "skill",
        scope: "global",
        title: "Release Runbook [SKILL_BASE]",
        content: "# Release Runbook\n## Step 1\nRun npm test.\n## Step 2\nTag release.\n[SKILL_BASE]",
        force: true,
      });
      const se1 = await h.store.create({
        kind: "experience",
        scope: "global",
        title: "Release gotcha 1 [SKILL_EXP_1]",
        content: "Always check npm pack dry-run before tagging [SKILL_EXP_1].",
        force: true,
      });
      const se2 = await h.store.create({
        kind: "experience",
        scope: "repo:gpu",
        title: "Release gotcha 2 [SKILL_EXP_2]",
        content: "Verify git status is clean before tagging [SKILL_EXP_2].",
        force: true,
      });

      const observedToolResults: Array<{ callId: string; parsed: Record<string, unknown> }> = [];
      let round = 0;
      h.host.llmHandler = (options) => {
        round++;
        for (const msg of options.messages) {
          if (msg.role === "tool" && msg.toolCallId) {
            const textBlock = msg.content.find((b) => b.type === "text") as { text?: string } | undefined;
            if (textBlock?.text && !observedToolResults.some((r) => r.callId === msg.toolCallId)) {
              try {
                observedToolResults.push({
                  callId: msg.toolCallId,
                  parsed: JSON.parse(textBlock.text) as Record<string, unknown>,
                });
              } catch {
                // ignore non-json
              }
            }
          }
        }

        if (round === 1) {
          // Attempt blind update on existing skill BEFORE memory_get -> MUST be hard-rejected!
          // Also promote p1..p3 into a new skill
          return makeToolCallTurn([
            {
              id: "call_blind_skill_update",
              name: "memory_update",
              args: {
                id: skill.memory!.id,
                content: "# Release Runbook\nShortened blindly!",
                replaces: [se1.memory!.id, se2.memory!.id],
                expected_updated_at: skill.memory!.updated_at,
              },
            },
            {
              id: "call_promote_new",
              name: "memory_update",
              args: {
                id: p1.memory!.id,
                kind: "skill",
                title: "NCCL Hang Debugging SOP",
                content: "# NCCL Hang Debugging\n## Checks\n1. Enable NCCL_DEBUG=INFO\n2. Check heartbeat\n3. Verify fabric",
                replaces: [p2.memory!.id, p3.memory!.id],
                expected_updated_at: p1.memory!.updated_at,
              },
            },
          ]);
        }
        if (round === 2) {
          // Now call memory_get on the skill first
          return makeToolCallTurn([
            {
              id: "call_get_skill",
              name: "memory_get",
              args: { id: skill.memory!.id },
            },
          ]);
        }
        if (round === 3) {
          // Retry memory_update AFTER memory_get -> MUST succeed!
          return makeToolCallTurn([
            {
              id: "call_absorb_after_get",
              name: "memory_update",
              args: {
                id: skill.memory!.id,
                content:
                  "# Release Runbook\n## Step 1\nRun npm test.\n## Step 2\nVerify git status clean and npm pack --dry-run.\n## Step 3\nTag release.\n[SKILL_BASE]",
                replaces: [se1.memory!.id, se2.memory!.id],
                expected_updated_at: skill.memory!.updated_at,
              },
            },
          ]);
        }
        return makeStopTurn("Promoted NCCL SOP and absorbed release gotchas into Release Runbook.");
      };

      const res = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
      });

      assert.equal(res.status, "completed");
      assert.equal(res.guardrailRejections, 1, "Blind skill update must be hard-rejected once");

      const blindErr = observedToolResults.find((r) => r.callId === "call_blind_skill_update");
      assert.equal(blindErr?.parsed["error"], "GUARDRAIL_SKILL_GET_REQUIRED");

      // Both promote_new and absorb_into_skill succeeded cleanly
      assert.equal(h.store.getById(p1.memory!.id)!.kind, "skill");
      assert.equal(h.store.getById(p2.memory!.id)!.status, "superseded");
      assert.equal(h.store.getById(p3.memory!.id)!.status, "superseded");

      const updatedSkill = h.store.getById(skill.memory!.id)!;
      assert.match(updatedSkill.content, /npm pack --dry-run/);
      assert.equal(h.store.getById(se1.memory!.id)!.status, "superseded");
      assert.equal(h.store.getById(se2.memory!.id)!.status, "superseded");

      // Consolidator memory_get MUST NOT inflate skill recall_count!
      assert.equal(updatedSkill.recall_count, 0);
    } finally {
      await h.cleanup();
    }
  });

  it("4. Allows deleting doctor-allowlisted cold stale unpinned fact and restores cleanly", async () => {
    const fixedNow = Date.UTC(2026, 4, 4, 9, 0, 0);
    const h = await createTestHarness({ now: () => fixedNow });
    try {
      const staleFact = await h.store.create({
        kind: "fact",
        scope: "global",
        title: "Old staging IP",
        content: "Temporary staging IP was 10.20.30.40.",
        force: true,
      });
      const oldTs = Date.now() - 120 * 86_400_000;
      h.store.db
        .prepare("UPDATE memories SET created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
        .run(oldTs, oldTs, oldTs, staleFact.memory!.id);

      let round = 0;
      h.host.llmHandler = () => {
        round++;
        if (round === 1) {
          return makeToolCallTurn([
            {
              id: "call_del_stale",
              name: "memory_delete",
              args: {
                id: staleFact.memory!.id,
                reason: "Obsolete staging IP (>120d unreferenced)",
                expected_updated_at: oldTs,
              },
            },
          ]);
        }
        return makeStopTurn("Deleted stale staging IP fact.");
      };

      const res = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.deletedIds, [staleFact.memory!.id]);
      assert.equal(res.deletesUsed, 1);
      assert.equal(res.writesUsed, 1);
      assert.equal(h.store.getById(staleFact.memory!.id)!.status, "deleted");

      const restored = await h.adapter.client.restoreMemory(staleFact.memory!.id, "still needed");
      assert.equal(restored.memory.status, "active");
    } finally {
      await h.cleanup();
    }
  });

  it("5. Adversarial code-level guardrails hard-reject protected deletes, unpinning, superseding pinned into unpinned, host tools, and blast-radius caps (+ reasoningEffort capability guard)", async () => {
    const fixedNow = Date.UTC(2026, 4, 5, 10, 0, 0);
    const h = await createTestHarness({
      now: () => fixedNow,
      maxDeletesPerRun: 2,
      maxWritesPerRun: 3,
    });
    try {
      const pinnedFact = await h.store.create({
        kind: "fact",
        scope: "global",
        pinned: true,
        title: "Pinned production fact",
        content: "Never delete or unpin this pinned fact.",
        force: true,
      });
      const unpinnedPref = await h.store.create({
        kind: "preference",
        scope: "global",
        pinned: false,
        title: "Style preference",
        content: "Prefer explicit return types.",
        force: true,
      });
      const skill = await h.store.create({
        kind: "skill",
        scope: "global",
        title: "Deploy SOP",
        content: "# Deploy\nRun deploy script.",
        force: true,
      });
      const exp = await h.store.create({
        kind: "experience",
        scope: "global",
        title: "Orphan experience",
        content: "Orphan experience cannot be deleted.",
        force: true,
      });
      const freshFact = await h.store.create({
        kind: "fact",
        scope: "global",
        title: "Fresh active fact",
        content: "Not stale and not dead path.",
        force: true,
      });

      // Create 3 allowlisted cold stale facts to test maxDeletesPerRun=2 and maxWritesPerRun=3
      const oldTs = Date.now() - 120 * 86_400_000;
      const staleIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const f = await h.store.create({
          kind: "fact",
          scope: "global",
          title: `Stale fact ${i}`,
          content: `Obsolete temp fact #${i}.`,
          force: true,
        });
        h.store.db
          .prepare("UPDATE memories SET created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
          .run(oldTs, oldTs, oldTs, f.memory!.id);
        staleIds.push(f.memory!.id);
      }

      // Also test reactive UNSUPPORTED_REASONING_EFFORT retry before any write
      let streamAttempts = 0;
      const resultsByCallId = new Map<string, Record<string, unknown>>();
      const captureToolResults = (msgs: readonly DshMessage[]): void => {
        for (const msg of msgs) {
          if (msg.role === "tool" && msg.toolCallId && !resultsByCallId.has(msg.toolCallId)) {
            const tb = msg.content.find((b) => b.type === "text") as { text?: string } | undefined;
            if (tb?.text) {
              const jsonPart = tb.text.split("\n\n[")[0] ?? tb.text;
              try {
                resultsByCallId.set(msg.toolCallId, JSON.parse(jsonPart) as Record<string, unknown>);
              } catch {
                // ignore
              }
            }
          }
        }
      };

      let toolRound = 0;
      h.host.llmHandler = (options) => {
        streamAttempts++;
        captureToolResults(options.messages);

        // First call fails with UNSUPPORTED_REASONING_EFFORT -> must retry cleanly without reasoningEffort
        if (streamAttempts === 1) {
          assert.equal(options.reasoningEffort, "high");
          return (async function* () {
            yield {
              type: "finish",
              reason: {
                kind: "error",
                failure: {
                  code: "UNSUPPORTED_REASONING_EFFORT",
                  message: "Model does not support reasoningEffort=high",
                },
              },
            };
          })();
        }

        // Subsequent calls must omit reasoningEffort
        assert.equal(options.reasoningEffort, undefined);

        toolRound++;
        if (toolRound === 1) {
          // Throw every adversarial guardrail violation at once!
          return makeToolCallTurn([
            { id: "adv_host_tool", name: "run_command", args: { cmd: "rm -rf /" } },
            { id: "adv_del_pinned", name: "memory_delete", args: { id: pinnedFact.memory!.id } },
            { id: "adv_del_pref", name: "memory_delete", args: { id: unpinnedPref.memory!.id } },
            { id: "adv_del_skill", name: "memory_delete", args: { id: skill.memory!.id } },
            { id: "adv_del_exp", name: "memory_delete", args: { id: exp.memory!.id } },
            { id: "adv_del_non_allowlisted", name: "memory_delete", args: { id: freshFact.memory!.id } },
            {
              id: "adv_unpin",
              name: "memory_update",
              args: { id: pinnedFact.memory!.id, pinned: false },
            },
            {
              id: "adv_supersede_pinned_unpinned",
              name: "memory_update",
              args: {
                id: freshFact.memory!.id,
                content: "Trying to absorb pinned into unpinned",
                replaces: [pinnedFact.memory!.id],
              },
            },
          ]);
        }

        if (toolRound === 2) {
          // Exercise blast radius caps: maxDeletesPerRun=2 (3rd delete rejected) & maxWritesPerRun=3 (4th write rejected)
          return makeToolCallTurn([
            { id: "ok_del_1", name: "memory_delete", args: { id: staleIds[0]! } },
            { id: "ok_del_2", name: "memory_delete", args: { id: staleIds[1]! } },
            { id: "cap_del_3", name: "memory_delete", args: { id: staleIds[2]! } },
            {
              id: "ok_write_3",
              name: "memory_update",
              args: { id: freshFact.memory!.id, content: "Third allowed write succeeds." },
            },
            {
              id: "cap_write_4",
              name: "memory_create",
              args: {
                kind: "fact",
                scope: "global",
                title: "Fourth write blocked",
                content: "Should be blocked by maxWritesPerRun=3.",
                force: true,
              },
            },
          ]);
        }

        return makeStopTurn("Wrapped up cleanly after guardrail boundaries.");
      };

      const res = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "custom", model: "custom-model", reasoningEffort: "high" },
      });

      assert.equal(res.status, "completed");
      assert.equal(res.deletesUsed, 2);
      assert.equal(res.writesUsed, 3);
      assert.equal(res.guardrailRejections, 10);

      // Verify exact structured guardrail error codes
      assert.equal(resultsByCallId.get("adv_host_tool")?.["error"], "FORBIDDEN");
      assert.equal(resultsByCallId.get("adv_del_pinned")?.["error"], "GUARDRAIL_PINNED_PROTECTED");
      assert.equal(resultsByCallId.get("adv_del_pref")?.["error"], "GUARDRAIL_PROTECTED_KIND");
      assert.equal(resultsByCallId.get("adv_del_skill")?.["error"], "GUARDRAIL_PROTECTED_KIND");
      assert.equal(resultsByCallId.get("adv_del_exp")?.["error"], "GUARDRAIL_PROTECTED_KIND");
      assert.equal(
        resultsByCallId.get("adv_del_non_allowlisted")?.["error"],
        "GUARDRAIL_DELETE_NOT_ALLOWLISTED",
      );
      assert.equal(resultsByCallId.get("adv_unpin")?.["error"], "GUARDRAIL_UNPIN_FORBIDDEN");
      assert.equal(
        resultsByCallId.get("adv_supersede_pinned_unpinned")?.["error"],
        "GUARDRAIL_SUPERSEDE_PINNED_FORBIDDEN",
      );
      assert.equal(resultsByCallId.get("cap_del_3")?.["error"], "GUARDRAIL_DELETE_CAP_EXCEEDED");
      assert.equal(resultsByCallId.get("cap_write_4")?.["error"], "GUARDRAIL_WRITE_CAP_EXCEEDED");

      // Verify zero protected memories were damaged
      assert.equal(h.store.getById(pinnedFact.memory!.id)!.status, "active");
      assert.equal(h.store.getById(pinnedFact.memory!.id)!.pinned, true);
      assert.equal(h.store.getById(unpinnedPref.memory!.id)!.status, "active");
      assert.equal(h.store.getById(skill.memory!.id)!.status, "active");
      assert.equal(h.store.getById(exp.memory!.id)!.status, "active");
      assert.equal(h.store.getById(freshFact.memory!.id)!.status, "active");
      assert.equal(h.store.getById(staleIds[0]!)!.status, "deleted");
      assert.equal(h.store.getById(staleIds[1]!)!.status, "deleted");
      assert.equal(h.store.getById(staleIds[2]!)!.status, "active");
    } finally {
      await h.cleanup();
    }
  });

  it("6. Read Watcher injection & Main memory_get report usage hits incrementing recall_count without mutating updated_at", async () => {
    const h = await createTestHarness();
    try {
      const mWatch = await h.store.create({
        kind: "experience",
        scope: "global",
        title: "Read Watcher target [WATCH_HIT]",
        applies_when: "debugging watcher usage tracking",
        content: "Watch out for silent timeout pitfall [WATCH_HIT].",
        keywords: "watchhit timeout",
        force: true,
      });
      const initialUpdatedAt = mWatch.memory!.updated_at;

      const session = new MockSession("sess-usage-1", h.dir);
      const agent: DshAgentLike = {
        id: "agent-1",
        status: "running",
        session,
        options: { provider: "openai", model: "gpt-6.3-astra" },
        ctx: h.host.ctx,
        inject: (msg) => session.push(msg),
      };

      // Step A: Main Agent calls memory_get tool -> increments recall_count via ?track_hit=1 without touching updated_at
      const memoryGetTool = h.host.registeredTools.get("memory_get")!;
      assert.ok(memoryGetTool);
      const getOut = (await memoryGetTool.execute(
        { id: mWatch.memory!.id },
        { agent },
      )) as { found: boolean; memory: { recall_count: number; updated_at: number } };
      assert.equal(getOut.found, true);
      assert.equal(getOut.memory.recall_count, 1);
      assert.equal(getOut.memory.updated_at, initialUpdatedAt);

      // Step B: Simulate Read Watcher finding & injecting mWatch on pre-step (`source === "fork-watcher"`)
      const mWatch2 = await h.store.create({
        kind: "fact",
        scope: "global",
        title: "Second watcher target [WATCH_HIT]",
        content: "Critical port 9999 note [WATCH_HIT].",
        keywords: "port9999 watchhit",
        force: true,
      });
      const mWatch2InitialUpdatedAt = mWatch2.memory!.updated_at;

      // Seed snapshot via llm/stream tap and trigger watcher via tool error
      const unifiedSchemas = [...h.host.registeredTools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      h.host.emitLlmStreamTap({
        provider: "openai",
        model: "gpt-6.3-astra",
        sessionId: session.id,
        messages: [],
        tools: unifiedSchemas,
      });

      session.push({
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "Help me inspect server ports." }],
      });

      let watcherStep = 0;
      h.host.llmHandler = (opts) => {
        if (opts.purpose === "litemem-recall-gate") {
          return makeStopTurn('{"selected_ids":[]}');
        }
        watcherStep++;
        if (watcherStep === 1) {
          return makeToolCallTurn([
            {
              id: "w_search",
              name: "memory_search",
              args: { query: "port9999 watchhit" },
            },
          ]);
        }
        return makeStopTurn(JSON.stringify({ selected_ids: [mWatch2.memory!.id] }));
      };

      // Begin turn via pre-step (so turnEpoch is active)
      await h.host.runPreStep({
        agent,
        messages: [{ id: "u1", role: "user", content: [{ type: "text", text: "Checking ports" }] }],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });

      // Emit a failed tool/result to launch Read Watcher
      h.host.emitSessionEvent(session, {
        type: "tool/result",
        data: {
          name: "run_command",
          error: { reason: "connection refused on port 9999" },
          message: { role: "tool", content: [{ type: "text", text: "connection refused" }], isError: true },
        },
      });

      await h.adapter.flushSession(session.id);

      // Next pre-step consumes pendingWatcherInjection and fire-and-forget reports usage hits!
      const preStep2 = await h.host.runPreStep({
        agent,
        messages: [],
        turn: 1,
        step: 2,
        signal: new AbortController().signal,
      });
      assert.equal(preStep2.kind, "enter");
      assert.ok(
        preStep2.messages.some((m) =>
          m.content.some((b) => b.type === "text" && String(b["text"]).includes(mWatch2.memory!.id)),
        ),
      );

      // Wait briefly for fire-and-forget POST /v1/usage-hits to land, then flush & verify DB
      await new Promise((r) => setTimeout(r, 40));
      await h.store.flushUsageHits();

      const afterM1 = h.store.getById(mWatch.memory!.id)!;
      assert.equal(afterM1.recall_count, 1);
      assert.equal(afterM1.updated_at, initialUpdatedAt);

      const afterM2 = h.store.getById(mWatch2.memory!.id)!;
      assert.equal(afterM2.recall_count, 1);
      assert.equal(afterM2.updated_at, mWatch2InitialUpdatedAt);
      assert.ok(afterM2.last_recalled_at > 0);
    } finally {
      await h.cleanup();
    }
  });

  it("7. Enforces trigger cooldown, write-threshold scheduling, single-flight guard, and state persistence across restarts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-consolidator-sched-"));
    const dbPath = path.join(dir, "litemem.db");
    const statePath = path.join(dir, "consolidator-state.json");
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new DeterministicTagEmbedding(),
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const client = new LiteMemClient({ baseUrl: server.url });

    try {
      let currentNow = Date.UTC(2026, 4, 10, 0, 0, 0);
      const minIntervalMs = 24 * 3_600_000;
      const weeklyIntervalMs = 7 * 24 * 3_600_000;

      const c1 = new GlobalConsolidator({
        client,
        statePath,
        enableAutoConsolidation: true,
        minIntervalMs,
        weeklyIntervalMs,
        writeThreshold: 3,
        maxClustersPerRun: 5,
        maxDeletesPerRun: 3,
        maxWritesPerRun: 10,
        now: () => currentNow,
      });

      // Brand-new state (lastDoctorAt = 0): weekly trigger is due
      assert.equal(c1.shouldAutoTrigger(currentNow), "auto_weekly");
      const r1 = await c1.run({ trigger: "auto_weekly" });
      assert.equal(r1.status, "noop_clean");

      // Immediately after clean doctor check: neither threshold nor weekly is due
      assert.equal(c1.shouldAutoTrigger(currentNow), null);

      // Record 2 writes (< threshold 3) and advance 25h -> still NOT due
      c1.recordWrites(2);
      currentNow += 25 * 3_600_000;
      assert.equal(c1.shouldAutoTrigger(currentNow), null);

      // Reload state from disk into a fresh GlobalConsolidator instance (simulating DSH restart)
      const c2 = new GlobalConsolidator({
        client,
        statePath,
        enableAutoConsolidation: true,
        minIntervalMs,
        weeklyIntervalMs,
        writeThreshold: 3,
        maxClustersPerRun: 5,
        maxDeletesPerRun: 3,
        maxWritesPerRun: 10,
        now: () => currentNow,
      });
      assert.equal(c2.getState().writesSinceLastRun, 2);

      // 3rd write hits writeThreshold=3 and elapsed >= 24h -> triggers auto_threshold!
      c2.recordWrites(1);
      assert.equal(c2.shouldAutoTrigger(currentNow), "auto_threshold");
      const r2 = await c2.run({ trigger: "auto_threshold" });
      assert.equal(r2.status, "noop_clean");
      assert.equal(c2.getState().writesSinceLastRun, 0);
      assert.equal(c2.getState().lastRunAt, currentNow);

      // Within 24h cooldown, even 5 new writes MUST NOT trigger threshold consolidation!
      c2.recordWrites(5);
      currentNow += 2 * 3_600_000;
      assert.equal(c2.shouldAutoTrigger(currentNow), null);

      // After 24h passes, threshold trigger fires again
      currentNow += 23 * 3_600_000;
      assert.equal(c2.shouldAutoTrigger(currentNow), "auto_threshold");

      // Reset writes and advance 7 days -> weekly trigger fires
      await c2.run({ trigger: "auto_threshold" });
      assert.equal(c2.shouldAutoTrigger(currentNow), null);
      currentNow += weeklyIntervalMs;
      assert.equal(c2.shouldAutoTrigger(currentNow), "auto_weekly");

      // Single-flight protection: concurrent second run skips immediately
      const slowClient = new LiteMemClient({
        baseUrl: server.url,
        fetchImpl: async (input, init) => {
          await new Promise((r) => setTimeout(r, 40));
          return globalThis.fetch(input, init);
        },
      });
      const cSingle = new GlobalConsolidator({
        client: slowClient,
        statePath: null,
        enableAutoConsolidation: true,
        minIntervalMs,
        weeklyIntervalMs,
        writeThreshold: 3,
        maxClustersPerRun: 5,
        maxDeletesPerRun: 3,
        maxWritesPerRun: 10,
        now: () => currentNow,
      });
      const pFirst = cSingle.run({ trigger: "manual" });
      const pSecond = cSingle.run({ trigger: "manual" });
      const [firstRes, secondRes] = await Promise.all([pFirst, pSecond]);
      assert.equal(firstRes.status, "noop_clean");
      assert.equal(secondRes.status, "skipped");
    } finally {
      await server.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("8. Regression: blocks non-boolean pinned coercion (null/0/empty) and prevents TOCTOU unpinned supersession & deletion atomically", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-consolidator-toctou-"));
    const dbPath = path.join(dir, "litemem.db");
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new DeterministicTagEmbedding(),
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      // Seed:
      // - memA & memB: near-duplicate experiences, both initially unpinned
      // - pinnedTarget: pinned preference
      // - staleFact: unpinned cold stale fact (allowlisted by doctor)
      const memA = await store.create({
        kind: "experience",
        scope: "global",
        pinned: false,
        title: "TOCTOU survivor A [DUP_1]",
        content: "Original A content [DUP_1].",
        force: true,
      });
      const memB = await store.create({
        kind: "experience",
        scope: "global",
        pinned: false,
        title: "TOCTOU replaced B [DUP_2]",
        content: "Original B content [DUP_2].",
        force: true,
      });
      const pinnedTarget = await store.create({
        kind: "preference",
        scope: "global",
        pinned: true,
        title: "Pinned target for coercion test",
        content: "Must remain pinned.",
        force: true,
      });
      const staleFact = await store.create({
        kind: "fact",
        scope: "global",
        pinned: false,
        title: "TOCTOU stale fact",
        content: "Old fact that gets pinned concurrently right before DELETE.",
        force: true,
      });
      const oldTs = Date.now() - 120 * 86_400_000;
      store.db
        .prepare("UPDATE memories SET created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
        .run(oldTs, oldTs, oldTs, staleFact.memory!.id);

      // Custom fetchImpl simulates exact Web UI concurrent pin RIGHT AFTER consolidator's
      // pre-flight GET checks pass and RIGHT BEFORE PATCH /v1/memories/:A and DELETE /v1/memories/:staleFact!
      let injectedPatchRace = false;
      let injectedDeleteRace = false;
      const raceClient = new LiteMemClient({
        baseUrl: server.url,
        fetchImpl: async (input, init) => {
          const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "PATCH" && urlStr.endsWith(`/v1/memories/${memA.memory!.id}`) && !injectedPatchRace) {
            injectedPatchRace = true;
            // Concurrent Web UI pins B right in the TOCTOU window!
            store.db
              .prepare("UPDATE memories SET pinned = 1, updated_at = updated_at + 1 WHERE id = ?")
              .run(memB.memory!.id);
          }
          if (method === "DELETE" && urlStr.endsWith(`/v1/memories/${staleFact.memory!.id}`) && !injectedDeleteRace) {
            injectedDeleteRace = true;
            // Concurrent Web UI pins staleFact right in the TOCTOU window!
            store.db
              .prepare("UPDATE memories SET pinned = 1, updated_at = updated_at + 1 WHERE id = ?")
              .run(staleFact.memory!.id);
          }
          return globalThis.fetch(input, init);
        },
      });

      const consolidator = new GlobalConsolidator({
        client: raceClient,
        statePath: null,
        enableAutoConsolidation: true,
        minIntervalMs: 24 * 3_600_000,
        weeklyIntervalMs: 7 * 24 * 3_600_000,
        writeThreshold: 20,
        maxClustersPerRun: 5,
        maxDeletesPerRun: 3,
        maxWritesPerRun: 10,
      });

      const host = new MockHost();
      const resultsByCallId = new Map<string, Record<string, unknown>>();
      const captureToolResults = (msgs: readonly DshMessage[]): void => {
        for (const msg of msgs) {
          if (msg.role === "tool" && msg.toolCallId && !resultsByCallId.has(msg.toolCallId)) {
            const tb = msg.content.find((b) => b.type === "text") as { text?: string } | undefined;
            if (tb?.text) {
              const jsonPart = tb.text.split("\n\n[")[0] ?? tb.text;
              try {
                resultsByCallId.set(msg.toolCallId, JSON.parse(jsonPart) as Record<string, unknown>);
              } catch {
                // ignore
              }
            }
          }
        }
      };

      let round = 0;
      host.llmHandler = (options) => {
        captureToolResults(options.messages);
        round++;
        if (round === 1) {
          return makeToolCallTurn([
            // Blocker 1: non-boolean pinned bypass attempts (null, 0, "", "false")
            {
              id: "bad_pinned_null",
              name: "memory_update",
              args: { id: pinnedTarget.memory!.id, pinned: null },
            },
            {
              id: "bad_pinned_zero",
              name: "memory_update",
              args: { id: pinnedTarget.memory!.id, pinned: 0 },
            },
            {
              id: "bad_pinned_empty",
              name: "memory_update",
              args: { id: pinnedTarget.memory!.id, pinned: "" },
            },
            {
              id: "bad_create_pinned_str",
              name: "memory_create",
              args: { kind: "fact", title: "Bad", content: "Bad", pinned: "false" },
            },
            // Blocker 2a: TOCTOU race — B is unpinned at pre-check, gets pinned before PATCH commits!
            {
              id: "toctou_supersede_b",
              name: "memory_update",
              args: {
                id: memA.memory!.id,
                content: "Merged A+B unpinned",
                replaces: [memB.memory!.id],
                expected_updated_at: memA.memory!.updated_at,
              },
            },
            // Blocker 2b: TOCTOU race — staleFact is unpinned at pre-check, gets pinned before DELETE commits!
            {
              id: "toctou_delete_stale",
              name: "memory_delete",
              args: {
                id: staleFact.memory!.id,
                reason: "Stale fact delete racing with pin",
                expected_updated_at: oldTs,
              },
            },
          ]);
        }
        return makeStopTurn("All invalid/raced mutations safely rejected.");
      };

      const res = await consolidator.run({
        llm: host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });

      assert.equal(res.status, "completed");
      assert.equal(injectedPatchRace, true);
      assert.equal(injectedDeleteRace, true);
      assert.equal(res.writesUsed, 0);
      assert.equal(res.deletesUsed, 0);
      assert.equal(res.guardrailRejections, 6);

      assert.equal(resultsByCallId.get("bad_pinned_null")?.["error"], "INVALID_FIELD");
      assert.equal(resultsByCallId.get("bad_pinned_zero")?.["error"], "INVALID_FIELD");
      assert.equal(resultsByCallId.get("bad_pinned_empty")?.["error"], "INVALID_FIELD");
      assert.equal(resultsByCallId.get("bad_create_pinned_str")?.["error"], "INVALID_FIELD");
      assert.equal(resultsByCallId.get("toctou_supersede_b")?.["error"], "PINNED_PROTECTED");
      assert.equal(resultsByCallId.get("toctou_delete_stale")?.["error"], "PINNED_PROTECTED");

      // Zero partial writes & zero pinned loss!
      assert.equal(store.getById(pinnedTarget.memory!.id)!.pinned, true);
      assert.equal(store.getById(memA.memory!.id)!.content, "Original A content [DUP_1].");
      assert.equal(store.getById(memB.memory!.id)!.status, "active");
      assert.equal(store.getById(memB.memory!.id)!.pinned, true);
      assert.equal(store.getById(staleFact.memory!.id)!.status, "active");
      assert.equal(store.getById(staleFact.memory!.id)!.pinned, true);
    } finally {
      await server.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("9. Persists rolling newest-first run history across noop_clean, completed, skipped, and error runs, enforces 50-entry cap, and hydrates legacy v1 state", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-consolidator-history-"));
    const dbPath = path.join(dir, "litemem.db");
    const statePath = path.join(dir, "consolidator-state.json");
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new DeterministicTagEmbedding(),
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const client = new LiteMemClient({ baseUrl: server.url });

    try {
      // Part A: Legacy v1 state file (lastSummary present, NO history array on disk)
      const legacySummary: ConsolidatorRunSummary = {
        status: "error",
        trigger: "auto_weekly",
        sourceSession: "litemem-consolidator-2026-12-20",
        startedAt: Date.UTC(2026, 11, 20, 10, 0, 0),
        finishedAt: Date.UTC(2026, 11, 20, 10, 1, 0),
        clustersPresented: 5,
        createdIds: [],
        updatedIds: ["legacy-mem-1"],
        supersededIds: [],
        deletedIds: [],
        writesUsed: 1,
        deletesUsed: 0,
        guardrailRejections: 0,
        toolCallsExecuted: 10,
        summary: "Consolidation ended with status=timeout: Sidecar LLM loop timed out after 60000ms",
        error: "Sidecar LLM loop timed out after 60000ms",
      };
      fs.writeFileSync(
        statePath,
        JSON.stringify(
          {
            version: 1,
            lastRunAt: legacySummary.finishedAt,
            lastDoctorAt: legacySummary.finishedAt,
            writesSinceLastRun: 17,
            lastSummary: legacySummary,
          },
          null,
          2,
        ),
        "utf8",
      );

      let currentNow = Date.UTC(2026, 11, 21, 8, 0, 0);
      const makeConsolidator = (c: LiteMemClient = client): GlobalConsolidator =>
        new GlobalConsolidator({
          client: c,
          statePath,
          enableAutoConsolidation: true,
          minIntervalMs: 24 * 3_600_000,
          weeklyIntervalMs: 7 * 24 * 3_600_000,
          writeThreshold: 20,
          maxClustersPerRun: 5,
          maxDeletesPerRun: 3,
          maxWritesPerRun: 10,
          now: () => currentNow,
        });

      const cLegacy = makeConsolidator();
      const hydrated = cLegacy.getState();
      assert.equal(hydrated.history?.length, 1);
      assert.deepEqual(hydrated.history?.[0], legacySummary);
      assert.deepEqual(hydrated.lastSummary, legacySummary);

      // Mutating returned getState() history/arrays MUST NOT affect internal state
      hydrated.history![0]!.updatedIds.push("mutated-id");
      hydrated.history!.push(legacySummary);
      hydrated.lastSummary!.updatedIds.push("mutated-last");
      assert.equal(cLegacy.getState().history?.length, 1);
      assert.deepEqual(cLegacy.getState().history?.[0]!.updatedIds, ["legacy-mem-1"]);
      assert.deepEqual(cLegacy.getState().lastSummary?.updatedIds, ["legacy-mem-1"]);

      // Part B: noop_clean run prepends onto hydrated legacy history
      currentNow += 1_000;
      const noopRes = await cLegacy.run({ trigger: "manual" });
      assert.equal(noopRes.status, "noop_clean");

      // Part C: seed near-duplicates -> missing LLM route records skipped run in history
      const dup1 = await store.create({
        kind: "experience",
        scope: "global",
        title: "History dup 1 [DUP_1]",
        content: "Body dup 1 [DUP_1].",
        force: true,
      });
      const dup2 = await store.create({
        kind: "experience",
        scope: "global",
        title: "History dup 2 [DUP_2]",
        content: "Body dup 2 [DUP_2].",
        force: true,
      });
      currentNow += 1_000;
      const noRouteRes = await cLegacy.run({ trigger: "manual" });
      assert.equal(noRouteRes.status, "skipped");

      // Part D: completed run merging dup1/dup2 prepends onto history
      const host = new MockHost();
      let round = 0;
      host.llmHandler = () => {
        round++;
        if (round === 1) {
          return makeToolCallTurn([
            {
              id: "call_hist_merge",
              name: "memory_update",
              args: {
                id: dup1.memory!.id,
                content: "Merged history dup [DUP_1].",
                replaces: [dup2.memory!.id],
                expected_updated_at: dup1.memory!.updated_at,
                reason: "Merged in history test",
              },
            },
          ]);
        }
        return makeStopTurn("Merged duplicates cleanly.");
      };
      currentNow += 1_000;
      const completedRes = await cLegacy.run({
        llm: host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "auto_threshold",
      });
      assert.equal(completedRes.status, "completed");

      // Part E: error run (doctor HTTP failure) prepends onto history
      const brokenClient = new LiteMemClient({
        baseUrl: server.url,
        fetchImpl: async () => {
          throw new Error("Simulated daemon unreachable");
        },
      });
      const cErr = makeConsolidator(brokenClient);
      currentNow += 1_000;
      const errRes = await cErr.run({ trigger: "auto_weekly" });
      assert.equal(errRes.status, "error");

      // Verify newest-first order in memory AND persisted on disk across restart
      const cReloaded = makeConsolidator();
      const reloadedState = cReloaded.getState();
      assert.equal(reloadedState.history?.length, 5);
      assert.deepEqual(
        reloadedState.history?.map((h) => h.status),
        ["error", "completed", "skipped", "noop_clean", "error"],
      );
      assert.equal(reloadedState.lastSummary?.status, "error");
      assert.match(reloadedState.lastSummary?.error ?? "", /Simulated daemon unreachable/);
      assert.deepEqual(reloadedState.history?.[1]?.updatedIds, [dup1.memory!.id]);
      assert.deepEqual(reloadedState.history?.[1]?.supersededIds, [dup2.memory!.id]);
      assert.deepEqual(reloadedState.history?.[4], legacySummary);

      const onDisk = JSON.parse(fs.readFileSync(statePath, "utf8")) as ConsolidatorState;
      assert.equal(onDisk.history?.length, 5);
      assert.deepEqual(
        onDisk.history?.map((h) => h.status),
        ["error", "completed", "skipped", "noop_clean", "error"],
      );

      // Part F: Enforce DEFAULT_CONSOLIDATOR_HISTORY_LIMIT (50) cap
      assert.equal(DEFAULT_CONSOLIDATOR_HISTORY_LIMIT, 50);
      for (let i = 0; i < 52; i++) {
        currentNow += 1_000;
        const r = await cReloaded.run({ trigger: "manual" });
        assert.equal(r.status, "noop_clean");
      }
      const cappedState = cReloaded.getState();
      assert.equal(cappedState.history?.length, 50);
      assert.equal(cappedState.history?.[0]?.finishedAt, currentNow);
      assert.equal(cappedState.history?.[49]?.finishedAt, currentNow - 49 * 1_000);
      assert.equal(cappedState.lastSummary?.finishedAt, currentNow);

      const cappedDisk = JSON.parse(fs.readFileSync(statePath, "utf8")) as ConsolidatorState;
      assert.equal(cappedDisk.history?.length, 50);

      // Part G: Corrupt/oversized on-disk history is safely filtered and capped on read
      const dirtyEntries: unknown[] = [
        null,
        "bad-entry",
        { status: "unknown_status", trigger: "manual" },
        ...Array.from({ length: 60 }, (_, idx) => ({
          ...legacySummary,
          startedAt: 1000 + idx,
          finishedAt: 2000 + idx,
          summary: `Entry #${idx}`,
        })),
      ];
      fs.writeFileSync(
        statePath,
        JSON.stringify(
          {
            version: 1,
            lastRunAt: 0,
            lastDoctorAt: 0,
            writesSinceLastRun: 0,
            lastSummary: legacySummary,
            history: dirtyEntries,
          },
          null,
          2,
        ),
        "utf8",
      );
      const cClean = makeConsolidator();
      const cleanedState = cClean.getState();
      assert.equal(cleanedState.history?.length, 50);
      assert.equal(cleanedState.history?.[0]?.summary, "Entry #0");
      assert.equal(cleanedState.history?.[49]?.summary, "Entry #49");
    } finally {
      await server.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("10. Widens DEFAULT_CONSOLIDATE_TIMEOUT_MS to 180_000 and resolves consolidateTimeoutMs / LITEMEM_CONSOLIDATE_TIMEOUT_MS cleanly", () => {
    assert.equal(DEFAULT_CONSOLIDATE_TIMEOUT_MS, 180_000);
    assert.equal(MAX_CONSOLIDATE_TIMEOUT_MS, 600_000);
    assert.equal(DEFAULT_LITEMEM_DSH_CONFIG.consolidateTimeoutMs, 180_000);

    // Default when neither input nor env is set
    assert.equal(resolveAdapterConfig({}, {}).consolidateTimeoutMs, 180_000);

    // Honors LITEMEM_CONSOLIDATE_TIMEOUT_MS env var
    assert.equal(
      resolveAdapterConfig({}, { LITEMEM_CONSOLIDATE_TIMEOUT_MS: "240000" }).consolidateTimeoutMs,
      240_000,
    );
    assert.equal(
      resolveAdapterConfig({}, { LITEMEM_CONSOLIDATE_TIMEOUT_MS: " 90000 " }).consolidateTimeoutMs,
      90_000,
    );

    // Explicit input.consolidateTimeoutMs takes precedence over env var
    assert.equal(
      resolveAdapterConfig(
        { consolidateTimeoutMs: 120_000 },
        { LITEMEM_CONSOLIDATE_TIMEOUT_MS: "240000" },
      ).consolidateTimeoutMs,
      120_000,
    );

    // Ignores invalid env values (falls back to default 180_000)
    for (const invalid of ["not-a-number", "", "   ", "0", "-5000", "NaN", "Infinity"]) {
      assert.equal(
        resolveAdapterConfig({}, { LITEMEM_CONSOLIDATE_TIMEOUT_MS: invalid }).consolidateTimeoutMs,
        180_000,
        `Invalid LITEMEM_CONSOLIDATE_TIMEOUT_MS=${JSON.stringify(invalid)} must be ignored`,
      );
    }

    // Ignores invalid input values and falls back to valid env or default
    assert.equal(
      resolveAdapterConfig(
        { consolidateTimeoutMs: 0 },
        { LITEMEM_CONSOLIDATE_TIMEOUT_MS: "150000" },
      ).consolidateTimeoutMs,
      150_000,
    );
    assert.equal(
      resolveAdapterConfig({ consolidateTimeoutMs: -100 }, {}).consolidateTimeoutMs,
      180_000,
    );
    assert.equal(
      resolveAdapterConfig({ consolidateTimeoutMs: Number.NaN }, {}).consolidateTimeoutMs,
      180_000,
    );

    // Safely clamps excessively large values to MAX_CONSOLIDATE_TIMEOUT_MS (600_000)
    assert.equal(
      resolveAdapterConfig({}, { LITEMEM_CONSOLIDATE_TIMEOUT_MS: "999999999" }).consolidateTimeoutMs,
      600_000,
    );
    assert.equal(
      resolveAdapterConfig({ consolidateTimeoutMs: 900_000 }, {}).consolidateTimeoutMs,
      600_000,
    );
  });

  it("11. Wires consolidateTimeoutMs into GlobalConsolidator, renews writer lease at <= ttl/3 across multi-TTL runs, and cleans up on timeout & abortActive", async () => {
    const leaseManager = new WriterLeaseManager({ minTtlMs: 30 });
    const h = await createTestHarness({
      consolidateTimeoutMs: 90,
      writerLeaseTtlMs: 90,
      leaseManager,
    });
    try {
      // Seed near-duplicates so doctor triggers LLM consolidation
      const m1 = await h.store.create({
        kind: "experience",
        scope: "global",
        title: "Timeout wiring dup 1 [DUP_1]",
        content: "Timeout test body 1 [DUP_1].",
        force: true,
      });
      await h.store.create({
        kind: "experience",
        scope: "global",
        title: "Timeout wiring dup 2 [DUP_2]",
        content: "Timeout test body 2 [DUP_2].",
        force: true,
      });

      // Part A: Adapter forwards consolidateTimeoutMs=90ms -> stalls time out cleanly & release writer lease
      h.host.llmHandler = (options) =>
        (async function* () {
          await new Promise<void>((resolve) => {
            if (options.signal?.aborted) {
              resolve();
              return;
            }
            const t = setTimeout(resolve, 5_000);
            options.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
          yield { type: "finish", reason: { kind: "aborted" } };
        })();

      const timedOut = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(timedOut.status, "error");
      assert.match(timedOut.error ?? "", /timed out after 90ms/);
      assert.equal(leaseManager.status().held, false, "Writer lease must be released in finally after timeout");

      // Part B: Multi-TTL run (220ms > 2 * 90ms TTL) stays alive via heartbeat at <= ttl/3 (30ms)
      let renewCount = 0;
      const origRenew = h.adapter.client.renewWriterLease.bind(h.adapter.client);
      h.adapter.client.renewWriterLease = async (token, ttlMs, signal) => {
        renewCount++;
        return origRenew(token, ttlMs, signal);
      };

      const consolidator = new GlobalConsolidator({
        client: h.adapter.client,
        statePath: null,
        enableAutoConsolidation: true,
        minIntervalMs: 24 * 3_600_000,
        weeklyIntervalMs: 7 * 24 * 3_600_000,
        writeThreshold: 20,
        maxClustersPerRun: 5,
        maxDeletesPerRun: 3,
        maxWritesPerRun: 10,
        timeoutMs: 2_000,
        writerLeaseTtlMs: 90,
      });

      let round = 0;
      h.host.llmHandler = () => {
        round++;
        if (round === 1) {
          return (async function* () {
            // Wait > 2x leaseTtlMs (220ms > 180ms) before issuing write tool call
            await new Promise((r) => setTimeout(r, 220));
            yield {
              type: "block-end",
              index: 0,
              block: {
                type: "tool-call",
                id: "call_after_renewals",
                name: "memory_update",
                arguments: JSON.stringify({
                  id: m1.memory!.id,
                  content: "Updated after multi-TTL heartbeat renewals [DUP_1].",
                  expected_updated_at: m1.memory!.updated_at,
                }),
              },
            };
            yield { type: "finish", reason: { kind: "tool-calls" } };
          })();
        }
        return makeStopTurn("Completed after multi-TTL writer lease renewals.");
      };

      const multiTtlRes = await consolidator.run({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(multiTtlRes.status, "completed");
      assert.ok(
        renewCount >= 4,
        `Expected >= 4 heartbeat renewals at <= ttl/3 (30ms) over 220ms, got ${renewCount}`,
      );
      assert.equal(leaseManager.status().held, false, "Writer lease must be released after completion");

      // Part C: abortActive() cancels cleanly, stops heartbeats, and releases writer lease immediately
      let renewAfterAbort = false;
      let abortedAt = 0;
      h.adapter.client.renewWriterLease = async (token, ttlMs, signal) => {
        if (abortedAt > 0 && Date.now() - abortedAt > 40) {
          renewAfterAbort = true;
        }
        return origRenew(token, ttlMs, signal);
      };

      let streamStarted!: () => void;
      const streamStartedPromise = new Promise<void>((resolve) => {
        streamStarted = resolve;
      });
      h.host.llmHandler = (options) =>
        (async function* () {
          streamStarted();
          await new Promise<void>((resolve) => {
            if (options.signal?.aborted) {
              resolve();
              return;
            }
            const t = setTimeout(resolve, 5_000);
            options.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
          yield { type: "finish", reason: { kind: "aborted" } };
        })();

      const abortRunPromise = consolidator.run({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      await streamStartedPromise;
      assert.equal(leaseManager.status().held, true);
      abortedAt = Date.now();
      consolidator.abortActive("Test teardown abort");
      const abortRes = await abortRunPromise;
      assert.equal(abortRes.status, "error");
      assert.equal(leaseManager.status().held, false, "Writer lease must be released immediately on abortActive()");
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(renewAfterAbort, false, "Heartbeat timer must be cleared after abortActive()");
    } finally {
      await h.cleanup();
      leaseManager.dispose();
    }
  });

  it("12. Automatically cools intentionally skipped clusters on clean runs, short-circuits noop_clean, and advances to un-cooled clusters #6+", async () => {
    const h = await createTestHarness({ maxClustersPerRun: 2 });
    try {
      // Part A: Single cluster skipped by LLM -> auto-cooled -> next run is 0-LLM noop_clean
      const d1 = await h.store.create({
        kind: "experience",
        scope: "global",
        title: "Skip cluster dup 1 [DUP_1]",
        content: "Distinct experience 1 [DUP_1].",
        force: true,
      });
      await h.store.create({
        kind: "experience",
        scope: "global",
        title: "Skip cluster dup 2 [DUP_2]",
        content: "Distinct experience 2 [DUP_2].",
        force: true,
      });

      let llmCalls = 0;
      h.host.llmHandler = () => {
        llmCalls++;
        return makeStopTurn("Reviewed cluster and intentionally skipped — genuinely distinct.");
      };

      const run1 = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(run1.status, "completed");
      assert.equal(run1.clustersPresented, 1);
      assert.equal(run1.cooledCount, 1);
      assert.equal(llmCalls, 1);

      const docAfterRun1 = await h.adapter.client.getDoctor();
      assert.equal(docAfterRun1.needs_consolidation, false);
      assert.equal(docAfterRun1.near_duplicate_clusters.length, 0);
      assert.equal(docAfterRun1.suppressed_count, 1);
      assert.equal(docAfterRun1.suppressed_candidates[0]!.source, "consolidator");

      // Next run short-circuits noop_clean with 0 LLM calls!
      const run2 = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(run2.status, "noop_clean");
      assert.equal(llmCalls, 1, "Second run must not invoke LLM once all clusters are cooled");

      // Part B: Editing a member self-invalidates cooldown so the cluster resurfaces automatically
      await h.store.update({
        id: d1.memory!.id,
        content: "Updated experience 1 with new nuance [DUP_1].",
        expected_updated_at: d1.memory!.updated_at,
      });
      const docAfterEdit = await h.adapter.client.getDoctor();
      assert.equal(docAfterEdit.needs_consolidation, true);
      assert.equal(docAfterEdit.near_duplicate_clusters.length, 1);
      assert.equal(docAfterEdit.suppressed_count, 0);

      // Part C: Pagination across >maxClustersPerRun candidates (skip first 2 -> run #2 advances to #3 & #4!)
      const staleIds: string[] = [];
      const oldTs = Date.now() - 120 * 86_400_000;
      for (let i = 1; i <= 4; i++) {
        const res = await h.store.create({
          kind: "fact",
          scope: "global",
          title: `Stale pagination fact #${i}`,
          content: `Unique stale pagination body #${i}.`,
          force: true,
        });
        staleIds.push(res.memory!.id);
        h.store.db
          .prepare("UPDATE memories SET created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
          .run(oldTs + i * 1_000, oldTs + i * 1_000, oldTs + i * 1_000, res.memory!.id);
      }

      const seenPrompts: string[] = [];
      h.host.llmHandler = (opts) => {
        const userText = opts.messages
          .filter((m) => m.role === "user")
          .map((m) => m.content.map((b) => (b.type === "text" ? b.text : "")).join("\n"))
          .join("\n");
        seenPrompts.push(userText);
        return makeStopTurn("Skipped presented batch.");
      };

      // Total active candidates: 1 near-dup + 4 cold stale facts = 5; maxClustersPerRun = 2
      const batch1 = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(batch1.status, "completed");
      assert.equal(batch1.clustersPresented, 2);
      assert.equal(batch1.cooledCount, 2);
      assert.match(seenPrompts[0]!, /\[NEAR_DUPLICATE\]/);
      assert.match(seenPrompts[0]!, new RegExp(staleIds[0]!));

      const batch2 = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(batch2.status, "completed");
      assert.equal(batch2.clustersPresented, 2);
      assert.equal(batch2.cooledCount, 2);
      assert.doesNotMatch(seenPrompts[1]!, /\[NEAR_DUPLICATE\]/);
      assert.match(seenPrompts[1]!, new RegExp(staleIds[1]!));
      assert.match(seenPrompts[1]!, new RegExp(staleIds[2]!));

      const batch3 = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(batch3.status, "completed");
      assert.equal(batch3.clustersPresented, 1);
      assert.equal(batch3.cooledCount, 1);
      assert.match(seenPrompts[2]!, new RegExp(staleIds[3]!));

      // All 5 candidates cooled -> next run is noop_clean
      const batch4 = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(batch4.status, "noop_clean");
    } finally {
      await h.cleanup();
    }
  });

  it("13. Never records cooldown on timeout, LLM error, write-cap-hit, or guardrail-rejected clusters", async () => {
    const h = await createTestHarness({
      maxClustersPerRun: 5,
      maxWritesPerRun: 1,
      maxDeletesPerRun: 2,
      consolidateTimeoutMs: 80,
    });
    try {
      // Seed: 1 pinned near-dup cluster + 2 cold stale facts
      const dup1 = await h.store.create({
        kind: "preference",
        scope: "global",
        title: "Pinned dup 1 [DUP_1]",
        content: "Keep pinned 1 [DUP_1].",
        pinned: true,
        force: true,
      });
      await h.store.create({
        kind: "preference",
        scope: "global",
        title: "Pinned dup 2 [DUP_2]",
        content: "Keep pinned 2 [DUP_2].",
        pinned: true,
        force: true,
      });

      const oldTs = Date.now() - 120 * 86_400_000;
      const stale1 = await h.store.create({
        kind: "fact",
        scope: "global",
        title: "Safety stale fact 1",
        content: "Stale body 1.",
        force: true,
      });
      const stale2 = await h.store.create({
        kind: "fact",
        scope: "global",
        title: "Safety stale fact 2",
        content: "Stale body 2.",
        force: true,
      });
      for (const id of [stale1.memory!.id, stale2.memory!.id]) {
        h.store.db
          .prepare("UPDATE memories SET created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
          .run(oldTs, oldTs, oldTs, id);
      }

      // Case A: Timeout -> 0 cooldowns recorded
      h.host.llmHandler = (options) =>
        (async function* () {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 2_000);
            options.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
          yield { type: "finish", reason: { kind: "aborted" } };
        })();

      const timeoutRes = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(timeoutRes.status, "error");
      assert.equal(timeoutRes.cooledCount, 0);
      assert.equal((await h.adapter.client.getDoctor()).suppressed_count, 0);

      // Case B: LLM error finish -> 0 cooldowns recorded
      h.host.llmHandler = () =>
        (async function* () {
          yield { type: "finish", reason: { kind: "error", failure: { message: "Upstream 503" } } };
        })();
      const errRes = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(errRes.status, "error");
      assert.equal(errRes.cooledCount, 0);
      assert.equal((await h.adapter.client.getDoctor()).suppressed_count, 0);

      // Case C: Write cap hit (maxWritesPerRun=1, deletes stale1 -> writesUsed === maxWritesPerRun)
      // Remaining untouched clusters (near-dup + stale2) MUST NOT be cooled!
      let writeCapRound = 0;
      h.host.llmHandler = () => {
        writeCapRound++;
        if (writeCapRound === 1) {
          return makeToolCallTurn([
            {
              id: "call_del_stale1",
              name: "memory_delete",
              args: { id: stale1.memory!.id, reason: "Obsolete stale fact" },
            },
          ]);
        }
        return makeStopTurn("Hit write cap after deleting stale1.");
      };
      const capConsolidator = new GlobalConsolidator({
        client: h.adapter.client,
        statePath: null,
        enableAutoConsolidation: true,
        minIntervalMs: 24 * 3_600_000,
        weeklyIntervalMs: 7 * 24 * 3_600_000,
        writeThreshold: 20,
        maxClustersPerRun: 5,
        maxDeletesPerRun: 2,
        maxWritesPerRun: 1,
        timeoutMs: 5_000,
      });
      const capRes = await capConsolidator.run({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(capRes.status, "completed");
      assert.equal(capRes.writesUsed, 1);
      assert.equal(capRes.cooledCount, 0, "Budget-capped run must NOT cool unreached clusters");
      const docAfterCap = await h.adapter.client.getDoctor();
      assert.equal(docAfterCap.suppressed_count, 0);
      assert.equal(docAfterCap.near_duplicate_clusters.length, 1);
      assert.equal(docAfterCap.cold_stale_facts.length, 1);

      // Case D: Guardrail-rejected cluster in an otherwise clean, under-cap run ->
      // guardrail-rejected near-dup cluster is NOT cooled, while genuinely skipped stale2 IS cooled!
      let guardRound = 0;
      h.host.llmHandler = () => {
        guardRound++;
        if (guardRound === 1) {
          return makeToolCallTurn([
            {
              id: "call_bad_unpin",
              name: "memory_update",
              args: {
                id: dup1.memory!.id,
                pinned: false,
                expected_updated_at: dup1.memory!.updated_at,
              },
            },
          ]);
        }
        return makeStopTurn("Blocked on pinned cluster; skipped stale2.");
      };
      const guardConsolidator = new GlobalConsolidator({
        client: h.adapter.client,
        statePath: null,
        enableAutoConsolidation: true,
        minIntervalMs: 24 * 3_600_000,
        weeklyIntervalMs: 7 * 24 * 3_600_000,
        writeThreshold: 20,
        maxClustersPerRun: 5,
        maxDeletesPerRun: 3,
        maxWritesPerRun: 10,
        timeoutMs: 5_000,
      });
      const guardRes = await guardConsolidator.run({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(guardRes.status, "completed");
      assert.equal(guardRes.guardrailRejections, 1);
      assert.equal(guardRes.cooledCount, 1, "Only genuinely skipped stale2 should be cooled");

      const docAfterGuard = await h.adapter.client.getDoctor();
      assert.equal(
        docAfterGuard.near_duplicate_clusters.length,
        1,
        "Guardrail-rejected cluster must remain active (NOT cooled)",
      );
      assert.equal(
        docAfterGuard.cold_stale_facts.length,
        0,
        "Genuinely skipped stale2 should be cooled",
      );
      assert.equal(docAfterGuard.suppressed_count, 1);
      assert.equal(docAfterGuard.suppressed_candidates[0]!.category, "cold_stale_fact");
    } finally {
      await h.cleanup();
    }
  });

  it("14. Resolves consolidateReviewCooldownMs / LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS cleanly (including 0 disabling auto-cooldown)", async () => {
    assert.equal(DEFAULT_CONSOLIDATE_REVIEW_COOLDOWN_MS, 30 * 24 * 3_600_000);
    assert.equal(MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS, 365 * 24 * 3_600_000);
    assert.equal(
      DEFAULT_LITEMEM_DSH_CONFIG.consolidateReviewCooldownMs,
      DEFAULT_CONSOLIDATE_REVIEW_COOLDOWN_MS,
    );

    // Default when unset
    assert.equal(
      resolveAdapterConfig({}, {}).consolidateReviewCooldownMs,
      DEFAULT_CONSOLIDATE_REVIEW_COOLDOWN_MS,
    );

    // Env var override (including 0 to disable)
    assert.equal(
      resolveAdapterConfig({}, { LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS: "0" })
        .consolidateReviewCooldownMs,
      0,
    );
    assert.equal(
      resolveAdapterConfig({}, { LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS: " 86400000 " })
        .consolidateReviewCooldownMs,
      86_400_000,
    );

    // Explicit input takes precedence over env (including input 0)
    assert.equal(
      resolveAdapterConfig(
        { consolidateReviewCooldownMs: 0 },
        { LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS: "86400000" },
      ).consolidateReviewCooldownMs,
      0,
    );
    assert.equal(
      resolveAdapterConfig(
        { consolidateReviewCooldownMs: 3_600_000 },
        { LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS: "0" },
      ).consolidateReviewCooldownMs,
      3_600_000,
    );

    // Invalid values are ignored
    for (const invalid of ["not-a-number", "", "   ", "-1", "NaN", "Infinity"]) {
      assert.equal(
        resolveAdapterConfig({}, { LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS: invalid })
          .consolidateReviewCooldownMs,
        DEFAULT_CONSOLIDATE_REVIEW_COOLDOWN_MS,
      );
    }
    assert.equal(
      resolveAdapterConfig(
        { consolidateReviewCooldownMs: -50 },
        { LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS: "60000" },
      ).consolidateReviewCooldownMs,
      60_000,
    );

    // Clamped to 365 days max
    assert.equal(
      resolveAdapterConfig({}, { LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS: "999999999999" })
        .consolidateReviewCooldownMs,
      MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS,
    );
    assert.equal(
      resolveAdapterConfig({ consolidateReviewCooldownMs: MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS * 2 }, {})
        .consolidateReviewCooldownMs,
      MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS,
    );

    // End-to-end: consolidateReviewCooldownMs=0 disables automatic cooldown recording
    const h = await createTestHarness({ consolidateReviewCooldownMs: 0 });
    try {
      await h.store.create({
        kind: "experience",
        scope: "global",
        title: "Disabled cooldown dup 1 [DUP_1]",
        content: "Body 1 [DUP_1].",
        force: true,
      });
      await h.store.create({
        kind: "experience",
        scope: "global",
        title: "Disabled cooldown dup 2 [DUP_2]",
        content: "Body 2 [DUP_2].",
        force: true,
      });

      h.host.llmHandler = () => makeStopTurn("Skipped cluster.");
      const res = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });
      assert.equal(res.status, "completed");
      assert.equal(res.cooledCount, 0);
      const doc = await h.adapter.client.getDoctor();
      assert.equal(doc.suppressed_count, 0);
      assert.equal(doc.near_duplicate_clusters.length, 1);
      assert.equal(doc.needs_consolidation, true);
    } finally {
      await h.cleanup();
    }
  });

  it("15. F3 regression: failed non-guardrail memory_update (CAS 409 CONFLICT / HTTP error) excludes BOTH target id and replaces[] ids from auto-cooling", async () => {
    const h = await createTestHarness({
      maxClustersPerRun: 5,
      maxWritesPerRun: 10,
      maxDeletesPerRun: 3,
    });
    try {
      // Seed 3 independent candidates:
      //  - Cluster 1 (near_duplicate): dup1 & dup2
      //  - Candidate 2 (cold_stale_fact): staleReferenced (referenced in replaces[] of failed memory_update!)
      //  - Candidate 3 (cold_stale_fact): staleUntouched (truly untouched -> SHOULD still be cooled)
      const dup1 = await h.store.create({
        kind: "experience",
        scope: "global",
        title: "F3 target dup 1 [DUP_1]",
        content: "F3 body 1 [DUP_1].",
        force: true,
      });
      await h.store.create({
        kind: "experience",
        scope: "global",
        title: "F3 target dup 2 [DUP_2]",
        content: "F3 body 2 [DUP_2].",
        force: true,
      });

      const oldTs = Date.now() - 120 * 86_400_000;
      const staleReferenced = await h.store.create({
        kind: "fact",
        scope: "global",
        title: "F3 replaces-referenced stale fact",
        content: "Referenced inside replaces[] of a failing update.",
        force: true,
      });
      const staleUntouched = await h.store.create({
        kind: "fact",
        scope: "global",
        title: "F3 genuinely untouched stale fact",
        content: "Never touched by any failed write.",
        force: true,
      });
      for (const id of [staleReferenced.memory!.id, staleUntouched.memory!.id]) {
        h.store.db
          .prepare("UPDATE memories SET created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
          .run(oldTs, oldTs, oldTs, id);
      }

      // LLM attempts memory_update(id=dup1, replaces=[staleReferenced]) with STALE expected_updated_at
      // -> triggers non-guardrail CAS 409 CONFLICT, then wraps up cleanly with finishReason="stop".
      let round = 0;
      h.host.llmHandler = () => {
        round++;
        if (round === 1) {
          return makeToolCallTurn([
            {
              id: "call_cas_conflict_update",
              name: "memory_update",
              args: {
                id: dup1.memory!.id,
                content: "Attempted merge that hits CAS 409 CONFLICT [DUP_1].",
                replaces: [staleReferenced.memory!.id],
                expected_updated_at: dup1.memory!.updated_at - 999,
              },
            },
          ]);
        }
        return makeStopTurn("Update failed with CAS conflict; wrapping up cleanly.");
      };

      const res = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });

      assert.equal(res.status, "completed");
      assert.equal(res.guardrailRejections, 0, "CAS 409 CONFLICT is a non-guardrail server error");
      assert.equal(res.writesUsed, 0);
      assert.equal(
        res.cooledCount,
        1,
        "Only staleUntouched should be cooled; failed target cluster AND replaces[] cluster must NOT be cooled",
      );

      const docAfter = await h.adapter.client.getDoctor();
      assert.equal(
        docAfter.near_duplicate_clusters.length,
        1,
        "Failed memory_update target cluster must remain active (NOT cooled)",
      );
      assert.deepEqual(
        docAfter.cold_stale_facts.map((f) => f.memory.id),
        [staleReferenced.memory!.id],
        "Cluster containing an id from replaces[] of a failed memory_update must remain active (NOT cooled)",
      );
      assert.equal(docAfter.suppressed_count, 1);
      assert.deepEqual(docAfter.suppressed_candidates[0]!.member_ids, [staleUntouched.memory!.id]);
    } finally {
      await h.cleanup();
    }
  });

  it("16. F3 >6-member regression: failed memory_update(..., replaces: [hiddenId]) referencing an omitted 7th+ member excludes the large near_duplicate cluster from auto-cooling", async () => {
    const h = await createTestHarness({
      maxClustersPerRun: 5,
      maxWritesPerRun: 10,
      maxDeletesPerRun: 3,
    });
    try {
      // Seed an 8-member near_duplicate cluster (display members capped at 6, all_member_ids has all 8)
      const clusterIds: Array<{ id: string; updated_at: number }> = [];
      for (let i = 1; i <= 8; i++) {
        const created = await h.store.create({
          kind: "fact",
          scope: "global",
          title: `Large F3 dup member #${i} [DUP_1]`,
          content: `Large F3 duplicate fact content variant #${i} [DUP_1].`,
          force: true,
        });
        clusterIds.push({ id: created.memory!.id, updated_at: created.memory!.updated_at });
      }

      // Seed 2 independent cold stale facts:
      //  - staleDriver: target of a failing CAS 409 memory_update whose replaces[] contains hiddenId
      //  - staleUntouched: genuinely untouched -> SHOULD still be cooled
      const oldTs = Date.now() - 120 * 86_400_000;
      const staleDriver = await h.store.create({
        kind: "fact",
        scope: "global",
        title: "F3-big driver stale fact",
        content: "Driver fact whose update fails with CAS conflict.",
        force: true,
      });
      const staleUntouched = await h.store.create({
        kind: "fact",
        scope: "global",
        title: "F3-big untouched stale fact",
        content: "Completely untouched stale fact.",
        force: true,
      });
      for (const id of [staleDriver.memory!.id, staleUntouched.memory!.id]) {
        h.store.db
          .prepare("UPDATE memories SET created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
          .run(oldTs, oldTs, oldTs, id);
      }

      const initialDoc = await h.adapter.client.getDoctor();
      assert.equal(initialDoc.near_duplicate_clusters.length, 1);
      const bigCluster = initialDoc.near_duplicate_clusters[0]!;
      assert.equal(bigCluster.members.length, 6, "Display list capped at 6");
      assert.equal(bigCluster.all_member_ids.length, 8, "all_member_ids must carry all 8 members");

      const visibleIds = new Set(bigCluster.members.map((m) => m.id));
      const hiddenId = bigCluster.all_member_ids.find((id) => !visibleIds.has(id));
      assert.ok(hiddenId, "Expected an omitted 7th+ member ID outside the 6-member display slice");

      // LLM attempts memory_update(id=staleDriver, replaces=[hiddenId]) with stale expected_updated_at ->
      // triggers CAS 409 CONFLICT, then stops cleanly with finishReason="stop".
      let round = 0;
      h.host.llmHandler = () => {
        round++;
        if (round === 1) {
          return makeToolCallTurn([
            {
              id: "call_fail_hidden_replace",
              name: "memory_update",
              args: {
                id: staleDriver.memory!.id,
                content: "Attempted merge referencing omitted 7th+ member.",
                replaces: [hiddenId],
                expected_updated_at: oldTs - 1234,
              },
            },
          ]);
        }
        return makeStopTurn("CAS conflict on update referencing hidden member; finishing cleanly.");
      };

      const res = await h.adapter.runConsolidationNow({
        llm: h.host.llm,
        route: { provider: "openai", model: "gpt-6.3-astra" },
        trigger: "manual",
      });

      assert.equal(res.status, "completed");
      assert.equal(res.writesUsed, 0);
      assert.equal(
        res.cooledCount,
        1,
        "Only staleUntouched should be cooled; large near_duplicate cluster containing hiddenId in replaces[] must NOT be cooled",
      );

      const docAfter = await h.adapter.client.getDoctor();
      assert.equal(
        docAfter.near_duplicate_clusters.length,
        1,
        "8-member near_duplicate cluster must remain active (NOT auto-cooled)",
      );
      assert.deepEqual(
        docAfter.cold_stale_facts.map((f) => f.memory.id),
        [staleDriver.memory!.id],
        "staleDriver must also remain active (NOT auto-cooled)",
      );
      assert.equal(docAfter.suppressed_count, 1);
      assert.deepEqual(docAfter.suppressed_candidates[0]!.member_ids, [staleUntouched.memory!.id]);
    } finally {
      await h.cleanup();
    }
  });

  it("17. Cold-start triggerManualConsolidation() resolves agentDefaultModel with ZERO sessions, enforces single-flight concurrency, and persists state/history", async () => {
    const fixedNow = Date.UTC(2026, 3, 21, 9, 30, 0);
    let nowMs = fixedNow;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-consolidator-coldstart-"));
    const dbPath = path.join(dir, "litemem.db");
    const skillAssetsDir = path.join(dir, "skill-assets");
    const statePath = path.join(dir, "consolidator-state.json");

    const store = new MemoryStore({
      config: { dbPath, skillAssetsDir, consolidation: { usageFlushIntervalMs: 60_000 } },
      embeddingProvider: new DeterministicTagEmbedding(),
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const host = new MockHost();

    const providedServices = new Map<string, unknown>();
    const coldCtx: DshContextLike = {
      tools: host.ctx.tools,
      // Omit ctx.llm intentionally to also exercise cold-start ctx.get("llm") fallback
      get: (name: string) => {
        if (name === "llm") return host.llm;
        if (name === "agentDefaultModel") {
          return {
            currentSelection: () => ({
              provider: "deepseek-account",
              model: "deepseek-reasoner",
              reasoningEffort: "high",
            }),
          };
        }
        return providedServices.get(name);
      },
      provide: (name: string, value: unknown) => {
        providedServices.set(name, value);
        return () => {
          if (providedServices.get(name) === value) {
            providedServices.delete(name);
          }
        };
      },
      on: host.ctx.on,
    };

    const adapter = new LiteMemDshAdapter(coldCtx, {
      baseUrl: server.url,
      skillAssetsDir,
      enableSessionSearch: false,
      activityStorePath: null,
      consolidatorStatePath: statePath,
      now: () => nowMs,
    });
    adapter.mount();

    try {
      // Seed near-duplicate pair so GET /v1/doctor requires LLM consolidation
      await store.create({
        kind: "fact",
        scope: "global",
        title: "Cold-start dup A [DUP_1]",
        content: "Cold-start duplicate fact A [DUP_1].",
        force: true,
      });
      await store.create({
        kind: "fact",
        scope: "global",
        title: "Cold-start dup B [DUP_2]",
        content: "Cold-start duplicate fact B [DUP_2].",
        force: true,
      });

      const svc = providedServices.get(LITEMEM_CONSOLIDATOR_SERVICE_NAME) as
        | LiteMemConsolidatorService
        | undefined;
      assert.ok(svc, "mount() must provide litememConsolidator service");
      assert.equal(svc.isRunning(), false);
      assert.equal(svc.getActiveStartedAt(), null);

      let markLlmStarted!: () => void;
      const llmStarted = new Promise<void>((resolve) => {
        markLlmStarted = resolve;
      });
      let releaseLlm!: () => void;
      const llmGate = new Promise<void>((resolve) => {
        releaseLlm = resolve;
      });

      host.llmHandler = () => {
        markLlmStarted();
        return (async function* () {
          await llmGate;
          yield { type: "text-delta", index: 0, text: "Cold-start manual consolidation reviewed." };
          yield { type: "finish", reason: { kind: "stop" } };
        })();
      };

      const first: ManualConsolidationTriggerResult = svc.triggerManualRun();
      assert.deepEqual(first, {
        accepted: true,
        alreadyRunning: false,
        running: true,
        startedAt: fixedNow,
      });
      assert.equal(svc.isRunning(), true);
      assert.equal(svc.getActiveStartedAt(), fixedNow);

      await llmStarted;
      assert.equal(host.llmCalls.length, 1);
      assert.equal(host.llmCalls[0]!.provider, "deepseek-account");
      assert.equal(host.llmCalls[0]!.model, "deepseek-reasoner");
      assert.equal(host.llmCalls[0]!.reasoningEffort, "high");

      // Concurrent second manual trigger must be rejected with alreadyRunning: true
      nowMs = fixedNow + 1500;
      const second: ManualConsolidationTriggerResult = adapter.triggerManualConsolidation();
      assert.deepEqual(second, {
        accepted: false,
        alreadyRunning: true,
        running: true,
        startedAt: fixedNow,
      });
      assert.equal(host.llmCalls.length, 1, "Concurrent trigger must not launch a second LLM call");

      // Complete the run and wait for isRunning() to flip back to false
      nowMs = fixedNow + 5000;
      releaseLlm();
      const deadline = Date.now() + 5000;
      while (svc.isRunning() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }

      assert.equal(svc.isRunning(), false);
      assert.equal(svc.getActiveStartedAt(), null);

      const state = svc.getState();
      assert.ok(state.lastSummary, "State must record lastSummary after manual run completes");
      assert.equal(state.lastSummary.status, "completed");
      assert.equal(state.lastSummary.trigger, "manual");
      assert.equal(state.lastSummary.startedAt, fixedNow);
      assert.equal(state.lastSummary.finishedAt, fixedNow + 5000);
      assert.ok(Array.isArray(state.history) && state.history.length === 1);
      assert.equal(state.history[0]!.trigger, "manual");

      // Verify state file persisted to disk
      const persisted = JSON.parse(fs.readFileSync(statePath, "utf8")) as ConsolidatorState;
      assert.equal(persisted.lastSummary?.status, "completed");
      assert.equal(persisted.history?.length, 1);

      // After dispose(), stale service reference returns ADAPTER_DISPOSED
      await adapter.dispose();
      assert.equal(providedServices.has(LITEMEM_CONSOLIDATOR_SERVICE_NAME), false);
      const afterDispose = svc.triggerManualRun();
      assert.equal(afterDispose.accepted, false);
      assert.equal(afterDispose.alreadyRunning, false);
      assert.equal(afterDispose.running, false);
      assert.equal(afterDispose.startedAt, null);
      assert.equal(afterDispose.error, "ADAPTER_DISPOSED");
    } finally {
      await adapter.dispose();
      await server.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("18. triggerManualConsolidation() returns NO_LLM_ROUTE when llm or route is unavailable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-consolidator-noroute-"));
    const dbPath = path.join(dir, "litemem.db");
    const skillAssetsDir = path.join(dir, "skill-assets");
    const store = new MemoryStore({
      config: { dbPath, skillAssetsDir, consolidation: { usageFlushIntervalMs: 60_000 } },
      embeddingProvider: new DeterministicTagEmbedding(),
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    const host = new MockHost();

    // Case A: LLM present, no sessions, and agentDefaultModel throws / returns empty selection
    let throwOnSelection = false;
    const noRouteCtx: DshContextLike = {
      tools: host.ctx.tools,
      llm: host.llm,
      get: (name: string) => {
        if (name === "agentDefaultModel") {
          return {
            currentSelection: () => {
              if (throwOnSelection) throw new Error("boom");
              return { provider: "  ", model: "" };
            },
          };
        }
        return undefined;
      },
      on: host.ctx.on,
    };
    const adapterNoRoute = new LiteMemDshAdapter(noRouteCtx, {
      baseUrl: server.url,
      skillAssetsDir,
      enableSessionSearch: false,
      activityStorePath: null,
      consolidatorStatePath: null,
    });
    adapterNoRoute.mount();

    // Case B: agentDefaultModel returns valid route, but no LLM service exists anywhere
    const noLlmCtx: DshContextLike = {
      tools: host.ctx.tools,
      get: (name: string) => {
        if (name === "agentDefaultModel") {
          return {
            currentSelection: () => ({ provider: "openai", model: "gpt-6.3-astra" }),
          };
        }
        return undefined;
      },
      on: host.ctx.on,
    };
    const adapterNoLlm = new LiteMemDshAdapter(noLlmCtx, {
      baseUrl: server.url,
      skillAssetsDir,
      enableSessionSearch: false,
      activityStorePath: null,
      consolidatorStatePath: null,
    });
    adapterNoLlm.mount();

    try {
      const resEmpty = adapterNoRoute.triggerManualConsolidation();
      assert.equal(resEmpty.accepted, false);
      assert.equal(resEmpty.alreadyRunning, false);
      assert.equal(resEmpty.running, false);
      assert.equal(resEmpty.startedAt, null);
      assert.equal(resEmpty.error, "NO_LLM_ROUTE");

      throwOnSelection = true;
      const resThrown = adapterNoRoute.triggerManualConsolidation();
      assert.equal(resThrown.accepted, false);
      assert.equal(resThrown.error, "NO_LLM_ROUTE");

      const resNoLlm = adapterNoLlm.triggerManualConsolidation();
      assert.equal(resNoLlm.accepted, false);
      assert.equal(resNoLlm.alreadyRunning, false);
      assert.equal(resNoLlm.running, false);
      assert.equal(resNoLlm.startedAt, null);
      assert.equal(resNoLlm.error, "NO_LLM_ROUTE");
      assert.equal(host.llmCalls.length, 0);
    } finally {
      await adapterNoRoute.dispose();
      await adapterNoLlm.dispose();
      await server.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("19. Real @deepseek-ai/cordis Context provides litememConsolidator to sibling scope, unregisters cleanly on dispose(), and supports HMR re-mount", {
    skip: process.env.LITEMEM_TEST_REAL_DSH !== "1" && "Opt in with npm run test:integration",
  }, async () => {
    function findCordisEntry(): string | null {
      const candidates: string[] = [];
      if (process.env["DSH_CORDIS_PATH"]) {
        candidates.push(process.env["DSH_CORDIS_PATH"]);
      }
      try {
        candidates.push(createRequire(import.meta.url).resolve("@deepseek-ai/cordis"));
      } catch {
        // Not installed in local node_modules; probe host DSH installation.
      }
      const pathDirs = (process.env["PATH"] ?? "").split(path.delimiter).filter(Boolean);
      for (const binDir of pathDirs) {
        const dshBin = path.join(binDir, "dsh");
        if (!fs.existsSync(dshBin)) continue;
        try {
          const realBin = fs.realpathSync(dshBin);
          const pkgRoot = path.resolve(path.dirname(realBin), "..");
          candidates.push(path.join(pkgRoot, "node_modules", "@deepseek-ai", "cordis", "lib", "index.js"));
        } catch {
          // Ignore unreadable symlink.
        }
      }
      const home = os.homedir();
      for (const base of [
        process.env["DSH_NODE_MODULES"],
        path.join(home, ".local", "lib", "node_modules"),
        path.join(home, ".dsh", "profiles", "web", "node_modules"),
        path.join(home, ".dsh", "profiles", "node_modules"),
      ]) {
        if (!base) continue;
        candidates.push(path.join(base, "@deepseek-ai", "cordis", "lib", "index.js"));
        candidates.push(
          path.join(base, "@deepseek-ai", "dsh", "node_modules", "@deepseek-ai", "cordis", "lib", "index.js"),
        );
      }
      for (const candidate of candidates) {
        if (candidate && fs.existsSync(candidate)) return candidate;
      }
      return null;
    }

    const cordisEntry = findCordisEntry();
    assert.ok(cordisEntry, "Expected @deepseek-ai/cordis to be resolvable from host DSH installation");
    const cordisMod = (await import(pathToFileURL(cordisEntry).href)) as {
      Context: new () => {
        readonly fiber: { dispose(): Promise<void> | void };
        provide(name: string, value: unknown): () => void | Promise<void>;
        get(name: string): unknown;
        plugin(
          plugin: { name?: string; inject?: readonly string[]; apply: (ctx: any, config?: any) => any },
          config?: unknown,
        ): PromiseLike<unknown> & { dispose(): Promise<void> | void };
      };
    };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-consolidator-cordis-"));
    const dbPath = path.join(dir, "litemem.db");
    const skillAssetsDir = path.join(dir, "skill-assets");
    const statePath = path.join(dir, "consolidator-state.json");

    const store = new MemoryStore({
      config: { dbPath, skillAssetsDir, consolidation: { usageFlushIntervalMs: 60_000 } },
      embeddingProvider: new DeterministicTagEmbedding(),
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const host = new MockHost();

    const root = new cordisMod.Context();

    let siblingCtx: { get(name: string): unknown } | null = null;
    let firstAdapter: LiteMemDshAdapter | null = null;
    let secondAdapter: LiteMemDshAdapter | null = null;

    try {
      // Provide base DSH services on Cordis root
      root.provide("agents", {});
      root.provide("sessions", {});
      root.provide("tools", host.ctx.tools);
      root.provide("llm", host.llm);
      root.provide("agentDefaultModel", {
        currentSelection: () => ({
          provider: "deepseek-account",
          model: "deepseek-chat",
          reasoningEffort: "medium",
        }),
      });

      // Sibling scope (simulates @local/dsh-litemem-manager)
      const siblingFork = root.plugin({
        name: "litemem-manager-sibling",
        apply: (ctx: { get(name: string): unknown }) => {
          siblingCtx = ctx;
        },
      });
      await siblingFork;
      assert.ok(siblingCtx, "Sibling plugin scope must mount");
      assert.equal(
        (siblingCtx as { get(name: string): unknown }).get(LITEMEM_CONSOLIDATOR_SERVICE_NAME),
        undefined,
        "Service must be undefined before LiteMem adapter mounts",
      );

      // Mount LiteMem plugin via real Cordis plugin fiber
      const pluginConfig = {
        baseUrl: server.url,
        skillAssetsDir,
        enableSessionSearch: false,
        activityStorePath: null,
        consolidatorStatePath: statePath,
      };
      const firstFork = root.plugin(
        {
          name: "litemem-memory",
          inject: ["agents", "sessions", "tools", "llm"],
          apply: (ctx: DshContextLike) => {
            firstAdapter = applyLiteMemPlugin(ctx, pluginConfig);
          },
        },
        pluginConfig,
      );
      await firstFork;

      assert.ok(firstAdapter, "First LiteMemDshAdapter must mount");
      const firstSvc = (siblingCtx as { get(name: string): unknown }).get(
        LITEMEM_CONSOLIDATOR_SERVICE_NAME,
      ) as LiteMemConsolidatorService | undefined;
      assert.ok(firstSvc, "Sibling scope must read litememConsolidator via ctx.get()");
      assert.equal(firstSvc.isRunning(), false);
      assert.equal(firstSvc.getActiveStartedAt(), null);

      // Trigger a real manual run through the Cordis service (clean DB -> noop_clean with 0 LLM calls)
      const firstTrigger = firstSvc.triggerManualRun();
      assert.equal(firstTrigger.accepted, true);
      assert.equal(firstTrigger.running, true);
      assert.equal(typeof firstTrigger.startedAt, "number");

      const deadline1 = Date.now() + 5000;
      while (firstSvc.isRunning() && Date.now() < deadline1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(firstSvc.isRunning(), false);
      assert.equal(firstSvc.getState().lastSummary?.status, "noop_clean");
      assert.equal(firstSvc.getState().lastSummary?.trigger, "manual");

      // Explicitly calling adapter.dispose() must unregister litememConsolidator cleanly
      await (firstAdapter as LiteMemDshAdapter).dispose();
      assert.equal(
        (siblingCtx as { get(name: string): unknown }).get(LITEMEM_CONSOLIDATOR_SERVICE_NAME),
        undefined,
        "adapter.dispose() must unregister litememConsolidator from Cordis",
      );
      assert.equal(firstSvc.triggerManualRun().error, "ADAPTER_DISPOSED");
      await firstFork.dispose();

      // Simulate HMR reload: mounting a fresh LiteMem plugin fiber must succeed cleanly with zero duplicate-service error
      const secondFork = root.plugin(
        {
          name: "litemem-memory",
          inject: ["agents", "sessions", "tools", "llm"],
          apply: (ctx: DshContextLike) => {
            secondAdapter = applyLiteMemPlugin(ctx, pluginConfig);
          },
        },
        pluginConfig,
      );
      await secondFork;

      assert.ok(secondAdapter, "Second LiteMemDshAdapter must mount cleanly after HMR reload");
      const secondSvc = (siblingCtx as { get(name: string): unknown }).get(
        LITEMEM_CONSOLIDATOR_SERVICE_NAME,
      ) as LiteMemConsolidatorService | undefined;
      assert.ok(secondSvc, "Sibling scope must see re-mounted litememConsolidator service");
      assert.notEqual(secondSvc, firstSvc);

      const secondTrigger = secondSvc.triggerManualRun();
      assert.equal(secondTrigger.accepted, true);
      const deadline2 = Date.now() + 5000;
      while (secondSvc.isRunning() && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(secondSvc.isRunning(), false);
      assert.equal(secondSvc.getState().history?.length, 2);

      // Disposing the Cordis plugin fork itself must also cleanly unregister via Cordis teardown effect
      await secondFork.dispose();
      assert.equal(
        (siblingCtx as { get(name: string): unknown }).get(LITEMEM_CONSOLIDATOR_SERVICE_NAME),
        undefined,
        "Disposing the Cordis plugin fork must cleanly unregister litememConsolidator",
      );
    } finally {
      await root.fiber.dispose();
      await server.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
