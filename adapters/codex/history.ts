import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { mkdir, open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import type { LiteMemClient } from "../dsh/client.ts";
import {
  boundSessionContent,
  cleanCompactionSummaryText,
  denoiseSessionText,
  redactSecrets,
  SessionSearchIndex,
  type DiscoveredArchive,
  type ParseArchiveResult,
  type ParsedCompactionEvent,
  type ParsedSessionMessage,
  type SessionSearchParams,
} from "../dsh/session-search.ts";
import { extractSurfacedMemoryIds } from "../dsh/render.ts";
import { resolveConfig } from "../../src/config.ts";
import { CodexRpc } from "./rpc.ts";

type Row = Record<string, unknown>;
function row(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}
function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function visible(value: unknown): string {
  if (!Array.isArray(value)) return str(value);
  return value
    .map(row)
    .filter((b) => ["text", "input_text", "output_text"].includes(str(b.type)))
    .map((b) => str(b.text))
    .join("\n");
}
function clean(text: string): string {
  return redactSecrets(denoiseSessionText(text));
}
function sourceId(id: string): string {
  return id.startsWith("codex:") ? id : "codex:" + id;
}
function homeDir(): string {
  return resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
}
const roots = ["sessions", "archived_sessions"];
const origins = ["cli", "exec", "vscode", "appServer", "app_server"];

function allowedPath(home: string, file: string): boolean {
  const parts = relative(realpathSync(home), realpathSync(file)).split(sep);
  return roots.includes(parts[0]!) && parts.length > 1 && parts.at(-1)!.endsWith(".jsonl");
}

function originOf(meta: Row): string | null {
  const source = meta.source;
  if (
    meta.ephemeral ||
    meta.history_mode === "ephemeral" ||
    /^litemem(?:$|[-_](?:fork|shadow|watcher|extractor|consolidator))/i.test(str(meta.originator))
  )
    return null;
  if (
    meta.parentThreadId ||
    meta.parent_thread_id ||
    row(source).subAgent ||
    row(source).subagent ||
    /^sub_?agent$/i.test(str(source))
  )
    return "subagent";
  const kind = meta.threadSource ?? meta.thread_source;
  if (kind && kind !== "user") return null;
  return origins.includes(str(source)) ? str(source) : null;
}

// The rollout stores both response_item and event_msg mirrors. Use one authoritative
// representation, and never hydrate developer instructions, encrypted reasoning or images.
class Transcript {
  readonly messages: ParsedSessionMessage[] = [];
  readonly summaries: ParsedCompactionEvent[] = [];
  readonly calls = new Map<string, string>();
  meta: Row = {};
  turn = 0;
  time = 0;
  private turnId = "";

  private add(role: "user" | "assistant" | "tool", text: string, toolName = "", toolCall = false) {
    const content = clean(text);
    if (!content) return;
    const seq = this.messages.length;
    this.messages.push({
      role,
      content: boundSessionContent(content, role, toolCall),
      seq,
      turn: Math.max(this.turn, 1),
      toolName,
      timestamp: this.time,
      rawLength: content.length,
    });
  }

  line(line: string): boolean {
    let event: Row;
    try {
      event = row(JSON.parse(line));
    } catch {
      return true;
    }
    const p = row(event.payload);
    this.time = Date.parse(str(event.timestamp)) || this.time;
    if (event.type === "session_meta") {
      if (!this.meta.id) this.meta = p;
      return originOf(this.meta) !== null;
    }
    if (event.type === "event_msg" && p.type === "task_started") {
      this.turn++;
    } else if (event.type === "event_msg" && p.type === "thread_rolled_back") {
      const count = Number(p.num_turns);
      if (Number.isSafeInteger(count) && count > 0) {
        this.turn = Math.max(0, this.turn - count);
        while (this.messages.length && this.messages.at(-1)!.turn > this.turn) this.messages.pop();
        while (this.summaries.length && this.summaries.at(-1)!.turn > this.turn) this.summaries.pop();
      }
    } else if (event.type === "compacted") {
      const summaryText = cleanCompactionSummaryText(str(p.message));
      if (summaryText)
        this.summaries.push({
          anchorSeq: Math.max(0, this.messages.length - 1),
          timestamp: this.time,
          turn: this.turn,
          summaryText,
        });
    } else if (event.type === "response_item") {
      const id = str(p.call_id);
      if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
        const text = visible(p.content);
        if (
          p.role === "user" &&
          /^\s*(?:<(?:environment_context|turn_aborted|subagent_notification|permissions instructions)\b|# AGENTS\.md instructions for )/.test(
            text,
          )
        )
          return true;
        this.add(p.role, text);
      } else if (id && (p.type === "function_call" || p.type === "custom_tool_call")) {
        const name = clean([str(p.namespace), str(p.name)].filter(Boolean).join("."));
        this.calls.set(id, name);
        const args = str(p.arguments ?? p.input);
        this.add("tool", "[call " + name + "] " + args, name, true);
      } else if (id && (p.type === "function_call_output" || p.type === "custom_tool_call_output")) {
        this.add("tool", visible(p.output), this.calls.get(id) ?? "tool");
      }
    }
    return true;
  }

  item(entry: Row) {
    const item = row(entry.item);
    const turn = str(entry.turnId);
    if (turn !== this.turnId) {
      this.turn++;
      this.turnId = turn;
    }
    this.time = Number(entry.completedAtMs ?? entry.startedAtMs) || this.time;
    switch (item.type) {
      case "userMessage":
        this.add("user", visible(item.content));
        break;
      case "agentMessage":
        this.add("assistant", str(item.text));
        break;
      case "commandExecution":
        this.add("tool", [str(item.command), str(item.aggregatedOutput)].join("\n"), "commandExecution");
        break;
      case "mcpToolCall":
        this.add(
          "tool",
          visible(row(item.result).content) || str(row(item.error).message),
          clean(str(item.tool)),
        );
        break;
      case "functionCallOutput":
        this.add("tool", visible(item.output), clean(str(item.name)));
        break;
    }
  }

  finish(mtimeMs: number, expected?: string): ParseArchiveResult {
    const id = str(this.meta.id);
    const origin = originOf(this.meta);
    if (!origin || !/^[\w-]+$/.test(id) || (expected && sourceId(id) !== sourceId(expected))) {
      return { ok: false, error: "Unsupported or mismatched Codex thread" };
    }
    const first = this.messages.find((m) => m.role === "user")?.content ?? "";
    const startedAt =
      Date.parse(str(this.meta.timestamp)) ||
      Number(this.meta.createdAt) * 1000 ||
      this.messages[0]?.timestamp ||
      mtimeMs;
    return {
      ok: true,
      skippedSubagent: false,
      messages: this.messages,
      compactionEvents: this.summaries,
      meta: {
        sessionId: sourceId(id),
        origin,
        agentPreset: "codex",
        cwd: clean(str(this.meta.cwd)),
        title: (clean(str(this.meta.name)) || first).split("\n")[0]!.slice(0, 200),
        preview: first.replace(/\s+/g, " ").slice(0, 180),
        startedAt,
        updatedAt: this.time || mtimeMs,
      },
    };
  }
}

interface Surfaced {
  full: string[];
  hints: string[];
  bootstrap: boolean;
}

/** Recover only trusted delivery records, bounded to one request's byte budget.
 * A missing, ambiguous, truncated or oversized rollout is safe to recall again. */
export function readSurfaced(path: string, sessionId: string): Surfaced {
  const empty: Surfaced = { full: [], hints: [], bootstrap: false };
  const full = new Set<string>();
  const hints = new Set<string>();
  const calls = new Map<string, string>();
  let bootstrap = false;
  function acceptGet(text: string, expected: string) {
    if (!expected) return;
    try {
      const response = row(JSON.parse(text));
      const memory = row(response.memory);
      if (
        response.found === true &&
        memory.id === expected &&
        memory.status === "active" &&
        typeof memory.content === "string"
      )
        full.add(expected);
    } catch {
      /* A preview or truncated tool response is not a full read. */
    }
  }
  function responseItem(item: Row) {
    if (item.type === "message" && item.role === "developer") {
      const kinds = row(item.internal_chat_message_metadata_passthrough).content_item_kinds;
      const blocks = Array.isArray(item.content) ? item.content : [item.content];
      for (const [i, block] of blocks.entries()) {
        if (Array.isArray(kinds) && kinds[i] !== "hooks.additional_context") continue;
        const text = (str(block) || visible([block])).trim();
        if (!/^<litemem-(bootstrap|recall)\b[^>]*>[\s\S]*<\/litemem-\1>$/.test(text)) continue;
        if (text.startsWith("<litemem-bootstrap")) bootstrap = true;
        const ids = extractSurfacedMemoryIds([{ role: "developer", content: [{ type: "text", text }] }]);
        for (const id of ids.fullSurfacedIds) full.add(id);
        for (const id of ids.hintedSkillIds) hints.add(id);
      }
    }
    const call = str(item.call_id);
    if (!call) return;
    if (
      item.type === "function_call" &&
      (item.name === "mcp__litemem__memory_get" ||
        (item.name === "memory_get" && item.namespace === "mcp__litemem"))
    ) {
      try {
        calls.set(call, str(row(JSON.parse(str(item.arguments))).id));
      } catch {
        /* incomplete call */
      }
    } else if (item.type === "function_call_output" && calls.has(call)) {
      if (!item.isError && item.status !== "failed") {
        const output = Array.isArray(item.output) ? visible(item.output.slice(-1)) : visible(item.output);
        acceptGet(output, calls.get(call)!);
      }
      calls.delete(call);
    }
  }
  try {
    if (!sessionId || !allowedPath(homeDir(), path)) return empty;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let text: string;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !stat.size || stat.size > resolveConfig().maxBodyBytes) return empty;
      const data = Buffer.allocUnsafe(stat.size);
      if (readSync(fd, data, 0, stat.size, 0) !== stat.size) return empty;
      text = data.toString("utf8");
    } finally {
      closeSync(fd);
    }
    let verified = false;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const event = row(JSON.parse(line));
      const p = row(event.payload);
      if (event.type === "session_meta") {
        const origin = originOf(p);
        if (!origin || origin === "subagent" || sourceId(str(p.id)) !== sourceId(sessionId)) return empty;
        verified = true;
      } else if (!verified) return empty;
      else if (event.type === "compacted") {
        full.clear();
        hints.clear();
        calls.clear();
        bootstrap = false;
        if (Array.isArray(p.replacement_history)) {
          for (const item of p.replacement_history) responseItem(row(item));
        }
      } else if (event.type === "response_item") responseItem(p);
      else if (event.type === "event_msg" && p.type === "thread_rolled_back") return empty;
      else if (event.type === "event_msg" && p.type === "item_completed") {
        const item = row(p.item);
        if (item.type !== "McpToolCall" || item.server !== "litemem" || item.tool !== "memory_get") continue;
        calls.delete(str(item.id));
        const result = row(item.result);
        if (item.status === "completed" && !result.isError) {
          acceptGet(visible(result.content), str(row(item.arguments).id));
        }
      }
    }
    return { full: [...full], hints: [...hints], bootstrap };
  } catch {
    return empty;
  }
}

async function localArchive(
  home: string,
  file: string,
  expected?: string,
): Promise<DiscoveredArchive | null> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || !file.endsWith(".jsonl")) return null;
  const filenameId = file.match(/-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.jsonl$/i)?.[1];
  return {
    filePath: file,
    mtimeMs: Math.floor(info.mtimeMs),
    sizeBytes: info.size,
    sessionId: expected || filenameId ? sourceId(expected || filenameId!) : undefined,
    async parse(path, time, options) {
      try {
        if (!allowedPath(home, path)) return { ok: false, error: "Outside Codex home" };
        const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        const transcript = new Transcript();
        try {
          for await (const line of handle.readLines({ signal: options.signal, autoClose: false })) {
            if (!transcript.line(line)) break;
            if (!options.forceIndexSubagent && originOf(transcript.meta) === "subagent") break;
          }
        } finally {
          await handle.close();
        }
        const result = transcript.finish(time, expected ?? filenameId);
        if (result.ok && result.meta.origin === "subagent" && !options.forceIndexSubagent) {
          return { ...result, skippedSubagent: true, messages: [], compactionEvents: [] };
        }
        return result;
      } catch {
        return { ok: false, error: options.signal?.aborted ? "aborted" : "Unreadable Codex rollout" };
      }
    },
  };
}

async function files(home: string, signal?: AbortSignal): Promise<DiscoveredArchive[]> {
  const archives: DiscoveredArchive[] = [];
  for (const root of roots) {
    const dir = join(home, root);
    const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const file of entries) {
      signal?.throwIfAborted();
      if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
      const archive = await localArchive(home, join(file.parentPath, file.name));
      if (archive) archives.push(archive);
    }
  }
  return archives;
}

async function* pages(rpc: CodexRpc, method: string, params: Row, signal?: AbortSignal) {
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: { data: Row[]; nextCursor: string | null } = await rpc.call(
      method,
      { ...params, cursor },
      signal,
    );
    for (const item of page.data) yield item;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error("Repeated Codex history cursor");
    if (cursor) seen.add(cursor);
  } while (cursor);
}

async function listedFiles(home: string, rpc: CodexRpc, scoped: boolean, signal?: AbortSignal) {
  const archives: DiscoveredArchive[] = [];
  for (const archived of [false, true]) {
    const params = {
      archived,
      currentAccountOnly: scoped,
      modelProviders: [],
      sourceKinds: ["cli", "exec", "vscode", "appServer", "subAgent"],
    };
    for await (const thread of pages(rpc, "thread/list", params, signal)) {
      const id = str(thread.id);
      const origin = originOf(thread);
      if (!origin || !id) continue;
      const path = str(thread.path);
      let local: DiscoveredArchive | null = null;
      try {
        if (path && allowedPath(home, path)) local = await localArchive(home, path, id);
      } catch {
        // A thread can be archived or moved after thread/list. Let the host resolve it by ID.
      }
      if (local) {
        archives.push(local);
        continue;
      }
      // No readable rollout. items/list spans all turns in ascending order, so it
      // preserves anchors without fetching a thread/resume or a turn per RPC.
      archives.push({
        filePath: "rpc:" + id,
        sessionId: sourceId(id),
        sizeBytes: 0,
        mtimeMs: Number(thread.updatedAt) * 1000 || 0,
        async parse(_path, time, options) {
          const transcript = new Transcript();
          transcript.meta = thread;
          if (origin === "subagent" && !options.forceIndexSubagent) {
            const result = transcript.finish(time, id);
            return result.ok
              ? { ...result, skippedSubagent: true, messages: [], compactionEvents: [] }
              : result;
          }
          for await (const entry of pages(
            rpc,
            "thread/items/list",
            { threadId: id, sortDirection: "asc" },
            options.signal,
          )) {
            transcript.item(entry);
          }
          return transcript.finish(time, id);
        },
      });
    }
  }
  return archives;
}

export class CodexHistory {
  private readonly client: LiteMemClient;
  private readonly defaultMaxTokens?: number;
  private readonly syncBudgetMs?: number;
  private readonly home = homeDir();
  private readonly abort = new AbortController();
  private rpc?: CodexRpc;
  private socket?: string;
  private index?: SessionSearchIndex;
  private key?: string;
  private queue = Promise.resolve();

  constructor(
    client: LiteMemClient,
    options?: { defaultMaxTokens?: number; syncBudgetMs?: number },
  ) {
    this.client = client;
    this.defaultMaxTokens = options?.defaultMaxTokens;
    this.syncBudgetMs = options?.syncBudgetMs;
  }

  async search(params: SessionSearchParams, sessionId: string, socket?: string): Promise<unknown> {
    const run = this.queue.then(() => this.execute(params, sessionId, socket));
    this.queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private async execute(params: SessionSearchParams, sessionId: string, socket?: string) {
    const signal = this.abort.signal;
    signal.throwIfAborted();
    if (socket !== this.socket || (socket && !this.rpc)) {
      await this.index?.dispose();
      this.index = undefined;
      await this.rpc?.close();
      this.rpc = undefined;
      this.socket = socket;
    }
    if (socket && !this.rpc) {
      const rpc = await CodexRpc.connect(socket, signal);
      this.rpc = rpc;
      void rpc.closed.then(() => {
        if (this.rpc === rpc) this.rpc = undefined;
      });
    }
    const rpc = this.rpc;
    const identity = rpc ? await rpc.call("account/read", { refreshToken: false }, signal) : {};
    const account = row(identity.account);
    if (identity.requiresOpenaiAuth && !account.type) {
      throw new Error("Cannot determine the active Codex account for session_search");
    }
    const scoped = account.type === "chatgpt";
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          this.home,
          rpc ? "server" : "local",
          account.type,
          identity.userId ?? account.email,
          account.workspaceName,
        ]),
      )
      .digest("hex");
    if (!this.index || this.key !== key) {
      await this.index?.dispose();
      this.index = undefined;
      const dir = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "litemem", "codex", key);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      signal.throwIfAborted();
      this.index = new SessionSearchIndex({
        sessionsDir: this.home,
        dbPath: join(dir, "history.sqlite"),
        ...(this.defaultMaxTokens !== undefined ? { defaultMaxTokens: this.defaultMaxTokens } : {}),
        ...(this.syncBudgetMs !== undefined ? { syncBudgetMs: this.syncBudgetMs } : {}),
        discoverArchives: async (signal) => {
          const archives = rpc
            ? await listedFiles(this.home, rpc, scoped, signal)
            : await files(this.home, signal);
          return archives.sort((a, b) => b.mtimeMs - a.mtimeMs);
        },
        enableBackgroundEmbeddingBackfill: true,
        embedder: {
          embed: (texts, mode, options) => this.client.embed({ texts, mode }, options).catch(() => null),
        },
      });
      this.key = key;
    }
    return this.index.execute(
      {
        ...params,
        ...(params.session_id ? { session_id: sourceId(params.session_id) } : {}),
      },
      { currentSessionId: sourceId(sessionId), signal },
    );
  }

  close(): void {
    this.abort.abort();
    void this.index?.dispose();
    void this.rpc?.close();
  }
}
