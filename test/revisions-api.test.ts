import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LiteMemClient } from "../adapters/dsh/client.ts";
import { startHttpServer } from "../src/server.ts";
import { MemoryStore } from "../src/store.ts";

describe("GET /v1/revisions & MemoryStore.listRevisionsBySession", () => {
  it("lists exact point-in-time session revisions (never leaking later edits into earlier revisions) with newest-limit windowing", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const client = new LiteMemClient({ baseUrl: srv.url });

    try {
      // Session A: create m1 (v1), create m2, update m1 -> v2 replacing m2 (supersede)
      const c1 = await store.create({
        kind: "preference",
        scope: "global",
        title: "Prefer concise diffs v1",
        content: "old body v1: keep PR diffs focused.",
        source_session: "sess-A",
        reason: "user stated rule",
      });
      assert.equal(c1.status, "created");
      assert.equal(typeof c1.revision_id, "number");
      const m1 = c1.memory!;

      const c2 = await store.create({
        kind: "fact",
        scope: "repo:/work/demo",
        title: "Old staging port",
        content: "Staging listens on 8080.",
        source_session: "sess-A",
        reason: "initial staging note",
      });
      assert.equal(c2.status, "created");
      assert.equal(typeof c2.revision_id, "number");
      const m2 = c2.memory!;

      // Unrelated Session B memory must NOT leak into Session A
      const cB = await store.create({
        kind: "experience",
        scope: "global",
        title: "Session B unrelated memory",
        content: "Belongs only to session B.",
        source_session: "sess-B",
      });
      assert.equal(cB.status, "created");

      const upd = await store.update({
        id: m1.id,
        title: "Prefer concise, tested diffs v2",
        content: "new body v2: keep PR diffs minimal and tested.",
        replaces: [m2.id],
        source_session: "sess-A",
        reason: "consolidated duplicate",
      });
      assert.equal(upd.status, "updated");
      assert.equal(typeof upd.revision_id, "number");
      assert.deepEqual(upd.superseded_ids, [m2.id]);
      assert.equal(typeof upd.superseded_revision_ids?.[m2.id], "number");

      // Cross-session edit of m1 in Session B -> v3 must NOT leak into Session A's v1 or v2!
      const updCross = await store.update({
        id: m1.id,
        title: "Session B edit v3",
        content: "cross-session body v3",
        source_session: "sess-B",
        reason: "later edit in another session",
      });
      assert.equal(updCross.status, "updated");

      const c3 = await store.create({
        kind: "fact",
        scope: "repo:/work/demo",
        title: "Deprecated flag",
        content: "--legacy-mode was removed.",
        source_session: "sess-A",
        reason: "recorded before removal",
      });
      const m3 = c3.memory!;
      const del3 = await store.delete({
        id: m3.id,
        source_session: "sess-A",
        reason: "flag no longer exists",
      });
      assert.equal(del3.status, "deleted");
      assert.equal(typeof del3.revision_id, "number");

      // Full list via store directly
      const allA = store.listRevisionsBySession("sess-A");
      assert.equal(allA.length, 6);
      assert.deepEqual(
        allA.map((r) => `${r.action}:${r.memory_id}`),
        [
          `create:${m1.id}`,
          `create:${m2.id}`,
          `update:${m1.id}`,
          `supersede:${m2.id}`,
          `create:${m3.id}`,
          `delete:${m3.id}`,
        ],
      );
      // Verify exact revision_ids match CRUD return values
      assert.equal(allA[0]!.revision_id, c1.revision_id);
      assert.equal(allA[1]!.revision_id, c2.revision_id);
      assert.equal(allA[2]!.revision_id, upd.revision_id);
      assert.equal(allA[3]!.revision_id, upd.superseded_revision_ids?.[m2.id]);
      assert.equal(allA[5]!.revision_id, del3.revision_id);

      // Verify chronological ordering
      for (let i = 1; i < allA.length; i++) {
        assert.ok(
          allA[i]!.created_at > allA[i - 1]!.created_at ||
            (allA[i]!.created_at === allA[i - 1]!.created_at &&
              allA[i]!.revision_id > allA[i - 1]!.revision_id),
        );
      }

      // CRITICAL POINT-IN-TIME ASSERTIONS:
      // Rev 0 (create m1) MUST have exact v1 title & body, never v2 or v3!
      assert.equal(allA[0]!.kind, "preference");
      assert.equal(allA[0]!.scope, "global");
      assert.equal(allA[0]!.title, "Prefer concise diffs v1");
      assert.equal(allA[0]!.content, "old body v1: keep PR diffs focused.");
      assert.equal(allA[0]!.status, "active");
      assert.equal(allA[0]!.reason, "user stated rule");
      assert.equal(allA[0]!.source_session, "sess-A");

      // Rev 1 (create m2) MUST have status 'active' at creation time (not later 'superseded')
      assert.equal(allA[1]!.title, "Old staging port");
      assert.equal(allA[1]!.content, "Staging listens on 8080.");
      assert.equal(allA[1]!.status, "active");

      // Rev 2 (update m1 -> v2) MUST have exact v2 title & body, NOT Session B's later v3!
      assert.equal(allA[2]!.title, "Prefer concise, tested diffs v2");
      assert.equal(allA[2]!.content, "new body v2: keep PR diffs minimal and tested.");
      assert.equal(allA[2]!.status, "active");

      // Rev 3 (supersede m2) MUST have m2's content and status 'superseded'
      assert.equal(allA[3]!.action, "supersede");
      assert.equal(allA[3]!.title, "Old staging port");
      assert.equal(allA[3]!.status, "superseded");

      // Rev 4 (create m3) MUST have status 'active' at creation time (not later 'deleted')
      assert.equal(allA[4]!.title, "Deprecated flag");
      assert.equal(allA[4]!.status, "active");

      // Rev 5 (delete m3) MUST have m3's content and status 'deleted'
      assert.equal(allA[5]!.action, "delete");
      assert.equal(allA[5]!.title, "Deprecated flag");
      assert.equal(allA[5]!.content, "--legacy-mode was removed.");
      assert.equal(allA[5]!.status, "deleted");

      // Newest-limit windowing via HTTP client: limit=2 returns the newest 2 in chronological order
      const viaClient = await client.listSessionRevisions({
        source_session: "sess-A",
        limit: 2,
      });
      assert.equal(viaClient.source_session, "sess-A");
      assert.equal(viaClient.items.length, 2);
      assert.deepEqual(
        viaClient.items.map((r) => `${r.action}:${r.memory_id}`),
        [`create:${m3.id}`, `delete:${m3.id}`],
      );

      // Session B sees its own create + v3 update (with exact v3 body)
      const viaB = await client.listSessionRevisions({ source_session: "sess-B" });
      assert.equal(viaB.items.length, 2);
      assert.equal(viaB.items[0]!.memory_id, cB.memory!.id);
      assert.equal(viaB.items[1]!.memory_id, m1.id);
      assert.equal(viaB.items[1]!.content, "cross-session body v3");

      // Validation & method checks
      const missingRes = await fetch(`${srv.url}/v1/revisions`);
      assert.equal(missingRes.status, 400);

      const badLimitRes = await fetch(`${srv.url}/v1/revisions?source_session=sess-A&limit=0`);
      assert.equal(badLimitRes.status, 400);

      const postRes = await fetch(`${srv.url}/v1/revisions?source_session=sess-A`, {
        method: "POST",
      });
      assert.equal(postRes.status, 405);
      assert.equal(postRes.headers.get("allow"), "GET");
    } finally {
      await srv.close();
      store.close();
    }
  });
});

describe("GET /v1/memories/:id & LiteMemClient.getMemory", () => {
  it("returns 200 { memory } for active, superseded, and deleted records, 404 for unknown IDs, and 405 for unsupported methods", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const client = new LiteMemClient({ baseUrl: srv.url });

    try {
      const created = await store.create({
        kind: "preference",
        scope: "global",
        title: "Use strict TypeScript",
        applies_when: "writing TS",
        keywords: "ts strict",
        pinned: true,
        content: "Enable strict: true in tsconfig.",
        source_session: "sess-get-1",
      });
      assert.equal(created.status, "created");
      const mem = created.memory!;

      // Active record via LiteMemClient.getMemory
      const fetched = await client.getMemory(mem.id);
      assert.equal(fetched.memory.id, mem.id);
      assert.equal(fetched.memory.title, "Use strict TypeScript");
      assert.equal(fetched.memory.applies_when, "writing TS");
      assert.equal(fetched.memory.keywords, "ts strict");
      assert.equal(fetched.memory.pinned, true);
      assert.equal(fetched.memory.status, "active");
      assert.equal(fetched.memory.updated_at, mem.updated_at);

      // Soft-deleted record still inspectable via GET /v1/memories/:id with status="deleted"
      await store.delete({ id: mem.id, reason: "cleanup" });
      const fetchedDeleted = await client.getMemory(mem.id);
      assert.equal(fetchedDeleted.memory.id, mem.id);
      assert.equal(fetchedDeleted.memory.status, "deleted");
      assert.ok(fetchedDeleted.memory.updated_at > mem.updated_at);

      // Unknown ID -> 404 NOT_FOUND
      const missingRes = await fetch(`${srv.url}/v1/memories/mem_does_not_exist`);
      assert.equal(missingRes.status, 404);
      const missingJson = (await missingRes.json()) as { error: string; message: string };
      assert.equal(missingJson.error, "NOT_FOUND");
      await assert.rejects(
        () => client.getMemory("mem_does_not_exist"),
        (err: any) => err?.code === "NOT_FOUND" && err?.statusCode === 404,
      );

      // Empty ID client validation -> 400
      await assert.rejects(
        () => client.getMemory("   "),
        (err: any) => err?.code === "VALIDATION_ERROR" && err?.statusCode === 400,
      );

      // Unsupported method -> 405 with GET, PATCH, DELETE allow header
      const putRes = await fetch(`${srv.url}/v1/memories/${encodeURIComponent(mem.id)}`, {
        method: "PUT",
      });
      assert.equal(putRes.status, 405);
      assert.equal(putRes.headers.get("allow"), "GET, PATCH, DELETE");
    } finally {
      await srv.close();
      store.close();
    }
  });
});

describe("GET /v1/revisions?memory_id=... & MemoryStore.listRevisionsByMemory", () => {
  it("returns newest-first revisions with parsed prev_snapshot across create -> update -> delete -> restore while preserving source_session", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const client = new LiteMemClient({ baseUrl: srv.url });

    try {
      // 1. create
      const created = await store.create({
        kind: "preference",
        scope: "global",
        title: "Revision lifecycle v1",
        applies_when: "during code reviews",
        keywords: "review, v1",
        content: "Body v1: prefer small commits.",
        pinned: false,
        source_session: "sess-rev-1",
        reason: "initial rule",
      });
      assert.equal(created.status, "created");
      const memId = created.memory!.id;

      // Another memory whose revisions must stay isolated
      const other = await store.create({
        kind: "fact",
        scope: "global",
        title: "Other unrelated memory",
        content: "Unrelated content.",
        source_session: "sess-rev-1",
        reason: "other create",
      });
      const otherId = other.memory!.id;

      // 2. update (and supersede other)
      const updated = await store.update({
        id: memId,
        title: "Revision lifecycle v2",
        content: "Body v2: prefer small, well-tested commits.",
        pinned: true,
        replaces: [otherId],
        source_session: "sess-rev-2",
        reason: "expanded rule",
      });
      assert.equal(updated.status, "updated");

      // 3. delete
      const deleted = await store.delete({
        id: memId,
        source_session: "sess-rev-3",
        reason: "temporarily retired",
      });
      assert.equal(deleted.status, "deleted");

      // 4. restore
      const restored = await store.restore({
        id: memId,
        source_session: "sess-rev-4",
        reason: "re-enabled by user",
      });
      assert.equal(restored.status, "restored");

      // Fetch via HTTP GET /v1/revisions?memory_id=<id>
      const httpRes = await fetch(
        `${srv.url}/v1/revisions?memory_id=${encodeURIComponent(memId)}`,
      );
      assert.equal(httpRes.status, 200);
      const body = (await httpRes.json()) as {
        memory_id: string;
        items: Array<{
          rev_id: number;
          memory_id: string;
          action: string;
          reason: string | null;
          source_session: string | null;
          created_at: number;
          prev_snapshot: Record<string, unknown> | null;
        }>;
      };

      assert.equal(body.memory_id, memId);
      assert.equal(body.items.length, 4);

      // Strictly newest-first order: restore(update) -> delete -> update -> create
      assert.deepEqual(
        body.items.map((r) => r.rev_id),
        [restored.revision_id, deleted.revision_id, updated.revision_id, created.revision_id],
      );
      assert.deepEqual(
        body.items.map((r) => r.action),
        ["update", "delete", "update", "create"],
      );
      assert.deepEqual(
        body.items.map((r) => r.source_session),
        ["sess-rev-4", "sess-rev-3", "sess-rev-2", "sess-rev-1"],
      );

      // Verify parsed prev_snapshot at each lifecycle step
      // [0] restore: prev_snapshot was the deleted v2 state
      assert.equal(body.items[0]!.reason, "restore: re-enabled by user");
      assert.equal(body.items[0]!.prev_snapshot?.status, "deleted");
      assert.equal(body.items[0]!.prev_snapshot?.title, "Revision lifecycle v2");
      assert.equal(body.items[0]!.prev_snapshot?.pinned, true);

      // [1] delete: prev_snapshot was the active v2 state
      assert.equal(body.items[1]!.reason, "temporarily retired");
      assert.equal(body.items[1]!.prev_snapshot?.status, "active");
      assert.equal(body.items[1]!.prev_snapshot?.title, "Revision lifecycle v2");
      assert.equal(
        body.items[1]!.prev_snapshot?.content,
        "Body v2: prefer small, well-tested commits.",
      );

      // [2] update: prev_snapshot was the active v1 state
      assert.equal(body.items[2]!.reason, "expanded rule");
      assert.equal(body.items[2]!.prev_snapshot?.status, "active");
      assert.equal(body.items[2]!.prev_snapshot?.title, "Revision lifecycle v1");
      assert.equal(body.items[2]!.prev_snapshot?.content, "Body v1: prefer small commits.");
      assert.equal(body.items[2]!.prev_snapshot?.pinned, false);

      // [3] create: prev_snapshot is null
      assert.equal(body.items[3]!.reason, "initial rule");
      assert.equal(body.items[3]!.prev_snapshot, null);

      // Verify limit returns newest N in newest-first order
      const limitedRes = await fetch(
        `${srv.url}/v1/revisions?memory_id=${encodeURIComponent(memId)}&limit=2`,
      );
      assert.equal(limitedRes.status, 200);
      const limitedBody = (await limitedRes.json()) as {
        memory_id: string;
        items: Array<{ rev_id: number; action: string }>;
      };
      assert.equal(limitedBody.items.length, 2);
      assert.deepEqual(
        limitedBody.items.map((r) => r.rev_id),
        [restored.revision_id, deleted.revision_id],
      );

      // Verify other memory has its own isolated create + supersede revisions
      const otherRevs = store.listRevisionsByMemory(otherId);
      assert.deepEqual(
        otherRevs.map((r) => r.action),
        ["supersede", "create"],
      );
      assert.equal(otherRevs[0]!.prev_snapshot?.title, "Other unrelated memory");
      assert.equal(otherRevs[1]!.prev_snapshot, null);

      // Unknown memory_id returns 200 with empty items
      const unknownRes = await fetch(`${srv.url}/v1/revisions?memory_id=mem_does_not_exist`);
      assert.equal(unknownRes.status, 200);
      const unknownBody = (await unknownRes.json()) as { memory_id: string; items: unknown[] };
      assert.equal(unknownBody.memory_id, "mem_does_not_exist");
      assert.deepEqual(unknownBody.items, []);

      // Existing source_session endpoint still works identically
      const bySession = await client.listSessionRevisions({ source_session: "sess-rev-1" });
      assert.equal(bySession.source_session, "sess-rev-1");
      assert.equal(bySession.items.length, 2);
      assert.deepEqual(
        bySession.items.map((r) => `${r.action}:${r.memory_id}`),
        [`create:${memId}`, `create:${otherId}`],
      );
      assert.equal(bySession.items[0]!.title, "Revision lifecycle v1");

      // 400 validation: neither supplied, both empty, both supplied, invalid limit
      for (const badQuery of [
        "",
        "?source_session=&memory_id=",
        "?memory_id=%20%20",
        `?source_session=sess-rev-1&memory_id=${encodeURIComponent(memId)}`,
        `?memory_id=${encodeURIComponent(memId)}&limit=0`,
        `?memory_id=${encodeURIComponent(memId)}&limit=abc`,
      ]) {
        const res = await fetch(`${srv.url}/v1/revisions${badQuery}`);
        assert.equal(res.status, 400, `Expected 400 for /v1/revisions${badQuery}`);
      }
    } finally {
      await srv.close();
      store.close();
    }
  });
});

describe("GET /v1/revisions/recent & MemoryStore.listRecentRevisions", () => {
  it("lists newest-first revisions with joined memory metadata, action/source/source_session filters, pagination, and strict validation", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    try {
      // Seed revisions across session, consolidator, manager (exact + prefix), and empty source_session
      // 1. Session create (pinned preference)
      const cSess1 = await store.create({
        kind: "preference",
        scope: "global",
        title: "Pinned rule",
        content: "Always write tests.",
        pinned: true,
        source_session: "sess-user-1",
        reason: "user preference",
      });
      const mSess1 = cSess1.memory!;

      // 2. Session create (fact to be superseded by consolidator)
      const cSess2 = await store.create({
        kind: "fact",
        scope: "repo:/work/app",
        title: "Duplicate fact",
        content: "Port is 3000.",
        pinned: false,
        source_session: "sess-user-2",
        reason: "session note",
      });
      const mSess2 = cSess2.memory!;

      // 3. Consolidator update + supersede
      const uCons = await store.update({
        id: mSess1.id,
        title: "Pinned rule (consolidated)",
        content: "Always write unit and integration tests.",
        replaces: [mSess2.id],
        source_session: "litemem-consolidator-2026-05-01",
        reason: "merged duplicate",
      });

      // 4. Web manager create (exact 'web-manager')
      const cMgr = await store.create({
        kind: "skill",
        scope: "global",
        title: "Manager SOP",
        content: "# SOP\nRun verify.",
        pinned: false,
        source_session: "web-manager",
        reason: "created in web UI",
      });
      const mMgr = cMgr.memory!;

      // 5. Web manager delete (prefixed 'web-manager-ui')
      const dMgr = await store.delete({
        id: mMgr.id,
        source_session: "web-manager-ui",
        reason: "removed in web UI",
      });

      // 6. Revision with empty source_session (default)
      const cAnon = await store.create({
        kind: "experience",
        scope: "global",
        title: "Anonymous experience",
        content: "No session attached.",
        source_session: "",
      });
      const mAnon = cAnon.memory!;

      // 7. Orphan revision (memory_id not present in memories table -> joined metadata should be null)
      const orphanTs = Date.now() + 10_000;
      const orphanInsert = store.db
        .prepare(
          `INSERT INTO memory_revisions (memory_id, action, prev_snapshot, reason, source_session, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("mem_orphan_deleted_hard", "delete", JSON.stringify({ title: "Old orphan" }), "hard purge", "sess-user-1", orphanTs);
      const orphanRevId = Number(orphanInsert.lastInsertRowid);

      // Total revisions = 8:
      // rev 1: create mSess1 (sess-user-1)
      // rev 2: create mSess2 (sess-user-2)
      // rev 3: update mSess1 (litemem-consolidator-2026-05-01)
      // rev 4: supersede mSess2 (litemem-consolidator-2026-05-01)
      // rev 5: create mMgr (web-manager)
      // rev 6: delete mMgr (web-manager-ui)
      // rev 7: create mAnon ("")
      // rev 8: delete mem_orphan_deleted_hard (sess-user-1, newest timestamp)

      const allRes = await fetch(`${srv.url}/v1/revisions/recent`);
      assert.equal(allRes.status, 200);
      const allBody = (await allRes.json()) as {
        items: Array<{
          rev_id: number;
          memory_id: string;
          action: string;
          reason: string | null;
          source_session: string | null;
          created_at: number;
          prev_snapshot: Record<string, unknown> | null;
          memory_title: string | null;
          memory_kind: string | null;
          memory_scope: string | null;
          memory_status: string | null;
          memory_pinned: boolean | null;
        }>;
        total: number;
        limit: number;
        offset: number;
      };
      assert.equal(allBody.total, 8);
      assert.equal(allBody.limit, 50);
      assert.equal(allBody.offset, 0);
      assert.equal(allBody.items.length, 8);

      // Strictly newest-first: created_at DESC, rev_id DESC
      for (let i = 1; i < allBody.items.length; i++) {
        const prev = allBody.items[i - 1]!;
        const curr = allBody.items[i]!;
        assert.ok(
          prev.created_at > curr.created_at ||
            (prev.created_at === curr.created_at && prev.rev_id > curr.rev_id),
        );
      }

      // Check orphan joined metadata (all null) & parsed prev_snapshot
      assert.equal(allBody.items[0]!.rev_id, orphanRevId);
      assert.equal(allBody.items[0]!.memory_id, "mem_orphan_deleted_hard");
      assert.equal(allBody.items[0]!.memory_title, null);
      assert.equal(allBody.items[0]!.memory_kind, null);
      assert.equal(allBody.items[0]!.memory_scope, null);
      assert.equal(allBody.items[0]!.memory_status, null);
      assert.equal(allBody.items[0]!.memory_pinned, null);
      assert.equal(allBody.items[0]!.prev_snapshot?.["title"], "Old orphan");

      // Check joined metadata on live active pinned memory (mSess1)
      const consUpdateItem = allBody.items.find((r) => r.rev_id === uCons.revision_id)!;
      assert.ok(consUpdateItem);
      assert.equal(consUpdateItem.action, "update");
      assert.equal(consUpdateItem.source_session, "litemem-consolidator-2026-05-01");
      assert.equal(consUpdateItem.memory_title, "Pinned rule (consolidated)");
      assert.equal(consUpdateItem.memory_kind, "preference");
      assert.equal(consUpdateItem.memory_scope, "global");
      assert.equal(consUpdateItem.memory_status, "active");
      assert.equal(consUpdateItem.memory_pinned, true);
      assert.equal(consUpdateItem.prev_snapshot?.["title"], "Pinned rule");

      // Check joined metadata on superseded memory (mSess2)
      const consSupItem = allBody.items.find((r) => r.action === "supersede")!;
      assert.ok(consSupItem);
      assert.equal(consSupItem.memory_id, mSess2.id);
      assert.equal(consSupItem.memory_title, "Duplicate fact");
      assert.equal(consSupItem.memory_kind, "fact");
      assert.equal(consSupItem.memory_scope, "repo:/work/app");
      assert.equal(consSupItem.memory_status, "superseded");
      assert.equal(consSupItem.memory_pinned, false);

      // Check joined metadata on deleted memory (mMgr)
      const mgrDelItem = allBody.items.find((r) => r.rev_id === dMgr.revision_id)!;
      assert.ok(mgrDelItem);
      assert.equal(mgrDelItem.memory_title, "Manager SOP");
      assert.equal(mgrDelItem.memory_kind, "skill");
      assert.equal(mgrDelItem.memory_status, "deleted");
      assert.equal(mgrDelItem.memory_pinned, false);

      // Check create revision has null prev_snapshot
      const anonItem = allBody.items.find((r) => r.memory_id === mAnon.id)!;
      assert.equal(anonItem.prev_snapshot, null);

      // Filter: source=consolidator
      const consRes = await fetch(`${srv.url}/v1/revisions/recent?source=consolidator`);
      assert.equal(consRes.status, 200);
      const consBody = (await consRes.json()) as typeof allBody;
      assert.equal(consBody.total, 2);
      assert.deepEqual(
        consBody.items.map((r) => r.action),
        ["supersede", "update"],
      );

      // Filter: source=manager (matches 'web-manager' and 'web-manager-ui')
      const mgrRes = await fetch(`${srv.url}/v1/revisions/recent?source=manager`);
      assert.equal(mgrRes.status, 200);
      const mgrBody = (await mgrRes.json()) as typeof allBody;
      assert.equal(mgrBody.total, 2);
      assert.deepEqual(
        mgrBody.items.map((r) => r.action),
        ["delete", "create"],
      );

      // Filter: source=session (excludes consolidator, manager, and empty/null source_session)
      const sessRes = await fetch(`${srv.url}/v1/revisions/recent?source=session`);
      assert.equal(sessRes.status, 200);
      const sessBody = (await sessRes.json()) as typeof allBody;
      assert.equal(sessBody.total, 3);
      assert.deepEqual(
        sessBody.items.map((r) => r.source_session),
        ["sess-user-1", "sess-user-2", "sess-user-1"],
      );

      // Filter: source=all explicitly
      const explicitAll = store.listRecentRevisions({ source: "all" });
      assert.equal(explicitAll.total, 8);

      // Filter: action=create
      const createsRes = await fetch(`${srv.url}/v1/revisions/recent?action=create`);
      assert.equal(createsRes.status, 200);
      const createsBody = (await createsRes.json()) as typeof allBody;
      assert.equal(createsBody.total, 4);
      assert.ok(createsBody.items.every((r) => r.action === "create"));

      // Filter: action=delete
      const deletesRes = await fetch(`${srv.url}/v1/revisions/recent?action=delete`);
      assert.equal(deletesRes.status, 200);
      const deletesBody = (await deletesRes.json()) as typeof allBody;
      assert.equal(deletesBody.total, 2);

      // Filter: source_session exact match + composed with action
      const exactSessRes = await fetch(`${srv.url}/v1/revisions/recent?source_session=sess-user-1`);
      assert.equal(exactSessRes.status, 200);
      const exactSessBody = (await exactSessRes.json()) as typeof allBody;
      assert.equal(exactSessBody.total, 2);
      assert.deepEqual(
        exactSessBody.items.map((r) => r.action),
        ["delete", "create"],
      );

      const composedRes = await fetch(
        `${srv.url}/v1/revisions/recent?source_session=sess-user-1&action=create`,
      );
      assert.equal(composedRes.status, 200);
      const composedBody = (await composedRes.json()) as typeof allBody;
      assert.equal(composedBody.total, 1);
      assert.equal(composedBody.items[0]!.memory_id, mSess1.id);

      // Pagination: limit & offset with accurate total
      const page1Res = await fetch(`${srv.url}/v1/revisions/recent?limit=3&offset=0`);
      assert.equal(page1Res.status, 200);
      const page1 = (await page1Res.json()) as typeof allBody;
      assert.equal(page1.total, 8);
      assert.equal(page1.limit, 3);
      assert.equal(page1.offset, 0);
      assert.equal(page1.items.length, 3);

      const page2Res = await fetch(`${srv.url}/v1/revisions/recent?limit=3&offset=3`);
      assert.equal(page2Res.status, 200);
      const page2 = (await page2Res.json()) as typeof allBody;
      assert.equal(page2.total, 8);
      assert.equal(page2.limit, 3);
      assert.equal(page2.offset, 3);
      assert.equal(page2.items.length, 3);

      const page3Res = await fetch(`${srv.url}/v1/revisions/recent?limit=3&offset=6`);
      assert.equal(page3Res.status, 200);
      const page3 = (await page3Res.json()) as typeof allBody;
      assert.equal(page3.total, 8);
      assert.equal(page3.items.length, 2);

      // Combined paginated IDs equal full unfiltered order with zero overlap
      assert.deepEqual(
        [...page1.items, ...page2.items, ...page3.items].map((r) => r.rev_id),
        allBody.items.map((r) => r.rev_id),
      );

      // Limit > 200 within 32-bit int bounds clamps cleanly to 200
      const clampedRes = await fetch(`${srv.url}/v1/revisions/recent?limit=999`);
      assert.equal(clampedRes.status, 200);
      const clamped = (await clampedRes.json()) as typeof allBody;
      assert.equal(clamped.limit, 200);
      assert.equal(clamped.total, 8);

      // Strict 400 VALIDATION_ERROR checks
      const tooLongSession = "s".repeat(257);
      for (const badQuery of [
        "?action=invalid",
        "?action=restore",
        "?source=unknown",
        `?source_session=${tooLongSession}`,
        "?limit=0",
        "?limit=-5",
        "?limit=abc",
        "?limit=1.5",
        "?limit=2147483648",
        "?offset=-1",
        "?offset=abc",
        "?offset=1.5",
        "?offset=2147483648",
      ]) {
        const res = await fetch(`${srv.url}/v1/revisions/recent${badQuery}`);
        assert.equal(res.status, 400, `Expected 400 for /v1/revisions/recent${badQuery}`);
        const errBody = (await res.json()) as { error: string; message: string };
        assert.equal(errBody.error, "VALIDATION_ERROR");
      }

      // Method 405 checks
      for (const method of ["POST", "DELETE", "PATCH"]) {
        const res = await fetch(`${srv.url}/v1/revisions/recent`, { method });
        assert.equal(res.status, 405);
        assert.equal(res.headers.get("allow"), "GET");
      }

      // Direct store validation throws LiteMemError 400 on invalid action/source/source_session
      assert.throws(
        () => store.listRecentRevisions({ action: "bogus" as any }),
        (err: any) => err?.code === "VALIDATION_ERROR" && err?.statusCode === 400,
      );
      assert.throws(
        () => store.listRecentRevisions({ source: "bogus" as any }),
        (err: any) => err?.code === "VALIDATION_ERROR" && err?.statusCode === 400,
      );
      assert.throws(
        () => store.listRecentRevisions({ source_session: tooLongSession }),
        (err: any) => err?.code === "VALIDATION_ERROR" && err?.statusCode === 400,
      );
    } finally {
      await srv.close();
      store.close();
    }
  });
});
