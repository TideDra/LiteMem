import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildFtsQuery,
  computeLexicalSimilarity,
  extractTokenSet,
  tokenizeForFts,
} from "../src/tokenizer.ts";

describe("tokenizer", () => {
  it("produces sliding 2-grams for CJK runs and preserves single CJK chars", () => {
    assert.equal(tokenizeForFts("个人记忆服务"), "个人 人记 记忆 忆服 服务");
    assert.equal(tokenizeForFts("中"), "中");
    assert.equal(tokenizeForFts("中文"), "中文");
  });

  it("splits camelCase, PascalCase, acronyms, snake_case, and kebab-case while preserving full identifiers", () => {
    const camel = extractTokenSet("myVarName");
    assert.ok(camel.has("myvarname"));
    assert.ok(camel.has("my"));
    assert.ok(camel.has("var"));
    assert.ok(camel.has("name"));

    const acronym = extractTokenSet("HTTPSConnectionPool");
    assert.ok(acronym.has("httpsconnectionpool"));
    assert.ok(acronym.has("https"));
    assert.ok(acronym.has("connection"));
    assert.ok(acronym.has("pool"));

    const snake = extractTokenSet("my_var_name");
    const kebab = extractTokenSet("my-var-name");
    // Cross-case parity across camelCase, snake_case, kebab-case
    assert.deepEqual(snake, camel);
    assert.deepEqual(kebab, camel);
  });

  it("handles mixed CJK and technical identifiers", () => {
    const tokens = extractTokenSet("在 LiteMem 中使用 node_sqlite 和 Qwen4-35B-A3B");
    assert.ok(tokens.has("在"));
    assert.ok(tokens.has("litemem"));
    assert.ok(tokens.has("lite"));
    assert.ok(tokens.has("mem"));
    assert.ok(tokens.has("中使"));
    assert.ok(tokens.has("使用"));
    assert.ok(tokens.has("nodesqlite"));
    assert.ok(tokens.has("node"));
    assert.ok(tokens.has("sqlite"));
    assert.ok(tokens.has("qwen435ba3b"));
    assert.ok(tokens.has("qwen4"));
    assert.ok(tokens.has("35b"));
    assert.ok(tokens.has("a3b"));
  });

  it("builds safe double-quoted FTS5 queries immune to operator/punctuation injection", () => {
    const q = buildFtsQuery('foo:bar "baz"* (NOT OR AND) -test ^100');
    assert.ok(q.length > 0);
    // Every OR-separated token must be safely wrapped in double quotes
    const parts = q.split(" OR ");
    for (const p of parts) {
      assert.match(p, /^"[^"]+"$/);
    }
    assert.equal(buildFtsQuery("   !!!   "), "");
  });

  it("computes lexical Jaccard and overlap similarity", () => {
    const a = extractTokenSet("SQLite WAL mode configuration");
    const b = extractTokenSet("SQLite WAL mode setup");
    const sim = computeLexicalSimilarity(a, b);
    assert.ok(sim.shared >= 3);
    assert.ok(sim.jaccard > 0.5 && sim.jaccard < 1);
    assert.ok(sim.overlap >= 0.75);
  });
});
