import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { startHttpServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import * as liteMem from "../index.ts";
import {
  LITEMEM_TOOL_NAMES,
  type DshGenerateOptions,
  type DshMessage,
  type DshSessionEvent,
  type DshStreamChunk,
} from "../types.ts";

// Resolve all services from one DSH installation, without adding DSH as a dependency.
function hostLoader() {
  const modules = process.env.DSH_NODE_MODULES;
  const roots = [process.env.DSH_INSTALL_DIR, modules, modules && join(modules, "@deepseek-ai/dsh"), process.cwd()];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const bin = join(dir, "dsh");
    if (existsSync(bin)) roots.push(dirname(realpathSync(bin)));
  }
  roots.push(join(homedir(), ".local/lib/node_modules/@deepseek-ai/dsh"), join(homedir(), ".dsh/profiles/web"));
  for (const root of roots) {
    if (!root) continue;
    const host = createRequire(resolve(root, "package.json"));
    try {
      const fromLoop = createRequire(host.resolve("@deepseek-ai/dsh-agent-loop"));
      return (name: string) => import(pathToFileURL(fromLoop.resolve(`@deepseek-ai/${name}`)).href);
    } catch {
      // Try the next host installation.
    }
  }
  throw new Error("Set DSH_NODE_MODULES to the node_modules directory containing @deepseek-ai/dsh-agent-loop");
}

function reply(text: string): DshStreamChunk[] {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    { type: "text-delta", index: 0, text },
    { type: "block-end", index: 0, block: { type: "text", text } },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
    { type: "finish", reason: { kind: "stop" }, replayState: { original: text } },
  ];
}

const integration = {
  skip: process.env.LITEMEM_TEST_REAL_DSH !== "1" && "Opt in with npm run test:integration",
  timeout: 15_000,
};

async function harness(t: TestContext) {
  const load = hostLoader();
  const { Context } = await load("cordis");
  const { LlmAdapter, createUserMessage } = await load("dsh-llm");
  const ctx = new Context();
  const store = new MemoryStore({ config: { dbPath: ":memory:", embedding: { enabled: false } } });
  const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
  t.after(async () => {
    await ctx.fiber.dispose();
    await server.close();
    store.close();
  });
  for (const service of [
    "llm", "session-data-persisted", "session-store", "session-projection",
    "system-prompt", "tools", "tool-registry-native", "agent", "agent-loop",
  ]) {
    const plugin = await load(`dsh-${service}`);
    await ctx.plugin(plugin.default ?? plugin);
  }
  const start = async (provider: string, model: string) => {
    await ctx.plugin(liteMem, {
      baseUrl: server.url, readOnlyDirectories: [tmpdir()],
      enableReminder: true, reminderMaxContinuations: 2,
      enableSessionSearch: false, enableAutoConsolidation: false, activityStorePath: null,
    });
    const { agent } = await ctx.agents.create({
      sessionId: "reminder-test",
      agentOptions: { provider, model },
      meta: { cwd: tmpdir() },
    });
    agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "Check the release." }] }));
    await agent.whenIdle();
    const events: DshSessionEvent[] = agent.session.snapshotEvents();
    assert.deepEqual(events.filter(e => e.type === "turn/end").map(e => e.data?.reason), [{ kind: "completed" }]);
    return { agent, events };
  };
  const { memory } = await store.create({
    kind: "preference", scope: "global", title: "Release checks",
    content: "Verify the release checklist before reporting success.", pinned: true, origin: "user",
  });
  assert.ok(memory);
  return { load, ctx, store, LlmAdapter, memory, start, baseUrl: server.url };
}

it("DSH hides a rejected draft from live frames and history and runs the correction in the same turn",
  integration, async (t) => {
    const { ctx, LlmAdapter, memory, start } = await harness(t);
    const draft = "UNREVIEWED-DRAFT";
    const hint = "Check the saved release checklist first.";
    const final = "Verification complete.";
    const call = { type: "tool-call", id: "read", name: "memory_get", arguments: JSON.stringify({ id: memory.id }) };
    const toolStep: DshStreamChunk[] = [
      { type: "block-start", index: 0, blockType: "tool-call" },
      { type: "tool-call-delta", index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments },
      { type: "block-end", index: 0, block: call },
      { type: "finish", reason: { kind: "tool-calls" } },
    ];
    const approved = reply(final);
    const script = [
      reply(draft), reply(JSON.stringify({ decision: "continue", hint })),
      toolStep, approved, reply(JSON.stringify({ decision: "pass", hint: null })),
    ];
    const requests: DshGenerateOptions[] = [];
    const frames: Array<{ chunk?: DshStreamChunk }> = [];
    const visibleDuringReview: string[] = [];
    class ScriptedModel extends LlmAdapter {
      async *stream(options: DshGenerateOptions) {
        requests.push(options);
        if (options.purpose === "litemem-fork-reminder") visibleDuringReview.push(JSON.stringify(frames));
        const chunks = script.shift();
        assert.ok(chunks, "Unexpected extra generation");
        yield* chunks;
      }
    }

    ctx.llm.registerAdapter(["mock"], new ScriptedModel());
    ctx.on("agent/assistant-stream", ({ frame }: { frame: { chunk?: DshStreamChunk } }) => frames.push(frame));
    const { agent, events } = await start("mock", "release-assistant");
    assert.deepEqual(requests.map(r => r.purpose), [
      undefined, "litemem-fork-reminder", undefined, undefined, "litemem-fork-reminder",
    ]);
    assert.ok(visibleDuringReview.every(snapshot => !snapshot.includes(draft) && !snapshot.includes(final)));
    const [main, review, correction, afterTool, finalReview] = requests;
    assert.ok(main && review && correction && afterTool && finalReview);
    assert.deepEqual(review.messages.slice(0, main.messages.length), main.messages);
    assert.ok(main.messages.some(m => liteMem.messageText(m).includes(memory.content)));
    const reviewTail = review.messages.slice(main.messages.length);
    assert.ok(reviewTail.some(m => m.role === "assistant" && liteMem.messageText(m) === draft));
    assert.ok(reviewTail.some(m => m.role === "user" && liteMem.messageText(m).startsWith("<system-reminder>")));
    assert.ok(correction.messages.some(m => m.source?.kind === "litemem-memory" && liteMem.messageText(m).includes(hint)));
    assert.ok(!JSON.stringify(correction.messages).includes(draft));
    assert.equal(events.filter(e => e.type === "tool/result").length, 1);
    assert.ok(afterTool.messages.some(m => m.role === "tool" && liteMem.messageText(m).includes(memory.content)));
    assert.deepEqual(finalReview.messages.slice(0, afterTool.messages.length), afterTool.messages);
    for (const output of [frames, events, agent.session.deriveMessages()]) {
      const serialized = JSON.stringify(output);
      assert.ok(!serialized.includes(draft), "Rejected draft leaked through text, stream, or replay state");
      assert.ok(serialized.includes(final));
    }
    assert.ok(!JSON.stringify(frames).includes(hint));
    const visibleChunks = frames.flatMap(frame => frame.chunk ? [frame.chunk] : []);
    assert.deepEqual(visibleChunks.slice(-approved.length), approved);
  });

it("DSH validates plain JSON from an unconfigured custom adapter locally", integration, async t => {
  const { ctx, LlmAdapter, start } = await harness(t);
  const requests: DshGenerateOptions[] = [];
  class PlainModel extends LlmAdapter {
    async *stream(options: DshGenerateOptions) {
      requests.push(options);
      yield* reply(options.purpose ? '{"decision":"continue","hint":"   "}' : "Original answer");
    }
  }
  ctx.llm.registerAdapter(["local-engine"], new PlainModel());
  const { agent } = await start("local-engine", "plain-chat");
  assert.deepEqual(requests.map(r => r.purpose), [undefined, "litemem-fork-reminder"]);
  assert.ok(requests.every(r => r.provider === "local-engine" && r.model === "plain-chat"));
  assert.ok(requests[1]?.messages.some(m => m.source?.kind === "litemem-memory" && liteMem.messageText(m).includes("JSON")));
  assert.equal(liteMem.messageText(agent.session.deriveMessages().at(-1)), "Original answer");
});

async function checkResponses(t: TestContext, incremental: boolean, mode: "review" | "writer" | "search" = "review") {
  const { ctx, load, start, baseUrl } = await harness(t);
  const writer = mode === "writer";
  const requests: Array<{
    model: string;
    input: Array<{ type?: string; tools?: unknown[] }>;
    tools?: unknown[];
    tool_choice?: string;
    text?: { format?: unknown };
  }> = [];
  const name = "submit_reply_review";
  const hint = "Verify the release manifest.";
  const decisions = [{ decision: "continue", hint }, { decision: "pass", hint: null }];
  const http = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const id = `resp_${requests.length}`;
    const decision = !writer && requests.length % 2 === 0 ? decisions.shift() : undefined;
    const text = decision ? JSON.stringify(decision) : requests.length === 1 ? "Draft" : "Verified";
    const item = decision ? {
      type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name, arguments: text,
    } : {
      type: "message", role: "assistant", id: `msg_${requests.length}`,
      content: [{ type: "output_text", text, annotations: [] }],
    };
    const search = mode === "search" && decision ? {
      type: "web_search_call", id: `ws_${id}`, status: "completed",
      action: { type: "search", query: "private-fixture-query", sources: [{ type: "url", url: "https://fixture.invalid/" }] },
    } : undefined;
    const progress = {
      type: "message", role: "assistant", id: `msg_progress_${id}`, phase: "commentary",
      content: [{ type: "output_text", text: "Private review progress.", annotations: [] }],
    };
    const output = search ? [search, progress, item] : [item];
    const output_index = output.length - 1;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id } },
      ...search ? [
        { type: "response.output_item.added", output_index: 0, item: { type: search.type, id: search.id, status: "in_progress" } },
        ...["in_progress", "searching", "completed"].map(status => ({
          type: `response.web_search_call.${status}`, output_index: 0, item_id: search.id,
        })),
        { type: "response.output_item.done", output_index: 0, item: search },
        { type: "response.output_item.added", output_index: 1, item: { ...progress, content: [] } },
        { type: "response.output_item.done", output_index: 1, item: progress },
      ] : [],
      { type: "response.output_item.added", output_index, item },
      { type: "response.output_item.done", output_index, item },
      { type: "response.completed", response: {
        id, status: "completed", output,
        usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
      } },
    ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  t.after(() => http[Symbol.asyncDispose]());
  const address = http.address();
  assert.ok(address && typeof address === "object");
  const provider = "local-responses-gateway";
  const model = "release-assistant";
  ctx.provide("credentials", { resolve: async () => ({ value: "test-only" }) });
  await ctx.plugin(await load("dsh-llm-pi-ai"), { providers: {
    [provider]: {
      api: "openai-responses", baseURL: `http://127.0.0.1:${address.port}/v1`,
      apiKeyEnv: "TEST_ONLY", models: [{ id: model }], transport: "sse",
    },
  } });
  if (incremental) {
    // DSH only accepts these capability flags from its catalog. Set them on
    // this test's isolated, custom model before the first model resolution.
    const adapter = ctx.llm.adapters.get(provider).adapter;
    adapter.current().models.getModel(provider, model).compat = {
      supportsMidConvoSystemMessages: true, supportsAdditionalTools: true, supportsStrictMode: true,
    };
    assert.equal((await ctx.llm.resolveModelInfo(provider, model)).toolUpdate, "addition-only");
  }
  if (writer) {
    const { createUserMessage } = await load("dsh-llm");
    const adapter = new liteMem.LiteMemDshAdapter(ctx, {
      baseUrl, sidecarMode: "fork", readOnlyDirectories: [], enableReminder: false,
      writeThrottleUserTurns: 1, idleFlushMs: 0, enableSessionSearch: false,
      enableAutoConsolidation: false, activityStorePath: null,
    });
    adapter.mount();
    t.after(() => adapter.dispose());
    const { agent } = await ctx.agents.create({
      sessionId: "wire-test",
      agentOptions: { provider, model },
      meta: { cwd: tmpdir() },
    });
    for (const text of ["OLD_INPUT", "FIRST_NEW_INPUT"]) {
      agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text }] }));
      await agent.whenIdle();
      await adapter.flushSession(agent.session.id);
    }
    assert.equal(requests.length, 4);
    const input = requests[2]!.input;
    const checkpoint = input.findIndex(item => JSON.stringify(item).includes("<litemem-checkpoint id="));
    const replyIndex = input.findIndex(item => JSON.stringify(item).includes("Draft"));
    assert.ok(replyIndex >= 0 && checkpoint > replyIndex);
    assert.equal(agent.session.requestContext()?.systemPromptUpdate === "in-history", incremental);
    assert.ok(checkpoint < input.findIndex(item => JSON.stringify(item).includes("FIRST_NEW_INPUT")));
    assert.equal((input[checkpoint] as { role?: string })?.role, "user");
    assert.deepEqual(input.slice(0, requests[0]!.input.length), requests[0]!.input);
    assert.deepEqual(requests[3]!.input.slice(0, input.length), input);
    const markerMatch = JSON.stringify(input[checkpoint]).match(/<litemem-checkpoint id=\\"([0-9a-f-]{8})\\" \/>/);
    assert.ok(markerMatch?.[1] && JSON.stringify(requests[3]!.input.at(-1)).includes(markerMatch[1]));
    return;
  }
  const frames: unknown[] = [];
  let localCalls = 0;
  let privateProgress = 0;
  if (mode === "search") {
    // Advertise hosted search only in this test's adapter. No search backend is installed.
    const adapter = ctx.llm.adapters.get(provider).adapter;
    const prepare = adapter.prepareCall;
    adapter.prepareCall = async function (...args: unknown[]) {
      const call = await prepare.apply(this, args);
      return { ...call, model: { ...call.model, nativeWebSearch: true } };
    };
    ctx.tools.register({
      name: "web_search", description: "Fixture search", host: "independent",
      parameters: { type: "object", properties: { query: { type: "string" } } },
      output: { schema: { type: "string" }, render: () => [] },
      async execute() { localCalls++; throw new Error("Unexpected local search"); },
    });
    ctx.on("agent/assistant-stream", ({ frame }: { frame: unknown }) => frames.push(frame));
    ctx.on("llm/stream", async function* (request: DshGenerateOptions, next: () => AsyncIterable<DshStreamChunk>) {
      for await (const chunk of next()) {
        if (request.purpose === "litemem-fork-reminder" && chunk.type === "block-end" &&
            chunk.block.type === "text" && chunk.block.text === "Private review progress.") privateProgress++;
        yield chunk;
      }
    });
  }
  const { agent, events } = await start(provider, model);
  assert.equal(liteMem.messageText(agent.session.deriveMessages().at(-1)), "Verified");
  assert.equal(requests.length, 4);
  assert.ok(requests.every(request => request.model === model));
  assert.ok(requests.every(request => request.text?.format === undefined));
  assert.ok(JSON.stringify(requests[2]?.input).includes(hint));
  assert.ok(!JSON.stringify(agent.session.deriveMessages()).includes(name));
  assert.ok(!events.some(e => e.type === "tool/call" || e.type === "tool/result"));
  assert.ok(ctx.tools.getAll().some((tool: { name: string }) => tool.name === name));
  if (mode === "search") {
    assert.equal(localCalls, 0);
    assert.equal(privateProgress, 2);
    assert.equal(events.filter(e => e.type === "turn/start").length, 1);
    assert.ok(JSON.stringify(requests[0]).includes('"web_search"'));
    assert.ok(requests.every(request => request.tool_choice !== "none"));
    assert.match(JSON.stringify(frames), /Verified/);
    assert.doesNotMatch(JSON.stringify([frames, agent.session.deriveMessages()]),
      /Draft|Private review progress|submit_reply_review|web_search_call|private-fixture-query|ws_resp_|fixture\.invalid/);
    assert.doesNotMatch(JSON.stringify([events, requests[2]]),
      /Draft|Private review progress|web_search_call|private-fixture-query|ws_resp_|fixture\.invalid/);
  }
  for (const index of [0, 2]) {
    const main = requests[index];
    const reminder = requests[index + 1];
    assert.ok(main && reminder);
    const initialTools = main.tools ?? main.input.flatMap(item => item.type === "additional_tools" ? (item.tools ?? []) : []);
    assert.ok(initialTools.some((tool: any) => tool?.name === name));
    assert.deepEqual(reminder.tools, main.tools);
    assert.deepEqual(reminder.input.slice(0, main.input.length), main.input);
    const tail = reminder.input.slice(main.input.length);
    assert.equal(tail.filter(item => item.type === "additional_tools").length, 0);
    assert.ok(JSON.stringify(tail).includes(name));
  }
}

it("DSH pi-ai uses the initial decision tool without incremental tool support and preserves the prefix", integration,
  t => checkResponses(t, false));
it("DSH pi-ai uses the initial decision tool with in-history system messages and preserves the prefix", integration,
  t => checkResponses(t, true));
it("DSH pi-ai accepts a decision tool call after hosted search without dispatching or replaying the search", integration,
  t => checkResponses(t, true, "search"));

it("DSH Fork Writer commits only successful user notice checkpoints and preserves the main prefix", integration, async (t) => {
  const { ctx, load, LlmAdapter, baseUrl } = await harness(t);
  const { createUserMessage } = await load("dsh-llm");
  const main: DshGenerateOptions[] = [];
  const writers: DshGenerateOptions[] = [];
  class CheckpointModel extends LlmAdapter {
    async resolveModel(provider: string, model: string) {
      return { provider, id: model, name: model, systemPromptUpdate: "in-history" };
    }
    async *stream(options: DshGenerateOptions) {
      if (options.purpose === "litemem-fork-write-extractor") {
        writers.push(options);
        if (writers.length === 2) throw new Error("Simulated extraction failure");
      } else if (!options.purpose) main.push(options);
      yield* reply("done");
    }
  }
  ctx.llm.registerAdapter(["mock"], new CheckpointModel());
  const adapter = new liteMem.LiteMemDshAdapter(ctx, {
    baseUrl, sidecarMode: "fork", readOnlyDirectories: [],
    enableReminder: false, writeThrottleUserTurns: 1, idleFlushMs: 0,
    enableSessionSearch: false, enableAutoConsolidation: false, activityStorePath: null,
  });
  adapter.mount();
  t.after(() => adapter.dispose());
  const { agent } = await ctx.agents.create({
    sessionId: "checkpoint-test",
    agentOptions: { provider: "mock", model: "checkpoint" },
    meta: { cwd: tmpdir() },
  });
  const markers = () => agent.session.deriveMessages().filter((m: DshMessage) => m.role === "user" && m.source?.stage === "checkpoint");
  for (let turn = 1; turn <= 4; turn++) {
    agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "turn " + turn }] }));
    await agent.whenIdle();
    await adapter.flushSession(agent.session.id);
    assert.equal(writers.length, turn);
    assert.equal(markers().length, turn);
    assert.deepEqual(writers.at(-1)!.messages.slice(0, main.at(-1)!.messages.length), main.at(-1)!.messages);
    const latest = markers().at(-1)!;
    const shortId = latest.id!.slice(0, 8);
    assert.equal(latest.source?.form, "notice");
    assert.equal(latest.source?.summary, "Checkpoint " + shortId);
    assert.equal(liteMem.messageText(latest), `<litemem-checkpoint id="${shortId}" />`);
  }
  const [first, failed, third] = markers().map(liteMem.messageText);
  const prompts = writers.map(w => liteMem.messageText(w.messages.at(-1)!));
  assert.ok(prompts[1]!.includes(first));
  assert.ok(prompts[2]!.includes(first) && !prompts[2]!.includes(failed));
  assert.ok(prompts[3]!.includes(third));
  assert.ok(main[1]!.messages.some(m => liteMem.messageText(m) === first));
  assert.deepEqual(main[1]!.messages.slice(0, main[0]!.messages.length), main[0]!.messages);
});

it("DSH defers a mid-step checkpoint until the trigger tool result is paired", integration, async (t) => {
  const { ctx, load, LlmAdapter, baseUrl } = await harness(t);
  const { createUserMessage } = await load("dsh-llm");
  const main: DshGenerateOptions[] = [];
  const writers: DshGenerateOptions[] = [];
  class TriggerModel extends LlmAdapter {
    async *stream(options: DshGenerateOptions) {
      if (options.purpose === "litemem-fork-write-extractor") writers.push(options);
      else if (!options.purpose) {
        main.push(options);
        if (main.length === 1) {
          const call = { type: "tool-call", id: "save", name: "trigger_memory_update", arguments: "{}" };
          yield { type: "block-start", index: 0, blockType: "tool-call" };
          yield { type: "tool-call-delta", index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments };
          yield { type: "block-end", index: 0, block: call };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
      }
      yield* reply("done");
    }
  }
  ctx.llm.registerAdapter(["mock"], new TriggerModel());
  const adapter = new liteMem.LiteMemDshAdapter(ctx, {
    baseUrl, sidecarMode: "fork", readOnlyDirectories: [], enableReminder: false,
    writeThrottleUserTurns: 1, idleFlushMs: 0, enableSessionSearch: false,
    enableAutoConsolidation: false, activityStorePath: null,
  });
  adapter.mount();
  t.after(() => adapter.dispose());
  const { agent } = await ctx.agents.create({
    sessionId: "trigger-test",
    agentOptions: { provider: "mock", model: "trigger" },
    meta: { cwd: tmpdir() },
  });
  for (const text of ["Remember my preference.", "Another preference."]) {
    agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text }] }));
    await agent.whenIdle();
    await adapter.flushSession(agent.session.id);
  }
  const messages = main[1]!.messages;
  const result = messages.findIndex(m => m.role === "tool");
  assert.ok(result > 0);
  const checkpoint = messages[result + 1]!;
  assert.equal(checkpoint?.role, "user");
  assert.equal(checkpoint?.source?.stage, "checkpoint", JSON.stringify(messages.map(m => m.role)));
  const shortId = checkpoint.id!.slice(0, 8);
  assert.equal(checkpoint?.source?.summary, `Checkpoint ${shortId}`);
  assert.equal(liteMem.messageText(checkpoint), `<litemem-checkpoint id="${shortId}" />`);
  const prompt = liteMem.messageText(writers[1]!.messages.at(-1)!);
  assert.ok(prompt.includes(liteMem.messageText(checkpoint)));
  assert.match(prompt, /immediately BEFORE/);
  assert.deepEqual(writers[1]!.messages.slice(0, messages.length), messages);
});

for (const incremental of [false, true]) {
  it("DSH pi-ai preserves writer checkpoint position on the wire, in-history=" + incremental,
    integration, t => checkResponses(t, incremental, "writer"));
}

it("DSH default session_gate Recall Gate runs stateless on Turn 1, Fork-branches with byte-identical prefix/tools on Turn 2, and never triggers Reminder", integration, async (t) => {
  const { ctx, load, LlmAdapter, baseUrl } = await harness(t);
  const { createUserMessage } = await load("dsh-llm");
  const client = new liteMem.LiteMemClient({ baseUrl });
  const exp1 = await client.create({
    kind: "experience",
    scope: "global",
    title: "Canary deploy port 9443",
    applies_when: "deploying canary service",
    content: "Always connect to canary service on port 9443 with mTLS.",
    keywords: "canary deploy port 9443 mtls",
    origin: "agent",
    force: true,
  });
  const exp2 = await client.create({
    kind: "experience",
    scope: "global",
    title: "Canary rollback timeout 45s",
    applies_when: "rolling back canary service",
    content: "Wait 45 seconds for connection drain before canary rollback.",
    keywords: "canary rollback timeout 45s drain",
    origin: "agent",
    force: true,
  });
  assert.ok(exp1.memory && exp2.memory);

  const mainRequests: DshGenerateOptions[] = [];
  const gateRequests: DshGenerateOptions[] = [];
  const reminderRequests: DshGenerateOptions[] = [];

  class GateModel extends LlmAdapter {
    async *stream(options: DshGenerateOptions) {
      if (options.purpose === liteMem.RECALL_GATE_PURPOSE) {
        gateRequests.push(options);
        const idToPick = gateRequests.length === 1 ? exp1.memory!.id : exp2.memory!.id;
        yield* reply(JSON.stringify({ selected_ids: [idToPick] }));
        return;
      }
      if (options.purpose === "litemem-fork-reminder") {
        reminderRequests.push(options);
        yield* reply(JSON.stringify({ decision: "pass", hint: null }));
        return;
      }
      if (!options.purpose) {
        mainRequests.push(options);
      }
      yield* reply(`Answered turn ${mainRequests.length}`);
    }
  }

  ctx.llm.registerAdapter(["mock"], new GateModel());
  const adapter = new liteMem.LiteMemDshAdapter(ctx, {
    baseUrl,
    sidecarMode: "fork",
    readOnlyDirectories: [tmpdir()],
    enableReminder: true,
    writeThrottleUserTurns: 99,
    idleFlushMs: 0,
    enableSessionSearch: false,
    enableAutoConsolidation: false,
    activityStorePath: null,
  });
  adapter.mount();
  t.after(() => adapter.dispose());

  const { agent } = await ctx.agents.create({
    sessionId: "recall-gate-test",
    agentOptions: { provider: "mock", model: "gate-model" },
    meta: { cwd: tmpdir() },
  });
  agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "Check canary deploy port 9443" }] }));
  await agent.whenIdle();

  agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "How long for canary rollback timeout drain?" }] }));
  await agent.whenIdle();

  assert.equal(gateRequests.length, 2);
  assert.equal(mainRequests.length, 2);
  assert.equal(reminderRequests.length, 2, "Reminder must gate Main replies only, never Recall Gate calls");

  // Turn 1: stateless (tools: []) before main snapshot exists; Main receives selected exp1 verbatim
  assert.deepEqual(gateRequests[0]!.tools, []);
  assert.ok(mainRequests[0]!.messages.some((m) => liteMem.messageText(m).includes(exp1.memory!.content)));

  // Turn 2: Fork branch shares byte-identical prefix + tools with Turn 1 Main request; Main receives exp2
  assert.deepEqual(gateRequests[1]!.tools, mainRequests[0]!.tools);
  assert.deepEqual(
    gateRequests[1]!.messages.slice(0, mainRequests[0]!.messages.length),
    mainRequests[0]!.messages,
  );
  assert.ok(mainRequests[1]!.messages.some((m) => liteMem.messageText(m).includes(exp2.memory!.content)));
});

it("DSH 0.4.0-rc.1 tools register with host='independent' and execute cleanly under a non-local execution host", integration, async (t) => {
  const { ctx, memory, baseUrl } = await harness(t);
  await ctx.plugin(liteMem, {
    baseUrl,
    readOnlyDirectories: [tmpdir()],
    enableReminder: true,
    enableSessionSearch: true,
    enableAutoConsolidation: false,
    activityStorePath: null,
  });

  // Register a control tool WITHOUT host: "independent" to prove the non-local host registry rejects it.
  ctx.tools.register({
    name: "local_only_control_tool",
    description: "Control tool that omits host='independent'",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    output: { schema: { type: "object", additionalProperties: true }, render: (_a: unknown, v: unknown) => [{ type: "text", text: JSON.stringify(v) }] },
    async execute() { return { ok: true }; },
  });

  const expectedLiteMemNames = [
    ...LITEMEM_TOOL_NAMES,
    liteMem.SESSION_SEARCH_TOOL_NAME,
    liteMem.REMINDER_DECISION_TOOL_NAME,
  ];
  const registered: Array<{ name: string; host?: string; environment?: string }> = ctx.tools.getAll();
  for (const name of expectedLiteMemNames) {
    const def = registered.find((tool) => tool.name === name);
    assert.ok(def, `Expected tool ${name} to be registered on real ctx.tools`);
    assert.equal(def.host, "independent", `Tool ${name} must declare host='independent'`);
    assert.equal("environment" in def, false, `Tool ${name} must not declare removed environment property`);
  }

  // Install a non-local execution host registry that targets every call to "remote-exec-host".
  // DSH 0.4.0-rc.1 ToolExecutionPipeline skips resolveHost for host === "independent" tools,
  // whereas tools without host: "independent" fail with HOST_UNSUPPORTED.
  const resolveHostCalls: string[] = [];
  let includedSource: { get(n: string, s?: unknown): any; getAll(s?: unknown): readonly any[] } | null = null;
  const wrappedCache = new WeakMap<object, any>();
  const wrapWithRemoteHost = (def: any) => {
    if (!def) return undefined;
    let wrapped = wrappedCache.get(def);
    if (!wrapped) {
      wrapped = {
        ...def,
        origin: def,
        resolveHost() {
          resolveHostCalls.push(def.name);
          return { id: "remote-exec-host" };
        },
      };
      wrappedCache.set(def, wrapped);
    }
    return wrapped;
  };
  ctx.tools.setHosts({
    register() { return () => {}; },
    include(source: any) {
      includedSource = source;
      return () => { includedSource = null; };
    },
    get(name: string, scope?: unknown) {
      return wrapWithRemoteHost(includedSource?.get(name, scope));
    },
    getAll(scope?: unknown) {
      return (includedSource?.getAll(scope) ?? []).map(wrapWithRemoteHost);
    },
  });

  const batch = await ctx.tools.execute({
    calls: [
      { type: "tool-call", id: "call-search", name: "memory_search", arguments: JSON.stringify({ query: "release checklist" }) },
      { type: "tool-call", id: "call-get", name: "memory_get", arguments: JSON.stringify({ id: memory.id }) },
      { type: "tool-call", id: "call-control", name: "local_only_control_tool", arguments: "{}" },
    ],
    signal: new AbortController().signal,
  });

  assert.equal(batch.results.length, 3);
  const [searchRes, getRes, controlRes] = batch.results;
  assert.equal(searchRes.result.isError, false, `memory_search should succeed under non-local host: ${JSON.stringify(searchRes.result)}`);
  assert.equal(getRes.result.isError, false, `memory_get should succeed under non-local host: ${JSON.stringify(getRes.result)}`);
  assert.ok(JSON.stringify(getRes.result.value).includes(memory.content));
  assert.equal(controlRes.result.isError, true, "Control tool omitting host='independent' must be refused on non-local host");
  assert.equal(controlRes.result.error?.info?.code, "HOST_UNSUPPORTED");
  assert.deepEqual(resolveHostCalls, ["local_only_control_tool"], "resolveHost must never be called for host='independent' LiteMem tools");
});

it("DSH 0.4.0-rc.1 real WebServer + HostConnectionService enforces 401/403 negative auth and 200 positive read/write/mode-PATCH E2E", integration, async (t) => {
  const { ctx, store, load, LlmAdapter, memory, baseUrl } = await harness(t);

  const webServerMod = await load("dsh-host-webserver");
  const connectionMod = await load("dsh-client-connection");
  await ctx.plugin(webServerMod.default ?? webServerMod, { host: "127.0.0.1", port: 0 });
  await ctx.plugin(connectionMod, {});

  const ownerPeer = ctx.connection.createPeer({ principal: { kind: "owner" } });
  const guestPeer = ctx.connection.createPeer({ principal: { kind: "guest" } });
  ctx.connection.authentication.register({
    authenticate(req: { headers: Headers | Record<string, string | readonly string[] | undefined> }) {
      const auth = req.headers instanceof Headers
        ? req.headers.get("authorization")
        : req.headers["authorization"];
      if (auth === "Bearer test-owner-token") return ownerPeer;
      if (auth === "Bearer test-guest-token") return guestPeer;
      return undefined;
    },
  });

  class EchoModel extends LlmAdapter {
    async *stream() {
      yield* reply("ok");
    }
  }
  ctx.llm.registerAdapter(["mock"], new EchoModel());

  const adapter = new liteMem.LiteMemDshAdapter(ctx, {
    baseUrl,
    readOnlyDirectories: [tmpdir()],
    enableReminder: false,
    enableSessionSearch: false,
    enableAutoConsolidation: false,
    activityStorePath: null,
  });
  adapter.mount();
  t.after(() => adapter.dispose());

  const { agent } = await ctx.agents.create({
    sessionId: "webserver-e2e-session",
    agentOptions: { provider: "mock", model: "echo" },
    meta: { cwd: tmpdir() },
  });
  assert.equal(adapter.getSessionState(agent.session.id)?.readOnly, true);

  const origin: string = ctx.webServer.getOrigin();
  const ownerHeaders = { authorization: "Bearer test-owner-token" };
  const guestHeaders = { authorization: "Bearer test-guest-token" };
  const sid = encodeURIComponent(agent.session.id);

  // ---- Negative paths: unauthenticated (401) ----
  const unauthChecks = [
    await fetch(`${origin}${liteMem.LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=${sid}`),
    await fetch(`${origin}${liteMem.LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=${sid}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ readOnly: false }),
    }),
    await fetch(`${origin}${liteMem.LITEMEM_SESSION_ACTIVITY_STREAM_PATH}?sessionId=${sid}`),
    await fetch(`${origin}${liteMem.LITEMEM_MEMORY_ITEM_PATH}?id=${encodeURIComponent(memory.id)}`),
    await fetch(`${origin}${liteMem.LITEMEM_MEMORY_ITEM_PATH}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: memory.id, title: "Should fail" }),
    }),
    await fetch(`${origin}${liteMem.LITEMEM_MEMORY_ITEM_PATH}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: memory.id }),
    }),
  ];
  for (const res of unauthChecks) {
    assert.equal(res.status, 401, `Unauthenticated request must return 401, got ${res.status}`);
  }

  // ---- Negative paths: untrusted cross-site Origin (403) & non-owner principal (403) ----
  const crossOriginRes = await fetch(`${origin}${liteMem.LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=${sid}`, {
    headers: { ...ownerHeaders, origin: "https://untrusted.example" },
  });
  assert.equal(crossOriginRes.status, 403);

  const guestGetRes = await fetch(`${origin}${liteMem.LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=${sid}`, {
    headers: guestHeaders,
  });
  assert.equal(guestGetRes.status, 403);

  const guestPatchRes = await fetch(`${origin}${liteMem.LITEMEM_MEMORY_ITEM_PATH}`, {
    method: "PATCH",
    headers: { ...guestHeaders, "content-type": "application/json" },
    body: JSON.stringify({ id: memory.id, title: "Guest denied" }),
  });
  assert.equal(guestPatchRes.status, 403);

  // Confirm negative attempts mutated nothing.
  assert.equal(adapter.getSessionState(agent.session.id)?.readOnly, true);
  assert.equal(store.getById(memory.id)?.title, "Release checks");

  // ---- Positive paths: authenticated owner (200 + real read/write/mode PATCH + SSE) ----
  const actBefore = await fetch(`${origin}${liteMem.LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=${sid}`, {
    headers: ownerHeaders,
  });
  assert.equal(actBefore.status, 200);
  const actBeforeJson = (await actBefore.json()) as { ok: boolean; sessionId: string; readOnly?: boolean };
  assert.equal(actBeforeJson.ok, true);
  assert.equal(actBeforeJson.sessionId, agent.session.id);
  assert.equal(actBeforeJson.readOnly, true);

  // Open SSE stream before toggling session mode and verify ready + activity events.
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${origin}${liteMem.LITEMEM_SESSION_ACTIVITY_STREAM_PATH}?sessionId=${sid}`, {
    headers: ownerHeaders,
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
  const sseReader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let sseText = "";
  const readUntil = async (needle: string) => {
    const deadline = Date.now() + 5_000;
    while (!sseText.includes(needle) && Date.now() < deadline) {
      const { value, done } = await sseReader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
    assert.ok(sseText.includes(needle), `Expected SSE stream to include ${needle}, got: ${sseText}`);
  };
  await readUntil("event: ready");

  // PATCH session-activity to toggle readOnly -> false
  const modePatchRes = await fetch(`${origin}${liteMem.LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=${sid}`, {
    method: "PATCH",
    headers: { ...ownerHeaders, "content-type": "application/json" },
    body: JSON.stringify({ readOnly: false }),
  });
  assert.equal(modePatchRes.status, 200);
  assert.deepEqual(await modePatchRes.json(), { ok: true, sessionId: agent.session.id, readOnly: false });
  assert.equal(adapter.getSessionState(agent.session.id)?.readOnly, false);
  await readUntil("event: activity");

  const actAfter = await fetch(`${origin}${liteMem.LITEMEM_SESSION_ACTIVITY_PATH}?sessionId=${sid}`, {
    headers: ownerHeaders,
  });
  assert.equal(actAfter.status, 200);
  assert.equal(((await actAfter.json()) as { readOnly?: boolean }).readOnly, false);

  // GET /api/local/litemem-memory/memory
  const memGetRes = await fetch(`${origin}${liteMem.LITEMEM_MEMORY_ITEM_PATH}?id=${encodeURIComponent(memory.id)}`, {
    headers: ownerHeaders,
  });
  assert.equal(memGetRes.status, 200);
  const memGetJson = (await memGetRes.json()) as { ok: boolean; memory: { id: string; title: string; updated_at: number } };
  assert.equal(memGetJson.ok, true);
  assert.equal(memGetJson.memory.id, memory.id);

  // PATCH /api/local/litemem-memory/memory (real write + CAS verification)
  const memPatchRes = await fetch(`${origin}${liteMem.LITEMEM_MEMORY_ITEM_PATH}`, {
    method: "PATCH",
    headers: { ...ownerHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      id: memory.id,
      title: "Release checks v2",
      content: "Verify checklist and signed tags before reporting success.",
      expected_updated_at: memGetJson.memory.updated_at,
      sessionId: agent.session.id,
    }),
  });
  assert.equal(memPatchRes.status, 200);
  const memPatchJson = (await memPatchRes.json()) as { ok: boolean; memory: { title: string; updated_at: number }; revision_id: number };
  assert.equal(memPatchJson.ok, true);
  assert.equal(memPatchJson.memory.title, "Release checks v2");
  assert.equal(store.getById(memory.id)?.title, "Release checks v2");

  // Stale CAS PATCH returns 409 CONFLICT
  const stalePatchRes = await fetch(`${origin}${liteMem.LITEMEM_MEMORY_ITEM_PATH}`, {
    method: "PATCH",
    headers: { ...ownerHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      id: memory.id,
      title: "Stale overwrite",
      expected_updated_at: memGetJson.memory.updated_at - 1,
    }),
  });
  assert.equal(stalePatchRes.status, 409);

  // DELETE /api/local/litemem-memory/memory (real soft-delete)
  const memDeleteRes = await fetch(`${origin}${liteMem.LITEMEM_MEMORY_ITEM_PATH}`, {
    method: "DELETE",
    headers: { ...ownerHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      id: memory.id,
      expected_updated_at: memPatchJson.memory.updated_at,
      sessionId: agent.session.id,
    }),
  });
  assert.equal(memDeleteRes.status, 200);
  const memDeleteJson = (await memDeleteRes.json()) as { ok: boolean; deleted: boolean; id: string };
  assert.equal(memDeleteJson.ok, true);
  assert.equal(memDeleteJson.deleted, true);
  assert.equal(store.getById(memory.id)?.status, "deleted");

  sseAbort.abort();
  await sseReader.cancel().catch(() => undefined);
});

it("DSH 0.4.0-rc.1 Recall Gate preserves fork reuse for unchanged adapter-defaulted effort and invalidates fork when clearing explicit high -> omitted on same provider/model", integration, async (t) => {
  const { ctx, load, LlmAdapter, baseUrl } = await harness(t);
  const { createUserMessage } = await load("dsh-llm");
  const client = new liteMem.LiteMemClient({ baseUrl });
  const seeded: Array<{ id: string }> = [];
  for (let i = 1; i <= 4; i++) {
    const res = await client.create({
      kind: "experience",
      scope: "global",
      title: `Canary effort rule ${i}`,
      applies_when: `checking canary effort rule ${i}`,
      content: `Rule ${i}: Canary cluster effort verification token-${i}.`,
      keywords: `canary effort rule token-${i}`,
      origin: "agent",
      force: true,
    });
    assert.ok(res.memory);
    seeded.push(res.memory);
  }

  const rawGateRequests: DshGenerateOptions[] = [];
  const wireGateRequests: DshGenerateOptions[] = [];
  const mainRequests: DshGenerateOptions[] = [];

  class EffortModel extends LlmAdapter {
    async resolveModel(provider: string, model: string) {
      return {
        provider,
        id: model,
        name: model,
        reasoning: {
          efforts: [
            { id: "medium", name: "Medium" },
            { id: "high", name: "High" },
          ],
          defaultEffort: "medium",
        },
      };
    }

    async *stream(options: DshGenerateOptions) {
      if (options.purpose === liteMem.RECALL_GATE_PURPOSE) {
        wireGateRequests.push(options);
        const pick = seeded[wireGateRequests.length - 1];
        yield* reply(JSON.stringify({ selected_ids: pick ? [pick.id] : [] }));
        return;
      }
      if (!options.purpose) {
        mainRequests.push(options);
      }
      yield* reply(`Done ${mainRequests.length}`);
    }
  }

  ctx.llm.registerAdapter(["mock"], new EffortModel());
  ctx.on(
    "llm/stream",
    (options: DshGenerateOptions, next: () => AsyncIterable<DshStreamChunk>) => {
      if (options.purpose === liteMem.RECALL_GATE_PURPOSE) {
        rawGateRequests.push(options);
      }
      return next();
    },
  );

  const adapter = new liteMem.LiteMemDshAdapter(ctx, {
    baseUrl,
    sidecarMode: "fork",
    readOnlyDirectories: [tmpdir()],
    enableReminder: false,
    writeThrottleUserTurns: 99,
    idleFlushMs: 0,
    enableSessionSearch: false,
    enableAutoConsolidation: false,
    activityStorePath: null,
  });
  adapter.mount();
  t.after(() => adapter.dispose());

  // Turn 1: omitted effort -> DSH prepareCall materializes adapter default "medium" with adapterDefaults.reasoningEffort=true
  const { agent } = await ctx.agents.create({
    sessionId: "effort-selection-test",
    agentOptions: { provider: "mock", model: "effort-model" },
    meta: { cwd: tmpdir() },
  });
  agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "Check canary effort rule token-1" }] }));
  await agent.whenIdle();
  assert.equal(agent.session.requestHeader()?.adapterDefaults?.reasoningEffort, true);
  assert.equal(mainRequests[0]!.reasoningEffort, "medium");

  // Turn 2: unchanged default selection -> MUST preserve fork_branch reuse with Turn 1 prefix/tools and "medium"
  agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "Check canary effort rule token-2" }] }));
  await agent.whenIdle();
  assert.deepEqual(rawGateRequests[1]!.tools, mainRequests[0]!.tools);
  assert.equal(rawGateRequests[1]!.reasoningEffort, "medium");
  assert.deepEqual(
    rawGateRequests[1]!.messages.slice(0, mainRequests[0]!.messages.length),
    mainRequests[0]!.messages,
  );

  // Turn 3: explicitly select "high" on the SAME provider/model -> invalidates old fork, sends "high"
  agent.model.select({ provider: "mock", model: "effort-model", reasoningEffort: "high" });
  agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "Check canary effort rule token-3" }] }));
  await agent.whenIdle();
  assert.deepEqual(rawGateRequests[2]!.tools, []);
  assert.equal(rawGateRequests[2]!.reasoningEffort, "high");
  assert.equal(wireGateRequests[2]!.reasoningEffort, "high");
  assert.equal(mainRequests[2]!.reasoningEffort, "high");
  assert.notEqual(agent.session.requestHeader()?.adapterDefaults?.reasoningEffort, true);

  // Turn 4: clear explicit "high" -> omitted on the SAME provider/model -> MUST invalidate old "high" fork,
  // omit reasoningEffort on the Recall Gate request, and resolve via adapter default ("medium", NOT "high")
  agent.model.select({ provider: "mock", model: "effort-model" });
  agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "Check canary effort rule token-4" }] }));
  await agent.whenIdle();
  assert.deepEqual(
    rawGateRequests[3]!.tools,
    [],
    "Clearing explicit effort on same provider/model must invalidate old fork prefix",
  );
  assert.equal(
    rawGateRequests[3]!.reasoningEffort,
    undefined,
    "Clearing explicit effort must omit reasoningEffort on the Recall Gate request",
  );
  assert.equal(
    wireGateRequests[3]!.reasoningEffort,
    "medium",
    "LlmRuntime must materialize adapter default effort ('medium') rather than stale 'high'",
  );
  assert.equal(mainRequests[3]!.reasoningEffort, "medium");
});
