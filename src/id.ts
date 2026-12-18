import { createHash, randomBytes } from "node:crypto";

// Crockford Base32 alphabet (sortable, URL-safe, case-insensitive unambiguous)
const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Generate a 12-char ULID-style sortable short ID:
 * - 6 chars timestamp (seconds since custom epoch 2025-01-01T00:00:00Z, ~34 years range)
 * - 6 chars cryptographic randomness (30 bits -> >1B combinations per second)
 */
const EPOCH_SEC = Math.floor(Date.UTC(2025, 0, 1) / 1000);

export function generateMemoryId(nowMs: number = Date.now()): string {
  const sec = Math.max(0, Math.floor(nowMs / 1000) - EPOCH_SEC);
  let timePart = "";
  let v = sec;
  for (let i = 0; i < 6; i++) {
    timePart = BASE32[v % 32] + timePart;
    v = Math.floor(v / 32);
  }

  const rand = randomBytes(6);
  let randPart = "";
  for (let i = 0; i < 6; i++) {
    randPart += BASE32[rand[i]! & 31];
  }
  return `${timePart}${randPart}`.toLowerCase();
}

/**
 * Exact content hash formula per DESIGN.md §2.1:
 * sha256(title + '\n' + applies_when + '\n' + content)
 */
export function computeContentHash(title: string, appliesWhen: string, content: string): string {
  return createHash("sha256")
    .update(`${title}\n${appliesWhen}\n${content}`, "utf8")
    .digest("hex");
}

const CJK_CHAR_RE = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/g;

/**
 * Mixed CJK + ASCII token estimator (zero external dependencies).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = Math.max(0, text.length - cjkCount);
  return Math.max(1, Math.ceil(cjkCount * 0.75 + nonCjkCount / 4));
}
