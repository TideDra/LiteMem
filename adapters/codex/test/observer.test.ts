import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";
import { MemoryStore, startHttpServer } from "../../../src/index.ts";
import { resolveAdapterConfig } from "../../dsh/runtime.ts";
import { CodexObserver } from "../observer.ts";
import { CodexRuntime, row, type Row } from "../runtime.ts";

async function until(predicate: () => boolean) {
  const signal = AbortSignal.timeout(3_000);
  while (!predicate()) await delay(5, undefined, { signal });
}

async function fixture(t: TestContext, serverHome?: string | null, withRuntime = false) {
  const dir = mkdtempSync(join(tmpdir(), "lm-observer-"));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
  const socket = join(dir, "test.sock");
  const store = new MemoryStore({ config: { dbPath: ":memory:", embedding: { enabled: false } } });
  const api = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
  const config = resolveAdapterConfig({ baseUrl: api.url, enableAutoConsolidation: false }, {});
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  const hooks: Row[] = [];
  const events: Row[] = [];
  const closed: string[] = [];
  const queries: string[] = [];
  const branches = new Set<string>();
  const sessions = new Set<string>();
  const thread: Row = {
    id: "parent",
    sessionId: "parent",
    source: "vscode",
    threadSource: "user",
    path: join(dir, "rollout.jsonl"),
    ephemeral: false,
    cwd: dir,
    status: { type: "active" },
    historyMode: "paginated",
  };
  const latest: Row = { id: "first", status: "inProgress", items: [] };
  const state = {
    loaded: true,
    readErrors: 0,
    items: [] as Row[],
    gate: undefined as Promise<void> | undefined,
    ending: undefined as Promise<void> | undefined,
  };
  const runtime = {
    config,
    isBranch(id: string) {
      return branches.has(id);
    },
    hasSession(id: string) {
      return sessions.has(id);
    },
    async endSession(id: string) {
      closed.push(id);
      sessions.delete(id);
      await state.ending;
    },
    async hook(d: Row) {
      hooks.push(d);
      if (["UserPromptSubmit", "SessionStart"].includes(String(d.hook_event_name)))
        sessions.add(String(d.session_id));
      return { accepted: true };
    },
    notify(method: string, params: Row) {
      events.push({ method, ...params });
    },
    toolsSettled() {},
  };
  const watches: string[] = [];
  const actual = withRuntime
    ? new CodexRuntime(socket, config, () => ({
        async run(task) {
          assert.equal(task.role, "watch");
          watches.push(task.prompt);
          return '{"selected_ids":[]}';
        },
        async close() {},
      }))
    : undefined;
  const observer = new CodexObserver(socket, actual ?? (runtime as unknown as CodexRuntime));
  let connection: WebSocket;
  ws.on("connection", (client) => {
    connection = client;
    client.on("message", async (raw) => {
      const { id, method, params } = JSON.parse(raw.toString());
      queries.push(method);
      let result: unknown;
      if (method === "initialized") return;
      if (method === "initialize") result = { codexHome: serverHome === undefined ? dir : serverHome };
      else if (method === "thread/loaded/list") {
        result =
          params.cursor === "more"
            ? { data: state.loaded ? ["parent"] : [] }
            : { data: ["unrelated"], nextCursor: "more" };
      } else if (method === "thread/read") result = { thread };
      else if (state.readErrors && (method === "thread/items/list" || params.itemsView === "full")) {
        state.readErrors--;
        client.send(JSON.stringify({ id, error: { code: -32000, message: "Temporary read failure" } }));
        return;
      } else if (method === "thread/turns/list") {
        assert.equal(params.limit, 1);
        result = { data: [latest] };
      } else if (method === "thread/items/list") {
        assert.equal(params.threadId, "parent");
        assert.equal(params.sortDirection, "desc");
        result = { data: state.items };
        await state.gate;
      } else assert.fail("Unexpected subscription, approval or mutation: " + method);
      client.send(JSON.stringify({ id, result }));
    });
  });
  http.listen(socket);
  await once(http, "listening");
  t.after(async () => {
    await observer.close();
    await actual?.close();
    ws.close();
    http.close();
    await api.close();
    store.close();
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  await observer.connect();
  function hook(event: string, extra: Row = {}) {
    return observer.hook({
      hook_event_name: event,
      session_id: "parent",
      transcript_path: thread.path,
      cwd: dir,
      ...(event === "SessionStart" ? { source: "startup" } : { turn_id: latest.id }),
      ...extra,
    });
  }
  function status(type: string) {
    connection.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: {
          threadId: "parent",
          status: { type },
        },
      }),
    );
  }
  return {
    observer,
    watches,
    actual,
    hook,
    status,
    queries,
    store,
    state,
    thread,
    latest,
    hooks,
    events,
    closed,
    branches,
    client: () => connection,
  };
}

const probe = { tool_use_id: "probe", tool_name: "mcp__fixture__probe" };
const failed = { id: "probe", type: "mcpToolCall", status: "failed", error: { message: "SQLITE_BUSY" } };
const prompt = { prompt: "Investigate CI" };

for (const mode of ["paginated", "legacy"]) {
  test(mode + " retries a failed tool lookup at the next sampling hook, once per call", async (t) => {
    const f = await fixture(t);
    f.thread.historyMode = mode;
    await f.hook("UserPromptSubmit", prompt);
    await f.hook("PreToolUse", probe);
    f.state.readErrors = 1;
    f.latest.items = [failed];
    f.state.items = [{ turnId: "first", item: failed }];
    await f.hook("PreModelRequest");
    await until(() => f.state.readErrors === 0);
    // SessionStart uses the same RPC connection and serves as a round-trip barrier.
    await f.hook("SessionStart");
    assert.equal(f.events.length, 0);
    await f.hook("PreModelRequest");
    await f.hook("SessionStart");
    assert.deepEqual(
      f.events.map((e) => e.item),
      [failed],
    );
    const count = f.queries.length;
    await f.hook("PreModelRequest");
    await f.hook("SessionStart");
    assert.deepEqual(f.queries.slice(count), ["thread/loaded/list", "thread/loaded/list", "thread/read"]);
  });
}

test("real hook path waits for both parallel results and launches one watcher", async (t) => {
  const f = await fixture(t, undefined, true);
  await f.store.create({ kind: "experience", title: "SQLITE_BUSY", content: "Use one file per worker." });
  const count = t.mock.method(f.actual!.client, "countUnsurfacedCandidates");
  await f.hook("UserPromptSubmit", prompt);
  const second = { ...probe, tool_use_id: "second" };
  await f.hook("PreToolUse", probe);
  await f.hook("PreToolUse", second);
  await f.hook("PostToolUse", { ...probe, tool_response: { isError: true } });
  assert.equal(count.mock.callCount(), 0);
  await f.hook("PostToolUse", { ...second, tool_response: { isError: true } });
  await until(() => f.watches.length === 1);
  assert.equal(count.mock.callCount(), 1);
});

test("missing results across successive batches do not starve the watcher", async (t) => {
  const f = await fixture(t, undefined, true);
  await f.store.create({ kind: "experience", title: "SQLITE_BUSY", content: "Use one file per worker." });
  const count = t.mock.method(f.actual!.client, "countUnsurfacedCandidates");
  await f.hook("UserPromptSubmit", prompt);
  for (const id of ["first-call", "second-call"]) {
    await f.hook("PreToolUse", { ...probe, tool_use_id: id });
    await f.hook("PreToolUse", { ...probe, tool_use_id: "no-result-" + id });
    f.state.items = [{ turnId: "first", item: { ...failed, id } }];
    await f.hook("PreModelRequest");
    await f.hook("SessionStart");
  }
  assert.equal(count.mock.callCount(), 2);
});

test("a missing post cannot block the rest of a batch or cause endless readbacks", async (t) => {
  const f = await fixture(t, undefined, true);
  await f.store.create({ kind: "experience", title: "SQLITE_BUSY", content: "Use one file per worker." });
  await f.hook("UserPromptSubmit", prompt);
  await f.hook("PreToolUse", probe);
  await f.hook("PreToolUse", { ...probe, tool_use_id: "never-ran" });
  f.state.items = [{ turnId: "first", item: failed }];
  const gate = Promise.withResolvers<void>();
  f.state.gate = gate.promise;
  await f.hook("PreModelRequest");
  await until(() => f.queries.includes("thread/items/list"));
  await f.hook("PreModelRequest");
  gate.resolve();
  await until(() => f.watches.length === 1);
  assert.match(f.watches[0]!, /SQLITE_BUSY/);
  await f.hook("PreModelRequest");
  await f.hook("SessionStart");
  assert.equal(f.queries.filter((m) => m === "thread/items/list").length, 2);
  assert.equal(f.watches.length, 1);
});

test("a late post during readback is counted once and clears its retry", async (t) => {
  const f = await fixture(t);
  await f.hook("UserPromptSubmit", prompt);
  await f.hook("PreToolUse", probe);
  const gate = Promise.withResolvers<void>();
  f.state.gate = gate.promise;
  f.state.items = [{ turnId: "first", item: failed }];
  await f.hook("PreModelRequest");
  await until(() => f.queries.includes("thread/items/list"));
  await f.hook("PostToolUse", { ...probe, tool_response: { isError: true } });
  gate.resolve();
  await f.hook("SessionStart");
  await f.hook("PreModelRequest");
  await f.hook("SessionStart");
  assert.equal(f.queries.filter((m) => m === "thread/items/list").length, 1);
  assert.equal(f.events.length, 0);
});

test("a missing or mismatched App Server profile prevents observer startup", async (t) => {
  await assert.rejects(fixture(t, null), /profile does not match/);
});

test("a socket belonging to another profile cannot supply the active parent", async (t) => {
  await assert.rejects(fixture(t, tmpdir()), /profile does not match/);
});

test("loaded parent can recall failures without subscribing or replaying approvals", async (t) => {
  const f = await fixture(t);
  assert.equal(f.observer.busy, false);
  assert.deepEqual(await f.hook("SessionStart"), { accepted: true });
  await f.hook("UserPromptSubmit", prompt);
  assert.ok(f.observer.busy);
  await f.hook("PreToolUse", probe);
  f.state.items = [
    { turnId: "other", item: { ...failed, error: { message: "wrong" } } },
    { turnId: "first", item: failed },
  ];
  f.client().send(JSON.stringify({ method: "mcpServer/elicitation/request", id: 5, params: {} }));
  await f.hook("PreModelRequest", { thread_id: "parent", kind: "sampling" });
  await f.hook("PreModelRequest");
  await until(() => f.events.length === 1);
  assert.deepEqual(f.events[0]?.item, failed);
  assert.equal(f.queries.filter((m) => m === "thread/items/list").length, 1);
  const initial = f.queries.length;
  await f.hook("Stop");
  await until(() => f.queries.length > initial);
  assert.equal(f.events.length, 1);
  f.latest.status = "completed";
  f.state.items.unshift({ turnId: "first", item: { id: "answer", type: "agentMessage", text: "done" } });
  f.status("idle");
  f.status("idle");
  await until(() => f.events.some((e) => e.method === "turn/completed"));
  assert.deepEqual(
    f.events.map((e) => row(e.item).id ?? e.method),
    ["probe", "answer", "turn/completed"],
  );
  assert.ok(f.observer.busy);
  const release = Promise.withResolvers<void>();
  f.state.ending = release.promise;
  f.status("notLoaded");
  await until(() => f.closed.length > 0);
  assert.ok(f.observer.busy);
  release.resolve();
  await until(() => !f.observer.busy);
  await f.observer.close();
  assert.deepEqual(f.closed, ["parent"]);
});

test("legacy missing post and shell exit validation share one batch, successful MCP posts skip reads", async (t) => {
  const f = await fixture(t);
  f.thread.historyMode = "legacy";
  await f.hook("UserPromptSubmit", prompt);
  await f.hook("PreToolUse", probe);
  await f.hook("PostToolUse", { ...probe, tool_response: {} });
  await f.hook("PreModelRequest");
  const shell = { tool_use_id: "shell", tool_name: "Bash" };
  await f.hook("PreToolUse", shell);
  await f.hook("PostToolUse", { ...shell, tool_response: "ordinary stdout" });
  await f.hook("PreToolUse", { ...probe, tool_use_id: "lost" });
  f.latest.items = [
    failed,
    { ...failed, id: "lost" },
    { type: "commandExecution", id: "shell", exitCode: 1, status: "completed" },
  ];
  await f.hook("PreModelRequest");
  await until(() => f.events.length === 2);
  assert.deepEqual(
    f.events.map((e) => row(e.item).id),
    ["lost", "shell"],
  );
  assert.equal(f.queries.filter((m) => m === "thread/turns/list").length, 2);
  assert.ok(!f.queries.includes("thread/items/list"));
});

test("a delayed page for an old turn cannot complete the next one or consume a reused call id", async (t) => {
  const f = await fixture(t);
  await f.hook("UserPromptSubmit", prompt);
  const release = Promise.withResolvers<void>();
  f.state.gate = release.promise;
  f.state.items = [{ turnId: "first", item: failed }];
  await f.hook("PreToolUse", probe);
  await f.hook("PreModelRequest");
  await until(() => f.queries.includes("thread/items/list"));
  f.latest.id = "second";
  await f.hook("UserPromptSubmit", prompt);
  await f.hook("PreToolUse", probe);
  f.state.gate = undefined;
  release.resolve();
  f.latest.id = "first";
  f.latest.status = "completed";
  f.status("idle");
  await until(() => f.queries.filter((m) => m === "thread/turns/list").length === 3);
  f.state.items = [{ turnId: "second", item: failed }];
  await f.hook("PreModelRequest", { turn_id: "second" });
  await until(() => f.events.length > 0);
  assert.deepEqual(
    f.events.map((e) => e.turnId),
    ["second"],
  );
});

test("foreign daemon, exec, and mismatched turn identities only receive read-only hooks", async (t) => {
  const f = await fixture(t);
  await f.store.create({
    kind: "preference",
    title: "Pinned",
    scope: "global",
    content: "READ_ONLY",
    pinned: true,
  });
  f.state.loaded = false;
  assert.match(JSON.stringify(await f.hook("SessionStart")), /READ_ONLY/);
  f.state.loaded = true;
  f.thread.source = "exec";
  await f.hook("UserPromptSubmit", prompt);
  f.thread.source = "cli";
  await f.hook("UserPromptSubmit", { ...prompt, turn_id: "foreign" });
  await f.hook("SessionStart", { transcript_path: "/another/file" });
  assert.equal(f.observer.busy, false);
  assert.equal(f.hooks.length, 0);
  const denied = await f.hook("PreToolUse", {
    tool_name: "mcp__litemem__trigger_memory_update",
    tool_use_id: "save",
    turn_id: "another",
  });
  assert.match(JSON.stringify(denied), /deny/);
});

test("registered branches and child hooks reach the runtime unchanged without parent discovery", async (t) => {
  const f = await fixture(t);
  f.branches.add("child");
  await f.hook("SessionStart", { session_id: "child", transcript_path: null });
  await f.hook("PreToolUse", { session_id: "child", ...probe });
  await f.hook("UserPromptSubmit", { agent_id: "child", ...prompt });
  assert.equal(f.hooks.length, 3);
  assert.equal(f.observer.busy, false);
  assert.ok(!f.queries.includes("thread/loaded/list"));
});

test("worker restart can recover an ongoing tool without duplicating the user request", async (t) => {
  const f = await fixture(t);
  await f.hook("PreToolUse", probe);
  assert.equal(f.hooks.length, 2);
  assert.equal(f.hooks[0]?.prompt, "");
  assert.equal(f.hooks[1]?.hook_event_name, "PreToolUse");
  assert.ok(f.observer.busy);
  f.client().terminate();
  await f.observer.disconnected;
  assert.equal(f.observer.busy, false);
  await f.observer.close();
  assert.equal(f.closed.length, 0);
});

test("compaction invalidates pending tool reads and session end starts cleanup exactly once", async (t) => {
  const f = await fixture(t);
  await f.hook("UserPromptSubmit", prompt);
  const release = Promise.withResolvers<void>();
  f.state.gate = release.promise;
  f.state.items = [{ turnId: "first", item: failed }];
  await f.hook("PreToolUse", probe);
  await f.hook("PreModelRequest", { kind: "background_compaction" });
  await f.hook("PreModelRequest", { thread_id: "unrelated" });
  assert.ok(!f.queries.includes("thread/items/list"));
  await f.hook("PreModelRequest");
  await until(() => f.queries.includes("thread/items/list"));
  await f.hook("PreCompact");
  release.resolve();
  await f.hook("PostCompact");
  await f.hook("SessionEnd");
  f.status("notLoaded");
  await until(() => !f.observer.busy);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.closed, ["parent"]);
});

test("an unrelated ephemeral thread can never register as a parent or a sidecar", async (t) => {
  const f = await fixture(t);
  f.thread.ephemeral = true;
  await f.hook("SessionStart");
  await f.hook("UserPromptSubmit", prompt);
  const reply = await f.hook("PreToolUse", probe);
  assert.equal(f.hooks.length, 0);
  assert.equal(f.observer.busy, false);
  assert.deepEqual(reply, {});
});
