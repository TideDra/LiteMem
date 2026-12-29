import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_MAX_MIGRATION_BACKUPS,
  listMigrationBackups,
  openDatabase,
  SCHEMA_VERSION,
  UnsupportedSchemaVersionError,
} from "../src/db.ts";
import { MemoryStore } from "../src/store.ts";

const DB_MODULE_URL = new URL("../src/db.ts", import.meta.url).href;

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runChildScript(
  script: string,
  options?: { env?: Record<string, string>; cwd?: string },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: options?.cwd,
      env: { ...process.env, ...options?.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

function createV4Database(
  dbPath: string,
  options?: { keepWalWriterOpen?: boolean },
): DatabaseSync | null {
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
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
      INSERT INTO memories (
        id, kind, scope, title, applies_when, content, keywords,
        origin, pinned, status, superseded_by, content_hash,
        source_session, created_at, updated_at, last_confirmed_at,
        recall_count, last_recalled_at
      ) VALUES (
        'm_v4_keep', 'preference', 'global', 'Keep WAL safe',
        'upgrading sqlite', 'Always snapshot before schema upgrade.', 'sqlite backup',
        'user', 1, 'active', NULL, 'hash_v4_keep',
        'sess-v4', 1700000001, 1700000002, 1700000003,
        7, 1700000099
      );
      PRAGMA user_version = 4;
    `);
    if (options?.keepWalWriterOpen) {
      db.exec("PRAGMA wal_autocheckpoint = 0;");
      db.exec(`
        INSERT INTO memories (
          id, kind, scope, title, applies_when, content, keywords,
          origin, pinned, status, superseded_by, content_hash,
          source_session, created_at, updated_at, last_confirmed_at,
          recall_count, last_recalled_at
        ) VALUES (
          'm_v4_wal', 'fact', 'global', 'Uncheckpointed WAL row',
          'testing vacuum into', 'Committed in WAL prior to upgrade.', 'wal vacuum',
          'agent', 0, 'active', NULL, 'hash_v4_wal',
          'sess-v4', 1700000010, 1700000011, 1700000012,
          2, 1700000100
        );
      `);
      return db;
    }
    db.close();
    return null;
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    throw err;
  }
}

describe("Database schema downgrade guard and pre-migration VACUUM INTO backups", () => {
  it("rejects databases with schema version newer than SCHEMA_VERSION without modifying them", () => {
    const dir = makeTempDir("litemem-db-downgrade-");
    const dbPath = path.join(dir, "future.db");
    try {
      const future = new DatabaseSync(dbPath);
      try {
        future.exec("PRAGMA journal_mode = DELETE;");
        future.exec("CREATE TABLE future_memories (id TEXT PRIMARY KEY);");
        future.exec("INSERT INTO future_memories (id) VALUES ('future_row_1');");
        future.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 2};`);
      } finally {
        future.close();
      }
      const bytesBefore = fs.readFileSync(dbPath);

      assert.throws(
        () => openDatabase(dbPath),
        (err: unknown) => {
          assert.ok(err instanceof UnsupportedSchemaVersionError);
          assert.equal(err.code, "UNSUPPORTED_SCHEMA_VERSION");
          assert.equal(err.dbVersion, SCHEMA_VERSION + 2);
          assert.equal(err.supportedVersion, SCHEMA_VERSION);
          assert.equal(err.dbPath, dbPath);
          assert.match(err.message, /newer than the maximum version/i);
          assert.match(err.message, /future\.db\.pre-v\*\.bak/);
          return true;
        },
      );

      // Same check through a file: URI also surfaces clean basename hint
      const uriPath = `${pathToFileURL(dbPath).href}?mode=rw`;
      assert.throws(
        () => openDatabase(uriPath),
        (err: unknown) => {
          assert.ok(err instanceof UnsupportedSchemaVersionError);
          assert.match(err.message, /future\.db\.pre-v\*\.bak/);
          return true;
        },
      );

      // MemoryStore must surface the exact same guard error.
      assert.throws(
        () => new MemoryStore({ config: { dbPath } }),
        (err: unknown) => err instanceof UnsupportedSchemaVersionError,
      );

      // Confirm the newer DB file was NOT mutated (no WAL header flip, no backup created).
      const bytesAfter = fs.readFileSync(dbPath);
      assert.deepEqual(bytesAfter, bytesBefore);
      assert.equal(fs.existsSync(`${dbPath}-wal`), false);
      assert.deepEqual(listMigrationBackups(dbPath), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects negative PRAGMA user_version values", () => {
    const dir = makeTempDir("litemem-db-neg-version-");
    const dbPath = path.join(dir, "neg.db");
    try {
      const db = new DatabaseSync(dbPath);
      try {
        db.exec("PRAGMA user_version = -3;");
      } finally {
        db.close();
      }
      assert.throws(
        () => openDatabase(dbPath),
        (err: unknown) => {
          assert.ok(err instanceof UnsupportedSchemaVersionError);
          assert.equal(err.dbVersion, -3);
          assert.match(err.message, /invalid schema version/i);
          return true;
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates a standalone VACUUM INTO backup capturing live uncheckpointed WAL frames and handles quotes/spaces in path", () => {
    const dir = makeTempDir("litemem-db-backup-");
    const dbPath = path.join(dir, "user's lite mem.db");
    const isolatedDir = makeTempDir("litemem-db-backup-verify-");
    let walWriter: DatabaseSync | null = null;
    try {
      // Keep writer open with wal_autocheckpoint=0 so -wal actually holds live uncheckpointed frames!
      walWriter = createV4Database(dbPath, { keepWalWriterOpen: true });
      const walPath = `${dbPath}-wal`;
      assert.equal(fs.existsSync(walPath), true, "expected active -wal file before upgrade");
      assert.ok(fs.statSync(walPath).size > 0, "expected non-empty uncheckpointed WAL frames");

      const migrated = openDatabase(dbPath);
      try {
        const uv = migrated.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(uv.user_version, SCHEMA_VERSION);
      } finally {
        migrated.close();
      }

      walWriter?.close();
      walWriter = null;

      const backups = listMigrationBackups(dbPath);
      assert.equal(backups.length, 1);
      const backupPath = backups[0]!;
      assert.match(
        path.basename(backupPath),
        /^user's lite mem\.db\.pre-v4-\d{8}T\d{9}Z-[0-9a-f]{8}\.bak$/,
      );

      if (process.platform !== "win32") {
        const mode = fs.statSync(backupPath).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      // No leftover .bak.tmp staging files
      assert.equal(
        fs.readdirSync(dir).some((name) => name.endsWith(".bak.tmp")),
        false,
      );

      // Copy ONLY the single .bak file to a fresh directory to prove it is standalone (no -wal/-shm needed).
      const standaloneCopy = path.join(isolatedDir, "restored.db");
      fs.copyFileSync(backupPath, standaloneCopy);

      const bakDb = new DatabaseSync(standaloneCopy, { readOnly: true });
      try {
        const uv = bakDb.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(uv.user_version, 4);

        const rows = bakDb
          .prepare("SELECT id, title, recall_count FROM memories ORDER BY id ASC")
          .all() as Array<{ id: string; title: string; recall_count: number }>;
        assert.deepEqual(
          rows.map((r) => ({ id: r.id, title: r.title, recall_count: Number(r.recall_count) })),
          [
            { id: "m_v4_keep", title: "Keep WAL safe", recall_count: 7 },
            { id: "m_v4_wal", title: "Uncheckpointed WAL row", recall_count: 2 },
          ],
        );

        const v5Table = bakDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd2d_calibration_events'")
          .get();
        assert.equal(v5Table, undefined);
      } finally {
        bakDb.close();
      }

      // Reopening an already-migrated DB must NOT create any additional backups.
      const reopened = openDatabase(dbPath);
      reopened.close();
      assert.deepEqual(listMigrationBackups(dbPath), backups);
    } finally {
      if (walWriter) {
        try {
          walWriter.close();
        } catch {
          // ignore
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(isolatedDir, { recursive: true, force: true });
    }
  });

  it("backs up disk-backed file: URIs (e.g. file:/tmp/...?mode=rw) while skipping memory URIs", () => {
    const dir = makeTempDir("litemem-db-uri-");
    const dbPath = path.join(dir, "uri test.db");
    try {
      createV4Database(dbPath);
      // Standard single-slash SQLite file: URI with query params
      const sqliteUri = `file:${dbPath}?mode=rw`;
      const migrated = openDatabase(sqliteUri);
      try {
        const uv = migrated.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(uv.user_version, SCHEMA_VERSION);
      } finally {
        migrated.close();
      }

      const viaUri = listMigrationBackups(sqliteUri);
      const viaPath = listMigrationBackups(dbPath);
      assert.equal(viaUri.length, 1);
      assert.deepEqual(viaUri, viaPath);

      const bak = new DatabaseSync(viaUri[0]!, { readOnly: true });
      try {
        const uv = bak.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(uv.user_version, 4);
      } finally {
        bak.close();
      }

      // Memory URIs must not create backups or fail
      for (const memUri of [":memory:", "file::memory:", "file:litemem_mem_test?mode=memory"]) {
        const memDb = openDatabase(memUri);
        memDb.close();
        assert.deepEqual(listMigrationBackups(memUri), []);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves trailing whitespace in distinct POSIX filenames and isolates their backups", (t) => {
    if (process.platform === "win32") {
      t.skip("Windows forbids trailing spaces in filenames");
      return;
    }
    const dir = makeTempDir("litemem-db-trailing-space-");
    const plainPath = path.join(dir, "x");
    const spacedPath = path.join(dir, "x ");
    try {
      createV4Database(plainPath);
      createV4Database(spacedPath);

      // Give each DB a distinct marker row so we prove backups did not collide.
      const sDb = new DatabaseSync(spacedPath);
      try {
        sDb.exec("UPDATE memories SET title = 'Spaced DB marker' WHERE id = 'm_v4_keep';");
      } finally {
        sDb.close();
      }

      const m1 = openDatabase(plainPath, { maxMigrationBackups: 1 });
      m1.close();
      const m2 = openDatabase(spacedPath, { maxMigrationBackups: 1 });
      m2.close();

      const plainBackups = listMigrationBackups(plainPath);
      const spacedBackups = listMigrationBackups(spacedPath);
      assert.equal(plainBackups.length, 1);
      assert.equal(spacedBackups.length, 1);
      assert.notEqual(plainBackups[0], spacedBackups[0]);
      assert.match(path.basename(plainBackups[0]!), /^x\.pre-v4-/);
      assert.match(path.basename(spacedBackups[0]!), /^x \.pre-v4-/);

      const b1 = new DatabaseSync(plainBackups[0]!, { readOnly: true });
      const b2 = new DatabaseSync(spacedBackups[0]!, { readOnly: true });
      try {
        const t1 = (b1.prepare("SELECT title FROM memories WHERE id = 'm_v4_keep'").get() as { title: string }).title;
        const t2 = (b2.prepare("SELECT title FROM memories WHERE id = 'm_v4_keep'").get() as { title: string }).title;
        assert.equal(t1, "Keep WAL safe");
        assert.equal(t2, "Spaced DB marker");
      } finally {
        b1.close();
        b2.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves relative SQLite file: URIs against cwd (not filesystem root) for mkdir, backup, and listing", async () => {
    const dir = makeTempDir("litemem-db-rel-uri-");
    const subDir = path.join(dir, "nested");
    fs.mkdirSync(subDir, { recursive: true });
    const existingRelPath = path.join(subDir, "rel.db");
    try {
      createV4Database(existingRelPath);

      const childScript = `
        import assert from "node:assert/strict";
        import path from "node:path";
        import { openDatabase, listMigrationBackups, SCHEMA_VERSION } from ${JSON.stringify(DB_MODULE_URL)};

        // 1. Migrate existing relative URI
        const relUri = "file:nested/rel.db?mode=rw";
        const db1 = openDatabase(relUri);
        assert.equal(db1.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
        db1.close();

        const viaUri = listMigrationBackups(relUri);
        const viaRel = listMigrationBackups("nested/rel.db");
        const viaAbs = listMigrationBackups(path.resolve("nested/rel.db"));
        assert.equal(viaUri.length, 1);
        assert.deepEqual(viaUri, viaRel);
        assert.deepEqual(viaUri, viaAbs);

        // 2. Create brand-new DB under a non-existent relative nested URI (must mkdir under cwd, not /)
        const freshUri = "file:fresh_nested/new.db?mode=rwc";
        const db2 = openDatabase(freshUri);
        assert.equal(db2.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
        db2.close();
        console.log("OK");
      `;

      const res = await runChildScript(childScript, { cwd: dir });
      assert.equal(res.code, 0, `child failed: stderr=${res.stderr} stdout=${res.stdout}`);
      assert.equal(res.stdout.trim(), "OK");
      assert.equal(fs.existsSync(path.join(dir, "fresh_nested", "new.db")), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("unifies backup placement and retention across symlink aliases", (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX symlink test");
      return;
    }
    const dir = makeTempDir("litemem-db-symlink-");
    const realPath = path.join(dir, "real.db");
    const aliasPath = path.join(dir, "alias.db");
    try {
      createV4Database(realPath);
      fs.symlinkSync(realPath, aliasPath);

      // Seed 2 older backups for real.db
      const older = [
        "real.db.pre-v1-20250101T000000000Z-1111aaaa.bak",
        "real.db.pre-v3-20260101T000000000Z-2222bbbb.bak",
      ];
      for (const name of older) {
        fs.writeFileSync(path.join(dir, name), "placeholder");
      }

      // Open via symlink alias with maxMigrationBackups=2 -> should write next to real.db and prune oldest
      const migrated = openDatabase(aliasPath, { maxMigrationBackups: 2 });
      migrated.close();

      const viaAlias = listMigrationBackups(aliasPath);
      const viaReal = listMigrationBackups(realPath);
      assert.deepEqual(viaAlias, viaReal);
      assert.equal(viaReal.length, 2);
      assert.match(path.basename(viaReal[0]!), /^real\.db\.pre-v4-\d{8}T\d{9}Z-[0-9a-f]{8}\.bak$/);
      assert.equal(path.basename(viaReal[1]!), older[1]);
      assert.equal(fs.existsSync(path.join(dir, older[0]!)), false);
      assert.equal(
        fs.readdirSync(dir).some((name) => name.startsWith("alias.db.pre-")),
        false,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips backup for brand-new DBs, :memory: DBs, and when backupBeforeMigrate=false", () => {
    const dir = makeTempDir("litemem-db-nobak-");
    const freshPath = path.join(dir, "fresh.db");
    const optOutPath = path.join(dir, "optout.db");
    try {
      const memDb = openDatabase(":memory:");
      memDb.close();
      assert.deepEqual(listMigrationBackups(":memory:"), []);

      const fresh = openDatabase(freshPath);
      fresh.close();
      assert.deepEqual(listMigrationBackups(freshPath), []);

      createV4Database(optOutPath);
      const migrated = openDatabase(optOutPath, { backupBeforeMigrate: false });
      try {
        const uv = migrated.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(uv.user_version, SCHEMA_VERSION);
      } finally {
        migrated.close();
      }
      assert.deepEqual(listMigrationBackups(optOutPath), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prunes oldest pre-migration backups by timestamp across schema versions without touching unrelated files", () => {
    const dir = makeTempDir("litemem-db-prune-");
    const dbPath = path.join(dir, "litemem.db");
    try {
      assert.equal(DEFAULT_MAX_MIGRATION_BACKUPS, 5);
      createV4Database(dbPath);

      const seededBackups = [
        "litemem.db.pre-v4-20250101T000000000Z-aaaa1111.bak", // oldest (even though v4 > v1!)
        "litemem.db.pre-v1-20250601T000000000Z-bbbb2222.bak", // second oldest
        "litemem.db.pre-v2-20260101T000000000Z-cccc3333.bak", // kept when max=3
        "litemem.db.pre-v3-20260601T000000000Z-dddd4444.bak", // kept when max=3
      ];
      const unrelatedFiles = [
        "litemem.db.bak",
        "litemem.db.pre-v4-custom.bak",
        "other.db.pre-v4-20250101T000000000Z-eeee5555.bak",
      ];
      for (const name of [...seededBackups, ...unrelatedFiles]) {
        fs.writeFileSync(path.join(dir, name), "placeholder");
      }

      const migrated = openDatabase(dbPath, { maxMigrationBackups: 3 });
      migrated.close();

      const remaining = listMigrationBackups(dbPath).map((p) => path.basename(p));
      assert.equal(remaining.length, 3);
      assert.match(remaining[0]!, /^litemem\.db\.pre-v4-\d{8}T\d{9}Z-[0-9a-f]{8}\.bak$/);
      assert.equal(remaining[1], "litemem.db.pre-v3-20260601T000000000Z-dddd4444.bak");
      assert.equal(remaining[2], "litemem.db.pre-v2-20260101T000000000Z-cccc3333.bak");

      assert.equal(fs.existsSync(path.join(dir, seededBackups[0]!)), false);
      assert.equal(fs.existsSync(path.join(dir, seededBackups[1]!)), false);

      for (const name of unrelatedFiles) {
        assert.equal(fs.existsSync(path.join(dir, name)), true, `expected ${name} to remain`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("aborts migration inside VACUUM INTO if backup cannot be created, leaving v4 DB untouched and no stray files", (t) => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      t.skip("POSIX non-root directory permission check not applicable");
      return;
    }

    const dir = makeTempDir("litemem-db-bakfail-");
    const dbPath = path.join(dir, "locked.db");
    let holder: DatabaseSync | null = null;
    try {
      // Keep WAL connection open so -wal/-shm already exist and PRAGMA journal_mode=WAL succeeds,
      // forcing the failure to happen specifically inside VACUUM INTO.
      holder = createV4Database(dbPath, { keepWalWriterOpen: true });

      fs.chmodSync(dir, 0o500);
      try {
        assert.throws(() => openDatabase(dbPath), /Failed to create pre-migration backup/);
      } finally {
        fs.chmodSync(dir, 0o700);
      }

      holder?.close();
      holder = null;

      // Verify schema remained untouched at v4 and neither .bak nor .bak.tmp was left behind.
      const check = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const uv = check.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(uv.user_version, 4);
      } finally {
        check.close();
      }
      assert.deepEqual(listMigrationBackups(dbPath), []);
      assert.equal(
        fs.readdirSync(dir).some((name) => name.endsWith(".bak") || name.endsWith(".bak.tmp")),
        false,
      );
    } finally {
      if (holder) {
        try {
          holder.close();
        } catch {
          // ignore
        }
      }
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent backup publish + prune with maxMigrationBackups=1 so backups never mutually delete", async () => {
    const dir = makeTempDir("litemem-db-race-prune-");
    const dbPath = path.join(dir, "race.db");
    try {
      createV4Database(dbPath);

      const childScript = `
        import { openDatabase } from ${JSON.stringify(DB_MODULE_URL)};
        const db = openDatabase(process.env.TARGET_DB, { maxMigrationBackups: 1 });
        const uv = db.prepare("PRAGMA user_version").get().user_version;
        db.close();
        console.log(String(uv));
      `;

      const results = await Promise.all(
        Array.from({ length: 4 }, () => runChildScript(childScript, { env: { TARGET_DB: dbPath } })),
      );
      for (const res of results) {
        assert.equal(res.code, 0, `child failed: ${res.stderr}`);
        assert.equal(res.stdout.trim(), String(SCHEMA_VERSION));
      }

      const backups = listMigrationBackups(dbPath);
      assert.equal(backups.length, 1, `expected exactly 1 surviving backup, got ${backups.length}`);
      assert.equal(
        fs.readdirSync(dir).some((name) => name.endsWith(".bak.tmp")),
        false,
        "expected zero leftover staging files",
      );

      const bak = new DatabaseSync(backups[0]!, { readOnly: true });
      try {
        const uv = bak.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(uv.user_version, 4);
      } finally {
        bak.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not clobber a concurrent newer-version schema committed during fresh DB initialization", async () => {
    const dir = makeTempDir("litemem-db-race-init-");
    const dbPath = path.join(dir, "empty-race.db");
    const blocker = new DatabaseSync(dbPath);
    try {
      // Create an empty WAL-mode DB (user_version = 0, no tables) and hold an exclusive write lock.
      blocker.exec("PRAGMA journal_mode = WAL;");
      blocker.exec("BEGIN IMMEDIATE;");

      const childScript = `
        import { openDatabase, UnsupportedSchemaVersionError } from ${JSON.stringify(DB_MODULE_URL)};
        try {
          const db = openDatabase(process.env.TARGET_DB);
          db.close();
          console.log("OPENED_UNEXPECTEDLY");
          process.exit(2);
        } catch (err) {
          if (err instanceof UnsupportedSchemaVersionError && err.dbVersion === ${SCHEMA_VERSION + 2}) {
            console.log("REJECTED_FUTURE_SCHEMA");
            process.exit(0);
          }
          console.error(err);
          process.exit(3);
        }
      `;

      // Launch child while blocker holds BEGIN IMMEDIATE: child passes initial readUserVersion (0)
      // and hasMemoriesTable (false), then waits inside BEGIN IMMEDIATE in openDatabase().
      const childPromise = runChildScript(childScript, { env: { TARGET_DB: dbPath } });

      // Give child time to enter openDatabase() and wait on BEGIN IMMEDIATE.
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Commit a newer schema version (v7) + future table on blocker.
      blocker.exec("CREATE TABLE future_data (id TEXT PRIMARY KEY);");
      blocker.exec("INSERT INTO future_data (id) VALUES ('keep_me');");
      blocker.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 2};`);
      blocker.exec("COMMIT;");
      blocker.close();

      const res = await childPromise;
      assert.equal(res.code, 0, `expected child to reject v7 cleanly, stderr=${res.stderr}, stdout=${res.stdout}`);
      assert.equal(res.stdout.trim(), "REJECTED_FUTURE_SCHEMA");

      // Verify the database stayed at v7 with future_data intact and NO memories table created!
      const verify = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const uv = verify.prepare("PRAGMA user_version").get() as { user_version: number };
        assert.equal(uv.user_version, SCHEMA_VERSION + 2);
        const futureRow = verify.prepare("SELECT id FROM future_data").get() as { id: string } | undefined;
        assert.equal(futureRow?.id, "keep_me");
        const memTable = verify
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'")
          .get();
        assert.equal(memTable, undefined);
      } finally {
        verify.close();
      }
    } finally {
      try {
        blocker.close();
      } catch {
        // already closed
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
