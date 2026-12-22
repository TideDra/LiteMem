import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { resolveConfig, resolveDefaultSkillAssetsDir } from "../../../src/config.ts";
import { startHttpServer, type StartedServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import {
  DEFAULT_SHADOW_COMPACTION_TARGET_RATIO,
  DEFAULT_SHADOW_COMPACTION_TRIGGER_RATIO,
  LiteMemClient,
  LiteMemDshAdapter,
  ParallelShadowSession,
  SHADOW_COMPACTION_PURPOSE,
  SHADOW_FOUR_TOOL_SCHEMAS,
  SHADOW_SYSTEM_PROMPT,
  clampCompactionRatios,
  deriveEffectiveInputBudget,
  estimateShadowMessagesTokens,
  isContextOverflowError,
  isInsideForkLlmCall,
  messageText,
  resolveAdapterConfig,
  type DshAgentLike,
  type DshContextLike,
  type DshEpochHeader,
  type DshGenerateOptions,
  type DshLlmLike,
  type DshMessage,
  type DshResolvedModelInfo,
  type DshSessionEvent,
  type DshSessionLike,
  type DshStreamChunk,
  type DshToolDefinition,
  type ShadowRouteConfig,
} from "../index.ts";

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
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
    source: { kind: "model", provider: "github-copilot-live", model: "gemini-4-neon" },
  };
}

function makeShadowRoute(overrides: Partial<ShadowRouteConfig> = {}): ShadowRouteConfig {
  return {
    mode: "parallel_shadow",
    provider: overrides.provider ?? "github-copilot-live",
    model: overrides.model ?? "gemini-4-hydrogen",
    reasoningEffort: overrides.reasoningEffort ?? "medium",
  };
}

class MockDshHost {
  readonly registeredTools = new Map<string, DshToolDefinition>();
  readonly listeners = new Map<string, Array<(...args: any[]) => any>>();
  readonly llmCalls: DshGenerateOptions[] = [];
  readonly modelInfoLookups: Array<{ provider: string; model: string }> = [];
  llmHandler: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>;
  modelInfoHandler?: (
    provider: string,
    model: string,
    signal?: AbortSignal,
  ) => Promise<DshResolvedModelInfo | undefined>;
  readonly llm: DshLlmLike;
  readonly ctx: DshContextLike;

  constructor(
    handler?: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>,
    modelInfoHandler?: (
      provider: string,
      model: string,
      signal?: AbortSignal,
    ) => Promise<DshResolvedModelInfo | undefined>,
  ) {
    this.llmHandler =
      handler ??
      (async function* () {
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      });
    this.modelInfoHandler = modelInfoHandler;

    const self = this;
    this.llm = {
      stream(options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        self.llmCalls.push(options);
        const list = self.listeners.get("llm/stream") ?? [];
        let idx = 0;
        const dispatch = (): AsyncIterable<DshStreamChunk> => {
          const fn = list[idx++];
          if (!fn) return self.llmHandler(options);
          return fn(options, dispatch) as AsyncIterable<DshStreamChunk>;
        };
        return dispatch();
      },
      async resolveModelInfo(provider: string, model: string, signal?: AbortSignal) {
        self.modelInfoLookups.push({ provider, model });
        if (self.modelInfoHandler) {
          return self.modelInfoHandler(provider, model, signal);
        }
        return undefined;
      },
    };

    this.ctx = {
      llm: this.llm,
      tools: {
        register: (tool: DshToolDefinition) => {
          self.registeredTools.set(tool.name, tool);
          return () => {
            self.registeredTools.delete(tool.name);
          };
        },
        getAll: () => [...self.registeredTools.values()],
      },
      on(event: string, listener: (...args: any[]) => any, opts?: { prepend?: boolean }) {
        const arr = self.listeners.get(event) ?? [];
        if (opts?.prepend) arr.unshift(listener);
        else arr.push(listener);
        self.listeners.set(event, arr);
        return () => {
          const cur = self.listeners.get(event);
          if (!cur) return;
          const pos = cur.indexOf(listener);
          if (pos !== -1) cur.splice(pos, 1);
        };
      },
    };
  }

  emitSessionEvent(session: DshSessionLike, event: DshSessionEvent): void {
    for (const fn of this.listeners.get("session/event") ?? []) {
      fn(session, event);
    }
  }

  async emitSessionFlush(session: DshSessionLike): Promise<void> {
    for (const fn of this.listeners.get("session/flush") ?? []) {
      await fn(session);
    }
  }
}

function createMockAgent(
  id: string,
  cwd: string,
  ctx: DshContextLike,
  initialMessages: DshMessage[],
  model = "gemini-4-neon",
): { agent: DshAgentLike; messages: DshMessage[] } {
  const messages = [...initialMessages];
  const header: DshEpochHeader = {
    config: { provider: "github-copilot-live", model, reasoningEffort: "high" },
    tools: (ctx.tools?.getAll?.() ?? []).map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
  };
  const session: DshSessionLike = {
    id,
    header: { cwd, origin: "user" },
    get seq() {
      return messages.length;
    },
    deriveMessages: () => [...messages],
    requestHeader: () => header,
  };
  const agent: DshAgentLike = {
    id,
    status: "idle",
    session,
    ctx,
    model: {
      current: () => ({ provider: "github-copilot-live", model, reasoningEffort: "high" }),
    },
    inject(msg: DshMessage) {
      messages.push(msg);
    },
  };
  return { agent, messages };
}

describe("ParallelShadowSession Dynamic Context Budgeting & Two-Tier Self-Compaction", () => {
  let tmpDir: string;
  let store: MemoryStore;
  let server: StartedServer;
  let baseUrl: string;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "litemem-shadow-compaction-test-"));
    const cfg = resolveConfig({
      dbPath: join(tmpDir, "litemem.sqlite"),
      host: "127.0.0.1",
      port: 0,
      embedding: { enabled: false },
    });
    store = new MemoryStore({ config: cfg });
    server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    baseUrl = server.url;
  });

  after(async () => {
    await server.close();
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1. Derives dynamic effectiveInputBudget from runtime model metadata (maxInputTokens vs contextWindow - maxOutputTokens) + config/env override", async () => {
    // Direct helper verification: zero hardcoded magic numbers
    assert.equal(deriveEffectiveInputBudget(undefined), null);
    assert.equal(deriveEffectiveInputBudget({}), null);
    assert.equal(
      deriveEffectiveInputBudget({
        maxInputTokens: 96_000,
        context: { contextWindow: 128_000 },
        defaultMaxTokens: 16_000,
      }),
      96_000,
    );
    assert.equal(
      deriveEffectiveInputBudget({
        context: { contextWindow: 1_000_000 },
        defaultMaxTokens: 64_000,
      }),
      936_000,
    );
    assert.equal(
      deriveEffectiveInputBudget({
        contextWindow: 32_000,
        maxOutputTokens: 4_096,
      }),
      27_904,
    );
    assert.equal(
      deriveEffectiveInputBudget({
        contextWindow: 2_000,
        maxOutputTokens: 4_000,
      }),
      1,
    );

    // Ratio clamping invariants
    assert.deepEqual(clampCompactionRatios(undefined, undefined), {
      triggerRatio: DEFAULT_SHADOW_COMPACTION_TRIGGER_RATIO,
      targetRatio: DEFAULT_SHADOW_COMPACTION_TARGET_RATIO,
    });
    const clampedInverted = clampCompactionRatios(0.6, 0.9);
    assert.ok(clampedInverted.targetRatio < clampedInverted.triggerRatio);
    const clampedExtreme = clampCompactionRatios(5.0, -2.0);
    assert.ok(clampedExtreme.triggerRatio < 1 && clampedExtreme.targetRatio > 0);
    assert.ok(clampedExtreme.targetRatio < clampedExtreme.triggerRatio);

    // Env & input config parsing
    const envCfg = resolveAdapterConfig(
      {},
      {
        LITEMEM_SHADOW_MAX_CONTEXT_TOKENS: "48000",
        LITEMEM_SHADOW_COMPACTION_TRIGGER_RATIO: "0.8",
        LITEMEM_SHADOW_COMPACTION_TARGET_RATIO: "0.45",
      },
    );
    assert.equal(envCfg.shadowMaxContextTokens, 48_000);
    assert.equal(envCfg.shadowCompactionTriggerRatio, 0.8);
    assert.equal(envCfg.shadowCompactionTargetRatio, 0.45);

    const overrideCfg = resolveAdapterConfig(
      { shadowMaxContextTokens: 24_000, shadowCompactionTriggerRatio: 0.7, shadowCompactionTargetRatio: 0.8 },
      { LITEMEM_SHADOW_MAX_CONTEXT_TOKENS: "48000" },
    );
    assert.equal(overrideCfg.shadowMaxContextTokens, 24_000);
    assert.ok(overrideCfg.shadowCompactionTargetRatio < overrideCfg.shadowCompactionTriggerRatio);

    // Live runtime metadata lookup + cache + re-query on Shadow model switch
    const lookups: Array<{ provider: string; model: string }> = [];
    const llm: DshLlmLike = {
      async resolveModelInfo(provider, model) {
        lookups.push({ provider, model });
        if (model === "gemini-4-hydrogen") {
          return {
            provider,
            id: model,
            context: { contextWindow: 120_000 },
            defaultMaxTokens: 20_000,
          };
        }
        return {
          provider,
          id: model,
          maxInputTokens: 60_000,
          context: { contextWindow: 80_000 },
          defaultMaxTokens: 16_000,
        };
      },
      async *stream() {
        yield {
          type: "usage",
          usage: { inputTokens: 1_200, cacheReadTokens: 800, outputTokens: 40, totalTokens: 2_040 },
        };
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const shadow = new ParallelShadowSession("dyn-budget-s1");
    const msgs = [makeHuman("u1", "Hello Shadow")];

    const r1 = await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute({ model: "gemini-4-hydrogen" }),
      mainMessages: msgs,
      instruction: "[WATCH]",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(r1.completed, true);
    assert.equal(r1.usage?.promptTokens, 2_000); // disjoint 1200 + 800
    assert.equal(shadow.getState().effectiveInputBudget, 100_000);
    assert.equal(shadow.getState().lastObservedPromptTokens, 2_000);
    assert.equal(lookups.length, 1);

    // Second turn on same model reuses cached metadata (no extra resolveModelInfo call)
    msgs.push(makeAssistant("a1", "Hi"));
    await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute({ model: "gemini-4-hydrogen" }),
      mainMessages: msgs,
      instruction: "[WATCH]",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(lookups.length, 1);

    // Model switch re-queries metadata and picks up explicit maxInputTokens = 60_000
    await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute({ model: "gemini-4-carbon" }),
      mainMessages: msgs,
      instruction: "[WATCH]",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(lookups.length, 2);
    assert.equal(shadow.getState().effectiveInputBudget, 60_000);

    // Explicit config override skips resolveModelInfo completely
    const overriddenShadow = new ParallelShadowSession("dyn-budget-override", {
      maxContextTokens: 15_000,
    });
    await overriddenShadow.runWatchTurn({
      llm,
      route: makeShadowRoute({ model: "gemini-4-hydrogen" }),
      mainMessages: msgs,
      instruction: "[WATCH]",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(lookups.length, 2);
    assert.equal(overriddenShadow.getState().effectiveInputBudget, 15_000);
  });

  it("2. Preserves strict SHA-256 append-only prefix invariance below watermark (zero premature compaction)", async () => {
    const sentMessagesPerCall: DshMessage[][] = [];
    let turnNum = 0;

    const llm: DshLlmLike = {
      async resolveModelInfo() {
        return { context: { contextWindow: 20_000 }, defaultMaxTokens: 4_000 }; // budget = 16_000, trigger = 12_000
      },
      async *stream(opts) {
        turnNum++;
        sentMessagesPerCall.push([...opts.messages]);
        const est = estimateShadowMessagesTokens(opts.messages);
        yield {
          type: "usage",
          usage: { inputTokens: est, cacheReadTokens: 0, outputTokens: 25, totalTokens: est + 25 },
        };
        yield {
          type: "text-delta",
          index: 0,
          text: opts.purpose === "litemem-shadow-read-watcher" ? '{"selected_ids":[]}' : "Done.",
        };
        yield { type: "finish", reason: { kind: "stop" }, replayState: { tag: `shadow-r${turnNum}` } };
      },
    };

    const shadow = new ParallelShadowSession("below-watermark-s1");
    const main: DshMessage[] = [makeHuman("m1", "Start task"), makeAssistant("m2", "Working")];

    await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: main,
      instruction: "[WATCH]\nCheck 1",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    const afterT1 = shadow.getConversationSnapshot();

    main.push(makeHuman("m3", "Second message"), makeAssistant("m4", "Reply 2"));
    await shadow.runExtractTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: main,
      instruction: "[EXTRACT]\nExtract 1",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    const afterT2 = shadow.getConversationSnapshot();

    main.push(makeHuman("m5", "Third message"));
    await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: main,
      instruction: "[WATCH]\nCheck 2",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });

    assert.equal(shadow.getState().compactionCount, 0);
    assert.equal(sentMessagesPerCall.length, 3);
    assert.equal(
      sha256Json(sentMessagesPerCall[1]!.slice(0, afterT1.length)),
      sha256Json(afterT1),
      "Turn 2 prefix MUST be byte-identical to Turn 1 committed conversation",
    );
    assert.equal(
      sha256Json(sentMessagesPerCall[2]!.slice(0, afterT2.length)),
      sha256Json(afterT2),
      "Turn 3 prefix MUST be byte-identical to Turn 2 committed conversation",
    );
  });

  it("3. Tier 1 lightweight re-seed prunes bloated memory_search JSON with ZERO summary LLM call, resumes append-only, and preserves Write Extractor cursor", async () => {
    const hugeJsonBlob = JSON.stringify({
      results: Array.from({ length: 55 }, (_, i) => ({
        memory: {
          id: `mem-${i}`,
          title: `Bloated search hit #${i}`,
          content: "x".repeat(420),
        },
      })),
    });

    const host = new MockDshHost(
      undefined,
      // Effective input budget = 8_000 -> trigger = 6_000, target = 4_000
      async () => ({ maxInputTokens: 8_000 }),
    );

    let watchCallIndex = 0;
    host.llmHandler = async function* (opts) {
      assert.notEqual(
        opts.purpose,
        SHADOW_COMPACTION_PURPOSE,
        "Tier 1 re-seed MUST NOT invoke a summary LLM call",
      );

      if (opts.purpose === "litemem-shadow-read-watcher") {
        // On the first round of Watch #1, trigger a memory_search that returns a huge JSON result
        const lastMsg = opts.messages[opts.messages.length - 1]!;
        if (watchCallIndex === 0 && lastMsg.role === "user") {
          watchCallIndex++;
          yield {
            type: "tool-call-delta",
            index: 0,
            id: "tc-bloat-1",
            name: "memory_search",
            argumentsDelta: '{"query":"bloat"}',
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        const est = estimateShadowMessagesTokens(opts.messages);
        yield {
          type: "usage",
          usage: { inputTokens: est, cacheReadTokens: 0, outputTokens: 20, totalTokens: est + 20 },
        };
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }

      yield { type: "text-delta", index: 0, text: "Done." };
      yield { type: "finish", reason: { kind: "stop" } };
    };

    const client = new LiteMemClient({ baseUrl, timeoutMs: 5_000 });
    const adapter = new LiteMemDshAdapter(
      host.ctx,
      {
        baseUrl,
        sidecarMode: "parallel_shadow",
        readWatcherStepInterval: 1,
        writeThrottleUserTurns: 99,
      },
      client,
    );
    adapter.mount();

    try {
      const { agent, messages } = createMockAgent(
        "tier1-e2e-session",
        tmpDir,
        host.ctx,
        [makeHuman("u1", "Remember we run tests with node --test"), makeAssistant("a1", "Got it")],
      );

      // Register session state and mark 2 user turns dirty in Write Extractor (cursor stays 0)
      host.emitSessionEvent(agent.session, { type: "turn/start", data: { turn: 1 } });
      host.emitSessionEvent(agent.session, {
        type: "user/message",
        data: messages[0] as unknown as Record<string, unknown>,
      });

      const shadow = adapter.getShadowSession(agent.session.id)!;
      assert.ok(shadow);

      // Turn 1: Watch call receives huge ~18KB JSON tool result (~4,600 tokens) -> committed conversation > 6,500 tokens!
      const r1 = await shadow.runWatchTurn({
        llm: host.llm,
        route: makeShadowRoute(),
        mainMessages: messages,
        instruction: "[WATCH]\nCheck 1",
        maxRounds: 3,
        timeoutMs: 5_000,
        executeTool: async () => ({ ok: true, output: hugeJsonBlob }),
      });
      assert.equal(r1.completed, true);
      assert.equal(r1.committed, true);
      assert.equal(shadow.getState().compactionCount, 0);
      assert.ok(
        (shadow.getState().lastObservedPromptTokens ?? 0) > 6_000,
        `expected bloated prompt > 6000, got ${shadow.getState().lastObservedPromptTokens}`,
      );

      const extractorBefore = adapter.getSessionState(agent.session.id)!.writeExtractor;
      assert.equal(extractorBefore.cursorMessageIndex, 0);
      assert.equal(extractorBefore.dirtySinceCursor, true);

      // Turn 2: New Main message arrives -> projected prompt > 6_000, but clean Main history is tiny -> Tier 1 re-seed!
      messages.push(makeHuman("u2", "Now inspect adapters/dsh"), makeAssistant("a2", "Checking"));
      const r2 = await shadow.runWatchTurn({
        llm: host.llm,
        route: makeShadowRoute(),
        mainMessages: messages,
        instruction: "[WATCH]\nCheck 2",
        maxRounds: 3,
        timeoutMs: 5_000,
        executeTool: async () => ({ ok: true, output: { results: [] } }),
      });
      assert.equal(r2.completed, true);
      assert.equal(r2.committed, true);
      assert.equal(shadow.getState().compactionCount, 1);
      assert.equal(shadow.getIngestedMessageIndex(), messages.length);

      const snapAfterTier1 = shadow.getConversationSnapshot();
      assert.equal(snapAfterTier1[0]!.role, "system");
      assert.equal(snapAfterTier1[1]!.source?.["shadowCompaction"], "tier1_reseed");
      assert.ok(messageText(snapAfterTier1[1]!).includes("Remember we run tests with node --test"));
      assert.ok(!messageText(snapAfterTier1[1]!).includes("Bloated search hit"));
      assert.ok(
        (shadow.getState().lastObservedPromptTokens ?? 0) < 4_000,
        `expected prompt shrunk below targetBudget 4000, got ${shadow.getState().lastObservedPromptTokens}`,
      );

      // Zero summary LLM calls invoked!
      assert.equal(
        host.llmCalls.filter((c) => c.purpose === SHADOW_COMPACTION_PURPOSE).length,
        0,
      );

      // Write Extractor cursor & dirty state MUST remain 100% untouched!
      const extractorAfter = adapter.getSessionState(agent.session.id)!.writeExtractor;
      assert.equal(extractorAfter.cursorMessageIndex, extractorBefore.cursorMessageIndex);
      assert.equal(extractorAfter.dirtySinceCursor, extractorBefore.dirtySinceCursor);

      // Turn 3: Resumes 100% strict SHA-256 append-only growth on top of the Tier 1 re-seeded base!
      messages.push(makeHuman("u3", "Third turn"));
      const callsBeforeT3 = host.llmCalls.length;
      const r3 = await shadow.runWatchTurn({
        llm: host.llm,
        route: makeShadowRoute(),
        mainMessages: messages,
        instruction: "[WATCH]\nCheck 3",
        maxRounds: 3,
        timeoutMs: 5_000,
        executeTool: async () => ({ ok: true, output: { results: [] } }),
      });
      assert.equal(r3.completed, true);
      assert.equal(shadow.getState().compactionCount, 1);
      const t3Call = host.llmCalls[callsBeforeT3]!;
      assert.equal(
        sha256Json(t3Call.messages.slice(0, snapAfterTier1.length)),
        sha256Json(snapAfterTier1),
        "Turn 3 after Tier 1 re-seed MUST resume strict SHA-256 append-only growth",
      );
    } finally {
      await adapter.dispose();
    }
  });

  it("4. Tier 2 rolling LLM summary compaction runs tool-free, preserves recent verbatim tail (prioritizing unextracted cursor), and resumes append-only growth", async () => {
    const compactionCalls: DshGenerateOptions[] = [];
    const regularCalls: DshGenerateOptions[] = [];

    const llm: DshLlmLike = {
      async resolveModelInfo() {
        // Effective budget = 9_000 -> trigger = 6_750, target = 4_500
        return { context: { contextWindow: 11_000 }, defaultMaxTokens: 2_000 };
      },
      async *stream(opts) {
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          compactionCalls.push(opts);
          const summaryIdx = compactionCalls.length;
          yield {
            type: "text-delta",
            index: 0,
            text: `Rolling summary #${summaryIdx}: preserved user preference for node --test and host 10.10.10.49.`,
          };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        regularCalls.push(opts);
        const est = estimateShadowMessagesTokens(opts.messages);
        yield {
          type: "usage",
          usage: { inputTokens: est, cacheReadTokens: 0, outputTokens: 25, totalTokens: est + 25 },
        };
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const shadow = new ParallelShadowSession("tier2-rolling-s1");

    // Build a marathon Main conversation whose clean history itself exceeds targetBudget (4,000)
    const main: DshMessage[] = [];
    for (let i = 1; i <= 20; i++) {
      main.push(
        makeHuman(
          `u${i}`,
          `Turn ${i} user requirement: ${i === 1 ? "always run node --test on 10.10.10.49" : "detail"} ${"alpha ".repeat(110)}`,
        ),
      );
      main.push(makeAssistant(`a${i}`, `Turn ${i} assistant analysis ${"beta ".repeat(110)}`));
    }

    // Grow incrementally below triggerBudget (6,000) up to 24 messages (~5,700 tokens incl. tool schemas)
    for (const endIdx of [6, 12, 18, 24]) {
      const stepRes = await shadow.runWatchTurn({
        llm,
        route: makeShadowRoute(),
        mainMessages: main.slice(0, endIdx),
        unextractedCursorIndex: 0,
        instruction: `[WATCH]\nStep up to ${endIdx}`,
        maxRounds: 2,
        timeoutMs: 5_000,
        executeTool: async () => ({ ok: true, output: {} }),
      });
      assert.equal(stepRes.completed, true);
    }
    assert.equal(compactionCalls.length, 0, "Should still be below triggerBudget at 24 messages");

    // Add 4 more messages (~680 tokens) crossing triggerBudget (6,000) with small delta -> exercises Tier 2 Case A!
    const r2 = await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: main.slice(0, 28),
      unextractedCursorIndex: 22, // prioritize preserving messages #23..#24 verbatim in recentTailMsg!
      instruction: "[WATCH]\nMid-marathon check",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(r2.completed, true);
    assert.equal(r2.committed, true);
    assert.equal(compactionCalls.length, 1);
    assert.equal(shadow.getState().compactionCount, 1);
    assert.equal(shadow.getIngestedMessageIndex(), 28);

    // Verify compaction call was tool-free and used SHADOW_COMPACTION_PURPOSE
    const firstCompCall = compactionCalls[0]!;
    assert.equal(firstCompCall.purpose, SHADOW_COMPACTION_PURPOSE);
    assert.equal(firstCompCall.tools, undefined, "Tier 2 summary call MUST be tool-free");

    // Verify compacted base has [system, rollingSummaryMsg, recentTailMsg, ...] and preserved recent verbatim tail
    const snapAfterTier2 = shadow.getConversationSnapshot();
    assert.equal(snapAfterTier2[0]!.role, "system");
    assert.equal(snapAfterTier2[1]!.source?.["shadowCompaction"], "tier2_summary");
    assert.equal(snapAfterTier2[2]!.source?.["shadowCompaction"], "tier2_tail");
    assert.ok(messageText(snapAfterTier2[1]!).includes("Rolling summary #1"));
    const allPostCompactionText = snapAfterTier2.map((m) => messageText(m)).join("\n");
    assert.ok(
      allPostCompactionText.includes("Turn 12 assistant analysis"),
      "Recent verbatim tail (unextracted msg #24) MUST be preserved verbatim in recentTailMsg",
    );

    // Next small Main turn resumes 100% strict SHA-256 append-only growth!
    const smallNext = [...main.slice(0, 28), makeHuman("u-small", "Quick follow-up question")];
    const regBeforeSmall = regularCalls.length;
    const r3 = await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: smallNext,
      unextractedCursorIndex: 22,
      instruction: "[WATCH]\nFollow-up check",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(r3.completed, true);
    assert.equal(compactionCalls.length, 1, "Small turn after Tier 2 MUST NOT compact again");
    assert.equal(
      sha256Json(regularCalls[regBeforeSmall]!.messages.slice(0, snapAfterTier2.length)),
      sha256Json(snapAfterTier2),
      "Post-Tier-2 turn MUST resume strict SHA-256 append-only prefix growth",
    );

    // Push past watermark a SECOND time with a large burst (Case B) -> verify rolling summary merges Rolling summary #1!
    const grownMain = [
      ...smallNext,
      ...main.slice(28),
      makeHuman("u21", `Extra burst 1 ${"gamma ".repeat(900)}`),
      makeAssistant("a21", `Extra burst 2 ${"epsilon ".repeat(900)}`),
    ];
    const r4 = await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: grownMain,
      unextractedCursorIndex: grownMain.length - 2,
      instruction: "[WATCH]\nSecond marathon check",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(r4.completed, true);
    assert.equal(compactionCalls.length, 2);
    assert.equal(shadow.getState().compactionCount, 2);
    const secondSummaryInput = compactionCalls[1]!.messages.map((m) => messageText(m)).join("\n");
    assert.ok(
      secondSummaryInput.includes("Rolling summary #1"),
      "Second Tier 2 compaction MUST roll forward previous rolling summary instead of re-reading everything",
    );
  });

  it("5. Falls back deterministically to recent tail window when Tier 2 summary LLM fails, so Shadow never stays wedged", async () => {
    let summaryAttempts = 0;
    const regularCalls: DshGenerateOptions[] = [];

    const llm: DshLlmLike = {
      async *stream(opts) {
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          summaryAttempts++;
          yield {
            type: "finish",
            reason: {
              kind: "error",
              failure: { code: "SERVER", message: "Upstream summarizer 503 unavailable" },
            },
          };
          return;
        }
        regularCalls.push(opts);
        const est = estimateShadowMessagesTokens(opts.messages);
        yield {
          type: "usage",
          usage: { inputTokens: est, cacheReadTokens: 0, outputTokens: 20, totalTokens: est + 20 },
        };
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const shadow = new ParallelShadowSession("tier2-fallback-s1", {
      maxContextTokens: 6_000,
      compactionTriggerRatio: 0.75,
      compactionTargetRatio: 0.5,
    });

    const hugeMain: DshMessage[] = [];
    for (let i = 1; i <= 14; i++) {
      hugeMain.push(makeHuman(`fu${i}`, `Fallback msg ${i} ${"delta ".repeat(140)}`));
    }

    const r1 = await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: hugeMain,
      instruction: "[WATCH]\nCheck after summary failure",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });

    assert.equal(summaryAttempts, 1);
    assert.equal(r1.completed, true);
    assert.equal(r1.committed, true);
    assert.equal(shadow.getState().compactionCount, 1);
    assert.equal(shadow.getIngestedMessageIndex(), hugeMain.length);
    assert.equal(regularCalls.length, 1);

    const sentText = regularCalls[0]!.messages.map((m) => messageText(m)).join("\n");
    assert.ok(sentText.includes("Deterministic Fallback"), "Expected deterministic fallback notice");
    assert.ok(sentText.includes("Fallback msg 14"), "Newest Main message MUST be retained");
    assert.ok(
      estimateShadowMessagesTokens(regularCalls[0]!.messages) <= 3_500,
      "Fallback request MUST be shrunk cleanly within budget",
    );

    // Next turn works cleanly without wedging
    hugeMain.push(makeHuman("fu15", "Tiny follow-up"));
    const r2 = await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: hugeMain,
      instruction: "[WATCH]\nCheck 2",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(r2.completed, true);
    assert.equal(summaryAttempts, 1, "Subsequent small turn MUST NOT re-trigger compaction");
  });

  it("6. Reactive overflow recovery auto-compacts and retries ONCE on upstream context_length_exceeded errors", async () => {
    // Classifier coverage across OpenAI / DSH / Gemini / Anthropic / Copilot
    assert.equal(isContextOverflowError("CONTEXT_WINDOW_EXCEEDED", ""), true);
    assert.equal(
      isContextOverflowError(undefined, "This model's maximum context length is 128000 tokens"),
      true,
    );
    assert.equal(isContextOverflowError(undefined, "prompt is too long: 210000 tokens > 200000"), true);
    assert.equal(
      isContextOverflowError(
        undefined,
        "The input token count (1050000) exceeds the maximum number of tokens allowed (1048576)",
      ),
      true,
    );
    assert.equal(isContextOverflowError("RATE_LIMIT", "429 Too Many Requests"), false);

    // Simulate endpoint with NO resolveModelInfo metadata (effectiveInputBudget starts null)
    // that rejects the first call with context_length_exceeded, then accepts the compacted retry!
    let regularAttempts = 0;
    let compactionSummaryCalls = 0;
    const regularTokenSizes: number[] = [];

    const llm: DshLlmLike = {
      async *stream(opts) {
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          compactionSummaryCalls++;
          yield {
            type: "text-delta",
            index: 0,
            text: "Reactive summary: retained core constraints and recent intent.",
          };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        regularAttempts++;
        const est = estimateShadowMessagesTokens(opts.messages);
        regularTokenSizes.push(est);
        if (regularAttempts === 1) {
          yield {
            type: "finish",
            reason: {
              kind: "error",
              failure: {
                code: "CONTEXT_WINDOW_EXCEEDED",
                message: "context_length_exceeded: prompt exceeds model context window",
              },
            },
          };
          return;
        }
        yield {
          type: "usage",
          usage: { inputTokens: est, cacheReadTokens: 0, outputTokens: 20, totalTokens: est + 20 },
        };
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const shadow = new ParallelShadowSession("reactive-overflow-s1");
    assert.equal(shadow.getState().effectiveInputBudget, null);

    const bigMain: DshMessage[] = [];
    for (let i = 1; i <= 12; i++) {
      bigMain.push(makeHuman(`ro${i}`, `Reactive overflow msg ${i} ${"omega ".repeat(140)}`));
    }

    const res = await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: bigMain,
      instruction: "[WATCH]\nCheck reactive recovery",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });

    assert.equal(res.completed, true);
    assert.equal(res.committed, true);
    assert.equal(regularAttempts, 2, "MUST retry exactly ONCE after reactive compaction");
    assert.equal(compactionSummaryCalls, 1, "MUST trigger Tier 2 summary compaction when Tier 1 cannot shrink");
    assert.equal(shadow.getState().compactionCount, 1);
    assert.ok(
      regularTokenSizes[1]! < regularTokenSizes[0]!,
      `Retry payload (${regularTokenSizes[1]}) MUST be strictly smaller than overflowing payload (${regularTokenSizes[0]})`,
    );
    assert.ok(
      shadow.getState().effectiveInputBudget !== null && shadow.getState().effectiveInputBudget! > 0,
      "MUST learn a dynamic reactive budget for future proactive watermarking",
    );

    // Defense against infinite loop: if upstream overflows EVEN AFTER reactive retry, stop after 1 retry!
    let persistentOverflowCalls = 0;
    const alwaysOverflowLlm: DshLlmLike = {
      async *stream(opts) {
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          yield { type: "text-delta", index: 0, text: "Compact summary." };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        persistentOverflowCalls++;
        yield {
          type: "finish",
          reason: {
            kind: "error",
            failure: { code: "CONTEXT_WINDOW_EXCEEDED", message: "prompt is too long" },
          },
        };
      },
    };
    const shadow2 = new ParallelShadowSession("reactive-once-cap");
    const failRes = await shadow2.runWatchTurn({
      llm: alwaysOverflowLlm,
      route: makeShadowRoute(),
      mainMessages: bigMain,
      instruction: "[WATCH]\nShould fail cleanly after 1 retry",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(failRes.completed, false);
    assert.equal(failRes.committed, false);
    assert.equal(persistentOverflowCalls, 2, "MUST cap reactive retry strictly to 1 attempt");
  });

  it("7. Safely trims oversized isolated one-shot stale snapshots without mutating live Shadow state", async () => {
    const sentCalls: DshGenerateOptions[] = [];
    const llm: DshLlmLike = {
      async *stream(opts) {
        sentCalls.push(opts);
        yield { type: "text-delta", index: 0, text: "Extracted." };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const shadow = new ParallelShadowSession("isolated-trim-s1", {
      maxContextTokens: 6_400, // targetBudget = 3_200
    });
    // Advance live Shadow to generation 1 so a gen-0 frozen snapshot runs in isolated one-shot mode
    shadow.onCompactionEnd();
    assert.equal(shadow.getGeneration(), 1);

    const oversizedFrozenMain: DshMessage[] = [];
    for (let i = 1; i <= 15; i++) {
      oversizedFrozenMain.push(makeHuman(`iso${i}`, `Frozen turn ${i} ${"sigma ".repeat(140)}`));
    }

    const res = await shadow.runExtractTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: oversizedFrozenMain,
      expectedGeneration: 0,
      unextractedCursorIndex: 12,
      instruction: "[EXTRACT]\nExtract frozen pre-compaction window",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });

    assert.equal(res.completed, true);
    assert.equal(res.isolated, true);
    assert.equal(res.committed, false);
    assert.equal(sentCalls.length, 1);
    assert.ok(
      messageText(sentCalls[0]!.messages[1]!).includes("Isolated Shadow Snapshot Trimmed"),
      "Oversized isolated snapshot MUST be deterministically trimmed",
    );
    assert.ok(
      messageText(sentCalls[0]!.messages[1]!).includes("Frozen turn 15"),
      "Newest unextracted frozen message MUST be retained",
    );
    assert.ok(
      estimateShadowMessagesTokens(sentCalls[0]!.messages) <= 3_500,
      "Trimmed isolated call MUST fit safely within targetBudget",
    );

    // Live Shadow state MUST remain completely untouched!
    assert.equal(shadow.getGeneration(), 1);
    assert.equal(shadow.getIngestedMessageIndex(), 0);
    assert.equal(shadow.getState().compactionCount, 0);
    assert.equal(shadow.getConversationSnapshot().length, 1);
  });

  it("8. Guards generation-change race, external abort, and session/flush deadlock during Tier 2 compaction", async () => {
    // 8a. Generation change during in-flight Tier 2 summary MUST NOT overwrite gen-1 Shadow!
    let releaseSummary!: () => void;
    const summaryStarted = new Promise<void>((resolve) => {
      releaseSummary = resolve;
    });
    let unblockSummary!: () => void;
    const summaryGate = new Promise<void>((resolve) => {
      unblockSummary = resolve;
    });

    let regularCallsAfterCompaction = 0;
    const raceLlm: DshLlmLike = {
      async *stream(opts) {
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          releaseSummary();
          await summaryGate;
          yield { type: "text-delta", index: 0, text: "Stale gen-0 summary." };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        regularCallsAfterCompaction++;
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const raceShadow = new ParallelShadowSession("gen-race-s1", {
      maxContextTokens: 6_000,
    });
    const bigMsgs: DshMessage[] = Array.from({ length: 14 }, (_, i) =>
      makeHuman(`gr${i + 1}`, `Race msg ${i + 1} ${"theta ".repeat(140)}`),
    );

    const turnPromise = raceShadow.runWatchTurn({
      llm: raceLlm,
      route: makeShadowRoute(),
      mainMessages: bigMsgs,
      expectedGeneration: 0,
      instruction: "[WATCH]\nGen 0 turn",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });

    await summaryStarted;
    // Main compaction succeeds mid-summary -> Shadow advances to generation 1 & resets!
    raceShadow.onCompactionEnd();
    assert.equal(raceShadow.getGeneration(), 1);
    unblockSummary();

    const raceRes = await turnPromise;
    assert.equal(raceRes.skipped, true);
    assert.equal(raceRes.finishReason, "skipped_stale_generation");
    assert.equal(raceRes.committed, false);
    assert.equal(regularCallsAfterCompaction, 0, "Stale gen-0 turn MUST NOT call regular loop after gen-1 reset");
    assert.equal(raceShadow.getState().compactionCount, 0, "Stale gen-0 compaction MUST NOT mutate gen-1 telemetry");
    assert.equal(raceShadow.getConversationSnapshot().length, 1);
    assert.equal(raceShadow.getIngestedMessageIndex(), 0);

    // 8b. External abort during Tier 2 summary MUST abort cleanly without fallback or commit!
    const abortController = new AbortController();
    let abortSummaryStarted!: () => void;
    const waitAbortStart = new Promise<void>((resolve) => {
      abortSummaryStarted = resolve;
    });
    const abortLlm: DshLlmLike = {
      async *stream(opts) {
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          abortSummaryStarted();
          await new Promise<void>((_resolve, reject) => {
            opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const abortShadow = new ParallelShadowSession("abort-compaction-s1", {
      maxContextTokens: 6_000,
    });
    const abortPromise = abortShadow.runWatchTurn({
      llm: abortLlm,
      route: makeShadowRoute(),
      mainMessages: bigMsgs,
      instruction: "[WATCH]\nAbort test",
      maxRounds: 2,
      timeoutMs: 5_000,
      signal: abortController.signal,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    await waitAbortStart;
    abortController.abort(new Error("Turn ended externally"));
    const abortRes = await abortPromise;
    assert.equal(abortRes.aborted, true);
    assert.equal(abortRes.committed, false);
    assert.equal(abortShadow.getState().compactionCount, 0, "External abort MUST NOT commit deterministic fallback");
    assert.equal(abortShadow.getConversationSnapshot().length, 1);

    // 8c. session/flush invoked inside llm.stream during Tier 2 summary MUST NOT deadlock!
    const host = new MockDshHost();
    let observedInsideForkContextDuringCompaction = false;
    let flushCompletedInsideCompaction = false;

    const adapter = new LiteMemDshAdapter(
      host.ctx,
      {
        baseUrl,
        // This fixture checks the default prompt, independent of XDG and LiteMem overrides.
        skillAssetsDir: resolveDefaultSkillAssetsDir({}),
        sidecarMode: "parallel_shadow",
        shadowMaxContextTokens: 6_000,
      },
      new LiteMemClient({ baseUrl, timeoutMs: 5_000 }),
    );
    adapter.mount();

    try {
      const { agent } = createMockAgent("flush-deadlock-s1", tmpDir, host.ctx, bigMsgs);
      host.emitSessionEvent(agent.session, { type: "turn/start", data: { turn: 1 } });

      host.llmHandler = async function* (opts) {
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          observedInsideForkContextDuringCompaction = isInsideForkLlmCall();
          // Simulate DSH checkpoint policy calling sessions.flush() synchronously inside llm/stream!
          await host.emitSessionFlush(agent.session);
          flushCompletedInsideCompaction = true;
          yield { type: "text-delta", index: 0, text: "Deadlock-free summary." };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const shadow = adapter.getShadowSession(agent.session.id)!;
      const flushRes = await shadow.runWatchTurn({
        llm: host.llm,
        route: makeShadowRoute(),
        mainMessages: bigMsgs,
        instruction: "[WATCH]\nDeadlock check",
        maxRounds: 2,
        timeoutMs: 5_000,
        executeTool: async () => ({ ok: true, output: {} }),
      });

      assert.equal(flushRes.completed, true);
      assert.equal(observedInsideForkContextDuringCompaction, true);
      assert.equal(flushCompletedInsideCompaction, true);
      assert.equal(SHADOW_FOUR_TOOL_SCHEMAS.length, 5);
      assert.equal(shadow.getConversationSnapshot()[0]!.content[0]!.type, "text");
      assert.equal(
        (shadow.getConversationSnapshot()[0]!.content[0] as { text: string }).text,
        SHADOW_SYSTEM_PROMPT,
      );
    } finally {
      await adapter.dispose();
    }
  });

  it("9. A1: Stages compacted state strictly until final commit — failed turn or shouldCommit() veto leaves live Shadow 100% untouched", async () => {
    const fortyHugeMsgs: DshMessage[] = Array.from({ length: 40 }, (_, i) =>
      makeHuman(`a1-m${i + 1}`, `A1_SENTINEL_${i + 1} ${"x".repeat(1_480)}`),
    );

    const llm: DshLlmLike = {
      async *stream(opts) {
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          // Summary LLM fails -> triggers Tier 2 deterministic fallback
          yield {
            type: "finish",
            reason: { kind: "error", failure: { code: "SERVER", message: "summary unavailable" } },
          };
          return;
        }
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const shadow = new ParallelShadowSession("audit-a1-s1", {
      maxContextTokens: 6_000,
    });
    const beforeSnap = shadow.getConversationSnapshot();
    const beforeHash = sha256Json(beforeSnap);

    // 9a. shouldCommit() veto after Tier 2 fallback on fresh Shadow -> ZERO pre-commit drift!
    const vetoed = await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: fortyHugeMsgs,
      instruction: "[WATCH]\nVetoed turn",
      maxRounds: 2,
      timeoutMs: 5_000,
      shouldCommit: () => false,
      executeTool: async () => ({ ok: true, output: {} }),
    });

    assert.equal(vetoed.completed, true);
    assert.equal(vetoed.committed, false);
    assert.equal(shadow.getIngestedMessageIndex(), 0, "ingestedMessageIndex MUST stay 0 on veto");
    assert.equal(shadow.getState().compactionCount, 0, "compactionCount MUST stay 0 on veto");
    assert.equal(
      sha256Json(shadow.getConversationSnapshot()),
      beforeHash,
      "Live conversation MUST remain byte-identical on veto",
    );

    // 9b. Failing regular turn after Tier 2 fallback on already-populated Shadow -> ZERO drift!
    const okRes = await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: fortyHugeMsgs.slice(0, 2),
      instruction: "[WATCH]\nBaseline turn",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(okRes.committed, true);
    const baselineSnap = shadow.getConversationSnapshot();
    const baselineHash = sha256Json(baselineSnap);
    assert.equal(shadow.getIngestedMessageIndex(), 2);

    const failingTurnLlm: DshLlmLike = {
      async *stream(opts) {
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          yield {
            type: "finish",
            reason: { kind: "error", failure: { code: "SERVER", message: "summary unavailable" } },
          };
          return;
        }
        yield {
          type: "finish",
          reason: { kind: "error", failure: { code: "SERVER", message: "turn failed" } },
        };
      },
    };
    const failed = await shadow.runWatchTurn({
      llm: failingTurnLlm,
      route: makeShadowRoute(),
      mainMessages: fortyHugeMsgs,
      instruction: "[WATCH]\nFailing turn after compaction",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(failed.completed, false);
    assert.equal(failed.committed, false);
    assert.equal(shadow.getIngestedMessageIndex(), 2, "ingestedMessageIndex MUST stay at baseline 2");
    assert.equal(shadow.getState().compactionCount, 0, "compactionCount MUST stay at baseline 0");
    assert.equal(
      sha256Json(shadow.getConversationSnapshot()),
      baselineHash,
      "Live conversation MUST remain byte-identical to baseline after failed turn",
    );
  });

  it("10. A2: Never silently loses unextracted Main messages — 40x1500 chars at 6K budget with failing summary observes EVERY sentinel #1..#40 sequentially", async () => {
    const fortyHugeMsgs: DshMessage[] = Array.from({ length: 40 }, (_, i) =>
      makeHuman(`a2-m${i + 1}`, `SENTINEL_${i + 1}_UNIQUE ${"z".repeat(1_470)}`),
    );

    const observedSentinels = new Set<number>();
    const extractRequestTokens: number[] = [];
    let extractBatchCallCount = 0;
    let failOnBatchNumber: number | null = 3;

    const host = new MockDshHost(
      async function* (opts) {
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          // Summary LLM always fails -> forces deterministic fallback on already-extracted prefix!
          yield {
            type: "finish",
            reason: { kind: "error", failure: { code: "SERVER", message: "summary 503" } },
          };
          return;
        }
        if (opts.purpose === "litemem-shadow-write-extractor") {
          extractBatchCallCount++;
          const tokens = estimateShadowMessagesTokens(opts.messages);
          extractRequestTokens.push(tokens);
          if (failOnBatchNumber !== null && extractBatchCallCount === failOnBatchNumber) {
            failOnBatchNumber = null;
            yield {
              type: "finish",
              reason: { kind: "error", failure: { code: "SERVER", message: "transient batch 3 error" } },
            };
            return;
          }
          const combined = opts.messages.map((m) => messageText(m)).join("\n");
          for (let i = 1; i <= 40; i++) {
            if (combined.includes(`SENTINEL_${i}_UNIQUE`)) {
              observedSentinels.add(i);
            }
          }
          yield {
            type: "usage",
            usage: { inputTokens: tokens, cacheReadTokens: 0, outputTokens: 20, totalTokens: tokens + 20 },
          };
          yield { type: "text-delta", index: 0, text: "Batch extracted." };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        // Read watcher `[WATCH]`
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
      async () => ({ maxInputTokens: 6_000 }),
    );

    const client = new LiteMemClient({ baseUrl, timeoutMs: 5_000 });
    const adapter = new LiteMemDshAdapter(
      host.ctx,
      {
        baseUrl,
        sidecarMode: "parallel_shadow",
        writeThrottleUserTurns: 99,
      },
      client,
    );
    adapter.mount();

    try {
      const { agent } = createMockAgent("audit-a2-s1", tmpDir, host.ctx, fortyHugeMsgs);
      host.emitSessionEvent(agent.session, { type: "turn/start", data: { turn: 1 } });

      // Even if a `[WATCH]` ran Tier 2 fallback FIRST (condensing #1..#38), `[EXTRACT]` MUST NOT lose #1..#38!
      const shadow = adapter.getShadowSession(agent.session.id)!;
      const watchRes = await shadow.runWatchTurn({
        llm: host.llm,
        route: makeShadowRoute(),
        mainMessages: fortyHugeMsgs,
        unextractedCursorIndex: 0,
        instruction: "[WATCH]\nPre-extract watch",
        maxRounds: 2,
        timeoutMs: 5_000,
        executeTool: async () => ({ ok: true, output: {} }),
      });
      assert.equal(watchRes.completed, true);
      assert.equal(watchRes.committed, true);

      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      assert.ok(triggerTool);

      // Run 1: fails transiently on Batch 3 -> cursor MUST advance strictly through Batch 2 only (NOT 40!), dirty stays true!
      const partialRes = (await triggerTool.execute({}, { agent })) as {
        status: string;
      };
      assert.equal(partialRes.status, "error");
      const midExtractorState = adapter.getSessionState(agent.session.id)!.writeExtractor;
      assert.ok(
        midExtractorState.cursorMessageIndex > 0 && midExtractorState.cursorMessageIndex < 40,
        `expected partial cursor in (0, 40), got ${midExtractorState.cursorMessageIndex}`,
      );
      assert.equal(midExtractorState.dirtySinceCursor, true);
      assert.ok(observedSentinels.has(1), "SENTINEL_1 MUST be observed in Batch 1 (never skipped!)");

      // Run 2: resumes cleanly from partial cursor and drains remaining batches through #40!
      const finalRes = (await triggerTool.execute({}, { agent })) as {
        status: string;
      };
      assert.equal(finalRes.status, "completed");
      const finalExtractorState = adapter.getSessionState(agent.session.id)!.writeExtractor;
      assert.equal(finalExtractorState.cursorMessageIndex, 40);
      assert.equal(finalExtractorState.dirtySinceCursor, false);

      // Verify EVERY SINGLE sentinel #1..#40 was actually delivered to an LLM extraction request!
      const missingSentinels: number[] = [];
      for (let i = 1; i <= 40; i++) {
        if (!observedSentinels.has(i)) missingSentinels.push(i);
      }
      assert.deepEqual(missingSentinels, [], `Unextracted sentinels silently lost: ${missingSentinels.join(", ")}`);

      // Every single extraction request stayed safely within the 6,000-token Shadow input budget!
      for (const tok of extractRequestTokens) {
        assert.ok(tok <= 6_000, `Extraction request exceeded 6K budget: ${tok} tokens`);
      }
    } finally {
      await adapter.dispose();
    }
  });

  it("11. A3: Dynamically budgets huge 40K tool results per round AND never replays committed memory_update on reactive overflow", async () => {
    // 11a. 40K-char tool result on 6K budget MUST be bounded dynamically before Round 2 is dispatched
    const round2TokenCounts: number[] = [];
    const hugeToolPayload = JSON.stringify({
      results: [{ memory: { id: "m-huge", content: "Q".repeat(40_000) } }],
    });

    let watchRound = 0;
    const budgetLlm: DshLlmLike = {
      async *stream(opts) {
        watchRound++;
        const tok = estimateShadowMessagesTokens(opts.messages);
        if (watchRound === 1) {
          yield {
            type: "usage",
            usage: { inputTokens: tok, cacheReadTokens: 0, outputTokens: 25, totalTokens: tok + 25 },
          };
          yield {
            type: "tool-call-delta",
            index: 0,
            id: "tc-huge-search",
            name: "memory_search",
            argumentsDelta: '{"query":"huge"}',
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        round2TokenCounts.push(tok);
        yield {
          type: "usage",
          usage: { inputTokens: tok, cacheReadTokens: 0, outputTokens: 15, totalTokens: tok + 15 },
        };
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const budgetShadow = new ParallelShadowSession("audit-a3-budget", {
      maxContextTokens: 6_000,
    });
    const budgetRes = await budgetShadow.runWatchTurn({
      llm: budgetLlm,
      route: makeShadowRoute(),
      mainMessages: [makeHuman("a3-u1", "Search memory")],
      instruction: "[WATCH]\nCheck huge tool result budgeting",
      maxRounds: 3,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: hugeToolPayload }),
    });

    assert.equal(budgetRes.completed, true);
    assert.equal(budgetRes.committed, true);
    assert.equal(round2TokenCounts.length, 1);
    assert.ok(
      round2TokenCounts[0]! <= 6_000,
      `Round 2 prompt MUST stay within 6,000-token budget, got ${round2TokenCounts[0]}`,
    );

    // 11b. If a write tool (`memory_update`) ALREADY executed in Round 1 and Round 2 hits an upstream
    // CONTEXT_WINDOW_EXCEEDED error, Shadow MUST NOT replay Round 1 / execute memory_update twice!
    const client = new LiteMemClient({ baseUrl, timeoutMs: 5_000 });
    const seed = await client.create({
      kind: "fact",
      scope: "global",
      title: "A3 no-replay fact",
      applies_when: "testing A3",
      content: "Initial content v1",
      keywords: "a3-no-replay",
      origin: "agent",
      force: true,
    });
    assert.ok(seed.memory?.id);
    const seedId = seed.memory!.id;
    const seedUpdatedAt = seed.memory!.updated_at;

    let updateExecutions = 0;
    const wrappedClient = new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === "update") {
          return (...args: Parameters<LiteMemClient["update"]>) => {
            updateExecutions++;
            return target.update(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    let extractLlmCalls = 0;
    const host = new MockDshHost(async function* (opts) {
      if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
        assert.fail("MUST NOT run reactive compaction/retry after a write mutation already executed");
      }
      extractLlmCalls++;
      if (extractLlmCalls === 1) {
        // Round 1: execute memory_update
        yield {
          type: "tool-call-delta",
          index: 0,
          id: "tc-upd-1",
          name: "memory_update",
          argumentsDelta: JSON.stringify({
            id: seedId,
            content: "Updated content v2",
            expected_updated_at: seedUpdatedAt,
          }),
        };
        yield { type: "finish", reason: { kind: "tool-calls" } };
        return;
      }
      // Round 2: upstream unexpectedly reports CONTEXT_WINDOW_EXCEEDED!
      yield {
        type: "finish",
        reason: {
          kind: "error",
          failure: {
            code: "CONTEXT_WINDOW_EXCEEDED",
            message: "context_length_exceeded on round 2",
          },
        },
      };
    });

    const adapter = new LiteMemDshAdapter(
      host.ctx,
      {
        baseUrl,
        sidecarMode: "parallel_shadow",
        writeThrottleUserTurns: 99,
      },
      wrappedClient,
    );
    adapter.mount();

    try {
      const { agent } = createMockAgent("audit-a3-noreplay", tmpDir, host.ctx, [
        makeHuman("a3-m1", "Update the A3 fact to v2"),
        makeAssistant("a3-a1", "Updating"),
      ]);
      host.emitSessionEvent(agent.session, { type: "turn/start", data: { turn: 1 } });

      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      const summary = (await triggerTool.execute({}, { agent })) as {
        status: string;
        updatedIds: string[];
      };

      assert.equal(summary.status, "error");
      assert.equal(updateExecutions, 1, "memory_update MUST execute strictly ONCE (never replayed!)");
      assert.deepEqual(summary.updatedIds, [seedId], "Committed Round-1 updatedId MUST be preserved");
      assert.equal(extractLlmCalls, 2, "MUST stop after Round 2 overflow with ZERO Round-1 replay");

      const st = adapter.getSessionState(agent.session.id)!;
      assert.equal(st.writeExtractor.cursorMessageIndex, 0, "Cursor MUST remain unadvanced on failed turn");
      assert.equal(st.writeExtractor.dirtySinceCursor, true);
      assert.equal(st.shadowSession.ingestedMessageIndex, 0, "Live Shadow MUST stay untouched (A1)");
      assert.ok(
        st.shadowSession.effectiveInputBudget !== null && st.shadowSession.effectiveInputBudget > 0,
        "Tightened dynamic budget bound MUST be recorded for subsequent runs",
      );
    } finally {
      await adapter.dispose();
    }
  });

  it("12. A4: Hanging non-cooperative resolveModelInfo releases Shadow lock immediately on external abort and falls back cleanly on timeout", async () => {
    // 12a. External abort immediately releases lock even when resolveModelInfo ignores signal forever
    const hangingLlm: DshLlmLike = {
      resolveModelInfo() {
        // Non-cooperative resolver: ignores AbortSignal and never settles!
        return new Promise<DshResolvedModelInfo | undefined>(() => {});
      },
      async *stream() {
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const shadow = new ParallelShadowSession("audit-a4-abort", {
      modelLimitsTimeoutMs: 10_000, // large timeout so ONLY external abort can wake it quickly
    });
    const controller = new AbortController();
    const startMs = Date.now();
    const turnPromise = shadow.runWatchTurn({
      llm: hangingLlm,
      route: makeShadowRoute(),
      mainMessages: [makeHuman("a4-u1", "Test abort safety")],
      instruction: "[WATCH]\nAbort test",
      maxRounds: 2,
      timeoutMs: 5_000,
      signal: controller.signal,
      executeTool: async () => ({ ok: true, output: {} }),
    });

    setTimeout(() => controller.abort(new Error("External turn abort")), 20);
    const abortedRes = await turnPromise;
    const elapsedMs = Date.now() - startMs;

    assert.equal(abortedRes.aborted, true);
    assert.equal(abortedRes.committed, false);
    assert.ok(elapsedMs < 1_000, `Expected immediate abort release (<1000ms), took ${elapsedMs}ms`);
    assert.equal(
      shadow.getState().activeLockKind,
      null,
      "Shadow lock MUST be released immediately on external abort",
    );

    // Subsequent turn on a working LLM acquires the lock immediately without deadlock!
    const workingLlm: DshLlmLike = {
      async resolveModelInfo() {
        return { maxInputTokens: 32_000 };
      },
      async *stream() {
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const nextRes = await shadow.runWatchTurn({
      llm: workingLlm,
      route: makeShadowRoute(),
      mainMessages: [makeHuman("a4-u1", "Test abort safety")],
      instruction: "[WATCH]\nPost-abort turn",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(nextRes.completed, true);
    assert.equal(nextRes.committed, true);
    assert.equal(shadow.getState().effectiveInputBudget, 32_000);

    // 12b. Timeout fallback when resolveModelInfo hangs without external abort
    const timeoutShadow = new ParallelShadowSession("audit-a4-timeout", {
      modelLimitsTimeoutMs: 40,
    });
    const t0 = Date.now();
    const timeoutRes = await timeoutShadow.runWatchTurn({
      llm: hangingLlm,
      route: makeShadowRoute(),
      mainMessages: [makeHuman("a4-u2", "Test timeout fallback")],
      instruction: "[WATCH]\nTimeout fallback test",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    const dt = Date.now() - t0;
    assert.equal(timeoutRes.completed, true);
    assert.equal(timeoutRes.committed, true);
    assert.ok(dt < 1_000, `Expected bounded metadata timeout (<1000ms), took ${dt}ms`);
    assert.equal(timeoutShadow.getState().effectiveInputBudget, null);
    assert.equal(timeoutShadow.getState().activeLockKind, null);
  });

  it("13. A2b: CJK-aware token estimation & lossless unextracted batching delivers ALL 40x1500 CJK end-of-message suffix sentinels (plus monster single-message chunking) strictly within 6K budget", async () => {
    // 13a. Exact auditor repro: 40 messages of 1,500 CJK chars each with a unique suffix sentinel
    // at the very end of every message, at a 6,000-token Shadow budget with failing summary LLM!
    const fortyCjkMsgs: DshMessage[] = Array.from({ length: 40 }, (_, i) =>
      makeHuman(`cjk-m${i + 1}`, `${"中文记忆测试内容".repeat(187)}END_CJK_SUFFIX_${i + 1}`),
    );
    // Verify CJK estimator does NOT underestimate 1,500 CJK chars as ~375 tokens!
    const singleCjkMsgTokens = estimateShadowMessagesTokens([fortyCjkMsgs[0]!]);
    assert.ok(
      singleCjkMsgTokens >= 1_500,
      `CJK estimator MUST conservatively price ~1500 CJK chars >= 1500 tokens (got ${singleCjkMsgTokens})`,
    );

    const observedSuffixSentinels = new Set<number>();
    const extractRequestTokens: number[] = [];

    const host = new MockDshHost(
      async function* (opts) {
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          // Summary LLM always fails -> exercises deterministic fallback on already-extracted prefix!
          yield {
            type: "finish",
            reason: { kind: "error", failure: { code: "SERVER", message: "summary unavailable" } },
          };
          return;
        }
        if (opts.purpose === "litemem-shadow-write-extractor") {
          const tok = estimateShadowMessagesTokens(opts.messages);
          extractRequestTokens.push(tok);
          const combined = opts.messages.map((m) => messageText(m)).join("\n");
          for (let i = 1; i <= 40; i++) {
            if (combined.includes(`END_CJK_SUFFIX_${i}`)) {
              observedSuffixSentinels.add(i);
            }
          }
          yield {
            type: "usage",
            usage: { inputTokens: tok, cacheReadTokens: 0, outputTokens: 20, totalTokens: tok + 20 },
          };
          yield { type: "text-delta", index: 0, text: "CJK batch extracted." };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
      async () => ({ maxInputTokens: 6_000 }),
    );

    const adapter = new LiteMemDshAdapter(
      host.ctx,
      {
        baseUrl,
        sidecarMode: "parallel_shadow",
        writeThrottleUserTurns: 99,
      },
      new LiteMemClient({ baseUrl, timeoutMs: 5_000 }),
    );
    adapter.mount();

    try {
      const { agent } = createMockAgent("audit-a2b-cjk", tmpDir, host.ctx, fortyCjkMsgs);
      host.emitSessionEvent(agent.session, { type: "turn/start", data: { turn: 1 } });

      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      const res = (await triggerTool.execute({}, { agent })) as { status: string };
      assert.equal(res.status, "completed");

      const st = adapter.getSessionState(agent.session.id)!;
      assert.equal(st.writeExtractor.cursorMessageIndex, 40);
      assert.equal(st.writeExtractor.dirtySinceCursor, false);

      // EVERY SINGLE end-of-message suffix sentinel #1..#40 MUST have been delivered verbatim!
      const missing: number[] = [];
      for (let i = 1; i <= 40; i++) {
        if (!observedSuffixSentinels.has(i)) missing.push(i);
      }
      assert.deepEqual(
        missing,
        [],
        `CJK end-of-message suffix sentinels lost/truncated: ${missing.join(", ")}`,
      );

      // Every single extraction request MUST stay strictly within the 6,000-token budget (incl. tool schemas)!
      const toolSchemaTokens = estimateShadowMessagesTokens([
        makeHuman("tools-probe", JSON.stringify(SHADOW_FOUR_TOOL_SCHEMAS)),
      ]);
      for (const tok of extractRequestTokens) {
        assert.ok(
          tok + toolSchemaTokens <= 6_000,
          `CJK extraction request (${tok} + ${toolSchemaTokens} tools = ${tok + toolSchemaTokens}) exceeded 6,000-token budget`,
        );
      }
    } finally {
      await adapter.dispose();
    }

    // 13b. Ultra-long single 6,000-CJK-char monster message (~9,000 tokens > 6,000 budget!)
    // MUST be chunked losslessly across sequential turns so its end-of-message suffix sentinel is NEVER lost!
    const monsterMsg = makeHuman(
      "cjk-monster-1",
      `START_MONSTER_HEAD ${"超长中文段落记录".repeat(750)} FINAL_MONSTER_TAIL_SENTINEL`,
    );
    let sawHead = false;
    let sawTail = false;
    let monsterChunkCalls = 0;

    const monsterHost = new MockDshHost(
      async function* (opts) {
        if (opts.purpose === "litemem-shadow-write-extractor") {
          monsterChunkCalls++;
          const tok = estimateShadowMessagesTokens(opts.messages);
          assert.ok(tok <= 6_000, `Monster chunk call #${monsterChunkCalls} exceeded 6K budget: ${tok}`);
          const text = opts.messages.map((m) => messageText(m)).join("\n");
          if (text.includes("START_MONSTER_HEAD")) sawHead = true;
          if (text.includes("FINAL_MONSTER_TAIL_SENTINEL")) sawTail = true;
          yield { type: "text-delta", index: 0, text: "Chunk extracted." };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "finish", reason: { kind: "stop" } };
      },
      async () => ({ maxInputTokens: 6_000 }),
    );
    const monsterAdapter = new LiteMemDshAdapter(
      monsterHost.ctx,
      { baseUrl, sidecarMode: "parallel_shadow", writeThrottleUserTurns: 99 },
      new LiteMemClient({ baseUrl, timeoutMs: 5_000 }),
    );
    monsterAdapter.mount();

    try {
      const { agent } = createMockAgent("audit-a2b-monster", tmpDir, monsterHost.ctx, [monsterMsg]);
      monsterHost.emitSessionEvent(agent.session, { type: "turn/start", data: { turn: 1 } });
      const triggerTool = monsterHost.registeredTools.get("trigger_memory_update")!;
      const res = (await triggerTool.execute({}, { agent })) as { status: string };
      assert.equal(res.status, "completed");
      assert.ok(monsterChunkCalls >= 2, `Expected >=2 sequential chunks for 9K-token monster message, got ${monsterChunkCalls}`);
      assert.equal(sawHead, true, "Monster message head MUST be observed");
      assert.equal(sawTail, true, "Monster message tail sentinel MUST be observed without truncation loss");
      assert.equal(monsterAdapter.getSessionState(agent.session.id)!.writeExtractor.cursorMessageIndex, 1);
    } finally {
      await monsterAdapter.dispose();
    }
  });

  it("14. A3b: Missing final-round usage NEVER underestimates committed Round-1 tool results — Turn 2 self-compacts and stays strictly < 6K budget", async () => {
    // Exact auditor repro:
    // - Shadow budget = 6,000 (trigger = 4,500, target = 3,000)
    // - Turn 1 Round 1 emits usage = { inputTokens: 2400, outputTokens: 40 } + tool-call memory_search
    // - memory_search returns a 40K-char JSON blob (capped dynamically to fit Round 2)
    // - Turn 1 Round 2 finishes `stop` WITHOUT emitting any `usage` chunk!
    // - Turn 2 appends a 5,700-char ASCII Main message (~1,425 tokens)
    // Expected: Shadow accounts for Round-1 assistant + capped tool-result + Round-2 assistant + Turn-2 delta,
    // triggers self-compaction BEFORE dispatching Turn 2, and Turn 2's dispatched prompt stays strictly < 6,000!
    const hugeSearchJson = JSON.stringify({
      results: Array.from({ length: 100 }, (_, i) => ({
        memory: { id: `a3b-${i}`, content: "M".repeat(380) },
      })),
    });
    assert.ok(hugeSearchJson.length >= 40_000);

    let callNum = 0;
    let turn2DispatchedTokens: number | null = null;
    const llm: DshLlmLike = {
      async *stream(opts) {
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          yield { type: "text-delta", index: 0, text: "Compact rolling summary." };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        callNum++;
        const est = estimateShadowMessagesTokens(opts.messages);
        if (callNum === 1) {
          // Turn 1 Round 1: emits usage = 2400 + 40 and requests memory_search
          yield {
            type: "usage",
            usage: { inputTokens: 2_400, cacheReadTokens: 0, outputTokens: 40, totalTokens: 2_440 },
          };
          yield {
            type: "tool-call-delta",
            index: 0,
            id: "tc-a3b-search",
            name: "memory_search",
            argumentsDelta: '{"query":"a3b"}',
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (callNum === 2) {
          // Turn 1 Round 2: clean `stop` WITH NO `usage` CHUNK!
          assert.ok(est < 6_000, `Turn 1 Round 2 MUST stay < 6000 tokens, got ${est}`);
          yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        // Turn 2: MUST have compacted BEFORE dispatch so prompt is strictly < 6,000!
        turn2DispatchedTokens = est;
        yield {
          type: "usage",
          usage: { inputTokens: est, cacheReadTokens: 0, outputTokens: 20, totalTokens: est + 20 },
        };
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const shadow = new ParallelShadowSession("audit-a3b-s1", {
      maxContextTokens: 6_000,
    });
    const main: DshMessage[] = [
      makeHuman("a3b-u1", "Initial short prompt"),
      makeAssistant("a3b-a1", "Initial short reply"),
    ];

    const t1 = await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: main,
      instruction: "[WATCH]\nTurn 1",
      maxRounds: 3,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: hugeSearchJson }),
    });
    assert.equal(t1.completed, true);
    assert.equal(t1.committed, true);
    assert.equal(t1.usageObservedAtMessageCount, 2, "Usage was observed on Round 1 (2 messages)");
    assert.equal(shadow.getState().compactionCount, 0);

    // Turn 2: append 5,700 ASCII chars -> MUST detect projected > triggerBudget (4,500) and compact BEFORE dispatch!
    main.push(makeHuman("a3b-u2", "A".repeat(5_700)));
    const t2 = await shadow.runWatchTurn({
      llm,
      route: makeShadowRoute(),
      mainMessages: main,
      instruction: "[WATCH]\nTurn 2",
      maxRounds: 3,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: { results: [] } }),
    });
    assert.equal(t2.completed, true);
    assert.equal(t2.committed, true);
    assert.equal(
      shadow.getState().compactionCount,
      1,
      "Turn 2 MUST trigger self-compaction despite missing Turn-1 Round-2 usage chunk",
    );
    assert.ok(turn2DispatchedTokens !== null);
    assert.ok(
      turn2DispatchedTokens! < 6_000,
      `Turn 2 dispatched prompt MUST stay strictly < 6,000 tokens (got ${turn2DispatchedTokens})`,
    );
  });
});
