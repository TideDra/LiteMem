import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { EmbeddingError, OpenAIEmbeddingClient } from "../src/embedding.ts";
import { MemoryStore } from "../src/store.ts";

describe("OpenAIEmbeddingClient", () => {
  it("always sends input as string[], sets auth header, re-sorts index, chunks batches, and L2-normalizes", async () => {
    const observedBodies: Array<{ model: unknown; input: unknown; auth: string | undefined }> = [];

    const mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model: string;
        input: unknown;
      };
      observedBodies.push({
        model: body.model,
        input: body.input,
        auth: req.headers.authorization,
      });

      assert.equal(req.url, "/v1/embeddings");
      assert.ok(Array.isArray(body.input), "input MUST always be string[]");

      // Return intentionally reversed order to verify index sorting
      const data = (body.input as string[])
        .map((text, idx) => ({
          object: "embedding",
          index: idx,
          embedding: [idx + 3, 4, text.length],
        }))
        .reverse();

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data }));
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const port = (mockServer.address() as AddressInfo).port;

    try {
      const client = new OpenAIEmbeddingClient({
        enabled: true,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: "text-embedding-3-small",
        apiKey: "test-secret-key",
        timeoutMs: 3000,
        batchSize: 2,
      });

      // Single text -> still sent as 1-element string[]
      const single = await client.embed(["hello"]);
      assert.equal(single.length, 1);
      assert.deepEqual(observedBodies[0]!.input, ["hello"]);
      assert.equal(observedBodies[0]!.auth, "Bearer test-secret-key");

      // Verify L2 norm ≈ 1.0
      const norm = Math.hypot(...Array.from(single[0]!));
      assert.ok(Math.abs(norm - 1.0) < 1e-5, `expected unit norm, got ${norm}`);

      // 3 texts with batchSize=2 -> 2 chunked requests
      const batch = await client.embed(["a", "bb", "ccc"]);
      assert.equal(batch.length, 3);
      assert.equal(observedBodies.length, 3);
      assert.deepEqual(observedBodies[1]!.input, ["a", "bb"]);
      assert.deepEqual(observedBodies[2]!.input, ["ccc"]);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it("throws EmbeddingError cleanly on HTTP 500 or unreachable server", async () => {
    const errServer = http.createServer((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream unavailable" } }));
    });
    await new Promise<void>((resolve) => errServer.listen(0, "127.0.0.1", resolve));
    const port = (errServer.address() as AddressInfo).port;

    try {
      const client = new OpenAIEmbeddingClient({
        enabled: true,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: "text-embedding-3-small",
        apiKey: "",
        timeoutMs: 2000,
        batchSize: 16,
      });

      await assert.rejects(
        () => client.embed(["test"]),
        (err: unknown) => err instanceof EmbeddingError && err.message.includes("upstream unavailable"),
      );
    } finally {
      await new Promise<void>((resolve) => errServer.close(() => resolve()));
    }
  });

  it("C3: /v1/recall aborts slow embedding at short budget and degrades to bm25_only, while search/create keep full timeout", async () => {
    let delayMs = 0;
    let abortedEarlyCount = 0;
    let completedCount = 0;
    const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

    const delayedServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input: string[] };

      let finished = false;
      const sendResponse = (): void => {
        if (finished || res.writableEnded || res.destroyed) return;
        finished = true;
        completedCount++;
        const data = body.input.map((_text, idx) => ({
          object: "embedding",
          index: idx,
          embedding: [1, 0, 0, 0],
        }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data }));
      };

      if (delayMs <= 0) {
        sendResponse();
        return;
      }

      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        sendResponse();
      }, delayMs);
      pendingTimers.add(timer);

      res.on("close", () => {
        if (!finished && !res.writableEnded) {
          finished = true;
          clearTimeout(timer);
          pendingTimers.delete(timer);
          abortedEarlyCount++;
        }
      });
    });

    await new Promise<void>((resolve) => delayedServer.listen(0, "127.0.0.1", resolve));
    const port = (delayedServer.address() as AddressInfo).port;

    const store = new MemoryStore({
      config: {
        dbPath: ":memory:",
        embedding: {
          enabled: true,
          baseUrl: `http://127.0.0.1:${port}/v1`,
          model: "text-embedding-3-small",
          timeoutMs: 2000,
        },
        recall: {
          embeddingTimeoutMs: 45,
        },
      },
    });

    try {
      // Seed an active memory with embedding while upstream is fast
      const seeded = await store.create({
        kind: "experience",
        scope: "repo:litemem",
        title: "SQLite WAL busy_timeout pitfall",
        keywords: "sqlite wal busy_timeout",
        content: "Always set PRAGMA busy_timeout = 5000 and serialize writes.",
      });
      assert.equal(seeded.status, "created");
      assert.equal(store.vectorCache.size, 1);

      // Now simulate a slow embedding server (300ms > 45ms recall budget, < 2000ms normal budget)
      delayMs = 300;

      // 1. recall() MUST abort at ~45ms and gracefully degrade to bm25_only while still passing BM25 quality gate
      const t0 = performance.now();
      const recallRes = await store.recall({
        query: "SQLite WAL busy_timeout",
        scope: "repo:litemem",
      });
      const recallElapsed = performance.now() - t0;

      assert.equal(recallRes.mode, "bm25_only");
      assert.equal(recallRes.results.length, 1);
      assert.equal(recallRes.results[0]!.memory.id, seeded.memory!.id);
      assert.ok(
        recallElapsed < 200,
        `expected recall to abort near 45ms budget, took ${recallElapsed.toFixed(1)}ms`,
      );

      // Give the loopback socket a tick to propagate the TCP FIN/RST close event to the mock server
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(
        abortedEarlyCount >= 1,
        `expected server to observe real AbortController disconnect, got ${abortedEarlyCount}`,
      );

      // 2. Normal memory_search keeps the full 2000ms timeout and succeeds in hybrid mode despite 300ms delay
      const completedBeforeSearch = completedCount;
      const searchRes = await store.search({
        query: "SQLite WAL busy_timeout",
        scope: "repo:litemem",
      });
      assert.equal(searchRes.mode, "hybrid");
      assert.equal(searchRes.results.length, 1);
      assert.equal(completedCount, completedBeforeSearch + 1);

      // 3. Normal memory_create also keeps the full 2000ms timeout and persists its embedding
      delayMs = 120;
      const created2 = await store.create({
        kind: "fact",
        scope: "repo:litemem",
        title: "Separate distinct topic for write budget test",
        content: "Verifies memory_create uses full embedding timeout rather than recall budget.",
        force: true,
      });
      assert.equal(created2.status, "created");
      assert.equal(store.vectorCache.size, 2);
    } finally {
      for (const t of pendingTimers) clearTimeout(t);
      store.close();
      await new Promise<void>((resolve) => delayedServer.close(() => resolve()));
    }
  });
});
