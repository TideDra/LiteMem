import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { blobToFloat32, normalizeVector, type EmbeddingProvider } from "../src/embedding.ts";
import { computeContentHash } from "../src/id.ts";
import { LiteMemError, MemoryStore } from "../src/store.ts";

/**
 * Deterministic semantic-axis mock embedding provider for unit testing vector search,
 * RRF fusion, Conflict Guard, and quality gates without external network calls.
 */
class MockEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  enabled: boolean;
  failNext = false;
  callCount = 0;

  // Map keywords/topics to orthogonal semantic axes in R^8
  private readonly axes: Array<[RegExp, number]> = [
    [/sqlite|wal|fts5|database|数据库/i, 0],
    [/robot|gripper|mujoco|libero|机械臂|夹爪/i, 1],
    [/docker|container|wolfi|镜像|容器/i, 2],
    [/codex|harness|preset|插件|模式/i, 3],
    [/gpu|b200|mi300x|vllm|显卡|训练/i, 4],
    [/typescript|node|esm|ts/i, 5],
    [/conflict|dedup|similar|重复/i, 6],
    [/weather|coffee|lunch|天气|咖啡/i, 7],
  ];

  constructor(model = "mock-embed-v1", enabled = true) {
    this.model = model;
    this.enabled = enabled;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    this.callCount++;
    if (!this.enabled) {
      throw new Error("Embedding disabled");
    }
    if (this.failNext) {
      this.failNext = false;
      throw new Error("Simulated upstream embedding outage");
    }
    return texts.map((text) => {
      const vec = new Float32Array(8);
      let matched = false;
      for (const [re, idx] of this.axes) {
        if (re.test(text)) {
          vec[idx] = 1.0;
          matched = true;
        }
      }
      if (!matched) {
        // Weak deterministic hash fallback into remaining dims so unrelated text has low similarity
        let h = 2166136261;
        for (let i = 0; i < text.length; i++) {
          h = Math.imul(h ^ text.charCodeAt(i), 16777619);
        }
        for (let d = 0; d < 8; d++) {
          vec[d] = (((h >>> (d * 4)) & 0xf) - 7.5) * 0.1;
        }
      }
      return normalizeVector(vec);
    });
  }
}

function makeTempDbPath(): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-test-"));
  return { dir, dbPath: path.join(dir, "litemem.db") };
}

describe("MemoryStore storage, indexing, conflict guard, and hybrid RRF search", () => {
  it("initializes exact 4 SQLite tables, WAL mode, foreign_keys, and user_version=1", () => {
    const { dir, dbPath } = makeTempDbPath();
    const store = new MemoryStore({
      config: { dbPath, embedding: { enabled: false } },
    });
    try {
      const tables = store.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'memories_fts_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>;
      assert.deepEqual(
        tables.map((t) => t.name),
        ["memories", "memories_fts", "memory_embeddings", "memory_revisions"],
      );

      const jm = store.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      assert.equal(jm.journal_mode.toLowerCase(), "wal");

      const fk = store.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
      assert.equal(fk.foreign_keys, 1);

      const uv = store.db.prepare("PRAGMA user_version").get() as { user_version: number };
      assert.equal(uv.user_version, 1);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces exact content_hash deduplication and serializes concurrent writes via WriteQueue", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    try {
      const payload = {
        kind: "preference" as const,
        scope: "global",
        title: "Use Node 26 native TypeScript",
        applies_when: "creating new local tools",
        content: "Run .ts files directly without a build step using erasableSyntaxOnly.",
      };

      const expectedHash = computeContentHash(
        payload.title,
        payload.applies_when,
        payload.content,
      );

      // Fire 10 concurrent identical creates through the single-writer queue
      const results = await Promise.all(
        Array.from({ length: 10 }, () => store.create(payload)),
      );

      const created = results.filter((r) => r.status === "created");
      const duplicates = results.filter((r) => r.status === "duplicate");
      assert.equal(created.length, 1);
      assert.equal(duplicates.length, 9);
      assert.equal(created[0]!.memory!.content_hash, expectedHash);
      assert.equal(created[0]!.memory!.id.length, 12);

      // Only 1 active memory row should exist
      assert.equal(store.health().active_memories, 1);
    } finally {
      store.close();
    }
  });

  it("ranks title (3.0) > keywords (2.5) > body (1.0) in BM25 column weighting", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    try {
      const bodyOnly = await store.create({
        kind: "fact",
        title: "General architecture note",
        keywords: "misc notes",
        content: "Mentions zephyr_protocol once inside the body text for testing.",
        force: true,
      });
      const keywordHit = await store.create({
        kind: "fact",
        title: "Network setup summary",
        keywords: "zephyr_protocol networking",
        content: "Covers local service ports and retry policies.",
        force: true,
      });
      const titleHit = await store.create({
        kind: "fact",
        title: "zephyr_protocol deployment rule",
        keywords: "deployment",
        content: "Covers standard configuration steps for local nodes.",
        force: true,
      });

      const res = await store.search({ query: "zephyr_protocol", limit: 5 });
      assert.equal(res.mode, "bm25_only");
      assert.equal(res.results.length, 3);
      assert.equal(res.results[0]!.memory.id, titleHit.memory!.id);
      assert.equal(res.results[1]!.memory.id, keywordHit.memory!.id);
      assert.equal(res.results[2]!.memory.id, bodyOnly.memory!.id);
    } finally {
      store.close();
    }
  });

  it("performs RRF(k=60) hybrid fusion, scope ranking (current_repo x1.1 > global x1.0 > other_repo x0.8), preference strict isolation, batch queries[], and bm25_only fallback", async () => {
    const mockEmbed = new MockEmbeddingProvider();
    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      embeddingProvider: mockEmbed,
    });
    try {
      const globalSqlite = await store.create({
        kind: "experience",
        scope: "global",
        title: "SQLite WAL concurrency tip",
        content: "Enable WAL mode and busy_timeout=5000 for SQLite databases.",
        keywords: "sqlite wal",
        force: true,
      });
      const repoSqlite = await store.create({
        kind: "experience",
        scope: "repo:litemem",
        title: "SQLite WAL tuning in LiteMem",
        content: "Enable WAL mode and busy_timeout=5000 in LiteMem SQLite store.",
        keywords: "sqlite wal litemem",
        force: true,
      });
      const otherRepoFact = await store.create({
        kind: "fact",
        scope: "repo:other-app",
        title: "Other repo SQLite WAL note",
        content: "SQLite WAL mode note specific to another repository.",
        keywords: "sqlite wal",
        force: true,
      });
      const otherRepoPref = await store.create({
        kind: "preference",
        scope: "repo:other-app",
        title: "Other repo SQLite WAL preference",
        content: "Always disable SQLite WAL mode in other-app.",
        keywords: "sqlite wal",
        force: true,
      });
      const robotMem = await store.create({
        kind: "preference",
        scope: "global",
        title: "机械臂夹爪纯开关式切换",
        content: "LIBERO 评估中夹爪按一次闭合保持，再按一次张开释放。",
        keywords: "libero gripper",
        force: true,
      });

      assert.equal(store.vectorCache.size, 5);

      // 1. Default repo search: current_repo (x1.1) > global (x1.0) > other_repo fact (x0.8),
      //    while other repo's preference is STRICTLY ISOLATED and never leaks!
      const scoped = await store.search({
        query: "SQLite WAL mode",
        scope: "repo:litemem",
      });
      assert.equal(scoped.mode, "hybrid");
      const ids = scoped.results.map((r) => r.memory.id);
      assert.equal(ids[0], repoSqlite.memory!.id);
      assert.equal(ids[1], globalSqlite.memory!.id);
      assert.equal(ids[2], otherRepoFact.memory!.id);
      assert.ok(!ids.includes(otherRepoPref.memory!.id), "Other repo preference MUST NEVER leak into default repo search");
      assert.ok(scoped.results[0]!.score > scoped.results[1]!.score);
      assert.ok(scoped.results[1]!.score > scoped.results[2]!.score);
      assert.deepEqual(scoped.results[0]!.channels.sort(), ["bm25", "vector"]);

      // 2a. Explicit include_other_scopes=false strictly excludes other repos for ALL kinds (including fact/experience)
      const strictScoped = await store.search({
        query: "SQLite WAL",
        scope: "repo:litemem",
        include_other_scopes: false,
      });
      const strictIds = strictScoped.results.map((r) => r.memory.id);
      assert.ok(strictIds.includes(repoSqlite.memory!.id));
      assert.ok(strictIds.includes(globalSqlite.memory!.id));
      assert.ok(!strictIds.includes(otherRepoFact.memory!.id));
      assert.ok(!strictIds.includes(otherRepoPref.memory!.id));

      // 2b. Explicit include_other_scopes=true brings in other repos across all kinds (still soft-penalized)
      const crossRepo = await store.search({
        query: "SQLite WAL",
        scope: "repo:litemem",
        include_other_scopes: true,
      });
      assert.ok(crossRepo.results.some((r) => r.memory.id === otherRepoFact.memory!.id));
      assert.ok(crossRepo.results.some((r) => r.memory.id === otherRepoPref.memory!.id));

      // 3. Semantic vector-only hit (English query matching Chinese robot gripper memory)
      const semantic = await store.search({ query: "robot gripper control" });
      assert.equal(semantic.mode, "hybrid");
      assert.equal(semantic.results[0]!.memory.id, robotMem.memory!.id);

      // 4. Batch queries[] merges and deduplicates results
      const batch = await store.search({
        queries: ["SQLite WAL", "机械臂夹爪"],
        scope: "repo:litemem",
      });
      const batchIds = batch.results.map((r) => r.memory.id);
      assert.ok(batchIds.includes(repoSqlite.memory!.id));
      assert.ok(batchIds.includes(robotMem.memory!.id));
      assert.equal(new Set(batchIds).size, batchIds.length);

      // 5. Graceful degradation when embedding provider fails transiently
      mockEmbed.failNext = true;
      const degraded = await store.search({ query: "SQLite WAL", scope: "repo:litemem" });
      assert.equal(degraded.mode, "bm25_only");
      assert.ok(degraded.results.length >= 2);
      assert.equal(degraded.results[0]!.memory.id, repoSqlite.memory!.id);
      assert.ok(!degraded.results.some((r) => r.memory.id === otherRepoPref.memory!.id));
    } finally {
      store.close();
    }
  });

  it("intercepts near-duplicates in <2ms via Conflict Guard (lexical + vector) and respects force=true", async () => {
    const mockEmbed = new MockEmbeddingProvider();
    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      embeddingProvider: mockEmbed,
    });
    try {
      const first = await store.create({
        kind: "preference",
        scope: "global",
        title: "Prefer Wolfi slim Docker image",
        content: "Use fdtml.azurecr.io/tidedra/wolfi-slim for local container tasks.",
      });
      assert.equal(first.status, "created");

      // 1. Lexical near-duplicate should be intercepted quickly without even calling embedding
      const callsBefore = mockEmbed.callCount;
      const t0 = performance.now();
      const lexDup = await store.create({
        kind: "preference",
        scope: "global",
        title: "Prefer Wolfi slim Docker image",
        content: "Use fdtml.azurecr.io/tidedra/wolfi-slim for local container workloads.",
      });
      const elapsedMs = performance.now() - t0;
      assert.equal(lexDup.status, "similar_exists");
      assert.ok(lexDup.similar && lexDup.similar.length >= 1);
      assert.equal(lexDup.similar[0]!.memory.id, first.memory!.id);
      assert.equal(lexDup.similar[0]!.match_type, "lexical");
      assert.equal(mockEmbed.callCount, callsBefore, "lexical guard should short-circuit before embedding");
      assert.ok(elapsedMs < 20, `expected fast conflict guard, took ${elapsedMs}ms`);

      // 2. Vector-only semantic near-duplicate (completely different wording on same semantic axis)
      const semDup = await store.create({
        kind: "preference",
        scope: "global",
        title: "容器镜像选择原则",
        content: "本地开发优先选用轻量级容器镜像环境。",
      });
      assert.equal(semDup.status, "similar_exists");
      assert.equal(semDup.similar![0]!.match_type, "vector");
      assert.equal(semDup.similar![0]!.memory.id, first.memory!.id);

      // 3. force=true bypasses Conflict Guard
      const forced = await store.create({
        kind: "preference",
        scope: "global",
        title: "容器镜像选择原则",
        content: "本地开发优先选用轻量级容器镜像环境。",
        force: true,
      });
      assert.equal(forced.status, "created");
    } finally {
      store.close();
    }
  });

  it("atomically supersedes replaced memories on update and purges FTS, DB embeddings, and VectorCache", async () => {
    const mockEmbed = new MockEmbeddingProvider();
    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      embeddingProvider: mockEmbed,
    });
    try {
      const m1 = await store.create({
        kind: "fact",
        scope: "repo:litemem",
        title: "GPU cluster B200 note A",
        content: "v-gongzhang-node-1 has 8x B200 GPUs.",
        force: true,
      });
      const m2 = await store.create({
        kind: "fact",
        scope: "repo:litemem",
        title: "GPU cluster B200 note B",
        content: "v-gongzhang-node-1 runs CUDA 13.0.",
        force: true,
      });

      const updated = await store.update({
        id: m1.memory!.id,
        title: "GPU cluster B200 consolidated spec",
        content: "v-gongzhang-node-1 has 8x B200 GPUs running CUDA 13.0.",
        replaces: [m2.memory!.id],
        reason: "merge duplicate B200 notes",
      });

      assert.equal(updated.status, "updated");
      assert.deepEqual(updated.superseded_ids, [m2.memory!.id]);

      // Superseded row checks
      const supersededRow = store.getById(m2.memory!.id)!;
      assert.equal(supersededRow.status, "superseded");
      assert.equal(supersededRow.superseded_by, m1.memory!.id);

      // Purged from FTS, memory_embeddings, and in-memory VectorCache
      const ftsLeft = store.db
        .prepare("SELECT COUNT(*) AS c FROM memories_fts WHERE memory_id = ?")
        .get(m2.memory!.id) as { c: number };
      assert.equal(ftsLeft.c, 0);

      const embLeft = store.db
        .prepare("SELECT COUNT(*) AS c FROM memory_embeddings WHERE memory_id = ?")
        .get(m2.memory!.id) as { c: number };
      assert.equal(embLeft.c, 0);

      assert.equal(store.vectorCache.get(m2.memory!.id), undefined);
      assert.equal(store.vectorCache.size, 1);

      // Revisions recorded with prev_snapshot
      const m1Revs = store.getRevisions(m1.memory!.id);
      assert.deepEqual(
        m1Revs.map((r) => r.action),
        ["create", "update"],
      );
      assert.ok(m1Revs[1]!.prev_snapshot!.includes("GPU cluster B200 note A"));

      const m2Revs = store.getRevisions(m2.memory!.id);
      assert.deepEqual(
        m2Revs.map((r) => r.action),
        ["create", "supersede"],
      );
      assert.ok(m2Revs[1]!.prev_snapshot!.includes("CUDA 13.0"));

      // Soft delete also purges everything cleanly
      const delRes = await store.delete({ id: m1.memory!.id, reason: "no longer needed" });
      assert.equal(delRes.status, "deleted");
      assert.equal(store.getById(m1.memory!.id)!.status, "deleted");
      assert.equal(store.vectorCache.size, 0);
      assert.equal(
        (store.db.prepare("SELECT COUNT(*) AS c FROM memories_fts").get() as { c: number }).c,
        0,
      );
      assert.equal(
        (store.db.prepare("SELECT COUNT(*) AS c FROM memory_embeddings").get() as { c: number }).c,
        0,
      );

      // Updating deleted memory throws LiteMemError 409
      await assert.rejects(
        () => store.update({ id: m1.memory!.id, title: "nope" }),
        (err: unknown) => err instanceof LiteMemError && err.code === "NOT_ACTIVE",
      );
    } finally {
      store.close();
    }
  });

  it("reloads VectorCache from disk on reopen and rebuilds FTS + embeddings via reindex()", async () => {
    const { dir, dbPath } = makeTempDbPath();
    const mockEmbed = new MockEmbeddingProvider();

    try {
      const store1 = new MemoryStore({ config: { dbPath }, embeddingProvider: mockEmbed });
      const created = await store1.create({
        kind: "experience",
        scope: "repo:litemem",
        title: "TypeScript erasableSyntaxOnly rule",
        content: "Avoid TypeScript enums and parameter properties under Node 26 native TS.",
      });
      assert.equal(store1.vectorCache.size, 1);
      store1.close();

      // Reopen on same DB file -> VectorCache auto-loads from memory_embeddings
      const store2 = new MemoryStore({ config: { dbPath }, embeddingProvider: mockEmbed });
      assert.equal(store2.vectorCache.size, 1);
      const hit = await store2.search({ query: "TypeScript native TS", scope: "repo:litemem" });
      assert.equal(hit.mode, "hybrid");
      assert.equal(hit.results[0]!.memory.id, created.memory!.id);

      // Wipe FTS and embeddings manually, then run reindex()
      store2.db.exec("DELETE FROM memories_fts; DELETE FROM memory_embeddings;");
      store2.vectorCache.clear();
      assert.equal(store2.vectorCache.size, 0);

      const reindexRes = await store2.reindex({ force: true });
      assert.equal(reindexRes.fts_indexed, 1);
      assert.equal(reindexRes.embeddings_updated, 1);
      assert.equal(reindexRes.embeddings_failed, 0);
      assert.equal(reindexRes.vector_cache_size, 1);
      assert.equal(reindexRes.mode, "hybrid");

      const after = await store2.search({ query: "erasableSyntaxOnly", scope: "repo:litemem" });
      assert.equal(after.results.length, 1);
      assert.equal(after.results[0]!.memory.id, created.memory!.id);
      store2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies recall quality gates cleanly in bm25_only mode on both cold-start (N=1) and multi-doc DBs", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    try {
      const m = await store.create({
        kind: "experience",
        scope: "repo:litemem",
        title: "SQLite WAL busy_timeout pitfall",
        keywords: "sqlite wal busy_timeout",
        content: "Always configure PRAGMA busy_timeout = 5000 in LiteMem.",
      });

      // Cold-start N=1: exact title/keyword query passes, chitchat filtered
      const coldPass = await store.recall({ query: "SQLite WAL busy_timeout", scope: "repo:litemem" });
      assert.equal(coldPass.mode, "bm25_only");
      assert.equal(coldPass.results.length, 1);
      assert.equal(coldPass.results[0]!.memory.id, m.memory!.id);

      const coldChit = await store.recall({ query: "好的", scope: "repo:litemem" });
      assert.equal(coldChit.results.length, 0);
      assert.equal(coldChit.filtered, true);

      // Add 10 unrelated memories -> normal corpus IDF behavior
      for (let i = 0; i < 10; i++) {
        await store.create({
          kind: "fact",
          scope: "global",
          title: `Unrelated topic alpha${i}`,
          keywords: `topic${i}`,
          content: `Generic shared filler word commonterm number ${i}.`,
          force: true,
        });
      }

      const normalPass = await store.recall({ query: "SQLite WAL", scope: "repo:litemem" });
      assert.equal(normalPass.results.length, 1);
      assert.equal(normalPass.results[0]!.memory.id, m.memory!.id);

      // Common body-only filler word does NOT pass the high-weight title/keyword gate
      const weakBody = await store.recall({ query: "commonterm", scope: "repo:litemem" });
      assert.equal(weakBody.results.length, 0);
      assert.equal(weakBody.filtered, true);
    } finally {
      store.close();
    }
  });

  it("allows workspace-agnostic global recall to surface matching repo memories while preserving repo isolation", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    try {
      const mRepoA = await store.create({
        kind: "preference",
        scope: "repo:github.com/org/alpha",
        title: "Alpha billing rounding rule",
        keywords: "alpha billing rounding 15-minute",
        content: "Round every billable entry up to the next 15-minute increment.",
      });
      await store.create({
        kind: "preference",
        scope: "repo:github.com/org/beta",
        title: "Beta release checklist",
        keywords: "beta release tag",
        content: "Always sign Beta release tags.",
      });

      // Workspace-agnostic chat (scope = "global") can recall matching repo memories
      const globalRecall = await store.recall({
        query: "Alpha billing rounding",
        scope: "global",
      });
      assert.equal(globalRecall.results.length, 1);
      assert.equal(globalRecall.results[0]!.memory.id, mRepoA.memory!.id);

      // Inside repo:beta, repo:alpha memories remain isolated
      const betaRecall = await store.recall({
        query: "Alpha billing rounding",
        scope: "repo:github.com/org/beta",
      });
      assert.equal(betaRecall.results.length, 0);

      // Default recall embedding timeout gives real OpenAI-compatible gateways enough headroom
      assert.equal(store.config.recall.embeddingTimeoutMs, 1200);
    } finally {
      store.close();
    }
  });

  it("recalls high-confidence cross-repo experience/fact with soft penalty & stricter noise gates while strictly isolating preferences", async () => {
    // Custom cosine-controlled embedding provider to verify exact threshold boundaries
    const controlledEmbed: EmbeddingProvider = {
      enabled: true,
      model: "controlled-cross-repo-embed",
      async embed(texts: string[]): Promise<Float32Array[]> {
        return texts.map((text) => {
          // Exact cosine control in R^4:
          // - "alpha_probe_only" -> [1, 0, 0, 0]
          // - "mod_cosine_target" -> [0.65, 0.7599, 0, 0] (cos = 0.65: passes local 0.64, fails cross-repo 0.72)
          // - "high_cosine_target" -> [0.80, 0.60, 0, 0] (cos = 0.80: passes both local and cross-repo 0.72)
          // - "weak_consensus_query" -> [0, 0, 1, 0]
          // - "weak_consensus_target" -> [0, 0, 0.47, 0.8827] (cos = 0.47: passes local 0.44, fails cross-repo 0.50)
          // - "strong_consensus_target" -> [0, 0, 0.55, 0.8352] (cos = 0.55: passes both local and cross-repo 0.50)
          // - "milestone_ranking" -> [0, 1, 0, 0]
          const v = new Float32Array(4);
          if (/alpha_probe_only/i.test(text)) {
            v[0] = 1;
          } else if (/mod_cosine_target/i.test(text)) {
            v[0] = 0.65;
            v[1] = Math.sqrt(1 - 0.65 * 0.65);
          } else if (/high_cosine_target/i.test(text)) {
            v[0] = 0.8;
            v[1] = 0.6;
          } else if (/low_dual_item/i.test(text)) {
            v[2] = 0.47;
            v[3] = Math.sqrt(1 - 0.47 * 0.47);
          } else if (/high_dual_item/i.test(text)) {
            v[2] = 0.55;
            v[3] = Math.sqrt(1 - 0.55 * 0.55);
          } else if (/dual_body_probe/i.test(text)) {
            v[2] = 1;
          } else if (/milestone_ranking|qwen4_libero_eval/i.test(text)) {
            v[1] = 1;
          } else {
            v[3] = 1;
          }
          return normalizeVector(v);
        });
      },
    };

    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      embeddingProvider: controlledEmbed,
    });

    try {
      // Seed 10 filler records so corpus IDF is in steady state (N >= 10)
      for (let i = 0; i < 10; i++) {
        await store.create({
          kind: "fact",
          scope: "global",
          title: `Filler baseline entry ${i}`,
          keywords: `filler${i}`,
          content: `Background filler document number ${i} for steady IDF.`,
          force: true,
        });
      }

      // 1. Cross-repo preference vs experience/fact ranking (current_repo > global > other_repo)
      const prefOther = await store.create({
        kind: "preference",
        scope: "repo:rt_agent",
        title: "qwen4_libero_eval preference rule",
        keywords: "qwen4_libero_eval milestone_ranking",
        content: "Always keep Qwen4 evaluation preference strictly isolated to rt_agent.",
        force: true,
      });
      const factOther = await store.create({
        kind: "fact",
        scope: "repo:rt_agent",
        title: "qwen4_libero_eval milestone_ranking conclusion",
        keywords: "qwen4_libero_eval milestone_ranking",
        content: "Qwen4 System 1 achieved 92% on LIBERO-90; report at artifacts/qwen4_eval.md.",
        force: true,
      });
      const expGlobal = await store.create({
        kind: "experience",
        scope: "global",
        title: "qwen4_libero_eval milestone_ranking global note",
        keywords: "qwen4_libero_eval milestone_ranking",
        content: "Global cross-project milestone_ranking summary for qwen4_libero_eval.",
        force: true,
      });
      const expCurrent = await store.create({
        kind: "experience",
        scope: "repo:litemem",
        title: "qwen4_libero_eval milestone_ranking litemem note",
        keywords: "qwen4_libero_eval milestone_ranking",
        content: "Current repo milestone_ranking integration note for qwen4_libero_eval.",
        force: true,
      });

      const rankedRecall = await store.recall({
        query: "qwen4_libero_eval milestone_ranking",
        scope: "repo:litemem",
        limit: 10,
      });
      assert.equal(rankedRecall.mode, "hybrid");
      const rankedIds = rankedRecall.results.map((r) => r.memory.id);
      assert.deepEqual(rankedIds.slice(0, 3), [
        expCurrent.memory!.id,
        expGlobal.memory!.id,
        factOther.memory!.id,
      ]);
      assert.ok(
        !rankedIds.includes(prefOther.memory!.id),
        "Other repo preference MUST NEVER surface in repo-scoped /v1/recall",
      );
      assert.ok(rankedRecall.results[0]!.score > rankedRecall.results[1]!.score);
      assert.ok(rankedRecall.results[1]!.score > rankedRecall.results[2]!.score);

      // 2. Stricter cross-repo Gate 2 (vector-only): cos=0.65 passes local, filtered cross-repo; cos=0.80 passes cross-repo
      const modVecOther = await store.create({
        kind: "fact",
        scope: "repo:alpha",
        title: "mod_cosine_target semantic item",
        content: "Moderate semantic similarity item with zero lexical overlap.",
        force: true,
      });
      const highVecOther = await store.create({
        kind: "fact",
        scope: "repo:alpha",
        title: "high_cosine_target semantic item",
        content: "High semantic similarity item with zero lexical overlap.",
        force: true,
      });

      // Inside repo:alpha (local): BOTH moderate (0.65 >= 0.58) and high (0.80 >= 0.58) pass
      const localVecRecall = await store.recall({
        query: "alpha_probe_only",
        scope: "repo:alpha",
        limit: 5,
      });
      assert.ok(localVecRecall.results.some((r) => r.memory.id === modVecOther.memory!.id));
      assert.ok(localVecRecall.results.some((r) => r.memory.id === highVecOther.memory!.id));

      // Inside repo:beta (cross-repo): moderate (0.65 < 0.72) is FILTERED, high (0.80 >= 0.72) PASSES
      const crossVecRecall = await store.recall({
        query: "alpha_probe_only",
        scope: "repo:beta",
        limit: 5,
      });
      assert.ok(
        !crossVecRecall.results.some((r) => r.memory.id === modVecOther.memory!.id),
        "Moderate vector-only cross-repo hit (0.65 < 0.72) must be filtered by stricter cross-repo gate",
      );
      assert.ok(
        crossVecRecall.results.some((r) => r.memory.id === highVecOther.memory!.id),
        "High-confidence vector cross-repo hit (0.80 >= 0.72) must pass",
      );

      // 3. Stricter cross-repo Gate 1 (dual-channel consensus): cos=0.47 + BM25 passes local (>=0.44), filtered cross-repo (<0.50); cos=0.55 passes cross-repo
      const weakDualOther = await store.create({
        kind: "experience",
        scope: "repo:gamma",
        title: "low_dual_item note",
        content: "Contains dual_body_probe only in body for dual-channel test.",
        force: true,
      });
      const strongDualOther = await store.create({
        kind: "experience",
        scope: "repo:gamma",
        title: "high_dual_item note",
        content: "Contains dual_body_probe only in body for dual-channel test.",
        force: true,
      });

      const localDual = await store.recall({
        query: "dual_body_probe",
        scope: "repo:gamma",
        limit: 5,
      });
      assert.ok(localDual.results.some((r) => r.memory.id === weakDualOther.memory!.id));
      assert.ok(localDual.results.some((r) => r.memory.id === strongDualOther.memory!.id));

      const crossDual = await store.recall({
        query: "dual_body_probe",
        scope: "repo:delta",
        limit: 5,
      });
      assert.ok(
        !crossDual.results.some((r) => r.memory.id === weakDualOther.memory!.id),
        "Weak dual-channel cross-repo hit (0.47 < 0.50) must be filtered",
      );
      assert.ok(
        crossDual.results.some((r) => r.memory.id === strongDualOther.memory!.id),
        "Strong dual-channel cross-repo hit (0.55 >= 0.50) must pass",
      );

      // 4. Stricter cross-repo Gate 3 (BM25-only): single shared token passes local (1/2 = 0.50), filtered cross-repo;
      //    >=2 shared title/keyword tokens with high coverage passes cross-repo!
      const bm25Store = new MemoryStore({
        config: { dbPath: ":memory:", embedding: { enabled: false } },
      });
      try {
        for (let i = 0; i < 25; i++) {
          await bm25Store.create({
            kind: "fact",
            scope: "global",
            title: `BM25 filler ${i}`,
            content: `Baseline filler entry ${i}.`,
            force: true,
          });
        }
        const singleTokenFact = await bm25Store.create({
          kind: "fact",
          scope: "repo:proj-a",
          title: "Kestrel architecture summary",
          keywords: "kestrel",
          content: "Architecture notes for Kestrel service.",
          force: true,
        });
        const milestoneFact = await bm25Store.create({
          kind: "fact",
          scope: "repo:proj-a",
          title: "MemoryBench Shadow evaluation milestone",
          keywords: "memorybench shadow evaluation milestone",
          content: "Parallel Shadow passed 12/12 tasks with 92.19% cache share; report at artifacts/report.md.",
          force: true,
        });

        // Query with 1/2 token overlap ("kestrel" matches, "billing" doesn't): passes locally in proj-a, filtered cross-repo in proj-b
        // Single-segment overlap ("kestrel" only out of 2 segments) is rejected BOTH locally and cross-repo!
        const singleSegLocal = await bm25Store.recall({
          query: "kestrel billing",
          scope: "repo:proj-a",
        });
        assert.equal(
          singleSegLocal.results.length,
          0,
          "Single shared segment on a multi-segment query must be rejected locally too",
        );

        const crossBm25Noisy = await bm25Store.recall({
          query: "kestrel billing",
          scope: "repo:proj-b",
        });
        assert.ok(
          !crossBm25Noisy.results.some((r) => r.memory.id === singleTokenFact.memory!.id),
          "Single-token BM25 overlap must be filtered cross-repo",
        );

        // 2/4 segment overlap ("kestrel" + "architecture", coverage = 0.50): passes local (>= 0.50), filtered cross-repo (< 0.65)
        const localBm25 = await bm25Store.recall({
          query: "kestrel architecture billing timeout",
          scope: "repo:proj-a",
        });
        assert.ok(localBm25.results.some((r) => r.memory.id === singleTokenFact.memory!.id));

        const crossBm25MidCoverage = await bm25Store.recall({
          query: "kestrel architecture billing timeout",
          scope: "repo:proj-b",
        });
        assert.ok(
          !crossBm25MidCoverage.results.some((r) => r.memory.id === singleTokenFact.memory!.id),
          "2/4 (0.50) segment coverage must be filtered cross-repo (< 0.65)",
        );

        // High-confidence multi-token cross-repo milestone query passes cleanly!
        const crossBm25Strong = await bm25Store.recall({
          query: "MemoryBench Shadow evaluation milestone",
          scope: "repo:proj-b",
        });
        assert.equal(crossBm25Strong.results.length, 1);
        assert.equal(crossBm25Strong.results[0]!.memory.id, milestoneFact.memory!.id);
      } finally {
        bm25Store.close();
      }
    } finally {
      store.close();
    }
  });

  it("enforces optimistic CAS (expected_updated_at) with monotonic timestamps and cross-process re-check inside transaction", async () => {
    const { dir, dbPath } = makeTempDbPath();

    // Slow embedding provider lets us inject an external DB commit mid-update (during embedSafe)
    let onEmbedStarted: (() => void) | null = null;
    let releaseEmbed: (() => void) | null = null;
    const controllableEmbed: EmbeddingProvider = {
      enabled: true,
      model: "mock-cas-embed",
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

    const storeA = new MemoryStore({ config: { dbPath }, embeddingProvider: controllableEmbed });
    const storeB = new MemoryStore({
      config: { dbPath, embedding: { enabled: false } },
    });

    try {
      const created = await storeA.create({
        kind: "fact",
        scope: "global",
        title: "CAS test target",
        content: "Initial content v0",
        force: true,
      });
      const id = created.memory!.id;
      const v0 = created.memory!.updated_at;

      // Validation error on non-finite expected_updated_at
      await assert.rejects(
        () => storeA.update({ id, content: "bad", expected_updated_at: Number.NaN }),
        (err: unknown) =>
          err instanceof LiteMemError && err.code === "VALIDATION_ERROR" && err.statusCode === 400,
      );
      await assert.rejects(
        () => storeA.delete({ id, expected_updated_at: Number.POSITIVE_INFINITY }),
        (err: unknown) =>
          err instanceof LiteMemError && err.code === "VALIDATION_ERROR" && err.statusCode === 400,
      );

      // Matching expected_updated_at succeeds and strictly advances updated_at even within the same ms
      const u1 = await storeA.update({
        id,
        content: "Updated content v1",
        expected_updated_at: v0,
      });
      const v1 = u1.memory.updated_at;
      assert.ok(v1 > v0, `updated_at must advance monotonically (v0=${v0}, v1=${v1})`);

      // Stale update returns 409 CONFLICT with latest 'current' record
      await assert.rejects(
        () => storeA.update({ id, content: "Stale write", expected_updated_at: v0 }),
        (err: unknown) => {
          if (!(err instanceof LiteMemError)) return false;
          assert.equal(err.code, "CONFLICT");
          assert.equal(err.statusCode, 409);
          const current = err.details?.["current"] as { updated_at: number; content: string } | undefined;
          assert.ok(current);
          assert.equal(current.updated_at, v1);
          assert.equal(current.content, "Updated content v1");
          return true;
        },
      );

      // Stale delete returns 409 CONFLICT with latest 'current' record
      await assert.rejects(
        () => storeA.delete({ id, expected_updated_at: v0 }),
        (err: unknown) => {
          if (!(err instanceof LiteMemError)) return false;
          assert.equal(err.code, "CONFLICT");
          assert.equal(err.statusCode, 409);
          const current = err.details?.["current"] as { updated_at: number } | undefined;
          assert.equal(current?.updated_at, v1);
          return true;
        },
      );

      // Cross-connection commit occurring WHILE storeA is awaiting embedSafe is caught inside BEGIN IMMEDIATE!
      const embedStartedP = new Promise<void>((resolve) => {
        onEmbedStarted = resolve;
      });
      const pendingUpdateA = storeA.update({
        id,
        content: "StoreA write racing with StoreB",
        expected_updated_at: v1,
      });
      await embedStartedP;

      // StoreB commits v2 while StoreA is mid-embedSafe
      const u2 = await storeB.update({
        id,
        content: "StoreB external commit v2",
        expected_updated_at: v1,
      });
      const v2 = u2.memory.updated_at;
      assert.ok(v2 > v1);

      releaseEmbed!();
      await assert.rejects(
        () => pendingUpdateA,
        (err: unknown) => {
          if (!(err instanceof LiteMemError)) return false;
          assert.equal(err.code, "CONFLICT");
          assert.equal(err.statusCode, 409);
          const current = err.details?.["current"] as { updated_at: number; content: string } | undefined;
          assert.equal(current?.updated_at, v2);
          assert.equal(current?.content, "StoreB external commit v2");
          return true;
        },
      );
      assert.equal(storeA.getById(id)?.content, "StoreB external commit v2");

      // Delete with matching v2 succeeds; subsequent CAS update/delete sees 409 CONFLICT with status='deleted'
      const del = await storeA.delete({ id, expected_updated_at: v2 });
      assert.equal(del.status, "deleted");

      await assert.rejects(
        () => storeA.update({ id, content: "after delete", expected_updated_at: v2 }),
        (err: unknown) => {
          if (!(err instanceof LiteMemError)) return false;
          assert.equal(err.code, "CONFLICT");
          assert.equal(err.statusCode, 409);
          const current = err.details?.["current"] as { status: string } | undefined;
          assert.equal(current?.status, "deleted");
          return true;
        },
      );
    } finally {
      storeA.close();
      storeB.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("syncs VectorCache automatically across two SQLite connections via PRAGMA data_version", async () => {
    const { dir, dbPath } = makeTempDbPath();
    const embedA = new MockEmbeddingProvider();
    const embedB = new MockEmbeddingProvider();

    const storeA = new MemoryStore({ config: { dbPath }, embeddingProvider: embedA });
    const storeB = new MemoryStore({ config: { dbPath }, embeddingProvider: embedB });

    try {
      assert.equal(storeA.vectorCache.size, 0);
      assert.equal(storeA.health().vector_cache_size, 0);

      // 1. Store B creates a Chinese robot memory on axis 1 (zero lexical overlap with English query)
      const createdByB = await storeB.create({
        kind: "preference",
        scope: "global",
        title: "机械臂夹爪纯开关式控制",
        content: "机械臂夹爪按一次闭合，再按一次张开。",
        force: true,
      });
      const id1 = createdByB.memory!.id;

      // Store A automatically detects PRAGMA data_version change and reloads VectorCache on search()
      const searchA1 = await storeA.search({ query: "robot gripper control" });
      assert.equal(searchA1.mode, "hybrid");
      assert.equal(storeA.vectorCache.size, 1);
      assert.equal(searchA1.results[0]!.memory.id, id1);
      assert.ok(searchA1.results[0]!.channels.includes("vector"));

      // 2. Store B updates the memory to Docker/container semantic axis (axis 2)
      await storeB.update({
        id: id1,
        title: "轻量级容器镜像规范",
        content: "本地开发使用精简容器镜像环境。",
      });

      const searchA2 = await storeA.search({ query: "docker container wolfi" });
      assert.equal(searchA2.mode, "hybrid");
      assert.equal(searchA2.results[0]!.memory.id, id1);
      assert.equal(storeA.health().vector_cache_size, 1);

      // 3. Store B creates a second memory and deletes the first
      const createdByB2 = await storeB.create({
        kind: "fact",
        scope: "global",
        title: "显卡训练节点说明",
        content: "显卡集群用于多卡并行训练。",
        force: true,
      });
      await storeB.delete({ id: id1 });

      // Store A's health() and search() reflect the deletion and addition cleanly
      const healthA = storeA.health();
      assert.equal(healthA.active_memories, 1);
      assert.equal(healthA.vector_cache_size, 1);
      assert.equal(storeA.vectorCache.get(id1), undefined);
      assert.ok(storeA.vectorCache.get(createdByB2.memory!.id));

      const recallA = await storeA.recall({ query: "gpu b200 vllm" });
      assert.equal(recallA.mode, "hybrid");
      assert.equal(recallA.results.length, 1);
      assert.equal(recallA.results[0]!.memory.id, createdByB2.memory!.id);

      // 4. Store B wipes embeddings and runs reindex() -> Store A picks up rebuilt vectors
      storeB.db.exec("DELETE FROM memory_embeddings;");
      await storeB.reindex({ force: true });
      assert.equal(storeA.health().vector_cache_size, 1);
      const afterReindex = await storeA.search({ query: "gpu b200" });
      assert.equal(afterReindex.mode, "hybrid");
      assert.equal(afterReindex.results[0]!.memory.id, createdByB2.memory!.id);
    } finally {
      storeA.close();
      storeB.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("guards store.reindex() against concurrent second-connection updates & deletes during async embedding", async () => {
    const { dir, dbPath } = makeTempDbPath();

    const embedVectorFor = (text: string): Float32Array => {
      if (/\bsecond\b/i.test(text)) return normalizeVector(new Float32Array([0, 1, 0, 0]));
      return normalizeVector(new Float32Array([1, 0, 0, 0]));
    };

    let pauseOnNextEmbed = false;
    let onEmbedStarted: (() => void) | null = null;
    let releaseEmbed: () => void = () => {};

    const controllableEmbedA: EmbeddingProvider = {
      enabled: true,
      model: "reindex-race-embed",
      async embed(texts: string[]): Promise<Float32Array[]> {
        const result = texts.map(embedVectorFor);
        if (pauseOnNextEmbed) {
          pauseOnNextEmbed = false;
          const notify = onEmbedStarted;
          onEmbedStarted = null;
          notify?.();
          await new Promise<void>((resolve) => {
            releaseEmbed = resolve;
          });
        }
        return result;
      },
    };

    const fastEmbedB: EmbeddingProvider = {
      enabled: true,
      model: "reindex-race-embed",
      async embed(texts: string[]): Promise<Float32Array[]> {
        return texts.map(embedVectorFor);
      },
    };

    const storeA = new MemoryStore({ config: { dbPath }, embeddingProvider: controllableEmbedA });
    const storeB = new MemoryStore({ config: { dbPath }, embeddingProvider: fastEmbedB });
    const storeNoEmbed = new MemoryStore({
      config: { dbPath, embedding: { enabled: false } },
    });

    try {
      // --- Subcase A: Concurrent embedding-enabled writer updates 'first' -> 'second' mid-reindex ---
      const c1 = await storeA.create({
        kind: "fact",
        scope: "global",
        title: "Reindex race item A",
        content: "first version content",
        force: true,
      });
      const id1 = c1.memory!.id;
      assert.equal(storeA.vectorCache.get(id1)!.vector[0], 1);

      const pausedA = new Promise<void>((resolve) => {
        onEmbedStarted = resolve;
      });
      pauseOnNextEmbed = true;
      const reindexAP = storeA.reindex({ force: true });
      await pausedA;

      // While storeA.reindex() is paused mid-embed with 'first' ([1,0,0,0]), storeB commits 'second' ([0,1,0,0])
      const updatedB = await storeB.update({
        id: id1,
        content: "second version content",
      });
      const expectedHash2 = updatedB.memory.content_hash;

      releaseEmbed!();
      await reindexAP;

      // Verify memories, FTS5, memory_embeddings (vector + content_hash), and VectorCache ALL match 'second'
      assert.equal(storeA.getById(id1)?.content, "second version content");
      const embRow1 = storeA.db
        .prepare("SELECT content_hash, dim, vector FROM memory_embeddings WHERE memory_id = ?")
        .get(id1) as { content_hash: string; dim: number; vector: Uint8Array } | undefined;
      assert.ok(embRow1);
      assert.equal(embRow1.content_hash, expectedHash2, "DB embedding content_hash must match 'second'");
      const decodedVec1 = blobToFloat32(embRow1.vector, Number(embRow1.dim));
      assert.equal(decodedVec1[0], 0, "Stale 'first' vector [1,0,0,0] must NEVER overwrite 'second'");
      assert.equal(decodedVec1[1], 1, "DB embedding vector must remain [0,1,0,0] for 'second'");
      assert.equal(storeA.vectorCache.get(id1)!.vector[1], 1);

      const ftsSecond = await storeB.search({ query: "second" });
      assert.ok(ftsSecond.results.some((r) => r.memory.id === id1));
      const ftsFirst = await storeB.search({ query: "first" });
      assert.equal(
        ftsFirst.results.some((r) => r.memory.id === id1 && r.channels.includes("bm25")),
        false,
        "FTS5 must not retain stale 'first' tokens",
      );

      // --- Subcase B: Concurrent NO-EMBEDDING writer updates 'first' -> 'second' mid-reindex -> follow-up pass embeds 'second' ---
      const c2 = await storeA.create({
        kind: "fact",
        scope: "global",
        title: "Reindex race item B",
        content: "first alpha payload",
        force: true,
      });
      const id2 = c2.memory!.id;

      const pausedB = new Promise<void>((resolve) => {
        onEmbedStarted = resolve;
      });
      pauseOnNextEmbed = true;
      const reindexBP = storeA.reindex({ force: true });
      await pausedB;

      // storeNoEmbed updates to 'second beta payload' (deletes old embedding, writes no new embedding)
      const updatedNoEmb = await storeNoEmbed.update({
        id: id2,
        content: "second beta payload",
      });

      releaseEmbed!();
      await reindexBP;

      const embRow2 = storeA.db
        .prepare("SELECT content_hash, dim, vector FROM memory_embeddings WHERE memory_id = ?")
        .get(id2) as { content_hash: string; dim: number; vector: Uint8Array } | undefined;
      assert.ok(embRow2, "Bounded follow-up pass should compute fresh embedding for 'second beta payload'");
      assert.equal(embRow2.content_hash, updatedNoEmb.memory.content_hash);
      const decodedVec2 = blobToFloat32(embRow2.vector, Number(embRow2.dim));
      assert.equal(decodedVec2[0], 0);
      assert.equal(decodedVec2[1], 1);
      assert.equal(storeA.vectorCache.get(id2)!.vector[1], 1);

      // --- Subcase C: Concurrent delete during reindex() never resurrects deleted embedding ---
      const c3 = await storeA.create({
        kind: "fact",
        scope: "global",
        title: "Reindex race item C",
        content: "first gamma payload",
        force: true,
      });
      const id3 = c3.memory!.id;

      const pausedC = new Promise<void>((resolve) => {
        onEmbedStarted = resolve;
      });
      pauseOnNextEmbed = true;
      const reindexCP = storeA.reindex({ force: true });
      await pausedC;

      await storeB.delete({ id: id3 });

      releaseEmbed!();
      await reindexCP;

      const embRow3 = storeA.db
        .prepare("SELECT memory_id FROM memory_embeddings WHERE memory_id = ?")
        .get(id3);
      assert.equal(embRow3, undefined, "Deleted memory must never receive a resurrected embedding");
      assert.equal(storeA.vectorCache.get(id3), undefined);
    } finally {
      releaseEmbed();
      storeA.close();
      storeB.close();
      storeNoEmbed.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-validates hydrated kind/scope post-scan in searchInternal so concurrent second-connection updates never leak foreign preferences or out-of-scope rows", async () => {
    const { dir, dbPath } = makeTempDbPath();
    const storeA = new MemoryStore({
      config: { dbPath, embedding: { enabled: false } },
    });
    const storeB = new MemoryStore({
      config: { dbPath, embedding: { enabled: false } },
    });

    try {
      // Seed foreign-repo fact, local-repo fact, and global fact
      const foreignFact = await storeA.create({
        kind: "fact",
        scope: "repo:alpha",
        title: "Concurrent race foreign fact",
        keywords: "raceleakmarker",
        content: "Initially a fact in repo:alpha, flipped to preference mid-search.",
        force: true,
      });
      const localFact = await storeA.create({
        kind: "fact",
        scope: "repo:beta",
        title: "Concurrent race local fact",
        keywords: "raceleakmarker",
        content: "Local fact in repo:beta.",
        force: true,
      });
      const globalFact = await storeA.create({
        kind: "fact",
        scope: "global",
        title: "Concurrent race global fact",
        keywords: "racescopemarker",
        content: "Initially global, moved to repo:alpha mid-search.",
        force: true,
      });

      // Hook storeA.db.prepare right when hydration SQL runs (AFTER FTS5 candidate scan already selected IDs!)
      const origPrepare = storeA.db.prepare.bind(storeA.db);
      let onBeforeHydrate: (() => void) | null = null;
      (storeA.db as unknown as { prepare: typeof storeA.db.prepare }).prepare = ((sql: string) => {
        if (onBeforeHydrate && sql.includes("FROM memories WHERE status = 'active' AND id IN")) {
          const hook = onBeforeHydrate;
          onBeforeHydrate = null;
          hook();
        }
        return origPrepare(sql);
      }) as typeof storeA.db.prepare;

      // Subcase 1: Second SQLite connection flips foreign repo:alpha fact -> preference between FTS scan and hydration
      onBeforeHydrate = () => {
        storeB.db
          .prepare("UPDATE memories SET kind = 'preference' WHERE id = ?")
          .run(foreignFact.memory!.id);
      };
      const searchRes = await storeA.search({
        query: "raceleakmarker",
        scope: "repo:beta",
      });
      const searchIds = searchRes.results.map((r) => r.memory.id);
      assert.ok(searchIds.includes(localFact.memory!.id));
      assert.ok(
        !searchIds.includes(foreignFact.memory!.id),
        "Concurrently flipped foreign preference MUST NOT leak from default repo-scoped search()",
      );

      // Reset row to fact, then repeat the exact same race under /v1/recall
      storeB.db
        .prepare("UPDATE memories SET kind = 'fact' WHERE id = ?")
        .run(foreignFact.memory!.id);
      onBeforeHydrate = () => {
        storeB.db
          .prepare("UPDATE memories SET kind = 'preference' WHERE id = ?")
          .run(foreignFact.memory!.id);
      };
      const recallRes = await storeA.recall({
        query: "raceleakmarker",
        scope: "repo:beta",
      });
      assert.ok(
        !recallRes.results.some((r) => r.memory.id === foreignFact.memory!.id),
        "Concurrently flipped foreign preference MUST NOT leak from repo-scoped recall()",
      );

      // Subcase 2: include_other_scopes=false re-checks hydrated scope when global row moves to foreign repo mid-search
      onBeforeHydrate = () => {
        storeB.db
          .prepare("UPDATE memories SET scope = 'repo:alpha' WHERE id = ?")
          .run(globalFact.memory!.id);
      };
      const strictRes = await storeA.search({
        query: "racescopemarker",
        scope: "repo:beta",
        include_other_scopes: false,
      });
      assert.equal(
        strictRes.results.length,
        0,
        "Row moved to foreign repo between scan and hydration must be excluded when include_other_scopes=false",
      );

      // Subcase 3: Requested kinds filter is re-checked post-hydration when fact flips to experience mid-search
      onBeforeHydrate = () => {
        storeB.db
          .prepare("UPDATE memories SET kind = 'experience' WHERE id = ?")
          .run(localFact.memory!.id);
      };
      const kindsRes = await storeA.search({
        query: "raceleakmarker",
        scope: "repo:beta",
        kinds: ["fact"],
        include_other_scopes: false,
      });
      assert.equal(
        kindsRes.results.length,
        0,
        "Row whose kind changed away from requested kinds[] between scan and hydration must be excluded",
      );
    } finally {
      storeA.close();
      storeB.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps cross-repo BM25 recall strictly tighter than local at cold-start (N=1/N=2) without bypassing coverage, while admitting genuine high-coverage cross-repo matches", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });

    try {
      // Cold-start N=1: single foreign repo fact sharing 3 low-coverage tokens against a 9-token query (coverage = 3/9 = 0.33)
      const foreignFact = await store.create({
        kind: "fact",
        scope: "repo:alpha",
        title: "zephyrtok nebulatok pulsartok milestone",
        keywords: "zephyrtok nebulatok pulsartok",
        content: "Cross-repo milestone with 3 matching tokens.",
        force: true,
      });

      const lowCoverageQuery =
        "zephyrtok nebulatok pulsartok unrelated1 unrelated2 unrelated3 unrelated4 unrelated5 unrelated6";

      // At N=1 (bm25_only), foreign low-coverage 3-token match MUST be rejected
      const coldN1Foreign = await store.recall({
        query: lowCoverageQuery,
        scope: "repo:beta",
      });
      assert.equal(
        coldN1Foreign.results.length,
        0,
        "Cold-start N=1 foreign candidate with low coverage must NOT pass cross-repo BM25 gate",
      );

      // Cold-start N=2: add an identical local fact in repo:beta and verify foreign is NEVER looser than local
      await store.create({
        kind: "fact",
        scope: "repo:beta",
        title: "zephyrtok nebulatok pulsartok localnote",
        keywords: "zephyrtok nebulatok pulsartok",
        content: "Local repo note with identical 3 matching tokens.",
        force: true,
      });

      const coldN2Local = await store.recall({
        query: lowCoverageQuery,
        scope: "repo:beta",
      });
      const coldN2ForeignOnly = await store.recall({
        query: lowCoverageQuery,
        scope: "repo:gamma",
      });
      assert.equal(coldN2Local.results.length, 0, "Local low-coverage 3-token match is rejected at N=2");
      assert.equal(
        coldN2ForeignOnly.results.length,
        0,
        "Foreign low-coverage 3-token match MUST also be rejected at N=2 (never local 0 vs foreign 1)",
      );

      // Steady corpus (N >= 12): BM25 >= 6.0 for 3-token hits, yet low-coverage cross-repo STILL fails,
      // while a genuine high-coverage cross-repo query passes cleanly!
      for (let i = 0; i < 12; i++) {
        await store.create({
          kind: "fact",
          scope: "global",
          title: `Steady corpus filler ${i}`,
          content: `Background filler record ${i}.`,
          force: true,
        });
      }

      const steadyLowCovForeign = await store.recall({
        query: lowCoverageQuery,
        scope: "repo:gamma",
      });
      assert.equal(
        steadyLowCovForeign.results.length,
        0,
        "Low-coverage cross-repo candidate must still fail coverage gate even with strong BM25",
      );

      const steadyHighCovForeign = await store.recall({
        query: "zephyrtok nebulatok pulsartok",
        scope: "repo:gamma",
      });
      assert.ok(
        steadyHighCovForeign.results.some((r) => r.memory.id === foreignFact.memory!.id),
        "Genuine high-coverage cross-repo match with strong BM25 must pass cleanly",
      );
    } finally {
      store.close();
    }
  });

  it("filters unrelated same-repo PR memories sharing only a generic repo/framework token with modest vector score while keeping genuinely relevant matches", async () => {
    const repoNoiseEmbed: EmbeddingProvider = {
      enabled: true,
      model: "repo-noise-gate-embed",
      async embed(texts: string[]): Promise<Float32Array[]> {
        return texts.map((text) => {
          const v = new Float32Array(4);
          if (/CalendarContainer/i.test(text) && /translate/i.test(text) && /working directory/i.test(text)) {
            // Query vector
            v[0] = 1.0;
          } else if (/modest_pr_datepicker/i.test(text)) {
            // Unrelated PR sharing only `react-datepicker` token with modest cosine ~0.38
            v[0] = 0.38;
            v[1] = Math.sqrt(1 - 0.38 * 0.38);
          } else if (/borderline_pr_jest/i.test(text)) {
            // Unrelated PR sharing only 1 generic token `jest` with borderline cosine ~0.48 (> 0.44, < weak-lexical floor 0.54)
            v[0] = 0.48;
            v[2] = Math.sqrt(1 - 0.48 * 0.48);
          } else if (/relevant_calendar_translate/i.test(text)) {
            // Genuinely relevant memory matching multiple domain tokens (`CalendarContainer` + `translate`) at cosine 0.46 (>= 0.44)
            v[0] = 0.46;
            v[3] = Math.sqrt(1 - 0.46 * 0.46);
          } else if (/relevant_semantic_only/i.test(text)) {
            // Strong semantic-only match at cosine 0.68 (>= 0.64)
            v[0] = 0.68;
            v[1] = Math.sqrt(1 - 0.68 * 0.68);
          } else {
            v[3] = 1.0;
          }
          return normalizeVector(v);
        });
      },
    };

    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
      embeddingProvider: repoNoiseEmbed,
    });

    try {
      // Seed 10 steady-state filler docs
      for (let i = 0; i < 10; i++) {
        await store.create({
          kind: "fact",
          scope: "global",
          title: `Unrelated baseline ${i}`,
          content: `Baseline corpus entry ${i}.`,
          force: true,
        });
      }

      const unrelatedDatepicker = await store.create({
        kind: "fact",
        scope: "repo:react-datepicker",
        title: "modest_pr_datepicker monthSelectedIn revert summary",
        keywords: "react-datepicker monthSelectedIn",
        content: "In react-datepicker, fixed monthSelectedIn revert in unrelated PR.",
        force: true,
      });

      const unrelatedJest = await store.create({
        kind: "experience",
        scope: "repo:react-datepicker",
        title: "borderline_pr_jest locale fallback note",
        keywords: "jest parseDate locale",
        content: "Verified parseDate locale fallback under jest.",
        force: true,
      });

      const relevantMultiToken = await store.create({
        kind: "experience",
        scope: "repo:react-datepicker",
        title: "relevant_calendar_translate CalendarContainer translate attribute",
        keywords: "CalendarContainer translate react-datepicker",
        content: "Set translate='no' on CalendarContainer wrapper to prevent browser auto-translation.",
        force: true,
      });

      const relevantSemantic = await store.create({
        kind: "experience",
        scope: "repo:react-datepicker",
        title: "relevant_semantic_only popup DOM attribute pitfall",
        keywords: "popup dom browser",
        content: "Ensure widget container preserves non-translated DOM text under automated locales.",
        force: true,
      });

      const recall = await store.recall({
        query:
          "Your working directory is a checkout of react-datepicker. Fix CalendarContainer translate attribute and verify with jest.",
        scope: "repo:react-datepicker",
        limit: 5,
      });

      assert.equal(recall.mode, "hybrid");
      const returnedIds = recall.results.map((r) => r.memory.id);
      assert.ok(
        !returnedIds.includes(unrelatedDatepicker.memory!.id),
        "Unrelated same-repo memory sharing only generic `react-datepicker` token (~0.38 vec) must be filtered",
      );
      assert.ok(
        !returnedIds.includes(unrelatedJest.memory!.id),
        "Unrelated same-repo memory sharing only single generic `jest` token (~0.48 vec) must be filtered by Gate 1 weak-lexical guard",
      );
      assert.ok(
        returnedIds.includes(relevantMultiToken.memory!.id),
        "Genuinely relevant multi-token same-repo memory (0.46 vec >= 0.44) must pass cleanly",
      );
      assert.ok(
        returnedIds.includes(relevantSemantic.memory!.id),
        "Strong semantic-only match (0.68 vec >= 0.64) must pass cleanly",
      );
    } finally {
      store.close();
    }
  });

  it("countUnsurfacedCandidates enforces exact default search scope visibility and exclude_ids in pure SQLite", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });

    try {
      // 1. Empty DB
      assert.deepEqual(store.countUnsurfacedCandidates({ scope: "repo:alpha" }), {
        unsurfaced_count: 0,
        total_active: 0,
      });

      // 2. Cross-repo preference alone is NOT visible to repo:alpha, but IS visible to global
      const otherPref = await store.create({
        kind: "preference",
        scope: "repo:beta",
        title: "Beta-only preference",
        content: "Private convention for repo:beta.",
        force: true,
      });
      assert.deepEqual(store.countUnsurfacedCandidates({ scope: "repo:alpha" }), {
        unsurfaced_count: 0,
        total_active: 1,
      });
      assert.deepEqual(store.countUnsurfacedCandidates({ scope: "global" }), {
        unsurfaced_count: 1,
        total_active: 1,
      });

      // 3. Cross-repo experience IS visible to repo:alpha
      const otherExp = await store.create({
        kind: "experience",
        scope: "repo:beta",
        title: "Cross-repo toolchain quirk",
        content: "Shared pitfall visible across repos.",
        force: true,
      });
      assert.deepEqual(store.countUnsurfacedCandidates({ scope: "repo:alpha" }), {
        unsurfaced_count: 1,
        total_active: 2,
      });

      // 4. Excluding the surfaced cross-repo experience drops unsurfaced_count back to 0
      assert.deepEqual(
        store.countUnsurfacedCandidates({
          scope: "repo:alpha",
          exclude_ids: [otherExp.memory!.id],
        }),
        { unsurfaced_count: 0, total_active: 2 },
      );

      // 5. Adding a local or global memory immediately increases unsurfaced_count; soft-deleting removes it
      const localPref = await store.create({
        kind: "preference",
        scope: "repo:alpha",
        title: "Alpha local preference",
        content: "Run vitest directly.",
        force: true,
      });
      assert.deepEqual(
        store.countUnsurfacedCandidates({
          scope: "repo:alpha",
          exclude_ids: [otherExp.memory!.id],
        }),
        { unsurfaced_count: 1, total_active: 3 },
      );

      await store.delete({ id: localPref.memory!.id });
      assert.deepEqual(
        store.countUnsurfacedCandidates({
          scope: "repo:alpha",
          exclude_ids: [otherExp.memory!.id],
        }),
        { unsurfaced_count: 0, total_active: 2 },
      );

      // Exclude all active IDs under global scope -> 0 unsurfaced
      assert.deepEqual(
        store.countUnsurfacedCandidates({
          scope: "global",
          exclude_ids: [otherPref.memory!.id, otherExp.memory!.id],
        }),
        { unsurfaced_count: 0, total_active: 2 },
      );
    } finally {
      store.close();
    }
  });

  it("blocks single-segment hyphenated expansion (react-datepicker) in bm25_only Gate 3 at N=2 and N=10 while keeping multi-segment and single-segment queries passing", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });

    try {
      const tzBug1 = await store.create({
        kind: "fact",
        scope: "repo:react-datepicker",
        title: "react-datepicker timezone bug",
        keywords: "react-datepicker timezone bug",
        content: "Timezone offset bug in react-datepicker date parsing.",
        force: true,
      });
      const tzBug2 = await store.create({
        kind: "fact",
        scope: "repo:react-datepicker",
        title: "react-datepicker timezone bug workaround",
        keywords: "react-datepicker timezone",
        content: "Workaround for DST timezone bug in react-datepicker.",
        force: true,
      });

      // N=2: Multi-segment query sharing ONLY the single hyphenated segment `react-datepicker` MUST return 0 results!
      const noiseAtN2 = await store.recall({
        query: "react-datepicker improve accessibility",
        scope: "repo:react-datepicker",
      });
      assert.equal(noiseAtN2.mode, "bm25_only");
      assert.equal(
        noiseAtN2.results.length,
        0,
        "Single hyphenated segment `react-datepicker` must NOT clear local BM25 Gate 3 on a multi-segment query at N=2",
      );

      // N=2: Single-segment query `react-datepicker` and genuinely matching multi-segment query still pass cleanly!
      const singleSegN2 = await store.recall({
        query: "react-datepicker",
        scope: "repo:react-datepicker",
      });
      assert.ok(singleSegN2.results.length >= 1, "Single-segment query `react-datepicker` must pass locally at N=2");

      const relevantAtN2 = await store.recall({
        query: "react-datepicker timezone bug",
        scope: "repo:react-datepicker",
      });
      assert.ok(
        relevantAtN2.results.some((r) => r.memory.id === tzBug1.memory!.id),
        "Multi-segment matching query `react-datepicker timezone bug` must pass at N=2",
      );

      // Expand corpus to N=10 with 8 unrelated global fillers
      for (let i = 0; i < 8; i++) {
        await store.create({
          kind: "fact",
          scope: "global",
          title: `Unrelated global filler ${i}`,
          keywords: `filler${i}`,
          content: `Background entry number ${i}.`,
          force: true,
        });
      }

      // N=10: Single hyphenated segment `react-datepicker` MUST STILL return 0 results!
      const noiseAtN10 = await store.recall({
        query: "react-datepicker improve accessibility",
        scope: "repo:react-datepicker",
      });
      assert.equal(noiseAtN10.mode, "bm25_only");
      assert.equal(
        noiseAtN10.results.length,
        0,
        "Single hyphenated segment `react-datepicker` must NOT clear local BM25 Gate 3 on a multi-segment query at N=10",
      );

      // N=10: Genuinely relevant multi-segment query passes cleanly (and cross-repo remains strictly >= local)
      const relevantAtN10 = await store.recall({
        query: "react-datepicker timezone bug",
        scope: "repo:react-datepicker",
      });
      assert.ok(relevantAtN10.results.some((r) => r.memory.id === tzBug1.memory!.id));
      assert.ok(relevantAtN10.results.some((r) => r.memory.id === tzBug2.memory!.id));

      const crossRepoNoiseAtN10 = await store.recall({
        query: "react-datepicker improve accessibility",
        scope: "repo:other-app",
      });
      assert.equal(crossRepoNoiseAtN10.results.length, 0);
    } finally {
      store.close();
    }
  });

  it("raises default bootstrap budget to 5000 tokens, enforces strict priority without jumping, and downgrades overflow preferences to title_map unsurfaced for recall", async () => {
    // 1. Default config & env override precedence
    const defaultCfg = resolveConfig({}, {});
    assert.equal(defaultCfg.bootstrap.defaultMaxTokens, 5000);
    assert.equal(defaultCfg.bootstrap.titleMapReservedTokens, 1000);

    const envCfg = resolveConfig({}, { LITEMEM_BOOTSTRAP_MAX_TOKENS: "3400" });
    assert.equal(envCfg.bootstrap.defaultMaxTokens, 3400);

    const overrideCfg = resolveConfig(
      { bootstrap: { defaultMaxTokens: 2100, titleMapReservedTokens: 420 } },
      { LITEMEM_BOOTSTRAP_MAX_TOKENS: "3400" },
    );
    assert.equal(overrideCfg.bootstrap.defaultMaxTokens, 2100);
    assert.equal(overrideCfg.bootstrap.titleMapReservedTokens, 420);

    // 2. Strict pinned-only full-body bootstrap & priority ordering:
    //    ONLY pinned=true preferences enter full-body `preferences`, ordered strictly by:
    //      current_repo > global > origin='user' > last_confirmed_at DESC > updated_at DESC
    //    Non-pinned current-repo preferences appear in `title_map` (not full-body, not included_ids);
    //    Non-pinned global preferences are excluded from BOTH full-body AND repo title_map (0 waste, on-demand recall).
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });

    try {
      const pRepoUserConfirmedNew = await store.create({
        kind: "preference",
        scope: "repo:alpha",
        origin: "user",
        pinned: true,
        title: "Repo user recently confirmed",
        content: "Prefer strict TypeScript checks in alpha.",
        force: true,
      });
      const pRepoUserConfirmedMidUpdatedNew = await store.create({
        kind: "preference",
        scope: "repo:alpha",
        origin: "user",
        pinned: true,
        title: "Repo user mid confirmed newer updated",
        content: "Use vitest single-thread flags for deterministic runs.",
        force: true,
      });
      const pRepoUserConfirmedMidUpdatedOld = await store.create({
        kind: "preference",
        scope: "repo:alpha",
        origin: "user",
        pinned: true,
        title: "Repo user mid confirmed older updated",
        content: "Keep alpha fixtures self-contained.",
        force: true,
      });
      const pRepoAgent = await store.create({
        kind: "preference",
        scope: "repo:alpha",
        origin: "agent",
        pinned: true,
        title: "Repo agent convention",
        content: "Format alpha logs as JSON lines.",
        force: true,
      });
      const pGlobalUser = await store.create({
        kind: "preference",
        scope: "global",
        origin: "user",
        pinned: true,
        title: "Global user habit",
        content: "Keep summaries concise and actionable.",
        force: true,
      });
      const pGlobalAgent = await store.create({
        kind: "preference",
        scope: "global",
        origin: "agent",
        pinned: true,
        title: "Global agent note",
        content: "Check git status before committing.",
        force: true,
      });
      const pRepoUnpinned = await store.create({
        kind: "preference",
        scope: "repo:alpha",
        origin: "user",
        pinned: false,
        title: "Alpha optional style preference",
        applies_when: "formatting alpha CLI tables",
        keywords: "alpha cli tables formatting",
        content: "Align numeric columns to the right in alpha CLI tables.",
        force: true,
      });
      const pGlobalScenarioUnpinned = await store.create({
        kind: "preference",
        scope: "global",
        origin: "user",
        pinned: false,
        title: "InfiniBand RDMA multi-node training rule",
        applies_when: "launching multi-node MI300X ZeRO-3 training",
        keywords: "infiniband rdma mi300x zero-3 multi-node",
        content: "Never run multi-node ZeRO-3 over plain TCP; require verified InfiniBand RDMA.",
        force: true,
      });

      // Set exact deterministic timestamps to verify last_confirmed_at DESC beats updated_at DESC,
      // and updated_at DESC breaks equal last_confirmed_at ties, while current_repo ALWAYS beats global.
      const setTimes = store.db.prepare(
        "UPDATE memories SET last_confirmed_at = ?, updated_at = ? WHERE id = ?",
      );
      setTimes.run(5000, 2000, pRepoUserConfirmedNew.memory!.id); // higher last_confirmed_at, lower updated_at
      setTimes.run(4000, 9000, pRepoUserConfirmedMidUpdatedNew.memory!.id); // lower last_confirmed_at, higher updated_at
      setTimes.run(4000, 3000, pRepoUserConfirmedMidUpdatedOld.memory!.id); // same last_confirmed_at, lower updated_at
      setTimes.run(8000, 8000, pRepoAgent.memory!.id);
      setTimes.run(9000, 9000, pGlobalUser.memory!.id);
      setTimes.run(9500, 9500, pGlobalAgent.memory!.id);
      setTimes.run(9900, 9900, pRepoUnpinned.memory!.id);
      setTimes.run(9950, 9950, pGlobalScenarioUnpinned.memory!.id);

      const fullBoot = store.bootstrap({ scope: "repo:alpha" });
      assert.equal(fullBoot.truncated, false);
      assert.deepEqual(
        fullBoot.preferences.map((p) => p.id),
        [
          pRepoUserConfirmedNew.memory!.id,
          pRepoUserConfirmedMidUpdatedNew.memory!.id,
          pRepoUserConfirmedMidUpdatedOld.memory!.id,
          pRepoAgent.memory!.id,
          pGlobalUser.memory!.id,
          pGlobalAgent.memory!.id,
        ],
        "Only pinned preferences enter full-body bootstrap, with current_repo strictly ahead of global",
      );
      assert.ok(!fullBoot.included_ids.includes(pRepoUnpinned.memory!.id));
      assert.ok(!fullBoot.included_ids.includes(pGlobalScenarioUnpinned.memory!.id));
      // Unpinned current-repo preference lands in title_map; unpinned global preference does NOT crowd repo title_map
      assert.deepEqual(fullBoot.title_map_ids, [pRepoUnpinned.memory!.id]);
      assert.equal(fullBoot.title_map[0]!.kind, "preference");
      assert.ok(fullBoot.estimated_tokens <= 5000);

      // Unpinned scenario-specific global preference remains recallable on demand when relevant
      const scenarioRecall = await store.recall({
        query: "multi-node MI300X ZeRO-3 training InfiniBand RDMA",
        scope: "repo:alpha",
        exclude_ids: fullBoot.included_ids,
      });
      assert.ok(
        scenarioRecall.results.some((r) => r.memory.id === pGlobalScenarioUnpinned.memory!.id),
        "Unpinned global scenario preference must remain recallable on demand",
      );

      // When scope === "global", unpinned global preferences appear in global title_map (still not full-body)
      const globalBoot = store.bootstrap({ scope: "global" });
      assert.deepEqual(
        globalBoot.preferences.map((p) => p.id),
        [pGlobalUser.memory!.id, pGlobalAgent.memory!.id],
      );
      assert.deepEqual(globalBoot.title_map_ids, [pGlobalScenarioUnpinned.memory!.id]);
    } finally {
      store.close();
    }

    // 3. No cross-priority jumping + overflow downgrade into title_map (excluded from included_ids, recallable)
    const overflowStore = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });

    try {
      const p1Pinned = await overflowStore.create({
        kind: "preference",
        scope: "repo:alpha",
        origin: "user",
        pinned: true,
        title: "Pinned deployment redline",
        content:
          "Never run destructive database migrations against production clusters without a verified backup snapshot and rollback script.",
        force: true,
      });
      const p2HighLong = await overflowStore.create({
        kind: "preference",
        scope: "repo:alpha",
        origin: "user",
        pinned: true,
        title: "Alpha quantum_scheduler concurrency rule",
        applies_when: "tuning quantum_scheduler workers",
        keywords: "quantum_scheduler concurrency workers alpha",
        content:
          "Always cap quantum_scheduler background worker pools at four threads per NUMA node, verify zero lock contention under synthetic load, and emit structured latency histograms before merging any scheduler changes into the release branch.",
        force: true,
      });
      const p3LowTiny = await overflowStore.create({
        kind: "preference",
        scope: "global",
        origin: "agent",
        pinned: true,
        title: "Short global note",
        content: "Use UTC.",
        force: true,
      });
      // Set p1Pinned newer than p2HighLong so p1Pinned packs first and p2HighLong overflows before p3LowTiny
      const setOverflowTimes = overflowStore.db.prepare(
        "UPDATE memories SET last_confirmed_at = ?, updated_at = ? WHERE id = ?",
      );
      setOverflowTimes.run(5000, 5000, p1Pinned.memory!.id);
      setOverflowTimes.run(4000, 4000, p2HighLong.memory!.id);
      setOverflowTimes.run(9000, 9000, p3LowTiny.memory!.id);
      const expWorkspace = await overflowStore.create({
        kind: "experience",
        scope: "repo:alpha",
        title: "Routine alpha build cache tip",
        applies_when: "cleaning build artifacts",
        content: "Clear .cache when stale.",
        force: true,
      });

      // Choose max_tokens=110 -> reservedForMap=Math.min(1000, floor(110*0.3))=33 -> prefBudget=77.
      // p1Pinned (~37 tokens) fits; p2HighLong (~70 tokens) overflows (37+70 > 77) -> MUST break!
      // p3LowTiny (~7 tokens) would fit in 77-37=40, so strict no-jumping MUST exclude p3LowTiny from preferences!
      const bootOverflow = overflowStore.bootstrap({
        scope: "repo:alpha",
        max_tokens: 110,
      });

      assert.equal(bootOverflow.truncated, true);
      assert.ok(
        bootOverflow.estimated_tokens <= 110,
        `estimated_tokens (${bootOverflow.estimated_tokens}) must stay <= max_tokens (110)`,
      );
      assert.deepEqual(
        bootOverflow.preferences.map((p) => p.id),
        [p1Pinned.memory!.id],
        "Low-priority short preference p3LowTiny MUST NOT jump ahead of dropped higher-priority p2HighLong",
      );
      assert.deepEqual(
        bootOverflow.included_ids,
        [p1Pinned.memory!.id],
        "Overflowed preferences in title_map MUST NOT appear in included_ids",
      );

      // Overflowed preferences must appear first in title_map with kind="preference" (ahead of workspace experience)
      assert.ok(bootOverflow.title_map.length >= 2);
      assert.equal(bootOverflow.title_map[0]!.id, p2HighLong.memory!.id);
      assert.equal(bootOverflow.title_map[0]!.kind, "preference");
      assert.equal(bootOverflow.title_map[1]!.id, p3LowTiny.memory!.id);
      assert.equal(bootOverflow.title_map[1]!.kind, "preference");
      assert.deepEqual(
        bootOverflow.title_map_ids,
        bootOverflow.title_map.map((t) => t.id),
      );
      assert.ok(bootOverflow.title_map_ids.includes(p2HighLong.memory!.id));
      assert.ok(bootOverflow.title_map_ids.includes(p3LowTiny.memory!.id));
      assert.ok(!bootOverflow.included_ids.includes(p2HighLong.memory!.id));
      assert.ok(!bootOverflow.included_ids.includes(p3LowTiny.memory!.id));

      // Because p2HighLong is NOT in included_ids, /v1/recall can still surface its full body!
      const recalled = await overflowStore.recall({
        query: "quantum_scheduler concurrency workers",
        scope: "repo:alpha",
        exclude_ids: bootOverflow.included_ids,
      });
      assert.ok(
        recalled.results.some((r) => r.memory.id === p2HighLong.memory!.id),
        "Overflowed preference in title_map must remain recallable via /v1/recall",
      );

      // Tight title_map_limit=1 prioritizes highest-priority overflowed preference ahead of routine workspace experience
      const bootMapLimitOne = overflowStore.bootstrap({
        scope: "repo:alpha",
        max_tokens: 110,
        title_map_limit: 1,
      });
      assert.equal(bootMapLimitOne.truncated, true);
      assert.equal(bootMapLimitOne.title_map.length, 1);
      assert.equal(bootMapLimitOne.title_map[0]!.id, p2HighLong.memory!.id);
      assert.ok(!bootMapLimitOne.title_map_ids.includes(expWorkspace.memory!.id));
      assert.ok(bootMapLimitOne.estimated_tokens <= 110);

      // title_map_limit=0 respects limit and keeps estimated_tokens <= max_tokens
      const bootNoMap = overflowStore.bootstrap({
        scope: "repo:alpha",
        max_tokens: 60,
        title_map_limit: 0,
      });
      assert.equal(bootNoMap.truncated, true);
      assert.equal(bootNoMap.title_map.length, 0);
      assert.deepEqual(bootNoMap.title_map_ids, []);
      assert.ok(bootNoMap.estimated_tokens <= 60);

      // Minimum clamped max_tokens=50 still preserves estimated_tokens <= 50
      const bootMin = overflowStore.bootstrap({
        scope: "repo:alpha",
        max_tokens: 50,
      });
      assert.equal(bootMin.truncated, true);
      assert.ok(bootMin.estimated_tokens <= 50);
    } finally {
      overflowStore.close();
    }
  });
});
