import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LiteMemClient, LiteMemClientError } from "../adapters/dsh/client.ts";
import { SCHEMA_VERSION } from "../src/db.ts";
import {
  EmbeddingError,
  formatQueryForEmbedding,
  normalizeVector,
  type EmbedOptions,
  type EmbeddingProvider,
} from "../src/embedding.ts";
import {
  EMBED_MODES,
  MAX_EMBED_TEXT_CHARS,
  MAX_EMBED_TEXTS_PER_REQUEST,
} from "../src/index.ts";
import { startHttpServer } from "../src/server.ts";
import { LiteMemError, MemoryStore } from "../src/store.ts";

function l2Norm(vec: ArrayLike<number>): number {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq);
}

class RecordingEmbeddingProvider implements EmbeddingProvider {
  readonly enabled: boolean;
  readonly model: string;
  readonly calls: Array<{ texts: string[]; options?: EmbedOptions }> = [];
  private readonly impl?: (texts: string[], options?: EmbedOptions) => Promise<Float32Array[]>;

  constructor(options?: {
    enabled?: boolean;
    model?: string;
    impl?: (texts: string[], options?: EmbedOptions) => Promise<Float32Array[]>;
  }) {
    this.enabled = options?.enabled ?? true;
    this.model = options?.model ?? "qwen3-embedding:0.6b";
    this.impl = options?.impl;
  }

  async embed(texts: string[], options?: EmbedOptions): Promise<Float32Array[]> {
    this.calls.push({ texts: [...texts], options });
    if (this.impl) {
      return this.impl(texts, options);
    }
    return texts.map((text, idx) =>
      normalizeVector([text.length + 1, idx + 2, 3.5, 4.25]),
    );
  }
}

describe("POST /v1/embed, MemoryStore.embedTexts, and LiteMemClient.embed()", () => {
  it("exports expected embed constants and preserves SCHEMA_VERSION = 4", () => {
    assert.deepEqual(EMBED_MODES, ["document", "query"]);
    assert.equal(MAX_EMBED_TEXTS_PER_REQUEST, 32);
    assert.equal(MAX_EMBED_TEXT_CHARS, 8192);
    assert.equal(SCHEMA_VERSION, 4);
  });

  it("embeds document texts verbatim and applies queryInstruction ONLY for mode='query'", async () => {
    const instruction = "Given a coding session search query, retrieve relevant turns";
    const provider = new RecordingEmbeddingProvider({
      model: "qwen3-embedding:0.6b",
      // Return intentionally un-normalized vectors to verify L2 normalization guarantee
      impl: async (texts) =>
        texts.map((text, i) => new Float32Array([3 + i, 4, text.length % 7 + 1, 2])),
    });
    const store = new MemoryStore({
      config: {
        dbPath: ":memory:",
        embedding: {
          enabled: true,
          model: "qwen3-embedding:0.6b",
          queryInstruction: instruction,
        },
      },
      embeddingProvider: provider,
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      const dataVersionBefore = (
        store.db.prepare("PRAGMA data_version").get() as { data_version: number }
      ).data_version;

      // 1. Default mode ("document") — verbatim (including leading/trailing whitespace preserved)
      const defaultRes = await fetch(`${srv.url}/v1/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ texts: ["  user asked about sqlite wal  ", "second doc"] }),
      });
      assert.equal(defaultRes.status, 200);
      const defaultBody = (await defaultRes.json()) as {
        model: string;
        dims: number;
        vectors: number[][];
      };
      assert.equal(defaultBody.model, "qwen3-embedding:0.6b");
      assert.equal(defaultBody.dims, 4);
      assert.equal(defaultBody.vectors.length, 2);
      for (const vec of defaultBody.vectors) {
        assert.equal(vec.length, 4);
        assert.ok(Math.abs(l2Norm(vec) - 1) < 1e-5, `expected unit norm, got ${l2Norm(vec)}`);
      }
      assert.deepEqual(provider.calls[0]?.texts, [
        "  user asked about sqlite wal  ",
        "second doc",
      ]);

      // 2. Explicit mode: "document" — verbatim
      const docRes = await fetch(`${srv.url}/v1/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ texts: ["doc chunk alpha"], mode: "document" }),
      });
      assert.equal(docRes.status, 200);
      assert.deepEqual(provider.calls[1]?.texts, ["doc chunk alpha"]);

      // 3. Explicit mode: "query" — wrapped with formatQueryForEmbedding
      const queryRes = await fetch(`${srv.url}/v1/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ texts: ["how did we fix deadlock?"], mode: "query" }),
      });
      assert.equal(queryRes.status, 200);
      const queryBody = (await queryRes.json()) as {
        model: string;
        dims: number;
        vectors: number[][];
      };
      assert.equal(queryBody.model, "qwen3-embedding:0.6b");
      assert.equal(queryBody.dims, 4);
      assert.equal(queryBody.vectors.length, 1);
      assert.ok(Math.abs(l2Norm(queryBody.vectors[0]!) - 1) < 1e-5);
      assert.deepEqual(provider.calls[2]?.texts, [
        formatQueryForEmbedding("how did we fix deadlock?", instruction),
      ]);
      assert.equal(
        provider.calls[2]?.texts[0],
        `Instruct: ${instruction}\nQuery: how did we fix deadlock?`,
      );

      // 4. Stateless check: memory.sqlite untouched
      const dataVersionAfter = (
        store.db.prepare("PRAGMA data_version").get() as { data_version: number }
      ).data_version;
      assert.equal(dataVersionAfter, dataVersionBefore);
      assert.equal(store.health().total_memories, 0);
      assert.equal(store.health().active_embeddings, 0);
    } finally {
      await srv.close();
      store.close();
    }
  });

  it("leaves mode='query' verbatim when queryInstruction is empty", async () => {
    const provider = new RecordingEmbeddingProvider({ model: "text-embedding-3-small" });
    const store = new MemoryStore({
      config: {
        dbPath: ":memory:",
        embedding: { enabled: true, model: "text-embedding-3-small", queryInstruction: "" },
      },
      embeddingProvider: provider,
    });
    try {
      const result = await store.embedTexts({ texts: ["plain query"], mode: "query" });
      assert.equal(result.model, "text-embedding-3-small");
      assert.equal(result.dims, 4);
      assert.deepEqual(provider.calls[0]?.texts, ["plain query"]);
    } finally {
      store.close();
    }
  });

  it("returns 503 EMBEDDING_DISABLED when embedding provider is disabled", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const client = new LiteMemClient({ baseUrl: srv.url });

    try {
      const res = await fetch(`${srv.url}/v1/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ texts: ["hello world"] }),
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { error: string; message: string };
      assert.equal(body.error, "EMBEDDING_DISABLED");

      await assert.rejects(
        () => client.embed({ texts: ["hello world"] }),
        (err: unknown) => {
          assert.ok(err instanceof LiteMemClientError);
          assert.equal(err.code, "EMBEDDING_DISABLED");
          assert.equal(err.statusCode, 503);
          return true;
        },
      );
    } finally {
      await srv.close();
      store.close();
    }
  });

  it("returns 502 EMBEDDING_ERROR on upstream EmbeddingError or invalid provider vectors", async () => {
    const cases: Array<{
      label: string;
      impl: (texts: string[]) => Promise<Float32Array[]>;
      expectedSubstring: string;
    }> = [
      {
        label: "EmbeddingError from upstream",
        impl: async () => {
          throw new EmbeddingError("Ollama returned HTTP 500");
        },
        expectedSubstring: "Ollama returned HTTP 500",
      },
      {
        label: "vector count mismatch",
        impl: async () => [normalizeVector([1, 2, 3])],
        expectedSubstring: "returned 1 vectors for 2 texts",
      },
      {
        label: "empty vector",
        impl: async () => [new Float32Array(0), new Float32Array(0)],
        expectedSubstring: "empty vector",
      },
      {
        label: "inconsistent dims across batch",
        impl: async () => [normalizeVector([1, 2, 3]), normalizeVector([1, 2])],
        expectedSubstring: "dimension mismatch",
      },
      {
        label: "non-finite component",
        impl: async () => [new Float32Array([1, Number.NaN]), new Float32Array([1, 0])],
        expectedSubstring: "non-finite",
      },
    ];

    for (const tc of cases) {
      const provider = new RecordingEmbeddingProvider({ impl: tc.impl });
      const store = new MemoryStore({
        config: { dbPath: ":memory:", embedding: { enabled: true } },
        embeddingProvider: provider,
      });
      const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
      const client = new LiteMemClient({ baseUrl: srv.url });

      try {
        const res = await fetch(`${srv.url}/v1/embed`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ texts: ["alpha", "beta"] }),
        });
        assert.equal(res.status, 502, tc.label);
        const body = (await res.json()) as { error: string; message: string };
        assert.equal(body.error, "EMBEDDING_ERROR", tc.label);
        assert.ok(
          body.message.includes(tc.expectedSubstring),
          `${tc.label}: expected "${body.message}" to contain "${tc.expectedSubstring}"`,
        );

        await assert.rejects(
          () => client.embed({ texts: ["alpha", "beta"] }),
          (err: unknown) => {
            assert.ok(err instanceof LiteMemClientError);
            assert.equal(err.code, "EMBEDDING_ERROR");
            assert.equal(err.statusCode, 502);
            return true;
          },
        );
      } finally {
        await srv.close();
        store.close();
      }
    }
  });

  it("enforces strict 400 VALIDATION_ERROR and 405 Method Not Allowed on GET", async () => {
    const provider = new RecordingEmbeddingProvider();
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: true } },
      embeddingProvider: provider,
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      // 405 on GET and DELETE
      const getRes = await fetch(`${srv.url}/v1/embed`, { method: "GET" });
      assert.equal(getRes.status, 405);
      assert.equal(getRes.headers.get("allow"), "POST");

      const delRes = await fetch(`${srv.url}/v1/embed`, { method: "DELETE" });
      assert.equal(delRes.status, 405);
      assert.equal(delRes.headers.get("allow"), "POST");

      // Invalid payloads -> 400 VALIDATION_ERROR
      const invalidPayloads: Array<{ label: string; body: unknown }> = [
        { label: "missing texts", body: {} },
        { label: "non-array texts", body: { texts: "not-an-array" } },
        { label: "empty texts array", body: { texts: [] } },
        {
          label: "exceeds max batch size (33)",
          body: { texts: Array.from({ length: 33 }, (_, i) => `item-${i}`) },
        },
        { label: "non-string item (number)", body: { texts: ["ok", 42] } },
        { label: "non-string item (null)", body: { texts: [null] } },
        { label: "empty string item", body: { texts: [""] } },
        { label: "whitespace-only string item", body: { texts: ["   \t\n  "] } },
        {
          label: "exceeds max text length (8193 chars)",
          body: { texts: ["a".repeat(MAX_EMBED_TEXT_CHARS + 1)] },
        },
        { label: "invalid mode string", body: { texts: ["hello"], mode: "invalid" } },
        { label: "empty mode string", body: { texts: ["hello"], mode: "" } },
        { label: "null mode", body: { texts: ["hello"], mode: null } },
        { label: "numeric mode", body: { texts: ["hello"], mode: 1 } },
        { label: "object mode with null toString", body: { texts: ["hello"], mode: { toString: null } } },
      ];

      for (const tc of invalidPayloads) {
        const res = await fetch(`${srv.url}/v1/embed`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(tc.body),
        });
        assert.equal(res.status, 400, tc.label);
        const json = (await res.json()) as { error: string; message: string };
        assert.equal(json.error, "VALIDATION_ERROR", tc.label);
      }

      // Non-object JSON body & malformed JSON -> 400 BAD_REQUEST
      const arrRes = await fetch(`${srv.url}/v1/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(["not-an-object"]),
      });
      assert.equal(arrRes.status, 400);

      const badJsonRes = await fetch(`${srv.url}/v1/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not valid json",
      });
      assert.equal(badJsonRes.status, 400);

      // Provider was never invoked for any invalid request
      assert.equal(provider.calls.length, 0);

      // Boundary checks: exact 32 texts and exact 8192 chars MUST succeed
      const maxBatchRes = await fetch(`${srv.url}/v1/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          texts: Array.from({ length: MAX_EMBED_TEXTS_PER_REQUEST }, (_, i) => `item-${i}`),
        }),
      });
      assert.equal(maxBatchRes.status, 200);
      const maxBatchBody = (await maxBatchRes.json()) as { vectors: number[][] };
      assert.equal(maxBatchBody.vectors.length, 32);

      const maxCharsRes = await fetch(`${srv.url}/v1/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ texts: ["x".repeat(MAX_EMBED_TEXT_CHARS)] }),
      });
      assert.equal(maxCharsRes.status, 200);

      // Direct store validation check for non-object params and null-prototype mode
      await assert.rejects(
        () => store.embedTexts(null as unknown as { texts: string[] }),
        (err: unknown) => {
          assert.ok(err instanceof LiteMemError);
          assert.equal(err.code, "VALIDATION_ERROR");
          assert.equal(err.statusCode, 400);
          return true;
        },
      );
      await assert.rejects(
        () =>
          store.embedTexts({
            texts: ["hello"],
            mode: Object.create(null) as unknown as "document",
          }),
        (err: unknown) => {
          assert.ok(err instanceof LiteMemError);
          assert.equal(err.code, "VALIDATION_ERROR");
          assert.equal(err.statusCode, 400);
          return true;
        },
      );
    } finally {
      await srv.close();
      store.close();
    }
  });

  it("propagates client disconnect abort signal to EmbeddingProvider.embed()", async () => {
    let providerStartedResolve: (() => void) | undefined;
    const providerStarted = new Promise<void>((resolve) => {
      providerStartedResolve = resolve;
    });

    let abortObservedResolve: (() => void) | undefined;
    const abortObserved = new Promise<void>((resolve) => {
      abortObservedResolve = resolve;
    });

    let seenSignal: AbortSignal | undefined;
    const provider = new RecordingEmbeddingProvider({
      impl: async (_texts, options) => {
        seenSignal = options?.signal;
        providerStartedResolve?.();
        return await new Promise<Float32Array[]>((_resolve, reject) => {
          const onAbort = (): void => {
            abortObservedResolve?.();
            reject(new EmbeddingError("Aborted by server disconnect signal"));
          };
          if (options?.signal?.aborted) {
            onAbort();
          } else {
            options?.signal?.addEventListener("abort", onAbort, { once: true });
          }
        });
      },
    });

    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: true } },
      embeddingProvider: provider,
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      const clientAbort = new AbortController();
      const pendingFetch = fetch(`${srv.url}/v1/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ texts: ["cancel me while ollama runs"] }),
        signal: clientAbort.signal,
      }).catch(() => null);

      await providerStarted;
      assert.ok(seenSignal, "expected server to pass AbortSignal to embeddingProvider.embed");
      assert.equal(seenSignal.aborted, false);

      clientAbort.abort(new Error("caller gave up"));

      await Promise.race([
        abortObserved,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error("Timed out waiting for disconnect abort")), 2000),
        ),
      ]);
      assert.equal(seenSignal.aborted, true);
      await pendingFetch;
    } finally {
      await srv.close();
      store.close();
    }
  });

  it("round-trips via LiteMemClient.embed() returning L2-normalized Float32Array[] and honors timeoutMs & signal", async () => {
    const instruction = "Retrieve relevant session turns";
    const provider = new RecordingEmbeddingProvider({
      model: "qwen3-embedding:0.6b",
      impl: async (texts) =>
        texts.map((text, idx) =>
          normalizeVector([text.length + 2, idx + 1, 5, 7]),
        ),
    });
    const store = new MemoryStore({
      config: {
        dbPath: ":memory:",
        embedding: {
          enabled: true,
          model: "qwen3-embedding:0.6b",
          queryInstruction: instruction,
        },
      },
      embeddingProvider: provider,
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const client = new LiteMemClient({ baseUrl: srv.url, timeoutMs: 5000 });

    try {
      const docRes = await client.embed({ texts: ["turn 1 summary", "turn 2 summary"] });
      assert.equal(docRes.model, "qwen3-embedding:0.6b");
      assert.equal(docRes.dims, 4);
      assert.equal(docRes.vectors.length, 2);
      for (const vec of docRes.vectors) {
        assert.ok(vec instanceof Float32Array);
        assert.equal(vec.length, 4);
        assert.ok(Math.abs(l2Norm(vec) - 1) < 1e-5);
      }
      assert.deepEqual(provider.calls[0]?.texts, ["turn 1 summary", "turn 2 summary"]);

      const queryRes = await client.embed({
        texts: ["where is writer lease tested?"],
        mode: "query",
      });
      assert.equal(queryRes.model, "qwen3-embedding:0.6b");
      assert.equal(queryRes.dims, 4);
      assert.equal(queryRes.vectors.length, 1);
      assert.ok(queryRes.vectors[0] instanceof Float32Array);
      assert.ok(Math.abs(l2Norm(queryRes.vectors[0]!) - 1) < 1e-5);
      assert.deepEqual(provider.calls[1]?.texts, [
        formatQueryForEmbedding("where is writer lease tested?", instruction),
      ]);

      // Respect pre-aborted external signal
      const preAborted = new AbortController();
      preAborted.abort(new Error("already cancelled"));
      await assert.rejects(
        () => client.embed({ texts: ["skip me"] }, { signal: preAborted.signal }),
        (err: unknown) => {
          assert.ok(err instanceof LiteMemClientError);
          assert.equal(err.code, "ABORTED");
          return true;
        },
      );

      // Respect options.timeoutMs with a slow custom fetch
      const slowClient = new LiteMemClient({
        baseUrl: srv.url,
        timeoutMs: 5000,
        fetchImpl: async (_url, init) => {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason ?? new Error("aborted")),
              { once: true },
            );
          });
        },
      });
      await assert.rejects(
        () => slowClient.embed({ texts: ["slow"] }, { timeoutMs: 40 }),
        (err: unknown) => {
          assert.ok(err instanceof LiteMemClientError);
          assert.equal(err.code, "NETWORK_ERROR");
          assert.match(err.message, /timed out after 40ms/i);
          return true;
        },
      );

      // Normalizes un-normalized response arrays and rejects invalid/non-finite responses
      const unnormalizedClient = new LiteMemClient({
        baseUrl: "http://mock.local",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ model: "mock-model", dims: 2, vectors: [[3, 4]] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      });
      const normRes = await unnormalizedClient.embed({ texts: ["hello"] });
      assert.ok(normRes.vectors[0] instanceof Float32Array);
      assert.ok(Math.abs(normRes.vectors[0]![0]! - 0.6) < 1e-5);
      assert.ok(Math.abs(normRes.vectors[0]![1]! - 0.8) < 1e-5);

      const badDimClient = new LiteMemClient({
        baseUrl: "http://mock.local",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ model: "mock-model", dims: 3, vectors: [[1, 2]] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      });
      await assert.rejects(
        () => badDimClient.embed({ texts: ["hello"] }),
        (err: unknown) => {
          assert.ok(err instanceof LiteMemClientError);
          assert.equal(err.code, "INVALID_RESPONSE");
          return true;
        },
      );

      const nonFiniteClient = new LiteMemClient({
        baseUrl: "http://mock.local",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ model: "mock-model", dims: 2, vectors: [[1, null]] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      });
      await assert.rejects(
        () => nonFiniteClient.embed({ texts: ["hello"] }),
        (err: unknown) => {
          assert.ok(err instanceof LiteMemClientError);
          assert.equal(err.code, "INVALID_RESPONSE");
          return true;
        },
      );
    } finally {
      await srv.close();
      store.close();
    }
  });
});
