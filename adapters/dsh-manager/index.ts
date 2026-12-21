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

export const name = "litemem-manager";
export const inject = ["connection"] as const;

export const DEFAULT_LITEMEM_URL = "http://127.0.0.1:1940";
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;

export const MANAGER_HEALTH_PATH = "/api/local/litemem-manager/health";
export const MANAGER_DOCTOR_PATH = "/api/local/litemem-manager/doctor";
export const MANAGER_MEMORIES_PATH = "/api/local/litemem-manager/memories";
export const MANAGER_SEARCH_PATH = "/api/local/litemem-manager/search";
export const MANAGER_MEMORY_PATH = "/api/local/litemem-manager/memory";
export const MANAGER_MEMORY_RESTORE_PATH = "/api/local/litemem-manager/memory/restore";
export const MANAGER_REVISIONS_PATH = "/api/local/litemem-manager/revisions";

const ALLOWED_KINDS = new Set(["preference", "experience", "fact", "skill"]);
const ALLOWED_STATUSES = new Set(["active", "superseded", "deleted", "all"]);
const ALLOWED_SORTS = new Set(["updated_at", "recall_count", "last_recalled_at", "created_at"]);
const ALLOWED_ORIGINS = new Set(["user", "agent"]);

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

const MAX_WRITE_BODY_BYTES = 256 * 1024;
const MAX_READ_BODY_BYTES = 64 * 1024;
const MAX_QUERY_STRING_CHARS = 512;
const STRICT_MEMORY_ID_RE = /^[A-Za-z0-9_.:-]+$/u;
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

export interface DshManagerPeerAdmission {
  readonly peer?: { readonly principal?: { readonly kind?: string } } | null;
  readonly rejection?: number | null;
  readonly ok?: boolean;
  readonly admitted?: boolean;
}

export interface DshManagerConnectionLike {
  readonly fetch?: {
    register(route: DshManagerFetchRouteDefinition): (() => void | Promise<void>) | void;
  };
  admit?: (
    request: Request,
  ) =>
    | DshManagerPeerAdmission
    | boolean
    | null
    | undefined
    | Promise<DshManagerPeerAdmission | boolean | null | undefined>;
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

export interface LiteMemManagerConfig {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof globalThis.fetch;
}

export interface PartialLiteMemManagerConfig {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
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

  return { baseUrl, timeoutMs, fetchImpl };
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

async function enforceAdmit(
  conn: DshManagerConnectionLike,
  request: Request,
): Promise<Response | null> {
  if (typeof conn.admit !== "function") {
    return jsonResponse(401, {
      ok: false,
      error: "UNAUTHORIZED",
      message: "Authentication required",
    });
  }
  let admission: unknown;
  try {
    admission = await conn.admit(request);
  } catch {
    return jsonResponse(401, {
      ok: false,
      error: "UNAUTHORIZED",
      message: "Unauthorized",
    });
  }
  if (!admission) {
    return jsonResponse(401, {
      ok: false,
      error: "UNAUTHORIZED",
      message: "Unauthorized",
    });
  }
  if (typeof admission === "object") {
    const rec = admission as DshManagerPeerAdmission;
    if (rec.rejection !== undefined && rec.rejection !== null) {
      return jsonResponse(401, {
        ok: false,
        error: "UNAUTHORIZED",
        message: "Unauthorized",
      });
    }
    if (rec.ok === false || rec.admitted === false) {
      return jsonResponse(401, {
        ok: false,
        error: "UNAUTHORIZED",
        message: "Unauthorized",
      });
    }
    if ("peer" in rec) {
      if (!rec.peer) {
        return jsonResponse(401, {
          ok: false,
          error: "UNAUTHORIZED",
          message: "Unauthorized",
        });
      }
      if (rec.peer.principal?.kind !== undefined && rec.peer.principal.kind !== "owner") {
        return jsonResponse(403, {
          ok: false,
          error: "FORBIDDEN",
          message: "Owner access required",
        });
      }
    }
  }
  return null;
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

      const routes: DshManagerFetchRouteDefinition[] = [
        {
          path: MANAGER_HEALTH_PATH,
          methods: ["GET"],
          requestBody: "buffered",
          fetch: (req) => this.handleHealth(conn, req),
        },
        {
          path: MANAGER_DOCTOR_PATH,
          methods: ["GET"],
          requestBody: "buffered",
          fetch: (req) => this.handleDoctor(conn, req),
        },
        {
          path: MANAGER_MEMORIES_PATH,
          methods: ["GET", "POST"],
          requestBody: "buffered",
          fetch: (req) => this.handleMemories(conn, req),
        },
        {
          path: MANAGER_SEARCH_PATH,
          methods: ["POST"],
          requestBody: "buffered",
          fetch: (req) => this.handleSearch(conn, req),
        },
        {
          path: MANAGER_MEMORY_PATH,
          methods: ["GET", "PATCH", "DELETE"],
          requestBody: "buffered",
          fetch: (req) => this.handleMemoryItem(conn, req),
        },
        {
          path: MANAGER_MEMORY_RESTORE_PATH,
          methods: ["POST"],
          requestBody: "buffered",
          fetch: (req) => this.handleMemoryRestore(conn, req),
        },
        {
          path: MANAGER_REVISIONS_PATH,
          methods: ["GET"],
          requestBody: "buffered",
          fetch: (req) => this.handleRevisions(conn, req),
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

  private async handleHealth(conn: DshManagerConnectionLike, request: Request): Promise<Response> {
    const authErr = await enforceAdmit(conn, request);
    if (authErr) return authErr;

    const method = (request.method || "GET").toUpperCase();
    if (method !== "GET") {
      return methodNotAllowedResponse("GET");
    }
    return this.proxyUpstream("GET", "/v1/health", { signal: request.signal });
  }

  private async handleDoctor(conn: DshManagerConnectionLike, request: Request): Promise<Response> {
    const authErr = await enforceAdmit(conn, request);
    if (authErr) return authErr;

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

  private async handleMemories(
    conn: DshManagerConnectionLike,
    request: Request,
  ): Promise<Response> {
    const authErr = await enforceAdmit(conn, request);
    if (authErr) return authErr;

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

    return this.proxyUpstream("POST", "/v1/memories", {
      body,
      signal: request.signal,
    });
  }

  private async handleSearch(conn: DshManagerConnectionLike, request: Request): Promise<Response> {
    const authErr = await enforceAdmit(conn, request);
    if (authErr) return authErr;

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

  private async handleMemoryItem(
    conn: DshManagerConnectionLike,
    request: Request,
  ): Promise<Response> {
    const authErr = await enforceAdmit(conn, request);
    if (authErr) return authErr;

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

      const forwardBody: Record<string, unknown> = { ...body };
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

    const forwardBody: Record<string, unknown> = { ...body };
    delete forwardBody["id"];
    return this.proxyUpstream("DELETE", `/v1/memories/${encodeURIComponent(resolved.id)}`, {
      body: forwardBody,
      signal: request.signal,
    });
  }

  private async handleMemoryRestore(
    conn: DshManagerConnectionLike,
    request: Request,
  ): Promise<Response> {
    const authErr = await enforceAdmit(conn, request);
    if (authErr) return authErr;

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

    const forwardBody: Record<string, unknown> = { ...body };
    delete forwardBody["id"];
    return this.proxyUpstream("POST", `/v1/memories/${encodeURIComponent(resolved.id)}/restore`, {
      body: forwardBody,
      signal: request.signal,
    });
  }

  private async handleRevisions(
    conn: DshManagerConnectionLike,
    request: Request,
  ): Promise<Response> {
    const authErr = await enforceAdmit(conn, request);
    if (authErr) return authErr;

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
}

export function apply(
  ctx: DshManagerContextLike,
  input: PartialLiteMemManagerConfig = {},
): LiteMemManagerHost {
  const host = new LiteMemManagerHost(ctx, resolveManagerConfig(input));
  host.mount();
  return host;
}
