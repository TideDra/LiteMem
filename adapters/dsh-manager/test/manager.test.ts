import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import { startHttpServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import type { EmbeddingProvider } from "../../../src/embedding.ts";
import {
  apply,
  MANAGER_DOCTOR_PATH,
  MANAGER_HEALTH_PATH,
  MANAGER_MEMORIES_PATH,
  MANAGER_MEMORY_PATH,
  MANAGER_MEMORY_RESTORE_PATH,
  MANAGER_REVISIONS_PATH,
  MANAGER_SEARCH_PATH,
  normalizeUpstreamBaseUrl,
  parseStrictMemoryId,
  type DshManagerContextLike,
  type DshManagerFetchRouteDefinition,
} from "../index.ts";

const MANAGER_DIR = path.resolve(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// Test harnesses (Host mock + Zero-dependency React 19 hook runner)
// ---------------------------------------------------------------------------

function createMockManagerContext(options: {
  hostShape?: "dsh-cordis-proxy" | "fetch-only";
  useCordisInject?: boolean;
} = {}) {
  const routes = new Map<string, DshManagerFetchRouteDefinition>();
  let disposedRouteCount = 0;
  let admitCallCount = 0;
  let effectCleanup: (() => void | Promise<void>) | undefined;
  const hostShape = options.hostShape ?? "dsh-cordis-proxy";

  const connection: any = {
    fetch: {
      register(route: DshManagerFetchRouteDefinition) {
        routes.set(route.path, route);
        return () => {
          disposedRouteCount++;
          routes.delete(route.path);
        };
      },
    },
  };

  if (hostShape === "dsh-cordis-proxy") {
    // Matches real DSH 0.2.3-alpha.4 Cordis HostConnectionService proxy:
    // `conn.admit` exists on the service, but calling it from a plugin that only
    // injects `["connection"]` throws because `this.authentication` is the
    // `connection.authentication` Cordis sub-service. DSH's `/api` carrier
    // already enforces trust + auth + owner-only admission before `route.fetch`.
    connection.admit = (_req: Request) => {
      admitCallCount++;
      throw new Error('cannot get property "connection.authentication" without inject');
    };
  }

  // Deliberately include sentinel properties to prove the manager NEVER touches them
  const forbiddenTouches: string[] = [];
  const ctx: DshManagerContextLike & Record<string, any> = {
    connection,
    get(name: string) {
      if (name === "connection") return connection;
      forbiddenTouches.push(`get:${name}`);
      return undefined;
    },
    ...(options.useCordisInject
      ? {
          inject(deps: readonly string[], cb: (scope: DshManagerContextLike) => any) {
            assert.deepEqual([...deps], ["connection"]);
            const cleanup = cb({ connection, get: (n) => (n === "connection" ? connection : undefined) });
            return {
              dispose() {
                if (typeof cleanup === "function") cleanup();
              },
            };
          },
        }
      : {}),
    effect(cb: () => any) {
      effectCleanup = cb();
    },
    tools: {
      register() {
        forbiddenTouches.push("tools.register");
      },
    },
    agents: {
      on() {
        forbiddenTouches.push("agents.on");
      },
    },
    sessions: {
      on() {
        forbiddenTouches.push("sessions.on");
      },
    },
  };

  async function dispatch(
    routePath: string,
    init: { method?: string; query?: string; body?: unknown; rawBody?: string } = {},
  ): Promise<{ status: number; headers: Headers; data: any }> {
    const route = routes.get(routePath);
    assert.ok(route, `Route ${routePath} should be registered`);
    const url = `http://dsh.internal${routePath}${init.query ? `?${init.query}` : ""}`;
    const method = init.method ?? "GET";
    const hasBody = init.body !== undefined || init.rawBody !== undefined;
    const req = new Request(url, {
      method,
      headers: hasBody ? { "content-type": "application/json" } : {},
      ...(init.rawBody !== undefined
        ? { body: init.rawBody }
        : init.body !== undefined
          ? { body: JSON.stringify(init.body) }
          : {}),
    });
    const res = await route.fetch(req);
    const data = await res.json();
    return { status: res.status, headers: res.headers, data };
  }

  return {
    ctx,
    routes,
    dispatch,
    forbiddenTouches,
    getAdmitCallCount: () => admitCallCount,
    getDisposedRouteCount: () => disposedRouteCount,
    runEffectCleanup: () => effectCleanup?.(),
  };
}

interface VNode {
  type: any;
  props: Record<string, any>;
}

function createReactTestHarness() {
  const Fragment = Symbol.for("react.fragment");
  let stateSlots: any[] = [];
  let refSlots: any[] = [];
  let memoSlots: any[] = [];
  let effectSlots: Array<{ deps?: any[]; cb: () => any; cleanup?: any }> = [];
  let cursor = { state: 0, ref: 0, memo: 0, effect: 0 };

  const ReactStub = {
    Fragment,
    createElement(type: any, props: Record<string, any> | null, ...children: any[]): VNode {
      const flatChildren = children
        .flat(Infinity)
        .filter((c) => c !== null && c !== undefined && c !== false);
      return {
        type,
        props: {
          ...(props ?? {}),
          children:
            flatChildren.length === 0
              ? undefined
              : flatChildren.length === 1
                ? flatChildren[0]
                : flatChildren,
        },
      };
    },
    useState(initial: any) {
      const i = cursor.state++;
      if (!(i in stateSlots)) {
        stateSlots[i] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next: any) => {
        stateSlots[i] = typeof next === "function" ? next(stateSlots[i]) : next;
      };
      return [stateSlots[i], setState];
    },
    useRef(initial: any) {
      const i = cursor.ref++;
      if (!(i in refSlots)) {
        refSlots[i] = { current: initial };
      }
      return refSlots[i];
    },
    useMemo(factory: () => any, deps?: any[]) {
      const i = cursor.memo++;
      const prev = memoSlots[i];
      const same =
        prev &&
        Array.isArray(deps) &&
        Array.isArray(prev.deps) &&
        deps.length === prev.deps.length &&
        deps.every((d, idx) => Object.is(d, prev.deps?.[idx]));
      if (same) return prev.value;
      const value = factory();
      memoSlots[i] = { deps, value };
      return value;
    },
    useCallback(fn: any, deps?: any[]) {
      return ReactStub.useMemo(() => fn, deps);
    },
    useEffect(cb: () => any, deps?: any[]) {
      const i = cursor.effect++;
      const prev = effectSlots[i];
      const same =
        prev &&
        Array.isArray(deps) &&
        Array.isArray(prev.deps) &&
        deps.length === prev.deps.length &&
        deps.every((d, idx) => Object.is(d, prev.deps?.[idx]));
      if (!same) {
        if (typeof prev?.cleanup === "function") prev.cleanup();
        const cleanup = cb();
        effectSlots[i] = { deps, cb, cleanup };
      }
    },
  };

  function renderTree(Component: any, props: Record<string, any> = {}): any {
    cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
    const expand = (node: any): any => {
      if (node === null || node === undefined || typeof node !== "object") return node;
      if (Array.isArray(node)) return node.map(expand);
      if (node.type === Fragment) {
        return expand(node.props?.children);
      }
      if (typeof node.type === "function") {
        return expand(node.type(node.props ?? {}));
      }
      const nextProps = { ...node.props };
      if (nextProps.children !== undefined) {
        nextProps.children = expand(nextProps.children);
      }
      return { ...node, props: nextProps };
    };
    return expand(Component(props));
  }

  function unmount(): void {
    for (const eff of effectSlots) {
      if (typeof eff?.cleanup === "function") eff.cleanup();
    }
    stateSlots = [];
    refSlots = [];
    memoSlots = [];
    effectSlots = [];
  }

  return { ReactStub, renderTree, unmount };
}

function collectText(node: any): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (typeof node === "object" && node.props) {
    return collectText(node.props.children);
  }
  return "";
}

function findNodeByTestId(node: any, testId: string): any | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findNodeByTestId(item, testId);
      if (found) return found;
    }
    return null;
  }
  if (node.props?.["data-testid"] === testId) return node;
  if (node.props?.children !== undefined) {
    return findNodeByTestId(node.props.children, testId);
  }
  return null;
}

function loadManagerClientModule(
  reactStub: any,
  options: { fetchImpl?: typeof globalThis.fetch; language?: string } = {},
) {
  const clientSource = fs.readFileSync(path.join(MANAGER_DIR, "client.js"), "utf8");
  let loadedEntry: { id: string; factory: (req: (id: string) => any) => any } | null = null;
  const styles = new Map<string, { id: string; textContent: string; remove: () => void }>();

  const fakeDocument = {
    head: {
      append(el: any) {
        if (el?.id) styles.set(el.id, el);
      },
    },
    getElementById(id: string) {
      return styles.get(id) ?? null;
    },
    createElement(tag: string) {
      const el: any = {
        tagName: tag.toUpperCase(),
        id: "",
        textContent: "",
        remove() {
          if (el.id) styles.delete(el.id);
        },
      };
      return el;
    },
  };

  const sandbox: Record<string, any> = {
    window: {
      __ModuleLoader__: {
        load(entry: any) {
          loadedEntry = entry;
        },
      },
    },
    document: fakeDocument,
    navigator: { language: options.language ?? "zh-CN" },
    fetch: options.fetchImpl ?? globalThis.fetch,
    AbortController: globalThis.AbortController,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    Date: globalThis.Date,
    console: globalThis.console,
    URLSearchParams: globalThis.URLSearchParams,
    encodeURIComponent: globalThis.encodeURIComponent,
  };

  vm.runInNewContext(clientSource, sandbox, { filename: "adapters/dsh-manager/client.js" });
  assert.ok(loadedEntry, "client.js must call window.__ModuleLoader__.load()");
  const mod = (loadedEntry as any).factory((id: string) => {
    if (id === "react") return reactStub;
    throw new Error(`Unexpected require('${id}') in adapters/dsh-manager/client.js`);
  });
  return { id: (loadedEntry as any).id as string, mod, styles, fakeDocument };
}

async function flushMicrotasks(ticks: number = 12): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Deterministic 3-dim embedding provider for verifying Hybrid semantic `%` score badges. */
function createDeterministicEmbeddingProvider(): EmbeddingProvider {
  const embedOne = (text: string): Float32Array => {
    const lower = text.toLowerCase();
    const v = new Float32Array([
      lower.includes("deploy") || lower.includes("release") || lower.includes("sop") ? 0.92 : 0.1,
      lower.includes("typescript") || lower.includes("strict") ? 0.95 : 0.1,
      lower.includes("sqlite") || lower.includes("wal") ? 0.9 : 0.1,
    ]);
    let norm = 0;
    for (let i = 0; i < v.length; i++) norm += v[i]! * v[i]!;
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < v.length; i++) v[i] = v[i]! / norm;
    return v;
  };
  return {
    enabled: true,
    model: "test-embed-v1",
    async embed(texts: string[]) {
      return texts.map(embedOne);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Strict Decoupling & Manifest Tests
// ---------------------------------------------------------------------------

describe("@local/dsh-litemem-manager: strict decoupling & bundle manifest", () => {
  it("contains zero imports/references to adapters/dsh/, zero LLM tool/hook registrations, and valid DSH 0.2.3-alpha.4 manifest", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(MANAGER_DIR, "package.json"), "utf8"));
    assert.equal(pkg.name, "@local/dsh-litemem-manager");
    assert.equal(pkg.exports["."], "./index.ts");
    assert.equal(pkg.exports["./client"], "./client.js");
    assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
    assert.equal(pkg.dsh.client.platform, "web");
    assert.ok(pkg.engines?.dsh, "engines.dsh must be declared");
    assert.ok(fs.existsSync(path.join(MANAGER_DIR, "cordis.patch.yml")));
    assert.ok(fs.existsSync(path.join(MANAGER_DIR, "icon.svg")));

    for (const file of ["index.ts", "client.js", "package.json", "cordis.patch.yml"]) {
      const content = fs.readFileSync(path.join(MANAGER_DIR, file), "utf8");
      assert.equal(
        /\bfrom\s+["'][^"']*\.\.\/dsh\b/u.test(content),
        false,
        `${file} must never import from ../dsh/`,
      );
      assert.equal(
        content.includes("/api/local/litemem-memory"),
        false,
        `${file} must not couple to @local/dsh-litemem-memory routes`,
      );
    }

    const harness = createMockManagerContext({ useCordisInject: true });
    const host = apply(harness.ctx, { baseUrl: "http://127.0.0.1:1940" });
    assert.equal(harness.routes.size, 7);
    assert.deepEqual(harness.forbiddenTouches, []);

    // Teardown cleanly unregisters all 7 routes
    harness.runEffectCleanup();
    assert.equal(harness.routes.size, 0);
    assert.equal(harness.getDisposedRouteCount(), 7);
    host.dispose();
  });

  it("validates baseUrl and strict memory IDs against SSRF and path traversal", () => {
    assert.equal(normalizeUpstreamBaseUrl("http://127.0.0.1:1940/"), "http://127.0.0.1:1940");
    assert.throws(() => normalizeUpstreamBaseUrl("file:///etc/passwd"));
    assert.throws(() => normalizeUpstreamBaseUrl("http://user:pass@127.0.0.1:1940"));
    assert.throws(() => normalizeUpstreamBaseUrl("http://127.0.0.1:1940?foo=bar"));

    assert.equal(parseStrictMemoryId("mem_abc-123.v1:x"), "mem_abc-123.v1:x");
    for (const badId of [
      "",
      "   ",
      ".",
      "..",
      "../health",
      "mem/123",
      "mem\\123",
      "mem..123",
      "mem%2F123",
      "mem?foo=1",
      "mem#frag",
      "a".repeat(129),
    ]) {
      assert.equal(parseStrictMemoryId(badId), null, `Expected invalid ID: ${badId}`);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Host HTTP Proxy Routes End-to-End Tests
// ---------------------------------------------------------------------------

describe("@local/dsh-litemem-manager: Host HTTP proxy routes end-to-end", () => {
  it("aligns with DSH 0.2.3-alpha.4 conn.fetch.register gateway auth (never calls conn.admit), enforces 405 guards on EVERY route, and proxies full CRUD/search/restore/revisions/doctor", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const harness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(harness.ctx, { baseUrl: srv.url });

    try {
      const allRoutes: Array<{ path: string; validMethod: string; wrongMethod: string; allow: string }> = [
        { path: MANAGER_HEALTH_PATH, validMethod: "GET", wrongMethod: "POST", allow: "GET" },
        { path: MANAGER_DOCTOR_PATH, validMethod: "GET", wrongMethod: "DELETE", allow: "GET" },
        { path: MANAGER_MEMORIES_PATH, validMethod: "GET", wrongMethod: "PUT", allow: "GET, POST" },
        { path: MANAGER_SEARCH_PATH, validMethod: "POST", wrongMethod: "GET", allow: "POST" },
        { path: MANAGER_MEMORY_PATH, validMethod: "GET", wrongMethod: "PUT", allow: "GET, PATCH, DELETE" },
        { path: MANAGER_MEMORY_RESTORE_PATH, validMethod: "POST", wrongMethod: "GET", allow: "POST" },
        { path: MANAGER_REVISIONS_PATH, validMethod: "GET", wrongMethod: "POST", allow: "GET" },
      ];

      // 1. Verify route registration contract matches DSH `/api` exact-route gateway
      for (const r of allRoutes) {
        const reg = harness.routes.get(r.path);
        assert.ok(reg, `Route ${r.path} must be registered`);
        assert.equal(reg.path.startsWith("/api/"), true, `Route ${r.path} must sit under /api/`);
        assert.equal(reg.requestBody, "buffered");
        assert.equal(new Set(reg.methods).size, reg.methods.length, `Route ${r.path} must not duplicate methods`);
      }

      // 1b. Minimal fetch-only host (where conn.admit is absent) succeeds on GET and mutation routes
      const fetchOnlyHarness = createMockManagerContext({ hostShape: "fetch-only" });
      const fetchOnlyHost = apply(fetchOnlyHarness.ctx, { baseUrl: srv.url });
      try {
        const foHealth = await fetchOnlyHarness.dispatch(MANAGER_HEALTH_PATH, { method: "GET" });
        assert.equal(foHealth.status, 200);
        assert.equal(foHealth.data.status, "ok");

        const foCreate = await fetchOnlyHarness.dispatch(MANAGER_MEMORIES_PATH, {
          method: "POST",
          body: {
            kind: "fact",
            scope: "global",
            title: "Fetch-only host probe",
            content: "Created on minimal conn.fetch.register host without conn.admit.",
            force: true,
          },
        });
        assert.equal(foCreate.status, 200);
        const foId = foCreate.data.memory.id as string;
        const foUpdatedAt = foCreate.data.memory.updated_at as number;

        const foPatch = await fetchOnlyHarness.dispatch(MANAGER_MEMORY_PATH, {
          method: "PATCH",
          query: `id=${encodeURIComponent(foId)}`,
          body: { title: "Fetch-only host probe v2", expected_updated_at: foUpdatedAt },
        });
        assert.equal(foPatch.status, 200);

        const foDelete = await fetchOnlyHarness.dispatch(MANAGER_MEMORY_PATH, {
          method: "DELETE",
          query: `id=${encodeURIComponent(foId)}`,
          body: { expected_updated_at: foPatch.data.memory.updated_at },
        });
        assert.equal(foDelete.status, 200);
      } finally {
        fetchOnlyHost.dispose();
      }

      // 2. 405 Method Not Allowed on EVERY route (on DSH Cordis proxy host where conn.admit throws)
      for (const r of allRoutes) {
        const res = await harness.dispatch(r.path, { method: r.wrongMethod });
        assert.equal(res.status, 405, `Expected 405 on ${r.wrongMethod} ${r.path}`);
        assert.equal(res.headers.get("allow"), r.allow);
      }

      // 3. Health & Doctor
      const healthRes = await harness.dispatch(MANAGER_HEALTH_PATH);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.data.status, "ok");

      const badDoctor = await harness.dispatch(MANAGER_DOCTOR_PATH, { query: "stale_fact_days=-5" });
      assert.equal(badDoctor.status, 400);

      // 4. Create via POST /memories
      const createRes = await harness.dispatch(MANAGER_MEMORIES_PATH, {
        method: "POST",
        body: {
          kind: "preference",
          scope: "global",
          title: "Prefer small focused PRs",
          applies_when: "opening pull requests",
          keywords: "pr, diff, review",
          content: "Keep pull requests focused on a single logical change.",
          pinned: true,
          reason: "created via manager test",
        },
      });
      assert.equal(createRes.status, 200);
      assert.equal(createRes.data.status, "created");
      const mem = createRes.data.memory;
      assert.ok(mem?.id);

      // Reject invalid create fields
      const badCreate = await harness.dispatch(MANAGER_MEMORIES_PATH, {
        method: "POST",
        body: { kind: "preference", title: "x", content: "y", unknown_field: 1 },
      });
      assert.equal(badCreate.status, 400);

      // 5. List / Filter / Sort / Facets via GET /memories
      const listRes = await harness.dispatch(MANAGER_MEMORIES_PATH, {
        query: "kind=preference&pinned=true&sort=updated_at&q=focused",
      });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.data.total, 1);
      assert.equal(listRes.data.memories[0].id, mem.id);
      assert.deepEqual(listRes.data.scopes, ["global"]);
      assert.equal(listRes.data.counts_by_kind.preference, 1);
      assert.equal(listRes.data.counts_by_status.active, 1);

      const badList = await harness.dispatch(MANAGER_MEMORIES_PATH, { query: "kind=bogus" });
      assert.equal(badList.status, 400);

      for (const hugeQuery of [
        "offset=1e20",
        "offset=99999999999999999999",
        "offset=-1",
        "offset=1.5",
        "limit=1e20",
        "limit=99999999999999999999",
      ]) {
        const badBounds = await harness.dispatch(MANAGER_MEMORIES_PATH, { query: hugeQuery });
        assert.equal(badBounds.status, 400, `Expected 400 on proxy for ${hugeQuery}`);
      }

      // 6. Search via POST /search
      const searchRes = await harness.dispatch(MANAGER_SEARCH_PATH, {
        method: "POST",
        body: { query: "focused pull requests", limit: 10 },
      });
      assert.equal(searchRes.status, 200);
      assert.ok(searchRes.data.results.some((r: any) => r.memory.id === mem.id));

      // 7. Live GET /memory?id=... (does NOT inflate recall_count) & path traversal rejected
      const badIdRes = await harness.dispatch(MANAGER_MEMORY_PATH, { query: "id=../health" });
      assert.equal(badIdRes.status, 400);

      const getRes = await harness.dispatch(MANAGER_MEMORY_PATH, {
        query: `id=${encodeURIComponent(mem.id)}`,
      });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.data.memory.id, mem.id);
      assert.equal(getRes.data.memory.recall_count, 0);

      // 8. CAS PATCH /memory?id=... + 409 CONFLICT forwarding latest current
      const patchOk = await harness.dispatch(MANAGER_MEMORY_PATH, {
        method: "PATCH",
        query: `id=${encodeURIComponent(mem.id)}`,
        body: {
          content: "Keep pull requests small, focused, and well-tested.",
          expected_updated_at: mem.updated_at,
          reason: "refined rule",
        },
      });
      assert.equal(patchOk.status, 200);
      const updatedMem = patchOk.data.memory;
      assert.ok(updatedMem.updated_at > mem.updated_at);

      const patchConflict = await harness.dispatch(MANAGER_MEMORY_PATH, {
        method: "PATCH",
        query: `id=${encodeURIComponent(mem.id)}`,
        body: {
          content: "Stale edit",
          expected_updated_at: mem.updated_at,
        },
      });
      assert.equal(patchConflict.status, 409);
      assert.equal(patchConflict.data.error, "CONFLICT");
      assert.equal(patchConflict.data.current.id, mem.id);
      assert.equal(patchConflict.data.current.updated_at, updatedMem.updated_at);

      // 9. Soft DELETE /memory?id=...
      const delRes = await harness.dispatch(MANAGER_MEMORY_PATH, {
        method: "DELETE",
        query: `id=${encodeURIComponent(mem.id)}`,
        body: { expected_updated_at: updatedMem.updated_at, reason: "cleanup test" },
      });
      assert.equal(delRes.status, 200);
      assert.equal(delRes.data.status, "deleted");

      const deletedState = (
        await harness.dispatch(MANAGER_MEMORY_PATH, { query: `id=${encodeURIComponent(mem.id)}` })
      ).data.memory;
      assert.equal(deletedState.status, "deleted");

      // 10. Lossless POST /memory/restore?id=...
      const restoreRes = await harness.dispatch(MANAGER_MEMORY_RESTORE_PATH, {
        method: "POST",
        query: `id=${encodeURIComponent(mem.id)}`,
        body: { expected_updated_at: deletedState.updated_at, reason: "bring back" },
      });
      assert.equal(restoreRes.status, 200);
      assert.equal(restoreRes.data.status, "restored");
      assert.equal(restoreRes.data.memory.status, "active");

      // 11. Revisions via GET /revisions?memoryId=... (newest-first lifecycle)
      const revRes = await harness.dispatch(MANAGER_REVISIONS_PATH, {
        query: `memoryId=${encodeURIComponent(mem.id)}`,
      });
      assert.equal(revRes.status, 200);
      assert.equal(revRes.data.memory_id, mem.id);
      assert.deepEqual(
        revRes.data.items.map((r: any) => r.action),
        ["update", "delete", "update", "create"],
      );
      assert.equal(revRes.data.items[0].prev_snapshot.status, "deleted");
      assert.equal(revRes.data.items[3].prev_snapshot, null);

      const badRev = await harness.dispatch(MANAGER_REVISIONS_PATH, { query: "memoryId=../bad" });
      assert.equal(badRev.status, 400);

      // 12. Doctor report via GET /doctor
      const doctorRes = await harness.dispatch(MANAGER_DOCTOR_PATH);
      assert.equal(doctorRes.status, 200);
      assert.equal(doctorRes.data.summary.total_active, 1);

      // 13. Confirm route handlers NEVER called conn.admit() on DSH's Cordis proxy
      assert.equal(harness.getAdmitCallCount(), 0);
    } finally {
      host.dispose();
      await srv.close();
      store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. client.js Web UI Panel Component & Slot Registration Tests
// ---------------------------------------------------------------------------

describe("@local/dsh-litemem-manager: client.js slots, i18n, and interactive Web UI", () => {
  it("registers DSH 0.2.3-alpha.4 sidebar.panellist + main keyed slot, switches ZH/EN locale, and cleans up on teardown", () => {
    const reactHarness = createReactTestHarness();
    const { id, mod, styles } = loadManagerClientModule(reactHarness.ReactStub, {
      language: "zh-CN",
    });
    assert.equal(id, "@local/dsh-litemem-manager");
    assert.deepEqual([...mod.inject], ["slots"]);

    // Verify formatSearchScoreBadge never leaks raw RRF 0.03 decimals
    const zhMsg = mod._internals.getMessages("zh");
    assert.equal(
      mod._internals.formatSearchScoreBadge({ score: 0.032, vector_score: 0.874 }, zhMsg),
      "87%",
    );
    assert.equal(
      mod._internals.formatSearchScoreBadge({ score: 0.016, vector_score: null }, zhMsg),
      "BM25",
    );

    let currentLocaleSnapshot = {
      active: "zh",
      locales: [
        { id: "zh", label: "中文", fallback: "en" },
        { id: "en", label: "English" },
      ],
      revision: 1,
    };
    const localeSubs = new Set<() => void>();
    const registeredSlots: Array<{ name: string; descriptor: any; component: any; disposed: boolean }> = [];
    let effectCleanup: (() => void) | undefined;

    const fakeCtx = {
      slots: {
        inject(_slotName: string, factory: () => () => void) {
          return factory();
        },
        register(descriptor: any, component: any) {
          const entry = { name: descriptor.name, descriptor, component, disposed: false };
          registeredSlots.push(entry);
          return () => {
            entry.disposed = true;
          };
        },
      },
      locale: {
        getSnapshot: () => currentLocaleSnapshot,
        getLocale: () => currentLocaleSnapshot.active,
        subscribe(fn: () => void) {
          localeSubs.add(fn);
          return () => localeSubs.delete(fn);
        },
      },
      effect(cb: () => () => void) {
        effectCleanup = cb();
      },
    };

    mod.apply(fakeCtx);
    assert.equal(styles.has("dsh-litemem-manager-styles"), true);
    assert.equal(registeredSlots.length, 2);

    const mainReg = registeredSlots.find((r) => r.name === "main")!;
    assert.equal(mainReg.descriptor.key, "litemem-manager");
    assert.equal(mainReg.component, mod.MemoryManagerPage);

    const sideReg = registeredSlots.find((r) => r.name === "sidebar.panellist")!;
    assert.equal(sideReg.descriptor.id, "litemem-manager");
    assert.equal(sideReg.descriptor.label(), "记忆管理");

    // Icon renders SVG at requested size and reflects active state
    const iconActive = sideReg.component({ size: 20, active: true });
    assert.equal(iconActive.type, "svg");
    assert.equal(iconActive.props.width, 20);
    assert.equal(iconActive.props.height, 20);
    assert.equal(iconActive.props["data-active"], "true");
    const iconInactive = sideReg.component({ size: 18, active: false });
    assert.equal(iconInactive.props["data-active"], "false");

    // Switch real DSH LocaleSnapshot.active from "zh" -> "en" (despite navigator.language="zh-CN")
    currentLocaleSnapshot = { ...currentLocaleSnapshot, active: "en", revision: 2 };
    for (const fn of localeSubs) fn();
    assert.equal(sideReg.descriptor.label(), "Memory");
    assert.equal(mod._internals.resolveLang(), "en");

    // Teardown disposes slots, unsubscribes locale, and removes stylesheet
    effectCleanup?.();
    assert.equal(mainReg.disposed, true);
    assert.equal(sideReg.disposed, true);
    assert.equal(localeSubs.size, 0);
    assert.equal(styles.has("dsh-litemem-manager-styles"), false);
  });

  it("drives active filtering/sorting, semantic search (%/BM25, never 0.03), full skill fetch, create, CAS 409 edit, 1-click pin, two-step delete, restore, revisions, and Doctor view", async () => {
    const store = new MemoryStore({
      config: {
        dbPath: ":memory:",
        embedding: { enabled: true, model: "test-embed-v1" },
      },
      embeddingProvider: createDeterministicEmbeddingProvider(),
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const hostHarness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(hostHarness.ctx, { baseUrl: srv.url });

    // Seed an active skill (long SOP so search returns summary mode!) + preference + stale dead-path fact
    const longSopBody = [
      "## Pre-flight checks",
      "Run full typecheck and test suite before tagging.",
      "## Release steps",
      "1. Bump version in package.json",
      "2. Push annotated git tag",
      "3. Verify deployment healthcheck and rollback trigger.",
      "FULL-SOP-SENTINEL-MARKER-XYZ " + "detailed instructions ".repeat(30),
    ].join("\n");

    const skillRec = (
      await store.create({
        kind: "skill",
        scope: "repo:/work/demo",
        title: "Production deploy release SOP",
        applies_when: "deploying release build",
        keywords: "deploy, release, sop",
        content: longSopBody,
        pinned: true,
        force: true,
      })
    ).memory!;

    const prefRec = (
      await store.create({
        kind: "preference",
        scope: "global",
        title: "Use strict TypeScript settings",
        applies_when: "writing TypeScript",
        keywords: "typescript, strict",
        content: "Always enable strict: true and avoid any.",
        pinned: true,
        force: true,
      })
    ).memory!;

    const missingLocalPath = path.join(
      os.homedir(),
      ".local",
      "share",
      "litemem",
      "__nonexistent_manager_test_dir__",
      "helper.sh",
    );
    const deadPathFact = (
      await store.create({
        kind: "fact",
        scope: "repo:/work/demo",
        title: "Old local script path",
        keywords: "sqlite, wal, script",
        content: `Legacy helper lives at ${missingLocalPath}`,
        pinned: false,
        force: true,
      })
    ).memory!;

    store.recordUsageHits([prefRec.id]);
    store.recordUsageHits([prefRec.id]);
    await store.flushUsageHits();

    // Wire client.js fetch() directly to our real Host route handlers!
    const bridgedFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const urlStr = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      const parsed = new URL(urlStr, "http://127.0.0.1:3000");
      const route = hostHarness.routes.get(parsed.pathname);
      assert.ok(route, `Unexpected fetch to unregistered route: ${parsed.pathname}`);
      return route.fetch(new Request(parsed.toString(), init));
    };

    const reactHarness = createReactTestHarness();
    const { mod } = loadManagerClientModule(reactHarness.ReactStub, {
      fetchImpl: bridgedFetch as typeof globalThis.fetch,
      language: "zh-CN",
    });
    const Page = mod.MemoryManagerPage;

    try {
      // 1. Initial mount: loads health, doctor, and active memories list
      let tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      const initialText = collectText(tree);
      assert.ok(initialText.includes("记忆与技能管理"));
      assert.ok(initialText.includes("test-embed-v1"));
      assert.ok(initialText.includes("Production deploy release SOP"));
      assert.ok(initialText.includes("Use strict TypeScript settings"));
      assert.ok(findNodeByTestId(tree, "lmm-bootstrap-budget"), "Bootstrap budget bar should render");

      // 1b. Active list filtering by kind, pinnedOnly, and sorting by recall_count
      findNodeByTestId(tree, "lmm-kind-preference").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.ok(findNodeByTestId(tree, `lmm-card-${prefRec.id}`));
      assert.equal(findNodeByTestId(tree, `lmm-card-${skillRec.id}`), null);

      findNodeByTestId(tree, "lmm-kind-all").props.onClick();
      findNodeByTestId(tree, "lmm-sort-select").props.onChange({ target: { value: "recall_count" } });
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      const listNode = findNodeByTestId(tree, "lmm-list");
      assert.equal(
        listNode.props.children[0].props["data-testid"],
        `lmm-card-${prefRec.id}`,
        "Most recalled memory must appear first when sort=recall_count",
      );

      // 2. Semantic Hybrid Search mode -> shows `%` score badge, NEVER raw RRF `0.03`
      findNodeByTestId(tree, "lmm-mode-semantic").props.onClick();
      tree = reactHarness.renderTree(Page);
      findNodeByTestId(tree, "lmm-search-input").props.onChange({
        target: { value: "deploy release sop" },
      });
      tree = reactHarness.renderTree(Page);
      const searchForm = findNodeByTestId(tree, "lmm-search-submit");
      assert.ok(searchForm);
      // Submit the form by invoking onSubmit on the search form or switching query
      const formNodes = (function findForms(n: any, acc: any[] = []): any[] {
        if (!n || typeof n !== "object") return acc;
        if (Array.isArray(n)) {
          n.forEach((c) => findForms(c, acc));
          return acc;
        }
        if (n.type === "form") acc.push(n);
        if (n.props?.children) findForms(n.props.children, acc);
        return acc;
      })(tree);
      formNodes[0].props.onSubmit({ preventDefault() {} });
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      const scoreBadge = findNodeByTestId(tree, `lmm-score-${skillRec.id}`);
      assert.ok(scoreBadge, "Semantic search result should render score badge for matching skill");
      const scoreText = collectText(scoreBadge);
      assert.match(scoreText, /^\d+%$/u, `Expected vector % badge, got "${scoreText}"`);
      assert.equal(collectText(tree).includes("0.03"), false, "Must never display raw RRF 0.03 score");

      // 3. Clicking the summary skill fetches full live SOP content via GET /memory?id=... + revisions
      findNodeByTestId(tree, `lmm-card-${skillRec.id}`).props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      const detailContent = collectText(findNodeByTestId(tree, "lmm-detail-content"));
      assert.ok(
        detailContent.includes("FULL-SOP-SENTINEL-MARKER-XYZ"),
        "Opening a summary skill must fetch and display full untruncated SOP",
      );
      assert.ok(findNodeByTestId(tree, "lmm-revisions-section"), "Revision history section should render");

      // 4. 1-click Pin / Unpin toggle with CAS
      assert.equal(store.getById(skillRec.id)!.pinned, true);
      findNodeByTestId(tree, "lmm-pin-btn").props.onClick();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.equal(store.getById(skillRec.id)!.pinned, false);

      // 5. Edit form (always performs live GET /memory first) + CAS 409 CONFLICT -> Reload Latest -> Save succeeds
      findNodeByTestId(tree, "lmm-edit-btn").props.onClick();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.ok(findNodeByTestId(tree, "lmm-edit-form"), "Edit form should open after live GET");
      // Simulate concurrent modification behind the scenes so CAS triggers 409 CONFLICT!
      await store.update({
        id: skillRec.id,
        title: "Production deploy release SOP (concurrent v2)",
        reason: "background concurrent edit",
      });
      findNodeByTestId(tree, "lmm-form-content").props.onChange({
        target: { value: "My attempted local edit" },
      });
      tree = reactHarness.renderTree(Page);
      findNodeByTestId(tree, "lmm-edit-submit").props.onClick();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      assert.ok(
        findNodeByTestId(tree, "lmm-conflict-banner"),
        "CAS 409 must display conflict banner with reload option",
      );
      // Reload latest -> form updates to concurrent v2 -> resubmit succeeds
      findNodeByTestId(tree, "lmm-reload-latest-btn").props.onClick();
      tree = reactHarness.renderTree(Page);
      assert.equal(
        findNodeByTestId(tree, "lmm-form-title").props.value,
        "Production deploy release SOP (concurrent v2)",
      );
      findNodeByTestId(tree, "lmm-form-content").props.onChange({
        target: { value: "Merged final SOP body after reload" },
      });
      tree = reactHarness.renderTree(Page);
      findNodeByTestId(tree, "lmm-edit-submit").props.onClick();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.equal(store.getById(skillRec.id)!.content, "Merged final SOP body after reload");

      // 6. Create new memory via + New Memory form
      findNodeByTestId(tree, "lmm-new-btn").props.onClick();
      tree = reactHarness.renderTree(Page);
      findNodeByTestId(tree, "lmm-form-kind").props.onChange({ target: { value: "experience" } });
      findNodeByTestId(tree, "lmm-form-title").props.onChange({
        target: { value: "Brand new experience via UI" },
      });
      findNodeByTestId(tree, "lmm-form-content").props.onChange({
        target: { value: "Always verify DB backup before schema migration." },
      });
      tree = reactHarness.renderTree(Page);
      findNodeByTestId(tree, "lmm-create-submit").props.onClick();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.equal(collectText(findNodeByTestId(tree, "lmm-detail-title")), "Brand new experience via UI");

      // 7. Two-step inline Delete (NO window.confirm!) -> Trash -> 1-click Restore
      findNodeByTestId(tree, "lmm-delete-btn").props.onClick();
      tree = reactHarness.renderTree(Page);
      assert.ok(findNodeByTestId(tree, "lmm-delete-confirm"), "First click must show inline confirm bar");
      const createdId = store
        .listMemoriesPage({ q: "Brand new experience via UI" })
        .then((p) => p.memories[0]!.id);
      const targetDelId = await createdId;
      assert.equal(store.getById(targetDelId)!.status, "active", "Must not delete before confirm click");

      findNodeByTestId(tree, "lmm-confirm-delete-btn").props.onClick();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.equal(store.getById(targetDelId)!.status, "deleted");

      // Switch to Trash & Archive view -> select deleted memory -> 1-click Restore
      findNodeByTestId(tree, "lmm-tab-trash").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.ok(findNodeByTestId(tree, `lmm-card-${targetDelId}`), "Deleted memory should appear in Trash");

      findNodeByTestId(tree, `lmm-card-${targetDelId}`).props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      findNodeByTestId(tree, "lmm-restore-btn").props.onClick();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.equal(store.getById(targetDelId)!.status, "active");

      // 8. Doctor view -> shows dead path candidate -> 1-click jump opens live detail
      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      const doctorView = findNodeByTestId(tree, "lmm-doctor-view");
      assert.ok(doctorView, "Doctor view should render");
      const doctorText = collectText(doctorView);
      assert.ok(doctorText.includes("失效本机路径"));
      assert.ok(doctorText.includes(missingLocalPath));

      findNodeByTestId(tree, `lmm-doctor-jump-${deadPathFact.id}`).props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.equal(collectText(findNodeByTestId(tree, "lmm-detail-title")), "Old local script path");

      // 9. English i18n renders cleanly
      const enHarness = createReactTestHarness();
      const { mod: enMod } = loadManagerClientModule(enHarness.ReactStub, {
        fetchImpl: bridgedFetch as typeof globalThis.fetch,
        language: "en-US",
      });
      let enTree = enHarness.renderTree(enMod.MemoryManagerPage);
      await flushMicrotasks();
      enTree = enHarness.renderTree(enMod.MemoryManagerPage);
      const enText = collectText(enTree);
      assert.ok(enText.includes("Memory & Skill Manager"));
      assert.ok(enText.includes("+ New Memory"));
      assert.ok(enText.includes("Trash & Archive"));
      assert.ok(enText.includes("Doctor"));
      enHarness.unmount();
    } finally {
      reactHarness.unmount();
      host.dispose();
      await srv.close();
      store.close();
    }
  });

  it("A1 regression: blocks editing a truncated summary skill while GET /memory is pending or failed, then unlocks with full SOP after retry", async () => {
    const store = new MemoryStore({
      config: {
        dbPath: ":memory:",
        embedding: { enabled: true, model: "test-embed-v1" },
      },
      embeddingProvider: createDeterministicEmbeddingProvider(),
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const hostHarness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(hostHarness.ctx, { baseUrl: srv.url });

    const fullSop = [
      "## Step 1",
      "Check staging cluster status.",
      "## Step 2",
      "Deploy release build and verify health checks.",
      "UNTRUNCATED-FULL-SOP-TAIL-999 " + "extra step details ".repeat(30),
    ].join("\n");

    const skill = (
      await store.create({
        kind: "skill",
        scope: "global",
        title: "Staging deploy release SOP",
        keywords: "deploy, release, sop",
        content: fullSop,
        pinned: true,
        force: true,
      })
    ).memory!;

    let gateMode: "pending" | "fail" | "pass" = "pending";
    let releasePendingGet: (() => void) | null = null;
    let patchCount = 0;

    const controlledFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const urlStr =
        typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      const parsed = new URL(urlStr, "http://127.0.0.1:3000");
      const method = (init?.method ?? "GET").toUpperCase();
      if (parsed.pathname === MANAGER_MEMORY_PATH && method === "PATCH") {
        patchCount++;
      }
      if (parsed.pathname === MANAGER_MEMORY_PATH && method === "GET") {
        if (gateMode === "pending") {
          await new Promise<void>((resolve) => {
            releasePendingGet = resolve;
          });
          return new Response(
            JSON.stringify({ ok: false, error: "UPSTREAM_UNAVAILABLE", message: "Simulated GET failure" }),
            { status: 502, headers: { "content-type": "application/json" } },
          );
        }
        if (gateMode === "fail") {
          return new Response(
            JSON.stringify({ ok: false, error: "UPSTREAM_UNAVAILABLE", message: "Simulated GET failure" }),
            { status: 502, headers: { "content-type": "application/json" } },
          );
        }
      }
      const route = hostHarness.routes.get(parsed.pathname);
      assert.ok(route, `Unexpected fetch to unregistered route: ${parsed.pathname}`);
      return route.fetch(new Request(parsed.toString(), init));
    };

    const reactHarness = createReactTestHarness();
    const { mod } = loadManagerClientModule(reactHarness.ReactStub, {
      fetchImpl: controlledFetch as typeof globalThis.fetch,
      language: "en-US",
    });
    const Page = mod.MemoryManagerPage;

    try {
      let tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      // Switch to Semantic Hybrid Search so POST /search returns content_mode="summary", truncated=true
      findNodeByTestId(tree, "lmm-mode-semantic").props.onClick();
      tree = reactHarness.renderTree(Page);
      findNodeByTestId(tree, "lmm-search-input").props.onChange({
        target: { value: "deploy release sop" },
      });
      tree = reactHarness.renderTree(Page);
      const formNode = (function findForm(n: any): any {
        if (!n || typeof n !== "object") return null;
        if (Array.isArray(n)) {
          for (const c of n) {
            const f = findForm(c);
            if (f) return f;
          }
          return null;
        }
        if (n.type === "form") return n;
        return findForm(n.props?.children);
      })(tree);
      formNode.props.onSubmit({ preventDefault() {} });
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      // Click the summary skill while GET /memory is pending
      findNodeByTestId(tree, `lmm-card-${skill.id}`).props.onClick();
      tree = reactHarness.renderTree(Page);

      // 1. While GET /memory is pending: Edit button is disabled, loading banner shown, programmatic click blocked
      const editBtnPending = findNodeByTestId(tree, "lmm-edit-btn");
      assert.equal(editBtnPending.props.disabled, true, "Edit must be disabled while truncated skill is loading");
      assert.ok(findNodeByTestId(tree, "lmm-hydration-loading"), "Loading banner must be displayed");
      editBtnPending.props.onClick();
      await flushMicrotasks(4);
      tree = reactHarness.renderTree(Page);
      assert.equal(findNodeByTestId(tree, "lmm-edit-form"), null, "Must never open edit form while loading");
      assert.equal(patchCount, 0, "Zero PATCH requests allowed while loading");

      // 2. When GET /memory fails (502): Error banner + Retry button shown, Edit STILL disabled & blocked!
      gateMode = "fail";
      (releasePendingGet as (() => void) | null)?.();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      assert.ok(findNodeByTestId(tree, "lmm-hydration-error"), "Hydration error banner must be displayed");
      const retryBtn = findNodeByTestId(tree, "lmm-retry-full-btn");
      assert.ok(retryBtn, "Retry loading full content button must be displayed");
      const editBtnFailed = findNodeByTestId(tree, "lmm-edit-btn");
      assert.equal(editBtnFailed.props.disabled, true, "Edit must stay disabled after GET failure");
      editBtnFailed.props.onClick();
      await flushMicrotasks(4);
      tree = reactHarness.renderTree(Page);
      assert.equal(findNodeByTestId(tree, "lmm-edit-form"), null, "Must never open edit form on truncated preview");
      assert.equal(patchCount, 0, "Zero PATCH requests allowed after GET failure");

      // 3. Retry succeeds with full untruncated SOP -> Edit unlocks & loads full content
      gateMode = "pass";
      retryBtn.props.onClick();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      assert.equal(findNodeByTestId(tree, "lmm-hydration-error"), null);
      assert.ok(collectText(findNodeByTestId(tree, "lmm-detail-content")).includes("UNTRUNCATED-FULL-SOP-TAIL-999"));
      const editBtnReady = findNodeByTestId(tree, "lmm-edit-btn");
      assert.equal(editBtnReady.props.disabled, false, "Edit must unlock once full SOP is hydrated");

      editBtnReady.props.onClick();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      const formContent = findNodeByTestId(tree, "lmm-form-content");
      assert.ok(formContent, "Edit form should open once full SOP is loaded");
      assert.ok(
        String(formContent.props.value).includes("UNTRUNCATED-FULL-SOP-TAIL-999"),
        "Editor textarea must contain full untruncated SOP",
      );
    } finally {
      reactHarness.unmount();
      host.dispose();
      await srv.close();
      store.close();
    }
  });
});
