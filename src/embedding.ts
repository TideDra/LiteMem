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

export const MAX_SKILL_SECTIONS = 20;
export const MAX_SECTION_HEADING_CHARS = 120;
export const MAX_TOTAL_SECTIONS_CHARS = 600;
export const SKILL_EMBEDDING_LEAD_CHARS = 600;

function truncateSectionHeading(
  heading: string,
  maxChars: number = MAX_SECTION_HEADING_CHARS,
): string {
  if (heading.length <= maxChars) return heading;
  if (maxChars <= 3) return heading.slice(0, Math.max(0, maxChars));
  const budget = maxChars - 3;
  const slice = heading.slice(0, budget);
  const minCut = Math.floor(budget * 0.75);
  const spaceCut = slice.lastIndexOf(" ");
  const end = spaceCut >= minCut ? spaceCut : budget;
  return `${heading.slice(0, end).trimEnd()}...`;
}

/**
 * Extract `#`, `##`, and `###` ATX markdown headings outside fenced code blocks,
 * trimmed, per-heading bounded (`<= 120` chars), deduplicated in first-seen order,
 * capped at `maxSections` (default 20), and bounded by aggregate character budget (`<= 600` chars).
 */
export function extractMarkdownSections(
  content: string,
  maxSections: number = MAX_SKILL_SECTIONS,
  maxHeadingChars: number = MAX_SECTION_HEADING_CHARS,
  maxTotalChars: number = MAX_TOTAL_SECTIONS_CHARS,
): string[] {
  if (!content || maxSections <= 0 || maxHeadingChars <= 0 || maxTotalChars <= 0) return [];
  const lines = content.split(/\r?\n/);
  const sections: string[] = [];
  const seen = new Set<string>();
  const effectiveHeadingCap = Math.min(maxHeadingChars, maxTotalChars);
  let totalChars = 0;

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const leadingStripped = line.replace(/^[ ]{0,3}/, "");

    if (inFence) {
      if (leadingStripped.length >= fenceLen && leadingStripped[0] === fenceChar) {
        let run = 0;
        while (run < leadingStripped.length && leadingStripped[run] === fenceChar) {
          run++;
        }
        if (run >= fenceLen && leadingStripped.slice(run).trim().length === 0) {
          inFence = false;
          fenceChar = "";
          fenceLen = 0;
        }
      }
      continue;
    }

    const backtickFence = /^(`{3,})[^`]*$/.exec(leadingStripped);
    if (backtickFence) {
      inFence = true;
      fenceChar = "`";
      fenceLen = backtickFence[1]!.length;
      continue;
    }

    const tildeFence = /^(~{3,})/.exec(leadingStripped);
    if (tildeFence) {
      inFence = true;
      fenceChar = "~";
      fenceLen = tildeFence[1]!.length;
      continue;
    }

    const headingMatch = /^#{1,3}[ \t]+(.+?)\s*$/.exec(leadingStripped);
    if (!headingMatch) continue;

    const rawCleaned = headingMatch[1]!.replace(/[ \t]+#+\s*$/, "").trim();
    if (rawCleaned.length === 0) continue;

    const bounded = truncateSectionHeading(rawCleaned, effectiveHeadingCap);
    if (bounded.length === 0 || seen.has(bounded)) continue;

    if (totalChars + bounded.length > maxTotalChars) {
      break;
    }

    seen.add(bounded);
    sections.push(bounded);
    totalChars += bounded.length;
    if (sections.length >= maxSections) {
      break;
    }
  }

  return sections;
}

function buildSkillLeadExcerpt(
  content: string,
  maxChars: number = SKILL_EMBEDDING_LEAD_CHARS,
): string {
  const trimmed = content.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const rawSlice = trimmed.slice(0, maxChars);
  const minCut = Math.floor(maxChars * 0.75);
  const cut = Math.max(rawSlice.lastIndexOf("\n"), rawSlice.lastIndexOf(" "));
  const end = cut >= minCut ? cut : maxChars;
  return trimmed.slice(0, end).trimEnd();
}

/**
 * Context-prefixed embedding input per DESIGN.md §2.3:
 * - preference/experience/fact: [${kind}] [${scope}] ${title}\nWhen: ${applies_when}\n${content}
 * - skill: heading-focused representation (title + applies_when + keywords + section headings + compact lead excerpt)
 *   so multi-KB SOPs do not dilute semantic vectors while FTS5 indexes the full body.
 */
export function formatEmbeddingInput(input: {
  kind: MemoryKind;
  scope: string;
  title: string;
  applies_when: string;
  content: string;
  keywords?: string;
}): string {
  if (input.kind === "skill") {
    const sections = extractMarkdownSections(input.content);
    const lead = buildSkillLeadExcerpt(input.content, SKILL_EMBEDDING_LEAD_CHARS);
    const parts: string[] = [
      `[skill] [${input.scope}] ${input.title}`,
      `When: ${input.applies_when}`,
    ];
    const keywords = (input.keywords ?? "").trim();
    if (keywords.length > 0) {
      parts.push(`Keywords: ${keywords}`);
    }
    if (sections.length > 0) {
      parts.push(`Sections: ${sections.join(" | ")}`);
    }
    if (lead.length > 0) {
      parts.push(lead);
    }
    return parts.join("\n");
  }
  return `[${input.kind}] [${input.scope}] ${input.title}\nWhen: ${input.applies_when}\n${input.content}`;
}

/**
 * Optional asymmetric query instruction wrapper for instruction-aware embedding models
 * (e.g., Qwen3-Embedding). When `queryInstruction` is empty or whitespace-only, returns
 * `query` verbatim so symmetric models (e.g., OpenAI text-embedding-3-*) have zero behavior change.
 * Applied ONLY to retrieval queries (`search`/`recall`), NEVER to stored document vectors
 * or Conflict Guard doc-to-doc similarity.
 */
export function formatQueryForEmbedding(query: string, queryInstruction?: string): string {
  const inst = (queryInstruction ?? "").trim();
  if (inst.length === 0) {
    return query;
  }
  return `Instruct: ${inst}\nQuery: ${query}`;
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
