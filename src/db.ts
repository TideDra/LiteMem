import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 5;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memories (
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

CREATE INDEX IF NOT EXISTS idx_memories_active_lookup
  ON memories (status, scope, kind, pinned DESC, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_memories_active_hash
  ON memories (content_hash) WHERE status = 'active';

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED,
  scope UNINDEXED,
  kind UNINDEXED,
  title_tokens,
  keyword_tokens,
  body_tokens,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS memory_embeddings (
  memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  content_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_revisions (
  rev_id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'supersede', 'delete')),
  prev_snapshot TEXT,
  reason TEXT,
  source_session TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_revisions_memory_id
  ON memory_revisions (memory_id, rev_id DESC);

CREATE INDEX IF NOT EXISTS idx_memory_revisions_source_session
  ON memory_revisions (source_session, rev_id DESC);

CREATE TABLE IF NOT EXISTS doctor_cooldowns (
  fingerprint TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('near_duplicate', 'skill_promotion', 'dead_path', 'cold_stale_fact')),
  source TEXT NOT NULL CHECK (source IN ('consolidator', 'manual')),
  reason TEXT,
  reviewed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_doctor_cooldowns_expires_at
  ON doctor_cooldowns (expires_at);

CREATE TABLE IF NOT EXISTS d2d_calibration_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL CHECK (dim >= 0),
  task TEXT NOT NULL CHECK (task IN ('conflict_guard', 'near_duplicate', 'skill_promote', 'skill_absorb')),
  cosine REAL NOT NULL CHECK (cosine >= -1.0 AND cosine <= 1.0),
  label INTEGER NOT NULL CHECK (label IN (0, 1)),
  weight REAL NOT NULL DEFAULT 1.0 CHECK (weight > 0.0 AND weight <= 10.0),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('write_extractor', 'consolidator', 'manual')),
  pair_key TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_d2d_calibration_events_model_dim_time
  ON d2d_calibration_events (model, dim, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_d2d_calibration_events_model_dim_task
  ON d2d_calibration_events (model, dim, task, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS d2d_calibration_state (
  model TEXT NOT NULL,
  dim INTEGER NOT NULL CHECK (dim >= 0),
  thresholds_json TEXT NOT NULL,
  corpus_baseline_json TEXT,
  tasks_json TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('default', 'corpus_baseline', 'online_calibrated', 'disabled')),
  total_events INTEGER NOT NULL DEFAULT 0,
  refit_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (model, dim)
);
`;

function migrateV1ToV2(db: DatabaseSync): void {
  // SQLite 12-step table rebuild: PRAGMA foreign_keys MUST be toggled OUTSIDE a transaction.
  // Disabling foreign_keys prevents DROP TABLE memories from triggering ON DELETE CASCADE
  // on memory_embeddings and preserves all self-referencing superseded_by links.
  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    withTransaction(db, () => {
      // Re-check user_version inside BEGIN IMMEDIATE for cross-process idempotency.
      const uvRow = db.prepare("PRAGMA user_version").get() as
        | { user_version?: number }
        | undefined;
      if (Number(uvRow?.user_version ?? 0) >= 2) {
        return;
      }

      db.exec("DROP TABLE IF EXISTS memories_v2_new;");
      db.exec(`
        CREATE TABLE memories_v2_new (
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
          last_confirmed_at INTEGER NOT NULL
        );

        INSERT INTO memories_v2_new (
          id, kind, scope, title, applies_when, content, keywords,
          origin, pinned, status, superseded_by, content_hash,
          source_session, created_at, updated_at, last_confirmed_at
        )
        SELECT
          id, kind, scope, title, applies_when, content, keywords,
          origin, pinned, status, superseded_by, content_hash,
          source_session, created_at, updated_at, last_confirmed_at
        FROM memories;

        DROP TABLE memories;

        ALTER TABLE memories_v2_new RENAME TO memories;

        CREATE INDEX IF NOT EXISTS idx_memories_active_lookup
          ON memories (status, scope, kind, pinned DESC, updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_memories_active_hash
          ON memories (content_hash) WHERE status = 'active';
      `);

      const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
      if (fkViolations.length > 0) {
        throw new Error(
          `SQLite v1->v2 migration failed foreign_key_check with ${fkViolations.length} violation(s)`,
        );
      }

      db.exec("PRAGMA user_version = 2;");
    });
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }

  const postFkViolations = db.prepare("PRAGMA foreign_key_check").all();
  if (postFkViolations.length > 0) {
    throw new Error(
      `Post-migration foreign_key_check failed with ${postFkViolations.length} violation(s)`,
    );
  }
}

function migrateV2ToV3(db: DatabaseSync): void {
  withTransaction(db, () => {
    // Re-check user_version inside BEGIN IMMEDIATE for cross-process idempotency.
    const uvRow = db.prepare("PRAGMA user_version").get() as
      | { user_version?: number }
      | undefined;
    if (Number(uvRow?.user_version ?? 0) >= 3) {
      return;
    }

    const columns = db.prepare("PRAGMA table_info(memories)").all() as unknown as Array<{
      name?: string;
    }>;
    const colNames = new Set(columns.map((c) => c.name).filter((n): n is string => typeof n === "string"));

    if (!colNames.has("recall_count")) {
      db.exec("ALTER TABLE memories ADD COLUMN recall_count INTEGER NOT NULL DEFAULT 0;");
    }
    if (!colNames.has("last_recalled_at")) {
      db.exec("ALTER TABLE memories ADD COLUMN last_recalled_at INTEGER NOT NULL DEFAULT 0;");
    }

    db.exec("PRAGMA user_version = 3;");
  });
}

function migrateV3ToV4(db: DatabaseSync): void {
  withTransaction(db, () => {
    // Re-check user_version inside BEGIN IMMEDIATE for cross-process idempotency.
    const uvRow = db.prepare("PRAGMA user_version").get() as
      | { user_version?: number }
      | undefined;
    if (Number(uvRow?.user_version ?? 0) >= 4) {
      return;
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS doctor_cooldowns (
        fingerprint TEXT PRIMARY KEY,
        category TEXT NOT NULL CHECK (category IN ('near_duplicate', 'skill_promotion', 'dead_path', 'cold_stale_fact')),
        source TEXT NOT NULL CHECK (source IN ('consolidator', 'manual')),
        reason TEXT,
        reviewed_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_doctor_cooldowns_expires_at
        ON doctor_cooldowns (expires_at);
    `);

    db.exec("PRAGMA user_version = 4;");
  });
}

function migrateV4ToV5(db: DatabaseSync): void {
  withTransaction(db, () => {
    // Re-check user_version inside BEGIN IMMEDIATE for cross-process idempotency.
    const uvRow = db.prepare("PRAGMA user_version").get() as
      | { user_version?: number }
      | undefined;
    if (Number(uvRow?.user_version ?? 0) >= 5) {
      return;
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS d2d_calibration_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        model TEXT NOT NULL,
        dim INTEGER NOT NULL CHECK (dim >= 0),
        task TEXT NOT NULL CHECK (task IN ('conflict_guard', 'near_duplicate', 'skill_promote', 'skill_absorb')),
        cosine REAL NOT NULL CHECK (cosine >= -1.0 AND cosine <= 1.0),
        label INTEGER NOT NULL CHECK (label IN (0, 1)),
        weight REAL NOT NULL DEFAULT 1.0 CHECK (weight > 0.0 AND weight <= 10.0),
        source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('write_extractor', 'consolidator', 'manual')),
        pair_key TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_d2d_calibration_events_model_dim_time
        ON d2d_calibration_events (model, dim, created_at DESC, id DESC);

      CREATE INDEX IF NOT EXISTS idx_d2d_calibration_events_model_dim_task
        ON d2d_calibration_events (model, dim, task, created_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS d2d_calibration_state (
        model TEXT NOT NULL,
        dim INTEGER NOT NULL CHECK (dim >= 0),
        thresholds_json TEXT NOT NULL,
        corpus_baseline_json TEXT,
        tasks_json TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('default', 'corpus_baseline', 'online_calibrated', 'disabled')),
        total_events INTEGER NOT NULL DEFAULT 0,
        refit_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (model, dim)
      );
    `);

    const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
    if (fkViolations.length > 0) {
      throw new Error(
        `SQLite v4->v5 migration failed foreign_key_check with ${fkViolations.length} violation(s)`,
      );
    }

    db.exec("PRAGMA user_version = 5;");
  });
}

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:" && !dbPath.startsWith("file:")) {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath, {
    enableForeignKeyConstraints: true,
  });

  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");

  const hasMemoriesTable = Boolean(
    db
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'memories'")
      .get(),
  );
  const currentVersion = Number(
    (db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)
      ?.user_version ?? 0,
  );

  if (!hasMemoriesTable) {
    db.exec(SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  } else {
    if (currentVersion < 2) {
      migrateV1ToV2(db);
    }
    if (currentVersion < 3) {
      migrateV2ToV3(db);
    }
    if (currentVersion < 4) {
      migrateV3ToV4(db);
    }
    if (currentVersion < 5) {
      migrateV4ToV5(db);
    }
    db.exec(SCHEMA_SQL);
  }

  return db;
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore rollback errors if transaction was already closed
    }
    throw err;
  }
}
