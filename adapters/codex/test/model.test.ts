import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { CodexModel, type ModelTask } from "../model.ts";

function task(socket?: string): ModelTask {
  return {
    socket,
    cwd: "/",
    role: "watch",
    sessionId: "root",
    system: "Watch",
    prompt: "Choose",
    maxRounds: 3,
    signal: AbortSignal.timeout(10_000),
    execute: async () => "read",
  };
}

function setup(t: TestContext) {
  const registry = new Map<string, ModelTask>();
  const model = new CodexModel({
    register: (id, task) => registry.set(id, task),
    unregister: (id) => {
      registry.delete(id);
    },
  });
  t.after(() => model.close());
  return { model, registry };
}

async function server(
  t: TestContext,
  respond: (client: WebSocket, method: string, id: number, params: Record<string, unknown>) => void,
  gate: Record<string, unknown> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "lm-rpc-"));
  const profile = realpathSync(dir);
  const original = process.env.CODEX_HOME;
  process.env.CODEX_HOME = profile;
  const command = `'/mock/node' '${profile}/litemem/runtime/test/adapters/codex/entry.ts' hook`;
  mkdirSync(join(profile, "litemem"));
  writeFileSync(join(profile, "litemem", "install.json"), JSON.stringify({ command }));
  const socket = join(dir, "test: socket");
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  t.after(() => {
    if (original === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = original;
    for (const client of ws.clients) client.terminate();
    ws.close();
    http.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let checked = false;
  ws.on("connection", (client) =>
    client.on("message", (raw) => {
      const { method, id, params } = JSON.parse(raw.toString());
      if (method === "initialize" || method === "thread/unsubscribe") {
        client.send(JSON.stringify({ id, result: {} }));
      } else if (method === "hooks/list") {
        assert.equal(checked, false);
        assert.deepEqual(params, { threadId: "fork" });
        checked = true;
        const hook = {
          eventName: "preToolUse",
          enabled: true,
          trustStatus: "trusted",
          handlerType: "command",
          async: false,
          matcher: null,
          source: "user",
          sourcePath: join(profile, "hooks.json"),
          command,
        };
        const hooks = [
          { ...hook, command: "/another/tool" },
          { ...hook, ...gate },
        ];
        client.send(JSON.stringify({ id, result: { data: [{ hooks }] } }));
      } else if (method !== "initialized") {
        if (method === "turn/start") assert.ok(checked);
        respond(client, method, id, params);
      }
    }),
  );
  http.listen(socket);
  await once(http, "listening");
  return socket;
}

const thread = { id: "fork", sessionId: "fork", forkedFromId: "root", ephemeral: true };

for (const gate of [
  { trustStatus: "modified" },
  { enabled: false },
  { async: true },
  { matcher: "Bash" },
  { command: "'node' '/other/adapters/codex/entry.ts' hook" },
]) {
  test("reject a missing or ineffective installed gate " + JSON.stringify(gate), async (t) => {
    const { registry, model } = setup(t);
    const socket = await server(
      t,
      (client, method, id) => {
        assert.equal(method, "thread/fork");
        client.send(JSON.stringify({ id, result: { thread } }));
      },
      gate,
    );
    await assert.rejects(model.run(task(socket)), /PreToolUse/);
    assert.equal(registry.size, 0);
  });
}

test("Prediction Fork requires a live parent and rejects ambiguous identities before model access", async (t) => {
  const { registry, model } = setup(t);
  await assert.rejects(model.run(task()), /live parent/);
  const socket = await server(t, (client, method, id) => {
    assert.equal(method, "thread/fork");
    client.send(JSON.stringify({ id, result: { thread: { ...thread, sessionId: "root" } } }));
  });
  await assert.rejects(model.run(task(socket)), /identity/);
  assert.equal(registry.size, 0);
});

test("register before turn/start, isolate events, limit tools and discard commentary", async (t) => {
  const { registry, model } = setup(t);
  const socket = await server(t, (client, method, id, params) => {
    const send = (message: unknown) => client.send(JSON.stringify(message));
    if (method === "thread/fork") {
      assert.equal(params.experimentalPredictionMode, true);
      assert.equal(params.threadId, "root");
      send({ id, result: { thread } });
      return;
    }
    assert.equal(method, "turn/start");
    assert.equal(params.threadId, "fork");
    const gate = registry.get("fork");
    assert.ok(gate);
    const turn = { id: "turn", status: "completed" };
    send({ method: "turn/completed", params: { threadId: "root", turn } });
    send({ method: "turn/started", params: { threadId: "fork", turn } });
    send({ id, result: { turn } });
    void (async () => {
      await assert.rejects(gate.execute("memory_create", {}, "write"), /forbidden/);
      await assert.rejects(gate.execute("trigger_memory_update", {}, "trigger"), /forbidden/);
      assert.equal(await gate.execute("memory_get", {}, "read"), "read");
      await assert.rejects(gate.execute("memory_get", {}, "read"), /repeated/);
      for (const [phase, text] of [
        ["final_answer", "selected"],
        ["commentary", "ignore"],
      ]) {
        send({
          method: "item/completed",
          params: {
            threadId: "fork",
            turnId: "turn",
            item: { type: "agentMessage", phase, text },
          },
        });
      }
      send({ method: "turn/completed", params: { threadId: "fork", turn } });
    })();
  });
  assert.equal(await model.run(task(socket)), "selected");
  assert.equal(registry.size, 0);
});

test("cancellation interrupts only the child and revokes its registered tools", async (t) => {
  const { registry, model } = setup(t);
  const started = Promise.withResolvers<ModelTask>();
  const controller = new AbortController();
  let interrupt: unknown;
  const socket = await server(t, (client, method, id, params) => {
    const result = method === "thread/fork" ? { thread } : { turn: { id: "child-turn" } };
    client.send(JSON.stringify({ id, result }));
    if (method === "turn/start") started.resolve(registry.get("fork")!);
    if (method === "turn/interrupt") interrupt = params;
  });
  const running = model.run({ ...task(socket), signal: controller.signal });
  const branch = await started.promise;
  controller.abort();
  await assert.rejects(running, { name: "AbortError" });
  assert.deepEqual(interrupt, { threadId: "fork", turnId: "child-turn" });
  await assert.rejects(branch.execute("memory_get", {}, "late"), { name: "AbortError" });
  assert.equal(registry.size, 0);
});

test("the final round is reserved for an answer and cannot mutate memory", async (t) => {
  const { registry, model } = setup(t);
  const started = Promise.withResolvers<ModelTask>();
  const written: string[] = [];
  const socket = await server(t, (client, method, id) => {
    if (method === "thread/fork") {
      client.send(JSON.stringify({ id, result: { thread } }));
    } else if (method === "turn/start") {
      client.send(JSON.stringify({ id, result: { turn: { id: "t" } } }));
      started.resolve(registry.get("fork")!);
    } else if (method === "turn/interrupt") {
      client.send(JSON.stringify({ id, result: {} }));
    }
  });
  const running = model.run({
    ...task(socket),
    role: "extract",
    maxRounds: 1,
    execute: async (name) => written.push(name),
  });
  const branch = await started.promise;
  await assert.rejects(branch.execute("memory_create", {}, "forbidden"), /round budget/);
  await assert.rejects(running, /round budget/);
  assert.deepEqual(written, []);
  assert.equal(registry.size, 0);
});

test("disconnecting mid-turn settles the task and removes its permissions", async (t) => {
  const { registry, model } = setup(t);
  const socket = await server(t, (client, method, id) => {
    if (method === "thread/fork") client.send(JSON.stringify({ id, result: { thread } }));
    else client.terminate();
  });
  await assert.rejects(model.run(task(socket)), /disconnected/);
  assert.equal(registry.size, 0);
});

test("native model steps without a LiteMem MCP call are bounded and usage replays are deduplicated", async (t) => {
  const { model } = setup(t);
  const socket = await server(t, (client, method, id) => {
    if (method === "thread/fork") {
      client.send(JSON.stringify({ id, result: { thread } }));
    } else if (method === "turn/start") {
      client.send(JSON.stringify({ id, result: { turn: { id: "turn" } } }));
      for (const totalTokens of [15, 15, 30, 45]) {
        client.send(
          JSON.stringify({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "fork",
              turnId: "turn",
              tokenUsage: { total: { totalTokens } },
            },
          }),
        );
      }
      client.send(
        JSON.stringify({
          method: "turn/completed",
          params: {
            threadId: "fork",
            turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "OK" }] },
          },
        }),
      );
    } else if (method === "turn/interrupt") {
      client.send(JSON.stringify({ id, result: {} }));
    }
  });
  await assert.rejects(model.run({ ...task(socket), maxRounds: 2 }), /round budget/);
});

test("one sample can run parallel and serial calls before its cumulative usage checkpoint", async (t) => {
  const { registry, model } = setup(t);
  const started = Promise.withResolvers<WebSocket>();
  const socket = await server(t, (client, method, id) => {
    if (method === "thread/fork") {
      client.send(JSON.stringify({ id, result: { thread } }));
    } else if (method === "turn/start") {
      client.send(JSON.stringify({ id, result: { turn: { id: "turn" } } }));
      started.resolve(client);
    } else if (method === "turn/interrupt") {
      client.send(JSON.stringify({ id, result: {} }));
    }
  });
  const executed: string[] = [];
  const running = model.run({
    ...task(socket),
    role: "extract",
    maxRounds: 3,
    execute: async (_name, _args, id) => executed.push(id),
  });
  const client = await started.promise;
  const branch = registry.get("fork")!;
  async function checkpoint(totalTokens: number) {
    client.send(
      JSON.stringify({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "fork",
          turnId: "turn",
          tokenUsage: { total: { totalTokens } },
        },
      }),
    );
    // WebSocket frames are ordered. Wait for the client to process the notification.
    const ack = once(client, "pong");
    client.ping();
    await ack;
  }
  await Promise.all(["a", "b", "c"].map((id) => branch.execute("memory_search", {}, id)));
  await branch.execute("memory_get", {}, "d");
  await checkpoint(402);
  await checkpoint(402);
  await branch.execute("memory_create", {}, "e");
  await branch.execute("memory_create", {}, "f");
  await checkpoint(650);
  await assert.rejects(branch.execute("memory_create", {}, "g"), /round budget/);
  await assert.rejects(running, /round budget/);
  assert.deepEqual(executed, ["a", "b", "c", "d", "e", "f"]);
});

test("recall_gate completes a single-shot JSON reply and immediately aborts on any tool attempt", async (t) => {
  const { registry, model } = setup(t);
  const singleShot = await server(t, (client, method, id) => {
    if (method === "thread/fork") {
      client.send(JSON.stringify({ id, result: { thread } }));
    } else if (method === "turn/start") {
      client.send(JSON.stringify({ id, result: { turn: { id: "gate-turn" } } }));
      client.send(
        JSON.stringify({
          method: "thread/tokenUsage/updated",
          params: { threadId: "fork", turnId: "gate-turn", tokenUsage: { total: { totalTokens: 120 } } },
        }),
      );
      client.send(
        JSON.stringify({
          method: "turn/completed",
          params: {
            threadId: "fork",
            turn: {
              id: "gate-turn",
              status: "completed",
              items: [{ type: "agentMessage", phase: "final_answer", text: '{"selected_ids":["m1"]}' }],
            },
          },
        }),
      );
    }
  });
  assert.equal(
    await model.run({ ...task(singleShot), role: "recall_gate", maxRounds: 1 }),
    '{"selected_ids":["m1"]}',
  );
  assert.equal(registry.size, 0);

  const started = Promise.withResolvers<ModelTask>();
  let interrupted = false;
  const blocked = await server(t, (client, method, id) => {
    if (method === "thread/fork") {
      client.send(JSON.stringify({ id, result: { thread } }));
    } else if (method === "turn/start") {
      client.send(JSON.stringify({ id, result: { turn: { id: "gate-turn-2" } } }));
      started.resolve(registry.get("fork")!);
    } else if (method === "turn/interrupt") {
      interrupted = true;
      client.send(JSON.stringify({ id, result: {} }));
    }
  });
  const running = model.run({ ...task(blocked), role: "recall_gate", maxRounds: 1 });
  const branch = await started.promise;
  await assert.rejects(branch.execute("memory_search", {}, "s1"), /no tools are permitted/);
  await assert.rejects(running, /round budget/);
  assert.equal(interrupted, true);
  assert.equal(registry.size, 0);
});
