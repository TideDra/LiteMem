/**
 * Standalone DSH Host plugin for the global LiteMem Memory & Skill Manager
 * (`@local/dsh-litemem-manager`).
 *
 * Strictly decoupled from `@local/dsh-litemem-memory` (`adapters/dsh/`):
 * - ZERO imports from `adapters/dsh/`
 * - ZERO LLM tools, ZERO session/agent/watcher/extractor/consolidator hooks
 * - Pure authenticated HTTP proxy routes under `/api/local/litemem-manager/*`
 *   talking directly to `litemem.service` (`LITEMEM_URL`, default `http://127.0.0.1:1940`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const name = "litemem-manager";
export const inject = ["connection"] as const;

export const DEFAULT_LITEMEM_URL = "http://127.0.0.1:1940";
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;
export const DEFAULT_MANAGER_SOURCE_SESSION = "web-manager";
export const DEFAULT_CONSOLIDATE_WRITE_THRESHOLD = 20;
export const DEFAULT_CONSOLIDATE_MIN_INTERVAL_MS = 24 * 3_600_000;
export const DEFAULT_CONSOLIDATE_WEEKLY_INTERVAL_MS = 7 * 24 * 3_600_000;

export const MANAGER_HEALTH_PATH = "/api/local/litemem-manager/health";
export const MANAGER_DOCTOR_PATH = "/api/local/litemem-manager/doctor";
export const MANAGER_DOCTOR_COOLDOWNS_PATH = "/api/local/litemem-manager/doctor/cooldowns";
export const MANAGER_MEMORIES_PATH = "/api/local/litemem-manager/memories";
export const MANAGER_SEARCH_PATH = "/api/local/litemem-manager/search";
export const MANAGER_MEMORY_PATH = "/api/local/litemem-manager/memory";
export const MANAGER_MEMORY_RESTORE_PATH = "/api/local/litemem-manager/memory/restore";
export const MANAGER_REVISIONS_PATH = "/api/local/litemem-manager/revisions";
export const MANAGER_REVISIONS_RECENT_PATH = "/api/local/litemem-manager/revisions/recent";
export const MANAGER_CONSOLIDATOR_PATH = "/api/local/litemem-manager/consolidator";
export const MANAGER_CONSOLIDATOR_RUN_PATH = "/api/local/litemem-manager/consolidator/run";

const ALLOWED_KINDS = new Set(["preference", "experience", "fact", "skill"]);
const ALLOWED_STATUSES = new Set(["active", "superseded", "deleted", "all"]);
const ALLOWED_SORTS = new Set(["updated_at", "recall_count", "last_recalled_at", "created_at"]);
const ALLOWED_ORIGINS = new Set(["user", "agent"]);
const ALLOWED_REVISION_ACTIONS = new Set(["create", "update", "supersede", "delete"]);
const ALLOWED_REVISION_SOURCES = new Set(["all", "consolidator", "session", "manager"]);
const ALLOWED_COOLDOWN_CATEGORIES = new Set([
  "near_duplicate",
  "skill_promotion",
  "dead_path",
  "cold_stale_fact",
]);
const ALLOWED_COOLDOWN_SOURCES = new Set(["consolidator", "manual"]);
const VALID_CONSOLIDATOR_STATUSES = new Set(["completed", "noop_clean", "skipped", "error"]);
const VALID_CONSOLIDATOR_TRIGGERS = new Set(["auto_threshold", "auto_weekly", "manual"]);

const CREATE_ALLOWED_KEYS = new Set([
  "kind",
  "scope",
  "title",
  "applies_when",
  "content",
  "keywords",
  "origin",
  "pinned",
  "source_session",
  "reason",
  "force",
]);

const PATCH_ALLOWED_KEYS = new Set([
  "id",
  "kind",
  "scope",
  "title",
  "applies_when",
  "content",
  "keywords",
  "origin",
  "pinned",
  "source_session",
  "reason",
  "replaces",
  "expected_updated_at",
]);

const DELETE_ALLOWED_KEYS = new Set(["id", "reason", "source_session", "expected_updated_at"]);
const RESTORE_ALLOWED_KEYS = new Set(["id", "reason", "source_session", "expected_updated_at"]);

const SEARCH_ALLOWED_KEYS = new Set([
  "query",
  "queries",
  "scope",
  "kinds",
  "exclude_ids",
  "limit",
  "include_other_scopes",
]);

const COOLDOWN_ITEM_ALLOWED_KEYS = new Set([
  "fingerprint",
  "category",
  "source",
  "reason",
  "ttl_ms",
]);
const COOLDOWN_POST_TOP_ALLOWED_KEYS = new Set([
  "fingerprint",
  "category",
  "source",
  "reason",
  "ttl_ms",
  "items",
]);
const COOLDOWN_DELETE_ALLOWED_KEYS = new Set(["fingerprint", "fingerprints"]);
const MAX_COOLDOWN_BATCH = 50;
const MAX_COOLDOWN_FINGERPRINT_CHARS = 512;
const MAX_COOLDOWN_REASON_CHARS = 500;

const MAX_WRITE_BODY_BYTES = 256 * 1024;
const MAX_READ_BODY_BYTES = 64 * 1024;
export const MAX_CONSOLIDATOR_STATE_BYTES = 2 * 1024 * 1024;
const MAX_CONSOLIDATOR_HISTORY_ITEMS = 50;
const MAX_QUERY_STRING_CHARS = 512;
const MAX_SOURCE_SESSION_CHARS = 256;
const STRICT_MEMORY_ID_RE = /^[A-Za-z0-9_.:-]+$/u;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;
const BASE10_UINT_RE = /^\d+$/u;
const MAX_SAFE_INT32 = 2_147_483_647;

function parseBoundedBase10Int(raw: string, min: number, max: number = MAX_SAFE_INT32): number | null {
  const trimmed = raw.trim();
  if (!BASE10_UINT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

export interface DshManagerFetchRouteDefinition {
  readonly path: string;
  readonly methods: readonly string[];
  readonly requestBody: "buffered" | "streaming";
  readonly fetch: (request: Request) => Promise<Response>;
}

/**
 * Minimal DSH 0.2.3-alpha.4 `ctx.connection` surface consumed by exact Fetch routes.
 *
 * Verified DSH gateway auth contract (`@deepseek-ai/dsh-client-connection` +
 * `@deepseek-ai/dsh-host-webserver`):
 * - `dsh-client-connection/src/index.ts` mounts `/api` on `webServer` with `auth: 'required'`.
 * - `dsh-host-webserver/src/index.ts` (`authorize`) invokes `'webserver/authorize'` before
 *   dispatch; `HostConnectionService` enforces the Host/Origin/`Sec-Fetch-Site` trust fence
 *   (403) and registered credential verifiers such as `dsh-host-authentication-token` (401/503).
 * - `HostConnectionService.createSharedFetchHandler` (`rpc-host.ts`) enforces
 *   `peer.principal.kind === 'owner'` (403 otherwise) before invoking `route.fetch(request)`.
 * - Route handlers must NOT call `conn.admit(request)`: on DSH's Cordis `HostConnectionService`
 *   proxy, `admit()` reads sub-service `connection.authentication` and throws
 *   `cannot get property "connection.authentication" without inject` when the plugin injects only
 *   `["connection"]`, and re-checking HTTP headers breaks non-HTTP carriers.
 */
export interface DshManagerConnectionLike {
  readonly fetch?: {
    register(route: DshManagerFetchRouteDefinition): (() => void | Promise<void>) | void;
  };
}

export interface DshManagerContextLike {
  readonly connection?: DshManagerConnectionLike;
  get?: (name: string) => unknown;
  inject?: (
    deps: readonly string[],
    callback: (scope: DshManagerContextLike) => (() => void | Promise<void>) | void,
  ) => { dispose?: () => void } | (() => void) | void;
  effect?: (callback: () => (() => void | Promise<void>) | void, label?: string) => unknown;
  readonly logger?: {
    warn?: (...args: unknown[]) => void;
    error?: (...args: unknown[]) => void;
  };
}

export interface DshConsolidatorTriggerOutcomeLike {
  readonly accepted?: boolean;
  readonly alreadyRunning?: boolean;
  readonly running?: boolean;
  readonly startedAt?: number | null;
  readonly error?: string;
  readonly message?: string;
}

/**
 * Local structural view of the optional Cordis `"litememConsolidator"` service
 * provided at runtime by `@local/dsh-litemem-memory`. Declared locally to keep
 * `@local/dsh-litemem-manager` 100% decoupled (zero imports from `adapters/dsh/`).
 */
export interface DshConsolidatorServiceLike {
  isRunning?(): boolean;
  getActiveStartedAt?(): number | null;
  triggerManualRun?(): DshConsolidatorTriggerOutcomeLike;
}

export interface ManagerConsolidatorRunSummary {
  readonly status: "completed" | "noop_clean" | "skipped" | "error";
  readonly trigger: "auto_threshold" | "auto_weekly" | "manual";
  readonly sourceSession: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly clustersPresented: number;
  readonly createdIds: string[];
  readonly updatedIds: string[];
  readonly supersededIds: string[];
  readonly deletedIds: string[];
  readonly writesUsed: number;
  readonly deletesUsed: number;
  readonly guardrailRejections: number;
  readonly toolCallsExecuted: number;
  readonly cooledCount: number;
  readonly summary: string;
  readonly error?: string;
}

export interface ManagerConsolidatorResponse {
  readonly ok: true;
  readonly state_path: string | null;
  readonly exists: boolean;
  readonly malformed: boolean;
  readonly auto_enabled: boolean;
  readonly last_run_at: number;
  readonly last_doctor_at: number;
  readonly writes_since_last_run: number;
  readonly last_summary: ManagerConsolidatorRunSummary | null;
  readonly history: ManagerConsolidatorRunSummary[];
  readonly write_threshold: number;
  readonly min_interval_ms: number;
  readonly weekly_interval_ms: number;
  readonly can_trigger: boolean;
  readonly running: boolean;
  readonly active_started_at: number | null;
  readonly now: number;
}

export interface LiteMemManagerConfig {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly consolidatorStatePath: string | null;
}

export interface PartialLiteMemManagerConfig {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
  consolidatorStatePath?: string | null;
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function methodNotAllowedResponse(allow: string): Response {
  return jsonResponse(
    405,
    {
      ok: false,
      error: "METHOD_NOT_ALLOWED",
      message: `Method not allowed. Allowed: ${allow}`,
    },
    { allow },
  );
}

export function normalizeUpstreamBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("LiteMem manager baseUrl must be a non-empty http(s) URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid LiteMem manager baseUrl: ${JSON.stringify(trimmed)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported LiteMem manager baseUrl protocol "${parsed.protocol}" (expected http: or https:)`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("LiteMem manager baseUrl must not contain embedded credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("LiteMem manager baseUrl must not contain query parameters or fragments");
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${normalizedPath}`;
}

export function resolveManagerConsolidatorStatePath(
  inputPath: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (inputPath !== undefined) {
    if (inputPath === null) return null;
    const trimmed = inputPath.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const envPath = env["LITEMEM_CONSOLIDATOR_STATE_PATH"];
  if (envPath !== undefined) {
    const trimmed = envPath.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const xdgDataHome = env["XDG_DATA_HOME"]?.trim();
  const dataRoot =
    xdgDataHome && xdgDataHome.length > 0
      ? xdgDataHome
      : path.join(os.homedir(), ".local", "share");
  return path.join(dataRoot, "litemem", "consolidator-state.json");
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function parseBooleanEnv(raw: string | undefined, fallback: boolean): boolean {
  if (typeof raw !== "string") return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === "1" || lower === "true" || lower === "yes" || lower === "on") return true;
  if (lower === "0" || lower === "false" || lower === "no" || lower === "off") return false;
  return fallback;
}

function toStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string");
}

function toNonNegativeInt(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
}

function sanitizeConsolidatorRunSummary(raw: unknown): ManagerConsolidatorRunSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj["status"] !== "string" || !VALID_CONSOLIDATOR_STATUSES.has(obj["status"])) {
    return null;
  }
  if (typeof obj["trigger"] !== "string" || !VALID_CONSOLIDATOR_TRIGGERS.has(obj["trigger"])) {
    return null;
  }
  if (typeof obj["sourceSession"] !== "string" || obj["sourceSession"].length === 0) {
    return null;
  }
  if (typeof obj["startedAt"] !== "number" || !Number.isFinite(obj["startedAt"])) {
    return null;
  }
  if (typeof obj["finishedAt"] !== "number" || !Number.isFinite(obj["finishedAt"])) {
    return null;
  }
  if (typeof obj["summary"] !== "string") {
    return null;
  }
  return {
    status: obj["status"] as ManagerConsolidatorRunSummary["status"],
    trigger: obj["trigger"] as ManagerConsolidatorRunSummary["trigger"],
    sourceSession: obj["sourceSession"],
    startedAt: obj["startedAt"],
    finishedAt: obj["finishedAt"],
    clustersPresented: toNonNegativeInt(obj["clustersPresented"]),
    createdIds: toStringArray(obj["createdIds"]),
    updatedIds: toStringArray(obj["updatedIds"]),
    supersededIds: toStringArray(obj["supersededIds"]),
    deletedIds: toStringArray(obj["deletedIds"]),
    writesUsed: toNonNegativeInt(obj["writesUsed"]),
    deletesUsed: toNonNegativeInt(obj["deletesUsed"]),
    guardrailRejections: toNonNegativeInt(obj["guardrailRejections"]),
    toolCallsExecuted: toNonNegativeInt(obj["toolCallsExecuted"]),
    cooledCount: toNonNegativeInt(obj["cooledCount"]),
    summary: obj["summary"],
    ...(typeof obj["error"] === "string" ? { error: obj["error"] } : {}),
  };
}

type BoundedFileReadResult =
  | { readonly kind: "missing" }
  | { readonly kind: "oversized" }
  | { readonly kind: "ok"; readonly text: string };

/**
 * Read a UTF-8 text file via a single opened FileHandle (`open` -> `fh.stat()` ->
 * bounded `fh.read()` loop capped at `maxBytes + 1`) to eliminate TOCTOU races
 * across atomic renames and strictly bound memory consumption.
 */
export async function readBoundedTextFile(
  filePath: string,
  maxBytes: number = MAX_CONSOLIDATOR_STATE_BYTES,
): Promise<BoundedFileReadResult> {
  const safeMax = Math.max(0, Math.floor(maxBytes));
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(filePath, "r");
  } catch {
    return { kind: "missing" };
  }

  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      return { kind: "missing" };
    }
    if (stat.size > safeMax) {
      return { kind: "oversized" };
    }

    const readCap = safeMax + 1;
    const chunkSize = Math.min(64 * 1024, readCap);
    const chunks: Buffer[] = [];
    let totalRead = 0;

    while (totalRead < readCap) {
      const toRead = Math.min(chunkSize, readCap - totalRead);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > safeMax) {
        return { kind: "oversized" };
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }

    return {
      kind: "ok",
      text: Buffer.concat(chunks, totalRead).toString("utf8"),
    };
  } catch {
    return { kind: "missing" };
  } finally {
    await fh.close().catch(() => {});
  }
}

export async function readConsolidatorStateResponse(
  filePath: string | null,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): Promise<ManagerConsolidatorResponse> {
  const auto_enabled = parseBooleanEnv(env["LITEMEM_AUTO_CONSOLIDATION"], true);
  const write_threshold = parsePositiveIntEnv(
    env["LITEMEM_CONSOLIDATE_WRITE_THRESHOLD"],
    DEFAULT_CONSOLIDATE_WRITE_THRESHOLD,
  );
  const min_interval_ms = parsePositiveIntEnv(
    env["LITEMEM_CONSOLIDATE_MIN_INTERVAL_MS"],
    DEFAULT_CONSOLIDATE_MIN_INTERVAL_MS,
  );
  const weekly_interval_ms = parsePositiveIntEnv(
    env["LITEMEM_CONSOLIDATE_WEEKLY_INTERVAL_MS"],
    DEFAULT_CONSOLIDATE_WEEKLY_INTERVAL_MS,
  );

  const base = {
    ok: true as const,
    state_path: filePath,
    auto_enabled,
    write_threshold,
    min_interval_ms,
    weekly_interval_ms,
    can_trigger: false,
    running: false,
    active_started_at: null as number | null,
    now: nowMs,
  };

  if (!filePath) {
    return {
      ...base,
      exists: false,
      malformed: false,
      last_run_at: 0,
      last_doctor_at: 0,
      writes_since_last_run: 0,
      last_summary: null,
      history: [],
    };
  }

  const fileRes = await readBoundedTextFile(filePath, MAX_CONSOLIDATOR_STATE_BYTES);
  if (fileRes.kind === "missing") {
    return {
      ...base,
      exists: false,
      malformed: false,
      last_run_at: 0,
      last_doctor_at: 0,
      writes_since_last_run: 0,
      last_summary: null,
      history: [],
    };
  }
  if (fileRes.kind === "oversized") {
    return {
      ...base,
      exists: true,
      malformed: true,
      last_run_at: 0,
      last_doctor_at: 0,
      writes_since_last_run: 0,
      last_summary: null,
      history: [],
    };
  }

  const rawText = fileRes.text.trim();

  if (rawText.length === 0) {
    return {
      ...base,
      exists: true,
      malformed: false,
      last_run_at: 0,
      last_doctor_at: 0,
      writes_since_last_run: 0,
      last_summary: null,
      history: [],
    };
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(rawText);
  } catch {
    return {
      ...base,
      exists: true,
      malformed: true,
      last_run_at: 0,
      last_doctor_at: 0,
      writes_since_last_run: 0,
      last_summary: null,
      history: [],
    };
  }

  if (!parsedUnknown || typeof parsedUnknown !== "object" || Array.isArray(parsedUnknown)) {
    return {
      ...base,
      exists: true,
      malformed: true,
      last_run_at: 0,
      last_doctor_at: 0,
      writes_since_last_run: 0,
      last_summary: null,
      history: [],
    };
  }

  const parsed = parsedUnknown as Record<string, unknown>;
  const rawLastSummary = sanitizeConsolidatorRunSummary(parsed["lastSummary"]);
  const history: ManagerConsolidatorRunSummary[] = Array.isArray(parsed["history"])
    ? parsed["history"]
        .map((entry) => sanitizeConsolidatorRunSummary(entry))
        .filter((entry): entry is ManagerConsolidatorRunSummary => entry !== null)
        .slice(0, MAX_CONSOLIDATOR_HISTORY_ITEMS)
    : rawLastSummary
      ? [rawLastSummary]
      : [];
  const last_summary = rawLastSummary ?? (history.length > 0 ? history[0]! : null);

  return {
    ...base,
    exists: true,
    malformed: false,
    last_run_at:
      typeof parsed["lastRunAt"] === "number" &&
      Number.isFinite(parsed["lastRunAt"]) &&
      parsed["lastRunAt"] >= 0
        ? parsed["lastRunAt"]
        : 0,
    last_doctor_at:
      typeof parsed["lastDoctorAt"] === "number" &&
      Number.isFinite(parsed["lastDoctorAt"]) &&
      parsed["lastDoctorAt"] >= 0
        ? parsed["lastDoctorAt"]
        : 0,
    writes_since_last_run: toNonNegativeInt(parsed["writesSinceLastRun"]),
    last_summary,
    history,
  };
}

export function resolveManagerConfig(
  input: PartialLiteMemManagerConfig = {},
): LiteMemManagerConfig {
  const rawBaseUrl =
    typeof input.baseUrl === "string" && input.baseUrl.trim().length > 0
      ? input.baseUrl
      : typeof process.env["LITEMEM_URL"] === "string" && process.env["LITEMEM_URL"].trim().length > 0
        ? process.env["LITEMEM_URL"]
        : DEFAULT_LITEMEM_URL;
  const baseUrl = normalizeUpstreamBaseUrl(rawBaseUrl);

  const timeoutMs =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
      ? Math.max(500, Math.min(120_000, Math.floor(input.timeoutMs)))
      : DEFAULT_UPSTREAM_TIMEOUT_MS;

  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const consolidatorStatePath = resolveManagerConsolidatorStatePath(input.consolidatorStatePath);

  return { baseUrl, timeoutMs, fetchImpl, consolidatorStatePath };
}

/**
 * Strictly validate a LiteMem memory ID so it can never inject path segments,
 * traversal sequences (`..`), query strings, or control characters into upstream URLs.
 */
export function parseStrictMemoryId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return null;
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) return null;
  if (!STRICT_MEMORY_ID_RE.test(trimmed)) return null;
  return trimmed;
}

async function readJsonObjectBody(
  request: Request,
  options: { required: boolean; maxBytes: number },
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; status: number; error: string; message: string }
> {
  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return {
      ok: false,
      status: 400,
      error: "BAD_REQUEST",
      message: "Failed to read request body",
    };
  }
  if (Buffer.byteLength(rawText, "utf8") > options.maxBytes) {
    return {
      ok: false,
      status: 413,
      error: "PAYLOAD_TOO_LARGE",
      message: `Request body exceeds maximum size of ${options.maxBytes} bytes`,
    };
  }
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    if (options.required) {
      return {
        ok: false,
        status: 400,
        error: "BAD_REQUEST",
        message: "Expected JSON object body",
      };
    }
    return { ok: true, value: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      status: 400,
      error: "BAD_REQUEST",
      message: "Malformed JSON body",
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 400,
      error: "BAD_REQUEST",
      message: "Expected JSON object body",
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function validateAllowedKeys(
  body: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): Response | null {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      return jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: `Unsupported field: ${key}`,
      });
    }
  }
  return null;
}

function validateOptionalExpectedUpdatedAt(value: unknown): Response | null {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return jsonResponse(400, {
      ok: false,
      error: "VALIDATION_ERROR",
      message: 'Field "expected_updated_at" must be a positive finite number',
    });
  }
  return null;
}

function resolveManualSourceSession(
  body: Record<string, unknown>,
): { ok: true; value: string } | { ok: false; response: Response } {
  const raw = body["source_session"];
  if (raw === undefined) {
    return { ok: true, value: DEFAULT_MANAGER_SOURCE_SESSION };
  }
  if (typeof raw !== "string") {
    return {
      ok: false,
      response: jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: 'Field "source_session" must be a string',
      }),
    };
  }
  if (raw.length > MAX_SOURCE_SESSION_CHARS || CONTROL_CHARS_RE.test(raw)) {
    return {
      ok: false,
      response: jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: `Field "source_session" must be a safe string of at most ${MAX_SOURCE_SESSION_CHARS} characters`,
      }),
    };
  }
  const trimmed = raw.trim();
  return {
    ok: true,
    value: trimmed.length > 0 ? trimmed : DEFAULT_MANAGER_SOURCE_SESSION,
  };
}

function resolveMemoryIdFromQueryAndBody(
  url: URL,
  body: Record<string, unknown>,
): { ok: true; id: string } | { ok: false; response: Response } {
  const rawQueryId = url.searchParams.get("id");
  const hasQueryId = rawQueryId !== null && rawQueryId.trim().length > 0;
  const parsedQueryId = hasQueryId ? parseStrictMemoryId(rawQueryId) : null;
  if (hasQueryId && !parsedQueryId) {
    return {
      ok: false,
      response: jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: "Invalid id query parameter",
      }),
    };
  }

  const hasBodyId = body["id"] !== undefined;
  const parsedBodyId = hasBodyId ? parseStrictMemoryId(body["id"]) : null;
  if (hasBodyId && !parsedBodyId) {
    return {
      ok: false,
      response: jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: "Invalid id field in request body",
      }),
    };
  }

  if (parsedQueryId && parsedBodyId && parsedQueryId !== parsedBodyId) {
    return {
      ok: false,
      response: jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: "Query id and body id do not match",
      }),
    };
  }

  const id = parsedQueryId ?? parsedBodyId;
  if (!id) {
    return {
      ok: false,
      response: jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: "Valid id query parameter is required",
      }),
    };
  }
  return { ok: true, id };
}

export class LiteMemManagerHost {
  readonly config: LiteMemManagerConfig;
  private readonly ctx: DshManagerContextLike;
  private readonly disposers: Array<() => void> = [];
  private disposed = false;

  constructor(ctx: DshManagerContextLike, config: LiteMemManagerConfig) {
    this.ctx = ctx;
    this.config = config;
  }

  mount(): void {
    if (this.disposed) return;

    const currentRouteDisposers: Array<() => void> = [];
    const cleanupRoutes = (): void => {
      while (currentRouteDisposers.length > 0) {
        const fn = currentRouteDisposers.pop();
        try {
          fn?.();
        } catch {
          // Ignore teardown errors
        }
      }
    };

    const bindConnection = (
      conn: DshManagerConnectionLike | undefined,
    ): (() => void) | undefined => {
      if (this.disposed) return undefined;
      if (!conn?.fetch || typeof conn.fetch.register !== "function") return undefined;
      cleanupRoutes();

      // DSH's `/api` carrier (`dsh-client-connection` + `dsh-host-webserver`) pre-enforces
      // Host/Origin/`Sec-Fetch-Site` trust (403), browser-session authentication (401/503),
      // and owner-only principal checks (403) before dispatching any `conn.fetch.register` route.
      const routes: DshManagerFetchRouteDefinition[] = [
        {
          path: MANAGER_HEALTH_PATH,
          methods: ["GET"],
          requestBody: "buffered",
          fetch: (req) => this.handleHealth(req),
        },
        {
          path: MANAGER_DOCTOR_PATH,
          methods: ["GET"],
          requestBody: "buffered",
          fetch: (req) => this.handleDoctor(req),
        },
        {
          path: MANAGER_DOCTOR_COOLDOWNS_PATH,
          methods: ["POST", "DELETE"],
          requestBody: "buffered",
          fetch: (req) => this.handleDoctorCooldowns(req),
        },
        {
          path: MANAGER_MEMORIES_PATH,
          methods: ["GET", "POST"],
          requestBody: "buffered",
          fetch: (req) => this.handleMemories(req),
        },
        {
          path: MANAGER_SEARCH_PATH,
          methods: ["POST"],
          requestBody: "buffered",
          fetch: (req) => this.handleSearch(req),
        },
        {
          path: MANAGER_MEMORY_PATH,
          methods: ["GET", "PATCH", "DELETE"],
          requestBody: "buffered",
          fetch: (req) => this.handleMemoryItem(req),
        },
        {
          path: MANAGER_MEMORY_RESTORE_PATH,
          methods: ["POST"],
          requestBody: "buffered",
          fetch: (req) => this.handleMemoryRestore(req),
        },
        {
          path: MANAGER_REVISIONS_PATH,
          methods: ["GET"],
          requestBody: "buffered",
          fetch: (req) => this.handleRevisions(req),
        },
        {
          path: MANAGER_REVISIONS_RECENT_PATH,
          methods: ["GET"],
          requestBody: "buffered",
          fetch: (req) => this.handleRecentRevisions(req),
        },
        {
          path: MANAGER_CONSOLIDATOR_PATH,
          methods: ["GET"],
          requestBody: "buffered",
          fetch: (req) => this.handleConsolidator(req),
        },
        {
          path: MANAGER_CONSOLIDATOR_RUN_PATH,
          methods: ["POST"],
          requestBody: "buffered",
          fetch: (req) => this.handleConsolidatorRun(req),
        },
      ];

      for (const route of routes) {
        const disposer = conn.fetch.register(route);
        if (typeof disposer === "function") {
          currentRouteDisposers.push(() => {
            void disposer();
          });
        }
      }
      return cleanupRoutes;
    };

    if (typeof this.ctx.inject === "function") {
      try {
        const fork = this.ctx.inject(["connection"], (scope) => {
          const conn =
            scope.connection ??
            (scope.get?.("connection") as DshManagerConnectionLike | undefined);
          return bindConnection(conn);
        });
        this.disposers.push(() => {
          cleanupRoutes();
          if (typeof fork === "function") {
            fork();
          } else if (fork && typeof fork.dispose === "function") {
            fork.dispose();
          }
        });
      } catch (err) {
        this.ctx.logger?.warn?.(`[litemem-manager] connection injection failed: ${String(err)}`);
      }
    } else {
      const directConn =
        this.ctx.connection ??
        (this.ctx.get?.("connection") as DshManagerConnectionLike | undefined);
      bindConnection(directConn);
      this.disposers.push(cleanupRoutes);
    }

    if (typeof this.ctx.effect === "function") {
      this.ctx.effect(() => () => {
        this.dispose();
      }, "litemem-manager: host proxy routes");
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    while (this.disposers.length > 0) {
      const fn = this.disposers.pop();
      try {
        fn?.();
      } catch {
        // Ignore teardown errors
      }
    }
  }

  private async proxyUpstream(
    method: string,
    upstreamPath: string,
    options: { body?: unknown; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    timer.unref?.();

    const onCallerAbort = (): void => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        return jsonResponse(499, {
          ok: false,
          error: "ABORTED",
          message: "Request aborted by client",
        });
      }
      options.signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const headers: Record<string, string> = {
      accept: "application/json",
    };
    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
      serializedBody = JSON.stringify(options.body);
    }

    try {
      const upstreamRes = await this.config.fetchImpl(`${this.config.baseUrl}${upstreamPath}`, {
        method,
        headers,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        signal: controller.signal,
      });

      const rawText = await upstreamRes.text();
      let parsed: unknown = null;
      if (rawText.trim().length > 0) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          return jsonResponse(502, {
            ok: false,
            error: "UPSTREAM_BAD_RESPONSE",
            message: `LiteMem service returned non-JSON response (HTTP ${upstreamRes.status})`,
          });
        }
      }

      if (parsed === null) {
        return jsonResponse(upstreamRes.status, {
          ok: upstreamRes.ok,
        });
      }

      return jsonResponse(upstreamRes.status, parsed);
    } catch (err) {
      if (options.signal?.aborted) {
        return jsonResponse(499, {
          ok: false,
          error: "ABORTED",
          message: "Request aborted by client",
        });
      }
      const isTimeout = err instanceof Error && err.name === "AbortError";
      return jsonResponse(isTimeout ? 504 : 502, {
        ok: false,
        error: isTimeout ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNAVAILABLE",
        message: isTimeout
          ? "LiteMem service request timed out"
          : "LiteMem service is unreachable",
      });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  private async handleHealth(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "GET") {
      return methodNotAllowedResponse("GET");
    }
    return this.proxyUpstream("GET", "/v1/health", { signal: request.signal });
  }

  private async handleDoctor(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "GET") {
      return methodNotAllowedResponse("GET");
    }

    const url = new URL(request.url, "http://localhost");
    const qs = new URLSearchParams();
    const rawDays = url.searchParams.get("stale_fact_days");
    if (rawDays !== null && rawDays.trim().length > 0) {
      const parsedDays = Number(rawDays.trim());
      if (!Number.isFinite(parsedDays) || parsedDays <= 0) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: "stale_fact_days must be a positive number",
        });
      }
      qs.set("stale_fact_days", String(parsedDays));
    }

    const querySuffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.proxyUpstream("GET", `/v1/doctor${querySuffix}`, { signal: request.signal });
  }

  private validateDoctorCooldownFingerprint(
    raw: unknown,
    fieldLabel: string,
  ): { ok: true; value: string } | { ok: false; response: Response } {
    if (typeof raw !== "string") {
      return {
        ok: false,
        response: jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: `Field "${fieldLabel}" must be a non-empty string`,
        }),
      };
    }
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_COOLDOWN_FINGERPRINT_CHARS ||
      CONTROL_CHARS_RE.test(trimmed)
    ) {
      return {
        ok: false,
        response: jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: `Field "${fieldLabel}" must be a safe non-empty string of at most ${MAX_COOLDOWN_FINGERPRINT_CHARS} characters`,
        }),
      };
    }
    return { ok: true, value: trimmed };
  }

  private validateDoctorCooldownItem(
    raw: unknown,
    prefix: string,
  ): { ok: true; value: Record<string, unknown> } | { ok: false; response: Response } {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        ok: false,
        response: jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: `${prefix || "body"} must be a JSON object`,
        }),
      };
    }
    const obj = raw as Record<string, unknown>;
    const keyErr = validateAllowedKeys(obj, COOLDOWN_ITEM_ALLOWED_KEYS);
    if (keyErr) return { ok: false, response: keyErr };

    const label = (field: string) => (prefix ? `${prefix}.${field}` : field);

    const fpRes = this.validateDoctorCooldownFingerprint(obj["fingerprint"], label("fingerprint"));
    if (!fpRes.ok) return fpRes;

    if (typeof obj["category"] !== "string" || !ALLOWED_COOLDOWN_CATEGORIES.has(obj["category"])) {
      return {
        ok: false,
        response: jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: `Field "${label("category")}" must be one of: near_duplicate, skill_promotion, dead_path, cold_stale_fact`,
        }),
      };
    }

    let source = "manual";
    if (obj["source"] !== undefined) {
      if (typeof obj["source"] !== "string" || !ALLOWED_COOLDOWN_SOURCES.has(obj["source"])) {
        return {
          ok: false,
          response: jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: `Field "${label("source")}" must be "manual" or "consolidator"`,
          }),
        };
      }
      source = obj["source"];
    }

    const normalized: Record<string, unknown> = {
      fingerprint: fpRes.value,
      category: obj["category"],
      source,
    };

    if (obj["reason"] !== undefined && obj["reason"] !== null) {
      if (typeof obj["reason"] !== "string") {
        return {
          ok: false,
          response: jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: `Field "${label("reason")}" must be a string or null`,
          }),
        };
      }
      const trimmedReason = obj["reason"].trim();
      if (trimmedReason.length > MAX_COOLDOWN_REASON_CHARS) {
        return {
          ok: false,
          response: jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: `Field "${label("reason")}" must be at most ${MAX_COOLDOWN_REASON_CHARS} characters`,
          }),
        };
      }
      if (trimmedReason.length > 0) {
        normalized["reason"] = trimmedReason;
      }
    }

    if (obj["ttl_ms"] !== undefined) {
      const ttl = obj["ttl_ms"];
      if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0) {
        return {
          ok: false,
          response: jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: `Field "${label("ttl_ms")}" must be a positive finite number`,
          }),
        };
      }
      normalized["ttl_ms"] = ttl;
    }

    return { ok: true, value: normalized };
  }

  private async handleDoctorCooldowns(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "POST" && method !== "DELETE") {
      return methodNotAllowedResponse("POST, DELETE");
    }

    const parsed = await readJsonObjectBody(request, {
      required: true,
      maxBytes: method === "POST" ? MAX_WRITE_BODY_BYTES : MAX_READ_BODY_BYTES,
    });
    if (!parsed.ok) {
      return jsonResponse(parsed.status, {
        ok: false,
        error: parsed.error,
        message: parsed.message,
      });
    }
    const body = parsed.value;

    if (method === "POST") {
      const keyErr = validateAllowedKeys(body, COOLDOWN_POST_TOP_ALLOWED_KEYS);
      if (keyErr) return keyErr;

      const hasItems = Object.prototype.hasOwnProperty.call(body, "items");
      const hasSingleField = Array.from(COOLDOWN_ITEM_ALLOWED_KEYS).some((k) =>
        Object.prototype.hasOwnProperty.call(body, k),
      );
      if (hasItems && hasSingleField) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: "Provide either { items: [...] } or a single cooldown object, not both",
        });
      }

      const validatedItems: Array<Record<string, unknown>> = [];
      if (hasItems) {
        const rawItems = body["items"];
        if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_COOLDOWN_BATCH) {
          return jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: `Field "items" must be an array of 1 to ${MAX_COOLDOWN_BATCH} cooldown entries`,
          });
        }
        for (let i = 0; i < rawItems.length; i++) {
          const itemRes = this.validateDoctorCooldownItem(rawItems[i], `items[${i}]`);
          if (!itemRes.ok) return itemRes.response;
          validatedItems.push(itemRes.value);
        }
      } else {
        const itemRes = this.validateDoctorCooldownItem(body, "");
        if (!itemRes.ok) return itemRes.response;
        validatedItems.push(itemRes.value);
      }

      return this.proxyUpstream("POST", "/v1/doctor/cooldowns", {
        body: { items: validatedItems },
        signal: request.signal,
      });
    }

    // DELETE /api/local/litemem-manager/doctor/cooldowns
    const keyErr = validateAllowedKeys(body, COOLDOWN_DELETE_ALLOWED_KEYS);
    if (keyErr) return keyErr;

    const hasFingerprint = Object.prototype.hasOwnProperty.call(body, "fingerprint");
    const hasFingerprints = Object.prototype.hasOwnProperty.call(body, "fingerprints");
    if (hasFingerprint && hasFingerprints) {
      return jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: "Provide either fingerprint or fingerprints, not both",
      });
    }
    if (!hasFingerprint && !hasFingerprints) {
      return jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: "Expected { fingerprint: string } or { fingerprints: string[] }",
      });
    }

    if (hasFingerprint) {
      const fpRes = this.validateDoctorCooldownFingerprint(body["fingerprint"], "fingerprint");
      if (!fpRes.ok) return fpRes.response;
      return this.proxyUpstream("DELETE", "/v1/doctor/cooldowns", {
        body: { fingerprint: fpRes.value },
        signal: request.signal,
      });
    }

    const rawList = body["fingerprints"];
    if (!Array.isArray(rawList) || rawList.length === 0 || rawList.length > MAX_COOLDOWN_BATCH) {
      return jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: `Field "fingerprints" must be an array of 1 to ${MAX_COOLDOWN_BATCH} strings`,
      });
    }
    const validatedList: string[] = [];
    for (let i = 0; i < rawList.length; i++) {
      const fpRes = this.validateDoctorCooldownFingerprint(rawList[i], `fingerprints[${i}]`);
      if (!fpRes.ok) return fpRes.response;
      validatedList.push(fpRes.value);
    }

    return this.proxyUpstream("DELETE", "/v1/doctor/cooldowns", {
      body: { fingerprints: validatedList },
      signal: request.signal,
    });
  }

  private async handleMemories(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") {
      return methodNotAllowedResponse("GET, POST");
    }

    if (method === "GET") {
      const url = new URL(request.url, "http://localhost");
      const qs = new URLSearchParams();

      const rawKind = url.searchParams.get("kind");
      if (rawKind !== null && rawKind.trim().length > 0) {
        const trimmed = rawKind.trim();
        if (!ALLOWED_KINDS.has(trimmed)) {
          return jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: `Invalid kind "${trimmed}"`,
          });
        }
        qs.set("kind", trimmed);
      }

      const rawScope = url.searchParams.get("scope");
      if (rawScope !== null && rawScope.trim().length > 0) {
        const trimmed = rawScope.trim();
        if (trimmed.length > MAX_QUERY_STRING_CHARS) {
          return jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: "scope parameter is too long",
          });
        }
        qs.set("scope", trimmed);
      }

      const rawStatus = url.searchParams.get("status");
      if (rawStatus !== null && rawStatus.trim().length > 0) {
        const trimmed = rawStatus.trim();
        if (!ALLOWED_STATUSES.has(trimmed)) {
          return jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: `Invalid status "${trimmed}"`,
          });
        }
        qs.set("status", trimmed);
      }

      const rawPinned = url.searchParams.get("pinned");
      if (rawPinned !== null && rawPinned.trim().length > 0) {
        const trimmed = rawPinned.trim();
        if (trimmed !== "true" && trimmed !== "false") {
          return jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: 'pinned must be "true" or "false"',
          });
        }
        qs.set("pinned", trimmed);
      }

      const rawSort = url.searchParams.get("sort");
      if (rawSort !== null && rawSort.trim().length > 0) {
        const trimmed = rawSort.trim();
        if (!ALLOWED_SORTS.has(trimmed)) {
          return jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: `Invalid sort "${trimmed}"`,
          });
        }
        qs.set("sort", trimmed);
      }

      const rawQ = url.searchParams.get("q");
      if (rawQ !== null && rawQ.trim().length > 0) {
        const trimmed = rawQ.trim();
        if (trimmed.length > MAX_QUERY_STRING_CHARS) {
          return jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: "q parameter is too long",
          });
        }
        qs.set("q", trimmed);
      }

      const rawLimit = url.searchParams.get("limit");
      if (rawLimit !== null && rawLimit.trim().length > 0) {
        const parsed = parseBoundedBase10Int(rawLimit, 1);
        if (parsed === null) {
          return jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: "limit must be a positive base-10 integer within 32-bit bounds",
          });
        }
        qs.set("limit", String(Math.min(200, parsed)));
      }

      const rawOffset = url.searchParams.get("offset");
      if (rawOffset !== null && rawOffset.trim().length > 0) {
        const parsed = parseBoundedBase10Int(rawOffset, 0);
        if (parsed === null) {
          return jsonResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: "offset must be a non-negative base-10 integer within 32-bit bounds",
          });
        }
        qs.set("offset", String(parsed));
      }

      const querySuffix = qs.toString() ? `?${qs.toString()}` : "";
      return this.proxyUpstream("GET", `/v1/memories${querySuffix}`, { signal: request.signal });
    }

    // POST /api/local/litemem-manager/memories -> POST /v1/memories
    const parsed = await readJsonObjectBody(request, {
      required: true,
      maxBytes: MAX_WRITE_BODY_BYTES,
    });
    if (!parsed.ok) {
      return jsonResponse(parsed.status, {
        ok: false,
        error: parsed.error,
        message: parsed.message,
      });
    }
    const body = parsed.value;
    const keyErr = validateAllowedKeys(body, CREATE_ALLOWED_KEYS);
    if (keyErr) return keyErr;

    if (typeof body["kind"] !== "string" || !ALLOWED_KINDS.has(body["kind"])) {
      return jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: 'Field "kind" must be one of: preference, experience, fact, skill',
      });
    }
    if (typeof body["title"] !== "string" || body["title"].trim().length === 0) {
      return jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: 'Field "title" must be a non-empty string',
      });
    }
    if (typeof body["content"] !== "string" || body["content"].trim().length === 0) {
      return jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: 'Field "content" must be a non-empty string',
      });
    }
    if (body["pinned"] !== undefined && typeof body["pinned"] !== "boolean") {
      return jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: 'Field "pinned" must be a boolean',
      });
    }
    if (body["force"] !== undefined && typeof body["force"] !== "boolean") {
      return jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: 'Field "force" must be a boolean',
      });
    }
    if (
      body["origin"] !== undefined &&
      (typeof body["origin"] !== "string" || !ALLOWED_ORIGINS.has(body["origin"]))
    ) {
      return jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: 'Field "origin" must be "user" or "agent"',
      });
    }

    const sourceSessionRes = resolveManualSourceSession(body);
    if (!sourceSessionRes.ok) return sourceSessionRes.response;

    const forwardBody: Record<string, unknown> = {
      ...body,
      source_session: sourceSessionRes.value,
    };

    return this.proxyUpstream("POST", "/v1/memories", {
      body: forwardBody,
      signal: request.signal,
    });
  }

  private async handleSearch(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "POST") {
      return methodNotAllowedResponse("POST");
    }

    const parsed = await readJsonObjectBody(request, {
      required: true,
      maxBytes: MAX_READ_BODY_BYTES,
    });
    if (!parsed.ok) {
      return jsonResponse(parsed.status, {
        ok: false,
        error: parsed.error,
        message: parsed.message,
      });
    }
    const body = parsed.value;
    const keyErr = validateAllowedKeys(body, SEARCH_ALLOWED_KEYS);
    if (keyErr) return keyErr;

    const hasQuery = typeof body["query"] === "string" && body["query"].trim().length > 0;
    const hasQueries =
      Array.isArray(body["queries"]) &&
      body["queries"].length > 0 &&
      body["queries"].every((q) => typeof q === "string" && q.trim().length > 0);
    if (!hasQuery && !hasQueries) {
      return jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: 'Field "query" or non-empty "queries" is required',
      });
    }
    if (body["kinds"] !== undefined) {
      if (
        !Array.isArray(body["kinds"]) ||
        !body["kinds"].every((k) => typeof k === "string" && ALLOWED_KINDS.has(k))
      ) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: 'Field "kinds" must be an array of valid memory kinds',
        });
      }
    }
    if (body["limit"] !== undefined) {
      if (typeof body["limit"] !== "number" || !Number.isInteger(body["limit"]) || body["limit"] < 1) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: 'Field "limit" must be a positive integer',
        });
      }
    }

    return this.proxyUpstream("POST", "/v1/search", {
      body,
      signal: request.signal,
    });
  }

  private async handleMemoryItem(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "PATCH" && method !== "DELETE") {
      return methodNotAllowedResponse("GET, PATCH, DELETE");
    }

    const url = new URL(request.url, "http://localhost");

    if (method === "GET") {
      const id = parseStrictMemoryId(url.searchParams.get("id"));
      if (!id) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: "Valid id query parameter is required",
        });
      }
      return this.proxyUpstream("GET", `/v1/memories/${encodeURIComponent(id)}`, {
        signal: request.signal,
      });
    }

    if (method === "PATCH") {
      const parsed = await readJsonObjectBody(request, {
        required: true,
        maxBytes: MAX_WRITE_BODY_BYTES,
      });
      if (!parsed.ok) {
        return jsonResponse(parsed.status, {
          ok: false,
          error: parsed.error,
          message: parsed.message,
        });
      }
      const body = parsed.value;
      const keyErr = validateAllowedKeys(body, PATCH_ALLOWED_KEYS);
      if (keyErr) return keyErr;

      const resolved = resolveMemoryIdFromQueryAndBody(url, body);
      if (!resolved.ok) return resolved.response;

      if (body["kind"] !== undefined && (typeof body["kind"] !== "string" || !ALLOWED_KINDS.has(body["kind"]))) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: 'Field "kind" must be one of: preference, experience, fact, skill',
        });
      }
      if (body["pinned"] !== undefined && typeof body["pinned"] !== "boolean") {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: 'Field "pinned" must be a boolean',
        });
      }
      if (
        body["origin"] !== undefined &&
        (typeof body["origin"] !== "string" || !ALLOWED_ORIGINS.has(body["origin"]))
      ) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: 'Field "origin" must be "user" or "agent"',
        });
      }
      const casErr = validateOptionalExpectedUpdatedAt(body["expected_updated_at"]);
      if (casErr) return casErr;

      const sourceSessionRes = resolveManualSourceSession(body);
      if (!sourceSessionRes.ok) return sourceSessionRes.response;

      const forwardBody: Record<string, unknown> = {
        ...body,
        source_session: sourceSessionRes.value,
      };
      delete forwardBody["id"];
      return this.proxyUpstream("PATCH", `/v1/memories/${encodeURIComponent(resolved.id)}`, {
        body: forwardBody,
        signal: request.signal,
      });
    }

    // DELETE
    const parsed = await readJsonObjectBody(request, {
      required: false,
      maxBytes: MAX_READ_BODY_BYTES,
    });
    if (!parsed.ok) {
      return jsonResponse(parsed.status, {
        ok: false,
        error: parsed.error,
        message: parsed.message,
      });
    }
    const body = parsed.value;
    const keyErr = validateAllowedKeys(body, DELETE_ALLOWED_KEYS);
    if (keyErr) return keyErr;

    const resolved = resolveMemoryIdFromQueryAndBody(url, body);
    if (!resolved.ok) return resolved.response;

    const casErr = validateOptionalExpectedUpdatedAt(body["expected_updated_at"]);
    if (casErr) return casErr;

    const sourceSessionRes = resolveManualSourceSession(body);
    if (!sourceSessionRes.ok) return sourceSessionRes.response;

    const forwardBody: Record<string, unknown> = {
      ...body,
      source_session: sourceSessionRes.value,
    };
    delete forwardBody["id"];
    return this.proxyUpstream("DELETE", `/v1/memories/${encodeURIComponent(resolved.id)}`, {
      body: forwardBody,
      signal: request.signal,
    });
  }

  private async handleMemoryRestore(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "POST") {
      return methodNotAllowedResponse("POST");
    }

    const url = new URL(request.url, "http://localhost");
    const parsed = await readJsonObjectBody(request, {
      required: false,
      maxBytes: MAX_READ_BODY_BYTES,
    });
    if (!parsed.ok) {
      return jsonResponse(parsed.status, {
        ok: false,
        error: parsed.error,
        message: parsed.message,
      });
    }
    const body = parsed.value;
    const keyErr = validateAllowedKeys(body, RESTORE_ALLOWED_KEYS);
    if (keyErr) return keyErr;

    const resolved = resolveMemoryIdFromQueryAndBody(url, body);
    if (!resolved.ok) return resolved.response;

    const casErr = validateOptionalExpectedUpdatedAt(body["expected_updated_at"]);
    if (casErr) return casErr;

    const sourceSessionRes = resolveManualSourceSession(body);
    if (!sourceSessionRes.ok) return sourceSessionRes.response;

    const forwardBody: Record<string, unknown> = {
      ...body,
      source_session: sourceSessionRes.value,
    };
    delete forwardBody["id"];
    return this.proxyUpstream("POST", `/v1/memories/${encodeURIComponent(resolved.id)}/restore`, {
      body: forwardBody,
      signal: request.signal,
    });
  }

  private async handleRevisions(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "GET") {
      return methodNotAllowedResponse("GET");
    }

    const url = new URL(request.url, "http://localhost");
    const rawMemoryId = url.searchParams.get("memoryId") ?? url.searchParams.get("memory_id");
    const memoryId = parseStrictMemoryId(rawMemoryId);
    if (!memoryId) {
      return jsonResponse(400, {
        ok: false,
        error: "VALIDATION_ERROR",
        message: "Valid memoryId query parameter is required",
      });
    }

    const qs = new URLSearchParams({ memory_id: memoryId });
    const rawLimit = url.searchParams.get("limit");
    if (rawLimit !== null && rawLimit.trim().length > 0) {
      const parsed = parseBoundedBase10Int(rawLimit, 1);
      if (parsed === null) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: "limit must be a positive base-10 integer within 32-bit bounds",
        });
      }
      qs.set("limit", String(Math.min(500, parsed)));
    }

    return this.proxyUpstream("GET", `/v1/revisions?${qs.toString()}`, {
      signal: request.signal,
    });
  }

  private async handleRecentRevisions(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "GET") {
      return methodNotAllowedResponse("GET");
    }

    const url = new URL(request.url, "http://localhost");
    const qs = new URLSearchParams();

    const rawAction = url.searchParams.get("action");
    if (rawAction !== null && rawAction.trim().length > 0) {
      const trimmed = rawAction.trim();
      if (!ALLOWED_REVISION_ACTIONS.has(trimmed)) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: `Invalid action "${trimmed}"`,
        });
      }
      qs.set("action", trimmed);
    }

    const rawSource = url.searchParams.get("source");
    if (rawSource !== null && rawSource.trim().length > 0) {
      const trimmed = rawSource.trim();
      if (!ALLOWED_REVISION_SOURCES.has(trimmed)) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: `Invalid source "${trimmed}"`,
        });
      }
      qs.set("source", trimmed);
    }

    const rawSourceSession = url.searchParams.get("source_session");
    if (rawSourceSession !== null) {
      if (rawSourceSession.length > MAX_SOURCE_SESSION_CHARS || CONTROL_CHARS_RE.test(rawSourceSession)) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: `source_session must be a safe string of at most ${MAX_SOURCE_SESSION_CHARS} characters`,
        });
      }
      const trimmed = rawSourceSession.trim();
      if (trimmed.length > 0) {
        qs.set("source_session", trimmed);
      }
    }

    const rawLimit = url.searchParams.get("limit");
    if (rawLimit !== null && rawLimit.trim().length > 0) {
      const parsed = parseBoundedBase10Int(rawLimit, 1);
      if (parsed === null) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: "limit must be a positive base-10 integer within 32-bit bounds",
        });
      }
      qs.set("limit", String(Math.min(200, parsed)));
    }

    const rawOffset = url.searchParams.get("offset");
    if (rawOffset !== null && rawOffset.trim().length > 0) {
      const parsed = parseBoundedBase10Int(rawOffset, 0);
      if (parsed === null) {
        return jsonResponse(400, {
          ok: false,
          error: "VALIDATION_ERROR",
          message: "offset must be a non-negative base-10 integer within 32-bit bounds",
        });
      }
      qs.set("offset", String(parsed));
    }

    const querySuffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.proxyUpstream("GET", `/v1/revisions/recent${querySuffix}`, {
      signal: request.signal,
    });
  }

  private getConsolidatorService(): DshConsolidatorServiceLike | null {
    try {
      const raw = this.ctx.get?.("litememConsolidator");
      if (!raw || typeof raw !== "object") return null;
      return raw as DshConsolidatorServiceLike;
    } catch {
      return null;
    }
  }

  private async handleConsolidator(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "GET") {
      return methodNotAllowedResponse("GET");
    }

    const payload = await readConsolidatorStateResponse(this.config.consolidatorStatePath);
    const svc = this.getConsolidatorService();
    const can_trigger = Boolean(svc && typeof svc.triggerManualRun === "function");
    let running = false;
    let active_started_at: number | null = null;
    if (svc) {
      try {
        running = Boolean(svc.isRunning?.());
      } catch {
        running = false;
      }
      try {
        const rawStartedAt = svc.getActiveStartedAt?.();
        active_started_at =
          typeof rawStartedAt === "number" && Number.isFinite(rawStartedAt) && rawStartedAt > 0
            ? rawStartedAt
            : null;
      } catch {
        active_started_at = null;
      }
    }
    return jsonResponse(200, {
      ...payload,
      can_trigger,
      running,
      active_started_at,
    });
  }

  private async handleConsolidatorRun(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "POST") {
      return methodNotAllowedResponse("POST");
    }

    const svc = this.getConsolidatorService();
    if (!svc || typeof svc.triggerManualRun !== "function") {
      return jsonResponse(503, {
        ok: false,
        error: "CONSOLIDATOR_UNAVAILABLE",
        running: false,
        message:
          "LiteMem consolidator service is not available (ensure @local/dsh-litemem-memory is enabled).",
      });
    }

    let outcome: DshConsolidatorTriggerOutcomeLike | null | undefined;
    try {
      outcome = svc.triggerManualRun();
    } catch (err) {
      return jsonResponse(503, {
        ok: false,
        error: "TRIGGER_FAILED",
        accepted: false,
        already_running: false,
        running: false,
        message: err instanceof Error ? err.message : "Failed to start consolidation",
      });
    }

    const startedAt =
      outcome &&
      typeof outcome.startedAt === "number" &&
      Number.isFinite(outcome.startedAt) &&
      outcome.startedAt > 0
        ? outcome.startedAt
        : null;

    if (outcome?.accepted) {
      return jsonResponse(202, {
        ok: true,
        accepted: true,
        already_running: false,
        running: true,
        started_at: startedAt,
      });
    }

    if (outcome?.alreadyRunning) {
      return jsonResponse(409, {
        ok: false,
        error: "ALREADY_RUNNING",
        accepted: false,
        already_running: true,
        running: true,
        started_at: startedAt,
        message: "Consolidation is already running",
      });
    }

    return jsonResponse(503, {
      ok: false,
      error: outcome?.error || "TRIGGER_FAILED",
      accepted: false,
      already_running: false,
      running: Boolean(outcome?.running),
      message: outcome?.message || "Failed to start consolidation",
    });
  }
}

export function apply(
  ctx: DshManagerContextLike,
  input: PartialLiteMemManagerConfig = {},
): LiteMemManagerHost {
  const host = new LiteMemManagerHost(ctx, resolveManagerConfig(input));
  host.mount();
  return host;
}
