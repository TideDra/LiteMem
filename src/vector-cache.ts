import type { MemoryKind } from "./types.ts";

export interface VectorEntry {
  memoryId: string;
  scope: string;
  kind: MemoryKind;
  model: string;
  dim: number;
  vector: Float32Array;
}

export interface VectorSearchOptions {
  topK: number;
  model?: string;
  allowedScopes?: ReadonlySet<string> | null;
  crossScopeKinds?: ReadonlySet<MemoryKind> | null;
  kinds?: ReadonlySet<MemoryKind> | null;
  excludeIds?: ReadonlySet<string> | null;
  minScore?: number;
}

export interface VectorHit {
  memoryId: string;
  score: number;
}

export function dotProduct(
  a: Float32Array,
  b: Float32Array,
  len: number = Math.min(a.length, b.length),
): number {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let i = 0;
  const lim = len - 3;
  for (; i < lim; i += 4) {
    s0 += a[i]! * b[i]!;
    s1 += a[i + 1]! * b[i + 1]!;
    s2 += a[i + 2]! * b[i + 2]!;
    s3 += a[i + 3]! * b[i + 3]!;
  }
  let sum = s0 + s1 + (s2 + s3);
  for (; i < len; i++) {
    sum += a[i]! * b[i]!;
  }
  return sum;
}

/**
 * In-memory cache of pre-L2-normalized Float32Array embeddings for all active memories.
 * Exact cosine similarity reduces to a tight unrolled dot-product scan.
 */
export class VectorCache {
  private readonly entries = new Map<string, VectorEntry>();

  get size(): number {
    return this.entries.size;
  }

  loadAll(items: Iterable<VectorEntry>): void {
    this.entries.clear();
    for (const item of items) {
      this.entries.set(item.memoryId, item);
    }
  }

  set(entry: VectorEntry): void {
    this.entries.set(entry.memoryId, entry);
  }

  delete(memoryId: string): boolean {
    return this.entries.delete(memoryId);
  }

  get(memoryId: string): VectorEntry | undefined {
    return this.entries.get(memoryId);
  }

  clear(): void {
    this.entries.clear();
  }

  hasMatchingModel(model: string, dim?: number): boolean {
    for (const entry of this.entries.values()) {
      if (entry.model === model && (dim === undefined || entry.dim === dim)) {
        return true;
      }
    }
    return false;
  }

  search(queryVec: Float32Array, options: VectorSearchOptions): VectorHit[] {
    const qLen = queryVec.length;
    if (qLen === 0 || options.topK <= 0 || this.entries.size === 0) {
      return [];
    }

    const { topK, model, allowedScopes, crossScopeKinds, kinds, excludeIds } = options;
    let threshold = options.minScore ?? -Infinity;

    // Keep only topK items sorted descending without allocating all N hits
    const top: VectorHit[] = [];

    for (const entry of this.entries.values()) {
      if (entry.dim !== qLen) continue;
      if (model && entry.model !== model) continue;
      if (excludeIds && excludeIds.has(entry.memoryId)) continue;
      if (allowedScopes && !allowedScopes.has(entry.scope)) {
        if (!crossScopeKinds || !crossScopeKinds.has(entry.kind)) continue;
      }
      if (kinds && !kinds.has(entry.kind)) continue;

      const score = dotProduct(queryVec, entry.vector, qLen);
      if (score < threshold) continue;
      if (top.length >= topK && score <= top[top.length - 1]!.score) continue;

      // Binary insertion into descending `top` array (size <= topK, typically <= 30)
      let lo = 0;
      let hi = top.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (top[mid]!.score >= score) lo = mid + 1;
        else hi = mid;
      }
      top.splice(lo, 0, { memoryId: entry.memoryId, score });
      if (top.length > topK) {
        top.pop();
        const lowest = top[top.length - 1]!.score;
        if (lowest > threshold) threshold = lowest;
      }
    }

    return top;
  }
}
