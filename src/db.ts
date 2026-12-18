import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('preference', 'experience', 'fact')),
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
`;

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

  db.exec(SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);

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
