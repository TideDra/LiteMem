import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import zlib from "node:zlib";
import { blobToFloat32, float32ToBlob, normalizeVector } from "../../src/embedding.ts";
import {
  buildFtsQuery,
  extractQuerySegments,
  tokenizeForFts,
} from "../../src/tokenizer.ts";
import { estimateShadowTextTokens } from "./shadow-session.ts";

export const SESSION_SEARCH_SCHEMA_VERSION = 2;
export const DEFAULT_SESSION_SEARCH_MAX_TOKENS = 3500;
export const MIN_SESSION_SEARCH_MAX_TOKENS = 200;
export const MAX_SESSION_SEARCH_MAX_TOKENS = 16000;
export const DEFAULT_SESSION_SEARCH_SYNC_BUDGET_MS = 2500;

export const MAX_SEMANTIC_CHUNK_CHARS = 1400;
export const MAX_COMPACTION_CHUNKS_PER_EVENT = 24;
export const MAX_COMPACTION_CHUNKS_PER_SESSION = 64;
export const MIN_SEMANTIC_SIMILARITY = 0.42;

const DEFAULT_EMBEDDING_BATCH_SIZE = 8;
const MAX_EMBEDDING_BATCH_SIZE = 32;
const DEFAULT_EMBEDDING_BACKFILL_THROTTLE_MS = 150;
const DEFAULT_QUERY_EMBEDDING_TIMEOUT_MS = 1200;
const EMBEDDER_UNAVAILABLE_COOLDOWN_MS = 60_000;
const HYBRID_RRF_K = 60;

const ROLE_MASK_USER = 1;
const ROLE_MASK_ASSISTANT = 2;
const MAX_TURN_TITLE_PREFIX_CHARS = 72;
const MAX_TURN_USER_CHARS = 450;
const MAX_TURN_ASSISTANT_CHARS = 850;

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
  content_indexed INTEGER NOT NULL DEFAULT 1,
  compaction_indexed INTEGER NOT NULL DEFAULT 0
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

CREATE TABLE IF NOT EXISTS session_semantic_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES indexed_sessions(session_id) ON DELETE CASCADE,
  chunk_kind TEXT NOT NULL CHECK (chunk_kind IN ('turn', 'compaction')),
  chunk_index INTEGER NOT NULL,
  anchor_seq INTEGER NOT NULL,
  turn INTEGER NOT NULL DEFAULT 0,
  timestamp INTEGER NOT NULL DEFAULT 0,
  roles_mask INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  UNIQUE(session_id, chunk_kind, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_session_semantic_chunks_session
  ON session_semantic_chunks (session_id, anchor_seq);

CREATE TABLE IF NOT EXISTS session_chunk_embeddings (
  chunk_id INTEGER PRIMARY KEY REFERENCES session_semantic_chunks(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_chunk_embeddings_model
  ON session_chunk_embeddings (model);
`;

export type SessionMessageRole = "user" | "assistant" | "tool";
export type SessionSearchDetail = "auto" | "full" | "compact";
export type SessionSearchShape = "discovery" | "scroll" | "read" | "browse";
export type SessionSearchMode = "hybrid" | "bm25";
export type SessionSearchMatchChannel = "bm25" | "vector";
export type SessionSemanticChunkKind = "turn" | "compaction";

export interface SessionSearchEmbedResult {
  model: string;
  dims: number;
  vectors: Float32Array[];
}

export interface SessionSearchEmbedder {
  embed(
    texts: string[],
    mode: "document" | "query",
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<SessionSearchEmbedResult | null>;
}

export interface EmbedPendingChunksResult {
  embedded: number;
  batches: number;
  remaining: number;
  unavailable: boolean;
}

export interface SessionSemanticChunkInput {
  chunkKind: SessionSemanticChunkKind;
  chunkIndex: number;
  anchorSeq: number;
  turn: number;
  timestamp: number;
  rolesMask: number;
  content: string;
  contentHash: string;
}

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
  embedded_chunks?: number;
  pending_embeddings?: number;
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
  match_channels?: SessionSearchMatchChannel[];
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
  search_mode: SessionSearchMode;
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
  /** Other hosts can supply an authorized catalogue in place of local DSH archives. */
  discoverArchives?: (signal?: AbortSignal) => Promise<DiscoveredArchive[]>;
  defaultMaxTokens?: number;
  syncBudgetMs?: number;
  log?: (message: string) => void;
  embedder?: SessionSearchEmbedder;
  embeddingBatchSize?: number;
  embeddingBackfillThrottleMs?: number;
  queryEmbeddingTimeoutMs?: number;
  enableBackgroundEmbeddingBackfill?: boolean;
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

/** Apply the same storage budget to normalized messages from other hosts. */
export function boundSessionContent(text: string, role: SessionMessageRole, toolCall = false): string {
  const max = role !== "tool" ? MAX_STORED_USER_ASSISTANT_CHARS
    : toolCall ? MAX_STORED_TOOL_CALL_ARGS_CHARS : MAX_STORED_TOOL_RESULT_CHARS;
  return capHeadTail(text, max);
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

export interface ParsedSessionMessage {
  seq: number;
  turn: number;
  role: SessionMessageRole;
  toolName: string;
  timestamp: number;
  content: string;
  rawLength: number;
}

export interface ParsedCompactionEvent {
  anchorSeq: number;
  turn: number;
  timestamp: number;
  summaryText: string;
}

export type ParseArchiveResult =
  | {
      ok: true;
      skippedSubagent: true;
      meta: ParsedSessionMeta;
      messages: [];
      compactionEvents: [];
    }
  | {
      ok: true;
      skippedSubagent: false;
      meta: ParsedSessionMeta;
      messages: ParsedSessionMessage[];
      compactionEvents: ParsedCompactionEvent[];
    }
  | {
      ok: false;
      error: string;
    };

// ---------------------------------------------------------------------------
// Redacted Semantic Chunk Builders (Turn & Compaction Summary)
// ---------------------------------------------------------------------------

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function truncateChunkText(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 3) {
    return normalized.slice(0, adjustSurrogateEnd(normalized, Math.max(0, maxChars)));
  }
  const budget = maxChars - 3;
  const rawCut = adjustSurrogateEnd(normalized, budget);
  const slice = normalized.slice(0, rawCut);
  const minBoundary = Math.floor(budget * 0.78);
  const boundary = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  const end = boundary >= minBoundary ? adjustSurrogateEnd(normalized, boundary) : rawCut;
  return `${normalized.slice(0, end).trimEnd()}...`;
}

export function buildTurnSemanticChunks(
  sessionTitle: string,
  messages: ReadonlyArray<{
    seq: number;
    turn: number;
    role: SessionMessageRole;
    timestamp: number;
    content: string;
  }>,
  maxChars: number = MAX_SEMANTIC_CHUNK_CHARS,
): SessionSemanticChunkInput[] {
  const effectiveMax = Math.max(120, Math.min(MAX_SEMANTIC_CHUNK_CHARS, Math.floor(maxChars)));
  const cleanTitle = collapseSingleLine(redactSecrets(sessionTitle), MAX_TURN_TITLE_PREFIX_CHARS);
  const titlePrefix = cleanTitle ? `[${cleanTitle}]` : "";

  interface TurnBucket {
    turn: number;
    userMsgs: Array<{ seq: number; timestamp: number; content: string }>;
    assistantMsgs: Array<{ seq: number; timestamp: number; content: string }>;
  }

  const buckets = new Map<number, TurnBucket>();
  const orderedTurnKeys: number[] = [];

  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const safe = redactSecrets(m.content).trim();
    if (!safe) continue;
    let bucket = buckets.get(m.turn);
    if (!bucket) {
      bucket = { turn: m.turn, userMsgs: [], assistantMsgs: [] };
      buckets.set(m.turn, bucket);
      orderedTurnKeys.push(m.turn);
    }
    if (m.role === "user") {
      bucket.userMsgs.push({ seq: m.seq, timestamp: m.timestamp, content: safe });
    } else {
      bucket.assistantMsgs.push({ seq: m.seq, timestamp: m.timestamp, content: safe });
    }
  }

  const chunks: SessionSemanticChunkInput[] = [];
  for (const turnKey of orderedTurnKeys) {
    const bucket = buckets.get(turnKey)!;
    const hasUser = bucket.userMsgs.length > 0;
    const hasAssistant = bucket.assistantMsgs.length > 0;
    const rolesMask = (hasUser ? ROLE_MASK_USER : 0) | (hasAssistant ? ROLE_MASK_ASSISTANT : 0);
    if (rolesMask === 0) continue;

    const anchorMsg = hasUser ? bucket.userMsgs[0]! : bucket.assistantMsgs[0]!;
    let lastTs = anchorMsg.timestamp;
    for (const u of bucket.userMsgs) {
      if (u.timestamp > lastTs) lastTs = u.timestamp;
    }
    for (const a of bucket.assistantMsgs) {
      if (a.timestamp > lastTs) lastTs = a.timestamp;
    }

    const prefixCost = titlePrefix ? titlePrefix.length + 1 : 0;
    const bodyBudget = Math.max(80, effectiveMax - prefixCost);

    let userCap = MAX_TURN_USER_CHARS;
    let assistantCap = MAX_TURN_ASSISTANT_CHARS;
    if (hasUser && !hasAssistant) {
      userCap = Math.max(60, bodyBudget - 6);
    } else if (!hasUser && hasAssistant) {
      assistantCap = Math.max(60, bodyBudget - 11);
    } else {
      const overhead = 6 + 1 + 11; // "User: " + "\n" + "Assistant: "
      const avail = Math.max(60, bodyBudget - overhead);
      if (userCap + assistantCap > avail) {
        userCap = Math.max(30, Math.floor(avail * 0.35));
        assistantCap = Math.max(30, avail - userCap);
      }
    }

    let userText = "";
    if (hasUser) {
      const combinedUser = bucket.userMsgs.map((u) => u.content).join("\n");
      userText = truncateChunkText(combinedUser, userCap);
    }

    let assistantText = "";
    if (hasAssistant) {
      // Prefer the concluding non-empty assistant message of the turn; if it is tiny (< 40 chars)
      // and an earlier assistant message exists in the same turn, prepend the penultimate one.
      const lastAssistant = bucket.assistantMsgs[bucket.assistantMsgs.length - 1]!;
      let chosenAssistant = lastAssistant.content;
      if (bucket.assistantMsgs.length > 1 && chosenAssistant.length < 40) {
        const prevAssistant = bucket.assistantMsgs[bucket.assistantMsgs.length - 2]!;
        chosenAssistant = `${prevAssistant.content}\n${chosenAssistant}`;
      }
      assistantText = truncateChunkText(chosenAssistant, assistantCap);
    }

    const parts: string[] = [];
    if (titlePrefix) parts.push(titlePrefix);
    if (userText) parts.push(`User: ${userText}`);
    if (assistantText) parts.push(`Assistant: ${assistantText}`);

    let content = redactSecrets(parts.join("\n"));
    if (content.length > effectiveMax) {
      content = redactSecrets(truncateChunkText(content, effectiveMax));
    }
    if (!content) continue;

    chunks.push({
      chunkKind: "turn",
      chunkIndex: chunks.length,
      anchorSeq: anchorMsg.seq,
      turn: bucket.turn,
      timestamp: anchorMsg.timestamp || lastTs,
      rolesMask,
      content,
      contentHash: sha256Hex(content),
    });
  }

  return chunks;
}

const COMPACTION_WRAPPER_TAG_RE = /<\/?(?:CONTEXT_SUMMARY|summary)\b[^>]*>/gi;
const COMPACTION_BOILERPLATE_LINE_RE =
  /^(?:this session is being continued from a previous conversation[^\n]*|the conversation is summarized below:?|here is a summary of the conversation[^\n]*|below is a summary of the conversation[^\n]*|context summary:?|conversation summary:?|summary:?)\s*$/i;

export function cleanCompactionSummaryText(raw: string): string {
  if (!raw) return "";
  const unwrapped = raw.replace(COMPACTION_WRAPPER_TAG_RE, "");
  const lines = unwrapped.replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  while (start < lines.length) {
    const trimmed = lines[start]!.trim();
    if (trimmed.length === 0 || COMPACTION_BOILERPLATE_LINE_RE.test(trimmed)) {
      start++;
      continue;
    }
    break;
  }
  const stripped = lines.slice(start).join("\n");
  return redactSecrets(denoiseSessionText(stripped));
}

function splitLongPiece(text: string, maxChars: number): string[] {
  const pieces: string[] = [];
  let rest = text.trim();
  while (rest.length > maxChars) {
    const rawCut = adjustSurrogateEnd(rest, maxChars);
    const slice = rest.slice(0, rawCut);
    const minCut = Math.floor(maxChars * 0.65);
    const nlCut = slice.lastIndexOf("\n");
    const spCut = slice.lastIndexOf(" ");
    const bestCut = nlCut >= minCut ? nlCut : spCut >= minCut ? spCut : rawCut;
    const safeCut = Math.max(1, adjustSurrogateEnd(rest, bestCut));
    const head = rest.slice(0, safeCut).trim();
    if (head) pieces.push(head);
    rest = rest.slice(safeCut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

export function splitCompactionSummaryIntoChunks(
  cleanedText: string,
  maxChars: number = MAX_SEMANTIC_CHUNK_CHARS,
  maxChunks: number = MAX_COMPACTION_CHUNKS_PER_EVENT,
): string[] {
  const safe = redactSecrets(cleanedText).trim();
  if (!safe || maxChunks <= 0) return [];
  const effectiveMax = Math.max(120, Math.min(MAX_SEMANTIC_CHUNK_CHARS, Math.floor(maxChars)));

  // 1. Split into markdown heading sections (`^#{1,3}\s+`), respecting fenced code blocks.
  const sections: Array<{ heading: string; body: string }> = [];
  const lines = safe.split("\n");
  let curHeading = "";
  let curLines: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flushSection = (): void => {
    const body = curLines.join("\n").trim();
    if (curHeading || body) {
      sections.push({ heading: curHeading, body });
    }
    curLines = [];
  };

  for (const line of lines) {
    const leading = line.replace(/^[ ]{0,3}/, "");
    if (inFence) {
      curLines.push(line);
      if (leading.length >= fenceLen && leading[0] === fenceChar) {
        let run = 0;
        while (run < leading.length && leading[run] === fenceChar) run++;
        if (run >= fenceLen && leading.slice(run).trim().length === 0) {
          inFence = false;
          fenceChar = "";
          fenceLen = 0;
        }
      }
      continue;
    }

    const backtickFence = /^(`{3,})[^`]*$/.exec(leading);
    if (backtickFence) {
      inFence = true;
      fenceChar = "`";
      fenceLen = backtickFence[1]!.length;
      curLines.push(line);
      continue;
    }
    const tildeFence = /^(~{3,})/.exec(leading);
    if (tildeFence) {
      inFence = true;
      fenceChar = "~";
      fenceLen = tildeFence[1]!.length;
      curLines.push(line);
      continue;
    }

    if (/^#{1,3}[ \t]+\S/.test(leading)) {
      flushSection();
      curHeading = truncateChunkText(leading.trim(), Math.min(140, Math.floor(effectiveMax * 0.25)));
      continue;
    }
    curLines.push(line);
  }
  flushSection();

  // 2. Pack sections and paragraph splits into chunks <= effectiveMax, prepending active heading on splits.
  const result: string[] = [];
  let buffer = "";

  const pushChunk = (rawChunk: string): boolean => {
    let finalChunk = redactSecrets(rawChunk.trim());
    if (!finalChunk) return true;
    if (finalChunk.length > effectiveMax) {
      finalChunk = redactSecrets(truncateChunkText(finalChunk, effectiveMax));
    }
    if (!finalChunk) return true;
    result.push(finalChunk);
    return result.length < maxChunks;
  };

  const flushBuffer = (): boolean => {
    if (!buffer) return true;
    const ok = pushChunk(buffer);
    buffer = "";
    return ok;
  };

  for (const sec of sections) {
    if (result.length >= maxChunks) break;
    const wholeSection = sec.heading && sec.body
      ? `${sec.heading}\n${sec.body}`
      : sec.heading || sec.body;
    if (!wholeSection) continue;

    // Small section fits into current buffer directly
    if (buffer && buffer.length + 2 + wholeSection.length <= effectiveMax) {
      buffer = `${buffer}\n\n${wholeSection}`;
      continue;
    }

    // Whole section fits cleanly in its own chunk
    if (wholeSection.length <= effectiveMax) {
      if (!flushBuffer()) break;
      buffer = wholeSection;
      continue;
    }

    // Oversized section: flush prior buffer, then split on paragraphs/lines while prepending active heading
    if (!flushBuffer()) break;

    const headingPrefix = sec.heading ? `${sec.heading}\n` : "";
    const paraBudget = Math.max(40, effectiveMax - headingPrefix.length);
    const rawParas = (sec.body || "")
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);

    const atomicUnits: string[] = [];
    for (const para of rawParas) {
      if (para.length <= paraBudget) {
        atomicUnits.push(para);
      } else {
        const subLines = para.split("\n");
        let lineAcc = "";
        for (const sl of subLines) {
          if (!sl.trim()) continue;
          if (sl.length > paraBudget) {
            if (lineAcc) {
              atomicUnits.push(lineAcc);
              lineAcc = "";
            }
            for (const piece of splitLongPiece(sl, paraBudget)) {
              atomicUnits.push(piece);
            }
          } else if (!lineAcc) {
            lineAcc = sl;
          } else if (lineAcc.length + 1 + sl.length <= paraBudget) {
            lineAcc = `${lineAcc}\n${sl}`;
          } else {
            atomicUnits.push(lineAcc);
            lineAcc = sl;
          }
        }
        if (lineAcc) atomicUnits.push(lineAcc);
      }
    }

    let secBuf = "";
    for (const unit of atomicUnits) {
      if (result.length >= maxChunks) break;
      if (!secBuf) {
        secBuf = `${headingPrefix}${unit}`;
      } else if (secBuf.length + 2 + unit.length <= effectiveMax) {
        secBuf = `${secBuf}\n\n${unit}`;
      } else {
        if (!pushChunk(secBuf)) {
          secBuf = "";
          break;
        }
        secBuf = `${headingPrefix}${unit}`;
      }
    }
    if (secBuf && result.length < maxChunks) {
      if (!pushChunk(secBuf)) break;
    }
  }

  if (buffer && result.length < maxChunks) {
    pushChunk(buffer);
  }

  return result;
}

export function buildCompactionSemanticChunks(
  events: readonly ParsedCompactionEvent[],
  maxChars: number = MAX_SEMANTIC_CHUNK_CHARS,
): SessionSemanticChunkInput[] {
  const chunks: SessionSemanticChunkInput[] = [];
  for (const ev of events) {
    if (chunks.length >= MAX_COMPACTION_CHUNKS_PER_SESSION) break;
    const remainingSessionCap = MAX_COMPACTION_CHUNKS_PER_SESSION - chunks.length;
    const eventCap = Math.min(MAX_COMPACTION_CHUNKS_PER_EVENT, remainingSessionCap);
    const pieces = splitCompactionSummaryIntoChunks(ev.summaryText, maxChars, eventCap);
    for (const piece of pieces) {
      if (chunks.length >= MAX_COMPACTION_CHUNKS_PER_SESSION) break;
      const safe = redactSecrets(piece);
      if (!safe) continue;
      chunks.push({
        chunkKind: "compaction",
        chunkIndex: chunks.length,
        anchorSeq: Math.max(0, ev.anchorSeq),
        turn: ev.turn,
        timestamp: ev.timestamp,
        rolesMask: 0,
        content: safe,
        contentHash: sha256Hex(safe),
      });
    }
  }
  return chunks;
}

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
    const compactionEvents: ParsedCompactionEvent[] = [];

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
            compactionEvents: [],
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

      if (type === "agent-preset/selected") {
        if (typeof data["agentPreset"] === "string" && data["agentPreset"].trim().length > 0) {
          agentPreset = data["agentPreset"].trim();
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

      if (type === "compaction/summary") {
        const rawSummary = extractVisibleTextFromContent(data["summary"]);
        const cleanedSummary = cleanCompactionSummaryText(rawSummary);
        if (cleanedSummary) {
          compactionEvents.push({
            anchorSeq: Math.max(0, messages.length - 1),
            turn: eventTurn,
            timestamp: msgTimestamp,
            summaryText: cleanedSummary,
          });
        }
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
        compactionEvents,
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
  // Sanitize ASCII control characters (which JSON-escape to 6-char \u00XX sequences) before collapsing whitespace.
  const sanitized = redactSecrets(raw)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const tokenCap = Math.min(36, Math.max(12, Math.floor(maxTokensBudget * 0.2)));
  let out = sanitized;
  let truncated = false;
  if (out.length > maxChars) {
    const cut = adjustSurrogateEnd(out, Math.max(1, maxChars - 3));
    out = `${out.slice(0, cut)}...`;
    truncated = true;
  }
  // Measure JSON-serialized token cost so escaped chars (e.g. \", \\, surrogate/unicode) never overflow.
  if (estimateShadowTextTokens(JSON.stringify(out)) > tokenCap) {
    let lo = 0;
    let hi = out.length;
    let best = "";
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const end = adjustSurrogateEnd(out, mid);
      const candidate = mid === 0 ? "" : `${out.slice(0, end)}...`;
      if (estimateShadowTextTokens(JSON.stringify(candidate)) <= tokenCap) {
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

/**
 * Guarantee an envelope's echoed `query` or `session_id` never pushes the serialized
 * response above `max_tokens` (even with 0 results/messages under tight budgets).
 */
function enforceEchoedFieldBudget<
  K extends "query" | "session_id",
  T extends Record<K, string> & {
    estimated_tokens: number;
    max_tokens: number;
    truncated: boolean;
  },
>(response: T, field: K): T {
  finalizeTokenCount(response);
  if (response.estimated_tokens <= response.max_tokens) return response;

  const original = response[field];
  if (original.length > 0) {
    response.truncated = true;
    let lo = 0;
    let hi = original.length - 1;
    let best = "";
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const end = adjustSurrogateEnd(original, mid);
      const candidate = mid === 0 ? "" : `${original.slice(0, end)}...`;
      response[field] = candidate as T[K];
      response.estimated_tokens = response.max_tokens;
      if (measurePayloadTokens(response) <= response.max_tokens) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    response[field] = best as T[K];
    finalizeTokenCount(response);
  }
  return response;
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

function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += a[i]! * b[i]!;
  }
  return sum;
}

function isNonZeroFiniteVector(vec: Float32Array): boolean {
  if (vec.length === 0) return false;
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    if (!Number.isFinite(v)) return false;
    sumSq += v * v;
  }
  return sumSq > 1e-12 && Number.isFinite(sumSq);
}

// ---------------------------------------------------------------------------
// Discovered File & DB Row Types
// ---------------------------------------------------------------------------

export interface DiscoveredArchive {
  filePath: string;
  mtimeMs: number;
  sizeBytes: number;
  sessionId?: string;
  parse?: typeof parseSessionArchiveFile;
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
  compaction_indexed: number;
}

interface CachedChunkVector {
  chunkId: number;
  sessionId: string;
  chunkKind: SessionSemanticChunkKind;
  chunkIndex: number;
  anchorSeq: number;
  turn: number;
  timestamp: number;
  rolesMask: number;
  cwdNormalized: string;
  origin: string;
  startedAt: number;
  updatedAt: number;
  dims: number;
  vector: Float32Array;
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
  private readonly discoverArchives?: SessionSearchIndexOptions["discoverArchives"];
  readonly sessionsDir: string;
  readonly dbPath: string;
  readonly defaultMaxTokens: number;
  readonly syncBudgetMs: number;
  private readonly log?: (message: string) => void;
  private readonly embedder?: SessionSearchEmbedder;
  private readonly embeddingBatchSize: number;
  private readonly embeddingBackfillThrottleMs: number;
  private readonly queryEmbeddingTimeoutMs: number;
  private readonly enableBackgroundEmbeddingBackfill: boolean;

  private db: DatabaseSync | null = null;
  private disposed = false;
  private warmupTimer: ReturnType<typeof setTimeout> | null = null;
  private warmupAbort: AbortController | null = null;
  private backfillTimer: ReturnType<typeof setTimeout> | null = null;
  private backfillAbort: AbortController | null = null;
  private activeSyncPromise: Promise<SessionSearchIndexStatus> | null = null;
  private activeWarmupPromise: Promise<void> | null = null;
  private activeBackfillPromise: Promise<void> | null = null;
  private activeEmbedPromise: Promise<EmbedPendingChunksResult> | null = null;
  private embedderBackoffUntilMs = 0;
  private activeEmbeddingModel: string | null = null;
  private vectorCache = new Map<number, CachedChunkVector>();
  private vectorCacheModel: string | null = null;
  private lastKnownPending = 0;

  constructor(options: SessionSearchIndexOptions) {
    this.discoverArchives = options.discoverArchives;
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
    this.embedder = options.embedder;
    this.embeddingBatchSize = clampInt(
      options.embeddingBatchSize,
      DEFAULT_EMBEDDING_BATCH_SIZE,
      1,
      MAX_EMBEDDING_BATCH_SIZE,
    );
    this.embeddingBackfillThrottleMs = clampInt(
      options.embeddingBackfillThrottleMs,
      DEFAULT_EMBEDDING_BACKFILL_THROTTLE_MS,
      0,
      60_000,
    );
    this.queryEmbeddingTimeoutMs = clampInt(
      options.queryEmbeddingTimeoutMs,
      DEFAULT_QUERY_EMBEDDING_TIMEOUT_MS,
      50,
      30_000,
    );
    const inTestRunner =
      Boolean(process.env["NODE_TEST_CONTEXT"]) || process.execArgv.includes("--test");
    this.enableBackgroundEmbeddingBackfill =
      options.enableBackgroundEmbeddingBackfill !== undefined
        ? Boolean(options.enableBackgroundEmbeddingBackfill) && Boolean(options.embedder)
        : Boolean(options.embedder) && !inTestRunner;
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

    const uvRow = db.prepare("PRAGMA user_version;").get() as { user_version?: number } | undefined;
    const existingVersion = Number(uvRow?.user_version ?? 0);

    // Ensure v1 -> v2 additive column exists before schema SQL (idempotent).
    const indexedSessionsInfo = db
      .prepare("PRAGMA table_info(indexed_sessions)")
      .all() as Array<{ name: string }>;
    if (
      indexedSessionsInfo.length > 0 &&
      !indexedSessionsInfo.some((col) => col.name === "compaction_indexed")
    ) {
      db.exec("ALTER TABLE indexed_sessions ADD COLUMN compaction_indexed INTEGER NOT NULL DEFAULT 0;");
    }

    db.exec(SESSION_SEARCH_SCHEMA_SQL);

    if (existingVersion < SESSION_SEARCH_SCHEMA_VERSION) {
      this.migrateV1ToV2(db);
      db.exec(`PRAGMA user_version = ${SESSION_SEARCH_SCHEMA_VERSION};`);
    }

    // Hydrate last known embedding model if any embeddings already exist.
    const latestModelRow = db
      .prepare("SELECT model FROM session_chunk_embeddings ORDER BY updated_at DESC LIMIT 1")
      .get() as { model: string } | undefined;
    if (latestModelRow?.model) {
      this.activeEmbeddingModel = latestModelRow.model;
    }

    this.db = db;
    return db;
  }

  /**
   * Idempotent additive v1 -> v2 migration:
   * Preserves all existing indexed_sessions, session_messages, and session_messages_fts rows,
   * and backfills `turn` semantic chunks directly from existing `session_messages` for
   * already-indexed non-subagent sessions without re-decompressing archives.
   */
  private migrateV1ToV2(db: DatabaseSync): void {
    const sessionsToBackfill = db
      .prepare(
        `SELECT s.session_id, s.title
         FROM indexed_sessions s
         WHERE s.content_indexed = 1
           AND s.origin != 'subagent'
           AND NOT EXISTS (
             SELECT 1 FROM session_semantic_chunks c
             WHERE c.session_id = s.session_id AND c.chunk_kind = 'turn'
           )`,
      )
      .all() as Array<{ session_id: string; title: string }>;

    if (sessionsToBackfill.length === 0) return;

    this.withTransaction(db, () => {
      const selMsgs = db.prepare(
        `SELECT seq, turn, role, timestamp, content
         FROM session_messages
         WHERE session_id = ? AND role IN ('user', 'assistant')
         ORDER BY seq ASC`,
      );
      const insChunk = db.prepare(
        `INSERT OR IGNORE INTO session_semantic_chunks (
          session_id, chunk_kind, chunk_index, anchor_seq, turn, timestamp, roles_mask, content, content_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const sess of sessionsToBackfill) {
        const msgs = selMsgs.all(sess.session_id) as Array<{
          seq: number;
          turn: number;
          role: SessionMessageRole;
          timestamp: number;
          content: string;
        }>;
        if (msgs.length === 0) continue;
        const turnChunks = buildTurnSemanticChunks(sess.title, msgs);
        for (const chunk of turnChunks) {
          insChunk.run(
            sess.session_id,
            chunk.chunkKind,
            chunk.chunkIndex,
            chunk.anchorSeq,
            chunk.turn,
            chunk.timestamp,
            chunk.rolesMask,
            chunk.content,
            chunk.contentHash,
          );
        }
      }
    });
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

  private getEmbeddingStats(db: DatabaseSync): { embedded: number; pending: number } {
    const totalRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM session_semantic_chunks c
         JOIN indexed_sessions s ON s.session_id = c.session_id
         WHERE s.content_indexed = 1`,
      )
      .get() as { cnt: number } | undefined;
    const total = Number(totalRow?.cnt ?? 0);
    if (total === 0) return { embedded: 0, pending: 0 };

    const embeddedRow = this.activeEmbeddingModel
      ? (db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM session_chunk_embeddings e
             JOIN session_semantic_chunks c ON c.id = e.chunk_id
             JOIN indexed_sessions s ON s.session_id = c.session_id
             WHERE s.content_indexed = 1 AND e.model = ?`,
          )
          .get(this.activeEmbeddingModel) as { cnt: number } | undefined)
      : (db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM session_chunk_embeddings e
             JOIN session_semantic_chunks c ON c.id = e.chunk_id
             JOIN indexed_sessions s ON s.session_id = c.session_id
             WHERE s.content_indexed = 1`,
          )
          .get() as { cnt: number } | undefined);

    const embedded = Number(embeddedRow?.cnt ?? 0);
    return {
      embedded,
      pending: Math.max(0, total - embedded),
    };
  }

  private buildIndexStatus(
    db: DatabaseSync,
    pendingSessions: number,
    syncing: boolean,
  ): SessionSearchIndexStatus {
    const status: SessionSearchIndexStatus = {
      indexed_sessions: this.countIndexedSessions(db),
      pending_sessions: pendingSessions,
      syncing,
    };
    const stats = this.getEmbeddingStats(db);
    if (this.embedder !== undefined || stats.embedded > 0) {
      status.embedded_chunks = stats.embedded;
      status.pending_embeddings = stats.pending;
    }
    return status;
  }

  private evictSessionFromVectorCache(sessionId: string): void {
    if (this.vectorCache.size === 0) return;
    for (const [chunkId, entry] of this.vectorCache) {
      if (entry.sessionId === sessionId) {
        this.vectorCache.delete(chunkId);
      }
    }
  }

  /**
   * Diff-aware upsert of semantic chunks for a session.
   * Preserves existing `session_chunk_embeddings` rows whenever `(chunk_kind, chunk_index, content_hash)`
   * is unchanged so live sessions only embed newly added or modified chunks.
   */
  private upsertSessionSemanticChunks(
    db: DatabaseSync,
    sessionMeta: {
      sessionId: string;
      cwd: string;
      origin: string;
      startedAt: number;
      updatedAt: number;
    },
    desiredChunks: readonly SessionSemanticChunkInput[],
    kindsToReplace: readonly SessionSemanticChunkKind[],
  ): void {
    if (kindsToReplace.length === 0) return;
    const placeholders = kindsToReplace.map(() => "?").join(",");
    const existingRows = db
      .prepare(
        `SELECT id, chunk_kind, chunk_index, content_hash
         FROM session_semantic_chunks
         WHERE session_id = ? AND chunk_kind IN (${placeholders})`,
      )
      .all(sessionMeta.sessionId, ...kindsToReplace) as Array<{
      id: number;
      chunk_kind: SessionSemanticChunkKind;
      chunk_index: number;
      content_hash: string;
    }>;

    const existingByKey = new Map<string, (typeof existingRows)[number]>();
    for (const r of existingRows) {
      existingByKey.set(`${r.chunk_kind}:${r.chunk_index}`, r);
    }

    const cwdNormalized = sessionMeta.cwd.replace(/\\/g, "/").toLowerCase();
    const retainedKeys = new Set<string>();

    const updMetaOnly = db.prepare(
      `UPDATE session_semantic_chunks
       SET anchor_seq = ?, turn = ?, timestamp = ?, roles_mask = ?
       WHERE id = ?`,
    );
    const updChanged = db.prepare(
      `UPDATE session_semantic_chunks
       SET anchor_seq = ?, turn = ?, timestamp = ?, roles_mask = ?, content = ?, content_hash = ?
       WHERE id = ?`,
    );
    const delEmb = db.prepare("DELETE FROM session_chunk_embeddings WHERE chunk_id = ?");
    const insChunk = db.prepare(
      `INSERT INTO session_semantic_chunks (
        session_id, chunk_kind, chunk_index, anchor_seq, turn, timestamp, roles_mask, content, content_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const delChunk = db.prepare("DELETE FROM session_semantic_chunks WHERE id = ?");

    for (const chunk of desiredChunks) {
      const key = `${chunk.chunkKind}:${chunk.chunkIndex}`;
      retainedKeys.add(key);
      const prev = existingByKey.get(key);

      if (prev && prev.content_hash === chunk.contentHash) {
        // Content hash unchanged: preserve chunk row AND existing embedding row!
        updMetaOnly.run(chunk.anchorSeq, chunk.turn, chunk.timestamp, chunk.rolesMask, prev.id);
        const cached = this.vectorCache.get(prev.id);
        if (cached) {
          cached.anchorSeq = chunk.anchorSeq;
          cached.turn = chunk.turn;
          cached.timestamp = chunk.timestamp;
          cached.rolesMask = chunk.rolesMask;
          cached.cwdNormalized = cwdNormalized;
          cached.origin = sessionMeta.origin;
          cached.startedAt = sessionMeta.startedAt;
          cached.updatedAt = sessionMeta.updatedAt;
        }
      } else if (prev) {
        // Content hash changed: update chunk content and invalidate its stale embedding.
        updChanged.run(
          chunk.anchorSeq,
          chunk.turn,
          chunk.timestamp,
          chunk.rolesMask,
          chunk.content,
          chunk.contentHash,
          prev.id,
        );
        delEmb.run(prev.id);
        this.vectorCache.delete(prev.id);
      } else {
        insChunk.run(
          sessionMeta.sessionId,
          chunk.chunkKind,
          chunk.chunkIndex,
          chunk.anchorSeq,
          chunk.turn,
          chunk.timestamp,
          chunk.rolesMask,
          chunk.content,
          chunk.contentHash,
        );
      }
    }

    for (const [key, prev] of existingByKey) {
      if (!retainedKeys.has(key)) {
        delChunk.run(prev.id);
        this.vectorCache.delete(prev.id);
      }
    }
  }

  /**
   * Lazily hydrate the in-memory vector cache for `model` from SQLite.
   */
  private ensureVectorCache(db: DatabaseSync, model: string): Map<number, CachedChunkVector> {
    if (this.vectorCacheModel === model) {
      return this.vectorCache;
    }

    this.vectorCache.clear();
    const rows = db
      .prepare(
        `SELECT
           e.chunk_id, e.dims, e.vector,
           c.session_id, c.chunk_kind, c.chunk_index, c.anchor_seq, c.turn, c.timestamp, c.roles_mask,
           s.cwd, s.origin, s.started_at, s.updated_at
         FROM session_chunk_embeddings e
         JOIN session_semantic_chunks c ON c.id = e.chunk_id
         JOIN indexed_sessions s ON s.session_id = c.session_id
         WHERE e.model = ? AND s.content_indexed = 1`,
      )
      .all(model) as Array<{
      chunk_id: number;
      dims: number;
      vector: Uint8Array;
      session_id: string;
      chunk_kind: SessionSemanticChunkKind;
      chunk_index: number;
      anchor_seq: number;
      turn: number;
      timestamp: number;
      roles_mask: number;
      cwd: string;
      origin: string;
      started_at: number;
      updated_at: number;
    }>;

    for (const row of rows) {
      if (!row.vector || row.dims <= 0) continue;
      try {
        const vec = blobToFloat32(row.vector, row.dims);
        if (!isNonZeroFiniteVector(vec)) continue;
        this.vectorCache.set(row.chunk_id, {
          chunkId: row.chunk_id,
          sessionId: row.session_id,
          chunkKind: row.chunk_kind,
          chunkIndex: row.chunk_index,
          anchorSeq: row.anchor_seq,
          turn: row.turn,
          timestamp: row.timestamp,
          rolesMask: row.roles_mask,
          cwdNormalized: row.cwd.replace(/\\/g, "/").toLowerCase(),
          origin: row.origin,
          startedAt: row.started_at,
          updatedAt: row.updated_at,
          dims: row.dims,
          vector: vec,
        });
      } catch {
        // Ignore corrupted vector blobs safely.
      }
    }

    this.vectorCacheModel = model;
    return this.vectorCache;
  }

  /**
   * Schedule a single-flight, throttled background embedding backfill pass.
   * Yields `embeddingBackfillThrottleMs` between batches, backs off 60s when the embedding
   * service is unavailable, and cancels immediately on `dispose()`.
   */
  scheduleEmbeddingBackfill(delayMs: number = 50): void {
    if (
      this.disposed ||
      !this.embedder ||
      !this.enableBackgroundEmbeddingBackfill ||
      this.backfillTimer ||
      this.activeBackfillPromise
    ) {
      return;
    }

    const now = Date.now();
    const cooldownRemaining = Math.max(0, this.embedderBackoffUntilMs - now);
    const effectiveDelay = Math.max(Math.max(0, Math.floor(delayMs)), cooldownRemaining);

    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null;
      if (this.disposed || !this.embedder || this.activeBackfillPromise) return;
      if (Date.now() < this.embedderBackoffUntilMs) return;

      const controller = new AbortController();
      this.backfillAbort = controller;

      this.activeBackfillPromise = (async () => {
        try {
          await this.embedPendingChunks({ signal: controller.signal });
        } catch (err) {
          if (!this.disposed && !controller.signal.aborted) {
            this.log?.(
              `session-search embedding backfill error: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        } finally {
          if (this.backfillAbort === controller) {
            this.backfillAbort = null;
            this.activeBackfillPromise = null;
          }
        }
      })();
    }, effectiveDelay);
    this.backfillTimer.unref?.();
  }

  /**
   * Embed pending semantic chunks in bounded batches of `embeddingBatchSize`,
   * prioritizing non-subagent sessions and newest sessions first.
   */
  async embedPendingChunks(
    options: { maxBatches?: number; signal?: AbortSignal } = {},
  ): Promise<EmbedPendingChunksResult> {
    if (this.disposed || !this.embedder || options.signal?.aborted) {
      return { embedded: 0, batches: 0, remaining: 0, unavailable: !this.embedder };
    }

    // Serialize concurrent embedding passes cleanly.
    while (this.activeEmbedPromise) {
      if (this.disposed || options.signal?.aborted) {
        return { embedded: 0, batches: 0, remaining: 0, unavailable: false };
      }
      await this.activeEmbedPromise.catch(() => undefined);
    }

    const run = this.executeEmbedPendingChunks(options);
    this.activeEmbedPromise = run;
    try {
      return await run;
    } finally {
      if (this.activeEmbedPromise === run) {
        this.activeEmbedPromise = null;
      }
    }
  }

  private async executeEmbedPendingChunks(options: {
    maxBatches?: number;
    signal?: AbortSignal;
  }): Promise<EmbedPendingChunksResult> {
    if (this.disposed || !this.embedder || options.signal?.aborted) {
      return { embedded: 0, batches: 0, remaining: 0, unavailable: !this.embedder };
    }

    const db = this.ensureDb();
    const maxBatches =
      options.maxBatches !== undefined && Number.isFinite(options.maxBatches)
        ? Math.max(0, Math.floor(options.maxBatches))
        : Number.POSITIVE_INFINITY;

    let embeddedCount = 0;
    let batchesRun = 0;
    let unavailable = false;

    interface PendingChunkRow {
      id: number;
      session_id: string;
      chunk_kind: SessionSemanticChunkKind;
      chunk_index: number;
      anchor_seq: number;
      turn: number;
      timestamp: number;
      roles_mask: number;
      content: string;
      content_hash: string;
      cwd: string;
      origin: string;
      started_at: number;
      updated_at: number;
    }

    interface LiveChunkRow {
      id: number;
      session_id: string;
      chunk_kind: SessionSemanticChunkKind;
      chunk_index: number;
      anchor_seq: number;
      turn: number;
      timestamp: number;
      roles_mask: number;
      content_hash: string;
      cwd: string;
      origin: string;
      started_at: number;
      updated_at: number;
      content_indexed: number;
    }

    const selectPendingBatch = (): PendingChunkRow[] => {
      if (this.activeEmbeddingModel) {
        return db
          .prepare(
            `SELECT
               c.id, c.session_id, c.chunk_kind, c.chunk_index, c.anchor_seq, c.turn,
               c.timestamp, c.roles_mask, c.content, c.content_hash,
               s.cwd, s.origin, s.started_at, s.updated_at
             FROM session_semantic_chunks c
             JOIN indexed_sessions s ON s.session_id = c.session_id
             LEFT JOIN session_chunk_embeddings e ON e.chunk_id = c.id
             WHERE s.content_indexed = 1
               AND (e.chunk_id IS NULL OR e.model != ?)
             ORDER BY (CASE WHEN s.origin = 'subagent' THEN 1 ELSE 0 END) ASC,
                      s.updated_at DESC,
                      c.id DESC
             LIMIT ?`,
          )
          .all(this.activeEmbeddingModel, this.embeddingBatchSize) as unknown as PendingChunkRow[];
      }
      return db
        .prepare(
          `SELECT
             c.id, c.session_id, c.chunk_kind, c.chunk_index, c.anchor_seq, c.turn,
             c.timestamp, c.roles_mask, c.content, c.content_hash,
             s.cwd, s.origin, s.started_at, s.updated_at
           FROM session_semantic_chunks c
           JOIN indexed_sessions s ON s.session_id = c.session_id
           LEFT JOIN session_chunk_embeddings e ON e.chunk_id = c.id
           WHERE s.content_indexed = 1
             AND e.chunk_id IS NULL
           ORDER BY (CASE WHEN s.origin = 'subagent' THEN 1 ELSE 0 END) ASC,
                    s.updated_at DESC,
                    c.id DESC
           LIMIT ?`,
        )
        .all(this.embeddingBatchSize) as unknown as PendingChunkRow[];
    };

    while (batchesRun < maxBatches && !this.disposed && !options.signal?.aborted) {
      const batch = selectPendingBatch();
      if (batch.length === 0) break;

      // Defense-in-depth: redact every chunk text right before embedding.
      const texts = batch.map((row) => redactSecrets(row.content));
      let embedRes: SessionSearchEmbedResult | null = null;
      try {
        embedRes = await this.embedder.embed(texts, "document", {
          signal: options.signal,
        });
      } catch (err) {
        if (this.disposed || options.signal?.aborted) break;
        unavailable = true;
        this.embedderBackoffUntilMs = Date.now() + EMBEDDER_UNAVAILABLE_COOLDOWN_MS;
        this.log?.(
          `session-search embedder unavailable, backing off ${EMBEDDER_UNAVAILABLE_COOLDOWN_MS}ms: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        break;
      }

      if (this.disposed || options.signal?.aborted) break;

      if (
        !embedRes ||
        typeof embedRes.model !== "string" ||
        embedRes.model.trim().length === 0 ||
        !Number.isInteger(embedRes.dims) ||
        embedRes.dims <= 0 ||
        !Array.isArray(embedRes.vectors) ||
        embedRes.vectors.length !== batch.length
      ) {
        unavailable = true;
        this.embedderBackoffUntilMs = Date.now() + EMBEDDER_UNAVAILABLE_COOLDOWN_MS;
        break;
      }

      const normalizedVectors: Float32Array[] = [];
      let validBatch = true;
      for (let i = 0; i < embedRes.vectors.length; i++) {
        const rawVec = embedRes.vectors[i];
        if (!rawVec || rawVec.length !== embedRes.dims) {
          validBatch = false;
          break;
        }
        const normVec = normalizeVector(rawVec);
        if (!isNonZeroFiniteVector(normVec)) {
          validBatch = false;
          break;
        }
        normalizedVectors.push(normVec);
      }

      if (!validBatch) {
        unavailable = true;
        this.embedderBackoffUntilMs = Date.now() + EMBEDDER_UNAVAILABLE_COOLDOWN_MS;
        break;
      }

      const model = embedRes.model.trim();
      const dims = embedRes.dims;
      const nowMs = Date.now();

      if (this.activeEmbeddingModel !== model) {
        this.activeEmbeddingModel = model;
      }
      if (this.vectorCacheModel !== null && this.vectorCacheModel !== model) {
        this.vectorCache.clear();
        this.vectorCacheModel = null;
      }

      this.withTransaction(db, () => {
        const upsertEmb = db.prepare(
          `INSERT INTO session_chunk_embeddings (chunk_id, model, dims, vector, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(chunk_id) DO UPDATE SET
             model = excluded.model,
             dims = excluded.dims,
             vector = excluded.vector,
             updated_at = excluded.updated_at`,
        );
        const selectLiveChunk = db.prepare(
          `SELECT
             c.id, c.session_id, c.chunk_kind, c.chunk_index, c.anchor_seq, c.turn,
             c.timestamp, c.roles_mask, c.content_hash,
             s.cwd, s.origin, s.started_at, s.updated_at, s.content_indexed
           FROM session_semantic_chunks c
           JOIN indexed_sessions s ON s.session_id = c.session_id
           WHERE c.id = ?`,
        );
        for (let i = 0; i < batch.length; i++) {
          const row = batch[i]!;
          const live = selectLiveChunk.get(row.id) as LiveChunkRow | undefined;
          // Guard against concurrent re-index mutating/replacing the chunk while embed() was in flight.
          if (
            !live ||
            live.content_indexed !== 1 ||
            live.session_id !== row.session_id ||
            live.content_hash !== row.content_hash
          ) {
            this.vectorCache.delete(row.id);
            continue;
          }
          const vec = normalizedVectors[i]!;
          const u8 = float32ToBlob(vec);
          const blob = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
          upsertEmb.run(live.id, model, dims, blob, nowMs);

          if (this.vectorCacheModel === model) {
            this.vectorCache.set(live.id, {
              chunkId: live.id,
              sessionId: live.session_id,
              chunkKind: live.chunk_kind,
              chunkIndex: live.chunk_index,
              anchorSeq: live.anchor_seq,
              turn: live.turn,
              timestamp: live.timestamp,
              rolesMask: live.roles_mask,
              cwdNormalized: live.cwd.replace(/\\/g, "/").toLowerCase(),
              origin: live.origin,
              startedAt: live.started_at,
              updatedAt: live.updated_at,
              dims,
              vector: vec,
            });
          }
          embeddedCount++;
        }
      });

      this.embedderBackoffUntilMs = 0;
      batchesRun++;

      if (batchesRun < maxBatches && !this.disposed && !options.signal?.aborted) {
        const more = selectPendingBatch();
        if (more.length === 0) break;
        const ok = await abortableSleep(this.embeddingBackfillThrottleMs, options.signal);
        if (!ok) break;
      }
    }

    const remaining = this.disposed ? 0 : this.getEmbeddingStats(db).pending;
    return {
      embedded: embeddedCount,
      batches: batchesRun,
      remaining,
      unavailable,
    };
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
        if (!this.disposed && !controller.signal.aborted && this.enableBackgroundEmbeddingBackfill) {
          this.scheduleEmbeddingBackfill(50);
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
        `SELECT session_id, file_path, mtime_ms, size_bytes, origin, content_indexed, compaction_indexed,
                cwd, started_at, updated_at
         FROM indexed_sessions`,
      )
      .all() as Array<{
      session_id: string;
      file_path: string;
      mtime_ms: number;
      size_bytes: number;
      origin: string;
      content_indexed: number;
      compaction_indexed: number;
      cwd: string;
      started_at: number;
      updated_at: number;
    }>;

    const byPath = new Map<string, (typeof existingRows)[number]>();
    const bySessionId = new Map<string, (typeof existingRows)[number]>();
    for (const row of existingRows) {
      byPath.set(row.file_path, row);
      bySessionId.set(row.session_id, row);
    }

    // Fast path for Read/Scroll when targetSessionId is already known in DB!
    if (targetSessionId && !this.discoverArchives) {
      const known = bySessionId.get(targetSessionId);
      if (known) {
        try {
          const st = await fsp.stat(known.file_path);
          const curMtime = Math.floor(st.mtimeMs);
          const unchanged = known.mtime_ms === curMtime && known.size_bytes === st.size;
          if (unchanged && known.content_indexed === 1) {
            return this.buildIndexStatus(
              db,
              this.lastKnownPending,
              this.activeWarmupPromise !== null || this.lastKnownPending > 0,
            );
          }
          // Re-index or on-demand index this exact target file (including subagent!).
          await this.indexSingleArchive(
            db,
            { filePath: known.file_path, mtimeMs: curMtime, sizeBytes: st.size },
            true,
            options.signal,
          );
          const status = this.buildIndexStatus(
            db,
            this.lastKnownPending,
            this.activeWarmupPromise !== null || this.lastKnownPending > 0,
          );
          if (
            this.enableBackgroundEmbeddingBackfill &&
            (status.pending_embeddings ?? 0) > 0 &&
            !this.disposed
          ) {
            this.scheduleEmbeddingBackfill(50);
          }
          return status;
        } catch {
          // File disappeared or moved; fall through to full directory discovery.
        }
      }
    }

    const discovered = this.discoverArchives
      ? await this.discoverArchives(options.signal)
      : await discoverZstdArchives(this.sessionsDir, options.signal);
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
          this.evictSessionFromVectorCache(row.session_id);
        }
      });
    }

    // Build queue of files needing indexing (new/changed archives + v1 compaction_indexed=0 backfill).
    interface PendingItem {
      archive: DiscoveredArchive;
      forceSubagent: boolean;
      isTarget: boolean;
      compactionOnly: boolean;
      existingRow?: (typeof existingRows)[number];
    }
    const pending: PendingItem[] = [];
    for (const archive of discovered) {
      const prev = byPath.get(archive.filePath);
      const isTarget =
        Boolean(targetSessionId) &&
        (archive.sessionId === targetSessionId || prev?.session_id === targetSessionId ||
          fileMatchesTargetSessionId(archive.filePath, targetSessionId!));

      const unchanged =
        prev !== undefined &&
        prev.mtime_ms === archive.mtimeMs &&
        prev.size_bytes === archive.sizeBytes;

      if (unchanged) {
        // Already indexed (1), or already recorded as corrupted (-1), or skipped subagent (0).
        if (prev.content_indexed === 0 && (includeSubagents || isTarget)) {
          pending.push({ archive, forceSubagent: true, isTarget, compactionOnly: false });
        } else if (
          prev.content_indexed === 1 &&
          prev.compaction_indexed === 0 &&
          (prev.origin !== "subagent" || includeSubagents || isTarget)
        ) {
          pending.push({
            archive,
            forceSubagent: prev.origin === "subagent",
            isTarget,
            compactionOnly: true,
            existingRow: prev,
          });
        }
        continue;
      }

      pending.push({
        archive,
        forceSubagent: includeSubagents || isTarget,
        isTarget,
        compactionOnly: false,
      });
    }

    // Priority: explicit targetSessionId first, then new/updated archives before v1 compaction backfill.
    if (pending.length > 1) {
      pending.sort(
        (a, b) =>
          Number(b.isTarget) - Number(a.isTarget) ||
          Number(a.compactionOnly) - Number(b.compactionOnly),
      );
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

      let indexedId: string | null;
      if (item.compactionOnly && item.existingRow) {
        indexedId = await this.indexCompactionOnlyArchive(
          db,
          item.archive,
          item.existingRow,
          options.signal,
        );
      } else {
        indexedId = await this.indexSingleArchive(
          db,
          item.archive,
          item.forceSubagent,
          options.signal,
        );
      }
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
    const syncing = remaining > 0;

    if (syncing && options.scheduleFollowupWarmup !== false && !this.disposed && !foundTarget) {
      this.startBackgroundWarmup(50);
    }

    const status = this.buildIndexStatus(db, remaining, syncing);
    if (
      this.enableBackgroundEmbeddingBackfill &&
      (status.pending_embeddings ?? 0) > 0 &&
      !this.disposed &&
      !options.signal?.aborted
    ) {
      this.scheduleEmbeddingBackfill(50);
    }
    return status;
  }

  private async indexCompactionOnlyArchive(
    db: DatabaseSync,
    archive: DiscoveredArchive,
    existing: {
      session_id: string;
      cwd: string;
      origin: string;
      started_at: number;
      updated_at: number;
    },
    signal?: AbortSignal,
  ): Promise<string | null> {
    const parsed = await (archive.parse ?? parseSessionArchiveFile)(archive.filePath, archive.mtimeMs, {
      forceIndexSubagent: existing.origin === "subagent",
      signal,
    });
    if (this.disposed || signal?.aborted) return null;
    if (!parsed.ok) {
      if (parsed.error === "aborted") return null;
      this.log?.(
        `skipping compaction extraction for unreadable archive ${archive.filePath}: ${parsed.error}`,
      );
      return null;
    }
    if (parsed.skippedSubagent) return existing.session_id;

    const compactionChunks = buildCompactionSemanticChunks(parsed.compactionEvents);
    this.withTransaction(db, () => {
      this.upsertSessionSemanticChunks(
        db,
        {
          sessionId: existing.session_id,
          cwd: existing.cwd,
          origin: existing.origin,
          startedAt: existing.started_at,
          updatedAt: existing.updated_at,
        },
        compactionChunks,
        ["compaction"],
      );
      db.prepare("UPDATE indexed_sessions SET compaction_indexed = 1 WHERE session_id = ?").run(
        existing.session_id,
      );
    });
    return existing.session_id;
  }

  private async indexSingleArchive(
    db: DatabaseSync,
    archive: DiscoveredArchive,
    forceIndexSubagent: boolean,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const parsed = await (archive.parse ?? parseSessionArchiveFile)(archive.filePath, archive.mtimeMs, {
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
        this.evictSessionFromVectorCache(sid);
        db.prepare(
          `INSERT INTO indexed_sessions (
            session_id, file_path, mtime_ms, size_bytes, cwd, title, origin, agent_preset,
            started_at, updated_at, message_count, preview, content_indexed, compaction_indexed
          ) VALUES (?, ?, ?, ?, '', '', '', '', ?, ?, 0, '', -1, 0)`,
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

    const { meta, messages, compactionEvents, skippedSubagent } = parsed;
    const contentIndexed = skippedSubagent ? 0 : 1;
    const compactionIndexed = skippedSubagent ? 0 : 1;

    const desiredSemanticChunks: SessionSemanticChunkInput[] = skippedSubagent
      ? []
      : [
          ...buildTurnSemanticChunks(meta.title, messages),
          ...buildCompactionSemanticChunks(compactionEvents),
        ];

    this.withTransaction(db, () => {
      // Remove any previous DIFFERENT session mapped to this file_path.
      const oldByPath = db
        .prepare("SELECT session_id FROM indexed_sessions WHERE file_path = ?")
        .get(archive.filePath) as { session_id: string } | undefined;
      if (oldByPath && oldByPath.session_id !== meta.sessionId) {
        db.prepare("DELETE FROM session_messages_fts WHERE session_id = ?").run(
          oldByPath.session_id,
        );
        db.prepare("DELETE FROM session_messages WHERE session_id = ?").run(oldByPath.session_id);
        db.prepare("DELETE FROM indexed_sessions WHERE session_id = ?").run(oldByPath.session_id);
        this.evictSessionFromVectorCache(oldByPath.session_id);
      }

      // Upsert indexed_sessions IN-PLACE (never DELETE same session_id!) so ON DELETE CASCADE
      // preserves unchanged session_semantic_chunks and their session_chunk_embeddings.
      db.prepare(
        `INSERT INTO indexed_sessions (
          session_id, file_path, mtime_ms, size_bytes, cwd, title, origin, agent_preset,
          started_at, updated_at, message_count, preview, content_indexed, compaction_indexed
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          file_path = excluded.file_path,
          mtime_ms = excluded.mtime_ms,
          size_bytes = excluded.size_bytes,
          cwd = excluded.cwd,
          title = excluded.title,
          origin = excluded.origin,
          agent_preset = excluded.agent_preset,
          started_at = excluded.started_at,
          updated_at = excluded.updated_at,
          message_count = excluded.message_count,
          preview = excluded.preview,
          content_indexed = excluded.content_indexed,
          compaction_indexed = excluded.compaction_indexed`,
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
        compactionIndexed,
      );

      db.prepare("DELETE FROM session_messages_fts WHERE session_id = ?").run(meta.sessionId);
      db.prepare("DELETE FROM session_messages WHERE session_id = ?").run(meta.sessionId);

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

      if (skippedSubagent) {
        db.prepare("DELETE FROM session_semantic_chunks WHERE session_id = ?").run(meta.sessionId);
        this.evictSessionFromVectorCache(meta.sessionId);
      } else {
        this.upsertSessionSemanticChunks(
          db,
          {
            sessionId: meta.sessionId,
            cwd: meta.cwd,
            origin: meta.origin,
            startedAt: meta.startedAt,
            updatedAt: meta.updatedAt,
          },
          desiredSemanticChunks,
          ["turn", "compaction"],
        );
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
  // Shape 1: Discovery (`query` provided) — Hybrid RRF (FTS5 BM25 + Semantic)
  // -------------------------------------------------------------------------

  private hasAnyStoredEmbeddings(db: DatabaseSync): boolean {
    const row = db
      .prepare("SELECT 1 AS ok FROM session_chunk_embeddings LIMIT 1")
      .get() as { ok: number } | undefined;
    return Boolean(row?.ok);
  }

  private async embedQueryWithTimeout(
    safeQuery: string,
    externalSignal?: AbortSignal,
  ): Promise<SessionSearchEmbedResult | null> {
    if (!this.embedder || this.disposed || externalSignal?.aborted) return null;

    const controller = new AbortController();
    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) return null;
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort(new Error(`Query embedding timed out after ${this.queryEmbeddingTimeoutMs}ms`));
        resolve(null);
      }, this.queryEmbeddingTimeoutMs);
      timer.unref?.();
    });

    try {
      const embedPromise = Promise.resolve()
        .then(() =>
          this.embedder!.embed([safeQuery], "query", {
            signal: controller.signal,
            timeoutMs: this.queryEmbeddingTimeoutMs,
          }),
        )
        .catch(() => null);

      const res = await Promise.race([embedPromise, timeoutPromise]);
      if (this.disposed || controller.signal.aborted || !res) return null;
      if (
        typeof res.model !== "string" ||
        res.model.trim().length === 0 ||
        !Number.isInteger(res.dims) ||
        res.dims <= 0 ||
        !Array.isArray(res.vectors) ||
        res.vectors.length !== 1
      ) {
        return null;
      }
      const rawVec = res.vectors[0];
      if (!rawVec || rawVec.length !== res.dims) return null;
      const normVec = normalizeVector(rawVec);
      if (!isNonZeroFiniteVector(normVec)) return null;
      return {
        model: res.model.trim(),
        dims: res.dims,
        vectors: [normVec],
      };
    } finally {
      if (timer) clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  private resolveNearestAnchorMessage(
    db: DatabaseSync,
    sessionId: string,
    anchorSeq: number,
    chunkTurn: number,
    roleFilter: SessionMessageRole | undefined,
  ): StoredMessageRow | null {
    if (roleFilter) {
      const row = db
        .prepare(
          `SELECT id, session_id, seq, turn, role, tool_name, timestamp, content, raw_length
           FROM session_messages
           WHERE session_id = ? AND role = ?
           ORDER BY (CASE WHEN turn = ? THEN 0 ELSE 1 END) ASC, ABS(seq - ?) ASC, seq ASC
           LIMIT 1`,
        )
        .get(sessionId, roleFilter, chunkTurn, anchorSeq) as StoredMessageRow | undefined;
      return row ?? null;
    }

    const row = db
      .prepare(
        `SELECT id, session_id, seq, turn, role, tool_name, timestamp, content, raw_length
         FROM session_messages
         WHERE session_id = ?
         ORDER BY ABS(seq - ?) ASC, seq ASC
         LIMIT 1`,
      )
      .get(sessionId, anchorSeq) as StoredMessageRow | undefined;
    return row ?? null;
  }

  private resolveAnchorMessageInBounds(
    db: DatabaseSync,
    entry: CachedChunkVector,
    roleFilter: SessionMessageRole | undefined,
    sinceMs: number | undefined,
    untilMs: number | undefined,
  ): StoredMessageRow | null {
    const clauses: string[] = ["session_id = ?"];
    const args: Array<string | number> = [entry.sessionId];

    if (entry.chunkKind === "turn") {
      clauses.push("turn = ?");
      args.push(entry.turn);
      if (roleFilter) {
        clauses.push("role = ?");
        args.push(roleFilter);
      } else {
        clauses.push("role IN ('user', 'assistant')");
      }
    } else if (roleFilter) {
      clauses.push("role = ?");
      args.push(roleFilter);
    }

    if (sinceMs !== undefined) {
      clauses.push("(CASE WHEN timestamp > 0 THEN timestamp ELSE ? END) >= ?");
      args.push(entry.updatedAt, sinceMs);
    }
    if (untilMs !== undefined) {
      clauses.push("(CASE WHEN timestamp > 0 THEN timestamp ELSE ? END) <= ?");
      args.push(entry.startedAt, untilMs);
    }

    const row = db
      .prepare(
        `SELECT id, session_id, seq, turn, role, tool_name, timestamp, content, raw_length
         FROM session_messages
         WHERE ${clauses.join(" AND ")}
         ORDER BY ABS(seq - ?) ASC, seq ASC
         LIMIT 1`,
      )
      .get(...args, entry.anchorSeq) as StoredMessageRow | undefined;
    return row ?? null;
  }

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
    if (!ftsQuery && !/[\p{L}\p{N}]/u.test(query)) {
      return enforceEchoedFieldBudget(
        {
          shape: "discovery" as const,
          search_mode: "bm25" as const,
          query: echoedQuery.text,
          results: [],
          estimated_tokens: 0,
          max_tokens: maxTokens,
          truncated: echoedQuery.truncated,
          index_status: indexStatus,
        },
        "query",
      );
    }

    // Channel 1: FTS5 BM25 (covers user/assistant/tool)
    const candidateCap = Math.max(limit * 4, 24);
    type Bm25SessionCandidate = DiscoveryCandidateRow & { combinedScore: number };
    let bm25Candidates: Bm25SessionCandidate[] = [];

    if (ftsQuery) {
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

      bm25Candidates = [...grouped.values()]
        .map((g) => {
          const chosen = g.bestContentRow ?? g.bestRow;
          // Modest multi-hit boost (e.g. matching both title and message content)
          const combinedScore = g.bestScore * (1 + Math.min(0.35, (g.hitCount - 1) * 0.15));
          return { ...chosen, combinedScore };
        })
        .sort((a, b) => b.combinedScore - a.combinedScore || b.updated_at - a.updated_at)
        .slice(0, candidateCap);
    }

    // Channel 2: Semantic Vector (skipped when embedder absent, role === "tool", or no embeddings cached)
    interface VectorSessionCandidate {
      sessionId: string;
      chunkId: number;
      chunkKind: SessionSemanticChunkKind;
      anchorSeq: number;
      turn: number;
      timestamp: number;
      updatedAt: number;
      similarity: number;
      resolvedAnchor?: StoredMessageRow;
    }

    let searchMode: SessionSearchMode = "bm25";
    let vectorCandidates: VectorSessionCandidate[] = [];
    const needsExactMessageBoundsCheck =
      sinceMs !== undefined || untilMs !== undefined || roleFilter !== undefined;

    if (this.embedder && roleFilter !== "tool" && this.hasAnyStoredEmbeddings(db)) {
      const safeQuery = redactSecrets(query);
      const qEmbed = await this.embedQueryWithTimeout(safeQuery, context.signal);
      if (qEmbed && !this.disposed) {
        const qVec = qEmbed.vectors[0]!;
        const cache = this.ensureVectorCache(db, qEmbed.model);
        if (cache.size > 0) {
          searchMode = "hybrid";
          const bestBySession = new Map<string, VectorSessionCandidate>();

          for (const entry of cache.values()) {
            if (entry.dims !== qVec.length) continue;

            // Strict filter parity with BM25 SQL
            if (explicitSessionId) {
              if (entry.sessionId !== explicitSessionId) continue;
            } else {
              if (!includeCurrent && context.currentSessionId && entry.sessionId === context.currentSessionId) {
                continue;
              }
              if (!includeSubagents && entry.origin === "subagent") {
                continue;
              }
            }

            if (workspaceFilter && !entry.cwdNormalized.includes(workspaceFilter)) {
              continue;
            }

            if (roleFilter === "user") {
              if (entry.chunkKind !== "turn" || (entry.rolesMask & ROLE_MASK_USER) === 0) {
                continue;
              }
            } else if (roleFilter === "assistant") {
              if (entry.chunkKind !== "turn" || (entry.rolesMask & ROLE_MASK_ASSISTANT) === 0) {
                continue;
              }
            }

            // Compaction chunks carry a single compaction-event timestamp; check bounds immediately.
            // Turn chunks may span different user/assistant timestamps in the same turn, so their
            // exact message-level role + since/until check happens below via session_messages!
            if (entry.chunkKind === "compaction") {
              if (sinceMs !== undefined) {
                const effSince = entry.timestamp > 0 ? entry.timestamp : entry.updatedAt;
                if (effSince < sinceMs) continue;
              }
              if (untilMs !== undefined) {
                const effUntil = entry.timestamp > 0 ? entry.timestamp : entry.startedAt;
                if (effUntil > untilMs) continue;
              }
            }

            const sim = dotProduct(qVec, entry.vector);
            if (sim < MIN_SEMANTIC_SIMILARITY) continue;

            let resolvedAnchor: StoredMessageRow | undefined;
            if (needsExactMessageBoundsCheck) {
              const matchedMsg = this.resolveAnchorMessageInBounds(
                db,
                entry,
                roleFilter,
                sinceMs,
                untilMs,
              );
              if (!matchedMsg) continue;
              resolvedAnchor = matchedMsg;
            }

            const effectiveAnchorSeq = resolvedAnchor ? resolvedAnchor.seq : entry.anchorSeq;
            const effectiveTimestamp = resolvedAnchor ? resolvedAnchor.timestamp : entry.timestamp;

            const prev = bestBySession.get(entry.sessionId);
            if (
              !prev ||
              sim > prev.similarity ||
              (sim === prev.similarity && effectiveTimestamp > prev.timestamp)
            ) {
              bestBySession.set(entry.sessionId, {
                sessionId: entry.sessionId,
                chunkId: entry.chunkId,
                chunkKind: entry.chunkKind,
                anchorSeq: effectiveAnchorSeq,
                turn: entry.turn,
                timestamp: effectiveTimestamp,
                updatedAt: entry.updatedAt,
                similarity: sim,
                ...(resolvedAnchor ? { resolvedAnchor } : {}),
              });
            }
          }

          vectorCandidates = [...bestBySession.values()]
            .sort((a, b) => b.similarity - a.similarity || b.updatedAt - a.updatedAt)
            .slice(0, candidateCap);
        }
      }
    }

    // Fuse BM25 + Vector candidates via Reciprocal Rank Fusion (k = 60) when hybrid is active
    interface ResolvedDiscoveryCandidate extends StoredMessageRow {
      title: string;
      cwd: string;
      origin: string;
      agent_preset: string;
      started_at: number;
      updated_at: number;
      message_count: number;
      finalScore: number;
      matchChannels: SessionSearchMatchChannel[];
      vectorChunkContent?: string;
    }

    const deduped: ResolvedDiscoveryCandidate[] = [];

    if (searchMode === "hybrid") {
      interface FusedSessionEntry {
        sessionId: string;
        bm25?: Bm25SessionCandidate;
        bm25Rank?: number;
        vec?: VectorSessionCandidate;
        vecRank?: number;
        rrfScore: number;
        updatedAt: number;
      }

      const fused = new Map<string, FusedSessionEntry>();
      for (let i = 0; i < bm25Candidates.length; i++) {
        const b = bm25Candidates[i]!;
        const rank = i + 1;
        fused.set(b.session_id, {
          sessionId: b.session_id,
          bm25: b,
          bm25Rank: rank,
          rrfScore: 1 / (HYBRID_RRF_K + rank),
          updatedAt: b.updated_at,
        });
      }
      for (let i = 0; i < vectorCandidates.length; i++) {
        const v = vectorCandidates[i]!;
        const rank = i + 1;
        const vecRrf = 1 / (HYBRID_RRF_K + rank);
        const existing = fused.get(v.sessionId);
        if (existing) {
          existing.vec = v;
          existing.vecRank = rank;
          existing.rrfScore += vecRrf;
        } else {
          fused.set(v.sessionId, {
            sessionId: v.sessionId,
            vec: v,
            vecRank: rank,
            rrfScore: vecRrf,
            updatedAt: v.updatedAt,
          });
        }
      }

      const orderedFused = [...fused.values()].sort((a, b) => {
        if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore;
        const aCh = (a.bm25 ? 1 : 0) + (a.vec ? 1 : 0);
        const bCh = (b.bm25 ? 1 : 0) + (b.vec ? 1 : 0);
        if (bCh !== aCh) return bCh - aCh;
        const aSim = a.vec?.similarity ?? 0;
        const bSim = b.vec?.similarity ?? 0;
        if (bSim !== aSim) return bSim - aSim;
        const aBm25 = a.bm25?.combinedScore ?? 0;
        const bBm25 = b.bm25?.combinedScore ?? 0;
        if (bBm25 !== aBm25) return bBm25 - aBm25;
        return b.updatedAt - a.updatedAt;
      });

      const selectSession = db.prepare(
        "SELECT * FROM indexed_sessions WHERE session_id = ? AND content_indexed = 1",
      );
      const selectChunkContent = db.prepare(
        "SELECT content FROM session_semantic_chunks WHERE id = ?",
      );

      for (const entry of orderedFused) {
        if (deduped.length >= limit) break;
        const matchChannels: SessionSearchMatchChannel[] = [];
        if (entry.bm25) matchChannels.push("bm25");
        if (entry.vec) matchChannels.push("vector");

        let chunkContent: string | undefined;
        if (entry.vec) {
          const cRow = selectChunkContent.get(entry.vec.chunkId) as { content: string } | undefined;
          if (cRow?.content) chunkContent = redactSecrets(cRow.content);
        }

        if (entry.bm25) {
          const b = entry.bm25;
          deduped.push({
            id: b.id,
            session_id: b.session_id,
            seq: b.seq,
            turn: b.turn,
            role: b.role,
            tool_name: b.tool_name,
            timestamp: b.timestamp,
            content: b.content,
            raw_length: b.raw_length,
            title: b.title,
            cwd: b.cwd,
            origin: b.origin,
            agent_preset: b.agent_preset,
            started_at: b.started_at,
            updated_at: b.updated_at,
            message_count: b.message_count,
            finalScore: entry.rrfScore,
            matchChannels,
            ...(chunkContent ? { vectorChunkContent: chunkContent } : {}),
          });
        } else if (entry.vec) {
          const sess = selectSession.get(entry.sessionId) as IndexedSessionRow | undefined;
          if (!sess) continue;
          const anchorRow =
            entry.vec.resolvedAnchor ??
            this.resolveNearestAnchorMessage(
              db,
              entry.sessionId,
              entry.vec.anchorSeq,
              entry.vec.turn,
              roleFilter,
            );
          if (!anchorRow) continue;
          deduped.push({
            ...anchorRow,
            title: sess.title,
            cwd: sess.cwd,
            origin: sess.origin,
            agent_preset: sess.agent_preset,
            started_at: sess.started_at,
            updated_at: sess.updated_at,
            message_count: sess.message_count,
            finalScore: entry.rrfScore,
            matchChannels,
            ...(chunkContent ? { vectorChunkContent: chunkContent } : {}),
          });
        }
      }
    } else {
      for (const b of bm25Candidates.slice(0, limit)) {
        deduped.push({
          id: b.id,
          session_id: b.session_id,
          seq: b.seq,
          turn: b.turn,
          role: b.role,
          tool_name: b.tool_name,
          timestamp: b.timestamp,
          content: b.content,
          raw_length: b.raw_length,
          title: b.title,
          cwd: b.cwd,
          origin: b.origin,
          agent_preset: b.agent_preset,
          started_at: b.started_at,
          updated_at: b.updated_at,
          message_count: b.message_count,
          finalScore: b.combinedScore,
          matchChannels: ["bm25"],
        });
      }
    }

    const response: SessionSearchDiscoveryResponse = {
      shape: "discovery",
      search_mode: searchMode,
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
      const hasLiteralAnchorHit = findBestMatchSpan(redactSecrets(cand.content), query) !== null;
      const snippetSource = hasLiteralAnchorHit
        ? cand.content
        : cand.vectorChunkContent
          ? cand.vectorChunkContent
          : safeTitle || cand.content;

      const item: SessionSearchDiscoveryItem = {
        session_id: redactSecrets(cand.session_id),
        title: safeTitle,
        cwd: safeCwd,
        origin: cand.origin,
        started_at: cand.started_at,
        updated_at: cand.updated_at,
        message_count: cand.message_count,
        score: Number(cand.finalScore.toFixed(searchMode === "hybrid" ? 6 : 4)),
        match_channels: cand.matchChannels,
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
        if (rank === 0 && maxTokens - measurePayloadTokens(response) < 65) {
          if (item.cwd.length > 0) {
            item.cwd = "";
            response.truncated = true;
          }
          if (maxTokens - measurePayloadTokens(response) < 65 && item.snippet.length > 0) {
            item.snippet = "";
            response.truncated = true;
          }
          if (maxTokens - measurePayloadTokens(response) < 65 && item.title.length > 20) {
            item.title = collapseSingleLine(item.title, 20);
            response.truncated = true;
          }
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
      if (response.estimated_tokens > maxTokens) {
        enforceEchoedFieldBudget(response, "query");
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
      return enforceEchoedFieldBudget(
        {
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
        },
        "session_id",
      );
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
    return enforceEchoedFieldBudget(response, "session_id");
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
      return enforceEchoedFieldBudget(
        {
          shape: "read" as const,
          session_id: echoedSessionId.text,
          found: false,
          messages: [],
          omitted_messages: 0,
          estimated_tokens: 0,
          max_tokens: maxTokens,
          truncated: echoedSessionId.truncated,
          index_status: indexStatus,
        },
        "session_id",
      );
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
    return enforceEchoedFieldBudget(response, "session_id");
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
   * Cleanly cancel any pending background warm-up & embedding backfill timers,
   * abort in-flight sync/embedding calls, wait for them to unwind, clear vector cache,
   * and close the SQLite handle with zero leaked handles.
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

    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer);
      this.backfillTimer = null;
    }
    if (this.backfillAbort && !this.backfillAbort.signal.aborted) {
      this.backfillAbort.abort(new Error("SessionSearchIndex disposed"));
    }

    if (this.activeWarmupPromise) {
      await this.activeWarmupPromise.catch(() => undefined);
    }
    if (this.activeSyncPromise) {
      await this.activeSyncPromise.catch(() => undefined);
    }
    if (this.activeBackfillPromise) {
      await this.activeBackfillPromise.catch(() => undefined);
    }
    if (this.activeEmbedPromise) {
      await this.activeEmbedPromise.catch(() => undefined);
    }

    this.vectorCache.clear();
    this.vectorCacheModel = null;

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
