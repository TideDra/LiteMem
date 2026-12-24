import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { LiteMemClient } from "../../dsh/client.ts";
import { CodexHistory, readSurfaced } from "../history.ts";

const secret = "sk-" + "z".repeat(30);
function fixture(
  t: TestContext,
  fetchImpl: typeof fetch = async () => {
    throw new Error("No external requests in fixture");
  },
) {
  const root = mkdtempSync(join(tmpdir(), "litemem-history-"));
  const home = join(root, ".codex");
  const cache = join(root, "cache");
  const sessions = join(home, "sessions", "2026", "12");
  const archive = join(home, "archived_sessions");
  mkdirSync(sessions, { recursive: true });
  mkdirSync(archive, { recursive: true });
  const old = { CODEX_HOME: process.env.CODEX_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.CODEX_HOME = home;
  process.env.XDG_CACHE_HOME = cache;
  const history = new CodexHistory(
    new LiteMemClient({
      baseUrl: "http://127.0.0.1:1940",
      fetchImpl,
    }),
  );
  t.after(() => {
    history.close();
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  function save(dir: string, id: string, overrides: Record<string, unknown> = {}) {
    const file = join(dir, "rollout-" + id + ".jsonl");
    const rows = [
      { type: "session_meta", payload: { id, cwd: "/work/isolated", source: "cli", ...overrides } },
      { type: "event_msg", payload: { type: "task_started" } },
      { type: "response_item", payload: { type: "message", role: "developer", content: "Hidden developer" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: "<environment_context>Hidden</environment_context>",
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: id + " 排查锁冲突 " + secret }],
        },
      },
      {
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "UserMessage", content: "Duplicate" } },
      },
      { type: "response_item", payload: { type: "reasoning", content: "Hidden reasoning" } },
      {
        type: "response_item",
        payload: { type: "function_call", name: "check", arguments: "{}", call_id: "c1" },
      },
      {
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "c1",
          output: [{ type: "input_text", text: "SQLITE_BUSY" }],
        },
      },
      { type: "response_item", payload: { type: "message", role: "assistant", content: "done" } },
    ];
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n{");
    return file;
  }
  return { root, history, save, sessions, archive };
}

test("rollouts and archived sessions use redacted Codex IDs with four search shapes, deletion and subagent gating", async (t) => {
  const { root, history, save, sessions, archive } = fixture(t);
  save(sessions, "current");
  const file = save(archive, "prior");
  save(sessions, "child", { source: { subagent: "review" } });
  save(sessions, "sidecar", { thread_source: "litemem" });
  save(sessions, "temp", { ephemeral: true });
  const outside = save(root, "outside");
  symlinkSync(outside, join(sessions, "alias.jsonl"));
  const browse = await history.search({}, "current");
  assert.partialDeepStrictEqual(browse, { shape: "browse", sessions: [{ session_id: "codex:prior" }] });
  assert.doesNotMatch(JSON.stringify(browse), /codex:(current|child|sidecar|temp|outside)/);
  const match = await history.search({ query: "SQLITE_BUSY", max_tokens: 350 }, "current");
  assert.partialDeepStrictEqual(match, {
    shape: "discovery",
    results: [{ session_id: "codex:prior", anchor_seq: 2 }],
  });
  assert.doesNotMatch(JSON.stringify(match), /Hidden|Duplicate|sk-zzzz/);
  const read = await history.search({ session_id: "prior" }, "current");
  assert.partialDeepStrictEqual(read, { shape: "read", found: true, session_id: "codex:prior" });
  const scroll = await history.search({ session_id: "codex:prior", around_seq: 2 }, "current");
  assert.partialDeepStrictEqual(scroll, { shape: "scroll", anchor_seq: 2, found: true });
  assert.partialDeepStrictEqual(await history.search({ session_id: "child" }, "current"), { found: true });
  assert.partialDeepStrictEqual(await history.search({ session_id: "sidecar" }, "current"), { found: false });
  rmSync(file);
  assert.partialDeepStrictEqual(await history.search({}, "current"), { sessions: [] });
  assert.partialDeepStrictEqual(await history.search({ session_id: "prior" }, "current"), { found: false });
});

test("Codex background embeddings contain only sanitized visible text and join lexical search", async (t) => {
  const documents: string[] = [];
  const { history, sessions, save } = fixture(t, async (_url, init) => {
    const { texts, mode } = JSON.parse(String(init?.body));
    if (mode === "document") documents.push(...texts);
    return Response.json({ model: "fixture", dims: 2, vectors: texts.map(() => [0, 1]) });
  });
  save(sessions, "prior");
  save(sessions, "sidecar", { thread_source: "litemem" });
  save(sessions, "child", { source: { subagent: "review" } });
  await history.search({}, "current");
  const timeout = AbortSignal.timeout(5000);
  while (!documents.length) await delay(10, undefined, { signal: timeout });
  assert.match(documents.join(" "), /prior/);
  assert.doesNotMatch(documents.join(" "), /Hidden|Duplicate|sk-zzzz|child|sidecar/);
  const result = await history.search({ query: "SQLITE_BUSY" }, "current");
  assert.partialDeepStrictEqual(result, {
    search_mode: "hybrid",
    results: [
      {
        session_id: "codex:prior",
        match_channels: ["bm25", "vector"],
      },
    ],
  });
});

test("authorized paginated App Server history falls back to items/list without loading or resuming threads", async (t) => {
  const { root, save, sessions, history } = fixture(t);
  save(sessions, "otherAccount");
  const socket = join(root, "app.sock");
  const server = createServer();
  const ws = new WebSocketServer({ server });
  const calls: string[] = [];
  ws.on("connection", (client) =>
    client.on("message", (bytes) => {
      const { method, params, id } = JSON.parse(bytes.toString());
      if (id === undefined) return;
      calls.push(method);
      let result: unknown = {};
      if (method === "account/read") result = { account: { type: "chatgpt" }, userId: "a" };
      if (method === "thread/list") {
        assert.equal(params.currentAccountOnly, true);
        result = params.archived
          ? { data: [], nextCursor: null }
          : !params.cursor
            ? { data: [{ id: "aux", source: "cli", ephemeral: true }], nextCursor: "next" }
            : { data: [{ id: "rpc", source: "cli", updatedAt: 1000 }], nextCursor: null };
      }
      if (method === "thread/items/list") {
        assert.equal(params.threadId, "rpc");
        result = !params.cursor
          ? {
              data: [
                {
                  turnId: "one",
                  item: { type: "userMessage", content: [{ type: "text", text: "RPC input" }] },
                },
              ],
              nextCursor: "more",
            }
          : {
              data: [{ turnId: "one", item: { type: "agentMessage", text: "RPC output " + secret } }],
              nextCursor: null,
            };
      }
      client.send(JSON.stringify({ id, result }));
    }),
  );
  server.listen(socket);
  await once(server, "listening");
  t.after(() => {
    for (const client of ws.clients) client.terminate();
    ws.close();
    server.close();
  });
  const result = await history.search({}, "current", socket);
  assert.deepEqual(calls, [
    "initialize",
    "account/read",
    "thread/list",
    "thread/list",
    "thread/list",
    "thread/items/list",
    "thread/items/list",
  ]);
  assert.partialDeepStrictEqual(result, { sessions: [{ session_id: "codex:rpc", message_count: 2 }] });
  assert.doesNotMatch(JSON.stringify(result), /otherAccount|aux/);
  const read = await history.search({ session_id: "codex:rpc" }, "current", socket);
  assert.match(JSON.stringify(read), /RPC output/);
  assert.doesNotMatch(JSON.stringify(read), /sk-zzzz/);
  assert.equal(calls.filter((c) => c === "thread/items/list").length, 2);
});

test("resume restores only delivered IDs in the last trusted, bounded Codex window", (t) => {
  const { root, sessions } = fixture(t);
  const file = join(sessions, "rollout-root.jsonl");
  const empty = { full: [], hints: [], bootstrap: false };
  const developer = (id: string, role = "developer") => ({
    type: "message",
    role,
    content: [
      {
        type: "input_text",
        text: '<litemem-recall><litemem-memory id="' + id + '">body</litemem-memory></litemem-recall>',
      },
    ],
  });
  const item = (payload: object) => ({ type: "response_item", payload });
  const get = (id: string, status: string) => ({
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: {
        type: "McpToolCall",
        id,
        tool: "memory_get",
        server: "litemem",
        arguments: { id },
        status,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ found: true, memory: { id, status: "active", content: "ok" } }),
            },
          ],
        },
      },
    },
  });
  const lines = [
    { type: "session_meta", payload: { id: "root", source: "cli" } },
    item(developer("old")),
    { type: "compacted", payload: { replacement_history: [developer("kept")] } },
    item(developer("fake", "user")),
    item(developer("fake", "assistant")),
    item({
      ...developer("untrusted"),
      internal_chat_message_metadata_passthrough: { content_item_kinds: ["unknown"] },
    }),
    item({
      type: "message",
      role: "developer",
      content:
        '<litemem-bootstrap scope="global"><litemem-skill-summary id="hint"></litemem-skill-summary></litemem-bootstrap>',
    }),
    item(developer("fresh")),
    get("loaded", "completed"),
    get("failure", "failed"),
    item({
      type: "function_call",
      namespace: "mcp__litemem",
      name: "memory_get",
      call_id: "get",
      arguments: '{"id":"skill"}',
    }),
    item({
      type: "function_call_output",
      call_id: "get",
      output: [
        { type: "input_text", text: "Wall time: 0.01s\nOutput:" },
        {
          type: "input_text",
          text: '{"found":true,"memory":{"id":"skill","content":"read","status":"active"}}',
        },
      ],
    }),
  ]
    .map((x) => JSON.stringify(x))
    .join("\n");
  writeFileSync(file, lines);
  assert.deepEqual(readSurfaced(file, "codex:root"), {
    full: ["kept", "fresh", "loaded", "skill"],
    hints: ["hint"],
    bootstrap: true,
  });
  assert.deepEqual(readSurfaced(file, "other"), empty);
  const outside = join(root, "outside.jsonl");
  writeFileSync(outside, lines);
  symlinkSync(outside, join(sessions, "alias.jsonl"));
  assert.deepEqual(readSurfaced(join(sessions, "alias.jsonl"), "root"), empty);
  const previous = process.env.LITEMEM_MAX_BODY_BYTES;
  try {
    process.env.LITEMEM_MAX_BODY_BYTES = String(Buffer.byteLength(lines) - 1);
    assert.deepEqual(readSurfaced(file, "root"), empty);
  } finally {
    if (previous === undefined) delete process.env.LITEMEM_MAX_BODY_BYTES;
    else process.env.LITEMEM_MAX_BODY_BYTES = previous;
  }
  writeFileSync(file, lines + '\n{"type":"compacted","payload":{}}');
  assert.deepEqual(readSurfaced(file, "root"), empty);
});
