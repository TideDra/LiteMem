import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  DEFAULT_SKILL_ASSETS_PLACEHOLDER,
  formatSkillAssetsPlaceholder,
  resolveConfig,
  resolveDefaultSkillAssetsDir,
} from "../../../src/config.ts";
import { startHttpServer, type StartedServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import * as plugin from "../index.ts";
import {
  apply,
  buildReadWatcherPrompt,
  buildWriteExtractorPrompt,
  canonicalizeGitRemoteUrl,
  createAdapterAssistantMessage,
  createAdapterUserMessage,
  DEFAULT_LITEMEM_DSH_CONFIG,
  evaluateToolAccess,
  executeLiteMemForkTool,
  extractAlreadySurfacedIds,
  formatForkRoundBudgetNotice,
  formatRelativeAge,
  LiteMemClient,
  LiteMemDshAdapter,
  MS_PER_DAY,
  parseSelectedIdsJson,
  renderBootstrapBlock,
  renderMemoryVerbatim,
  renderRecallBlock,
  resolveAdapterConfig,
  runForkLlmLoop,
  UNIFIED_FIVE_TOOL_SCHEMAS,
  type DshAgentLike,
  type DshContextLike,
  type DshEpochHeader,
  type DshGenerateOptions,
  type DshLlmLike,
  type DshMessage,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshPreToolDecision,
  type DshSessionEvent,
  type DshSessionLike,
  type DshStreamChunk,
  type DshToolDefinition,
  type DshToolExecution,
  type DshToolSchema,
  type MemoryRecord,
  type WriteExtractionSummary,
} from "../index.ts";

// ---------------------------------------------------------------------------
// Isolated Fake DSH Cordis Host (Zero impact on live ~/.dsh/profiles/web/)
// ---------------------------------------------------------------------------

type ListenerEntry = {
  fn: (...args: any[]) => any;
  prepend: boolean;
};

class FakeDshHost {
  readonly registeredTools = new Map<string, DshToolDefinition>();
  readonly listeners = new Map<string, ListenerEntry[]>();
  readonly effectDisposers: Array<() => unknown> = [];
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
      const invokeTerminal = (): AsyncIterable<DshStreamChunk> => {
        this.llmCalls.push(options);
        return this.llmHandler(options);
      };
      const entries = this.listeners.get("llm/stream") ?? [];
      let chain: () => AsyncIterable<DshStreamChunk> = invokeTerminal;
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i]!;
        const next = chain;
        chain = () => entry.fn(options, next) as AsyncIterable<DshStreamChunk>;
      }
      return chain();
    },
  };

  readonly ctx: DshContextLike = {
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
    logger: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
    on: (event: string, fn: (...args: any[]) => any, opts?: { prepend?: boolean }) => {
      const list = this.listeners.get(event) ?? [];
      const entry: ListenerEntry = { fn, prepend: Boolean(opts?.prepend) };
      if (entry.prepend) list.unshift(entry);
      else list.push(entry);
      this.listeners.set(event, list);
      return () => {
        const cur = this.listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(entry);
        if (idx !== -1) cur.splice(idx, 1);
      };
    },
    effect: (cb: () => (() => unknown) | void) => {
      const disposer = cb();
      if (typeof disposer === "function") this.effectDisposers.push(disposer);
      return () => {};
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
    for (const entry of [...(this.listeners.get(event) ?? [])]) {
      await entry.fn(payload);
    }
  }

  emitSessionEvent(session: DshSessionLike, event: DshSessionEvent): void {
    for (const entry of [...(this.listeners.get("session/event") ?? [])]) {
      entry.fn(session, event);
    }
  }

  async runPreStep(payload: DshPreStepPayload): Promise<DshPreStepDecision> {
    const entries = [...(this.listeners.get("agent/pre-step") ?? [])];
    let chain = async (): Promise<DshPreStepDecision> => ({
      kind: "enter",
      messages: [...payload.messages],
    });
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      const next = chain;
      chain = () => entry.fn(payload, next) as Promise<DshPreStepDecision>;
    }
    return chain();
  }

  async runPreExecute(exec: DshToolExecution): Promise<DshPreToolDecision> {
    const entries = [...(this.listeners.get("tools/pre-execute") ?? [])];
    let chain = async (): Promise<DshPreToolDecision> => ({ kind: "allow" });
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      const next = chain;
      chain = () => entry.fn(exec, next) as Promise<DshPreToolDecision>;
    }
    return chain();
  }
}

class FakeSession implements DshSessionLike {
  readonly id: string;
  readonly header: { cwd?: string; origin?: string };
  seq = 0;
  messages: DshMessage[] = [];
  headerSnapshot: DshEpochHeader | undefined;

  constructor(id: string, cwd?: string, origin?: string) {
    this.id = id;
    this.header = { ...(cwd ? { cwd } : {}), ...(origin ? { origin } : {}) };
  }

  deriveMessages(): readonly DshMessage[] {
    return [...this.messages];
  }

  requestHeader(): DshEpochHeader | undefined {
    return this.headerSnapshot;
  }

  pushMessage(msg: DshMessage): void {
    this.messages.push(msg);
    this.seq++;
  }
}

function makeFakeAgent(
  host: FakeDshHost,
  session: FakeSession,
  opts: { provider: string; model: string; reasoningEffort?: string; status?: "idle" | "running" },
): DshAgentLike & { injected: DshMessage[] } {
  const injected: DshMessage[] = [];
  return {
    id: session.id,
    status: opts.status ?? "idle",
    options: {
      provider: opts.provider,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
    },
    session,
    model: {
      current: () => ({
        provider: opts.provider,
        model: opts.model,
        ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
      }),
    },
    ctx: host.ctx,
    injected,
    inject(msg: DshMessage) {
      injected.push(msg);
      session.pushMessage(msg);
    },
  };
}

function makeHumanMessage(id: string, text: string): DshMessage {
  return {
    id,
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "user" },
  };
}

function streamFromScript(
  turns: Array<{
    text?: string;
    toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
    replayState?: unknown;
    delayMs?: number;
  }>,
): (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk> {
  let cursor = 0;
  return async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
    const spec = turns[Math.min(cursor++, turns.length - 1)]!;
    if (spec.delayMs && spec.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, spec.delayMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(options.signal?.reason ?? new Error("aborted"));
        };
        if (options.signal?.aborted) {
          onAbort();
          return;
        }
        options.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    options.signal?.throwIfAborted();
    let idx = 0;
    if (spec.text !== undefined) {
      yield { type: "text-delta", index: idx, text: spec.text };
      yield { type: "block-end", index: idx, block: { type: "text", text: spec.text } };
      idx++;
    }
    for (const tc of spec.toolCalls ?? []) {
      const argStr = JSON.stringify(tc.args);
      yield { type: "tool-call-delta", index: idx, id: tc.id, name: tc.name, argumentsDelta: argStr };
      yield {
        type: "block-end",
        index: idx,
        block: { type: "tool-call", id: tc.id, name: tc.name, arguments: argStr },
      };
      idx++;
    }
    yield {
      type: "finish",
      reason: { kind: spec.toolCalls?.length ? "tool-calls" : "stop" },
      ...(spec.replayState !== undefined ? { replayState: spec.replayState } : {}),
    };
  };
}

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------

describe("LiteMem DSH Adapter (adapters/dsh/)", () => {
  let tmpDir: string;
  let store: MemoryStore;
  let server: StartedServer;
  let baseUrl: string;
  const fixedNow = Date.UTC(2026, 11, 16, 12, 0, 0);

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "litemem-dsh-adapter-test-"));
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

  it("1. Exports DSH Cordis plugin contract & registers all 5 unified tools in Node 26 ESM", async () => {
    assert.equal(plugin.name, "litemem-memory");
    assert.deepEqual([...plugin.inject], ["agents", "sessions", "tools", "llm"]);
    assert.equal(canonicalizeGitRemoteUrl("git@github.com:example/LiteMem.git"), "github.com/example/LiteMem");
    assert.equal(
      canonicalizeGitRemoteUrl("https://user:secret@github.com/example/LiteMem.git"),
      "github.com/example/LiteMem",
    );

    const host = new FakeDshHost();
    const adapter = apply(host.ctx, { baseUrl });
    try {
      const names = [...host.registeredTools.keys()].sort();
      assert.deepEqual(names, [
        "memory_create",
        "memory_delete",
        "memory_get",
        "memory_search",
        "memory_update",
        "session_search",
        "trigger_memory_update",
      ]);
      assert.equal(adapter.config.enableReminder, false);
      assert.equal(adapter.config.forkReasoningPolicy, "inherit_main_effort");
    } finally {
      await adapter.dispose();
    }
    assert.equal(host.registeredTools.size, 0, "dispose() must unregister all tools");
  });

  it("2. Enforces strict 3-role Single-Writer hard interception across Main, Read Watcher, and Write Extractor", async () => {
    const host = new FakeDshHost();
    const adapter = new LiteMemDshAdapter(host.ctx, { baseUrl });
    adapter.mount();
    try {
      // Role A: Main Agent
      assert.equal((await host.runPreExecute({ name: "memory_search", arguments: {} })).kind, "allow");
      assert.equal((await host.runPreExecute({ name: "session_search", arguments: {} })).kind, "allow");
      assert.equal((await host.runPreExecute({ name: "trigger_memory_update", arguments: {} })).kind, "allow");
      assert.equal((await host.runPreExecute({ name: "bash", arguments: {} })).kind, "allow");

      for (const writeTool of ["memory_create", "memory_update", "memory_delete"] as const) {
        const decision = await host.runPreExecute({ name: writeTool, arguments: {} });
        assert.equal(decision.kind, "deny", `Main must deny ${writeTool}`);
        assert.match(decision.reason, /trigger_memory_update/u);

        // Defense-in-depth inside execute() itself
        const def = host.registeredTools.get(writeTool)!;
        await assert.rejects(() => def.execute({}, {}), /trigger_memory_update/u);
      }

      // Role B: Fork Read Watcher
      assert.equal(evaluateToolAccess("fork_read_watcher", "memory_search").allowed, true);
      for (const blocked of [
        "session_search",
        "trigger_memory_update",
        "memory_create",
        "memory_update",
        "memory_delete",
        "bash",
        "read_file",
      ]) {
        assert.equal(
          evaluateToolAccess("fork_read_watcher", blocked).allowed,
          false,
          `fork_read_watcher must block ${blocked}`,
        );
      }

      // Role C: Fork Write Extractor
      for (const allowed of ["memory_search", "memory_create", "memory_update", "memory_delete"]) {
        assert.equal(
          evaluateToolAccess("fork_write_extractor", allowed).allowed,
          true,
          `fork_write_extractor must allow ${allowed}`,
        );
      }
      for (const blocked of ["session_search", "trigger_memory_update", "bash", "read_file", "edit_file"]) {
        assert.equal(
          evaluateToolAccess("fork_write_extractor", blocked).allowed,
          false,
          `fork_write_extractor must block ${blocked}`,
        );
      }

      // Runtime enforcement via executeLiteMemForkTool
      const client = new LiteMemClient({ baseUrl });
      const deniedReadWrite = await executeLiteMemForkTool({
        role: "fork_read_watcher",
        toolName: "memory_create",
        args: { kind: "fact", title: "x", content: "y" },
        client,
        defaultScope: "global",
        sessionId: "sess-gate",
      });
      assert.equal(deniedReadWrite.ok, false);

      const deniedWriteHost = await executeLiteMemForkTool({
        role: "fork_write_extractor",
        toolName: "bash",
        args: { command: "echo hi" },
        client,
        defaultScope: "global",
        sessionId: "sess-gate",
      });
      assert.equal(deniedWriteHost.ok, false);
    } finally {
      await adapter.dispose();
    }
  });

  it("3. Renders verbatim memory content with relative age & staleness warnings (never on preference) and derives already_surfaced live", () => {
    const baseRecord: MemoryRecord = {
      id: "mem_001",
      kind: "experience",
      scope: "repo:github.com/example/LiteMem",
      title: "SQLite WAL atomic cleanup",
      applies_when: "Changing memory status to superseded or deleted",
      content: "Delete FTS5 and embedding rows inside the exact same transaction.",
      keywords: "sqlite wal fts5",
      origin: "agent",
      pinned: false,
      status: "active",
      superseded_by: null,
      content_hash: "h1",
      source_session: "s1",
      created_at: fixedNow,
      updated_at: fixedNow,
      last_confirmed_at: fixedNow - 3 * 3600 * 1000, // 3h ago -> today
    };

    // Today (<24h): age="today", source_session exposed, NO staleness notice
    const todayText = renderMemoryVerbatim(baseRecord, fixedNow);
    assert.match(todayText, /age="today"/u);
    assert.match(todayText, /source_session="s1"/u);
    assert.doesNotMatch(todayText, /Staleness notice/u);
    assert.ok(todayText.includes(baseRecord.content));

    // Empty source_session omits attribute cleanly
    const noSessionText = renderMemoryVerbatim({ ...baseRecord, source_session: "" }, fixedNow);
    assert.doesNotMatch(noSessionText, /source_session=/u);

    // Yesterday (>24h): age="yesterday", WITH staleness notice
    const yesterdayRec: MemoryRecord = {
      ...baseRecord,
      id: "mem_002",
      kind: "fact",
      last_confirmed_at: fixedNow - Math.floor(1.3 * MS_PER_DAY),
    };
    const yText = renderMemoryVerbatim(yesterdayRec, fixedNow);
    assert.match(yText, /age="yesterday"/u);
    assert.match(yText, /Staleness notice/u);

    // 5 days ago: age="5 days ago", WITH staleness notice
    const oldRec: MemoryRecord = {
      ...baseRecord,
      id: "mem_003",
      last_confirmed_at: fixedNow - 5 * MS_PER_DAY,
    };
    const oldText = renderMemoryVerbatim(oldRec, fixedNow);
    assert.match(oldText, /age="5 days ago"/u);
    assert.match(oldText, /Staleness notice/u);
    assert.equal(formatRelativeAge(oldRec.last_confirmed_at, fixedNow).label, "5 days ago");

    // Preference (even 30 days old): NEVER adds staleness notice!
    const prefRec: MemoryRecord = {
      ...baseRecord,
      id: "pref_001",
      kind: "preference",
      last_confirmed_at: fixedNow - 30 * MS_PER_DAY,
    };
    const prefText = renderMemoryVerbatim(prefRec, fixedNow);
    assert.match(prefText, /source_session="s1"/u);
    assert.doesNotMatch(prefText, /Staleness notice/u);
    assert.doesNotMatch(prefText, /age=/u);

    // Bootstrap title_map also exposes source_session when present
    const bootRendered = renderBootstrapBlock(
      {
        scope: baseRecord.scope,
        preferences: [prefRec],
        title_map: [
          {
            id: baseRecord.id,
            kind: baseRecord.kind,
            scope: baseRecord.scope,
            title: baseRecord.title,
            applies_when: baseRecord.applies_when,
            source_session: "sess-origin-42",
            updated_at: fixedNow,
          },
        ],
        included_ids: [prefRec.id],
        title_map_ids: [baseRecord.id],
        estimated_tokens: 100,
        truncated: false,
      },
      fixedNow,
    );
    assert.ok(bootRendered?.startsWith(`<litemem-bootstrap scope="${baseRecord.scope}">\n`));
    assert.ok(!bootRendered?.includes('ids="'));
    assert.ok(bootRendered?.includes('source_session="s1"'));
    assert.ok(bootRendered?.includes("source_session=sess-origin-42"));

    // Live already_surfaced extraction derives strictly from <litemem-memory id="..."> tags:
    // rendered bootstrap preferences and recall items ARE surfaced, while title_map bullets
    // (including overflowed `[preference]` entries) are NOT.
    const overflowPrefId = "pref_overflow_002";
    const bootWithOverflowPref = renderBootstrapBlock(
      {
        scope: baseRecord.scope,
        preferences: [prefRec],
        title_map: [
          {
            id: overflowPrefId,
            kind: "preference",
            scope: baseRecord.scope,
            title: "Overflowed preference downgraded to title_map",
            applies_when: "running evals",
            source_session: "sess-origin-42",
            updated_at: fixedNow,
          },
          {
            id: baseRecord.id,
            kind: baseRecord.kind,
            scope: baseRecord.scope,
            title: baseRecord.title,
            applies_when: baseRecord.applies_when,
            source_session: "sess-origin-42",
            updated_at: fixedNow,
          },
        ],
        included_ids: [prefRec.id],
        title_map_ids: [overflowPrefId, baseRecord.id],
        estimated_tokens: 140,
        truncated: true,
      },
      fixedNow,
    );
    assert.ok(bootWithOverflowPref?.includes(`- [preference] (${overflowPrefId},`));

    const preCompactMessages: DshMessage[] = [
      createAdapterUserMessage(bootWithOverflowPref!, "instructions"),
      createAdapterUserMessage(`<litemem-recall source="recall">\n${oldText}\n</litemem-recall>`, "recall"),
    ];
    assert.deepEqual(extractAlreadySurfacedIds(preCompactMessages).sort(), [
      "mem_003",
      "pref_001",
    ]);
    assert.ok(
      !extractAlreadySurfacedIds(preCompactMessages).includes(overflowPrefId),
      "overflowed preference title_map bullet entry must NOT be marked as already surfaced",
    );
    assert.ok(
      !extractAlreadySurfacedIds(preCompactMessages).includes(baseRecord.id),
      "title_map bullet entry must NOT be marked as already surfaced",
    );

    const postCompactMessages: DshMessage[] = [
      createAdapterUserMessage("Compacted conversation summary without old tags.", "notice"),
    ];
    assert.deepEqual(extractAlreadySurfacedIds(postCompactMessages), []);

    // parseSelectedIdsJson handles raw, fenced, and deduplicates
    assert.deepEqual(
      parseSelectedIdsJson('```json\n{"selected_ids":["a1","b2","a1"]}\n```'),
      ["a1", "b2"],
    );
  });

  it("4. Runs end-to-end Bootstrap, Recall (live already_surfaced), and Post-Compaction reset against temp LiteMem server", async () => {
    const scope = "global";
    const pref = await store.create({
      kind: "preference",
      scope,
      title: "Strict process-group cleanup",
      content: "Always clean up spawned subprocesses by process group to prevent orphan workers.",
      keywords: "process group cleanup orphan",
      origin: "user",
      pinned: true,
    });
    const exp = await store.create({
      kind: "experience",
      scope,
      title: "Copilot-api embeddings require array input",
      applies_when: "Calling POST /v1/embeddings on localhost:4141",
      content: "Always send input as string[] rather than bare string when calling copilot-api embeddings.",
      keywords: "copilot-api embeddings localhost 4141 input array",
      origin: "agent",
    });
    // Backdate experience last_confirmed_at to 4 days ago directly via DB update? Use fixedNow + 4 days instead!
    const fourDaysLater = Date.now() + 4 * MS_PER_DAY;

    const host = new FakeDshHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      recallMode: "heuristic",
      now: () => fourDaysLater,
    });
    adapter.mount();

    try {
      const session = new FakeSession("sess-read-1");
      const agent = makeFakeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });

      // Layer 1: agent/created -> /v1/bootstrap
      await host.emitSerial("agent/created", { agent, source: "startup" });
      assert.equal(agent.injected.length, 1, "Bootstrap message should be injected on idle agent/created");
      const bootText = (agent.injected[0]!.content[0] as { text: string }).text;
      assert.ok(bootText.startsWith('<litemem-bootstrap scope="global">\n'));
      assert.ok(!bootText.includes('ids="'));
      assert.ok(bootText.includes(pref.memory!.id));
      assert.ok(bootText.includes(pref.memory!.content));

      // Layer 2: first user message -> /v1/recall surfaces experience (with staleness warning), excludes pref
      const u1 = makeHumanMessage("u1", "How should we call copilot-api embeddings on localhost 4141?");
      const step1 = await host.runPreStep({
        agent,
        messages: [u1],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(step1.kind, "enter");
      assert.equal(step1.messages.length, 2, "Expected user message + recall message");
      const recallText1 = (step1.messages[1]!.content[0] as { text: string }).text;
      assert.ok(recallText1.includes(exp.memory!.id));
      assert.ok(recallText1.includes(exp.memory!.content));
      assert.match(recallText1, /4 days ago/u);
      assert.match(recallText1, /Staleness notice/u);
      assert.ok(!recallText1.includes(pref.memory!.id), "Preference already in bootstrap must be excluded");

      // Commit step1 messages into live session surface
      for (const m of step1.messages) session.pushMessage(m);

      // Same query on Turn 2 -> already_surfaced derived live from messages excludes exp.id!
      const u2 = makeHumanMessage("u2", "Remind me about copilot-api embeddings localhost 4141 input array");
      const step2 = await host.runPreStep({
        agent,
        messages: [u2],
        turn: 2,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(step2.kind, "enter");
      assert.equal(step2.messages.length, 1, "Already-surfaced experience must NOT be re-injected before compaction");

      // Compaction replaces history with summary -> compaction/end re-bootstraps & resets already_surfaced!
      session.messages = [
        createAdapterUserMessage("Compacted session summary.", "notice"),
      ];
      host.emitSessionEvent(session, { type: "compaction/end", seq: 10, data: {} });
      // Allow async post-compaction bootstrap fetch to settle
      await new Promise((r) => setTimeout(r, 60));
      assert.ok(
        session.messages.some((m) =>
          (m.content[0] as { text?: string })?.text?.includes("<litemem-bootstrap"),
        ),
        "Post-compaction must re-inject /v1/bootstrap",
      );

      // Now the experience CAN be recalled again because compaction reset live already_surfaced!
      const u3 = makeHumanMessage("u3", "Check copilot-api embeddings localhost 4141 input array");
      const step3 = await host.runPreStep({
        agent,
        messages: [u3],
        turn: 3,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(step3.kind, "enter");
      assert.equal(step3.messages.length, 2, "Post-compaction recall must surface experience again");
      assert.ok(
        (step3.messages[1]!.content[0] as { text: string }).text.includes(exp.memory!.id),
      );
    } finally {
      await adapter.dispose();
    }
  });

  it("5. Runs Mid-Turn Fork Read Watcher (K-step & error triggers, KV-cache invariance, whitelist verbatim rendering, recentTools suppression)", async () => {
    const pitfall = await store.create({
      kind: "experience",
      scope: "global",
      title: "Avoid SQLITE_BUSY by serializing writes through WriteQueue",
      applies_when: "Concurrent writes hit SQLite WAL",
      content: "Route every SQLite write through the FIFO WriteQueue mutex to eliminate SQLITE_BUSY errors.",
      keywords: "sqlite_busy writequeue mutex wal",
      origin: "agent",
    });

    const host = new FakeDshHost();
    host.registerHostTools([
      {
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
      {
        name: "bash",
        description: "Run bash command",
        parameters: { type: "object", properties: { command: { type: "string" } } },
      },
    ]);

    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      sidecarMode: "fork", // explicitly verify shared-prefix Fork KV-cache invariance
      readWatcherStepInterval: 2, // small K for fast test
      now: () => Date.now() + 2 * MS_PER_DAY,
    });
    adapter.mount();

    try {
      const session = new FakeSession("sess-watcher-1");
      const agent = makeFakeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
        status: "running",
      });

      const allUnifiedTools: DshToolSchema[] = host.ctx.tools!.getAll!().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      assert.equal(
        allUnifiedTools.length,
        9,
        "2 host tools + 6 LiteMem tools + session_search",
      );

      const systemMsg: DshMessage = {
        id: "sys-1",
        role: "system",
        content: [{ type: "text", text: "System prompt for LiteMem KV-cache invariance test." }],
        source: { kind: "system-prompt" },
      };
      const assistantWithReplay: DshMessage = {
        id: "asst-1",
        role: "assistant",
        content: [{ type: "text", text: "Checking database write path." }],
        source: {
          kind: "model",
          provider: "github-copilot-live",
          model: "gemini-4-neon",
          replayState: { response: { reasoning_opaque: "opaque-sig-abc123" } },
        },
      };
      session.pushMessage(systemMsg);
      session.pushMessage(makeHumanMessage("u-main", "Debug SQLITE_BUSY error in WAL mode"));
      session.pushMessage(assistantWithReplay);

      await host.emitSerial("agent/created", { agent, source: "startup" });
      host.emitSessionEvent(session, { type: "turn/start", seq: 1, data: { turn: 1 } });

      // Simulate one Main Agent llm/stream call so adapter captures exact Main request snapshot
      host.llmHandler = streamFromScript([{ text: "Running tools." }]);
      for await (const _chunk of host.llm.stream({
        provider: "github-copilot-live",
        model: "gemini-4-neon",
        reasoningEffort: "high",
        messages: [...session.deriveMessages()],
        tools: allUnifiedTools,
        sessionId: session.id,
      })) {
        // consume
      }
      assert.equal(host.llmCalls.length, 1);

      // Now arm Fork Read Watcher script:
      // Round 1: tries both allowed `memory_search` AND forbidden `memory_create` + `bash`!
      // Round 2: returns selected_ids containing BOTH real pitfall ID and a hallucinated ID!
      host.llmHandler = streamFromScript([
        {
          toolCalls: [
            { id: "fc1", name: "memory_search", args: { query: "SQLITE_BUSY WriteQueue" } },
            {
              id: "fc2",
              name: "memory_create",
              args: { kind: "fact", title: "Forbidden", content: "Must never be created" },
            },
            { id: "fc3", name: "bash", args: { command: "rm -rf /nope" } },
          ],
        },
        {
          text: JSON.stringify({
            selected_ids: [pitfall.memory!.id, "hallucinated_fake_id_999"],
          }),
        },
      ]);

      // Emit 1 successful tool (`read_file`) then 1 tool error (`bash`) -> immediate error-triggered watcher!
      host.emitSessionEvent(session, {
        type: "tool/call",
        seq: 2,
        data: { turn: 1, step: 1, callId: "c1", name: "read_file", arguments: "{}" },
      });
      host.emitSessionEvent(session, {
        type: "tool/result",
        seq: 3,
        data: {
          turn: 1,
          step: 1,
          message: { id: "tr1", role: "tool", callId: "c1", isError: false, content: [{ type: "text", text: "ok" }] },
        },
      });
      host.emitSessionEvent(session, {
        type: "tool/call",
        seq: 4,
        data: { turn: 1, step: 1, callId: "c2", name: "bash", arguments: "{}" },
      });
      host.emitSessionEvent(session, {
        type: "tool/result",
        seq: 5,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: "tr2",
            role: "tool",
            callId: "c2",
            isError: true,
            content: [{ type: "text", text: "Error: SQLITE_BUSY database is locked" }],
          },
          error: { name: "Error", code: "TOOL_FAILED", reason: "SQLITE_BUSY database is locked" },
        },
      });

      await adapter.flushSession(session.id);

      // Verify KV-cache prefix invariance on the Fork Read Watcher LLM call!
      const forkCall1 = host.llmCalls[1]!;
      assert.equal(forkCall1.purpose, "litemem-fork-read-watcher");
      assert.equal(forkCall1.provider, "github-copilot-live");
      assert.equal(forkCall1.model, "gemini-4-neon");
      assert.equal(
        forkCall1.reasoningEffort,
        "high",
        "Fork MUST inherit main reasoningEffort='high' (never downgrade to low)",
      );
      assert.equal(forkCall1.sessionId, session.id);
      assert.deepEqual(forkCall1.tools, allUnifiedTools, "Fork MUST preserve byte-identical tools[]");
      assert.deepEqual(
        forkCall1.messages.slice(0, 3),
        session.deriveMessages().slice(0, 3),
        "Fork MUST preserve leading system prompt & assistant replayState verbatim",
      );

      // Verify recentSuccessfulTools suppression & failed tool context in watcher prompt
      const watcherPrompt = (forkCall1.messages.at(-1)!.content[0] as { text: string }).text;
      assert.match(watcherPrompt, /read_file/u);
      assert.match(watcherPrompt, /SUPPRESS basic usage/u);
      assert.match(watcherPrompt, /SQLITE_BUSY/u);

      // Verify forbidden tool calls (`memory_create`, `bash`) were blocked and NEVER created in SQLite
      const forkCall2 = host.llmCalls[2]!;
      const toolResultTexts = forkCall2.messages
        .filter((m) => m.role === "tool")
        .map((m) => ({ isError: m.isError, text: (m.content[0] as { text: string }).text }));
      assert.equal(toolResultTexts[0]?.isError, false, "memory_search should succeed");
      assert.equal(toolResultTexts[1]?.isError, true, "memory_create must be denied in Read Watcher");
      assert.equal(toolResultTexts[2]?.isError, true, "bash must be denied in Read Watcher");
      const checkForbidden = await store.search({ query: "Must never be created" });
      assert.equal(checkForbidden.results.length, 0);

      // Next pre-step in the SAME turnEpoch consumes verbatim pitfall & drops hallucinated ID!
      const nextStep = await host.runPreStep({
        agent,
        messages: [],
        turn: 1,
        step: 2,
        signal: new AbortController().signal,
      });
      assert.equal(nextStep.kind, "enter");
      const watcherMsg = nextStep.messages.find((m) =>
        (m.content[0] as { text?: string })?.text?.includes('source="fork-watcher"'),
      );
      assert.ok(watcherMsg, "Expected fork-watcher verbatim injection on next pre-step of same turn");
      const watcherText = (watcherMsg!.content[0] as { text: string }).text;
      assert.ok(watcherText.includes(pitfall.memory!.id));
      assert.ok(watcherText.includes(pitfall.memory!.content), "Must render verbatim stored content");
      assert.ok(!watcherText.includes("hallucinated_fake_id_999"), "Hallucinated ID must be rejected by whitelist");
      assert.match(watcherText, /2 days ago/u);
      assert.match(watcherText, /Staleness notice/u);
    } finally {
      await adapter.dispose();
    }
  });

  it("6. Aborts in-flight Fork Read Watcher on turn/end and silently discards stale turnEpoch outputs", async () => {
    const host = new FakeDshHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      readWatcherStepInterval: 1,
      idleFlushMs: 0,
    });
    adapter.mount();

    try {
      const session = new FakeSession("sess-abort-1");
      const agent = makeFakeAgent(host, session, {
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

      let observedSignalAborted = false;
      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        if (options.purpose === "litemem-fork-read-watcher") {
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              observedSignalAborted = true;
              resolve();
            };
            if (options.signal?.aborted) onAbort();
            else options.signal?.addEventListener("abort", onAbort, { once: true });
          });
          yield { type: "finish", reason: { kind: "aborted" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "ok" };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      await host.emitSerial("agent/created", { agent, source: "startup" });
      host.emitSessionEvent(session, { type: "turn/start", seq: 1, data: { turn: 1 } });

      // Trigger Read Watcher on step 1
      host.emitSessionEvent(session, {
        type: "tool/call",
        seq: 2,
        data: { turn: 1, step: 1, callId: "tc-slow", name: "read_file", arguments: "{}" },
      });
      host.emitSessionEvent(session, {
        type: "tool/result",
        seq: 3,
        data: {
          turn: 1,
          step: 1,
          message: { id: "m-tr", role: "tool", callId: "tc-slow", isError: false, content: [{ type: "text", text: "ok" }] },
        },
      });

      // End Turn 1 while watcher is in-flight -> AbortController must fire immediately!
      await new Promise((r) => setTimeout(r, 15));
      host.emitSessionEvent(session, { type: "turn/end", seq: 4, data: { turn: 1, reason: { kind: "stop" } } });
      await adapter.flushSession(session.id);

      assert.equal(observedSignalAborted, true, "turn/end MUST abort active Fork Read Watcher AbortController");

      // Turn 2 pre-step must NOT receive anything from aborted Turn 1
      host.emitSessionEvent(session, { type: "turn/start", seq: 5, data: { turn: 2 } });
      const turn2Step = await host.runPreStep({
        agent,
        messages: [],
        turn: 2,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(turn2Step.kind, "enter");
      assert.equal(turn2Step.messages.length, 0);
    } finally {
      await adapter.dispose();
    }
  });

  it("7. Runs Single-Writer Fork Write Extractor across all 4 triggers + Single-Flight Latest-Wins coalescing", async () => {
    const oldDup = await store.create({
      kind: "preference",
      scope: "global",
      title: "Old test concurrency note",
      content: "Run batch evaluations with 4 concurrent workers.",
      origin: "user",
    });

    assert.equal(DEFAULT_LITEMEM_DSH_CONFIG.bootstrapMaxTokens, 5000);
    assert.equal(DEFAULT_LITEMEM_DSH_CONFIG.enableReminder, false);
    assert.equal(resolveAdapterConfig({}, {}).enableReminder, false);
    assert.equal(resolveAdapterConfig({}, {}).bootstrapMaxTokens, 5000);
    assert.equal(
      resolveAdapterConfig({}, { LITEMEM_BOOTSTRAP_MAX_TOKENS: "3600" }).bootstrapMaxTokens,
      3600,
    );
    assert.equal(
      resolveAdapterConfig(
        { bootstrapMaxTokens: 2200 },
        { LITEMEM_BOOTSTRAP_MAX_TOKENS: "3600" },
      ).bootstrapMaxTokens,
      2200,
    );
    assert.equal(
      resolveAdapterConfig({}, { LITEMEM_BOOTSTRAP_MAX_TOKENS: "not-a-number" }).bootstrapMaxTokens,
      5000,
    );
    assert.equal(DEFAULT_LITEMEM_DSH_CONFIG.writeThrottleUserTurns, 5);
    assert.equal(DEFAULT_LITEMEM_DSH_CONFIG.idleFlushMs, 3_600_000);

    // Dynamic global skill-assets path helper (env override -> dbPath sibling -> XDG_DATA_HOME -> ~/.local/share/litemem/skill-assets)
    const defaultAssetsDir = join(homedir(), ".local", "share", "litemem", "skill-assets");
    assert.equal(resolveDefaultSkillAssetsDir({}), defaultAssetsDir);
    assert.equal(resolveConfig({}, {}).skillAssetsDir, defaultAssetsDir);
    assert.equal(resolveAdapterConfig({}, {}).skillAssetsDir, defaultAssetsDir);
    assert.equal(
      resolveDefaultSkillAssetsDir({ XDG_DATA_HOME: "/custom/xdg-data" }),
      join("/custom/xdg-data", "litemem", "skill-assets"),
    );
    assert.equal(
      resolveAdapterConfig({}, { XDG_DATA_HOME: "/custom/xdg-data" }).skillAssetsDir,
      join("/custom/xdg-data", "litemem", "skill-assets"),
    );
    assert.equal(
      resolveDefaultSkillAssetsDir({
        LITEMEM_DB_PATH: "/var/data/litemem/memory.sqlite",
        XDG_DATA_HOME: "/custom/xdg-data",
      }),
      join("/var/data/litemem", "skill-assets"),
    );
    assert.equal(
      resolveConfig({ dbPath: "/srv/mem/litemem.sqlite" }, {}).skillAssetsDir,
      join("/srv/mem", "skill-assets"),
    );
    assert.equal(
      resolveDefaultSkillAssetsDir({
        LITEMEM_DB_PATH: ":memory:",
        XDG_DATA_HOME: "/custom/xdg-data",
      }),
      join("/custom/xdg-data", "litemem", "skill-assets"),
    );
    assert.equal(
      resolveConfig(
        { dbPath: ":memory:" },
        { LITEMEM_DB_PATH: "/var/data/litemem/memory.sqlite" },
      ).skillAssetsDir,
      defaultAssetsDir,
    );
    assert.equal(
      resolveDefaultSkillAssetsDir({
        LITEMEM_SKILL_ASSETS_DIR: "/opt/litemem/custom-assets",
        LITEMEM_DB_PATH: "/var/data/litemem/memory.sqlite",
        XDG_DATA_HOME: "/custom/xdg-data",
      }),
      "/opt/litemem/custom-assets",
    );
    assert.equal(
      resolveAdapterConfig(
        { skillAssetsDir: "/explicit/adapter-assets" },
        { LITEMEM_SKILL_ASSETS_DIR: "/opt/litemem/custom-assets" },
      ).skillAssetsDir,
      "/explicit/adapter-assets",
    );
    assert.equal(
      resolveDefaultSkillAssetsDir({ LITEMEM_SKILL_ASSETS_DIR: "   ", XDG_DATA_HOME: "  " }),
      defaultAssetsDir,
    );
    assert.equal(formatSkillAssetsPlaceholder(), DEFAULT_SKILL_ASSETS_PLACEHOLDER);
    assert.equal(formatSkillAssetsPlaceholder(defaultAssetsDir), DEFAULT_SKILL_ASSETS_PLACEHOLDER);
    assert.equal(
      formatSkillAssetsPlaceholder("/opt/custom-assets/"),
      "/opt/custom-assets/<skill-slug>/",
    );
    assert.equal(
      formatSkillAssetsPlaceholder(undefined, { LITEMEM_SKILL_ASSETS_DIR: "/opt/custom-assets" }),
      "/opt/custom-assets/<skill-slug>/",
    );
    assert.equal(
      formatSkillAssetsPlaceholder(undefined, { XDG_DATA_HOME: "/custom/xdg" }),
      "/custom/xdg/litemem/skill-assets/<skill-slug>/",
    );

    const host = new FakeDshHost();
    const adapter = new LiteMemDshAdapter(host.ctx, {
      baseUrl,
      writeThrottleUserTurns: 5,
      idleFlushMs: 45, // short idle window for deterministic test
    });
    adapter.mount();

    try {
      const session = new FakeSession("sess-write-1");
      const agent = makeFakeAgent(host, session, {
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
      session.pushMessage(makeHumanMessage("wu1", "Please remember we run batch evals at 6 concurrency on localhost:4141."));

      await host.emitSerial("agent/created", { agent, source: "startup" });

      // Trigger 1: Explicit trigger_memory_update() executes real LiteMem CRUD & returns honest summary
      host.llmHandler = streamFromScript([
        {
          toolCalls: [
            { id: "wc1", name: "memory_search", args: { query: "batch evals concurrency" } },
            { id: "wc_bad", name: "trigger_memory_update", args: {} },
          ],
        },
        {
          toolCalls: [
            {
              id: "wc2",
              name: "memory_create",
              args: {
                kind: "preference",
                scope: "global",
                title: "Batch eval default concurrency is 6",
                content: "Limit batch evaluations against localhost:4141 to 6 concurrent workers to avoid 403 rate limits.",
                origin: "user",
                force: true,
              },
            },
            {
              id: "wc3",
              name: "memory_update",
              args: {
                id: oldDup.memory!.id,
                title: "Batch eval concurrency updated to 6",
                content: "Updated from 4 to 6 concurrent workers on localhost:4141.",
              },
            },
          ],
        },
        { text: "Created new concurrency preference and updated existing record." },
      ]);

      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      const explicitRes = (await triggerTool.execute(
        {},
        { agent },
      )) as WriteExtractionSummary;

      assert.equal(explicitRes.status, "completed");
      assert.equal(explicitRes.reason, "explicit_tool");
      assert.equal(explicitRes.createdIds.length, 1);
      assert.deepEqual(explicitRes.updatedIds, [oldDup.memory!.id]);
      assert.ok(store.getById(explicitRes.createdIds[0]!), "Created memory must exist in SQLite");

      // Verify KV-cache invariance on Fork Write Extractor call
      const writeCall = host.llmCalls.find((c) => c.purpose === "litemem-fork-write-extractor")!;
      assert.equal(writeCall.reasoningEffort, "high");
      assert.equal(writeCall.sessionId, session.id);

      // Trigger 2 & 3: TurnEnd throttling (<3 turns -> no immediate flush, arms idle timer; >=3 turns -> immediate!)
      const writeTriggersSeen: string[] = [];
      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        if (options.purpose === "litemem-fork-write-extractor") {
          const text = (options.messages.at(-1)!.content[0] as { text: string }).text;
          const m = /Trigger reason: ([a-z_]+)/u.exec(text);
          if (m?.[1]) writeTriggersSeen.push(m[1]);
        }
        yield { type: "text-delta", index: 0, text: "No new durable memories." };
        yield { type: "finish", reason: { kind: "stop" } };
      };

      // Turn 1 (<5 turns, even with 20 tool calls): must NOT trigger turn_end_throttle, only arm idle timer
      host.emitSessionEvent(session, { type: "turn/start", seq: 10, data: { turn: 1 } });
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 11,
        data: makeHumanMessage("t1u", "Quick question 1") as unknown as Record<string, unknown>,
      });
      for (let tc = 1; tc <= 20; tc++) {
        host.emitSessionEvent(session, {
          type: "tool/call",
          seq: 11,
          data: { callId: `heavy-tc-${tc}`, name: "read_file" },
        });
      }
      host.emitSessionEvent(session, { type: "turn/end", seq: 12, data: { turn: 1, reason: { kind: "stop" } } });
      assert.equal(adapter.getSessionState(session.id)?.writeExtractor.hasIdleTimer, true);
      assert.equal(writeTriggersSeen.length, 0);

      // Wait for idle timer (45ms) -> triggers `idle_timer`!
      await new Promise((r) => setTimeout(r, 90));
      await adapter.flushSession(session.id);
      assert.deepEqual([...writeTriggersSeen], ["idle_timer"]);

      // Accumulate 4 user turns -> still below 5-turn threshold (must NOT trigger turn_end_throttle yet)
      for (let i = 1; i <= 4; i++) {
        host.emitSessionEvent(session, { type: "turn/start", seq: 20 + i * 3, data: { turn: i + 1 } });
        host.emitSessionEvent(session, {
          type: "user/message",
          seq: 21 + i * 3,
          data: makeHumanMessage(`th-u-${i}`, `Substantive turn ${i}`) as unknown as Record<string, unknown>,
        });
        host.emitSessionEvent(session, {
          type: "turn/end",
          seq: 22 + i * 3,
          data: { turn: i + 1, reason: { kind: "stop" } },
        });
      }
      assert.equal(writeTriggersSeen.includes("turn_end_throttle"), false);

      // 5th user turn -> TurnEnd hits 5-turn throttle and triggers `turn_end_throttle` immediately!
      host.emitSessionEvent(session, { type: "turn/start", seq: 35, data: { turn: 6 } });
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 36,
        data: makeHumanMessage("th-u-5", "Substantive turn 5") as unknown as Record<string, unknown>,
      });
      host.emitSessionEvent(session, {
        type: "turn/end",
        seq: 37,
        data: { turn: 6, reason: { kind: "stop" } },
      });
      await adapter.flushSession(session.id);
      assert.ok(writeTriggersSeen.includes("turn_end_throttle"));

      // Trigger 4a: PreCompact bypasses throttle even with 1 turn
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 40,
        data: makeHumanMessage("pc-u", "Single turn before compaction") as unknown as Record<string, unknown>,
      });
      host.emitSessionEvent(session, { type: "compaction/start", seq: 41, data: {} });
      await adapter.flushSession(session.id);
      assert.ok(writeTriggersSeen.includes("pre_compact"));

      // Single-Flight coalescing under 3 concurrent triggers!
      let activeConcurrent = 0;
      let maxConcurrent = 0;
      const seenRuns: number[] = [];
      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>((r) => {
        // resolved inside handler
        releaseFirst = r;
      });
      let gateOpen!: () => void;
      const gate = new Promise<void>((r) => {
        gateOpen = r;
      });
      let runIdx = 0;

      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        if (options.purpose === "litemem-fork-write-extractor") {
          activeConcurrent++;
          maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
          const myRun = ++runIdx;
          seenRuns.push(myRun);
          try {
            if (myRun === 1) {
              releaseFirst();
              await gate;
            }
            yield { type: "text-delta", index: 0, text: `done run ${myRun}` };
            yield { type: "finish", reason: { kind: "stop" } };
          } finally {
            activeConcurrent--;
          }
          return;
        }
        yield { type: "finish", reason: { kind: "stop" } };
      };

      const p1 = triggerTool.execute({}, { agent }) as Promise<WriteExtractionSummary>;
      await firstStarted;
      const p2 = triggerTool.execute({}, { agent }) as Promise<WriteExtractionSummary>;
      const p3 = triggerTool.execute({}, { agent }) as Promise<WriteExtractionSummary>;
      gateOpen();

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      assert.equal(maxConcurrent, 1, "Single-flight MUST keep max concurrent write forks == 1");
      assert.equal(r1.status, "completed");
      assert.equal(r2.status, "completed");
      assert.equal(r3.status, "completed");
      assert.deepEqual(
        seenRuns,
        [1, 2],
        "Overlapping queued triggers must coalesce into a single trailing run",
      );

      // Trigger 4b: SessionEnd (`agent/disposed`) bypasses throttle immediately
      let sawSessionEnd = false;
      host.llmHandler = async function* (options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        const prompt = (options.messages.at(-1)!.content[0] as { text: string }).text;
        if (prompt.includes("Trigger reason: session_end")) sawSessionEnd = true;
        yield { type: "text-delta", index: 0, text: "flushed on session end" };
        yield { type: "finish", reason: { kind: "stop" } };
      };
      host.emitSessionEvent(session, {
        type: "user/message",
        seq: 60,
        data: makeHumanMessage("se-u", "Final fact before closing") as unknown as Record<string, unknown>,
      });
      await adapter.endSession(session.id);
      assert.equal(sawSessionEnd, true, "SessionEnd must flush Write Extractor immediately");
    } finally {
      await adapter.dispose();
    }
  });

  it("communicates total round budget upfront and per-round remaining budget without mutating KV-cache prefix", async () => {
    const readPrompt = buildReadWatcherPrompt({
      scope: "global",
      alreadySurfacedIds: [],
      recentSuccessfulTools: [],
      maxSelected: 3,
      maxRounds: 3,
    });
    assert.match(readPrompt, /Round budget: 3 rounds total/u);

    const writePrompt = buildWriteExtractorPrompt({
      scope: "global",
      reason: "explicit_tool",
      cursorFromMessageIndex: 0,
      totalMessages: 2,
      maxRounds: 5,
    });
    assert.match(writePrompt, /Current scope: global/u);
    assert.match(writePrompt, /Trigger reason: explicit_tool/u);
    assert.match(writePrompt, /Incremental window:/u);
    assert.match(writePrompt, /Round budget: 5 rounds total/u);
    // Upgraded extraction & consolidation guidelines (exclusions, classification, field discipline, lossless consolidation, CAS)
    assert.match(writePrompt, /What NOT to save:/u);
    assert.match(writePrompt, /git log/u);
    assert.match(writePrompt, /Secrets, API keys, tokens, or passwords/u);
    assert.match(writePrompt, /`preference`:/u);
    assert.match(writePrompt, /`experience`:/u);
    assert.match(writePrompt, /`fact`:/u);
    assert.match(writePrompt, /`applies_when`:/u);
    assert.match(writePrompt, /`keywords`:/u);
    assert.match(writePrompt, /Rule \+ Why/u);
    assert.match(writePrompt, /Symptom \+ Root Cause \+ Fix/u);
    assert.match(writePrompt, /Steps \+ Verification \+ Gotchas/u);
    assert.match(writePrompt, /Recurring tasks -> unified workflow:/u);
    assert.match(writePrompt, /YYYY-MM-DD/u);
    assert.match(writePrompt, /one cohesive topic per memory/u);
    assert.match(writePrompt, /preserving all still-valid, non-conflicting details/u);
    assert.match(writePrompt, /expected_updated_at/u);
    // Explicit pinned policy: default false; true ONLY for unconditional strong user preferences or explicit must-follow requirements/redlines
    assert.match(writePrompt, /`pinned`: default `false`/u);
    assert.match(
      writePrompt,
      /Set `pinned: true` ONLY for unconditional strong user preferences or explicit must-follow requirements\/redlines/u,
    );
    assert.match(writePrompt, /keep scenario-specific `global` rules/u);
    for (const toolName of ["memory_create", "memory_update"] as const) {
      const schema = UNIFIED_FIVE_TOOL_SCHEMAS.find((s) => s.name === toolName);
      assert.ok(schema, `Missing schema for ${toolName}`);
      const props = schema.parameters["properties"] as Record<string, { description?: string }>;
      const pinnedProp = props["pinned"];
      assert.ok(pinnedProp?.description, `${toolName}.pinned must include policy description`);
      assert.match(pinnedProp.description, /Default false/i);
      assert.match(
        pinnedProp.description,
        /Set true ONLY for unconditional strong user preferences or explicit must-follow requirements\/redlines/i,
      );
      assert.match(pinnedProp.description, /scenario-specific global preferences false/i);
      const contentProp = props["content"];
      assert.ok(contentProp?.description, `${toolName}.content must document skill-assets path convention`);
      assert.match(contentProp.description, /~\/\.local\/share\/litemem\/skill-assets\/<skill-slug>\//u);
      assert.match(contentProp.description, /never \/tmp/i);
    }

    const triggerSchema = UNIFIED_FIVE_TOOL_SCHEMAS.find((s) => s.name === "trigger_memory_update");
    assert.ok(triggerSchema, "Missing schema for trigger_memory_update");
    assert.match(
      triggerSchema.description,
      /~\/\.local\/share\/litemem\/skill-assets\/<skill-slug>\//u,
    );
    assert.match(triggerSchema.description, /repo-specific scripts inside that repo/i);
    assert.match(triggerSchema.description, /never rely on \/tmp/i);

    // Fork Write Extractor prompt documents canonical skill-assets path convention & /tmp prohibition
    // while keeping Write Extractor strictly memory-tools-only (zero filesystem write tools).
    assert.match(writePrompt, /~\/\.local\/share\/litemem\/skill-assets\/<skill-slug>\//u);
    assert.match(writePrompt, /never ephemeral `\/tmp` paths/i);
    assert.equal(evaluateToolAccess("fork_write_extractor", "write_file").allowed, false);
    assert.equal(evaluateToolAccess("fork_write_extractor", "run_command").allowed, false);

    assert.match(formatForkRoundBudgetNotice(1, 5) ?? "", /Round 1\/5 completed; 4 rounds remaining/u);
    assert.match(formatForkRoundBudgetNotice(3, 5) ?? "", /2 rounds remaining/u);
    assert.match(formatForkRoundBudgetNotice(4, 5) ?? "", /1 round remaining \(FINAL ROUND\)/u);
    assert.equal(formatForkRoundBudgetNotice(5, 5), null);

    const observedCalls: DshMessage[][] = [];
    let callIdx = 0;
    const llm: DshLlmLike = {
      async *stream(options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        observedCalls.push([...options.messages]);
        callIdx++;
        if (callIdx === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: { type: "tool-call", id: "c1-a", name: "memory_search", arguments: '{"query":"a"}' },
          };
          yield {
            type: "block-end",
            index: 1,
            block: { type: "tool-call", id: "c1-b", name: "memory_search", arguments: '{"query":"b"}' },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (callIdx === 2) {
          yield {
            type: "block-end",
            index: 0,
            block: { type: "tool-call", id: "c2", name: "memory_create", arguments: '{"title":"x"}' },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (callIdx === 3) {
          yield {
            type: "block-end",
            index: 0,
            block: { type: "tool-call", id: "c3", name: "memory_update", arguments: '{"id":"m1"}' },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield { type: "text-delta", index: 0, text: "All updates saved." };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const basePrefix: DshMessage[] = [
      makeHumanMessage("p-u1", "Remember my preference"),
      createAdapterAssistantMessage(
        [{ type: "text", text: "Sure" }],
        "github-copilot-live",
        "gemini-4-hydrogen",
      ),
    ];

    const res = await runForkLlmLoop({
      llm,
      snapshot: {
        provider: "github-copilot-live",
        model: "gemini-4-hydrogen",
        reasoningEffort: "high",
        tools: [],
        sessionId: "budget-sess",
      },
      prefixMessages: basePrefix,
      forkPrompt: writePrompt,
      purpose: "litemem-fork-write-extractor",
      maxRounds: 4,
      timeoutMs: 5000,
      executeTool: async (_name, _args) => ({ ok: true, output: { ok: true } }),
    });

    assert.equal(res.completed, true);
    assert.equal(res.rounds, 4);
    assert.equal(observedCalls.length, 4);

    // Round 2 sees Round 1's 2 parallel tool results: ONLY the last tool result carries the budget notice
    const r2Tools = observedCalls[1]!.filter((m) => m.role === "tool");
    assert.equal(r2Tools.length, 2);
    const r2Tool0Text = (r2Tools[0]!.content[0] as { text: string }).text;
    const r2Tool1Text = (r2Tools[1]!.content[0] as { text: string }).text;
    assert.ok(!r2Tool0Text.includes("[LiteMem Fork Budget]"), "Non-final tool result must stay clean");
    assert.match(r2Tool1Text, /Round 1\/4 completed; 3 rounds remaining/u);

    // Round 3 sees 2 rounds remaining warning
    const r3LastToolText = (observedCalls[2]!.at(-1)!.content[0] as { text: string }).text;
    assert.match(r3LastToolText, /Round 2\/4 completed; 2 rounds remaining/u);

    // Round 4 sees FINAL ROUND warning telling model not to call more tools
    const r4LastToolText = (observedCalls[3]!.at(-1)!.content[0] as { text: string }).text;
    assert.match(r4LastToolText, /Round 3\/4 completed; 1 round remaining \(FINAL ROUND\)/u);
    assert.match(r4LastToolText, /Do NOT call any more tools/u);

    // Earlier conversation prefix stays byte-identical across every round (KV-cache invariance)
    for (let i = 1; i < observedCalls.length; i++) {
      assert.deepEqual(
        observedCalls[i]!.slice(0, observedCalls[i - 1]!.length),
        observedCalls[i - 1]!,
        `Round ${i + 1} must be strictly append-only over Round ${i}`,
      );
    }
  });

  it("blocks subagent sessions from triggering memory writes via both tools/pre-execute and explicit trigger_memory_update()", async () => {
    const host = new FakeDshHost();
    const adapter = apply(host.ctx, {
      baseUrl,
      skipSubagentSessions: true,
    });
    try {
      const subSession = new FakeSession("subagent-sess-1", undefined, "subagent");
      subSession.pushMessage(makeHumanMessage("sub-u1", "Always use bun for this subagent task"));
      const subAgent = makeFakeAgent(host, subSession, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
      });

      const mainSession = new FakeSession("main-sess-1");
      const mainAgent = makeFakeAgent(host, mainSession, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
      });

      // Lifecycle hooks skip subagent completely and create no runtime state
      await host.emitSerial("agent/created", { agent: subAgent, source: "new" });
      const preStep = await host.runPreStep({
        agent: subAgent,
        messages: [makeHumanMessage("sub-u2", "Run tests")],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(preStep.kind, "enter");
      assert.equal(preStep.messages.length, 1);
      host.emitSessionEvent(subSession, {
        type: "turn/end",
        seq: 1,
        data: { turn: 1, reason: { kind: "stop" } },
      });
      assert.equal(adapter.getSessionState(subSession.id), null);

      // tools/pre-execute denies trigger_memory_update and direct writes for subagent, allows memory_search
      const subTriggerDecision = await host.runPreExecute({
        name: "trigger_memory_update",
        arguments: {},
        agent: subAgent,
      });
      assert.equal(subTriggerDecision.kind, "deny");
      assert.match(subTriggerDecision.reason, /Subagent sessions/u);

      const subSearchDecision = await host.runPreExecute({
        name: "memory_search",
        arguments: { query: "bun" },
        agent: subAgent,
      });
      assert.equal(subSearchDecision.kind, "allow");

      const mainTriggerDecision = await host.runPreExecute({
        name: "trigger_memory_update",
        arguments: {},
        agent: mainAgent,
      });
      assert.equal(mainTriggerDecision.kind, "allow");

      // Defense-in-depth: direct trigger_memory_update.execute() skips cleanly and leaves no session state
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      const res = (await triggerTool.execute({}, { agent: subAgent })) as WriteExtractionSummary;
      assert.equal(res.status, "skipped");
      assert.equal(res.reason, "explicit_tool");
      assert.equal(res.toolCallsExecuted, 0);
      assert.match(res.summary, /Subagent sessions/u);
      assert.equal(adapter.getSessionState(subSession.id), null);
      assert.equal(host.llmCalls.length, 0);

      // Disposing subagent triggers zero SessionEnd extraction calls
      await host.emitSerial("agent/disposed", { agent: subAgent });
      assert.equal(host.llmCalls.length, 0);

      // Subagent can still read via memory_search
      const searchTool = host.registeredTools.get("memory_search")!;
      const searchRes = (await searchTool.execute(
        { query: "preference" },
        { agent: subAgent },
      )) as { results: unknown[] };
      assert.ok(Array.isArray(searchRes.results));
    } finally {
      await adapter.dispose();
    }
  });

  it("defensively bounds adversarial 8,000-char ATX headings and content inside renderRecallBlock() <litemem-skill-summary>", async () => {
    const giantHeading = "x".repeat(8000);
    const adversarialDoc = `# ${giantHeading}\n\n${"Detailed step text. ".repeat(100)}`;

    // 1. Direct defensive check: even if upstream passes raw unbounded 8,000-char sections & content
    const directRendered = renderRecallBlock(
      [
        {
          memory: {
            id: "sk_adv_direct",
            kind: "skill",
            scope: "repo:/work/adv",
            title: "Adversarial Direct Skill",
            applies_when: "testing direct defensive bounds",
            content: adversarialDoc,
            keywords: "adversarial",
            origin: "agent",
            pinned: false,
            status: "active",
            superseded_by: null,
            content_hash: "h",
            source_session: "",
            created_at: Date.now(),
            updated_at: Date.now(),
            last_confirmed_at: Date.now(),
          },
          score: 0.9,
          bm25_score: 8.0,
          vector_score: 0.8,
          channels: ["bm25", "vector"],
          content_mode: "summary",
          truncated: true,
          total_chars: adversarialDoc.length,
          sections: [giantHeading, ...Array.from({ length: 25 }, (_, i) => `Heading ${i} ${"z".repeat(150)}`)],
        },
      ],
      "recall",
    )!;
    assert.ok(directRendered.includes('<litemem-skill-summary id="sk_adv_direct"'));
    assert.ok(
      directRendered.length < 1500,
      `Direct <litemem-skill-summary> must stay strictly < 1.5KB, got ${directRendered.length}`,
    );

    // 2. End-to-end through MemoryStore.recall() -> renderRecallBlock()
    const created = await store.create({
      kind: "skill",
      scope: "repo:/work/adv",
      title: "Adversarial Store Heading Skill",
      applies_when: "testing store recall summary bounds",
      keywords: "adversarial_store_heading_8k",
      content: adversarialDoc,
      force: true,
    });
    assert.equal(created.status, "created");

    const recallRes = await store.recall({
      query: "adversarial_store_heading_8k",
      scope: "repo:/work/adv",
    });
    assert.ok(recallRes.results.some((r) => r.memory.id === created.memory!.id));
    const rendered = renderRecallBlock(recallRes.results, "recall")!;
    assert.ok(rendered.includes(`<litemem-skill-summary id="${created.memory!.id}"`));
    assert.ok(
      rendered.length < 1500,
      `End-to-end <litemem-skill-summary> must stay strictly < 1.5KB, got ${rendered.length}`,
    );
  });

  it("propagates overridden skillAssetsDir dynamically into Main Agent tools and Fork Write Extractor runtime prompt/tools", async () => {
    const customDir = "/opt/custom-assets";
    const expectedPlaceholder = "/opt/custom-assets/<skill-slug>/";
    const envCfg = resolveAdapterConfig(
      { baseUrl, sidecarMode: "fork", idleFlushMs: 0 },
      { LITEMEM_SKILL_ASSETS_DIR: customDir },
    );
    assert.equal(envCfg.skillAssetsDir, customDir);

    // Direct Fork prompt builder honors skillAssetsDir override
    const directForkPrompt = buildWriteExtractorPrompt({
      scope: "global",
      reason: "explicit_tool",
      cursorFromMessageIndex: 0,
      totalMessages: 2,
      skillAssetsDir: customDir,
    });
    assert.ok(directForkPrompt.includes(expectedPlaceholder));
    assert.ok(!directForkPrompt.includes("~/.local/share/litemem/skill-assets"));

    const capturedForkCalls: DshGenerateOptions[] = [];
    const host = new FakeDshHost(async function* (options) {
      if (options.purpose === "litemem-fork-write-extractor") {
        capturedForkCalls.push(options);
      }
      yield { type: "text-delta", index: 0, text: "No durable updates." };
      yield { type: "finish", reason: { kind: "stop" } };
    });

    const adapter = new LiteMemDshAdapter(host.ctx, {
      ...envCfg,
      skillAssetsDir: customDir,
    });
    adapter.mount();

    try {
      // 1. Main Agent registered tools advertise /opt/custom-assets/<skill-slug>/
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      assert.ok(triggerTool.description.includes(expectedPlaceholder));
      assert.ok(!triggerTool.description.includes("~/.local/share/litemem/skill-assets"));
      for (const toolName of ["memory_create", "memory_update"] as const) {
        const contentDesc = (
          host.registeredTools.get(toolName)!.parameters["properties"] as Record<
            string,
            { description?: string }
          >
        )["content"]?.description ?? "";
        assert.ok(contentDesc.includes(expectedPlaceholder), `${toolName} must use custom skillAssetsDir`);
        assert.ok(!contentDesc.includes("~/.local/share/litemem/skill-assets"));
      }

      // 2. Runtime Fork extraction call receives /opt/custom-assets/<skill-slug>/ in BOTH prompt & tools[]
      const session = new FakeSession("sess-custom-assets-fork");
      const agent = makeFakeAgent(host, session, {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      });
      session.pushMessage(makeHumanMessage("u1", "Remember this global deployment skill"));
      session.pushMessage({
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "Saved helper script and triggering memory update." }],
      });
      host.emitSessionEvent(session, { type: "turn/start", data: { turn: 1 } });
      host.emitSessionEvent(session, {
        type: "user/message",
        data: { message: session.deriveMessages()[0] },
      });

      // Capture Main snapshot via a main llm/stream call
      for await (const _chunk of host.llm.stream({
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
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
      assert.equal(capturedForkCalls.length, 1);
      const forkCall = capturedForkCalls[0]!;
      const forkPromptText = forkCall.messages
        .map((m) =>
          m.content
            .map((b) => (b.type === "text" && typeof b["text"] === "string" ? b["text"] : ""))
            .join("\n"),
        )
        .join("\n");
      assert.ok(forkPromptText.includes(expectedPlaceholder));
      assert.ok(!forkPromptText.includes("~/.local/share/litemem/skill-assets"));
      const forkTriggerSchema = forkCall.tools?.find((t) => t.name === "trigger_memory_update");
      assert.ok(forkTriggerSchema?.description.includes(expectedPlaceholder));
      assert.ok(!forkTriggerSchema?.description.includes("~/.local/share/litemem/skill-assets"));
    } finally {
      await adapter.dispose();
    }
  });
});
