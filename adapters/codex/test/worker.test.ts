import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, get } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { MemoryStore, startHttpServer } from "../../../src/index.ts";
import { branchMarker, daemonPath, workerPath } from "../wire.ts";

const entry = resolve(import.meta.dirname, "../entry.ts");
const lifecycle = { skip: process.platform === "win32", timeout: 20_000 };

async function fixture(t: TestContext, daemon = true) {
  const home = mkdtempSync(join(tmpdir(), "lm-wk-"));
  const old = process.env.CODEX_HOME;
  const profile = join(home, ".codex");
  process.env.CODEX_HOME = profile;
  const ipc = workerPath(),
    socket = daemonPath();
  const user = join(profile, "litemem");
  mkdirSync(user, { recursive: true, mode: 0o700 });
  const store = new MemoryStore({ config: { dbPath: ":memory:", embedding: { enabled: false } } });
  const api = await startHttpServer(store, { port: 0, host: "127.0.0.1" });
  await store.create({
    kind: "preference",
    scope: "global",
    title: "User rule",
    pinned: true,
    content: "TEST_WORKER_READY",
  });
  const manifest = join(user, "install.json");
  writeFileSync(manifest, JSON.stringify({ url: api.url }));
  const server = createServer();
  const ws = new WebSocketServer({ server });
  const sessions = new Set<string>();
  let connections = 0;
  ws.on("connection", (client) => {
    connections++;
    client.on("message", (raw) => {
      const { method, id, params } = JSON.parse(raw.toString());
      if (method === "initialized") return;
      let result;
      if (method === "initialize") result = { codexHome: profile };
      else if (method === "thread/loaded/list") result = { data: [...sessions], nextCursor: null };
      else if (method === "thread/read")
        result = {
          thread: {
            id: params.threadId,
            sessionId: params.threadId,
            path: join(home, params.threadId + ".jsonl"),
            cwd: home,
            ephemeral: false,
            threadSource: "user",
            source: "cli",
            historyMode: "paginated",
            status: { type: "active" },
          },
        };
      else if (method === "thread/turns/list") result = { data: [{ id: "turn", status: "inProgress" }] };
      else assert.fail("Unexpected method " + method);
      client.send(JSON.stringify({ id, result }));
    });
  });
  if (daemon) {
    mkdirSync(dirname(socket), { mode: 0o700 });
    server.listen(socket);
    await once(server, "listening");
  }
  const idle = 1000;
  const env = {
    HOME: home,
    CODEX_HOME: profile,
    PATH: process.env.PATH,
    LITEMEM_CODEX_IDLE_MS: String(idle),
    LITEMEM_AUTO_CONSOLIDATION: "false",
  };
  async function hook(session: string, event = "SessionStart", extra: Record<string, unknown> = {}) {
    sessions.add(session);
    const child = spawn(process.execPath, [entry, "hook"], { cwd: home, env, stdio: "pipe" });
    const done = once(child, "close");
    let out = "",
      err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.stdin.end(
      JSON.stringify({
        session_id: session,
        hook_event_name: event,
        cwd: home,
        turn_id: "turn",
        transcript_path: join(home, session + ".jsonl"),
        ...extra,
      }),
    );
    const [code] = await done;
    return { out, err, code };
  }
  async function pid(): Promise<number> {
    const req = get({ socketPath: ipc, path: "/health", agent: false, signal: AbortSignal.timeout(3000) });
    const [res] = await once(req, "response");
    let data = "";
    for await (const chunk of res) data += chunk;
    const pid = JSON.parse(data).pid;
    assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
    return pid;
  }
  t.after(async () => {
    for (const client of ws.clients) client.terminate();
    ws.close();
    server.close();
    await api.close();
    store.close();
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  return { hook, pid, ipc, idle, home, manifest, store, connections: () => connections };
}

test(
  "concurrent cold hooks share one process, survive hook exit and stop only after all sessions end",
  lifecycle,
  async (t) => {
    const f = await fixture(t);
    const replies = await Promise.all(["a", "b", "c"].map((id) => f.hook(id)));
    for (const reply of replies) {
      assert.equal(reply.code, 0, reply.err);
      assert.match(reply.out, /TEST_WORKER_READY/);
    }
    const pid = await f.pid();
    assert.equal(f.connections(), 1);
    await f.hook("a", "SessionEnd");
    await f.hook("b", "SessionEnd");
    await delay(f.idle + 200);
    assert.equal(await f.pid(), pid);
    await f.hook("c", "SessionEnd");
    await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }), {
      timeout: 4 * f.idle,
    });
    assert.equal(existsSync(f.ipc), false);
  },
);

test(
  "SIGKILL preserves tool evidence, a parent hook recovers the worker and uninstall stops it",
  lifecycle,
  async (t) => {
    const f = await fixture(t);
    assert.match((await f.hook("a")).out, /TEST_WORKER_READY/);
    const before = await f.pid();
    await f.hook("a", "UserPromptSubmit", { prompt: "Check the build" });
    await f.hook("a", "PostToolUse", {
      tool_name: "Bash",
      tool_use_id: "build",
      tool_response: "Build succeeded. Bearer " + "z".repeat(40),
    });
    process.kill(-before, "SIGKILL");
    await t.waitFor(() => assert.throws(() => process.kill(before, 0), { code: "ESRCH" }));
    assert.ok(existsSync(f.ipc));
    assert.equal((await f.hook("a", "UserPromptSubmit", { prompt: "Continue" })).code, 0);
    const after = await f.pid();
    assert.notEqual(before, after);
    assert.equal(f.connections(), 2);
    const state = join(dirname(f.manifest), "state");
    const files = readdirSync(state, { recursive: true, encoding: "utf8" }).filter((s) =>
      s.endsWith(".pending.json"),
    );
    assert.equal(files.length, 1);
    const recovered = readFileSync(join(state, files[0]!), "utf8");
    assert.match(recovered, /Check the build.*Build succeeded.*Continue/s);
    assert.doesNotMatch(recovered, /zzzzzz/);
    rmSync(f.manifest);
    await t.waitFor(() => assert.throws(() => process.kill(after, 0), { code: "ESRCH" }));
    assert.equal(existsSync(f.ipc), false);
  },
);

test(
  "embedded sessions recall without spawning, and workers never start recursively for forks",
  lifecycle,
  async (t) => {
    const f = await fixture(t, false);
    assert.match((await f.hook("a")).out, /TEST_WORKER_READY/);
    const update = await f.hook("a", "PreToolUse", {
      tool_name: "mcp__litemem__trigger_memory_update",
      tool_use_id: "test",
    });
    assert.match(update.out, /deny/);
    assert.ok(!existsSync(f.ipc));
    const marker = branchMarker("fork");
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "");
    const suspect = await f.hook("fork", "PreToolUse", { transcript_path: null, tool_name: "Bash" });
    assert.equal(suspect.code, 1);
    assert.match(suspect.err, /no longer available/);
    assert.deepEqual(
      JSON.parse((await f.hook("different", "PreToolUse", { transcript_path: null, tool_name: "Bash" })).out),
      {},
    );
    assert.ok(!existsSync(f.ipc));
  },
);

test(
  "a reset after dispatch falls back to read-only bootstrap and recall without restarting the worker",
  lifecycle,
  async (t) => {
    const f = await fixture(t);
    await f.store.create({ kind: "fact", scope: "global", title: "RecallProbe", content: "RECOVERED_INPUT" });
    mkdirSync(dirname(f.ipc), { recursive: true, mode: 0o700 });
    let requests = 0;
    const broken = createServer((req) => {
      requests++;
      req.socket.destroy();
    });
    broken.listen(f.ipc);
    await once(broken, "listening");
    t.after(() => {
      broken.close();
    });
    const startup = await f.hook("parent");
    const prompt = await f.hook("parent", "UserPromptSubmit", { prompt: "RecallProbe" });
    assert.equal(startup.code, 0, startup.err);
    assert.equal(prompt.code, 0, prompt.err);
    assert.match(startup.out, /TEST_WORKER_READY/);
    assert.match(prompt.out, /RECOVERED_INPUT/);
    assert.equal(requests, 2);
    assert.equal(f.connections(), 0);
    assert.ok(!existsSync(join(dirname(f.manifest), "state")));
  },
);

test(
  "an IPC failure leaves unrelated user tools alone and keeps the fork gate closed",
  lifecycle,
  async (t) => {
    const f = await fixture(t, false);
    mkdirSync(dirname(f.ipc), { recursive: true, mode: 0o700 });
    const broken = createServer((req) => req.socket.destroy());
    broken.listen(f.ipc);
    await once(broken, "listening");
    t.after(() => {
      broken.close();
    });
    const marker = branchMarker("watch");
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "");
    assert.deepEqual(JSON.parse((await f.hook("watch", "SessionStart", { transcript_path: null })).out), {});
    const normal = await f.hook("parent", "PreToolUse", { tool_name: "Bash" });
    assert.equal(normal.code, 0, normal.err);
    assert.deepEqual(JSON.parse(normal.out), {});
    for (const [session, tool_name] of [
      ["watch", "Bash"],
      ["parent", "mcp__litemem__memory_create"],
      ["parent", "mcp__litemem__trigger_memory_update"],
    ] as const) {
      const denied = await f.hook(session, "PreToolUse", { tool_name });
      assert.equal(denied.code, 1);
    }
  },
);

test(
  "worker respects [adapters.codex] idle_exit_ms from config.toml when LITEMEM_CODEX_IDLE_MS is unset",
  lifecycle,
  async (t) => {
    const f = await fixture(t);
    const cfgPath = join(f.home, "config.toml");
    writeFileSync(
      cfgPath,
      '[adapters.codex]\nidle_exit_ms = 600\n[adapters.codex.consolidator]\nenabled = false\n',
      { mode: 0o600 },
    );
    const env = {
      HOME: f.home,
      CODEX_HOME: join(f.home, ".codex"),
      PATH: process.env.PATH,
      LITEMEM_CONFIG_PATH: cfgPath,
    };
    async function sendHook(session: string, event: string) {
      const child = spawn(process.execPath, [entry, "hook"], { cwd: f.home, env, stdio: "pipe" });
      const done = once(child, "close");
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => {
        out += d;
      });
      child.stderr.on("data", (d) => {
        err += d;
      });
      child.stdin.end(
        JSON.stringify({
          session_id: session,
          hook_event_name: event,
          cwd: f.home,
          turn_id: "turn",
          transcript_path: join(f.home, session + ".jsonl"),
        }),
      );
      const [code] = await done;
      return { out, err, code };
    }

    const started = await sendHook("cfg-sess", "SessionStart");
    assert.equal(started.code, 0, started.err);
    assert.match(started.out, /TEST_WORKER_READY/);
    const pid = await f.pid();
    const ended = await sendHook("cfg-sess", "SessionEnd");
    assert.equal(ended.code, 0, ended.err);
    await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }), {
      timeout: 4000,
    });
    assert.equal(existsSync(f.ipc), false);
  },
);
