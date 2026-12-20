import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { formatQueryForEmbedding } from "../src/embedding.ts";

describe("formatQueryForEmbedding & queryInstruction config", () => {
  it("returns query verbatim when queryInstruction is omitted, empty, or whitespace-only", () => {
    assert.equal(formatQueryForEmbedding("sqlite WAL busy_timeout"), "sqlite WAL busy_timeout");
    assert.equal(formatQueryForEmbedding("sqlite WAL busy_timeout", undefined), "sqlite WAL busy_timeout");
    assert.equal(formatQueryForEmbedding("sqlite WAL busy_timeout", ""), "sqlite WAL busy_timeout");
    assert.equal(formatQueryForEmbedding("sqlite WAL busy_timeout", "   \n\t  "), "sqlite WAL busy_timeout");
  });

  it("wraps query with official Instruct/Query format when queryInstruction is non-empty", () => {
    const inst = "Given a user query, retrieve relevant personal coding memories and preferences";
    assert.equal(
      formatQueryForEmbedding("如何避免 MI300X OOM", inst),
      `Instruct: ${inst}\nQuery: 如何避免 MI300X OOM`,
    );
    assert.equal(
      formatQueryForEmbedding("SQLite WAL", `  ${inst}  `),
      `Instruct: ${inst}\nQuery: SQLite WAL`,
    );
  });

  it("resolves LITEMEM_EMBEDDING_QUERY_INSTRUCTION with empty default and trim", () => {
    const def = resolveConfig({}, {});
    assert.equal(def.embedding.queryInstruction, "");

    const fromEnv = resolveConfig(
      {},
      { LITEMEM_EMBEDDING_QUERY_INSTRUCTION: "  Retrieve relevant memories  " },
    );
    assert.equal(fromEnv.embedding.queryInstruction, "Retrieve relevant memories");

    const fromOverride = resolveConfig(
      { embedding: { queryInstruction: "  Custom override  " } },
      { LITEMEM_EMBEDDING_QUERY_INSTRUCTION: "Env value" },
    );
    assert.equal(fromOverride.embedding.queryInstruction, "Custom override");

    const emptyOverride = resolveConfig(
      { embedding: { queryInstruction: "" } },
      { LITEMEM_EMBEDDING_QUERY_INSTRUCTION: "Env value" },
    );
    assert.equal(emptyOverride.embedding.queryInstruction, "");
  });
});
