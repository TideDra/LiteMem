import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import zlib from "node:zlib";
import {
  buildFtsQuery,
  extractQuerySegments,
  tokenizeForFts,
} from "../../src/tokenizer.ts";
import { estimateShadowTextTokens } from "./shadow-session.ts";

export const SESSION_SEARCH_SCHEMA_VERSION = 1;
export const DEFAULT_SESSION_SEARCH_MAX_TOKENS = 3500;
export const MIN_SESSION_SEARCH_MAX_TOKENS = 200;
export const MAX_SESSION_SEARCH_MAX_TOKENS = 16000;
export const DEFAULT_SESSION_SEARCH_SYNC_BUDGET_MS = 2500;

const DEFAULT_DISCOVERY_LIMIT = 3;
const MAX_DISCOVERY_LIMIT = 8;
const DEFAULT_BROWSE_LIMIT = 10;
const MAX_BROWSE_LIMIT = 30;
const DEFAULT_DISCOVERY_WINDOW = 4;
const DEFAULT_SCROLL_WINDOW = 5;
const MAX_WINDOW = 20;

const MAX_STORED_USER_ASSISTANT_CHARS = 32_000;
const MAX_STORED_TOOL_RESULT_CHARS = 12_000;
const MAX_STORED_TOOL_CALL_ARGS_CHARS = 2_048;
const MAX_TITLE_CHARS = 200;
const MAX_PREVIEW_CHARS = 180;
const MAX_ECHOED_QUERY_CHARS = 120;
const MAX_ECHOED_SESSION_ID_CHARS = 120;
const DEFAULT_SNIPPET_CHARS = 220;
const DEFAULT_NEIGHBOR_MAX_TOKENS = 220;
const DEFAULT_BOOKEND_MAX_TOKENS = 160;
const DEFAULT_ANCHOR_MAX_TOKENS = 700;

const SESSION_SEARCH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS indexed_sessions (
  session_id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL UNIQUE,
  mtime_ms INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  cwd TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT '',
  agent_preset TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  preview TEXT NOT NULL DEFAULT '',
  content_indexed INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_indexed_sessions_updated
  ON indexed_sessions (origin, updated_at DESC, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_indexed_sessions_file
  ON indexed_sessions (file_path);

CREATE TABLE IF NOT EXISTS session_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES indexed_sessions(session_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  turn INTEGER NOT NULL DEFAULT 0,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  tool_name TEXT NOT NULL DEFAULT '',
  timestamp INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL,
  raw_length INTEGER NOT NULL DEFAULT 0,
  UNIQUE(session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_session_messages_session_seq
  ON session_messages (session_id, seq);

CREATE INDEX IF NOT EXISTS idx_session_messages_session_role
  ON session_messages (session_id, role, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS session_messages_fts USING fts5(
  message_id UNINDEXED,
  session_id UNINDEXED,
  title,
  content,
  tokenize = 'unicode61 remove_diacritics 2'
);
`;

export type SessionMessageRole = "user" | "assistant" | "tool";
export type SessionSearchDetail = "auto" | "full" | "compact";
export type SessionSearchShape = "discovery" | "scroll" | "read" | "browse";

export interface SessionSearchParams {
  query?: string;
  session_id?: string;
  around_seq?: number;
  around_message_id?: number;
  window?: number;
  workspace?: string;
  role?: SessionMessageRole;
  since?: string | number;
  until?: string | number;
  limit?: number;
  detail?: SessionSearchDetail;
  max_tokens?: number;
  include_current?: boolean;
  include_subagents?: boolean;
}

export interface SessionSearchIndexStatus {
  indexed_sessions: number;
  pending_sessions: number;
  syncing: boolean;
}

export interface SessionSearchMessageView {
  id: number;
  seq: number;
  turn: number;
  role: SessionMessageRole;
  tool_name?: string;
  timestamp: number;
  content: string;
  raw_length: number;
  cropped?: boolean;
  crop_offset?: number;
}

export interface SessionSearchSessionMeta {
  session_id: string;
  title: string;
  cwd: string;
  origin: string;
  agent_preset?: string;
  started_at: number;
  updated_at: number;
  message_count: number;
  preview?: string;
}

export interface SessionSearchDiscoveryItem {
  session_id: string;
  title: string;
  cwd: string;
  origin: string;
  started_at: number;
  updated_at: number;
  message_count: number;
  score: number;
  detail: "full" | "compact";
  snippet: string;
  anchor_seq: number;
  anchor_message_id: number;
  anchor?: SessionSearchMessageView;
  neighbors?: SessionSearchMessageView[];
  bookend_start?: SessionSearchMessageView[];
  bookend_end?: SessionSearchMessageView[];
}

export interface SessionSearchDiscoveryResponse {
  shape: "discovery";
  query: string;
  results: SessionSearchDiscoveryItem[];
  estimated_tokens: number;
  max_tokens: number;
  truncated: boolean;
  index_status: SessionSearchIndexStatus;
}

export interface SessionSearchScrollResponse {
  shape: "scroll";
  session_id: string;
  found: boolean;
  session?: SessionSearchSessionMeta;
  anchor_seq?: number;
  anchor_message_id?: number;
  messages: SessionSearchMessageView[];
  messages_before: number;
  messages_after: number;
  estimated_tokens: number;
  max_tokens: number;
  truncated: boolean;
  index_status: SessionSearchIndexStatus;
}

export interface SessionSearchReadResponse {
  shape: "read";
  session_id: string;
  found: boolean;
  session?: SessionSearchSessionMeta;
  messages: SessionSearchMessageView[];
  omitted_messages: number;
  estimated_tokens: number;
  max_tokens: number;
  truncated: boolean;
  index_status: SessionSearchIndexStatus;
}

export interface SessionSearchBrowseResponse {
  shape: "browse";
  sessions: SessionSearchSessionMeta[];
  total_indexed_sessions: number;
  estimated_tokens: number;
  max_tokens: number;
  truncated: boolean;
  index_status: SessionSearchIndexStatus;
}

export type SessionSearchResponse =
  | SessionSearchDiscoveryResponse
  | SessionSearchScrollResponse
  | SessionSearchReadResponse
  | SessionSearchBrowseResponse;

export interface SessionSearchIndexOptions {
  sessionsDir: string;
  dbPath: string;
  defaultMaxTokens?: number;
  syncBudgetMs?: number;
  log?: (message: string) => void;
}

export function resolveDefaultSessionSearchDbPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env["LITEMEM_SESSION_SEARCH_DB_PATH"]?.trim();
  if (explicit) return explicit;
  const xdgCache = env["XDG_CACHE_HOME"]?.trim();
  const cacheRoot = xdgCache && xdgCache.length > 0 ? xdgCache : path.join(os.homedir(), ".cache");
  return path.join(cacheRoot, "litemem", "sessions-fts.sqlite");
}

export function resolveDefaultSessionsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env["LITEMEM_DSH_SESSIONS_DIR"]?.trim();
  if (explicit) return explicit;
  const dshHome = env["DSH_HOME"]?.trim();
  const homeRoot = dshHome && dshHome.length > 0 ? dshHome : path.join(os.homedir(), ".dsh");
  return path.join(homeRoot, "sessions");
}

// ---------------------------------------------------------------------------
// Deterministic Secret Redaction
// ---------------------------------------------------------------------------

const PEM_PRIVATE_KEY_FULL_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_PRIVATE_KEY_TRUNCATED_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,4096}/g;
const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi;
const SK_API_KEY_RE =
  /(?<![A-Za-z0-9_-])sk-(?:ant-|proj-|live_|test_|svcacct-)?[A-Za-z0-9_-]{16,}/g;
const GITHUB_CLASSIC_TOKEN_RE =
  /(?<![A-Za-z0-9_])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g;
const GITHUB_PAT_RE = /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/g;
const AWS_KEY_ID_RE = /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])/g;
const URL_USERINFO_PASSWORD_RE =
  /([a-z][a-z0-9+.-]{0,19}:\/\/[^\/\s:@]+:)([^\/\s@]+)(@)/gi;
const SLACK_TOKEN_RE = /(?<![A-Za-z0-9-])xox[baprs]-[A-Za-z0-9-]{16,}/g;
const JWT_TOKEN_RE =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
const REDACTED_PLACEHOLDER_RE = /\[REDACTED(?:_[A-Z0-9_]+)?\]/g;

/**
 * Deterministically redact common credential/secret patterns before indexing
 * AND before returning snippets/messages.
 */
export function redactSecrets(text: string): string {
  if (!text) return "";
  let out = text;
  if (out.includes("PRIVATE KEY")) {
    out = out.replace(PEM_PRIVATE_KEY_FULL_RE, "[REDACTED_PRIVATE_KEY]");
    out = out.replace(PEM_PRIVATE_KEY_TRUNCATED_RE, "[REDACTED_PRIVATE_KEY]");
  }
  if (out.includes("Bearer") || out.includes("bearer") || out.includes("BEARER")) {
    out = out.replace(BEARER_TOKEN_RE, "$1[REDACTED]");
  } else if (/[Bb][Ee][Aa][Rr][Ee][Rr]\s/.test(out)) {
    out = out.replace(BEARER_TOKEN_RE, "$1[REDACTED]");
  }
  if (out.includes("sk-")) {
    out = out.replace(SK_API_KEY_RE, "[REDACTED_SECRET]");
  }
  if (out.includes("gh")) {
    out = out.replace(GITHUB_CLASSIC_TOKEN_RE, "[REDACTED_GITHUB_TOKEN]");
  }
  if (out.includes("github_pat_")) {
    out = out.replace(GITHUB_PAT_RE, "[REDACTED_GITHUB_TOKEN]");
  }
  if (out.includes("AKIA") || out.includes("ASIA")) {
    out = out.replace(AWS_KEY_ID_RE, "[REDACTED_AWS_KEY]");
  }
  if (out.includes("://") && out.includes("@")) {
    out = out.replace(URL_USERINFO_PASSWORD_RE, "$1[REDACTED]$3");
  }
  if (out.includes("xox")) {
    out = out.replace(SLACK_TOKEN_RE, "[REDACTED_SECRET]");
  }
  if (out.includes("eyJ")) {
    out = out.replace(JWT_TOKEN_RE, "[REDACTED_JWT]");
  }
  return out;
}

// ---------------------------------------------------------------------------
// Source Denoising & Compact Storage
// ---------------------------------------------------------------------------

const INJECTED_XML_PATTERNS: readonly RegExp[] = [
  /<litemem-bootstrap\b[^>]*>[\s\S]*?<\/litemem-bootstrap>/gi,
  /<litemem-recall\b[^>]*>[\s\S]*?<\/litemem-recall>/gi,
  /<openviking-context\b[^>]*>[\s\S]*?<\/openviking-context>/gi,
  /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi,
  /<ADDITIONAL_METADATA\b[^>]*>[\s\S]*?<\/ADDITIONAL_METADATA>/gi,
];

const DATA_IMAGE_BASE64_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{32,}/gi;
const DATA_BINARY_BASE64_RE = /data:application\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{64,}/gi;

export function denoiseSessionText(raw: string): string {
  if (!raw) return "";
  let out = raw;
  for (const re of INJECTED_XML_PATTERNS) {
    out = out.replace(re, "");
  }
  out = out.replace(DATA_IMAGE_BASE64_RE, "[image omitted]");
  out = out.replace(DATA_BINARY_BASE64_RE, "[binary omitted]");
  out = out.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return out;
}

function capHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const markerTemplate = `\n...[truncated ${text.length} chars]...\n`;
  const avail = Math.max(32, maxChars - markerTemplate.length);
  const headLen = Math.floor(avail / 2);
  const tailLen = avail - headLen;
  const omitted = text.length - headLen - tailLen;
  const safeHeadEnd = adjustSurrogateEnd(text, headLen);
  const safeTailStart = adjustSurrogateStart(text, text.length - tailLen);
  return `${text.slice(0, safeHeadEnd)}\n...[truncated ${omitted} chars]...\n${text.slice(safeTailStart)}`;
}

function adjustSurrogateStart(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return Math.max(0, Math.min(text.length, idx));
  const code = text.charCodeAt(idx);
  // Low surrogate without its preceding high surrogate
  if (code >= 0xdc00 && code <= 0xdfff) {
    return Math.min(text.length, idx + 1);
  }
  return idx;
}

function adjustSurrogateEnd(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return Math.max(0, Math.min(text.length, idx));
  const prev = text.charCodeAt(idx - 1);
  // High surrogate at the cut boundary
  if (prev >= 0xd800 && prev <= 0xdbff) {
    return Math.max(0, idx - 1);
  }
  return idx;
}

function collapseSingleLine(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  const cut = adjustSurrogateEnd(single, Math.max(1, maxChars - 3));
  return `${single.slice(0, cut)}...`;
}

function extractVisibleTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    const type = typeof rec["type"] === "string" ? rec["type"] : "";
    // Strictly keep only visible text blocks; skip reasoning, thinking, images, encrypted signatures, tool-call blocks.
    if (type !== "text") continue;
    if (typeof rec["text"] === "string" && rec["text"].length > 0) {
      parts.push(rec["text"]);
    }
  }
  return parts.join("\n");
}

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    const type = typeof rec["type"] === "string" ? rec["type"] : "";
    if (
      type === "image" ||
      type === "image_url" ||
      type === "input_image" ||
      type === "audio" ||
      type === "video"
    ) {
      parts.push(`[${type} omitted]`);
      continue;
    }
    if (type === "text" && typeof rec["text"] === "string") {
      parts.push(rec["text"]);
    }
  }
  return parts.join("\n");
}

function formatToolCallArgs(rawArgs: unknown): string {
  if (rawArgs === undefined || rawArgs === null) return "";
  if (typeof rawArgs === "string") return rawArgs;
  try {
    return JSON.stringify(rawArgs);
  } catch {
    return "";
  }
}

interface ParsedSessionMeta {
  sessionId: string;
  cwd: string;
  title: string;
  origin: string;
  agentPreset: string;
  startedAt: number;
  updatedAt: number;
  preview: string;
}

interface ParsedSessionMessage {
  seq: number;
  turn: number;
  role: SessionMessageRole;
  toolName: string;
  timestamp: number;
  content: string;
  rawLength: number;
}

type ParseArchiveResult =
  | {
      ok: true;
      skippedSubagent: true;
      meta: ParsedSessionMeta;
      messages: [];
    }
  | {
      ok: true;
      skippedSubagent: false;
      meta: ParsedSessionMeta;
      messages: ParsedSessionMessage[];
    }
  | {
      ok: false;
      error: string;
    };

function deriveFallbackSessionId(filePath: string): string {
  const base = path.basename(filePath);
  if (base === "session.v4.jsonl.zstd" || base.startsWith("session.")) {
    const parent = path.basename(path.dirname(filePath));
    if (parent && parent !== "." && parent !== path.sep) return parent;
  }
  return base.replace(/\.jsonl\.zstd$/i, "").replace(/\.zstd$/i, "");
}

async function parseSessionArchiveFile(
  filePath: string,
  mtimeMs: number,
  options: { forceIndexSubagent: boolean; signal?: AbortSignal },
): Promise<ParseArchiveResult> {
  if (options.signal?.aborted) {
    return { ok: false, error: "aborted" };
  }

  return new Promise<ParseArchiveResult>((resolve) => {
    const fileStream = fs.createReadStream(filePath);
    const zstdStream = zlib.createZstdDecompress();
    const decoder = new StringDecoder("utf8");

    let settled = false;
    let stoppedEarly = false;
    let leftover = "";
    let sawSessionHeader = false;
    let lineCount = 0;

    let sessionId = deriveFallbackSessionId(filePath);
    let cwd = "";
    let title = "";
    let origin = "";
    let agentPreset = "";
    let startedAt = 0;
    let updatedAt = 0;
    let currentTurn = 0;
    let firstUserText = "";
    let firstAssistantText = "";

    const callIdToToolName = new Map<string, string>();
    const messages: ParsedSessionMessage[] = [];

    const cleanup = (): void => {
      options.signal?.removeEventListener("abort", onAbort);
      fileStream.unpipe(zstdStream);
      fileStream.destroy();
      zstdStream.destroy();
    };

    const finish = (result: ParseArchiveResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = (): void => {
      stoppedEarly = true;
      finish({ ok: false, error: "aborted" });
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const processLine = (line: string): boolean => {
      const trimmed = line.trim();
      if (!trimmed) return true;
      lineCount++;

      let obj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true;
        obj = parsed as Record<string, unknown>;
      } catch {
        // Ignore a single malformed JSON line inside an otherwise valid archive.
        return true;
      }

      const type = typeof obj["type"] === "string" ? obj["type"] : "";
      const eventTime = typeof obj["time"] === "number" && Number.isFinite(obj["time"])
        ? Math.floor(obj["time"])
        : 0;
      if (eventTime > updatedAt) updatedAt = eventTime;

      if (type === "session") {
        sawSessionHeader = true;
        if (typeof obj["id"] === "string" && obj["id"].trim().length > 0) {
          sessionId = obj["id"].trim();
        }
        if (typeof obj["cwd"] === "string") cwd = obj["cwd"];
        if (typeof obj["origin"] === "string") origin = obj["origin"];
        if (typeof obj["agentPreset"] === "string") agentPreset = obj["agentPreset"];
        if (typeof obj["createdAt"] === "number" && Number.isFinite(obj["createdAt"])) {
          startedAt = Math.floor(obj["createdAt"]);
          if (startedAt > updatedAt) updatedAt = startedAt;
        }

        if (origin === "subagent" && !options.forceIndexSubagent) {
          stoppedEarly = true;
          const finalStarted = startedAt || mtimeMs;
          const finalUpdated = updatedAt || finalStarted;
          finish({
            ok: true,
            skippedSubagent: true,
            meta: {
              sessionId,
              cwd,
              title: "",
              origin,
              agentPreset,
              startedAt: finalStarted,
              updatedAt: finalUpdated,
              preview: "",
            },
            messages: [],
          });
          return false;
        }
        return true;
      }

      const data =
        obj["data"] && typeof obj["data"] === "object" && !Array.isArray(obj["data"])
          ? (obj["data"] as Record<string, unknown>)
          : undefined;
      if (!data) return true;

      if (type === "session/title") {
        if (typeof data["title"] === "string" && data["title"].trim().length > 0) {
          title = data["title"].trim();
        }
        return true;
      }

      if (type === "turn/start") {
        if (typeof data["turn"] === "number" && Number.isFinite(data["turn"])) {
          currentTurn = Math.floor(data["turn"]);
        }
        return true;
      }

      const eventTurn =
        typeof data["turn"] === "number" && Number.isFinite(data["turn"])
          ? Math.floor(data["turn"])
          : currentTurn;
      const msgTimestamp = eventTime || startedAt || mtimeMs;

      if (type === "user/message") {
        const msg =
          data["message"] && typeof data["message"] === "object" && !Array.isArray(data["message"])
            ? (data["message"] as Record<string, unknown>)
            : data;
        const source =
          msg["source"] && typeof msg["source"] === "object" && !Array.isArray(msg["source"])
            ? (msg["source"] as Record<string, unknown>)
            : data["source"] && typeof data["source"] === "object" && !Array.isArray(data["source"])
              ? (data["source"] as Record<string, unknown>)
              : undefined;

        // Strictly skip non-human context injection messages (`source.kind !== "user"`).
        if (source && typeof source["kind"] === "string" && source["kind"] !== "user") {
          return true;
        }

        const rawText = extractVisibleTextFromContent(msg["content"]);
        const cleaned = redactSecrets(denoiseSessionText(rawText));
        if (!cleaned) return true;

        if (!firstUserText) firstUserText = cleaned;
        messages.push({
          seq: messages.length,
          turn: eventTurn,
          role: "user",
          toolName: "",
          timestamp: msgTimestamp,
          content: capHeadTail(cleaned, MAX_STORED_USER_ASSISTANT_CHARS),
          rawLength: cleaned.length,
        });
        return true;
      }

      if (type === "assistant/message") {
        const msg =
          data["message"] && typeof data["message"] === "object" && !Array.isArray(data["message"])
            ? (data["message"] as Record<string, unknown>)
            : data;

        // Record any tool-call id -> name mappings in case tool/result references them.
        if (Array.isArray(msg["content"])) {
          for (const block of msg["content"]) {
            if (!block || typeof block !== "object") continue;
            const rec = block as Record<string, unknown>;
            if (
              (rec["type"] === "tool-call" || rec["type"] === "tool_use") &&
              typeof rec["id"] === "string" &&
              typeof rec["name"] === "string"
            ) {
              callIdToToolName.set(rec["id"], rec["name"]);
            }
          }
        }

        const rawText = extractVisibleTextFromContent(msg["content"]);
        const cleaned = redactSecrets(denoiseSessionText(rawText));
        if (!cleaned) return true;

        if (!firstAssistantText) firstAssistantText = cleaned;
        messages.push({
          seq: messages.length,
          turn: eventTurn,
          role: "assistant",
          toolName: "",
          timestamp: msgTimestamp,
          content: capHeadTail(cleaned, MAX_STORED_USER_ASSISTANT_CHARS),
          rawLength: cleaned.length,
        });
        return true;
      }

      if (type === "tool/call") {
        const toolName =
          typeof data["name"] === "string" && data["name"].trim().length > 0
            ? data["name"].trim()
            : "unknown_tool";
        const callId = typeof data["callId"] === "string" ? data["callId"] : "";
        if (callId) callIdToToolName.set(callId, toolName);

        const rawArgs = formatToolCallArgs(data["arguments"]);
        const cleanedArgs = redactSecrets(denoiseSessionText(rawArgs));
        const fullContent = cleanedArgs ? `[call ${toolName}] ${cleanedArgs}` : `[call ${toolName}]`;
        const cappedArgs = cleanedArgs ? capHeadTail(cleanedArgs, MAX_STORED_TOOL_CALL_ARGS_CHARS) : "";
        const storedContent = cappedArgs ? `[call ${toolName}] ${cappedArgs}` : `[call ${toolName}]`;

        messages.push({
          seq: messages.length,
          turn: eventTurn,
          role: "tool",
          toolName,
          timestamp: msgTimestamp,
          content: storedContent,
          rawLength: fullContent.length,
        });
        return true;
      }

      if (type === "tool/result") {
        const msg =
          data["message"] && typeof data["message"] === "object" && !Array.isArray(data["message"])
            ? (data["message"] as Record<string, unknown>)
            : data;
        const msgSource =
          msg["source"] && typeof msg["source"] === "object" && !Array.isArray(msg["source"])
            ? (msg["source"] as Record<string, unknown>)
            : undefined;
        const callId =
          (typeof msg["toolCallId"] === "string" && msg["toolCallId"]) ||
          (typeof msg["callId"] === "string" && msg["callId"]) ||
          (typeof msgSource?.["callId"] === "string" && msgSource["callId"]) ||
          (typeof data["callId"] === "string" && data["callId"]) ||
          "";
        const toolName =
          (callId ? callIdToToolName.get(callId) : undefined) ||
          (typeof data["name"] === "string" && data["name"].trim().length > 0
            ? data["name"].trim()
            : "tool");
        const isError = Boolean(msg["isError"] || data["error"]);
        const rawText = extractToolResultText(msg["content"]);
        const cleaned = redactSecrets(denoiseSessionText(rawText));
        if (!cleaned) return true;

        const prefix = `[result ${toolName}${isError ? " (error)" : ""}] `;
        const fullContent = prefix + cleaned;
        const storedContent = capHeadTail(fullContent, MAX_STORED_TOOL_RESULT_CHARS);

        messages.push({
          seq: messages.length,
          turn: eventTurn,
          role: "tool",
          toolName,
          timestamp: msgTimestamp,
          content: storedContent,
          rawLength: fullContent.length,
        });
        return true;
      }

      return true;
    };

    zstdStream.on("data", (chunk: Buffer) => {
      if (settled || stoppedEarly) return;
      const text = leftover + decoder.write(chunk);
      let start = 0;
      for (;;) {
        const nl = text.indexOf("\n", start);
        if (nl === -1) break;
        const line = text.slice(start, nl);
        start = nl + 1;
        if (!processLine(line)) return;
      }
      leftover = text.slice(start);
    });

    zstdStream.on("end", () => {
      if (settled || stoppedEarly) return;
      const tail = leftover + decoder.end();
      if (tail.trim().length > 0) {
        if (!processLine(tail)) return;
      }
      if (!sawSessionHeader && lineCount === 0) {
        finish({ ok: false, error: "empty archive" });
        return;
      }
      const redactedTitle = redactSecrets(
        title || collapseSingleLine(firstUserText.split("\n")[0] ?? "", 80),
      );
      const finalTitle = collapseSingleLine(redactedTitle, MAX_TITLE_CHARS);
      const finalPreview = collapseSingleLine(
        redactSecrets(firstUserText || firstAssistantText),
        MAX_PREVIEW_CHARS,
      );
      const finalStarted = startedAt || messages[0]?.timestamp || mtimeMs;
      const finalUpdated = Math.max(
        updatedAt,
        finalStarted,
        messages[messages.length - 1]?.timestamp ?? 0,
      );

      finish({
        ok: true,
        skippedSubagent: false,
        meta: {
          sessionId,
          cwd,
          title: finalTitle,
          origin,
          agentPreset,
          startedAt: finalStarted,
          updatedAt: finalUpdated,
          preview: finalPreview,
        },
        messages,
      });
    });

    const onStreamError = (err: Error): void => {
      if (settled || stoppedEarly) return;
      finish({ ok: false, error: err?.message || String(err) });
    };

    fileStream.on("error", onStreamError);
    zstdStream.on("error", onStreamError);
    fileStream.pipe(zstdStream);
  });
}

// ---------------------------------------------------------------------------
// Snippet Highlighting & Centered Cropping
// ---------------------------------------------------------------------------

interface Span {
  start: number;
  end: number;
}

function findRedactedSpans(text: string): Span[] {
  const spans: Span[] = [];
  REDACTED_PLACEHOLDER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = REDACTED_PLACEHOLDER_RE.exec(text)) !== null) {
    spans.push({ start: m.index, end: m.index + m[0].length });
  }
  return spans;
}

function overlapsAnySpan(start: number, end: number, spans: readonly Span[]): boolean {
  for (const s of spans) {
    if (start < s.end && end > s.start) return true;
  }
  return false;
}

interface WeightedTerm {
  term: string;
  weight: number;
}

function buildMatchTerms(query: string): WeightedTerm[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];
  const byTerm = new Map<string, number>();
  const add = (term: string, weight: number): void => {
    if (!term) return;
    const isAscii = /^[\x00-\x7f]+$/.test(term);
    if (isAscii && term.length < 2) return;
    const prev = byTerm.get(term) ?? 0;
    if (weight > prev) byTerm.set(term, weight);
  };

  if (trimmed.length >= 2 && trimmed.length <= 80) {
    add(trimmed, 12);
  }
  for (const seg of extractQuerySegments(query)) {
    add(seg.raw, 6);
    for (const tok of seg.tokens) {
      add(tok, 2);
    }
  }
  // Sort longest / highest weight first so highlighting prefers full terms over sub-tokens.
  return [...byTerm.entries()]
    .map(([term, weight]) => ({ term, weight }))
    .sort((a, b) => b.weight - a.weight || b.term.length - a.term.length)
    .slice(0, 32);
}

interface MatchHit {
  start: number;
  end: number;
  term: string;
  weight: number;
}

export function findBestMatchSpan(safeText: string, query: string): Span | null {
  if (!safeText || !query) return null;
  const terms = buildMatchTerms(query);
  if (terms.length === 0) return null;

  const lower = safeText.toLowerCase();
  const redactedSpans = findRedactedSpans(safeText);
  const hits: MatchHit[] = [];

  for (const { term, weight } of terms) {
    let from = 0;
    let perTerm = 0;
    while (from < lower.length && perTerm < 16 && hits.length < 240) {
      const idx = lower.indexOf(term, from);
      if (idx === -1) break;
      const end = idx + term.length;
      if (!overlapsAnySpan(idx, end, redactedSpans)) {
        hits.push({ start: idx, end, term, weight });
        perTerm++;
      }
      from = idx + Math.max(1, term.length);
    }
  }

  if (hits.length === 0) return null;
  hits.sort((a, b) => a.start - b.start || b.weight - a.weight);

  // Choose the highest-scoring cluster within a 240-char sliding window.
  let bestClusterScore = -1;
  let bestAnchor: MatchHit = hits[0]!;
  for (let i = 0; i < hits.length; i++) {
    const windowStart = hits[i]!.start;
    const windowEnd = windowStart + 240;
    const seenTerms = new Set<string>();
    let score = 0;
    let strongestInWindow = hits[i]!;
    for (let j = i; j < hits.length && hits[j]!.start <= windowEnd; j++) {
      const h = hits[j]!;
      if (!seenTerms.has(h.term)) {
        seenTerms.add(h.term);
        score += h.weight;
      }
      if (h.weight > strongestInWindow.weight) {
        strongestInWindow = h;
      }
    }
    if (score > bestClusterScore) {
      bestClusterScore = score;
      bestAnchor = strongestInWindow;
    }
  }

  return { start: bestAnchor.start, end: bestAnchor.end };
}

function applyHighlights(safeWindow: string, query: string): string {
  const terms = buildMatchTerms(query);
  if (terms.length === 0 || !safeWindow) return safeWindow;

  const lower = safeWindow.toLowerCase();
  const redactedSpans = findRedactedSpans(safeWindow);
  const chosen: Span[] = [];

  for (const { term } of terms) {
    let from = 0;
    while (from < lower.length && chosen.length < 16) {
      const idx = lower.indexOf(term, from);
      if (idx === -1) break;
      const end = idx + term.length;
      if (!overlapsAnySpan(idx, end, redactedSpans) && !overlapsAnySpan(idx, end, chosen)) {
        chosen.push({ start: idx, end });
      }
      from = idx + Math.max(1, term.length);
    }
  }

  if (chosen.length === 0) return safeWindow;
  chosen.sort((a, b) => a.start - b.start);

  let out = "";
  let cursor = 0;
  for (const span of chosen) {
    out += safeWindow.slice(cursor, span.start);
    out += `**${safeWindow.slice(span.start, span.end)}**`;
    cursor = span.end;
  }
  out += safeWindow.slice(cursor);

  // Defense-in-depth: ensure highlight markers can never mask an unredacted secret.
  const stripped = out.replace(/\*\*/g, "");
  if (redactSecrets(stripped) !== stripped) {
    return redactSecrets(stripped);
  }
  return out;
}

export function buildHighlightedSnippet(
  rawText: string,
  query: string,
  maxChars: number = DEFAULT_SNIPPET_CHARS,
): string {
  // Always redact BEFORE computing match offsets or inserting highlight markers!
  const safe = redactSecrets(rawText);
  if (!safe) return "";
  const effectiveMax = Math.max(40, maxChars);
  const match = findBestMatchSpan(safe, query);

  let winStart = 0;
  let winEnd = Math.min(safe.length, effectiveMax);
  if (match) {
    const center = Math.floor((match.start + match.end) / 2);
    const half = Math.floor(effectiveMax / 2);
    winStart = Math.max(0, center - half);
    winEnd = Math.min(safe.length, winStart + effectiveMax);
    if (winEnd === safe.length) {
      winStart = Math.max(0, winEnd - effectiveMax);
    }
  }

  winStart = adjustSurrogateStart(safe, winStart);
  winEnd = adjustSurrogateEnd(safe, winEnd);

  const sliced = safe.slice(winStart, winEnd).replace(/\s+/g, " ").trim();
  const highlighted = applyHighlights(sliced, query);
  const prefix = winStart > 0 ? "..." : "";
  const suffix = winEnd < safe.length ? "..." : "";
  return `${prefix}${highlighted}${suffix}`;
}

export function cropMessageAroundMatch(
  rawText: string,
  query: string | undefined,
  maxMsgTokens: number,
): { content: string; cropped: boolean; crop_offset?: number } {
  const safe = redactSecrets(rawText);
  const budget = Math.max(4, Math.floor(maxMsgTokens));
  if (estimateShadowTextTokens(safe) <= budget) {
    return { content: safe, cropped: false };
  }

  const match = query ? findBestMatchSpan(safe, query) : null;
  if (match) {
    const center = Math.floor((match.start + match.end) / 2);
    let lo = 1;
    let hi = safe.length;
    let bestText = "...";
    let bestStart = center;

    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const half = Math.floor(mid / 2);
      let winStart = Math.max(0, center - half);
      let winEnd = Math.min(safe.length, winStart + mid);
      if (winEnd === safe.length) {
        winStart = Math.max(0, winEnd - mid);
      }
      winStart = adjustSurrogateStart(safe, winStart);
      winEnd = adjustSurrogateEnd(safe, winEnd);
      const candidate = `${winStart > 0 ? "..." : ""}${safe.slice(winStart, winEnd)}${winEnd < safe.length ? "..." : ""}`;
      if (estimateShadowTextTokens(candidate) <= budget) {
        bestText = candidate;
        bestStart = winStart;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    return { content: bestText, cropped: true, crop_offset: bestStart };
  }

  // No query match: head crop via binary search to strictly respect token budget.
  let lo = 1;
  let hi = safe.length;
  let bestText = "...";
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const end = adjustSurrogateEnd(safe, mid);
    const candidate = `${safe.slice(0, end)}...`;
    if (estimateShadowTextTokens(candidate) <= budget) {
      bestText = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return { content: bestText, cropped: true, crop_offset: 0 };
}

// ---------------------------------------------------------------------------
// Time Bound & Workspace Filter Parsing
// ---------------------------------------------------------------------------

export function parseTimeBound(
  raw: string | number | undefined,
  bound: "since" | "until",
): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return undefined;
    return raw < 1e11 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) return undefined;
    return num < 1e11 ? Math.floor(num * 1000) : Math.floor(num);
  }

  // Date-only YYYY-MM-DD: inclusive start-of-day for since, end-of-day for until.
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const m = Number(dateOnly[2]) - 1;
    const d = Number(dateOnly[3]);
    return bound === "until"
      ? Date.UTC(y, m, d, 23, 59, 59, 999)
      : Date.UTC(y, m, d, 0, 0, 0, 0);
  }

  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? Math.floor(parsed) : undefined;
}

function normalizeWorkspaceFilter(workspace: string | undefined): string | undefined {
  if (typeof workspace !== "string") return undefined;
  const normalized = workspace.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function formatBoundedEchoedText(
  raw: string,
  maxChars: number,
  maxTokensBudget: number,
): { text: string; truncated: boolean } {
  const safe = redactSecrets(raw).replace(/\s+/g, " ").trim();
  const tokenCap = Math.min(36, Math.max(12, Math.floor(maxTokensBudget * 0.2)));
  let out = safe;
  let truncated = false;
  if (out.length > maxChars) {
    const cut = adjustSurrogateEnd(out, Math.max(1, maxChars - 3));
    out = `${out.slice(0, cut)}...`;
    truncated = true;
  }
  if (estimateShadowTextTokens(out) > tokenCap) {
    let lo = 1;
    let hi = out.length;
    let best = "...";
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const end = adjustSurrogateEnd(out, mid);
      const candidate = `${out.slice(0, end)}...`;
      if (estimateShadowTextTokens(candidate) <= tokenCap) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    out = best;
    truncated = true;
  }
  return { text: out, truncated };
}

function fitCroppedMessageView(
  row: StoredMessageRow,
  query: string | undefined,
  initialCap: number,
  applyView: (view: SessionSearchMessageView | null) => void,
  fits: () => boolean,
): { view: SessionSearchMessageView; cropped: boolean } | null {
  const cap = Math.max(4, Math.floor(initialCap));
  const initialCrop = cropMessageAroundMatch(row.content, query, cap);
  const initialView = toMessageView(row, initialCrop);
  applyView(initialView);
  if (fits()) {
    return { view: initialView, cropped: initialCrop.cropped };
  }

  // Binary-shrink token cap dynamically until the message fits strictly within max_tokens.
  let lo = 4;
  let hi = cap - 1;
  let best: { view: SessionSearchMessageView; cropped: boolean } | null = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const attempt = cropMessageAroundMatch(row.content, query, mid);
    const attemptView = toMessageView(row, attempt);
    applyView(attemptView);
    if (fits()) {
      best = { view: attemptView, cropped: attempt.cropped };
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  applyView(best ? best.view : null);
  return best;
}

// ---------------------------------------------------------------------------
// Token Measurement & Budget Helpers
// ---------------------------------------------------------------------------

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.min(max, Math.max(min, Math.floor(raw)));
  }
  return fallback;
}

function measurePayloadTokens(payload: unknown): number {
  return estimateShadowTextTokens(JSON.stringify(payload));
}

function finalizeTokenCount<T extends { estimated_tokens: number; max_tokens: number }>(
  payload: T,
): T {
  payload.estimated_tokens = payload.max_tokens;
  const first = measurePayloadTokens(payload);
  payload.estimated_tokens = first;
  const second = measurePayloadTokens(payload);
  payload.estimated_tokens = second;
  return payload;
}

/**
 * Deterministic post-counter-fill safety guard: if final serialized tokens ever exceed
 * `max_tokens` (e.g. from multi-digit counter or `estimated_tokens` digit growth),
 * shrink/drop the last non-anchor message or shrink the largest message body while
 * preserving the anchor until `estimated_tokens <= max_tokens` holds strictly.
 */
function enforceMessageListBudget(
  response: {
    messages: SessionSearchMessageView[];
    estimated_tokens: number;
    max_tokens: number;
    truncated: boolean;
    session?: SessionSearchSessionMeta;
  },
  anchorSeq: number | undefined,
  recomputeCounters: () => void,
): void {
  recomputeCounters();
  finalizeTokenCount(response);
  if (response.estimated_tokens <= response.max_tokens) return;

  response.truncated = true;
  const fits = (): boolean => {
    recomputeCounters();
    response.estimated_tokens = response.max_tokens;
    return measurePayloadTokens(response) <= response.max_tokens;
  };

  for (let guard = 0; guard < 64 && !fits(); guard++) {
    if (response.messages.length === 0) break;

    // 1. Prefer shrinking the largest non-anchor message (or anchor if it is the only message).
    let targetIdx = -1;
    let largestLen = -1;
    for (let i = response.messages.length - 1; i >= 0; i--) {
      const m = response.messages[i]!;
      const isAnchor = anchorSeq !== undefined && m.seq === anchorSeq;
      if (isAnchor && response.messages.length > 1) continue;
      if (m.content.length > largestLen) {
        largestLen = m.content.length;
        targetIdx = i;
      }
    }
    if (targetIdx === -1) targetIdx = response.messages.length - 1;

    const target = response.messages[targetIdx]!;
    const isAnchor = anchorSeq !== undefined && target.seq === anchorSeq;

    // Try shrinking target message content first.
    if (target.content.length > 12) {
      const curTokens = Math.max(4, estimateShadowTextTokens(target.content));
      const excess = Math.max(1, measurePayloadTokens(response) - response.max_tokens);
      const nextCap = Math.max(4, curTokens - excess - 2);
      const shrunk = cropMessageAroundMatch(target.content, undefined, nextCap);
      if (shrunk.content.length < target.content.length) {
        target.content = shrunk.content;
        target.cropped = true;
        if (target.crop_offset === undefined) target.crop_offset = shrunk.crop_offset ?? 0;
        continue;
      }
    }

    // 2. If a non-anchor message still overflows, drop it (never drop the anchor while others exist).
    if (!isAnchor && response.messages.length > 1) {
      response.messages.splice(targetIdx, 1);
      continue;
    }

    // 3. Last-resort metadata trim so anchor stays preserved within max_tokens.
    if (response.session && response.session.cwd.length > 0) {
      response.session.cwd = "";
      continue;
    }
    if (response.session && response.session.title.length > 0) {
      response.session.title = "";
      continue;
    }
    break;
  }

  recomputeCounters();
  finalizeTokenCount(response);
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// ---------------------------------------------------------------------------
// Discovered File & DB Row Types
// ---------------------------------------------------------------------------

interface DiscoveredArchive {
  filePath: string;
  mtimeMs: number;
  sizeBytes: number;
}

interface IndexedSessionRow {
  session_id: string;
  file_path: string;
  mtime_ms: number;
  size_bytes: number;
  cwd: string;
  title: string;
  origin: string;
  agent_preset: string;
  started_at: number;
  updated_at: number;
  message_count: number;
  preview: string;
  content_indexed: number;
}

interface StoredMessageRow {
  id: number;
  session_id: string;
  seq: number;
  turn: number;
  role: SessionMessageRole;
  tool_name: string;
  timestamp: number;
  content: string;
  raw_length: number;
}

interface DiscoveryCandidateRow extends StoredMessageRow {
  title: string;
  cwd: string;
  origin: string;
  agent_preset: string;
  started_at: number;
  updated_at: number;
  message_count: number;
  bm25_score: number;
}

async function discoverZstdArchives(
  rootDir: string,
  signal?: AbortSignal,
): Promise<DiscoveredArchive[]> {
  const results: DiscoveredArchive[] = [];
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    if (signal?.aborted) break;
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (signal?.aborted) break;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".zstd")) {
        try {
          const st = await fsp.stat(fullPath);
          results.push({
            filePath: fullPath,
            mtimeMs: Math.floor(st.mtimeMs),
            sizeBytes: st.size,
          });
        } catch {
          // Skip vanished/unreadable files gracefully.
        }
      }
    }
  }

  // Prioritize newest files first so recent sessions are searchable immediately on cold start.
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

function fileMatchesTargetSessionId(filePath: string, targetSessionId: string): boolean {
  const parent = path.basename(path.dirname(filePath));
  if (parent === targetSessionId) return true;
  const base = path.basename(filePath);
  if (base === `${targetSessionId}.jsonl.zstd` || base === `${targetSessionId}.zstd`) {
    return true;
  }
  return false;
}

function toMessageView(
  row: StoredMessageRow,
  croppedContent?: { content: string; cropped: boolean; crop_offset?: number },
): SessionSearchMessageView {
  const safeContent = croppedContent ? croppedContent.content : redactSecrets(row.content);
  const view: SessionSearchMessageView = {
    id: row.id,
    seq: row.seq,
    turn: row.turn,
    role: row.role,
    ...(row.tool_name ? { tool_name: row.tool_name } : {}),
    timestamp: row.timestamp,
    content: safeContent,
    raw_length: row.raw_length,
  };
  if (croppedContent?.cropped) {
    view.cropped = true;
    if (croppedContent.crop_offset !== undefined) {
      view.crop_offset = croppedContent.crop_offset;
    }
  }
  return view;
}

function toSessionMeta(row: IndexedSessionRow, includePreview: boolean): SessionSearchSessionMeta {
  return {
    session_id: redactSecrets(row.session_id),
    title: redactSecrets(row.title),
    cwd: redactSecrets(row.cwd),
    origin: row.origin,
    ...(row.agent_preset ? { agent_preset: row.agent_preset } : {}),
    started_at: row.started_at,
    updated_at: row.updated_at,
    message_count: row.message_count,
    ...(includePreview ? { preview: redactSecrets(row.preview) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Isolated FTS5 Session Search Index & Query Engine
// ---------------------------------------------------------------------------

export class SessionSearchIndex {
  readonly sessionsDir: string;
  readonly dbPath: string;
  readonly defaultMaxTokens: number;
  readonly syncBudgetMs: number;
  private readonly log?: (message: string) => void;

  private db: DatabaseSync | null = null;
  private disposed = false;
  private warmupTimer: ReturnType<typeof setTimeout> | null = null;
  private warmupAbort: AbortController | null = null;
  private activeSyncPromise: Promise<SessionSearchIndexStatus> | null = null;
  private activeWarmupPromise: Promise<void> | null = null;
  private lastKnownPending = 0;

  constructor(options: SessionSearchIndexOptions) {
    this.sessionsDir = options.sessionsDir;
    this.dbPath = options.dbPath;
    this.defaultMaxTokens = clampInt(
      options.defaultMaxTokens,
      DEFAULT_SESSION_SEARCH_MAX_TOKENS,
      MIN_SESSION_SEARCH_MAX_TOKENS,
      MAX_SESSION_SEARCH_MAX_TOKENS,
    );
    this.syncBudgetMs = clampInt(
      options.syncBudgetMs,
      DEFAULT_SESSION_SEARCH_SYNC_BUDGET_MS,
      0,
      60_000,
    );
    this.log = options.log;
  }

  private ensureDb(): DatabaseSync {
    if (this.disposed) {
      throw new Error("SessionSearchIndex has been disposed");
    }
    if (this.db) return this.db;

    if (this.dbPath !== ":memory:" && !this.dbPath.startsWith("file:")) {
      const dir = path.dirname(path.resolve(this.dbPath));
      fs.mkdirSync(dir, { recursive: true });
    }

    const db = new DatabaseSync(this.dbPath, {
      enableForeignKeyConstraints: true,
    });
    if (this.dbPath !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(SESSION_SEARCH_SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${SESSION_SEARCH_SCHEMA_VERSION};`);

    this.db = db;
    return db;
  }

  private withTransaction<T>(db: DatabaseSync, fn: () => T): T {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const res = fn();
      db.exec("COMMIT;");
      return res;
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback errors if transaction already closed.
      }
      throw err;
    }
  }

  private countIndexedSessions(db: DatabaseSync): number {
    const row = db
      .prepare("SELECT COUNT(*) AS cnt FROM indexed_sessions WHERE content_indexed = 1")
      .get() as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /**
   * Schedule a non-blocking background warm-up pass that yields between files
   * and aborts immediately on `dispose()`.
   */
  startBackgroundWarmup(delayMs: number = 1000): void {
    if (this.disposed || this.warmupTimer || this.activeWarmupPromise) return;
    const safeDelay = Math.max(0, Math.floor(delayMs));
    this.warmupTimer = setTimeout(() => {
      this.warmupTimer = null;
      if (this.disposed) return;
      this.runBackgroundWarmupLoop();
    }, safeDelay);
    this.warmupTimer.unref?.();
  }

  private runBackgroundWarmupLoop(): void {
    if (this.disposed || this.activeWarmupPromise) return;
    const controller = new AbortController();
    this.warmupAbort = controller;

    this.activeWarmupPromise = (async () => {
      try {
        // Process incrementally in bounded chunks so interactive queries are never starved.
        while (!this.disposed && !controller.signal.aborted) {
          const status = await this.syncStep({
            budgetMs: 1200,
            signal: controller.signal,
            includeSubagents: false,
            scheduleFollowupWarmup: false,
          });
          if (status.pending_sessions === 0) break;
          await yieldEventLoop();
        }
      } catch (err) {
        if (!this.disposed && !controller.signal.aborted) {
          this.log?.(
            `session-search warmup error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } finally {
        if (this.warmupAbort === controller) {
          this.warmupAbort = null;
          this.activeWarmupPromise = null;
        }
      }
    })();
  }

  /**
   * Perform an incremental sync pass bounded by `budgetMs` and `signal`.
   * Skips unchanged `(file_path, mtime_ms, size_bytes)` entries in <1ms,
   * prunes deleted archives, prioritizes `targetSessionId` and newest files first,
   * and yields between files via `setImmediate`.
   */
  async syncStep(options: {
    budgetMs?: number;
    signal?: AbortSignal;
    targetSessionId?: string;
    includeSubagents?: boolean;
    scheduleFollowupWarmup?: boolean;
  } = {}): Promise<SessionSearchIndexStatus> {
    if (this.disposed) {
      return { indexed_sessions: 0, pending_sessions: 0, syncing: false };
    }

    // Serialize sync passes cleanly so concurrent tool calls or warm-up never collide.
    while (this.activeSyncPromise) {
      if (options.signal?.aborted || this.disposed) {
        const db = this.db;
        return {
          indexed_sessions: db ? this.countIndexedSessions(db) : 0,
          pending_sessions: this.lastKnownPending,
          syncing: this.lastKnownPending > 0,
        };
      }
      await this.activeSyncPromise.catch(() => undefined);
    }

    const run = this.executeSyncStep(options);
    this.activeSyncPromise = run;
    try {
      return await run;
    } finally {
      if (this.activeSyncPromise === run) {
        this.activeSyncPromise = null;
      }
    }
  }

  private async executeSyncStep(options: {
    budgetMs?: number;
    signal?: AbortSignal;
    targetSessionId?: string;
    includeSubagents?: boolean;
    scheduleFollowupWarmup?: boolean;
  }): Promise<SessionSearchIndexStatus> {
    if (this.disposed) {
      return { indexed_sessions: 0, pending_sessions: 0, syncing: false };
    }

    const db = this.ensureDb();
    const budgetMs = options.budgetMs ?? this.syncBudgetMs;
    const includeSubagents = Boolean(options.includeSubagents);
    const targetSessionId = options.targetSessionId?.trim() || undefined;
    const startMs = Date.now();

    const existingRows = db
      .prepare(
        "SELECT session_id, file_path, mtime_ms, size_bytes, origin, content_indexed FROM indexed_sessions",
      )
      .all() as Array<{
      session_id: string;
      file_path: string;
      mtime_ms: number;
      size_bytes: number;
      origin: string;
      content_indexed: number;
    }>;

    const byPath = new Map<string, (typeof existingRows)[number]>();
    const bySessionId = new Map<string, (typeof existingRows)[number]>();
    for (const row of existingRows) {
      byPath.set(row.file_path, row);
      bySessionId.set(row.session_id, row);
    }

    // Fast path for Read/Scroll when targetSessionId is already known in DB!
    if (targetSessionId) {
      const known = bySessionId.get(targetSessionId);
      if (known) {
        try {
          const st = await fsp.stat(known.file_path);
          const curMtime = Math.floor(st.mtimeMs);
          const unchanged = known.mtime_ms === curMtime && known.size_bytes === st.size;
          if (unchanged && known.content_indexed === 1) {
            return {
              indexed_sessions: this.countIndexedSessions(db),
              pending_sessions: this.lastKnownPending,
              syncing: this.activeWarmupPromise !== null || this.lastKnownPending > 0,
            };
          }
          // Re-index or on-demand index this exact target file (including subagent!).
          await this.indexSingleArchive(
            db,
            { filePath: known.file_path, mtimeMs: curMtime, sizeBytes: st.size },
            true,
            options.signal,
          );
          return {
            indexed_sessions: this.countIndexedSessions(db),
            pending_sessions: this.lastKnownPending,
            syncing: this.activeWarmupPromise !== null || this.lastKnownPending > 0,
          };
        } catch {
          // File disappeared or moved; fall through to full directory discovery.
        }
      }
    }

    const discovered = await discoverZstdArchives(this.sessionsDir, options.signal);
    if (this.disposed) {
      return { indexed_sessions: 0, pending_sessions: 0, syncing: false };
    }

    const discoveredPaths = new Set<string>(discovered.map((f) => f.filePath));

    // Prune deleted files transactionally.
    const toDelete = existingRows.filter((row) => !discoveredPaths.has(row.file_path));
    if (toDelete.length > 0 && !options.signal?.aborted) {
      this.withTransaction(db, () => {
        const delFts = db.prepare("DELETE FROM session_messages_fts WHERE session_id = ?");
        const delMsgs = db.prepare("DELETE FROM session_messages WHERE session_id = ?");
        const delSess = db.prepare("DELETE FROM indexed_sessions WHERE file_path = ?");
        for (const row of toDelete) {
          delFts.run(row.session_id);
          delMsgs.run(row.session_id);
          delSess.run(row.file_path);
        }
      });
    }

    // Build queue of files needing indexing.
    interface PendingItem {
      archive: DiscoveredArchive;
      forceSubagent: boolean;
      isTarget: boolean;
    }
    const pending: PendingItem[] = [];
    for (const archive of discovered) {
      const prev = byPath.get(archive.filePath);
      const isTarget =
        Boolean(targetSessionId) &&
        (prev?.session_id === targetSessionId ||
          fileMatchesTargetSessionId(archive.filePath, targetSessionId!));

      const unchanged =
        prev !== undefined &&
        prev.mtime_ms === archive.mtimeMs &&
        prev.size_bytes === archive.sizeBytes;

      if (unchanged) {
        // Already indexed (1), or already recorded as corrupted (-1), or skipped subagent (0).
        if (prev.content_indexed === 0 && (includeSubagents || isTarget)) {
          pending.push({ archive, forceSubagent: true, isTarget });
        }
        continue;
      }

      pending.push({
        archive,
        forceSubagent: includeSubagents || isTarget,
        isTarget,
      });
    }

    // Move explicit targetSessionId candidates to the very front of the queue.
    if (targetSessionId && pending.length > 1) {
      pending.sort((a, b) => Number(b.isTarget) - Number(a.isTarget));
    }

    let processed = 0;
    let foundTarget = false;
    for (let i = 0; i < pending.length; i++) {
      if (this.disposed || options.signal?.aborted) break;
      const item = pending[i]!;

      // Respect time budget (always allow at least one target file if explicitly requested).
      if (processed > 0 && !item.isTarget && Date.now() - startMs >= budgetMs) {
        break;
      }
      if (budgetMs === 0 && !item.isTarget) {
        break;
      }

      let indexedId = await this.indexSingleArchive(
        db,
        item.archive,
        item.forceSubagent,
        options.signal,
      );
      processed++;

      if (targetSessionId && indexedId === targetSessionId) {
        // If target happened to be a weirdly-named subagent archive whose header revealed
        // the target session_id, immediately index its messages on demand.
        const rowCheck = db
          .prepare("SELECT content_indexed FROM indexed_sessions WHERE session_id = ?")
          .get(targetSessionId) as { content_indexed: number } | undefined;
        if (rowCheck?.content_indexed === 0 && !item.forceSubagent) {
          indexedId = await this.indexSingleArchive(db, item.archive, true, options.signal);
        }
        foundTarget = true;
        break;
      }
      if (targetSessionId && item.isTarget) {
        foundTarget = true;
        break;
      }

      if (i + 1 < pending.length) {
        await yieldEventLoop();
      }
    }

    const remaining = Math.max(0, pending.length - processed);
    this.lastKnownPending = remaining;
    const indexedCount = this.countIndexedSessions(db);
    const syncing = remaining > 0;

    if (syncing && options.scheduleFollowupWarmup !== false && !this.disposed && !foundTarget) {
      this.startBackgroundWarmup(50);
    }

    return {
      indexed_sessions: indexedCount,
      pending_sessions: remaining,
      syncing,
    };
  }

  private async indexSingleArchive(
    db: DatabaseSync,
    archive: DiscoveredArchive,
    forceIndexSubagent: boolean,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const parsed = await parseSessionArchiveFile(archive.filePath, archive.mtimeMs, {
      forceIndexSubagent,
      signal,
    });
    if (this.disposed || signal?.aborted) return null;

    if (!parsed.ok) {
      if (parsed.error === "aborted") return null;
      this.log?.(`skipping unreadable session archive ${archive.filePath}: ${parsed.error}`);
      // Record corrupted/unreadable sentinel keyed by (file_path, mtime_ms, size_bytes)
      // so unchanged broken files are skipped until mtime/size changes.
      const fallbackId = `__corrupt__:${deriveFallbackSessionId(archive.filePath)}`;
      this.withTransaction(db, () => {
        const existing = db
          .prepare("SELECT session_id FROM indexed_sessions WHERE file_path = ?")
          .get(archive.filePath) as { session_id: string } | undefined;
        const sid = existing?.session_id ?? fallbackId;
        db.prepare("DELETE FROM session_messages_fts WHERE session_id = ?").run(sid);
        db.prepare("DELETE FROM session_messages WHERE session_id = ?").run(sid);
        db.prepare("DELETE FROM indexed_sessions WHERE file_path = ? OR session_id = ?").run(
          archive.filePath,
          sid,
        );
        db.prepare(
          `INSERT INTO indexed_sessions (
            session_id, file_path, mtime_ms, size_bytes, cwd, title, origin, agent_preset,
            started_at, updated_at, message_count, preview, content_indexed
          ) VALUES (?, ?, ?, ?, '', '', '', '', ?, ?, 0, '', -1)`,
        ).run(
          sid,
          archive.filePath,
          archive.mtimeMs,
          archive.sizeBytes,
          archive.mtimeMs,
          archive.mtimeMs,
        );
      });
      return null;
    }

    const { meta, messages, skippedSubagent } = parsed;
    const contentIndexed = skippedSubagent ? 0 : 1;

    this.withTransaction(db, () => {
      // Remove any previous session mapped to this file_path or session_id.
      const oldByPath = db
        .prepare("SELECT session_id FROM indexed_sessions WHERE file_path = ?")
        .get(archive.filePath) as { session_id: string } | undefined;
      if (oldByPath && oldByPath.session_id !== meta.sessionId) {
        db.prepare("DELETE FROM session_messages_fts WHERE session_id = ?").run(
          oldByPath.session_id,
        );
        db.prepare("DELETE FROM session_messages WHERE session_id = ?").run(oldByPath.session_id);
        db.prepare("DELETE FROM indexed_sessions WHERE session_id = ?").run(oldByPath.session_id);
      }

      db.prepare("DELETE FROM session_messages_fts WHERE session_id = ?").run(meta.sessionId);
      db.prepare("DELETE FROM session_messages WHERE session_id = ?").run(meta.sessionId);
      db.prepare("DELETE FROM indexed_sessions WHERE session_id = ? OR file_path = ?").run(
        meta.sessionId,
        archive.filePath,
      );

      db.prepare(
        `INSERT INTO indexed_sessions (
          session_id, file_path, mtime_ms, size_bytes, cwd, title, origin, agent_preset,
          started_at, updated_at, message_count, preview, content_indexed
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        meta.sessionId,
        archive.filePath,
        archive.mtimeMs,
        archive.sizeBytes,
        meta.cwd,
        meta.title,
        meta.origin,
        meta.agentPreset,
        meta.startedAt,
        meta.updatedAt,
        messages.length,
        meta.preview,
        contentIndexed,
      );

      if (!skippedSubagent && messages.length > 0) {
        const titleTokens = tokenizeForFts(meta.title);
        const insMsg = db.prepare(
          `INSERT INTO session_messages (
            session_id, seq, turn, role, tool_name, timestamp, content, raw_length
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insFts = db.prepare(
          `INSERT INTO session_messages_fts (message_id, session_id, title, content)
           VALUES (?, ?, ?, ?)`,
        );
        for (const m of messages) {
          const res = insMsg.run(
            meta.sessionId,
            m.seq,
            m.turn,
            m.role,
            m.toolName,
            m.timestamp,
            m.content,
            m.rawLength,
          );
          const msgId = Number(res.lastInsertRowid);
          // Index session title once (on seq === 0) so title IDF is never diluted by session length.
          insFts.run(
            msgId,
            meta.sessionId,
            m.seq === 0 ? titleTokens : "",
            tokenizeForFts(m.content),
          );
        }
      }
    });

    return meta.sessionId;
  }

  // -------------------------------------------------------------------------
  // Unified 4-Shape Entrypoint
  // -------------------------------------------------------------------------

  async execute(
    rawParams: SessionSearchParams = {},
    context: { currentSessionId?: string; signal?: AbortSignal } = {},
  ): Promise<SessionSearchResponse> {
    const query = typeof rawParams.query === "string" ? rawParams.query.trim() : "";
    const sessionId = typeof rawParams.session_id === "string" ? rawParams.session_id.trim() : "";
    const hasAround =
      (typeof rawParams.around_seq === "number" && Number.isFinite(rawParams.around_seq)) ||
      (typeof rawParams.around_message_id === "number" &&
        Number.isFinite(rawParams.around_message_id));

    const maxTokens = clampInt(
      rawParams.max_tokens,
      this.defaultMaxTokens,
      MIN_SESSION_SEARCH_MAX_TOKENS,
      MAX_SESSION_SEARCH_MAX_TOKENS,
    );

    if (query.length > 0) {
      return this.executeDiscovery(rawParams, query, sessionId || undefined, maxTokens, context);
    }
    if (sessionId.length > 0 && hasAround) {
      return this.executeScroll(rawParams, sessionId, maxTokens, context);
    }
    if (sessionId.length > 0) {
      return this.executeRead(rawParams, sessionId, maxTokens, context);
    }
    return this.executeBrowse(rawParams, maxTokens, context);
  }

  // -------------------------------------------------------------------------
  // Shape 1: Discovery (`query` provided)
  // -------------------------------------------------------------------------

  private async executeDiscovery(
    params: SessionSearchParams,
    query: string,
    explicitSessionId: string | undefined,
    maxTokens: number,
    context: { currentSessionId?: string; signal?: AbortSignal },
  ): Promise<SessionSearchDiscoveryResponse> {
    const includeSubagents = Boolean(params.include_subagents) || Boolean(explicitSessionId);
    const includeCurrent = Boolean(params.include_current) || Boolean(explicitSessionId);
    const limit = clampInt(params.limit, DEFAULT_DISCOVERY_LIMIT, 1, MAX_DISCOVERY_LIMIT);
    const windowSize = clampInt(params.window, DEFAULT_DISCOVERY_WINDOW, 0, MAX_WINDOW);
    const detailMode: SessionSearchDetail =
      params.detail === "full" || params.detail === "compact" ? params.detail : "auto";
    const workspaceFilter = normalizeWorkspaceFilter(params.workspace);
    const roleFilter =
      params.role === "user" || params.role === "assistant" || params.role === "tool"
        ? params.role
        : undefined;
    const sinceMs = parseTimeBound(params.since, "since");
    const untilMs = parseTimeBound(params.until, "until");

    const indexStatus = await this.syncStep({
      budgetMs: this.syncBudgetMs,
      signal: context.signal,
      targetSessionId: explicitSessionId,
      includeSubagents,
    });

    const echoedQuery = formatBoundedEchoedText(query, MAX_ECHOED_QUERY_CHARS, maxTokens);
    const db = this.ensureDb();
    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery) {
      return finalizeTokenCount({
        shape: "discovery" as const,
        query: echoedQuery.text,
        results: [],
        estimated_tokens: 0,
        max_tokens: maxTokens,
        truncated: echoedQuery.truncated,
        index_status: indexStatus,
      });
    }

    const whereClauses: string[] = [
      "session_messages_fts MATCH ?",
      "s.content_indexed = 1",
    ];
    const bindArgs: Array<string | number> = [ftsQuery];

    if (explicitSessionId) {
      whereClauses.push("s.session_id = ?");
      bindArgs.push(explicitSessionId);
    } else {
      if (!includeCurrent && context.currentSessionId) {
        whereClauses.push("s.session_id != ?");
        bindArgs.push(context.currentSessionId);
      }
      if (!includeSubagents) {
        whereClauses.push("s.origin != 'subagent'");
      }
    }

    if (workspaceFilter) {
      whereClauses.push("LOWER(REPLACE(s.cwd, '\\', '/')) LIKE ? ESCAPE '\\'");
      bindArgs.push(`%${escapeSqlLike(workspaceFilter)}%`);
    }
    if (roleFilter) {
      whereClauses.push("m.role = ?");
      bindArgs.push(roleFilter);
    }
    if (sinceMs !== undefined) {
      whereClauses.push("(CASE WHEN m.timestamp > 0 THEN m.timestamp ELSE s.updated_at END) >= ?");
      bindArgs.push(sinceMs);
    }
    if (untilMs !== undefined) {
      whereClauses.push("(CASE WHEN m.timestamp > 0 THEN m.timestamp ELSE s.started_at END) <= ?");
      bindArgs.push(untilMs);
    }

    const sql = `
      SELECT
        m.id, m.session_id, m.seq, m.turn, m.role, m.tool_name, m.timestamp, m.content, m.raw_length,
        s.title, s.cwd, s.origin, s.agent_preset, s.started_at, s.updated_at, s.message_count,
        bm25(session_messages_fts, 0.0, 0.0, 2.5, 1.0) AS bm25_score
      FROM session_messages_fts
      JOIN session_messages m ON m.id = CAST(session_messages_fts.message_id AS INTEGER)
      JOIN indexed_sessions s ON s.session_id = m.session_id
      WHERE ${whereClauses.join(" AND ")}
      ORDER BY bm25_score ASC, m.timestamp DESC, m.seq ASC
      LIMIT ?
    `;

    const fetchCap = Math.max(limit * 40, 200);
    const rawRows = db.prepare(sql).all(...bindArgs, fetchCap) as unknown as DiscoveryCandidateRow[];

    // Deduplicate by session_id: combine session-level relevance (title + content hits)
    // while preferring a content-matching message as the anchor over a title-only seq=0 row.
    const grouped = new Map<
      string,
      {
        bestRow: DiscoveryCandidateRow;
        bestContentRow: DiscoveryCandidateRow | null;
        bestScore: number;
        hitCount: number;
      }
    >();
    for (const row of rawRows) {
      const score = Math.abs(row.bm25_score);
      const hasContentHit = findBestMatchSpan(redactSecrets(row.content), query) !== null;
      const existing = grouped.get(row.session_id);
      if (!existing) {
        grouped.set(row.session_id, {
          bestRow: row,
          bestContentRow: hasContentHit ? row : null,
          bestScore: score,
          hitCount: 1,
        });
      } else {
        existing.hitCount++;
        if (score > existing.bestScore) {
          existing.bestScore = score;
          existing.bestRow = row;
        }
        if (
          hasContentHit &&
          (!existing.bestContentRow || score > Math.abs(existing.bestContentRow.bm25_score))
        ) {
          existing.bestContentRow = row;
        }
      }
    }

    const deduped: Array<DiscoveryCandidateRow & { combinedScore: number }> = [...grouped.values()]
      .map((g) => {
        const chosen = g.bestContentRow ?? g.bestRow;
        // Modest multi-hit boost (e.g. matching both title and message content)
        const combinedScore = g.bestScore * (1 + Math.min(0.35, (g.hitCount - 1) * 0.15));
        return { ...chosen, combinedScore };
      })
      .sort((a, b) => b.combinedScore - a.combinedScore || b.updated_at - a.updated_at)
      .slice(0, limit);

    const response: SessionSearchDiscoveryResponse = {
      shape: "discovery",
      query: echoedQuery.text,
      results: [],
      estimated_tokens: maxTokens,
      max_tokens: maxTokens,
      truncated: echoedQuery.truncated,
      index_status: indexStatus,
    };

    const fits = (): boolean => measurePayloadTokens(response) <= maxTokens;
    const loadSessionMessagesBySeq = (sid: string, seqs: number[]): Map<number, StoredMessageRow> => {
      const map = new Map<number, StoredMessageRow>();
      if (seqs.length === 0) return map;
      const unique = [...new Set(seqs)].filter((s) => s >= 0);
      if (unique.length === 0) return map;
      const placeholders = unique.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT id, session_id, seq, turn, role, tool_name, timestamp, content, raw_length
           FROM session_messages
           WHERE session_id = ? AND seq IN (${placeholders})
           ORDER BY seq ASC`,
        )
        .all(sid, ...unique) as unknown as StoredMessageRow[];
      for (const r of rows) map.set(r.seq, r);
      return map;
    };

    for (let rank = 0; rank < deduped.length; rank++) {
      const cand = deduped[rank]!;
      const itemDetail: "full" | "compact" =
        detailMode === "full"
          ? "full"
          : detailMode === "compact"
            ? "compact"
            : rank === 0
              ? "full"
              : "compact";

      const safeTitle = redactSecrets(cand.title);
      const safeCwd = redactSecrets(cand.cwd);
      const snippetSource = findBestMatchSpan(redactSecrets(cand.content), query)
        ? cand.content
        : safeTitle || cand.content;

      const item: SessionSearchDiscoveryItem = {
        session_id: redactSecrets(cand.session_id),
        title: safeTitle,
        cwd: safeCwd,
        origin: cand.origin,
        started_at: cand.started_at,
        updated_at: cand.updated_at,
        message_count: cand.message_count,
        score: Number(cand.combinedScore.toFixed(4)),
        detail: itemDetail,
        snippet: buildHighlightedSnippet(snippetSource, query, DEFAULT_SNIPPET_CHARS),
        anchor_seq: cand.seq,
        anchor_message_id: cand.id,
      };

      // Priority (1): Session metadata + snippet
      response.results.push(item);
      if (!fits()) {
        // Try shrinking snippet/title before dropping the session.
        item.snippet = buildHighlightedSnippet(snippetSource, query, 90);
        if (!fits() && item.title.length > 60) {
          item.title = collapseSingleLine(item.title, 60);
        }
        if (!fits()) {
          if (rank === 0) {
            item.snippet = "";
            item.title = collapseSingleLine(item.title, 32);
            item.cwd = "";
          }
          if (!fits()) {
            response.results.pop();
            response.truncated = true;
            break;
          }
        }
        response.truncated = true;
      }

      // Priority (2): Centered anchor message (strictly packed BEFORE any neighbor/bookend).
      // On tight budgets (e.g. max_tokens = 200), shrink snippet/title first if needed so
      // the centered anchor message gets guaranteed room.
      const ensureAnchorHeadroom = (): void => {
        if (maxTokens - measurePayloadTokens(response) >= 65) return;
        const tighterSnippet = buildHighlightedSnippet(snippetSource, query, 72);
        if (tighterSnippet.length < item.snippet.length) {
          item.snippet = tighterSnippet;
          response.truncated = true;
        }
        if (maxTokens - measurePayloadTokens(response) < 65 && item.title.length > 48) {
          item.title = collapseSingleLine(item.title, 48);
          response.truncated = true;
        }
      };

      ensureAnchorHeadroom();
      const tryPackAnchor = (): boolean => {
        const rem = maxTokens - measurePayloadTokens(response);
        const anchorCap = Math.min(DEFAULT_ANCHOR_MAX_TOKENS, Math.max(16, rem));
        const fitted = fitCroppedMessageView(
          cand,
          query,
          anchorCap,
          (v) => {
            if (v) item.anchor = v;
            else delete item.anchor;
          },
          fits,
        );
        if (fitted) {
          if (fitted.cropped) response.truncated = true;
          return true;
        }
        return false;
      };

      let anchorPacked = tryPackAnchor();
      if (!anchorPacked && rank === 0) {
        // Under extreme tight budget (e.g. 200 tokens), trim snippet/title/cwd further so the
        // centered anchor message still packs instead of being dropped.
        const prevSnippet = item.snippet;
        const prevTitle = item.title;
        const prevCwd = item.cwd;
        item.snippet = buildHighlightedSnippet(snippetSource, query, 48);
        anchorPacked = tryPackAnchor();
        if (!anchorPacked) {
          item.snippet = "";
          if (item.title.length > 24) item.title = collapseSingleLine(item.title, 24);
          item.cwd = "";
          anchorPacked = tryPackAnchor();
        }
        if (!anchorPacked) {
          item.title = "";
          anchorPacked = tryPackAnchor();
        }
        if (anchorPacked) {
          response.truncated = true;
        } else {
          item.snippet = prevSnippet;
          item.title = prevTitle;
          item.cwd = prevCwd;
          response.truncated = true;
        }
      } else if (!anchorPacked) {
        response.truncated = true;
      }

      // Hard priority invariant: NEVER pack any neighbor or bookend unless the anchor itself packed!
      if (itemDetail !== "full" || !item.anchor) {
        continue;
      }

      // Priority (3): Outward neighbors (±1, ±2, ..., ±window)
      const neighborSeqOrder: number[] = [];
      for (let d = 1; d <= windowSize; d++) {
        if (cand.seq - d >= 0) neighborSeqOrder.push(cand.seq - d);
        if (cand.seq + d < cand.message_count) neighborSeqOrder.push(cand.seq + d);
      }

      const bookendStartSeqs = [0, 1].filter((s) => s < cand.message_count);
      const bookendEndSeqs = [cand.message_count - 2, cand.message_count - 1].filter(
        (s) => s >= 0 && s < cand.message_count,
      );

      const preloadMap = loadSessionMessagesBySeq(cand.session_id, [
        ...neighborSeqOrder,
        ...bookendStartSeqs,
        ...bookendEndSeqs,
      ]);

      const includedSeqs = new Set<number>([cand.seq]);
      const acceptedNeighbors: SessionSearchMessageView[] = [];

      if (neighborSeqOrder.length > 0) {
        item.neighbors = [];
        for (const nSeq of neighborSeqOrder) {
          const row = preloadMap.get(nSeq);
          if (!row) continue;
          const rem = maxTokens - measurePayloadTokens(response);
          if (rem <= 24) {
            response.truncated = true;
            break;
          }
          const msgCap = Math.min(DEFAULT_NEIGHBOR_MAX_TOKENS, Math.max(12, rem));
          const fitted = fitCroppedMessageView(
            row,
            undefined,
            msgCap,
            (v) => {
              item.neighbors = v
                ? [...acceptedNeighbors, v].sort((a, b) => a.seq - b.seq)
                : [...acceptedNeighbors].sort((a, b) => a.seq - b.seq);
            },
            fits,
          );
          if (fitted) {
            acceptedNeighbors.push(fitted.view);
            item.neighbors = [...acceptedNeighbors].sort((a, b) => a.seq - b.seq);
            includedSeqs.add(nSeq);
            if (fitted.cropped) response.truncated = true;
          } else {
            response.truncated = true;
            break;
          }
        }
        if (item.neighbors.length === 0) {
          delete item.neighbors;
        }
      }

      // Priority (4): bookend_start (first 2) and bookend_end (last 2) not already included
      const tryPackBookends = (
        seqs: number[],
        field: "bookend_start" | "bookend_end",
      ): void => {
        const candidates = seqs.filter((s) => !includedSeqs.has(s));
        if (candidates.length === 0) return;
        const accepted: SessionSearchMessageView[] = [];
        item[field] = [];
        for (const bSeq of candidates) {
          const row = preloadMap.get(bSeq);
          if (!row) continue;
          const rem = maxTokens - measurePayloadTokens(response);
          if (rem <= 24) {
            response.truncated = true;
            break;
          }
          const msgCap = Math.min(DEFAULT_BOOKEND_MAX_TOKENS, Math.max(12, rem));
          const fitted = fitCroppedMessageView(
            row,
            undefined,
            msgCap,
            (v) => {
              item[field] = v ? [...accepted, v] : [...accepted];
            },
            fits,
          );
          if (fitted) {
            accepted.push(fitted.view);
            item[field] = [...accepted];
            includedSeqs.add(bSeq);
            if (fitted.cropped) response.truncated = true;
          } else {
            response.truncated = true;
            break;
          }
        }
        if (accepted.length === 0) {
          delete item[field];
        }
      };

      tryPackBookends(bookendStartSeqs, "bookend_start");
      tryPackBookends(bookendEndSeqs, "bookend_end");
    }

    finalizeTokenCount(response);
    if (response.estimated_tokens > maxTokens) {
      response.truncated = true;
      for (let guard = 0; guard < 32 && response.estimated_tokens > maxTokens; guard++) {
        const last = response.results[response.results.length - 1];
        if (!last) break;
        if (last.bookend_end && last.bookend_end.length > 0) {
          last.bookend_end.pop();
          if (last.bookend_end.length === 0) delete last.bookend_end;
        } else if (last.bookend_start && last.bookend_start.length > 0) {
          last.bookend_start.pop();
          if (last.bookend_start.length === 0) delete last.bookend_start;
        } else if (last.neighbors && last.neighbors.length > 0) {
          last.neighbors.pop();
          if (last.neighbors.length === 0) delete last.neighbors;
        } else if (response.results.length > 1) {
          response.results.pop();
        } else if (last.anchor && last.anchor.content.length > 12) {
          const curTok = Math.max(4, estimateShadowTextTokens(last.anchor.content));
          const excess = Math.max(1, response.estimated_tokens - maxTokens);
          const shrunk = cropMessageAroundMatch(
            last.anchor.content,
            query,
            Math.max(4, curTok - excess - 2),
          );
          if (shrunk.content.length < last.anchor.content.length) {
            last.anchor.content = shrunk.content;
            last.anchor.cropped = true;
          } else {
            last.snippet = "";
          }
        } else if (last.snippet.length > 0) {
          last.snippet = "";
        } else {
          break;
        }
        finalizeTokenCount(response);
      }
    }
    return response;
  }

  // -------------------------------------------------------------------------
  // Shape 2: Scroll (`session_id` + `around_seq` or `around_message_id`)
  // -------------------------------------------------------------------------

  private async executeScroll(
    params: SessionSearchParams,
    sessionId: string,
    maxTokens: number,
    context: { currentSessionId?: string; signal?: AbortSignal },
  ): Promise<SessionSearchScrollResponse> {
    const windowSize = clampInt(params.window, DEFAULT_SCROLL_WINDOW, 0, MAX_WINDOW);
    const roleFilter =
      params.role === "user" || params.role === "assistant" || params.role === "tool"
        ? params.role
        : undefined;

    const indexStatus = await this.syncStep({
      budgetMs: this.syncBudgetMs,
      signal: context.signal,
      targetSessionId: sessionId,
      includeSubagents: false,
    });

    const echoedSessionId = formatBoundedEchoedText(
      sessionId,
      MAX_ECHOED_SESSION_ID_CHARS,
      maxTokens,
    );
    const db = this.ensureDb();
    const sess = db
      .prepare("SELECT * FROM indexed_sessions WHERE session_id = ? AND content_indexed = 1")
      .get(sessionId) as IndexedSessionRow | undefined;

    if (!sess) {
      return finalizeTokenCount({
        shape: "scroll" as const,
        session_id: echoedSessionId.text,
        found: false,
        messages: [],
        messages_before: 0,
        messages_after: 0,
        estimated_tokens: 0,
        max_tokens: maxTokens,
        truncated: echoedSessionId.truncated,
        index_status: indexStatus,
      });
    }

    let anchorSeq = 0;
    let anchorMsgId: number | undefined;
    if (
      typeof params.around_message_id === "number" &&
      Number.isFinite(params.around_message_id)
    ) {
      const foundMsg = db
        .prepare("SELECT id, seq FROM session_messages WHERE session_id = ? AND id = ?")
        .get(sessionId, Math.floor(params.around_message_id)) as
        | { id: number; seq: number }
        | undefined;
      if (foundMsg) {
        anchorSeq = foundMsg.seq;
        anchorMsgId = foundMsg.id;
      }
    } else if (typeof params.around_seq === "number" && Number.isFinite(params.around_seq)) {
      anchorSeq = Math.max(
        0,
        Math.min(Math.max(0, sess.message_count - 1), Math.floor(params.around_seq)),
      );
    }

    const startSeq = Math.max(0, anchorSeq - windowSize);
    const endSeq = Math.min(Math.max(0, sess.message_count - 1), anchorSeq + windowSize);

    const rows = roleFilter
      ? (db
          .prepare(
            `SELECT id, session_id, seq, turn, role, tool_name, timestamp, content, raw_length
             FROM session_messages
             WHERE session_id = ? AND seq BETWEEN ? AND ? AND role = ?
             ORDER BY seq ASC`,
          )
          .all(sessionId, startSeq, endSeq, roleFilter) as unknown as StoredMessageRow[])
      : (db
          .prepare(
            `SELECT id, session_id, seq, turn, role, tool_name, timestamp, content, raw_length
             FROM session_messages
             WHERE session_id = ? AND seq BETWEEN ? AND ?
             ORDER BY seq ASC`,
          )
          .all(sessionId, startSeq, endSeq) as unknown as StoredMessageRow[]);

    const bySeq = new Map<number, StoredMessageRow>();
    for (const r of rows) bySeq.set(r.seq, r);
    if (anchorMsgId === undefined && bySeq.has(anchorSeq)) {
      anchorMsgId = bySeq.get(anchorSeq)!.id;
    }

    // Build outward packing order from anchorSeq: 0, -1, +1, -2, +2, ...
    const outwardSeqs: number[] = [];
    if (bySeq.has(anchorSeq)) outwardSeqs.push(anchorSeq);
    for (let d = 1; d <= windowSize; d++) {
      if (bySeq.has(anchorSeq - d)) outwardSeqs.push(anchorSeq - d);
      if (bySeq.has(anchorSeq + d)) outwardSeqs.push(anchorSeq + d);
    }

    const response: SessionSearchScrollResponse = {
      shape: "scroll",
      session_id: echoedSessionId.text,
      found: true,
      session: toSessionMeta(sess, false),
      anchor_seq: anchorSeq,
      ...(anchorMsgId !== undefined ? { anchor_message_id: anchorMsgId } : {}),
      messages: [],
      messages_before: anchorSeq,
      messages_after: Math.max(0, sess.message_count - anchorSeq),
      estimated_tokens: maxTokens,
      max_tokens: maxTokens,
      truncated: echoedSessionId.truncated,
      index_status: indexStatus,
    };

    const updateScrollCounters = (): void => {
      if (response.messages.length > 0) {
        const firstSeq = response.messages[0]!.seq;
        const lastSeq = response.messages[response.messages.length - 1]!.seq;
        response.messages_before = firstSeq;
        response.messages_after = Math.max(0, sess.message_count - 1 - lastSeq);
      } else {
        response.messages_before = anchorSeq;
        response.messages_after = Math.max(0, sess.message_count - anchorSeq);
      }
    };

    const fits = (): boolean => {
      updateScrollCounters();
      return measurePayloadTokens(response) <= maxTokens;
    };
    // Guarantee headroom for at least the shrunk anchor message even at tight max_tokens = 200.
    if (response.session && maxTokens - measurePayloadTokens(response) < 65) {
      if (response.session.title.length > 32) {
        response.session.title = collapseSingleLine(response.session.title, 32);
        response.truncated = true;
      }
      if (maxTokens - measurePayloadTokens(response) < 65 && response.session.cwd.length > 0) {
        response.session.cwd = "";
        response.truncated = true;
      }
      if (maxTokens - measurePayloadTokens(response) < 65 && response.session.title.length > 0) {
        response.session.title = "";
        response.truncated = true;
      }
    }
    const perMsgCap = Math.max(80, Math.floor(maxTokens / Math.max(2, Math.min(outwardSeqs.length, 6))));
    const accepted: SessionSearchMessageView[] = [];

    for (let i = 0; i < outwardSeqs.length; i++) {
      const seq = outwardSeqs[i]!;
      const row = bySeq.get(seq)!;
      updateScrollCounters();
      const rem = maxTokens - measurePayloadTokens(response);
      if (rem <= 16) {
        response.truncated = true;
        break;
      }
      const cap = i === 0 ? Math.min(DEFAULT_ANCHOR_MAX_TOKENS, Math.max(16, rem)) : Math.min(perMsgCap, Math.max(12, rem));
      const fitted = fitCroppedMessageView(
        row,
        undefined,
        cap,
        (v) => {
          response.messages = v
            ? [...accepted, v].sort((a, b) => a.seq - b.seq)
            : [...accepted].sort((a, b) => a.seq - b.seq);
          updateScrollCounters();
        },
        fits,
      );
      if (fitted) {
        accepted.push(fitted.view);
        response.messages = [...accepted].sort((a, b) => a.seq - b.seq);
        updateScrollCounters();
        if (fitted.cropped) response.truncated = true;
      } else {
        response.truncated = true;
        break;
      }
    }

    enforceMessageListBudget(response, anchorSeq, updateScrollCounters);
    return response;
  }

  // -------------------------------------------------------------------------
  // Shape 3: Read (`session_id` without anchor)
  // -------------------------------------------------------------------------

  private async executeRead(
    params: SessionSearchParams,
    sessionId: string,
    maxTokens: number,
    context: { currentSessionId?: string; signal?: AbortSignal },
  ): Promise<SessionSearchReadResponse> {
    const roleFilter =
      params.role === "user" || params.role === "assistant" || params.role === "tool"
        ? params.role
        : undefined;

    const indexStatus = await this.syncStep({
      budgetMs: this.syncBudgetMs,
      signal: context.signal,
      targetSessionId: sessionId,
      includeSubagents: false,
    });

    const echoedSessionId = formatBoundedEchoedText(
      sessionId,
      MAX_ECHOED_SESSION_ID_CHARS,
      maxTokens,
    );
    const db = this.ensureDb();
    const sess = db
      .prepare("SELECT * FROM indexed_sessions WHERE session_id = ? AND content_indexed = 1")
      .get(sessionId) as IndexedSessionRow | undefined;

    if (!sess) {
      return finalizeTokenCount({
        shape: "read" as const,
        session_id: echoedSessionId.text,
        found: false,
        messages: [],
        omitted_messages: 0,
        estimated_tokens: 0,
        max_tokens: maxTokens,
        truncated: echoedSessionId.truncated,
        index_status: indexStatus,
      });
    }

    const rows = roleFilter
      ? (db
          .prepare(
            `SELECT id, session_id, seq, turn, role, tool_name, timestamp, content, raw_length
             FROM session_messages
             WHERE session_id = ? AND role = ?
             ORDER BY seq ASC`,
          )
          .all(sessionId, roleFilter) as unknown as StoredMessageRow[])
      : (db
          .prepare(
            `SELECT id, session_id, seq, turn, role, tool_name, timestamp, content, raw_length
             FROM session_messages
             WHERE session_id = ?
             ORDER BY seq ASC`,
          )
          .all(sessionId) as unknown as StoredMessageRow[]);

    const response: SessionSearchReadResponse = {
      shape: "read",
      session_id: echoedSessionId.text,
      found: true,
      session: toSessionMeta(sess, false),
      messages: [],
      omitted_messages: 0,
      estimated_tokens: maxTokens,
      max_tokens: maxTokens,
      truncated: echoedSessionId.truncated,
      index_status: indexStatus,
    };

    const fits = (): boolean => measurePayloadTokens(response) <= maxTokens;
    if (!fits() && response.session) {
      response.session.title = collapseSingleLine(response.session.title, 40);
      if (!fits()) response.session.cwd = "";
      response.truncated = true;
    }

    // First try full session verbatim if it fits in maxTokens!
    const fullViews = rows.map((r) => toMessageView(r));
    response.messages = fullViews;
    if (fits()) {
      return finalizeTokenCount(response);
    }

    // Otherwise pack head + tail alternating so caller gets beginning and conclusion!
    // Reserve exact/worst-case `omitted_messages` digits BEFORE fitting messages.
    const updateReadCounters = (): void => {
      response.omitted_messages = Math.max(0, rows.length - response.messages.length);
    };
    const fitsWithReadCounters = (): boolean => {
      updateReadCounters();
      return measurePayloadTokens(response) <= maxTokens;
    };

    response.messages = [];
    response.truncated = true;
    updateReadCounters();
    if (response.session && maxTokens - measurePayloadTokens(response) < 65) {
      if (response.session.title.length > 32) {
        response.session.title = collapseSingleLine(response.session.title, 32);
      }
      if (maxTokens - measurePayloadTokens(response) < 65 && response.session.cwd.length > 0) {
        response.session.cwd = "";
      }
      if (maxTokens - measurePayloadTokens(response) < 65 && response.session.title.length > 0) {
        response.session.title = "";
      }
    }
    const perMsgCap = Math.max(60, Math.floor(maxTokens / 6));
    const accepted: SessionSearchMessageView[] = [];

    // Alternating head (0, 1, 2, ...) and tail (N-1, N-2, ...) order
    const headTailOrder: number[] = [];
    let lo = 0;
    let hi = rows.length - 1;
    while (lo <= hi) {
      headTailOrder.push(lo);
      if (hi !== lo) headTailOrder.push(hi);
      lo++;
      hi--;
    }

    for (let i = 0; i < headTailOrder.length; i++) {
      const idx = headTailOrder[i]!;
      const row = rows[idx]!;
      updateReadCounters();
      const rem = maxTokens - measurePayloadTokens(response);
      if (rem <= 16) break;
      const cap = i === 0 ? Math.max(perMsgCap, Math.min(DEFAULT_ANCHOR_MAX_TOKENS, rem)) : Math.min(perMsgCap, Math.max(12, rem));
      const fitted = fitCroppedMessageView(
        row,
        undefined,
        cap,
        (v) => {
          response.messages = v
            ? [...accepted, v].sort((a, b) => a.seq - b.seq)
            : [...accepted].sort((a, b) => a.seq - b.seq);
          updateReadCounters();
        },
        fitsWithReadCounters,
      );
      if (fitted) {
        accepted.push(fitted.view);
        response.messages = [...accepted].sort((a, b) => a.seq - b.seq);
        updateReadCounters();
      } else {
        break;
      }
    }

    enforceMessageListBudget(response, rows[0]?.seq, updateReadCounters);
    return response;
  }

  // -------------------------------------------------------------------------
  // Shape 4: Browse (neither `query` nor `session_id`)
  // -------------------------------------------------------------------------

  private async executeBrowse(
    params: SessionSearchParams,
    maxTokens: number,
    context: { currentSessionId?: string; signal?: AbortSignal },
  ): Promise<SessionSearchBrowseResponse> {
    const includeSubagents = Boolean(params.include_subagents);
    const includeCurrent = Boolean(params.include_current);
    const limit = clampInt(params.limit, DEFAULT_BROWSE_LIMIT, 1, MAX_BROWSE_LIMIT);
    const workspaceFilter = normalizeWorkspaceFilter(params.workspace);
    const sinceMs = parseTimeBound(params.since, "since");
    const untilMs = parseTimeBound(params.until, "until");

    const indexStatus = await this.syncStep({
      budgetMs: this.syncBudgetMs,
      signal: context.signal,
      includeSubagents,
    });

    const db = this.ensureDb();
    const whereClauses: string[] = ["s.content_indexed = 1"];
    const bindArgs: Array<string | number> = [];

    if (!includeSubagents) {
      whereClauses.push("s.origin != 'subagent'");
    }
    if (!includeCurrent && context.currentSessionId) {
      whereClauses.push("s.session_id != ?");
      bindArgs.push(context.currentSessionId);
    }
    if (workspaceFilter) {
      whereClauses.push("LOWER(REPLACE(s.cwd, '\\', '/')) LIKE ? ESCAPE '\\'");
      bindArgs.push(`%${escapeSqlLike(workspaceFilter)}%`);
    }
    if (sinceMs !== undefined) {
      whereClauses.push("s.updated_at >= ?");
      bindArgs.push(sinceMs);
    }
    if (untilMs !== undefined) {
      whereClauses.push("s.started_at <= ?");
      bindArgs.push(untilMs);
    }

    const filtered = db
      .prepare(
        `SELECT s.* FROM indexed_sessions s
         WHERE ${whereClauses.join(" AND ")}
         ORDER BY s.updated_at DESC, s.started_at DESC
         LIMIT ?`,
      )
      .all(...bindArgs, limit) as unknown as IndexedSessionRow[];

    const response: SessionSearchBrowseResponse = {
      shape: "browse",
      sessions: [],
      total_indexed_sessions: indexStatus.indexed_sessions,
      estimated_tokens: maxTokens,
      max_tokens: maxTokens,
      truncated: false,
      index_status: indexStatus,
    };

    const fits = (): boolean => measurePayloadTokens(response) <= maxTokens;
    for (const row of filtered) {
      const meta = toSessionMeta(row, true);
      response.sessions.push(meta);
      if (!fits()) {
        // Try dropping preview first on tight budgets.
        delete meta.preview;
        if (!fits()) {
          response.sessions.pop();
          response.truncated = true;
          break;
        }
        response.truncated = true;
      }
    }

    finalizeTokenCount(response);
    if (response.estimated_tokens > maxTokens) {
      response.truncated = true;
      while (response.sessions.length > 0 && response.estimated_tokens > maxTokens) {
        const last = response.sessions[response.sessions.length - 1]!;
        if (last.preview) {
          delete last.preview;
        } else {
          response.sessions.pop();
        }
        finalizeTokenCount(response);
      }
    }
    return response;
  }

  /**
   * Cleanly cancel any pending background warm-up timer, abort in-flight sync,
   * wait for it to unwind, and close the SQLite handle with zero leaked handles.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    if (this.warmupTimer) {
      clearTimeout(this.warmupTimer);
      this.warmupTimer = null;
    }
    if (this.warmupAbort && !this.warmupAbort.signal.aborted) {
      this.warmupAbort.abort(new Error("SessionSearchIndex disposed"));
    }

    if (this.activeWarmupPromise) {
      await this.activeWarmupPromise.catch(() => undefined);
    }
    if (this.activeSyncPromise) {
      await this.activeSyncPromise.catch(() => undefined);
    }

    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors during teardown.
      }
      this.db = null;
    }
  }
}
