import { normalizeVector } from "../../src/embedding.ts";
import type {
  BootstrapResponse,
  CreateParams,
  CreateResponse,
  D2dCalibrationFeedbackEvent,
  D2dCalibrationState,
  D2dFeedbackResponse,
  DeleteDoctorCooldownsResponse,
  DeleteParams,
  DeleteResponse,
  DoctorCooldownRecord,
  DoctorParams,
  DoctorReport,
  EmbedRequestParams,
  EmbedResponse,
  EmbedTextsResult,
  GetMemoryResponse,
  HealthResponse,
  ListSessionRevisionsResponse,
  RecallResponse,
  RecordDoctorCooldownInput,
  RecordDoctorCooldownsResponse,
  RestoreResponse,
  SearchParams,
  SearchResponse,
  UpdateParams,
  UpdateResponse,
  UsageHitsResponse,
  WatchCandidatesParams,
  WatchCandidatesResponse,
  WriterLeaseAcquireParams,
  WriterLeaseAcquireResponse,
  WriterLeaseReleaseResponse,
  WriterLeaseRenewResponse,
} from "./types.ts";

export interface LiteMemClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface LiteMemRequestOptions {
  signal?: AbortSignal;
  leaseToken?: string;
  trackHit?: boolean;
  consolidator?: boolean;
  timeoutMs?: number;
}

function normalizeRequestOptions(
  signalOrOptions?: AbortSignal | LiteMemRequestOptions,
): LiteMemRequestOptions {
  if (!signalOrOptions) return {};
  if (typeof (signalOrOptions as AbortSignal).aborted === "boolean") {
    return { signal: signalOrOptions as AbortSignal };
  }
  return signalOrOptions as LiteMemRequestOptions;
}

export class LiteMemClientError extends Error {
  readonly code: string;
  readonly statusCode?: number;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    code: string,
    statusCode?: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LiteMemClientError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export class LiteMemClient {
  readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: LiteMemClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/u, "");
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private buildSignal(
    externalSignal?: AbortSignal,
    timeoutOverrideMs?: number,
  ): { signal: AbortSignal; cleanup: () => void } {
    const effectiveTimeoutMs =
      timeoutOverrideMs !== undefined && Number.isFinite(timeoutOverrideMs) && timeoutOverrideMs > 0
        ? timeoutOverrideMs
        : this.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`LiteMem request timed out after ${effectiveTimeoutMs}ms`));
    }, effectiveTimeoutMs);
    timer.unref?.();

    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer);
        externalSignal?.removeEventListener("abort", onExternalAbort);
      },
    };
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    options?: {
      signal?: AbortSignal;
      leaseToken?: string;
      consolidator?: boolean;
      timeoutMs?: number;
    },
  ): Promise<T> {
    const externalSignal = options?.signal;
    if (externalSignal?.aborted) {
      throw new LiteMemClientError(
        externalSignal.reason instanceof Error ? externalSignal.reason.message : "Request aborted",
        "ABORTED",
      );
    }

    const { signal, cleanup } = this.buildSignal(externalSignal, options?.timeoutMs);
    try {
      const leaseToken =
        typeof options?.leaseToken === "string" && options.leaseToken.trim().length > 0
          ? options.leaseToken.trim()
          : undefined;
      const headers: Record<string, string> = {
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(leaseToken ? { "X-LiteMem-Writer-Lease": leaseToken } : {}),
        ...(options?.consolidator === true ? { "X-LiteMem-Consolidator": "1" } : {}),
      };
      const init: RequestInit = {
        method,
        headers,
        signal,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      };

      const res = await this.fetchImpl(`${this.baseUrl}${path}`, init);
      const text = await res.text();
      const trimmed = text.trim();

      if (trimmed.length === 0) {
        if (!res.ok) {
          throw new LiteMemClientError(
            `HTTP ${res.status} on ${method} ${path}`,
            "HTTP_ERROR",
            res.status,
          );
        }
        return null as T;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new LiteMemClientError(
          `Invalid JSON from LiteMem ${method} ${path} (HTTP ${res.status})`,
          "INVALID_JSON",
          res.status,
        );
      }

      if (!res.ok) {
        const errObj =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
        const msg =
          typeof errObj?.["message"] === "string"
            ? errObj["message"]
            : `HTTP ${res.status} on ${method} ${path}`;
        const code = typeof errObj?.["error"] === "string" ? errObj["error"] : "HTTP_ERROR";
        let details: Record<string, unknown> | undefined;
        if (errObj) {
          const rest: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(errObj)) {
            if (k !== "error" && k !== "message") {
              rest[k] = v;
            }
          }
          if (Object.keys(rest).length > 0) {
            details = rest;
          }
        }
        throw new LiteMemClientError(msg, code, res.status, details);
      }

      return parsed as T;
    } catch (err) {
      if (err instanceof LiteMemClientError) throw err;
      if (externalSignal?.aborted) {
        throw new LiteMemClientError(
          err instanceof Error ? err.message : "Request aborted",
          "ABORTED",
        );
      }
      throw new LiteMemClientError(
        err instanceof Error ? err.message : String(err),
        "NETWORK_ERROR",
      );
    } finally {
      cleanup();
    }
  }

  async health(signal?: AbortSignal): Promise<HealthResponse> {
    return this.requestJson<HealthResponse>("GET", "/v1/health", undefined, { signal });
  }

  async listSessionRevisions(
    params: { source_session: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<ListSessionRevisionsResponse> {
    const sourceSession =
      typeof params.source_session === "string" ? params.source_session.trim() : "";
    if (sourceSession.length === 0) {
      throw new LiteMemClientError("source_session is required", "VALIDATION_ERROR", 400);
    }
    const qs = new URLSearchParams({ source_session: sourceSession });
    if (typeof params.limit === "number" && Number.isFinite(params.limit) && params.limit >= 1) {
      qs.set("limit", String(Math.floor(params.limit)));
    }
    return this.requestJson<ListSessionRevisionsResponse>(
      "GET",
      `/v1/revisions?${qs.toString()}`,
      undefined,
      { signal },
    );
  }

  async bootstrap(
    params: { scope?: string; max_tokens?: number; title_map_limit?: number },
    signal?: AbortSignal,
  ): Promise<BootstrapResponse> {
    return this.requestJson<BootstrapResponse>("POST", "/v1/bootstrap", params, { signal });
  }

  async recall(
    params: { query: string; scope?: string; exclude_ids?: string[]; limit?: number },
    signal?: AbortSignal,
  ): Promise<RecallResponse> {
    return this.requestJson<RecallResponse>("POST", "/v1/recall", params, { signal });
  }

  async countUnsurfacedCandidates(
    params: WatchCandidatesParams = {},
    signal?: AbortSignal,
  ): Promise<WatchCandidatesResponse> {
    return this.requestJson<WatchCandidatesResponse>(
      "POST",
      "/v1/watch-candidates",
      params,
      { signal },
    );
  }

  async search(
    params: SearchParams,
    signalOrOptions?: AbortSignal | LiteMemRequestOptions,
  ): Promise<SearchResponse> {
    const opts = normalizeRequestOptions(signalOrOptions);
    return this.requestJson<SearchResponse>("POST", "/v1/search", params, opts);
  }

  async embed(
    params: EmbedRequestParams,
    signalOrOptions?: AbortSignal | LiteMemRequestOptions,
  ): Promise<EmbedResponse> {
    const opts = normalizeRequestOptions(signalOrOptions);
    const body = {
      texts: Array.isArray(params.texts) ? [...params.texts] : params.texts,
      ...(params.mode !== undefined ? { mode: params.mode } : {}),
    };
    const raw = await this.requestJson<EmbedTextsResult>("POST", "/v1/embed", body, opts);
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.model !== "string" ||
      raw.model.trim().length === 0 ||
      typeof raw.dims !== "number" ||
      !Number.isInteger(raw.dims) ||
      raw.dims <= 0 ||
      !Array.isArray(raw.vectors)
    ) {
      throw new LiteMemClientError(
        "Invalid embedding response from LiteMem POST /v1/embed",
        "INVALID_RESPONSE",
      );
    }

    const expectedCount = Array.isArray(params.texts) ? params.texts.length : 0;
    if (raw.vectors.length !== expectedCount) {
      throw new LiteMemClientError(
        `Embedding response vector count mismatch: expected ${expectedCount}, got ${raw.vectors.length}`,
        "INVALID_RESPONSE",
      );
    }

    const vectors: Float32Array[] = [];
    for (let i = 0; i < raw.vectors.length; i++) {
      const vec = raw.vectors[i];
      if (!Array.isArray(vec) || vec.length !== raw.dims) {
        throw new LiteMemClientError(
          `Invalid embedding vector length at index ${i}: expected ${raw.dims}, got ${Array.isArray(vec) ? vec.length : -1}`,
          "INVALID_RESPONSE",
        );
      }
      for (let j = 0; j < vec.length; j++) {
        const v = vec[j];
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw new LiteMemClientError(
            `Embedding vector contains non-finite value at index ${i}[${j}]`,
            "INVALID_RESPONSE",
          );
        }
      }
      vectors.push(normalizeVector(vec));
    }

    return {
      model: raw.model,
      dims: raw.dims,
      vectors,
    };
  }

  async getMemory(
    id: string,
    signalOrOptions?: AbortSignal | LiteMemRequestOptions,
  ): Promise<GetMemoryResponse> {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (trimmed.length === 0) {
      throw new LiteMemClientError("id is required", "VALIDATION_ERROR", 400);
    }
    const opts = normalizeRequestOptions(signalOrOptions);
    const suffix = opts.trackHit === true ? "?track_hit=1" : "";
    return this.requestJson<GetMemoryResponse>(
      "GET",
      `/v1/memories/${encodeURIComponent(trimmed)}${suffix}`,
      undefined,
      opts,
    );
  }

  async reportUsageHits(
    ids: readonly string[],
    options?: AbortSignal | { signal?: AbortSignal; timestamp?: number },
  ): Promise<UsageHitsResponse> {
    if (!Array.isArray(ids) || ids.length === 0) {
      return { recorded: 0 };
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const raw of ids) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        unique.push(trimmed);
      }
    }
    if (unique.length === 0) {
      return { recorded: 0 };
    }
    const isSignal = options && typeof (options as AbortSignal).aborted === "boolean";
    const signal = isSignal ? (options as AbortSignal) : (options as { signal?: AbortSignal } | undefined)?.signal;
    const timestamp = !isSignal
      ? (options as { timestamp?: number } | undefined)?.timestamp
      : undefined;

    let totalRecorded = 0;
    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const res = await this.requestJson<UsageHitsResponse>(
        "POST",
        "/v1/usage-hits",
        {
          ids: chunk,
          ...(typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0
            ? { timestamp }
            : {}),
        },
        { signal },
      );
      totalRecorded += Number(res?.recorded ?? 0);
    }
    return { recorded: totalRecorded };
  }

  async reportD2dFeedback(
    events: readonly D2dCalibrationFeedbackEvent[],
    signalOrOptions?: AbortSignal | LiteMemRequestOptions,
  ): Promise<D2dFeedbackResponse> {
    if (!Array.isArray(events) || events.length === 0) {
      return { recorded: 0, calibrated: false, state: null };
    }
    const sanitized: D2dCalibrationFeedbackEvent[] = [];
    for (const ev of events) {
      if (!ev || typeof ev !== "object") continue;
      if (
        ev.task !== "conflict_guard" &&
        ev.task !== "near_duplicate" &&
        ev.task !== "skill_promote" &&
        ev.task !== "skill_absorb"
      ) {
        continue;
      }
      if (typeof ev.cosine !== "number" || !Number.isFinite(ev.cosine) || ev.cosine < -1 || ev.cosine > 1) {
        continue;
      }
      if (ev.label !== 0 && ev.label !== 1) continue;
      const clean: D2dCalibrationFeedbackEvent = {
        task: ev.task,
        cosine: ev.cosine,
        label: ev.label,
        ...(typeof ev.weight === "number" && Number.isFinite(ev.weight) && ev.weight > 0 && ev.weight <= 10
          ? { weight: ev.weight }
          : {}),
        ...(ev.source === "write_extractor" || ev.source === "consolidator" || ev.source === "manual"
          ? { source: ev.source }
          : {}),
        ...(typeof ev.pair_key === "string" && ev.pair_key.trim().length > 0
          ? { pair_key: ev.pair_key.trim().slice(0, 256) }
          : {}),
      };
      sanitized.push(clean);
    }
    if (sanitized.length === 0) {
      return { recorded: 0, calibrated: false, state: null };
    }

    const opts = normalizeRequestOptions(signalOrOptions);
    let totalRecorded = 0;
    let calibrated = false;
    let state: D2dCalibrationState | null = null;
    for (let i = 0; i < sanitized.length; i += 100) {
      const chunk = sanitized.slice(i, i + 100);
      const res = await this.requestJson<D2dFeedbackResponse>(
        "POST",
        "/v1/calibration/d2d-feedback",
        { events: chunk },
        opts,
      );
      totalRecorded += Number(res?.recorded ?? 0);
      if (typeof res?.calibrated === "boolean") {
        calibrated = res.calibrated;
      }
      if (res && "state" in res) {
        state = res.state ?? null;
      }
    }
    return { recorded: totalRecorded, calibrated, state };
  }

  async getDoctor(
    params: DoctorParams = {},
    signal?: AbortSignal,
  ): Promise<DoctorReport> {
    const qs = new URLSearchParams();
    if (
      typeof params.stale_fact_days === "number" &&
      Number.isFinite(params.stale_fact_days) &&
      params.stale_fact_days > 0
    ) {
      qs.set("stale_fact_days", String(params.stale_fact_days));
    }
    const query = qs.toString();
    return this.requestJson<DoctorReport>(
      "GET",
      query.length > 0 ? `/v1/doctor?${query}` : "/v1/doctor",
      undefined,
      { signal },
    );
  }

  async recordDoctorCooldowns(
    items: readonly RecordDoctorCooldownInput[],
    signalOrOptions?: AbortSignal | LiteMemRequestOptions,
  ): Promise<RecordDoctorCooldownsResponse> {
    if (!Array.isArray(items) || items.length === 0) {
      return { recorded: 0, items: [] };
    }
    const opts = normalizeRequestOptions(signalOrOptions);
    let totalRecorded = 0;
    const allItems: DoctorCooldownRecord[] = [];
    for (let i = 0; i < items.length; i += 50) {
      const chunk = items.slice(i, i + 50);
      const res = await this.requestJson<RecordDoctorCooldownsResponse>(
        "POST",
        "/v1/doctor/cooldowns",
        { items: chunk },
        opts,
      );
      totalRecorded += Number(res?.recorded ?? 0);
      if (Array.isArray(res?.items)) {
        allItems.push(...res.items);
      }
    }
    return { recorded: totalRecorded, items: allItems };
  }

  async deleteDoctorCooldowns(
    fingerprints: readonly string[],
    signalOrOptions?: AbortSignal | LiteMemRequestOptions,
  ): Promise<DeleteDoctorCooldownsResponse> {
    if (!Array.isArray(fingerprints) || fingerprints.length === 0) {
      return { deleted: 0 };
    }
    const opts = normalizeRequestOptions(signalOrOptions);
    let totalDeleted = 0;
    for (let i = 0; i < fingerprints.length; i += 50) {
      const chunk = fingerprints.slice(i, i + 50);
      const res = await this.requestJson<DeleteDoctorCooldownsResponse>(
        "DELETE",
        "/v1/doctor/cooldowns",
        { fingerprints: chunk },
        opts,
      );
      totalDeleted += Number(res?.deleted ?? 0);
    }
    return { deleted: totalDeleted };
  }

  async restoreMemory(
    id: string,
    reason?: string,
    signalOrOptions?: AbortSignal | LiteMemRequestOptions,
  ): Promise<RestoreResponse> {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (trimmed.length === 0) {
      throw new LiteMemClientError("id is required", "VALIDATION_ERROR", 400);
    }
    const opts = normalizeRequestOptions(signalOrOptions);
    const body =
      typeof reason === "string" && reason.trim().length > 0 ? { reason: reason.trim() } : {};
    return this.requestJson<RestoreResponse>(
      "POST",
      `/v1/memories/${encodeURIComponent(trimmed)}/restore`,
      body,
      opts,
    );
  }

  async create(
    params: CreateParams,
    signalOrOptions?: AbortSignal | LiteMemRequestOptions,
  ): Promise<CreateResponse> {
    const opts = normalizeRequestOptions(signalOrOptions);
    return this.requestJson<CreateResponse>("POST", "/v1/memories", params, opts);
  }

  async update(
    params: UpdateParams,
    signalOrOptions?: AbortSignal | LiteMemRequestOptions,
  ): Promise<UpdateResponse> {
    const id = typeof params.id === "string" ? params.id.trim() : "";
    if (id.length === 0) {
      throw new LiteMemClientError("id is required", "VALIDATION_ERROR", 400);
    }
    const opts = normalizeRequestOptions(signalOrOptions);
    return this.requestJson<UpdateResponse>(
      "PATCH",
      `/v1/memories/${encodeURIComponent(id)}`,
      params,
      opts,
    );
  }

  async delete(
    params: DeleteParams,
    signalOrOptions?: AbortSignal | LiteMemRequestOptions,
  ): Promise<DeleteResponse> {
    const id = typeof params.id === "string" ? params.id.trim() : "";
    if (id.length === 0) {
      throw new LiteMemClientError("id is required", "VALIDATION_ERROR", 400);
    }
    const opts = normalizeRequestOptions(signalOrOptions);
    return this.requestJson<DeleteResponse>(
      "DELETE",
      `/v1/memories/${encodeURIComponent(id)}`,
      params,
      opts,
    );
  }

  async acquireWriterLease(
    params: WriterLeaseAcquireParams = {},
    signal?: AbortSignal,
  ): Promise<WriterLeaseAcquireResponse> {
    const waitMs =
      typeof params.wait_ms === "number" && Number.isFinite(params.wait_ms)
        ? Math.max(0, params.wait_ms)
        : 30_000;
    return this.requestJson<WriterLeaseAcquireResponse>(
      "POST",
      "/v1/writer-lease/acquire",
      params,
      {
        signal,
        timeoutMs: Math.max(this.timeoutMs, waitMs + 5_000),
      },
    );
  }

  async renewWriterLease(
    token: string,
    ttlMs?: number,
    signal?: AbortSignal,
  ): Promise<WriterLeaseRenewResponse> {
    const trimmed = typeof token === "string" ? token.trim() : "";
    if (trimmed.length === 0) {
      throw new LiteMemClientError("lease token is required", "VALIDATION_ERROR", 400);
    }
    return this.requestJson<WriterLeaseRenewResponse>(
      "POST",
      `/v1/writer-lease/${encodeURIComponent(trimmed)}/renew`,
      ttlMs !== undefined ? { ttl_ms: ttlMs } : {},
      { signal },
    );
  }

  async releaseWriterLease(
    token: string,
    signal?: AbortSignal,
  ): Promise<WriterLeaseReleaseResponse> {
    const trimmed = typeof token === "string" ? token.trim() : "";
    if (trimmed.length === 0) {
      throw new LiteMemClientError("lease token is required", "VALIDATION_ERROR", 400);
    }
    return this.requestJson<WriterLeaseReleaseResponse>(
      "DELETE",
      `/v1/writer-lease/${encodeURIComponent(trimmed)}`,
      undefined,
      { signal },
    );
  }
}
