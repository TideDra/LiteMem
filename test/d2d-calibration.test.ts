import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { resolveConfig } from "../src/config.ts";
import {
  computeCorpusD2dBaseline,
  computeHarmonicNeff,
  computeWarmBaselineThresholds,
  DEFAULT_D2D_THRESHOLDS,
  fitD2dCalibration,
  fitTaskLogisticMap,
  loadPersistedD2dState,
  MAX_D2D_EVENTS_PER_MODEL_DIM,
  MAX_D2D_STEP_PER_REFIT,
  MAX_D2D_THRESHOLD,
  MIN_D2D_THRESHOLD,
  projectMonotoneThresholds,
  type StoredD2dEvent,
} from "../src/d2d-calibration.ts";
import { SCHEMA_VERSION } from "../src/db.ts";
import {
  float32ToBlob,
  normalizeVector,
  type EmbeddingProvider,
} from "../src/embedding.ts";
import { computeContentHash } from "../src/id.ts";
import { startHttpServer } from "../src/server.ts";
import { MemoryStore } from "../src/store.ts";
import type {
  D2dCalibrationFeedbackEvent,
  D2dCalibrationState,
  DoctorReport,
  RecordD2dFeedbackResponse,
  StatsResponse,
} from "../src/types.ts";

const CLI_PATH = path.resolve(process.cwd(), "src/cli.ts");

function makeTempDb(prefix = "litemem-d2d-cal-"): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, dbPath: path.join(dir, "litemem.db") };
}

/**
 * Deterministic anisotropic vector generator:
 * v_i = normalize(gamma * mu + u_i), where mu = e_0 and u_i lies in the orthogonal
 * subspace e_1..e_{dim-1}. For orthogonal u_i, u_j, cos(v_i, v_j) = gamma^2 / (gamma^2 + 1).
 * For gamma = 2.0, unrelated baseline cosine is 4 / 5 = 0.80!
 */
class AnisotropicMockEmbeddingProvider implements EmbeddingProvider {
  readonly enabled = true;
  readonly model: string;
  readonly dim: number;
  readonly gamma: number;

  constructor(options?: { model?: string; dim?: number; gamma?: number }) {
    this.model = options?.model ?? "aniso-synthetic-embed";
    this.dim = options?.dim ?? 32;
    this.gamma = options?.gamma ?? 2.0; // baseline unrelated cosine = 0.80
  }

  private vectorForTag(text: string): Float32Array {
    const v = new Float32Array(this.dim);
    v[0] = this.gamma;

    const dupMatch = /\[PAIR:(\d+):([AB])\]/u.exec(text);
    if (dupMatch) {
      const pairIdx = Number.parseInt(dupMatch[1]!, 10);
      const side = dupMatch[2]!;
      const axisA = 1 + ((pairIdx * 2) % (this.dim - 2));
      const axisB = 1 + ((pairIdx * 2 + 1) % (this.dim - 2));
      if (side === "A") {
        v[axisA] = 0.98;
        v[axisB] = 0.2;
      } else {
        v[axisA] = 0.96;
        v[axisB] = 0.28;
      }
      return normalizeVector(v);
    }

    const orthoMatch = /\[ORTHO:(\d+)\]/u.exec(text);
    if (orthoMatch) {
      const idx = Number.parseInt(orthoMatch[1]!, 10);
      const axis = 1 + (idx % (this.dim - 1));
      v[axis] = idx >= this.dim - 1 ? -1.0 : 1.0;
      return normalizeVector(v);
    }

    // Deterministic pseudo-random orthogonal residual for any other text
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    for (let d = 1; d < this.dim; d++) {
      h ^= h << 13;
      h ^= h >>> 17;
      h ^= h << 5;
      v[d] = ((h >>> 0) / 0xffffffff) * 2 - 1;
    }
    // Scale residual to unit norm before adding gamma * e_0
    let resNorm = 0;
    for (let d = 1; d < this.dim; d++) resNorm += v[d]! * v[d]!;
    resNorm = Math.sqrt(resNorm) || 1;
    for (let d = 1; d < this.dim; d++) v[d] = v[d]! / resNorm;
    return normalizeVector(v);
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.vectorForTag(t));
  }
}

/**
 * Exact cosine-controlled provider for testing Conflict Guard auto-capture and threshold boundaries.
 */
class ControlledCosineProvider implements EmbeddingProvider {
  readonly enabled = true;
  readonly model: string;
  readonly dim: number;

  constructor(model = "controlled-embed", dim = 8) {
    this.model = model;
    this.dim = dim;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => {
      const v = new Float32Array(this.dim);
      const cosMatch = /\[COS:([0-9.]+):(\d+)\]/u.exec(t);
      if (cosMatch) {
        const targetCos = Math.max(-1, Math.min(1, Number.parseFloat(cosMatch[1]!)));
        const slot = Number.parseInt(cosMatch[2]!, 10);
        const baseAxis = (slot * 2) % this.dim;
        const orthoAxis = (baseAxis + 1) % this.dim;
        v[baseAxis] = targetCos;
        v[orthoAxis] = Math.sqrt(Math.max(0, 1 - targetCos * targetCos));
        return normalizeVector(v);
      }
      const baseMatch = /\[BASE:(\d+)\]/u.exec(t);
      if (baseMatch) {
        const slot = Number.parseInt(baseMatch[1]!, 10);
        const baseAxis = (slot * 2) % this.dim;
        v[baseAxis] = 1.0;
        return normalizeVector(v);
      }
      v[this.dim - 1] = 1.0;
      return normalizeVector(v);
    });
  }
}

describe("Core D2D Online Calibration (schema v5, optimizer, auto-capture, HTTP/CLI, multi-connection)", () => {
  it("migrates a genuine SQLite v4 DB to v5 idempotently, preserves all existing rows, and passes foreign_key_check", async () => {
    assert.equal(SCHEMA_VERSION, 5);
    const { dir, dbPath } = makeTempDb("litemem-v4-v5-");

    // 1. Build a real v4 SQLite database (5 tables, user_version=4, no d2d_calibration_* tables)
    const v4 = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
    v4.exec(`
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
      CREATE TABLE doctor_cooldowns (
        fingerprint TEXT PRIMARY KEY,
        category TEXT NOT NULL CHECK (category IN ('near_duplicate', 'skill_promotion', 'dead_path', 'cold_stale_fact')),
        source TEXT NOT NULL CHECK (source IN ('consolidator', 'manual')),
        reason TEXT,
        reviewed_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      PRAGMA user_version = 4;
    `);

    const vec = normalizeVector([1, 0, 0, 0, 0, 0, 0, 0]);
    const hNew = computeContentHash("v4 Active", "always", "Active preserved v4 row.");
    const hOld = computeContentHash("v4 Old", "always", "Superseded v4 row.");
    v4.prepare(
      `INSERT INTO memories (
        id, kind, scope, title, applies_when, content, keywords,
        origin, pinned, status, superseded_by, content_hash,
        source_session, created_at, updated_at, last_confirmed_at,
        recall_count, last_recalled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "m_v4_new",
      "experience",
      "repo:acme/app",
      "v4 Active",
      "always",
      "Active preserved v4 row.",
      "v4 active",
      "agent",
      0,
      "active",
      null,
      hNew,
      "sess-v4",
      1700000010,
      1700000020,
      1700000030,
      4,
      1700000090,
    );
    v4.prepare(
      `INSERT INTO memories (
        id, kind, scope, title, applies_when, content, keywords,
        origin, pinned, status, superseded_by, content_hash,
        source_session, created_at, updated_at, last_confirmed_at,
        recall_count, last_recalled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "m_v4_old",
      "experience",
      "repo:acme/app",
      "v4 Old",
      "always",
      "Superseded v4 row.",
      "v4 old",
      "agent",
      0,
      "superseded",
      "m_v4_new",
      hOld,
      "sess-v4",
      1700000001,
      1700000002,
      1700000003,
      1,
      1700000005,
    );
    v4.prepare(
      `INSERT INTO memory_embeddings (memory_id, model, dim, vector, content_hash, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("m_v4_new", "controlled-embed", 8, float32ToBlob(vec), hNew, 1700000020);
    v4.prepare(
      `INSERT INTO memories_fts (memory_id, scope, kind, title_tokens, keyword_tokens, body_tokens)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("m_v4_new", "repo:acme/app", "experience", "v4 active", "v4 active", "active preserved v4 row");
    v4.prepare(
      `INSERT INTO memory_revisions (memory_id, action, prev_snapshot, reason, source_session, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("m_v4_new", "create", null, "seed v4", "sess-v4", 1700000010);
    v4.prepare(
      `INSERT INTO doctor_cooldowns (fingerprint, category, source, reason, reviewed_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("cold_stale_fact:abc", "cold_stale_fact", "manual", "keep", 1700000010, 1900000000);
    v4.close();

    // 2. Open with MemoryStore -> migrates v4 -> v5 atomically
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new ControlledCosineProvider(),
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

      // Verify calibration tables have ZERO sensitive text columns
      const evCols = (
        store.db.prepare("PRAGMA table_info(d2d_calibration_events)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      assert.deepEqual(evCols, [
        "id",
        "model",
        "dim",
        "task",
        "cosine",
        "label",
        "weight",
        "source",
        "pair_key",
        "created_at",
      ]);

      // Verify all v4 rows preserved verbatim
      assert.equal(store.getById("m_v4_new")?.recall_count, 4);
      assert.equal(store.getById("m_v4_old")?.superseded_by, "m_v4_new");
      assert.equal(store.vectorCache.size, 1);
      const cd = store.db
        .prepare("SELECT reason FROM doctor_cooldowns WHERE fingerprint = ?")
        .get("cold_stale_fact:abc") as { reason?: string } | undefined;
      assert.equal(cd?.reason, "keep");
    } finally {
      store.close();
    }

    // 3. Reopen -> idempotent on v5
    const reopened = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new ControlledCosineProvider(),
    });
    try {
      const uv = reopened.db.prepare("PRAGMA user_version").get() as { user_version: number };
      assert.equal(uv.user_version, 5);
      assert.deepEqual(reopened.db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(reopened.getById("m_v4_new")?.title, "v4 Active");
    } finally {
      reopened.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("computes deterministic unsupervised corpus D2D warm baseline on shifted anisotropic vectors and prevents Union-Find collapse in doctor()", async () => {
    const { dir, dbPath } = makeTempDb("litemem-aniso-");
    // gamma = 2.0 => all unrelated pairs have cosine ~0.80 (above default nearDuplicate=0.76!)
    const provider = new AnisotropicMockEmbeddingProvider({
      model: "aniso-v1",
      dim: 32,
      gamma: 2.0,
    });
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: provider,
    });

    try {
      // Seed 20 unrelated orthogonal-residual facts (all pairwise cosines = 0.80)
      for (let i = 0; i < 20; i++) {
        await store.create({
          kind: "fact",
          scope: "global",
          title: `Distinct anisotropic fact #${i}`,
          content: `Unique technical note ${i} about component alpha-${i} [ORTHO:${i}].`,
          force: true,
        });
      }

      // Plus 1 genuine near-duplicate pair on disjoint axes (25, 26) (cosine ~0.996 in anisotropic space)
      const pairA = await store.create({
        kind: "fact",
        scope: "global",
        title: "True near dup A",
        content: "Cache eviction uses LRU with 512MB limit [PAIR:12:A].",
        force: true,
      });
      const pairB = await store.create({
        kind: "fact",
        scope: "global",
        title: "True near dup B",
        content: "LRU cache eviction limit is 512MB [PAIR:12:B].",
        force: true,
      });

      const report = await store.doctor();
      assert.ok(report.d2d_calibration);
      assert.equal(report.d2d_calibration.mode, "auto");
      assert.equal(report.d2d_calibration.source, "corpus_baseline");
      assert.ok(report.d2d_calibration.corpus_baseline);
      assert.equal(report.d2d_calibration.corpus_baseline.vector_count, 22);
      assert.ok(
        report.d2d_calibration.corpus_baseline.p50 >= 0.78,
        `Expected high anisotropic median >= 0.78, got ${report.d2d_calibration.corpus_baseline.p50}`,
      );

      // Warm baseline must raise all 4 thresholds above the 0.80 unrelated floor while staying monotone & < 0.99
      const eff = report.d2d_calibration.effective_thresholds;
      assert.ok(eff.skill_promote > 0.88, `Expected skill_promote > 0.88, got ${eff.skill_promote}`);
      assert.ok(eff.skill_promote <= eff.skill_absorb);
      assert.ok(eff.skill_absorb <= eff.near_duplicate);
      assert.ok(eff.near_duplicate <= eff.conflict_guard);
      assert.ok(eff.conflict_guard < 0.99);

      // CRITICAL: Without warm baseline, all 20 unrelated facts (cos=0.80 >= 0.76) would collapse into 1 giant cluster!
      // With warm baseline, ONLY the genuine near-duplicate pair clusters!
      assert.equal(report.near_duplicate_clusters.length, 1);
      const cluster = report.near_duplicate_clusters[0]!;
      assert.deepEqual(
        new Set(cluster.members.map((m) => m.id)),
        new Set([pairA.memory!.id, pairB.memory!.id]),
      );
      assert.ok(typeof cluster.min_cosine === "number" && cluster.min_cosine <= cluster.max_similarity);
      assert.ok(typeof cluster.avg_cosine === "number" && cluster.avg_cosine <= cluster.max_similarity);

      // Also verify deterministic stratified sampling for N > 30 (e.g. N = 60 -> 400 pairs)
      const entries60 = Array.from({ length: 60 }, (_, idx) => {
        const v = new Float32Array(32);
        v[0] = 2.0;
        v[1 + (idx % 31)] = idx >= 31 ? -1.0 : 1.0;
        return { memoryId: `m_${String(idx).padStart(3, "0")}`, vector: normalizeVector(v) };
      });
      const b1 = computeCorpusD2dBaseline(entries60, 1_700_000_000_000);
      const b2 = computeCorpusD2dBaseline([...entries60].reverse(), 1_700_000_000_000);
      assert.ok(b1 && b2);
      assert.equal(b1.pair_count, 400);
      assert.deepEqual(b1, b2, "Corpus baseline must be deterministic regardless of input order");

      // And N < 15 returns null
      assert.equal(computeCorpusD2dBaseline(entries60.slice(0, 14)), null);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prevents threshold collapse under one-sided and heavily skewed labels via harmonic-mean N_eff shrinkage", () => {
    const now = 1_800_000_000_000;
    assert.equal(computeHarmonicNeff(0, 50), 0);
    assert.equal(computeHarmonicNeff(50, 0), 0);
    assert.equal(computeHarmonicNeff(10, 10), 10);
    assert.ok(computeHarmonicNeff(1, 100) < 2.0);

    const noOverrides = {
      conflictGuardCosine: false,
      nearDuplicateCosine: false,
      skillPromoteCosine: false,
      skillAbsorbCosine: false,
    };

    // 1. 50 negative-only events -> ZERO movement, no collapse toward 1.0
    const allNeg: StoredD2dEvent[] = Array.from({ length: 50 }, (_, i) => ({
      task: "conflict_guard",
      cosine: 0.5 + (i / 100) * 0.45,
      label: 0,
      weight: 1.0,
      source: "write_extractor",
      pair_key: `neg_${i}`,
      created_at: now - i * 1000,
    }));
    const negRes = fitD2dCalibration({
      model: "m1",
      dim: 16,
      events: allNeg,
      corpusBaseline: null,
      previousState: null,
      configured: { ...DEFAULT_D2D_THRESHOLDS },
      explicitOverrides: noOverrides,
      mode: "auto",
      now,
    });
    assert.equal(negRes.committed, false);
    assert.equal(negRes.state.tasks.conflict_guard.n_eff, 0);
    assert.deepEqual(negRes.state.thresholds, DEFAULT_D2D_THRESHOLDS);

    // 2. 50 positive-only events -> ZERO movement, no collapse toward 0.0
    const allPos: StoredD2dEvent[] = Array.from({ length: 50 }, (_, i) => ({
      task: "near_duplicate",
      cosine: 0.25 + (i / 100) * 0.5,
      label: 1,
      weight: 1.0,
      source: "consolidator",
      pair_key: `pos_${i}`,
      created_at: now - i * 1000,
    }));
    const posRes = fitD2dCalibration({
      model: "m1",
      dim: 16,
      events: allPos,
      corpusBaseline: null,
      previousState: null,
      configured: { ...DEFAULT_D2D_THRESHOLDS },
      explicitOverrides: noOverrides,
      mode: "auto",
      now,
    });
    assert.equal(posRes.committed, false);
    assert.equal(posRes.state.tasks.near_duplicate.n_eff, 0);
    assert.deepEqual(posRes.state.thresholds, DEFAULT_D2D_THRESHOLDS);

    // 3. Extreme skew: 80 negatives + 1 positive -> N_eff < 2 -> heavily shrunk, bounded safely
    const skewed: StoredD2dEvent[] = [
      ...Array.from({ length: 80 }, (_, i) => ({
        task: "conflict_guard" as const,
        cosine: 0.85,
        label: 0 as const,
        weight: 1.0,
        source: "write_extractor" as const,
        pair_key: `sk_neg_${i}`,
        created_at: now - i * 1000,
      })),
      {
        task: "conflict_guard",
        cosine: 0.98,
        label: 1,
        weight: 1.0,
        source: "write_extractor",
        pair_key: "sk_pos_0",
        created_at: now,
      },
    ];
    const skewFit = fitTaskLogisticMap(skewed, DEFAULT_D2D_THRESHOLDS.conflict_guard, 0.55, now);
    assert.ok(skewFit.nEff > 1.9 && skewFit.nEff < 2.0);
    assert.ok(
      skewFit.shrunkThreshold < 0.9,
      `Heavy shrinkage should prevent extreme jump on 1 positive: got ${skewFit.shrunkThreshold}`,
    );
    assert.ok(skewFit.shrunkThreshold >= DEFAULT_D2D_THRESHOLDS.conflict_guard);
  });

  it("converges smoothly on shifted high/low distributions with trust region, time decay, cost sensitivity, PAVA monotonicity, and validation guard", () => {
    const now = 1_800_000_000_000;
    const noOverrides = {
      conflictGuardCosine: false,
      nearDuplicateCosine: false,
      skillPromoteCosine: false,
      skillAbsorbCosine: false,
    };

    // 1. PAVA monotonicity projection on out-of-order thresholds
    const projected = projectMonotoneThresholds(
      {
        skill_promote: 0.92,
        skill_absorb: 0.65,
        near_duplicate: 0.999,
        conflict_guard: 0.5,
      },
      {
        skill_promote: 10,
        skill_absorb: 1,
        near_duplicate: 5,
        conflict_guard: 1,
      },
    );
    assert.ok(projected.skill_promote >= MIN_D2D_THRESHOLD);
    assert.ok(projected.skill_promote <= projected.skill_absorb);
    assert.ok(projected.skill_absorb <= projected.near_duplicate);
    assert.ok(projected.near_duplicate <= projected.conflict_guard);
    assert.ok(projected.conflict_guard <= MAX_D2D_THRESHOLD);
    assert.ok(projected.conflict_guard < 0.99);

    // 2. Trust region + multi-step convergence on shifted low-cosine distribution
    // True positives in [0.58, 0.66], negatives in [0.32, 0.44] -> boundary ~0.51
    const lowEvents: StoredD2dEvent[] = [];
    for (let i = 0; i < 25; i++) {
      lowEvents.push({
        task: "conflict_guard",
        cosine: 0.58 + (i % 5) * 0.02,
        label: 1,
        weight: 1.0,
        source: "write_extractor",
        pair_key: `low_p_${i}`,
        created_at: now - i * 1000,
      });
      lowEvents.push({
        task: "conflict_guard",
        cosine: 0.34 + (i % 5) * 0.02,
        label: 0,
        weight: 1.0,
        source: "write_extractor",
        pair_key: `low_n_${i}`,
        created_at: now - i * 1000,
      });
    }

    // Step 1: bounded by MAX_D2D_STEP_PER_REFIT (0.06)
    const step1 = fitD2dCalibration({
      model: "low-cos-model",
      dim: 64,
      events: lowEvents,
      corpusBaseline: null,
      previousState: null,
      configured: { ...DEFAULT_D2D_THRESHOLDS },
      explicitOverrides: noOverrides,
      mode: "auto",
      now,
    });
    assert.equal(step1.committed, true);
    assert.equal(step1.state.source, "online_calibrated");
    assert.equal(step1.state.refit_count, 1);
    const delta1 = Math.abs(
      step1.state.thresholds.conflict_guard - DEFAULT_D2D_THRESHOLDS.conflict_guard,
    );
    assert.ok(
      delta1 <= MAX_D2D_STEP_PER_REFIT + 1e-6,
      `Step 1 exceeded trust region: delta=${delta1}`,
    );
    assert.ok(step1.state.thresholds.conflict_guard < DEFAULT_D2D_THRESHOLDS.conflict_guard);

    // Run 5 more refits -> converges steadily downward while preserving strict monotonicity
    let cur = step1.state;
    for (let r = 0; r < 5; r++) {
      const next = fitD2dCalibration({
        model: "low-cos-model",
        dim: 64,
        events: lowEvents,
        corpusBaseline: null,
        previousState: cur,
        configured: { ...DEFAULT_D2D_THRESHOLDS },
        explicitOverrides: noOverrides,
        mode: "auto",
        now: now + (r + 1) * 1000,
      });
      const stepDelta = Math.abs(
        next.state.thresholds.conflict_guard - cur.thresholds.conflict_guard,
      );
      assert.ok(stepDelta <= MAX_D2D_STEP_PER_REFIT + 1e-6);
      assert.ok(next.state.thresholds.skill_promote <= next.state.thresholds.skill_absorb);
      assert.ok(next.state.thresholds.skill_absorb <= next.state.thresholds.near_duplicate);
      assert.ok(next.state.thresholds.near_duplicate <= next.state.thresholds.conflict_guard);
      assert.ok(next.state.thresholds.conflict_guard < 0.99);
      cur = next.state;
    }
    assert.ok(
      cur.thresholds.conflict_guard < 0.65,
      `Expected convergence below 0.65 on low-cosine model, got ${cur.thresholds.conflict_guard}`,
    );

    // Re-running after convergence with identical data triggers validation/delta guard -> committed=false
    const steady = fitD2dCalibration({
      model: "low-cos-model",
      dim: 64,
      events: lowEvents,
      corpusBaseline: null,
      previousState: cur,
      configured: { ...DEFAULT_D2D_THRESHOLDS },
      explicitOverrides: noOverrides,
      mode: "auto",
      now: now + 10_000,
    });
    assert.equal(steady.committed, false);
    assert.equal(steady.state.refit_count, cur.refit_count);

    // 3. Time-decay: recent distribution shift outweighs 120-day-old events
    const dayMs = 86_400_000;
    const staleAndFresh: StoredD2dEvent[] = [
      // Stale (120 days old, decay ~ 0.0625) around 0.60
      ...Array.from({ length: 12 }, (_, i) => ({
        task: "near_duplicate" as const,
        cosine: i % 2 === 0 ? 0.68 : 0.52,
        label: (i % 2 === 0 ? 1 : 0) as 0 | 1,
        weight: 1.0,
        source: "consolidator" as const,
        pair_key: `old_${i}`,
        created_at: now - 120 * dayMs,
      })),
      // Fresh (today, decay = 1.0) around 0.90
      ...Array.from({ length: 12 }, (_, i) => ({
        task: "near_duplicate" as const,
        cosine: i % 2 === 0 ? 0.95 : 0.85,
        label: (i % 2 === 0 ? 1 : 0) as 0 | 1,
        weight: 1.0,
        source: "consolidator" as const,
        pair_key: `new_${i}`,
        created_at: now,
      })),
    ];
    const decayFit = fitTaskLogisticMap(staleAndFresh, 0.76, 0.6, now);
    assert.ok(
      decayFit.fittedThreshold > 0.85,
      `Recent events should dominate 120d-old events; got fitted=${decayFit.fittedThreshold}`,
    );

    // 4. Cost-sensitivity: higher target posterior p* (0.60 vs 0.50) yields stricter threshold
    const symmetricEvents: StoredD2dEvent[] = [
      ...Array.from({ length: 15 }, () => ({
        task: "near_duplicate" as const,
        cosine: 0.82,
        label: 1 as const,
        weight: 1.0,
        source: "manual" as const,
        pair_key: null,
        created_at: now,
      })),
      ...Array.from({ length: 15 }, () => ({
        task: "near_duplicate" as const,
        cosine: 0.74,
        label: 0 as const,
        weight: 1.0,
        source: "manual" as const,
        pair_key: null,
        created_at: now,
      })),
    ];
    const fitNeutral = fitTaskLogisticMap(symmetricEvents, 0.76, 0.5, now);
    const fitPrecision = fitTaskLogisticMap(symmetricEvents, 0.76, 0.65, now);
    assert.ok(
      fitPrecision.fittedThreshold > fitNeutral.fittedThreshold,
      `Expected higher p* to yield stricter threshold: ${fitPrecision.fittedThreshold} vs ${fitNeutral.fittedThreshold}`,
    );
  });

  it("always gives explicit env/programmatic overrides precedence over calibrated values and cleanly disables calibration in mode=off", async () => {
    // 1. Config explicit override tracking (env vars & programmatic, even when value equals default!)
    const cfgDefault = resolveConfig({}, {});
    assert.equal(cfgDefault.d2dCalibration.mode, "auto");
    assert.deepEqual(cfgDefault.explicitOverrides, {
      conflictGuardCosine: false,
      nearDuplicateCosine: false,
      skillPromoteCosine: false,
      skillAbsorbCosine: false,
    });

    const cfgEnv = resolveConfig(
      {},
      {
        LITEMEM_CONFLICT_COSINE: "0.84", // exact same value as default, still explicit!
        LITEMEM_CONSOLIDATE_NEAR_DUP_COSINE: "0.72",
        LITEMEM_D2D_CALIBRATION_MODE: "off",
      },
    );
    assert.equal(cfgEnv.d2dCalibration.mode, "off");
    assert.equal(cfgEnv.explicitOverrides.conflictGuardCosine, true);
    assert.equal(cfgEnv.explicitOverrides.nearDuplicateCosine, true);
    assert.equal(cfgEnv.explicitOverrides.skillPromoteCosine, false);
    assert.equal(cfgEnv.explicitOverrides.skillAbsorbCosine, false);

    // 2. Programmatic explicit override wins over corpus_baseline AND online_calibrated thresholds
    const { dir, dbPath } = makeTempDb("litemem-override-");
    const provider = new AnisotropicMockEmbeddingProvider({
      model: "aniso-override-test",
      dim: 32,
      gamma: 2.0,
    });
    const store = new MemoryStore({
      config: {
        dbPath,
        conflictGuard: { cosineThreshold: 0.84 }, // explicit override!
        consolidation: { nearDuplicateCosine: 0.91 }, // explicit override!
      },
      embeddingProvider: provider,
    });

    try {
      for (let i = 0; i < 18; i++) {
        await store.create({
          kind: "fact",
          scope: "global",
          title: `Aniso fact ${i}`,
          content: `Unique note ${i} [ORTHO:${i}].`,
          force: true,
        });
      }

      // Send balanced feedback pushing conflict_guard high (~0.95) and skill_promote high
      const feedback: D2dCalibrationFeedbackEvent[] = [];
      for (let i = 0; i < 12; i++) {
        feedback.push({ task: "conflict_guard", cosine: 0.97, label: 1, source: "write_extractor" });
        feedback.push({ task: "conflict_guard", cosine: 0.92, label: 0, source: "write_extractor" });
        feedback.push({ task: "skill_promote", cosine: 0.96, label: 1, source: "consolidator" });
        feedback.push({ task: "skill_promote", cosine: 0.9, label: 0, source: "consolidator" });
      }
      const res = await store.recordD2dFeedback({ events: feedback });
      assert.equal(res.recorded, 48);
      assert.ok(res.state);

      // Calibrated internal thresholds moved high, BUT explicit overrides ALWAYS win in effective_thresholds!
      assert.ok(res.state.thresholds.conflict_guard > 0.9);
      assert.equal(res.state.effective_thresholds.conflict_guard, 0.84);
      assert.equal(res.state.effective_thresholds.near_duplicate, 0.91);
      assert.deepEqual(
        res.state.overridden_tasks.sort(),
        ["conflict_guard", "near_duplicate"],
      );
      assert.equal(res.state.tasks.conflict_guard.overridden, true);
      assert.equal(res.state.tasks.conflict_guard.applied_threshold, 0.84);
      assert.equal(res.state.tasks.skill_promote.overridden, false);
      assert.equal(
        res.state.effective_thresholds.skill_promote,
        res.state.thresholds.skill_promote,
      );

      // 3. Reopen same DB with mode = "off" -> disables calibration cleanly without modifying DB
      const offStore = new MemoryStore({
        config: { dbPath, d2dCalibration: { mode: "off" } },
        embeddingProvider: provider,
      });
      try {
        const offStats = offStore.stats();
        assert.equal(offStats.d2d_calibration?.mode, "off");
        assert.equal(offStats.d2d_calibration?.source, "disabled");
        assert.deepEqual(offStats.d2d_calibration?.effective_thresholds, DEFAULT_D2D_THRESHOLDS);

        const offCountBefore = (
          offStore.db.prepare("SELECT COUNT(*) AS c FROM d2d_calibration_events").get() as { c: number }
        ).c;
        const offFb = await offStore.recordD2dFeedback({
          events: [{ task: "conflict_guard", cosine: 0.9, label: 1 }],
        });
        assert.equal(offFb.recorded, 0);
        assert.equal(offFb.calibrated, false);
        assert.equal(offFb.state?.mode, "off");
        assert.equal(offFb.state?.source, "disabled");
        const offCountAfter = (
          offStore.db.prepare("SELECT COUNT(*) AS c FROM d2d_calibration_events").get() as { c: number }
        ).c;
        assert.equal(offCountAfter, offCountBefore, "mode=off must not write calibration events");
      } finally {
        offStore.close();
      }
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-captures Conflict Guard negative (force:true) and positive (update / replaces) feedback without storing raw memory text", async () => {
    const { dir, dbPath } = makeTempDb("litemem-cg-autocap-");
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new ControlledCosineProvider("cg-auto-model", 8),
    });

    try {
      // Seed base memory in slot 0
      const base0 = await store.create({
        kind: "experience",
        scope: "repo:acme/svc",
        title: "Database pool sizing note",
        content: "SECRET_TOKEN_ALPHA keep postgres pool at 20 [BASE:0].",
        force: true,
      });
      assert.equal(base0.status, "created");

      // 1. Trigger vector Conflict Guard at cosine = 0.88 (distinct text so lexical guard does not fire)
      const dupAttemptNeg = await store.create({
        kind: "experience",
        scope: "repo:acme/svc",
        title: "Redis connection timeout tuning",
        content: "SECRET_TOKEN_BETA configure idle keepalive for cache sockets [COS:0.88:0].",
      });
      assert.equal(dupAttemptNeg.status, "similar_exists");
      assert.equal(dupAttemptNeg.similar?.[0]?.match_type, "vector");

      // Subsequent create({ force: true }) with same content_hash -> auto-records label=0 (write_extractor)
      const forced = await store.create({
        kind: "experience",
        scope: "repo:acme/svc",
        title: "Redis connection timeout tuning",
        content: "SECRET_TOKEN_BETA configure idle keepalive for cache sockets [COS:0.88:0].",
        force: true,
      });
      assert.equal(forced.status, "created");

      const negRows = store.db
        .prepare("SELECT task, cosine, label, source, pair_key FROM d2d_calibration_events ORDER BY id ASC")
        .all() as Array<{
        task: string;
        cosine: number;
        label: number;
        source: string;
        pair_key: string;
      }>;
      assert.equal(negRows.length, 1);
      assert.equal(negRows[0]!.task, "conflict_guard");
      assert.equal(negRows[0]!.label, 0);
      assert.equal(negRows[0]!.source, "write_extractor");
      assert.ok(Math.abs(negRows[0]!.cosine - 0.88) < 1e-3);
      assert.match(negRows[0]!.pair_key, /^cg:[0-9a-f]{24}$/u);

      // 2. Seed base memory in slot 1, trigger vector Conflict Guard at cosine = 0.96, then resolve via update()
      const base1 = await store.create({
        kind: "fact",
        scope: "repo:acme/svc",
        title: "Staging gateway endpoint",
        content: "PRIVATE_HOST_GAMMA staging gateway runs on port 8443 [BASE:1].",
        force: true,
      });
      const dupAttemptPos1 = await store.create({
        kind: "fact",
        scope: "repo:acme/svc",
        title: "QA ingress port configuration",
        content: "PRIVATE_HOST_DELTA qa ingress exposes tls listener 8443 [COS:0.96:1].",
      });
      assert.equal(dupAttemptPos1.status, "similar_exists");

      // Resolving via direct update() of base1 -> auto-records label=1
      await store.update({
        id: base1.memory!.id,
        content: "PRIVATE_HOST_GAMMA staging & QA gateway runs on port 8443 [BASE:1].",
      });

      // Second unrelated update to base1 must NOT double-count the already-consumed conflict entry!
      await store.update({
        id: base1.memory!.id,
        content: "PRIVATE_HOST_GAMMA staging & QA gateway runs on TLS port 8443 [BASE:1].",
      });

      // 3. Trigger vector Conflict Guard against base2 (slot 2) at cosine = 0.95, then resolve via update({ replaces: [base2] })
      const base2 = await store.create({
        kind: "fact",
        scope: "repo:acme/svc",
        title: "Build artifact retention",
        content: "INTERNAL_BUCKET_EPSILON retain nightly wheels for 14 days [BASE:2].",
        force: true,
      });
      const dupAttemptPos2 = await store.create({
        kind: "fact",
        scope: "repo:acme/svc",
        title: "CI package expiry policy",
        content: "INTERNAL_BUCKET_ZETA expire nightly binaries after two weeks [COS:0.95:2].",
      });
      assert.equal(dupAttemptPos2.status, "similar_exists");

      await store.update({
        id: base1.memory!.id,
        replaces: [base2.memory!.id],
        reason: "Consolidate retention policy",
      });

      const allRows = store.db
        .prepare("SELECT task, cosine, label, source, pair_key FROM d2d_calibration_events ORDER BY id ASC")
        .all() as Array<{
        task: string;
        cosine: number;
        label: number;
        source: string;
        pair_key: string;
      }>;
      assert.equal(allRows.length, 3);
      assert.deepEqual(
        allRows.map((r) => r.label),
        [0, 1, 1],
      );
      assert.ok(allRows.every((r) => r.source === "write_extractor"));
      assert.ok(Math.abs(allRows[1]!.cosine - 0.96) < 1e-3);
      assert.ok(Math.abs(allRows[2]!.cosine - 0.95) < 1e-3);

      // Privacy check: ZERO raw memory text anywhere in calibration tables!
      const rawEventsDump = JSON.stringify(
        store.db.prepare("SELECT * FROM d2d_calibration_events").all(),
      );
      const rawStateDump = JSON.stringify(
        store.db.prepare("SELECT * FROM d2d_calibration_state").all(),
      );
      for (const secret of [
        "SECRET_TOKEN_ALPHA",
        "SECRET_TOKEN_BETA",
        "PRIVATE_HOST_GAMMA",
        "PRIVATE_HOST_DELTA",
        "INTERNAL_BUCKET_EPSILON",
        "INTERNAL_BUCKET_ZETA",
      ]) {
        assert.equal(rawEventsDump.includes(secret), false);
        assert.equal(rawStateDump.includes(secret), false);
      }
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces sliding window pruning (1000 events) and strict (model, dim) isolation", async () => {
    const { dir, dbPath } = makeTempDb("litemem-d2d-iso-");
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new ControlledCosineProvider("iso-model-a", 8),
    });

    try {
      // Insert 1050 events for (iso-model-a, 8) across 11 batches of 100/50
      const baseNow = 1_800_000_000_000;
      for (let batch = 0; batch < 11; batch++) {
        const count = batch < 10 ? 100 : 50;
        const events: D2dCalibrationFeedbackEvent[] = Array.from({ length: count }, (_, i) => ({
          task: "conflict_guard",
          cosine: i % 2 === 0 ? 0.96 : 0.88,
          label: (i % 2 === 0 ? 1 : 0) as 0 | 1,
          source: "manual",
        }));
        await store.recordD2dFeedback(
          { events },
          { model: "iso-model-a", dim: 8, now: baseNow + batch * 1000 },
        );
      }

      const countA8 = (
        store.db
          .prepare("SELECT COUNT(*) AS c FROM d2d_calibration_events WHERE model = ? AND dim = ?")
          .get("iso-model-a", 8) as { c: number }
      ).c;
      assert.equal(Number(countA8), MAX_D2D_EVENTS_PER_MODEL_DIM);

      // Different dim (16) for same model name is completely isolated!
      const stateA8 = store.getD2dCalibrationState({ model: "iso-model-a", dim: 8 });
      const stateA16 = store.getD2dCalibrationState({ model: "iso-model-a", dim: 16 });
      assert.equal(stateA8.source, "online_calibrated");
      assert.ok(stateA8.thresholds.conflict_guard > 0.88);
      assert.equal(stateA16.source, "default");
      assert.equal(stateA16.total_events, 0);
      assert.deepEqual(stateA16.thresholds, DEFAULT_D2D_THRESHOLDS);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes POST /v1/calibration/d2d-feedback, GET /v1/stats, GET /v1/doctor, CLI stats/doctor, and syncs across connections via PRAGMA data_version", async () => {
    const { dir, dbPath } = makeTempDb("litemem-d2d-http-");
    const providerA = new ControlledCosineProvider("http-sync-model", 8);
    const providerB = new ControlledCosineProvider("http-sync-model", 8);

    const storeA = new MemoryStore({
      config: { dbPath },
      embeddingProvider: providerA,
    });
    const storeB = new MemoryStore({
      config: { dbPath },
      embeddingProvider: providerB,
    });
    const serverA = await startHttpServer(storeA, { host: "127.0.0.1", port: 0 });
    const serverB = await startHttpServer(storeB, { host: "127.0.0.1", port: 0 });

    try {
      // Seed one active memory on storeA so (http-sync-model, 8) is active on both connections
      const seed = await storeA.create({
        kind: "fact",
        scope: "global",
        title: "HTTP sync seed memory",
        content: "Initial anchor record [BASE:0].",
        force: true,
      });
      assert.equal(seed.status, "created");

      // 1. Method validation (405)
      assert.equal((await fetch(`${serverB.url}/v1/calibration/d2d-feedback`, { method: "GET" })).status, 405);
      assert.equal((await fetch(`${serverA.url}/v1/stats`, { method: "POST" })).status, 405);

      // 2. Strict 400 validation on POST /v1/calibration/d2d-feedback
      const invalidBodies: unknown[] = [
        [],
        {},
        { events: [] },
        { events: "not-an-array" },
        {
          events: Array.from({ length: 101 }, () => ({
            task: "conflict_guard",
            cosine: 0.9,
            label: 1,
          })),
        },
        { events: [{ task: "unknown_task", cosine: 0.9, label: 1 }] },
        { events: [{ task: "conflict_guard", cosine: 1.5, label: 1 }] },
        { events: [{ task: "conflict_guard", cosine: -1.1, label: 0 }] },
        { events: [{ task: "conflict_guard", cosine: 0.8, label: 2 }] },
        { events: [{ task: "conflict_guard", cosine: 0.8, label: true }] },
        { events: [{ task: "conflict_guard", cosine: 0.8, label: 1, weight: 0 }] },
        { events: [{ task: "conflict_guard", cosine: 0.8, label: 1, weight: 10.5 }] },
        { events: [{ task: "conflict_guard", cosine: 0.8, label: 1, source: "alien" }] },
        { events: [{ task: "conflict_guard", cosine: 0.8, label: 1, pair_key: "k".repeat(257) }] },
      ];
      for (const body of invalidBodies) {
        const res = await fetch(`${serverB.url}/v1/calibration/d2d-feedback`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 400, `Expected 400 for body ${JSON.stringify(body).slice(0, 120)}`);
      }

      // 3. Initial GET /v1/stats on serverA shows default thresholds (conflict_guard = 0.84)
      const statsBefore = (await (await fetch(`${serverA.url}/v1/stats`)).json()) as StatsResponse;
      assert.equal(statsBefore.total_memories, 1);
      assert.equal(statsBefore.d2d_calibration?.source, "default");
      assert.equal(statsBefore.d2d_calibration?.effective_thresholds.conflict_guard, 0.84);

      // 4. Send 2 balanced feedback batches to serverB pushing conflict_guard > 0.90
      const batchEvents: D2dCalibrationFeedbackEvent[] = [];
      for (let i = 0; i < 15; i++) {
        batchEvents.push({
          task: "conflict_guard",
          cosine: 0.97,
          label: 1,
          weight: 1.0,
          source: "consolidator",
          pair_key: `http_p_${i}`,
        });
        batchEvents.push({
          task: "conflict_guard",
          cosine: 0.91,
          label: 0,
          weight: 1.0,
          source: "consolidator",
          pair_key: `http_n_${i}`,
        });
      }

      let lastResp!: RecordD2dFeedbackResponse;
      for (let step = 0; step < 2; step++) {
        const postRes = await fetch(`${serverB.url}/v1/calibration/d2d-feedback`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ events: batchEvents }),
        });
        assert.equal(postRes.status, 200);
        lastResp = (await postRes.json()) as RecordD2dFeedbackResponse;
        assert.equal(lastResp.recorded, 30);
      }
      assert.ok(lastResp.state);
      assert.equal(lastResp.state.source, "online_calibrated");
      assert.ok(
        lastResp.state.effective_thresholds.conflict_guard > 0.9,
        `Expected calibrated conflict_guard > 0.90 on serverB, got ${lastResp.state.effective_thresholds.conflict_guard}`,
      );

      // 5. Multi-connection PRAGMA data_version sync: serverA MUST immediately observe serverB's calibrated state!
      const statsAfterA = (await (await fetch(`${serverA.url}/v1/stats`)).json()) as StatsResponse;
      assert.equal(statsAfterA.d2d_calibration?.source, "online_calibrated");
      assert.equal(
        statsAfterA.d2d_calibration?.effective_thresholds.conflict_guard,
        lastResp.state.effective_thresholds.conflict_guard,
      );
      assert.equal(statsAfterA.d2d_calibration?.total_events, 60);

      const doctorAfterA = (await (await fetch(`${serverA.url}/v1/doctor`)).json()) as DoctorReport;
      assert.equal(doctorAfterA.d2d_calibration?.source, "online_calibrated");
      assert.equal(
        doctorAfterA.d2d_calibration?.effective_thresholds.conflict_guard,
        lastResp.state.effective_thresholds.conflict_guard,
      );

      // Verify storeA.create() actually enforces the synced calibrated conflict_guard threshold (> 0.90):
      // A memory at cosine 0.87 (above old default 0.84, below calibrated > 0.90) MUST now create cleanly without false interception!
      const createdAt087 = await storeA.create({
        kind: "fact",
        scope: "global",
        title: "Distinct record at 0.87 cosine",
        content: "Unrelated deployment note [COS:0.87:0].",
      });
      assert.equal(createdAt087.status, "created");

      // Whereas a memory at cosine 0.97 (above calibrated > 0.90) MUST still be intercepted!
      const blockedAt097 = await storeA.create({
        kind: "fact",
        scope: "global",
        title: "True duplicate record at 0.97 cosine",
        content: "Equivalent anchor summary [COS:0.97:0].",
      });
      assert.equal(blockedAt097.status, "similar_exists");

      // 6. CLI stats & doctor expose active D2D calibration state (both --json and human-readable)
      const cliStatsJson = execFileSync(
        process.execPath,
        [CLI_PATH, "stats", "--db", dbPath, "--embedding-model", "http-sync-model", "--no-embedding", "--json"],
        { encoding: "utf8" },
      );
      const parsedCliStats = JSON.parse(cliStatsJson) as StatsResponse;
      assert.equal(parsedCliStats.d2d_calibration?.source, "online_calibrated");
      assert.equal(
        parsedCliStats.d2d_calibration?.effective_thresholds.conflict_guard,
        lastResp.state.effective_thresholds.conflict_guard,
      );

      const cliStatsText = execFileSync(
        process.execPath,
        [CLI_PATH, "stats", "--db", dbPath, "--embedding-model", "http-sync-model", "--no-embedding"],
        { encoding: "utf8" },
      );
      assert.match(cliStatsText, /D2D calibration:.*source=online_calibrated/u);

      const cliDoctorJson = execFileSync(
        process.execPath,
        [CLI_PATH, "doctor", "--db", dbPath, "--embedding-model", "http-sync-model", "--no-embedding", "--json"],
        { encoding: "utf8" },
      );
      const parsedCliDoctor = JSON.parse(cliDoctorJson) as DoctorReport;
      assert.equal(parsedCliDoctor.d2d_calibration?.source, "online_calibrated");

      const cliDoctorText = execFileSync(
        process.execPath,
        [CLI_PATH, "doctor", "--db", dbPath, "--embedding-model", "http-sync-model", "--no-embedding"],
        { encoding: "utf8" },
      );
      assert.match(cliDoctorText, /D2D calibration:.*source=online_calibrated/u);
    } finally {
      await serverA.close();
      await serverB.close();
      storeA.close();
      storeB.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rechecks persisted state and baseline under BEGIN IMMEDIATE on overlapping doctor() + recordD2dFeedback() without clobbering newer fits (in-process & second connection)", async () => {
    const { dir, dbPath } = makeTempDb("litemem-d2d-overlap-");
    const providerA = new AnisotropicMockEmbeddingProvider({
      model: "overlap-aniso-model",
      dim: 32,
      gamma: 2.0,
    });
    const providerB = new AnisotropicMockEmbeddingProvider({
      model: "overlap-aniso-model",
      dim: 32,
      gamma: 2.0,
    });
    const storeA = new MemoryStore({ config: { dbPath }, embeddingProvider: providerA });
    const storeB = new MemoryStore({ config: { dbPath }, embeddingProvider: providerB });

    try {
      // Seed 18 active vectors so corpus_baseline is eligible (>=15) but NOT yet persisted in SQLite
      for (let i = 0; i < 18; i++) {
        await storeA.create({
          kind: "fact",
          scope: "global",
          title: `Overlap seed fact #${i}`,
          content: `Anisotropic overlap test note #${i} [ORTHO:${i}].`,
          force: true,
        });
      }
      assert.equal(loadPersistedD2dState(storeA.db, "overlap-aniso-model", 32), null);

      const feedbackBatch: D2dCalibrationFeedbackEvent[] = [];
      for (let i = 0; i < 15; i++) {
        feedbackBatch.push({
          task: "conflict_guard",
          cosine: 0.91,
          label: 1,
          source: "write_extractor",
          pair_key: `ov_p_${i}`,
        });
        feedbackBatch.push({
          task: "conflict_guard",
          cosine: 0.83,
          label: 0,
          source: "write_extractor",
          pair_key: `ov_n_${i}`,
        });
      }

      // Interleaving 1: In-process overlap where recordD2dFeedback() commits BEFORE doctor()'s queued baseline write
      let releaseGate1!: () => void;
      const gate1 = new Promise<void>((resolve) => {
        releaseGate1 = resolve;
      });
      const blocker1 = storeA.writeQueue.enqueue(() => gate1);
      const fbPromise1 = storeA.recordD2dFeedback({ events: feedbackBatch });
      // doctor() skips flushUsageHits (0 pending), snapshots unpersisted corpus_baseline (refit_count=0),
      // and queues its baseline persistence BEHIND fbPromise1.
      const doctorPromise1 = storeA.doctor();

      releaseGate1();
      const [, fbRes1, docRes1] = await Promise.all([blocker1, fbPromise1, doctorPromise1]);

      assert.equal(fbRes1.recorded, 30);
      assert.equal(fbRes1.calibrated, true);
      assert.ok(fbRes1.state);
      assert.equal(fbRes1.state.source, "online_calibrated");
      assert.equal(fbRes1.state.refit_count, 1);
      assert.equal(fbRes1.state.total_events, 30);

      // doctor() MUST NOT clobber fbRes1's newer online fit, and MUST return + cache the consistent newer fit
      assert.equal(docRes1.d2d_calibration?.source, "online_calibrated");
      assert.equal(docRes1.d2d_calibration?.refit_count, 1);
      assert.equal(docRes1.d2d_calibration?.total_events, 30);
      assert.deepEqual(docRes1.d2d_calibration?.thresholds, fbRes1.state.thresholds);

      const persisted1 = loadPersistedD2dState(storeA.db, "overlap-aniso-model", 32);
      assert.ok(persisted1);
      assert.equal(persisted1.source, "online_calibrated");
      assert.equal(persisted1.refit_count, 1);
      assert.equal(persisted1.total_events, 30);
      assert.equal(persisted1.corpus_baseline?.vector_count, 18);
      assert.deepEqual(persisted1.thresholds, fbRes1.state.thresholds);

      // In-memory cache on storeA AND second connection storeB both match persisted state
      assert.deepEqual(storeA.stats().d2d_calibration?.thresholds, persisted1.thresholds);
      assert.equal(storeA.stats().d2d_calibration?.refit_count, 1);
      const statsB1 = storeB.stats();
      assert.equal(statsB1.d2d_calibration?.source, "online_calibrated");
      assert.equal(statsB1.d2d_calibration?.refit_count, 1);
      assert.equal(statsB1.d2d_calibration?.total_events, 30);
      assert.deepEqual(statsB1.d2d_calibration?.thresholds, persisted1.thresholds);

      // Interleaving 2: Cross-connection overlap — grow corpus (+6 vectors -> 24, triggering baseline refresh),
      // block storeA's writeQueue while doctor() snapshots stale state, commit a newer fit on storeB, then unblock!
      for (let i = 18; i < 24; i++) {
        await storeA.create({
          kind: "fact",
          scope: "global",
          title: `Overlap growth fact #${i}`,
          content: `Additional anisotropic note #${i} [ORTHO:${i}].`,
          force: true,
        });
      }

      let releaseGate2!: () => void;
      const gate2 = new Promise<void>((resolve) => {
        releaseGate2 = resolve;
      });
      const blocker2 = storeA.writeQueue.enqueue(() => gate2);
      const doctorPromise2 = storeA.doctor();

      // Commit a newer fit from the SECOND connection (storeB) BEFORE storeA's queued doctor write runs
      const fbRes2 = await storeB.recordD2dFeedback({ events: feedbackBatch });
      assert.equal(fbRes2.recorded, 30);
      assert.ok(fbRes2.state);
      assert.equal(fbRes2.state.total_events, 60);
      assert.ok(fbRes2.state.refit_count >= 1);

      releaseGate2();
      const [, docRes2] = await Promise.all([blocker2, doctorPromise2]);

      const persisted2 = loadPersistedD2dState(storeA.db, "overlap-aniso-model", 32);
      assert.ok(persisted2);
      assert.equal(persisted2.source, "online_calibrated");
      assert.equal(persisted2.total_events, 60);
      assert.ok(persisted2.refit_count >= fbRes2.state.refit_count);
      assert.equal(persisted2.corpus_baseline?.vector_count, 24);

      assert.equal(docRes2.d2d_calibration?.total_events, 60);
      assert.equal(docRes2.d2d_calibration?.refit_count, persisted2.refit_count);
      assert.deepEqual(docRes2.d2d_calibration?.thresholds, persisted2.thresholds);
      assert.deepEqual(storeA.stats().d2d_calibration?.thresholds, persisted2.thresholds);
      assert.equal(storeB.stats().d2d_calibration?.total_events, 60);
      assert.deepEqual(storeB.stats().d2d_calibration?.thresholds, persisted2.thresholds);
    } finally {
      storeA.close();
      storeB.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("correlates pending conflict candidates by source_session, ignores no-op/metadata-only updates, and records exactly one negative event on subsequent force", async () => {
    const { dir, dbPath } = makeTempDb("litemem-d2d-session-corr-");
    const store = new MemoryStore({
      config: { dbPath },
      embeddingProvider: new ControlledCosineProvider("session-corr-model", 8),
    });

    try {
      const base0 = await store.create({
        kind: "experience",
        scope: "repo:acme/svc",
        title: "Connection pool limit",
        content: "Keep primary postgres connection pool at 20 [BASE:0].",
        source_session: "sess-origin",
        force: true,
      });
      assert.equal(base0.status, "created");

      // 1. Session A hits vector Conflict Guard at cosine = 0.88
      const blockedA = await store.create({
        kind: "experience",
        scope: "repo:acme/svc",
        title: "Cache socket keepalive tuning",
        content: "Configure idle keepalive for cache sockets at 30s [COS:0.88:0].",
        source_session: "sess-A",
      });
      assert.equal(blockedA.status, "similar_exists");
      assert.equal(blockedA.similar?.[0]?.match_type, "vector");

      // 2. Unrelated Session B substantively updates base0 -> MUST NOT consume sess-A's conflict!
      await store.update({
        id: base0.memory!.id,
        content: "Keep primary postgres connection pool at 24 after load test [BASE:0].",
        source_session: "sess-B",
      });

      // 3. External untagged caller updates base0 without source_session -> MUST NOT consume sess-A's conflict!
      await store.update({
        id: base0.memory!.id,
        content: "Keep primary postgres connection pool at 25 after load test [BASE:0].",
      });

      // 4. Same Session A performs metadata-only update (pinned toggle) -> MUST NOT consume conflict!
      await store.update({
        id: base0.memory!.id,
        pinned: true,
        source_session: "sess-A",
      });

      // 5. Same Session A performs no-op update (same content/title, only reason) -> MUST NOT consume conflict!
      await store.update({
        id: base0.memory!.id,
        content: "Keep primary postgres connection pool at 25 after load test [BASE:0].",
        reason: "confirmed still valid",
        source_session: "sess-A",
      });

      const eventsBeforeForce = store.db
        .prepare("SELECT * FROM d2d_calibration_events")
        .all();
      assert.equal(
        eventsBeforeForce.length,
        0,
        "Unrelated session updates, untagged edits, metadata-only updates, and no-op updates must not record positive events",
      );

      // 6. Session A retries with force=true -> consumes pending conflict and records EXACTLY ONE negative event!
      const forcedA = await store.create({
        kind: "experience",
        scope: "repo:acme/svc",
        title: "Cache socket keepalive tuning",
        content: "Configure idle keepalive for cache sockets at 30s [COS:0.88:0].",
        source_session: "sess-A",
        force: true,
      });
      assert.equal(forcedA.status, "created");

      const afterForceRows = store.db
        .prepare("SELECT task, cosine, label, source, pair_key FROM d2d_calibration_events ORDER BY id ASC")
        .all() as Array<{
        task: string;
        cosine: number;
        label: number;
        source: string;
        pair_key: string;
      }>;
      assert.equal(afterForceRows.length, 1);
      assert.equal(afterForceRows[0]!.task, "conflict_guard");
      assert.equal(afterForceRows[0]!.label, 0);
      assert.equal(afterForceRows[0]!.source, "write_extractor");
      assert.ok(Math.abs(afterForceRows[0]!.cosine - 0.88) < 1e-3);

      // 7. Verify same-session substantive content merge and replaces[] still record label=1 cleanly
      const base1 = await store.create({
        kind: "fact",
        scope: "repo:acme/svc",
        title: "Staging ingress port",
        content: "Staging ingress runs on 8443 [BASE:1].",
        source_session: "sess-C",
        force: true,
      });
      const blockedC = await store.create({
        kind: "fact",
        scope: "repo:acme/svc",
        title: "QA TLS listener port",
        content: "QA TLS listener binds 8443 [COS:0.96:1].",
        source_session: "sess-C",
      });
      assert.equal(blockedC.status, "similar_exists");

      await store.update({
        id: base1.memory!.id,
        content: "Staging and QA TLS ingress runs on 8443 [BASE:1].",
        source_session: "sess-C",
      });

      const base2 = await store.create({
        kind: "fact",
        scope: "repo:acme/svc",
        title: "Nightly wheel retention",
        content: "Retain nightly wheels 14 days [BASE:2].",
        source_session: "sess-D",
        force: true,
      });
      const blockedD = await store.create({
        kind: "fact",
        scope: "repo:acme/svc",
        title: "CI binary expiry window",
        content: "Expire CI binaries after two weeks [COS:0.95:2].",
        source_session: "sess-D",
      });
      assert.equal(blockedD.status, "similar_exists");

      await store.update({
        id: base1.memory!.id,
        replaces: [base2.memory!.id],
        source_session: "sess-D",
      });

      const finalRows = store.db
        .prepare("SELECT label, source FROM d2d_calibration_events ORDER BY id ASC")
        .all() as Array<{ label: number; source: string }>;
      assert.deepEqual(
        finalRows.map((r) => r.label),
        [0, 1, 1],
      );
      assert.ok(finalRows.every((r) => r.source === "write_extractor"));
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
