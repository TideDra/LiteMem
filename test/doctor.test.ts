import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  computeContentHash,
  DEFAULT_DOCTOR_COOLDOWN_TTL_MS,
  float32ToBlob,
  MAX_DOCTOR_COOLDOWN_TTL_MS,
  MemoryStore,
  normalizeVector,
  SCHEMA_VERSION,
  startHttpServer,
  type DoctorReport,
  type EmbeddingProvider,
} from "../src/index.ts";

class TaggedMockEmbeddingProvider implements EmbeddingProvider {
  readonly enabled = true;
  readonly model = "mock-doctor-embed-v1";

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      if (text.includes("[ND_A]")) return normalizeVector([1.0, 0.0, 0, 0, 0, 0, 0, 0]);
      if (text.includes("[ND_B]")) return normalizeVector([0.99, 0.14, 0, 0, 0, 0, 0, 0]);
      if (text.includes("[SP_1]")) return normalizeVector([0, 1.0, 0.05, 0, 0, 0, 0, 0]);
      if (text.includes("[SP_2]")) return normalizeVector([0, 0.99, 0.12, 0, 0, 0, 0, 0]);
      if (text.includes("[SP_3]")) return normalizeVector([0, 0.98, 0.18, 0, 0, 0, 0, 0]);
      if (text.includes("[SK_TARGET]")) return normalizeVector([0, 0, 0, 1.0, 0.02, 0, 0, 0]);
      if (text.includes("[SK_EXP1]")) return normalizeVector([0, 0, 0, 0.99, 0.12, 0, 0, 0]);
      if (text.includes("[SK_EXP2]")) return normalizeVector([0, 0, 0, 0.98, 0.18, 0, 0, 0]);
      if (text.includes("[MEGA_SP]")) return normalizeVector([0, 0, 0, 0, 0, 1.0, 0, 0]);
      if (text.includes("[BIG_ND]")) return normalizeVector([0, 0, 0, 0, 0, 0, 1.0, 0]);
      return normalizeVector([0, 0, 0, 0, 0, 0, 0, 1]);
    });
  }
}

function makeTempDb(): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-doctor-cooldown-"));
  return { dir, dbPath: path.join(dir, "litemem.db") };
}

describe("Doctor SQLite v4 migration, self-invalidating fingerprints, and review cooldowns", () => {
  it("migrates SQLite v3 -> v5 idempotently, preserves all existing rows, and passes integrity checks", async () => {
    assert.equal(SCHEMA_VERSION, 5);
    const { dir, dbPath } = makeTempDb();

    // 1. Create a genuine v3 database (4 tables, user_version=3, no doctor_cooldowns)
    const v3 = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
    v3.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('preference', 'experience', 'fact', 'skill')),
        scope TEXT NOT NULL DEFAULT 'global',
        title TEXT NOT NULL,
        applies_when TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        keywords TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL DEFAULT 'agent' CHECK (origin IN ('user', 'agent')),
        pinned INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deleted')),
        superseded_by TEXT REFERENCES memories(id),
        content_hash TEXT NOT NULL,
        source_session TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_confirmed_at INTEGER NOT NULL,
        recall_count INTEGER NOT NULL DEFAULT 0,
        last_recalled_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE VIRTUAL TABLE memories_fts USING fts5(
        memory_id UNINDEXED,
        scope UNINDEXED,
        kind UNINDEXED,
        title_tokens,
        keyword_tokens,
        body_tokens,
        tokenize = 'unicode61 remove_diacritics 2'
      );
      CREATE TABLE memory_embeddings (
        memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vector BLOB NOT NULL,
        content_hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE memory_revisions (
        rev_id INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('create', 'update', 'supersede', 'delete')),
        prev_snapshot TEXT,
        reason TEXT,
        source_session TEXT,
        created_at INTEGER NOT NULL
      );
      PRAGMA user_version = 3;
    `);

    const vec = normalizeVector([1, 0, 0, 0, 0, 0, 0, 0]);
    const contentHash = computeContentHash("v3 Fact", "always", "Preserved v3 fact body.");
    v3.prepare(
      `INSERT INTO memories (
         id, kind, scope, title, applies_when, content, keywords,
         origin, pinned, status, superseded_by, content_hash,
         source_session, created_at, updated_at, last_confirmed_at,
         recall_count, last_recalled_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "m_v3_keep",
      "fact",
      "global",
      "v3 Fact",
      "always",
      "Preserved v3 fact body.",
      "v3 fact",
      "user",
      0,
      "active",
      null,
      contentHash,
      "sess-v3",
      1700000001,
      1700000002,
      1700000003,
      7,
      1700000099,
    );
    v3.prepare(
      `INSERT INTO memory_embeddings (memory_id, model, dim, vector, content_hash, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("m_v3_keep", "mock-doctor-embed-v1", 8, float32ToBlob(vec), contentHash, 1700000002);
    v3.prepare(
      `INSERT INTO memories_fts (memory_id, scope, kind, title_tokens, keyword_tokens, body_tokens)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("m_v3_keep", "global", "fact", "v3 fact", "v3 fact", "preserved v3 fact body");
    v3.prepare(
      `INSERT INTO memory_revisions (memory_id, action, prev_snapshot, reason, source_session, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("m_v3_keep", "create", null, "initial v3", "sess-v3", 1700000001);
    v3.close();

    // 2. Open with MemoryStore -> triggers v3 -> v4 additive migration
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new TaggedMockEmbeddingProvider(),
    });
    try {
      const uv = store.db.prepare("PRAGMA user_version").get() as { user_version: number };
      assert.equal(uv.user_version, 5);

      const quickCheck = store.db.prepare("PRAGMA quick_check").get() as { quick_check: string };
      assert.equal(quickCheck.quick_check, "ok");

      const fkCheck = store.db.prepare("PRAGMA foreign_key_check").all();
      assert.deepEqual(fkCheck, []);

      const tables = store.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'memories_fts_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>;
      assert.deepEqual(
        tables.map((t) => t.name),
        [
          "d2d_calibration_events",
          "d2d_calibration_state",
          "doctor_cooldowns",
          "memories",
          "memories_fts",
          "memory_embeddings",
          "memory_revisions",
        ],
      );

      const idx = store.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_doctor_cooldowns_expires_at'",
        )
        .get() as { name?: string } | undefined;
      assert.equal(idx?.name, "idx_doctor_cooldowns_expires_at");

      // Existing v3 rows are completely untouched
      const kept = store.getById("m_v3_keep");
      assert.ok(kept);
      assert.equal(kept.title, "v3 Fact");
      assert.equal(kept.updated_at, 1700000002);
      assert.equal(kept.recall_count, 7);
      assert.equal(kept.last_recalled_at, 1700000099);
      assert.equal(store.vectorCache.size, 1);
      assert.equal(store.getRevisions("m_v3_keep").length, 1);

      // Write a cooldown row so reopen verifies persistence too
      store.recordDoctorCooldowns(
        [
          {
            fingerprint: "cold_stale_fact:m_v3_keep@1700000002",
            category: "cold_stale_fact",
            source: "manual",
            reason: "Keep for now",
            ttl_ms: 86_400_000,
          },
        ],
        1_800_000_000_000,
      );
    } finally {
      store.close();
    }

    // 3. Idempotent reopen on v4 DB
    const reopened = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new TaggedMockEmbeddingProvider(),
    });
    try {
      const uv = reopened.db.prepare("PRAGMA user_version").get() as { user_version: number };
      assert.equal(uv.user_version, 5);
      const quickCheck = reopened.db.prepare("PRAGMA quick_check").get() as { quick_check: string };
      assert.equal(quickCheck.quick_check, "ok");
      const fkCheck = reopened.db.prepare("PRAGMA foreign_key_check").all();
      assert.deepEqual(fkCheck, []);
      assert.equal(reopened.getById("m_v3_keep")?.recall_count, 7);
      const cdRow = reopened.db
        .prepare("SELECT fingerprint, source, reason FROM doctor_cooldowns WHERE fingerprint = ?")
        .get("cold_stale_fact:m_v3_keep@1700000002") as
        | { fingerprint: string; source: string; reason: string }
        | undefined;
      assert.equal(cdRow?.source, "manual");
      assert.equal(cdRow?.reason, "Keep for now");
    } finally {
      reopened.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("computes deterministic self-invalidating fingerprints across all 4 categories, filters cooldowns, self-invalidates on member edit, and prunes expired rows", async () => {
    const { dir, dbPath } = makeTempDb();
    const store = new MemoryStore({
      config: { dbPath, bootstrap: { defaultMaxTokens: 5000 } },
      embeddingProvider: new TaggedMockEmbeddingProvider(),
    });

    try {
      // 1. Near-duplicate pair
      const ndA = await store.create({
        kind: "preference",
        scope: "global",
        title: "Near dup A [ND_A]",
        content: "Prefer strict type checking [ND_A].",
        force: true,
      });
      const ndB = await store.create({
        kind: "preference",
        scope: "global",
        title: "Near dup B [ND_B]",
        content: "Always enable strict type checking [ND_B].",
        force: true,
      });

      // 2a. Skill promotion (promote_new): 3 experiences in same scope with >= 600 chars
      const longPad = "Detailed reproducible command step and rollback verification note. ".repeat(5);
      const sp1 = await store.create({
        kind: "experience",
        scope: "repo:github.com/acme/demo",
        title: "Promote exp 1 [SP_1]",
        content: `Step 1 [SP_1]: ${longPad}`,
        force: true,
      });
      const sp2 = await store.create({
        kind: "experience",
        scope: "repo:github.com/acme/demo",
        title: "Promote exp 2 [SP_2]",
        content: `Step 2 [SP_2]: ${longPad}`,
        force: true,
      });
      const sp3 = await store.create({
        kind: "experience",
        scope: "repo:github.com/acme/demo",
        title: "Promote exp 3 [SP_3]",
        content: `Step 3 [SP_3]: ${longPad}`,
        force: true,
      });

      // 2b. Skill absorption (absorb_into_skill): 1 skill + 2 experiences
      const skTarget = await store.create({
        kind: "skill",
        scope: "global",
        title: "Target SOP [SK_TARGET]",
        content: "# Target SOP [SK_TARGET]\nRun verification pipeline.",
        force: true,
      });
      const skExp1 = await store.create({
        kind: "experience",
        scope: "global",
        title: "Absorb exp 1 [SK_EXP1]",
        content: "Gotcha 1 for verification pipeline [SK_EXP1].",
        force: true,
      });
      const skExp2 = await store.create({
        kind: "experience",
        scope: "global",
        title: "Absorb exp 2 [SK_EXP2]",
        content: "Gotcha 2 for verification pipeline [SK_EXP2].",
        force: true,
      });

      // 3. Dead path candidate (under the configured skill directory with 2 missing paths in reverse order to verify deterministic sort)
      const missingZ = path.join(store.config.skillAssetsDir, ".litemem-nonexistent-dead-path-test", "missing-z-script.sh");
      const missingA = path.join(store.config.skillAssetsDir, ".litemem-nonexistent-dead-path-test", "missing-a-script.sh");
      const dp = await store.create({
        kind: "fact",
        scope: "global",
        title: "Dead path fact",
        content: `Run ${missingZ} and ${missingA} to deploy.`,
        force: true,
      });

      // 4. Cold stale fact (backdated 120 days)
      const stale = await store.create({
        kind: "fact",
        scope: "global",
        title: "Cold stale fact",
        content: "Old staging port was 8081.",
        force: true,
      });
      const baseNow = Date.now() + 10_000;
      const oldTs = baseNow - 120 * 86_400_000;
      store.db
        .prepare("UPDATE memories SET created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
        .run(oldTs, oldTs, oldTs, stale.memory!.id);

      const initial = await store.doctor({ now: baseNow });
      assert.equal(initial.needs_consolidation, true);
      assert.equal(initial.suppressed_count, 0);
      assert.deepEqual(initial.suppressed_candidates, []);

      // Verify exact deterministic canonical SHA-256 fingerprint formulas across all 4 categories
      const hashJson = (obj: unknown): string =>
        createHash("sha256").update(JSON.stringify(obj), "utf8").digest("hex");

      const ndCluster = initial.near_duplicate_clusters.find((c) => c.kind === "preference");
      assert.ok(ndCluster);
      const expectedNdFp = `near_duplicate:${hashJson({
        v: 1,
        category: "near_duplicate",
        members: [
          `${ndA.memory!.id}@${ndA.memory!.updated_at}`,
          `${ndB.memory!.id}@${ndB.memory!.updated_at}`,
        ].sort(),
      })}`;
      assert.equal(ndCluster.fingerprint, expectedNdFp);
      assert.match(ndCluster.fingerprint, /^near_duplicate:[0-9a-f]{64}$/u);

      const spPromote = initial.skill_promotion_clusters.find((c) => c.type === "promote_new");
      assert.ok(spPromote);
      const expectedSpPromoteFp = `skill_promotion:${hashJson({
        v: 1,
        category: "skill_promotion",
        type: "promote_new",
        target_skill: null,
        members: [
          `${sp1.memory!.id}@${sp1.memory!.updated_at}`,
          `${sp2.memory!.id}@${sp2.memory!.updated_at}`,
          `${sp3.memory!.id}@${sp3.memory!.updated_at}`,
        ].sort(),
      })}`;
      assert.equal(spPromote.fingerprint, expectedSpPromoteFp);
      assert.match(spPromote.fingerprint, /^skill_promotion:[0-9a-f]{64}$/u);

      const spAbsorb = initial.skill_promotion_clusters.find((c) => c.type === "absorb_into_skill");
      assert.ok(spAbsorb);
      const expectedSpAbsorbFp = `skill_promotion:${hashJson({
        v: 1,
        category: "skill_promotion",
        type: "absorb_into_skill",
        target_skill: `${skTarget.memory!.id}@${skTarget.memory!.updated_at}`,
        members: [
          `${skExp1.memory!.id}@${skExp1.memory!.updated_at}`,
          `${skExp2.memory!.id}@${skExp2.memory!.updated_at}`,
        ].sort(),
      })}`;
      assert.equal(spAbsorb.fingerprint, expectedSpAbsorbFp);

      const dpCand = initial.dead_path_candidates.find((c) => c.memory.id === dp.memory!.id);
      assert.ok(dpCand);
      const expectedDpFp = `dead_path:${hashJson({
        v: 1,
        category: "dead_path",
        memory: `${dp.memory!.id}@${dp.memory!.updated_at}`,
        missing_paths: [missingA, missingZ].sort(),
      })}`;
      assert.equal(dpCand.fingerprint, expectedDpFp);

      const staleCand = initial.cold_stale_facts.find((c) => c.memory.id === stale.memory!.id);
      assert.ok(staleCand);
      const expectedStaleFp = `cold_stale_fact:${hashJson({
        v: 1,
        category: "cold_stale_fact",
        memory: `${stale.memory!.id}@${oldTs}`,
      })}`;
      assert.equal(staleCand.fingerprint, expectedStaleFp);

      // Cool ALL active candidates -> needs_consolidation flips true -> false!
      const allBatch = [
        ...initial.near_duplicate_clusters.map((c) => ({
          fingerprint: c.fingerprint,
          category: "near_duplicate" as const,
          source: "consolidator" as const,
          reason: "Reviewed and skipped",
          ttl_ms: 10_000,
        })),
        ...initial.skill_promotion_clusters.map((c) => ({
          fingerprint: c.fingerprint,
          category: "skill_promotion" as const,
          source: "manual" as const,
          reason: "Snoozed 30d",
          ttl_ms: 60_000,
        })),
        ...initial.dead_path_candidates.map((c) => ({
          fingerprint: c.fingerprint,
          category: "dead_path" as const,
          source: "manual" as const,
          reason: "Expected missing on this host",
          ttl_ms: 60_000,
        })),
        ...initial.cold_stale_facts.map((c) => ({
          fingerprint: c.fingerprint,
          category: "cold_stale_fact" as const,
          source: "consolidator" as const,
          reason: "Still useful",
          ttl_ms: 60_000,
        })),
      ];
      const recRes = store.recordDoctorCooldowns(allBatch, baseNow);
      assert.equal(recRes.recorded, allBatch.length);

      const cooledReport = await store.doctor({ now: baseNow + 1_000 });
      assert.equal(cooledReport.needs_consolidation, false);
      assert.equal(cooledReport.near_duplicate_clusters.length, 0);
      assert.equal(cooledReport.skill_promotion_clusters.length, 0);
      assert.equal(cooledReport.dead_path_candidates.length, 0);
      assert.equal(cooledReport.cold_stale_facts.length, 0);
      assert.equal(cooledReport.suppressed_count, allBatch.length);

      // Verify suppressed_candidates carry member_ids and titles for UI
      const suppressedAbsorb = cooledReport.suppressed_candidates.find(
        (s) => s.fingerprint === expectedSpAbsorbFp,
      );
      assert.ok(suppressedAbsorb);
      assert.equal(suppressedAbsorb.source, "manual");
      assert.ok(suppressedAbsorb.member_ids.includes(skTarget.memory!.id));
      assert.ok(suppressedAbsorb.member_ids.includes(skExp1.memory!.id));
      assert.ok(suppressedAbsorb.titles.includes("Target SOP [SK_TARGET]"));

      // Self-invalidation on member edit: updating ndA changes updated_at -> cooldown automatically invalidates!
      const updatedNdA = await store.update({
        id: ndA.memory!.id,
        content: "Prefer strict type checking with extra check [ND_A].",
        expected_updated_at: ndA.memory!.updated_at,
      });
      assert.notEqual(updatedNdA.memory.updated_at, ndA.memory!.updated_at);

      const afterEdit = await store.doctor({ now: baseNow + 2_000 });
      assert.equal(afterEdit.needs_consolidation, true);
      const reappearedNd = afterEdit.near_duplicate_clusters.find((c) => c.kind === "preference");
      assert.ok(reappearedNd, "Updated near-duplicate cluster must automatically resurface");
      assert.notEqual(reappearedNd.fingerprint, expectedNdFp);
      assert.equal(
        afterEdit.suppressed_candidates.some((s) => s.fingerprint === expectedNdFp),
        false,
      );

      // Re-cool the edited near-duplicate cluster, then test expiry pruning at baseNow + 10_000+
      store.recordDoctorCooldowns(
        [
          {
            fingerprint: reappearedNd.fingerprint,
            category: "near_duplicate",
            source: "manual",
            ttl_ms: 5_000,
          },
        ],
        baseNow + 2_000,
      );
      const reCooled = await store.doctor({ now: baseNow + 3_000 });
      assert.equal(reCooled.needs_consolidation, false);

      // Advance clock past 60_000ms -> ALL cooldowns expire and are pruned from SQLite
      const afterExpiry = await store.doctor({ now: baseNow + 120_000 });
      assert.equal(afterExpiry.needs_consolidation, true);
      assert.equal(afterExpiry.suppressed_count, 0);
      assert.ok(afterExpiry.near_duplicate_clusters.length >= 1);
      assert.ok(afterExpiry.skill_promotion_clusters.length >= 2);
      assert.equal(afterExpiry.dead_path_candidates.length, 1);
      assert.equal(afterExpiry.cold_stale_facts.length, 1);

      const remainingRows = store.db.prepare("SELECT COUNT(*) AS c FROM doctor_cooldowns").get() as {
        c: number;
      };
      assert.equal(Number(remainingRows.c), 0, "Expired cooldown rows must be pruned from SQLite");
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes POST and DELETE /v1/doctor/cooldowns with strict 400/405 validation and needs_consolidation transitions", async () => {
    const { dir, dbPath } = makeTempDb();
    const store = new MemoryStore({
      config: { dbPath, bootstrap: { defaultMaxTokens: 20 } },
      embeddingProvider: new TaggedMockEmbeddingProvider(),
    });
    const started = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      // Seed one cold stale fact
      const stale = await store.create({
        kind: "fact",
        scope: "global",
        title: "HTTP Cooldown Stale Fact",
        content: "Temporary test port 9999.",
        force: true,
      });
      const oldTs = Date.now() - 120 * 86_400_000;
      store.db
        .prepare("UPDATE memories SET created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
        .run(oldTs, oldTs, oldTs, stale.memory!.id);

      // 1. GET /v1/doctor shows candidate & needs_consolidation = true
      const doc1 = (await (await fetch(`${started.url}/v1/doctor`)).json()) as DoctorReport;
      assert.equal(doc1.needs_consolidation, true);
      assert.equal(doc1.cold_stale_facts.length, 1);
      const fp = doc1.cold_stale_facts[0]!.fingerprint;
      assert.match(fp, /^cold_stale_fact:[0-9a-f]{64}$/u);
      assert.ok(fp.length <= 128);

      // 2. 405 on unsupported methods
      for (const method of ["GET", "PUT", "PATCH"]) {
        const res = await fetch(`${started.url}/v1/doctor/cooldowns`, { method });
        assert.equal(res.status, 405);
        assert.equal(res.headers.get("allow"), "POST, DELETE");
      }

      // 3. Strict 400 validation on POST
      const badPostBodies: unknown[] = [
        [],
        {},
        { items: [] },
        { items: "not-array" },
        { items: [{ fingerprint: fp, category: "cold_stale_fact", source: "manual" }], fingerprint: fp },
        { fingerprint: "   ", category: "cold_stale_fact", source: "manual" },
        { fingerprint: "x".repeat(513), category: "cold_stale_fact", source: "manual" },
        { fingerprint: fp, category: "invalid_cat", source: "manual" },
        { fingerprint: fp, category: "cold_stale_fact", source: "robot" },
        { fingerprint: fp, category: "cold_stale_fact", source: "manual", reason: "r".repeat(501) },
        { fingerprint: fp, category: "cold_stale_fact", source: "manual", ttl_ms: 0 },
        { fingerprint: fp, category: "cold_stale_fact", source: "manual", ttl_ms: -100 },
        { fingerprint: fp, category: "cold_stale_fact", source: "manual", ttl_ms: "3000" },
        {
          items: Array.from({ length: 51 }, (_, i) => ({
            fingerprint: `cold_stale_fact:m_${i}@1`,
            category: "cold_stale_fact",
            source: "manual",
          })),
        },
      ];
      for (const body of badPostBodies) {
        const res = await fetch(`${started.url}/v1/doctor/cooldowns`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 400, `Expected 400 for POST body: ${JSON.stringify(body).slice(0, 120)}`);
      }

      // 4. Strict 400 validation on DELETE
      const badDeleteBodies: unknown[] = [
        [],
        {},
        { fingerprint: 123 },
        { fingerprint: "" },
        { fingerprints: [] },
        { fingerprints: "not-array" },
        { fingerprint: fp, fingerprints: [fp] },
        { fingerprints: Array.from({ length: 51 }, (_, i) => `cold_stale_fact:m_${i}@1`) },
      ];
      for (const body of badDeleteBodies) {
        const res = await fetch(`${started.url}/v1/doctor/cooldowns`, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 400, `Expected 400 for DELETE body: ${JSON.stringify(body).slice(0, 120)}`);
      }

      // 5. POST single-object shorthand with excessive ttl_ms (clamped to MAX_DOCTOR_COOLDOWN_TTL_MS)
      const postSingleRes = await fetch(`${started.url}/v1/doctor/cooldowns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          fingerprint: fp,
          category: "cold_stale_fact",
          source: "manual",
          reason: "Snooze via HTTP shorthand",
          ttl_ms: MAX_DOCTOR_COOLDOWN_TTL_MS * 10,
        }),
      });
      assert.equal(postSingleRes.status, 200);
      const postSingle = (await postSingleRes.json()) as {
        recorded: number;
        items: Array<{ fingerprint: string; reviewed_at: number; expires_at: number }>;
      };
      assert.equal(postSingle.recorded, 1);
      assert.equal(
        postSingle.items[0]!.expires_at - postSingle.items[0]!.reviewed_at,
        MAX_DOCTOR_COOLDOWN_TTL_MS,
      );

      // 6. GET /v1/doctor -> now suppressed & needs_consolidation = false
      const doc2 = (await (await fetch(`${started.url}/v1/doctor`)).json()) as DoctorReport;
      assert.equal(doc2.needs_consolidation, false);
      assert.equal(doc2.cold_stale_facts.length, 0);
      assert.equal(doc2.suppressed_count, 1);
      assert.equal(doc2.suppressed_candidates[0]!.reason, "Snooze via HTTP shorthand");

      // 7. DELETE { fingerprint } clears cooldown -> needs_consolidation flips back to true
      const del1Res = await fetch(`${started.url}/v1/doctor/cooldowns`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fingerprint: fp }),
      });
      assert.equal(del1Res.status, 200);
      const del1 = (await del1Res.json()) as { deleted: number };
      assert.equal(del1.deleted, 1);

      const doc3 = (await (await fetch(`${started.url}/v1/doctor`)).json()) as DoctorReport;
      assert.equal(doc3.needs_consolidation, true);
      assert.equal(doc3.cold_stale_facts.length, 1);
      assert.equal(doc3.suppressed_count, 0);

      // 8. POST { items: [...] } with default TTL (30d) + DELETE { fingerprints: [...] }
      const postBatchRes = await fetch(`${started.url}/v1/doctor/cooldowns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          items: [
            {
              fingerprint: fp,
              category: "cold_stale_fact",
              source: "consolidator",
            },
          ],
        }),
      });
      assert.equal(postBatchRes.status, 200);
      const postBatch = (await postBatchRes.json()) as {
        recorded: number;
        items: Array<{ reviewed_at: number; expires_at: number }>;
      };
      assert.equal(postBatch.recorded, 1);
      assert.equal(
        postBatch.items[0]!.expires_at - postBatch.items[0]!.reviewed_at,
        DEFAULT_DOCTOR_COOLDOWN_TTL_MS,
      );

      // 9. Pinned preference budget overflow keeps needs_consolidation === true even when all candidates are cooled
      await store.create({
        kind: "preference",
        scope: "global",
        title: "Large pinned preference exceeding 20-token bootstrap budget",
        content: "Always enforce comprehensive architecture documentation and end-to-end verification tests for every change.",
        pinned: true,
        force: true,
      });
      const docOverflow = (await (await fetch(`${started.url}/v1/doctor`)).json()) as DoctorReport;
      assert.equal(docOverflow.cold_stale_facts.length, 0);
      assert.equal(docOverflow.suppressed_count, 1);
      assert.ok(docOverflow.summary.pinned_preference_tokens > docOverflow.summary.bootstrap_max_tokens);
      assert.equal(docOverflow.needs_consolidation, true);

      const delBatchRes = await fetch(`${started.url}/v1/doctor/cooldowns`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fingerprints: [fp, "nonexistent:fp@1"] }),
      });
      assert.equal(delBatchRes.status, 200);
      assert.deepEqual(await delBatchRes.json(), { deleted: 1 });
    } finally {
      await started.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F1 regression: bounds 20-member skill_promotion fingerprint via SHA-256 (<=128 chars) and succeeds on POST /v1/doctor/cooldowns", async () => {
    const { dir, dbPath } = makeTempDb();
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new TaggedMockEmbeddingProvider(),
    });
    const started = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      for (let i = 1; i <= 20; i++) {
        await store.create({
          kind: "experience",
          scope: "repo:github.com/acme/mega-cluster",
          title: `Mega skill exp #${i} [MEGA_SP]`,
          content: `Reproducible multi-step procedure note #${i} [MEGA_SP] with verification output and exact flags.`,
          force: true,
        });
      }

      const doc1 = (await (await fetch(`${started.url}/v1/doctor`)).json()) as DoctorReport;
      const megaSp = doc1.skill_promotion_clusters.find(
        (c) => c.scope === "repo:github.com/acme/mega-cluster",
      );
      assert.ok(megaSp, "Expected 20-member skill_promotion cluster");
      assert.equal(megaSp.members.length, 20);
      assert.ok(
        megaSp.fingerprint.length <= 128,
        `Expected bounded SHA-256 fingerprint <= 128 chars, got ${megaSp.fingerprint.length}`,
      );
      assert.match(megaSp.fingerprint, /^skill_promotion:[0-9a-f]{64}$/u);

      const postRes = await fetch(`${started.url}/v1/doctor/cooldowns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          items: [
            {
              fingerprint: megaSp.fingerprint,
              category: "skill_promotion",
              source: "consolidator",
              reason: "Large cluster reviewed and skipped",
            },
          ],
        }),
      });
      assert.equal(postRes.status, 200);
      const postBody = (await postRes.json()) as { recorded: number };
      assert.equal(postBody.recorded, 1);

      const doc2 = (await (await fetch(`${started.url}/v1/doctor`)).json()) as DoctorReport;
      assert.equal(
        doc2.skill_promotion_clusters.some((c) => c.scope === "repo:github.com/acme/mega-cluster"),
        false,
      );
      assert.ok(doc2.suppressed_candidates.some((s) => s.fingerprint === megaSp.fingerprint));
    } finally {
      await started.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F2 regression: computes near_duplicate fingerprint over FULL membership before 6-member display cap so editing/deleting a 7th+ member invalidates cooldown", async () => {
    const { dir, dbPath } = makeTempDb();
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new TaggedMockEmbeddingProvider(),
    });

    try {
      const createdIds: Array<{ id: string; updated_at: number }> = [];
      for (let i = 1; i <= 8; i++) {
        const res = await store.create({
          kind: "fact",
          scope: "global",
          title: `Large near-dup member #${i} [BIG_ND]`,
          content: `Large near-dup shared content variant #${i} [BIG_ND].`,
          force: true,
        });
        createdIds.push({ id: res.memory!.id, updated_at: res.memory!.updated_at });
      }

      const doc1 = await store.doctor();
      assert.equal(doc1.near_duplicate_clusters.length, 1);
      const cluster1 = doc1.near_duplicate_clusters[0]!;
      assert.equal(cluster1.members.length, 6, "Display list is capped at 6 members");
      assert.deepEqual(
        cluster1.all_member_ids,
        createdIds.map((m) => m.id).sort(),
        "all_member_ids must include all 8 untruncated cluster member IDs",
      );
      assert.ok(cluster1.fingerprint.length <= 128);

      const displayedIds = new Set(cluster1.members.map((m) => m.id));
      const omittedMembers = createdIds.filter((m) => !displayedIds.has(m.id));
      assert.equal(omittedMembers.length, 2, "Expected 2 omitted members beyond 6-member display cap");

      // Record cooldown for the 8-member cluster
      store.recordDoctorCooldowns([
        {
          fingerprint: cluster1.fingerprint,
          category: "near_duplicate",
          source: "consolidator",
          reason: "Reviewed 8-member cluster",
        },
      ]);

      const docSuppressed = await store.doctor();
      assert.equal(docSuppressed.near_duplicate_clusters.length, 0);
      assert.equal(docSuppressed.suppressed_count, 1);
      assert.equal(docSuppressed.needs_consolidation, false);

      // 1) Edit omitted 7th member (NOT in the 6-member display slice!) -> fingerprint MUST change & unsuppress!
      const omitted7 = omittedMembers[0]!;
      await store.update({
        id: omitted7.id,
        content: "Edited omitted 7th member body [BIG_ND].",
        expected_updated_at: omitted7.updated_at,
      });

      const docAfterEdit7 = await store.doctor();
      assert.equal(docAfterEdit7.needs_consolidation, true);
      assert.equal(
        docAfterEdit7.near_duplicate_clusters.length,
        1,
        "Editing an omitted 7th+ member must immediately invalidate cooldown",
      );
      const clusterAfterEdit = docAfterEdit7.near_duplicate_clusters[0]!;
      assert.notEqual(clusterAfterEdit.fingerprint, cluster1.fingerprint);
      assert.equal(docAfterEdit7.suppressed_count, 0);

      // Re-cool, then 2) DELETE an omitted member -> fingerprint MUST change & unsuppress!
      store.recordDoctorCooldowns([
        {
          fingerprint: clusterAfterEdit.fingerprint,
          category: "near_duplicate",
          source: "manual",
          reason: "Re-cooled after 7th edit",
        },
      ]);
      assert.equal((await store.doctor()).near_duplicate_clusters.length, 0);

      const displayedAfterEdit = new Set(clusterAfterEdit.members.map((m) => m.id));
      const omittedNow = createdIds.find((m) => !displayedAfterEdit.has(m.id));
      assert.ok(omittedNow, "Expected an omitted member to delete");

      await store.delete({ id: omittedNow.id, reason: "Delete omitted member for F2 test" });

      const docAfterDelete = await store.doctor();
      assert.equal(docAfterDelete.needs_consolidation, true);
      assert.equal(
        docAfterDelete.near_duplicate_clusters.length,
        1,
        "Deleting an omitted 7th+ member must immediately invalidate cooldown",
      );
      assert.notEqual(docAfterDelete.near_duplicate_clusters[0]!.fingerprint, clusterAfterEdit.fingerprint);
      assert.equal(docAfterDelete.suppressed_count, 0);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
