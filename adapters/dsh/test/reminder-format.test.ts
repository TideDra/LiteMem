import assert from "node:assert/strict";
import { it } from "node:test";
import { REMINDER_DECISION_TOOL_SCHEMA } from "../tools.ts";
import { consumeReminder, hasReminderDecisionTool, REMINDER_PURPOSE } from "../reminder-format.ts";
import type { DshGenerateOptions, DshLlmLike, DshStreamChunk } from "../types.ts";

const decision = '{"decision":"continue","hint":"Verify the inventory."}';
const call = (name = "submit_reply_review", index = 0): DshStreamChunk => ({
  type: "block-end", index, block: { type: "tool-call", name, id: "c" + index, arguments: decision },
});
const text: DshStreamChunk = { type: "text-delta", index: 1, text: decision };
const finish = (kind: string): DshStreamChunk => ({ type: "finish", reason: { kind } });

const baseRequest: DshGenerateOptions & { signal: AbortSignal } = {
  provider: "custom-gateway",
  model: "inventory",
  purpose: REMINDER_PURPOSE,
  messages: [],
  tools: [
    { name: "check", description: "Check inventory", parameters: { type: "object", properties: {} } },
    REMINDER_DECISION_TOOL_SCHEMA,
  ],
  signal: new AbortController().signal,
};

function fixture() {
  const sent: DshGenerateOptions[] = [];
  const script = { chunks: [call(), finish("tool-calls")] as DshStreamChunk[] };
  const llm: DshLlmLike = {
    async *stream(options: DshGenerateOptions) {
      sent.push(options);
      yield* script.chunks;
    },
  };
  const run = (overrides: Partial<typeof baseRequest> = {}) =>
    consumeReminder(llm, { ...baseRequest, ...overrides });
  return { sent, script, run };
}

it("accepts the registered initial decision tool without mutating the request", async () => {
  const { sent, run } = fixture();
  assert.equal(hasReminderDecisionTool(baseRequest), true);
  assert.equal(await run(), decision);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.tools, baseRequest.tools);
  assert.equal(sent[0]?.messages, baseRequest.messages);
});

it("accepts plain JSON stop replies regardless of whether the decision tool is present", async () => {
  const { script, run } = fixture();
  script.chunks = [text, finish("stop")];
  assert.equal(await run(), decision);
  assert.equal(await run({ tools: [] }), decision);
  assert.equal(await run({ tools: undefined }), decision);
});

it("takes only the final decision arguments after hosted search progress and never dispatches local calls", async () => {
  const { script, run } = fixture();
  const tools = [
    { name: "web_search", description: "Search", parameters: {} },
    REMINDER_DECISION_TOOL_SCHEMA,
  ];
  script.chunks = [
    { type: "text-delta", index: 0, text: "Checking the reference." },
    { type: "reasoning-delta", index: 1, text: "Search completed" },
    call("submit_reply_review", 2),
    { type: "text-delta", index: 3, text: "\n" },
    finish("tool-calls"),
  ];
  assert.equal(await run({ tools }), decision);
  script.chunks = [call("web_search"), call("submit_reply_review", 1), finish("tool-calls")];
  assert.equal(await run({ tools }), null);
});

it("only consumes a single complete decision from the declared initial decision tool", async () => {
  const { run, script } = fixture();
  for (const chunks of [
    [call("memory_create"), finish("tool-calls")],
    [call(), call("submit_reply_review", 1), finish("tool-calls")],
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
  assert.equal(await run({ tools: [] }), null);
  assert.equal(await run({ tools: undefined }), null);
  assert.equal(await run({ purpose: "other" }), null);
});
