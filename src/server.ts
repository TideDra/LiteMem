import http from "node:http";
import type { AddressInfo } from "node:net";
import { buildEffectiveConfigSnapshot, resolveConfigWithSources } from "./config.ts";
import {
  ConfigConflictError,
  ConfigParseError,
  ConfigValidationError,
  isValidHttpUrl,
  loadConfigFile,
  patchConfigFile,
  resolveEmbeddingApiKey,
} from "./config-file.ts";
import { formatQueryForEmbedding, OpenAIEmbeddingClient } from "./embedding.ts";
import { isSupportedMcpProtocolVersion, McpHandler } from "./mcp.ts";
import { LiteMemError, type MemoryStore, type WriteFenceOptions } from "./store.ts";
import {
  MEMORY_KINDS,
  MEMORY_LIST_SORTS,
  MEMORY_LIST_STATUSES,
  RECENT_REVISION_SOURCES,
  REVISION_ACTIONS,
  type BootstrapParams,
  type ConfigTestEmbeddingResponse,
  type CreateParams,
  type DeleteParams,
  type EmbedTextsParams,
  type ListMemoriesPageParams,
  type ListRecentRevisionsParams,
  type MemoryKind,
  type MemoryListSort,
  type MemoryListStatusFilter,
  type RecallParams,
  type RecentRevisionSourceFilter,
  type RecordD2dFeedbackParams,
  type RecordDoctorCooldownInput,
  type RestoreParams,
  type RevisionAction,
  type SearchParams,
  type UpdateParams,
  type UsageHitsParams,
  type WatchCandidatesParams,
  type WriterLeaseAcquireParams,
} from "./types.ts";
import { WriterLeaseManager } from "./writer-lease.ts";

const ALLOWED_LOCAL_ORIGIN_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const BASE10_UINT_RE = /^\d+$/u;
const MAX_SAFE_INT32 = 2_147_483_647;

function parseBoundedBase10Int(raw: string, min: number, max: number = MAX_SAFE_INT32): number | null {
  const trimmed = raw.trim();
  if (!BASE10_UINT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

/**
 * Validate HTTP Origin header for local-only Streamable HTTP MCP endpoints.
 * - Absent Origin (local CLI / Node clients) -> allowed.
 * - Present Origin -> must be an exact http(s) origin pointing to localhost / 127.0.0.1 / [::1].
 */
export function isAllowedMcpOrigin(rawOrigin: string | string[] | undefined): boolean {
  if (rawOrigin === undefined) {
    return true;
  }
  if (typeof rawOrigin !== "string") {
    return false;
  }
  const trimmed = rawOrigin.trim();
  if (trimmed.length === 0 || trimmed === "null") {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  if (parsed.origin !== trimmed) {
    return false;
  }
  return ALLOWED_LOCAL_ORIGIN_HOSTS.has(parsed.hostname.toLowerCase());
}

/**
 * Validate optional MCP-Protocol-Version header against the shared supported version set.
 * - Absent header -> allowed (protocol-compatible default).
 * - Explicit header -> must match SUPPORTED_MCP_PROTOCOL_VERSIONS.
 */
export function isValidMcpProtocolVersionHeader(
  rawHeader: string | string[] | undefined,
): { ok: true } | { ok: false; value: string } {
  if (rawHeader === undefined) {
    return { ok: true };
  }
  if (typeof rawHeader !== "string") {
    return { ok: false, value: String(rawHeader) };
  }
  const trimmed = rawHeader.trim();
  if (trimmed.length === 0 || !isSupportedMcpProtocolVersion(trimmed)) {
    return { ok: false, value: trimmed };
  }
  return { ok: true };
}

export interface StartedServer {
  host: string;
  port: number;
  url: string;
  server: http.Server;
  close(): Promise<void>;
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; statusCode: number; message: string }> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.byteLength;
    if (total > maxBytes) {
      return {
        ok: false,
        statusCode: 413,
        message: `Request body exceeds maximum size of ${maxBytes} bytes`,
      };
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    return { ok: true, value: {} };
  }

  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, statusCode: 400, message: "Malformed JSON body" };
  }
}

const ALLOWED_CONFIG_PATCH_KEYS = new Set(["expected_etag", "patch", "unset"]);
const ALLOWED_TEST_EMBEDDING_KEYS = new Set([
  "enabled",
  "base_url",
  "model",
  "api_key",
  "api_key_env",
  "use_saved_key",
  "timeout_ms",
  "query_instruction",
]);
const ALLOWED_REINDEX_KEYS = new Set(["force", "fts_only"]);
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function sanitizeSecretFromError(message: string, secret: string): string {
  if (!secret || secret.length === 0) return message;
  return message.split(secret).join("[REDACTED]");
}

export function createHttpServer(
  store: MemoryStore,
  options: { leaseManager?: WriterLeaseManager; configPath?: string } = {},
): http.Server {
  const mcp = new McpHandler(store);
  const leaseManager = options.leaseManager ?? new WriterLeaseManager();
  const serverConfigPath = options.configPath ?? store.configPath;
  let reindexInProgress = false;

  const validateAndRenewLeaseFromHeader = (
    req: http.IncomingMessage,
  ): WriteFenceOptions | undefined => {
    const raw = req.headers["x-litemem-writer-lease"];
    // Header absent -> lockless external MCP / direct REST client (relies on expected_updated_at CAS)
    if (raw === undefined) {
      return undefined;
    }
    const token = typeof raw === "string" ? raw.trim() : "";
    if (token.length === 0) {
      throw new LiteMemError(
        "LEASE_EXPIRED",
        "Invalid or empty X-LiteMem-Writer-Lease token",
        409,
      );
    }
    const renewed = leaseManager.renew(token);
    if (!renewed) {
      const cur = leaseManager.status();
      throw new LiteMemError(
        "LEASE_EXPIRED",
        `Writer lease token is invalid or expired${cur.owner ? ` (currently held by "${cur.owner}")` : ""}`,
        409,
        { holder_owner: cur.owner, expires_at: cur.expires_at },
      );
    }
    return {
      assertWriteAllowed: () => {
        if (!leaseManager.isValid(token)) {
          const cur = leaseManager.status();
          throw new LiteMemError(
            "LEASE_EXPIRED",
            `Writer lease expired before commit${cur.owner ? ` (currently held by "${cur.owner}")` : ""}`,
            409,
            { holder_owner: cur.owner, expires_at: cur.expires_at },
          );
        }
        leaseManager.renew(token);
      },
    };
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const pathname = url.pathname;
      const method = (req.method ?? "GET").toUpperCase();

      // 1. GET /v1/health
      if (pathname === "/v1/health") {
        if (method !== "GET") {
          res.writeHead(405, { allow: "GET" });
          res.end();
          return;
        }
        sendJson(res, 200, store.health());
        return;
      }

      // 1-ii. GET /v1/stats (database statistics + active D2D calibration state)
      if (pathname === "/v1/stats") {
        if (method !== "GET") {
          res.writeHead(405, { allow: "GET" });
          res.end();
          return;
        }
        sendJson(res, 200, store.stats());
        return;
      }

      // 1-iia. GET & PATCH /v1/config (unified TOML config inspection & hot-reloadable mutation)
      if (pathname === "/v1/config") {
        if (method !== "GET" && method !== "PATCH") {
          res.writeHead(405, { allow: "GET, PATCH" });
          res.end();
          return;
        }

        if (method === "GET") {
          const snapshot = buildEffectiveConfigSnapshot(store.cliOverrides, process.env, {
            configPath: serverConfigPath,
          });
          // Reflect the live Core process's immutable startup bindings in effective.core.
          snapshot.effective.core.server.host = store.config.host;
          snapshot.effective.core.server.port = store.config.port;
          snapshot.effective.core.storage.db_path = store.config.dbPath;
          sendJson(res, 200, {
            ok: true,
            ...snapshot,
            embedding_status: store.embeddingStatus(),
          });
          return;
        }

        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "Expected JSON object body" });
          return;
        }
        const body = parsed.value as Record<string, unknown>;
        for (const key of Object.keys(body)) {
          if (!ALLOWED_CONFIG_PATCH_KEYS.has(key)) {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: `Unknown request field: "${key}"`,
            });
            return;
          }
        }

        const expectedEtag = body["expected_etag"];
        if (expectedEtag !== undefined && typeof expectedEtag !== "string") {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "expected_etag must be a string",
          });
          return;
        }

        const rawPatch = body["patch"];
        if (
          rawPatch !== undefined &&
          (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch))
        ) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "patch must be a JSON object",
          });
          return;
        }

        const rawUnset = body["unset"];
        if (
          rawUnset !== undefined &&
          (!Array.isArray(rawUnset) || !rawUnset.every((item) => typeof item === "string"))
        ) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "unset must be an array of dot-path strings",
          });
          return;
        }

        if (rawPatch === undefined && rawUnset === undefined) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "Provide at least one of patch or unset",
          });
          return;
        }

        const patched = patchConfigFile({
          patch: rawPatch as Record<string, unknown> | undefined,
          unset: rawUnset as string[] | undefined,
          expectedEtag,
          configPath: serverConfigPath,
          env: process.env,
        });

        const nextCore = resolveConfigWithSources(store.cliOverrides, process.env, {
          configPath: serverConfigPath,
          fileConfig: patched.config,
        });
        store.reloadMutableConfig(nextCore.config);

        const snapshot = buildEffectiveConfigSnapshot(store.cliOverrides, process.env, {
          configPath: serverConfigPath,
          fileConfig: patched.config,
        });
        snapshot.exists = true;
        snapshot.etag = patched.etag;
        snapshot.effective.core.server.host = store.config.host;
        snapshot.effective.core.server.port = store.config.port;
        snapshot.effective.core.storage.db_path = store.config.dbPath;

        const embeddingStatus = store.embeddingStatus();
        sendJson(res, 200, {
          ok: true,
          ...snapshot,
          embedding_status: embeddingStatus,
          changed_paths: patched.changedPaths,
          applied_immediately: patched.effects.appliedImmediately,
          restart_required: patched.effects.restartRequired,
          restart_fields: patched.effects.restartFields,
          reindex_required: embeddingStatus.reindex_recommended,
        });
        return;
      }

      // 1-iib. POST /v1/config/test-embedding (probe candidate or saved embedding provider)
      if (pathname === "/v1/config/test-embedding") {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "Expected JSON object body" });
          return;
        }
        const body = parsed.value as Record<string, unknown>;
        for (const key of Object.keys(body)) {
          if (!ALLOWED_TEST_EMBEDDING_KEYS.has(key)) {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: `Unknown request field: "${key}"`,
            });
            return;
          }
        }

        if (body["enabled"] !== undefined && typeof body["enabled"] !== "boolean") {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "enabled must be a boolean" });
          return;
        }
        if (body["base_url"] !== undefined && typeof body["base_url"] !== "string") {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "base_url must be a string" });
          return;
        }
        if (body["model"] !== undefined && typeof body["model"] !== "string") {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "model must be a string" });
          return;
        }
        if (body["api_key"] !== undefined && typeof body["api_key"] !== "string") {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "api_key must be a string" });
          return;
        }
        if (body["api_key_env"] !== undefined && typeof body["api_key_env"] !== "string") {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "api_key_env must be a string",
          });
          return;
        }
        if (body["use_saved_key"] !== undefined && typeof body["use_saved_key"] !== "boolean") {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "use_saved_key must be a boolean",
          });
          return;
        }
        if (
          body["timeout_ms"] !== undefined &&
          (typeof body["timeout_ms"] !== "number" ||
            !Number.isInteger(body["timeout_ms"]) ||
            body["timeout_ms"] < 100)
        ) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "timeout_ms must be an integer >= 100",
          });
          return;
        }
        if (
          body["query_instruction"] !== undefined &&
          typeof body["query_instruction"] !== "string"
        ) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "query_instruction must be a string",
          });
          return;
        }

        const enabled = (body["enabled"] as boolean | undefined) ?? true;
        const model = ((body["model"] as string | undefined) ?? store.config.embedding.model).trim();
        if (model.length === 0) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "model must be a non-empty string",
          });
          return;
        }
        if (!enabled) {
          const disabledRes: ConfigTestEmbeddingResponse = {
            ok: true,
            status: "disabled",
            model,
            dims: 0,
            latency_ms: 0,
          };
          sendJson(res, 200, disabledRes);
          return;
        }

        const baseUrl = (
          (body["base_url"] as string | undefined) ?? store.config.embedding.baseUrl
        ).trim();
        if (!isValidHttpUrl(baseUrl)) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "base_url must be a valid http(s) URL",
          });
          return;
        }

        const rawKeyEnv = (body["api_key_env"] as string | undefined)?.trim();
        if (rawKeyEnv && !ENV_VAR_NAME_RE.test(rawKeyEnv)) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "api_key_env must be a valid environment variable name",
          });
          return;
        }

        let testApiKey = "";
        if (typeof body["api_key"] === "string") {
          testApiKey = body["api_key"];
        } else if (rawKeyEnv && rawKeyEnv.length > 0) {
          testApiKey = process.env[rawKeyEnv] ?? "";
        } else if (body["use_saved_key"] === true) {
          if (typeof body["api_key_env"] === "string" && rawKeyEnv === "") {
            // Explicit api_key_env="" with use_saved_key=true: skip any stale
            // file.embedding.api_key_env while still honoring CLI > LITEMEM_EMBEDDING_API_KEY
            // > saved file.embedding.api_key > "".
            const loaded = loadConfigFile({
              configPath: serverConfigPath,
              env: process.env,
            });
            testApiKey = resolveEmbeddingApiKey({
              cliApiKey: store.cliOverrides.embedding?.apiKey,
              env: process.env,
              fileEmbedding: {
                ...(loaded.config.embedding ?? {}),
                api_key_env: "",
              },
            }).value;
          } else {
            testApiKey = store.config.embedding.apiKey;
          }
        }

        const timeoutMs =
          (body["timeout_ms"] as number | undefined) ?? store.config.embedding.timeoutMs;
        const queryInstruction = (
          (body["query_instruction"] as string | undefined) ??
          store.config.embedding.queryInstruction ??
          ""
        ).trim();

        const probeClient = new OpenAIEmbeddingClient({
          enabled: true,
          baseUrl: baseUrl.replace(/\/+$/, ""),
          model,
          apiKey: testApiKey,
          timeoutMs,
          batchSize: 1,
          queryInstruction,
        });

        const startedAt = Date.now();
        try {
          const probeText = formatQueryForEmbedding("LiteMem embedding test", queryInstruction);
          const vectors = await probeClient.embed([probeText], { timeoutMs });
          const latencyMs = Date.now() - startedAt;
          const dims = vectors[0]?.length ?? 0;
          if (vectors.length !== 1 || dims <= 0) {
            const failedRes: ConfigTestEmbeddingResponse = {
              ok: false,
              status: "failed",
              model,
              dims: 0,
              latency_ms: latencyMs,
              error: "Embedding provider returned an empty or invalid vector",
            };
            sendJson(res, 200, failedRes);
            return;
          }
          const okRes: ConfigTestEmbeddingResponse = {
            ok: true,
            status: "ready",
            model,
            dims,
            latency_ms: latencyMs,
          };
          sendJson(res, 200, okRes);
        } catch (err) {
          const latencyMs = Date.now() - startedAt;
          const rawMsg = err instanceof Error ? err.message : String(err);
          const failedRes: ConfigTestEmbeddingResponse = {
            ok: false,
            status: "failed",
            model,
            dims: 0,
            latency_ms: latencyMs,
            error: sanitizeSecretFromError(rawMsg, testApiKey),
          };
          sendJson(res, 200, failedRes);
        }
        return;
      }

      // 1-iic. POST /v1/reindex (rebuild FTS5 & embeddings with single-flight concurrency lock)
      if (pathname === "/v1/reindex") {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "Expected JSON object body" });
          return;
        }
        const body = parsed.value as Record<string, unknown>;
        for (const key of Object.keys(body)) {
          if (!ALLOWED_REINDEX_KEYS.has(key)) {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: `Unknown request field: "${key}"`,
            });
            return;
          }
        }
        if (body["force"] !== undefined && typeof body["force"] !== "boolean") {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "force must be a boolean" });
          return;
        }
        if (body["fts_only"] !== undefined && typeof body["fts_only"] !== "boolean") {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "fts_only must be a boolean" });
          return;
        }

        if (reindexInProgress) {
          sendJson(res, 409, {
            error: "REINDEX_IN_PROGRESS",
            message: "A reindex operation is already in progress",
          });
          return;
        }

        reindexInProgress = true;
        try {
          const result = await store.reindex({
            force: body["force"] as boolean | undefined,
            fts_only: body["fts_only"] as boolean | undefined,
          });
          sendJson(res, 200, {
            ok: true,
            ...result,
            embedding_status: store.embeddingStatus(),
          });
        } finally {
          reindexInProgress = false;
        }
        return;
      }

      // 1-iii. POST /v1/calibration/d2d-feedback (online D2D cosine threshold calibration)
      if (pathname === "/v1/calibration/d2d-feedback") {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const writeFence = validateAndRenewLeaseFromHeader(req);
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "Expected JSON object body" });
          return;
        }
        const result = await store.recordD2dFeedback(
          parsed.value as RecordD2dFeedbackParams,
          writeFence,
        );
        sendJson(res, 200, result);
        return;
      }

      // 1a. GET /v1/doctor (zero-LLM health & consolidation report)
      if (pathname === "/v1/doctor") {
        if (method !== "GET") {
          res.writeHead(405, { allow: "GET" });
          res.end();
          return;
        }
        const rawDays = url.searchParams.get("stale_fact_days");
        let staleFactDays: number | undefined;
        if (rawDays !== null && rawDays.trim().length > 0) {
          const parsedDays = Number(rawDays.trim());
          if (!Number.isFinite(parsedDays) || parsedDays <= 0) {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: "stale_fact_days must be a positive number",
            });
            return;
          }
          staleFactDays = parsedDays;
        }
        const report = await store.doctor(
          staleFactDays !== undefined ? { stale_fact_days: staleFactDays } : {},
        );
        sendJson(res, 200, report);
        return;
      }

      // 1a-ii. POST & DELETE /v1/doctor/cooldowns (self-invalidating review cooldowns)
      if (pathname === "/v1/doctor/cooldowns") {
        if (method !== "POST" && method !== "DELETE") {
          res.writeHead(405, { allow: "POST, DELETE" });
          res.end();
          return;
        }
        const writeFence = validateAndRenewLeaseFromHeader(req);
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Expected JSON object body" });
          return;
        }
        const body = parsed.value as Record<string, unknown>;

        if (method === "POST") {
          const hasItems = Object.prototype.hasOwnProperty.call(body, "items");
          const hasFingerprint = Object.prototype.hasOwnProperty.call(body, "fingerprint");
          if (hasItems && hasFingerprint) {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: "Provide either { items: [...] } or a single cooldown object, not both",
            });
            return;
          }
          let items: RecordDoctorCooldownInput[];
          if (hasItems) {
            if (!Array.isArray(body["items"])) {
              sendJson(res, 400, {
                error: "VALIDATION_ERROR",
                message: "items must be an array",
              });
              return;
            }
            items = body["items"] as RecordDoctorCooldownInput[];
          } else if (hasFingerprint) {
            items = [body as unknown as RecordDoctorCooldownInput];
          } else {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: "Expected { items: [...] } or a single cooldown object with fingerprint",
            });
            return;
          }
          writeFence?.assertWriteAllowed?.();
          const result = store.recordDoctorCooldowns(items);
          sendJson(res, 200, result);
          return;
        }

        const hasFingerprints = Object.prototype.hasOwnProperty.call(body, "fingerprints");
        const hasFingerprint = Object.prototype.hasOwnProperty.call(body, "fingerprint");
        if (hasFingerprints && hasFingerprint) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "Provide either fingerprint or fingerprints, not both",
          });
          return;
        }
        let fingerprints: string[];
        if (hasFingerprints) {
          if (!Array.isArray(body["fingerprints"])) {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: "fingerprints must be an array",
            });
            return;
          }
          fingerprints = body["fingerprints"] as string[];
        } else if (hasFingerprint) {
          if (typeof body["fingerprint"] !== "string") {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: "fingerprint must be a string",
            });
            return;
          }
          fingerprints = [body["fingerprint"]];
        } else {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "Expected { fingerprint: string } or { fingerprints: string[] }",
          });
          return;
        }
        writeFence?.assertWriteAllowed?.();
        const result = store.deleteDoctorCooldowns(fingerprints);
        sendJson(res, 200, result);
        return;
      }

      // 1b. GET /v1/revisions?source_session=<id>&limit=<n> OR ?memory_id=<id>&limit=<n>
      if (pathname === "/v1/revisions") {
        if (method !== "GET") {
          res.writeHead(405, { allow: "GET" });
          res.end();
          return;
        }
        const sourceSession = url.searchParams.get("source_session")?.trim() ?? "";
        const memoryId = url.searchParams.get("memory_id")?.trim() ?? "";
        if (sourceSession.length === 0 && memoryId.length === 0) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "Either source_session or memory_id query parameter is required",
          });
          return;
        }
        if (sourceSession.length > 0 && memoryId.length > 0) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: "Provide either source_session or memory_id query parameter, not both",
          });
          return;
        }
        const rawLimit = url.searchParams.get("limit");
        let limit = 100;
        if (rawLimit !== null && rawLimit.trim().length > 0) {
          const parsedLimit = parseBoundedBase10Int(rawLimit, 1);
          if (parsedLimit === null) {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: "limit must be a positive base-10 integer within 32-bit bounds",
            });
            return;
          }
          limit = Math.min(500, parsedLimit);
        }
        if (sourceSession.length > 0) {
          const items = store.listRevisionsBySession(sourceSession, limit);
          sendJson(res, 200, { source_session: sourceSession, items });
          return;
        }
        const items = store.listRevisionsByMemory(memoryId, limit);
        sendJson(res, 200, { memory_id: memoryId, items });
        return;
      }

      // 1c. GET /v1/revisions/recent?action=...&source=...&source_session=...&limit=...&offset=...
      if (pathname === "/v1/revisions/recent") {
        if (method !== "GET") {
          res.writeHead(405, { allow: "GET" });
          res.end();
          return;
        }
        const params: ListRecentRevisionsParams = {};

        const rawAction = url.searchParams.get("action");
        if (rawAction !== null && rawAction.trim().length > 0) {
          const trimmedAction = rawAction.trim();
          if (!(REVISION_ACTIONS as readonly string[]).includes(trimmedAction)) {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: `Invalid action "${trimmedAction}". Expected one of: ${REVISION_ACTIONS.join(", ")}`,
            });
            return;
          }
          params.action = trimmedAction as RevisionAction;
        }

        const rawSource = url.searchParams.get("source");
        if (rawSource !== null && rawSource.trim().length > 0) {
          const trimmedSource = rawSource.trim();
          if (!(RECENT_REVISION_SOURCES as readonly string[]).includes(trimmedSource)) {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: `Invalid source "${trimmedSource}". Expected one of: ${RECENT_REVISION_SOURCES.join(", ")}`,
            });
            return;
          }
          params.source = trimmedSource as RecentRevisionSourceFilter;
        }

        const rawSourceSession = url.searchParams.get("source_session");
        if (rawSourceSession !== null) {
          if (rawSourceSession.length > 256) {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: "source_session must be at most 256 characters",
            });
            return;
          }
          const trimmedSession = rawSourceSession.trim();
          if (trimmedSession.length > 0) {
            params.source_session = trimmedSession;
          }
        }

        const rawLimit = url.searchParams.get("limit");
        if (rawLimit !== null && rawLimit.trim().length > 0) {
          const parsedLimit = parseBoundedBase10Int(rawLimit, 1);
          if (parsedLimit === null) {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: "limit must be a positive base-10 integer within 32-bit bounds",
            });
            return;
          }
          params.limit = Math.min(200, parsedLimit);
        }

        const rawOffset = url.searchParams.get("offset");
        if (rawOffset !== null && rawOffset.trim().length > 0) {
          const parsedOffset = parseBoundedBase10Int(rawOffset, 0);
          if (parsedOffset === null) {
            sendJson(res, 400, {
              error: "VALIDATION_ERROR",
              message: "offset must be a non-negative base-10 integer within 32-bit bounds",
            });
            return;
          }
          params.offset = parsedOffset;
        }

        const result = store.listRecentRevisions(params);
        sendJson(res, 200, result);
        return;
      }

      // 2. POST /v1/bootstrap
      if (pathname === "/v1/bootstrap") {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        const body =
          parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
            ? (parsed.value as BootstrapParams)
            : {};
        const result = store.bootstrap(body);
        sendJson(res, 200, result);
        return;
      }

      // 3. POST /v1/recall
      if (pathname === "/v1/recall") {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Expected JSON object body" });
          return;
        }
        const result = await store.recall(parsed.value as RecallParams);
        sendJson(res, 200, result);
        return;
      }

      // 3b. POST /v1/watch-candidates (pure <1ms SQLite count for Read Watcher zero-LLM pre-check)
      if (pathname === "/v1/watch-candidates") {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Expected JSON object body" });
          return;
        }
        const result = store.countUnsurfacedCandidates(parsed.value as WatchCandidatesParams);
        sendJson(res, 200, result);
        return;
      }

      // 3c. POST /v1/usage-hits (write-behind recall/read usage hit tracking, max 50 IDs)
      if (pathname === "/v1/usage-hits") {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Expected JSON object body" });
          return;
        }
        const body = parsed.value as Partial<UsageHitsParams>;
        if (!Array.isArray(body.ids)) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: 'Field "ids" must be an array of memory ID strings',
          });
          return;
        }
        if (body.ids.length > 50) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: 'Field "ids" supports at most 50 memory IDs per request',
          });
          return;
        }
        if (!body.ids.every((id) => typeof id === "string")) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: 'All items in "ids" must be strings',
          });
          return;
        }
        if (
          body.timestamp !== undefined &&
          (typeof body.timestamp !== "number" || !Number.isFinite(body.timestamp) || body.timestamp <= 0)
        ) {
          sendJson(res, 400, {
            error: "VALIDATION_ERROR",
            message: 'Field "timestamp" must be a positive finite number',
          });
          return;
        }
        const recorded = store.recordUsageHits(body.ids, body.timestamp);
        sendJson(res, 200, { recorded });
        return;
      }

      // 4. POST /v1/search
      if (pathname === "/v1/search") {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const writeFence = validateAndRenewLeaseFromHeader(req);
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Expected JSON object body" });
          return;
        }
        const result = await store.search(parsed.value as SearchParams);
        writeFence?.assertWriteAllowed?.();
        sendJson(res, 200, result);
        return;
      }

      // 4b. POST /v1/embed (stateless embedding proxy reusing store's EmbeddingProvider & queryInstruction)
      if (pathname === "/v1/embed") {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Expected JSON object body" });
          return;
        }

        const isDisconnected = (): boolean =>
          req.aborted || res.destroyed || res.closed || Boolean(res.socket?.destroyed);

        if (isDisconnected()) {
          return;
        }

        const disconnectAbort = new AbortController();
        const onDisconnect = (): void => {
          if (!res.writableEnded) {
            disconnectAbort.abort(new Error("Client disconnected while awaiting embeddings"));
          }
        };
        res.on("close", onDisconnect);
        req.on("aborted", onDisconnect);

        try {
          const result = await store.embedTexts(parsed.value as EmbedTextsParams, {
            signal: disconnectAbort.signal,
          });
          if (disconnectAbort.signal.aborted || res.writableEnded || isDisconnected()) {
            return;
          }
          sendJson(res, 200, result);
          return;
        } catch (err) {
          if (disconnectAbort.signal.aborted || res.writableEnded || isDisconnected()) {
            return;
          }
          throw err;
        } finally {
          res.off("close", onDisconnect);
          req.off("aborted", onDisconnect);
        }
      }

      // 5. GET / POST /v1/memories
      if (pathname === "/v1/memories") {
        if (method === "GET") {
          const params: ListMemoriesPageParams = {};

          const rawKind = url.searchParams.get("kind");
          if (rawKind !== null && rawKind.trim().length > 0) {
            const trimmedKind = rawKind.trim();
            if (!(MEMORY_KINDS as readonly string[]).includes(trimmedKind)) {
              sendJson(res, 400, {
                error: "VALIDATION_ERROR",
                message: `Invalid kind "${trimmedKind}". Expected one of: ${MEMORY_KINDS.join(", ")}`,
              });
              return;
            }
            params.kind = trimmedKind as MemoryKind;
          }

          const rawScope = url.searchParams.get("scope");
          if (rawScope !== null && rawScope.trim().length > 0) {
            params.scope = rawScope.trim();
          }

          const rawStatus = url.searchParams.get("status");
          if (rawStatus !== null && rawStatus.trim().length > 0) {
            const trimmedStatus = rawStatus.trim();
            if (!(MEMORY_LIST_STATUSES as readonly string[]).includes(trimmedStatus)) {
              sendJson(res, 400, {
                error: "VALIDATION_ERROR",
                message: `Invalid status "${trimmedStatus}". Expected one of: ${MEMORY_LIST_STATUSES.join(", ")}`,
              });
              return;
            }
            params.status = trimmedStatus as MemoryListStatusFilter;
          }

          const rawPinned = url.searchParams.get("pinned");
          if (rawPinned !== null && rawPinned.trim().length > 0) {
            const trimmedPinned = rawPinned.trim();
            if (trimmedPinned === "true") {
              params.pinned = true;
            } else if (trimmedPinned === "false") {
              params.pinned = false;
            } else {
              sendJson(res, 400, {
                error: "VALIDATION_ERROR",
                message: `Invalid pinned "${trimmedPinned}". Expected "true" or "false"`,
              });
              return;
            }
          }

          const rawSort = url.searchParams.get("sort");
          if (rawSort !== null && rawSort.trim().length > 0) {
            const trimmedSort = rawSort.trim();
            if (!(MEMORY_LIST_SORTS as readonly string[]).includes(trimmedSort)) {
              sendJson(res, 400, {
                error: "VALIDATION_ERROR",
                message: `Invalid sort "${trimmedSort}". Expected one of: ${MEMORY_LIST_SORTS.join(", ")}`,
              });
              return;
            }
            params.sort = trimmedSort as MemoryListSort;
          }

          const rawQ = url.searchParams.get("q");
          if (rawQ !== null && rawQ.trim().length > 0) {
            params.q = rawQ.trim();
          }

          const rawLimit = url.searchParams.get("limit");
          if (rawLimit !== null && rawLimit.trim().length > 0) {
            const parsedLimit = parseBoundedBase10Int(rawLimit, 1);
            if (parsedLimit === null) {
              sendJson(res, 400, {
                error: "VALIDATION_ERROR",
                message: "limit must be a positive base-10 integer within 32-bit bounds",
              });
              return;
            }
            params.limit = Math.min(200, parsedLimit);
          }

          const rawOffset = url.searchParams.get("offset");
          if (rawOffset !== null && rawOffset.trim().length > 0) {
            const parsedOffset = parseBoundedBase10Int(rawOffset, 0);
            if (parsedOffset === null) {
              sendJson(res, 400, {
                error: "VALIDATION_ERROR",
                message: "offset must be a non-negative base-10 integer within 32-bit bounds",
              });
              return;
            }
            params.offset = parsedOffset;
          }

          const page = await store.listMemoriesPage(params);
          sendJson(res, 200, page);
          return;
        }
        if (method !== "POST") {
          res.writeHead(405, { allow: "GET, POST" });
          res.end();
          return;
        }
        const writeFence = validateAndRenewLeaseFromHeader(req);
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Expected JSON object body" });
          return;
        }
        const createBody = parsed.value as Record<string, unknown>;
        if (createBody["pinned"] !== undefined && typeof createBody["pinned"] !== "boolean") {
          sendJson(res, 400, {
            error: "INVALID_FIELD",
            message: 'Field "pinned" must be a boolean',
          });
          return;
        }
        const result = await store.create(createBody as unknown as CreateParams, writeFence);
        sendJson(res, 200, result);
        return;
      }

      // 5b. POST /v1/memories/:id/restore (lossless restore of deleted/superseded memory)
      const memoryRestoreMatch = /^\/v1\/memories\/([^/]+)\/restore$/u.exec(pathname);
      if (memoryRestoreMatch) {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        let memoryId: string;
        try {
          memoryId = decodeURIComponent(memoryRestoreMatch[1]!).trim();
        } catch {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Malformed memory id in URL path" });
          return;
        }
        if (memoryId.length === 0) {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "id is required" });
          return;
        }
        const writeFence = validateAndRenewLeaseFromHeader(req);
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Expected JSON object body" });
          return;
        }
        const body = parsed.value as Record<string, unknown>;
        const result = await store.restore(
          {
            ...(body as unknown as RestoreParams),
            id: memoryId,
          },
          writeFence,
        );
        sendJson(res, 200, result);
        return;
      }

      // 6. GET / PATCH / DELETE /v1/memories/:id
      const memoryIdMatch = /^\/v1\/memories\/([^/]+)$/u.exec(pathname);
      if (memoryIdMatch) {
        if (method !== "GET" && method !== "PATCH" && method !== "DELETE") {
          res.writeHead(405, { allow: "GET, PATCH, DELETE" });
          res.end();
          return;
        }
        let memoryId: string;
        try {
          memoryId = decodeURIComponent(memoryIdMatch[1]!).trim();
        } catch {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Malformed memory id in URL path" });
          return;
        }
        if (memoryId.length === 0) {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "id is required" });
          return;
        }
        if (method === "GET") {
          const memory = store.getById(memoryId);
          if (!memory) {
            sendJson(res, 404, {
              error: "NOT_FOUND",
              message: `Memory "${memoryId}" not found`,
            });
            return;
          }
          const trackHitParam = url.searchParams.get("track_hit");
          const shouldTrackHit = trackHitParam === "1" || trackHitParam === "true";
          if (shouldTrackHit && memory.status === "active") {
            store.recordUsageHits([memory.id]);
            const updated = store.getById(memoryId) ?? memory;
            sendJson(res, 200, { memory: updated });
            return;
          }
          sendJson(res, 200, { memory });
          return;
        }
        const writeFence = validateAndRenewLeaseFromHeader(req);
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Expected JSON object body" });
          return;
        }
        const body = parsed.value as Record<string, unknown>;
        const rawConsolidatorHeader = req.headers["x-litemem-consolidator"];
        const isConsolidatorHeader =
          typeof rawConsolidatorHeader === "string" &&
          (rawConsolidatorHeader.trim() === "1" || rawConsolidatorHeader.trim().toLowerCase() === "true");
        if (body["preserve_pinned"] !== undefined && typeof body["preserve_pinned"] !== "boolean") {
          sendJson(res, 400, {
            error: "INVALID_FIELD",
            message: 'Field "preserve_pinned" must be a boolean',
          });
          return;
        }
        const effectivePreservePinned =
          isConsolidatorHeader || body["preserve_pinned"] === true ? true : undefined;

        if (method === "PATCH") {
          if (body["pinned"] !== undefined && typeof body["pinned"] !== "boolean") {
            sendJson(res, 400, {
              error: "INVALID_FIELD",
              message: 'Field "pinned" must be a boolean',
            });
            return;
          }
          const result = await store.update(
            {
              ...(body as unknown as UpdateParams),
              id: memoryId,
              ...(effectivePreservePinned ? { preserve_pinned: true } : {}),
            },
            writeFence,
          );
          sendJson(res, 200, result);
          return;
        }
        const result = await store.delete(
          {
            ...(body as unknown as DeleteParams),
            id: memoryId,
            ...(effectivePreservePinned ? { preserve_pinned: true } : {}),
          },
          writeFence,
        );
        sendJson(res, 200, result);
        return;
      }

      // 6b. Exclusive Writer Lease endpoints (serialize full writer search->write transactions)
      if (pathname === "/v1/writer-lease/acquire") {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Expected JSON object body" });
          return;
        }
        const body = parsed.value as WriterLeaseAcquireParams;

        const isDisconnected = (): boolean =>
          req.aborted || res.destroyed || res.closed || Boolean(res.socket?.destroyed);

        if (isDisconnected()) {
          return;
        }

        const disconnectAbort = new AbortController();
        const onDisconnect = (): void => {
          if (!res.writableEnded) {
            disconnectAbort.abort(new Error("Client disconnected while awaiting writer lease"));
          }
        };
        res.on("close", onDisconnect);
        req.on("aborted", onDisconnect);

        try {
          const outcome = await leaseManager.acquire({
            owner: body.owner,
            ttlMs: body.ttl_ms,
            waitMs: body.wait_ms,
            signal: disconnectAbort.signal,
          });
          if (disconnectAbort.signal.aborted || res.writableEnded || isDisconnected()) {
            if (outcome.acquired) {
              leaseManager.release(outcome.token);
            }
            return;
          }
          if (outcome.acquired) {
            sendJson(res, 200, outcome);
            return;
          }
          sendJson(res, 409, {
            error: "LEASE_BUSY",
            message: `Writer lease is currently held by "${outcome.holder_owner ?? "unknown"}"`,
            acquired: false,
            holder_owner: outcome.holder_owner,
            expires_at: outcome.expires_at,
          });
          return;
        } finally {
          res.off("close", onDisconnect);
          req.off("aborted", onDisconnect);
        }
      }

      const leaseRenewMatch = /^\/v1\/writer-lease\/([^/]+)\/renew$/u.exec(pathname);
      if (leaseRenewMatch) {
        if (method !== "POST") {
          res.writeHead(405, { allow: "POST" });
          res.end();
          return;
        }
        let token: string;
        try {
          token = decodeURIComponent(leaseRenewMatch[1]!).trim();
        } catch {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Malformed lease token" });
          return;
        }
        if (token.length === 0) {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "lease token is required" });
          return;
        }
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, { error: "BAD_REQUEST", message: parsed.message });
          return;
        }
        if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Expected JSON object body" });
          return;
        }
        const body = parsed.value as { ttl_ms?: number };
        const renewed = leaseManager.renew(token, body.ttl_ms);
        if (!renewed) {
          sendJson(res, 404, { error: "LEASE_NOT_FOUND", message: "Writer lease not found or expired" });
          return;
        }
        sendJson(res, 200, renewed);
        return;
      }

      const leaseReleaseMatch = /^\/v1\/writer-lease\/([^/]+)$/u.exec(pathname);
      if (leaseReleaseMatch) {
        if (method !== "DELETE") {
          res.writeHead(405, { allow: "DELETE" });
          res.end();
          return;
        }
        let token: string;
        try {
          token = decodeURIComponent(leaseReleaseMatch[1]!).trim();
        } catch {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Malformed lease token" });
          return;
        }
        if (token.length === 0) {
          sendJson(res, 400, { error: "VALIDATION_ERROR", message: "lease token is required" });
          return;
        }
        const released = leaseManager.release(token);
        sendJson(res, 200, { released });
        return;
      }

      // 7. Streamable HTTP MCP: POST /mcp (+ DELETE /mcp) for external MCP clients (Claude Code / Codex CLI)
      if (pathname === "/mcp") {
        if (!isAllowedMcpOrigin(req.headers.origin)) {
          sendJson(res, 403, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "Forbidden: invalid or non-local Origin header" },
          });
          return;
        }

        if (method !== "POST" && method !== "DELETE") {
          res.writeHead(405, { allow: "POST, DELETE" });
          res.end();
          return;
        }

        const versionCheck = isValidMcpProtocolVersionHeader(req.headers["mcp-protocol-version"]);
        if (!versionCheck.ok) {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: `Unsupported MCP-Protocol-Version: "${versionCheck.value}"`,
            },
          });
          return;
        }

        if (method === "DELETE") {
          res.writeHead(204);
          res.end();
          return;
        }

        const writeFence = validateAndRenewLeaseFromHeader(req);
        const parsed = await readJsonBody(req, store.config.maxBodyBytes);
        if (!parsed.ok) {
          sendJson(res, parsed.statusCode, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: parsed.message },
          });
          return;
        }

        const rpcRes = await mcp.handlePayload(parsed.value, writeFence);
        if (rpcRes === null) {
          res.writeHead(202);
          res.end();
          return;
        }
        sendJson(res, 200, rpcRes);
        return;
      }

      sendJson(res, 404, { error: "NOT_FOUND", message: `Unknown route: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof LiteMemError) {
        sendJson(res, err.statusCode, {
          error: err.code,
          message: err.message,
          ...(err.details ?? {}),
        });
        return;
      }
      if (err instanceof ConfigConflictError) {
        sendJson(res, 409, {
          error: err.code,
          message: err.message,
          expected_etag: err.expectedEtag,
          actual_etag: err.actualEtag,
        });
        return;
      }
      if (err instanceof ConfigValidationError) {
        sendJson(res, 400, {
          error: err.code,
          message: err.message,
          issues: err.issues,
        });
        return;
      }
      if (err instanceof ConfigParseError) {
        sendJson(res, 400, {
          error: err.code,
          message: err.message,
          ...(err.line !== undefined ? { line: err.line } : {}),
          ...(err.column !== undefined ? { column: err.column } : {}),
        });
        return;
      }
      sendJson(res, 500, {
        error: "INTERNAL_ERROR",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.on("close", () => {
    leaseManager.dispose();
  });

  return server;
}

export async function startHttpServer(
  store: MemoryStore,
  options: { host?: string; port?: number; leaseManager?: WriterLeaseManager; configPath?: string } = {},
): Promise<StartedServer> {
  const host = options.host ?? store.config.host;
  const port = options.port ?? store.config.port;
  const leaseManager = options.leaseManager ?? new WriterLeaseManager();
  const server = createHttpServer(store, { leaseManager, configPath: options.configPath });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const boundHost = address.address;
  const boundPort = address.port;

  return {
    host: boundHost,
    port: boundPort,
    url: `http://${boundHost}:${boundPort}`,
    server,
    close: () => {
      leaseManager.dispose();
      server.closeIdleConnections?.();
      return new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
