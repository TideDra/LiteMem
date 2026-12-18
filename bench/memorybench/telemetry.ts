import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import {
  brotliDecompressSync,
  constants as zlibConstants,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  gunzipSync,
  inflateRawSync,
  inflateSync,
} from "node:zlib";
import type {
  LiteMemDbDiff,
  LiteMemDbSnapshot,
  LiteMemHttpEvent,
  LiteMemMemoryRecord,
  ShadowLlmCloseReason,
  ShadowWatcherLlmEvent,
  ShadowWatcherSummary,
  ShadowWatcherToolCall,
} from "./types.ts";

const SHADOW_SYSTEM_MARKER = "LiteMem Parallel Shadow Memory Agent";
const SHADOW_COMPACTION_MARKER = "You are condensing older conversation history";

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function decodeContentEncoding(buf: Buffer, encodingHeader: string | string[] | undefined): string {
  if (buf.length === 0) return "";
  const enc = (Array.isArray(encodingHeader) ? (encodingHeader[0] ?? "") : (encodingHeader ?? ""))
    .toLowerCase()
    .trim();
  if (enc === "gzip" || enc === "x-gzip") {
    try {
      return gunzipSync(buf, { finishFlush: zlibConstants.Z_SYNC_FLUSH }).toString("utf8");
    } catch {
      return "";
    }
  }
  if (enc === "deflate") {
    try {
      return inflateSync(buf, { finishFlush: zlibConstants.Z_SYNC_FLUSH }).toString("utf8");
    } catch {
      try {
        return inflateRawSync(buf, { finishFlush: zlibConstants.Z_SYNC_FLUSH }).toString("utf8");
      } catch {
        return "";
      }
    }
  }
  if (enc === "br") {
    try {
      return brotliDecompressSync(buf, {
        finishFlush: zlibConstants.BROTLI_OPERATION_FLUSH,
      }).toString("utf8");
    } catch {
      return "";
    }
  }
  return buf.toString("utf8");
}

/**
 * Incremental, Z_SYNC_FLUSH-tolerant response body decoder for streaming SSE/JSON telemetry.
 * Feeds chunks incrementally into a streaming zlib decompressor AND supports synchronous
 * flush-tolerant decoding on premature client close (e.g. client disconnecting right after
 * `data: [DONE]` before upstream emits the trailing gzip EOF/CRC footer).
 */
class IncrementalResponseDecoder {
  private readonly encoding: string;
  private readonly rawChunks: Buffer[] = [];
  private readonly streamedChunks: Buffer[] = [];
  private streamDecoder:
    | ReturnType<typeof createGunzip>
    | ReturnType<typeof createInflate>
    | ReturnType<typeof createBrotliDecompress>
    | null = null;
  private streamFailed = false;

  constructor(encodingHeader: string | string[] | undefined) {
    const raw = Array.isArray(encodingHeader) ? (encodingHeader[0] ?? "") : (encodingHeader ?? "");
    this.encoding = raw.toLowerCase().trim();

    if (this.encoding === "gzip" || this.encoding === "x-gzip") {
      this.streamDecoder = createGunzip({ finishFlush: zlibConstants.Z_SYNC_FLUSH });
    } else if (this.encoding === "deflate") {
      this.streamDecoder = createInflate({ finishFlush: zlibConstants.Z_SYNC_FLUSH });
    } else if (this.encoding === "br") {
      this.streamDecoder = createBrotliDecompress({
        finishFlush: zlibConstants.BROTLI_OPERATION_FLUSH,
      });
    }

    if (this.streamDecoder) {
      this.streamDecoder.on("data", (chunk: Buffer | string) => {
        this.streamedChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      });
      this.streamDecoder.on("error", () => {
        this.streamFailed = true;
      });
    }
  }

  push(chunk: Buffer): void {
    this.rawChunks.push(chunk);
    if (this.streamDecoder && !this.streamFailed && !this.streamDecoder.destroyed) {
      try {
        this.streamDecoder.write(chunk);
        if (this.encoding === "br") {
          this.streamDecoder.flush(zlibConstants.BROTLI_OPERATION_FLUSH);
        } else {
          this.streamDecoder.flush(zlibConstants.Z_SYNC_FLUSH);
        }
      } catch {
        this.streamFailed = true;
      }
    }
  }

  decodeCurrentText(): string {
    if (this.rawChunks.length === 0) return "";
    const combined = Buffer.concat(this.rawChunks);
    const syncDecoded = decodeContentEncoding(combined, this.encoding);
    if (syncDecoded.length > 0) {
      return syncDecoded;
    }
    if (this.streamedChunks.length > 0) {
      return Buffer.concat(this.streamedChunks).toString("utf8");
    }
    return "";
  }

  dispose(): void {
    if (this.streamDecoder && !this.streamDecoder.destroyed) {
      this.streamDecoder.destroy();
    }
    this.streamDecoder = null;
  }
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    const rec = asRecord(item);
    if (!rec) continue;
    if (typeof rec["text"] === "string") {
      parts.push(rec["text"]);
    }
  }
  return parts.join("\n");
}

function summarizeLiteMemHttpRequest(
  method: string,
  path: string,
  bodyObj: unknown,
): Record<string, unknown> | undefined {
  const rec = asRecord(bodyObj);
  if (!rec) return undefined;
  if (path.startsWith("/v1/bootstrap")) {
    return {
      scope: rec["scope"],
      workspace_path: rec["workspace_path"],
      limit: rec["limit"],
    };
  }
  if (path.startsWith("/v1/recall") || path.startsWith("/v1/search")) {
    return {
      query: typeof rec["query"] === "string" ? rec["query"].slice(0, 300) : rec["query"],
      scope: rec["scope"],
      kinds: rec["kinds"],
      limit: rec["limit"],
    };
  }
  if (path.startsWith("/v1/watch-candidates")) {
    return {
      scope: rec["scope"],
      exclude_count: Array.isArray(rec["exclude_ids"]) ? rec["exclude_ids"].length : 0,
    };
  }
  if (method === "POST" && path === "/v1/memories") {
    const content = typeof rec["content"] === "string" ? rec["content"] : "";
    return {
      kind: rec["kind"],
      scope: rec["scope"],
      title: rec["title"],
      content_chars: content.length,
      content_preview: content.slice(0, 240),
      source_session: rec["source_session"],
    };
  }
  if (method === "PATCH" && path.startsWith("/v1/memories/")) {
    const content = typeof rec["content"] === "string" ? rec["content"] : undefined;
    return {
      title: rec["title"],
      ...(content !== undefined ? { content_chars: content.length, content_preview: content.slice(0, 240) } : {}),
      reason: rec["reason"],
      expected_updated_at: rec["expected_updated_at"],
    };
  }
  if (method === "DELETE" && path.startsWith("/v1/memories/")) {
    return { reason: rec["reason"] };
  }
  if (path.startsWith("/v1/writer-lease")) {
    return { owner: rec["owner"], ttl_ms: rec["ttl_ms"] };
  }
  return undefined;
}

function summarizeLiteMemHttpResponse(
  method: string,
  path: string,
  statusCode: number,
  bodyObj: unknown,
): Record<string, unknown> | undefined {
  const rec = asRecord(bodyObj);
  if (!rec) return undefined;
  if (statusCode >= 400) {
    return { error: rec["error"] ?? rec["message"] ?? rec };
  }
  if (path.startsWith("/v1/bootstrap")) {
    const prefs = Array.isArray(rec["preferences"]) ? rec["preferences"] : [];
    const titleMap = Array.isArray(rec["title_map"]) ? rec["title_map"] : [];
    return {
      scope: rec["scope"],
      preferences_count: prefs.length,
      preference_ids: prefs
        .map((p) => asRecord(p)?.["id"])
        .filter((id): id is string => typeof id === "string"),
      title_map_count: titleMap.length,
    };
  }
  if (path.startsWith("/v1/recall") || path.startsWith("/v1/search")) {
    const results = Array.isArray(rec["memories"])
      ? rec["memories"]
      : Array.isArray(rec["results"])
        ? rec["results"]
        : [];
    return {
      count: results.length,
      ids: results
        .map((m) => asRecord(m)?.["id"])
        .filter((id): id is string => typeof id === "string"),
      top_scores: results
        .slice(0, 5)
        .map((m) => asRecord(m)?.["score"])
        .filter((s): s is number => typeof s === "number"),
    };
  }
  if (path.startsWith("/v1/watch-candidates")) {
    return {
      unsurfaced_count: rec["unsurfaced_count"],
      total_active: rec["total_active"],
    };
  }
  if (path.startsWith("/v1/memories")) {
    const mem = asRecord(rec["memory"]);
    return {
      id: rec["id"] ?? mem?.["id"],
      action: rec["action"] ?? method,
      deduped: rec["deduped"],
      status: mem?.["status"] ?? rec["status"],
    };
  }
  if (path.startsWith("/v1/writer-lease")) {
    return {
      acquired: rec["acquired"],
      renewed: rec["renewed"],
      released: rec["released"],
      holder_owner: rec["holder_owner"] ?? rec["owner"],
    };
  }
  return undefined;
}

/**
 * Transparent local HTTP telemetry proxy between DSH's LiteMem adapter and `litemem serve`.
 * Forwards every request/response verbatim without altering LiteMem production behavior,
 * while logging compact structured API call records for post-hoc Watcher read/write audits.
 */
export class LiteMemHttpTelemetryProxy {
  private readonly upstreamUrl: URL;
  private server: http.Server | null = null;
  private events: LiteMemHttpEvent[] = [];
  private taskId = "";
  private turnIndex = 0;
  url: string | null = null;

  constructor(upstreamBaseUrl: string) {
    this.upstreamUrl = new URL(upstreamBaseUrl);
  }

  setContext(taskId: string, turnIndex: number): void {
    this.taskId = taskId;
    this.turnIndex = turnIndex;
  }

  drainEvents(): LiteMemHttpEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      const started = Date.now();
      const method = req.method ?? "GET";
      const path = req.url ?? "/";
      const taskId = this.taskId;
      const turnIndex = this.turnIndex;

      const reqChunks: Buffer[] = [];
      req.on("data", (chunk: Buffer | string) => {
        reqChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      });

      req.on("end", () => {
        const reqBody = Buffer.concat(reqChunks);
        const forwardHeaders: http.OutgoingHttpHeaders = { ...req.headers };
        forwardHeaders["host"] = this.upstreamUrl.host;
        delete forwardHeaders["connection"];
        delete forwardHeaders["transfer-encoding"];
        if (reqBody.length > 0) {
          forwardHeaders["content-length"] = String(reqBody.byteLength);
        }

        const upReq = http.request(
          {
            protocol: this.upstreamUrl.protocol,
            hostname: this.upstreamUrl.hostname,
            port: this.upstreamUrl.port,
            method,
            path,
            headers: forwardHeaders,
          },
          (upRes) => {
            const statusCode = upRes.statusCode ?? 502;
            const resChunks: Buffer[] = [];
            res.writeHead(statusCode, upRes.headers);

            upRes.on("data", (chunk: Buffer | string) => {
              const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
              resChunks.push(buf);
              res.write(buf);
            });
            upRes.on("end", () => {
              res.end();
              const resText = decodeContentEncoding(
                Buffer.concat(resChunks),
                upRes.headers["content-encoding"],
              );
              const reqObj = reqBody.length > 0 ? safeJsonParse(reqBody.toString("utf8")) : undefined;
              const resObj = resText.length > 0 ? safeJsonParse(resText) : undefined;
              this.events.push({
                ts: new Date().toISOString(),
                taskId,
                turnIndex,
                method,
                path,
                statusCode,
                durationMs: Date.now() - started,
                ...(reqObj !== undefined
                  ? { requestSummary: summarizeLiteMemHttpRequest(method, path, reqObj) }
                  : {}),
                ...(resObj !== undefined
                  ? { responseSummary: summarizeLiteMemHttpResponse(method, path, statusCode, resObj) }
                  : {}),
              });
            });
          },
        );

        upReq.on("error", (err) => {
          this.events.push({
            ts: new Date().toISOString(),
            taskId,
            turnIndex,
            method,
            path,
            statusCode: 502,
            durationMs: Date.now() - started,
            error: err.message,
          });
          if (!res.headersSent) {
            res.writeHead(502, { "content-type": "application/json" });
          }
          res.end(JSON.stringify({ error: `LiteMem proxy error: ${err.message}` }));
        });

        res.on("close", () => {
          if (!res.writableEnded) upReq.destroy();
        });

        if (reqBody.length > 0) upReq.write(reqBody);
        upReq.end();
      });
    });

    await new Promise<void>((resolveStart, rejectStart) => {
      this.server!.once("error", rejectStart);
      this.server!.listen(0, "127.0.0.1", () => resolveStart());
    });
    const addr = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${addr.port}`;
    return this.url;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.url = null;
    await new Promise<void>((resolveClose) => {
      srv.close(() => resolveClose());
    });
  }
}

export interface ParsedShadowResponse {
  readonly finishReason: string | null;
  readonly toolCalls: readonly ShadowWatcherToolCall[];
  readonly assistantText: string;
  readonly selectedIds: readonly string[] | null;
  readonly sseChunksParsed: number;
  readonly sawDone: boolean;
  readonly sawTerminalEvent: boolean;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly totalTokens: number;
  };
}

function parseSelectedIdsFromText(text: string): string[] | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  const parsed = asRecord(safeJsonParse(candidate.slice(start, end + 1)));
  if (!parsed || !Array.isArray(parsed["selected_ids"])) return null;
  return parsed["selected_ids"].filter((x): x is string => typeof x === "string");
}

function finalizeToolCalls(
  rawCalls: ReadonlyArray<{ name: string; arguments: string }>,
): ShadowWatcherToolCall[] {
  return rawCalls.map((c) => {
    const parsed = asRecord(safeJsonParse(c.arguments));
    return {
      name: c.name,
      arguments: c.arguments,
      ...(parsed ? { parsedArgs: parsed } : {}),
    };
  });
}

/**
 * Parse either SSE (`text/event-stream`) or JSON (`application/json`) OpenAI Chat Completions
 * responses produced by the Parallel Shadow Memory Agent.
 */
export function parseShadowLlmResponse(
  contentType: string,
  rawText: string,
  mode: ShadowWatcherLlmEvent["mode"],
): ParsedShadowResponse {
  let finishReason: string | null = null;
  let assistantText = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let totalTokens = 0;
  let sseChunksParsed = 0;
  let sawDone = false;
  let sawTerminalEvent = false;

  const isSse =
    contentType.toLowerCase().includes("text/event-stream") ||
    /^\s*(?:data:|event:|:)/u.test(rawText);
  const toolAccum = new Map<number, { name: string; arguments: string }>();

  if (isSse) {
    for (const rawLine of rawText.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payloadStr = line.slice(5).trim();
      if (!payloadStr) continue;
      if (payloadStr === "[DONE]") {
        sawDone = true;
        sawTerminalEvent = true;
        continue;
      }
      const chunk = asRecord(safeJsonParse(payloadStr));
      if (!chunk) continue;
      sseChunksParsed += 1;

      if (chunk["type"] === "response.completed") {
        sawTerminalEvent = true;
        const resp = asRecord(chunk["response"]);
        const respUsage = asRecord(resp?.["usage"]);
        if (respUsage) {
          if (typeof respUsage["input_tokens"] === "number") inputTokens = respUsage["input_tokens"];
          if (typeof respUsage["output_tokens"] === "number") outputTokens = respUsage["output_tokens"];
          if (typeof respUsage["total_tokens"] === "number") totalTokens = respUsage["total_tokens"];
          const inDetails = asRecord(respUsage["input_tokens_details"]);
          if (inDetails && typeof inDetails["cached_tokens"] === "number") {
            cacheReadTokens = inDetails["cached_tokens"];
          }
        }
        if (finishReason === null && typeof resp?.["status"] === "string") {
          finishReason = resp["status"] === "completed" ? "stop" : resp["status"];
        }
      }

      const u = asRecord(chunk["usage"]);
      if (u) {
        if (typeof u["prompt_tokens"] === "number") inputTokens = u["prompt_tokens"];
        if (typeof u["completion_tokens"] === "number") outputTokens = u["completion_tokens"];
        if (typeof u["total_tokens"] === "number") totalTokens = u["total_tokens"];
        const details = asRecord(u["prompt_tokens_details"]);
        if (details && typeof details["cached_tokens"] === "number") {
          cacheReadTokens = details["cached_tokens"];
        }
      }

      const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : [];
      const first = asRecord(choices[0]);
      if (!first) continue;
      if (typeof first["finish_reason"] === "string" && first["finish_reason"].length > 0) {
        // Record finish_reason, but do NOT mark sawTerminalEvent here: OpenAI-compatible SSE
        // streams with stream_options.include_usage=true emit a separate trailing usage chunk
        // followed by [DONE], so aborting right after finish_reason is still a mid-stream abort.
        finishReason = first["finish_reason"];
      }
      const delta = asRecord(first["delta"]);
      if (!delta) continue;
      if (typeof delta["content"] === "string") {
        assistantText += delta["content"];
      }
      if (Array.isArray(delta["tool_calls"])) {
        for (const tcRaw of delta["tool_calls"]) {
          const tc = asRecord(tcRaw);
          if (!tc) continue;
          const idx = typeof tc["index"] === "number" ? tc["index"] : 0;
          const fn = asRecord(tc["function"]);
          const entry = toolAccum.get(idx) ?? { name: "", arguments: "" };
          if (fn && typeof fn["name"] === "string") entry.name += fn["name"];
          if (fn && typeof fn["arguments"] === "string") entry.arguments += fn["arguments"];
          toolAccum.set(idx, entry);
        }
      }
    }
  } else {
    const obj = asRecord(safeJsonParse(rawText));
    if (obj) {
      const u = asRecord(obj["usage"]);
      if (u) {
        if (typeof u["prompt_tokens"] === "number") inputTokens = u["prompt_tokens"];
        if (typeof u["completion_tokens"] === "number") outputTokens = u["completion_tokens"];
        if (typeof u["total_tokens"] === "number") totalTokens = u["total_tokens"];
        const details = asRecord(u["prompt_tokens_details"]);
        if (details && typeof details["cached_tokens"] === "number") {
          cacheReadTokens = details["cached_tokens"];
        }
      }
      const choices = Array.isArray(obj["choices"]) ? obj["choices"] : [];
      const first = asRecord(choices[0]);
      if (first) {
        if (typeof first["finish_reason"] === "string" && first["finish_reason"].length > 0) {
          finishReason = first["finish_reason"];
          sawTerminalEvent = true;
        }
        const msg = asRecord(first["message"]);
        if (msg) {
          assistantText = extractTextFromMessageContent(msg["content"]);
          if (Array.isArray(msg["tool_calls"])) {
            msg["tool_calls"].forEach((tcRaw, idx) => {
              const tc = asRecord(tcRaw);
              const fn = asRecord(tc?.["function"]);
              if (fn && typeof fn["name"] === "string") {
                toolAccum.set(idx, {
                  name: fn["name"],
                  arguments: typeof fn["arguments"] === "string" ? fn["arguments"] : "",
                });
              }
            });
          }
        }
      }
    }
  }

  const orderedCalls = [...toolAccum.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v)
    .filter((v) => v.name.length > 0);
  const toolCalls = finalizeToolCalls(orderedCalls);
  const selectedIds =
    mode === "WATCH" && toolCalls.length === 0 ? parseSelectedIdsFromText(assistantText) : null;

  return {
    finishReason,
    toolCalls,
    assistantText: assistantText.slice(0, 4000),
    selectedIds,
    sseChunksParsed,
    sawDone,
    sawTerminalEvent,
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      totalTokens: totalTokens || inputTokens + outputTokens,
    },
  };
}

/**
 * Transparent local HTTP proxy between DSH (`github-copilot-live` baseURL) and upstream
 * (`http://localhost:4141/v1`).
 * - Main-agent requests are forwarded completely untouched (raw body + raw response stream).
 * - Parallel Shadow Memory Agent requests (detected via system prompt marker) are likewise
 *   forwarded completely untouched while teeing a copy to log `[WATCH]` / `[EXTRACT]` /
 *   `[COMPACTION]` triggers, rounds, tool calls, selected IDs, latencies, and token usage.
 */
export class ShadowLlmTelemetryProxy {
  private readonly upstreamBase: URL;
  private server: http.Server | null = null;
  private events: ShadowWatcherLlmEvent[] = [];
  private taskId = "";
  private turnIndex = 0;
  private triggerCounters: Record<"WATCH" | "EXTRACT" | "COMPACTION" | "UNKNOWN", number> = {
    WATCH: 0,
    EXTRACT: 0,
    COMPACTION: 0,
    UNKNOWN: 0,
  };
  private roundCounters: Record<"WATCH" | "EXTRACT" | "COMPACTION" | "UNKNOWN", number> = {
    WATCH: 0,
    EXTRACT: 0,
    COMPACTION: 0,
    UNKNOWN: 0,
  };
  baseUrl: string | null = null;

  constructor(upstreamBaseUrl: string) {
    this.upstreamBase = new URL(upstreamBaseUrl.replace(/\/+$/u, ""));
  }

  setContext(taskId: string, turnIndex: number): void {
    if (taskId !== this.taskId) {
      this.triggerCounters = { WATCH: 0, EXTRACT: 0, COMPACTION: 0, UNKNOWN: 0 };
      this.roundCounters = { WATCH: 0, EXTRACT: 0, COMPACTION: 0, UNKNOWN: 0 };
    }
    this.taskId = taskId;
    this.turnIndex = turnIndex;
  }

  drainEvents(): ShadowWatcherLlmEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  private detectShadowRequest(
    rawBody: Buffer,
  ): {
    mode: ShadowWatcherLlmEvent["mode"];
    triggerIndex: number;
    roundIndex: number;
    model: string;
    reasoningEffort: string | null;
    messageCount: number;
  } | null {
    // Fast pre-check before JSON parsing so Main Agent requests pay near-zero overhead.
    if (!rawBody.includes(SHADOW_SYSTEM_MARKER)) {
      return null;
    }
    const parsed = asRecord(safeJsonParse(rawBody.toString("utf8")));
    if (!parsed || !Array.isArray(parsed["messages"])) {
      return null;
    }

    const messages = parsed["messages"];
    const firstMsg = asRecord(messages[0]);
    const sysText =
      firstMsg && (firstMsg["role"] === "system" || firstMsg["role"] === "developer")
        ? extractTextFromMessageContent(firstMsg["content"])
        : "";
    if (!sysText.includes(SHADOW_SYSTEM_MARKER)) {
      return null;
    }

    let mode: ShadowWatcherLlmEvent["mode"] = "UNKNOWN";
    if (sysText.includes(SHADOW_COMPACTION_MARKER)) {
      mode = "COMPACTION";
    } else {
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = asRecord(messages[i]);
        if (m?.["role"] !== "user") continue;
        const userText = extractTextFromMessageContent(m["content"]).trimEnd();
        if (userText.endsWith("[WATCH]") || userText.includes("\n[WATCH]")) {
          mode = "WATCH";
        } else if (userText.endsWith("[EXTRACT]") || userText.includes("\n[EXTRACT]")) {
          mode = "EXTRACT";
        }
        break;
      }
    }

    const lastMsg = asRecord(messages[messages.length - 1]);
    const isNewTrigger = lastMsg?.["role"] !== "tool" || this.triggerCounters[mode] === 0;
    if (isNewTrigger) {
      this.triggerCounters[mode] += 1;
      this.roundCounters[mode] = 1;
    } else {
      this.roundCounters[mode] += 1;
    }

    const reasoningObj = asRecord(parsed["reasoning"]);
    const effort =
      typeof parsed["reasoning_effort"] === "string"
        ? parsed["reasoning_effort"]
        : typeof reasoningObj?.["effort"] === "string"
          ? reasoningObj["effort"]
          : null;

    return {
      mode,
      triggerIndex: this.triggerCounters[mode],
      roundIndex: this.roundCounters[mode],
      model: typeof parsed["model"] === "string" ? parsed["model"] : "unknown",
      reasoningEffort: effort,
      messageCount: messages.length,
    };
  }

  async start(): Promise<string> {
    const isHttps = this.upstreamBase.protocol === "https:";
    const transport = isHttps ? https : http;
    const basePath = this.upstreamBase.pathname.replace(/\/+$/u, "");

    this.server = http.createServer((req, res) => {
      const started = Date.now();
      const method = req.method ?? "GET";
      const reqUrlPath = req.url ?? "/";
      const taskId = this.taskId;
      const turnIndex = this.turnIndex;

      const reqChunks: Buffer[] = [];
      req.on("data", (chunk: Buffer | string) => {
        reqChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      });

      req.on("end", () => {
        const reqBody = Buffer.concat(reqChunks);
        const shadowMeta =
          method === "POST" && reqUrlPath.includes("chat/completions")
            ? this.detectShadowRequest(reqBody)
            : null;

        const forwardHeaders: http.OutgoingHttpHeaders = { ...req.headers };
        forwardHeaders["host"] = this.upstreamBase.host;
        delete forwardHeaders["connection"];
        delete forwardHeaders["transfer-encoding"];
        if (reqBody.length > 0) {
          forwardHeaders["content-length"] = String(reqBody.byteLength);
        }

        let finalized = false;
        let receivedStatusCode: number | null = null;
        let responseContentType = "";
        let responseDecoder: IncrementalResponseDecoder | null = null;

        const finalizeShadowEventOnce = (opts: {
          aborted: boolean;
          closeReason: ShadowLlmCloseReason;
          statusCode?: number;
          error?: string;
        }): void => {
          if (!shadowMeta || finalized) return;
          finalized = true;

          const rawResText = responseDecoder ? responseDecoder.decodeCurrentText() : "";
          responseDecoder?.dispose();
          responseDecoder = null;
          const parsed =
            rawResText.length > 0
              ? parseShadowLlmResponse(responseContentType, rawResText, shadowMeta.mode)
              : {
                  finishReason: null,
                  toolCalls: [],
                  assistantText: "",
                  selectedIds: null,
                  sseChunksParsed: 0,
                  sawDone: false,
                  sawTerminalEvent: false,
                  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
                };

          let effectiveAborted = opts.aborted;
          let effectiveCloseReason: ShadowLlmCloseReason = opts.closeReason;
          if (parsed.sawDone || parsed.sawTerminalEvent) {
            if (effectiveCloseReason === "client_aborted") {
              effectiveAborted = false;
              effectiveCloseReason = "client_close_after_done";
            } else if (effectiveCloseReason === "upstream_aborted") {
              effectiveAborted = false;
              effectiveCloseReason = "completed";
            }
          }

          const latencyMs = Date.now() - started;
          const finalStatusCode =
            opts.statusCode ?? receivedStatusCode ?? (effectiveAborted ? 0 : 502);
          const finalError =
            opts.error ?? (finalStatusCode >= 400 ? rawResText.slice(0, 500) : undefined);

          this.events.push({
            ts: new Date().toISOString(),
            taskId,
            turnIndex,
            mode: shadowMeta.mode,
            purpose: shadowMeta.mode,
            triggerIndex: shadowMeta.triggerIndex,
            roundIndex: shadowMeta.roundIndex,
            round: shadowMeta.roundIndex,
            model: shadowMeta.model,
            reasoningEffort: shadowMeta.reasoningEffort,
            messageCount: shadowMeta.messageCount,
            requestBytes: reqBody.byteLength,
            statusCode: finalStatusCode,
            durationMs: latencyMs,
            latencyMs,
            aborted: effectiveAborted,
            closeReason: effectiveCloseReason,
            sseChunksParsed: parsed.sseChunksParsed,
            finishReason: parsed.finishReason,
            toolCalls: parsed.toolCalls,
            assistantText: parsed.assistantText,
            selectedIds: parsed.selectedIds,
            usage: parsed.usage,
            ...(finalError !== undefined ? { error: finalError } : {}),
          });
        };

        res.on("error", () => {
          // Ignore client socket write errors on premature disconnect; handled via res.on("close").
        });

        const upReq = transport.request(
          {
            protocol: this.upstreamBase.protocol,
            hostname: this.upstreamBase.hostname,
            port: this.upstreamBase.port || (isHttps ? 443 : 80),
            method,
            path: reqUrlPath,
            headers: forwardHeaders,
          },
          (upRes) => {
            const statusCode = upRes.statusCode ?? 502;
            receivedStatusCode = statusCode;
            responseContentType = String(upRes.headers["content-type"] ?? "");
            if (!res.destroyed && !res.writableEnded) {
              res.writeHead(statusCode, upRes.headers);
            }

            if (!shadowMeta) {
              // Fast pass-through for Main Agent traffic: zero extra buffering or parsing.
              upRes.pipe(res);
              return;
            }

            responseDecoder = new IncrementalResponseDecoder(upRes.headers["content-encoding"]);

            upRes.on("data", (chunk: Buffer | string) => {
              const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
              responseDecoder?.push(buf);
              if (!res.destroyed && !res.writableEnded) {
                res.write(buf);
              }
            });
            upRes.on("end", () => {
              if (!res.destroyed && !res.writableEnded) {
                res.end();
              }
              finalizeShadowEventOnce({
                aborted: false,
                closeReason: "completed",
                statusCode,
              });
            });
            upRes.on("aborted", () => {
              finalizeShadowEventOnce({
                aborted: true,
                closeReason: "upstream_aborted",
                statusCode,
              });
              if (!res.destroyed && !res.writableEnded) {
                res.end();
              }
            });
            upRes.on("error", (err) => {
              finalizeShadowEventOnce({
                aborted: true,
                closeReason: "upstream_error",
                statusCode,
                error: err.message,
              });
              if (!res.destroyed && !res.writableEnded) {
                res.end();
              }
            });
            upRes.on("close", () => {
              if (!finalized) {
                finalizeShadowEventOnce({
                  aborted: true,
                  closeReason: "upstream_aborted",
                  statusCode,
                });
              }
            });
          },
        );

        upReq.on("error", (err) => {
          finalizeShadowEventOnce({
            aborted: false,
            closeReason: "upstream_error",
            statusCode: receivedStatusCode ?? 502,
            error: err.message,
          });
          if (!res.destroyed && !res.writableEnded) {
            if (!res.headersSent) {
              res.writeHead(502, { "content-type": "application/json" });
            }
            res.end(JSON.stringify({ error: `LLM telemetry proxy error: ${err.message}` }));
          }
        });

        res.on("close", () => {
          if (!res.writableEnded) {
            finalizeShadowEventOnce({
              aborted: true,
              closeReason: "client_aborted",
            });
            upReq.destroy();
          }
        });

        if (reqBody.length > 0) upReq.write(reqBody);
        upReq.end();
      });
    });

    await new Promise<void>((resolveStart, rejectStart) => {
      this.server!.once("error", rejectStart);
      this.server!.listen(0, "127.0.0.1", () => resolveStart());
    });
    const addr = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${addr.port}${basePath}`;
    return this.baseUrl;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.baseUrl = null;
    await new Promise<void>((resolveClose) => {
      srv.close(() => resolveClose());
    });
  }
}

export function computeLiteMemDbDiff(
  before: LiteMemDbSnapshot,
  after: LiteMemDbSnapshot,
): LiteMemDbDiff {
  const beforeMap = new Map<string, LiteMemMemoryRecord>(
    before.activeMemories.map((m) => [m.id, m]),
  );
  const afterMap = new Map<string, LiteMemMemoryRecord>(
    after.activeMemories.map((m) => [m.id, m]),
  );

  const created: LiteMemMemoryRecord[] = [];
  const updated: Array<{ id: string; before: LiteMemMemoryRecord; after: LiteMemMemoryRecord }> = [];
  const deleted: LiteMemMemoryRecord[] = [];

  for (const [id, afterMem] of afterMap) {
    const prev = beforeMap.get(id);
    if (!prev) {
      created.push(afterMem);
    } else if (
      prev.updated_at !== afterMem.updated_at ||
      prev.title !== afterMem.title ||
      prev.content !== afterMem.content ||
      prev.kind !== afterMem.kind ||
      prev.scope !== afterMem.scope
    ) {
      updated.push({ id, before: prev, after: afterMem });
    }
  }

  for (const [id, prev] of beforeMap) {
    if (!afterMap.has(id)) {
      deleted.push(prev);
    }
  }

  return { created, updated, deleted };
}

export function summarizeHttpEvents(events: readonly LiteMemHttpEvent[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const ev of events) {
    // Collapse `/v1/memories/<id>` into `/v1/memories/:id` for clean aggregation
    const normalizedPath = ev.path
      .split("?")[0]!
      .replace(/^\/v1\/memories\/[^/]+$/u, "/v1/memories/:id");
    const key = `${ev.method} ${normalizedPath}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

export function summarizeShadowEvents(events: readonly ShadowWatcherLlmEvent[]): ShadowWatcherSummary {
  const watchTriggers = new Set<number>();
  const extractTriggers = new Set<number>();
  let watchRounds = 0;
  let watchSearchCalls = 0;
  let watchNonEmptySelections = 0;
  const watchSelectedIds = new Set<string>();
  let watchErrors = 0;
  let extractRounds = 0;
  let extractSearchCalls = 0;
  let extractCreateCalls = 0;
  let extractUpdateCalls = 0;
  let extractDeleteCalls = 0;
  let extractErrors = 0;
  let compactionCalls = 0;
  let totalDurationMs = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let totalTokens = 0;

  for (const ev of events) {
    totalDurationMs += ev.durationMs;
    inputTokens += ev.usage.inputTokens;
    outputTokens += ev.usage.outputTokens;
    cacheReadTokens += ev.usage.cacheReadTokens;
    totalTokens += ev.usage.totalTokens;

    if (ev.mode === "WATCH") {
      watchTriggers.add(ev.triggerIndex);
      watchRounds += 1;
      if (ev.statusCode >= 400 || ev.error) watchErrors += 1;
      for (const tc of ev.toolCalls) {
        if (tc.name === "memory_search") watchSearchCalls += 1;
      }
      if (ev.selectedIds && ev.selectedIds.length > 0) {
        watchNonEmptySelections += 1;
        for (const id of ev.selectedIds) watchSelectedIds.add(id);
      }
    } else if (ev.mode === "EXTRACT") {
      extractTriggers.add(ev.triggerIndex);
      extractRounds += 1;
      if (ev.statusCode >= 400 || ev.error) extractErrors += 1;
      for (const tc of ev.toolCalls) {
        if (tc.name === "memory_search") extractSearchCalls += 1;
        else if (tc.name === "memory_create") extractCreateCalls += 1;
        else if (tc.name === "memory_update") extractUpdateCalls += 1;
        else if (tc.name === "memory_delete") extractDeleteCalls += 1;
      }
    } else if (ev.mode === "COMPACTION") {
      compactionCalls += 1;
    }
  }

  return {
    watchTriggers: watchTriggers.size,
    watchRounds,
    watchSearchCalls,
    watchNonEmptySelections,
    watchSelectedIds: [...watchSelectedIds],
    watchErrors,
    extractTriggers: extractTriggers.size,
    extractRounds,
    extractSearchCalls,
    extractCreateCalls,
    extractUpdateCalls,
    extractDeleteCalls,
    extractErrors,
    compactionCalls,
    totalDurationMs,
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      totalTokens,
    },
  };
}
