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
