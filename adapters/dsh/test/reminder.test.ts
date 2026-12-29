import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
  createAdapterAssistantMessage,
  createAdapterToolResultMessage,
  createAdapterUserMessage,
  evaluateToolAccess,
  isHumanUserMessage,
  isInsideForkLlmCall,
  LiteMemClient,
  LiteMemDshAdapter,
  messageText,
  REMINDER_DECISION_TOOL_NAME,
  REMINDER_DECISION_TOOL_SCHEMA,
  resolveAdapterConfig,
  UNIFIED_FIVE_TOOL_SCHEMAS,
  type DshAgentLike,
  type DshGenerateOptions,
  type DshLlmLike,
  type DshMessage,
  type DshStreamChunk,
  type DshToolDefinition,
  type PartialLiteMemDshConfig,
} from "../index.ts";
import { hasReminderContext, REMINDER_PURPOSE } from "../reminder.ts";

const memory = createAdapterUserMessage(
  '<litemem-memory id="a">Run regression tests.</litemem-memory>', "instructions", { stage: "bootstrap" },
);
const stop = { type: "finish", reason: { kind: "stop" } } as const;
const usage = { type: "usage", usage: { inputTokens: 52, outputTokens: 3 } } as const;
const pending: DshStreamChunk[] = [
  { type: "block-start", index: 4, blockType: "reasoning" },
  { type: "reasoning-delta", index: 4, text: "summary" },
  { type: "text-delta", index: 3, text: "provisional" },
  { type: "block-end", index: 3, block: { type: "text", text: "First." } },
  { type: "text-delta", index: 1, text: "Sec" },
  { type: "text-delta", index: 1, text: "ond." },
  usage,
  { ...stop, replayState: { response: { opaque: "private draft metadata" } } },
];
const pass = '{"decision":"pass","hint":null}';
const revise = '{"decision":"continue","hint":"Add the regression test."}';

async function* answer(text: string): AsyncIterable<DshStreamChunk> {
  yield { type: "text-delta", index: 0, text };
  yield stop;
}

async function setup(t: TestContext, config: PartialLiteMemDshConfig = {}, origin = "user") {
  const hooks = new Map<string, (...args: any[]) => any>();
  const reviews: DshGenerateOptions[] = [];
  const injected: DshMessage[] = [];
  const nextStep: DshMessage[] = [];
  const session = { id: t.name, header: { cwd: tmpdir(), origin }, deriveMessages: () => [memory] };
  const agent: DshAgentLike = {
    session, status: "running", inbox: { nextStep },
    inject: message => injected.push(message),
  };
  const llm: DshLlmLike = {
    stream(options) {
      return hooks.get("llm/stream")!(options, () => {
        if (options.purpose !== REMINDER_PURPOSE) return script.main();
        reviews.push(options);
        return script.review(options);
      });
    },
  };
  const script: { main: () => AsyncIterable<DshStreamChunk>; review: DshLlmLike["stream"] } = {
    main: async function* () { yield* pending; },
    review: () => answer(revise),
  };
  const client = new LiteMemClient({ baseUrl: "http://localhost" });
  const logs: string[] = [];
  const registeredTools: DshToolDefinition[] = [];
  client.bootstrap = async () => ({
    scope: "global", preferences: [], title_map: [], included_ids: [], title_map_ids: [],
    estimated_tokens: 0, truncated: false,
  });
  const adapter = new LiteMemDshAdapter({
    llm,
    tools: {
      register(tool) {
        registeredTools.push(tool);
        return () => {
          const idx = registeredTools.indexOf(tool);
          if (idx >= 0) registeredTools.splice(idx, 1);
        };
      },
      getAll: () => registeredTools,
    },
    logger: { debug: m => logs.push(m), info: m => logs.push(m), warn: m => logs.push(m), error: m => logs.push(m) },
    on(name, fn) { hooks.set(name, fn); },
  }, {
    enableSessionSearch: false, enableAutoConsolidation: false, activityStorePath: null,
    readOnlyDirectories: [tmpdir()], isAgentLoopRequest: () => true, sidecarMode: "parallel_shadow",
    enableReminder: true, reminderMaxContinuations: 2, ...config,
  }, client);
  adapter.mount();
  t.after(() => adapter.dispose());
  const event = (type: string, turn = 1) => hooks.get("session/event")!(session, { type, data: { turn } });
  await hooks.get("agent/created")!({ agent });
  event("turn/start");
  const request: DshGenerateOptions = Object.freeze({
    provider: "provider", model: "model", reasoningEffort: "high", temperature: 0.4, maxTokens: 1024,
    sessionId: session.id, tools: UNIFIED_FIVE_TOOL_SCHEMAS, toolHistory: { updates: [] },
    messages: Object.freeze([memory]), signal: new AbortController().signal,
  });
  const run = (overrides: Partial<DshGenerateOptions> = {}) => Array.fromAsync(llm.stream({ ...request, ...overrides }));
  return { run, event, injected, reviews, request, script, llm, nextStep, adapter, agent, logs, registeredTools, hooks };
}

it("withholds every chunk until approval and preserves the main prefix, settings, and exact stream", async t => {
  const { llm, request, script, reviews, injected } = await setup(t);
  const ready = Promise.withResolvers<void>();
  const approve = Promise.withResolvers<void>();
  let inFork = false;
  script.review = async function* () {
    inFork = isInsideForkLlmCall();
    ready.resolve();
    await approve.promise;
    yield* answer(pass);
  };
  const shown: DshStreamChunk[] = [];
  const finished = Array.fromAsync(llm.stream(request), chunk => shown.push(chunk));
  await ready.promise;
  assert.deepEqual(shown, []);
  approve.resolve();
  await finished;
  assert.ok(inFork);
  assert.equal(reviews.length, 1);
  const fork = reviews[0]!;
  for (const key of ["provider", "model", "tools", "toolHistory", "reasoningEffort", "temperature", "maxTokens", "sessionId"] as const) {
    assert.equal(fork[key], request[key]);
  }
  assert.equal(fork.messages[0], memory);
  const draft = fork.messages[1]!;
  assert.equal(draft.role, "assistant");
  assert.deepEqual(draft.content, [
    { type: "reasoning", text: "summary" }, { type: "text", text: "First." }, { type: "text", text: "Second." },
  ]);
  assert.deepEqual(draft.source?.replayState, { response: { opaque: "private draft metadata" } });
  assert.deepEqual(injected, []);
  assert.deepEqual(shown, pending);
  assert.ok(shown.every((chunk, index) => chunk === pending[index]));
});

it("keeps the limit across compaction retries without pre-step and resets it on a new turn", async t => {
  const { run, event, injected, reviews, script } = await setup(t);
  assert.deepEqual(await run(), [usage, stop]);
  assert.equal(isHumanUserMessage(injected[0]!), false);
  assert.equal(injected[0]?.source?.stage, "reminder");
  assert.equal(injected[0]?.source?.form, "notice");
  assert.equal(injected[0]?.source?.summary, "Reminder: Add the regression test.");
  assert.match(messageText(injected[0]!), /Add the regression test/);
  assert.doesNotMatch(JSON.stringify(injected.map(m => m.content)), /summary|First\.|private draft metadata/);
  event("compaction/start");
  event("compaction/end");
  assert.deepEqual(await run(), [usage, stop]);
  assert.deepEqual(await run(), pending);
  assert.equal(reviews.length, 2);
  event("turn/end");
  event("turn/start", 2);
  script.main = async function* () { yield { type: "text-delta", index: 0, text: "Implicit stop" }; };
  assert.deepEqual(await run(), [stop]);
  assert.equal(injected.length, 3);
});

it("flushes on the first tool chunk without waiting for tool arguments or running a review", async t => {
  const { script, llm, request, reviews } = await setup(t);
  const unblock = Promise.withResolvers<void>();
  const start = { type: "block-start", index: 1, blockType: "tool-call" } as const;
  const progress = { type: "text-delta", index: 0, text: "Working" } as const;
  script.main = async function* () {
    yield progress;
    yield start;
    await unblock.promise;
    yield { type: "tool-call-delta", index: 1, id: "a", name: "read", argumentsDelta: "{}" };
    yield { type: "finish", reason: { kind: "tool-calls" } };
  };
  const stream = llm.stream(request)[Symbol.asyncIterator]();
  assert.equal((await stream.next()).value, progress);
  assert.equal((await stream.next()).value, start);
  unblock.resolve();
  while (!(await stream.next()).done) { /* drain */ }
  assert.equal(reviews.length, 0);
});

it("skips empty, incomplete, failed, auxiliary, ungrounded and already continuing responses", async t => {
  const { run, reviews, script, nextStep } = await setup(t);
  assert.deepEqual(await run({ purpose: "compaction" }), pending);
  assert.deepEqual(await run({ messages: [] }), pending);
  nextStep.push(memory);
  assert.deepEqual(await run(), pending);
  nextStep.length = 0;
  for (const chunks of [
    [usage, stop],
    ...["error", "aborted", "max-tokens", "tool-calls"].map<DshStreamChunk[]>(kind => [
      pending[2]!, { type: "finish", reason: { kind } },
    ]),
    [{ type: "tool-call-delta", index: 0, id: "a", argumentsDelta: "{}" }, pending[2]!, stop],
    [{ type: "block-end", index: 0, block: { type: "tool-call", id: "a" } }, pending[2]!, stop],
  ] satisfies DshStreamChunk[][]) {
    script.main = async function* () { yield* chunks; };
    assert.deepEqual(await run(), chunks);
  }
  assert.equal(reviews.length, 0);
});

it("does not run for subagents or when disabled", async t => {
  for (const host of [await setup(t, {}, "subagent"), await setup(t, { enableReminder: false })]) {
    assert.deepEqual(await host.run(), pending);
    assert.equal(host.reviews.length, 0);
  }
});

it("accepts only complete, tool-free, structured corrections and fails open on errors", async t => {
  const { run, injected, script, agent, logs } = await setup(t);
  for (const invalid of ["", "continue", '["pass",null]', '{"decision":"continue","hint":" "}', '{"decision":"continue","hint":3}',
    '{"decision":"continue","hint":"more","extra":true}', JSON.stringify({ decision: "continue", hint: "x".repeat(2000) })]) {
    script.review = () => answer(invalid);
    assert.deepEqual(await run(), pending);
  }
  for (const kind of ["error", "max-tokens", "aborted", "tool-calls", undefined]) {
    script.review = async function* () {
      yield { type: "text-delta", index: 0, text: revise };
      if (kind) yield { type: "finish", reason: { kind } };
    };
    assert.deepEqual(await run(), pending);
  }
  script.review = async function* () {
    yield { type: "tool-call-delta", index: 1, id: "w", name: "memory_create", argumentsDelta: "{}" };
    yield* answer(revise);
  };
  assert.deepEqual(await run(), pending);
  script.review = () => { throw new Error("offline"); };
  assert.deepEqual(await run(), pending);
  assert.ok(logs.some(line => line.includes("Reminder review unavailable (offline)")));
  script.review = () => answer(revise);
  agent.inject = () => { throw new Error("inbox unavailable"); };
  assert.deepEqual(await run(), pending);
  assert.deepEqual(injected, []);
});

it("releases on timeout even when the fork ignores cancellation", { timeout: 2500 }, async t => {
  const { run, reviews, injected, script } = await setup(t, { reminderTimeoutMs: 20 });
  script.review = async function* () {
    await new Promise(resolve => setTimeout(resolve, 100));
    yield* answer(revise);
  };
  assert.deepEqual(await run(), pending);
  assert.equal(reviews[0]?.signal?.aborted, true);
  assert.deepEqual(injected, []);
});

it("discards stale reviews on cancellation, compaction, replacement or disposal", async t => {
  for (const cause of ["cancel", "compaction/start", "turn/start", "dispose", "steer"]) {
    const { run, reviews, injected, script, event, adapter, nextStep } = await setup(t);
    const abort = new AbortController();
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    script.review = async function* () {
      ready.resolve();
      await resume.promise;
      yield* answer(revise);
    };
    const current = run({ signal: abort.signal });
    await ready.promise;
    if (cause === "cancel") abort.abort();
    else if (cause === "dispose") await adapter.dispose();
    else if (cause === "steer") nextStep.push(memory);
    else event(cause, 2);
    resume.resolve();
    assert.deepEqual(await current, cause === "steer" ? [usage, stop] : []);
    assert.equal(reviews[0]?.signal?.aborted, cause !== "steer");
    assert.deepEqual(injected, []);
  }
});

it("checks real memory sources, including manual reads and skill summaries, without trusting quoted tags", () => {
  assert.equal(hasReminderContext([{ ...memory, source: { kind: "user" } }]), false);
  assert.equal(hasReminderContext([{ role: "assistant", content: null as unknown as DshMessage["content"] }]), false);
  assert.equal(hasReminderContext([createAdapterUserMessage("<litemem-bootstrap>titles only</litemem-bootstrap>")]), false);
  assert.equal(hasReminderContext([createAdapterUserMessage('<litemem-skill-summary id="s">short</litemem-skill-summary>')]), true);
  for (const name of ["memory_search", "memory_get"]) {
    const call = createAdapterAssistantMessage([{ type: "tool-call", id: "c", name, arguments: "{}" }], "p", "m");
    const hit = { memory: { content: "text" } };
    const result = createAdapterToolResultMessage("c", JSON.stringify(name === "memory_get" ? hit : { results: [hit] }), false);
    assert.equal(hasReminderContext([result]), false);
    assert.equal(hasReminderContext([call, result]), true);
    assert.equal(hasReminderContext([call, { ...result, isError: true }]), false);
    assert.equal(hasReminderContext([call, createAdapterToolResultMessage("c", '{"results":[]}', false)]), false);
  }
});

it("defaults Reminder to off and supports DSH environment settings with plugin configuration taking precedence", () => {
  const defaults = resolveAdapterConfig({}, {});
  assert.equal(defaults.enableReminder, false);

  const envOn = { LITEMEM_REMINDER_ENABLED: "on", LITEMEM_REMINDER_TIMEOUT_MS: "4000", LITEMEM_REMINDER_MAX_CONTINUATIONS: "3" };
  const fromEnvOn = resolveAdapterConfig({}, envOn);
  assert.equal(fromEnvOn.enableReminder, true);
  assert.equal(fromEnvOn.reminderTimeoutMs, 4000);
  assert.equal(fromEnvOn.reminderMaxContinuations, 3);
  assert.equal(resolveAdapterConfig({ enableReminder: false }, envOn).enableReminder, false);

  const envOff = { LITEMEM_REMINDER_ENABLED: "off", LITEMEM_REMINDER_TIMEOUT_MS: "4000", LITEMEM_REMINDER_MAX_CONTINUATIONS: "3" };
  const config = resolveAdapterConfig({}, envOff);
  assert.equal(config.enableReminder, false);
  assert.equal(config.reminderTimeoutMs, 4000);
  assert.equal(config.reminderMaxContinuations, 3);
  const override = resolveAdapterConfig({ enableReminder: true, reminderMaxContinuations: 0 }, envOff);
  assert.equal(override.enableReminder, true);
  assert.equal(override.reminderMaxContinuations, 0);
});

it("registers submit_reply_review as an initial tool when enabled and hard-denies direct execution", async t => {
  const enabled = await setup(t, { enableReminder: true });
  const tool = enabled.registeredTools.find(item => item.name === REMINDER_DECISION_TOOL_NAME);
  assert.ok(tool);
  const preExec = enabled.hooks.get("tools/pre-execute")!;
  const decision = await preExec(
    { name: REMINDER_DECISION_TOOL_NAME, arguments: { decision: "pass", hint: null }, agent: enabled.agent },
    async () => ({ kind: "allow" }),
  );
  assert.equal(decision.kind, "deny");
  await assert.rejects(() => tool.execute({}, { agent: enabled.agent }), /Reminder/);
  for (const role of ["main", "fork_read_watcher", "fork_write_extractor"] as const) {
    assert.equal(evaluateToolAccess(role, REMINDER_DECISION_TOOL_NAME).allowed, false);
  }
  await enabled.run({ tools: [...UNIFIED_FIVE_TOOL_SCHEMAS, REMINDER_DECISION_TOOL_SCHEMA] });
  assert.match(messageText(enabled.reviews[0]!.messages.at(-1)!), /submit_reply_review/);

  const disabled = await setup(t, { enableReminder: false });
  assert.equal(disabled.registeredTools.some(item => item.name === REMINDER_DECISION_TOOL_NAME), false);
});

it("tracks live reviewing, continued, passed, fallback, and cancelled reminder activity out-of-band", async t => {
  const { run, llm, request, script, adapter, agent, logs } = await setup(t);
  const sessionId = agent.session.id;
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  script.review = async function* () {
    ready.resolve();
    await release.promise;
    yield* answer(revise);
  };
  const pendingRun = Array.fromAsync(llm.stream(request));
  await ready.promise;

  // 1. Live reviewing state is exposed in session activity
  const during = await adapter.getSessionActivity(sessionId, { includeRevisionsFallback: false });
  assert.equal(during.turns.length, 1);
  assert.equal(during.turns[0]?.reminders?.length, 1);
  assert.equal(during.turns[0]?.reminders?.[0]?.status, "reviewing");

  // 2. Settling as continued updates the same reminder entry in place with hint
  release.resolve();
  await pendingRun;
  const afterContinue = await adapter.getSessionActivity(sessionId, { includeRevisionsFallback: false });
  assert.equal(afterContinue.turns[0]?.reminders?.length, 1);
  assert.equal(afterContinue.turns[0]?.reminders?.[0]?.status, "continued");
  assert.equal(afterContinue.turns[0]?.reminders?.[0]?.hint, "Add the regression test.");

  // 3. Passed review appends a passed entry and logs Reminder token usage
  script.review = async function* () {
    yield { type: "text-delta", index: 0, text: pass };
    yield { type: "usage", usage: { inputTokens: 120, cacheReadTokens: 880, cacheWriteTokens: 0, outputTokens: 24 } };
    yield stop;
  };
  await run();
  const afterPass = await adapter.getSessionActivity(sessionId, { includeRevisionsFallback: false });
  assert.equal(afterPass.turns[0]?.reminders?.length, 2);
  assert.equal(afterPass.turns[0]?.reminders?.[1]?.status, "passed");
  assert.ok(logs.some(line =>
    line.includes("Reminder usage:") &&
    line.includes("outcome=pass") &&
    line.includes("prompt=1000") &&
    line.includes("cacheRead=880") &&
    line.includes("hit=88.0%") &&
    line.includes("out=24"),
  ));

  // 4. Cancelled review removes the unsettled reviewing entry so UI never sticks
  const cancelReady = Promise.withResolvers<void>();
  const cancelWait = Promise.withResolvers<void>();
  const abort = new AbortController();
  script.review = async function* () {
    cancelReady.resolve();
    await cancelWait.promise;
    yield* answer(pass);
  };
  const cancelledRun = run({ signal: abort.signal });
  await cancelReady.promise;
  const midCancel = await adapter.getSessionActivity(sessionId, { includeRevisionsFallback: false });
  assert.equal(midCancel.turns[0]?.reminders?.length, 3);
  assert.equal(midCancel.turns[0]?.reminders?.[2]?.status, "reviewing");
  abort.abort();
  cancelWait.resolve();
  await cancelledRun;
  const afterCancel = await adapter.getSessionActivity(sessionId, { includeRevisionsFallback: false });
  assert.equal(afterCancel.turns[0]?.reminders?.length, 2);
});

it("persists Reminder token usage entries to reminder-usage.jsonl when state path is configured", async t => {
  const dir = mkdtempSync(join(tmpdir(), "litemem-rem-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { run, script } = await setup(t, { consolidatorStatePath: join(dir, "consolidator-state.json") });
  script.review = async function* () {
    yield { type: "text-delta", index: 0, text: pass };
    yield { type: "usage", usage: { inputTokens: 150, cacheReadTokens: 2850, cacheWriteTokens: 0, outputTokens: 32 } };
    yield stop;
  };
  await run();
  await new Promise(resolve => setTimeout(resolve, 30));
  const raw = readFileSync(join(dir, "reminder-usage.jsonl"), "utf8").trim();
  const entry = JSON.parse(raw);
  assert.equal(entry.outcome, "pass");
  assert.equal(entry.promptTokens, 3000);
  assert.equal(entry.inputTokens, 150);
  assert.equal(entry.cacheReadTokens, 2850);
  assert.equal(entry.hitRate, 95);
  assert.equal(entry.outputTokens, 32);
  assert.equal(entry.turn, 1);

  // Exceeding 2 MiB rotates the previous log to reminder-usage.jsonl.1
  const logPath = join(dir, "reminder-usage.jsonl");
  writeFileSync(logPath, "x".repeat(2 * 1024 * 1024), "utf8");
  await run();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(readFileSync(`${logPath}.1`, "utf8").length, 2 * 1024 * 1024);
  const rotatedEntry = JSON.parse(readFileSync(logPath, "utf8").trim());
  assert.equal(rotatedEntry.outputTokens, 32);
});
