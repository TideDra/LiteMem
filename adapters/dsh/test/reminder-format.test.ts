import assert from "node:assert/strict";
import { it } from "node:test";
import { consumeReminder, REMINDER_PURPOSE } from "../reminder-format.ts";
import type { DshGenerateOptions, DshStreamChunk } from "../types.ts";

const provider = "custom-gateway";
const request: DshGenerateOptions & { signal: AbortSignal } = {
  provider, model: "inventory", purpose: REMINDER_PURPOSE, messages: [], signal: new AbortController().signal,
};
const decision = '{"decision":"continue","hint":"Verify the inventory."}';
const call = (name = "litemem_decision", index = 0): DshStreamChunk => ({
  type: "block-end", index, block: { type: "tool-call", name, id: "c" + index, arguments: decision },
});
const text: DshStreamChunk = { type: "text-delta", index: 1, text: decision };
const finish = (kind: string): DshStreamChunk => ({ type: "finish", reason: { kind } });

type Message = { role: string; content: unknown; toolsAdded?: { name: string }[] };
const context = Object.freeze({
  tools: Object.freeze([{ name: "check" }]),
  messages: Object.freeze([
    { role: "user", content: "Check the inventory" },
    { role: "assistant", content: "Ready" },
    { role: "system", content: "Review this draft" },
    { role: "user", content: "Reply with JSON" },
  ]),
});

// The lazy delegate and its model collection are shared across requests.
function fixture() {
  const sent: { messages: readonly Message[]; tools: unknown; choice?: string }[] = [];
  const script = {
    toolUpdate: "addition-only" as string | undefined,
    nativeWebSearch: false,
    chunks: [call(), finish("tool-calls")],
    toolChoice: undefined as string | undefined,
    context: context as { messages: readonly Message[]; tools: readonly { name: string }[] },
    wait: Promise.resolve(),
  };
  const models = Object.freeze({
    async *streamSimple(_model: unknown, input: typeof script.context, options: { toolChoice?: string }) {
      await script.wait;
      sent.push({ ...input, choice: options.toolChoice });
      yield* script.chunks;
    },
  });
  const delegate = Object.freeze({
    streamWithSnapshot(_request: DshGenerateOptions, snapshot: { models: typeof models }) {
      return snapshot.models.streamSimple({}, script.context, { toolChoice: script.toolChoice });
    },
    async prepareCall() {
      const snapshot = { models };
      return {
        model: { toolUpdate: script.toolUpdate },
        stream: (options: DshGenerateOptions) => this.streamWithSnapshot(options, snapshot),
      };
    },
  });
  const adapter = Object.freeze({ delegateFor: (_snapshot: unknown, _detail: unknown) => delegate });
  const llm = {
    adapters: new Map([[provider, { adapter }], ["alias", { adapter }]]),
    async *stream(options: DshGenerateOptions) {
      const instance = this.adapters.get(options.provider)!.adapter.delegateFor({}, { nativeWebSearch: script.nativeWebSearch });
      yield* (await instance.prepareCall()).stream(options);
    },
  };
  const run = (overrides: Partial<typeof request> = {}) => consumeReminder(llm, { ...request, ...overrides });
  return { sent, script, run, llm, adapter };
}

it("uses the prepared capability across aliases and only adds a private pi tool to the review suffix", async () => {
  const { sent, run, script } = fixture();
  for (const toolUpdate of ["in-history", "addition-only"]) {
    script.toolUpdate = toolUpdate;
    assert.equal(await run({ provider: "alias", model: "any-name" }), decision);
    const review = sent.at(-1)!;
    assert.equal(review.tools, context.tools);
    assert.deepEqual(review.messages.slice(0, -2), context.messages.slice(0, -2));
    assert.equal(review.messages.at(-2)?.content, context.messages.at(-2)?.content);
    const tools = review.messages.at(-2)?.toolsAdded;
    assert.equal(tools?.length, 1);
    assert.partialDeepStrictEqual(tools?.[0], {
      name: "litemem_decision",
      constrainedSampling: { type: "json_schema", strict: "prefer" },
      parameters: {
        type: "object", required: ["decision", "hint"], additionalProperties: false,
        properties: { decision: { enum: ["pass", "continue"] }, hint: { type: ["string", "null"] } },
      },
    });
    assert.match(String(review.messages.at(-1)?.content), /litemem_decision/);
  }
});

it("does not expose decision tools to concurrent requests using the same adapter", async () => {
  const { llm, sent, run, script, adapter } = fixture();
  const release = Promise.withResolvers<void>();
  script.wait = release.promise;
  const review = run();
  const parallel = [undefined, "litemem-fork-read-watcher", "litemem-fork-write-extractor"].map(purpose =>
    Array.fromAsync(llm.stream({ ...request, purpose })));
  assert.equal(llm.adapters.get(provider)?.adapter, adapter);
  release.resolve();
  await Promise.all([review, ...parallel]);
  assert.equal(sent.filter(x => x.messages === context.messages).length, 3);
  assert.equal(sent.filter(x => x.messages.at(-2)?.toolsAdded).length, 1);
  assert.equal(llm.adapters.get(provider)?.adapter, adapter);
});

it("uses one plain JSON request when capability is missing, changes, or tools are disabled", async () => {
  const { sent, run, script } = fixture();
  script.chunks = [text, finish("stop")];
  for (const toolUpdate of [undefined, "unknown"]) {
    script.toolUpdate = toolUpdate;
    assert.equal(await run(), decision);
  }
  script.toolUpdate = "in-history";
  script.toolChoice = "none";
  assert.equal(await run(), decision);
  script.toolChoice = undefined;
  script.nativeWebSearch = true;
  assert.equal(await run({ tools: [{ name: "web_search", description: "Search", parameters: {} }] }), decision);
  assert.deepEqual(sent.map(x => x.choice), [undefined, undefined, "none", "none"]);
  assert.ok(sent.every(x => x.tools === context.tools && x.messages === context.messages));
  script.chunks = [call(), finish("tool-calls")];
  script.nativeWebSearch = false;
  assert.equal(await run({ tools: [{ name: "web_search", description: "Local", parameters: {} }] }), decision);
  assert.ok(sent.at(-1)?.messages.at(-2)?.toolsAdded);
});

it("only consumes a single complete decision from a tool declared by this exact review", async () => {
  const { run, script } = fixture();
  for (const chunks of [
    [call("memory_create"), finish("tool-calls")],
    [call(), call("litemem_decision", 1), finish("tool-calls")],
    [call(), text, finish("tool-calls")],
    [call(), finish("error")],
    [call(), finish("max-tokens")],
    [call(), finish("stop")],
    [call()],
  ]) {
    script.chunks = chunks;
    assert.equal(await run(), null);
  }
  script.chunks = [call(), finish("tool-calls")];
  script.context = { ...context, tools: [{ name: "litemem_decision" }] };
  assert.equal(await run(), null);
  script.context = { ...context, tools: [] };
  assert.equal(await run(), null);
  script.context = context;
  script.toolUpdate = undefined;
  assert.equal(await run(), null);
});
