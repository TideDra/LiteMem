import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 5;
export const DEFAULT_MAX_MIGRATION_BACKUPS = 5;

export interface OpenDatabaseOptions {
  /** Create a standalone SQLite `VACUUM INTO` snapshot before migrating an older disk DB. Defaults to `true`. */
  backupBeforeMigrate?: boolean;
  /** Maximum number of pre-migration `.bak` snapshots to keep alongside the DB file. Defaults to `5`. */
  maxMigrationBackups?: number;
}

function canonicalizeDiskPath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    try {
      const realDir = fs.realpathSync(path.dirname(resolved));
      return path.join(realDir, path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

function parseSqliteFileUri(dbPath: string): { path: string | null; isReadOnly: boolean } {
  const rest = dbPath.slice(5); // strip "file:"
  const hashIdx = rest.indexOf("#");
  const withoutHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  const queryIdx = withoutHash.indexOf("?");
  const rawPathPart = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  const queryString = queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : "";
  const params = new URLSearchParams(queryString);
  const mode = params.get("mode")?.toLowerCase();
  const isReadOnly = mode === "ro";

  if (
    mode === "memory" ||
    rawPathPart === "" ||
    rawPathPart === ":memory:" ||
    rawPathPart === "/:memory:"
  ) {
    return { path: null, isReadOnly };
  }

  let encodedPath: string;
  if (rawPathPart.startsWith("//")) {
    const slashIdx = rawPathPart.indexOf("/", 2);
    if (slashIdx < 0) {
      return { path: null, isReadOnly };
    }
    const authority = rawPathPart.slice(2, slashIdx);
    if (authority !== "" && authority.toLowerCase() !== "localhost") {
      return { path: null, isReadOnly };
    }
    encodedPath = rawPathPart.slice(slashIdx);
  } else {
    encodedPath = rawPathPart;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(encodedPath);
  } catch {
    return { path: null, isReadOnly };
  }

  if (process.platform === "win32" && /^\/[A-Za-z]:\//.test(decodedPath)) {
    decodedPath = decodedPath.slice(1);
  }
  return { path: canonicalizeDiskPath(decodedPath), isReadOnly };
}

function isReadOnlySqliteUri(dbPath: string): boolean {
  if (!dbPath.startsWith("file:")) {
    return false;
  }
  return parseSqliteFileUri(dbPath).isReadOnly;
}

function resolveDiskDatabasePath(dbPath: string): string | null {
  if (!dbPath || dbPath === ":memory:") {
    return null;
  }
  if (dbPath.startsWith("file:")) {
    return parseSqliteFileUri(dbPath).path;
  }
  return canonicalizeDiskPath(dbPath);
}

function resolveMainDatabaseFile(db: DatabaseSync): string | null {
  const rows = db.prepare("PRAGMA database_list").all() as unknown as Array<{
    name?: string;
    file?: string;
  }>;
  const main = rows.find((row) => row.name === "main");
  const file = typeof main?.file === "string" ? main.file : "";
  if (file.length === 0) {
    return null;
  }
  return canonicalizeDiskPath(file);
}

export class UnsupportedSchemaVersionError extends Error {
  readonly code = "UNSUPPORTED_SCHEMA_VERSION";
  readonly dbVersion: number;
  readonly supportedVersion: number;
  readonly dbPath: string;

  constructor(dbPath: string, dbVersion: number, supportedVersion: number = SCHEMA_VERSION) {
    const resolvedDisk = resolveDiskDatabasePath(dbPath);
    const backupHint = resolvedDisk
      ? `, or restore a pre-migration backup (${path.basename(resolvedDisk)}.pre-v*.bak) before downgrading`
      : "";
    const message =
      dbVersion < 0
        ? `Database "${dbPath}" has invalid schema version v${dbVersion} (expected 0..${supportedVersion}).`
        : `Database "${dbPath}" has schema version v${dbVersion}, which is newer than the maximum version v${supportedVersion} supported by this LiteMem build. Upgrade LiteMem to a newer version${backupHint}.`;
    super(message);
    this.name = "UnsupportedSchemaVersionError";
    this.dbPath = dbPath;
    this.dbVersion = dbVersion;
    this.supportedVersion = supportedVersion;
  }
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

function hasMemoriesTable(db: DatabaseSync): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'memories'")
      .get(),
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatBackupTimestamp(now: Date): string {
  const yyyy = String(now.getUTCFullYear()).padStart(4, "0");
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const hh = String(now.getUTCHours()).padStart(2, "0");
  const min = String(now.getUTCMinutes()).padStart(2, "0");
  const ss = String(now.getUTCSeconds()).padStart(2, "0");
  const ms = String(now.getUTCMilliseconds()).padStart(3, "0");
  return `${yyyy}${mm}${dd}T${hh}${min}${ss}${ms}Z`;
}

function buildMigrationBackupRegex(baseName: string): RegExp {
  return new RegExp(
    `^${escapeRegExp(baseName)}\\.pre-v(\\d+)-(\\d{8}T\\d{9}Z)-([0-9a-f]{8})\\.bak$`,
  );
}

function removeFileBestEffort(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore missing or locked cleanup files
  }
}

function normalizeMaxBackups(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_MIGRATION_BACKUPS;
  if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.floor(value);
}

/**
 * List pre-migration `.bak` snapshots for a disk-backed database (including `file:` URIs
 * and symlink aliases), ordered newest-first.
 */
export function listMigrationBackups(dbPath: string): string[] {
  const resolved = resolveDiskDatabasePath(dbPath);
  if (!resolved) {
    return [];
  }
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  if (!fs.existsSync(dir)) {
    return [];
  }
  const pattern = buildMigrationBackupRegex(base);
  const matched: Array<{ name: string; fullPath: string; timestamp: string }> = [];
  for (const name of fs.readdirSync(dir)) {
    const match = pattern.exec(name);
    if (!match) continue;
    matched.push({
      name,
      fullPath: path.join(dir, name),
      timestamp: match[2]!,
    });
  }
  matched.sort((a, b) => {
    const tsCmp = b.timestamp.localeCompare(a.timestamp);
    return tsCmp !== 0 ? tsCmp : b.name.localeCompare(a.name);
  });
  return matched.map((entry) => entry.fullPath);
}

function pruneMigrationBackups(
  canonicalDbPath: string,
  maxBackups: number,
  protectedPath?: string,
): void {
  if (!Number.isFinite(maxBackups)) {
    return;
  }
  const keep = Math.max(1, Math.floor(maxBackups));
  const backups = listMigrationBackups(canonicalDbPath);
  if (backups.length <= keep) {
    return;
  }
  const resolvedProtected = protectedPath ? canonicalizeDiskPath(protectedPath) : undefined;
  const hasProtected = Boolean(resolvedProtected && backups.includes(resolvedProtected));
  const others = hasProtected
    ? backups.filter((candidate) => candidate !== resolvedProtected)
    : backups;
  const keepOthers = hasProtected ? keep - 1 : keep;
  for (const obsolete of others.slice(keepOthers)) {
    removeFileBestEffort(obsolete);
  }
}

function createPreMigrationBackup(
  db: DatabaseSync,
  canonicalDbPath: string,
  maxBackups: number,
): string | null {
  const liveVersion = readUserVersion(db);
  if (liveVersion > SCHEMA_VERSION || liveVersion < 0) {
    throw new UnsupportedSchemaVersionError(canonicalDbPath, liveVersion, SCHEMA_VERSION);
  }
  if (liveVersion >= SCHEMA_VERSION) {
    return null;
  }

  const dir = path.dirname(canonicalDbPath);
  const base = path.basename(canonicalDbPath);
  const timestamp = formatBackupTimestamp(new Date());
  const suffix = crypto.randomBytes(4).toString("hex");
  // Stage outside the *.pre-v*.bak naming pattern so concurrent pruners never see
  // an in-flight snapshot before publish + prune are serialized under BEGIN IMMEDIATE.
  const stagePath = path.join(dir, `${base}.pre-v${liveVersion}-${timestamp}-${suffix}.bak.tmp`);

  try {
    try {
      db.prepare("VACUUM INTO ?").run(stagePath);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to create pre-migration backup "${stagePath}" before migrating schema v${liveVersion} -> v${SCHEMA_VERSION}: ${reason}`,
        { cause: err },
      );
    }

    try {
      fs.chmodSync(stagePath, 0o600);
    } catch {
      // Ignore on platforms/filesystems without POSIX permissions
    }

    // Verify the snapshot's actual user_version before publishing.
    let backupVersion: number;
    let verifyDb: DatabaseSync | null = null;
    try {
      verifyDb = new DatabaseSync(stagePath, { readOnly: true });
      backupVersion = readUserVersion(verifyDb);
    } finally {
      if (verifyDb) {
        try {
          verifyDb.close();
        } catch {
          // ignore close errors
        }
      }
    }

    if (backupVersion > SCHEMA_VERSION || backupVersion < 0) {
      throw new UnsupportedSchemaVersionError(canonicalDbPath, backupVersion, SCHEMA_VERSION);
    }
    if (backupVersion >= SCHEMA_VERSION) {
      // Another process completed migration right before VACUUM INTO acquired its read lock.
      removeFileBestEffort(stagePath);
      return null;
    }

    const finalBackupPath = path.join(
      dir,
      `${base}.pre-v${backupVersion}-${timestamp}-${suffix}.bak`,
    );

    // Serialize publish (atomic rename) and retention pruning under SQLite's exclusive
    // BEGIN IMMEDIATE lock so concurrent openers can never mutually delete each other's backups.
    return withTransaction(db, () => {
      const committedVersion = readUserVersion(db);
      if (committedVersion > SCHEMA_VERSION || committedVersion < 0) {
        throw new UnsupportedSchemaVersionError(
          canonicalDbPath,
          committedVersion,
          SCHEMA_VERSION,
        );
      }
      if (committedVersion >= SCHEMA_VERSION) {
        removeFileBestEffort(stagePath);
        return null;
      }
      fs.renameSync(stagePath, finalBackupPath);
      pruneMigrationBackups(canonicalDbPath, maxBackups, finalBackupPath);
      return finalBackupPath;
    });
  } catch (err) {
    removeFileBestEffort(stagePath);
    removeFileBestEffort(`${stagePath}-wal`);
    removeFileBestEffort(`${stagePath}-shm`);
    throw err;
  }
}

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

export function openDatabase(dbPath: string, options?: OpenDatabaseOptions): DatabaseSync {
  const preOpenDiskPath = resolveDiskDatabasePath(dbPath);
  if (preOpenDiskPath !== null && !isReadOnlySqliteUri(dbPath)) {
    fs.mkdirSync(path.dirname(preOpenDiskPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath, {
    enableForeignKeyConstraints: true,
  });

  try {
    db.exec("PRAGMA busy_timeout = 5000;");

    const currentVersion = readUserVersion(db);
    if (currentVersion > SCHEMA_VERSION || currentVersion < 0) {
      throw new UnsupportedSchemaVersionError(dbPath, currentVersion, SCHEMA_VERSION);
    }

    const mainDiskPath = resolveMainDatabaseFile(db);
    if (mainDiskPath !== null) {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA foreign_keys = ON;");

    let initializedFresh = false;
    if (!hasMemoriesTable(db)) {
      initializedFresh = withTransaction(db, () => {
        const liveVersion = readUserVersion(db);
        if (liveVersion > SCHEMA_VERSION || liveVersion < 0) {
          throw new UnsupportedSchemaVersionError(dbPath, liveVersion, SCHEMA_VERSION);
        }
        if (hasMemoriesTable(db)) {
          return false;
        }
        db.exec(SCHEMA_SQL);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
        return true;
      });
    }

    if (!initializedFresh) {
      const preMigrateVersion = readUserVersion(db);
      if (preMigrateVersion > SCHEMA_VERSION || preMigrateVersion < 0) {
        throw new UnsupportedSchemaVersionError(dbPath, preMigrateVersion, SCHEMA_VERSION);
      }

      if (
        preMigrateVersion < SCHEMA_VERSION &&
        mainDiskPath !== null &&
        options?.backupBeforeMigrate !== false
      ) {
        const maxBackups = normalizeMaxBackups(options?.maxMigrationBackups);
        createPreMigrationBackup(db, mainDiskPath, maxBackups);
      }

      if (preMigrateVersion < 2) {
        migrateV1ToV2(db);
      }
      if (preMigrateVersion < 3) {
        migrateV2ToV3(db);
      }
      if (preMigrateVersion < 4) {
        migrateV3ToV4(db);
      }
      if (preMigrateVersion < 5) {
        migrateV4ToV5(db);
      }

      withTransaction(db, () => {
        const finalVersion = readUserVersion(db);
        if (finalVersion > SCHEMA_VERSION || finalVersion < 0) {
          throw new UnsupportedSchemaVersionError(dbPath, finalVersion, SCHEMA_VERSION);
        }
        db.exec(SCHEMA_SQL);
      });
    }

    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close errors during startup failure cleanup
    }
    throw err;
  }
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
