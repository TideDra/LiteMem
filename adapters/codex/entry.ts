import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { branchMarker, daemonSocket, HOOK_TIMEOUT_MS, invoke, unavailable, wakeWorker } from "./wire.ts";
import type { CodexRuntime, Row } from "./runtime.ts";

// The stdio MCP connection can outlive a worker. Resolve the socket on
// each request and only initialize the standalone read client when needed.
let local: CodexRuntime | undefined;
function row(x: unknown): Row {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Row) : {};
}

async function dispatch(method: "hook" | "tool", params: Row, signal: AbortSignal) {
  const hook = method === "hook";
  const event = hook ? params.hook_event_name : undefined;
  const readHook = event === "SessionStart" || event === "UserPromptSubmit";
  const parent = hook && !!params.session_id && !!params.transcript_path && !params.agent_id;
  const canStart = parent && (readHook || event === "PreToolUse" || event === "PostToolUse");
  if (process.platform !== "win32") {
    try {
      return await invoke(method, params, signal);
    } catch (error) {
      if (!unavailable(error)) {
        // A reset may follow a successful dispatch. Only redo the read locally,
        // without replaying the lifecycle event to a replacement worker.
        const code = (error as NodeJS.ErrnoException)?.code;
        if (!readHook || (code !== "ECONNRESET" && code !== "EPIPE")) throw error;
      } else if (canStart && daemonSocket()) {
        try {
          return await wakeWorker(params, signal);
        } catch {
          // A stale daemon socket or unsupported server leaves the hook read-only.
        }
      }
    }
  }
  if (hook && typeof params.session_id === "string" && existsSync(branchMarker(params.session_id))) {
    if (event === "PreToolUse") throw new Error("The worker for this LiteMem fork is no longer available.");
    return {};
  }
  if (hook && !readHook && !(event === "PreToolUse" && String(params.tool_name).startsWith("mcp__litemem__")))
    return {};
  if (!local) {
    const { CodexRuntime } = await import("./runtime.ts");
    local = new CodexRuntime();
  }
  return method === "hook" ? local.hook(params, signal) : local.tool(params, signal);
}
function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}
const MAX_HOOK_TIMEOUT_MS = 2_147_483_647;
async function hookTimeoutMs(data: Row): Promise<number> {
  if (data.hook_event_name !== "UserPromptSubmit") return HOOK_TIMEOUT_MS;
  try {
    const { settings } = await import("./runtime.ts");
    const cfg = settings();
    const raw =
      cfg.recallMode === "session_gate"
        ? Math.max(HOOK_TIMEOUT_MS, cfg.recallGateTimeoutMs + cfg.httpTimeoutMs)
        : Math.max(HOOK_TIMEOUT_MS, cfg.httpTimeoutMs);
    return Number.isFinite(raw) ? Math.min(MAX_HOOK_TIMEOUT_MS, Math.floor(raw)) : HOOK_TIMEOUT_MS;
  } catch {
    return HOOK_TIMEOUT_MS;
  }
}
async function hook() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const data = row(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  try {
    const timeoutMs = await hookTimeoutMs(data);
    const response = await dispatch("hook", data, AbortSignal.timeout(timeoutMs));
    console.log(JSON.stringify(response));
  } catch (e) {
    // A broken IPC link must not block a user's unrelated tools. An active
    // fork still requires its worker's permission, as do memory mutations.
    if (
      data.hook_event_name === "PreToolUse" &&
      ((typeof data.session_id === "string" && existsSync(branchMarker(data.session_id))) ||
        [
          "mcp__litemem__trigger_memory_update",
          "mcp__litemem__memory_create",
          "mcp__litemem__memory_update",
          "mcp__litemem__memory_delete",
        ].includes(String(data.tool_name)))
    )
      throw e;
    console.log("{}");
  }
}

async function mcp() {
  const { DEFAULT_MCP_PROTOCOL_VERSION, isSupportedMcpProtocolVersion, LITEMEM_VERSION } =
    await import("../../src/mcp.ts");
  const { buildUnifiedToolSchemas, SESSION_SEARCH_TOOL_SCHEMA } = await import("../dsh/tools.ts");
  const { settings } = await import("./runtime.ts");
  const config = settings();
  const schemas = [...buildUnifiedToolSchemas(config.skillAssetsDir)];
  if (config.enableSessionSearch)
    schemas.push({
      ...SESSION_SEARCH_TOOL_SCHEMA,
      description:
        SESSION_SEARCH_TOOL_SCHEMA.description.replace("DSH", "Codex") +
        " Use codex:<threadId> to look up a source session.",
    });
  const tools = schemas.map(({ name, description, parameters }) => ({
    name,
    description,
    inputSchema: parameters,
    annotations: { readOnlyHint: ["memory_search", "memory_get", "session_search"].includes(name) },
  }));
  const active = new Map<unknown, AbortController>();
  const send = (response: Row) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...response }) + "\n");
  const handle = async (request: Row) => {
    const { id, method } = request;
    const params = row(request.params);
    if (method === "notifications/cancelled") active.get(params.requestId)?.abort();
    if (id === undefined) return;
    if (method === "initialize") {
      const v = String(params.protocolVersion);
      send({
        id,
        result: {
          protocolVersion: isSupportedMcpProtocolVersion(v) ? v : DEFAULT_MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "litemem", version: LITEMEM_VERSION },
        },
      });
    } else if (method === "tools/list") send({ id, result: { tools } });
    else if (method === "ping") send({ id, result: {} });
    else if (method === "tools/call") {
      const c = new AbortController();
      active.set(id, c);
      try {
        const value = await dispatch("tool", params, c.signal);
        send({
          id,
          result: { content: [{ type: "text", text: JSON.stringify(value) }], isError: !!row(value).error },
        });
      } catch (e) {
        send({ id, result: { content: [{ type: "text", text: message(e) }], isError: true } });
      } finally {
        active.delete(id);
      }
    } else send({ id, error: { code: -32601, message: "Unknown method" } });
  };
  // Main and fork can share a stdio transport. A synchronous wait on the
  // main trigger would deadlock the fork's subsequent memory_search.
  const pending = new Set<Promise<void>>();
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    try {
      const payload = row(JSON.parse(line));
      if (typeof payload.method !== "string") {
        send({ id: payload.id ?? null, error: { code: -32600, message: "Invalid request" } });
        continue;
      }
      const job = handle(payload)
        .catch((e) => {
          send({ id: payload.id ?? null, error: { code: -32603, message: message(e) } });
        })
        .finally(() => pending.delete(job));
      pending.add(job);
    } catch {
      send({ id: null, error: { code: -32700, message: "Invalid JSON" } });
    }
  }
  await Promise.allSettled(pending);
}

try {
  if (process.argv[2] === "hook") await hook();
  else if (process.argv[2] === "mcp") await mcp();
  else throw new Error("Expected hook or mcp");
} catch (e) {
  console.error("[litemem] " + message(e));
  process.exitCode = 1;
} finally {
  await local?.close();
}
