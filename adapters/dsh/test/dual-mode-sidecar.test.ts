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
  DEFAULT_COPILOT_SHADOW_MODEL,
  DEFAULT_COPILOT_SHADOW_REASONING_EFFORT,
  DEFAULT_LITEMEM_DSH_CONFIG,
  DEFAULT_SHADOW_MAX_TOOL_RESULT_CHARS,
  LiteMemClient,
  LiteMemDshAdapter,
  ParallelShadowSession,
  SHADOW_COMPACTION_PURPOSE,
  SHADOW_COMPACTION_SYSTEM_PROMPT,
  SHADOW_FOUR_TOOL_SCHEMAS,
  SHADOW_SYSTEM_PROMPT,
  UNIFIED_FIVE_TOOL_SCHEMAS,
  buildShadowExtractInstruction,
  buildShadowSystemPrompt,
  buildShadowToolSchemas,
  buildWriteExtractorPrompt,
  formatMainDeltaForShadow,
  isUnsupportedReasoningEffortError,
  resolveAdapterConfig,
  resolveSidecarRoute,
  resolveSupportedReasoningEffort,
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
} from "../index.ts";

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function makeSystem(id: string, text: string): DshMessage {
  return {
    id,
    role: "system",
    content: [{ type: "text", text }],
    source: { kind: "system-prompt" },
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

function makeToolResult(id: string, callId: string, text: string, isError = false): DshMessage {
  return {
    id,
    role: "tool",
    toolCallId: callId,
    callId,
    isError,
    content: [{ type: "text", text }],
    source: { kind: "tool", callId },
  };
}

class DualModeHost {
  readonly registeredTools = new Map<string, DshToolDefinition>();
  readonly listeners = new Map<string, Array<(...args: any[]) => any>>();
  readonly llmCalls: DshGenerateOptions[] = [];
  llmHandler: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>;
  readonly llm: DshLlmLike;
  readonly ctx: DshContextLike;

  constructor(
    handler?: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>,
    extraTools: DshToolSchema[] = [],
  ) {
    this.llmHandler =
      handler ??
      (async function* () {
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      });

    for (const schema of extraTools) {
      this.registeredTools.set(schema.name, {
        ...schema,
        output: { schema: { type: "object" }, render: (_a, v) => [{ type: "text", text: JSON.stringify(v) }] },
        async execute() {
          return { ok: true };
        },
      });
    }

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
    };

    this.ctx = {
      llm: this.llm,
      tools: {
        register: (tool: DshToolDefinition) => {
          this.registeredTools.set(tool.name, tool);
          return () => {
            this.registeredTools.delete(tool.name);
          };
        },
        getAll: () => [...this.registeredTools.values()],
      },
      on: (event, listener, opts) => {
        const list = this.listeners.get(event) ?? [];
        if (opts?.prepend) list.unshift(listener);
        else list.push(listener);
        this.listeners.set(event, list);
        return () => {
          const cur = this.listeners.get(event);
          if (!cur) return;
          const pos = cur.indexOf(listener);
          if (pos !== -1) cur.splice(pos, 1);
        };
      },
    };
  }

  async emitSerial(event: string, payload: unknown): Promise<void> {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      await fn(payload);
    }
  }

  emitSessionEvent(session: DshSessionLike, event: DshSessionEvent): void {
    for (const fn of [...(this.listeners.get("session/event") ?? [])]) {
      fn(session, event);
    }
  }

  async runPreStep(payload: DshPreStepPayload): Promise<DshPreStepDecision> {
    const list = [...(this.listeners.get("agent/pre-step") ?? [])];
    let chain = async (): Promise<DshPreStepDecision> => ({
      kind: "enter",
      messages: [...payload.messages],
    });
    for (let i = list.length - 1; i >= 0; i--) {
      const fn = list[i]!;
      const next = chain;
      chain = () => fn(payload, next) as Promise<DshPreStepDecision>;
    }
    return chain();
  }
}

class DualModeSession implements DshSessionLike {
  readonly id: string;
  readonly header: { cwd?: string; origin?: string };
  messages: DshMessage[] = [];
  seq = 0;
  headerSnapshot?: DshEpochHeader;

  constructor(id: string, cwd = "/tmp/litemem-dual-sidecar-test") {
    this.id = id;
    this.header = { cwd, origin: "interactive" };
  }

  push(msg: DshMessage): void {
    this.messages.push(msg);
    this.seq++;
  }

  deriveMessages(): readonly DshMessage[] {
    return [...this.messages];
  }

  requestHeader(): DshEpochHeader | undefined {
    return this.headerSnapshot;
  }
}

function makeAgent(
  host: DualModeHost,
  session: DualModeSession,
  opts: { provider: string; model: string; reasoningEffort?: string; status?: "idle" | "running" },
): DshAgentLike {
  return {
    id: session.id,
    status: opts.status ?? "running",
    options: {
      provider: opts.provider,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
    },
    model: {
      current: () => ({
        provider: opts.provider,
        model: opts.model,
        reasoningEffort: opts.reasoningEffort,
      }),
    },
    session,
    ctx: host.ctx,
    inject(msg: DshMessage) {
      session.push(msg);
    },
  };
}

describe("Dual-Mode Sidecar (Fork for GPT, Parallel Shadow for Gemini)", () => {
  let tmpDir: string;
  let store: MemoryStore;
  let server: StartedServer;
  let baseUrl: string;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "litemem-dual-sidecar-"));
    const cfg = resolveConfig({
      dbPath: join(tmpDir, "litemem.db"),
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

  // =========================================================================
  // 1. Auto routing, explicit overrides, env vars & GPT Fork zero-regression
  // =========================================================================

  it("1. Routes Gemini -> Parallel Shadow (gemini-4-hydrogen on Copilot) and GPT -> byte-identical Fork, honoring config/env overrides", async () => {
    // 1a. Default auto routing matrix
    assert.deepEqual(
      resolveSidecarRoute(DEFAULT_LITEMEM_DSH_CONFIG, {
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
      }),
      {
        mode: "parallel_shadow",
        provider: "github-copilot-live",
        model: DEFAULT_COPILOT_SHADOW_MODEL,
        reasoningEffort: DEFAULT_COPILOT_SHADOW_REASONING_EFFORT,
      },
    );

    assert.deepEqual(
      resolveSidecarRoute(DEFAULT_LITEMEM_DSH_CONFIG, {
        provider: "github-copilot",
        model: "GEMINI-4-HYDROGEN",
        reasoningEffort: "high",
      }),
      {
        mode: "parallel_shadow",
        provider: "github-copilot",
        model: "gemini-4-hydrogen",
        reasoningEffort: "medium",
      },
    );

    assert.deepEqual(
      resolveSidecarRoute(DEFAULT_LITEMEM_DSH_CONFIG, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      }),
      { mode: "fork" },
    );

    assert.deepEqual(
      resolveSidecarRoute(DEFAULT_LITEMEM_DSH_CONFIG, {
        provider: "github-copilot-live",
        model: "gpt-6.1-sol",
        reasoningEffort: "high",
      }),
      { mode: "fork" },
    );

    // 1b. Arbitrary custom provider inherits snapshot.model (never hardcodes gemini-4-hydrogen)
    assert.deepEqual(
      resolveSidecarRoute(DEFAULT_LITEMEM_DSH_CONFIG, {
        provider: "my-local-vllm",
        model: "gemini-2.5-pro-custom",
      }),
      {
        mode: "parallel_shadow",
        provider: "my-local-vllm",
        model: "gemini-2.5-pro-custom",
      },
    );

    // 1c. Explicit sidecarMode overrides & env vars
    const envCfg = resolveAdapterConfig(
      {},
      {
        LITEMEM_SIDECAR_MODE: "parallel_shadow",
        LITEMEM_SHADOW_MODEL: "gemini-4-carbon",
        LITEMEM_SHADOW_REASONING_EFFORT: "low",
        LITEMEM_SHADOW_PROVIDER: "github-copilot-live",
      },
    );
    assert.deepEqual(
      resolveSidecarRoute(envCfg, {
        provider: "openai",
        model: "gpt-6.3-astra",
        reasoningEffort: "xhigh",
      }),
      {
        mode: "parallel_shadow",
        provider: "github-copilot-live",
        model: "gemini-4-carbon",
        reasoningEffort: "low",
      },
    );

    // Explicit input overrides env
    const overrideCfg = resolveAdapterConfig(
      { sidecarMode: "fork" },
      { LITEMEM_SIDECAR_MODE: "parallel_shadow" },
    );
    assert.deepEqual(
      resolveSidecarRoute(overrideCfg, {
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
      }),
      { mode: "fork" },
    );

    // Forced parallel_shadow on GPT with xhigh still uses valid "medium" on gemini-4-hydrogen
    const forcedShadow = resolveAdapterConfig({ sidecarMode: "parallel_shadow" }, {});
    assert.deepEqual(
      resolveSidecarRoute(forcedShadow, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "xhigh",
      }),
      {
        mode: "parallel_shadow",
        provider: "github-copilot-live",
        model: "gemini-4-hydrogen",
        reasoningEffort: "medium",
      },
    );

    // 1d. End-to-end GPT-6.3-astra stays 100% byte-identical shared-prefix Fork
    const host = new DualModeHost(
      async function* () {
        yield { type: "text-delta", index: 0, text: "Done." };
        yield { type: "finish", reason: { kind: "stop" } };
      },
      [
        {
          name: "read_file",
          description: "Read file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
    );
    const adapter = new LiteMemDshAdapter(host.ctx, { baseUrl, idleFlushMs: 0 });
    adapter.mount();
    try {
      const session = new DualModeSession("sess-gpt-fork");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      const allTools: DshToolSchema[] = host.ctx.tools!.getAll!().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      session.push(makeSystem("s1", "Main GPT system prompt"));
      session.push(makeHuman("u1", "Remember I prefer strict TypeScript."));
      await host.emitSerial("agent/created", { agent, source: "startup" });

      // Simulate Main AgentLoop request so snapshot is captured
      for await (const _ of host.llm.stream({
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        messages: [...session.deriveMessages()],
        tools: allTools,
        sessionId: session.id,
      })) {
        // consume
      }

      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      await triggerTool.execute({}, { agent });

      const forkCall = host.llmCalls.find((c) => c.purpose === "litemem-fork-write-extractor");
      assert.ok(forkCall, "Expected GPT-6.3-astra to route to shared-prefix Fork");
      assert.equal(forkCall.model, "gpt-6.3-astra");
      assert.equal(forkCall.reasoningEffort, "high");
      assert.equal(forkCall.sessionId, session.id);
      assert.deepEqual(forkCall.tools, allTools, "GPT Fork must keep byte-identical full tools[]");
      assert.deepEqual(
        forkCall.messages.slice(0, 2),
        session.deriveMessages().slice(0, 2),
        "GPT Fork must keep byte-identical Main prefix",
      );
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // 2. Shadow transcript formatting + thinking summaries + replayState isolation
  // =========================================================================

  it("2. Formats full-intent verbatim deltas with [Thinking Summary], 32KB tool cap, concise LiteMem blocks, zero Main replayState leakage, and preserves Shadow replayState", async () => {
    const hugeToolOutput = "A".repeat(DEFAULT_SHADOW_MAX_TOOL_RESULT_CHARS + 5000);
    const mainMessages: DshMessage[] = [
      makeSystem("sys-0", "SECRET_MAIN_SYSTEM_PROMPT_SHOULD_NOT_BE_COPIED"),
      {
        id: "boot-1",
        role: "user",
        content: [
          {
            type: "text",
            text:
              '<litemem-bootstrap scope="global">\n' +
              '<litemem-memory id="mem_pref_1" kind="preference" scope="global">\nTitle: Rule 1\nBody\n</litemem-memory>\n' +
              "</litemem-bootstrap>",
          },
        ],
        source: { kind: "litemem-memory", form: "instructions" },
      },
      makeHuman("u-1", "Please fix the WAL lock contention on port 1940."),
      {
        id: "recall-1",
        role: "user",
        content: [
          {
            type: "text",
            text:
              '<litemem-recall source="recall">\n' +
              '<litemem-memory id="mem_exp_9" kind="experience" scope="global">\nTitle: WAL tip\nUse WriteQueue\n</litemem-memory>\n' +
              "</litemem-recall>",
          },
        ],
        source: { kind: "litemem-memory", form: "recall" },
      },
      {
        id: "a-1",
        role: "assistant",
        content: [
          { type: "reasoning", text: "User hit SQLITE_BUSY; I should inspect src/store.ts first." },
          {
            type: "thinking",
            thinking: "Checking WriteQueue serialization before patching.",
            signature: "ENCRYPTED_MAIN_SIGNATURE_DO_NOT_LEAK",
          },
          { type: "text", text: "Inspecting the SQLite write queue." },
          { type: "tool-call", id: "tc-1", name: "read_file", arguments: '{"path":"src/store.ts"}' },
        ],
        source: {
          kind: "model",
          provider: "github-copilot-live",
          model: "gemini-4-neon",
          replayState: { response: { reasoning_opaque: "MAIN_ENCRYPTED_OPAQUE_SECRET_XYZ" } },
        },
      },
      makeToolResult("tr-1", "tc-1", hugeToolOutput, false),
      makeToolResult("tr-2", "tc-err", "SQLITE_BUSY: database is locked", true),
    ];

    const delta = formatMainDeltaForShadow(mainMessages, 0);

    // Main system prompt excluded
    assert.ok(!delta.includes("SECRET_MAIN_SYSTEM_PROMPT_SHOULD_NOT_BE_COPIED"));
    // LiteMem bootstrap & recall summarized concisely with surfaced IDs preserved
    assert.match(delta, /\[LiteMem Bootstrap Injected\] surfaced_memory_ids=\[mem_pref_1\]/u);
    assert.match(delta, /\[LiteMem Recall Injected source=recall\] surfaced_memory_ids=\[mem_exp_9\]/u);
    // Human prompt preserved verbatim
    assert.ok(delta.includes("Please fix the WAL lock contention on port 1940."));
    // Visible reasoning & thinking summaries preserved under [Thinking Summary]
    assert.match(delta, /\[Thinking Summary\]\nUser hit SQLITE_BUSY; I should inspect src\/store\.ts first\./u);
    assert.match(delta, /\[Thinking Summary\]\nChecking WriteQueue serialization before patching\./u);
    // Assistant visible text + tool calls preserved
    assert.ok(delta.includes("Inspecting the SQLite write queue."));
    assert.ok(delta.includes('[Tool Call id=tc-1] read_file({"path":"src/store.ts"})'));
    // Main encrypted signatures / replayState NEVER leaked!
    assert.ok(!delta.includes("MAIN_ENCRYPTED_OPAQUE_SECRET_XYZ"));
    assert.ok(!delta.includes("ENCRYPTED_MAIN_SIGNATURE_DO_NOT_LEAK"));
    // Tool result capped at 32KB with truncation marker & ERROR flag preserved
    assert.match(delta, /\[Tool Result call_id=tc-1\]/u);
    assert.match(delta, /\.\.\.\[truncated 5000 chars\]/u);
    assert.match(delta, /\[Tool Result call_id=tc-err ERROR\]\nSQLITE_BUSY: database is locked/u);

    // Verify Shadow's OWN replayState IS preserved on Shadow assistant turns across rounds & turns
    const shadow = new ParallelShadowSession("sess-replay-check");
    const observedShadowRequests: DshGenerateOptions[] = [];
    let callNum = 0;
    const llm: DshLlmLike = {
      async *stream(options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        observedShadowRequests.push(options);
        callNum++;
        if (callNum === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: { type: "tool-call", id: "sh-tc-1", name: "memory_search", arguments: '{"query":"WAL"}' },
          };
          yield {
            type: "finish",
            reason: { kind: "tool-calls" },
            replayState: { response: { reasoning_opaque: "SHADOW_OWN_OPAQUE_R1" } },
          };
          return;
        }
        if (callNum === 2) {
          yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
          yield {
            type: "finish",
            reason: { kind: "stop" },
            replayState: { response: { reasoning_opaque: "SHADOW_OWN_OPAQUE_R2" } },
          };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Saved." };
        yield {
          type: "finish",
          reason: { kind: "stop" },
          replayState: { response: { reasoning_opaque: "SHADOW_OWN_OPAQUE_T2" } },
        };
      },
    };

    const route = {
      mode: "parallel_shadow" as const,
      provider: "github-copilot-live",
      model: "gemini-4-hydrogen",
      reasoningEffort: "medium",
    };

    const wRes = await shadow.runWatchTurn({
      llm,
      route,
      mainMessages,
      instruction: "[WATCH]\nCheck memories.",
      maxRounds: 3,
      timeoutMs: 5000,
      executeTool: async () => ({ ok: true, output: { results: [] } }),
    });
    assert.equal(wRes.committed, true);

    // Turn 2 ([EXTRACT]) sees Shadow's OWN replayState from Turn 1 R1 and R2, and ZERO Main replayState!
    const eRes = await shadow.runExtractTurn({
      llm,
      route,
      mainMessages: [...mainMessages, makeHuman("u-2", "Remember WAL rule.")],
      instruction: "[EXTRACT]\nExtract memories.",
      maxRounds: 3,
      timeoutMs: 5000,
      executeTool: async () => ({ ok: true, output: { ok: true } }),
    });
    assert.equal(eRes.committed, true);

    const turn2Msgs = observedShadowRequests[2]!.messages;
    const serializedTurn2 = JSON.stringify(turn2Msgs);
    assert.ok(!serializedTurn2.includes("MAIN_ENCRYPTED_OPAQUE_SECRET_XYZ"), "Main replayState must never enter Shadow");
    assert.ok(serializedTurn2.includes("SHADOW_OWN_OPAQUE_R1"), "Shadow R1 replayState must be preserved");
    assert.ok(serializedTurn2.includes("SHADOW_OWN_OPAQUE_R2"), "Shadow R2 replayState must be preserved");
  });

  // =========================================================================
  // 3. Strict append-only Shadow SHA-256 invariance across [WATCH]->[EXTRACT]->[WATCH]
  //    + [WATCH] write hard-block + [EXTRACT] Writer Lease + CAS 409 retry
  // =========================================================================

  it("3. Enforces strict append-only Shadow prefix SHA-256 invariance across [WATCH]->[EXTRACT]->[WATCH], [WATCH] write hard-block, and [EXTRACT] Writer Lease + CAS", async () => {
    const pitfall = await store.create({
      kind: "experience",
      scope: "global",
      title: "Shadow WAL pitfall",
      applies_when: "Debugging SQLITE_BUSY in LiteMem",
      content: "Route all writes through the in-process WriteQueue.",
      keywords: "SQLITE_BUSY WriteQueue shadow-test",
      force: true,
    });
    const casTarget = await store.create({
      kind: "preference",
      scope: "global",
      title: "Shadow CAS style rule",
      content: "Initial CAS style rule.",
      keywords: "shadow-cas-style",
      force: true,
    });

    const host = new DualModeHost(undefined, [
      {
        name: "read_file",
        description: "Read file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
      {
        name: "bash",
        description: "Run bash",
        parameters: { type: "object", properties: { command: { type: "string" } } },
      },
    ]);

    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      // This fixture checks the default prompt, independent of XDG and LiteMem overrides.
      skillAssetsDir: resolveDefaultSkillAssetsDir({}),
      readWatcherStepInterval: 2,
      writeThrottleUserTurns: 1,
      idleFlushMs: 0,
    });
    adapter.mount();

    try {
      const session = new DualModeSession("sess-shadow-inv");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
      });
      const allMainTools: DshToolSchema[] = host.ctx.tools!.getAll!().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      assert.equal(allMainTools.length, 10);

      session.push(makeSystem("s0", "Main Gemini system prompt"));
      session.push(makeHuman("u1", "Investigate SQLITE_BUSY in shadow-test"));
      await host.emitSerial("agent/created", { agent, source: "startup" });
      host.emitSessionEvent(session, { type: "turn/start", seq: 1, data: { turn: 1 } });

      // Capture Main snapshot on gemini-4-neon
      host.llmHandler = async function* () {
        yield { type: "text-delta", index: 0, text: "Running." };
        yield { type: "finish", reason: { kind: "stop" } };
      };
      for await (const _ of host.llm.stream({
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
        messages: [...session.deriveMessages()],
        tools: allMainTools,
        sessionId: session.id,
      })) {
        // consume
      }

      // --- Step A: [WATCH] #1 (attempts allowed memory_search + forbidden memory_create + bash!) ---
      let watch1Round = 0;
      host.llmHandler = async function* () {
        watch1Round++;
        if (watch1Round === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "w1-c1",
              name: "memory_search",
              arguments: JSON.stringify({ query: "SQLITE_BUSY WriteQueue shadow-test" }),
            },
          };
          yield {
            type: "block-end",
            index: 1,
            block: {
              type: "tool-call",
              id: "w1-c2",
              name: "memory_create",
              arguments: JSON.stringify({
                kind: "fact",
                title: "FORBIDDEN_WATCH_TOKEN_XYZ",
                content: "Forbidden write during shadow watch",
                force: true,
              }),
            },
          };
          yield {
            type: "block-end",
            index: 2,
            block: { type: "tool-call", id: "w1-c3", name: "bash", arguments: '{"command":"ls"}' },
          };
          yield {
            type: "finish",
            reason: { kind: "tool-calls" },
            replayState: { response: { reasoning_opaque: "w1-r1-sig" } },
          };
          return;
        }
        yield {
          type: "text-delta",
          index: 0,
          text: JSON.stringify({ selected_ids: [pitfall.memory!.id, "fake_hallucinated_id"] }),
        };
        yield {
          type: "finish",
          reason: { kind: "stop" },
          replayState: { response: { reasoning_opaque: "w1-r2-sig" } },
        };
      };

      session.push({
        id: "a1",
        role: "assistant",
        content: [
          { type: "reasoning", text: "Let me run bash to inspect SQLite lock." },
          { type: "tool-call", id: "m-c1", name: "bash", arguments: '{"command":"sqlite3"}' },
        ],
      });
      const errMsg = makeToolResult("tr-m1", "m-c1", "SQLITE_BUSY: locked", true);
      session.push(errMsg);
      host.emitSessionEvent(session, {
        type: "tool/call",
        seq: 2,
        data: { callId: "m-c1", name: "bash" },
      });
      host.emitSessionEvent(session, {
        type: "tool/result",
        seq: 3,
        data: { message: errMsg, error: { reason: "SQLITE_BUSY: locked" } },
      });

      await adapter.flushSession(session.id);

      // Verify forbidden write never hit DB and both forbidden tool calls got TOOL_DENIED
      const checkForbidden = await store.list({ query: "FORBIDDEN_WATCH_TOKEN_XYZ" });
      assert.equal(checkForbidden.items.length, 0);
      const w1Call2 = host.llmCalls.filter((c) => c.purpose === "litemem-shadow-read-watcher")[1]!;
      const w1ToolResults = w1Call2.messages.filter((m) => m.role === "tool");
      assert.equal(w1ToolResults.length, 3);
      assert.equal(w1ToolResults[0]?.isError, false, "memory_search must succeed during [WATCH]");
      assert.equal(w1ToolResults[1]?.isError, true, "memory_create must be hard-blocked during [WATCH]");
      assert.match((w1ToolResults[1]!.content[0] as { text: string }).text, /TOOL_DENIED/u);
      assert.equal(w1ToolResults[2]?.isError, true, "bash must be hard-blocked during [WATCH]");
      assert.match((w1ToolResults[2]!.content[0] as { text: string }).text, /TOOL_DENIED/u);

      // Consume verbatim watcher injection on next pre-step in same turn
      const nextStep = await host.runPreStep({
        agent,
        messages: [],
        turn: 1,
        step: 2,
        signal: new AbortController().signal,
      });
      assert.equal(nextStep.kind, "enter");
      const injected = nextStep.messages.find((m) =>
        (m.content[0] as { text?: string })?.text?.includes('source="fork-watcher"'),
      );
      assert.ok(injected, "Expected verbatim watcher memory injection");
      const injectedText = (injected!.content[0] as { text: string }).text;
      assert.ok(injectedText.includes(pitfall.memory!.id));
      assert.ok(!injectedText.includes("fake_hallucinated_id"));
      session.push(injected!);

      // --- Step B: [EXTRACT] with CAS 409 CONFLICT merge + retry ---
      let extractRound = 0;
      let externalUpdateDone = false;
      host.llmHandler = async function* (options: DshGenerateOptions) {
        extractRound++;
        if (extractRound === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "e1-c1",
              name: "memory_search",
              arguments: JSON.stringify({ query: "shadow-cas-style" }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (extractRound === 2) {
          // Simulate concurrent lockless external update right before Shadow updates with stale expected_updated_at!
          if (!externalUpdateDone) {
            externalUpdateDone = true;
            await store.update({
              id: casTarget.memory!.id,
              content: "Initial CAS style rule + external MCP note.",
            });
          }
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "e1-c2",
              name: "memory_update",
              arguments: JSON.stringify({
                id: casTarget.memory!.id,
                content: "Shadow update attempt 1",
                expected_updated_at: casTarget.memory!.updated_at, // stale -> triggers 409 CONFLICT!
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (extractRound === 3) {
          // Parse 409 CONFLICT response carrying `current.updated_at` and merge-retry!
          const lastToolMsg = [...options.messages].reverse().find((m) => m.role === "tool")!;
          const rawToolText = (lastToolMsg.content[0] as { text: string }).text;
          const jsonPart = rawToolText.split("\n\n[LiteMem Shadow Budget]")[0]!;
          const parsedErr = JSON.parse(jsonPart) as {
            error: string;
            current?: { updated_at: number; content: string };
          };
          assert.equal(parsedErr.error, "CONFLICT");
          assert.ok(parsedErr.current?.updated_at, "CAS 409 must return latest current record");

          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "e1-c3",
              name: "memory_update",
              arguments: JSON.stringify({
                id: casTarget.memory!.id,
                content: `${parsedErr.current!.content} + shadow merged rule.`,
                expected_updated_at: parsedErr.current!.updated_at,
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Merged and updated shadow CAS memory." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const u2 = makeHuman("u2", "Please also keep shadow merged rule.");
      session.push(u2);
      host.emitSessionEvent(session, { type: "user/message", seq: 4, data: u2 as unknown as Record<string, unknown> });
      host.emitSessionEvent(session, { type: "turn/end", seq: 5 });
      await adapter.flushSession(session.id);

      const updatedRec = store.getById(casTarget.memory!.id);
      assert.equal(updatedRec?.content, "Initial CAS style rule + external MCP note. + shadow merged rule.");

      // --- Step C: [WATCH] #2 on Turn 2 ---
      host.emitSessionEvent(session, { type: "turn/start", seq: 6, data: { turn: 2 } });
      let watch2Round = 0;
      host.llmHandler = async function* () {
        watch2Round++;
        if (watch2Round === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "w2-c1",
              name: "memory_search",
              arguments: JSON.stringify({ query: "shadow-cas-style" }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      session.push({
        id: "a2",
        role: "assistant",
        content: [{ type: "tool-call", id: "m-c2", name: "bash", arguments: '{"command":"test"}' }],
      });
      const errMsg2 = makeToolResult("tr-m2", "m-c2", "Exit 1", true);
      session.push(errMsg2);
      host.emitSessionEvent(session, { type: "tool/call", seq: 7, data: { callId: "m-c2", name: "bash" } });
      host.emitSessionEvent(session, {
        type: "tool/result",
        seq: 8,
        data: { message: errMsg2, error: { reason: "Exit 1" } },
      });
      await adapter.flushSession(session.id);

      // --- Verify Shadow Prefix SHA-256 Invariance across ALL 8 Shadow LLM requests! ---
      const shadowCalls = host.llmCalls.filter(
        (c) =>
          c.purpose === "litemem-shadow-read-watcher" ||
          c.purpose === "litemem-shadow-write-extractor",
      );
      // W1 (2 rounds) + E1 (4 rounds) + W2 (2 rounds) = 8 calls
      assert.equal(shadowCalls.length, 8, `Expected 8 Shadow calls, got ${shadowCalls.length}`);

      const expectedToolsHash = sha256Json(SHADOW_FOUR_TOOL_SCHEMAS);
      const expectedSysPrompt = SHADOW_SYSTEM_PROMPT;

      for (let i = 0; i < shadowCalls.length; i++) {
        const call = shadowCalls[i]!;
        assert.equal(call.sessionId, `litemem-shadow-${session.id}`);
        assert.equal(call.model, "gemini-4-hydrogen");
        assert.equal(call.reasoningEffort, "medium");
        assert.equal(call.tools?.length, 5, "Shadow must always declare fixed 5 tools");
        assert.equal(sha256Json(call.tools), expectedToolsHash, `Shadow tools[] SHA-256 must be invariant at call #${i}`);
        assert.equal(call.messages[0]?.role, "system");
        assert.equal((call.messages[0]?.content[0] as { text: string }).text, expectedSysPrompt);

        if (i > 0) {
          const prev = shadowCalls[i - 1]!;
          assert.ok(
            call.messages.length > prev.messages.length,
            `Shadow call #${i} must strictly grow message count (${call.messages.length} > ${prev.messages.length})`,
          );
          const prevHash = sha256Json(prev.messages);
          const curPrefixHash = sha256Json(call.messages.slice(0, prev.messages.length));
          assert.equal(
            curPrefixHash,
            prevHash,
            `Shadow prefix SHA-256 broke between call #${i - 1} (${prev.purpose}) and call #${i} (${call.purpose})`,
          );
        }
      }
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // 4. Mid-turn [WATCH] abort rollback + [WATCH] skips when [EXTRACT] holds lock
  //    + max_rounds_exhausted / timeout rollback
  // =========================================================================

  it("4. Rolls back Shadow cleanly on mid-turn [WATCH] abort, timeout, or max_rounds_exhausted and skips [WATCH] while [EXTRACT] holds lock", async () => {
    const shadow = new ParallelShadowSession("sess-rollback");
    const route = {
      mode: "parallel_shadow" as const,
      provider: "github-copilot-live",
      model: "gemini-4-hydrogen",
      reasoningEffort: "medium",
    };

    const msgs1: DshMessage[] = [makeHuman("u1", "Initial turn message")];

    // 4a. Mid-turn [WATCH] aborts AFTER Round 1 tool-call (before Round 2 stop) -> MUST roll back!
    const watchAbort = new AbortController();
    let watchRounds = 0;
    const abortingLlm: DshLlmLike = {
      async *stream(options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        watchRounds++;
        if (watchRounds === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: { type: "tool-call", id: "ab-tc-1", name: "memory_search", arguments: '{"query":"test"}' },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        // Round 2 hangs until aborted
        await new Promise<void>((_, reject) => {
          options.signal?.addEventListener("abort", () => reject(new Error("Turn ended")), { once: true });
        });
      },
    };

    const watchPromise = shadow.runWatchTurn({
      llm: abortingLlm,
      route,
      mainMessages: msgs1,
      instruction: "[WATCH]\nCheck.",
      maxRounds: 3,
      timeoutMs: 5000,
      signal: watchAbort.signal,
      executeTool: async () => {
        // Trigger abort right after Round 1 tool completes (simulating turn/end mid-watch)
        setTimeout(() => watchAbort.abort(new Error("Turn ended")), 5);
        return { ok: true, output: { results: [] } };
      },
    });

    const watchRes = await watchPromise;
    assert.equal(watchRes.completed, false);
    assert.equal(watchRes.aborted, true);
    assert.equal(watchRes.committed, false);
    // Shadow conversation MUST still be just [systemMsg] with ingestedMessageIndex === 0!
    assert.equal(shadow.getConversationSnapshot().length, 1);
    assert.equal(shadow.getIngestedMessageIndex(), 0);

    // 4b. max_rounds_exhausted ALSO rolls back cleanly!
    const infiniteToolLlm: DshLlmLike = {
      async *stream(): AsyncIterable<DshStreamChunk> {
        yield {
          type: "block-end",
          index: 0,
          block: { type: "tool-call", id: "inf-1", name: "memory_search", arguments: '{"query":"loop"}' },
        };
        yield { type: "finish", reason: { kind: "tool-calls" } };
      },
    };
    const exhaustedRes = await shadow.runExtractTurn({
      llm: infiniteToolLlm,
      route,
      mainMessages: msgs1,
      instruction: "[EXTRACT]\nExtract.",
      maxRounds: 2,
      timeoutMs: 5000,
      executeTool: async () => ({ ok: true, output: { results: [] } }),
    });
    assert.equal(exhaustedRes.finishReason, "max_rounds_exhausted");
    assert.equal(exhaustedRes.committed, false);
    assert.equal(shadow.getConversationSnapshot().length, 1);
    assert.equal(shadow.getIngestedMessageIndex(), 0);

    // 4c. While [EXTRACT] holds lock, [WATCH] skips cleanly with zero LLM calls;
    //     and [EXTRACT] ingests the exact full delta starting at message #0!
    let releaseExtract!: () => void;
    let extractStarted!: () => void;
    const extractStartedP = new Promise<void>((r) => {
      extractStarted = r;
    });
    const extractGateP = new Promise<void>((r) => {
      releaseExtract = r;
    });

    let watchCalledWhileLocked = 0;
    let extractObservedPrompt = "";
    const msgs2 = [...msgs1, makeHuman("u2", "Second turn message after abort")];

    const extractLlm: DshLlmLike = {
      async *stream(options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        extractObservedPrompt = (options.messages.at(-1)!.content[0] as { text: string }).text;
        extractStarted();
        await extractGateP;
        yield { type: "text-delta", index: 0, text: "Extracted cleanly." };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const extractPromise = shadow.runExtractTurn({
      llm: extractLlm,
      route,
      mainMessages: msgs2,
      instruction: "[EXTRACT]\nPersist durable memories.",
      maxRounds: 3,
      timeoutMs: 5000,
      executeTool: async () => ({ ok: true, output: { ok: true } }),
    });

    await extractStartedP;
    assert.equal(shadow.getState().activeLockKind, "extract");

    // Attempt [WATCH] while [EXTRACT] holds lock -> MUST skip immediately with zero LLM calls!
    const skippedWatch = await shadow.runWatchTurn({
      llm: {
        async *stream() {
          watchCalledWhileLocked++;
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
      route,
      mainMessages: msgs2,
      instruction: "[WATCH]\nShould skip.",
      maxRounds: 2,
      timeoutMs: 5000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(skippedWatch.skipped, true);
    assert.equal(watchCalledWhileLocked, 0);

    releaseExtract();
    const extractRes = await extractPromise;
    assert.equal(extractRes.completed, true);
    assert.equal(extractRes.committed, true);
    assert.ok(extractObservedPrompt.includes("Initial turn message"), "Rolled-back delta must be re-ingested");
    assert.ok(extractObservedPrompt.includes("Second turn message after abort"));
    assert.equal(shadow.getIngestedMessageIndex(), 2);
    assert.equal(shadow.getConversationSnapshot().length, 3); // [system, userDelta, finalAssistant]
  });

  // =========================================================================
  // 5. Compaction lifecycle: failed compaction/end ignored, successful resets Shadow,
  //    retried stale frozen pre-compaction job executes isolated one-shot without polluting gen-1!
  // =========================================================================

  it("5. Ignores failed compaction/end, resets Shadow on successful compaction/end, and runs retried stale frozen pre-compaction jobs in isolated one-shot mode", async () => {
    const host = new DualModeHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      readWatcherStepInterval: 1,
      writeThrottleUserTurns: 1,
      idleFlushMs: 0,
    });
    adapter.mount();

    try {
      const session = new DualModeSession("sess-shadow-compact");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
      });
      const allTools: DshToolSchema[] = host.ctx.tools!.getAll!().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gemini-4-neon", reasoningEffort: "high" },
        tools: allTools,
      };
      session.push(makeSystem("s0", "sys"));
      session.push(makeHuman("u-g0-1", "GEN0_CRITICAL_FACT: deploy uses port 8443"));
      await host.emitSerial("agent/created", { agent, source: "startup" });

      // Warm gen-0 Shadow via a watch pass
      host.emitSessionEvent(session, { type: "turn/start", seq: 1, data: { turn: 1 } });
      host.llmHandler = async function* () {
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      };
      session.push({
        id: "a-g0",
        role: "assistant",
        content: [{ type: "tool-call", id: "c-g0", name: "memory_search", arguments: "{}" }],
      });
      const trG0 = makeToolResult("tr-g0", "c-g0", "{}", false);
      session.push(trG0);
      host.emitSessionEvent(session, { type: "tool/call", seq: 2, data: { callId: "c-g0", name: "memory_search" } });
      host.emitSessionEvent(session, { type: "tool/result", seq: 3, data: { message: trG0 } });
      await adapter.flushSession(session.id);

      const shadow = adapter.getShadowSession(session.id)!;
      assert.equal(shadow.getGeneration(), 0);
      assert.ok(shadow.getIngestedMessageIndex() > 0);
      const preFailedCompactHash = sha256Json(shadow.getConversationSnapshot());

      // Failed compaction/end MUST NOT reset Shadow!
      host.emitSessionEvent(session, {
        type: "compaction/end",
        seq: 4,
        data: { error: "upstream 503" },
      });
      assert.equal(shadow.getGeneration(), 0);
      assert.equal(sha256Json(shadow.getConversationSnapshot()), preFailedCompactHash);

      // Now compaction/start freezes gen-0, and the first attempt FAILS (LLM error -> retained in failedFrozenJobs)
      session.push(makeHuman("u-g0-2", "GEN0_SECOND_FACT: backup bucket is s3://litemem-archive"));
      host.llmHandler = async function* () {
        yield { type: "finish", reason: { kind: "error", failure: { message: "transient 502" } } };
      };
      host.emitSessionEvent(session, { type: "compaction/start", seq: 5 });
      await adapter.flushSession(session.id);
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.failedFrozenCount, 1);

      // Compaction succeeds -> history rewrites, Shadow advances to gen-1 and resets!
      session.messages = [
        makeSystem("s0", "sys"),
        {
          id: "comp-sum",
          role: "user",
          content: [{ type: "text", text: "Compacted gen-1 summary." }],
          source: { kind: "compaction" },
        },
      ];
      host.emitSessionEvent(session, { type: "compaction/end", seq: 6 });
      assert.equal(shadow.getGeneration(), 1);
      assert.equal(shadow.getIngestedMessageIndex(), 0);
      assert.equal(shadow.getConversationSnapshot().length, 1);

      // Run a gen-1 [WATCH] so gen-1 Shadow has its own committed trajectory
      host.emitSessionEvent(session, { type: "turn/start", seq: 7, data: { turn: 2 } });
      host.llmHandler = async function* () {
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      };
      session.push(makeHuman("u-g1-1", "GEN1_NEW_WORK: implement healthcheck"));
      session.push({
        id: "a-g1",
        role: "assistant",
        content: [{ type: "tool-call", id: "c-g1", name: "memory_search", arguments: "{}" }],
      });
      const trG1 = makeToolResult("tr-g1", "c-g1", "{}", false);
      session.push(trG1);
      host.emitSessionEvent(session, { type: "tool/call", seq: 8, data: { callId: "c-g1", name: "memory_search" } });
      host.emitSessionEvent(session, { type: "tool/result", seq: 9, data: { message: trG1 } });
      await adapter.flushSession(session.id);

      const gen1ConvBeforeRetry = shadow.getConversationSnapshot();
      const gen1HashBeforeRetry = sha256Json(gen1ConvBeforeRetry);
      const gen1IngestedBeforeRetry = shadow.getIngestedMessageIndex();
      assert.ok(gen1IngestedBeforeRetry > 0);

      // Now trigger turn/end in gen-1 -> retries failed gen-0 frozen job FIRST (isolated one-shot!),
      // then runs gen-1 extraction on the live gen-1 Shadow trajectory!
      const observedExtractCalls: DshGenerateOptions[] = [];
      let isolatedRound = 0;
      host.llmHandler = async function* (options: DshGenerateOptions) {
        observedExtractCalls.push(options);
        if (options.sessionId?.includes("-frozen-g0-")) {
          isolatedRound++;
          if (isolatedRound === 1) {
            yield {
              type: "block-end",
              index: 0,
              block: {
                type: "tool-call",
                id: "iso-create-1",
                name: "memory_create",
                arguments: JSON.stringify({
                  kind: "fact",
                  scope: "global",
                  title: "Recovered gen-0 archive bucket",
                  content: "Backup bucket is s3://litemem-archive (deploy port 8443).",
                  force: true,
                }),
              },
            };
            yield { type: "finish", reason: { kind: "tool-calls" } };
            return;
          }
          yield { type: "text-delta", index: 0, text: "Saved gen-0 frozen memories." };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Gen-1 extract complete." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const uG1Turn = makeHuman("u-g1-2", "GEN1_WRAPUP");
      session.push(uG1Turn);
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 10,
        data: uG1Turn as unknown as Record<string, unknown>,
      });
      host.emitSessionEvent(session, { type: "turn/end", seq: 11 });
      await adapter.flushSession(session.id);

      // Verify isolated gen-0 retry ran with distinct sessionId, full gen-0 pre-compaction messages, and persisted to SQLite!
      const isolatedCall = observedExtractCalls.find((c) => c.sessionId?.includes("-frozen-g0-"));
      assert.ok(isolatedCall, "Expected stale gen-0 frozen job to run in isolated one-shot shadow call");
      const isoPrompt = (isolatedCall.messages[1]!.content[0] as { text: string }).text;
      assert.ok(isoPrompt.includes("GEN0_CRITICAL_FACT"));
      assert.ok(isoPrompt.includes("GEN0_SECOND_FACT"));
      assert.equal(isolatedCall.messages.length, 2, "Isolated one-shot must start from clean [system, delta]");

      const persistedG0 = await store.list({ query: "Recovered gen-0 archive bucket" });
      assert.equal(persistedG0.items.length, 1);

      // Verify gen-1 Shadow conversation remained strictly append-only over gen1ConvBeforeRetry (ZERO gen-0 pollution!)
      const gen1ConvAfter = shadow.getConversationSnapshot();
      assert.equal(
        sha256Json(gen1ConvAfter.slice(0, gen1ConvBeforeRetry.length)),
        gen1HashBeforeRetry,
        "Gen-1 Shadow prefix MUST NOT be polluted by isolated gen-0 frozen retry!",
      );
      const gen1ConvJson = JSON.stringify(gen1ConvAfter);
      assert.ok(!gen1ConvJson.includes("GEN0_CRITICAL_FACT"), "Gen-0 text must not leak into gen-1 Shadow");
      assert.ok(!gen1ConvJson.includes("GEN0_SECOND_FACT"), "Gen-0 text must not leak into gen-1 Shadow");
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // 6. --session-id resume: full-context Shadow ingestion + incremental extraction cursor
  // =========================================================================

  it("6. On --session-id resume, ingests full resumed history into fresh Shadow while preserving incremental extraction cursor", async () => {
    const host = new DualModeHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      writeThrottleUserTurns: 1,
      idleFlushMs: 0,
    });
    adapter.mount();

    try {
      const session = new DualModeSession("sess-shadow-resume");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gemini-4-hydrogen",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gemini-4-hydrogen", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };

      // Pre-existing persisted history from before resume (4 messages: #0..#3)
      session.push(makeSystem("sys-r", "sys"));
      session.push({
        id: "boot-r",
        role: "user",
        content: [{ type: "text", text: '<litemem-bootstrap scope="global">\n</litemem-bootstrap>' }],
        source: { kind: "litemem-memory", form: "instructions" },
      });
      session.push(makeHuman("u-old-1", "PRE_RESUME_CONTEXT: working on payment-service v2"));
      session.push({
        id: "a-old-1",
        role: "assistant",
        content: [
          { type: "reasoning", text: "PRE_RESUME_THINKING: payment-service uses idempotency keys." },
          { type: "text", text: "Understood, inspecting payment-service v2." },
        ],
      });

      await host.emitSerial("agent/created", { agent, source: "resume" });
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex, 4);
      assert.equal(adapter.getShadowSession(session.id)!.getIngestedMessageIndex(), 0);

      // Post-resume new user turn (#4)
      const uNew = makeHuman("u-new-1", "POST_RESUME_RULE: always pass X-Idempotency-Key header.");
      session.push(uNew);
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 5,
        data: uNew as unknown as Record<string, unknown>,
      });

      let capturedShadowUserText = "";
      host.llmHandler = async function* (options: DshGenerateOptions) {
        capturedShadowUserText = (options.messages.at(-1)!.content[0] as { text: string }).text;
        yield { type: "text-delta", index: 0, text: "Done." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      host.emitSessionEvent(session, { type: "turn/end", seq: 6 });
      await adapter.flushSession(session.id);

      // Shadow MUST have ingested FULL resumed context (#1..#5) for complete intent!
      assert.ok(capturedShadowUserText.includes("PRE_RESUME_CONTEXT: working on payment-service v2"));
      assert.ok(capturedShadowUserText.includes("[Thinking Summary]\nPRE_RESUME_THINKING: payment-service uses idempotency keys."));
      assert.ok(capturedShadowUserText.includes("POST_RESUME_RULE: always pass X-Idempotency-Key header."));
      // AND [EXTRACT] MUST instruct Shadow to focus extraction ONLY on new 1-based message #5!
      assert.match(capturedShadowUserText, /inspect ONLY new Main message #5/u);
      assert.match(capturedShadowUserText, /messages #1\.\.#4 are background/u);
      assert.equal(adapter.getShadowSession(session.id)!.getIngestedMessageIndex(), 5);
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // 7. Mid-session model switch: gemini-4-neon <-> gpt-6.3-astra & Shadow model reset
  // =========================================================================

  it("7. Handles mid-session model switch (gemini-4-neon <-> gpt-6.3-astra) and resets Shadow cleanly when Shadow model changes", async () => {
    const host = new DualModeHost(undefined, [
      {
        name: "read_file",
        description: "Read file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    ]);
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      idleFlushMs: 0,
    });
    adapter.mount();

    try {
      const session = new DualModeSession("sess-model-switch");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
      });
      const allTools: DshToolSchema[] = host.ctx.tools!.getAll!().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      session.push(makeSystem("s0", "Main sys"));
      session.push(makeHuman("u1", "TURN1_ON_GEMINI"));
      await host.emitSerial("agent/created", { agent, source: "startup" });

      // Phase A: Main on gemini-4-neon -> Shadow (gemini-4-hydrogen)
      host.llmHandler = async function* () {
        yield { type: "text-delta", index: 0, text: "ok" };
        yield {
          type: "finish",
          reason: { kind: "stop" },
          replayState: { response: { reasoning_opaque: "HYDROGEN_REPLAY_SIG" } },
        };
      };
      for await (const _ of host.llm.stream({
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
        messages: [...session.deriveMessages()],
        tools: allTools,
        sessionId: session.id,
      })) {
        // capture gemini-4-neon snapshot
      }
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      await triggerTool.execute({}, { agent });

      const phaseACall = host.llmCalls.at(-1)!;
      assert.equal(phaseACall.purpose, "litemem-shadow-write-extractor");
      assert.equal(phaseACall.model, "gemini-4-hydrogen");
      assert.equal(phaseACall.tools?.length, 5);

      // Phase B: Main switches mid-session to gpt-6.3-astra -> shared-prefix Fork!
      session.push(makeHuman("u2", "TURN2_ON_GPT6"));
      for await (const _ of host.llm.stream({
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        messages: [...session.deriveMessages()],
        tools: allTools,
        sessionId: session.id,
      })) {
        // capture gpt-6.3-astra snapshot
      }
      await triggerTool.execute({}, { agent });

      const phaseBCall = host.llmCalls.at(-1)!;
      assert.equal(phaseBCall.purpose, "litemem-fork-write-extractor");
      assert.equal(phaseBCall.model, "gpt-6.3-astra");
      assert.equal(phaseBCall.sessionId, session.id);
      assert.deepEqual(phaseBCall.tools, allTools, "GPT-6 switch must use full Main tools[]");

      // Phase C: Main switches back to gemini-4-neon -> Shadow resumes incrementally & ingests TURN2_ON_GPT6 + TURN3!
      session.push(makeHuman("u3", "TURN3_BACK_ON_GEMINI"));
      for await (const _ of host.llm.stream({
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
        messages: [...session.deriveMessages()],
        tools: allTools,
        sessionId: session.id,
      })) {
        // capture gemini-4-neon snapshot
      }
      await triggerTool.execute({}, { agent });

      const phaseCCall = host.llmCalls.at(-1)!;
      assert.equal(phaseCCall.purpose, "litemem-shadow-write-extractor");
      assert.equal(phaseCCall.model, "gemini-4-hydrogen");
      const phaseCDelta = (phaseCCall.messages.at(-1)!.content[0] as { text: string }).text;
      assert.ok(phaseCDelta.includes("TURN2_ON_GPT6"), "Shadow must catch up messages added during GPT turn");
      assert.ok(phaseCDelta.includes("TURN3_BACK_ON_GEMINI"));
      assert.ok(JSON.stringify(phaseCCall.messages).includes("HYDROGEN_REPLAY_SIG"));

      // Phase D: Shadow model itself changes -> ParallelShadowSession resets cleanly, never sending stale replayState!
      const shadow = adapter.getShadowSession(session.id)!;
      let carbonCall: DshGenerateOptions | undefined;
      await shadow.runWatchTurn({
        llm: {
          async *stream(options: DshGenerateOptions) {
            carbonCall = options;
            yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
            yield { type: "finish", reason: { kind: "stop" } };
          },
        },
        route: {
          mode: "parallel_shadow",
          provider: "github-copilot-live",
          model: "gemini-4-carbon",
          reasoningEffort: "low",
        },
        mainMessages: session.deriveMessages(),
        instruction: "[WATCH]\nAfter shadow model change.",
        maxRounds: 2,
        timeoutMs: 5000,
        executeTool: async () => ({ ok: true, output: { results: [] } }),
      });

      assert.ok(carbonCall);
      assert.equal(carbonCall.model, "gemini-4-carbon");
      assert.equal(carbonCall.messages.length, 2, "Shadow model change must reset conversation to [system, fullDelta]");
      const carbonJson = JSON.stringify(carbonCall.messages);
      assert.ok(!carbonJson.includes("HYDROGEN_REPLAY_SIG"), "Stale replayState from previous Shadow model must NEVER be sent");
      assert.ok(carbonJson.includes("TURN1_ON_GEMINI"), "Reset Shadow must re-ingest full history from #0");
      assert.ok(carbonJson.includes("TURN3_BACK_ON_GEMINI"));
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // 8. A1 Regression: Ordinary non-frozen Shadow write job delayed past compaction/end
  //    MUST NOT commit old gen-0 history into gen-1 Shadow!
  // =========================================================================

  it("8. A1: Guards ordinary non-frozen Shadow write jobs with expectedGeneration so lease-delayed gen-0 jobs never pollute gen-1 Shadow", async () => {
    const externalClient = new LiteMemClient({ baseUrl, timeoutMs: 5000 });
    const host = new DualModeHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      writeThrottleUserTurns: 1,
      writerLeaseWaitMs: 5000,
      idleFlushMs: 0,
    });
    adapter.mount();

    const heldLease = await externalClient.acquireWriterLease({
      owner: "external-blocker-a1",
      ttl_ms: 10_000,
      wait_ms: 1000,
    });

    try {
      const session = new DualModeSession("sess-a1-gen-guard");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gemini-4-neon", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };
      session.push(makeSystem("s0", "sys"));
      const u0 = makeHuman("u-a1-g0", "GEN0_DELAYED_ORDINARY_SECRET_TEXT");
      session.push(u0);
      await host.emitSerial("agent/created", { agent, source: "startup" });

      const observedCalls: DshGenerateOptions[] = [];
      host.llmHandler = async function* (options: DshGenerateOptions) {
        observedCalls.push(options);
        yield { type: "text-delta", index: 0, text: "Done." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      // Trigger an ORDINARY (non-frozen) turn/end write extraction in generation 0.
      // Because externalClient holds WriterLease, it blocks inside acquireWriterLease().
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 1,
        data: u0 as unknown as Record<string, unknown>,
      });
      host.emitSessionEvent(session, { type: "turn/end", seq: 2 });

      // Give the async runSingleFlight a moment to enter acquireWriterLease wait queue.
      await new Promise((r) => setTimeout(r, 30));

      // Now compaction succeeds while the ordinary gen-0 job is waiting for the lease!
      session.messages = [
        makeSystem("s0", "sys"),
        {
          id: "comp-a1",
          role: "user",
          content: [{ type: "text", text: "GEN1_COMPACTED_SUMMARY_A1" }],
          source: { kind: "compaction" },
        },
      ];
      host.emitSessionEvent(session, { type: "compaction/end", seq: 3 });

      const shadow = adapter.getShadowSession(session.id)!;
      assert.equal(shadow.getGeneration(), 1);
      assert.equal(shadow.getConversationSnapshot().length, 1);

      // Release external lease -> delayed ordinary gen-0 job now wakes up and executes!
      await externalClient.releaseWriterLease(heldLease.token);
      await adapter.flushSession(session.id);

      // Delayed gen-0 ordinary job MUST have executed in isolated one-shot mode, NEVER committing to gen-1 Shadow!
      assert.equal(observedCalls.length, 1);
      assert.ok(
        observedCalls[0]!.sessionId?.includes("-frozen-g0-"),
        `Expected isolated g0 sessionId, got ${observedCalls[0]!.sessionId}`,
      );
      assert.equal(shadow.getGeneration(), 1);
      assert.equal(shadow.getIngestedMessageIndex(), 0);
      assert.equal(
        shadow.getConversationSnapshot().length,
        1,
        "Delayed gen-0 ordinary job must NOT commit into gen-1 Shadow conversation",
      );
      assert.ok(
        !JSON.stringify(shadow.getConversationSnapshot()).includes("GEN0_DELAYED_ORDINARY_SECRET_TEXT"),
      );
    } finally {
      await externalClient.releaseWriterLease(heldLease.token).catch(() => undefined);
      await adapter.dispose();
    }
  });

  // =========================================================================
  // 9. A2 Regression: Unrecovered write error (malformed JSON / schema error) followed by
  //    clean stop MUST fail AND roll back Shadow conversation & ingestedMessageIndex!
  // =========================================================================

  it("9. A2: Rolls back Shadow conversation and ingestedMessageIndex when write extractor finishes stop with unrecovered write errors", async () => {
    const host = new DualModeHost();
    const adapter = new LiteMemDshAdapter(host.ctx, { baseUrl, idleFlushMs: 0 });
    adapter.mount();

    try {
      const session = new DualModeSession("sess-a2-write-error-rollback");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gemini-4-neon", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };
      session.push(makeSystem("s0", "sys"));
      session.push(makeHuman("u1", "Remember A2 rollback rule: always verify checksums."));
      await host.emitSerial("agent/created", { agent, source: "startup" });

      const shadow = adapter.getShadowSession(session.id)!;
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;

      // 9a. Malformed JSON arguments on memory_create followed by clean stop -> MUST fail & roll back Shadow!
      let malformedRound = 0;
      host.llmHandler = async function* () {
        malformedRound++;
        if (malformedRound === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "bad-json-1",
              name: "memory_create",
              arguments: "{not-valid-json",
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Done." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const badJsonRes = (await triggerTool.execute({}, { agent })) as { status: string };
      assert.equal(badJsonRes.status, "error");
      assert.equal(shadow.getConversationSnapshot().length, 1, "Shadow must roll back on invalid-JSON write error");
      assert.equal(shadow.getIngestedMessageIndex(), 0, "ingestedMessageIndex must stay 0 on unrecovered write error");

      // 9b. Schema-invalid memory_create (missing required content -> HTTP 400) followed by clean stop -> MUST fail & roll back Shadow!
      let schemaErrRound = 0;
      host.llmHandler = async function* () {
        schemaErrRound++;
        if (schemaErrRound === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "bad-schema-1",
              name: "memory_create",
              arguments: JSON.stringify({ kind: "preference", title: "Missing content field" }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Stopped despite error." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const badSchemaRes = (await triggerTool.execute({}, { agent })) as { status: string };
      assert.equal(badSchemaRes.status, "error");
      assert.equal(shadow.getConversationSnapshot().length, 1, "Shadow must roll back on schema-invalid write error");
      assert.equal(shadow.getIngestedMessageIndex(), 0);

      // 9c. Clean retry now re-ingests the full delta, creates memory, and commits Shadow cleanly!
      let retryRound = 0;
      let retryDeltaText = "";
      host.llmHandler = async function* (options: DshGenerateOptions) {
        retryRound++;
        if (retryRound === 1) {
          retryDeltaText = (options.messages.at(-1)!.content[0] as { text: string }).text;
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "good-create-1",
              name: "memory_create",
              arguments: JSON.stringify({
                kind: "preference",
                scope: "global",
                title: "A2 checksum rule",
                content: "Always verify checksums.",
                force: true,
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Saved checksum rule." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const retryRes = (await triggerTool.execute({}, { agent })) as {
        status: string;
        createdIds: string[];
      };
      assert.equal(retryRes.status, "completed");
      assert.equal(retryRes.createdIds.length, 1);
      assert.ok(retryDeltaText.includes("always verify checksums"), "Clean retry must re-ingest rolled-back delta");
      assert.equal(shadow.getIngestedMessageIndex(), session.messages.length);
      assert.ok(shadow.getConversationSnapshot().length > 1);
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // 10. A3 Regression: Explicit trigger_memory_update mid-batch + later pairing
  //     produces ZERO duplicate ingestion and 100% append-only Shadow SHA-256 invariance!
  // =========================================================================

  it("10. A3: Eliminates duplicate ingestion of pending tool batch across explicit trigger_memory_update and post-pairing turns", async () => {
    const host = new DualModeHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      writeThrottleUserTurns: 1,
      idleFlushMs: 0,
    });
    adapter.mount();

    try {
      const session = new DualModeSession("sess-a3-no-dup");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gemini-4-neon", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };

      // Build mid-batch history: c1 (trigger_memory_update) is still pending while sibling c2 completed
      session.push(makeSystem("s0", "sys"));
      session.push(makeHuman("u1", "Remember I prefer bun over npm."));
      session.push({
        id: "a1",
        role: "assistant",
        content: [
          { type: "reasoning", text: "UNIQUE_PENDING_THINK_A3" },
          { type: "text", text: "UNIQUE_PENDING_ASST_A3" },
          { type: "tool-call", id: "c1", name: "trigger_memory_update", arguments: "{}" },
          { type: "tool-call", id: "c2", name: "read_file", arguments: '{"path":"package.json"}' },
        ],
      });
      session.push(makeToolResult("tr2", "c2", "UNIQUE_SIBLING_RESULT_A3", false));
      await host.emitSerial("agent/created", { agent, source: "startup" });

      host.llmHandler = async function* () {
        yield { type: "text-delta", index: 0, text: "Processed explicit trigger." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      // Turn 1: explicit trigger_memory_update while c1 is still unpaired
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      await triggerTool.execute({}, { agent });

      const shadow = adapter.getShadowSession(session.id)!;
      const convAfterExplicit = shadow.getConversationSnapshot();
      const hashAfterExplicit = sha256Json(convAfterExplicit);
      assert.equal(shadow.getIngestedMessageIndex(), 4);

      // Now c1 finishes pairing and a follow-up user turn arrives
      session.push(makeToolResult("tr1", "c1", "UNIQUE_TRIGGER_RESULT_A3", false));
      const u2 = makeHuman("u2", "UNIQUE_NEXT_USER_A3");
      session.push(u2);
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 10,
        data: u2 as unknown as Record<string, unknown>,
      });
      host.emitSessionEvent(session, { type: "turn/end", seq: 11 });
      await adapter.flushSession(session.id);

      const convAfterPair = shadow.getConversationSnapshot();
      assert.equal(shadow.getIngestedMessageIndex(), 6);

      // Strict append-only prefix invariance across explicit mid-batch -> post-pairing turn!
      assert.equal(
        sha256Json(convAfterPair.slice(0, convAfterExplicit.length)),
        hashAfterExplicit,
        "Shadow prefix must stay strictly append-only across pending-batch -> paired turns",
      );

      // Count exact occurrences across the ENTIRE committed Shadow conversation — ZERO duplicates!
      const allShadowText = convAfterPair
        .map((m) => (m.content[0] as { text?: string })?.text ?? "")
        .join("\n---\n");
      const countOccurrences = (needle: string): number => allShadowText.split(needle).length - 1;

      assert.equal(countOccurrences("UNIQUE_PENDING_THINK_A3"), 1, "Pending reasoning must be ingested exactly once");
      assert.equal(countOccurrences("UNIQUE_PENDING_ASST_A3"), 1, "Pending assistant text must be ingested exactly once");
      assert.equal(countOccurrences("UNIQUE_SIBLING_RESULT_A3"), 1, "Sibling tool result must be ingested exactly once");
      assert.equal(countOccurrences("UNIQUE_TRIGGER_RESULT_A3"), 1, "Newly paired tool result must be ingested once");
      assert.equal(countOccurrences("UNIQUE_NEXT_USER_A3"), 1);
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // 11. A4 Regression: Strictly classify LiteMem blocks via source.kind & cap ONLY role==="tool"
  // =========================================================================

  it("11. A4: Preserves human prompts quoting <litemem-recall>/<litemem-bootstrap> verbatim and caps ONLY role==='tool' outputs at 32KB", () => {
    const overCap = DEFAULT_SHADOW_MAX_TOOL_RESULT_CHARS + 8000;
    const longHumanText =
      'Why did <litemem-recall source="recall"><litemem-memory id="fake">quoted</litemem-memory></litemem-recall> ' +
      "and <litemem-bootstrap>quoted</litemem-bootstrap> appear? " +
      "U".repeat(overCap) +
      "HUMAN_END_MARKER_A4";
    const longThinking = "R".repeat(overCap) + "THINK_END_MARKER_A4";
    const longAssistantText = "T".repeat(overCap) + "ASST_END_MARKER_A4";
    const longToolResult = "X".repeat(overCap) + "TOOL_END_MARKER_A4";

    const msgs: DshMessage[] = [
      makeHuman("h-quoted-1", longHumanText),
      {
        id: "h-quoted-nosource",
        role: "user",
        content: [{ type: "text", text: "Human without source field mentioning <litemem-recall> tag" }],
      },
      {
        id: "real-litemem-recall",
        role: "user",
        content: [
          {
            type: "text",
            text:
              '<litemem-recall source="recall">\n' +
              '<litemem-memory id="mem_real_a4" kind="fact" scope="global">\nTitle: Real\nBody\n</litemem-memory>\n' +
              "</litemem-recall>",
          },
        ],
        source: { kind: "litemem-memory", form: "recall" },
      },
      {
        id: "a-long",
        role: "assistant",
        content: [
          { type: "reasoning", text: longThinking },
          { type: "text", text: longAssistantText },
        ],
      },
      makeToolResult("tr-long", "tc-long", longToolResult, false),
    ];

    const delta = formatMainDeltaForShadow(msgs, 0);

    // Human messages quoting LiteMem XML tags MUST stay verbatim under [User] (never misclassified!)
    assert.match(delta, /\[Msg #1\] \[User\]\nWhy did <litemem-recall source="recall">/u);
    assert.match(delta, /\[Msg #2\] \[User\]\nHuman without source field mentioning <litemem-recall> tag/u);
    // Genuine source.kind === "litemem-memory" message IS concisely summarized
    assert.match(delta, /\[Msg #3\] \[LiteMem Recall Injected source=recall\] surfaced_memory_ids=\[mem_real_a4\]/u);
    // Human text, assistant thinking summary, and assistant text MUST NOT be truncated at 32KB!
    assert.ok(delta.includes("HUMAN_END_MARKER_A4"), "Human user message must NOT be capped at 32KB");
    assert.ok(delta.includes("THINK_END_MARKER_A4"), "Assistant thinking summary must NOT be capped at 32KB");
    assert.ok(delta.includes("ASST_END_MARKER_A4"), "Assistant text must NOT be capped at 32KB");
    // Tool result MUST still be capped at 32KB!
    assert.ok(!delta.includes("TOOL_END_MARKER_A4"), "Tool result exceeding 32KB MUST be truncated");
    assert.match(delta, /\.\.\.\[truncated 8018 chars\]/u);
  });

  // =========================================================================
  // 12. A5 Regression: Exact, unambiguous 1-based inclusive incremental window phrasing
  // =========================================================================

  it("12. A5: Formats unambiguous inclusive 1-based incremental window phrasing for single and multi-message windows", () => {
    // Single new message from start (0 -> 1)
    const singleFromZero = buildShadowExtractInstruction({
      scope: "global",
      reason: "explicit_tool",
      cursorFromMessageIndex: 0,
      totalMessages: 1,
    });
    assert.ok(
      singleFromZero.includes("inspect ONLY new Main message #1 (total messages: 1)."),
      `Unexpected phrasing: ${singleFromZero}`,
    );
    assert.ok(!singleFromZero.includes("after Main message"), "Must not emit ambiguous 'after #N'");

    // Single new message after prior cursor (5 -> 6)
    const singleAfterFive = buildShadowExtractInstruction({
      scope: "global",
      reason: "turn_end_throttle",
      cursorFromMessageIndex: 5,
      totalMessages: 6,
    });
    assert.ok(
      singleAfterFive.includes(
        "inspect ONLY new Main message #6 (total messages: 6; messages #1..#5 are background intent/consolidation context only).",
      ),
      `Unexpected phrasing: ${singleAfterFive}`,
    );

    // Multi-message window from start (0 -> 4)
    const multiFromZero = buildShadowExtractInstruction({
      scope: "global",
      reason: "turn_end_throttle",
      cursorFromMessageIndex: 0,
      totalMessages: 4,
    });
    assert.ok(
      multiFromZero.includes("inspect ONLY new Main messages #1..#4 (total messages: 4)."),
      `Unexpected phrasing: ${multiFromZero}`,
    );

    // Multi-message window after prior cursor (3 -> 7)
    const multiAfterThree = buildShadowExtractInstruction({
      scope: "global",
      reason: "idle_timer",
      cursorFromMessageIndex: 3,
      totalMessages: 7,
    });
    assert.ok(
      multiAfterThree.includes(
        "inspect ONLY new Main messages #4..#7 (total messages: 7; messages #1..#3 are background intent/consolidation context only).",
      ),
      `Unexpected phrasing: ${multiAfterThree}`,
    );

    // Zero new messages (6 -> 6)
    const emptyWindow = buildShadowExtractInstruction({
      scope: "global",
      reason: "explicit_tool",
      cursorFromMessageIndex: 6,
      totalMessages: 6,
    });
    assert.ok(
      emptyWindow.includes("no new Main messages beyond #6 (total messages: 6)."),
      `Unexpected phrasing: ${emptyWindow}`,
    );

    // Verify 1-based transcript labels align 1:1 with instruction window
    const singleDelta = formatMainDeltaForShadow([makeHuman("m1", "First message")], 0);
    assert.match(singleDelta, /\[Main Conversation Delta: message #1\]/u);
    assert.match(singleDelta, /\[Msg #1\] \[User\]\nFirst message/u);
  });

  // =========================================================================
  // 13. Same-gen stale shorter snapshot race: lease-delayed turn/end (2 msgs)
  //     overtaken by Turn 2 [WATCH] (4 msgs) -> isolated one-shot, ZERO live reset!
  // =========================================================================

  it("13. Isolates same-generation stale shorter snapshot without resetting live Shadow or breaking append-only SHA-256 prefix", async () => {
    const externalClient = new LiteMemClient({ baseUrl, timeoutMs: 5000 });
    const host = new DualModeHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      readWatcherStepInterval: 1,
      writeThrottleUserTurns: 1,
      writerLeaseWaitMs: 5000,
      idleFlushMs: 0,
    });
    adapter.mount();

    const heldLease = await externalClient.acquireWriterLease({
      owner: "external-blocker-t5",
      ttl_ms: 10_000,
      wait_ms: 1000,
    });

    try {
      const session = new DualModeSession("sess-t5-shorter-snap");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gemini-4-neon", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };

      // Turn 1: 2 messages in session
      session.push(makeSystem("s0", "sys"));
      const u1 = makeHuman("u1", "TURN1_MSG_2_OF_2: remember deploy uses strict TLS");
      session.push(u1);
      await host.emitSerial("agent/created", { agent, source: "startup" });

      // onTurnEnd() captures 2-message snapshot and blocks waiting for WriterLease!
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 1,
        data: u1 as unknown as Record<string, unknown>,
      });
      host.emitSessionEvent(session, { type: "turn/end", seq: 2 });
      await new Promise((r) => setTimeout(r, 30));

      // Meanwhile Turn 2 starts and grows session to 4 messages, running [WATCH] on live Shadow!
      host.emitSessionEvent(session, { type: "turn/start", seq: 3, data: { turn: 2 } });
      session.push({
        id: "a2",
        role: "assistant",
        content: [
          { type: "text", text: "TURN2_ASST_MSG_3_OF_4" },
          { type: "tool-call", id: "tc-t2", name: "memory_search", arguments: "{}" },
        ],
      });
      const tr2 = makeToolResult("tr2", "tc-t2", "TURN2_TOOL_MSG_4_OF_4", false);
      session.push(tr2);

      const observedCalls: DshGenerateOptions[] = [];
      let isolatedExtractRound = 0;
      host.llmHandler = async function* (options: DshGenerateOptions) {
        observedCalls.push(options);
        if (options.purpose === "litemem-shadow-read-watcher") {
          yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
          yield {
            type: "finish",
            reason: { kind: "stop" },
            replayState: { response: { reasoning_opaque: "WATCH_TURN2_SIG" } },
          };
          return;
        }
        if (options.sessionId?.includes("-isolated-g0-")) {
          isolatedExtractRound++;
          if (isolatedExtractRound === 1) {
            yield {
              type: "block-end",
              index: 0,
              block: {
                type: "tool-call",
                id: "t5-iso-create",
                name: "memory_create",
                arguments: JSON.stringify({
                  kind: "preference",
                  scope: "global",
                  title: "T5_ISOLATED_TLS_UNIQUE",
                  content: "Deploy always uses strict TLS.",
                  force: true,
                }),
              },
            };
            yield { type: "finish", reason: { kind: "tool-calls" } };
            return;
          }
          yield { type: "text-delta", index: 0, text: "Saved Turn 1 TLS rule." };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Turn 2 extract complete." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      host.emitSessionEvent(session, {
        type: "tool/call",
        seq: 4,
        data: { callId: "tc-t2", name: "memory_search" },
      });
      host.emitSessionEvent(session, {
        type: "tool/result",
        seq: 5,
        data: { message: tr2 },
      });

      // Wait for Turn 2 [WATCH] to commit to live Shadow (while Turn 1 [EXTRACT] is still waiting on WriterLease!)
      const shadow = adapter.getShadowSession(session.id)!;
      for (let i = 0; i < 50 && shadow.getIngestedMessageIndex() < 4; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(shadow.getIngestedMessageIndex(), 4, "Turn 2 [WATCH] must advance live Shadow to 4");
      const convAfterWatch = shadow.getConversationSnapshot();
      const hashAfterWatch = sha256Json(convAfterWatch);
      assert.equal(convAfterWatch.length, 3); // [system, watchDelta(4 msgs), watchStop]

      // Now release WriterLease -> delayed Turn 1 [EXTRACT] (2-message snapshot) runs!
      await externalClient.releaseWriterLease(heldLease.token);
      await adapter.flushSession(session.id);

      // Verify Turn 1 [EXTRACT] ran in isolated one-shot mode AND persisted its memory cleanly!
      const isolatedCall = observedCalls.find((c) => c.sessionId?.includes("-isolated-g0-"));
      assert.ok(isolatedCall, "Stale shorter 2-message snapshot must execute in isolated one-shot Shadow");
      const isoPrompt = (isolatedCall.messages[1]!.content[0] as { text: string }).text;
      assert.ok(isoPrompt.includes("TURN1_MSG_2_OF_2"));
      assert.ok(!isoPrompt.includes("TURN2_TOOL_MSG_4_OF_4"));
      const savedTls = await store.list({ query: "T5_ISOLATED_TLS_UNIQUE" });
      assert.equal(savedTls.items.length, 1);

      // CRITICAL: live Shadow MUST still be at ingestedMessageIndex === 4 with Turn 2 [WATCH] 100% intact!
      assert.equal(shadow.getIngestedMessageIndex(), 4);
      assert.equal(
        sha256Json(shadow.getConversationSnapshot()),
        hashAfterWatch,
        "Delayed shorter snapshot must NOT reset or mutate live Shadow conversation!",
      );

      // Subsequent Turn 2 [EXTRACT] (5 messages >= 4) must seamlessly append over Turn 2 [WATCH]
      // with 100% SHA-256 prefix invariance!
      const u2 = makeHuman("u2", "TURN2_FOLLOWUP_MSG_5");
      session.push(u2);
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 6,
        data: u2 as unknown as Record<string, unknown>,
      });
      host.emitSessionEvent(session, { type: "turn/end", seq: 7 });
      await adapter.flushSession(session.id);

      const finalLiveExtractCall = observedCalls
        .filter((c) => c.sessionId === `litemem-shadow-${session.id}` && c.purpose === "litemem-shadow-write-extractor")
        .at(-1);
      assert.ok(finalLiveExtractCall, "Expected live Turn 2 [EXTRACT] on persistent Shadow");
      assert.equal(
        sha256Json(finalLiveExtractCall.messages.slice(0, convAfterWatch.length)),
        hashAfterWatch,
        "Live Turn 2 [EXTRACT] must preserve 100% SHA-256 prefix over Turn 2 [WATCH]!",
      );
      assert.equal(shadow.getIngestedMessageIndex(), 5);
    } finally {
      await externalClient.releaseWriterLease(heldLease.token).catch(() => undefined);
      await adapter.dispose();
    }
  });

  // =========================================================================
  // 14. Verbatim human prompt & assistant indentation preservation
  // =========================================================================

  it("14. Preserves leading whitespace and indentation verbatim in human prompts and assistant text/thinking summaries", () => {
    const indentedPrompt = "    indented code\n  second line\n\t\ttabbed line";
    const indentedThinking = "    step 1: check indent\n      substep 1a";
    const indentedAssistant = "  function foo() {\n    return 42;\n  }";

    const delta = formatMainDeltaForShadow(
      [
        makeHuman("h-indent", indentedPrompt),
        {
          id: "a-indent",
          role: "assistant",
          content: [
            { type: "reasoning", text: indentedThinking },
            { type: "text", text: indentedAssistant },
          ],
        },
      ],
      0,
    );

    assert.ok(
      delta.includes(`[Msg #1] [User]\n${indentedPrompt}`),
      `Human leading indentation must be preserved verbatim; got:\n${delta}`,
    );
    assert.ok(
      delta.includes(`[Thinking Summary]\n${indentedThinking}`),
      `Thinking summary leading indentation must be preserved verbatim; got:\n${delta}`,
    );
    assert.ok(
      delta.includes(`[Msg #2] [Assistant]\n[Thinking Summary]\n${indentedThinking}\n${indentedAssistant}`),
      `Assistant visible text leading indentation must be preserved verbatim; got:\n${delta}`,
    );
  });

  // =========================================================================
  // 15. Fork & Parallel Shadow write prompts capture cross-session milestones,
  //     architectural decisions, and verified experimental conclusions
  // =========================================================================

  it("15. Aligns Fork and Parallel Shadow write prompts to capture cross-session architectural decisions, experimental conclusions, and milestones while excluding noise", () => {
    const forkPrompt = buildWriteExtractorPrompt({
      scope: "repo:github.com/org/litemem",
      reason: "explicit_tool",
      cursorFromMessageIndex: 0,
      totalMessages: 4,
      maxRounds: 5,
    });

    for (const [label, prompt] of [
      ["Fork buildWriteExtractorPrompt", forkPrompt],
      ["Parallel Shadow SHADOW_SYSTEM_PROMPT", SHADOW_SYSTEM_PROMPT],
    ] as const) {
      // Explicitly includes durable architectural decisions, verified experimental conclusions with metrics/paths, and milestones
      assert.match(
        prompt,
        /architectural decisions/i,
        `${label} must explicitly include architectural decisions`,
      );
      assert.match(
        prompt,
        /verified experimental conclusions/i,
        `${label} must explicitly include verified experimental conclusions`,
      );
      assert.match(
        prompt,
        /key metrics/i,
        `${label} must require capturing key metrics for experimental conclusions`,
      );
      assert.match(
        prompt,
        /artifact\/report paths/i,
        `${label} must require capturing artifact/report paths`,
      );
      assert.match(
        prompt,
        /completed development milestones/i,
        `${label} must explicitly include completed development milestones`,
      );

      // Still excludes routine code structure, ephemeral step-by-step progress, and secrets
      assert.match(
        prompt,
        /routine code structure/i,
        `${label} must still exclude routine code structure`,
      );
      assert.match(
        prompt,
        /ephemeral step-by-step progress/i,
        `${label} must still exclude ephemeral step-by-step progress`,
      );
      assert.match(
        prompt,
        /secrets, API keys, tokens, or passwords/i,
        `${label} must still exclude secrets`,
      );

      // Balanced P0 extraction tightening:
      // - Excludes trivial/routine patch changelogs & unverified fixes whose tests did NOT pass
      // - Explicitly allows substantial / high-impact single-PR or bugfix work
      // - Highlights standalone reusable repository build/test/toolchain workflows & environment quirks
      assert.match(
        prompt,
        /trivial\/routine patch changelogs/i,
        `${label} must exclude trivial/routine patch changelogs`,
      );
      assert.match(
        prompt,
        /substantial \/ high-impact single-PR or bugfix work/i,
        `${label} must explicitly allow substantial/high-impact single-PR or bugfix work`,
      );
      assert.match(
        prompt,
        /unverified fixes/i,
        `${label} must exclude unverified fixes`,
      );
      assert.match(
        prompt,
        /tests\/verifications did NOT pass/i,
        `${label} must exclude changes whose tests/verifications did not pass`,
      );
      assert.match(
        prompt,
        /standalone reusable repository build\/test\/toolchain workflows & environment quirks/i,
        `${label} must highlight standalone reusable repo build/test/toolchain workflows`,
      );
      assert.match(
        prompt,
        /known pre-existing failing tests/i,
        `${label} must mention known pre-existing failing tests under experience workflows`,
      );

      // Explicit pinned policy in BOTH Fork and Parallel Shadow prompts
      assert.match(
        prompt,
        /`pinned`: default `false`/i,
        `${label} must specify pinned defaults to false`,
      );
      assert.match(
        prompt,
        /Set `pinned: true` ONLY for unconditional strong user preferences or explicit must-follow requirements\/redlines/i,
        `${label} must restrict pinned: true to unconditional strong user preferences or explicit must-follow requirements/redlines`,
      );
      assert.match(
        prompt,
        /keep scenario-specific `global` rules/i,
        `${label} must keep scenario-specific global preferences unpinned for on-demand recall`,
      );

      // Canonical global skill-assets path convention + /tmp prohibition in BOTH Fork & Shadow prompts
      assert.match(
        prompt,
        /~\/\.local\/share\/litemem\/skill-assets\/<skill-slug>\//u,
        `${label} must document canonical ~/.local/share/litemem/skill-assets/<skill-slug>/ convention`,
      );
      assert.match(
        prompt,
        /never(?: ephemeral)? `\/tmp`/i,
        `${label} must prohibit persisting ephemeral /tmp script paths in skills`,
      );
    }

    // Tool schemas (both unified 5-tool and shadow 4-tool) also document pinned & skill-assets policies
    for (const [label, schemas] of [
      ["UNIFIED_FIVE_TOOL_SCHEMAS", UNIFIED_FIVE_TOOL_SCHEMAS],
      ["SHADOW_FOUR_TOOL_SCHEMAS", SHADOW_FOUR_TOOL_SCHEMAS],
    ] as const) {
      for (const toolName of ["memory_create", "memory_update"] as const) {
        const schema = schemas.find((s) => s.name === toolName);
        assert.ok(schema, `${label} missing ${toolName}`);
        const props = schema.parameters["properties"] as Record<string, { description?: string }>;
        const pinnedProp = props["pinned"];
        assert.match(
          pinnedProp?.description ?? "",
          /Default false/i,
          `${label}.${toolName}.pinned must state default false`,
        );
        assert.match(
          pinnedProp?.description ?? "",
          /Set true ONLY for unconditional strong user preferences or explicit must-follow requirements\/redlines/i,
          `${label}.${toolName}.pinned must restrict true to unconditional strong preferences or explicit requirements`,
        );
        assert.match(
          pinnedProp?.description ?? "",
          /scenario-specific global preferences false/i,
          `${label}.${toolName}.pinned must note scenario-specific global preferences stay false`,
        );
        const contentProp = props["content"];
        assert.match(
          contentProp?.description ?? "",
          /~\/\.local\/share\/litemem\/skill-assets\/<skill-slug>\//u,
          `${label}.${toolName}.content must document ~/.local/share/litemem/skill-assets/<skill-slug>/`,
        );
        assert.match(
          contentProp?.description ?? "",
          /never \/tmp/i,
          `${label}.${toolName}.content must prohibit /tmp paths`,
        );
      }
    }

    const triggerTool = UNIFIED_FIVE_TOOL_SCHEMAS.find((s) => s.name === "trigger_memory_update");
    assert.ok(triggerTool, "UNIFIED_FIVE_TOOL_SCHEMAS missing trigger_memory_update");
    assert.match(
      triggerTool.description,
      /~\/\.local\/share\/litemem\/skill-assets\/<skill-slug>\//u,
      "trigger_memory_update must document ~/.local/share/litemem/skill-assets/<skill-slug>/",
    );
    assert.match(
      triggerTool.description,
      /never rely on \/tmp/i,
      "trigger_memory_update must prohibit /tmp paths",
    );

    // Parallel Shadow compaction summarizer stays aligned with the exact same balanced criteria
    assert.match(
      SHADOW_COMPACTION_SYSTEM_PROMPT,
      /standalone reusable repository build\/test\/toolchain workflows & environment quirks/i,
    );
    assert.match(SHADOW_COMPACTION_SYSTEM_PROMPT, /trivial\/routine patch changelogs/i);
    assert.match(SHADOW_COMPACTION_SYSTEM_PROMPT, /substantial high-impact single-PR\/bugfix/i);
    assert.match(SHADOW_COMPACTION_SYSTEM_PROMPT, /unverified fixes whose tests\/verifications did NOT pass/i);
  });

  // =========================================================================
  // 16. Adapter-side shadowReasoningEffort capability guard & UNSUPPORTED_REASONING_EFFORT
  //     reactive fallback (without replaying writes!)
  // =========================================================================

  it("16. Guards Shadow reasoningEffort via resolveModelInfo and retries once without reasoningEffort on UNSUPPORTED_REASONING_EFFORT without replaying writes", async () => {
    // 16a. Pure capability helper + resolveSidecarRoute(..., modelInfo)
    assert.equal(resolveSupportedReasoningEffort("medium", undefined), "medium");
    assert.equal(resolveSupportedReasoningEffort("medium", null), "medium");
    assert.equal(
      resolveSupportedReasoningEffort("medium", {
        provider: "github-copilot-live",
        id: "gemini-4-hydrogen",
        reasoning: { efforts: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
      }),
      "medium",
    );
    assert.equal(
      resolveSupportedReasoningEffort("medium", {
        provider: "github-copilot-live",
        id: "gemini-4-hydrogen",
        reasoning: { efforts: [{ id: "low" }, { id: "high" }] },
      }),
      undefined,
    );
    assert.equal(
      resolveSupportedReasoningEffort("medium", {
        provider: "github-copilot-live",
        id: "gemini-4-hydrogen",
        reasoning: { efforts: [] },
      }),
      undefined,
    );
    assert.equal(
      resolveSupportedReasoningEffort("medium", {
        provider: "github-copilot-live",
        id: "gemini-4-hydrogen",
        reasoningEfforts: { low: "low", medium: "medium", high: "high" },
      }),
      "medium",
    );
    assert.equal(
      resolveSupportedReasoningEffort("medium", {
        provider: "github-copilot-live",
        id: "gemini-4-hydrogen",
        reasoningEfforts: {},
      }),
      undefined,
    );
    // MemoryBench v2 Attempt 1 exact case: resolveModelInfo returns model without reasoning/reasoningEfforts
    assert.equal(
      resolveSupportedReasoningEffort("medium", {
        provider: "github-copilot-live",
        id: "gemini-4-hydrogen",
        context: { contextWindow: 1_000_000 },
      }),
      undefined,
    );
    assert.equal(
      resolveSupportedReasoningEffort("medium", {
        provider: "github-copilot-live",
        id: "gemini-4-hydrogen",
        reasoning: true,
      }),
      undefined,
    );
    assert.equal(
      resolveSupportedReasoningEffort("medium", {
        provider: "github-copilot-live",
        id: "gemini-4-hydrogen",
        reasoning: false,
      }),
      undefined,
    );

    assert.deepEqual(
      resolveSidecarRoute(
        DEFAULT_LITEMEM_DSH_CONFIG,
        { provider: "github-copilot-live", model: "gemini-4-neon", reasoningEffort: "high" },
        { provider: "github-copilot-live", id: "gemini-4-hydrogen", context: { contextWindow: 1_000_000 } },
      ),
      {
        mode: "parallel_shadow",
        provider: "github-copilot-live",
        model: "gemini-4-hydrogen",
      },
    );

    assert.equal(isUnsupportedReasoningEffortError("UNSUPPORTED_REASONING_EFFORT", ""), true);
    assert.equal(
      isUnsupportedReasoningEffortError(
        undefined,
        'provider "github-copilot-live" model "gemini-4-hydrogen" does not support reasoning effort "medium"',
      ),
      true,
    );
    assert.equal(isUnsupportedReasoningEffortError("RATE_LIMIT", "429 too many requests"), false);

    // 16b. Proactive omission via resolveModelInfo (absent reasoning -> 0 failed LLM calls, writes succeed!)
    const proactiveObserved: DshGenerateOptions[] = [];
    let proactiveWrites = 0;
    const proactiveLlm: DshLlmLike = {
      async resolveModelInfo(provider, model) {
        return {
          provider,
          id: model,
          context: { contextWindow: 1_000_000 },
          defaultMaxTokens: 64_000,
          // reasoning intentionally absent (exact MemoryBench v2 Attempt 1 condition)
        };
      },
      async *stream(opts) {
        proactiveObserved.push(opts);
        if (opts.reasoningEffort !== undefined) {
          yield {
            type: "finish",
            reason: {
              kind: "error",
              failure: {
                code: "UNSUPPORTED_REASONING_EFFORT",
                message: `provider "${opts.provider}" model "${opts.model}" does not support reasoning effort "${opts.reasoningEffort}"`,
              },
            },
          };
          return;
        }
        if (proactiveObserved.length === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "pro-c1",
              name: "memory_create",
              arguments: JSON.stringify({
                kind: "fact",
                title: "Proactive effort guard milestone",
                content: "Saved cleanly without UNSUPPORTED_REASONING_EFFORT.",
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Saved." };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const proactiveShadow = new ParallelShadowSession("sess-effort-proactive");
    const route = {
      mode: "parallel_shadow" as const,
      provider: "github-copilot-live",
      model: "gemini-4-hydrogen",
      reasoningEffort: "medium",
    };
    const proactiveRes = await proactiveShadow.runExtractTurn({
      llm: proactiveLlm,
      route,
      mainMessages: [makeHuman("u1", "Remember milestone X.")],
      instruction: "[EXTRACT]\nSave durable memories.",
      maxRounds: 3,
      timeoutMs: 5_000,
      executeTool: async (name) => {
        if (name === "memory_create") proactiveWrites++;
        return { ok: true, output: { status: "created", memory: { id: "m_pro_1" } } };
      },
    });
    assert.equal(proactiveRes.completed, true);
    assert.equal(proactiveRes.committed, true);
    assert.equal(proactiveWrites, 1);
    assert.equal(proactiveObserved.length, 2, "Should succeed on first attempt with zero failed effort round-trips");
    assert.equal(proactiveObserved[0]!.reasoningEffort, undefined);
    assert.equal(proactiveObserved[1]!.reasoningEffort, undefined);

    // 16c. Reactive fallback when resolveModelInfo is absent (or misreports support) and stream fails with UNSUPPORTED_REASONING_EFFORT:
    //      retries ONCE without reasoningEffort, succeeds, commits, and omits reasoningEffort immediately on Turn 2!
    const reactiveObserved: DshGenerateOptions[] = [];
    let reactiveWrites = 0;
    const reactiveLlm: DshLlmLike = {
      async *stream(opts) {
        reactiveObserved.push(opts);
        if (opts.reasoningEffort !== undefined) {
          // Simulate DSH LlmError thrown on UNSUPPORTED_REASONING_EFFORT
          const err = new Error(
            `provider "${opts.provider}" model "${opts.model}" does not support reasoning effort "${opts.reasoningEffort}"`,
          ) as Error & { code?: string };
          err.code = "UNSUPPORTED_REASONING_EFFORT";
          throw err;
        }
        if (reactiveObserved.length === 2) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "rea-c1",
              name: "memory_create",
              arguments: JSON.stringify({
                kind: "fact",
                title: "Reactive effort fallback milestone",
                content: "Persisted after omitting unsupported reasoningEffort.",
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Saved cleanly." };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const reactiveShadow = new ParallelShadowSession("sess-effort-reactive");
    const reactiveRes1 = await reactiveShadow.runExtractTurn({
      llm: reactiveLlm,
      route,
      mainMessages: [makeHuman("u1", "Remember milestone Y.")],
      instruction: "[EXTRACT]\nSave durable memories.",
      maxRounds: 3,
      timeoutMs: 5_000,
      executeTool: async (name) => {
        if (name === "memory_create") reactiveWrites++;
        return { ok: true, output: { status: "created", memory: { id: "m_rea_1" } } };
      },
    });
    assert.equal(reactiveRes1.completed, true);
    assert.equal(reactiveRes1.committed, true);
    assert.equal(reactiveWrites, 1);
    assert.equal(reactiveObserved[0]!.reasoningEffort, "medium");
    assert.equal(reactiveObserved[1]!.reasoningEffort, undefined);
    assert.equal(reactiveObserved[2]!.reasoningEffort, undefined);

    // Turn 2 on the same Shadow session MUST remember the rejection and omit reasoningEffort from Call 1!
    const callsBeforeTurn2 = reactiveObserved.length;
    const reactiveRes2 = await reactiveShadow.runWatchTurn({
      llm: reactiveLlm,
      route,
      mainMessages: [makeHuman("u1", "Remember milestone Y."), makeHuman("u2", "Follow-up turn.")],
      instruction: "[WATCH]\nCheck memories.",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: { results: [] } }),
    });
    assert.equal(reactiveRes2.completed, true);
    assert.equal(reactiveObserved.length, callsBeforeTurn2 + 1, "Turn 2 must not waste a failing call with rejected effort");
    assert.equal(reactiveObserved[callsBeforeTurn2]!.reasoningEffort, undefined);

    // 16d. Strict NO WRITE REPLAY guard: if Round 1 already executed a write tool and Round 2 fails with
    //      UNSUPPORTED_REASONING_EFFORT, Shadow MUST refuse to retry so committed writes are NEVER replayed!
    const noReplayObserved: DshGenerateOptions[] = [];
    let noReplayWriteCount = 0;
    const noReplayLlm: DshLlmLike = {
      async *stream(opts) {
        noReplayObserved.push(opts);
        if (noReplayObserved.length === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "nr-c1",
              name: "memory_update",
              arguments: JSON.stringify({ id: "mem_existing_1", content: "Updated once." }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield {
          type: "finish",
          reason: {
            kind: "error",
            failure: {
              code: "UNSUPPORTED_REASONING_EFFORT",
              message: 'provider "custom" model "synth" does not support reasoning effort "medium"',
            },
          },
        };
      },
    };

    const noReplayShadow = new ParallelShadowSession("sess-effort-no-replay");
    const noReplayRes = await noReplayShadow.runExtractTurn({
      llm: noReplayLlm,
      route: {
        mode: "parallel_shadow",
        provider: "custom",
        model: "synth",
        reasoningEffort: "medium",
      },
      mainMessages: [makeHuman("u1", "Update existing memory.")],
      instruction: "[EXTRACT]\nUpdate memory.",
      maxRounds: 3,
      timeoutMs: 5_000,
      executeTool: async (name) => {
        if (name === "memory_update") noReplayWriteCount++;
        return { ok: true, output: { status: "updated", memory: { id: "mem_existing_1" }, superseded_ids: [] } };
      },
    });
    assert.equal(noReplayRes.completed, false);
    assert.equal(noReplayRes.committed, false);
    assert.equal(noReplayWriteCount, 1, "Write tool MUST NOT be replayed after UNSUPPORTED_REASONING_EFFORT");
    assert.equal(noReplayObserved.length, 2, "Must stop immediately without retrying Round 1");

    // 16e. Isolated stale-snapshot extract turn also falls back cleanly on UNSUPPORTED_REASONING_EFFORT
    const isoObserved: DshGenerateOptions[] = [];
    const isoLlm: DshLlmLike = {
      async *stream(opts) {
        isoObserved.push(opts);
        if (opts.reasoningEffort !== undefined) {
          yield {
            type: "finish",
            reason: {
              kind: "error",
              failure: {
                code: "UNSUPPORTED_REASONING_EFFORT",
                message: "unsupported reasoning effort",
              },
            },
          };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Isolated done." };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const isoShadow = new ParallelShadowSession("sess-effort-isolated");
    isoShadow.onCompactionEnd(); // advance generation to 1 so expectedGeneration=0 runs isolated
    const isoRes = await isoShadow.runExtractTurn({
      llm: isoLlm,
      route,
      mainMessages: [makeHuman("u-old", "Frozen pre-compaction message.")],
      expectedGeneration: 0,
      instruction: "[EXTRACT]\nExtract frozen snapshot.",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(isoRes.isolated, true);
    assert.equal(isoRes.completed, true);
    assert.equal(isoObserved.length, 2);
    assert.equal(isoObserved[0]!.reasoningEffort, "medium");
    assert.equal(isoObserved[1]!.reasoningEffort, undefined);

    // 16f. Tier-2 compaction summarizer also retries once without reasoningEffort on UNSUPPORTED_REASONING_EFFORT
    const compObserved: DshGenerateOptions[] = [];
    const compLlm: DshLlmLike = {
      async *stream(opts) {
        compObserved.push(opts);
        if (opts.reasoningEffort !== undefined) {
          yield {
            type: "finish",
            reason: {
              kind: "error",
              failure: {
                code: "UNSUPPORTED_REASONING_EFFORT",
                message: "unsupported reasoning effort",
              },
            },
          };
          return;
        }
        if (opts.purpose === SHADOW_COMPACTION_PURPOSE) {
          yield { type: "text-delta", index: 0, text: "Compact rolling summary." };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const compShadow = new ParallelShadowSession("sess-effort-compaction", {
      maxContextTokens: 2_500,
    });
    const bigMsgs = Array.from({ length: 12 }, (_, i) =>
      makeHuman(`m${i}`, `Message ${i}: ${"payload ".repeat(140)}`),
    );
    const compRes = await compShadow.runWatchTurn({
      llm: compLlm,
      route,
      mainMessages: bigMsgs,
      instruction: "[WATCH]\nCheck big history.",
      maxRounds: 2,
      timeoutMs: 5_000,
      executeTool: async () => ({ ok: true, output: {} }),
    });
    assert.equal(compRes.completed, true);
    const summaryCalls = compObserved.filter((c) => c.purpose === SHADOW_COMPACTION_PURPOSE);
    assert.equal(summaryCalls.length, 2, "Compaction summarizer should retry once without reasoningEffort");
    assert.equal(summaryCalls[0]!.reasoningEffort, "medium");
    assert.equal(summaryCalls[1]!.reasoningEffort, undefined);
    const watchCalls = compObserved.filter((c) => c.purpose === "litemem-shadow-read-watcher");
    assert.equal(watchCalls.length, 1, "Main watch call immediately reuses learned effort omission");
    assert.equal(watchCalls[0]!.reasoningEffort, undefined);
  });

  // =========================================================================
  // 17. Zero-LLM Pre-Check for Read Watcher (/v1/watch-candidates)
  // =========================================================================

  it("17. Skips Read Watcher LLM & /v1/search calls on empty DB, fully-surfaced DB, and cross-repo preference only; unblocks on cross-repo experience/fact, new memory, and legacy 404 fallback", async () => {
    const preCheckDir = mkdtempSync(join(tmpdir(), "litemem-watch-precheck-"));
    const preStore = new MemoryStore({
      config: resolveConfig({
        dbPath: join(preCheckDir, "litemem.db"),
        host: "127.0.0.1",
        port: 0,
        embedding: { enabled: false },
      }),
    });
    const preServer = await startHttpServer(preStore, { host: "127.0.0.1", port: 0 });
    const preUrl = preServer.url;

    // Count actual HTTP /v1/search requests sent by LiteMemClient
    let searchHttpCalls = 0;
    let simulatePreCheckFailure = false;
    const instrumentedClient = new LiteMemClient({
      baseUrl: preUrl,
      fetchImpl: async (input, init) => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.endsWith("/v1/search")) {
          searchHttpCalls++;
        }
        if (simulatePreCheckFailure && urlStr.endsWith("/v1/watch-candidates")) {
          return new Response(JSON.stringify({ error: "NOT_FOUND", message: "Legacy server" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        return globalThis.fetch(input, init);
      },
    });

    const runScenarioForModel = async (
      label: string,
      model: string,
      sessionPrefix: string,
    ): Promise<void> => {
      const host = new DualModeHost(async function* () {
        yield {
          type: "block-end",
          index: 0,
          block: {
            type: "tool-call",
            id: "ws-1",
            name: "memory_search",
            arguments: JSON.stringify({ query: "pitfall" }),
          },
        };
        yield { type: "finish", reason: { kind: "tool-calls" } };
      });
      const adapter = new LiteMemDshAdapter(
        host.ctx,
        {
          baseUrl: preUrl,
          readWatcherStepInterval: 1,
          readWatcherMaxRounds: 2,
          idleFlushMs: 0,
        },
        instrumentedClient,
      );
      adapter.mount();

      const triggerWatcherStep = async (session: DualModeSession, stepSeq: number): Promise<void> => {
        const callId = `c-${session.id}-${stepSeq}`;
        const aMsg: DshMessage = {
          id: `a-${stepSeq}`,
          role: "assistant",
          content: [{ type: "tool-call", id: callId, name: "bash", arguments: "{}" }],
          source: { kind: "model" },
        };
        const trMsg = makeToolResult(`tr-${stepSeq}`, callId, "ok");
        session.push(aMsg);
        host.emitSessionEvent(session, {
          type: "assistant/message",
          seq: stepSeq * 10,
          data: { turn: 1, step: stepSeq, message: aMsg },
        });
        host.emitSessionEvent(session, {
          type: "tool/call",
          seq: stepSeq * 10 + 1,
          data: { turn: 1, step: stepSeq, callId, name: "bash" },
        });
        session.push(trMsg);
        host.emitSessionEvent(session, {
          type: "tool/result",
          seq: stepSeq * 10 + 2,
          data: { turn: 1, step: stepSeq, message: trMsg },
        });
        await adapter.flushSession(session.id);
      };

      try {
        // Use a persistent non-tmp path so resolveRepoScope(repoDir) resolves to `repo:<canonical-path>`
        // (independent of `git remote` and outside OS `tmpdir()`).
        const repoDir = "/litemem-watch-precheck-workspace/watch-target";
        const expectedTargetScope = `repo:${repoDir}`;
        const foreignRepoScope = "repo:/litemem-watch-precheck-workspace/other-repo";

        const session = new DualModeSession(`${sessionPrefix}-s1`, repoDir);
        const agent = makeAgent(host, session, {
          provider: "github-copilot-live",
          model,
          reasoningEffort: "high",
        });
        session.headerSnapshot = {
          config: { provider: "github-copilot-live", model, reasoningEffort: "high" },
          tools: [...host.registeredTools.values()].map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        };
        session.push(makeSystem("sys", "System prompt"));
        session.push(makeHuman("u1", "Run build command"));
        await host.emitSerial("agent/created", { agent, source: "startup" });
        assert.equal(
          adapter.getSessionState(session.id)?.scope,
          expectedTargetScope,
        );
        host.emitSessionEvent(session, { type: "turn/start", seq: 1, data: { turn: 1 } });

        // (a) Empty DB -> 0 Watcher LLM calls, 0 /v1/search calls
        host.llmCalls.length = 0;
        searchHttpCalls = 0;
        await triggerWatcherStep(session, 1);
        assert.equal(host.llmCalls.length, 0, `${label}: empty DB must trigger 0 Watcher LLM calls`);
        assert.equal(searchHttpCalls, 0, `${label}: empty DB must trigger 0 /v1/search calls`);

        // (c-1) Cross-repo preference alone does NOT trigger Watcher
        const foreignPref = await preStore.create({
          kind: "preference",
          scope: foreignRepoScope,
          title: "Other repo private style",
          content: "Only for other-repo.",
          force: true,
        });
        await triggerWatcherStep(session, 2);
        assert.equal(
          host.llmCalls.length,
          0,
          `${label}: cross-repo preference alone must NOT falsely trigger Watcher`,
        );
        assert.equal(searchHttpCalls, 0);

        // (c-2) Cross-repo experience DOES unblock Watcher immediately!
        let llmTurnCounter = 0;
        host.llmHandler = async function* () {
          llmTurnCounter++;
          if (llmTurnCounter % 2 === 1) {
            yield {
              type: "block-end",
              index: 0,
              block: {
                type: "tool-call",
                id: `ws-${llmTurnCounter}`,
                name: "memory_search",
                arguments: JSON.stringify({ query: "toolchain" }),
              },
            };
            yield { type: "finish", reason: { kind: "tool-calls" } };
            return;
          }
          yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
          yield { type: "finish", reason: { kind: "stop" } };
        };

        const foreignExp = await preStore.create({
          kind: "experience",
          scope: foreignRepoScope,
          title: "Cross-repo toolchain quirk",
          content: "Reusable toolchain pitfall.",
          force: true,
        });
        await triggerWatcherStep(session, 3);
        assert.ok(
          host.llmCalls.length >= 1,
          `${label}: cross-repo experience must unblock Read Watcher`,
        );
        assert.ok(searchHttpCalls >= 1);

        // (b) Once all reachable memories are already in already_surfaced -> 0 Watcher LLM calls!
        session.push({
          id: "surfaced-1",
          role: "user",
          content: [
            {
              type: "text",
              text: `<litemem-recall source="recall">\n<litemem-memory id="${foreignExp.memory!.id}" kind="experience">Title: Cross-repo toolchain quirk</litemem-memory>\n</litemem-recall>`,
            },
          ],
          source: { kind: "litemem-memory", form: "recall" },
        });
        const callsBeforeFullySurfaced = host.llmCalls.length;
        const searchesBeforeFullySurfaced = searchHttpCalls;
        await triggerWatcherStep(session, 4);
        assert.equal(
          host.llmCalls.length,
          callsBeforeFullySurfaced,
          `${label}: all reachable memories already surfaced -> 0 Watcher LLM calls`,
        );
        assert.equal(searchHttpCalls, searchesBeforeFullySurfaced);

        // (d) Adding 1 new unsurfaced memory unblocks Watcher immediately!
        const newLocalMem = await preStore.create({
          kind: "fact",
          scope: expectedTargetScope,
          title: "New unsurfaced local fact",
          content: "Unblocks Read Watcher immediately.",
          force: true,
        });
        await triggerWatcherStep(session, 5);
        assert.ok(
          host.llmCalls.length > callsBeforeFullySurfaced,
          `${label}: adding 1 new unsurfaced memory must unblock Watcher immediately`,
        );

        // (e) Legacy server / transient HTTP error on /v1/watch-candidates falls back gracefully without throwing
        session.push({
          id: "surfaced-2",
          role: "user",
          content: [
            {
              type: "text",
              text: `<litemem-recall source="recall">\n<litemem-memory id="${newLocalMem.memory!.id}" kind="fact">Title: New unsurfaced local fact</litemem-memory>\n</litemem-recall>`,
            },
          ],
          source: { kind: "litemem-memory", form: "recall" },
        });
        const callsBeforeFallback = host.llmCalls.length;
        simulatePreCheckFailure = true;
        await triggerWatcherStep(session, 6);
        simulatePreCheckFailure = false;
        assert.ok(
          host.llmCalls.length > callsBeforeFallback,
          `${label}: HTTP 404 on /v1/watch-candidates must fall back gracefully so Watch still runs`,
        );

        // Clean DB between model sub-runs
        await preStore.delete({ id: foreignPref.memory!.id });
        await preStore.delete({ id: foreignExp.memory!.id });
        await preStore.delete({ id: newLocalMem.memory!.id });
      } finally {
        simulatePreCheckFailure = false;
        await adapter.dispose();
      }
    };

    try {
      await runScenarioForModel("Fork (gpt-6.3-astra)", "gpt-6.3-astra", "fork-precheck");
      await runScenarioForModel("Parallel Shadow (gemini-4-neon)", "gemini-4-neon", "shadow-precheck");
    } finally {
      await preServer.close();
      preStore.close();
      rmSync(preCheckDir, { recursive: true, force: true });
    }
  });

  it("propagates overridden skillAssetsDir dynamically into Parallel Shadow system prompt and runtime tool schemas", async () => {
    const customDir = "/opt/custom-assets";
    const expectedPlaceholder = "/opt/custom-assets/<skill-slug>/";

    // Direct builders honor override without leaking default path
    const customShadowPrompt = buildShadowSystemPrompt(customDir);
    assert.ok(customShadowPrompt.includes(expectedPlaceholder));
    assert.ok(!customShadowPrompt.includes("~/.local/share/litemem/skill-assets"));
    const customShadowTools = buildShadowToolSchemas(customDir);
    for (const toolName of ["memory_create", "memory_update"] as const) {
      const desc = (
        customShadowTools.find((t) => t.name === toolName)!.parameters["properties"] as Record<
          string,
          { description?: string }
        >
      )["content"]?.description ?? "";
      assert.ok(desc.includes(expectedPlaceholder));
      assert.ok(!desc.includes("~/.local/share/litemem/skill-assets"));
    }

    // Live Parallel Shadow runtime call via LiteMemDshAdapter with LITEMEM_SKILL_ASSETS_DIR override
    const cfg = resolveAdapterConfig(
      { baseUrl, sidecarMode: "parallel_shadow", idleFlushMs: 0 },
      { LITEMEM_SKILL_ASSETS_DIR: customDir },
    );
    assert.equal(cfg.skillAssetsDir, customDir);

    const shadowExtractCalls: DshGenerateOptions[] = [];
    const host = new DualModeHost(async function* (options) {
      if (options.purpose === "litemem-shadow-write-extractor") {
        shadowExtractCalls.push(options);
      }
      yield { type: "text-delta", index: 0, text: "Done." };
      yield { type: "finish", reason: { kind: "stop" } };
    });

    const adapter = new LiteMemDshAdapter(host.ctx, cfg);
    adapter.mount();

    try {
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      assert.ok(triggerTool.description.includes(expectedPlaceholder));
      assert.ok(!triggerTool.description.includes("~/.local/share/litemem/skill-assets"));

      const session = new DualModeSession("sess-custom-assets-shadow");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
      });
      session.push(makeHuman("u1", "Remember this cross-repo global skill"));
      session.push({
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "Saved script and updating memory." }],
      });
      host.emitSessionEvent(session, { type: "turn/start", data: { turn: 1 } });
      host.emitSessionEvent(session, {
        type: "user/message",
        data: { message: session.deriveMessages()[0] },
      });

      // Capture Main snapshot
      for await (const _chunk of host.llm.stream({
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
        sessionId: session.id,
        messages: session.deriveMessages(),
        tools: [...host.registeredTools.values()].map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      })) {
        // drain
      }

      await triggerTool.execute({}, { agent });
      assert.equal(shadowExtractCalls.length, 1);
      const call = shadowExtractCalls[0]!;
      const sysText =
        call.messages[0]?.content
          .map((b) => (b.type === "text" && typeof b["text"] === "string" ? b["text"] : ""))
          .join("\n") ?? "";
      assert.ok(sysText.includes(expectedPlaceholder));
      assert.ok(!sysText.includes("~/.local/share/litemem/skill-assets"));
      for (const toolName of ["memory_create", "memory_update"] as const) {
        const schema = call.tools?.find((t) => t.name === toolName);
        const contentDesc = (
          schema?.parameters["properties"] as Record<string, { description?: string }> | undefined
        )?.["content"]?.description ?? "";
        assert.ok(contentDesc.includes(expectedPlaceholder));
        assert.ok(!contentDesc.includes("~/.local/share/litemem/skill-assets"));
      }
    } finally {
      await adapter.dispose();
    }
  });
});
