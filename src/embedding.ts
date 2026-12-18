import type { EmbeddingConfig, MemoryKind } from "./types.ts";

export interface EmbedOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface EmbeddingProvider {
  readonly enabled: boolean;
  readonly model: string;
  embed(texts: string[], options?: EmbedOptions): Promise<Float32Array[]>;
}

export class EmbeddingError extends Error {
  readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "EmbeddingError";
    this.cause = cause;
  }
}

/**
 * Context-prefixed embedding input per DESIGN.md §2.3:
 * [${kind}] [${scope}] ${title}\nWhen: ${applies_when}\n${content}
 */
export function formatEmbeddingInput(input: {
  kind: MemoryKind;
  scope: string;
  title: string;
  applies_when: string;
  content: string;
}): string {
  return `[${input.kind}] [${input.scope}] ${input.title}\nWhen: ${input.applies_when}\n${input.content}`;
}

/**
 * L2-normalize a numeric vector into a Float32Array.
 */
export function normalizeVector(values: ArrayLike<number>): Float32Array {
  const dim = values.length;
  const out = new Float32Array(dim);
  let sumSq = 0;
  for (let i = 0; i < dim; i++) {
    const v = values[i] ?? 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0 && Number.isFinite(norm)) {
    const inv = 1 / norm;
    for (let i = 0; i < dim; i++) {
      out[i] = (values[i] ?? 0) * inv;
    }
  }
  return out;
}

export function float32ToBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function blobToFloat32(blob: Uint8Array, expectedDim: number): Float32Array {
  const byteLen = expectedDim * Float32Array.BYTES_PER_ELEMENT;
  if (blob.byteLength < byteLen) {
    throw new Error(`Invalid vector blob size: expected >= ${byteLen} bytes, got ${blob.byteLength}`);
  }
  // Copy into a freshly aligned ArrayBuffer so Float32Array view never fails on unaligned byteOffset.
  const copy = new ArrayBuffer(byteLen);
  new Uint8Array(copy).set(blob.subarray(0, byteLen));
  return new Float32Array(copy);
}

interface OpenAIEmbeddingResponse {
  data?: Array<{
    index?: number;
    embedding?: number[];
  }>;
  error?: {
    message?: string;
  };
}

/**
 * Standard OpenAI /v1/embeddings client using native fetch.
 * Always sends `input: string[]` (never a bare string) for copilot-api compatibility.
 */
export class OpenAIEmbeddingClient implements EmbeddingProvider {
  readonly enabled: boolean;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly batchSize: number;

  constructor(config: EmbeddingConfig) {
    this.enabled = config.enabled;
    this.model = config.model;
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs;
    this.batchSize = Math.max(1, config.batchSize);
  }

  async embed(texts: string[], options?: EmbedOptions): Promise<Float32Array[]> {
    if (!this.enabled) {
      throw new EmbeddingError("Embedding is disabled");
    }
    if (texts.length === 0) {
      return [];
    }

    const results: Float32Array[] = [];
    for (let start = 0; start < texts.length; start += this.batchSize) {
      if (options?.signal?.aborted) {
        throw new EmbeddingError("Embedding request aborted", options.signal.reason);
      }
      const chunk = texts.slice(start, start + this.batchSize);
      const chunkVecs = await this.embedChunk(chunk, options);
      for (const v of chunkVecs) {
        results.push(v);
      }
    }
    return results;
  }

  private async embedChunk(texts: string[], options?: EmbedOptions): Promise<Float32Array[]> {
    const url = `${this.baseUrl}/embeddings`;
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }

    const effectiveTimeoutMs =
      options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.min(options.timeoutMs, this.timeoutMs)
        : this.timeoutMs;

    const controller = new AbortController();
    const externalSignal = options?.signal;
    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason ?? new EmbeddingError("Embedding request aborted"));
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      controller.abort(
        new EmbeddingError(`Embedding request timed out after ${effectiveTimeoutMs}ms`),
      );
    }, effectiveTimeoutMs);

    try {
      let response: Response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers,
          // Always send `input` as string[] for compatibility with copilot-api and similar proxies
          body: JSON.stringify({
            model: this.model,
            input: texts,
          }),
          signal: controller.signal,
        });
      } catch (err) {
        throw new EmbeddingError(`Embedding request failed: ${String(err)}`, err);
      }

      let payload: OpenAIEmbeddingResponse;
      try {
        payload = (await response.json()) as OpenAIEmbeddingResponse;
      } catch (err) {
        throw new EmbeddingError(
          `Embedding endpoint returned non-JSON response (HTTP ${response.status})`,
          err,
        );
      }

      if (!response.ok) {
        const msg = payload.error?.message ?? `HTTP ${response.status}`;
        throw new EmbeddingError(`Embedding endpoint error: ${msg}`);
      }

      if (!Array.isArray(payload.data) || payload.data.length !== texts.length) {
        throw new EmbeddingError(
          `Embedding response length mismatch: expected ${texts.length}, got ${payload.data?.length ?? 0}`,
        );
      }

      const ordered = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const vectors: Float32Array[] = [];
      for (const item of ordered) {
        if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
          throw new EmbeddingError("Embedding item missing numeric vector");
        }
        vectors.push(normalizeVector(item.embedding));
      }
      return vectors;
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  }
}
