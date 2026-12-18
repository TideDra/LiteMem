// CJK Unified Ideographs, Extension A, Compatibility Ideographs, Hiragana, Katakana, Hangul
const CJK_RUN_RE = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]+/;
const IDENT_RUN_RE = /[A-Za-z0-9\u00C0-\u024F]+(?:[_\-./:][A-Za-z0-9\u00C0-\u024F]+)*/;
const SEGMENT_RE = new RegExp(`${CJK_RUN_RE.source}|${IDENT_RUN_RE.source}`, "g");

/**
 * Split a camelCase / PascalCase / ACRONYMWord token into subwords.
 * Example: "HTTPSConnectionPool" -> ["https", "connection", "pool"]
 * Example: "myVar2Name" -> ["my", "var2", "name"]
 */
function splitCamelCase(word: string): string[] {
  const spaced = word
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return spaced
    .split(" ")
    .map((part) => part.toLowerCase())
    .filter((part) => part.length > 0);
}

function expandIdentifier(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (tok: string): void => {
    const clean = tok.toLowerCase();
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };

  // Preserve full joined form so exact identifier matches (snake_case, kebab-case, camelCase)
  // stay intact as a single FTS5 token (since FTS5 unicode61 splits on '_' and '-').
  const joined = raw.replace(/[_\-./:]+/g, "").toLowerCase();
  if (joined.length > 0) {
    push(joined);
  }

  // Split on snake_case / kebab-case / dot / slash / colon boundaries
  const sepParts = raw.split(/[_\-./:]+/).filter((p) => p.length > 0);
  for (const part of sepParts) {
    push(part);
    const camelParts = splitCamelCase(part);
    if (camelParts.length > 1) {
      for (const cp of camelParts) {
        push(cp);
      }
    }
  }

  return out;
}

function expandCjkRun(run: string): string[] {
  if (run.length === 1) {
    return [run];
  }
  const grams: string[] = [];
  for (let i = 0; i < run.length - 1; i++) {
    grams.push(run.slice(i, i + 2));
  }
  return grams;
}

/**
 * Unified application-level FTS5 tokenizer per DESIGN.md §2.2:
 * - Preserves full original word / identifier
 * - Splits camelCase / snake_case / kebab-case subwords
 * - Emits contiguous CJK 2-grams (keeping single-char CJK runs intact)
 */
export function tokenizeForFts(text: string): string {
  if (!text) return "";
  const tokens: string[] = [];
  const matches = text.matchAll(SEGMENT_RE);
  for (const m of matches) {
    const seg = m[0];
    if (CJK_RUN_RE.test(seg)) {
      for (const gram of expandCjkRun(seg)) {
        tokens.push(gram);
      }
    } else {
      for (const tok of expandIdentifier(seg)) {
        tokens.push(tok);
      }
    }
  }
  return tokens.join(" ");
}

/**
 * Extract unique normalized token set from text (used for lexical similarity and coverage).
 */
export function extractTokenSet(text: string): Set<string> {
  const tokenized = tokenizeForFts(text);
  if (!tokenized) return new Set();
  return new Set(tokenized.split(" ").filter((t) => t.length > 0));
}

/**
 * Extract distinct normalized raw query segments (before compound identifier subword expansion)
 * paired with their expanded FTS token sets. Enables detecting single-term lexical overlap
 * (e.g. a single hyphenated repo/framework name like `react-datepicker` or `jest` matching
 * inside a multi-term query).
 */
export function extractQuerySegments(text: string): Array<{ raw: string; tokens: Set<string> }> {
  if (!text) return [];
  const seen = new Set<string>();
  const segments: Array<{ raw: string; tokens: Set<string> }> = [];
  for (const m of text.matchAll(SEGMENT_RE)) {
    const seg = m[0];
    const norm = seg.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    const tokens = CJK_RUN_RE.test(seg)
      ? new Set(expandCjkRun(seg))
      : new Set(expandIdentifier(seg));
    if (tokens.size > 0) {
      segments.push({ raw: norm, tokens });
    }
  }
  return segments;
}

/**
 * Build a safe FTS5 MATCH query string from arbitrary user input.
 * Every token is double-quoted to prevent FTS5 syntax errors on operators or punctuation.
 */
export function buildFtsQuery(query: string, maxTokens: number = 64): string {
  const tokenized = tokenizeForFts(query);
  if (!tokenized) return "";
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const tok of tokenized.split(" ")) {
    if (!tok || seen.has(tok)) continue;
    seen.add(tok);
    const safe = tok.replace(/"/g, "");
    if (safe.length > 0) {
      terms.push(`"${safe}"`);
      if (terms.length >= maxTokens) break;
    }
  }
  return terms.join(" OR ");
}

/**
 * Compute Jaccard similarity and overlap coefficient between two token sets.
 */
export function computeLexicalSimilarity(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): { jaccard: number; overlap: number; shared: number } {
  if (a.size === 0 || b.size === 0) {
    return { jaccard: 0, overlap: 0, shared: 0 };
  }
  let shared = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const tok of smaller) {
    if (larger.has(tok)) shared++;
  }
  const union = a.size + b.size - shared;
  return {
    jaccard: union > 0 ? shared / union : 0,
    overlap: shared / Math.min(a.size, b.size),
    shared,
  };
}
