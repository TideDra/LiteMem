import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { startHttpServer, type StartedServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import {
  buildConsolidatorD2dFeedbackEvents,
  createAdapterUserMessage,
  DEFAULT_RECALL_GATE_CANDIDATE_LIMIT,
  DEFAULT_RECALL_GATE_TIMEOUT_MS,
  formatRecallGateCandidates,
  GlobalConsolidator,
  LiteMemClient,
  LiteMemDshAdapter,
  messageText,
  MS_PER_DAY,
  ParallelShadowSession,
  parseRecallGateSelectedIds,
  RECALL_GATE_PURPOSE,
  resolveAdapterConfig,
  resolveRecallGateRoute,
  runRecallGate,
  SHADOW_FOUR_TOOL_SCHEMAS,
  type ConsolidationWorkItem,
  type D2dCalibrationFeedbackEvent,
  type DoctorReport,
  type DshAgentLike,
  type DshContextLike,
  type DshEpochHeader,
  type DshGenerateOptions,
  type DshLlmLike,
  type DshMessage,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshSessionEvent,
  type DshSessionLike,
  type DshStreamChunk,
  type DshToolDefinition,
  type DshToolSchema,
  type ForkRequestSnapshot,
  type MemoryRecord,
  type SearchResultItem,
} from "../index.ts";

function makeMemory(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const now = Date.now();
  return {
    id: overrides.id ?? "mem-1",
    kind: overrides.kind ?? "experience",
    scope: overrides.scope ?? "repo:/work/demo",
    title: overrides.title ?? "Sample memory",
    applies_when: overrides.applies_when ?? "when debugging demo",
    content: overrides.content ?? "Always pass --strict when running demo.",
    keywords: overrides.keywords ?? "demo strict",
    origin: overrides.origin ?? "agent",
    pinned: overrides.pinned ?? false,
    status: overrides.status ?? "active",
    superseded_by: overrides.superseded_by ?? null,
    content_hash: overrides.content_hash ?? "hash-1",
    source_session: overrides.source_session ?? "sess-src",
    created_at: overrides.created_at ?? now,
    updated_at: overrides.updated_at ?? now,
    last_confirmed_at: overrides.last_confirmed_at ?? now,
    recall_count: overrides.recall_count ?? 0,
    last_recalled_at: overrides.last_recalled_at ?? 0,
  };
}

function makeCandidate(
  overrides: Partial<MemoryRecord> = {},
  itemOverrides: Partial<Omit<SearchResultItem, "memory">> = {},
): SearchResultItem {
  return {
    memory: makeMemory(overrides),
    score: itemOverrides.score ?? 0.85,
    bm25_score: itemOverrides.bm25_score ?? 4.2,
    vector_score: itemOverrides.vector_score ?? 0.82,
    channels: itemOverrides.channels ?? ["bm25", "vector"],
    content_mode: itemOverrides.content_mode ?? "full",
    truncated: itemOverrides.truncated ?? false,
    ...(itemOverrides.total_chars !== undefined ? { total_chars: itemOverrides.total_chars } : {}),
    ...(itemOverrides.sections !== undefined ? { sections: itemOverrides.sections } : {}),
  };
}

function makeHuman(id: string, text: string): DshMessage {
  return {
    id,
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "user" },
  };
}

function makeAssistant(id: string, text: string): DshMessage {
  return {
    id,
    role: "assistant",
    content: [{ type: "text", text }],
    source: { kind: "model" },
  };
}

function makeSystem(id: string, text: string): DshMessage {
  return {
    id,
    role: "system",
    content: [{ type: "text", text }],
    source: { kind: "system-prompt" },
  };
}

function stopChunks(text: string): DshStreamChunk[] {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    { type: "text-delta", index: 0, text },
    { type: "block-end", index: 0, block: { type: "text", text } },
    { type: "usage", usage: { inputTokens: 120, cacheReadTokens: 80, outputTokens: 12 } },
    { type: "finish", reason: { kind: "stop" } },
  ];
}

class GateTestSession implements DshSessionLike {
  readonly id: string;
  readonly header: { cwd?: string; origin?: string };
  messages: DshMessage[] = [];
  headerSnapshot?: DshEpochHeader;
  systemPromptUpdate?: "in-history";

  constructor(id: string, cwd: string = "/work/demo", origin: string = "interactive") {
    this.id = id;
    this.header = { cwd, origin };
  }

  get seq(): number {
    return this.messages.length;
  }

  deriveMessages(): readonly DshMessage[] {
    return [...this.messages];
  }

  requestHeader(): DshEpochHeader | undefined {
    return this.headerSnapshot;
  }

  requestContext(): { readonly systemPromptUpdate?: "in-history" } | undefined {
    return this.systemPromptUpdate ? { systemPromptUpdate: this.systemPromptUpdate } : undefined;
  }

  push(...msgs: DshMessage[]): void {
    this.messages.push(...msgs);
  }
}

class GateTestHost {
  readonly listeners = new Map<string, Array<(...args: any[]) => any>>();
  readonly tools = new Map<string, DshToolDefinition>();
  readonly llmCalls: DshGenerateOptions[] = [];
  llmHandler: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>;
  defaultModelSelection?: { provider: string; model: string; reasoningEffort?: string };

  constructor(
    handler?: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>,
  ) {
    this.llmHandler =
      handler ??
      (async function* () {
        yield* stopChunks('{"selected_ids":[]}');
      });
  }

  readonly llm: DshLlmLike = {
    stream: (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> => {
      const chain = this.listeners.get("llm/stream") ?? [];
      let idx = 0;
      const invokeNext = (): AsyncIterable<DshStreamChunk> => {
        const fn = chain[idx++];
        if (!fn) {
          this.llmCalls.push(options);
          return this.llmHandler(options);
        }
        return fn(options, invokeNext);
      };
      return invokeNext();
    },
  };

  readonly ctx: DshContextLike = {
    llm: this.llm,
    tools: {
      register: (tool) => {
        this.tools.set(tool.name, tool);
        return () => this.tools.delete(tool.name);
      },
      getAll: () => [...this.tools.values()],
    },
    get: (name: string) => {
      if (name === "agentDefaultModel" && this.defaultModelSelection) {
        return { currentSelection: () => this.defaultModelSelection };
      }
      return undefined;
    },
    on: (event, listener, opts) => {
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

  async emitSerial(event: string, ...args: any[]): Promise<void> {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      await fn(...args);
    }
  }

  emitSessionEvent(session: DshSessionLike, event: DshSessionEvent): void {
    for (const fn of [...(this.listeners.get("session/event") ?? [])]) {
      fn(session, event);
    }
  }

  async runPreStep(payload: DshPreStepPayload): Promise<DshPreStepDecision> {
    const list = [...(this.listeners.get("agent/pre-step") ?? [])];
    let idx = 0;
    const next = async (): Promise<DshPreStepDecision> => {
      const fn = list[idx++];
      if (!fn) return { kind: "enter", messages: [...payload.messages] };
      return fn(payload, next);
    };
    return next();
  }
}

function makeAgent(
  host: GateTestHost,
  session: GateTestSession,
  model?: { provider: string; model: string; reasoningEffort?: string },
): DshAgentLike {
  return {
    id: `agent-${session.id}`,
    status: "idle",
    options: model ? { ...model } : undefined,
    model: model ? { current: () => ({ ...model }) } : undefined,
    session,
    ctx: host.ctx,
    inject(msg: DshMessage) {
      session.push(msg);
    },
  };
}

describe("DSH Synchronous Session Recall Gate & Consolidator D2D Feedback", () => {
  let tmpDir: string;
  let store: MemoryStore;
  let srv: StartedServer;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-recall-gate-test-"));
    store = new MemoryStore({
      config: { dbPath: path.join(tmpDir, "litemem.db"), embedding: { enabled: false } },
    });
    srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    baseUrl = srv.url;
  });

  after(async () => {
    await srv.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1. Resolves Recall Gate config defaults and LITEMEM_RECALL_* env overrides cleanly", () => {
    const defaults = resolveAdapterConfig({}, {});
    assert.equal(defaults.recallMode, "session_gate");
    assert.equal(defaults.recallGateCandidateLimit, DEFAULT_RECALL_GATE_CANDIDATE_LIMIT);
    assert.equal(defaults.recallGateCandidateLimit, 10);
    assert.equal(defaults.recallGateTimeoutMs, DEFAULT_RECALL_GATE_TIMEOUT_MS);
    assert.equal(defaults.recallGateTimeoutMs, 15_000);
    assert.equal(defaults.recallGateProvider, undefined);
    assert.equal(defaults.recallGateModel, undefined);
    assert.equal(defaults.recallGateReasoningEffort, undefined);

    const fromEnv = resolveAdapterConfig(
      {},
      {
        LITEMEM_RECALL_MODE: "heuristic",
        LITEMEM_RECALL_GATE_CANDIDATE_LIMIT: "14",
        LITEMEM_RECALL_GATE_TIMEOUT_MS: "4500",
        LITEMEM_RECALL_GATE_PROVIDER: "custom-gw",
        LITEMEM_RECALL_GATE_MODEL: "fast-judge-v2",
        LITEMEM_RECALL_GATE_REASONING_EFFORT: "minimal",
      },
    );
    assert.equal(fromEnv.recallMode, "heuristic");
    assert.equal(fromEnv.recallGateCandidateLimit, 14);
    assert.equal(fromEnv.recallGateTimeoutMs, 4500);
    assert.equal(fromEnv.recallGateProvider, "custom-gw");
    assert.equal(fromEnv.recallGateModel, "fast-judge-v2");
    assert.equal(fromEnv.recallGateReasoningEffort, "minimal");

    const fromInput = resolveAdapterConfig(
      {
        recallMode: "off",
        recallGateCandidateLimit: 6,
        recallGateTimeoutMs: 1200,
        recallGateModel: "explicit-model",
      },
      {
        LITEMEM_RECALL_MODE: "heuristic",
        LITEMEM_RECALL_GATE_CANDIDATE_LIMIT: "20",
        LITEMEM_RECALL_GATE_MODEL: "env-model",
      },
    );
    assert.equal(fromInput.recallMode, "off");
    assert.equal(fromInput.recallGateCandidateLimit, 6);
    assert.equal(fromInput.recallGateTimeoutMs, 1200);
    assert.equal(fromInput.recallGateModel, "explicit-model");
  });

  it("2. Formats compact candidate prompts (including skill summary + sections) and parses JSON strictly", () => {
    const longBody = "X".repeat(1200);
    const skillCand = makeCandidate(
      {
        id: "sk-1",
        kind: "skill",
        scope: "repo:/work/ops",
        title: "Canary Rollback SOP",
        applies_when: "rolling back failed canary",
        content: `# Canary Rollback\n${longBody}`,
      },
      {
        content_mode: "summary",
        truncated: true,
        sections: ["# Canary Rollback", "## Step 1: Drain", "## Step 2: Revert"],
      },
    );
    const expCand = makeCandidate({
      id: "exp-1",
      kind: "experience",
      scope: "global",
      title: "SQLite WAL busy timeout",
      applies_when: "concurrent sqlite writes",
      content: "Set busy_timeout=5000 before starting transactions.",
    });

    const prompt = formatRecallGateCandidates({
      scope: "repo:/work/ops",
      candidates: [skillCand, expCand],
      maxSelected: 5,
    });
    assert.ok(prompt.includes('id="sk-1"'));
    assert.ok(prompt.includes("sections: # Canary Rollback | ## Step 1: Drain | ## Step 2: Revert"));
    assert.ok(!prompt.includes("X".repeat(500)), "Skill summary excerpt must stay compact");
    assert.ok(prompt.includes('id="exp-1"'));
    assert.ok(prompt.includes("applies_when: concurrent sqlite writes"));
    assert.ok(prompt.includes("Set busy_timeout=5000"));

    // Strict JSON parser checks
    assert.deepEqual(parseRecallGateSelectedIds('{"selected_ids":["a","b","a"]}'), {
      ok: true,
      ids: ["a", "b"],
    });
    assert.deepEqual(
      parseRecallGateSelectedIds('```json\n{"selected_ids": ["sk-1"]}\n```'),
      { ok: true, ids: ["sk-1"] },
    );
    assert.deepEqual(parseRecallGateSelectedIds('{"selected_ids":[]}'), { ok: true, ids: [] });
    assert.deepEqual(parseRecallGateSelectedIds("ok"), { ok: false });
    assert.deepEqual(parseRecallGateSelectedIds('Sure! {"selected_ids":["a"]}'), { ok: false });
    assert.deepEqual(parseRecallGateSelectedIds('{"selected_ids": [123]}'), { ok: false });
    assert.deepEqual(parseRecallGateSelectedIds('{"ids": ["a"]}'), { ok: false });
    assert.deepEqual(parseRecallGateSelectedIds("[]"), { ok: false });
  });

  it("3. Resolves Recall Gate routes provider/model-agnostically with optional overrides and Turn 1 fallback", () => {
    const baseCfg = resolveAdapterConfig({}, {});

    // Arbitrary custom provider/model (fork sidecar route)
    const customSnap: ForkRequestSnapshot = {
      provider: "my-private-gateway",
      model: "acme-llm-42b",
      reasoningEffort: "high",
      tools: [],
      sessionId: "s1",
    };
    const rFork = resolveRecallGateRoute({ config: baseCfg, snapshot: customSnap });
    assert.deepEqual(rFork.route, {
      provider: "my-private-gateway",
      model: "acme-llm-42b",
      reasoningEffort: "high",
    });
    assert.equal(rFork.sidecarRoute?.mode, "fork");

    // Turn 1 with no snapshot -> uses fallbackRoute
    const rTurn1 = resolveRecallGateRoute({
      config: baseCfg,
      fallbackRoute: { provider: "turn1-prov", model: "turn1-model", reasoningEffort: "medium" },
    });
    assert.deepEqual(rTurn1.route, {
      provider: "turn1-prov",
      model: "turn1-model",
      reasoningEffort: "medium",
    });

    // Explicit model override omits incompatible base reasoningEffort unless effort override is also set
    const rOverrideModel = resolveRecallGateRoute({
      config: { ...baseCfg, recallGateModel: "other-fast-model" },
      snapshot: customSnap,
    });
    assert.deepEqual(rOverrideModel.route, {
      provider: "my-private-gateway",
      model: "other-fast-model",
    });
    assert.equal(rOverrideModel.hasCustomProviderOrModelOverride, true);

    // Explicit provider + model + effort override
    const rOverrideAll = resolveRecallGateRoute({
      config: {
        ...baseCfg,
        recallGateProvider: "alt-provider",
        recallGateModel: "alt-model",
        recallGateReasoningEffort: "low",
      },
      snapshot: customSnap,
    });
    assert.deepEqual(rOverrideAll.route, {
      provider: "alt-provider",
      model: "alt-model",
      reasoningEffort: "low",
    });
  });

  it("4. Parallel Shadow path: non-mutating transient branch with fixed 4-tool array, and immediate stateless fallback when Shadow lock is busy", async () => {
    const shadow = new ParallelShadowSession("sess-shadow-gate");
    const calls: DshGenerateOptions[] = [];
    const shadowRoute = {
      mode: "parallel_shadow" as const,
      provider: "custom-prov",
      model: "gemini-custom-shadow",
      reasoningEffort: "medium",
    };

    const m1 = makeHuman("u1", "We are deploying service alpha.");
    const m2 = makeAssistant("a1", "Got it, checking service alpha.");

    // Warm up Shadow with 1 committed [WATCH] turn so conversation.length > 1
    const warmLlm: DshLlmLike = {
      async *stream(opts) {
        calls.push(opts);
        yield* stopChunks('{"selected_ids":[]}');
      },
    };
    const warmRes = await shadow.runWatchTurn({
      llm: warmLlm,
      route: shadowRoute,
      mainMessages: [m1, m2],
      instruction: "[WATCH] check",
      maxRounds: 2,
      timeoutMs: 5000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(warmRes.committed, true);
    const beforeConv = shadow.getConversationSnapshot();
    const beforeIngested = shadow.getIngestedMessageIndex();
    assert.ok(beforeConv.length > 1);
    assert.equal(beforeIngested, 2);

    // Run Recall Gate when Shadow lock is free -> MUST use shadow_branch and NEVER mutate Shadow!
    const cand1 = makeCandidate({ id: "mem-keep", title: "Service alpha port 8443" });
    const cand2 = makeCandidate({ id: "mem-reject", title: "Unrelated bakery recipe" });
    const gateCalls: DshGenerateOptions[] = [];
    const gateLlm: DshLlmLike = {
      async *stream(opts) {
        gateCalls.push(opts);
        yield* stopChunks('{"selected_ids":["mem-keep"]}');
      },
    };
    const cfg = resolveAdapterConfig({
      sidecarMode: "parallel_shadow",
      shadowProvider: "custom-prov",
      shadowModel: "gemini-custom-shadow",
      shadowReasoningEffort: "medium",
    });
    const snap: ForkRequestSnapshot = {
      provider: "custom-prov",
      model: "gemini-custom-main",
      reasoningEffort: "high",
      tools: [],
      sessionId: "sess-shadow-gate",
    };

    const u2 = makeHuman("u2", "Which port does service alpha listen on?");
    const gateRes = await runRecallGate({
      llm: gateLlm,
      config: cfg,
      sessionId: "sess-shadow-gate",
      scope: "repo:/work/demo",
      humanPrompt: "Which port does service alpha listen on?",
      sessionMessages: [m1, m2],
      stepMessages: [u2],
      candidates: [cand1, cand2],
      maxSelected: 5,
      timeoutMs: 3000,
      snapshot: snap,
      hasMainSnapshot: true,
      shadowSession: shadow,
      expectedGeneration: shadow.getGeneration(),
    });

    assert.equal(gateRes.path, "shadow_branch");
    assert.deepEqual(gateRes.selectedIds, ["mem-keep"]);
    assert.equal(gateCalls.length, 1);
    const req = gateCalls[0]!;
    assert.equal(req.purpose, RECALL_GATE_PURPOSE);
    assert.equal(req.sessionId, shadow.shadowSessionId);
    assert.deepEqual(
      req.tools?.map((t) => t.name),
      SHADOW_FOUR_TOOL_SCHEMAS.map((t) => t.name),
      "Shadow transient branch must preserve fixed 4-tool array for KV-cache parity",
    );
    assert.deepEqual(
      req.messages.slice(0, beforeConv.length),
      beforeConv,
      "Shadow transient branch must preserve Shadow cached prefix byte-for-byte",
    );
    assert.equal(req.messages.length, beforeConv.length + 1);
    // Verify ZERO mutation of Shadow persistent state!
    assert.deepEqual(shadow.getConversationSnapshot(), beforeConv);
    assert.equal(shadow.getIngestedMessageIndex(), beforeIngested);
    assert.ok(
      !JSON.stringify(shadow.getConversationSnapshot()).includes("mem-reject"),
      "Rejected candidates must NEVER leak into Shadow persistent history",
    );

    // Now simulate Shadow busy with a long-running background [EXTRACT] turn!
    let releaseExtract!: () => void;
    const extractHold = new Promise<void>((r) => {
      releaseExtract = r;
    });
    const busyLlm: DshLlmLike = {
      async *stream() {
        await extractHold;
        yield* stopChunks("extract done");
      },
    };
    const extractPromise = shadow.runExtractTurn({
      llm: busyLlm,
      route: shadowRoute,
      mainMessages: [m1, m2, u2],
      instruction: "[EXTRACT] save",
      maxRounds: 2,
      timeoutMs: 10_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    // Wait a tick for [EXTRACT] to acquire Shadow lock
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(shadow.isBusy(), true);

    const busyGateCalls: DshGenerateOptions[] = [];
    const busyGateRes = await runRecallGate({
      llm: {
        async *stream(opts) {
          busyGateCalls.push(opts);
          yield* stopChunks('{"selected_ids":["mem-keep"]}');
        },
      },
      config: cfg,
      sessionId: "sess-shadow-gate",
      scope: "repo:/work/demo",
      humanPrompt: "Which port does service alpha listen on?",
      sessionMessages: [m1, m2],
      stepMessages: [u2],
      candidates: [cand1],
      maxSelected: 5,
      timeoutMs: 2000,
      snapshot: snap,
      hasMainSnapshot: true,
      shadowSession: shadow,
      expectedGeneration: shadow.getGeneration(),
    });

    assert.equal(busyGateRes.path, "stateless", "Busy Shadow lock must immediately use stateless 1-shot fallback");
    assert.deepEqual(busyGateRes.selectedIds, ["mem-keep"]);
    assert.equal(busyGateCalls.length, 1);
    assert.deepEqual(busyGateCalls[0]!.tools, []);
    assert.equal(busyGateCalls[0]!.purpose, RECALL_GATE_PURPOSE);
    assert.equal(shadow.isBusy(), true, "Extract must still be running unblocked");

    releaseExtract();
    await extractPromise;
  });

  it("5. Fork path: preserves byte-identical tools/effort/prefix (both systemInHistory=false & true) and falls back to stateless on custom model override", async () => {
    const mainTools: DshToolSchema[] = [
      { name: "bash", description: "run shell", parameters: { type: "object" } },
      { name: "memory_search", description: "search", parameters: { type: "object" } },
    ];
    const snapshot: ForkRequestSnapshot = {
      provider: "custom-fork-provider",
      model: "custom-fork-model",
      reasoningEffort: "high",
      tools: mainTools,
      toolHistory: { version: 1 },
      temperature: 0.2,
      maxTokens: 4096,
      sessionId: "sess-fork-gate",
    };
    const prefix = [
      makeSystem("sys-1", "Main system prompt"),
      makeHuman("u1", "First turn"),
      makeAssistant("a1", "First reply"),
    ];
    const u2 = makeHuman("u2", "Second turn asking about nginx proxy");
    const cand = makeCandidate({ id: "mem-nginx", title: "Nginx proxy timeout" });
    const cfg = resolveAdapterConfig({ sidecarMode: "fork" });

    // 5a. systemInHistory = false
    const callsFalse: DshGenerateOptions[] = [];
    const resFalse = await runRecallGate({
      llm: {
        async *stream(opts) {
          callsFalse.push(opts);
          yield* stopChunks('{"selected_ids":["mem-nginx"]}');
        },
      },
      config: cfg,
      sessionId: "sess-fork-gate",
      scope: "repo:/work/demo",
      humanPrompt: "Second turn asking about nginx proxy",
      sessionMessages: prefix,
      stepMessages: [u2],
      candidates: [cand],
      maxSelected: 5,
      timeoutMs: 3000,
      snapshot,
      hasMainSnapshot: true,
      systemInHistory: false,
    });
    assert.equal(resFalse.path, "fork_branch");
    assert.deepEqual(resFalse.selectedIds, ["mem-nginx"]);
    const reqF = callsFalse[0]!;
    assert.equal(reqF.provider, snapshot.provider);
    assert.equal(reqF.model, snapshot.model);
    assert.equal(reqF.reasoningEffort, "high");
    assert.deepEqual(reqF.tools, mainTools);
    assert.deepEqual(reqF.toolHistory, { version: 1 });
    assert.equal(reqF.system, undefined);
    assert.equal(reqF.purpose, RECALL_GATE_PURPOSE);
    assert.deepEqual(reqF.messages.slice(0, prefix.length), prefix);
    assert.deepEqual(reqF.messages[prefix.length], u2);
    assert.equal(reqF.messages.at(-1)!.role, "user");
    assert.ok(messageText(reqF.messages.at(-1)!).includes("<system-reminder>"));

    // 5b. systemInHistory = true
    const callsTrue: DshGenerateOptions[] = [];
    const resTrue = await runRecallGate({
      llm: {
        async *stream(opts) {
          callsTrue.push(opts);
          yield* stopChunks('{"selected_ids":["mem-nginx"]}');
        },
      },
      config: cfg,
      sessionId: "sess-fork-gate",
      scope: "repo:/work/demo",
      humanPrompt: "Second turn asking about nginx proxy",
      sessionMessages: prefix,
      stepMessages: [u2],
      candidates: [cand],
      maxSelected: 5,
      timeoutMs: 3000,
      snapshot,
      hasMainSnapshot: true,
      systemInHistory: true,
    });
    assert.equal(resTrue.path, "fork_branch");
    const reqT = callsTrue[0]!;
    assert.deepEqual(reqT.messages.slice(0, prefix.length), prefix);
    assert.equal(reqT.messages[prefix.length + 1]!.role, "system");
    assert.equal(reqT.messages[prefix.length + 2]!.role, "user");

    // 5c. Custom recallGateModel override -> MUST fall back to stateless (not break Fork KV prefix)
    const callsOverride: DshGenerateOptions[] = [];
    const resOverride = await runRecallGate({
      llm: {
        async *stream(opts) {
          callsOverride.push(opts);
          yield* stopChunks('{"selected_ids":["mem-nginx"]}');
        },
      },
      config: { ...cfg, recallGateModel: "dedicated-fast-gate" },
      sessionId: "sess-fork-gate",
      scope: "repo:/work/demo",
      humanPrompt: "Second turn asking about nginx proxy",
      sessionMessages: prefix,
      stepMessages: [u2],
      candidates: [cand],
      maxSelected: 5,
      timeoutMs: 3000,
      snapshot,
      hasMainSnapshot: true,
    });
    assert.equal(resOverride.path, "stateless");
    assert.equal(callsOverride[0]!.model, "dedicated-fast-gate");
    assert.deepEqual(callsOverride[0]!.tools, []);
  });

  it("6. Enforces strict whitelist, recallLimit cap, and fail-closed safety (timeout, abort, error, malformed JSON, tool-call attempt)", async () => {
    const c1 = makeCandidate({ id: "id-1", title: "One" });
    const c2 = makeCandidate({ id: "id-2", title: "Two" });
    const c3 = makeCandidate({ id: "id-3", title: "Three" });
    const cfg = resolveAdapterConfig({ sidecarMode: "fork" });
    const baseParams = {
      config: cfg,
      sessionId: "sess-safety",
      scope: "global",
      humanPrompt: "test prompt",
      sessionMessages: [] as DshMessage[],
      stepMessages: [makeHuman("u1", "test prompt")],
      candidates: [c1, c2, c3],
      maxSelected: 2,
      timeoutMs: 2000,
      fallbackRoute: { provider: "p", model: "m" },
    };

    // Whitelist + recallLimit cap (2)
    const wl = await runRecallGate({
      ...baseParams,
      llm: {
        async *stream() {
          yield* stopChunks('{"selected_ids":["hallucinated-id","id-2","id-1","id-3"]}');
        },
      },
    });
    assert.deepEqual(wl.selectedIds, ["id-2", "id-1"]);
    assert.deepEqual(wl.rejectedIds, ["hallucinated-id", "id-3"]);
    assert.equal(wl.failedClosed, false);

    // Timeout fail-closed
    const t0 = Date.now();
    const to = await runRecallGate({
      ...baseParams,
      timeoutMs: 50,
      llm: {
        async *stream(opts) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 5000);
            timer.unref?.();
            opts.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(opts.signal?.reason ?? new Error("aborted"));
              },
              { once: true },
            );
          });
          yield* stopChunks('{"selected_ids":["id-1"]}');
        },
      },
    });
    assert.ok(Date.now() - t0 < 1000, "Timeout must abort promptly");
    assert.deepEqual(to.selectedIds, []);
    assert.equal(to.timedOut, true);
    assert.equal(to.failedClosed, true);

    // Caller abort fail-closed
    const ac = new AbortController();
    ac.abort(new Error("user cancelled"));
    const ab = await runRecallGate({
      ...baseParams,
      signal: ac.signal,
      llm: {
        async *stream() {
          yield* stopChunks('{"selected_ids":["id-1"]}');
        },
      },
    });
    assert.deepEqual(ab.selectedIds, []);
    assert.equal(ab.aborted, true);
    assert.equal(ab.llmCalled, false);

    // Malformed JSON fail-closed
    const bad = await runRecallGate({
      ...baseParams,
      llm: {
        async *stream() {
          yield* stopChunks("I think id-1 looks relevant!");
        },
      },
    });
    assert.deepEqual(bad.selectedIds, []);
    assert.equal(bad.failedClosed, true);

    // LLM throws error fail-closed
    const errRes = await runRecallGate({
      ...baseParams,
      llm: {
        async *stream() {
          throw new Error("upstream 503");
        },
      },
    });
    assert.deepEqual(errRes.selectedIds, []);
    assert.equal(errRes.failedClosed, true);

    // Tool-call attempt in single-shot mode -> fail closed with ZERO local tool execution
    const tcRes = await runRecallGate({
      ...baseParams,
      llm: {
        async *stream() {
          yield {
            type: "block-end",
            index: 0,
            block: { type: "tool-call", id: "tc-1", name: "memory_search", arguments: '{"query":"x"}' },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
        },
      },
    });
    assert.deepEqual(tcRes.selectedIds, []);
    assert.equal(tcRes.failedClosed, true);

    // Truncated stream with valid JSON text but NO finish chunk -> MUST fail closed!
    const truncRes = await runRecallGate({
      ...baseParams,
      llm: {
        async *stream() {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "text-delta", index: 0, text: '{"selected_ids":["id-1"]}' };
          yield {
            type: "block-end",
            index: 0,
            block: { type: "text", text: '{"selected_ids":["id-1"]}' },
          };
          // Stream ends without any `finish` chunk!
        },
      },
    });
    assert.deepEqual(truncRes.selectedIds, []);
    assert.deepEqual(truncRes.selectedItems, []);
    assert.equal(truncRes.llmCalled, true);
    assert.equal(truncRes.failedClosed, true);
    assert.match(truncRes.error ?? "", /without a finish chunk/u);

    // Non-stop finish (e.g. max-tokens length truncation) with valid JSON -> MUST fail closed!
    const lengthRes = await runRecallGate({
      ...baseParams,
      llm: {
        async *stream() {
          yield { type: "text-delta", index: 0, text: '{"selected_ids":["id-1"]}' };
          yield { type: "finish", reason: { kind: "length" } };
        },
      },
    });
    assert.deepEqual(lengthRes.selectedIds, []);
    assert.equal(lengthRes.failedClosed, true);
  });

  it("7. End-to-end LiteMemDshAdapter: default session_gate calls /v1/search (not /v1/recall), short-circuits on empty candidates, renders verbatim, tracks dedup/activity/usage-hits, respects off/heuristic/subagent/readonly", async () => {
    const expKeep = await store.create({
      kind: "experience",
      scope: "global",
      title: "NebulaMQ TLS handshake requires ALPN h2",
      applies_when: "connecting to NebulaMQ broker",
      content: "Pass --alpn=h2 when connecting to NebulaMQ TLS port 9444.",
      keywords: "nebulamq tls alpn h2 9444",
      origin: "agent",
      force: true,
    });
    const expDrop = await store.create({
      kind: "experience",
      scope: "global",
      title: "NebulaMQ legacy log rotation",
      applies_when: "configuring logrotate",
      content: "Rotate NebulaMQ debug logs daily.",
      keywords: "nebulamq logrotate logs",
      origin: "agent",
      force: true,
    });
    const longSop = [
      "# NebulaMQ TLS Certificate Rotation SOP",
      "Procedure for rotating NebulaMQ TLS certificates without dropping active consumers.",
      "",
      "## Step 1: Stage New Cert",
      "Copy new cert to /etc/nebulamq/certs/next.pem and verify chain with openssl verify across every broker node before signalling reload.",
      "",
      "## Step 2: Reload",
      "Send SIGHUP to nebulamq-broker and confirm ALPN h2 handshakes succeed.",
    ].join("\n");
    const skillMem = await store.create({
      kind: "skill",
      scope: "global",
      title: "NebulaMQ TLS Certificate Rotation SOP",
      applies_when: "rotating NebulaMQ TLS certs",
      content: longSop,
      keywords: "nebulamq tls cert rotation sop",
      origin: "user",
      force: true,
    });

    const keepId = expKeep.memory!.id;
    const dropId = expDrop.memory!.id;
    const skillId = skillMem.memory!.id;
    const threeDaysLater = Date.now() + 3 * MS_PER_DAY;

    let searchHttpCount = 0;
    let recallHttpCount = 0;
    const usageHitPayloads: string[][] = [];

    const client = new LiteMemClient({
      baseUrl,
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/v1/search")) searchHttpCount++;
        if (url.includes("/v1/recall")) recallHttpCount++;
        if (url.includes("/v1/usage-hits") && typeof init?.body === "string") {
          const parsed = JSON.parse(init.body) as { ids?: string[] };
          if (Array.isArray(parsed.ids)) usageHitPayloads.push(parsed.ids);
        }
        return globalThis.fetch(input, init);
      },
    });

    const host = new GateTestHost(async function* (opts) {
      if (opts.purpose === RECALL_GATE_PURPOSE) {
        yield* stopChunks(JSON.stringify({ selected_ids: [keepId, skillId] }));
        return;
      }
      yield* stopChunks("main reply");
    });

    const readOnlyRoot = path.join(tmpDir, "temp-workspaces");
    const roDir = path.join(readOnlyRoot, "scratch-1");
    fs.mkdirSync(roDir, { recursive: true });

    const adapter = new LiteMemDshAdapter(
      host.ctx,
      {
        baseUrl,
        readOnlyDirectories: [readOnlyRoot],
        idleFlushMs: 0,
        activityStorePath: null,
        now: () => threeDaysLater,
      },
      client,
    );
    adapter.mount();

    try {
      const sess = new GateTestSession("sess-e2e-gate", tmpDir);
      const agent = makeAgent(host, sess, {
        provider: "my-provider",
        model: "my-model-1",
        reasoningEffort: "high",
      });

      // 7a. Empty search candidates -> 0 LLM calls!
      host.emitSessionEvent(sess, { type: "turn/start", seq: 1, data: { turn: 1 } });
      const emptyStep = await host.runPreStep({
        agent,
        messages: [makeHuman("u-empty", "xyzzy completely unmatched token 99999")],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(emptyStep.kind, "enter");
      assert.equal(emptyStep.messages.length, 1);
      assert.equal(host.llmCalls.length, 0, "Empty search candidates MUST short-circuit with 0 LLM calls");
      assert.equal(recallHttpCount, 0, "session_gate must NOT call /v1/recall");
      assert.equal(searchHttpCount, 1);

      // 7b. Non-empty search candidates -> Turn 1 stateless gate selects keepId + skillId (drops dropId)
      const step1 = await host.runPreStep({
        agent,
        messages: [makeHuman("u-nebula", "How do I connect to NebulaMQ TLS and rotate certs?")],
        turn: 1,
        step: 2,
        signal: new AbortController().signal,
      });
      assert.equal(step1.kind, "enter");
      assert.equal(step1.messages.length, 2);
      const recallXml = messageText(step1.messages[1]!);
      assert.ok(recallXml.includes('<litemem-recall source="recall">'));
      assert.ok(recallXml.includes(keepId));
      assert.ok(recallXml.includes("--alpn=h2"));
      assert.ok(recallXml.includes("Staleness notice"));
      assert.ok(recallXml.includes(`<litemem-skill-summary id="${skillId}"`));
      assert.ok(!recallXml.includes(dropId), "Rejected candidate must NOT be injected");
      assert.equal(recallHttpCount, 0);
      assert.equal(host.llmCalls.length, 1);
      assert.equal(host.llmCalls[0]!.purpose, RECALL_GATE_PURPOSE);
      // Recall Gate must NEVER overwrite lastMainRequestSnapshot
      assert.equal(adapter.getSessionState(sess.id)!.hasMainRequestSnapshot, false);

      for (const m of step1.messages) sess.push(m);

      // Verify Turn read attribution & usage-hits reporting
      const act = await adapter.getSessionActivity(sess.id, { includeRevisionsFallback: false });
      assert.equal(act.turns.length, 1);
      const recallReads = act.turns[0]!.reads.filter((r) => r.source === "recall");
      assert.deepEqual(
        recallReads.map((r) => r.id),
        [keepId, skillId],
      );
      assert.equal(recallReads.find((r) => r.id === skillId)?.contentMode, "summary");

      await new Promise((r) => setTimeout(r, 40));
      await store.flushUsageHits();
      assert.equal(store.getById(keepId)!.recall_count, 1);
      assert.equal(store.getById(skillId)!.recall_count, 1);
      assert.equal(store.getById(dropId)!.recall_count, 0, "Rejected candidate must NOT increment recall_count");
      assert.ok(usageHitPayloads.some((ids) => ids.includes(keepId) && ids.includes(skillId)));

      // 7c. Dedup check: asking again excludes BOTH keepId (fullSurfaced) and skillId (hintedSkill)!
      // Only dropId remains in search, and gate returning keepId/skillId gets rejected by whitelist -> 0 injected!
      const step2 = await host.runPreStep({
        agent,
        messages: [makeHuman("u-nebula-2", "Remind me about NebulaMQ TLS")],
        turn: 2,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(step2.kind, "enter");
      assert.equal(step2.messages.length, 1, "Already surfaced/hinted IDs must not repeat");

      // 7d. Subagent boundary: skipped completely (0 search/gate calls)
      const beforeSubSearch = searchHttpCount;
      const beforeSubLlm = host.llmCalls.length;
      const subSess = new GateTestSession("sess-sub", tmpDir, "subagent");
      const subAgent = makeAgent(host, subSess, { provider: "my-provider", model: "my-model-1" });
      const subStep = await host.runPreStep({
        agent: subAgent,
        messages: [makeHuman("u-sub", "NebulaMQ TLS alpn")],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(subStep.kind, "enter");
      assert.equal(subStep.messages.length, 1);
      assert.equal(searchHttpCount, beforeSubSearch);
      assert.equal(host.llmCalls.length, beforeSubLlm);

      // 7e. Read-only temp workspace: still runs session_gate READ path with scope="global"
      const roSess = new GateTestSession("sess-ro", roDir, "interactive");
      const roAgent = makeAgent(host, roSess, { provider: "my-provider", model: "my-model-1" });
      const roStep = await host.runPreStep({
        agent: roAgent,
        messages: [makeHuman("u-ro", "NebulaMQ TLS alpn")],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(roStep.kind, "enter");
      assert.equal(roStep.messages.length, 2);
      assert.ok(messageText(roStep.messages[1]!).includes(keepId));
      assert.equal(adapter.getSessionState(roSess.id)!.readOnly, true);
      assert.equal(adapter.getSessionState(roSess.id)!.scope, "global");
    } finally {
      await adapter.dispose();
    }

    // 7f. recallMode: "off" skips Layer 2 completely (0 search, 0 recall, 0 LLM calls)
    const offHost = new GateTestHost();
    const beforeOffSearch = searchHttpCount;
    const beforeOffRecall = recallHttpCount;
    const offAdapter = new LiteMemDshAdapter(
      offHost.ctx,
      { baseUrl, recallMode: "off", idleFlushMs: 0, activityStorePath: null },
      client,
    );
    offAdapter.mount();
    try {
      const offSess = new GateTestSession("sess-off", tmpDir);
      const offAgent = makeAgent(offHost, offSess, { provider: "p", model: "m" });
      const dec = await offHost.runPreStep({
        agent: offAgent,
        messages: [makeHuman("u-off", "NebulaMQ TLS alpn")],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(dec.kind, "enter");
      assert.equal(dec.messages.length, 1);
      assert.equal(searchHttpCount, beforeOffSearch);
      assert.equal(recallHttpCount, beforeOffRecall);
      assert.equal(offHost.llmCalls.length, 0);
    } finally {
      await offAdapter.dispose();
    }

    // 7g. recallMode: "heuristic" calls /v1/recall directly with 0 LLM calls
    const heurHost = new GateTestHost();
    const beforeHeurRecall = recallHttpCount;
    const heurAdapter = new LiteMemDshAdapter(
      heurHost.ctx,
      { baseUrl, recallMode: "heuristic", idleFlushMs: 0, activityStorePath: null },
      client,
    );
    heurAdapter.mount();
    try {
      const heurSess = new GateTestSession("sess-heur", tmpDir);
      const heurAgent = makeAgent(heurHost, heurSess, { provider: "p", model: "m" });
      const dec = await heurHost.runPreStep({
        agent: heurAgent,
        messages: [makeHuman("u-heur", "NebulaMQ TLS alpn h2 9444")],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(dec.kind, "enter");
      assert.equal(recallHttpCount, beforeHeurRecall + 1);
      assert.equal(heurHost.llmCalls.length, 0);
    } finally {
      await heurAdapter.dispose();
    }
  });

  it("8. LiteMemClient.reportD2dFeedback() and GlobalConsolidator emit accurate D2D positive/negative feedback (best-effort, non-blocking)", async () => {
    // 8a. Pure unit check on buildConsolidatorD2dFeedbackEvents
    const brief = (id: string, kind: MemoryRecord["kind"] = "experience") => ({
      id,
      kind,
      scope: "global",
      title: `Title ${id}`,
      pinned: false,
      recall_count: 1,
      last_recalled_at: 1000,
      last_confirmed_at: 1000,
      updated_at: 1000,
      created_at: 1000,
    });

    const items: ConsolidationWorkItem[] = [
      {
        category: "near_duplicate",
        cluster: {
          fingerprint: "fp-dup-mutated",
          kind: "experience",
          scopes: ["global"],
          max_similarity: 0.94,
          min_cosine: 0.88,
          avg_cosine: 0.91,
          members: [brief("m1"), brief("m2")],
          all_member_ids: ["m1", "m2"],
        } as any,
      },
      {
        category: "skill_promotion",
        cluster: {
          fingerprint: "fp-promote-cooled",
          type: "promote_new",
          scope: "global",
          max_similarity: 0.81,
          avg_cosine: 0.79,
          total_content_chars: 1200,
          total_recall_count: 4,
          members: [brief("p1"), brief("p2"), brief("p3")],
        } as any,
      },
      {
        category: "skill_promotion",
        cluster: {
          fingerprint: "fp-absorb-mutated",
          type: "absorb_into_skill",
          scope: "global",
          target_skill: brief("sk-target", "skill"),
          max_similarity: 0.86,
          members: [brief("e1")],
          total_content_chars: 500,
          total_recall_count: 2,
        },
      },
      {
        // Guardrail-rejected / neither mutated nor cooled -> MUST emit nothing
        category: "near_duplicate",
        cluster: {
          fingerprint: "fp-blocked",
          kind: "fact",
          scopes: ["global"],
          max_similarity: 0.92,
          members: [brief("b1", "fact"), brief("b2", "fact")],
          all_member_ids: ["b1", "b2"],
        },
      },
      {
        // Non-cosine category -> MUST emit nothing
        category: "cold_stale_fact",
        fact: {
          fingerprint: "fp-cold",
          memory: brief("c1", "fact"),
          age_days: 90,
          last_activity_at: 1000,
        },
      },
    ];

    const built = buildConsolidatorD2dFeedbackEvents(
      items,
      new Set(["m1", "sk-target"]),
      new Set(["fp-promote-cooled", "fp-cold"]),
    );
    assert.deepEqual(built, [
      {
        task: "near_duplicate",
        cosine: 0.88,
        label: 1,
        source: "consolidator",
        pair_key: "fp-dup-mutated",
      },
      {
        task: "skill_promote",
        cosine: 0.79,
        label: 0,
        source: "consolidator",
        pair_key: "fp-promote-cooled",
      },
      {
        task: "skill_absorb",
        cosine: 0.86,
        label: 1,
        source: "consolidator",
        pair_key: "fp-absorb-mutated",
      },
    ]);

    // 8b. LiteMemClient.reportD2dFeedback wire contract & sanitization
    const postedBatches: D2dCalibrationFeedbackEvent[][] = [];
    const mockClient = new LiteMemClient({
      baseUrl: "http://127.0.0.1:9999",
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        assert.ok(url.endsWith("/v1/calibration/d2d-feedback"));
        assert.equal(init?.method, "POST");
        const body = JSON.parse(String(init?.body)) as { events: D2dCalibrationFeedbackEvent[] };
        postedBatches.push(body.events);
        return new Response(
          JSON.stringify({ recorded: body.events.length, calibrated: true, state: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const fbRes = await mockClient.reportD2dFeedback([
      ...built,
      // Invalid cosine out of range -> dropped cleanly
      { task: "near_duplicate", cosine: 1.5, label: 1 },
    ]);
    assert.equal(fbRes.recorded, 3);
    assert.equal(fbRes.calibrated, true);
    assert.equal(postedBatches.length, 1);
    assert.equal(postedBatches[0]!.length, 3);

    // 8c. End-to-end GlobalConsolidator.run() fires positive (merged) + negative (cooled) D2D feedback
    const dup1 = await store.create({
      kind: "experience",
      scope: "global",
      title: "Redis pool keepalive 1",
      content: "Enable TCP keepalive on Redis pool.",
      keywords: "redis pool keepalive",
      force: true,
    });
    const dup2 = await store.create({
      kind: "experience",
      scope: "global",
      title: "Redis pool keepalive 2",
      content: "Enable TCP keepalive on Redis pool connections.",
      keywords: "redis pool keepalive",
      force: true,
    });
    const skip1 = await store.create({
      kind: "experience",
      scope: "global",
      title: "Postgres vacuum tuning",
      content: "Tune autovacuum scale factor for large tables.",
      keywords: "postgres vacuum",
      force: true,
    });
    const skip2 = await store.create({
      kind: "experience",
      scope: "global",
      title: "Postgres connection pooler",
      content: "Use PgBouncer in transaction mode.",
      keywords: "postgres pgbouncer",
      force: true,
    });

    const recordedFeedback: D2dCalibrationFeedbackEvent[] = [];
    const realClient = new LiteMemClient({ baseUrl });
    const fakeReport: DoctorReport = {
      generated_at: Date.now(),
      stale_fact_days: 30,
      summary: {
        total_active: 4,
        by_kind: { preference: 0, experience: 4, fact: 0, skill: 0 },
        pinned_count: 0,
        pinned_preference_tokens: 0,
        bootstrap_max_tokens: 5000,
        total_recall_hits: 0,
        never_recalled_count: 4,
      },
      near_duplicate_clusters: [
        {
          fingerprint: "nd-merge-fp",
          kind: "experience",
          scopes: ["global"],
          max_similarity: 0.93,
          min_cosine: 0.89,
          members: [brief(dup1.memory!.id), brief(dup2.memory!.id)],
          all_member_ids: [dup1.memory!.id, dup2.memory!.id],
        } as any,
        {
          fingerprint: "nd-skip-fp",
          kind: "experience",
          scopes: ["global"],
          max_similarity: 0.83,
          min_cosine: 0.81,
          members: [brief(skip1.memory!.id), brief(skip2.memory!.id)],
          all_member_ids: [skip1.memory!.id, skip2.memory!.id],
        } as any,
      ],
      skill_promotion_clusters: [],
      dead_path_candidates: [],
      cold_stale_facts: [],
      hot_memories: [],
      cold_memories: [],
      suppressed_count: 0,
      suppressed_candidates: [],
      needs_consolidation: true,
    };

    const instrumentedClient = Object.create(realClient) as LiteMemClient;
    instrumentedClient.getDoctor = async () => fakeReport;
    instrumentedClient.reportD2dFeedback = async (events) => {
      recordedFeedback.push(...events);
      // Simulate server error on feedback endpoint -> must NOT fail consolidation!
      throw new Error("simulated d2d endpoint unavailable");
    };

    let round = 0;
    const consolidatorLlm: DshLlmLike = {
      async *stream() {
        round++;
        if (round === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "c-upd-1",
              name: "memory_update",
              arguments: JSON.stringify({
                id: dup1.memory!.id,
                content: "Enable TCP keepalive on all Redis pool connections.",
                replaces: [dup2.memory!.id],
                expected_updated_at: dup1.memory!.updated_at,
                reason: "Merge duplicate Redis keepalive experiences",
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield* stopChunks("Merged Redis cluster and skipped distinct Postgres cluster.");
      },
    };

    const consolidator = new GlobalConsolidator({
      client: instrumentedClient,
      statePath: null,
      enableAutoConsolidation: true,
      minIntervalMs: 1000,
      weeklyIntervalMs: 1000,
      writeThreshold: 1,
      maxClustersPerRun: 5,
      maxDeletesPerRun: 3,
      maxWritesPerRun: 10,
      reviewCooldownMs: 60_000,
    });

    const summary = await consolidator.run({
      llm: consolidatorLlm,
      route: { provider: "p", model: "m" },
      trigger: "manual",
    });
    assert.equal(summary.status, "completed");
    assert.deepEqual(summary.updatedIds, [dup1.memory!.id]);
    assert.deepEqual(summary.supersededIds, [dup2.memory!.id]);
    assert.equal(summary.cooledCount, 1);

    // Wait briefly for fire-and-forget reportD2dFeedback promise
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(recordedFeedback, [
      {
        task: "near_duplicate",
        cosine: 0.89,
        label: 1,
        source: "consolidator",
        pair_key: "nd-merge-fp",
      },
      {
        task: "near_duplicate",
        cosine: 0.81,
        label: 0,
        source: "consolidator",
        pair_key: "nd-skip-fp",
      },
    ]);
  });

  it("9. Isolates Recall Gate routes strictly per session (never falls back to cross-session lastCapturedRoute) and fails closed on unresolved cold start", async () => {
    const mem = await store.create({
      kind: "fact",
      scope: "global",
      title: "QuantumLedger quorum port 7701",
      applies_when: "configuring QuantumLedger quorum",
      content: "QuantumLedger quorum RPC listens strictly on TCP port 7701.",
      keywords: "quantumledger quorum rpc 7701",
      origin: "agent",
      force: true,
    });
    const memId = mem.memory!.id;

    const host = new GateTestHost(async function* (opts) {
      if (opts.purpose === RECALL_GATE_PURPOSE) {
        yield* stopChunks(JSON.stringify({ selected_ids: [memId] }));
        return;
      }
      yield* stopChunks("main reply");
    });
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      sidecarMode: "fork",
      idleFlushMs: 0,
      activityStorePath: null,
      enableReminder: false,
    });
    adapter.mount();

    try {
      const allToolSchemas: DshToolSchema[] = [...host.tools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));

      // Session A: runs on provider-alpha / model-alpha and populates adapter's internal lastCapturedRoute via llm/stream
      const sessA = new GateTestSession("sess-route-a", tmpDir);
      const agentA = makeAgent(host, sessA, {
        provider: "provider-alpha",
        model: "model-alpha",
        reasoningEffort: "high",
      });
      await host.emitSerial("agent/created", { agent: agentA, source: "new" });
      for await (const _ of host.llm.stream({
        provider: "provider-alpha",
        model: "model-alpha",
        reasoningEffort: "high",
        messages: [makeHuman("u-a0", "init session A")],
        tools: allToolSchemas,
        sessionId: sessA.id,
      })) {
        // consume main request so lastCapturedRoute = provider-alpha/model-alpha
      }
      assert.equal(adapter.getSessionState(sessA.id)!.hasMainRequestSnapshot, true);

      const stepA = await host.runPreStep({
        agent: agentA,
        messages: [makeHuman("u-a1", "Check QuantumLedger quorum port 7701")],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(stepA.kind, "enter");
      assert.equal(stepA.messages.length, 2);
      const gateCallA = host.llmCalls.find(
        (c) => c.purpose === RECALL_GATE_PURPOSE && c.sessionId === sessA.id,
      );
      assert.ok(gateCallA, "Session A must run Recall Gate on its own route");
      assert.equal(gateCallA.provider, "provider-alpha");
      assert.equal(gateCallA.model, "model-alpha");
      assert.equal(gateCallA.reasoningEffort, "high");

      // Session B: distinct route (provider-beta / model-beta) on Turn 1 -> MUST use provider-beta/model-beta
      const sessB = new GateTestSession("sess-route-b", tmpDir);
      const agentB = makeAgent(host, sessB, {
        provider: "provider-beta",
        model: "model-beta",
        reasoningEffort: "medium",
      });
      const stepB = await host.runPreStep({
        agent: agentB,
        messages: [makeHuman("u-b1", "Check QuantumLedger quorum port 7701")],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(stepB.kind, "enter");
      assert.equal(stepB.messages.length, 2);
      const gateCallB = host.llmCalls.find(
        (c) =>
          c.purpose === RECALL_GATE_PURPOSE &&
          c.sessionId === `litemem-recall-gate-${sessB.id}`,
      );
      assert.ok(gateCallB, "Session B must run Recall Gate on its own Turn 1 route");
      assert.equal(gateCallB.provider, "provider-beta");
      assert.equal(gateCallB.model, "model-beta");
      assert.equal(gateCallB.reasoningEffort, "medium");

      // Session C (unresolved cold start): NO session/agent route, NO modelSelection, NO agentDefaultModel, NO overrides.
      // MUST fail closed with 0 LLM calls — NEVER inherit Session A's cross-session lastCapturedRoute!
      const callsBeforeC = host.llmCalls.length;
      const sessC = new GateTestSession("sess-route-c-cold", tmpDir);
      const agentC = makeAgent(host, sessC); // no model/options configured
      const stepC = await host.runPreStep({
        agent: agentC,
        messages: [makeHuman("u-c1", "Check QuantumLedger quorum port 7701")],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(stepC.kind, "enter");
      assert.equal(
        stepC.messages.length,
        1,
        "Unresolved cold-start session must fail closed without injecting recall",
      );
      assert.equal(
        host.llmCalls.length,
        callsBeforeC,
        "Unresolved cold-start session must make 0 LLM calls (never reuse another session's lastCapturedRoute)",
      );

      // Configured host default (`agentDefaultModel`) DOES resolve cleanly for Session C when present
      host.defaultModelSelection = {
        provider: "configured-default-provider",
        model: "configured-default-model",
        reasoningEffort: "low",
      };
      const stepCDefault = await host.runPreStep({
        agent: agentC,
        messages: [makeHuman("u-c2", "Check QuantumLedger quorum port 7701")],
        turn: 2,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(stepCDefault.kind, "enter");
      assert.equal(stepCDefault.messages.length, 2);
      const gateCallC = host.llmCalls.at(-1)!;
      assert.equal(gateCallC.purpose, RECALL_GATE_PURPOSE);
      assert.equal(gateCallC.provider, "configured-default-provider");
      assert.equal(gateCallC.model, "configured-default-model");
      assert.equal(gateCallC.reasoningEffort, "low");

      // Session D (Turn 1 with DSH 0.4.0-rc.1 `payload.modelSelection`): takes priority over `agentDefaultModel`
      // even when agent.options/agent.model are absent, and stays strictly isolated per session.
      const sessD = new GateTestSession("sess-route-d-selection", tmpDir);
      const agentD = makeAgent(host, sessD);
      const stepD = await host.runPreStep({
        agent: agentD,
        messages: [makeHuman("u-d1", "Check QuantumLedger quorum port 7701")],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: {
          provider: "step-selection-provider",
          model: "step-selection-model",
          reasoningEffort: "high",
        },
      });
      assert.equal(stepD.kind, "enter");
      assert.equal(stepD.messages.length, 2);
      const gateCallD = host.llmCalls.at(-1)!;
      assert.equal(gateCallD.purpose, RECALL_GATE_PURPOSE);
      assert.equal(gateCallD.provider, "step-selection-provider");
      assert.equal(gateCallD.model, "step-selection-model");
      assert.equal(gateCallD.reasoningEffort, "high");

      // Clearing explicit reasoningEffort (`high` -> omitted) on the SAME provider/model on Session A:
      // DSH treats omitted effort as a distinct selection following adapter defaults, so Recall Gate
      // MUST invalidate the old fork prefix and send reasoningEffort=undefined (NOT stale "high").
      const stepAClearedEffort = await host.runPreStep({
        agent: agentA,
        messages: [makeHuman("u-a2-clear", "Check QuantumLedger quorum port 7701")],
        turn: 2,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: {
          provider: "provider-alpha",
          model: "model-alpha",
        },
      });
      assert.equal(stepAClearedEffort.kind, "enter");
      assert.equal(stepAClearedEffort.messages.length, 2);
      const gateCallACleared = host.llmCalls.at(-1)!;
      assert.equal(gateCallACleared.purpose, RECALL_GATE_PURPOSE);
      assert.equal(gateCallACleared.provider, "provider-alpha");
      assert.equal(gateCallACleared.model, "model-alpha");
      assert.equal(
        gateCallACleared.reasoningEffort,
        undefined,
        "Clearing explicit effort on same provider/model must omit reasoningEffort instead of sending stale 'high'",
      );
      assert.deepEqual(
        gateCallACleared.tools,
        [],
        "Clearing explicit effort on same provider/model must invalidate the old fork prefix",
      );

      // Unchanged adapter-defaulted effort (`adapterDefaults.reasoningEffort === true`):
      // Turn 1 had omitted effort materialized by adapter to "medium"; Turn 2 omits effort on the same
      // provider/model -> MUST preserve fork reuse with byte-identical tools and materialized "medium" effort.
      const sessDefault = new GateTestSession("sess-route-default-effort", tmpDir);
      sessDefault.headerSnapshot = {
        config: {
          provider: "provider-defaulted",
          model: "model-defaulted",
          reasoningEffort: "medium",
        },
        adapterDefaults: { reasoningEffort: true },
        tools: allToolSchemas,
      };
      const agentDefault = makeAgent(host, sessDefault, {
        provider: "provider-defaulted",
        model: "model-defaulted",
      });
      await host.emitSerial("agent/created", { agent: agentDefault, source: "new" });
      for await (const _ of host.llm.stream({
        provider: "provider-defaulted",
        model: "model-defaulted",
        reasoningEffort: "medium",
        messages: [makeHuman("u-def0", "init defaulted session")],
        tools: allToolSchemas,
        sessionId: sessDefault.id,
      })) {
        // capture Turn 1 main snapshot with adapter-materialized "medium"
      }
      const stepDefaultTurn2 = await host.runPreStep({
        agent: agentDefault,
        messages: [makeHuman("u-def1", "Check QuantumLedger quorum port 7701")],
        turn: 2,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: {
          provider: "provider-defaulted",
          model: "model-defaulted",
        },
      });
      assert.equal(stepDefaultTurn2.kind, "enter");
      assert.equal(stepDefaultTurn2.messages.length, 2);
      const gateCallDefaultTurn2 = host.llmCalls.at(-1)!;
      assert.equal(gateCallDefaultTurn2.purpose, RECALL_GATE_PURPOSE);
      assert.equal(gateCallDefaultTurn2.provider, "provider-defaulted");
      assert.equal(gateCallDefaultTurn2.model, "model-defaulted");
      assert.equal(gateCallDefaultTurn2.reasoningEffort, "medium");
      assert.deepEqual(
        gateCallDefaultTurn2.tools,
        allToolSchemas,
        "Unchanged adapter-defaulted selection must preserve fork_branch reuse with byte-identical tools",
      );

      // Mid-session model switch on Session A: `payload.modelSelection` supersedes Turn 1's snapshot
      // and switches Recall Gate cleanly to the newly selected route (stateless, not forking old prefix).
      const stepASwitched = await host.runPreStep({
        agent: agentA,
        messages: [makeHuman("u-a2", "Check QuantumLedger quorum port 7701")],
        turn: 3,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: {
          provider: "provider-gamma",
          model: "model-gamma",
          reasoningEffort: "medium",
        },
      });
      assert.equal(stepASwitched.kind, "enter");
      assert.equal(stepASwitched.messages.length, 2);
      const gateCallASwitched = host.llmCalls.at(-1)!;
      assert.equal(gateCallASwitched.purpose, RECALL_GATE_PURPOSE);
      assert.equal(gateCallASwitched.provider, "provider-gamma");
      assert.equal(gateCallASwitched.model, "model-gamma");
      assert.equal(gateCallASwitched.reasoningEffort, "medium");
      assert.deepEqual(
        gateCallASwitched.tools,
        [],
        "Switched model must not fork-branch off the previous model's snapshot prefix",
      );
    } finally {
      await adapter.dispose();
    }
  });
});
