import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { resolveConfig } from "../../../src/config.ts";
import { startHttpServer, type StartedServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import { WriterLeaseManager } from "../../../src/writer-lease.ts";
import {
  createAdapterToolResultMessage,
  extractCompletePairedPrefix,
  extractToolResultCallId,
  LiteMemClient,
  LiteMemClientError,
  LiteMemDshAdapter,
  type DshAgentLike,
  type DshContextLike,
  type DshEpochHeader,
  type DshGenerateOptions,
  type DshLlmLike,
  type DshMessage,
  type DshSessionEvent,
  type DshSessionLike,
  type DshStreamChunk,
  type DshToolDefinition,
  type DshToolSchema,
  type WriteExtractionSummary,
} from "../index.ts";

class RegressionHost {
  readonly registeredTools = new Map<string, DshToolDefinition>();
  readonly listeners = new Map<string, Array<(...args: any[]) => any>>();
  readonly services = new Map<string, unknown>();
  readonly llmCalls: DshGenerateOptions[] = [];
  llmHandler: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>;

  constructor(llmHandler?: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>) {
    this.llmHandler =
      llmHandler ??
      (async function* () {
        yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
        yield { type: "finish", reason: { kind: "stop" } };
      });
  }

  readonly llm: DshLlmLike = {
    stream: (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> => {
      const terminal = (): AsyncIterable<DshStreamChunk> => {
        this.llmCalls.push(options);
        return this.llmHandler(options);
      };
      const entries = this.listeners.get("llm/stream") ?? [];
      let chain: () => AsyncIterable<DshStreamChunk> = terminal;
      for (let i = entries.length - 1; i >= 0; i--) {
        const fn = entries[i]!;
        const next = chain;
        chain = () => fn(options, next) as AsyncIterable<DshStreamChunk>;
      }
      return chain();
    },
  };

  readonly ctx: DshContextLike = {
    llm: this.llm,
    get: (name: string) => this.services.get(name),
    tools: {
      register: (tool: DshToolDefinition) => {
        this.registeredTools.set(tool.name, tool);
        return () => this.registeredTools.delete(tool.name);
      },
      getAll: () => [...this.registeredTools.values()],
    },
    logger: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
    on: (event: string, fn: (...args: any[]) => any, opts?: { prepend?: boolean }) => {
      const list = this.listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(fn);
      else list.push(fn);
      this.listeners.set(event, list);
      return () => {
        const cur = this.listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(fn);
        if (idx !== -1) cur.splice(idx, 1);
      };
    },
  };

  registerHostTools(schemas: DshToolSchema[]): void {
    for (const s of schemas) {
      this.registeredTools.set(s.name, {
        ...s,
        output: {
          schema: { type: "object" },
          render: (_a, v) => [{ type: "text", text: JSON.stringify(v) }],
        },
        execute: async () => ({ ok: true }),
      });
    }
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
}

class RegressionSession implements DshSessionLike {
  readonly id: string;
  readonly header: { cwd?: string; origin?: string } = {};
  seq = 0;
  messages: DshMessage[] = [];
  headerSnapshot: DshEpochHeader | undefined;

  constructor(id: string) {
    this.id = id;
  }

  deriveMessages(): readonly DshMessage[] {
    return [...this.messages];
  }

  requestHeader(): DshEpochHeader | undefined {
    return this.headerSnapshot;
  }

  push(msg: DshMessage): void {
    this.messages.push(msg);
    this.seq++;
  }
}

function makeAgent(
  host: RegressionHost,
  session: RegressionSession,
  opts: { provider: string; model: string; reasoningEffort?: string; status?: "idle" | "running" },
): DshAgentLike & { injected: DshMessage[] } {
  const injected: DshMessage[] = [];
  return {
    id: session.id,
    status: opts.status ?? "running",
    options: { ...opts },
    session,
    model: { current: () => ({ ...opts }) },
    ctx: host.ctx,
    injected,
    inject(m: DshMessage) {
      injected.push(m);
      session.push(m);
    },
  };
}

function makeUser(id: string, text: string): DshMessage {
  return { id, role: "user", content: [{ type: "text", text }], source: { kind: "user" } };
}

function makeSystem(id: string, text: string): DshMessage {
  return { id, role: "system", content: [{ type: "text", text }], source: { kind: "system-prompt" } };
}

function makeAssistantToolCalls(
  id: string,
  calls: Array<{ id: string; name: string; args?: Record<string, unknown> }>,
  text?: string,
): DshMessage {
  return {
    id,
    role: "assistant",
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...calls.map((c) => ({
        type: "tool-call" as const,
        id: c.id,
        name: c.name,
        arguments: JSON.stringify(c.args ?? {}),
      })),
    ],
    source: { kind: "model", provider: "github-copilot-live", model: "gpt-6.3-astra" },
  };
}

function makeToolResult(id: string, callId: string, text: string, isError = false): DshMessage {
  return {
    id,
    role: "tool",
    callId,
    isError,
    content: [{ type: "text", text }],
    source: { kind: "tool", callId },
  };
}

function assertNoUnpairedToolCalls(messages: readonly DshMessage[]): void {
  const { prefix, truncatedMessages } = extractCompletePairedPrefix(messages);
  assert.equal(
    truncatedMessages.length,
    0,
    `Expected zero unpaired tool calls/results in Fork messages, but ${truncatedMessages.length} tail messages were unpaired`,
  );
  assert.equal(prefix.length, messages.length);
}

describe("DSH Adapter Audit Blocking Regressions (D1-D4 & C2)", () => {
  let tmpDir: string;
  let store: MemoryStore;
  let server: StartedServer;
  let baseUrl: string;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "litemem-dsh-audit-reg-"));
    const cfg = resolveConfig({
      dbPath: join(tmpDir, "audit.db"),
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
  // D1: Complete Paired Prefix, Parallel Tool Batching, Explicit trigger_memory_update
  // =========================================================================

  it("D1a: Read Watcher defers during parallel tool batch until all tool_results arrive and supports single tool call", async () => {
    const host = new RegressionHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      readWatcherStepInterval: 1,
      idleFlushMs: 0,
    });
    adapter.mount();

    let seededForD1aId: string | undefined;
    try {
      // Seed 1 unsurfaced active memory so Read Watcher's zero-LLM pre-check allows Watch to launch
      const seededForD1a = await store.create({
        kind: "experience",
        scope: "global",
        title: "D1a parallel batch watcher seed",
        content: "Seed memory so Read Watcher pre-check sees unsurfaced_count >= 1.",
        force: true,
      });
      seededForD1aId = seededForD1a.memory?.id;
      const session = new RegressionSession("sess-d1-batch");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };

      session.push(makeSystem("sys-1", "System prompt"));
      session.push(makeUser("u-1", "Run single then parallel tools"));
      await host.emitSerial("agent/created", { agent, source: "startup" });
      host.emitSessionEvent(session, { type: "turn/start", seq: 1, data: { turn: 1 } });

      // --- Part 1: Single tool call ---
      const aSingle = makeAssistantToolCalls("a-single", [{ id: "single-1", name: "read_file" }]);
      session.push(aSingle);
      host.emitSessionEvent(session, {
        type: "assistant/message",
        seq: 2,
        data: { turn: 1, step: 1, message: aSingle },
      });
      host.emitSessionEvent(session, {
        type: "tool/call",
        seq: 3,
        data: { turn: 1, step: 1, callId: "single-1", name: "read_file", arguments: "{}" },
      });
      const trSingle = makeToolResult("tr-s1", "single-1", "file content ok");
      session.push(trSingle);
      host.emitSessionEvent(session, {
        type: "tool/result",
        seq: 4,
        data: { turn: 1, step: 1, message: trSingle },
      });
      await adapter.flushSession(session.id);

      assert.equal(host.llmCalls.length, 1, "Single tool call should fire Read Watcher once complete");
      const singleForkMsgs = host.llmCalls[0]!.messages;
      assertNoUnpairedToolCalls(singleForkMsgs.slice(0, -1));
      assert.ok(
        singleForkMsgs.some((m) => m.role === "tool" && m.callId === "single-1"),
        "Single tool result must be present in Fork prefix",
      );

      // --- Part 2: Parallel tool batch of 3 calls (first fails while 2 are pending!) ---
      const aParallel = makeAssistantToolCalls("a-par", [
        { id: "par-1", name: "bash" },
        { id: "par-2", name: "read_file" },
        { id: "par-3", name: "grep_search" },
      ]);
      session.push(aParallel);
      host.emitSessionEvent(session, {
        type: "assistant/message",
        seq: 5,
        data: { turn: 1, step: 2, message: aParallel },
      });
      for (const [id, name] of [
        ["par-1", "bash"],
        ["par-2", "read_file"],
        ["par-3", "grep_search"],
      ] as const) {
        host.emitSessionEvent(session, {
          type: "tool/call",
          seq: 6,
          data: { turn: 1, step: 2, callId: id, name, arguments: "{}" },
        });
      }

      // First result FAILS while par-2 and par-3 have NOT arrived yet!
      const trPar1 = makeToolResult("tr-p1", "par-1", "ENOENT: missing fixture", true);
      session.push(trPar1);
      host.emitSessionEvent(session, {
        type: "tool/result",
        seq: 7,
        data: {
          turn: 1,
          step: 2,
          message: trPar1,
          error: { name: "Error", code: "ENOENT", reason: "ENOENT: missing fixture" },
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(
        host.llmCalls.length,
        1,
        "Read Watcher MUST defer while parallel siblings par-2/par-3 are still pending",
      );

      // Second result arrives; par-3 still pending
      const trPar2 = makeToolResult("tr-p2", "par-2", "ok 2");
      session.push(trPar2);
      host.emitSessionEvent(session, {
        type: "tool/result",
        seq: 8,
        data: { turn: 1, step: 2, message: trPar2 },
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(host.llmCalls.length, 1, "Read Watcher MUST still wait for par-3");

      // Third result completes the batch -> NOW Read Watcher fires with all 3 paired tool_results!
      const trPar3 = makeToolResult("tr-p3", "par-3", "ok 3");
      session.push(trPar3);
      host.emitSessionEvent(session, {
        type: "tool/result",
        seq: 9,
        data: { turn: 1, step: 2, message: trPar3 },
      });
      await adapter.flushSession(session.id);

      assert.equal(host.llmCalls.length, 2, "Read Watcher must fire once full parallel batch completes");
      const batchForkMsgs = host.llmCalls[1]!.messages;
      assertNoUnpairedToolCalls(batchForkMsgs.slice(0, -1));
      const toolIdsInPrefix = batchForkMsgs
        .filter((m) => m.role === "tool")
        .map((m) => m.callId);
      assert.deepEqual(toolIdsInPrefix, ["single-1", "par-1", "par-2", "par-3"]);
      const watcherPrompt = (batchForkMsgs.at(-1)!.content[0] as { text: string }).text;
      assert.match(watcherPrompt, /ENOENT: missing fixture/u, "Deferred failure context must be preserved");
    } finally {
      await adapter.dispose();
      if (seededForD1aId) {
        await store.delete({ id: seededForD1aId }).catch(() => {});
      }
    }
  });

  it("D1b: Explicit trigger_memory_update truncates to longest complete paired prefix (single & parallel), never fakes tool_result, preserves cursor for unprocessed tail", async () => {
    const host = new RegressionHost(async function* () {
      yield { type: "text-delta", index: 0, text: "Checked." };
      yield { type: "finish", reason: { kind: "stop" } };
    });
    const adapter = new LiteMemDshAdapter(host.ctx, { baseUrl, idleFlushMs: 0 });
    adapter.mount();

    try {
      const session = new RegressionSession("sess-d1-explicit");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };

      const sys = makeSystem("sys", "System prompt");
      const u1 = makeUser("u1", "Remember WAL busy_timeout=5000");
      session.push(sys);
      session.push(u1);

      // Case 1: Single in-flight tool_call (`trigger_memory_update` has NO tool_result yet!)
      const aTriggerOnly = makeAssistantToolCalls(
        "a-trig-1",
        [{ id: "call-trig-1", name: "trigger_memory_update", args: {} }],
        "Saving WAL preference now.",
      );
      session.push(aTriggerOnly);

      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      const res1 = (await triggerTool.execute(
        {},
        { agent },
      )) as WriteExtractionSummary;
      assert.equal(res1.status, "completed");

      const fork1 = host.llmCalls[0]!;
      const prefix1 = fork1.messages.slice(0, -1);
      assertNoUnpairedToolCalls(prefix1);
      assert.equal(prefix1.length, 2, "Single-call prefix must cut before unpaired assistant(trigger_memory_update)");
      assert.equal(
        prefix1.some((m) => m.role === "tool"),
        false,
        "Must NEVER fabricate a fake tool_result",
      );
      const tailPrompt1 = (fork1.messages.at(-1)!.content[0] as { text: string }).text;
      assert.match(tailPrompt1, /Saving WAL preference now/u);

      // Cursor must NOT skip past the truncated in-flight assistant message!
      const stateAfter1 = adapter.getSessionState(session.id)!;
      assert.equal(stateAfter1.writeExtractor.cursorMessageIndex, 2);
      assert.equal(stateAfter1.writeExtractor.dirtySinceCursor, true);
      // Session history must remain completely unmutated!
      assert.equal(session.messages.length, 3);

      // Complete Case 1's tool_result, then test Case 2: parallel tool batch `[read_file, trigger_memory_update, bash]`
      session.push(makeToolResult("tr-trig-1", "call-trig-1", JSON.stringify(res1)));
      const aParTrig = makeAssistantToolCalls(
        "a-trig-par",
        [
          { id: "sib-read", name: "read_file", args: { path: "DESIGN.md" } },
          { id: "call-trig-2", name: "trigger_memory_update", args: {} },
          { id: "sib-bash", name: "bash", args: { command: "pwd" } },
        ],
        "Running parallel checks and saving note.",
      );
      session.push(aParTrig);
      // Only sibling `sib-read` completed so far; `call-trig-2` and `sib-bash` still pending!
      session.push(makeToolResult("tr-sib-read", "sib-read", "DESIGN.md says 4 SQLite tables"));

      const res2 = (await triggerTool.execute(
        {},
        { agent },
      )) as WriteExtractionSummary;
      assert.equal(res2.status, "completed");

      const fork2 = host.llmCalls[1]!;
      const prefix2 = fork2.messages.slice(0, -1);
      assertNoUnpairedToolCalls(prefix2);
      // The complete prefix excludes incomplete aParTrig + tr-sib-read.
      // No intervening step/start in this host: mark the safe boundary in the private copy.
      assert.equal(prefix2.length, 5);
      assert.equal(prefix2[2]?.role, "user");
      assert.equal(prefix2[2]?.source?.stage, "checkpoint");
      const fallbackShortId = prefix2[2]!.id!.slice(0, 8);
      assert.equal(prefix2[2]?.source?.summary, `Checkpoint ${fallbackShortId}`);
      assert.equal(
        (prefix2[2]!.content[0] as { text: string }).text,
        `<litemem-checkpoint id="${fallbackShortId}" />`,
      );
      assert.deepEqual([...prefix2.slice(0, 2), ...prefix2.slice(3)], session.messages.slice(0, 4));
      const tailPrompt2 = (fork2.messages.at(-1)!.content[0] as { text: string }).text;
      assert.ok(
        tailPrompt2.includes(`<litemem-checkpoint id="${fallbackShortId}" />`),
        "Private fork prompt must reference the 8-char fallback checkpoint id",
      );
      assert.match(tailPrompt2, /Running parallel checks and saving note/u);
      assert.match(tailPrompt2, /DESIGN\.md says 4 SQLite tables/u, "Completed sibling output passed in tail prompt");
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex, 4);
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.dirtySinceCursor, true);
    } finally {
      await adapter.dispose();
    }
  });

  it("D1c: Private-fork fallback checkpoint prepends into a shallow tool-message copy when cursor lands inside a paired tool batch", async () => {
    const host = new RegressionHost(async function* () {
      yield { type: "text-delta", index: 0, text: "No durable updates." };
      yield { type: "finish", reason: { kind: "stop" } };
    });
    host.registerHostTools([
      { name: "read_file", description: "read", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "bash", parameters: { type: "object", properties: {} } },
    ]);

    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      sidecarMode: "fork",
      idleFlushMs: 0,
      enableBootstrap: false,
      enableFastRecall: false,
      enableReadWatcher: false,
    });
    adapter.mount();
    try {
      const session = new RegressionSession("sess-d1c-tool-fallback");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };

      const sys = makeSystem("sys", "System prompt");
      const u1 = makeUser("u1", "Run two tools in parallel.");
      const aPar = makeAssistantToolCalls("a-par", [
        { id: "c1", name: "read_file", args: {} },
        { id: "c2", name: "bash", args: {} },
      ]);
      const tr1 = makeToolResult("tr1", "c1", "file-A content");
      session.push(sys);
      session.push(u1);
      session.push(aPar);
      session.push(tr1);

      // Resume mid-batch so cursorMessageIndex=4 lands right before the second tool_result (tr2),
      // with no main-session checkpoint at index 3.
      await host.emitSerial("agent/created", { agent, source: "resume" });

      const tr2 = makeToolResult("tr2", "c2", "bash-B output");
      Object.freeze(tr2.content);
      Object.freeze(tr2);
      const u2 = makeUser("u2", "Persist the bash-B finding.");
      session.push(tr2);
      session.push(u2);

      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      const res = (await triggerTool.execute({}, { agent })) as WriteExtractionSummary;
      assert.equal(res.status, "completed");

      const fork = host.llmCalls[0]!;
      const prefix = fork.messages.slice(0, -1);
      assertNoUnpairedToolCalls(prefix);
      assert.equal(
        prefix.length,
        session.messages.length,
        "Must merge checkpoint into tool copy instead of inserting a user message mid-batch",
      );

      const copiedTool = prefix[4]!;
      assert.notEqual(copiedTool, tr2, "Must not mutate the live session tool message");
      assert.equal(copiedTool.role, "tool");
      assert.equal(copiedTool.callId, "c2");
      assert.equal(copiedTool.content.length, 2);
      const markerText = (copiedTool.content[0] as { text?: string }).text ?? "";
      const match = markerText.match(/^<litemem-checkpoint id="([0-9a-f]{8})" \/>$/);
      assert.ok(match?.[1], `Expected 8-char checkpoint tag, got: ${markerText}`);
      assert.deepEqual(copiedTool.content[1], tr2.content[0]);

      // Live session tool message remains completely untouched
      assert.equal(session.messages[4], tr2);
      assert.equal(tr2.content.length, 1);
      assert.equal((tr2.content[0] as { text: string }).text, "bash-B output");

      // Private fork prompt must reference the exact same 8-char fallback checkpoint ID
      const promptText = (fork.messages.at(-1)!.content[0] as { text: string }).text;
      assert.ok(
        promptText.includes(`<litemem-checkpoint id="${match[1]}" />`),
        "Fork prompt must match the 8-char checkpoint prepended into the tool copy",
      );
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // D2: Positive Main AgentLoop Request Snapshot Identification
  // =========================================================================

  it("D2: Only positive Main AgentLoop requests update Fork snapshot; same-session compaction summarizer & side requests cannot overwrite it", async () => {
    const loopRequests = new WeakSet<DshGenerateOptions>();
    const host = new RegressionHost(async function* () {
      yield { type: "text-delta", index: 0, text: "ok" };
      yield { type: "finish", reason: { kind: "stop" } };
    });
    host.registerHostTools([
      { name: "bash", description: "bash", parameters: { type: "object", properties: {} } },
    ]);

    // Test both WeakSet positive marker AND standalone structural guard
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      idleFlushMs: 0,
      isAgentLoopRequest: (req) => loopRequests.has(req),
    });
    adapter.mount();

    try {
      const session = new RegressionSession("sess-d2-guard");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.push(makeSystem("sys-d2", "Main system prompt"));
      session.push(makeUser("u-d2", "Test snapshot isolation"));
      await host.emitSerial("agent/created", { agent, source: "startup" });

      const fullTools: DshToolSchema[] = host.ctx.tools!.getAll!().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));

      // 1. Legitimate Main AgentLoop request (marked in WeakSet)
      const mainReq: DshGenerateOptions = {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        messages: [...session.deriveMessages()],
        tools: fullTools,
        sessionId: session.id,
      };
      loopRequests.add(mainReq);
      for await (const _ of host.llm.stream(mainReq)) {
        // consume
      }

      // 2. Auxiliary compaction summarizer with SAME sessionId, different model/effort/tools (NOT marked!)
      const compactionSummarizerReq: DshGenerateOptions = {
        provider: "github-copilot-live",
        model: "gemini-4-carbon",
        reasoningEffort: "low",
        messages: [makeUser("sum-1", "Summarize this conversation")],
        tools: [],
        sessionId: session.id,
        purpose: "compaction",
      };
      for await (const _ of host.llm.stream(compactionSummarizerReq)) {
        // consume
      }

      // 3. Another unmarked same-session auxiliary call (even without purpose and with tools!)
      const titleGenReq: DshGenerateOptions = {
        provider: "other-provider",
        model: "cheap-title-model",
        reasoningEffort: "low",
        messages: [makeUser("title-1", "Generate title")],
        tools: fullTools,
        sessionId: session.id,
      };
      for await (const _ of host.llm.stream(titleGenReq)) {
        // consume
      }

      // Trigger Fork Write Extractor -> MUST still use Main AgentLoop snapshot!
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      await triggerTool.execute({}, { agent });

      const forkCall = host.llmCalls.find((c) => c.purpose === "litemem-fork-write-extractor")!;
      assert.equal(forkCall.provider, "github-copilot-live");
      assert.equal(forkCall.model, "gpt-6.3-astra");
      assert.equal(forkCall.reasoningEffort, "high");
      assert.equal(forkCall.tools?.length, fullTools.length);
      assert.equal(forkCall.sessionId, session.id);
    } finally {
      await adapter.dispose();
    }

    // Also verify standalone structural fallback (no injected isAgentLoopRequest)
    const host2 = new RegressionHost(async function* () {
      yield { type: "text-delta", index: 0, text: "ok" };
      yield { type: "finish", reason: { kind: "stop" } };
    });
    const adapter2 = new LiteMemDshAdapter(host2.ctx, {
      baseUrl,
      sidecarMode: "fork", // verify Fork snapshot fallback directly on gemini-4-neon
      idleFlushMs: 0,
    });
    adapter2.mount();
    try {
      const session2 = new RegressionSession("sess-d2-struct");
      const agent2 = makeAgent(host2, session2, {
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
      });
      session2.push(makeSystem("s", "sys"));
      session2.push(makeUser("u", "hi"));
      await host2.emitSerial("agent/created", { agent: agent2, source: "startup" });

      const fullTools2: DshToolSchema[] = host2.ctx.tools!.getAll!().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      // Valid main request
      for await (const _ of host2.llm.stream({
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
        messages: [...session2.deriveMessages()],
        tools: fullTools2,
        sessionId: session2.id,
      })) {
        // consume
      }
      // Compaction summarizer (no tools / with system / with purpose) -> MUST be rejected!
      for await (const _ of host2.llm.stream({
        provider: "github-copilot-live",
        model: "gemini-4-carbon",
        reasoningEffort: "low",
        system: "Summarize",
        messages: [makeUser("sm", "summarize")],
        tools: [],
        sessionId: session2.id,
      })) {
        // consume
      }
      const triggerTool2 = host2.registeredTools.get("trigger_memory_update")!;
      await triggerTool2.execute({}, { agent: agent2 });
      const forkCall2 = host2.llmCalls.find((c) => c.purpose === "litemem-fork-write-extractor")!;
      assert.equal(forkCall2.model, "gemini-4-neon");
      assert.equal(forkCall2.reasoningEffort, "high");
      assert.equal(forkCall2.tools?.length, 7);
    } finally {
      await adapter2.dispose();
    }
  });

  // =========================================================================
  // D3a: Full exec.signal Propagation, Queued Cancel Isolation & Listener Cleanup
  // =========================================================================

  it("D3a: Pre-aborted signal never invokes LLM; cancelling queued explicit request writes nothing and does not disrupt background extraction; cleans up listeners", async () => {
    const host = new RegressionHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      writeThrottleUserTurns: 1,
      idleFlushMs: 0,
    });
    adapter.mount();

    try {
      const session = new RegressionSession("sess-d3a");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };
      session.push(makeUser("u-d3a", "Background fact to extract"));
      await host.emitSerial("agent/created", { agent, source: "startup" });

      const triggerTool = host.registeredTools.get("trigger_memory_update")!;

      // 1. Pre-aborted exec.signal -> MUST NOT invoke LLM or write DB!
      const alreadyAborted = new AbortController();
      alreadyAborted.abort(new Error("caller already cancelled"));
      const preAbortRes = (await triggerTool.execute(
        {},
        { agent, signal: alreadyAborted.signal },
      )) as WriteExtractionSummary;
      assert.equal(preAbortRes.status, "error");
      assert.equal(preAbortRes.error, "aborted");
      assert.equal(host.llmCalls.length, 0, "Pre-aborted signal must never invoke LLM");

      // 2. Background extraction in flight + queued explicit request cancelled before starting
      let bgStarted!: () => void;
      const bgStartedP = new Promise<void>((r) => {
        bgStarted = r;
      });
      let releaseBg!: () => void;
      const bgGate = new Promise<void>((r) => {
        releaseBg = r;
      });
      let bgSaved = false;
      let cancelledExplicitLlmCalled = false;

      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        const allText = options.messages
          .map((m) => (m.content[0] as { text?: string })?.text ?? "")
          .join("\n");
        if (allText.includes("Trigger reason: turn_end_throttle")) {
          if (!bgSaved) {
            bgSaved = true;
            bgStarted();
            await bgGate;
            assert.equal(options.signal?.aborted ?? false, false, "Background extraction must NOT be aborted by explicit caller");
            yield {
              type: "block-end",
              index: 0,
              block: {
                type: "tool-call",
                id: "bg-c1",
                name: "memory_create",
                arguments: JSON.stringify({
                  kind: "fact",
                  scope: "global",
                  title: "Independent background extraction survived explicit cancel",
                  content: "Background turn_end extraction completed normally despite queued explicit abort.",
                  force: true,
                }),
              },
            };
            yield { type: "finish", reason: { kind: "tool-calls" } };
            return;
          }
          yield { type: "text-delta", index: 0, text: "bg done" };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        // Any explicit call reaching here would be a bug for the cancelled queued request!
        cancelledExplicitLlmCalled = true;
        yield {
          type: "block-end",
          index: 0,
          block: {
            type: "tool-call",
            id: "bad-exp",
            name: "memory_create",
            arguments: JSON.stringify({
              kind: "fact",
              scope: "global",
              title: "NEVER_PERSIST_TOKEN_D3A_XYZ",
              content: "BUG_SHOULD_NOT_WRITE",
              force: true,
            }),
          },
        };
        yield { type: "finish", reason: { kind: "tool-calls" } };
      };

      // Trigger background turn_end_throttle extraction
      host.emitSessionEvent(session, { type: "turn/start", seq: 1, data: { turn: 1 } });
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 2,
        data: makeUser("u-bg-1", "Background turn") as unknown as Record<string, unknown>,
      });
      host.emitSessionEvent(session, { type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "stop" } } });
      await bgStartedP;

      // Queue explicit request with a listener-tracked AbortSignal, then abort it while queued!
      const queuedCtrl = new AbortController();
      let addedListeners = 0;
      let removedListeners = 0;
      const origAdd = queuedCtrl.signal.addEventListener.bind(queuedCtrl.signal);
      const origRemove = queuedCtrl.signal.removeEventListener.bind(queuedCtrl.signal);
      queuedCtrl.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
        addedListeners++;
        return origAdd(...args);
      }) as AbortSignal["addEventListener"];
      queuedCtrl.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
        removedListeners++;
        return origRemove(...args);
      }) as AbortSignal["removeEventListener"];

      const queuedExplicitP = triggerTool.execute(
        {},
        { agent, signal: queuedCtrl.signal },
      ) as Promise<WriteExtractionSummary>;

      queuedCtrl.abort(new Error("user pressed cancel"));
      const queuedRes = await queuedExplicitP;
      assert.equal(queuedRes.status, "error");
      assert.equal(queuedRes.error, "aborted");

      // Release independent background extraction and verify it persisted cleanly while cancelled explicit did NOT!
      releaseBg();
      await adapter.flushSession(session.id);

      assert.equal(cancelledExplicitLlmCalled, false, "Cancelled queued explicit request must NEVER launch LLM");
      const bgPersisted = await store.search({ query: "Independent background extraction survived" });
      assert.ok(
        bgPersisted.results.some((r) => r.memory.title === "Independent background extraction survived explicit cancel"),
        "Independent background extraction must succeed",
      );
      const badPersisted = await store.search({ query: "NEVER_PERSIST_TOKEN_D3A_XYZ" });
      assert.equal(badPersisted.results.length, 0, "Cancelled queued explicit request must NOT write to DB");
      assert.equal(
        addedListeners,
        removedListeners,
        `Abort listeners must be cleaned up (added=${addedListeners}, removed=${removedListeners})`,
      );

      // 3. In-flight explicit request aborted mid-LLM propagates abort signal and cleans up listener
      const inFlightCtrl = new AbortController();
      let inflightAdded = 0;
      let inflightRemoved = 0;
      const origAdd2 = inFlightCtrl.signal.addEventListener.bind(inFlightCtrl.signal);
      const origRemove2 = inFlightCtrl.signal.removeEventListener.bind(inFlightCtrl.signal);
      inFlightCtrl.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
        inflightAdded++;
        return origAdd2(...args);
      }) as AbortSignal["addEventListener"];
      inFlightCtrl.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
        inflightRemoved++;
        return origRemove2(...args);
      }) as AbortSignal["removeEventListener"];

      let sawLlmSignalAbort = false;
      let llmRunning!: () => void;
      const llmRunningP = new Promise<void>((r) => {
        llmRunning = r;
      });
      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        llmRunning();
        await new Promise<void>((resolve) => {
          const onAb = () => {
            sawLlmSignalAbort = true;
            resolve();
          };
          if (options.signal?.aborted) onAb();
          else options.signal?.addEventListener("abort", onAb, { once: true });
        });
        yield { type: "finish", reason: { kind: "aborted" } };
      };

      const pInFlight = triggerTool.execute(
        {},
        { agent, signal: inFlightCtrl.signal },
      ) as Promise<WriteExtractionSummary>;
      await llmRunningP;
      const abortStart = Date.now();
      inFlightCtrl.abort(new Error("stop now"));
      const inflightRes = await pInFlight;
      await adapter.flushSession(session.id);
      const abortElapsedMs = Date.now() - abortStart;

      // Restore fast handler before adapter.dispose() triggers SessionEnd flush.
      host.llmHandler = async function* () {
        yield { type: "text-delta", index: 0, text: "cleanup ok" };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      assert.equal(inflightRes.status, "error");
      assert.equal(inflightRes.error, "aborted");
      assert.equal(sawLlmSignalAbort, true, "In-flight Fork LLM stream must receive abort signal");
      assert.ok(abortElapsedMs < 500, `Expected immediate abort (<500ms), took ${abortElapsedMs}ms`);
      assert.equal(
        inflightAdded,
        inflightRemoved,
        `In-flight abort listeners must be cleaned up (added=${inflightAdded}, removed=${inflightRemoved})`,
      );
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // D3b: Strict Terminal Verification, Partial Tool Call Rejection & Write Failure Accounting
  // =========================================================================

  it("D3b: Rejects max-tokens, missing finish, maxRounds exhaustion, and unrecovered write errors while preserving committed IDs and retryable cursor", async () => {
    const host = new RegressionHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      writeExtractorMaxRounds: 2,
      idleFlushMs: 0,
    });
    adapter.mount();

    try {
      const session = new RegressionSession("sess-d3b");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };
      session.push(makeUser("u-d3b", "Persist these critical facts"));
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;

      // Case 1: max-tokens with a partial tool call -> MUST NOT execute tool, MUST fail, cursor stays 0!
      host.llmHandler = async function* (): AsyncIterable<DshStreamChunk> {
        yield {
          type: "block-end",
          index: 0,
          block: {
            type: "tool-call",
            id: "mt-1",
            name: "memory_create",
            arguments: JSON.stringify({
              kind: "fact",
              scope: "global",
              title: "TRUNCATED_MAX_TOKENS_UNIQUE_D3B",
              content: "Should never be persisted",
              force: true,
            }),
          },
        };
        yield { type: "finish", reason: { kind: "max-tokens" } };
      };
      const mtRes = (await triggerTool.execute({}, { agent })) as WriteExtractionSummary;
      assert.equal(mtRes.status, "error");
      assert.match(mtRes.error ?? "", /max-tokens/u);
      assert.equal(mtRes.toolCallsExecuted, 0, "Truncated max-tokens round must NEVER execute tool calls");
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex, 0);
      assert.equal((await store.search({ query: "TRUNCATED_MAX_TOKENS_UNIQUE_D3B" })).results.length, 0);

      // Case 2: Stream ends without any `finish` chunk -> MUST NOT execute tool, MUST fail!
      host.llmHandler = async function* (): AsyncIterable<DshStreamChunk> {
        yield {
          type: "tool-call-delta",
          index: 0,
          id: "nf-1",
          name: "memory_create",
          argumentsDelta: JSON.stringify({
            kind: "fact",
            scope: "global",
            title: "Missing finish must not execute",
            content: "Should never be persisted",
            force: true,
          }),
        };
        // Stream ends abruptly without `finish`!
      };
      const nfRes = (await triggerTool.execute({}, { agent })) as WriteExtractionSummary;
      assert.equal(nfRes.status, "error");
      assert.match(nfRes.error ?? "", /finish/u);
      assert.equal(nfRes.toolCallsExecuted, 0);
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex, 0);

      // Case 3: maxRounds (2) exhausted -> preserves round-1 createdId, returns error, cursor stays retryable!
      let exhaustRound = 0;
      host.llmHandler = async function* (): AsyncIterable<DshStreamChunk> {
        exhaustRound++;
        yield {
          type: "block-end",
          index: 0,
          block: {
            type: "tool-call",
            id: `ex-${exhaustRound}`,
            name: "memory_create",
            arguments: JSON.stringify({
              kind: "fact",
              scope: "global",
              title: `Exhausted round ${exhaustRound} fact`,
              content: `Committed in round ${exhaustRound} before maxRounds hit`,
              force: true,
            }),
          },
        };
        yield { type: "finish", reason: { kind: "tool-calls" } };
      };
      const exRes = (await triggerTool.execute({}, { agent })) as WriteExtractionSummary;
      assert.equal(exRes.status, "error");
      assert.match(exRes.error ?? "", /maxRounds/u);
      assert.equal(exRes.createdIds.length, 2, "Already-committed createdIds must be preserved on error");
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex, 0);
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.dirtySinceCursor, true);

      // Case 4: Unrecovered write error + model prose claiming fake success!
      let errRound = 0;
      host.llmHandler = async function* (): AsyncIterable<DshStreamChunk> {
        errRound++;
        if (errRound === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "ok-c1",
              name: "memory_create",
              arguments: JSON.stringify({
                kind: "fact",
                scope: "global",
                title: "Partial commit before delete error",
                content: "First write succeeds, second write fails unrecovered.",
                force: true,
              }),
            },
          };
          yield {
            type: "block-end",
            index: 1,
            block: {
              type: "tool-call",
              id: "fail-d1",
              name: "memory_delete",
              arguments: JSON.stringify({ id: "nonexistent_id_xyz" }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        // Model falsely claims everything succeeded in prose!
        yield { type: "text-delta", index: 0, text: "All memories saved and deleted cleanly!" };
        yield { type: "finish", reason: { kind: "stop" } };
      };
      const partialErrRes = (await triggerTool.execute(
        {},
        { agent },
      )) as WriteExtractionSummary;
      assert.equal(partialErrRes.status, "error", "Unrecovered write failure MUST return error");
      assert.equal(partialErrRes.createdIds.length, 1, "Committed createdId must be preserved");
      assert.ok(
        !partialErrRes.summary.includes("All memories saved and deleted cleanly!"),
        "Model prose must NEVER be passed off as execution truth",
      );
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex, 0);
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.dirtySinceCursor, true);
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // D4: Compaction Boundary Freeze, Failed Compaction Preservation & Generation Safety
  // =========================================================================

  it("D4: Freezes pre-compaction snapshot across queueing & rewrite, ignores failed compaction/end, retries failed frozen jobs, and isolates generations", async () => {
    const host = new RegressionHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      writeThrottleUserTurns: 1,
      idleFlushMs: 0,
    });
    adapter.mount();

    try {
      const session = new RegressionSession("sess-d4");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };
      await host.emitSerial("agent/created", { agent, source: "startup" });

      // --- Part 1: Failed compaction/end MUST NOT reset cursor/dirty/generation ---
      session.push(makeUser("u-fail-c", "Important unsaved fact before failed compaction"));
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 1,
        data: session.messages[0] as unknown as Record<string, unknown>,
      });
      const beforeFailedCompact = adapter.getSessionState(session.id)!.writeExtractor;
      assert.equal(beforeFailedCompact.dirtySinceCursor, true);
      assert.equal(beforeFailedCompact.userTurnsSinceCursor, 1);
      const genBefore = beforeFailedCompact.compactionGeneration;

      host.emitSessionEvent(session, {
        type: "compaction/end",
        seq: 2,
        data: { compactionId: "cmp-fail-1", turn: 1, error: "Summarizer HTTP 503" },
      });
      const afterFailedCompact = adapter.getSessionState(session.id)!.writeExtractor;
      assert.equal(afterFailedCompact.compactionGeneration, genBefore, "Failed compaction must NOT bump generation");
      assert.equal(afterFailedCompact.dirtySinceCursor, true, "Failed compaction must preserve dirtySinceCursor");
      assert.equal(afterFailedCompact.userTurnsSinceCursor, 1, "Failed compaction must preserve userTurnsSinceCursor");

      // --- Part 2: Freeze pre-compaction snapshot while another job is in flight + retry on failure + generation isolation ---
      let job1Started!: () => void;
      const job1StartedP = new Promise<void>((r) => {
        job1Started = r;
      });
      let releaseJob1!: () => void;
      const job1Gate = new Promise<void>((r) => {
        releaseJob1 = r;
      });

      const observedPreCompactPrefixes: string[][] = [];
      let preCompactAttempts = 0;
      let firstRunSeen = false;

      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        const prompt = (options.messages.at(-1)!.content[0] as { text: string }).text;
        if (prompt.includes("Trigger reason: turn_end_throttle") && !firstRunSeen) {
          firstRunSeen = true;
          job1Started();
          await job1Gate;
          yield { type: "text-delta", index: 0, text: "gen0 turn_end done" };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        if (prompt.includes("Trigger reason: pre_compact")) {
          preCompactAttempts++;
          const prefixTexts = options.messages
            .slice(0, -1)
            .map((m) => (m.content[0] as { text?: string })?.text ?? "");
          observedPreCompactPrefixes.push(prefixTexts);
          if (preCompactAttempts === 1) {
            // Fail first pre_compact attempt -> must be retained for retry!
            yield {
              type: "finish",
              reason: { kind: "error", failure: { message: "transient upstream 502" } },
            };
            return;
          }
          // Second attempt succeeds!
          yield { type: "text-delta", index: 0, text: "frozen pre_compact recovered" };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "ok" };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      // Start generation-0 turn_end_throttle extraction (blocks on job1Gate)
      host.emitSessionEvent(session, { type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "stop" } } });
      await job1StartedP;

      // Append unique pre-compaction message, then emit compaction/start while job1 is STILL in flight!
      session.push(makeUser("u-pre-secret", "PRE_COMPACT_FROZEN_DELTA_42"));
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 4,
        data: session.messages.at(-1) as unknown as Record<string, unknown>,
      });
      host.emitSessionEvent(session, { type: "compaction/start", seq: 5, data: {} });

      // Compaction succeeds IMMEDIATELY and replaces session history BEFORE frozen job runs!
      session.messages = [makeUser("compact-sum", "Short compacted summary only")];
      host.emitSessionEvent(session, {
        type: "compaction/end",
        seq: 6,
        data: { compactionId: "cmp-ok-1", turn: 1 },
      });

      // New generation-1 user message arrives while generation-0 job1 is STILL in flight!
      const gen1Msg = makeUser("u-gen1", "Brand new generation 1 work");
      session.push(gen1Msg);
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 7,
        data: gen1Msg as unknown as Record<string, unknown>,
      });

      // Also enqueue a concurrent explicit trigger -> MUST NOT drop or overwrite the frozen pre_compact job!
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      const explicitAfterCompactP = triggerTool.execute({}, { agent });

      // Release generation-0 job1!
      releaseJob1();
      await explicitAfterCompactP;
      await adapter.flushSession(session.id);

      // Verify pre_compact ran with the FROZEN pre-compaction message (NOT the compacted summary!)
      assert.ok(
        observedPreCompactPrefixes.length >= 1,
        "Frozen pre_compact job must have executed despite queueing & coalescing",
      );
      assert.ok(
        observedPreCompactPrefixes[0]!.some((t) => t.includes("PRE_COMPACT_FROZEN_DELTA_42")),
        `Pre-compact job must see frozen pre-compaction messages, got: ${JSON.stringify(observedPreCompactPrefixes[0])}`,
      );

      // Because attempt #1 failed, failedFrozenCount must be retained for retry and dirtySinceCursor stayed true!
      assert.equal(preCompactAttempts, 1);
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.failedFrozenCount, 1);
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.dirtySinceCursor, true);

      // Next turn_end triggers retry of the failed frozen pre_compact snapshot!
      host.emitSessionEvent(session, { type: "turn/end", seq: 8, data: { turn: 2, reason: { kind: "stop" } } });
      await adapter.flushSession(session.id);

      assert.equal(preCompactAttempts, 2, "Failed frozen pre_compact snapshot must retry on next trigger");
      assert.deepEqual(observedPreCompactPrefixes[1], observedPreCompactPrefixes[0],
        "A failed Fork must not move the retry checkpoint past the frozen delta");
      assert.ok(
        observedPreCompactPrefixes[1]!.some((t) => t.includes("PRE_COMPACT_FROZEN_DELTA_42")),
        "Retried pre_compact job must still carry exact frozen pre-compaction messages",
      );
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.failedFrozenCount, 0);
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // Direct REST /v1/* transport (no redundant /mcp handshake in DSH adapter)
  // =========================================================================

  it("Direct REST: DSH LiteMemClient calls /v1/* REST endpoints directly without touching /mcp", async () => {
    const recorded: Array<{ method: string; path: string; status: number }> = [];

    const spyFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const res = await globalThis.fetch(input, init);
      recorded.push({
        method: (init?.method ?? "GET").toUpperCase(),
        path: url.pathname,
        status: res.status,
      });
      return res;
    };

    const client = new LiteMemClient({ baseUrl, fetchImpl: spyFetch });

    const created = await client.create({
      kind: "fact",
      scope: "global",
      title: "Direct REST verified",
      content: "DSH adapter calls /v1/* REST endpoints directly.",
      source_session: "sess-rest",
      force: true,
    });
    assert.equal(created.status, "created");
    const memId = created.memory!.id;

    const searched = await client.search({ query: "Direct REST verified" });
    assert.ok(searched.results.some((r) => r.memory.id === memId));

    const updated = await client.update({
      id: memId,
      content: "DSH adapter calls /v1/* REST endpoints directly (updated).",
      source_session: "sess-rest-2",
    });
    assert.equal(updated.status, "updated");
    assert.equal(updated.memory.source_session, "sess-rest-2");

    const deleted = await client.delete({
      id: memId,
      reason: "cleanup",
      source_session: "sess-rest-2",
    });
    assert.equal(deleted.status, "deleted");

    assert.equal(
      recorded.some((r) => r.path === "/mcp"),
      false,
      "DSH LiteMemClient must NOT call /mcp",
    );
    assert.deepEqual(
      recorded.map((r) => `${r.method} ${r.path}`),
      [
        "POST /v1/memories",
        "POST /v1/search",
        `PATCH /v1/memories/${encodeURIComponent(memId)}`,
        `DELETE /v1/memories/${encodeURIComponent(memId)}`,
      ],
    );
    assert.ok(recorded.every((r) => r.status === 200));

    // Missing id fails cleanly with VALIDATION_ERROR
    await assert.rejects(
      () => client.update({ id: "   ", title: "missing id" }),
      (err: unknown) => err instanceof LiteMemClientError && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () => client.delete({ id: "" }),
      (err: unknown) => err instanceof LiteMemClientError && err.code === "VALIDATION_ERROR",
    );
  });

  // =========================================================================
  // t9-1: Frozen pre-compaction job timeout retains snapshot (never dirty=false / retained=0)
  //       AND caller-cancelled explicit request is NOT silently retried
  // =========================================================================

  it("T9-1: Frozen compaction/start job retains snapshot on internal timeout and retries with exact original text; explicit cancel is not silently retried", async () => {
    const host = new RegressionHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      writeExtractorTimeoutMs: 40, // short deterministic timeout
      writeThrottleUserTurns: 3,
      idleFlushMs: 0,
    });
    adapter.mount();

    try {
      const session = new RegressionSession("sess-t9-1");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };
      await host.emitSerial("agent/created", { agent, source: "startup" });

      // Add pre-compaction message
      const preMsg = makeUser("u-t9-pre", "FROZEN_TIMEOUT_SECRET_FACT_T9");
      session.push(preMsg);
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 1,
        data: preMsg as unknown as Record<string, unknown>,
      });

      // Attempt 1 hangs until internal writeExtractorTimeoutMs (40ms) fires!
      let preCompactCalls = 0;
      const seenPreTexts: string[][] = [];
      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        const allText = options.messages
          .map((m) => (m.content[0] as { text?: string })?.text ?? "")
          .join("\n");
        if (allText.includes("Trigger reason: pre_compact")) {
          preCompactCalls++;
          seenPreTexts.push(
            options.messages.slice(0, -1).map((m) => (m.content[0] as { text?: string })?.text ?? ""),
          );
          if (preCompactCalls === 1) {
            // Hang until internal timeout aborts options.signal
            await new Promise<void>((resolve) => {
              if (options.signal?.aborted) resolve();
              else options.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            yield { type: "finish", reason: { kind: "aborted" } };
            return;
          }
          // Attempt 2 succeeds!
          yield { type: "text-delta", index: 0, text: "recovered after timeout" };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "ok" };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      // Emit compaction/start -> freezes snapshot, starts attempt 1 -> times out at 40ms
      host.emitSessionEvent(session, { type: "compaction/start", seq: 2, data: {} });
      // Compaction replaces history while attempt 1 is timing out
      session.messages = [makeUser("compact-t9", "Compacted summary without secret")];
      host.emitSessionEvent(session, {
        type: "compaction/end",
        seq: 3,
        data: { compactionId: "cmp-t9", turn: 1 },
      });

      await adapter.flushSession(session.id);

      // CRITICAL ASSERTION (t9-1): Must NOT drop frozen snapshot on timeout!
      const stateAfterTimeout = adapter.getSessionState(session.id)!.writeExtractor;
      assert.equal(preCompactCalls, 1);
      assert.equal(stateAfterTimeout.failedFrozenCount, 1, "Timed-out frozen compaction snapshot MUST be retained");
      assert.equal(stateAfterTimeout.dirtySinceCursor, true, "dirtySinceCursor MUST remain true after frozen timeout");

      // Subsequent turn/end retries the retained frozen pre-compaction job with EXACT original text!
      host.emitSessionEvent(session, { type: "turn/end", seq: 4, data: { turn: 2, reason: { kind: "stop" } } });
      await adapter.flushSession(session.id);

      assert.equal(preCompactCalls, 2, "Retained frozen snapshot must retry on next trigger");
      assert.ok(
        seenPreTexts[1]!.some((t) => t.includes("FROZEN_TIMEOUT_SECRET_FACT_T9")),
        "Retry MUST carry exact frozen pre-compaction text",
      );
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.failedFrozenCount, 0);
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.dirtySinceCursor, false);

      // Verify caller-cancelled explicit request on a clean session is NOT turned into dirty/background retry!
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      const cancelCtrl = new AbortController();
      let explicitStarted!: () => void;
      const explicitStartedP = new Promise<void>((r) => {
        explicitStarted = r;
      });
      let silentRetryHappened = false;

      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        const allText = options.messages
          .map((m) => (m.content[0] as { text?: string })?.text ?? "")
          .join("\n");
        if (allText.includes("Trigger reason: explicit_tool")) {
          explicitStarted();
          await new Promise<void>((resolve) => {
            if (options.signal?.aborted) resolve();
            else options.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          yield { type: "finish", reason: { kind: "aborted" } };
          return;
        }
        silentRetryHappened = true;
        yield { type: "text-delta", index: 0, text: "unexpected background retry" };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const pCancel = triggerTool.execute(
        {},
        { agent, signal: cancelCtrl.signal },
      ) as Promise<WriteExtractionSummary>;
      await explicitStartedP;
      cancelCtrl.abort(new Error("user aborted explicit write"));
      const cancelRes = await pCancel;
      await adapter.flushSession(session.id);

      assert.equal(cancelRes.status, "error");
      assert.equal(cancelRes.error, "aborted");
      assert.equal(
        adapter.getSessionState(session.id)!.writeExtractor.dirtySinceCursor,
        false,
        "Cancelled explicit call on clean session must NOT mark session dirty for silent retry",
      );

      // Next turn/end & session end must NOT silently retry the cancelled explicit request!
      host.emitSessionEvent(session, { type: "turn/end", seq: 5, data: { turn: 3, reason: { kind: "stop" } } });
      await adapter.flushSession(session.id);
      assert.equal(silentRetryHappened, false, "Cancelled explicit request must never be silently retried");
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // t9-2: Invalid write tool arguments (malformed JSON / schema error) followed by
  //       direct `stop` without repair MUST fail and MUST NOT advance cursor
  // =========================================================================

  it("T9-2: Write tool invalid JSON or schema error followed by stop fails without advancing cursor; later-round repair recovers cleanly", async () => {
    const host = new RegressionHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      writeExtractorMaxRounds: 4,
      idleFlushMs: 0,
    });
    adapter.mount();

    try {
      const session = new RegressionSession("sess-t9-2");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };
      session.push(makeUser("u-t9-2", "Remember strict argument validation"));
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;

      // Subcase A: Malformed JSON args on memory_create -> Round 2 directly stops without repairing!
      let subARound = 0;
      host.llmHandler = async function* (): AsyncIterable<DshStreamChunk> {
        subARound++;
        if (subARound === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "bad-json-1",
              name: "memory_create",
              arguments: '{"kind":"fact","title":"Broken JSON', // malformed JSON!
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Done." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const resA = (await triggerTool.execute({}, { agent })) as WriteExtractionSummary;
      assert.equal(resA.status, "error", "Malformed JSON write call without repair MUST fail");
      assert.match(resA.error ?? "", /memory_create.*Malformed JSON/u);
      assert.equal(
        adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex,
        0,
        "Cursor MUST NOT advance after unrecovered malformed JSON write call",
      );
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.dirtySinceCursor, true);

      // Subcase B: Valid JSON but schema-invalid args (missing required title/content) -> Round 2 stops without repairing!
      let subBRound = 0;
      host.llmHandler = async function* (): AsyncIterable<DshStreamChunk> {
        subBRound++;
        if (subBRound === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "bad-schema-1",
              name: "memory_create",
              arguments: JSON.stringify({ kind: "fact" }), // missing title & content!
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Stopped anyway." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const resB = (await triggerTool.execute({}, { agent })) as WriteExtractionSummary;
      assert.equal(resB.status, "error", "Schema-invalid write call without repair MUST fail");
      assert.equal(
        adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex,
        0,
        "Cursor MUST NOT advance after unrecovered schema-invalid write call",
      );

      // Subcase C: Round 1 has malformed JSON write call, Round 2 REPAIRS with valid memory_create, Round 3 stops -> succeeds!
      let subCRound = 0;
      host.llmHandler = async function* (): AsyncIterable<DshStreamChunk> {
        subCRound++;
        if (subCRound === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "bad-json-recover",
              name: "memory_create",
              arguments: "{not json",
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (subCRound === 2) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "good-json-recover",
              name: "memory_create",
              arguments: JSON.stringify({
                kind: "fact",
                scope: "global",
                title: "T9-2 repaired write succeeded",
                content: "Second round repaired the malformed JSON argument and persisted cleanly.",
                force: true,
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Repaired and saved." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const resC = (await triggerTool.execute({}, { agent })) as WriteExtractionSummary;
      assert.equal(resC.status, "completed", "Later-round valid write repair should recover and succeed");
      assert.equal(resC.createdIds.length, 1);
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex, 1);
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // t9-3: Round 1 commits real created/updated/deleted IDs, Round 2 is aborted ->
  //       returned WriteExtractionSummary MUST preserve ALL committed IDs!
  // =========================================================================

  it("T9-3: Preserves all Round-1 committed created/updated/deleted IDs when aborted during Round 2", async () => {
    const seededForUpdate = await store.create({
      kind: "fact",
      scope: "global",
      title: "T9-3 existing memory to update",
      content: "Initial content before round 1 update.",
      force: true,
    });
    const seededForDelete = await store.create({
      kind: "fact",
      scope: "global",
      title: "T9-3 existing memory to delete",
      content: "Obsolete fact to soft-delete in round 1.",
      force: true,
    });

    const host = new RegressionHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      writeExtractorMaxRounds: 4,
      idleFlushMs: 0,
    });
    adapter.mount();

    try {
      const session = new RegressionSession("sess-t9-3");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };
      session.push(makeUser("u-t9-3", "Commit mutations in round 1 then abort in round 2"));

      let round = 0;
      let round2Entered!: () => void;
      const round2EnteredP = new Promise<void>((r) => {
        round2Entered = r;
      });

      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        round++;
        if (round === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "r1-create",
              name: "memory_create",
              arguments: JSON.stringify({
                kind: "fact",
                scope: "global",
                title: "T9-3 committed before round-2 abort",
                content: "Persisted in round 1 before caller aborted round 2.",
                force: true,
              }),
            },
          };
          yield {
            type: "block-end",
            index: 1,
            block: {
              type: "tool-call",
              id: "r1-update",
              name: "memory_update",
              arguments: JSON.stringify({
                id: seededForUpdate.memory!.id,
                content: "Updated in round 1 before round-2 abort.",
              }),
            },
          };
          yield {
            type: "block-end",
            index: 2,
            block: {
              type: "tool-call",
              id: "r1-delete",
              name: "memory_delete",
              arguments: JSON.stringify({
                id: seededForDelete.memory!.id,
                reason: "obsolete",
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        // Round 2: notify test and wait (even an uncooperative stream that never resolves on its own!)
        round2Entered();
        await new Promise<void>(() => {
          // Intentionally never resolves — verifies fork-runner abort racing unwinds immediately!
        });
        void options;
      };

      const abortCtrl = new AbortController();
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      const runP = triggerTool.execute(
        {},
        { agent, signal: abortCtrl.signal },
      ) as Promise<WriteExtractionSummary>;

      await round2EnteredP;
      const abortAt = Date.now();
      abortCtrl.abort(new Error("caller aborted during round 2"));
      const summary = await runP;
      const elapsedMs = Date.now() - abortAt;

      // Restore fast handler before dispose()
      host.llmHandler = async function* () {
        yield { type: "text-delta", index: 0, text: "done" };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      assert.equal(summary.status, "error");
      assert.ok(elapsedMs < 500, `Abort must settle immediately (<500ms), took ${elapsedMs}ms`);
      assert.equal(summary.createdIds.length, 1, "Round-1 createdId MUST be preserved on round-2 abort");
      assert.ok(store.getById(summary.createdIds[0]!), "Returned createdId must exist in SQLite");
      assert.deepEqual(
        summary.updatedIds,
        [seededForUpdate.memory!.id],
        "Round-1 updatedId MUST be preserved on round-2 abort",
      );
      assert.deepEqual(
        summary.deletedIds,
        [seededForDelete.memory!.id],
        "Round-1 deletedId MUST be preserved on round-2 abort",
      );
      assert.equal(
        adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex,
        0,
        "Cursor MUST NOT advance when aborted mid-run",
      );
    } finally {
      await adapter.dispose();
    }
  });

  it("R1: avoids self-deadlock when session/flush is invoked inside llm/stream and drains headless SessionEnd cleanly", async () => {
    const host = new RegressionHost();
    host.services.set("headlessStartup", { task: "one-shot" });
    host.registerHostTools([
      { name: "bash", description: "run bash", parameters: { type: "object" } },
    ]);

    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl: server.url,
      writeThrottleUserTurns: 5,
      idleFlushMs: 3_600_000,
    });
    adapter.mount();

    // Simulate real DSH @deepseek-ai/dsh-session-checkpoint-policy calling sessions.flush()
    // before yielding chunks from EVERY llm/stream call (including Fork calls!).
    let sessionRef: DshSessionLike | null = null;
    host.ctx.on("llm/stream", (options: DshGenerateOptions, next: () => AsyncIterable<DshStreamChunk>) => {
      if (!options.sessionId || !sessionRef || options.sessionId !== sessionRef.id) {
        return next();
      }
      return (async function* () {
        await host.emitSerial("session/flush", sessionRef);
        yield* next();
      })();
    });

    try {
      const session = new RegressionSession("sess-r1-checkpoint");
      sessionRef = session;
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

      await host.emitSerial("agent/created", { agent, source: "create" });
      session.push(makeUser("u-r1", "Remember standing rule: always output compact durations."));
      host.emitSessionEvent(session, { type: "user/message", data: session.messages[0] as unknown as Record<string, unknown> });

      let round = 0;
      let sawToolCallIdInRound2 = false;
      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        round++;
        if (round === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "r1-call-create",
              name: "memory_create",
              arguments: JSON.stringify({
                kind: "preference",
                scope: "global",
                title: "R1 headless flush rule",
                content: "Always output compact durations in CLI reports.",
                force: true,
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        // Verify R2: real DSH ToolResultMessage uses `toolCallId`
        const toolMsg = options.messages.find((m) => m.role === "tool");
        sawToolCallIdInRound2 = toolMsg?.toolCallId === "r1-call-create";
        yield { type: "text-delta", index: 0, text: "Saved." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      // Mid-turn checkpoint flush while agent is still running MUST NOT trigger SessionEnd or block.
      await host.emitSerial("session/flush", session);
      assert.equal(round, 0, "Mid-turn session/flush while running must not trigger SessionEnd");

      // Once agent reaches idle, simulate headless final sessions.flush() — must complete without deadlocking!
      (agent as { status: "idle" | "running" }).status = "idle";
      await host.emitSerial("session/flush", session);

      assert.equal(round, 2, "Fork Write Extractor must complete 2 rounds without checkpoint deadlock");
      assert.equal(sawToolCallIdInRound2, true, "ToolResultMessage in fork loop must carry DSH toolCallId");

      const listed = await store.list({ query: "R1 headless flush rule" });
      assert.equal(listed.items.length, 1);

      // Verify R2 helper directly on DSH-native tool messages with only toolCallId
      const nativeToolMsg: DshMessage = {
        id: "m-native",
        role: "tool",
        toolCallId: "tc-native-1",
        content: [{ type: "text", text: "ok" }],
      };
      assert.equal(extractToolResultCallId(nativeToolMsg), "tc-native-1");
      const createdToolMsg = createAdapterToolResultMessage("tc-created-1", "ok", false);
      assert.equal(createdToolMsg.toolCallId, "tc-created-1");
    } finally {
      await adapter.dispose();
    }
  });

  it("R3 & R4: skips duplicate bootstrap on resume, seeds resumed cursor, and opens global memory_search across repos", async () => {
    await store.create({
      kind: "preference",
      scope: "repo:github.com/org/proj-r4",
      title: "Proj-R4 invoice floor",
      keywords: "proj-r4 invoice minimum 30 minutes",
      content: "Invoice entries under 30 minutes are billed as 30 minutes.",
      force: true,
    });

    const host = new RegressionHost();
    const adapter = new LiteMemDshAdapter(host.ctx, { baseUrl: server.url });
    adapter.mount();
    try {
      const session = new RegressionSession("sess-r3-resume");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gemini-4-hydrogen",
      });
      // Seed an already-bootstrapped history before resuming
      session.push({
        id: "boot-1",
        role: "user",
        content: [{ type: "text", text: '<litemem-bootstrap scope="global">\n</litemem-bootstrap>' }],
        source: { kind: "litemem-memory", form: "instructions" },
      });
      session.push(makeUser("u-old", "Earlier turn"));

      let injectCalls = 0;
      const origInject = agent.inject.bind(agent);
      agent.inject = (msg: DshMessage) => {
        injectCalls++;
        origInject(msg);
      };

      await host.emitSerial("agent/created", { agent, source: "resume" });
      assert.equal(injectCalls, 0, "Resumed session with existing bootstrap must not inject a duplicate");
      assert.equal(
        adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex,
        2,
        "Resumed session must seed writeExtractor cursor to existing message count",
      );

      // R4: memory_search in global scope without explicit scope reaches repo:* memories
      const searchTool = host.registeredTools.get("memory_search")!;
      const res = (await searchTool.execute(
        { query: "Proj-R4 invoice minimum" },
        { agent },
      )) as { results: Array<{ memory: { title: string } }> };
      assert.ok(
        res.results.some((r) => r.memory.title === "Proj-R4 invoice floor"),
        "Workspace-agnostic global memory_search must surface matching repo memories by default",
      );

      // Explicit scope="global" with include_other_scopes=false remains strict
      const strictRes = (await searchTool.execute(
        { query: "Proj-R4 invoice minimum", scope: "global", include_other_scopes: false },
        { agent },
      )) as { results: Array<{ memory: { title: string } }> };
      assert.equal(strictRes.results.length, 0);
    } finally {
      await adapter.dispose();
    }
  });

  // =========================================================================
  // Concurrency Control (CC-1, CC-2, CC-3):
  //   Server-side Writer Lease serialization, non-blocking Read Watcher / Recall,
  //   abort-while-waiting zero writes, lease-timeout frozen retention,
  //   and lockless external write CAS 409 CONFLICT + merge recovery
  // =========================================================================

  it("CC-1: Serializes two concurrent DSH sessions' Write Extractors end-to-end while keeping Read Watcher & Recall non-blocking", async () => {
    const leaseHeadersObserved: string[] = [];
    const spyFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const token = headers.get("x-litemem-writer-lease");
      if (token) leaseHeadersObserved.push(token);
      return globalThis.fetch(input, init);
    };

    const hostA = new RegressionHost();
    const hostB = new RegressionHost();
    const hostReader = new RegressionHost();

    const adapterA = new LiteMemDshAdapter(
      hostA.ctx,
      { baseUrl, idleFlushMs: 0, writeExtractorMaxRounds: 4 },
      new LiteMemClient({ baseUrl, fetchImpl: spyFetch }),
    );
    const adapterB = new LiteMemDshAdapter(
      hostB.ctx,
      { baseUrl, idleFlushMs: 0, writeExtractorMaxRounds: 4 },
      new LiteMemClient({ baseUrl, fetchImpl: spyFetch }),
    );
    const adapterReader = new LiteMemDshAdapter(hostReader.ctx, {
      baseUrl,
      idleFlushMs: 0,
      readWatcherStepInterval: 1,
    });
    adapterA.mount();
    adapterB.mount();
    adapterReader.mount();

    let resumeSessionA: (() => void) | undefined;
    try {
      const makeSetup = (host: RegressionHost, sid: string, promptText: string) => {
        const session = new RegressionSession(sid);
        const agent = makeAgent(host, session, {
          provider: "github-copilot-live",
          model: "gpt-6.3-astra",
          reasoningEffort: "high",
        });
        session.headerSnapshot = {
          config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
          tools: host.ctx.tools!.getAll!().map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        };
        session.push(makeUser(`u-${sid}`, promptText));
        return { session, agent };
      };

      const setupA = makeSetup(hostA, "sess-cc1-a", "Remember cc1zxq9billingrule: round up to 15m.");
      const setupB = makeSetup(hostB, "sess-cc1-b", "Remember cc1zxq9billingrule: add 30m minimum floor.");
      const setupReader = makeSetup(hostReader, "sess-cc1-reader", "Read test session.");

      // Seed a memory for the concurrent reader to recall while Session A holds the Writer Lease
      const readerSeed = await store.create({
        kind: "experience",
        scope: "global",
        title: "cc1zxq9 nonblocking reader anchor",
        keywords: "cc1zxq9 nonblocking reader anchor",
        content: "Readers must succeed immediately while another session holds the Writer Lease.",
        force: true,
      });

      let sessionAPausedInRound2!: () => void;
      const sessionAPausedP = new Promise<void>((r) => {
        sessionAPausedInRound2 = r;
      });
      const resumeSessionAP = new Promise<void>((r) => {
        resumeSessionA = r;
      });

      const timeline: string[] = [];
      let roundA = 0;
      hostA.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        roundA++;
        if (roundA === 1) {
          // Verify prompt instructs expected_updated_at CAS usage
          const lastText = (options.messages.at(-1)?.content[0] as { text?: string })?.text ?? "";
          assert.ok(lastText.includes("expected_updated_at"));
          timeline.push("A:search");
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "cc1-a-search",
              name: "memory_search",
              arguments: JSON.stringify({ query: "cc1zxq9billingrule" }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (roundA === 2) {
          timeline.push("A:paused_before_create");
          sessionAPausedInRound2();
          await resumeSessionAP;
          timeline.push("A:create");
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "cc1-a-create",
              name: "memory_create",
              arguments: JSON.stringify({
                kind: "preference",
                scope: "global",
                title: "cc1zxq9billingrule rounding policy",
                keywords: "cc1zxq9billingrule",
                content: "Round billable entries up to 15-minute increments.",
                force: true,
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        timeline.push("A:done");
        yield { type: "text-delta", index: 0, text: "Session A persisted." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const parseForkToolJson = <T>(text: string): T => {
        const marker = text.indexOf("\n\n[LiteMem Fork Budget]");
        return JSON.parse(marker === -1 ? text : text.slice(0, marker)) as T;
      };

      let roundB = 0;
      let sessionBFirstSearchSawId: string | null = null;
      let sessionBFirstSearchUpdatedAt: number | null = null;
      hostB.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        roundB++;
        if (roundB === 1) {
          timeline.push("B:search");
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "cc1-b-search",
              name: "memory_search",
              arguments: JSON.stringify({ query: "cc1zxq9billingrule" }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (roundB === 2) {
          const toolMsg = options.messages.find((m) => m.role === "tool" && m.toolCallId === "cc1-b-search");
          const parsed = parseForkToolJson<{
            results: Array<{ memory: { id: string; updated_at: number; content: string } }>;
          }>((toolMsg?.content[0] as { text: string }).text);
          assert.equal(parsed.results.length, 1, "Session B MUST see Session A's memory on its very first search");
          const mem = parsed.results[0]!.memory;
          sessionBFirstSearchSawId = mem.id;
          sessionBFirstSearchUpdatedAt = mem.updated_at;
          timeline.push("B:update");
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "cc1-b-update",
              name: "memory_update",
              arguments: JSON.stringify({
                id: mem.id,
                expected_updated_at: mem.updated_at,
                content: `${mem.content} Enforce 30-minute minimum invoice floor.`,
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        timeline.push("B:done");
        yield { type: "text-delta", index: 0, text: "Session B merged cleanly." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      // Configure concurrent Read Watcher LLM on hostReader
      let watcherRound = 0;
      hostReader.llmHandler = async function* (): AsyncIterable<DshStreamChunk> {
        watcherRound++;
        if (watcherRound === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "cc1-rw-search",
              name: "memory_search",
              arguments: JSON.stringify({ query: "cc1zxq9 nonblocking reader anchor" }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield {
          type: "text-delta",
          index: 0,
          text: JSON.stringify({ selected_ids: [readerSeed.memory!.id] }),
        };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const trigA = hostA.registeredTools.get("trigger_memory_update")!;
      const trigB = hostB.registeredTools.get("trigger_memory_update")!;

      // Start Session A and wait until it holds the Writer Lease mid-transaction
      const pA = trigA.execute({}, { agent: setupA.agent }) as Promise<WriteExtractionSummary>;
      await sessionAPausedP;

      // Start Session B concurrently -> MUST block on Writer Lease with 0 LLM calls while A holds lease!
      const pB = trigB.execute({}, { agent: setupB.agent }) as Promise<WriteExtractionSummary>;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(roundB, 0, "Session B must NOT invoke its LLM while Session A holds the Writer Lease");

      // Meanwhile, concurrent Recall + Fork Read Watcher on Session C stay 100% non-blocking!
      const recallRes = await adapterReader.client.recall({
        query: "cc1zxq9 nonblocking reader anchor",
        scope: "global",
      });
      assert.equal(recallRes.results.length, 1);
      assert.equal(recallRes.results[0]!.memory.id, readerSeed.memory!.id);

      await hostReader.emitSerial("agent/created", { agent: setupReader.agent, source: "startup" });
      hostReader.emitSessionEvent(setupReader.session, { type: "turn/start", seq: 1, data: { turn: 1 } });
      const rwCall = makeAssistantToolCalls("a-rw-1", [{ id: "rw-t1", name: "bash" }]);
      setupReader.session.push(rwCall);
      hostReader.emitSessionEvent(setupReader.session, {
        type: "assistant/message",
        seq: 2,
        data: { turn: 1, step: 1, message: rwCall },
      });
      const rwTr = makeToolResult("tr-rw-1", "rw-t1", "ok");
      setupReader.session.push(rwTr);
      hostReader.emitSessionEvent(setupReader.session, {
        type: "tool/result",
        seq: 3,
        data: { turn: 1, step: 1, message: rwTr },
      });
      await adapterReader.flushSession(setupReader.session.id);
      assert.equal(watcherRound, 2, "Read Watcher must complete immediately while Writer Lease is held");

      // Still 0 LLM calls on Session B!
      assert.equal(roundB, 0);

      // Now let Session A finish and release the Writer Lease
      resumeSessionA();
      const [sumA, sumB] = await Promise.all([pA, pB]);

      assert.equal(sumA.status, "completed", sumA.error);
      assert.equal(sumB.status, "completed", sumB.error);
      assert.equal(sumA.createdIds.length, 1);
      assert.equal(sumB.createdIds.length, 0, "Zero phantom duplicates allowed");
      assert.deepEqual(sumB.updatedIds, [sumA.createdIds[0]!]);
      assert.equal(sessionBFirstSearchSawId, sumA.createdIds[0]!);
      assert.ok(typeof sessionBFirstSearchUpdatedAt === "number");

      // Strict serialization timeline: Session B never started searching until Session A finished!
      assert.deepEqual(timeline, [
        "A:search",
        "A:paused_before_create",
        "A:create",
        "A:done",
        "B:search",
        "B:update",
        "B:done",
      ]);

      // Exactly 1 merged active memory containing BOTH rules (zero lost updates, zero duplicates)
      const finalSearch = await store.search({ query: "cc1zxq9billingrule" });
      assert.equal(finalSearch.results.length, 1);
      assert.ok(finalSearch.results[0]!.memory.content.includes("15-minute increments"));
      assert.ok(finalSearch.results[0]!.memory.content.includes("30-minute minimum invoice floor"));

      // X-LiteMem-Writer-Lease header was sent on tool calls for auto-renewal
      assert.ok(leaseHeadersObserved.length >= 4);
      assert.ok(leaseHeadersObserved.every((t) => t.startsWith("lease_")));
    } finally {
      resumeSessionA?.();
      await Promise.all([adapterA.dispose(), adapterB.dispose(), adapterReader.dispose()]);
    }
  });

  it("CC-2: Abort while waiting for Writer Lease yields zero LLM calls/writes without stealing lease; pre_compact lease timeout retains frozen snapshot", async () => {
    const extClient = new LiteMemClient({ baseUrl });
    const host = new RegressionHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      idleFlushMs: 0,
      writerLeaseWaitMs: 60,
    });
    adapter.mount();

    try {
      const session = new RegressionSession("sess-cc2");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };
      await host.emitSerial("agent/created", { agent, source: "startup" });

      let llmCalls = 0;
      let preCompactLlmCalls = 0;
      const seenPreCompactTexts: string[] = [];
      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        llmCalls++;
        const fullText = options.messages
          .map((m) => (m.content[0] as { text?: string })?.text ?? "")
          .join("\n");
        if (fullText.includes("Trigger reason: pre_compact")) {
          preCompactLlmCalls++;
          seenPreCompactTexts.push(fullText);
        }
        yield { type: "text-delta", index: 0, text: "done" };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      // --- Subcase A: Caller aborts while waiting for Writer Lease ---
      const heldA = await extClient.acquireWriterLease({
        owner: "external-holder-a",
        ttl_ms: 5000,
        wait_ms: 100,
      });
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      const abortCtrl = new AbortController();
      const abortRunP = triggerTool.execute(
        {},
        { agent, signal: abortCtrl.signal },
      ) as Promise<WriteExtractionSummary>;

      await new Promise((r) => setTimeout(r, 20));
      abortCtrl.abort(new Error("user cancelled while waiting for lease"));
      const abortRes = await abortRunP;

      assert.equal(abortRes.status, "error");
      assert.equal(abortRes.error, "aborted");
      assert.equal(llmCalls, 0, "Abort while waiting for lease must invoke ZERO LLM calls");
      assert.equal(
        adapter.getSessionState(session.id)!.writeExtractor.dirtySinceCursor,
        false,
        "Cancelled explicit call on clean session must not mark dirty",
      );

      // Release external holder and prove aborted waiter did NOT steal the lease!
      await extClient.releaseWriterLease(heldA.token);
      const immediateReacquire = await extClient.acquireWriterLease({
        owner: "external-holder-b",
        ttl_ms: 5000,
        wait_ms: 0,
      });
      assert.equal(immediateReacquire.acquired, true, "Lease must be immediately free after aborted waiter");

      // --- Subcase B: Frozen pre_compact job hits LEASE_BUSY wait timeout (60ms) ---
      const preMsg = makeUser("u-cc2-pre", "CC2_FROZEN_LEASE_TIMEOUT_SECRET");
      session.push(preMsg);
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 1,
        data: preMsg as unknown as Record<string, unknown>,
      });

      // Trigger pre_compact while external-holder-b holds the lease -> times out after ~60ms
      host.emitSessionEvent(session, { type: "compaction/start", seq: 2, data: {} });
      session.messages = [makeUser("compact-cc2", "Compacted summary")];
      host.emitSessionEvent(session, {
        type: "compaction/end",
        seq: 3,
        data: { compactionId: "cmp-cc2", turn: 1 },
      });
      await adapter.flushSession(session.id);

      assert.equal(llmCalls, 0, "Lease timeout must not invoke LLM");
      const stAfterBusy = adapter.getSessionState(session.id)!.writeExtractor;
      assert.equal(stAfterBusy.failedFrozenCount, 1, "LEASE_BUSY must retain frozen pre_compact snapshot");
      assert.equal(stAfterBusy.dirtySinceCursor, true, "LEASE_BUSY must preserve dirtySinceCursor");

      // Release external lease -> next turn/end retries frozen snapshot with exact original text!
      await extClient.releaseWriterLease(immediateReacquire.token);
      host.emitSessionEvent(session, { type: "turn/end", seq: 4, data: { turn: 2, reason: { kind: "stop" } } });
      await adapter.flushSession(session.id);

      assert.equal(preCompactLlmCalls, 1);
      assert.ok(seenPreCompactTexts[0]!.includes("CC2_FROZEN_LEASE_TIMEOUT_SECRET"));
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.failedFrozenCount, 0);
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.dirtySinceCursor, false);
    } finally {
      await adapter.dispose();
    }
  });

  it("CC-3: Lockless external update triggers CAS 409 CONFLICT with current record -> Fork Write Extractor merges & retries; unrecovered CONFLICT fails cleanly", async () => {
    const seeded = await store.create({
      kind: "fact",
      scope: "global",
      title: "cc3_shared_service_config",
      keywords: "cc3_shared_service_config port",
      content: "port=1940",
      force: true,
    });
    const targetId = seeded.memory!.id;

    const host = new RegressionHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      idleFlushMs: 0,
      writeExtractorMaxRounds: 5,
    });
    adapter.mount();

    try {
      const session = new RegressionSession("sess-cc3");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };
      session.push(makeUser("u-cc3-1", "Add wal=true to cc3_shared_service_config"));

      const triggerTool = host.registeredTools.get("trigger_memory_update")!;

      const parseForkToolJson = <T>(text: string): T => {
        const marker = text.indexOf("\n\n[LiteMem Fork Budget]");
        return JSON.parse(marker === -1 ? text : text.slice(0, marker)) as T;
      };

      // --- Subcase A: External writer commits between search and update -> CONFLICT + merge recovery ---
      let roundA = 0;
      let v0Observed = 0;
      let v1ObservedFromConflict = 0;
      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        roundA++;
        if (roundA === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "cc3-search",
              name: "memory_search",
              arguments: JSON.stringify({ query: "cc3_shared_service_config" }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (roundA === 2) {
          const searchMsg = options.messages.find((m) => m.role === "tool" && m.toolCallId === "cc3-search");
          const parsed = parseForkToolJson<{
            results: Array<{ memory: { id: string; updated_at: number } }>;
          }>((searchMsg!.content[0] as { text: string }).text);
          v0Observed = parsed.results[0]!.memory.updated_at;

          // Simulate lockless external MCP/CLI writer mutating the record concurrently!
          await store.update({
            id: targetId,
            content: "port=1940; host=127.0.0.1",
            source_session: "external-mcp-cli",
          });

          // Extractor attempts CAS update with stale v0
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "cc3-stale-update",
              name: "memory_update",
              arguments: JSON.stringify({
                id: targetId,
                content: "port=1940; wal=true",
                expected_updated_at: v0Observed,
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (roundA === 3) {
          // Verify structured CONFLICT + latest 'current' record was surfaced to the Fork LLM!
          const conflictMsg = options.messages.find(
            (m) => m.role === "tool" && m.toolCallId === "cc3-stale-update",
          );
          assert.ok(conflictMsg?.isError, "CAS conflict tool result must be marked isError=true");
          const conflictPayload = parseForkToolJson<{
            error: string;
            current: { id: string; content: string; updated_at: number };
          }>((conflictMsg!.content[0] as { text: string }).text);
          assert.equal(conflictPayload.error, "CONFLICT");
          assert.equal(conflictPayload.current.id, targetId);
          assert.equal(conflictPayload.current.content, "port=1940; host=127.0.0.1");
          assert.ok(conflictPayload.current.updated_at > v0Observed);
          v1ObservedFromConflict = conflictPayload.current.updated_at;

          // Merge external change with our own change and retry with current.updated_at!
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "cc3-merged-update",
              name: "memory_update",
              arguments: JSON.stringify({
                id: targetId,
                content: `${conflictPayload.current.content}; wal=true`,
                expected_updated_at: v1ObservedFromConflict,
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Merged after conflict." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const resA = (await triggerTool.execute({}, { agent })) as WriteExtractionSummary;
      assert.equal(resA.status, "completed");
      assert.deepEqual(resA.updatedIds, [targetId]);
      assert.equal(store.getById(targetId)?.content, "port=1940; host=127.0.0.1; wal=true");
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex, 1);

      // --- Subcase B: Unrecovered CONFLICT followed by stop fails without advancing cursor ---
      session.push(makeUser("u-cc3-2", "Second change that stops without recovering conflict"));
      let roundB = 0;
      host.llmHandler = async function* (): AsyncIterable<DshStreamChunk> {
        roundB++;
        if (roundB === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "cc3-unrecovered-conflict",
              name: "memory_update",
              arguments: JSON.stringify({
                id: targetId,
                content: "stale overwrite attempt",
                expected_updated_at: v0Observed, // stale!
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Giving up." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const resB = (await triggerTool.execute({}, { agent })) as WriteExtractionSummary;
      assert.equal(resB.status, "error", "Unrecovered CAS CONFLICT must fail extraction");
      assert.equal(
        adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex,
        1,
        "Cursor must NOT advance past message #1 on unrecovered CONFLICT",
      );
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.dirtySinceCursor, true);
      assert.equal(store.getById(targetId)?.content, "port=1940; host=127.0.0.1; wal=true");
    } finally {
      await adapter.dispose();
    }
  });

  it("CC-4: DSH Fork Write Extractor immediately aborts on Writer Lease loss (tool 409 LEASE_EXPIRED & heartbeat 404), preserving cursor, dirty state, and frozen pre_compact snapshot", async () => {
    const localStore = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const localLeaseManager = new WriterLeaseManager({ minTtlMs: 40 });
    const localServer = await startHttpServer(localStore, {
      host: "127.0.0.1",
      port: 0,
      leaseManager: localLeaseManager,
    });
    const localUrl = localServer.url;
    const extClient = new LiteMemClient({ baseUrl: localUrl });

    const host = new RegressionHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl: localUrl,
      idleFlushMs: 0,
      writeExtractorMaxRounds: 4,
      writerLeaseTtlMs: 80,
      writerLeaseWaitMs: 2000,
    });
    adapter.mount();

    try {
      const session = new RegressionSession("sess-cc4");
      const agent = makeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.headerSnapshot = {
        config: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
        tools: host.ctx.tools!.getAll!().map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      };
      await host.emitSerial("agent/created", { agent, source: "startup" });

      // --- Subcase A: Tool call receives real HTTP 409 LEASE_EXPIRED -> extractor aborts immediately (no Round 2!) ---
      // Simulate stalled heartbeat so Writer A's 80ms lease genuinely expires on the server before memory_create executes.
      const origRenew = adapter.client.renewWriterLease.bind(adapter.client);
      let suppressRenew = true;
      let capturedTokenB: string | null = null;
      adapter.client.renewWriterLease = async (token: string, ttlMs?: number, signal?: AbortSignal) => {
        if (suppressRenew) {
          return { ok: true, token, owner: "suppressed", expires_at: Date.now() + 1000 };
        }
        return origRenew(token, ttlMs, signal);
      };

      session.push(makeUser("u-cc4-a", "Remember cc4 lease loss tool test"));
      let roundsA = 0;
      let takeoverTokenA: string | null = null;
      host.llmHandler = async function* (): AsyncIterable<DshStreamChunk> {
        roundsA++;
        if (roundsA === 1) {
          // Wait for Writer A's 80ms lease to genuinely expire on the server, then external Writer B acquires it!
          const bLease = await extClient.acquireWriterLease({
            owner: "external-writer-b-subA",
            ttl_ms: 2000,
            wait_ms: 1000,
          });
          takeoverTokenA = bLease.token;
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "cc4-stale-create",
              name: "memory_create",
              arguments: JSON.stringify({
                kind: "fact",
                scope: "global",
                title: "CC4 zombie create",
                content: "Must be fenced off by LEASE_EXPIRED.",
                force: true,
              }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Should never reach round 2" };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      const resA = (await triggerTool.execute({}, { agent })) as WriteExtractionSummary;

      assert.equal(resA.status, "error");
      assert.equal(resA.error, "LEASE_EXPIRED");
      assert.equal(roundsA, 1, "Extractor must abort immediately after LEASE_EXPIRED without entering Round 2");
      assert.equal(resA.createdIds.length, 0);
      assert.equal(localStore.health().active_memories, 0, "Zero DB writes allowed after lease loss");
      assert.equal(
        adapter.getSessionState(session.id)!.writeExtractor.cursorMessageIndex,
        0,
        "Cursor must NOT advance after LEASE_EXPIRED",
      );
      assert.equal(
        adapter.getSessionState(session.id)!.writeExtractor.dirtySinceCursor,
        true,
        "dirtySinceCursor must stay true for retry after LEASE_EXPIRED",
      );

      if (takeoverTokenA) {
        await extClient.releaseWriterLease(takeoverTokenA);
      }

      // --- Subcase B: Real HTTP 404 LEASE_NOT_FOUND on heartbeat renewWriterLease during frozen pre_compact LLM thinking ---
      suppressRenew = false;
      const origAcquire = adapter.client.acquireWriterLease.bind(adapter.client);
      adapter.client.acquireWriterLease = async (params, signal) => {
        const res = await origAcquire(params, signal);
        capturedTokenB = res.token;
        return res;
      };
      adapter.client.renewWriterLease = origRenew;

      const preMsg = makeUser("u-cc4-pre", "CC4_HEARTBEAT_LEASE_LOSS_FROZEN_SECRET");
      session.push(preMsg);
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 1,
        data: preMsg as unknown as Record<string, unknown>,
      });

      let preCompactAttempts = 0;
      let llmSignalAbortedByHeartbeat = false;
      const seenTexts: string[] = [];

      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        const text = options.messages
          .map((m) => (m.content[0] as { text?: string })?.text ?? "")
          .join("\n");
        if (!text.includes("Trigger reason: pre_compact")) {
          yield { type: "text-delta", index: 0, text: "ok" };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        preCompactAttempts++;
        seenTexts.push(text);
        if (preCompactAttempts === 1) {
          // Revoke the server-side lease so the next real HTTP POST /v1/writer-lease/:token/renew returns 404 LEASE_NOT_FOUND!
          assert.ok(capturedTokenB);
          localLeaseManager.release(capturedTokenB);
          await new Promise<void>((resolve) => {
            if (options.signal?.aborted) {
              llmSignalAbortedByHeartbeat = true;
              resolve();
              return;
            }
            options.signal?.addEventListener(
              "abort",
              () => {
                llmSignalAbortedByHeartbeat = true;
                resolve();
              },
              { once: true },
            );
          });
          yield { type: "finish", reason: { kind: "aborted" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "Saved." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      host.emitSessionEvent(session, { type: "compaction/start", seq: 2, data: {} });
      session.messages = [makeUser("compact-cc4", "Compacted summary")];
      host.emitSessionEvent(session, {
        type: "compaction/end",
        seq: 3,
        data: { compactionId: "cmp-cc4", turn: 1 },
      });
      await adapter.flushSession(session.id);

      assert.equal(preCompactAttempts, 1);
      assert.equal(llmSignalAbortedByHeartbeat, true, "Real HTTP 404 heartbeat MUST abort in-flight Fork LLM immediately");
      assert.equal(
        adapter.getSessionState(session.id)!.writeExtractor.failedFrozenCount,
        1,
        "Frozen pre_compact snapshot MUST be retained after heartbeat lease loss",
      );
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.dirtySinceCursor, true);

      // Next turn/end retries the retained frozen snapshot and succeeds!
      let retryRound = 0;
      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        const text = options.messages
          .map((m) => (m.content[0] as { text?: string })?.text ?? "")
          .join("\n");
        if (text.includes("Trigger reason: pre_compact")) {
          retryRound++;
          if (retryRound === 1) {
            seenTexts.push(text);
            yield {
              type: "block-end",
              index: 0,
              block: {
                type: "tool-call",
                id: "cc4-retry-create",
                name: "memory_create",
                arguments: JSON.stringify({
                  kind: "fact",
                  scope: "global",
                  title: "CC4 recovered frozen secret",
                  content: "CC4_HEARTBEAT_LEASE_LOSS_FROZEN_SECRET persisted on retry.",
                  force: true,
                }),
              },
            };
            yield { type: "finish", reason: { kind: "tool-calls" } };
            return;
          }
        }
        yield { type: "text-delta", index: 0, text: "Saved." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      host.emitSessionEvent(session, { type: "turn/end", seq: 4, data: { turn: 2, reason: { kind: "stop" } } });
      await adapter.flushSession(session.id);

      assert.equal(retryRound, 2);
      assert.ok(seenTexts[1]!.includes("CC4_HEARTBEAT_LEASE_LOSS_FROZEN_SECRET"));
      assert.equal(adapter.getSessionState(session.id)!.writeExtractor.failedFrozenCount, 0);
      assert.equal(localStore.health().active_memories, 1);
    } finally {
      await adapter.dispose();
      await localServer.close();
      localStore.close();
    }
  });
});
