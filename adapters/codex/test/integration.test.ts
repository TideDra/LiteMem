import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, get, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";
import { MemoryStore, startHttpServer } from "../../../src/index.ts";
import { runtimeFiles } from "../../../src/setup.ts";
import { CodexRpc } from "../rpc.ts";
import { installCodex } from "../setup.ts";
import { daemonPath, workerPath } from "../wire.ts";

const codexBin = process.env.LITEMEM_TEST_CODEX_BIN;
const lesson = "SEPARATE_TEMP_DATABASES_PER_WORKER";
const extracted = "RETAIN_DIAGNOSTIC_ARTIFACTS_ON_FAILURE";
const secondPrompt = "Verify the second independent conversation.";
const idleMs = 3000;

async function workerPid(socketPath: string) {
  const response = get({ socketPath, path: "/health", agent: false, signal: AbortSignal.timeout(idleMs) });
  const [res] = await once(response, "response");
  assert.equal(res.statusCode, 200);
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk);
  const { pid } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
  return pid as number;
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function waitForExit(pid: number, ms: number) {
  const deadline = Date.now() + ms;
  while (alive(pid) && Date.now() < deadline) await delay(50);
  return !alive(pid);
}

// Simulate a non-LiteMem MCP server. The first failure is visible in item/completed
// even on Codex versions that omit its PostToolUse hook.
const probe = `
  import { createInterface } from "node:readline";
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params } = JSON.parse(line);
    if (id == null) continue;
    let result = {};
    if (method === "initialize") result = {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "probe", version: "1" }
    };
    if (method === "tools/list") result = { tools: [{
      name: "check", description: "Simulate a test", inputSchema: { type: "object", properties: {} },
      annotations: {readOnlyHint:true,openWorldHint:false,destructiveHint:false}
    }] };
    if (method === "tools/call") {
      const isError = params._meta.callId === "failed";
      result = { isError, content: [{ type: "text", text: isError ? "SQLITE_BUSY" : "SUCCESS" }] };
    }
    console.log(JSON.stringify({ jsonrpc:"2.0", id, result }));
  }
`;

function emitResponse(res: ServerResponse, index: number, output: string | object) {
  const id = "resp_" + index;
  const items =
    typeof output === "string"
      ? [
          {
            type: "message",
            role: "assistant",
            id: "msg" + index,
            status: "completed",
            content: [{ type: "output_text", text: output }],
          },
        ]
      : (Array.isArray(output) ? output : [output]).map((tool, i) => ({
          type: "function_call",
          id: "fc" + index + "_" + i,
          status: "completed",
          ...tool,
        }));
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const emit = (type: string, data: object) =>
    res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  emit("response.created", { response: { id, status: "in_progress" } });
  items.forEach((item, output_index) => emit("response.output_item.done", { output_index, item }));
  emit("response.completed", {
    response: {
      id,
      output: items,
      status: "completed",
      usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
    },
  });
  res.end();
}

function tool(call_id: string, name: string, args: object = {}) {
  const namespace = name === "check" ? "mcp__probe" : "mcp__litemem";
  return { namespace, name, arguments: JSON.stringify(args), call_id };
}

test(
  "ordinary Codex starts and reuses one worker, recalls failed tools and writes through Prediction Forks",
  { skip: !codexBin, timeout: 45_000 },
  async (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "lm-e2e-")));
    const cwd = join(home, "repo");
    const profile = join(home, ".codex");
    const fixture = join(home, "probe.mjs");
    const original = { ...process.env };
    const signal = AbortSignal.timeout(35_000);
    const env = {
      PATH: original.PATH,
      HOME: home,
      CODEX_HOME: profile,
      TMPDIR: home,
      XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_STATE_HOME: join(home, "state"),
      XDG_RUNTIME_DIR: join(home, "runtime"),
      LITEMEM_AUTO_CONSOLIDATION: "false",
      LITEMEM_CODEX_IDLE_MS: String(idleMs),
    };
    // Preserve Node's native process.env proxy so os.homedir() sees the test HOME.
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, env);
    mkdirSync(cwd);
    mkdirSync(profile);
    mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
    const socket = daemonPath();
    const ipc = workerPath();
    assert.equal(socket, join(profile, "app-server-control", "app-server-control.sock"));
    assert.ok(!existsSync(ipc));
    const store = new MemoryStore({ config: { dbPath: ":memory:", embedding: { enabled: false } } });
    const api = await startHttpServer(store, { port: 0, host: "127.0.0.1" });
    process.env.LITEMEM_URL = api.url;
    const seed = await store.create({
      kind: "experience",
      scope: "global",
      title: "SQLITE_BUSY",
      content: lesson,
      source_session: "seed",
    });
    assert.ok(seed.memory);
    const selected = JSON.stringify({ selected_ids: [seed.memory.id, "unseen-id"] });
    const main: string[] = [];
    const watch: string[] = [];
    const write: string[] = [];
    const branchTools: unknown[] = [];
    const cacheKeys = new Set<string>();
    const forks = new Set<string>();
    const watcherClosed = Promise.withResolvers<void>();
    let parentDone: PromiseWithResolvers<void>;
    const second: string[] = [];
    let seq = 0;
    const provider = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const request = JSON.parse(
          (req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(bytes) : bytes).toString(),
        );
        const index = ++seq;
        const input = JSON.stringify(request.input);
        if (input.includes(secondPrompt)) {
          second.push(input);
          emitResponse(res, index, "Second session ready.");
          return;
        }
        branchTools.push(request.tools);
        cacheKeys.add(request.prompt_cache_key);
        if (/LiteMem Fork Read Watcher/.test(input)) {
          const step = watch.push(input);
          // The fork inherits the parent's tool catalog. The installed PreToolUse
          // hook must deny this non-memory tool before execution.
          emitResponse(
            res,
            index,
            step === 1
              ? tool("forbidden", "check")
              : step === 2
                ? [
                    tool("find", "memory_search", { query: "SQLITE_BUSY" }),
                    tool("lookup", "memory_search", { query: "database contention" }),
                    tool("read", "memory_get", { id: seed.memory!.id }),
                  ]
                : selected,
          );
        } else if (/LiteMem Fork Write Extractor/.test(input)) {
          const step = write.push(input);
          emitResponse(
            res,
            index,
            step === 1
              ? tool("dedup", "memory_search", { query: "diagnostic artifacts" })
              : step === 2
                ? tool("create", "memory_create", {
                    kind: "fact",
                    title: "Debug artifact retention",
                    content: extracted,
                  })
                : "Extraction complete.",
          );
        } else {
          const step = main.push(input);
          // Hold the synthetic model's second response, never the real Hook, so
          // both branches have a deterministic delivery opportunity in CI.
          if (step === 2)
            await Promise.race([watcherClosed.promise, delay(10_000, undefined, { signal, ref: false })]);
          emitResponse(
            res,
            index,
            step === 1
              ? tool("failed", "check")
              : step === 2
                ? tool("success", "check")
                : step === 3
                  ? tool("save", "trigger_memory_update")
                  : "Complete.",
          );
        }
      } catch (error) {
        res.destroy();
        parentDone?.reject(error);
      }
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const address = provider.address();
    assert.ok(address && typeof address === "object");
    const toml = join(profile, "config.toml");
    writeFileSync(fixture, probe);
    writeFileSync(
      toml,
      `
model_provider = "test"
model = "gpt-5.4"
check_for_update_on_startup = false
web_search = "disabled"
[analytics]
enabled = false
[model_providers.test]
name = "test"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
[projects."${cwd}"]
trust_level = "trusted"
[mcp_servers.probe]
command = "${process.execPath}"
args = ["${fixture}"]
[mcp_servers.probe.tools.check]
approval_mode = "approve"
`,
    );
    let stopApp: (() => Promise<void>) | undefined;
    let rpc: CodexRpc | undefined;
    // This UID-private, per-fixture endpoint belongs solely to this test.
    const workers = new Set<number>();
    t.after(async () => {
      watcherClosed.resolve();
      await rpc?.close();
      // Keep failure paths isolated too, including tests failing before the first health check.
      if (existsSync(ipc)) {
        const pid = await workerPid(ipc).catch(() => undefined);
        if (pid) workers.add(pid);
      }
      await stopApp?.();
      for (const pid of workers) {
        if (await waitForExit(pid, idleMs)) continue;
        process.kill(-pid, "SIGTERM");
        if (!(await waitForExit(pid, idleMs))) process.kill(-pid, "SIGKILL");
      }
      provider.closeAllConnections();
      provider.close();
      await api.close();
      store.close();
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, original);
      rmSync(home, { recursive: true, force: true });
    });
    installCodex({ profile }, runtimeFiles(true));
    // Exercise the installed package with only the normal Codex environment.
    delete process.env.LITEMEM_URL;
    const app = spawn(codexBin!, ["app-server", "--listen", "unix://"], {
      cwd,
      env: process.env,
      stdio: "ignore",
      detached: true,
    });
    const exited = once(app, "exit");
    stopApp = async () => {
      if (app.pid && app.exitCode == null && app.signalCode == null) {
        process.kill(-app.pid, "SIGTERM");
        const timer = setTimeout(() => process.kill(-app.pid!, "SIGKILL"), 2_000);
        await exited.finally(() => clearTimeout(timer));
      }
    };
    while (!existsSync(socket)) {
      assert.equal(app.exitCode, null);
      await delay(20, undefined, { signal });
    }
    rpc = await CodexRpc.connect(socket, signal);
    // Trust only this test's freshly installed Hooks in the synthetic profile.
    type Hook = { source: string; sourcePath: string; key: string; command?: string; currentHash: string };
    const { data } = await rpc.call<{ data: { hooks: Hook[] }[] }>("hooks/list", { cwds: [cwd] }, signal);
    const hooks = data[0]?.hooks.filter(
      (h) =>
        h.source === "user" && h.sourcePath === join(profile, "hooks.json") && h.command?.includes(profile),
    );
    assert.ok(hooks?.length);
    for (const hook of hooks) {
      appendFileSync(
        toml,
        `[hooks.state.${JSON.stringify(hook.key)}]\ntrusted_hash = "${hook.currentHash}"\n`,
      );
    }
    let completed: string[] = [];
    let parent = "";
    rpc.onNotification((method, params) => {
      const child = params.thread as { id: string; threadSource?: string } | undefined;
      if (method === "thread/started" && child?.threadSource === "litemem") forks.add(child.id);
      if (method === "thread/closed" && forks.has(String(params.threadId))) watcherClosed.resolve();
      // Observe only. No forwarding to LiteMem, which must discover the parent independently.
      if (method === "hook/completed" && params.threadId === parent) {
        const run = params.run as { eventName: string; status: string };
        if (run.status === "completed") completed.push(run.eventName);
      }
      if (method === "turn/completed" && params.threadId === parent) {
        const turn = params.turn as { status: string };
        if (turn.status === "completed") parentDone.resolve();
        else parentDone.reject(new Error("Parent turn " + turn.status));
      }
    });
    signal.addEventListener("abort", () => parentDone?.reject(signal.reason), { once: true });
    async function turn(client: CodexRpc, text: string) {
      const { thread } = await client.call<{ thread: { id: string } }>(
        "thread/start",
        { cwd, sandbox: "read-only", threadSource: "user" },
        signal,
      );
      parent = thread.id;
      completed = [];
      parentDone = Promise.withResolvers<void>();
      await Promise.all([
        client.call("turn/start", { threadId: parent, input: [{ type: "text", text }] }, signal),
        parentDone.promise,
      ]);
      assert.ok(completed.includes("sessionStart"));
      const pid = await workerPid(ipc);
      workers.add(pid);
      return { id: thread.id, pid, completed };
    }
    const first = await turn(rpc, "Investigate CI. Keep diagnostic artifacts when it fails.");
    // The failed MCP call emitted no PostToolUse. Its completion must have been
    // recovered by the installed observer before the next successful tool.
    const failed = first.completed.indexOf("preToolUse");
    assert.ok(failed >= 0);
    assert.equal(first.completed[failed + 1], "preModelRequest", JSON.stringify(first.completed));
    assert.equal(main.length, 4);
    assert.equal(watch.length, 3);
    assert.ok(/just FAILED .*SQLITE_BUSY/.test(watch[0]!), "observer should supply the failed MCP result");
    assert.match(watch[1]!, /LiteMem forks may only use memory tools/);
    assert.ok(watch[2]!.includes(lesson));
    const batch = JSON.parse(watch[2]!).filter(
      (item: { type: string; call_id?: string }) =>
        item.type === "function_call_output" && ["find", "lookup", "read"].includes(item.call_id ?? ""),
    );
    assert.equal(batch.length, 3);
    assert.doesNotMatch(JSON.stringify(batch), /round budget|permission denied|Missing LiteMem permission/i);
    assert.equal(cacheKeys.size, 1);
    assert.ok([...cacheKeys][0]);
    for (const tools of branchTools) assert.deepEqual(tools, branchTools[0]);
    assert.deepEqual(
      main.map((input) => input.includes(lesson)),
      [false, false, true, true],
    );
    assert.ok(main.every((input) => !input.includes("unseen-id")));
    assert.ok(write.length >= 3);
    const roleMarker = "LiteMem runtime: this thread is the authorized Write Extractor";
    assert.ok(
      JSON.parse(write[0]!).some(
        (item: { role?: string }) => item.role === "developer" && JSON.stringify(item).includes(roleMarker),
      ),
      "the writer receives its role from the trusted hook, outside the inherited user text",
    );
    assert.ok([...main, ...watch].every((input) => !input.includes(roleMarker)));
    assert.ok(forks.size >= 2);
    const { memories } = await store.listMemoriesPage();
    const saved = memories.filter((m) => m.content === extracted);
    assert.equal(saved.length, 1);
    assert.ok(saved[0]!.source_session.includes(first.id));
    assert.ok(main.at(-1)!.includes(saved[0]!.id));
    assert.ok(!main.at(-1)!.includes(extracted));

    const another = await turn(rpc, secondPrompt);
    assert.notEqual(first.id, another.id);
    assert.equal(another.pid, first.pid);
    assert.ok(second[0]?.includes(saved[0]!.id), "the second session bootstraps the new memory");
    await rpc.close();
    await stopApp();
    assert.equal(existsSync(socket), false);
    assert.ok(await waitForExit(first.pid, 2 * idleMs), "worker should exit on daemon disconnect");
    assert.equal(existsSync(ipc), false);
    workers.delete(first.pid);
  },
);
