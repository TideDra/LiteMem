import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  formatSkillAssetsPlaceholder,
  resolveConfig,
  resolveDefaultSkillAssetsDir,
} from "../src/config.ts";
import { normalizeVector, type EmbeddingProvider } from "../src/embedding.ts";
import { MCP_TOOLS } from "../src/mcp.ts";
import { runMcpStdio } from "../src/mcp-stdio.ts";
import { createHttpServer, startHttpServer } from "../src/server.ts";
import { MemoryStore } from "../src/store.ts";
import { WriterLeaseManager } from "../src/writer-lease.ts";
import type {
  BootstrapResponse,
  DoctorReport,
  HealthResponse,
  MemoryRecord,
  RecallResponse,
  RestoreResponse,
} from "../src/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../src/cli.ts");

class TopicEmbeddingProvider implements EmbeddingProvider {
  readonly enabled = true;
  readonly model = "test-topic-embed";

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => {
      const v = new Float32Array(8);
      if (/sqlite|wal|fts5|litemem/i.test(t)) v[0] = 1;
      if (/logging|log/i.test(t)) v[1] = 1;
      if (/gripper|robot|mujoco|libero|夹爪|机械臂/i.test(t)) v[2] = 1;
      if (/hardcoded|magic/i.test(t)) v[3] = 1;
      if (/openviking/i.test(t)) v[4] = 1;
      if (/gpu|doma/i.test(t)) v[5] = 1;
      // Unrelated short chitchat messages land on orthogonal axes far from stored memories
      if (v[0] === 0 && v[1] === 0 && v[2] === 0 && v[3] === 0 && v[4] === 0 && v[5] === 0) {
        v[6] = 0.2;
        v[7] = 0.98;
      }
      return normalizeVector(v);
    });
  }
}

async function postJson<T>(url: string, body: unknown): Promise<{ status: number; data: T | null }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 202 || res.status === 204) {
    return { status: res.status, data: null };
  }
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

describe("HTTP server, Streamable HTTP MCP, bootstrap, recall, stdio bridge, and CLI", () => {
  it("serves Streamable HTTP MCP CRUD tools, /v1/health, /v1/bootstrap, and /v1/recall", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      embeddingProvider: new TopicEmbeddingProvider(),
    });
    const started = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      // 1. GET /v1/health
      const healthRes = await fetch(`${started.url}/v1/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as HealthResponse;
      assert.equal(health.status, "ok");
      assert.equal(health.active_memories, 0);
      assert.equal(health.embedding_model, "test-topic-embed");

      // 2. MCP initialize + notification + tools/list
      const init = await postJson<{ result: { protocolVersion: string; serverInfo: { name: string } } }>(
        `${started.url}/mcp`,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", clientInfo: { name: "test-client" } },
        },
      );
      assert.equal(init.status, 200);
      assert.equal(init.data!.result.protocolVersion, "2025-03-26");
      assert.equal(init.data!.result.serverInfo.name, "litemem");

      const notif = await postJson(`${started.url}/mcp`, {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      assert.equal(notif.status, 202);

      const listTools = await postJson<{ result: { tools: Array<{ name: string }> } }>(
        `${started.url}/mcp`,
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      );
      assert.deepEqual(
        listTools.data!.result.tools.map((t) => t.name),
        ["memory_search", "memory_get", "memory_create", "memory_update", "memory_delete"],
      );

      // 3. Create memories via MCP tools/call
      const createViaMcp = async (args: Record<string, unknown>, id: number) => {
        const res = await postJson<{
          result: { isError: boolean; structuredContent: Record<string, unknown> };
        }>(`${started.url}/mcp`, {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "memory_create", arguments: args },
        });
        assert.equal(res.status, 200);
        assert.equal(res.data!.result.isError, false);
        return res.data!.result.structuredContent;
      };

      const pGlobalAgent = await createViaMcp(
        {
          kind: "preference",
          scope: "global",
          origin: "agent",
          pinned: true,
          title: "Global agent pref",
          content: "Agent inferred general preference for clean logging.",
          force: true,
        },
        10,
      );
      const pGlobalUser = await createViaMcp(
        {
          kind: "preference",
          scope: "global",
          origin: "user",
          pinned: true,
          title: "Global user pref",
          content: "User explicit preference: avoid hardcoded magic numbers.",
          force: true,
        },
        11,
      );
      const pRepoUser = await createViaMcp(
        {
          kind: "preference",
          scope: "repo:litemem",
          origin: "user",
          pinned: true,
          title: "Repo user pref",
          content: "LiteMem must stay zero-production-dependency Node 26 TS.",
          force: true,
        },
        12,
      );
      const pGlobalUnpinned = await createViaMcp(
        {
          kind: "preference",
          scope: "global",
          origin: "user",
          pinned: false,
          title: "Scenario-specific GPU pref",
          applies_when: "running remote GPU jobs",
          content: "Never stop doma on GPU nodes.",
          force: true,
        },
        13,
      );
      const pRepoUnpinned = await createViaMcp(
        {
          kind: "preference",
          scope: "repo:litemem",
          origin: "user",
          pinned: false,
          title: "LiteMem unpinned repo pref",
          content: "Prefer compact table output in LiteMem CLI.",
          force: true,
        },
        131,
      );
      const expRepo = await createViaMcp(
        {
          kind: "experience",
          scope: "repo:litemem",
          title: "SQLite WAL busy_timeout pitfall",
          applies_when: "opening SQLite in LiteMem",
          content: "Always set PRAGMA busy_timeout = 5000 and serialize writes via WriteQueue.",
          keywords: "sqlite wal busy_timeout",
          force: true,
        },
        14,
      );
      const factOtherRepo = await createViaMcp(
        {
          kind: "fact",
          scope: "repo:rt_agent",
          title: "LIBERO gripper toggle preference",
          content: "Use pure toggle mode for MuJoCo robot gripper control.",
          keywords: "libero gripper mujoco",
          force: true,
        },
        15,
      );
      assert.ok(factOtherRepo.memory);
      assert.ok(pGlobalUnpinned.memory);

      // 4. POST /v1/bootstrap verifies pinned-only preference ordering & current-repo title map
      const boot = await postJson<BootstrapResponse>(`${started.url}/v1/bootstrap`, {
        scope: "repo:litemem",
        max_tokens: 1500,
      });
      assert.equal(boot.status, 200);
      const prefIds = boot.data!.preferences.map((p) => p.id);
      assert.deepEqual(prefIds, [
        (pRepoUser.memory as { id: string }).id,
        (pGlobalUser.memory as { id: string }).id,
        (pGlobalAgent.memory as { id: string }).id,
      ]);
      assert.deepEqual(boot.data!.included_ids, prefIds);
      // Title map contains current-repo unpinned preference + experience/fact (not repo:rt_agent, not unpinned global)
      assert.deepEqual(
        boot.data!.title_map.map((t) => t.id),
        [(pRepoUnpinned.memory as { id: string }).id, (expRepo.memory as { id: string }).id],
      );

      // Tight max_tokens truncates cleanly
      const bootTight = await postJson<BootstrapResponse>(`${started.url}/v1/bootstrap`, {
        scope: "repo:litemem",
        max_tokens: 60,
      });
      assert.equal(bootTight.data!.truncated, true);
      assert.ok(bootTight.data!.preferences.length < 3);

      // 5. POST /v1/recall: chitchat naturally filtered without hardcoded wordlist; real queries pass
      for (const chitchat of ["ok", "thanks", "好的", "继续", "   "]) {
        const res = await postJson<RecallResponse>(`${started.url}/v1/recall`, {
          query: chitchat,
          scope: "repo:litemem",
        });
        assert.equal(res.status, 200);
        assert.equal(res.data!.results.length, 0, `expected "${chitchat}" to be filtered`);
        assert.equal(res.data!.filtered, true);
      }

      const goodRecall = await postJson<RecallResponse>(`${started.url}/v1/recall`, {
        query: "How should we configure SQLite WAL busy_timeout in LiteMem?",
        scope: "repo:litemem",
        exclude_ids: boot.data!.included_ids,
      });
      assert.equal(goodRecall.status, 200);
      assert.equal(goodRecall.data!.mode, "hybrid");
      assert.equal(goodRecall.data!.filtered, false);
      assert.equal(goodRecall.data!.results[0]!.memory.id, (expRepo.memory as { id: string }).id);
      assert.ok(goodRecall.data!.latency_ms < 50);

      // Unpinned scenario-specific global preference excluded from bootstrap still surfaces on demand via /v1/recall
      const gpuRecall = await postJson<RecallResponse>(`${started.url}/v1/recall`, {
        query: "running remote GPU jobs doma",
        scope: "repo:litemem",
        exclude_ids: boot.data!.included_ids,
      });
      assert.equal(gpuRecall.status, 200);
      assert.ok(
        gpuRecall.data!.results.some(
          (r) => r.memory.id === (pGlobalUnpinned.memory as { id: string }).id,
        ),
        "Unpinned scenario-specific global preference must surface on demand via /v1/recall",
      );

      // exclude_ids suppresses already-surfaced memory
      const excludedRecall = await postJson<RecallResponse>(`${started.url}/v1/recall`, {
        query: "SQLite WAL busy_timeout",
        scope: "repo:litemem",
        exclude_ids: [(expRepo.memory as { id: string }).id],
      });
      assert.ok(
        !excludedRecall.data!.results.some(
          (r) => r.memory.id === (expRepo.memory as { id: string }).id,
        ),
      );

      // 5b. POST /v1/watch-candidates: pure SQLite pre-check endpoint
      const getWatchCand = await fetch(`${started.url}/v1/watch-candidates`, { method: "GET" });
      assert.equal(getWatchCand.status, 405);
      const watchAll = await postJson<{ unsurfaced_count: number; total_active: number }>(
        `${started.url}/v1/watch-candidates`,
        { scope: "repo:litemem" },
      );
      assert.equal(watchAll.status, 200);
      assert.equal(watchAll.data!.total_active, 7);
      assert.equal(watchAll.data!.unsurfaced_count, 7);
      const watchExcluding = await postJson<{ unsurfaced_count: number; total_active: number }>(
        `${started.url}/v1/watch-candidates`,
        {
          scope: "repo:litemem",
          exclude_ids: [
            ...prefIds,
            (pGlobalUnpinned.memory as { id: string }).id,
            (pRepoUnpinned.memory as { id: string }).id,
            (expRepo.memory as { id: string }).id,
            (factOtherRepo.memory as { id: string }).id,
          ],
        },
      );
      assert.equal(watchExcluding.status, 200);
      assert.equal(watchExcluding.data!.unsurfaced_count, 0);
      assert.equal(watchExcluding.data!.total_active, 7);

      // 6. MCP update + delete via POST /mcp
      const updateRes = await postJson<{
        result: { isError: boolean; structuredContent: { status: string; memory: { title: string } } };
      }>(`${started.url}/mcp`, {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "memory_update",
          arguments: {
            id: (expRepo.memory as { id: string }).id,
            title: "SQLite WAL busy_timeout rule v2",
          },
        },
      });
      assert.equal(updateRes.data!.result.isError, false);
      assert.equal(updateRes.data!.result.structuredContent.memory.title, "SQLite WAL busy_timeout rule v2");

      const delRes = await postJson<{
        result: { isError: boolean; structuredContent: { status: string } };
      }>(`${started.url}/mcp`, {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "memory_delete",
          arguments: { id: (expRepo.memory as { id: string }).id },
        },
      });
      assert.equal(delRes.data!.result.isError, false);
      assert.equal(delRes.data!.result.structuredContent.status, "deleted");

      // 7. Protocol edge cases: GET /mcp -> 405, DELETE /mcp -> 204
      const getMcp = await fetch(`${started.url}/mcp`, { method: "GET" });
      assert.equal(getMcp.status, 405);
      const delMcp = await fetch(`${started.url}/mcp`, { method: "DELETE" });
      assert.equal(delMcp.status, 204);

      // 8. stdio proxy bridge against running HTTP /mcp server
      const input = new PassThrough();
      const output = new PassThrough();
      let collected = "";
      output.on("data", (chunk) => {
        collected += chunk.toString("utf8");
      });
      const bridgeDone = runMcpStdio({
        proxyUrl: `${started.url}/mcp`,
        input,
        output,
      });
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      input.end();
      await bridgeDone;

      const lines = collected.trim().split("\n").map((l) => JSON.parse(l) as { id: number; result: unknown });
      assert.equal(lines.length, 1);
      assert.equal(lines[0]!.id, 99);
      assert.deepEqual(lines[0]!.result, {});
    } finally {
      await started.close();
      store.close();
    }
  });

  it("supports CLI commands (mcp-stdio, stats, list, reindex) against a temp SQLite DB", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-cli-"));
    const dbPath = path.join(dir, "cli.db");

    try {
      // 1. Spawn `node src/cli.ts mcp-stdio` to create a memory via stdio JSON-RPC
      const child = spawn(process.execPath, [CLI_PATH, "mcp-stdio", "--db", dbPath, "--no-embedding"], {
        stdio: ["pipe", "pipe", "pipe"],
      });

      const stdoutChunks: string[] = [];
      child.stdout.on("data", (d: Buffer) => stdoutChunks.push(d.toString("utf8")));

      const rpcLines = [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "memory_create",
            arguments: {
              kind: "fact",
              scope: "repo:litemem",
              title: "CLI stdio test memory",
              content: "Created via litemem mcp-stdio subprocess.",
              keywords: "cli stdio test",
            },
          },
        }),
      ];
      child.stdin.write(`${rpcLines.join("\n")}\n`);
      child.stdin.end();

      const exitCode = await new Promise<number | null>((resolve) => child.once("close", resolve));
      assert.equal(exitCode, 0);

      const responses = stdoutChunks
        .join("")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> });
      assert.equal(responses.length, 2);
      assert.equal(responses[1]!.id, 2);

      // 2. CLI stats --json
      const statsOut = execFileSync(
        process.execPath,
        [CLI_PATH, "stats", "--db", dbPath, "--no-embedding", "--json"],
        { encoding: "utf8" },
      );
      const stats = JSON.parse(statsOut) as {
        total_memories: number;
        by_status: Record<string, number>;
        d2d_calibration?: { mode: string; source: string; effective_thresholds: Record<string, number> };
      };
      assert.equal(stats.total_memories, 1);
      assert.equal(stats.by_status.active, 1);
      assert.equal(stats.d2d_calibration?.mode, "auto");
      assert.equal(stats.d2d_calibration?.source, "default");
      assert.equal(stats.d2d_calibration?.effective_thresholds.conflict_guard, 0.84);

      // 3. CLI list --query --json
      const listOut = execFileSync(
        process.execPath,
        [CLI_PATH, "list", "--db", dbPath, "--no-embedding", "--query", "stdio", "--json"],
        { encoding: "utf8" },
      );
      const list = JSON.parse(listOut) as { total: number; items: Array<{ title: string }> };
      assert.equal(list.total, 1);
      assert.equal(list.items[0]!.title, "CLI stdio test memory");

      // 4. CLI reindex --fts-only --json
      const reindexOut = execFileSync(
        process.execPath,
        [CLI_PATH, "reindex", "--db", dbPath, "--fts-only", "--no-embedding", "--json"],
        { encoding: "utf8" },
      );
      const reindex = JSON.parse(reindexOut) as { fts_indexed: number; mode: string };
      assert.equal(reindex.fts_indexed, 1);
      assert.equal(reindex.mode, "bm25_only");

      // 5. CLI serve starts on ephemeral port, responds to /v1/health, and exits cleanly on SIGTERM
      const serveChild = spawn(
        process.execPath,
        [CLI_PATH, "serve", "--db", dbPath, "--host", "127.0.0.1", "--port", "0", "--no-embedding"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const boundUrl = await new Promise<string>((resolve, reject) => {
        let stderrBuf = "";
        const timer = setTimeout(() => reject(new Error(`serve startup timeout: ${stderrBuf}`)), 5000);
        serveChild.stderr.on("data", (chunk: Buffer) => {
          stderrBuf += chunk.toString("utf8");
          const m = stderrBuf.match(/listening on (http:\/\/[^\s]+)/);
          if (m) {
            clearTimeout(timer);
            resolve(m[1]!);
          }
        });
        serveChild.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`serve exited early with code ${code}: ${stderrBuf}`));
        });
      });

      const hRes = await fetch(`${boundUrl}/v1/health`);
      assert.equal(hRes.status, 200);
      const hData = (await hRes.json()) as HealthResponse;
      assert.equal(hData.status, "ok");
      assert.equal(hData.active_memories, 1);

      serveChild.kill("SIGTERM");
      const serveExit = await new Promise<number | null>((resolve) =>
        serveChild.once("close", resolve),
      );
      assert.equal(serveExit, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("C1: strictly validates Origin (403 on non-local/invalid) and MCP-Protocol-Version (400 on unsupported)", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const started = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const pingBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

    try {
      // No Origin header (local CLI/Node client) -> 200 OK
      const noOrigin = await fetch(`${started.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: pingBody,
      });
      assert.equal(noOrigin.status, 200);

      // Valid local Origin headers -> 200 OK
      for (const origin of [
        "http://localhost:3000",
        "http://127.0.0.1:1940",
        "https://localhost",
        "http://[::1]:8080",
      ]) {
        const res = await fetch(`${started.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", origin },
          body: pingBody,
        });
        assert.equal(res.status, 200, `expected local origin ${origin} to be allowed`);
      }

      // Invalid / non-local Origin headers -> 403 Forbidden (on both POST and DELETE)
      for (const badOrigin of [
        "https://evil.example",
        "http://localhost.evil.com",
        "null",
        "file:///etc/passwd",
        "http://127.0.0.1:1940/path",
        "not-a-valid-origin",
      ]) {
        const resPost = await fetch(`${started.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: badOrigin },
          body: pingBody,
        });
        assert.equal(resPost.status, 403, `expected POST with Origin=${badOrigin} to return 403`);

        const resDel = await fetch(`${started.url}/mcp`, {
          method: "DELETE",
          headers: { origin: badOrigin },
        });
        assert.equal(resDel.status, 403, `expected DELETE with Origin=${badOrigin} to return 403`);
      }

      // Supported MCP-Protocol-Version headers -> 200 OK
      for (const ver of ["2024-11-05", "2025-03-26", "2025-06-18"]) {
        const res = await fetch(`${started.url}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "mcp-protocol-version": ver,
          },
          body: pingBody,
        });
        assert.equal(res.status, 200, `expected supported version ${ver} to return 200`);
      }

      // Unsupported MCP-Protocol-Version headers -> 400 Bad Request
      for (const badVer of ["2099-01-01", "1999-01-01", ""]) {
        const res = await fetch(`${started.url}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "mcp-protocol-version": badVer,
          },
          body: pingBody,
        });
        assert.equal(res.status, 400, `expected unsupported version "${badVer}" to return 400`);
      }
    } finally {
      await started.close();
      store.close();
    }
  });

  it("C2: mcp-stdio HTTP proxy sets Accept, forwards single handshake, tracks MCP-Protocol-Version, and handles empty 202 + SSE", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const innerServer = createHttpServer(store);

    interface ObservedCall {
      accept: string | undefined;
      protocolVersion: string | undefined;
      method: string | undefined;
    }
    const observed: ObservedCall[] = [];

    // Spy HTTP wrapper around the real LiteMem HTTP server
    const spyServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks);
      const parsed = JSON.parse(raw.toString("utf8")) as { method?: string };
      observed.push({
        accept: req.headers.accept,
        protocolVersion:
          typeof req.headers["mcp-protocol-version"] === "string"
            ? req.headers["mcp-protocol-version"]
            : undefined,
        method: parsed.method,
      });

      // Forward to inner LiteMem HTTP server
      const innerAddr = innerServer.address() as AddressInfo;
      const upstream = await fetch(`http://127.0.0.1:${innerAddr.port}${req.url}`, {
        method: req.method,
        headers: {
          "content-type": "application/json",
          ...(req.headers["mcp-protocol-version"]
            ? { "mcp-protocol-version": String(req.headers["mcp-protocol-version"]) }
            : {}),
        },
        body: raw,
      });

      // For `ping`, return text/event-stream to verify SSE response handling too
      const bodyText = await upstream.text();
      if (parsed.method === "ping") {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.end(`event: message\ndata: ${bodyText}\n\n`);
        return;
      }

      const headers: Record<string, string> = {};
      const ct = upstream.headers.get("content-type");
      if (ct) headers["content-type"] = ct;
      res.writeHead(upstream.status, headers);
      res.end(bodyText);
    });

    await new Promise<void>((resolve) => innerServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => spyServer.listen(0, "127.0.0.1", resolve));
    const spyPort = (spyServer.address() as AddressInfo).port;

    try {
      const input = new PassThrough();
      const output = new PassThrough();
      let collected = "";
      output.on("data", (chunk: Buffer) => {
        collected += chunk.toString("utf8");
      });

      const done = runMcpStdio({
        proxyUrl: `http://127.0.0.1:${spyPort}/mcp`,
        input,
        output,
      });

      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", clientInfo: { name: "stdio-client" } },
        })}\n`,
      );
      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`);
      input.end();

      await done;

      // Exact 4 upstream calls — zero duplicate initialize
      assert.deepEqual(
        observed.map((o) => o.method),
        ["initialize", "notifications/initialized", "tools/list", "ping"],
      );
      for (const call of observed) {
        assert.equal(call.accept, "application/json, text/event-stream");
      }
      assert.equal(observed[0]!.protocolVersion, undefined);
      assert.equal(observed[1]!.protocolVersion, "2025-03-26");
      assert.equal(observed[2]!.protocolVersion, "2025-03-26");
      assert.equal(observed[3]!.protocolVersion, "2025-03-26");

      // Empty 202 for notifications/initialized writes nothing -> exactly 3 stdout JSON lines
      const lines = collected
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> });
      assert.equal(lines.length, 3);
      assert.deepEqual(
        lines.map((l) => l.id),
        [1, 2, 3],
      );
      assert.equal(lines[0]!.result.protocolVersion, "2025-03-26");
      assert.deepEqual(lines[2]!.result, {});
    } finally {
      await new Promise<void>((resolve) => spyServer.close(() => resolve()));
      await new Promise<void>((resolve) => innerServer.close(() => resolve()));
      store.close();
    }
  });

  it("serves direct REST CRUD endpoints (/v1/search, /v1/memories, PATCH/DELETE /v1/memories/:id) alongside /mcp", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { baseUrl: "" } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    try {
      // Create two memories via POST /v1/memories
      const c1 = await postJson<{ status: string; memory: { id: string; source_session: string } }>(
        `${srv.url}/v1/memories`,
        {
          kind: "fact",
          scope: "global",
          title: "REST primary fact",
          content: "Primary endpoint runs on port 1940.",
          source_session: "sess-1",
          force: true,
        },
      );
      assert.equal(c1.status, 200);
      assert.equal(c1.data?.status, "created");
      const id1 = c1.data!.memory.id;

      const c2 = await postJson<{ status: string; memory: { id: string } }>(
        `${srv.url}/v1/memories`,
        {
          kind: "fact",
          scope: "global",
          title: "REST duplicate fact",
          content: "Duplicate endpoint port note.",
          source_session: "sess-1",
          force: true,
        },
      );
      assert.equal(c2.status, 200);
      const id2 = c2.data!.memory.id;

      // Search via POST /v1/search
      const s = await postJson<{ results: Array<{ memory: { id: string } }> }>(
        `${srv.url}/v1/search`,
        { query: "port 1940" },
      );
      assert.equal(s.status, 200);
      assert.ok(s.data!.results.some((r) => r.memory.id === id1));

      // Update & atomic supersede via PATCH /v1/memories/:id
      const patchRes = await fetch(`${srv.url}/v1/memories/${encodeURIComponent(id1)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: "Primary endpoint runs on 127.0.0.1:1940.",
          replaces: [id2],
          source_session: "sess-2",
        }),
      });
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()) as {
        status: string;
        superseded_ids: string[];
        memory: { source_session: string };
      };
      assert.equal(patched.status, "updated");
      assert.deepEqual(patched.superseded_ids, [id2]);
      assert.equal(patched.memory.source_session, "sess-2");

      // Delete via DELETE /v1/memories/:id
      const delRes = await fetch(`${srv.url}/v1/memories/${encodeURIComponent(id1)}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "obsolete", source_session: "sess-3" }),
      });
      assert.equal(delRes.status, 200);
      const deleted = (await delRes.json()) as { status: string; id: string };
      assert.equal(deleted.status, "deleted");
      assert.equal(deleted.id, id1);

      // 405 on invalid method, 404 on unknown memory id
      const badMethod = await fetch(`${srv.url}/v1/search`, { method: "GET" });
      assert.equal(badMethod.status, 405);
      const notFound = await fetch(`${srv.url}/v1/memories/mem_does_not_exist`, {
        method: "DELETE",
      });
      assert.equal(notFound.status, 404);
    } finally {
      await srv.close();
      store.close();
    }
  });

  it("enforces exclusive Writer Lease (FIFO handoff, TTL expiry, renew, auto-renew header, disconnect cleanup, non-blocking readers)", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const leaseManager = new WriterLeaseManager({ minTtlMs: 40 });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0, leaseManager });

    try {
      // Seed one memory so readers have real data to read while lease is held
      await store.create({
        kind: "preference",
        scope: "global",
        title: "Lease concurrency test pref",
        keywords: "lease reader nonblocking",
        content: "Readers must remain non-blocking while a writer holds the exclusive Writer Lease.",
        force: true,
      });

      // 1. Writer 1 acquires immediately
      const acq1 = await postJson<{
        acquired: true;
        token: string;
        owner: string;
        expires_at: number;
      }>(`${srv.url}/v1/writer-lease/acquire`, {
        owner: "writer-1",
        ttl_ms: 500,
        wait_ms: 500,
      });
      assert.equal(acq1.status, 200);
      assert.equal(acq1.data!.acquired, true);
      assert.equal(acq1.data!.owner, "writer-1");
      const token1 = acq1.data!.token;

      // 2. Concurrent readers stay 100% non-blocking while Writer 1 holds the lease!
      const [hRes, bRes, rRes, sRes] = await Promise.all([
        fetch(`${srv.url}/v1/health`),
        postJson<BootstrapResponse>(`${srv.url}/v1/bootstrap`, { scope: "global" }),
        postJson<RecallResponse>(`${srv.url}/v1/recall`, {
          query: "lease reader nonblocking",
          scope: "global",
        }),
        postJson<{ results: unknown[] }>(`${srv.url}/v1/search`, {
          query: "lease reader nonblocking",
        }),
      ]);
      assert.equal(hRes.status, 200);
      assert.equal(bRes.status, 200);
      assert.equal(rRes.status, 200);
      assert.equal(sRes.status, 200);
      assert.equal(rRes.data!.results.length, 1);

      // 3. Zero-wait contender gets 409 LEASE_BUSY immediately
      const busy = await postJson<{
        error: string;
        acquired: boolean;
        holder_owner: string;
      }>(`${srv.url}/v1/writer-lease/acquire`, {
        owner: "impatient",
        ttl_ms: 200,
        wait_ms: 0,
      });
      assert.equal(busy.status, 409);
      assert.equal(busy.data!.error, "LEASE_BUSY");
      assert.equal(busy.data!.acquired, false);
      assert.equal(busy.data!.holder_owner, "writer-1");

      // 4. Explicit renew + X-LiteMem-Writer-Lease auto-renew extend expires_at
      const expBefore = acq1.data!.expires_at;
      await new Promise((r) => setTimeout(r, 20));
      const renewed = await postJson<{ ok: true; expires_at: number }>(
        `${srv.url}/v1/writer-lease/${encodeURIComponent(token1)}/renew`,
        { ttl_ms: 600 },
      );
      assert.equal(renewed.status, 200);
      assert.ok(renewed.data!.expires_at > expBefore);

      const badRenew = await postJson<{ error: string }>(
        `${srv.url}/v1/writer-lease/lease_nonexistent/renew`,
        {},
      );
      assert.equal(badRenew.status, 404);
      assert.equal(badRenew.data!.error, "LEASE_NOT_FOUND");

      await new Promise((r) => setTimeout(r, 20));
      const expBeforeHeader = leaseManager.status().expires_at!;
      const autoRenewSearch = await fetch(`${srv.url}/v1/search`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-litemem-writer-lease": token1,
        },
        body: JSON.stringify({ query: "lease" }),
      });
      assert.equal(autoRenewSearch.status, 200);
      assert.ok(leaseManager.status().expires_at! > expBeforeHeader);

      // 5. Strict FIFO handoff + dead-socket disconnect cleanup (Writer 2 disconnects, Writer 3 & 4 queue)
      const order: string[] = [];

      const disconnectCtrl = new AbortController();
      const deadWaiterP = fetch(`${srv.url}/v1/writer-lease/acquire`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ owner: "dead-waiter-2", ttl_ms: 500, wait_ms: 5000 }),
        signal: disconnectCtrl.signal,
      }).catch((err: unknown) => err);

      // Wait until dead-waiter-2 is registered in the FIFO queue
      for (let i = 0; i < 40 && leaseManager.status().waiters < 1; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(leaseManager.status().waiters, 1);

      const w3P = postJson<{ acquired: true; token: string; owner: string }>(
        `${srv.url}/v1/writer-lease/acquire`,
        { owner: "writer-3", ttl_ms: 500, wait_ms: 5000 },
      ).then((r) => {
        order.push("writer-3");
        return r;
      });
      for (let i = 0; i < 40 && leaseManager.status().waiters < 2; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }

      const w4P = postJson<{ acquired: true; token: string; owner: string }>(
        `${srv.url}/v1/writer-lease/acquire`,
        { owner: "writer-4", ttl_ms: 500, wait_ms: 5000 },
      ).then((r) => {
        order.push("writer-4");
        return r;
      });
      for (let i = 0; i < 40 && leaseManager.status().waiters < 3; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(leaseManager.status().waiters, 3);

      // Abort dead-waiter-2 BEFORE Writer 1 releases -> server must remove it cleanly!
      disconnectCtrl.abort();
      await deadWaiterP;
      for (let i = 0; i < 40 && leaseManager.status().waiters > 2; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(leaseManager.status().waiters, 2, "Disconnected waiter must be pruned before release");

      // Release Writer 1 -> Writer 3 acquires IMMEDIATELY (dead-waiter-2 never steals lease)
      const rel1 = await fetch(`${srv.url}/v1/writer-lease/${encodeURIComponent(token1)}`, {
        method: "DELETE",
      });
      assert.equal(rel1.status, 200);
      assert.deepEqual(await rel1.json(), { released: true });

      const acq3 = await w3P;
      assert.equal(acq3.status, 200);
      assert.equal(acq3.data!.owner, "writer-3");
      assert.deepEqual(order, ["writer-3"]);

      // Release Writer 3 -> Writer 4 acquires next (strict FIFO)
      await fetch(`${srv.url}/v1/writer-lease/${encodeURIComponent(acq3.data!.token)}`, {
        method: "DELETE",
      });
      const acq4 = await w4P;
      assert.equal(acq4.status, 200);
      assert.equal(acq4.data!.owner, "writer-4");
      assert.deepEqual(order, ["writer-3", "writer-4"]);

      await fetch(`${srv.url}/v1/writer-lease/${encodeURIComponent(acq4.data!.token)}`, {
        method: "DELETE",
      });
      assert.equal(leaseManager.status().held, false);

      // 6. TTL auto-expiry automatically hands lease to waiting Writer B without explicit release
      const shortLease = await postJson<{ acquired: true; token: string }>(
        `${srv.url}/v1/writer-lease/acquire`,
        { owner: "short-holder", ttl_ms: 50, wait_ms: 100 },
      );
      assert.equal(shortLease.status, 200);

      const afterExpiry = await postJson<{ acquired: true; token: string; owner: string }>(
        `${srv.url}/v1/writer-lease/acquire`,
        { owner: "post-expiry-writer", ttl_ms: 200, wait_ms: 1000 },
      );
      assert.equal(afterExpiry.status, 200);
      assert.equal(afterExpiry.data!.owner, "post-expiry-writer");
      assert.notEqual(afterExpiry.data!.token, shortLease.data!.token);

      await fetch(`${srv.url}/v1/writer-lease/${encodeURIComponent(afterExpiry.data!.token)}`, {
        method: "DELETE",
      });
    } finally {
      await srv.close();
      store.close();
    }
  });

  it("enforces expected_updated_at CAS returning 409 CONFLICT with latest 'current' record on both REST and MCP", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      // Create memory via REST
      const created = await postJson<{
        status: string;
        memory: { id: string; updated_at: number; content: string };
      }>(`${srv.url}/v1/memories`, {
        kind: "fact",
        scope: "global",
        title: "REST+MCP CAS memory",
        content: "Version 0",
        force: true,
      });
      assert.equal(created.status, 200);
      const id = created.data!.memory.id;
      const v0 = created.data!.memory.updated_at;

      // 1. REST PATCH with matching expected_updated_at succeeds -> v1
      const patchOk = await fetch(`${srv.url}/v1/memories/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "Version 1 via REST", expected_updated_at: v0 }),
      });
      assert.equal(patchOk.status, 200);
      const v1 = ((await patchOk.json()) as { memory: { updated_at: number } }).memory.updated_at;
      assert.ok(v1 > v0);

      // 2. REST PATCH with stale v0 -> 409 CONFLICT with latest 'current'
      const patchStale = await fetch(`${srv.url}/v1/memories/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "Stale REST patch", expected_updated_at: v0 }),
      });
      assert.equal(patchStale.status, 409);
      const patchStaleBody = (await patchStale.json()) as {
        error: string;
        current: { id: string; updated_at: number; content: string };
      };
      assert.equal(patchStaleBody.error, "CONFLICT");
      assert.equal(patchStaleBody.current.id, id);
      assert.equal(patchStaleBody.current.updated_at, v1);
      assert.equal(patchStaleBody.current.content, "Version 1 via REST");

      // 3. REST DELETE with stale v0 -> 409 CONFLICT with latest 'current'
      const delStale = await fetch(`${srv.url}/v1/memories/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "stale delete", expected_updated_at: v0 }),
      });
      assert.equal(delStale.status, 409);
      const delStaleBody = (await delStale.json()) as {
        error: string;
        current: { updated_at: number };
      };
      assert.equal(delStaleBody.error, "CONFLICT");
      assert.equal(delStaleBody.current.updated_at, v1);

      // 4. MCP memory_update with stale v0 -> isError=true, structuredContent.error='CONFLICT', current=v1
      const mcpStaleUpdate = await postJson<{
        result: {
          isError: boolean;
          structuredContent: {
            error: string;
            current: { id: string; updated_at: number; content: string };
          };
        };
      }>(`${srv.url}/mcp`, {
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: {
          name: "memory_update",
          arguments: { id, content: "Stale MCP update", expected_updated_at: v0 },
        },
      });
      assert.equal(mcpStaleUpdate.status, 200);
      assert.equal(mcpStaleUpdate.data!.result.isError, true);
      assert.equal(mcpStaleUpdate.data!.result.structuredContent.error, "CONFLICT");
      assert.equal(mcpStaleUpdate.data!.result.structuredContent.current.updated_at, v1);
      assert.equal(mcpStaleUpdate.data!.result.structuredContent.current.content, "Version 1 via REST");

      // 5. MCP memory_update with latest v1 -> succeeds -> v2
      const mcpOkUpdate = await postJson<{
        result: {
          isError: boolean;
          structuredContent: { status: string; memory: { updated_at: number; content: string } };
        };
      }>(`${srv.url}/mcp`, {
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: {
          name: "memory_update",
          arguments: { id, content: "Version 2 via MCP", expected_updated_at: v1 },
        },
      });
      assert.equal(mcpOkUpdate.status, 200);
      assert.equal(mcpOkUpdate.data!.result.isError, false);
      const v2 = mcpOkUpdate.data!.result.structuredContent.memory.updated_at;
      assert.ok(v2 > v1);

      // 6. MCP memory_delete with stale v1 -> isError=true, CONFLICT + current=v2
      const mcpStaleDel = await postJson<{
        result: {
          isError: boolean;
          structuredContent: { error: string; current: { updated_at: number; content: string } };
        };
      }>(`${srv.url}/mcp`, {
        jsonrpc: "2.0",
        id: 103,
        method: "tools/call",
        params: {
          name: "memory_delete",
          arguments: { id, expected_updated_at: v1 },
        },
      });
      assert.equal(mcpStaleDel.status, 200);
      assert.equal(mcpStaleDel.data!.result.isError, true);
      assert.equal(mcpStaleDel.data!.result.structuredContent.error, "CONFLICT");
      assert.equal(mcpStaleDel.data!.result.structuredContent.current.updated_at, v2);
      assert.equal(mcpStaleDel.data!.result.structuredContent.current.content, "Version 2 via MCP");

      // 7. MCP memory_delete with latest v2 -> succeeds
      const mcpOkDel = await postJson<{
        result: { isError: boolean; structuredContent: { status: string; id: string } };
      }>(`${srv.url}/mcp`, {
        jsonrpc: "2.0",
        id: 104,
        method: "tools/call",
        params: {
          name: "memory_delete",
          arguments: { id, expected_updated_at: v2 },
        },
      });
      assert.equal(mcpOkDel.status, 200);
      assert.equal(mcpOkDel.data!.result.isError, false);
      assert.equal(mcpOkDel.data!.result.structuredContent.status, "deleted");
    } finally {
      await srv.close();
      store.close();
    }
  });

  it("enforces strict Writer Lease fencing on expired tokens (pre-request & mid-embedding) while keeping lockless clients allowed", async () => {
    let onEmbedStarted: (() => void) | null = null;
    let releaseEmbed: () => void = () => {};
    const controllableEmbed: EmbeddingProvider = {
      enabled: true,
      model: "test-fence-embed",
      async embed(texts: string[]): Promise<Float32Array[]> {
        if (onEmbedStarted) {
          const notify = onEmbedStarted;
          onEmbedStarted = null;
          notify();
          await new Promise<void>((resolve) => {
            releaseEmbed = resolve;
          });
        }
        return texts.map(() => normalizeVector(new Float32Array([1, 0, 0, 0])));
      },
    };

    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      embeddingProvider: controllableEmbed,
    });
    const leaseManager = new WriterLeaseManager({ minTtlMs: 40 });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0, leaseManager });

    try {
      const seeded = await store.create({
        kind: "fact",
        scope: "global",
        title: "Fence target memory",
        content: "Original untouched content",
        force: true,
      });
      const targetId = seeded.memory!.id;

      // --- Part A: Expired Writer A token while Writer B holds lease -> 409 LEASE_EXPIRED across all routes ---
      const acqA = await postJson<{ acquired: true; token: string }>(
        `${srv.url}/v1/writer-lease/acquire`,
        { owner: "writer-A", ttl_ms: 50, wait_ms: 100 },
      );
      assert.equal(acqA.status, 200);
      const tokenA = acqA.data!.token;

      // Writer B waits for A's 50ms TTL to expire and acquires the lease
      const acqB = await postJson<{ acquired: true; token: string; owner: string }>(
        `${srv.url}/v1/writer-lease/acquire`,
        { owner: "writer-B", ttl_ms: 2000, wait_ms: 1000 },
      );
      assert.equal(acqB.status, 200);
      assert.equal(acqB.data!.owner, "writer-B");
      const tokenB = acqB.data!.token;

      // Every operation with stale tokenA MUST fail with 409 LEASE_EXPIRED and zero mutation
      const staleSearch = await fetch(`${srv.url}/v1/search`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-litemem-writer-lease": tokenA },
        body: JSON.stringify({ query: "Fence target" }),
      });
      assert.equal(staleSearch.status, 409);
      assert.equal(((await staleSearch.json()) as { error: string }).error, "LEASE_EXPIRED");

      const staleCreate = await fetch(`${srv.url}/v1/memories`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-litemem-writer-lease": tokenA },
        body: JSON.stringify({
          kind: "fact",
          scope: "global",
          title: "Zombie write from expired A",
          content: "Must never be committed.",
          force: true,
        }),
      });
      assert.equal(staleCreate.status, 409);
      assert.equal(((await staleCreate.json()) as { error: string }).error, "LEASE_EXPIRED");

      const stalePatch = await fetch(`${srv.url}/v1/memories/${encodeURIComponent(targetId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-litemem-writer-lease": tokenA },
        body: JSON.stringify({ content: "Zombie overwrite from expired A" }),
      });
      assert.equal(stalePatch.status, 409);
      assert.equal(((await stalePatch.json()) as { error: string }).error, "LEASE_EXPIRED");

      const staleDelete = await fetch(`${srv.url}/v1/memories/${encodeURIComponent(targetId)}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", "x-litemem-writer-lease": tokenA },
        body: JSON.stringify({ reason: "zombie delete" }),
      });
      assert.equal(staleDelete.status, 409);
      assert.equal(((await staleDelete.json()) as { error: string }).error, "LEASE_EXPIRED");

      const staleMcp = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-litemem-writer-lease": tokenA },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 501,
          method: "tools/call",
          params: {
            name: "memory_create",
            arguments: {
              kind: "fact",
              title: "Zombie MCP write",
              content: "Must never commit via MCP.",
              force: true,
            },
          },
        }),
      });
      assert.equal(staleMcp.status, 409);
      assert.equal(((await staleMcp.json()) as { error: string }).error, "LEASE_EXPIRED");

      // Whitespace-only explicit header is also rejected as 409 LEASE_EXPIRED
      const emptyHeaderRes = await fetch(`${srv.url}/v1/memories`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-litemem-writer-lease": "   " },
        body: JSON.stringify({ kind: "fact", title: "Empty header", content: "No", force: true }),
      });
      assert.equal(emptyHeaderRes.status, 409);
      assert.equal(((await emptyHeaderRes.json()) as { error: string }).error, "LEASE_EXPIRED");

      // Zero DB mutation from expired Writer A
      assert.equal(store.health().active_memories, 1);
      assert.equal(store.getById(targetId)?.content, "Original untouched content");

      // Current holder Writer B succeeds with 200
      const validPatchB = await fetch(`${srv.url}/v1/memories/${encodeURIComponent(targetId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-litemem-writer-lease": tokenB },
        body: JSON.stringify({ content: "Committed cleanly by Writer B" }),
      });
      assert.equal(validPatchB.status, 200);
      assert.equal(store.getById(targetId)?.content, "Committed cleanly by Writer B");

      // Lockless external client (no X-LiteMem-Writer-Lease header) remains allowed
      const locklessCreate = await postJson<{ status: string; memory: { id: string } }>(
        `${srv.url}/v1/memories`,
        {
          kind: "fact",
          scope: "global",
          title: "Lockless external client fact",
          content: "Headerless clients continue working with CAS.",
          force: true,
        },
      );
      assert.equal(locklessCreate.status, 200);
      assert.equal(locklessCreate.data!.status, "created");

      await fetch(`${srv.url}/v1/writer-lease/${encodeURIComponent(tokenB)}`, { method: "DELETE" });

      // --- Part B: Lease expires MID-EMBEDDING inside store.create and store.update -> 409 LEASE_EXPIRED + zero mutation ---
      const activeBeforeMidEmbed = store.health().active_memories;
      const acqMid1 = await postJson<{ acquired: true; token: string }>(
        `${srv.url}/v1/writer-lease/acquire`,
        { owner: "writer-mid-create", ttl_ms: 50, wait_ms: 100 },
      );
      assert.equal(acqMid1.status, 200);
      const tokenMid1 = acqMid1.data!.token;

      const embedStartedCreate = new Promise<void>((resolve) => {
        onEmbedStarted = resolve;
      });
      const pendingCreate = fetch(`${srv.url}/v1/memories`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-litemem-writer-lease": tokenMid1 },
        body: JSON.stringify({
          kind: "fact",
          scope: "global",
          title: "Mid-embed expired create",
          content: "Must be fenced off after embedSafe completes.",
          force: true,
        }),
      });
      await embedStartedCreate;

      // While embedSafe is paused, Writer B takes over after tokenMid1 expires
      const acqTakeover1 = await postJson<{ acquired: true; token: string; owner: string }>(
        `${srv.url}/v1/writer-lease/acquire`,
        { owner: "writer-takeover-1", ttl_ms: 2000, wait_ms: 1000 },
      );
      assert.equal(acqTakeover1.status, 200);
      assert.equal(acqTakeover1.data!.owner, "writer-takeover-1");

      // Unblock embedSafe -> pre-commit fence inside BEGIN IMMEDIATE rejects with 409 LEASE_EXPIRED
      releaseEmbed!();
      const midCreateRes = await pendingCreate;
      assert.equal(midCreateRes.status, 409);
      assert.equal(((await midCreateRes.json()) as { error: string }).error, "LEASE_EXPIRED");
      assert.equal(store.health().active_memories, activeBeforeMidEmbed);
      assert.equal(store.vectorCache.size, activeBeforeMidEmbed);

      await fetch(`${srv.url}/v1/writer-lease/${encodeURIComponent(acqTakeover1.data!.token)}`, {
        method: "DELETE",
      });

      // Same mid-embedding fence check for PATCH /v1/memories/:id
      const acqMid2 = await postJson<{ acquired: true; token: string }>(
        `${srv.url}/v1/writer-lease/acquire`,
        { owner: "writer-mid-update", ttl_ms: 50, wait_ms: 100 },
      );
      assert.equal(acqMid2.status, 200);
      const tokenMid2 = acqMid2.data!.token;

      const embedStartedUpdate = new Promise<void>((resolve) => {
        onEmbedStarted = resolve;
      });
      const pendingPatch = fetch(`${srv.url}/v1/memories/${encodeURIComponent(targetId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-litemem-writer-lease": tokenMid2 },
        body: JSON.stringify({ content: "Mid-embed stale overwrite" }),
      });
      await embedStartedUpdate;

      const acqTakeover2 = await postJson<{ acquired: true; token: string }>(
        `${srv.url}/v1/writer-lease/acquire`,
        { owner: "writer-takeover-2", ttl_ms: 2000, wait_ms: 1000 },
      );
      assert.equal(acqTakeover2.status, 200);

      releaseEmbed!();
      const midPatchRes = await pendingPatch;
      assert.equal(midPatchRes.status, 409);
      assert.equal(((await midPatchRes.json()) as { error: string }).error, "LEASE_EXPIRED");
      assert.equal(store.getById(targetId)?.content, "Committed cleanly by Writer B");

      await fetch(`${srv.url}/v1/writer-lease/${encodeURIComponent(acqTakeover2.data!.token)}`, {
        method: "DELETE",
      });
    } finally {
      releaseEmbed();
      await srv.close();
      store.close();
    }
  });

  it("supports kind='skill' end-to-end over HTTP (/v1/search, /v1/recall, GET /v1/memories/:id), MCP (memory_get + updated schemas), and CLI (list --kind skill)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-skill-http-"));
    const dbPath = path.join(dir, "skill.db");
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new TopicEmbeddingProvider(),
    });
    const started = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      // 1. Verify MCP tools/list schemas include "skill" and memory_get
      const listRes = await postJson<{
        result: {
          tools: Array<{
            name: string;
            description: string;
            inputSchema: { properties?: Record<string, Record<string, unknown>> };
          }>;
        };
      }>(`${started.url}/mcp`, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      assert.equal(listRes.status, 200);
      const tools = new Map(listRes.data!.result.tools.map((t) => [t.name, t]));
      assert.ok(tools.has("memory_get"));
      assert.ok(tools.get("memory_search")!.description.includes("content_mode"));
      assert.ok(tools.get("memory_search")!.description.includes("memory_get"));
      assert.deepEqual(
        (tools.get("memory_search")!.inputSchema.properties!.kinds as { items: { enum: string[] } })
          .items.enum,
        ["preference", "experience", "fact", "skill"],
      );
      assert.deepEqual(
        (tools.get("memory_create")!.inputSchema.properties!.kind as { enum: string[] }).enum,
        ["preference", "experience", "fact", "skill"],
      );
      assert.deepEqual(
        (tools.get("memory_update")!.inputSchema.properties!.kind as { enum: string[] }).enum,
        ["preference", "experience", "fact", "skill"],
      );
      const expectedDbSiblingPlaceholder = `${path.join(dir, "skill-assets")}/<skill-slug>/`;
      for (const toolName of ["memory_create", "memory_update"] as const) {
        const contentProp = tools.get(toolName)!.inputSchema.properties!.content as {
          description?: string;
        };
        assert.ok(
          contentProp?.description,
          `MCP ${toolName}.content must document skill external script path convention`,
        );
        assert.ok(
          contentProp.description.includes(expectedDbSiblingPlaceholder),
          `MCP ${toolName}.content must dynamically advertise dbPath sibling ${expectedDbSiblingPlaceholder}`,
        );
        assert.ok(!contentProp.description.includes("~/.local/share/litemem/skill-assets"));
        assert.match(contentProp.description, /never \/tmp/i);

        // Static default MCP_TOOLS still advertises portable ~/.local/share/litemem/skill-assets/<skill-slug>/
        const defaultContentProp = (
          MCP_TOOLS.find((t) => t.name === toolName)!.inputSchema.properties as Record<
            string,
            { description?: string }
          >
        )["content"];
        assert.match(
          defaultContentProp?.description ?? "",
          /~\/\.local\/share\/litemem\/skill-assets\/<skill-slug>\//u,
        );
      }

      // Dynamic skill-assets path helper: env override, dbPath sibling, XDG_DATA_HOME, and homedir default
      const xdgDefault = path.join(os.homedir(), ".local", "share", "litemem", "skill-assets");
      assert.equal(resolveDefaultSkillAssetsDir({}), xdgDefault);
      assert.equal(
        resolveDefaultSkillAssetsDir({ XDG_DATA_HOME: "/xdg/data" }),
        path.join("/xdg/data", "litemem", "skill-assets"),
      );
      assert.equal(
        resolveDefaultSkillAssetsDir({ LITEMEM_DB_PATH: "/data/litemem/memory.sqlite" }),
        path.join("/data/litemem", "skill-assets"),
      );
      assert.equal(
        resolveDefaultSkillAssetsDir({
          LITEMEM_SKILL_ASSETS_DIR: "/override/skill-assets",
          LITEMEM_DB_PATH: "/data/litemem/memory.sqlite",
          XDG_DATA_HOME: "/xdg/data",
        }),
        "/override/skill-assets",
      );
      assert.equal(
        resolveConfig({ skillAssetsDir: "/explicit/skill-assets" }, { LITEMEM_SKILL_ASSETS_DIR: "/env/ignored" })
          .skillAssetsDir,
        "/explicit/skill-assets",
      );

      // 2. Create a long skill SOP (>320 chars) via MCP memory_create
      const fullSkillContent = [
        "# LiteMem SQLite Recovery Runbook",
        "Complete operator runbook for recovering LiteMem SQLite WAL databases cleanly without losing revisions.",
        "",
        "## Pre-Recovery Snapshot",
        "Always copy memory.sqlite, memory.sqlite-wal, and memory.sqlite-shm to a timestamped backup directory first.",
        "",
        "## Integrity Verification",
        "Run `PRAGMA integrity_check;` and `PRAGMA foreign_key_check;` before restarting the HTTP server.",
        "",
        "## Reindex & Smoke Test",
        "Execute `litemem reindex --force` and confirm `/v1/health` reports active_embeddings === active_memories.",
      ].join("\n");
      assert.ok(fullSkillContent.length > 320);

      const createRes = await postJson<{
        result: { isError: boolean; structuredContent: { status: string; memory: { id: string; content: string } } };
      }>(`${started.url}/mcp`, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "memory_create",
          arguments: {
            kind: "skill",
            scope: "repo:litemem",
            pinned: true,
            origin: "user",
            title: "LiteMem SQLite Recovery Runbook",
            applies_when: "recovering LiteMem SQLite WAL databases",
            keywords: "litemem sqlite wal recovery integrity_check",
            content: fullSkillContent,
          },
        },
      });
      assert.equal(createRes.status, 200);
      assert.equal(createRes.data!.result.isError, false);
      const skillId = createRes.data!.result.structuredContent.memory.id;

      // 3. MCP memory_search returns summary projection (content_mode='summary', truncated=true, sections, total_chars)
      const mcpSearch = await postJson<{
        result: {
          isError: boolean;
          structuredContent: {
            results: Array<{
              memory: { id: string; content: string };
              content_mode: string;
              truncated: boolean;
              total_chars?: number;
              sections?: string[];
            }>;
          };
        };
      }>(`${started.url}/mcp`, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: {
            query: "LiteMem SQLite WAL recovery",
            scope: "repo:litemem",
            kinds: ["skill"],
          },
        },
      });
      assert.equal(mcpSearch.status, 200);
      assert.equal(mcpSearch.data!.result.isError, false);
      const searchItem = mcpSearch.data!.result.structuredContent.results[0]!;
      assert.equal(searchItem.memory.id, skillId);
      assert.equal(searchItem.content_mode, "summary");
      assert.equal(searchItem.truncated, true);
      assert.equal(searchItem.total_chars, fullSkillContent.length);
      assert.deepEqual(searchItem.sections, [
        "LiteMem SQLite Recovery Runbook",
        "Pre-Recovery Snapshot",
        "Integrity Verification",
        "Reindex & Smoke Test",
      ]);
      assert.ok(searchItem.memory.content.length <= 320);

      // 4. HTTP POST /v1/recall also returns explicit summary projection
      const httpRecall = await postJson<RecallResponse>(`${started.url}/v1/recall`, {
        query: "LiteMem SQLite WAL recovery integrity_check",
        scope: "repo:litemem",
      });
      assert.equal(httpRecall.status, 200);
      const recallItem = httpRecall.data!.results.find((r) => r.memory.id === skillId);
      assert.ok(recallItem);
      assert.equal(recallItem.content_mode, "summary");
      assert.equal(recallItem.truncated, true);
      assert.equal(recallItem.total_chars, fullSkillContent.length);
      assert.ok(recallItem.memory.content.length <= 320);

      // 5. MCP memory_get returns 100% full untruncated content
      const mcpGet = await postJson<{
        result: { isError: boolean; structuredContent: { memory: { id: string; content: string } } };
      }>(`${started.url}/mcp`, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "memory_get",
          arguments: { id: skillId },
        },
      });
      assert.equal(mcpGet.status, 200);
      assert.equal(mcpGet.data!.result.isError, false);
      assert.equal(mcpGet.data!.result.structuredContent.memory.id, skillId);
      assert.equal(mcpGet.data!.result.structuredContent.memory.content, fullSkillContent);

      // 6. MCP memory_get with nonexistent ID returns isError: true NOT_FOUND
      const mcpGetMissing = await postJson<{
        result: { isError: boolean; structuredContent: { error: string } };
      }>(`${started.url}/mcp`, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "memory_get",
          arguments: { id: "nonexistent_skill_id" },
        },
      });
      assert.equal(mcpGetMissing.status, 200);
      assert.equal(mcpGetMissing.data!.result.isError, true);
      assert.equal(mcpGetMissing.data!.result.structuredContent.error, "NOT_FOUND");

      // 7. HTTP GET /v1/memories/:id returns 100% full untruncated content
      const httpGet = await fetch(`${started.url}/v1/memories/${encodeURIComponent(skillId)}`);
      assert.equal(httpGet.status, 200);
      const httpGetBody = (await httpGet.json()) as { memory: { content: string } };
      assert.equal(httpGetBody.memory.content, fullSkillContent);

      // 8. CLI `list --kind skill --json` works cleanly
      const cliOut = execFileSync(
        process.execPath,
        [CLI_PATH, "list", "--db", dbPath, "--no-embedding", "--kind", "skill", "--json"],
        { encoding: "utf8" },
      );
      const parsedCli = JSON.parse(cliOut) as { total: number; items: Array<{ id: string; kind: string }> };
      assert.equal(parsedCli.total, 1);
      assert.equal(parsedCli.items[0]!.id, skillId);
      assert.equal(parsedCli.items[0]!.kind, "skill");

      // 9. MCP memory_get on a deleted skill returns { found: false, status: "deleted", memory: null } safely
      await store.delete({ id: skillId, reason: "obsolete runbook" });
      const mcpGetDeleted = await postJson<{
        result: {
          isError: boolean;
          structuredContent: { found: boolean; status: string; memory: unknown };
        };
      }>(`${started.url}/mcp`, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "memory_get",
          arguments: { id: skillId },
        },
      });
      assert.equal(mcpGetDeleted.status, 200);
      assert.equal(mcpGetDeleted.data!.result.isError, false);
      assert.equal(mcpGetDeleted.data!.result.structuredContent.found, false);
      assert.equal(mcpGetDeleted.data!.result.structuredContent.status, "deleted");
      assert.equal(mcpGetDeleted.data!.result.structuredContent.memory, null);
    } finally {
      await started.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("propagates LITEMEM_SKILL_ASSETS_DIR override into live HTTP MCP tools/list schemas", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-mcp-assets-override-"));
    const dbPath = path.join(dir, "memory.sqlite");
    const customAssetsDir = "/opt/custom-assets";
    const resolvedCfg = resolveConfig(
      { dbPath },
      { LITEMEM_SKILL_ASSETS_DIR: `${customAssetsDir}/` },
    );
    assert.equal(
      formatSkillAssetsPlaceholder(resolvedCfg.skillAssetsDir),
      "/opt/custom-assets/<skill-slug>/",
    );

    const store = new MemoryStore({
      config: resolvedCfg,
      embeddingProvider: new TopicEmbeddingProvider(),
    });
    const started = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      const listRes = await postJson<{
        result: {
          tools: Array<{
            name: string;
            inputSchema: { properties?: Record<string, { description?: string }> };
          }>;
        };
      }>(`${started.url}/mcp`, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      assert.equal(listRes.status, 200);
      const tools = new Map(listRes.data!.result.tools.map((t) => [t.name, t]));
      for (const toolName of ["memory_create", "memory_update"] as const) {
        const desc = tools.get(toolName)!.inputSchema.properties!.content?.description ?? "";
        assert.ok(
          desc.includes("/opt/custom-assets/<skill-slug>/"),
          `Live MCP ${toolName} must advertise /opt/custom-assets/<skill-slug>/`,
        );
        assert.ok(!desc.includes("~/.local/share/litemem/skill-assets"));
        assert.match(desc, /never \/tmp/i);
      }
    } finally {
      await started.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tracks recall hits over HTTP (/v1/recall, /v1/usage-hits, ?track_hit=1) and MCP (memory_get) without inflating on bootstrap/search/default GET or breaking CAS", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      embeddingProvider: new TopicEmbeddingProvider(),
    });
    const started = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      const created = await store.create({
        kind: "experience",
        scope: "repo:litemem",
        title: "SQLite WAL usage tracking note",
        applies_when: "working with SQLite WAL",
        content: "Keep WAL mode enabled and use write-behind recall counters.",
        keywords: "sqlite wal litemem",
        force: true,
      });
      const id = created.memory!.id;
      const initialUpdatedAt = created.memory!.updated_at;

      // Default GET /v1/memories/:id, POST /v1/search, POST /v1/bootstrap MUST NOT inflate recall_count
      const plainGet = await fetch(`${started.url}/v1/memories/${encodeURIComponent(id)}`);
      assert.equal(plainGet.status, 200);
      assert.equal(((await plainGet.json()) as { memory: MemoryRecord }).memory.recall_count, 0);

      await postJson(`${started.url}/v1/bootstrap`, { scope: "repo:litemem" });
      await postJson(`${started.url}/v1/search`, { query: "SQLite WAL", scope: "repo:litemem" });
      assert.equal(store.getById(id)!.recall_count, 0);

      // GET /v1/memories/:id?track_hit=1 increments by 1
      const trackedGet = await fetch(`${started.url}/v1/memories/${encodeURIComponent(id)}?track_hit=1`);
      assert.equal(trackedGet.status, 200);
      const trackedMem = ((await trackedGet.json()) as { memory: MemoryRecord }).memory;
      assert.equal(trackedMem.recall_count, 1);
      assert.equal(trackedMem.updated_at, initialUpdatedAt);

      // POST /v1/recall increments by 1 -> 2
      const recallRes = await postJson<RecallResponse>(`${started.url}/v1/recall`, {
        query: "SQLite WAL litemem",
        scope: "repo:litemem",
      });
      assert.equal(recallRes.status, 200);
      assert.equal(recallRes.data!.results[0]!.memory.id, id);
      assert.equal(recallRes.data!.results[0]!.memory.recall_count, 2);

      // POST /v1/usage-hits increments by 1 -> 3 and validates max 50 IDs
      const hitRes = await postJson<{ recorded: number }>(`${started.url}/v1/usage-hits`, {
        ids: [id],
      });
      assert.equal(hitRes.status, 200);
      assert.equal(hitRes.data!.recorded, 1);
      assert.equal(store.getById(id)!.recall_count, 3);

      const tooManyRes = await postJson<{ error: string }>(`${started.url}/v1/usage-hits`, {
        ids: Array.from({ length: 51 }, (_, i) => `id_${i}`),
      });
      assert.equal(tooManyRes.status, 400);
      assert.equal(tooManyRes.data!.error, "VALIDATION_ERROR");

      // MCP memory_get increments by 1 -> 4 without changing updated_at
      const mcpGet = await postJson<{
        result: { isError: boolean; structuredContent: { found: boolean; memory: MemoryRecord } };
      }>(`${started.url}/mcp`, {
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: { name: "memory_get", arguments: { id } },
      });
      assert.equal(mcpGet.status, 200);
      assert.equal(mcpGet.data!.result.isError, false);
      assert.equal(mcpGet.data!.result.structuredContent.found, true);
      assert.equal(mcpGet.data!.result.structuredContent.memory.recall_count, 4);
      assert.equal(mcpGet.data!.result.structuredContent.memory.updated_at, initialUpdatedAt);

      // Flush and prove CAS PATCH with initialUpdatedAt still succeeds!
      await store.flushUsageHits();
      const patchRes = await fetch(`${started.url}/v1/memories/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expected_updated_at: initialUpdatedAt,
          content: "Updated WAL content after 4 tracked hits.",
        }),
      });
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()) as { status: string; memory: MemoryRecord };
      assert.equal(patched.status, "updated");
      assert.equal(patched.memory.recall_count, 4);
    } finally {
      await started.close();
      store.close();
    }
  });

  it("exposes GET /v1/doctor, POST /v1/memories/:id/restore, and CLI doctor + restore commands", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-doctor-restore-cli-"));
    const dbPath = path.join(dir, "litemem.db");
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new TopicEmbeddingProvider(),
    });
    const started = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      const mDel = await store.create({
        kind: "fact",
        scope: "repo:litemem",
        title: "SQLite deleted fact",
        content: "SQLite WAL deleted fact body.",
        keywords: "sqlite wal deletedfact",
        force: true,
      });
      const mSup = await store.create({
        kind: "experience",
        scope: "repo:litemem",
        title: "Logging superseded exp",
        content: "Logging superseded experience body.",
        keywords: "logging supersededexp",
        force: true,
      });
      const mKeep = await store.create({
        kind: "experience",
        scope: "repo:litemem",
        title: "Gripper replacement winner",
        content: "MuJoCo gripper replacement winner body.",
        keywords: "gripper winner",
        force: true,
      });
      const mStale = await store.create({
        kind: "fact",
        scope: "global",
        title: "Very old stale fact",
        content: "Legacy port 9090 fact.",
        force: true,
      });

      // Backdate mStale to 120 days ago so doctor flags it as cold_stale_facts
      const oldTs = Date.now() - 120 * 86_400_000;
      store.db
        .prepare("UPDATE memories SET created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
        .run(oldTs, oldTs, oldTs, mStale.memory!.id);

      // Delete mDel and supersede mSup via mKeep
      await store.delete({ id: mDel.memory!.id, reason: "temp delete" });
      await store.update({
        id: mKeep.memory!.id,
        content: "MuJoCo gripper replacement winner updated.",
        replaces: [mSup.memory!.id],
        reason: "merged",
      });

      // 1. GET /v1/doctor
      const badDoctor = await fetch(`${started.url}/v1/doctor?stale_fact_days=abc`);
      assert.equal(badDoctor.status, 400);
      const wrongMethodDoctor = await fetch(`${started.url}/v1/doctor`, { method: "POST" });
      assert.equal(wrongMethodDoctor.status, 405);

      const doctorRes = await fetch(`${started.url}/v1/doctor`);
      assert.equal(doctorRes.status, 200);
      const report = (await doctorRes.json()) as DoctorReport;
      assert.equal(report.summary.total_active, 2);
      assert.equal(report.needs_consolidation, true);
      assert.deepEqual(
        report.cold_stale_facts.map((f) => f.memory.id),
        [mStale.memory!.id],
      );

      // 2. POST /v1/memories/:id/restore restores deleted memory over HTTP
      const restoreRes = await postJson<RestoreResponse>(
        `${started.url}/v1/memories/${encodeURIComponent(mDel.memory!.id)}/restore`,
        { reason: "restored via http" },
      );
      assert.equal(restoreRes.status, 200);
      assert.equal(restoreRes.data!.status, "restored");
      assert.equal(restoreRes.data!.memory.status, "active");
      assert.equal(restoreRes.data!.memory.superseded_by, null);

      const revs = store.getRevisions(mDel.memory!.id);
      assert.equal(revs[revs.length - 1]!.action, "update");
      assert.equal(revs[revs.length - 1]!.reason, "restore: restored via http");

      // Restoring an already active memory over HTTP returns 409 ALREADY_ACTIVE
      const alreadyActiveRes = await postJson<{ error: string }>(
        `${started.url}/v1/memories/${encodeURIComponent(mDel.memory!.id)}/restore`,
        {},
      );
      assert.equal(alreadyActiveRes.status, 409);
      assert.equal(alreadyActiveRes.data!.error, "ALREADY_ACTIVE");

      // 3. CLI `litemem doctor --json` and human-readable `litemem doctor`
      const cliDoctorJsonRaw = execFileSync(
        process.execPath,
        [CLI_PATH, "doctor", "--db", dbPath, "--no-embedding", "--json"],
        { encoding: "utf8" },
      );
      const cliDoctorReport = JSON.parse(cliDoctorJsonRaw) as DoctorReport;
      assert.equal(cliDoctorReport.summary.total_active, 3);
      assert.equal(cliDoctorReport.needs_consolidation, true);

      const cliDoctorText = execFileSync(
        process.execPath,
        [CLI_PATH, "doctor", "--db", dbPath, "--no-embedding"],
        { encoding: "utf8" },
      );
      assert.match(cliDoctorText, /LiteMem Doctor:/);
      assert.match(cliDoctorText, /Needs consolidation:\s+yes/);

      // 4. CLI `litemem restore <id>` restores the superseded memory
      const cliRestoreJsonRaw = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "restore",
          mSup.memory!.id,
          "--db",
          dbPath,
          "--no-embedding",
          "--reason",
          "cli undo supersede",
          "--json",
        ],
        { encoding: "utf8" },
      );
      const cliRestore = JSON.parse(cliRestoreJsonRaw) as RestoreResponse;
      assert.equal(cliRestore.status, "restored");
      assert.equal(cliRestore.memory.id, mSup.memory!.id);
      assert.equal(cliRestore.memory.status, "active");
      assert.equal(cliRestore.memory.superseded_by, null);

      // Verify restored memory is immediately searchable via CLI list --query
      const cliListRaw = execFileSync(
        process.execPath,
        [CLI_PATH, "list", "--db", dbPath, "--no-embedding", "--query", "supersededexp", "--json"],
        { encoding: "utf8" },
      );
      const cliList = JSON.parse(cliListRaw) as { items: MemoryRecord[] };
      assert.ok(cliList.items.some((m) => m.id === mSup.memory!.id));
    } finally {
      await started.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects non-boolean pinned on REST & MCP and enforces X-LiteMem-Consolidator preserve_pinned atomic 409", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      embeddingProvider: new TopicEmbeddingProvider(),
    });
    const started = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      const pinnedRec = await store.create({
        kind: "fact",
        scope: "global",
        pinned: true,
        title: "Pinned HTTP/MCP guard target",
        content: "Must never be unpinned by non-boolean coercion.",
        force: true,
      });
      const unpinnedRec = await store.create({
        kind: "fact",
        scope: "global",
        pinned: false,
        title: "Unpinned merge target",
        content: "Unpinned record.",
        force: true,
      });

      // 1. REST POST /v1/memories and PATCH /v1/memories/:id reject null/0/""/"false"
      for (const badPinned of [null, 0, "", "false"]) {
        const createBad = await postJson<{ error: string }>(`${started.url}/v1/memories`, {
          kind: "fact",
          scope: "global",
          title: "Bad pinned",
          content: "Body",
          pinned: badPinned,
          force: true,
        });
        assert.equal(createBad.status, 400);
        assert.equal(createBad.data!.error, "INVALID_FIELD");

        const patchBadRes = await fetch(
          `${started.url}/v1/memories/${encodeURIComponent(pinnedRec.memory!.id)}`,
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ pinned: badPinned }),
          },
        );
        assert.equal(patchBadRes.status, 400);
        assert.equal(((await patchBadRes.json()) as { error: string }).error, "INVALID_FIELD");
      }
      assert.equal(store.getById(pinnedRec.memory!.id)!.pinned, true);

      // 2. MCP memory_create and memory_update reject null/0/""
      for (const badPinned of [null, 0, ""]) {
        const mcpCreateBad = await postJson<{
          result: { isError: boolean; structuredContent: { error: string } };
        }>(`${started.url}/mcp`, {
          jsonrpc: "2.0",
          id: 901,
          method: "tools/call",
          params: {
            name: "memory_create",
            arguments: {
              kind: "fact",
              scope: "global",
              title: "MCP bad pinned",
              content: "Body",
              pinned: badPinned,
              force: true,
            },
          },
        });
        assert.equal(mcpCreateBad.status, 200);
        assert.equal(mcpCreateBad.data!.result.isError, true);
        assert.equal(mcpCreateBad.data!.result.structuredContent.error, "INVALID_FIELD");

        const mcpUpdateBad = await postJson<{
          result: { isError: boolean; structuredContent: { error: string } };
        }>(`${started.url}/mcp`, {
          jsonrpc: "2.0",
          id: 902,
          method: "tools/call",
          params: {
            name: "memory_update",
            arguments: { id: pinnedRec.memory!.id, pinned: badPinned },
          },
        });
        assert.equal(mcpUpdateBad.status, 200);
        assert.equal(mcpUpdateBad.data!.result.isError, true);
        assert.equal(mcpUpdateBad.data!.result.structuredContent.error, "INVALID_FIELD");
      }
      assert.equal(store.getById(pinnedRec.memory!.id)!.pinned, true);

      // 3. HTTP X-LiteMem-Consolidator: 1 header enforces atomic 409 PINNED_PROTECTED
      const supRes = await fetch(
        `${started.url}/v1/memories/${encodeURIComponent(unpinnedRec.memory!.id)}`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "x-litemem-consolidator": "1",
          },
          body: JSON.stringify({
            content: "Attempt supersede pinned via consolidator header",
            replaces: [pinnedRec.memory!.id],
          }),
        },
      );
      assert.equal(supRes.status, 409);
      assert.equal(((await supRes.json()) as { error: string }).error, "PINNED_PROTECTED");
      assert.equal(store.getById(pinnedRec.memory!.id)!.status, "active");
      assert.equal(store.getById(pinnedRec.memory!.id)!.pinned, true);

      const delPinnedRes = await fetch(
        `${started.url}/v1/memories/${encodeURIComponent(pinnedRec.memory!.id)}`,
        {
          method: "DELETE",
          headers: {
            "content-type": "application/json",
            "x-litemem-consolidator": "1",
          },
          body: JSON.stringify({ reason: "attempt delete pinned" }),
        },
      );
      assert.equal(delPinnedRes.status, 409);
      assert.equal(((await delPinnedRes.json()) as { error: string }).error, "PINNED_PROTECTED");
      assert.equal(store.getById(pinnedRec.memory!.id)!.status, "active");
    } finally {
      await started.close();
      store.close();
    }
  });

  it("serves GET /v1/memories with filtering, LIKE wildcard escaping, unflushed usage-hit sorting, pagination, facets, and 400 validation", async () => {
    const store = new MemoryStore({
      config: {
        dbPath: ":memory:",
        embedding: { enabled: false },
        consolidation: { usageFlushIntervalMs: 60_000 },
      },
    });
    const started = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    type MemoriesPage = {
      memories: Array<{
        id: string;
        kind: string;
        scope: string;
        title: string;
        applies_when: string;
        content: string;
        keywords: string;
        pinned: boolean;
        status: string;
        created_at: number;
        updated_at: number;
        recall_count: number;
        last_recalled_at: number;
      }>;
      total: number;
      limit: number;
      offset: number;
      scopes: string[];
      counts_by_kind: { preference: number; experience: number; fact: number; skill: number };
      counts_by_status: { active: number; superseded: number; deleted: number };
    };

    const getPage = async (query: string = ""): Promise<{ status: number; data: any }> => {
      const res = await fetch(`${started.url}/v1/memories${query ? `?${query}` : ""}`);
      return { status: res.status, data: await res.json() };
    };

    const tick = () => new Promise((r) => setTimeout(r, 3));

    try {
      // Seed memories across kinds, scopes, pinned states, and special LIKE characters
      const mPref = (
        await store.create({
          kind: "preference",
          scope: "global",
          title: "Target 100% test coverage",
          applies_when: "writing unit tests",
          keywords: "coverage, quality",
          content: "Always aim for 100% branch coverage on core modules.",
          pinned: true,
          force: true,
        })
      ).memory!;
      await tick();

      const mExp = (
        await store.create({
          kind: "experience",
          scope: "repo:/work/alpha",
          title: "SQLite foo_bar lock pitfall",
          applies_when: "debugging WAL busy errors",
          keywords: "sqlite_wal, foo_bar",
          content: "Avoid holding transactions open across network calls (1000ms timeout).",
          pinned: false,
          force: true,
        })
      ).memory!;
      await tick();

      const mFact = (
        await store.create({
          kind: "fact",
          scope: "repo:/work/alpha",
          title: "Windows artifact path",
          applies_when: "packaging Windows builds",
          keywords: "win32, paths",
          content: "Build outputs live under C:\\build\\artifacts and fooXbar temp dir.",
          pinned: false,
          force: true,
        })
      ).memory!;
      await tick();

      const mSkill = (
        await store.create({
          kind: "skill",
          scope: "repo:/work/beta",
          title: "Release checklist SOP",
          applies_when: "cutting a release tag",
          keywords: "release, deploy, semver",
          content: "## Steps\n1. Run tests\n2. Tag version\n3. Publish",
          pinned: true,
          force: true,
        })
      ).memory!;

      const mToSupersede = (
        await store.create({
          kind: "fact",
          scope: "repo:/work/alpha",
          title: "Old port 8080",
          content: "Legacy port was 8080.",
          force: true,
        })
      ).memory!;

      const mToDelete = (
        await store.create({
          kind: "experience",
          scope: "global",
          title: "Temporary migration note",
          content: "Remove after v3 rollout completes.",
          force: true,
        })
      ).memory!;

      // Update mPref (the oldest created_at) so updated_at order differs from created_at order,
      // and supersede mToSupersede at the same time
      await store.update({
        id: mPref.id,
        content: "Always aim for 100% branch coverage on core modules (updated).",
        replaces: [mToSupersede.id],
      });
      await store.delete({ id: mToDelete.id, reason: "rollout done" });

      // 1. Default GET /v1/memories (status=active, sort=updated_at, limit=50, offset=0)
      const def = await getPage();
      assert.equal(def.status, 200);
      const defPage = def.data as MemoriesPage;
      assert.equal(defPage.total, 4);
      assert.equal(defPage.limit, 50);
      assert.equal(defPage.offset, 0);
      assert.equal(defPage.memories.length, 4);
      assert.deepEqual(defPage.scopes, ["global", "repo:/work/alpha", "repo:/work/beta"]);
      assert.deepEqual(defPage.counts_by_kind, {
        preference: 1,
        experience: 1,
        fact: 1,
        skill: 1,
      });
      assert.deepEqual(defPage.counts_by_status, {
        active: 4,
        superseded: 1,
        deleted: 1,
      });
      // mPref was updated most recently, so sort=updated_at puts it first
      assert.equal(defPage.memories[0]!.id, mPref.id);

      // 2. sort=created_at puts mSkill (newest active created_at) ahead of mPref (oldest created_at)
      const byCreated = (await getPage("sort=created_at")).data as MemoriesPage;
      assert.deepEqual(
        byCreated.memories.map((m) => m.id),
        [mSkill.id, mFact.id, mExp.id, mPref.id],
      );

      // 3. Filtering by kind, scope, status, pinned
      const byKind = (await getPage("kind=skill")).data as MemoriesPage;
      assert.equal(byKind.total, 1);
      assert.equal(byKind.memories[0]!.id, mSkill.id);
      // Facets stay global across the store regardless of active filter
      assert.deepEqual(byKind.counts_by_kind, { preference: 1, experience: 1, fact: 1, skill: 1 });
      assert.deepEqual(byKind.counts_by_status, { active: 4, superseded: 1, deleted: 1 });

      const byScope = (await getPage(`scope=${encodeURIComponent("repo:/work/alpha")}`))
        .data as MemoriesPage;
      assert.equal(byScope.total, 2);
      assert.deepEqual(
        new Set(byScope.memories.map((m) => m.id)),
        new Set([mExp.id, mFact.id]),
      );

      const byPinnedTrue = (await getPage("pinned=true")).data as MemoriesPage;
      assert.equal(byPinnedTrue.total, 2);
      assert.deepEqual(
        new Set(byPinnedTrue.memories.map((m) => m.id)),
        new Set([mPref.id, mSkill.id]),
      );

      const byPinnedFalse = (await getPage("pinned=false")).data as MemoriesPage;
      assert.equal(byPinnedFalse.total, 2);
      assert.deepEqual(
        new Set(byPinnedFalse.memories.map((m) => m.id)),
        new Set([mExp.id, mFact.id]),
      );

      const bySuperseded = (await getPage("status=superseded")).data as MemoriesPage;
      assert.equal(bySuperseded.total, 1);
      assert.equal(bySuperseded.memories[0]!.id, mToSupersede.id);

      const byDeleted = (await getPage("status=deleted")).data as MemoriesPage;
      assert.equal(byDeleted.total, 1);
      assert.equal(byDeleted.memories[0]!.id, mToDelete.id);

      const byAll = (await getPage("status=all")).data as MemoriesPage;
      assert.equal(byAll.total, 6);

      // 4. Case-insensitive q across title, content, keywords, applies_when + LIKE wildcard escaping
      const qTitle = (await getPage(`q=${encodeURIComponent("RELEASE CHECKLIST")}`))
        .data as MemoriesPage;
      assert.deepEqual(
        qTitle.memories.map((m) => m.id),
        [mSkill.id],
      );

      const qKeywords = (await getPage(`q=${encodeURIComponent("SEMVER")}`)).data as MemoriesPage;
      assert.deepEqual(
        qKeywords.memories.map((m) => m.id),
        [mSkill.id],
      );

      const qAppliesWhen = (await getPage(`q=${encodeURIComponent("WAL BUSY")}`))
        .data as MemoriesPage;
      assert.deepEqual(
        qAppliesWhen.memories.map((m) => m.id),
        [mExp.id],
      );

      // Literal '%' must match "100%" (mPref) and NOT "1000ms" (mExp)
      const qPercent = (await getPage(`q=${encodeURIComponent("100%")}`)).data as MemoriesPage;
      assert.deepEqual(
        qPercent.memories.map((m) => m.id),
        [mPref.id],
      );

      // Literal '_' must match "foo_bar" (mExp) and NOT "fooXbar" (mFact)
      const qUnderscore = (await getPage(`q=${encodeURIComponent("foo_bar")}`))
        .data as MemoriesPage;
      assert.deepEqual(
        qUnderscore.memories.map((m) => m.id),
        [mExp.id],
      );

      // Literal '\' must match "C:\build\artifacts" (mFact)
      const qBackslash = (await getPage(`q=${encodeURIComponent("C:\\build\\artifacts")}`))
        .data as MemoriesPage;
      assert.deepEqual(
        qBackslash.memories.map((m) => m.id),
        [mFact.id],
      );

      // 5. Unflushed usage hits: overlaid on default sort AND flushed before SQL ORDER BY on recall_count/last_recalled_at
      const t1 = Date.now() + 1_000;
      const t2 = t1 + 5_000;
      const t3 = t2 + 5_000;

      // Record 3 unflushed hits on mExp (older timestamp t1) and 1 unflushed hit on mFact (newer timestamp t2)
      await postJson(`${started.url}/v1/usage-hits`, { ids: [mExp.id], timestamp: t1 - 200 });
      await postJson(`${started.url}/v1/usage-hits`, { ids: [mExp.id], timestamp: t1 - 100 });
      await postJson(`${started.url}/v1/usage-hits`, { ids: [mExp.id], timestamp: t1 });
      await postJson(`${started.url}/v1/usage-hits`, { ids: [mFact.id], timestamp: t2 });

      // Default sort=updated_at overlays pending hits without waiting for timer
      const overlaid = (await getPage("sort=updated_at")).data as MemoriesPage;
      const overlaidExp = overlaid.memories.find((m) => m.id === mExp.id)!;
      assert.equal(overlaidExp.recall_count, 3);
      assert.equal(overlaidExp.last_recalled_at, t1);

      // sort=recall_count flushes pending hits first so SQL ORDER BY & pagination are exact
      const byRecallPage1 = (await getPage("sort=recall_count&limit=2&offset=0"))
        .data as MemoriesPage;
      assert.equal(byRecallPage1.total, 4);
      assert.equal(byRecallPage1.limit, 2);
      assert.equal(byRecallPage1.offset, 0);
      assert.deepEqual(
        byRecallPage1.memories.map((m) => m.id),
        [mExp.id, mFact.id],
      );
      assert.equal(byRecallPage1.memories[0]!.recall_count, 3);
      assert.equal(byRecallPage1.memories[1]!.recall_count, 1);

      const byRecallPage2 = (await getPage("sort=recall_count&limit=2&offset=2"))
        .data as MemoriesPage;
      assert.equal(byRecallPage2.total, 4);
      assert.equal(byRecallPage2.memories.length, 2);
      assert.equal(byRecallPage2.memories[0]!.recall_count, 0);

      // Record a new unflushed hit on mSkill at newest timestamp t3 -> sort=last_recalled_at puts mSkill first
      await postJson(`${started.url}/v1/usage-hits`, { ids: [mSkill.id], timestamp: t3 });
      const byLastRecalled = (await getPage("sort=last_recalled_at")).data as MemoriesPage;
      assert.deepEqual(
        byLastRecalled.memories.slice(0, 3).map((m) => m.id),
        [mSkill.id, mFact.id, mExp.id],
      );
      assert.equal(byLastRecalled.memories[0]!.last_recalled_at, t3);

      // 6. Pagination limit clamping (> 200 -> 200) and out-of-range offset
      const clamped = (await getPage("limit=999&offset=10")).data as MemoriesPage;
      assert.equal(clamped.limit, 200);
      assert.equal(clamped.offset, 10);
      assert.equal(clamped.total, 4);
      assert.deepEqual(clamped.memories, []);

      // 7. POST /v1/memories still works on same path; unsupported method returns 405 with GET, POST
      const createdViaPost = await postJson<{ status: string; memory: { id: string } }>(
        `${started.url}/v1/memories`,
        {
          kind: "fact",
          scope: "global",
          title: "POST still works",
          content: "Created via POST /v1/memories alongside GET /v1/memories.",
          force: true,
        },
      );
      assert.equal(createdViaPost.status, 200);
      assert.equal(createdViaPost.data!.status, "created");

      const putRes = await fetch(`${started.url}/v1/memories`, { method: "PUT" });
      assert.equal(putRes.status, 405);
      assert.equal(putRes.headers.get("allow"), "GET, POST");

      // 8. Invalid query params (including huge / scientific-notation offset & limit) return 400 (never 500)
      for (const badQuery of [
        "kind=invalid",
        "status=archived",
        "pinned=yes",
        "pinned=1",
        "pinned=TRUE",
        "sort=title",
        "limit=0",
        "limit=-5",
        "limit=abc",
        "limit=1.5",
        "limit=1e20",
        "limit=99999999999999999999",
        "limit=2147483648",
        "offset=-1",
        "offset=xyz",
        "offset=2.5",
        "offset=1e20",
        "offset=99999999999999999999",
        "offset=2147483648",
      ]) {
        const badRes = await getPage(badQuery);
        assert.equal(badRes.status, 400, `Expected 400 for query "${badQuery}"`);
        assert.equal(badRes.data.error, "VALIDATION_ERROR");
      }

      // Direct store caller with huge offset clamps safely without SQLite datatype mismatch
      const hugeDirect = await store.listMemoriesPage({ offset: 1e20, limit: 1e20 });
      assert.equal(hugeDirect.limit, 200);
      assert.equal(hugeDirect.offset, 2_147_483_647);
      assert.deepEqual(hugeDirect.memories, []);
    } finally {
      await started.close();
      store.close();
    }
  });
});
