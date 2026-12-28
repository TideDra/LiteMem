import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MemoryStore, startHttpServer } from "../../../src/index.ts";
import { resolveAdapterConfig } from "../../dsh/runtime.ts";
import type { LiteMemDshConfig } from "../../dsh/types.ts";
import type { ModelTask } from "../model.ts";
import { CodexRuntime, row, settings, type Row } from "../runtime.ts";

const session = "user-session";
const first = "first-turn";
const cannotWrite = "mcp__litemem__memory_create";
const trigger = "mcp__litemem__trigger_memory_update";
function tool(name: string, id: string, turn = first, thread = session, args: Row = {}) {
  return {
    name,
    arguments: args,
    _meta: { sessionId: session, threadId: thread, callId: id, "x-codex-turn-metadata": { turn_id: turn } },
  };
}
async function fixture(
  t: TestContext,
  options: Partial<LiteMemDshConfig> = {},
  socket: string | undefined = "app.sock",
) {
  const home = mkdtempSync(join(tmpdir(), "lm-codex-runtime-"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  const store = new MemoryStore({ config: { dbPath: ":memory:", embedding: { enabled: false } } });
  const server = await startHttpServer(store, { port: 0, host: "127.0.0.1" });
  const config = resolveAdapterConfig(
    { baseUrl: server.url, enableAutoConsolidation: false, ...options },
    {},
  );
  const tasks: ModelTask[] = [];
  let run: (task: ModelTask) => Promise<string> = async () => "{}";
  const create = () =>
    new CodexRuntime(socket || undefined, config, (reg) => ({
      async run(task) {
        tasks.push(task);
        const child = "fork-" + tasks.length;
        reg.register(child, task);
        try {
          return await run(task);
        } finally {
          reg.unregister(child);
        }
      },
      async close() {},
    }));
  const runtime = create();
  t.after(async () => {
    await runtime.close();
    await server.close();
    store.close();
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
    rmSync(home, { recursive: true, force: true });
  });
  function hook(event: string, data: Row = {}) {
    return runtime.hook({
      session_id: session,
      turn_id: first,
      transcript_path: join(home, "fixture.jsonl"),
      cwd: home,
      hook_event_name: event,
      model: "fixture",
      ...data,
    });
  }
  function item(method: string, id: string, details: Row = {}) {
    runtime.notify("item/" + method, {
      threadId: session,
      turnId: first,
      item: { id, type: "commandExecution", ...details },
    });
  }
  function finish(turn = first) {
    runtime.notify("turn/completed", { threadId: session, turn: { id: turn, status: "completed" } });
  }
  function mcp(params: Row) {
    return runtime.tool(params, new AbortController().signal);
  }
  return {
    home,
    runtime,
    create,
    tasks,
    store,
    hook,
    finish,
    item,
    mcp,
    use(fn: typeof run) {
      run = fn;
    },
  };
}

test("bootstrap, real prompts and explicit full reads keep separate skill hints and full IDs", async (t) => {
  const f = await fixture(t);
  await f.store.create({
    kind: "preference",
    scope: "global",
    title: "Permanently pinned",
    pinned: true,
    content: "Always test.",
  });
  const result = await f.store.create({
    kind: "skill",
    title: "AlphaWorkflow",
    content: "# AlphaWorkflow\n" + "Tool verification procedure. ".repeat(250),
  });
  const bootstrap = await f.hook("SessionStart", { source: "startup" });
  assert.match(JSON.stringify(bootstrap), /Always test/);
  assert.deepEqual(await f.hook("SessionStart"), {});
  const recall = await f.hook("UserPromptSubmit", { prompt: "AlphaWorkflow" });
  assert.match(JSON.stringify(recall), /litemem-skill-summary/);
  assert.deepEqual(await f.hook("UserPromptSubmit", { prompt: "AlphaWorkflow" }), {});
  const full = await f.mcp(tool("memory_get", "read", first, session, { id: result.memory!.id }));
  assert.equal(row(row(full).memory).content, result.memory!.content);
  f.item("completed", "f1", { exitCode: 1 });
  f.runtime.toolsSettled(session, first);
  await delay(25);
  assert.equal(f.tasks.length, 0, "all reachable memories are fully surfaced");
});

test("PostToolUse followed by failed exit status triggers one watcher after a parallel batch", async (t) => {
  const f = await fixture(t);
  const lesson = await f.store.create({
    kind: "experience",
    title: "SQLITE_BUSY",
    content: "Create one file per worker.",
  });
  const finished = Promise.withResolvers<void>();
  f.use(async (task) => {
    assert.equal(task.role, "watch");
    await task.execute("memory_search", { query: "SQLITE_BUSY" }, "search");
    finished.resolve();
    return JSON.stringify({ selected_ids: [lesson.memory!.id, "invalid-id"] });
  });
  await f.hook("UserPromptSubmit", { prompt: "Investigate CI." });
  await f.hook("PostToolUse", { tool_use_id: "a", tool_name: "Bash", tool_response: "SQLITE_BUSY" });
  f.item("completed", "a", { exitCode: 1, aggregatedOutput: "SQLITE_BUSY" });
  f.item("completed", "a", { exitCode: 1 });
  assert.equal(f.tasks.length, 0);
  f.item("completed", "b", { exitCode: 0 });
  f.runtime.toolsSettled(session, first);
  await finished.promise;
  await delay(0);
  const output = await f.hook("PreToolUse", { tool_use_id: "next", tool_name: "Bash" });
  assert.match(JSON.stringify(output), /Create one file per worker/);
  assert.doesNotMatch(JSON.stringify(output), /invalid-id/);
  assert.deepEqual(await f.hook("PostToolUse", { tool_use_id: "next", tool_name: "Bash" }), {});
  assert.equal(f.tasks.length, 1);
});

test("a late watcher cannot publish into a different turn or grant a retired fork a tool", async (t) => {
  const f = await fixture(t);
  const lesson = await f.store.create({
    kind: "experience",
    title: "SQLITE_BUSY",
    content: "Expired evidence.",
  });
  const started = Promise.withResolvers<void>(),
    late = Promise.withResolvers<void>();
  f.use(async (task) => {
    await task.execute("memory_search", { query: "SQLITE_BUSY" }, "search");
    started.resolve();
    await late.promise;
    return JSON.stringify({ selected_ids: [lesson.memory!.id] });
  });
  await f.hook("UserPromptSubmit", { prompt: "Diagnose fixture" });
  f.item("completed", "failure", { status: "failed" });
  f.runtime.toolsSettled(session, first);
  await started.promise;
  for (const tool_name of [cannotWrite, trigger, "Bash", "mcp__other__memory_search"]) {
    assert.match(
      JSON.stringify(await f.hook("PreToolUse", { session_id: "fork-1", tool_name, tool_use_id: "attempt" })),
      /deny/,
    );
  }
  f.finish();
  assert.ok(f.tasks[0]?.signal.aborted);
  late.resolve();
  await f.hook("UserPromptSubmit", { turn_id: "next", prompt: "A new query" });
  assert.deepEqual(await f.hook("PreToolUse", { turn_id: "next", tool_name: "Bash", tool_use_id: "x" }), {});
  assert.match(
    JSON.stringify(await f.hook("PreToolUse", { session_id: "fork-1", tool_name: "Bash" })),
    /deny/,
  );
});

test("read-only sessions and subagents can read, cannot trigger, and never schedule writes", async (t) => {
  const f = await fixture(t, { readOnlyDirectories: [tmpdir()], writeThrottleUserTurns: 1 });
  const entry = await f.store.create({ kind: "fact", title: "ReadOnlyExample", content: "Read allowed" });
  await f.hook("SessionStart");
  assert.match(
    JSON.stringify(await f.hook("UserPromptSubmit", { prompt: "ReadOnlyExample" })),
    /Read allowed/,
  );
  assert.match(
    JSON.stringify(await f.mcp(tool("memory_get", "r", first, "child", { id: entry.memory!.id }))),
    /Read allowed/,
  );
  for (const agent_id of ["child", undefined]) {
    assert.match(
      JSON.stringify(await f.hook("PreToolUse", { agent_id, tool_name: trigger, tool_use_id: "t" })),
      /deny/,
    );
  }
  await assert.rejects(f.mcp(tool("trigger_memory_update", "t")), /permission/);
  await assert.rejects(f.mcp(tool("memory_create", "write")), /permission/);
  await assert.rejects(f.runtime.consolidate(), /writable/);
  await f.hook("PreCompact");
  f.finish();
  await f.runtime.drain();
  assert.deepEqual(f.tasks, []);
  assert.ok(!existsSync(f.runtime.stateDir));
});

test("only the active extractor gets the static writer role and it still needs per-call permission", async (t) => {
  const f = await fixture(t);
  const branch = { session_id: "fork-1", turn_id: "branch-turn", transcript_path: null };
  const marker = "LiteMem runtime: this thread is the authorized Write Extractor";
  const payload = { ...branch, prompt: "USER_CONTENT_MUST_NOT_BE_PROMOTED" };
  await f.hook("UserPromptSubmit", { prompt: "Keep the project rule." });
  const received: unknown[] = [];
  f.use(async () => {
    received.push(await f.hook("UserPromptSubmit", payload));
    received.push(await f.hook("UserPromptSubmit", { ...payload, agent_id: "child" }));
    received.push(await f.hook("PreToolUse", { ...branch, tool_use_id: "shell", tool_name: "Bash" }));
    return "done";
  });
  await f.hook("PreToolUse", { tool_name: trigger, tool_use_id: "trigger" });
  await f.mcp(tool("trigger_memory_update", "trigger"));
  assert.ok(JSON.stringify(received[0]).includes(marker));
  assert.doesNotMatch(JSON.stringify(received[0]), /USER_CONTENT_MUST_NOT_BE_PROMOTED/);
  assert.deepEqual(received[1], {});
  assert.match(JSON.stringify(received[2]), /deny/);
  assert.deepEqual(await f.hook("UserPromptSubmit", payload), {});
});

test("explicit grants are single use and followed by an incremental session-end flush", async (t) => {
  const f = await fixture(t);
  await f.hook("UserPromptSubmit", { prompt: "Run verification." });
  assert.match(JSON.stringify(await f.hook("PreToolUse", { tool_name: cannotWrite })), /deny/);
  await f.hook("PreToolUse", { tool_name: trigger, tool_use_id: "trigger" });
  await assert.rejects(f.mcp(tool("trigger_memory_update", "trigger", first, "child")), /permission/);
  const response = await f.mcp(tool("trigger_memory_update", "trigger"));
  assert.equal(row(response).status, "completed");
  await assert.rejects(f.mcp(tool("trigger_memory_update", "trigger")), /permission/);
  f.runtime.notify("item/completed", {
    threadId: session,
    turnId: first,
    item: { type: "agentMessage", text: "New verified fact" },
  });
  f.finish();
  await f.runtime.drain();
  assert.equal(f.tasks.length, 2);
  assert.match(f.tasks[1]!.prompt, /New verified fact/);
  assert.doesNotMatch(f.tasks[1]!.prompt, /Run verification\./);
});

test("compaction while the extractor is busy preserves the pending journal and keeps the cursor", async (t) => {
  const f = await fixture(t);
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  f.use(async (task) => {
    if (task.prompt.includes("pre_compact")) {
      started.resolve();
      await finish.promise;
    }
    return "done";
  });
  await f.hook("UserPromptSubmit", { prompt: "Evidence before compaction." });
  await f.hook("PreCompact");
  await started.promise;
  await f.hook("PostCompact");
  await f.hook("SessionStart", { source: "compact" });
  f.finish();
  await f.hook("UserPromptSubmit", { turn_id: "next", prompt: "After compaction." });
  const file = join(
    f.runtime.stateDir,
    readdirSync(f.runtime.stateDir).find((s) => s.endsWith(".pending.json"))!,
  );
  assert.match(readFileSync(file, "utf8"), /Evidence before compaction/);
  finish.resolve();
  await f.runtime.drain();
  assert.equal(f.tasks.length, 2);
  assert.match(f.tasks[1]!.prompt, /After compaction/);
  assert.doesNotMatch(f.tasks[1]!.prompt, /Evidence before compaction/);
  assert.ok(!existsSync(file));
});

test("a replacement worker recovers tool results and replies before any turn-end or shutdown flush", async (t) => {
  const f = await fixture(t);
  await f.hook("UserPromptSubmit", { prompt: "Diagnose the missing index." });
  await f.hook("PostToolUse", {
    tool_use_id: "check",
    tool_name: "Bash",
    tool_response: "Index rebuilt. Bearer " + "s".repeat(40),
  });
  f.item("completed", "reply", { type: "agentMessage", text: "Verified the index is healthy." });

  // Abrupt loss skips both the end-of-turn and the runtime.close() checkpoints.
  const other = f.create();
  t.after(() => other.close());
  await other.hook({
    hook_event_name: "SessionStart",
    session_id: session,
    cwd: f.home,
    source: "resume",
    transcript_path: "fixture",
  });
  await other.drain();
  assert.equal(f.tasks.length, 1);
  const replay = f.tasks[0]!.prompt;
  assert.match(replay, /Diagnose the missing index/);
  assert.match(replay, /Index rebuilt/);
  assert.match(replay, /Verified the index is healthy/);
  assert.doesNotMatch(replay, /ssssss/);
});

test("a torn journal append does not hide earlier evidence or the next worker's additions", async (t) => {
  const f = await fixture(t);
  await f.hook("UserPromptSubmit", { prompt: "First question" });
  f.item("completed", "tool", { aggregatedOutput: "First result" });
  const file = join(
    f.runtime.stateDir,
    readdirSync(f.runtime.stateDir).find((s) => s.endsWith(".pending.json"))!,
  );
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  appendFileSync(file, '{"role":"assistant","content":[{"text":"partial');
  const data = { session_id: session, cwd: f.home, source: "resume", transcript_path: "fixture" };
  const resumed = f.create();
  t.after(() => resumed.close());
  await resumed.hook({ ...data, hook_event_name: "UserPromptSubmit", turn_id: "next", prompt: "Follow-up" });
  resumed.notify("item/completed", {
    threadId: session,
    turnId: "next",
    item: { id: "reply", type: "agentMessage", text: "Second result" },
  });
  assert.doesNotMatch(readFileSync(file, "utf8"), /partial/);
  const final = f.create();
  t.after(() => final.close());
  await final.hook({ ...data, hook_event_name: "SessionStart" });
  await final.drain();
  assert.equal(f.tasks.length, 1);
  assert.match(f.tasks[0]!.prompt, /First question.*First result.*Follow-up.*Second result/s);
  assert.ok(!existsSync(file));
});

test("a restarted worker recovers pending evidence and the consolidation write counter", async (t) => {
  const f = await fixture(t);
  await f.hook("UserPromptSubmit", { prompt: "Remember the stable contract. Bearer " + "q".repeat(40) });
  f.runtime.consolidator.recordWrites(2);
  await f.runtime.close();
  const other = f.create();
  t.after(() => other.close());
  other.consolidator.recordWrites(3);
  assert.equal(other.consolidator.getState().writesSinceLastRun, 5);
  await other.hook({
    hook_event_name: "SessionStart",
    session_id: session,
    cwd: f.home,
    source: "resume",
    transcript_path: "fixture",
  });
  await other.drain();
  assert.equal(f.tasks.length, 1);
  assert.match(f.tasks[0]!.prompt, /Remember the stable contract/);
  assert.doesNotMatch(f.tasks[0]!.prompt, /qqqqqq/);
});

test("a failed frozen fork retries with the original evidence after compaction", async (t) => {
  const f = await fixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  f.use(async (task) => {
    assert.equal(task.role, "extract");
    if (f.tasks.length === 1) {
      throw new Error("synthetic disconnect");
    }
    return "finished";
  });
  await f.hook("UserPromptSubmit", { prompt: "An important pre-compact rule." });
  await f.hook("PreCompact");
  await f.hook("PostCompact");
  await t.waitFor(() =>
    assert.match(JSON.stringify(warnings.mock.calls.map((c) => c.arguments)), /synthetic disconnect/),
  );
  await f.runtime.drain();
  assert.ok(f.tasks.length >= 2);
  assert.match(f.tasks[1]!.prompt, /An important pre-compact rule/);
});

test("fork extraction requires a complete skill read and records one versioned update", async (t) => {
  const f = await fixture(t);
  const saved = await f.store.create({
    kind: "skill",
    title: "SharedProcedure",
    content: "# SharedProcedure\n" + "to verify: repeat once. ".repeat(280),
  });
  const id = saved.memory!.id;
  const updates = { id, title: "SharedProcedure v2", source_session: "ignored" };
  const events: unknown[] = [];
  f.use(async (task) => {
    events.push(await task.execute("memory_search", { query: "SharedProcedure" }, "search"));
    events.push(await task.execute("memory_update", updates, "early"));
    await task.execute("memory_get", { id }, "get");
    events.push(await task.execute("memory_update", updates, "update"));
    return "Done";
  });
  await f.hook("UserPromptSubmit", { prompt: "Rename procedure." });
  await f.hook("PreToolUse", { tool_name: trigger, tool_use_id: "trigger" });
  const answer = row(await f.mcp(tool("trigger_memory_update", "trigger")));
  assert.match(JSON.stringify(events[1]), /memory_get/);
  assert.equal(row(events[2]).status, "updated");
  assert.equal(answer.status, "completed");
  assert.deepEqual(answer.updatedIds, [id]);
  assert.equal((await f.runtime.client.getMemory(id)).memory?.content, saved.memory!.content);
  assert.equal(
    (await f.runtime.client.listSessionRevisions({ source_session: "codex:" + session })).items.length,
    1,
  );
});

test("throttle counts user turns, idle flushes the remaining delta", async (t) => {
  const f = await fixture(t, { writeThrottleUserTurns: 2, idleFlushMs: 100 });
  await f.hook("UserPromptSubmit", { prompt: "One." });
  f.finish();
  await f.hook("UserPromptSubmit", { prompt: "Two.", turn_id: "two" });
  f.finish("two");
  await t.waitFor(() => assert.equal(f.tasks.length, 1));
  assert.match(f.tasks[0]!.prompt, /turn_end_throttle/);
  await f.hook("UserPromptSubmit", { prompt: "Three.", turn_id: "three" });
  f.finish("three");
  await t.waitFor(() => assert.equal(f.tasks.length, 2));
  assert.match(f.tasks[1]!.prompt, /idle_timer/);
  assert.match(f.tasks[1]!.prompt, /Three\./);
  await f.runtime.drain();
  assert.equal(f.tasks.length, 2);
});

test("without a shared App Server only read paths are available", async (t) => {
  const f = await fixture(t, {}, "");
  await f.store.create({ kind: "preference", title: "Startup", pinned: true, content: "Pinned fixture" });
  assert.match(JSON.stringify(await f.hook("SessionStart", { source: "startup" })), /Pinned fixture/);
  await f.hook("UserPromptSubmit", { prompt: "Investigate" });
  assert.match(JSON.stringify(await f.hook("PreToolUse", { tool_name: trigger, tool_use_id: "t" })), /deny/);
  await assert.rejects(f.mcp(tool("trigger_memory_update", "t")), /permission/);
  f.item("completed", "a", { exitCode: 1 });
  f.runtime.toolsSettled(session, first);
  f.finish();
  await f.runtime.drain();
  assert.equal(f.tasks.length, 0);
});

test("an exit task cannot erase the next session's journal after immediate resume", async (t) => {
  const f = await fixture(t);
  const ready = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.use(async () => {
    ready.resolve();
    await release.promise;
    return "done";
  });
  await f.hook("UserPromptSubmit", { prompt: "original evidence" });
  f.finish();
  const closing = f.runtime.endSession(session);
  await ready.promise;
  await f.hook("SessionStart", { source: "resume" });
  await f.hook("UserPromptSubmit", { turn_id: "next", prompt: "new evidence" });
  release.resolve();
  await closing;
  assert.ok(f.runtime.hasSession(session));
  const file = readdirSync(f.runtime.stateDir).find((s) => s.endsWith(".pending.json"));
  assert.ok(file);
  assert.match(readFileSync(join(f.runtime.stateDir, file), "utf8"), /new evidence/);
  await f.runtime.drain();
  assert.equal(f.runtime.busy, false);
});

test("Codex settings() applies [adapters.codex] overrides (including idle_exit_ms), pins sidecarMode to fork, and respects URL precedence", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "lm-codex-settings-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const codexDir = join(tmp, ".codex");
  mkdirSync(join(codexDir, "litemem"), { recursive: true, mode: 0o700 });
  writeFileSync(join(codexDir, "litemem", "install.json"), JSON.stringify({ url: "http://127.0.0.1:4100" }));

  const cfgPath = join(tmp, "config.toml");
  writeFileSync(
    cfgPath,
    `
schema_version = 1

[sidecar]
mode = "parallel_shadow"

[recall]
mode = "session_gate"
limit = 6

[consolidator]
enabled = true
write_threshold = 20

[extractor]
idle_flush_ms = 90000
throttle_user_turns = 4

[adapters.dsh.consolidator]
enabled = true
write_threshold = 50

[adapters.codex]
idle_exit_ms = 12345

[adapters.codex.sidecar]
mode = "parallel_shadow"

[adapters.codex.recall]
mode = "off"
limit = 3

[adapters.codex.consolidator]
enabled = false
write_threshold = 12

[adapters.codex.watcher]
step_interval = 7

[adapters.codex.session_search]
default_max_tokens = 2048
sync_budget_ms = 900
`,
  );

  // Without server target in config.toml or env, falls back to install.json url
  const fromConfig = settings({
    CODEX_HOME: codexDir,
    LITEMEM_CONFIG_PATH: cfgPath,
    LITEMEM_SIDECAR_MODE: "parallel_shadow",
  });
  assert.equal(fromConfig.baseUrl, "http://127.0.0.1:4100");
  assert.equal(fromConfig.sidecarMode, "fork");
  assert.equal(fromConfig.recallMode, "off");
  assert.equal(fromConfig.recallLimit, 3);
  assert.equal(fromConfig.enableAutoConsolidation, false);
  assert.equal(fromConfig.consolidateWriteThreshold, 12);
  assert.equal(fromConfig.readWatcherStepInterval, 7);
  assert.equal(fromConfig.writeThrottleUserTurns, 4);
  assert.equal(fromConfig.idleFlushMs, 90000);
  assert.equal(fromConfig.idleExitMs, 12345);
  assert.equal(fromConfig.sessionSearchDefaultMaxTokens, 2048);
  assert.equal(fromConfig.sessionSearchSyncBudgetMs, 900);

  // Env vars override [adapters.codex]
  const fromEnv = settings({
    CODEX_HOME: codexDir,
    LITEMEM_CONFIG_PATH: cfgPath,
    LITEMEM_CODEX_IDLE_MS: "54321",
    LITEMEM_AUTO_CONSOLIDATION: "true",
    LITEMEM_RECALL_MODE: "heuristic",
  });
  assert.equal(fromEnv.idleExitMs, 54321);
  assert.equal(fromEnv.enableAutoConsolidation, true);
  assert.equal(fromEnv.recallMode, "heuristic");
  assert.equal(fromEnv.sidecarMode, "fork");

  // Explicit [server].url & [adapters.codex.server].url override install.json; LITEMEM_URL beats all
  writeFileSync(cfgPath, '[server]\nurl = "http://127.0.0.1:4200"\n');
  assert.equal(
    settings({ CODEX_HOME: codexDir, LITEMEM_CONFIG_PATH: cfgPath }).baseUrl,
    "http://127.0.0.1:4200",
  );
  writeFileSync(
    cfgPath,
    '[server]\nurl = "http://127.0.0.1:4200"\n[adapters.codex.server]\nurl = "http://127.0.0.1:4300"\n',
  );
  assert.equal(
    settings({ CODEX_HOME: codexDir, LITEMEM_CONFIG_PATH: cfgPath }).baseUrl,
    "http://127.0.0.1:4300",
  );
  assert.equal(
    settings({
      CODEX_HOME: codexDir,
      LITEMEM_CONFIG_PATH: cfgPath,
      LITEMEM_URL: "http://127.0.0.1:4400/",
    }).baseUrl,
    "http://127.0.0.1:4400",
  );
});

test("CodexRuntime skips UserPromptSubmit recall when recallMode is off", async (t) => {
  const f = await fixture(t, { recallMode: "off" });
  await f.store.create({
    kind: "fact",
    title: "SkipRecallProbe",
    content: "SHOULD_NOT_BE_RECALLED",
  });
  const out = await f.hook("UserPromptSubmit", { prompt: "SkipRecallProbe" });
  assert.deepEqual(out, {});
});
