import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import { startHttpServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import {
  LITEMEM_MEMORY_ITEM_PATH,
  LITEMEM_SESSION_ACTIVITY_PATH,
  LITEMEM_SESSION_ACTIVITY_STREAM_PATH,
  LiteMemClient,
  LiteMemDshAdapter,
  createAdapterUserMessage,
  renderBootstrapBlock,
  renderRecallBlock,
  type DshAgentLike,
  type DshContextLike,
  type DshFetchRouteDefinition,
  type DshGenerateOptions,
  type DshLlmLike,
  type DshMessage,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshSessionEvent,
  type DshSessionLike,
  type DshStreamChunk,
  type DshToolDefinition,
  type SessionMemoryActivityResponse,
  type WriteExtractionSummary,
} from "../index.ts";

const ADAPTER_DIR = path.resolve(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// Minimal deterministic host harness for adapter tests
// ---------------------------------------------------------------------------

function makeUserMessage(text: string, id?: string): DshMessage {
  return {
    ...(id ? { id } : {}),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "user" },
  };
}

function makeAssistantMessage(text: string): DshMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    source: { kind: "model", provider: "test", model: "gpt-6" },
  };
}

function createScriptedLlm(
  responder: (options: DshGenerateOptions, callIndex: number) => DshStreamChunk[],
): DshLlmLike & { calls: DshGenerateOptions[] } {
  const calls: DshGenerateOptions[] = [];
  return {
    calls,
    async *stream(options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
      const idx = calls.length;
      calls.push(options);
      for (const chunk of responder(options, idx)) {
        yield chunk;
      }
    },
  };
}

function toolCallChunks(calls: Array<{ id: string; name: string; args: unknown }>): DshStreamChunk[] {
  const chunks: DshStreamChunk[] = [];
  calls.forEach((c, idx) => {
    const raw = JSON.stringify(c.args);
    chunks.push({ type: "block-start", index: idx, blockType: "tool-call" });
    chunks.push({
      type: "tool-call-delta",
      index: idx,
      id: c.id,
      name: c.name,
      argumentsDelta: raw,
    });
    chunks.push({
      type: "block-end",
      index: idx,
      block: { type: "tool-call", id: c.id, name: c.name, arguments: raw },
    });
  });
  chunks.push({ type: "finish", reason: { kind: "tool-calls" } });
  return chunks;
}

function textStopChunks(text: string): DshStreamChunk[] {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    { type: "text-delta", index: 0, text },
    { type: "block-end", index: 0, block: { type: "text", text } },
    { type: "finish", reason: { kind: "stop" } },
  ];
}

function createMockHost(options: {
  llm: DshLlmLike;
  withConnection?: boolean;
  useCordisInject?: boolean;
}) {
  const listeners = new Map<string, Array<(...args: any[]) => any>>();
  const registeredTools = new Map<string, DshToolDefinition>();
  const registeredRoutes = new Map<string, DshFetchRouteDefinition>();
  let routeDisposedCount = 0;

  const connection = {
    fetch: {
      register(route: DshFetchRouteDefinition) {
        registeredRoutes.set(route.path, route);
        return () => {
          routeDisposedCount++;
          registeredRoutes.delete(route.path);
        };
      },
    },
  };

  const ctx: DshContextLike = {
    llm: options.llm,
    ...(options.withConnection && !options.useCordisInject ? { connection } : {}),
    tools: {
      register(tool: DshToolDefinition) {
        registeredTools.set(tool.name, tool);
        return () => {
          registeredTools.delete(tool.name);
        };
      },
      getAll() {
        return [...registeredTools.values()];
      },
    },
    ...(options.useCordisInject
      ? {
          inject(services: readonly string[], callback: (scope: DshContextLike) => (() => unknown) | void) {
            if (options.withConnection && services.includes("connection")) {
              const scope: DshContextLike = {
                ...ctx,
                connection,
                get: (k: string) => (k === "connection" ? connection : undefined),
              };
              const teardown = callback(scope);
              return {
                dispose() {
                  if (typeof teardown === "function") teardown();
                },
              };
            }
            return { dispose() {} };
          },
        }
      : {}),
    on(event: string, listener: (...args: any[]) => any) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(listener);
        if (idx !== -1) cur.splice(idx, 1);
      };
    },
  };

  async function emitAsync(event: string, ...args: any[]): Promise<void> {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      await fn(...args);
    }
  }

  async function runPreStep(payload: DshPreStepPayload): Promise<DshPreStepDecision> {
    const fns = [...(listeners.get("agent/pre-step") ?? [])];
    let idx = 0;
    const next = async (): Promise<DshPreStepDecision> => {
      if (idx >= fns.length) {
        return { kind: "enter", messages: [...payload.messages] };
      }
      const fn = fns[idx++]!;
      return fn(payload, next);
    };
    return next();
  }

  function emitSessionEvent(session: DshSessionLike, event: DshSessionEvent): void {
    for (const fn of [...(listeners.get("session/event") ?? [])]) {
      fn(session, event);
    }
  }

  return {
    ctx,
    registeredTools,
    registeredRoutes,
    getRouteDisposedCount: () => routeDisposedCount,
    emitAsync,
    runPreStep,
    emitSessionEvent,
  };
}

function createMockSession(id: string, cwd: string) {
  const messages: DshMessage[] = [];
  const session: DshSessionLike = {
    id,
    header: { cwd },
    get seq() {
      return messages.length;
    },
    deriveMessages: () => [...messages],
  };
  const agent: DshAgentLike = {
    status: "idle",
    options: { provider: "openai", model: "gpt-6", reasoningEffort: "high" },
    session,
    inject(msg: DshMessage) {
      messages.push(msg);
    },
  };
  return { messages, session, agent };
}

// ---------------------------------------------------------------------------
// Minimal deterministic React hook runtime for testing zero-build client.js
// ---------------------------------------------------------------------------

interface VNode {
  type: any;
  props: Record<string, any>;
}

function createMiniReact() {
  let stateSlots: any[] = [];
  let refSlots: any[] = [];
  let memoSlots: any[] = [];
  let effectSlots: Array<{ deps?: any[]; cb: () => any; cleanup?: any }> = [];
  let cursor = { state: 0, ref: 0, memo: 0, effect: 0 };

  const ReactStub = {
    useId: () => "mode-panel",
    createElement(type: any, props: Record<string, any> | null, ...children: any[]): VNode {
      const flatChildren = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
      return {
        type,
        props: {
          ...(props ?? {}),
          children: flatChildren.length === 0 ? undefined : flatChildren.length === 1 ? flatChildren[0] : flatChildren,
        },
      };
    },
    useState(initial: any) {
      const i = cursor.state++;
      if (!(i in stateSlots)) {
        stateSlots[i] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next: any) => {
        stateSlots[i] = typeof next === "function" ? next(stateSlots[i]) : next;
      };
      return [stateSlots[i], setState];
    },
    useRef(initial: any) {
      const i = cursor.ref++;
      if (!(i in refSlots)) {
        refSlots[i] = { current: initial };
      }
      return refSlots[i];
    },
    useMemo(factory: () => any, deps?: any[]) {
      const i = cursor.memo++;
      const prev = memoSlots[i];
      const same =
        prev &&
        Array.isArray(deps) &&
        Array.isArray(prev.deps) &&
        deps.length === prev.deps.length &&
        deps.every((d, idx) => Object.is(d, prev.deps?.[idx]));
      if (same) return prev.value;
      const value = factory();
      memoSlots[i] = { deps, value };
      return value;
    },
    useCallback(fn: any, deps?: any[]) {
      return ReactStub.useMemo(() => fn, deps);
    },
    useEffect(cb: () => any, deps?: any[]) {
      const i = cursor.effect++;
      const prev = effectSlots[i];
      const same =
        prev &&
        Array.isArray(deps) &&
        Array.isArray(prev.deps) &&
        deps.length === prev.deps.length &&
        deps.every((d, idx) => Object.is(d, prev.deps?.[idx]));
      if (!same) {
        if (typeof prev?.cleanup === "function") prev.cleanup();
        const cleanup = cb();
        effectSlots[i] = { deps, cb, cleanup };
      }
    },
  };

  function renderTree(Component: any, props: Record<string, any>): any {
    cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
    const expand = (node: any): any => {
      if (node === null || node === undefined || typeof node !== "object") return node;
      if (Array.isArray(node)) return node.map(expand);
      if (typeof node.type === "function") {
        return expand(node.type(node.props));
      }
      const nextProps = { ...node.props };
      if (nextProps.children !== undefined) {
        nextProps.children = expand(nextProps.children);
      }
      return { ...node, props: nextProps };
    };
    const root = Component(props);
    return expand(root);
  }

  function unmount(): void {
    for (const eff of effectSlots) {
      if (typeof eff?.cleanup === "function") eff.cleanup();
    }
    stateSlots = [];
    refSlots = [];
    memoSlots = [];
    effectSlots = [];
  }

  return { ReactStub, renderTree, unmount };
}

function collectText(node: any): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (typeof node === "object" && node.props) {
    return collectText(node.props.children);
  }
  return "";
}

function findAllNodes(node: any, predicate: (n: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) findAllNodes(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props?.children !== undefined) {
    findAllNodes(node.props.children, predicate, out);
  }
  return out;
}

function loadClientModule(reactStub: any) {
  const clientSource = fs.readFileSync(path.join(ADAPTER_DIR, "client.js"), "utf8");
  let loadedEntry: { id: string; factory: (req: (id: string) => any) => any } | null = null;
  const styles = new Map<string, { id: string; textContent: string }>();

  const fakeDocument = {
    head: {
      append(el: any) {
        if (el?.id) styles.set(el.id, el);
      },
    },
    getElementById(id: string) {
      return styles.get(id) ?? null;
    },
    createElement(tag: string) {
      return { tagName: tag.toUpperCase(), id: "", textContent: "" };
    },
  };

  const sandbox: Record<string, any> = {
    window: {
      __ModuleLoader__: {
        load(entry: any) {
          loadedEntry = entry;
        },
      },
    },
    document: fakeDocument,
    navigator: { language: "zh-CN" },
    fetch: globalThis.fetch,
    AbortController: globalThis.AbortController,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    Date: globalThis.Date,
    console: globalThis.console,
    URLSearchParams: globalThis.URLSearchParams,
    encodeURIComponent: globalThis.encodeURIComponent,
  };

  vm.runInNewContext(clientSource, sandbox, { filename: "adapters/dsh/client.js" });
  assert.ok(loadedEntry, "client.js must call window.__ModuleLoader__.load()");
  const mod = (loadedEntry as any).factory((id: string) => {
    if (id === "react") return reactStub;
    throw new Error(`Unexpected require('${id}') in client.js`);
  });
  return { id: (loadedEntry as any).id as string, mod, styles, fakeDocument };
}

/** Real DSH 0.2.3 nested TurnLocation helper */
function turnLoc(turn: number) {
  return { kind: "turn", turn: { turn, status: "closed" } };
}
function stepLoc(turn: number, step: number) {
  return { kind: "step", turn: { turn, status: "closed" }, step: { step } };
}

// ---------------------------------------------------------------------------
// Test Suites
// ---------------------------------------------------------------------------

describe("DSH Web Turn-Tail Memory Activity: Host Tracker, Persistence & SSE", () => {
  it("strips mutations from trigger_memory_update LLM output, persists exact revision_id turn attribution across restart, and invalidates via SSE", async () => {
    let clock = 1_700_100_000_000;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-activity-test-"));
    const activityStorePath = path.join(tmpDir, "dsh-turn-activity.json");
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const client = new LiteMemClient({ baseUrl: srv.url });

    try {
      // Seed memories for Bootstrap, Recall, and memory_search
      const prefRes = await store.create({
        kind: "preference",
        scope: "global",
        pinned: true,
        title: "Use strict TypeScript",
        content: "Always enable strict mode and avoid any.",
      });
      const factRes = await store.create({
        kind: "fact",
        scope: "repo:/work/project",
        title: "Deploy port 9443",
        keywords: "deploy port 9443 tls",
        content: "Production HTTPS gateway listens on port 9443.",
      });
      const oldDup = await store.create({
        kind: "experience",
        scope: "repo:/work/project",
        title: "Legacy cache hint",
        keywords: "cache hint legacy",
        content: "Old hint to be superseded.",
      });

      const SECRET_CREATED_BODY = "Local dev Redis runs on 6380 (unique-secret-body-1).";
      const SECRET_UPDATED_BODY = "Production HTTPS gateway listens on port 9443 with mTLS (unique-secret-body-2).";

      let writeCallIdx = 0;
      const llm = createScriptedLlm((opts) => {
        if (opts.purpose === "litemem-recall-gate") {
          return textStopChunks(JSON.stringify({ selected_ids: [factRes.memory!.id] }));
        }
        const callIdx = writeCallIdx++;
        if (callIdx === 0) {
          return toolCallChunks([
            { id: "w_search_1", name: "memory_search", args: { query: "cache hint legacy" } },
          ]);
        }
        if (callIdx === 1) {
          return toolCallChunks([
            {
              id: "w_create_1",
              name: "memory_create",
              args: {
                kind: "fact",
                title: "Redis port 6380",
                content: SECRET_CREATED_BODY,
                reason: "captured from turn 1",
              },
            },
            {
              id: "w_update_1",
              name: "memory_update",
              args: {
                id: factRes.memory!.id,
                title: "Deploy port 9443 (mTLS)",
                content: SECRET_UPDATED_BODY,
                replaces: [oldDup.memory!.id],
                reason: "merged legacy hint",
              },
            },
          ]);
        }
        if (callIdx === 2) {
          return textStopChunks("Updated memories.");
        }
        // Background turn_end_throttle on turn 3: delete the created Redis fact
        if (callIdx === 3) {
          return toolCallChunks([
            { id: "w_search_2", name: "memory_search", args: { query: "Redis port 6380" } },
          ]);
        }
        if (callIdx === 4) {
          const createdId = store
            .listRevisionsBySession("sess-web-1")
            .find((r) => r.title === "Redis port 6380")?.memory_id;
          return toolCallChunks([
            {
              id: "w_del_1",
              name: "memory_delete",
              args: { id: createdId, reason: "dev redis port reverted" },
            },
          ]);
        }
        return textStopChunks("Deleted obsolete memory.");
      });

      const host = createMockHost({ llm, withConnection: true, useCordisInject: true });
      const adapter = new LiteMemDshAdapter(
        host.ctx,
        {
          baseUrl: srv.url,
          activityStorePath,
          writeThrottleUserTurns: 2,
          idleFlushMs: 0,
          now: () => (clock += 500),
        },
        client,
      );
      adapter.mount();

      // Activity, SSE stream, and memory CRUD routes must be registered cleanly via optional Cordis inject
      const route = host.registeredRoutes.get(LITEMEM_SESSION_ACTIVITY_PATH);
      const streamRoute = host.registeredRoutes.get(LITEMEM_SESSION_ACTIVITY_STREAM_PATH);
      const memoryItemRoute = host.registeredRoutes.get(LITEMEM_MEMORY_ITEM_PATH);
      assert.ok(route, "Host session-activity route should be registered");
      assert.ok(streamRoute, "Host session-activity SSE stream route should be registered");
      assert.ok(memoryItemRoute, "Host memory item CRUD route should be registered");
      assert.deepEqual(route.methods, ["GET", "PATCH"]);
      assert.deepEqual(streamRoute.methods, ["GET"]);
      assert.deepEqual(memoryItemRoute.methods, ["GET", "PATCH", "DELETE"]);

      // Open SSE stream for sess-web-1 BEFORE writes happen
      const sseAbort = new AbortController();
      const sseRes = await streamRoute.fetch(
        new Request(`http://localhost${LITEMEM_SESSION_ACTIVITY_STREAM_PATH}?sessionId=sess-web-1`, {
          signal: sseAbort.signal,
        }),
      );
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/u);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      const firstChunk = await reader.read();
      assert.equal(firstChunk.done, false);
      assert.match(decoder.decode(firstChunk.value), /event: ready/u);

      const { messages, session, agent } = createMockSession("sess-web-1", "/work/project");

      // 1. Session start: idle bootstrap injection
      await host.emitAsync("agent/created", { agent, source: "create" });
      assert.equal(messages.length, 1);

      // 2. Turn 1: pre-step triggers Recall; verify ZERO extra messages injected
      host.emitSessionEvent(session, { type: "turn/start", data: { turn: 1 } });
      const u1 = makeUserMessage("Which deploy port 9443 tls does production use?", "u1");
      const decision1 = await host.runPreStep({
        agent,
        messages: [u1],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(decision1.kind, "enter");
      assert.equal(decision1.messages.length, 2);
      messages.push(...decision1.messages);

      // Explicit memory_search tool call during turn 1
      const searchTool = host.registeredTools.get("memory_search")!;
      await searchTool.execute({ query: "strict TypeScript" }, { agent });

      // Explicit trigger_memory_update during turn 1 -> BLOCKER (1) REGRESSION CHECK!
      const triggerTool = host.registeredTools.get("trigger_memory_update")!;
      const explicitSummary = (await triggerTool.execute({}, { agent })) as WriteExtractionSummary;
      const serializedToolOutput = JSON.stringify(explicitSummary);
      assert.equal(explicitSummary.status, "completed");
      assert.equal(explicitSummary.createdIds.length, 1);
      assert.equal(explicitSummary.updatedIds.length, 1);
      assert.equal(explicitSummary.supersededIds.length, 1);
      assert.equal("mutations" in explicitSummary, false, "trigger_memory_update MUST NOT include mutations");
      assert.equal(
        serializedToolOutput.includes("mutations"),
        false,
        "Serialized LLM tool output MUST NOT contain mutations field",
      );
      assert.equal(
        serializedToolOutput.includes(SECRET_CREATED_BODY),
        false,
        "Serialized LLM tool output MUST NOT contain created memory body",
      );
      assert.equal(
        serializedToolOutput.includes(SECRET_UPDATED_BODY),
        false,
        "Serialized LLM tool output MUST NOT contain updated memory body",
      );

      messages.push(makeAssistantMessage("Production uses 9443."));
      host.emitSessionEvent(session, { type: "turn/end", data: { turn: 1 } });

      // 3. Turn 2 & Turn 3: trigger silent background turn_end_throttle on turn 3
      for (const t of [2, 3]) {
        host.emitSessionEvent(session, { type: "turn/start", data: { turn: t } });
        const um = makeUserMessage(`Follow-up note ${t}`, `u${t}`);
        const dec = await host.runPreStep({
          agent,
          messages: [um],
          turn: t,
          step: 1,
          signal: new AbortController().signal,
        });
        assert.equal(dec.kind, "enter");
        assert.equal(dec.messages.length, 1);
        messages.push(...dec.messages, makeAssistantMessage(`Ack ${t}`));
        host.emitSessionEvent(session, { type: "turn/end", data: { turn: t } });
      }
      await adapter.flushSession("sess-web-1");

      // Verify SSE stream received real activity invalidation events including turn 3 background write!
      let sseText = "";
      while (!sseText.includes('"turn":3')) {
        const next = await reader.read();
        assert.equal(next.done, false);
        sseText += decoder.decode(next.value);
      }
      assert.match(sseText, /event: activity/u);
      assert.match(sseText, /"sessionId":"sess-web-1"/u);
      assert.match(sseText, /"turn":3/u);

      // Abort SSE client -> stream must close cleanly!
      sseAbort.abort();
      const afterAbort = await reader.read();
      assert.equal(afterAbort.done, true, "SSE stream must close cleanly on abort");

      // Query Host HTTP route for live activity
      const res = await route.fetch(
        new Request(`http://localhost${LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=sess-web-1`),
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const payload = (await res.json()) as SessionMemoryActivityResponse;
      assert.equal(payload.ok, true);
      assert.equal(payload.unattributedWrites.length, 0, "All live revisions must match by exact revisionId");

      const turn1 = payload.turns.find((t) => t.turn === 1);
      assert.ok(turn1);
      assert.ok(turn1.reads.some((r) => r.source === "bootstrap" && r.id === prefRes.memory!.id));
      assert.ok(turn1.reads.some((r) => r.source === "recall" && r.id === factRes.memory!.id));
      assert.ok(turn1.reads.some((r) => r.source === "memory_search" && r.id === prefRes.memory!.id));
      assert.equal(turn1.writes.length, 3);
      assert.ok(turn1.writes.every((w) => w.triggerReason === "explicit_tool"));
      assert.ok(turn1.writes.every((w) => typeof w.revisionId === "number"));
      assert.equal(turn1.writes[0]!.content, SECRET_CREATED_BODY);
      assert.equal(turn1.writes[1]!.content, SECRET_UPDATED_BODY);
      assert.equal(turn1.writes[2]!.title, "Legacy cache hint");

      const turn3 = payload.turns.find((t) => t.turn === 3);
      assert.ok(turn3);
      assert.equal(turn3.writes.length, 1);
      assert.equal(turn3.writes[0]!.triggerReason, "turn_end_throttle");
      assert.equal(turn3.writes[0]!.action, "delete");
      assert.equal(turn3.writes[0]!.title, "Redis port 6380");
      assert.equal(typeof turn3.writes[0]!.revisionId, "number");

      // BLOCKER (3) PERSISTED RESTART RECOVERY:
      // Fresh adapter with empty in-memory maps pointing at same `activityStorePath` MUST recover
      // exact Turn 1 + Turn 3 writes matched by exact `revisionId` (zero unattributedWrites)!
      const restartedHost = createMockHost({ llm, withConnection: true, useCordisInject: false });
      const restartedAdapter = new LiteMemDshAdapter(
        restartedHost.ctx,
        { baseUrl: srv.url, activityStorePath },
        client,
      );
      restartedAdapter.mount();
      const restartedRoute = restartedHost.registeredRoutes.get(LITEMEM_SESSION_ACTIVITY_PATH)!;
      const restartedRes = await restartedRoute.fetch(
        new Request(`http://localhost${LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=sess-web-1`),
      );
      assert.equal(restartedRes.status, 200);
      const restartedPayload = (await restartedRes.json()) as SessionMemoryActivityResponse;
      assert.equal(restartedPayload.unattributedWrites.length, 0);
      assert.deepEqual(
        restartedPayload.turns.map((t) => t.turn),
        [1, 3],
      );
      assert.equal(restartedPayload.turns[0]!.writes.length, 3);
      assert.equal(restartedPayload.turns[1]!.writes.length, 1);
      assert.equal(restartedPayload.turns[1]!.writes[0]!.triggerReason, "turn_end_throttle");
      await restartedAdapter.dispose();
      assert.equal(restartedHost.getRouteDisposedCount(), 3);

      // Cold adapter WITHOUT persisted file: historical revisions stay in `unattributedWrites`
      const coldHost = createMockHost({ llm, withConnection: true, useCordisInject: false });
      const coldAdapter = new LiteMemDshAdapter(
        coldHost.ctx,
        { baseUrl: srv.url, activityStorePath: null },
        client,
      );
      coldAdapter.mount();
      const coldRoute = coldHost.registeredRoutes.get(LITEMEM_SESSION_ACTIVITY_PATH)!;
      const coldRes = await coldRoute.fetch(
        new Request(`http://localhost${LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=sess-web-1`),
      );
      const coldPayload = (await coldRes.json()) as SessionMemoryActivityResponse;
      assert.equal(coldPayload.turns.length, 0);
      assert.equal(coldPayload.unattributedWrites.length, 4);
      await coldAdapter.dispose();

      // Validation errors on both routes
      const badReq = await route.fetch(new Request(`http://localhost${LITEMEM_SESSION_ACTIVITY_PATH}`));
      assert.equal(badReq.status, 400);
      const badStreamReq = await streamRoute.fetch(
        new Request(`http://localhost${LITEMEM_SESSION_ACTIVITY_STREAM_PATH}`),
      );
      assert.equal(badStreamReq.status, 400);

      await adapter.dispose();
      assert.equal(host.getRouteDisposedCount(), 3);

      // Headless DSH without connection mounts & disposes cleanly
      const headlessHost = createMockHost({ llm, withConnection: false, useCordisInject: true });
      const headlessAdapter = new LiteMemDshAdapter(
        headlessHost.ctx,
        { baseUrl: srv.url, activityStorePath: null },
        client,
      );
      headlessAdapter.mount();
      assert.equal(headlessHost.registeredRoutes.size, 0);
      await headlessAdapter.dispose();
    } finally {
      await srv.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("re-hydrates persisted turns [2, 3] after >64 other read-only sessions evict the bounded LRU record, and never performs Host legacy FIFO matching", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-lru-rehydrate-"));
    const activityStorePath = path.join(tmpDir, "dsh-turn-activity.json");
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const client = new LiteMemClient({ baseUrl: srv.url });

    try {
      // Seed real revisions for session-A: turn 2 create (rev1), turn 3 update (rev2),
      // plus an extra unattributed update (rev3) with NO persisted revisionId link!
      const c1 = await store.create({
        kind: "fact",
        scope: "global",
        title: "Alpha v1",
        content: "body v1",
        source_session: "session-A",
      });
      const mId = c1.memory!.id;
      const u1 = await store.update({
        id: mId,
        title: "Alpha v2",
        content: "body v2",
        source_session: "session-A",
      });
      const uUnlinked = await store.update({
        id: mId,
        title: "Alpha v3 unlinked",
        content: "body v3 unlinked",
        source_session: "session-A",
      });

      // Persist turns [2, 3] for session-A (turn 2 -> c1.revision_id, turn 3 -> u1.revision_id;
      // uUnlinked.revision_id is intentionally NOT linked, plus a legacy write without revisionId
      // to prove Host NEVER FIFO-matches rev3 onto it).
      fs.writeFileSync(
        activityStorePath,
        JSON.stringify({
          version: 1,
          sessions: {
            "session-A": {
              updatedAt: 1_700_500_000_000,
              turns: [
                {
                  turn: 2,
                  updatedAt: 1_700_500_000_001,
                  writes: [
                    {
                      triggerReason: "explicit_tool",
                      action: "create",
                      id: mId,
                      revisionId: c1.revision_id,
                      timestamp: 1_700_500_000_001,
                    },
                  ],
                },
                {
                  turn: 3,
                  updatedAt: 1_700_500_000_002,
                  writes: [
                    {
                      triggerReason: "turn_end_throttle",
                      action: "update",
                      id: mId,
                      revisionId: u1.revision_id,
                      timestamp: 1_700_500_000_002,
                    },
                    {
                      // Entry without revisionId must NOT steal uUnlinked via FIFO
                      triggerReason: "explicit_tool",
                      action: "update",
                      id: mId,
                      title: "Unlinked legacy stub",
                      timestamp: 1_700_500_000_003,
                    },
                  ],
                },
              ],
            },
          },
        }),
        "utf8",
      );

      const llm = createScriptedLlm(() => textStopChunks("ok"));
      const host = createMockHost({ llm, withConnection: true, useCordisInject: false });
      const adapter = new LiteMemDshAdapter(
        host.ctx,
        { baseUrl: srv.url, activityStorePath, idleFlushMs: 0 },
        client,
      );
      adapter.mount();

      // 1. Initial read hydrates session-A turns [2, 3]
      const initial = await adapter.getSessionActivity("session-A");
      assert.deepEqual(
        initial.turns.map((t) => t.turn),
        [2, 3],
      );
      assert.equal(initial.turns[0]!.writes[0]!.title, "Alpha v1");
      assert.equal(initial.turns[1]!.writes[0]!.title, "Alpha v2");
      // Strict revisionId-only Host matching: uUnlinked MUST remain in unattributedWrites!
      assert.equal(initial.unattributedWrites.length, 1);
      assert.equal(initial.unattributedWrites[0]!.revisionId, uUnlinked.revision_id);
      assert.equal(initial.unattributedWrites[0]!.title, "Alpha v3 unlinked");

      // 2. Access >64 (70) other read-only sessions that record reads -> evicts session-A from 64-entry LRU!
      const searchTool = host.registeredTools.get("memory_search")!;
      for (let i = 0; i < 70; i++) {
        const { agent } = createMockSession(`readonly-sess-${i}`, "/tmp");
        await searchTool.execute({ query: "Alpha" }, { agent });
      }

      // 3. Query session-A again -> MUST cleanly re-hydrate turns [2, 3] from disk!
      const afterEviction = await adapter.getSessionActivity("session-A");
      assert.deepEqual(
        afterEviction.turns.map((t) => t.turn),
        [2, 3],
        "Evicted session-A MUST re-hydrate persisted turns [2, 3] from disk",
      );
      assert.equal(afterEviction.turns[0]!.writes[0]!.revisionId, c1.revision_id);
      assert.equal(afterEviction.turns[0]!.writes[0]!.title, "Alpha v1");
      assert.equal(afterEviction.turns[1]!.writes[0]!.revisionId, u1.revision_id);
      assert.equal(afterEviction.turns[1]!.writes[0]!.title, "Alpha v2");
      assert.equal(afterEviction.unattributedWrites.length, 1);
      assert.equal(afterEviction.unattributedWrites[0]!.revisionId, uUnlinked.revision_id);

      await adapter.dispose();
    } finally {
      await srv.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("DSH Zero-Build Web Client (adapters/dsh/client.js) & Audit Regression Guards", () => {
  it("ships valid DSH Web plugin manifest, cordis.patch.yml, and icon.svg", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ADAPTER_DIR, "package.json"), "utf8"));
    assert.equal(pkg.name, "@local/dsh-litemem-memory");
    assert.equal(pkg.exports["."], "./index.ts");
    assert.equal(pkg.exports["./client"], "./client.js");
    assert.equal(pkg.exports["./package.json"], "./package.json");
    assert.equal(pkg.dsh?.bundle?.patch, "./cordis.patch.yml");
    assert.equal(pkg.dsh?.client?.platform, "web");
    assert.deepEqual(pkg.dsh?.client?.inject, [
      "@deepseek-ai/dsh-client-ui-slots",
      "@deepseek-ai/dsh-client-ui-chat",
    ]);

    const patchYml = fs.readFileSync(path.join(ADAPTER_DIR, "cordis.patch.yml"), "utf8");
    assert.match(patchYml, /name:\s*'@local\/dsh-litemem-memory'/u);

    const iconSvg = fs.readFileSync(path.join(ADAPTER_DIR, "icon.svg"), "utf8");
    assert.match(iconSvg, /<svg\b/u);
  });

  it("enforces strict source.kind guard (Blocker 2), real nested location.turn.turn & zero ambiguous misattribution (Blocker 3), and SSE invalidation for delayed writes (Blocker 4)", async () => {
    const { ReactStub, renderTree, unmount } = createMiniReact();
    const { id, mod, styles } = loadClientModule(ReactStub);

    assert.equal(id, "@local/dsh-litemem-memory");
    assert.deepEqual([...mod.inject], ["slots"]);

    const slotCalls: Array<{ name: string; spec: any; component: any }> = [];
    const disposedSlots = new Set<string>();
    let activeLocale = "zh-CN";
    const localeSubs = new Set<() => void>();

    const mockClientCtx = {
      slots: {
        inject(_slotName: string, factory: () => () => void) {
          return factory();
        },
        register(spec: any, component: any) {
          slotCalls.push({ name: spec.name, spec, component });
          return () => {
            disposedSlots.add(spec.name);
          };
        },
      },
      inject(services: string[], cb: (scope: any) => any) {
        if (services.includes("locale")) {
          const cleanup = cb({
            get: () => ({
              getSnapshot: () => ({ active: activeLocale }),
              subscribe: (fn: () => void) => {
                localeSubs.add(fn);
                return () => localeSubs.delete(fn);
              },
            }),
          });
          return { dispose: () => cleanup?.() };
        }
        return { dispose: () => {} };
      },
    };

    const disposePlugin = mod.apply(mockClientCtx);
    assert.equal(slotCalls.length, 3);
    assert.equal(slotCalls[2]!.name, "conversation.session.header.actions");
    assert.equal(slotCalls[0]!.name, "conversation.chat.turnTail");
    assert.equal(slotCalls[0]!.spec.id, "litemem-memory-turn-tail");
    assert.deepEqual({ ...slotCalls[0]!.spec.inject("sess-42") }, { sessionId: "sess-42" });
    assert.equal(slotCalls[1]!.name, "conversation.input.dock");
    assert.equal(slotCalls[1]!.spec.id, "litemem-memory-running-dock");
    assert.deepEqual({ ...slotCalls[1]!.spec.inject("sess-42") }, { sessionId: "sess-42" });
    assert.ok(styles.has("dsh-litemem-memory-styles"));

    const now = 1_700_200_000_000;
    const bootstrapText = renderBootstrapBlock(
      {
        scope: "repo:/work/app",
        preferences: [
          {
            id: "mem_pref_1",
            kind: "preference",
            scope: "global",
            title: "Prefer pnpm & zero-build",
            applies_when: "installing deps",
            content: "Use zero-build JS when possible.",
            keywords: "pnpm",
            origin: "user",
            pinned: true,
            status: "active",
            superseded_by: null,
            content_hash: "h1",
            source_session: "s0",
            created_at: now,
            updated_at: now,
            last_confirmed_at: now,
          },
        ],
        title_map: [
          {
            id: "mem_map_1",
            kind: "experience",
            scope: "repo:/work/app",
            title: "Fix SQLite busy lock",
            applies_when: "SQLITE_BUSY",
            source_session: "s0",
            updated_at: now,
          },
        ],
        included_ids: ["mem_pref_1"],
        title_map_ids: ["mem_map_1"],
        estimated_tokens: 120,
        truncated: false,
      },
      now,
    )!;

    const recallText = renderRecallBlock(
      [
        {
          id: "mem_rec_1",
          kind: "fact",
          scope: "repo:/work/app",
          title: "Staging URL",
          applies_when: "deploying",
          content: "https://staging.internal:8443",
          keywords: "staging",
          origin: "agent",
          pinned: false,
          status: "active",
          superseded_by: null,
          content_hash: "h2",
          source_session: "s0",
          created_at: now,
          updated_at: now,
          last_confirmed_at: now,
        },
      ],
      "recall",
      now,
    )!;

    const watcherText = renderRecallBlock(
      [
        {
          id: "mem_watch_1",
          kind: "experience",
          scope: "repo:/work/app",
          title: "Avoid --force-with-lease on bare remote",
          applies_when: "pushing git branch",
          content: "Check remote ref first before pushing.",
          keywords: "git push",
          origin: "agent",
          pinned: false,
          status: "active",
          superseded_by: null,
          content_hash: "h3",
          source_session: "s0",
          created_at: now,
          updated_at: now,
          last_confirmed_at: now,
        },
      ],
      "fork-watcher",
      now,
    )!;

    // Build realistic DSH 0.2.3 ChatSnapshot using nested `location.turn.turn` & `timeline.turnOrder`!
    const nodes = new Map<string, any>([
      [
        "ctx:boot",
        {
          kind: "context",
          location: { kind: "session" },
          data: {
            kind: "context",
            time: now - 500,
            source: createAdapterUserMessage(bootstrapText, "instructions", { stage: "bootstrap" }).source,
            content: [{ type: "text", text: bootstrapText }],
          },
        },
      ],
      [
        "t1:user",
        {
          kind: "user",
          location: turnLoc(1),
          data: { time: now, content: [{ type: "text", text: "Deploy to staging" }] },
        },
      ],
      [
        "t1:recall",
        {
          kind: "context",
          location: stepLoc(1, 1),
          data: {
            kind: "context",
            time: now + 10,
            source: { kind: "litemem-memory", stage: "recall" },
            content: [{ type: "text", text: recallText }],
          },
        },
      ],
      [
        "t1:watcher",
        {
          kind: "context",
          location: stepLoc(1, 2),
          data: {
            kind: "context",
            time: now + 20,
            source: { kind: "litemem-memory", stage: "fork-watcher" },
            content: [{ type: "text", text: watcherText }],
          },
        },
      ],
      [
        "t1:search",
        {
          kind: "tool-call",
          location: stepLoc(1, 2),
          data: {
            root: {
              kind: "tool-result",
              name: "memory_search",
              call: { name: "memory_search", argsRaw: JSON.stringify({ query: "staging port" }) },
              isError: false,
              time: now + 30,
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    mode: "bm25_only",
                    results: [
                      {
                        score: 0.91,
                        memory: {
                          id: "mem_srch_1",
                          kind: "fact",
                          scope: "repo:/work/app",
                          title: "Staging TLS cert path",
                          applies_when: "TLS errors",
                          content: "/etc/ssl/staging.pem",
                        },
                      },
                    ],
                  }),
                },
              ],
              subCalls: [],
            },
          },
        },
      ],
      [
        "t1:tail",
        {
          kind: "turn-tail",
          location: turnLoc(1),
          data: { turn: 1, time: now + 100 },
        },
      ],
      // BLOCKER (2) REGRESSION: Turn 2 user quotes <litemem-bootstrap> & <litemem-recall> verbatim,
      // AND a third-party context node (source.kind !== "litemem-memory") also contains the XML!
      [
        "t2:user",
        {
          kind: "user",
          location: turnLoc(2),
          data: {
            time: now + 5000,
            source: { kind: "user" },
            content: [{ type: "text", text: `Please debug this XML:\n${bootstrapText}\n${recallText}` }],
          },
        },
      ],
      [
        "t2:foreign-ctx",
        {
          kind: "context",
          location: stepLoc(2, 1),
          data: {
            kind: "context",
            time: now + 5010,
            source: { kind: "other-plugin" },
            content: [{ type: "text", text: recallText }],
          },
        },
      ],
      [
        "t2:tail",
        {
          kind: "turn-tail",
          location: turnLoc(2),
          data: { turn: 2, time: now + 5100 },
        },
      ],
      // Turn 3: empty initially (used to test delayed SSE write invalidation!)
      [
        "t3:user",
        {
          kind: "user",
          location: turnLoc(3),
          data: { time: now + 10_000, content: [{ type: "text", text: "Remember this rule." }] },
        },
      ],
      [
        "t3:tail",
        {
          kind: "turn-tail",
          location: turnLoc(3),
          data: { turn: 3, time: now + 10_100 },
        },
      ],
    ]);

    const snapshot = {
      order: [...nodes.keys()],
      nodes,
      timeline: { turnOrder: [1, 2, 3] },
      locations: {
        getTurn(t: number) {
          if (t === 1) return ["t1:user", "t1:recall", "t1:watcher", "t1:search", "t1:tail"];
          if (t === 2) return ["t2:user", "t2:foreign-ctx", "t2:tail"];
          if (t === 3) return ["t3:user", "t3:tail"];
          return [];
        },
      },
    };

    // Verify real DSH 0.2.3 nested location.turn.turn parsing
    assert.equal(mod._internals.nodeTurnNumber(nodes.get("t1:recall")), 1);
    assert.equal(mod._internals.nodeTurnNumber(nodes.get("t2:user")), 2);
    assert.equal(mod._internals.nodeTurnNumber(nodes.get("ctx:boot")), undefined);
    assert.deepEqual([...mod._internals.collectLoadedTurns(snapshot).turns], [1, 2, 3]);

    // Turn 1 gets pre-turn bootstrap + recall + watcher + search
    const t1Chat = mod._internals.extractTurnChatActivity(snapshot, 1);
    assert.equal(t1Chat.reads.length, 5);
    assert.deepEqual(
      Array.from(t1Chat.reads, (r: any) => `${r.source}:${r.id}:${r.isTitleMap ? "map" : "full"}`),
      [
        "bootstrap:mem_pref_1:full",
        "bootstrap:mem_map_1:map",
        "recall:mem_rec_1:full",
        "fork-watcher:mem_watch_1:full",
        "memory_search:mem_srch_1:full",
      ],
    );

    // BLOCKER (2) ASSERTION: Turn 2 user-quoted & foreign-plugin XML MUST yield 0 reads!
    const t2Chat = mod._internals.extractTurnChatActivity(snapshot, 2);
    assert.equal(t2Chat.reads.length, 0, "User-quoted and foreign context XML MUST NOT produce fake reads");
    assert.equal(t2Chat.writes.length, 0);

    // BLOCKER (3) ASSERTION: Unattributed / pre-window historical revisions MUST NOT be misattributed to Turn 1, 2, or 3!
    const loadedTurns = mod._internals.collectLoadedTurns(snapshot).turns;
    const preWindowPayload: SessionMemoryActivityResponse = {
      ok: true,
      sessionId: "sess-42",
      turns: [],
      unattributedWrites: [
        {
          triggerReason: "revision",
          action: "create",
          id: "mem_prewindow_old",
          revisionId: 1,
          kind: "fact",
          scope: "repo:/work/app",
          title: "Ancient write from truncated pre-window turn",
          content: "Must never appear on Turn 1!",
          timestamp: now - 999_999,
        },
        {
          triggerReason: "revision",
          action: "create",
          id: "mem_bg_no_turn",
          revisionId: 2,
          kind: "fact",
          scope: "repo:/work/app",
          title: "Unattributed background write",
          content: "Must never be guessed onto Turn 3!",
          timestamp: now + 10_500,
        },
      ],
      updatedAt: now + 10_500,
    };

    for (const tNum of [1, 2, 3]) {
      const merged = mod._internals.mergeTurnActivity({
        turnNumber: tNum,
        chatActivity: mod._internals.extractTurnChatActivity(snapshot, tNum),
        hostPayload: preWindowPayload,
        snapshot,
        loadedTurns,
      });
      assert.equal(
        merged.writes.length,
        0,
        `Unattributed historical revisions MUST NOT be misattributed to Turn ${tNum}`,
      );
    }

    // BLOCKER (4) REGRESSION: Delayed write completion (>5s / idle) invalidates via shared ref-counted EventSource!
    const openedEventSources: Array<{
      url: string;
      closed: boolean;
      listeners: Map<string, Set<() => void>>;
      emit(type: string): void;
    }> = [];

    class FakeEventSource {
      url: string;
      closed = false;
      listeners = new Map<string, Set<() => void>>();
      constructor(url: string) {
        this.url = url;
        openedEventSources.push(this);
      }
      addEventListener(type: string, fn: () => void) {
        let s = this.listeners.get(type);
        if (!s) {
          s = new Set();
          this.listeners.set(type, s);
        }
        s.add(fn);
      }
      removeEventListener(type: string, fn: () => void) {
        this.listeners.get(type)?.delete(fn);
      }
      emit(type: string) {
        for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
      }
      close() {
        this.closed = true;
      }
    }

    let hostResponsePayload: SessionMemoryActivityResponse = {
      ok: true,
      sessionId: "sess-42",
      turns: [],
      unattributedWrites: [],
      updatedAt: now,
    };

    let fetchCalls = 0;
    const sseStore = mod._internals.createSessionActivityStore({
      eventSourceImpl: FakeEventSource,
      fetchImpl: async () => {
        fetchCalls++;
        return new Response(JSON.stringify(hostResponsePayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const TailComp = mod._internals.createTurnMemoryTailComponent(sseStore);
    const useChat = (selector: (snap: any) => any) => selector(snapshot);

    // Mount Turn 3 while Host has 0 writes -> renders null, opens exactly 1 EventSource!
    const initialT3 = renderTree(TailComp, {
      sessionId: "sess-42",
      turn: { turn: 3 },
      seq: 30,
      useChat,
    });
    assert.equal(initialT3, null, "Initially empty Turn 3 renders null");
    assert.equal(openedEventSources.length, 1);
    assert.match(
      openedEventSources[0]!.url,
      /^\/api\/local\/litemem-memory\/session-activity\/stream\?sessionId=sess-42$/u,
    );
    await sseStore.refresh("sess-42");

    // Simulate a delayed write completing 30 minutes later (idle_timer!) -> SSE invalidation fires!
    hostResponsePayload = {
      ok: true,
      sessionId: "sess-42",
      turns: [
        {
          turn: 1,
          reads: [],
          writes: [
            {
              triggerReason: "turn_end_throttle",
              action: "create",
              id: "mem_w_1",
              revisionId: 21,
              kind: "fact",
              scope: "repo:/work/app",
              title: "Staging requires mTLS",
              content: "Pass client cert when calling staging.",
              reason: "silent background extract",
              timestamp: now + 200,
            },
          ],
          updatedAt: now + 200,
        },
        {
          turn: 3,
          reads: [],
          writes: [
            {
              triggerReason: "idle_timer",
              action: "create",
              id: "mem_idle_3",
              revisionId: 99,
              kind: "preference",
              scope: "global",
              title: "Delayed idle write",
              content: "Persisted after 1h idle via SSE invalidation.",
              timestamp: now + 3_600_000,
            },
          ],
          updatedAt: now + 3_600_000,
        },
      ],
      unattributedWrites: [],
      updatedAt: now + 3_600_000,
    };

    const callsBeforeSse = fetchCalls;
    openedEventSources[0]!.emit("activity");
    // Wait for the forced refresh triggered by SSE event to resolve
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(fetchCalls > callsBeforeSse, "SSE activity event must trigger immediate refresh");

    const updatedT3 = renderTree(TailComp, {
      sessionId: "sess-42",
      turn: { turn: 3 },
      seq: 30,
      useChat,
    });
    assert.ok(updatedT3, "Delayed idle write must appear immediately after SSE invalidation");
    assert.match(collectText(updatedT3), /记忆活动 · 写 1 条/u);

    // Unmount Turn 3 -> shared EventSource MUST close cleanly and detach listeners!
    unmount();
    assert.equal(openedEventSources[0]!.closed, true, "EventSource must close on last subscriber unmount");
    assert.equal(openedEventSources[0]!.listeners.get("activity")?.size ?? 0, 0);

    // Verify Turn 2 (user-quoted XML + foreign context) still renders null!
    const t2Tree = renderTree(TailComp, {
      sessionId: "sess-42",
      turn: { turn: 2 },
      seq: 20,
      useChat,
    });
    assert.equal(t2Tree, null, "User-quoted XML turn must render null");
    unmount();

    // Verify Turn 1 (5 reads + 1 write): collapsed -> expanded -> verbatim detail -> English locale
    renderTree(TailComp, { sessionId: "sess-42", turn: { turn: 1 }, seq: 10, useChat });
    await sseStore.refresh("sess-42", { force: true });
    const collapsedT1 = renderTree(TailComp, {
      sessionId: "sess-42",
      turn: { turn: 1 },
      seq: 10,
      useChat,
    });
    assert.match(collectText(collapsedT1), /记忆活动 · 读 5 条 · 写 1 条/u);

    const triggerBtn = findAllNodes(
      collapsedT1,
      (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-trigger"),
    )[0];
    triggerBtn.props.onClick();

    const expandedT1 = renderTree(TailComp, {
      sessionId: "sess-42",
      turn: { turn: 1 },
      seq: 10,
      useChat,
    });
    const expandedText = collectText(expandedT1);
    assert.match(expandedText, /本轮读取/u);
    assert.match(expandedText, /本轮写入/u);
    assert.match(expandedText, /Staging requires mTLS/u);

    // Switch locale to English live
    activeLocale = "en-US";
    for (const fn of localeSubs) fn();
    const enTree = renderTree(TailComp, {
      sessionId: "sess-42",
      turn: { turn: 1 },
      seq: 10,
      useChat,
    });
    assert.match(collectText(enTree), /Memory activity · 5 read · 1 written/u);
    assert.match(collectText(enTree), /Reads this turn/u);
    assert.match(collectText(enTree), /Writes this turn/u);

    // Abort safety test on hanging fetch + EventSource cleanup
    let capturedSignal: AbortSignal | undefined;
    const hangingStore = mod._internals.createSessionActivityStore({
      eventSourceImpl: FakeEventSource,
      fetchImpl(_url: string, init: RequestInit) {
        capturedSignal = init.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    });
    const unsubHang = hangingStore.subscribe("sess-abort", () => {});
    const pendingHang = hangingStore.refresh("sess-abort");
    const abortEs = openedEventSources[openedEventSources.length - 1]!;
    assert.equal(abortEs.closed, false);
    assert.equal(capturedSignal?.aborted, false);
    unsubHang();
    assert.equal(capturedSignal?.aborted, true, "In-flight fetch must abort on unmount");
    assert.equal(abortEs.closed, true, "EventSource must close on unmount");
    await pendingHang;

    unmount();
    sseStore.disposeAll();
    disposePlugin();
    assert.equal(disposedSlots.has("conversation.chat.turnTail"), true);
    assert.equal(disposedSlots.has("conversation.input.dock"), true);
  });

  it("strictly matches writes by exact revisionId only (Turn 10 update:m rev4 never displays pre-window unattributed update:m rev2) and refreshes on the FIRST SSE ready event", async () => {
    const { ReactStub, renderTree, unmount } = createMiniReact();
    const { mod } = loadClientModule(ReactStub);
    const now = 1_700_600_000_000;

    // 1. Reproduce Turn 10 explicit trigger_memory_update returning updatedIds:["m"]
    //    with Host turn 10 carrying exact rev4 alongside pre-window unattributed rev2 (also update:m).
    const nodes = new Map<string, any>([
      [
        "t10:user",
        {
          kind: "user",
          location: turnLoc(10),
          data: { time: now, content: [{ type: "text", text: "Update memory m" }] },
        },
      ],
      [
        "t10:trigger",
        {
          kind: "tool-call",
          location: stepLoc(10, 1),
          data: {
            root: {
              kind: "tool-result",
              name: "trigger_memory_update",
              call: { name: "trigger_memory_update", argsRaw: "{}" },
              isError: false,
              time: now + 50,
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    status: "completed",
                    reason: "explicit_tool",
                    createdIds: [],
                    updatedIds: ["m"],
                    supersededIds: [],
                    deletedIds: [],
                    toolCallsExecuted: 2,
                    cursorAdvancedTo: 10,
                    summary: "Persisted memory updates: updated=1.",
                  }),
                },
              ],
              subCalls: [],
            },
          },
        },
      ],
      [
        "t10:tail",
        {
          kind: "turn-tail",
          location: turnLoc(10),
          data: { turn: 10, time: now + 100 },
        },
      ],
    ]);

    const snapshot = {
      order: [...nodes.keys()],
      nodes,
      timeline: { turnOrder: [10] },
      locations: {
        getTurn(t: number) {
          return t === 10 ? ["t10:user", "t10:trigger", "t10:tail"] : [];
        },
      },
    };

    const hostPayload: SessionMemoryActivityResponse = {
      ok: true,
      sessionId: "sess-rev-strict",
      turns: [
        {
          turn: 10,
          reads: [],
          writes: [
            {
              triggerReason: "explicit_tool",
              action: "update",
              id: "m",
              revisionId: 4,
              kind: "fact",
              scope: "global",
              title: "Memory m v4 (Turn 10)",
              content: "exact turn 10 body",
              timestamp: now + 50,
            },
          ],
          updatedAt: now + 50,
        },
      ],
      unattributedWrites: [
        {
          triggerReason: "revision",
          action: "update",
          id: "m",
          revisionId: 2,
          kind: "fact",
          scope: "global",
          title: "Memory m v2 (pre-window)",
          content: "stale pre-window body that MUST NOT appear on Turn 10",
          timestamp: now - 500_000,
        },
      ],
      updatedAt: now + 50,
    };

    const t10Chat = mod._internals.extractTurnChatActivity(snapshot, 10);
    const mergedT10 = mod._internals.mergeTurnActivity({
      turnNumber: 10,
      chatActivity: t10Chat,
      hostPayload,
    });
    assert.equal(mergedT10.writes.length, 1, "Turn 10 MUST display ONLY rev4, never unattributed rev2");
    assert.equal(mergedT10.writes[0].revisionId, 4);
    assert.equal(mergedT10.writes[0].title, "Memory m v4 (Turn 10)");

    // 2. Race regression: write completes AFTER initial GET finishes (within cooldown window)
    //    and BEFORE the FIRST SSE "ready" event arrives!
    const createdEs: Array<{
      url: string;
      closed: boolean;
      emit(type: string): void;
    }> = [];

    class ReadyRaceEventSource {
      url: string;
      closed = false;
      listeners = new Map<string, Set<() => void>>();
      constructor(url: string) {
        this.url = url;
        createdEs.push(this);
      }
      addEventListener(type: string, fn: () => void) {
        let s = this.listeners.get(type);
        if (!s) {
          s = new Set();
          this.listeners.set(type, s);
        }
        s.add(fn);
      }
      removeEventListener(type: string, fn: () => void) {
        this.listeners.get(type)?.delete(fn);
      }
      emit(type: string) {
        for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
      }
      close() {
        this.closed = true;
      }
    }

    let currentHostData: SessionMemoryActivityResponse = {
      ok: true,
      sessionId: "sess-ready-race",
      turns: [],
      unattributedWrites: [],
      updatedAt: now,
    };

    let fetchCount = 0;
    const raceStore = mod._internals.createSessionActivityStore({
      eventSourceImpl: ReadyRaceEventSource,
      fetchImpl: async () => {
        fetchCount++;
        return new Response(JSON.stringify(currentHostData), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const TailComp = mod._internals.createTurnMemoryTailComponent(raceStore);
    const useChat = (selector: (snap: any) => any) => selector(snapshot);

    // Initial mount fires initial GET (returns empty -> renders null)
    const beforeReady = renderTree(TailComp, {
      sessionId: "sess-ready-race",
      turn: { turn: 10 },
      seq: 100,
      useChat,
    });
    assert.equal(beforeReady, null);
    await new Promise((r) => setTimeout(r, 15));
    const countAfterInitialGet = fetchCount;
    assert.ok(countAfterInitialGet >= 1);
    assert.equal(createdEs.length, 1);

    // Write commits AFTER initial GET completed, BEFORE SSE "ready" attaches!
    currentHostData = hostPayload;

    // FIRST SSE "ready" event arrives -> MUST refresh immediately (bypassing 400ms cooldown)!
    createdEs[0]!.emit("ready");
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(
      fetchCount > countAfterInitialGet,
      "First SSE ready event MUST trigger a fresh GET to close the subscribe-snapshot race",
    );

    const afterFirstReady = renderTree(TailComp, {
      sessionId: "sess-ready-race",
      turn: { turn: 10 },
      seq: 100,
      useChat,
    });
    assert.ok(afterFirstReady, "Write committed before first SSE ready must render immediately");
    assert.match(collectText(afterFirstReady), /记忆活动 · 写 1 条/u);

    // Expand to confirm ONLY rev4 is displayed and NEVER rev2
    const btn = findAllNodes(
      afterFirstReady,
      (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-trigger"),
    )[0];
    btn.props.onClick();
    const expanded = renderTree(TailComp, {
      sessionId: "sess-ready-race",
      turn: { turn: 10 },
      seq: 100,
      useChat,
    });
    const expandedText = collectText(expanded);
    assert.match(expandedText, /Memory m v4 \(Turn 10\)/u);
    assert.doesNotMatch(expandedText, /Memory m v2 \(pre-window\)/u);

    unmount();
    raceStore.disposeAll();
    assert.equal(createdEs[0]!.closed, true);
  });

  it("Host GET/PATCH/DELETE /api/local/litemem-memory/memory enforces strict validation, CAS 409 with current, SSE invalidation, and 0 LLM message mutation", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const client = new LiteMemClient({ baseUrl: srv.url });

    try {
      const c1 = await store.create({
        kind: "fact",
        scope: "repo:/work/demo",
        title: "Staging port 8080",
        applies_when: "deploying staging",
        keywords: "staging port",
        pinned: false,
        content: "Staging runs on 8080.",
        source_session: "sess-crud-1",
      });
      const mem = c1.memory!;

      const c2 = await store.create({
        kind: "experience",
        scope: "global",
        title: "Query fallback delete target",
        content: "To be deleted via ?id= query fallback.",
      });
      const mem2 = c2.memory!;

      const llm = createScriptedLlm(() => textStopChunks("ok"));
      const host = createMockHost({ llm, withConnection: true, useCordisInject: true });
      const adapter = new LiteMemDshAdapter(
        host.ctx,
        { baseUrl: srv.url, activityStorePath: null, idleFlushMs: 0 },
        client,
      );
      adapter.mount();

      const { messages, session, agent } = createMockSession("sess-crud-1", "/work/demo");
      await host.emitAsync("agent/created", { agent, source: "create" });
      const initialMessagesSnapshot = JSON.stringify(messages);

      const memRoute = host.registeredRoutes.get(LITEMEM_MEMORY_ITEM_PATH)!;
      const streamRoute = host.registeredRoutes.get(LITEMEM_SESSION_ACTIVITY_STREAM_PATH)!;
      assert.ok(memRoute);
      assert.ok(streamRoute);

      // Subscribe SSE stream before mutations
      const sseAbort = new AbortController();
      const sseRes = await streamRoute.fetch(
        new Request(`http://localhost${LITEMEM_SESSION_ACTIVITY_STREAM_PATH}?sessionId=sess-crud-1`, {
          signal: sseAbort.signal,
        }),
      );
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      const readyChunk = await reader.read();
      assert.match(decoder.decode(readyChunk.value), /event: ready/u);

      // 1. GET happy path + 400 + 404
      const getOk = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}?id=${encodeURIComponent(mem.id)}`),
      );
      assert.equal(getOk.status, 200);
      const getOkBody = (await getOk.json()) as any;
      assert.equal(getOkBody.ok, true);
      assert.equal(getOkBody.memory.id, mem.id);
      assert.equal(getOkBody.memory.updated_at, mem.updated_at);

      const getMissingId = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`),
      );
      assert.equal(getMissingId.status, 400);

      const getCtrlId = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}?id=${encodeURIComponent("bad\nid")}`),
      );
      assert.equal(getCtrlId.status, 400);

      const getNotFound = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}?id=mem_missing_999`),
      );
      assert.equal(getNotFound.status, 404);
      const getNotFoundBody = (await getNotFound.json()) as any;
      assert.equal(getNotFoundBody.ok, false);
      assert.equal(getNotFoundBody.error, "NOT_FOUND");

      // 2. PATCH validation errors
      const patchNoFields = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: mem.id }),
        }),
      );
      assert.equal(patchNoFields.status, 400);

      const patchBadKind = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: mem.id, kind: "bogus" }),
        }),
      );
      assert.equal(patchBadKind.status, 400);

      const patchUnknownField = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: mem.id, title: "Valid", replaces: [mem2.id] }),
        }),
      );
      assert.equal(patchUnknownField.status, 400);

      const patchMalformed = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: "{not json",
        }),
      );
      assert.equal(patchMalformed.status, 400);

      // 3. PATCH happy path with expected_updated_at + sessionId -> 200 + SSE invalidation
      const patchOk = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: mem.id,
            title: "Staging port 8443",
            kind: "preference",
            scope: "global",
            applies_when: "staging TLS",
            keywords: "staging 8443 tls",
            pinned: true,
            content: "Staging now listens on HTTPS 8443.",
            expected_updated_at: mem.updated_at,
            sessionId: "sess-crud-1",
          }),
        }),
      );
      assert.equal(patchOk.status, 200);
      const patchOkBody = (await patchOk.json()) as any;
      assert.equal(patchOkBody.ok, true);
      assert.equal(patchOkBody.memory.title, "Staging port 8443");
      assert.equal(patchOkBody.memory.kind, "preference");
      assert.equal(patchOkBody.memory.scope, "global");
      assert.equal(patchOkBody.memory.applies_when, "staging TLS");
      assert.equal(patchOkBody.memory.keywords, "staging 8443 tls");
      assert.equal(patchOkBody.memory.pinned, true);
      assert.equal(patchOkBody.memory.content, "Staging now listens on HTTPS 8443.");
      assert.equal(typeof patchOkBody.revision_id, "number");

      const sseAfterPatch = await reader.read();
      assert.match(decoder.decode(sseAfterPatch.value), /event: activity/u);

      // 4. PATCH 409 CAS conflict with stale expected_updated_at returns latest `current`
      const patchConflict = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: mem.id,
            title: "Stale overwrite attempt",
            expected_updated_at: mem.updated_at,
          }),
        }),
      );
      assert.equal(patchConflict.status, 409);
      const patchConflictBody = (await patchConflict.json()) as any;
      assert.equal(patchConflictBody.ok, false);
      assert.equal(patchConflictBody.error, "CONFLICT");
      assert.equal(patchConflictBody.current.title, "Staging port 8443");
      assert.equal(patchConflictBody.current.updated_at, patchOkBody.memory.updated_at);

      // 5. PATCH 404 on unknown ID
      const patchNotFound = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "mem_missing_999", title: "Nope" }),
        }),
      );
      assert.equal(patchNotFound.status, 404);

      // 6. DELETE 409 CAS conflict on stale expected_updated_at returns `current`
      const delConflict = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: mem.id,
            expected_updated_at: mem.updated_at,
          }),
        }),
      );
      assert.equal(delConflict.status, 409);
      const delConflictBody = (await delConflict.json()) as any;
      assert.equal(delConflictBody.ok, false);
      assert.equal(delConflictBody.error, "CONFLICT");
      assert.equal(delConflictBody.current.updated_at, patchOkBody.memory.updated_at);

      // 7. DELETE happy path with current expected_updated_at + SSE invalidation
      const delOk = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: mem.id,
            expected_updated_at: patchOkBody.memory.updated_at,
            sessionId: "sess-crud-1",
          }),
        }),
      );
      assert.equal(delOk.status, 200);
      const delOkBody = (await delOk.json()) as any;
      assert.equal(delOkBody.ok, true);
      assert.equal(delOkBody.deleted, true);
      assert.equal(delOkBody.id, mem.id);
      assert.equal(typeof delOkBody.revision_id, "number");

      const sseAfterDelete = await reader.read();
      assert.match(decoder.decode(sseAfterDelete.value), /event: activity/u);

      // 8. DELETE via ?id= query fallback (no body)
      const delQuery = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}?id=${encodeURIComponent(mem2.id)}`, {
          method: "DELETE",
        }),
      );
      assert.equal(delQuery.status, 200);
      const delQueryBody = (await delQuery.json()) as any;
      assert.equal(delQueryBody.ok, true);
      assert.equal(delQueryBody.deleted, true);
      assert.equal(delQueryBody.id, mem2.id);

      // 9. DELETE 404 & 400 & 405
      const delMissing = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}?id=mem_missing_999`, {
          method: "DELETE",
        }),
      );
      assert.equal(delMissing.status, 404);

      const delNoId = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`, { method: "DELETE" }),
      );
      assert.equal(delNoId.status, 400);

      const methodNotAllowed = await memRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`, { method: "POST" }),
      );
      assert.equal(methodNotAllowed.status, 405);
      assert.equal(methodNotAllowed.headers.get("allow"), "GET, PATCH, DELETE");

      // 10. 0 KV-cache impact: LLM conversation messages[] MUST remain byte-identical!
      assert.equal(JSON.stringify(messages), initialMessagesSnapshot);
      assert.equal(session.deriveMessages().length, messages.length);

      sseAbort.abort();
      await reader.read();
      await adapter.dispose();

      // 11. Upstream unreachable returns 502 without leaking raw stack traces
      const deadClient = new LiteMemClient({
        baseUrl: "http://127.0.0.1:1",
        fetchImpl: async () => {
          throw new Error("connect ECONNREFUSED 127.0.0.1:1");
        },
      });
      const deadHost = createMockHost({ llm, withConnection: true, useCordisInject: false });
      const deadAdapter = new LiteMemDshAdapter(
        deadHost.ctx,
        { baseUrl: "http://127.0.0.1:1", activityStorePath: null },
        deadClient,
      );
      deadAdapter.mount();
      const deadRoute = deadHost.registeredRoutes.get(LITEMEM_MEMORY_ITEM_PATH)!;
      const errRes = await deadRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}?id=${encodeURIComponent(mem.id)}`),
      );
      assert.equal(errRes.status, 502);
      const errText = await errRes.text();
      assert.doesNotMatch(errText, /at\s+\w+\s*\(/u, "Must never leak stack traces");
      await deadAdapter.dispose();
    } finally {
      await srv.close();
      store.close();
    }
  });

  it("Client UI renders 记忆活动 / Memory activity across all states and executes inline Edit (CAS 409 + dead guard) and inline Delete (two-step confirm, no window.confirm)", async () => {
    const { ReactStub, renderTree, unmount } = createMiniReact();
    const { mod } = loadClientModule(ReactStub);

    let activeLocale = "zh-CN";
    const localeSubs = new Set<() => void>();
    const disposePlugin = mod.apply({
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: () => () => {},
      },
      inject(services: string[], cb: (scope: any) => any) {
        if (services.includes("locale")) {
          const cleanup = cb({
            get: () => ({
              getSnapshot: () => ({ active: activeLocale }),
              subscribe: (fn: () => void) => {
                localeSubs.add(fn);
                return () => localeSubs.delete(fn);
              },
            }),
          });
          return { dispose: () => cleanup?.() };
        }
        return { dispose: () => {} };
      },
    });

    // 1. Pill labels across read-only / write-only / read+write in ZH and EN
    assert.equal(mod._internals.formatPillLabel(3, 0), "记忆活动 · 读 3 条");
    assert.equal(mod._internals.formatPillLabel(0, 2), "记忆活动 · 写 2 条");
    assert.equal(mod._internals.formatPillLabel(3, 1), "记忆活动 · 读 3 条 · 写 1 条");

    activeLocale = "en-US";
    for (const fn of localeSubs) fn();
    assert.equal(mod._internals.formatPillLabel(3, 0), "Memory activity · 3 read");
    assert.equal(mod._internals.formatPillLabel(0, 2), "Memory activity · 2 written");
    assert.equal(mod._internals.formatPillLabel(3, 1), "Memory activity · 3 read · 1 written");

    activeLocale = "zh-CN";
    for (const fn of localeSubs) fn();

    // 2. Build turn with Read items (Bootstrap full + Title Map) and Write item
    const now = 1_700_700_000_000;
    const bootstrapText = renderBootstrapBlock(
      {
        scope: "repo:/work/ui",
        preferences: [
          {
            id: "mem_edit_1",
            kind: "preference",
            scope: "global",
            title: "Original preference title",
            applies_when: "coding",
            content: "Original body content.",
            keywords: "orig",
            origin: "user",
            pinned: false,
            status: "active",
            superseded_by: null,
            content_hash: "h1",
            source_session: "s-ui",
            created_at: now,
            updated_at: 1000,
            last_confirmed_at: now,
          },
        ],
        title_map: [
          {
            id: "mem_dead_1",
            kind: "experience",
            scope: "repo:/work/ui",
            title: "Superseded map entry",
            applies_when: "debugging",
            source_session: "s-ui",
            updated_at: 1000,
          },
        ],
        included_ids: ["mem_edit_1"],
        title_map_ids: ["mem_dead_1"],
        estimated_tokens: 90,
        truncated: false,
      },
      now,
    )!;

    const nodes = new Map<string, any>([
      [
        "t1:boot",
        {
          kind: "context",
          location: stepLoc(1, 1),
          data: {
            kind: "context",
            time: now,
            source: { kind: "litemem-memory", stage: "bootstrap" },
            content: [{ type: "text", text: bootstrapText }],
          },
        },
      ],
      [
        "t1:tail",
        { kind: "turn-tail", location: turnLoc(1), data: { turn: 1, time: now + 50 } },
      ],
    ]);

    const snapshot = {
      order: [...nodes.keys()],
      nodes,
      timeline: { turnOrder: [1] },
      locations: {
        getTurn: (t: number) => (t === 1 ? ["t1:boot", "t1:tail"] : []),
      },
    };
    const useChat = (selector: (snap: any) => any) => selector(snapshot);

    const hostActivity: SessionMemoryActivityResponse = {
      ok: true,
      sessionId: "sess-ui-crud",
      turns: [
        {
          turn: 1,
          reads: [],
          writes: [
            {
              triggerReason: "explicit_tool",
              action: "create",
              id: "mem_del_1",
              revisionId: 7,
              kind: "fact",
              scope: "repo:/work/ui",
              title: "Deletable write fact",
              content: "Will be deleted inline.",
              timestamp: now + 20,
            },
            {
              triggerReason: "explicit_tool",
              action: "create",
              id: "mem_fresh_del",
              revisionId: 8,
              kind: "fact",
              scope: "repo:/work/ui",
              title: "Fresh unedited memory",
              content: "Deleted directly without prior edit.",
              timestamp: now + 25,
            },
            {
              triggerReason: "explicit_tool",
              action: "create",
              id: "mem_already_deleted",
              revisionId: 9,
              kind: "fact",
              scope: "repo:/work/ui",
              title: "Externally deleted memory",
              content: "Already deleted in another session.",
              timestamp: now + 30,
            },
          ],
          updatedAt: now + 30,
        },
      ],
      unattributedWrites: [],
      updatedAt: now + 30,
    };

    // Live mock backend records (real CAS enforcement — zero fabricated 409s!)
    const liveRecords: Record<string, any> = {
      mem_edit_1: {
        id: "mem_edit_1",
        kind: "preference",
        scope: "global",
        title: "Original preference title",
        applies_when: "coding",
        keywords: "orig",
        pinned: false,
        content: "Original body content.",
        status: "active",
        superseded_by: null,
        updated_at: 1000,
      },
      mem_dead_1: {
        id: "mem_dead_1",
        kind: "experience",
        scope: "repo:/work/ui",
        title: "Superseded map entry",
        applies_when: "debugging",
        keywords: "",
        pinned: false,
        content: "Old body",
        status: "superseded",
        superseded_by: "mem_replacement_9",
        updated_at: 1100,
      },
      mem_del_1: {
        id: "mem_del_1",
        kind: "fact",
        scope: "repo:/work/ui",
        title: "Deletable write fact",
        applies_when: "",
        keywords: "",
        pinned: false,
        content: "Will be deleted inline.",
        status: "active",
        superseded_by: null,
        updated_at: 2000,
      },
      mem_fresh_del: {
        id: "mem_fresh_del",
        kind: "fact",
        scope: "repo:/work/ui",
        title: "Fresh unedited memory",
        applies_when: "",
        keywords: "",
        pinned: false,
        content: "Deleted directly without prior edit.",
        status: "active",
        superseded_by: null,
        updated_at: 3000,
      },
      mem_already_deleted: {
        id: "mem_already_deleted",
        kind: "fact",
        scope: "repo:/work/ui",
        title: "Externally deleted memory",
        applies_when: "",
        keywords: "",
        pinned: false,
        content: "Already deleted in another session.",
        status: "deleted",
        superseded_by: null,
        updated_at: 4000,
      },
    };

    const requests: Array<{ method: string; url: string; body?: any }> = [];
    let releaseDeferredGet: (() => void) | null = null;
    let deferNextGetForId: string | null = null;
    let nextRevisionId = 55;

    const crudStore = mod._internals.createSessionActivityStore({
      eventSourceImpl: null,
      fetchImpl: async (url: string, init: RequestInit = {}) => {
        const method = (init.method || "GET").toUpperCase();
        const parsedBody = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
        requests.push({ method, url, body: parsedBody });

        if (url.startsWith(LITEMEM_SESSION_ACTIVITY_PATH)) {
          return new Response(JSON.stringify(hostActivity), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        if (url.startsWith(LITEMEM_MEMORY_ITEM_PATH)) {
          if (method === "GET") {
            const u = new URL(url, "http://localhost");
            const id = u.searchParams.get("id") || "";
            if (deferNextGetForId === id) {
              deferNextGetForId = null;
              await new Promise<void>((resolve) => {
                releaseDeferredGet = resolve;
              });
            }
            const rec = liveRecords[id];
            if (!rec) {
              return new Response(JSON.stringify({ ok: false, error: "NOT_FOUND", message: "Not found" }), {
                status: 404,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(JSON.stringify({ ok: true, memory: { ...rec } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }

          if (method === "PATCH") {
            assert.equal(
              typeof parsedBody?.expected_updated_at,
              "number",
              "PATCH must always include numeric expected_updated_at CAS",
            );
            assert.ok(Number.isFinite(parsedBody.expected_updated_at));
            const rec = liveRecords[parsedBody.id];
            if (!rec) {
              return new Response(JSON.stringify({ ok: false, error: "NOT_FOUND", message: "Not found" }), {
                status: 404,
                headers: { "content-type": "application/json" },
              });
            }
            if (rec.status !== "active" || parsedBody.expected_updated_at !== rec.updated_at) {
              return new Response(
                JSON.stringify({
                  ok: false,
                  error: "CONFLICT",
                  message: "Modified concurrently",
                  current: { ...rec },
                }),
                { status: 409, headers: { "content-type": "application/json" } },
              );
            }
            rec.title = parsedBody.title;
            rec.kind = parsedBody.kind;
            rec.scope = parsedBody.scope;
            rec.applies_when = parsedBody.applies_when;
            rec.keywords = parsedBody.keywords;
            rec.pinned = parsedBody.pinned;
            rec.content = parsedBody.content;
            rec.updated_at = rec.updated_at + 100;
            return new Response(
              JSON.stringify({ ok: true, memory: { ...rec }, revision_id: nextRevisionId++ }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }

          if (method === "DELETE") {
            assert.equal(
              typeof parsedBody?.expected_updated_at,
              "number",
              "EVERY DELETE must include numeric expected_updated_at CAS",
            );
            assert.ok(
              Number.isFinite(parsedBody.expected_updated_at),
              "DELETE expected_updated_at must be finite",
            );
            const rec = liveRecords[parsedBody.id];
            if (!rec) {
              return new Response(JSON.stringify({ ok: false, error: "NOT_FOUND", message: "Not found" }), {
                status: 404,
                headers: { "content-type": "application/json" },
              });
            }
            if (rec.status !== "active" || parsedBody.expected_updated_at !== rec.updated_at) {
              return new Response(
                JSON.stringify({
                  ok: false,
                  error: "CONFLICT",
                  message: "Modified concurrently",
                  current: { ...rec },
                }),
                { status: 409, headers: { "content-type": "application/json" } },
              );
            }
            rec.status = "deleted";
            rec.updated_at = rec.updated_at + 100;
            return new Response(
              JSON.stringify({ ok: true, deleted: true, id: rec.id, revision_id: nextRevisionId++ }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
        }

        return new Response("{}", { status: 404 });
      },
    });

    const TailComp = mod._internals.createTurnMemoryTailComponent(crudStore);
    const props = { sessionId: "sess-ui-crud", turn: { turn: 1 }, seq: 1, useChat };

    renderTree(TailComp, props);
    await crudStore.refresh("sess-ui-crud", { force: true });

    // Open turn-tail card
    let tree = renderTree(TailComp, props);
    assert.match(collectText(tree), /记忆活动 · 读 2 条 · 写 3 条/u);
    const pillBtn = findAllNodes(
      tree,
      (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-trigger"),
    )[0];
    pillBtn.props.onClick();
    tree = renderTree(TailComp, props);

    // Expand Read item `mem_edit_1`
    const readRowBtn = findAllNodes(
      tree,
      (n) =>
        n.type === "div" &&
        n.props?.["data-memory-id"] === "mem_edit_1",
    )[0].props.children;
    const expandMemEditBtn = findAllNodes(readRowBtn, (n) => n.type === "button")[0];
    expandMemEditBtn.props.onClick();
    tree = renderTree(TailComp, props);

    // Click Edit -> triggers live GET
    const editBtn = findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "edit",
    )[0];
    assert.ok(editBtn);
    assert.equal(editBtn.props.disabled, false);
    editBtn.props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderTree(TailComp, props);

    // Editor should now be open and prefilled with live record
    const titleInput = findAllNodes(tree, (n) => n.type === "input" && n.props?.name === "title")[0];
    const kindSelect = findAllNodes(tree, (n) => n.type === "select" && n.props?.name === "kind")[0];
    const scopeInput = findAllNodes(tree, (n) => n.type === "input" && n.props?.name === "scope")[0];
    const appliesInput = findAllNodes(tree, (n) => n.type === "input" && n.props?.name === "applies_when")[0];
    const keywordsInput = findAllNodes(tree, (n) => n.type === "input" && n.props?.name === "keywords")[0];
    const contentArea = findAllNodes(tree, (n) => n.type === "textarea" && n.props?.name === "content")[0];
    const pinnedBox = findAllNodes(tree, (n) => n.type === "input" && n.props?.name === "pinned")[0];
    assert.equal(titleInput.props.value, "Original preference title");
    assert.equal(kindSelect.props.value, "preference");
    assert.equal(pinnedBox.props.checked, false);

    // Simulate a real concurrent server edit bumping updated_at from 1000 -> 1500 before Save!
    liveRecords.mem_edit_1.title = "Concurrent server title";
    liveRecords.mem_edit_1.content = "Concurrent server content";
    liveRecords.mem_edit_1.updated_at = 1500;

    // Modify fields & click Save -> sends expected_updated_at=1000 -> real CAS 409 CONFLICT
    titleInput.props.onChange({ target: { value: "Updated preference title" } });
    kindSelect.props.onChange({ target: { value: "fact" } });
    scopeInput.props.onChange({ target: { value: "repo:/work/ui" } });
    appliesInput.props.onChange({ target: { value: "all TS edits" } });
    keywordsInput.props.onChange({ target: { value: "strict ts" } });
    contentArea.props.onChange({ target: { value: "Updated body content." } });
    pinnedBox.props.onChange({ target: { checked: true } });
    tree = renderTree(TailComp, props);

    const saveBtn1 = findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "save-edit",
    )[0];
    saveBtn1.props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderTree(TailComp, props);

    // Verify 409 conflict banner & Reload latest button
    assert.match(collectText(tree), /版本冲突/u);
    const reloadBtn = findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "reload-latest",
    )[0];
    assert.ok(reloadBtn, "409 conflict must offer Reload latest button");

    // Click Reload latest -> loads concurrent server version + fresh expected_updated_at=1500
    reloadBtn.props.onClick();
    tree = renderTree(TailComp, props);
    const reloadedTitleInput = findAllNodes(tree, (n) => n.type === "input" && n.props?.name === "title")[0];
    assert.equal(reloadedTitleInput.props.value, "Concurrent server title");

    // Edit again & save -> succeeds!
    reloadedTitleInput.props.onChange({ target: { value: "Merged final title" } });
    findAllNodes(tree, (n) => n.type === "input" && n.props?.name === "pinned")[0].props.onChange({
      target: { checked: true },
    });
    findAllNodes(tree, (n) => n.type === "textarea" && n.props?.name === "content")[0].props.onChange({
      target: { value: "Merged final body." },
    });
    tree = renderTree(TailComp, props);
    findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "save-edit",
    )[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderTree(TailComp, props);

    // Displayed row updates immediately with new title, content, 置顶 badge, and brief 已保存 badge!
    const afterSaveText = collectText(tree);
    assert.match(afterSaveText, /Merged final title/u);
    assert.match(afterSaveText, /Merged final body\./u);
    assert.match(afterSaveText, /置顶/u);
    assert.match(afterSaveText, /已保存/u);

    // 3. Dead record guard: expand `mem_dead_1` (Title Map entry whose live status is `superseded`)
    const deadRow = findAllNodes(
      tree,
      (n) => n.type === "div" && n.props?.["data-memory-id"] === "mem_dead_1",
    )[0];
    findAllNodes(deadRow, (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-row"))[0].props.onClick();
    tree = renderTree(TailComp, props);
    findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "edit",
    )[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderTree(TailComp, props);

    assert.equal(
      findAllNodes(tree, (n) => n.props?.["data-litemem-crud"] === "editor").length,
      0,
      "Must NOT open editor for superseded/deleted record",
    );
    assert.match(collectText(tree), /mem_replacement_9/u);
    assert.match(collectText(tree), /已覆盖/u);
    const deadEditBtn = findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "edit",
    )[0];
    assert.equal(deadEditBtn.props.disabled, true, "Edit must be disabled on superseded record");

    // 4a. Fresh row Delete (`mem_fresh_del`, never edited):
    //     Click Delete -> triggers live GET (Confirm disabled while loading) -> resolves with T=3000 ->
    //     First DELETE sends exact numeric expected_updated_at=3000 -> succeeds cleanly!
    const freshRow = findAllNodes(
      tree,
      (n) => n.type === "div" && n.props?.["data-memory-id"] === "mem_fresh_del",
    )[0];
    findAllNodes(freshRow, (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-row"))[0].props.onClick();
    tree = renderTree(TailComp, props);

    const deleteCallsBeforeFresh = requests.filter((r) => r.method === "DELETE").length;
    deferNextGetForId = "mem_fresh_del";
    findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "delete",
    )[0].props.onClick();
    tree = renderTree(TailComp, props);

    // While live GET is in-flight, Confirm delete button MUST be disabled and 0 DELETEs sent!
    const confirmWhileLoading = findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "confirm-delete",
    )[0];
    assert.ok(confirmWhileLoading);
    assert.equal(confirmWhileLoading.props.disabled, true, "Confirm delete must be disabled while live GET is loading");
    assert.equal(requests.filter((r) => r.method === "DELETE").length, deleteCallsBeforeFresh);

    // Resolve live GET -> Confirm delete becomes enabled
    releaseDeferredGet!();
    releaseDeferredGet = null;
    await new Promise((r) => setTimeout(r, 15));
    tree = renderTree(TailComp, props);
    const confirmAfterLoad = findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "confirm-delete",
    )[0];
    assert.equal(confirmAfterLoad.props.disabled, false, "Confirm delete must enable once live updated_at is loaded");
    assert.match(collectText(tree), /确认删除/u);

    // Clicking Cancel dismisses cleanly with 0 DELETE requests
    findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "cancel-delete",
    )[0].props.onClick();
    tree = renderTree(TailComp, props);
    assert.equal(requests.filter((r) => r.method === "DELETE").length, deleteCallsBeforeFresh);

    // Click Delete again -> live GET resolves -> Confirm sends FIRST DELETE with exact expected_updated_at=3000 -> 200!
    findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "delete",
    )[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderTree(TailComp, props);
    findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "confirm-delete",
    )[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderTree(TailComp, props);

    const freshDeleteReq = requests.filter((r) => r.method === "DELETE" && r.body?.id === "mem_fresh_del");
    assert.equal(freshDeleteReq.length, 1);
    assert.equal(freshDeleteReq[0]!.body.expected_updated_at, 3000);
    const freshDeletedNode = findAllNodes(
      tree,
      (n) => n.type === "div" && n.props?.["data-memory-id"] === "mem_fresh_del",
    )[0];
    assert.equal(freshDeletedNode.props["data-memory-status"], "deleted");
    assert.match(collectText(freshDeletedNode), /已删除/u);

    // 4b. Concurrent edit race before Delete on `mem_del_1`:
    //     Click Delete -> live GET returns T1=2000 -> server concurrently updates to T2=2500 ->
    //     Confirm sends expected_updated_at=2000 -> real 409 CONFLICT with current (T2=2500) ->
    //     UI shows conflict + latest title/content -> retry Confirm sends expected_updated_at=2500 -> succeeds!
    const writeRow = findAllNodes(
      tree,
      (n) => n.type === "div" && n.props?.["data-memory-id"] === "mem_del_1",
    )[0];
    findAllNodes(writeRow, (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-row"))[0].props.onClick();
    tree = renderTree(TailComp, props);

    findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "delete",
    )[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderTree(TailComp, props);

    // Concurrent background write mutates `mem_del_1` AFTER user opened delete confirmation!
    liveRecords.mem_del_1.title = "Deletable write fact (concurrently edited)";
    liveRecords.mem_del_1.content = "Fresh concurrent body from background extractor.";
    liveRecords.mem_del_1.updated_at = 2500;

    // First Confirm sends expected_updated_at=2000 -> real CAS 409 CONFLICT!
    findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "confirm-delete",
    )[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderTree(TailComp, props);

    const conflictText = collectText(tree);
    assert.match(conflictText, /版本冲突/u);
    assert.match(conflictText, /仍要删除/u);
    assert.match(conflictText, /Deletable write fact \(concurrently edited\)/u);
    assert.match(conflictText, /Fresh concurrent body from background extractor\./u);

    // Retry Confirm sends refreshed expected_updated_at=2500 -> succeeds!
    findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "confirm-delete",
    )[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderTree(TailComp, props);

    const del1Requests = requests.filter((r) => r.method === "DELETE" && r.body?.id === "mem_del_1");
    assert.deepEqual(
      del1Requests.map((r) => r.body.expected_updated_at),
      [2000, 2500],
      "Concurrent delete race must send T1=2000 first, then refreshed T2=2500 on retry",
    );

    const deletedRowNode = findAllNodes(
      tree,
      (n) => n.type === "div" && n.props?.["data-memory-id"] === "mem_del_1",
    )[0];
    assert.match(String(deletedRowNode.props.className), /litemem-tail-item-deleted/u);
    assert.equal(deletedRowNode.props["data-memory-status"], "deleted");
    assert.match(collectText(deletedRowNode), /已删除/u);

    const deletedRowEditBtn = findAllNodes(
      deletedRowNode,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "edit",
    )[0];
    const deletedRowDelBtn = findAllNodes(
      deletedRowNode,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "delete",
    )[0];
    assert.equal(deletedRowEditBtn.props.disabled, true, "Edit must be disabled after delete");
    assert.equal(deletedRowDelBtn.props.disabled, true, "Delete must be disabled after delete");

    // 4c. Inactive guard on Delete (`mem_already_deleted`, live status === "deleted"):
    //     Click Delete -> live GET detects status !== "active" -> blocks DELETE (0 DELETE calls),
    //     shows status notice, marks row 已删除, and disables Edit/Delete!
    const alreadyDelRow = findAllNodes(
      tree,
      (n) => n.type === "div" && n.props?.["data-memory-id"] === "mem_already_deleted",
    )[0];
    findAllNodes(alreadyDelRow, (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-row"))[0].props.onClick();
    tree = renderTree(TailComp, props);

    const deleteCallsBeforeInactive = requests.filter((r) => r.method === "DELETE").length;
    findAllNodes(
      tree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "delete",
    )[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderTree(TailComp, props);

    assert.equal(
      requests.filter((r) => r.method === "DELETE").length,
      deleteCallsBeforeInactive,
      "Must NEVER send DELETE when live GET shows status !== active",
    );
    assert.equal(
      findAllNodes(tree, (n) => n.props?.["data-litemem-action"] === "confirm-delete").length,
      0,
      "Must NOT show confirm-delete button for already-deleted record",
    );
    const inactiveNode = findAllNodes(
      tree,
      (n) => n.type === "div" && n.props?.["data-memory-id"] === "mem_already_deleted",
    )[0];
    assert.equal(inactiveNode.props["data-memory-status"], "deleted");
    assert.match(collectText(inactiveNode), /该记忆已删除/u);
    assert.equal(
      findAllNodes(inactiveNode, (n) => n.type === "button" && n.props?.["data-litemem-action"] === "delete")[0].props
        .disabled,
      true,
    );

    // 5. Abort safety: collapsing card during hanging GET aborts in-flight request cleanly
    let capturedEditSignal: AbortSignal | undefined;
    const abortCrudStore = mod._internals.createSessionActivityStore({
      eventSourceImpl: null,
      fetchImpl: (url: string, init: RequestInit = {}) => {
        if (url.startsWith(LITEMEM_SESSION_ACTIVITY_PATH)) {
          return Promise.resolve(
            new Response(JSON.stringify(hostActivity), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        capturedEditSignal = init.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    });
    unmount();
    const AbortTail = mod._internals.createTurnMemoryTailComponent(abortCrudStore);
    const abortProps = { sessionId: "sess-abort-crud", turn: { turn: 1 }, seq: 1, useChat };
    renderTree(AbortTail, abortProps);
    await abortCrudStore.refresh("sess-abort-crud", { force: true });
    let abortTree = renderTree(AbortTail, abortProps);
    findAllNodes(
      abortTree,
      (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-trigger"),
    )[0].props.onClick();
    abortTree = renderTree(AbortTail, abortProps);
    const firstRow = findAllNodes(
      abortTree,
      (n) => n.type === "div" && n.props?.["data-memory-id"] === "mem_edit_1",
    )[0];
    findAllNodes(firstRow, (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-row"))[0].props.onClick();
    abortTree = renderTree(AbortTail, abortProps);
    findAllNodes(
      abortTree,
      (n) => n.type === "button" && n.props?.["data-litemem-action"] === "delete",
    )[0].props.onClick();
    assert.equal(capturedEditSignal?.aborted, false);
    unmount();
    assert.equal(capturedEditSignal?.aborted, true, "Unmounting must abort in-flight Delete live GET");

    abortCrudStore.disposeAll();
    crudStore.disposeAll();
    disposePlugin();
  });

  it("displays intuitive vector similarity % / BM25 badge (never raw RRF decimals) with localized ZH/EN tooltips & clamping", async () => {
    const { ReactStub, renderTree, unmount } = createMiniReact();
    const { mod } = loadClientModule(ReactStub);

    let activeLocale = "zh-CN";
    const localeSubs = new Set<() => void>();
    const setLocale = (nextLocale: string) => {
      activeLocale = nextLocale;
      for (const fn of [...localeSubs]) fn();
    };

    const disposePlugin = mod.apply({
      slots: {
        inject(_slotName: string, factory: () => () => void) {
          return factory();
        },
        register() {
          return () => {};
        },
      },
      inject(services: string[], cb: (scope: any) => any) {
        if (services.includes("locale")) {
          const cleanup = cb({
            get: () => ({
              getSnapshot: () => ({ active: activeLocale }),
              subscribe: (fn: () => void) => {
                localeSubs.add(fn);
                return () => localeSubs.delete(fn);
              },
            }),
          });
          return { dispose: () => cleanup?.() };
        }
        return { dispose: () => {} };
      },
    });

    const now = 1_700_400_000_000;
    const turnLoc = (turn: number) => ({ kind: "turn", turn: { turn } });
    const stepLoc = (turn: number, step: number) => ({ kind: "step", turn: { turn }, step });

    const bootstrapText = renderBootstrapBlock(
      {
        scope: "repo:/work/score-ui",
        preferences: [
          {
            id: "mem_boot_pref",
            kind: "preference",
            scope: "global",
            title: "Use concise replies",
            applies_when: "always",
            content: "Keep responses concise.",
            keywords: "concise",
            origin: "user",
            pinned: true,
            status: "active",
            superseded_by: null,
            content_hash: "h_boot",
            source_session: "s0",
            created_at: now,
            updated_at: now,
            last_confirmed_at: now,
          },
        ],
        title_map: [],
        included_ids: ["mem_boot_pref"],
        title_map_ids: [],
        estimated_tokens: 40,
        truncated: false,
      },
      now,
    )!;

    const watcherText = renderRecallBlock(
      [
        {
          id: "mem_watcher_1",
          kind: "experience",
          scope: "repo:/work/score-ui",
          title: "Watcher experience item",
          applies_when: "debugging",
          content: "Check logs first.",
          keywords: "logs",
          origin: "agent",
          pinned: false,
          status: "active",
          superseded_by: null,
          content_hash: "h_watch",
          source_session: "s0",
          created_at: now,
          updated_at: now,
          last_confirmed_at: now,
        },
      ],
      "fork-watcher",
      now,
    )!;

    const nodes = new Map<string, any>([
      [
        "ctx:boot",
        {
          kind: "context",
          location: { kind: "session" },
          data: {
            kind: "context",
            time: now - 100,
            source: { kind: "litemem-memory", stage: "bootstrap" },
            content: [{ type: "text", text: bootstrapText }],
          },
        },
      ],
      [
        "t1:user",
        {
          kind: "user",
          location: turnLoc(1),
          data: { time: now, content: [{ type: "text", text: "Check search scores" }] },
        },
      ],
      [
        "t1:watcher",
        {
          kind: "context",
          location: stepLoc(1, 1),
          data: {
            kind: "context",
            time: now + 10,
            source: { kind: "litemem-memory", stage: "fork-watcher" },
            content: [{ type: "text", text: watcherText }],
          },
        },
      ],
      [
        "t1:search",
        {
          kind: "tool-call",
          location: stepLoc(1, 2),
          data: {
            root: {
              kind: "tool-result",
              name: "memory_search",
              call: { name: "memory_search", argsRaw: JSON.stringify({ query: "hybrid search" }) },
              isError: false,
              time: now + 20,
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    mode: "hybrid",
                    results: [
                      {
                        score: 0.0328,
                        bm25_score: 5.12,
                        vector_score: 0.6292,
                        channels: ["bm25", "vector"],
                        memory: {
                          id: "mem_hybrid",
                          kind: "fact",
                          scope: "repo:/work/score-ui",
                          title: "Hybrid vector + BM25 hit",
                          applies_when: "hybrid",
                          content: "Matched both channels.",
                        },
                      },
                      {
                        score: 0.0164,
                        bm25_score: 4.08,
                        vector_score: null,
                        channels: ["bm25"],
                        memory: {
                          id: "mem_bm25_only",
                          kind: "fact",
                          scope: "repo:/work/score-ui",
                          title: "BM25 keyword fallback hit",
                          applies_when: "bm25",
                          content: "Matched BM25 only.",
                        },
                      },
                      {
                        score: 0.0328,
                        memory: {
                          id: "mem_legacy_rrf",
                          kind: "fact",
                          scope: "repo:/work/score-ui",
                          title: "Legacy raw RRF score item",
                          applies_when: "legacy",
                          content: "Old tool result carrying only score.",
                        },
                      },
                      {
                        score: 0.0161,
                        bm25_score: null,
                        vector_score: -0.1,
                        channels: ["vector"],
                        memory: {
                          id: "mem_clamp_low",
                          kind: "fact",
                          scope: "repo:/work/score-ui",
                          title: "Negative vector score clamped to 0%",
                          applies_when: "clamp low",
                          content: "Low boundary.",
                        },
                      },
                      {
                        score: 0.0163,
                        bm25_score: null,
                        vector_score: 1.05,
                        channels: ["vector"],
                        memory: {
                          id: "mem_clamp_high",
                          kind: "fact",
                          scope: "repo:/work/score-ui",
                          title: "Over-1 vector score clamped to 100%",
                          applies_when: "clamp high",
                          content: "High boundary.",
                        },
                      },
                    ],
                  }),
                },
              ],
              subCalls: [],
            },
          },
        },
      ],
      [
        "t1:tail",
        {
          kind: "turn-tail",
          location: turnLoc(1),
          data: { turn: 1, time: now + 50 },
        },
      ],
    ]);

    const snapshot = {
      order: [...nodes.keys()],
      nodes,
      timeline: { turnOrder: [1] },
      locations: {
        getTurn(t: number) {
          return t === 1 ? ["t1:user", "t1:watcher", "t1:search", "t1:tail"] : [];
        },
      },
    };
    const useChat = (selector: (snap: any) => any) => selector(snapshot);

    // Host activity adds a legacy persisted/in-memory item with ONLY raw RRF score (no vectorScore/channels)
    // AND verifies deduplication preserves vectorScore/channels when merging useChat + Host reads!
    const hostPayload: SessionMemoryActivityResponse = {
      ok: true,
      sessionId: "sess-score-ui",
      turns: [
        {
          turn: 1,
          reads: [
            {
              source: "memory_search",
              id: "mem_hybrid",
              kind: "fact",
              scope: "repo:/work/score-ui",
              title: "Hybrid vector + BM25 hit",
              content: "Matched both channels.",
              score: 0.0328,
              // Intentionally omit vectorScore/channels here to ensure mergeReadItem preserves useChat values!
              timestamp: now + 20,
            },
            {
              source: "recall",
              id: "mem_host_legacy",
              kind: "fact",
              scope: "repo:/work/score-ui",
              title: "Legacy host recall with raw RRF only",
              content: "Only has legacy RRF score.",
              score: 0.0245,
              timestamp: now + 15,
            },
          ],
          writes: [],
          updatedAt: now + 20,
        },
      ],
      unattributedWrites: [],
      updatedAt: now + 20,
    };

    const scoreStore = mod._internals.createSessionActivityStore({
      eventSourceImpl: null,
      fetchImpl: async () =>
        new Response(JSON.stringify(hostPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const TailComp = mod._internals.createTurnMemoryTailComponent(scoreStore);
    const props = { sessionId: "sess-score-ui", turn: { turn: 1 }, seq: 1, useChat };

    renderTree(TailComp, props);
    await scoreStore.refresh("sess-score-ui", { force: true });
    let tree = renderTree(TailComp, props);

    // Open the turn-tail card
    const pillBtn = findAllNodes(
      tree,
      (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-trigger"),
    )[0];
    pillBtn.props.onClick();
    tree = renderTree(TailComp, props);

    const scoreNodeFor = (root: any, memoryId: string) => {
      const row = findAllNodes(
        root,
        (n) => n.type === "div" && n.props?.["data-memory-id"] === memoryId,
      )[0];
      assert.ok(row, `Row for ${memoryId} should exist`);
      return findAllNodes(
        row,
        (n) => n.type === "span" && String(n.props?.className || "").includes("litemem-tail-score"),
      );
    };

    // 1. Verify ZH rendering and tooltips
    const hybridScoresZh = scoreNodeFor(tree, "mem_hybrid");
    assert.equal(hybridScoresZh.length, 1);
    assert.equal(collectText(hybridScoresZh[0]), "63%");
    assert.equal(hybridScoresZh[0].props.title, "向量相似度 63%（BM25 + 向量）");

    const bm25ScoresZh = scoreNodeFor(tree, "mem_bm25_only");
    assert.equal(bm25ScoresZh.length, 1);
    assert.equal(collectText(bm25ScoresZh[0]), "BM25");
    assert.equal(bm25ScoresZh[0].props.title, "关键词匹配 (BM25)");

    // Legacy items (both useChat and Host) + Bootstrap + Read Watcher MUST render NO .litemem-tail-score!
    assert.equal(scoreNodeFor(tree, "mem_legacy_rrf").length, 0);
    assert.equal(scoreNodeFor(tree, "mem_host_legacy").length, 0);
    assert.equal(scoreNodeFor(tree, "mem_boot_pref").length, 0);
    assert.equal(scoreNodeFor(tree, "mem_watcher_1").length, 0);

    // Boundary clamping: -0.1 -> 0%, 1.05 -> 100%
    const lowScoresZh = scoreNodeFor(tree, "mem_clamp_low");
    assert.equal(lowScoresZh.length, 1);
    assert.equal(collectText(lowScoresZh[0]), "0%");
    assert.equal(lowScoresZh[0].props.title, "向量相似度 0%");

    const highScoresZh = scoreNodeFor(tree, "mem_clamp_high");
    assert.equal(highScoresZh.length, 1);
    assert.equal(collectText(highScoresZh[0]), "100%");
    assert.equal(highScoresZh[0].props.title, "向量相似度 100%");

    // NEVER display raw RRF decimals anywhere in rendered card text!
    const fullCardTextZh = collectText(tree);
    assert.equal(fullCardTextZh.includes("0.03"), false, "Must NEVER display raw RRF decimal 0.03");
    assert.equal(fullCardTextZh.includes("0.02"), false, "Must NEVER display raw RRF decimal 0.02");

    // 2. Switch locale to EN and verify localized tooltips update cleanly
    setLocale("en-US");
    tree = renderTree(TailComp, props);

    const hybridScoresEn = scoreNodeFor(tree, "mem_hybrid");
    assert.equal(collectText(hybridScoresEn[0]), "63%");
    assert.equal(hybridScoresEn[0].props.title, "Vector similarity 63% (BM25 + Vector)");

    const bm25ScoresEn = scoreNodeFor(tree, "mem_bm25_only");
    assert.equal(collectText(bm25ScoresEn[0]), "BM25");
    assert.equal(bm25ScoresEn[0].props.title, "Keyword match (BM25)");

    const lowScoresEn = scoreNodeFor(tree, "mem_clamp_low");
    assert.equal(collectText(lowScoresEn[0]), "0%");
    assert.equal(lowScoresEn[0].props.title, "Vector similarity 0%");

    const highScoresEn = scoreNodeFor(tree, "mem_clamp_high");
    assert.equal(collectText(highScoresEn[0]), "100%");
    assert.equal(highScoresEn[0].props.title, "Vector similarity 100%");

    // 3. Unit checks on mergeReadItem and resolveReadScoreIndicator edge cases
    const mergedFromHost = mod._internals.mergeReadItem(
      { source: "recall", id: "m1", title: "XML Recall", content: "Body" },
      { source: "recall", id: "m1", title: "XML Recall", score: 0.0328, vectorScore: 0.6292, channels: ["bm25", "vector"] },
    );
    assert.equal(mergedFromHost.vectorScore, 0.6292);
    assert.deepEqual([...mergedFromHost.channels], ["bm25", "vector"]);

    const mergedInvalid = mod._internals.mergeReadItem(null, {
      source: "memory_search",
      id: "m2",
      title: "NaN vector",
      score: 0.02,
      vectorScore: Number.NaN,
      channels: ["bm25"],
    });
    assert.equal("vectorScore" in mergedInvalid, false);
    assert.equal(mod._internals.resolveReadScoreIndicator(mergedInvalid)?.text, "BM25");
    assert.equal(
      mod._internals.resolveReadScoreIndicator({ source: "memory_search", id: "m3", score: 0.0328 }),
      null,
    );

    unmount();
    scoreStore.disposeAll();
    disposePlugin();
  });

  it("propagates Recall vectorScore + channels through Host /api/local/litemem-memory/session-activity into TurnMemoryTail UI", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-recall-score-"));
    const dbPath = path.join(tmpDir, "memory.sqlite");
    const targetCosine = 0.6292;
    const orthogonalComp = Math.sqrt(1 - targetCosine * targetCosine);

    // Deterministic vector embedding provider so /v1/recall returns exact hybrid vector_score (~0.6292)
    // and channels: ["bm25", "vector"]!
    const stubEmbedding = {
      enabled: true,
      model: "stub-deterministic-vec",
      async embed(texts: string[]): Promise<Float32Array[]> {
        return texts.map((text) => {
          if (text.includes("Staging canary deploy port 9443")) {
            return new Float32Array([1, 0, 0, 0]);
          }
          if (text.includes("canary deploy port 9443")) {
            return new Float32Array([targetCosine, orthogonalComp, 0, 0]);
          }
          return new Float32Array([0, 0, 1, 0]);
        });
      },
    };

    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: stubEmbedding,
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    let clock = 1_700_500_000_000;

    try {
      const repoScope = "repo:/work/canary";
      const created = await store.create({
        kind: "fact",
        scope: repoScope,
        title: "Staging canary deploy port 9443",
        applies_when: "deploying canary to staging",
        content: "Always connect to staging canary on port 9443 with mTLS.",
        keywords: "staging canary deploy port 9443",
        origin: "agent",
      });
      assert.equal(created.status, "created");
      const memId = created.memory!.id;

      const llm = createScriptedLlm((opts) =>
        opts.purpose === "litemem-recall-gate"
          ? textStopChunks(JSON.stringify({ selected_ids: [memId] }))
          : textStopChunks("ok"),
      );
      const host = createMockHost({ llm, withConnection: true, useCordisInject: true });
      const client = new LiteMemClient({ baseUrl: srv.url });
      const adapter = new LiteMemDshAdapter(
        host.ctx,
        {
          baseUrl: srv.url,
          activityStorePath: null,
          idleFlushMs: 0,
          now: () => (clock += 100),
        },
        client,
      );
      adapter.mount();

      const activityRoute = host.registeredRoutes.get(LITEMEM_SESSION_ACTIVITY_PATH);
      assert.ok(activityRoute, "session-activity route must be registered");

      const { session, agent } = createMockSession("sess-recall-score", "/work/canary");
      host.emitSessionEvent(session, { type: "turn/start", data: { turn: 1 } });

      const userPrompt = makeUserMessage("What is the staging canary deploy port 9443?", "u1");
      const decision = await host.runPreStep({
        agent,
        messages: [userPrompt],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(decision.kind, "enter");
      assert.equal(decision.messages.length, 2, "Recall should inject <litemem-recall> context message");

      // Fetch real Host /api/local/litemem-memory/session-activity HTTP response
      const httpRes = await activityRoute.fetch(
        new Request(`http://localhost${LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=sess-recall-score`),
      );
      assert.equal(httpRes.status, 200);
      const activity = (await httpRes.json()) as SessionMemoryActivityResponse;
      assert.equal(activity.turns.length, 1);
      const recallRead = activity.turns[0]!.reads.find((r) => r.source === "recall" && r.id === memId);
      assert.ok(recallRead, "Host session-activity must record Recall turn read");
      assert.equal(typeof recallRead.vectorScore, "number");
      assert.ok(
        Math.abs(recallRead.vectorScore! - targetCosine) < 1e-4,
        `Expected vectorScore ~${targetCosine}, got ${recallRead.vectorScore}`,
      );
      assert.deepEqual(recallRead.channels, ["bm25", "vector"]);

      // Also verify memory_search propagates vectorScore + channels through Host session-activity
      const searchTool = host.registeredTools.get("memory_search")!;
      await searchTool.execute({ query: "canary deploy port 9443" }, { agent });
      const httpRes2 = await activityRoute.fetch(
        new Request(`http://localhost${LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=sess-recall-score`),
      );
      const activity2 = (await httpRes2.json()) as SessionMemoryActivityResponse;
      const searchRead = activity2.turns[0]!.reads.find(
        (r) => r.source === "memory_search" && r.id === memId,
      );
      assert.ok(searchRead, "Host session-activity must record memory_search turn read");
      assert.ok(Math.abs(searchRead.vectorScore! - targetCosine) < 1e-4);
      assert.deepEqual(searchRead.channels, ["bm25", "vector"]);

      // Now mount TurnMemoryTail with ONLY the XML-injected <litemem-recall> in useChat (no score in XML!)
      // plus the real Host /api/local/litemem-memory/session-activity route response, and verify UI renders 63%!
      const recallBlockText = decision.messages[1]!.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n");

      const { ReactStub, renderTree, unmount } = createMiniReact();
      const { mod } = loadClientModule(ReactStub);
      const disposePlugin = mod.apply({
        slots: {
          inject(_slotName: string, factory: () => () => void) {
            return factory();
          },
          register() {
            return () => {};
          },
        },
        inject(services: string[], cb: (scope: any) => any) {
          if (services.includes("locale")) {
            const cleanup = cb({
              get: () => ({
                getSnapshot: () => ({ active: "zh-CN" }),
                subscribe: () => () => {},
              }),
            });
            return { dispose: () => cleanup?.() };
          }
          return { dispose: () => {} };
        },
      });

      const nodes = new Map<string, any>([
        [
          "t1:user",
          {
            kind: "user",
            location: { kind: "turn", turn: { turn: 1 } },
            data: { time: clock, content: [{ type: "text", text: "What is the staging canary deploy port 9443?" }] },
          },
        ],
        [
          "t1:recall",
          {
            kind: "context",
            location: { kind: "step", turn: { turn: 1 }, step: 1 },
            data: {
              kind: "context",
              time: clock + 5,
              source: { kind: "litemem-memory", stage: "recall" },
              content: [{ type: "text", text: recallBlockText }],
            },
          },
        ],
        [
          "t1:tail",
          {
            kind: "turn-tail",
            location: { kind: "turn", turn: { turn: 1 } },
            data: { turn: 1, time: clock + 10 },
          },
        ],
      ]);
      const snapshot = {
        order: [...nodes.keys()],
        nodes,
        timeline: { turnOrder: [1] },
        locations: {
          getTurn(t: number) {
            return t === 1 ? ["t1:user", "t1:recall", "t1:tail"] : [];
          },
        },
      };
      const useChat = (selector: (snap: any) => any) => selector(snapshot);

      const uiStore = mod._internals.createSessionActivityStore({
        eventSourceImpl: null,
        fetchImpl: async (url: string) => activityRoute.fetch(new Request(`http://localhost${url}`)),
      });
      const TailComp = mod._internals.createTurnMemoryTailComponent(uiStore);
      const props = { sessionId: "sess-recall-score", turn: { turn: 1 }, seq: 1, useChat };

      renderTree(TailComp, props);
      await uiStore.refresh("sess-recall-score", { force: true });
      let tree = renderTree(TailComp, props);

      const pillBtn = findAllNodes(
        tree,
        (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-trigger"),
      )[0];
      pillBtn.props.onClick();
      tree = renderTree(TailComp, props);

      const recallRows = findAllNodes(
        tree,
        (n) => n.type === "div" && n.props?.["data-memory-id"] === memId,
      );
      assert.ok(recallRows.length >= 1, "Recall row must be rendered in TurnMemoryTail");
      const scoreBadges = findAllNodes(
        recallRows[0],
        (n) => n.type === "span" && String(n.props?.className || "").includes("litemem-tail-score"),
      );
      assert.equal(scoreBadges.length, 1);
      assert.equal(collectText(scoreBadges[0]), "63%");
      assert.equal(scoreBadges[0].props.title, "向量相似度 63%（BM25 + 向量）");

      const allText = collectText(tree);
      assert.equal(allText.includes("0.03"), false, "Recall UI must NEVER show raw RRF decimal 0.03");
      assert.equal(allText.includes("0.02"), false, "Recall UI must NEVER show raw RRF decimal 0.02");

      unmount();
      uiStore.disposeAll();
      disposePlugin();
      adapter.dispose();
    } finally {
      await srv.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders kind='skill' badges (技能/Skill), memory_get source (读取/Get), <litemem-skill-summary> vs full reads, and supports inline Edit kind='skill'", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-ui-skill-"));
    const dbPath = path.join(tmpDir, "litemem.db");
    const store = new MemoryStore({
      config: { dbPath, embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      const fullSkillContent = [
        "# Production Rollback SOP",
        "Always snapshot state and validate checksums before executing rollback.",
        "",
        "## Step 1: Drain Traffic",
        "Run `kubectl drain --ignore-daemonsets --delete-emptydir-data` on target pool and wait for active connections to reach zero.",
        "",
        "## Step 2: Revert Release",
        "Execute `helm rollback prod-api --wait --timeout 5m` and verify `/healthz` returns 200 across all replicas.",
      ].join("\n");
      assert.ok(fullSkillContent.length > 320);

      const created = await store.create({
        kind: "skill",
        scope: "repo:/work/prod",
        pinned: true,
        origin: "user",
        title: "Production Rollback SOP",
        applies_when: "rolling back production release",
        keywords: "production rollback helm kubectl",
        content: fullSkillContent,
        force: true,
      });
      const skillId = created.memory!.id;

      const llm = createScriptedLlm((opts) =>
        opts.purpose === "litemem-recall-gate"
          ? textStopChunks(JSON.stringify({ selected_ids: [skillId] }))
          : textStopChunks("ok"),
      );
      const host = createMockHost({ llm, withConnection: true, useCordisInject: true });
      const client = new LiteMemClient({ baseUrl: srv.url, timeoutMs: 5_000 });
      let clock = 1_760_000_000_000;
      const adapter = new LiteMemDshAdapter(
        host.ctx,
        {
          baseUrl: srv.url,
          activityStorePath: null,
          idleFlushMs: 0,
          writeThrottleUserTurns: 99,
          now: () => (clock += 100),
        },
        client,
      );
      adapter.mount();

      const activityRoute = host.registeredRoutes.get(LITEMEM_SESSION_ACTIVITY_PATH)!;
      const memoryRoute = host.registeredRoutes.get(LITEMEM_MEMORY_ITEM_PATH)!;

      const { session, agent } = createMockSession("sess-ui-skill", "/work/prod");
      host.emitSessionEvent(session, { type: "turn/start", data: { turn: 1 } });

      // 1. Trigger Recall (returns <litemem-skill-summary>) + Main Agent calls memory_get(skillId)
      const userPrompt = makeUserMessage("Run the production rollback SOP helm kubectl", "u1");
      const decision = await host.runPreStep({
        agent,
        messages: [userPrompt],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(decision.kind, "enter");
      const recallBlockText = decision.messages[1]!.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      assert.ok(recallBlockText.includes("<litemem-skill-summary"));

      const getTool = host.registeredTools.get("memory_get")!;
      const getOut = (await getTool.execute({ id: skillId }, { agent })) as {
        found: boolean;
        memory: { id: string; content: string };
      };
      assert.equal(getOut.found, true);
      assert.equal(getOut.memory.content, fullSkillContent);

      // Verify Host session-activity recorded BOTH recall (summary) and memory_get (full)
      const actRes = await activityRoute.fetch(
        new Request(`http://localhost${LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=sess-ui-skill`),
      );
      const actBody = (await actRes.json()) as SessionMemoryActivityResponse;
      assert.ok(
        actBody.turns[0]!.reads.some(
          (r) => r.source === "recall" && r.id === skillId && r.contentMode === "summary",
        ),
      );
      assert.ok(
        actBody.turns[0]!.reads.some(
          (r) =>
            r.source === "memory_get" &&
            r.id === skillId &&
            r.contentMode === "full" &&
            r.content === fullSkillContent,
        ),
      );

      // 2. Verify client.js extractTurnChatActivity parses <litemem-skill-summary> AND memory_get tool results
      const { ReactStub, renderTree, unmount } = createMiniReact();
      const { mod } = loadClientModule(ReactStub);
      const disposePlugin = mod.apply({
        slots: {
          inject(_slotName: string, factory: () => () => void) {
            return factory();
          },
          register() {
            return () => {};
          },
        },
        inject(services: string[], cb: (scope: any) => any) {
          if (services.includes("locale")) {
            const cleanup = cb({
              get: () => ({
                getSnapshot: () => ({ active: "zh-CN" }),
                subscribe: () => () => {},
              }),
            });
            return { dispose: () => cleanup?.() };
          }
          return { dispose: () => {} };
        },
      });

      const bootText = renderBootstrapBlock(
        {
          scope: "repo:/work/prod",
          preferences: [],
          title_map: [
            {
              id: skillId,
              kind: "skill",
              scope: "repo:/work/prod",
              title: "Production Rollback SOP",
              applies_when: "rolling back production release",
              source_session: "",
              updated_at: clock,
            },
          ],
          included_ids: [],
          title_map_ids: [skillId],
          estimated_tokens: 40,
          truncated: false,
        },
        clock,
      )!;
      assert.ok(bootText.includes(`- [skill] (id=${skillId}`));

      const nodes = new Map<string, any>([
        [
          "t1:boot",
          {
            kind: "context",
            location: { kind: "step", turn: { turn: 1 }, step: 0 },
            data: {
              kind: "context",
              time: clock,
              source: { kind: "litemem-memory", stage: "bootstrap" },
              content: [{ type: "text", text: bootText }],
            },
          },
        ],
        [
          "t1:recall",
          {
            kind: "context",
            location: { kind: "step", turn: { turn: 1 }, step: 1 },
            data: {
              kind: "context",
              time: clock + 5,
              source: { kind: "litemem-memory", stage: "recall" },
              content: [{ type: "text", text: recallBlockText }],
            },
          },
        ],
        [
          "t1:tool-get",
          {
            kind: "tool-call",
            location: { kind: "step", turn: { turn: 1 }, step: 2 },
            data: {
              root: {
                kind: "tool-result",
                name: "memory_get",
                isError: false,
                call: { name: "memory_get", argsRaw: JSON.stringify({ id: skillId }) },
                content: [{ type: "text", text: JSON.stringify(getOut) }],
              },
            },
          },
        ],
        [
          "t1:tail",
          {
            kind: "turn-tail",
            location: { kind: "turn", turn: { turn: 1 } },
            data: { turn: 1, time: clock + 10 },
          },
        ],
      ]);
      const snapshot = {
        order: [...nodes.keys()],
        nodes,
        timeline: { turnOrder: [1] },
        locations: {
          getTurn(t: number) {
            return t === 1 ? ["t1:boot", "t1:recall", "t1:tool-get", "t1:tail"] : [];
          },
        },
      };
      const extracted = mod._internals.extractTurnChatActivity(snapshot, 1);
      assert.equal(extracted.reads.length, 3);
      assert.equal(extracted.reads[0].source, "bootstrap");
      assert.equal(extracted.reads[0].kind, "skill");
      assert.equal(extracted.reads[0].id, skillId);
      assert.equal(extracted.reads[0].isTitleMap, true);
      assert.equal(extracted.reads[1].source, "recall");
      assert.equal(extracted.reads[1].kind, "skill");
      assert.equal(extracted.reads[1].contentMode, "summary");
      assert.equal(extracted.reads[2].source, "memory_get");
      assert.equal(extracted.reads[2].kind, "skill");
      assert.equal(extracted.reads[2].contentMode, "full");
      assert.equal(extracted.reads[2].content, fullSkillContent);

      // 3. Render TurnMemoryTail and verify ZH badges (`技能`, `读取`, `摘要`) + inline Edit `skill` option
      const useChat = (selector: (snap: any) => any) => selector(snapshot);
      const uiStore = mod._internals.createSessionActivityStore({
        eventSourceImpl: null,
        fetchImpl: async (url: string, init?: RequestInit) => {
          if (url.startsWith(LITEMEM_MEMORY_ITEM_PATH)) {
            return memoryRoute.fetch(new Request(`http://localhost${url}`, init));
          }
          return activityRoute.fetch(new Request(`http://localhost${url}`, init));
        },
      });
      const TailComp = mod._internals.createTurnMemoryTailComponent(uiStore);
      const props = { sessionId: "sess-ui-skill", turn: { turn: 1 }, seq: 1, useChat };

      renderTree(TailComp, props);
      await uiStore.refresh("sess-ui-skill", { force: true });
      let tree = renderTree(TailComp, props);

      const pillBtn = findAllNodes(
        tree,
        (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-trigger"),
      )[0];
      pillBtn.props.onClick();
      tree = renderTree(TailComp, props);

      const renderedText = collectText(tree);
      assert.ok(renderedText.includes("技能"), "UI must render ZH skill badge 技能");
      assert.ok(renderedText.includes("读取"), "UI must render ZH memory_get source badge 读取");
      assert.ok(renderedText.includes("摘要"), "UI must render summary badge 摘要 for skill summary hit");

      // Expand the memory_get row and click Edit to verify `<option value="skill">` + Host PATCH kind='skill'
      const rowBtns = findAllNodes(
        tree,
        (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-row"),
      );
      rowBtns[rowBtns.length - 1].props.onClick();
      tree = renderTree(TailComp, props);

      const editBtn = findAllNodes(
        tree,
        (n) => n.type === "button" && collectText(n) === "编辑",
      )[0];
      assert.ok(editBtn, "Edit button must appear when expanding skill row");
      editBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
      tree = renderTree(TailComp, props);

      const kindSelect = findAllNodes(
        tree,
        (n) => n.type === "select" && n.props?.name === "kind",
      )[0];
      assert.ok(kindSelect, "Inline Edit must render kind selector");
      assert.equal(kindSelect.props.value, "skill");
      const optionValues = findAllNodes(kindSelect, (n) => n.type === "option").map(
        (o) => o.props?.value,
      );
      assert.deepEqual(optionValues, ["preference", "experience", "fact", "skill"]);

      // Verify Host PATCH /api/local/litemem-memory/memory accepts kind='skill'
      const latest = store.getById(skillId)!;
      const patchRes = await memoryRoute.fetch(
        new Request(`http://localhost${LITEMEM_MEMORY_ITEM_PATH}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: skillId,
            kind: "skill",
            title: "Production Rollback SOP (Updated)",
            expected_updated_at: latest.updated_at,
          }),
        }),
      );
      assert.equal(patchRes.status, 200);
      assert.equal(store.getById(skillId)?.title, "Production Rollback SOP (Updated)");
      assert.equal(store.getById(skillId)?.kind, "skill");

      unmount();
      uiStore.disposeAll();
      disposePlugin();
      adapter.dispose();
    } finally {
      await srv.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("DSH Live Mid-Turn Memory Dock (conversation.input.dock) & Seamless Handoff", () => {
  function openTurnLoc(turn: number) {
    return { kind: "turn", turn: { turn, status: "open", end: undefined, data: new Map() } };
  }
  function openStepLoc(turn: number, step: number) {
    return { kind: "step", turn: { turn, status: "open", end: undefined, data: new Map() }, step: { step } };
  }

  it("renders null for open turn with 0 reads & 0 writes, streams live Recall/Watcher/memory_search/memory_get/writes with inline Edit & Delete CRUD, and hands off cleanly with zero duplicates on turn close", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-live-dock-crud-"));
    const activityStorePath = path.join(tmpDir, "dsh-turn-activity.json");
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const client = new LiteMemClient({ baseUrl: srv.url });

    try {
      const skillMem = await store.create({
        kind: "skill",
        scope: "global",
        title: "Canary Deploy SOP",
        applies_when: "deploying canary",
        keywords: "canary deploy sop",
        content: [
          "## Step 1: Verify Canary",
          "Run canary health checks before promoting traffic.",
          "",
          "## Step 2: Promote",
          "Shift 10% -> 50% -> 100% while monitoring p99 latency and error budgets across all availability zones. " +
            "Roll back immediately if error rate exceeds 0.5% for 2 consecutive minutes.",
        ].join("\n"),
      });
      const skillId = skillMem.memory!.id;

      const watcherFact = await store.create({
        kind: "experience",
        scope: "repo:/work/app",
        title: "Avoid parallel SQLite DDL",
        applies_when: "running migrations",
        keywords: "sqlite migration",
        content: "Always serialize schema migrations with an exclusive transaction.",
      });
      const watcherId = watcherFact.memory!.id;

      const searchFact = await store.create({
        kind: "fact",
        scope: "repo:/work/app",
        title: "Metrics scrape port 9100",
        applies_when: "checking prometheus",
        keywords: "metrics port 9100",
        content: "Prometheus scrapes /metrics on port 9100.",
      });
      const searchId = searchFact.memory!.id;

      const llm = createScriptedLlm(() => textStopChunks("ok"));
      const host = createMockHost({ llm, withConnection: true, useCordisInject: false });
      const adapter = new LiteMemDshAdapter(
        host.ctx,
        { baseUrl: srv.url, activityStorePath, idleFlushMs: 0 },
        client,
      );
      adapter.mount();

      const activityRoute = host.registeredRoutes.get(LITEMEM_SESSION_ACTIVITY_PATH)!;
      const memoryRoute = host.registeredRoutes.get(LITEMEM_MEMORY_ITEM_PATH)!;

      // Separate mini-React instances so RunningTurnMemoryDock and TurnMemoryTail can coexist simultaneously!
      const dockReact = createMiniReact();
      const tailReact = createMiniReact();
      const { mod: dockMod, styles: dockStyles } = loadClientModule(dockReact.ReactStub);
      const { mod: tailMod } = loadClientModule(tailReact.ReactStub);

      // Verify CSS caps expanded dock panel height cleanly above composer
      let activeLocale = "zh-CN";
      const localeSubs = new Set<() => void>();
      const registeredSlots: string[] = [];
      const disposedSlots: string[] = [];
      const disposePlugin = dockMod.apply({
        slots: {
          inject(_name: string, fn: () => () => void) {
            return fn();
          },
          register(spec: any) {
            registeredSlots.push(`${spec.name}:${spec.id}`);
            return () => {
              disposedSlots.push(`${spec.name}:${spec.id}`);
            };
          },
        },
        inject(services: string[], cb: (scope: any) => any) {
          if (services.includes("locale")) {
            const cleanup = cb({
              get: () => ({
                getSnapshot: () => ({ active: activeLocale }),
                subscribe: (fn: () => void) => {
                  localeSubs.add(fn);
                  return () => localeSubs.delete(fn);
                },
              }),
            });
            return { dispose: () => cleanup?.() };
          }
          return { dispose: () => {} };
        },
      });
      assert.deepEqual(registeredSlots, [
        "conversation.chat.turnTail:litemem-memory-turn-tail",
        "conversation.input.dock:litemem-memory-running-dock",
        "conversation.session.header.actions:litemem-session-mode",
      ]);
      const cssText = dockStyles.get("dsh-litemem-memory-styles")?.textContent ?? "";
      assert.match(cssText, /\.litemem-dock-card\s*\{[^}]*max-height:\s*min\(45vh,\s*360px\)/u);
      assert.match(cssText, /\.litemem-dock-card\s*\{[^}]*overflow-y:\s*auto/u);

      // Shared EventSource spy to prove ref-counted single connection across dock & turnTail
      const openedEventSources: Array<{
        url: string;
        closed: boolean;
        listeners: Map<string, Set<() => void>>;
        emit(type: string): void;
      }> = [];
      class FakeEventSource {
        url: string;
        closed = false;
        listeners = new Map<string, Set<() => void>>();
        constructor(url: string) {
          this.url = url;
          openedEventSources.push(this);
        }
        addEventListener(type: string, fn: () => void) {
          let s = this.listeners.get(type);
          if (!s) {
            s = new Set();
            this.listeners.set(type, s);
          }
          s.add(fn);
        }
        removeEventListener(type: string, fn: () => void) {
          this.listeners.get(type)?.delete(fn);
        }
        emit(type: string) {
          for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
        }
        close() {
          this.closed = true;
        }
      }

      const now = 1_700_800_000_000;
      let hostTurnsPayload: SessionMemoryActivityResponse = {
        ok: true,
        sessionId: "sess-live-1",
        turns: [],
        unattributedWrites: [],
        updatedAt: now,
      };

      const sharedStore = dockMod._internals.createSessionActivityStore({
        eventSourceImpl: FakeEventSource,
        fetchImpl: async (url: string, init?: RequestInit) => {
          if (url.startsWith(LITEMEM_MEMORY_ITEM_PATH)) {
            return memoryRoute.fetch(new Request(`http://localhost${url}`, init));
          }
          if (url.startsWith(LITEMEM_SESSION_ACTIVITY_PATH)) {
            return new Response(JSON.stringify(hostTurnsPayload), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return activityRoute.fetch(new Request(`http://localhost${url}`, init));
        },
      });
      const DockComp = dockMod._internals.createRunningTurnMemoryDockComponent(sharedStore);
      const TailComp = tailMod._internals.createTurnMemoryTailComponent(sharedStore);

      // 1. Open Turn 1 with 0 reads & 0 writes -> dock returns null (zero placeholder clutter)
      const emptyOpenNodes = new Map<string, any>([
        [
          "t1:user",
          {
            kind: "user",
            location: openTurnLoc(1),
            data: { time: now, content: [{ type: "text", text: "Hello" }] },
          },
        ],
      ]);
      let currentSnapshot: any = {
        order: [...emptyOpenNodes.keys()],
        nodes: emptyOpenNodes,
        timeline: {
          turnOrder: [1],
          turns: new Map([[1, { turn: 1, status: "open", end: undefined, data: new Map() }]]),
        },
        locations: { getTurn: (t: number) => (t === 1 ? ["t1:user"] : []) },
        legacy: { turnEnds: new Map() },
      };
      const useChat = (selector: (snap: any) => any) => selector(currentSnapshot);

      assert.equal(dockMod._internals.resolveActiveOpenTurn(currentSnapshot), 1);
      const emptyDock = dockReact.renderTree(DockComp, { sessionId: "sess-live-1", useChat });
      assert.equal(emptyDock, null, "Open turn with 0 reads and 0 writes MUST render null");
      assert.equal(openedEventSources.length, 1, "Active open turn subscribes once to shared SSE");

      // 2. Mid-turn activity streams in: Recall (skill summary) + Read Watcher + memory_search + memory_get + write!
      const recallSkillXml = renderRecallBlock(
        [
          {
            memory: skillMem.memory!,
            score: 0.032,
            bm25_score: 0.8,
            vector_score: 0.89,
            channels: ["bm25", "vector"],
            content_mode: "summary",
            truncated: true,
            total_chars: skillMem.memory!.content.length,
            sections: ["Step 1: Verify Canary", "Step 2: Promote"],
          },
        ],
        "recall",
        now + 10,
      )!;
      const watcherXml = renderRecallBlock([watcherFact.memory!], "fork-watcher", now + 20)!;

      const liveNodes = new Map<string, any>([
        [
          "t1:user",
          {
            kind: "user",
            location: openTurnLoc(1),
            data: { time: now, content: [{ type: "text", text: "Deploy canary safely" }] },
          },
        ],
        [
          "t1:recall",
          {
            kind: "context",
            location: openStepLoc(1, 1),
            data: {
              kind: "context",
              time: now + 10,
              source: { kind: "litemem-memory", stage: "recall" },
              content: [{ type: "text", text: recallSkillXml }],
            },
          },
        ],
        [
          "t1:watcher",
          {
            kind: "context",
            location: openStepLoc(1, 2),
            data: {
              kind: "context",
              time: now + 20,
              source: { kind: "litemem-memory", stage: "fork-watcher" },
              content: [{ type: "text", text: watcherXml }],
            },
          },
        ],
        [
          "t1:search",
          {
            kind: "tool-call",
            location: openStepLoc(1, 2),
            data: {
              root: {
                kind: "tool-result",
                name: "memory_search",
                call: { name: "memory_search", argsRaw: JSON.stringify({ query: "metrics port" }) },
                isError: false,
                time: now + 30,
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      mode: "bm25_only",
                      results: [
                        {
                          score: 0.02,
                          channels: ["bm25"],
                          memory: searchFact.memory!,
                        },
                      ],
                    }),
                  },
                ],
                subCalls: [],
              },
            },
          },
        ],
        [
          "t1:get",
          {
            kind: "tool-call",
            location: openStepLoc(1, 3),
            data: {
              root: {
                kind: "tool-result",
                name: "memory_get",
                call: { name: "memory_get", argsRaw: JSON.stringify({ id: skillId }) },
                isError: false,
                time: now + 40,
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ found: true, memory: skillMem.memory! }),
                  },
                ],
                subCalls: [],
              },
            },
          },
        ],
      ]);

      currentSnapshot = {
        order: [...liveNodes.keys()],
        nodes: liveNodes,
        timeline: {
          turnOrder: [1],
          turns: new Map([[1, { turn: 1, status: "open", end: undefined, data: new Map() }]]),
        },
        locations: {
          getTurn: (t: number) =>
            t === 1 ? ["t1:user", "t1:recall", "t1:watcher", "t1:search", "t1:get"] : [],
        },
        legacy: { turnEnds: new Map() },
      };

      // Host also has enriched Recall vectorScore/channels + an explicit mid-turn write!
      hostTurnsPayload = {
        ok: true,
        sessionId: "sess-live-1",
        turns: [
          {
            turn: 1,
            reads: [
              {
                source: "recall",
                id: skillId,
                kind: "skill",
                scope: "global",
                title: "Canary Deploy SOP",
                content: skillMem.memory!.content,
                contentMode: "summary",
                vectorScore: 0.89,
                channels: ["bm25", "vector"],
                timestamp: now + 10,
              },
            ],
            writes: [
              {
                triggerReason: "explicit_tool",
                action: "create",
                id: searchId,
                revisionId: 101,
                kind: "fact",
                scope: "repo:/work/app",
                title: "Metrics scrape port 9100",
                content: "Prometheus scrapes /metrics on port 9100.",
                timestamp: now + 45,
              },
            ],
            updatedAt: now + 45,
          },
        ],
        unattributedWrites: [],
        updatedAt: now + 45,
      };
      openedEventSources[0]!.emit("activity");
      await new Promise((r) => setTimeout(r, 15));

      let dockTree = dockReact.renderTree(DockComp, { sessionId: "sess-live-1", useChat });
      assert.ok(dockTree, "Live dock MUST render when open turn has >= 1 read/write");
      assert.equal(dockTree.props["data-dsh-plugin"], "litemem-memory-running-dock");
      assert.equal(dockTree.props["data-litemem-live"], "true");
      assert.equal(dockTree.props["data-litemem-reads"], "4");
      assert.equal(dockTree.props["data-litemem-writes"], "1");
      assert.match(collectText(dockTree), /本轮记忆活动（进行中）· 读 4 条 · 写 1 条/u);
      const pulseDots = findAllNodes(dockTree, (n) => String(n.props?.className || "").includes("litemem-dock-pulse"));
      assert.ok(pulseDots.length >= 1, "Live dock pill must include subtle pulsing indicator");

      // Expand dock pill -> verify full items, similarity 89%, BM25, 技能/摘要/读取 badges, and .litemem-dock-card!
      const dockTrigger = findAllNodes(
        dockTree,
        (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-dock-trigger"),
      )[0];
      dockTrigger.props.onClick();
      dockTree = dockReact.renderTree(DockComp, { sessionId: "sess-live-1", useChat });

      const dockCards = findAllNodes(dockTree, (n) => String(n.props?.className || "").includes("litemem-dock-card"));
      assert.equal(dockCards.length, 1, "Expanded dock must render capped .litemem-dock-card");
      const expandedText = collectText(dockTree);
      assert.match(expandedText, /本轮记忆活动（进行中）/u);
      assert.match(expandedText, /Canary Deploy SOP/u);
      assert.match(expandedText, /89%/u);
      assert.match(expandedText, /BM25/u);
      assert.match(expandedText, /技能/u);
      assert.match(expandedText, /摘要/u);
      assert.match(expandedText, /读取/u);
      assert.match(expandedText, /Avoid parallel SQLite DDL/u);
      assert.match(expandedText, /Metrics scrape port 9100/u);

      // Live EN locale check
      activeLocale = "en-US";
      for (const fn of localeSubs) fn();
      dockTree = dockReact.renderTree(DockComp, { sessionId: "sess-live-1", useChat });
      assert.match(collectText(dockTree), /Memory activity \(live\) · 4 read · 1 written/u);
      assert.match(collectText(dockTree), /Turn Memory Activity \(live\)/u);
      activeLocale = "zh-CN";
      for (const fn of localeSubs) fn();
      dockTree = dockReact.renderTree(DockComp, { sessionId: "sess-live-1", useChat });

      // 3. Inline Edit & Delete CRUD with CAS directly inside RunningTurnMemoryDock while turn is STILL OPEN!
      const rowBtns = findAllNodes(
        dockTree,
        (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-row"),
      );
      // Expand watcherFact row (index 1: recall=0, fork-watcher=1, memory_search=2, memory_get=3)
      rowBtns[1]!.props.onClick();
      dockTree = dockReact.renderTree(DockComp, { sessionId: "sess-live-1", useChat });
      const editBtn = findAllNodes(
        dockTree,
        (n) => n.type === "button" && n.props?.["data-litemem-action"] === "edit",
      )[0];
      assert.ok(editBtn);
      editBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
      dockTree = dockReact.renderTree(DockComp, { sessionId: "sess-live-1", useChat });

      const titleInput = findAllNodes(dockTree, (n) => n.type === "input" && n.props?.name === "title")[0];
      assert.ok(titleInput, "Inline edit form must open inside live dock");
      titleInput.props.onChange({ target: { value: "Avoid parallel SQLite DDL (Edited Live)" } });
      dockTree = dockReact.renderTree(DockComp, { sessionId: "sess-live-1", useChat });

      const saveBtn = findAllNodes(
        dockTree,
        (n) => n.type === "button" && n.props?.["data-litemem-action"] === "save-edit",
      )[0];
      saveBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
      dockTree = dockReact.renderTree(DockComp, { sessionId: "sess-live-1", useChat });
      assert.equal(store.getById(watcherId)?.title, "Avoid parallel SQLite DDL (Edited Live)");
      assert.match(collectText(dockTree), /Avoid parallel SQLite DDL \(Edited Live\)/u);

      // Inline Delete with CAS on searchFact while turn is STILL OPEN
      const rowBtnsAfterEdit = findAllNodes(
        dockTree,
        (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-tail-row"),
      );
      rowBtnsAfterEdit[2]!.props.onClick();
      dockTree = dockReact.renderTree(DockComp, { sessionId: "sess-live-1", useChat });
      const deleteBtn = findAllNodes(
        dockTree,
        (n) => n.type === "button" && n.props?.["data-litemem-action"] === "delete",
      )[0];
      deleteBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
      dockTree = dockReact.renderTree(DockComp, { sessionId: "sess-live-1", useChat });
      const confirmDeleteBtn = findAllNodes(
        dockTree,
        (n) => n.type === "button" && n.props?.["data-litemem-action"] === "confirm-delete",
      )[0];
      assert.ok(confirmDeleteBtn && !confirmDeleteBtn.props.disabled);
      confirmDeleteBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(store.getById(searchId)?.status, "deleted");

      // 4. Seamless handoff on turn close:
      // 4a. Even if status were still "open", presence of a `turn-tail` node MUST immediately hide dock!
      const nodesWithTailOnly = new Map(liveNodes);
      nodesWithTailOnly.set("t1:tail", {
        kind: "turn-tail",
        location: openTurnLoc(1),
        data: { turn: 1, time: now + 90 },
      });
      const tailArrivedSnap = {
        order: [...nodesWithTailOnly.keys()],
        nodes: nodesWithTailOnly,
        timeline: {
          turnOrder: [1],
          turns: new Map([[1, { turn: 1, status: "open", end: undefined, data: new Map() }]]),
        },
        locations: {
          getTurn: (t: number) =>
            t === 1 ? ["t1:user", "t1:recall", "t1:watcher", "t1:search", "t1:get", "t1:tail"] : [],
        },
        legacy: { turnEnds: new Map() },
      };
      assert.equal(
        dockMod._internals.resolveActiveOpenTurn(tailArrivedSnap),
        null,
        "Arrival of turn-tail node MUST immediately deactivate live dock",
      );

      // 4b. Normal turn/end: status becomes "closed" AND turn-tail node arrives -> Dock returns null, TurnMemoryTail renders!
      const closedNodes = new Map<string, any>([
        ["t1:user", { ...liveNodes.get("t1:user"), location: turnLoc(1) }],
        ["t1:recall", { ...liveNodes.get("t1:recall"), location: stepLoc(1, 1) }],
        ["t1:watcher", { ...liveNodes.get("t1:watcher"), location: stepLoc(1, 2) }],
        ["t1:search", { ...liveNodes.get("t1:search"), location: stepLoc(1, 2) }],
        ["t1:get", { ...liveNodes.get("t1:get"), location: stepLoc(1, 3) }],
        ["t1:tail", { kind: "turn-tail", location: turnLoc(1), data: { turn: 1, time: now + 100 } }],
      ]);
      currentSnapshot = {
        order: [...closedNodes.keys()],
        nodes: closedNodes,
        timeline: {
          turnOrder: [1],
          turns: new Map([
            [1, { turn: 1, status: "closed", end: { type: "turn/end" }, data: new Map([["turn-tail", { turn: 1 }]]) }],
          ]),
        },
        locations: {
          getTurn: (t: number) =>
            t === 1 ? ["t1:user", "t1:recall", "t1:watcher", "t1:search", "t1:get", "t1:tail"] : [],
        },
        legacy: { turnEnds: new Map([[1, 10]]) },
      };

      const dockAfterClose = dockReact.renderTree(DockComp, { sessionId: "sess-live-1", useChat });
      const tailAfterClose = tailReact.renderTree(TailComp, {
        sessionId: "sess-live-1",
        turn: { turn: 1 },
        seq: 10,
        useChat,
      });

      assert.equal(dockAfterClose, null, "Dock MUST immediately return null once turn closes (zero duplicate pills)");
      assert.ok(tailAfterClose, "TurnMemoryTail MUST take over seamlessly once turn closes");
      assert.match(collectText(tailAfterClose), /记忆活动 · 读 4 条 · 写 1 条/u);
      // Ref-counted SSE sharing: STILL only 1 EventSource opened across the entire handoff (zero duplicate connections!)
      assert.equal(openedEventSources.length, 1, "Dock and TurnMemoryTail MUST share one ref-counted EventSource");
      assert.equal(openedEventSources[0]!.closed, false, "Shared EventSource stays alive across dock -> turnTail handoff");

      // Unmounting both closes the shared EventSource cleanly
      dockReact.unmount();
      assert.equal(openedEventSources[0]!.closed, false, "EventSource stays open while TurnMemoryTail is still mounted");
      tailReact.unmount();
      assert.equal(openedEventSources[0]!.closed, true, "EventSource closes once last subscriber unmounts");

      // Clean plugin teardown disposes BOTH slot registrations
      sharedStore.disposeAll();
      disposePlugin();
      assert.deepEqual(
        [...disposedSlots].sort(),
        [
          "conversation.chat.turnTail:litemem-memory-turn-tail",
          "conversation.input.dock:litemem-memory-running-dock",
        "conversation.session.header.actions:litemem-session-mode",
        ].sort(),
      );
      await adapter.dispose();
    } finally {
      await srv.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("emits live Host SSE invalidation on recordTurnReads() mid-turn (before turn/end) and refreshes vectorScore/channels in RunningTurnMemoryDock", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-live-read-sse-"));
    const activityStorePath = path.join(tmpDir, "dsh-turn-activity.json");
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const realClient = new LiteMemClient({ baseUrl: srv.url });

    try {
      const fact = await store.create({
        kind: "fact",
        scope: "repo:/work/sse-reads",
        title: "Zero-downtime deploy checklist",
        applies_when: "deploying production",
        keywords: "deploy checklist production",
        content: "Drain connections for 30s before stopping pods.",
      });
      const factId = fact.memory!.id;

      // Wrap client.recall to inject realistic hybrid vector_score + channels from LiteMem hybrid retrieval
      const hybridClient = Object.create(realClient) as LiteMemClient;
      hybridClient.recall = async (params, signal) => {
        const res = await realClient.recall(params, signal);
        return {
          ...res,
          mode: "hybrid",
          results: res.results.map((r) => ({
            ...r,
            vector_score: 0.87,
            channels: ["bm25", "vector"],
          })),
        };
      };

      const llm = createScriptedLlm(() => textStopChunks("ok"));
      const host = createMockHost({ llm, withConnection: true, useCordisInject: false });
      const adapter = new LiteMemDshAdapter(
        host.ctx,
        { baseUrl: srv.url, recallMode: "heuristic", activityStorePath, idleFlushMs: 0 },
        hybridClient,
      );
      adapter.mount();

      const activityRoute = host.registeredRoutes.get(LITEMEM_SESSION_ACTIVITY_PATH)!;
      const streamRoute = host.registeredRoutes.get(LITEMEM_SESSION_ACTIVITY_STREAM_PATH)!;

      // Open real Host SSE stream BEFORE Turn 1 reads occur (and NEVER emit turn/end!)
      const sseAbort = new AbortController();
      const sseRes = await streamRoute.fetch(
        new Request(`http://localhost${LITEMEM_SESSION_ACTIVITY_STREAM_PATH}?sessionId=sess-live-sse`, {
          signal: sseAbort.signal,
        }),
      );
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      const readyChunk = await reader.read();
      assert.equal(readyChunk.done, false);
      assert.match(decoder.decode(readyChunk.value), /event: ready/u);

      // Mount RunningTurnMemoryDock wired to real Host activityRoute + bridged EventSource
      const { ReactStub, renderTree, unmount } = createMiniReact();
      const { mod } = loadClientModule(ReactStub);
      const openedSources: Array<{ emit(type: string): void; close(): void }> = [];
      class BridgeEventSource {
        listeners = new Map<string, Set<() => void>>();
        constructor(_url: string) {
          openedSources.push(this);
        }
        addEventListener(type: string, fn: () => void) {
          let s = this.listeners.get(type);
          if (!s) {
            s = new Set();
            this.listeners.set(type, s);
          }
          s.add(fn);
        }
        removeEventListener(type: string, fn: () => void) {
          this.listeners.get(type)?.delete(fn);
        }
        emit(type: string) {
          for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
        }
        close() {
          this.listeners.clear();
        }
      }

      const uiStore = mod._internals.createSessionActivityStore({
        eventSourceImpl: BridgeEventSource,
        fetchImpl: async (url: string, init?: RequestInit) =>
          activityRoute.fetch(new Request(`http://localhost${url}`, init)),
      });
      const DockComp = mod._internals.createRunningTurnMemoryDockComponent(uiStore);

      const now = 1_700_900_000_000;
      const openNodes = new Map<string, any>([
        [
          "t1:user",
          {
            kind: "user",
            location: openTurnLoc(1),
            data: { time: now, content: [{ type: "text", text: "deploy checklist production" }] },
          },
        ],
      ]);
      const openSnap = {
        order: [...openNodes.keys()],
        nodes: openNodes,
        timeline: {
          turnOrder: [1],
          turns: new Map([[1, { turn: 1, status: "open", end: undefined, data: new Map() }]]),
        },
        locations: { getTurn: (t: number) => (t === 1 ? ["t1:user"] : []) },
        legacy: { turnEnds: new Map() },
      };
      const useChat = (selector: (snap: any) => any) => selector(openSnap);

      // Initially 0 reads -> dock returns null
      assert.equal(renderTree(DockComp, { sessionId: "sess-live-sse", useChat }), null);

      // Start Turn 1 on Host and trigger pre-step Recall (NO turn/end!) -> recordTurnReads() fires SSE mid-turn!
      const { session, agent } = createMockSession("sess-live-sse", "/work/sse-reads");
      host.emitSessionEvent(session, { type: "turn/start", data: { turn: 1 } });
      const dec = await host.runPreStep({
        agent,
        messages: [makeUserMessage("deploy checklist production", "u-sse-1")],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(dec.kind, "enter");

      // Session activation invalidates the mode before any turn-specific reads.
      assert.match(decoder.decode((await reader.read()).value), /"turn":0/u);

      // Real Host SSE stream MUST immediately emit `event: activity` for turn 1 BEFORE turn/end!
      const activityChunk = await reader.read();
      assert.equal(activityChunk.done, false);
      const ssePayload = decoder.decode(activityChunk.value);
      assert.match(ssePayload, /event: activity/u);
      assert.match(ssePayload, /"sessionId":"sess-live-sse"/u);
      assert.match(ssePayload, /"turn":1/u);

      // Deliver SSE notification to RunningTurnMemoryDock -> refreshes Host vectorScore (87%) & channels live!
      openedSources[0]!.emit("activity");
      await new Promise((r) => setTimeout(r, 20));

      let dockTree = renderTree(DockComp, { sessionId: "sess-live-sse", useChat });
      assert.ok(dockTree, "Live dock must appear immediately after mid-turn recordTurnReads SSE event");
      assert.match(collectText(dockTree), /本轮记忆活动（进行中）· 读 1 条/u);

      // Expand dock pill and verify Host-enriched 87% similarity + BM25+Vector tooltip are displayed mid-turn!
      const pillBtn = findAllNodes(
        dockTree,
        (n) => n.type === "button" && String(n.props?.className || "").includes("litemem-dock-trigger"),
      )[0];
      pillBtn.props.onClick();
      dockTree = renderTree(DockComp, { sessionId: "sess-live-sse", useChat });
      const scoreEl = findAllNodes(
        dockTree,
        (n) => String(n.props?.className || "").includes("litemem-tail-score"),
      )[0];
      assert.ok(scoreEl, "Host-enriched vectorScore indicator must render mid-turn");
      assert.equal(collectText(scoreEl), "87%");
      assert.match(String(scoreEl.props?.title || ""), /BM25 \+ 向量/u);
      assert.ok(
        findAllNodes(dockTree, (n) => n.props?.["data-memory-id"] === factId).length === 1,
        "Recalled memory row must render in live dock",
      );

      sseAbort.abort();
      unmount();
      uiStore.disposeAll();
      await adapter.dispose();
    } finally {
      await srv.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

it("shows the idle session mode and enables future writes only for the selected session", async () => {
  const host = createMockHost({ llm: createScriptedLlm(() => textStopChunks("done")), withConnection: true });
  const client = new LiteMemClient({
    baseUrl: "http://localhost",
    fetchImpl: async () => Response.json({ items: [] }),
  });
  const adapter = new LiteMemDshAdapter(host.ctx, {
    readOnlyDirectories: ["/work/temp"],
    idleFlushMs: 60000,
  }, client);
  const ui = createMiniReact();
  const { mod } = loadClientModule(ui.ReactStub);
  adapter.mount();
  try {
    const a = createMockSession("temp-a", "/work/temp/a");
    const b = createMockSession("temp-b", "/work/temp/b");
    a.session.append = (type, data) => {
      assert.equal(type, "user/message");
      assert.ok("role" in data);
      a.messages.push(data);
    };
    for (const { session, messages } of [a, b]) {
      messages.push(makeUserMessage("Before enabling", "before"));
      host.emitSessionEvent(session, { type: "turn/start", data: { turn: 1 } });
    }
    await host.emitAsync("agent/created", { agent: a.agent, source: "resume" });
    // Switching read-only -> read-write on a resumed session must append the baseline
    // user notice checkpoint immediately, even before any step/start or request snapshot.
    const route = host.registeredRoutes.get(LITEMEM_SESSION_ACTIVITY_PATH)!;
    let fail = true;
    const store = mod._internals.createSessionActivityStore({
      fetchImpl: (url: string, init: RequestInit) => {
        if (init.method === "PATCH" && fail) return Response.json({ ok: false }, { status: 503 });
        return route.fetch(new Request("http://localhost" + url, init));
      },
    });
    const render = () => ui.renderTree(mod._internals.SessionMemoryMode, { sessionId: a.session.id, store });
    render();
    await store.refresh(a.session.id);
    assert.match(collectText(render()), /LiteMem · 只读/);
    const trigger = findAllNodes(render(), (n) => n.props?.popoverTarget)[0];
    assert.equal(collectText(trigger), "记忆只读");
    assert.equal(trigger.props.title, "LiteMem · 只读");
    assert.equal(trigger.props.popoverTarget, "mode-panel");
    const click = () => findAllNodes(render(), (n) => n.type === "button" && n.props.onClick)[0].props.onClick();
    await click();
    assert.match(collectText(render()), /切换失败/);
    fail = false;
    await click();
    assert.match(collectText(render()), /LiteMem · 读写/);
    assert.equal(collectText(findAllNodes(render(), (n) => n.props?.popoverTarget)[0]), "记忆读写");
    assert.equal(findAllNodes(render(), (n) => n.type === "button").length, 1);
    assert.equal(adapter.getSessionState(b.session.id)?.readOnly, true);
    assert.equal(adapter.getSessionState(a.session.id)?.scope, "global");
    const after = makeUserMessage("After enabling", "after");
    a.messages.push(after);
    host.emitSessionEvent(a.session, { type: "user/message", data: { ...after } });
    host.emitSessionEvent(a.session, { type: "turn/end", data: { turn: 1 } });
    const patch = (id: string, readOnly: boolean) => route.fetch(
      new Request(`http://localhost${LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=${id}`, {
        method: "PATCH", body: JSON.stringify({ readOnly }),
      }),
    );
    assert.equal((await patch(a.session.id, false)).status, 200);
    assert.equal((await patch(b.session.id, true)).status, 400);
    assert.equal((await patch("unknown", false)).status, 404);
    const state = adapter.getSessionState(a.session.id)!.writeExtractor;
    assert.equal(state.cursorMessageIndex, 2);
    const cp = a.messages[1]!;
    assert.equal(cp?.role, "user");
    assert.equal(cp?.source?.stage, "checkpoint");
    assert.equal(cp?.source?.form, "notice");
    const shortId = cp.id!.slice(0, 8);
    assert.equal(cp?.source?.summary, `Checkpoint ${shortId}`);
    assert.equal((cp.content[0] as { text?: string })?.text, `<litemem-checkpoint id="${shortId}" />`);
    assert.equal(a.messages.length, 3, "Repeated PATCH must not append another checkpoint");
    assert.equal(state.userTurnsSinceCursor, 1);
    assert.equal(state.hasIdleTimer, true);
    await adapter.endSession(a.session.id);
    assert.equal((await patch(a.session.id, false)).status, 404);
    host.emitSessionEvent(a.session, { type: "turn/start", data: { turn: 2 } });
    assert.equal(adapter.getSessionState(a.session.id)?.readOnly, true);
  } finally {
    ui.unmount();
    await adapter.dispose();
  }
});

it("renders Reminder reviewing/continued/passed activity in RunningTurnMemoryDock and TurnMemoryTail", async () => {
  const ui = createMiniReact();
  const { mod } = loadClientModule(ui.ReactStub);
  try {
    const sessionId = "sess-reminder-ui";
    const now = Date.now();
    let payload: SessionMemoryActivityResponse = {
      ok: true,
      sessionId,
      turns: [
        {
          turn: 1,
          reads: [],
          writes: [],
          reminders: [{ id: "r1", status: "reviewing", timestamp: now }],
          updatedAt: now,
        },
      ],
      unattributedWrites: [],
      updatedAt: now,
    };
    const store = mod._internals.createSessionActivityStore({
      fetchImpl: async () => Response.json(payload),
      eventSourceImpl: null,
    });
    const Dock = mod._internals.createRunningTurnMemoryDockComponent(store);
    const Tail = mod._internals.createTurnMemoryTailComponent(store);
    const openNodes = new Map<string, any>([
      [
        "t1:user",
        {
          kind: "user",
          location: { kind: "turn", turn: { turn: 1, status: "open" } },
          data: { time: now, content: [{ type: "text", text: "Ship it" }] },
        },
      ],
    ]);
    const openSnapshot = {
      order: [...openNodes.keys()],
      nodes: openNodes,
    };
    const useChat = (selector: (s: unknown) => unknown) => selector(openSnapshot);

    // 1. Live Dock shows reviewing status even before any read/write cards exist
    await store.refresh(sessionId);
    const dockTree = ui.renderTree(Dock, { sessionId, useChat });
    assert.ok(dockTree, "Dock should render when reminder is reviewing");
    assert.equal(dockTree.props["data-litemem-reminders"], "1");
    assert.match(collectText(dockTree), /复核中/);

    // 2. Settled TurnTail shows continued + passed reminders and expands hint detail
    payload = {
      ok: true,
      sessionId,
      turns: [
        {
          turn: 1,
          reads: [],
          writes: [],
          reminders: [
            { id: "r1", status: "continued", hint: "Run regression tests first.", timestamp: now + 10 },
            { id: "r2", status: "passed", timestamp: now + 20 },
          ],
          updatedAt: now + 20,
        },
      ],
      unattributedWrites: [],
      updatedAt: now + 20,
    };
    await store.refresh(sessionId, { force: true });
    let tailTree = ui.renderTree(Tail, { sessionId, turn: { turn: 1 }, seq: 2, useChat: () => ({ reads: [], signature: "" }) });
    assert.ok(tailTree, "TurnTail should render reminder activity");
    assert.equal(tailTree.props["data-litemem-reminders"], "2");
    assert.match(collectText(tailTree), /复核退回 1 次/);

    // Open card and expand the continued reminder row
    const triggerBtn = findAllNodes(tailTree, (n) => n.type === "button" && n.props.className?.includes("litemem-tail-trigger"))[0];
    assert.ok(triggerBtn);
    triggerBtn.props.onClick();
    tailTree = ui.renderTree(Tail, { sessionId, turn: { turn: 1 }, seq: 2, useChat: () => ({ reads: [], signature: "" }) });
    const reminderSection = findAllNodes(tailTree, (n) => n.type === "section" && n.props["data-section"] === "reminders")[0];
    assert.ok(reminderSection, "Reminders section should render inside opened card");
    assert.match(collectText(reminderSection), /回复前复核/);
    assert.match(collectText(reminderSection), /已退回/);
    assert.match(collectText(reminderSection), /已通过/);
    assert.match(collectText(reminderSection), /Run regression tests first\./);
  } finally {
    ui.unmount();
  }
});
