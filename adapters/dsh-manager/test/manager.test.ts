import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import { startHttpServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import type { EmbeddingProvider } from "../../../src/embedding.ts";
import {
  apply,
  DEFAULT_MANAGER_SOURCE_SESSION,
  MANAGER_CONFIG_PATH,
  MANAGER_CONFIG_TEST_EMBEDDING_PATH,
  MANAGER_CONSOLIDATOR_PATH,
  MANAGER_CONSOLIDATOR_RUN_PATH,
  MANAGER_DOCTOR_COOLDOWNS_PATH,
  MANAGER_DOCTOR_PATH,
  MANAGER_HEALTH_PATH,
  MANAGER_MEMORIES_PATH,
  MANAGER_MEMORY_PATH,
  MANAGER_MEMORY_RESTORE_PATH,
  MANAGER_REINDEX_PATH,
  MANAGER_REVISIONS_PATH,
  MANAGER_REVISIONS_RECENT_PATH,
  MANAGER_SEARCH_PATH,
  MAX_CONSOLIDATOR_STATE_BYTES,
  normalizeUpstreamBaseUrl,
  parseStrictMemoryId,
  readBoundedTextFile,
  readConsolidatorStateResponse,
  resolveManagerConfig,
  resolveManagerConsolidatorStatePath,
  type DshConsolidatorServiceLike,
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
  consolidatorService?: DshConsolidatorServiceLike | null;
} = {}) {
  const routes = new Map<string, DshManagerFetchRouteDefinition>();
  let disposedRouteCount = 0;
  let admitCallCount = 0;
  let effectCleanup: (() => void | Promise<void>) | undefined;
  const hostShape = options.hostShape ?? "dsh-cordis-proxy";
  let consolidatorService: DshConsolidatorServiceLike | null | undefined =
    options.consolidatorService;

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
    // Matches real DSH 0.4.0-rc.1 Cordis HostConnectionService proxy:
    // `conn.admit` exists on the service, but calling it from a plugin that only
    // injects `["connection"]` throws because `this.authentication` is the
    // `connection:authentication` Cordis sub-service. DSH's `/api` carrier
    // already enforces trust + auth + owner-only admission before `route.fetch`.
    connection.admit = (_req: Request) => {
      admitCallCount++;
      throw new Error('cannot get property "connection:authentication" without inject');
    };
  }

  // Deliberately include sentinel properties to prove the manager NEVER touches them
  const forbiddenTouches: string[] = [];
  const ctx: DshManagerContextLike & Record<string, any> = {
    connection,
    get(name: string) {
      if (name === "connection") return connection;
      if (name === "litememConsolidator") return consolidatorService ?? undefined;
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
    setConsolidatorService(svc: DshConsolidatorServiceLike | null | undefined) {
      consolidatorService = svc;
    },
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
  options: {
    fetchImpl?: typeof globalThis.fetch;
    language?: string;
    setIntervalImpl?: typeof globalThis.setInterval;
    clearIntervalImpl?: typeof globalThis.clearInterval;
  } = {},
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
    setInterval: options.setIntervalImpl ?? globalThis.setInterval,
    clearInterval: options.clearIntervalImpl ?? globalThis.clearInterval,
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
  it("contains zero imports/references to adapters/dsh/, zero LLM tool/hook registrations, and valid DSH 0.4.0-rc.1 manifest", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(MANAGER_DIR, "package.json"), "utf8"));
    assert.equal(pkg.name, "@local/dsh-litemem-manager");
    assert.equal(pkg.exports["."], "./index.ts");
    assert.equal(pkg.exports["./client"], "./client.js");
    assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
    assert.equal(pkg.dsh.client.platform, "web");
    assert.ok(pkg.engines?.dsh, "engines.dsh must be declared");
    assert.match(pkg.engines.dsh, /^>=0\.4\.0/u, "engines.dsh must target DSH >=0.4.0");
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
    const host = apply(harness.ctx, {
      baseUrl: "http://127.0.0.1:1940",
      consolidatorStatePath: null,
    });
    assert.equal(harness.routes.size, 14);
    assert.deepEqual(harness.forbiddenTouches, []);

    // Teardown cleanly unregisters all 14 routes
    harness.runEffectCleanup();
    assert.equal(harness.routes.size, 0);
    assert.equal(harness.getDisposedRouteCount(), 14);
    host.dispose();
  });

  it("resolves consolidatorStatePath from explicit input, env override, XDG_DATA_HOME, or ~/.local/share", () => {
    assert.equal(resolveManagerConsolidatorStatePath(null, {}), null);
    assert.equal(resolveManagerConsolidatorStatePath("   ", {}), null);
    assert.equal(
      resolveManagerConsolidatorStatePath("/custom/state.json", {
        LITEMEM_CONSOLIDATOR_STATE_PATH: "/env/state.json",
      }),
      "/custom/state.json",
    );
    assert.equal(
      resolveManagerConsolidatorStatePath(undefined, {
        LITEMEM_CONSOLIDATOR_STATE_PATH: "/env/state.json",
      }),
      "/env/state.json",
    );
    assert.equal(
      resolveManagerConsolidatorStatePath(undefined, {
        LITEMEM_CONSOLIDATOR_STATE_PATH: "   ",
      }),
      null,
    );
    assert.equal(
      resolveManagerConsolidatorStatePath(undefined, {
        XDG_DATA_HOME: "/tmp/xdg-data",
      }),
      path.join("/tmp/xdg-data", "litemem", "consolidator-state.json"),
    );
    assert.equal(
      resolveManagerConsolidatorStatePath(undefined, {}),
      path.join(os.homedir(), ".local", "share", "litemem", "consolidator-state.json"),
    );
  });

  it("reads baseUrl and consolidator config from config.toml with [adapters.dsh] overrides and env precedence", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-manager-cfg-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cfgPath = path.join(dir, "config.toml");
    fs.writeFileSync(
      cfgPath,
      `
schema_version = 1

[server]
host = "127.0.0.1"
port = 2941

[consolidator]
enabled = true
state_path = "~/common-consolidator.json"
write_threshold = 24
min_interval_ms = 7200000
weekly_interval_ms = 345600000

[adapters.dsh.server]
url = "http://127.0.0.1:2942/"

[adapters.dsh.consolidator]
enabled = false
state_path = "~/dsh-consolidator.json"
write_threshold = 14
min_interval_ms = 1800000
weekly_interval_ms = 86400000

[adapters.codex.server]
url = "http://127.0.0.1:2943"

[adapters.codex.consolidator]
write_threshold = 99
`,
      { encoding: "utf8", mode: 0o600 },
    );

    // [adapters.dsh] beats common section and ignores [adapters.codex]
    const fromFile = resolveManagerConfig({}, { LITEMEM_CONFIG_PATH: cfgPath });
    assert.equal(fromFile.baseUrl, "http://127.0.0.1:2942");
    assert.equal(
      fromFile.consolidatorStatePath,
      path.join(os.homedir(), "dsh-consolidator.json"),
    );

    const stateFromFile = await readConsolidatorStateResponse(
      null,
      { LITEMEM_CONFIG_PATH: cfgPath },
      1234,
    );
    assert.equal(stateFromFile.auto_enabled, false);
    assert.equal(stateFromFile.write_threshold, 14);
    assert.equal(stateFromFile.min_interval_ms, 1800000);
    assert.equal(stateFromFile.weekly_interval_ms, 86400000);

    // Env vars beat config.toml
    const fromEnv = resolveManagerConfig(
      {},
      {
        LITEMEM_CONFIG_PATH: cfgPath,
        LITEMEM_URL: "http://127.0.0.1:2999/",
        LITEMEM_CONSOLIDATOR_STATE_PATH: "/env/consolidator.json",
      },
    );
    assert.equal(fromEnv.baseUrl, "http://127.0.0.1:2999");
    assert.equal(fromEnv.consolidatorStatePath, "/env/consolidator.json");

    const stateFromEnv = await readConsolidatorStateResponse(
      null,
      {
        LITEMEM_CONFIG_PATH: cfgPath,
        LITEMEM_AUTO_CONSOLIDATION: "true",
        LITEMEM_CONSOLIDATE_WRITE_THRESHOLD: "42",
        LITEMEM_CONSOLIDATE_MIN_INTERVAL_MS: "5000",
        LITEMEM_CONSOLIDATE_WEEKLY_INTERVAL_MS: "10000",
      },
      1234,
    );
    assert.equal(stateFromEnv.auto_enabled, true);
    assert.equal(stateFromEnv.write_threshold, 42);
    assert.equal(stateFromEnv.min_interval_ms, 5000);
    assert.equal(stateFromEnv.weekly_interval_ms, 10000);

    // Explicit input beats env
    const fromInput = resolveManagerConfig(
      { baseUrl: "http://127.0.0.1:3111", consolidatorStatePath: null, configPath: cfgPath },
      { LITEMEM_URL: "http://127.0.0.1:2999", LITEMEM_CONSOLIDATOR_STATE_PATH: "/env/state.json" },
    );
    assert.equal(fromInput.baseUrl, "http://127.0.0.1:3111");
    assert.equal(fromInput.consolidatorStatePath, null);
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
  it("aligns with DSH 0.4.0-rc.1 conn.fetch.register gateway auth (never calls conn.admit), enforces 405 guards on EVERY route, and proxies full CRUD/search/restore/revisions/doctor", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const harness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(harness.ctx, { baseUrl: srv.url, consolidatorStatePath: null });

    try {
      const allRoutes: Array<{ path: string; validMethod: string; wrongMethod: string; allow: string }> = [
        { path: MANAGER_HEALTH_PATH, validMethod: "GET", wrongMethod: "POST", allow: "GET" },
        { path: MANAGER_DOCTOR_PATH, validMethod: "GET", wrongMethod: "DELETE", allow: "GET" },
        { path: MANAGER_MEMORIES_PATH, validMethod: "GET", wrongMethod: "PUT", allow: "GET, POST" },
        { path: MANAGER_SEARCH_PATH, validMethod: "POST", wrongMethod: "GET", allow: "POST" },
        { path: MANAGER_MEMORY_PATH, validMethod: "GET", wrongMethod: "PUT", allow: "GET, PATCH, DELETE" },
        { path: MANAGER_MEMORY_RESTORE_PATH, validMethod: "POST", wrongMethod: "GET", allow: "POST" },
        { path: MANAGER_REVISIONS_PATH, validMethod: "GET", wrongMethod: "POST", allow: "GET" },
        { path: MANAGER_REVISIONS_RECENT_PATH, validMethod: "GET", wrongMethod: "POST", allow: "GET" },
        { path: MANAGER_CONSOLIDATOR_PATH, validMethod: "GET", wrongMethod: "POST", allow: "GET" },
        { path: MANAGER_CONSOLIDATOR_RUN_PATH, validMethod: "POST", wrongMethod: "GET", allow: "POST" },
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

  it("proxies GET /revisions/recent with strict validation, stamps default source_session='web-manager' on manual writes, and preserves explicit source_session", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const harness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(harness.ctx, { baseUrl: srv.url, consolidatorStatePath: null });

    try {
      // 1. Seed writes from 3 sources: session, consolidator, and web-manager (defaulted)
      await store.create({
        kind: "fact",
        scope: "global",
        title: "Session extracted fact",
        content: "Extracted from a user conversation.",
        source_session: "sess-alpha-1",
        reason: "session extraction",
        force: true,
      });

      await store.create({
        kind: "experience",
        scope: "global",
        title: "Consolidated experience",
        content: "Merged by global consolidator.",
        source_session: "litemem-consolidator-2026-04-01",
        reason: "auto consolidation",
        force: true,
      });

      // Manual create WITHOUT source_session -> defaults to "web-manager"
      const manualCreate = await harness.dispatch(MANAGER_MEMORIES_PATH, {
        method: "POST",
        body: {
          kind: "preference",
          scope: "global",
          title: "Manual web preference",
          content: "Created directly in Web Manager.",
          force: true,
        },
      });
      assert.equal(manualCreate.status, 200);
      const manualMem = manualCreate.data.memory;
      assert.equal(manualMem.source_session, DEFAULT_MANAGER_SOURCE_SESSION);

      // Manual PATCH without source_session -> revision stamped "web-manager"
      const manualPatch = await harness.dispatch(MANAGER_MEMORY_PATH, {
        method: "PATCH",
        query: `id=${encodeURIComponent(manualMem.id)}`,
        body: {
          content: "Updated directly in Web Manager.",
          expected_updated_at: manualMem.updated_at,
          reason: "manual edit",
        },
      });
      assert.equal(manualPatch.status, 200);

      // Manual DELETE without source_session -> revision stamped "web-manager"
      const manualDelete = await harness.dispatch(MANAGER_MEMORY_PATH, {
        method: "DELETE",
        query: `id=${encodeURIComponent(manualMem.id)}`,
        body: {
          expected_updated_at: manualPatch.data.memory.updated_at,
          reason: "manual delete",
        },
      });
      assert.equal(manualDelete.status, 200);

      const afterDel = (
        await harness.dispatch(MANAGER_MEMORY_PATH, { query: `id=${encodeURIComponent(manualMem.id)}` })
      ).data.memory;

      // Manual RESTORE without source_session -> revision stamped "web-manager"
      const manualRestore = await harness.dispatch(MANAGER_MEMORY_RESTORE_PATH, {
        method: "POST",
        query: `id=${encodeURIComponent(manualMem.id)}`,
        body: {
          expected_updated_at: afterDel.updated_at,
          reason: "manual restore",
        },
      });
      assert.equal(manualRestore.status, 200);

      // Explicit source_session MUST be preserved when caller passes one
      const explicitCreate = await harness.dispatch(MANAGER_MEMORIES_PATH, {
        method: "POST",
        body: {
          kind: "fact",
          scope: "global",
          title: "Explicit session fact",
          content: "Created with explicit source_session.",
          source_session: "custom-caller-session-99",
          force: true,
        },
      });
      assert.equal(explicitCreate.status, 200);
      assert.equal(explicitCreate.data.memory.source_session, "custom-caller-session-99");

      // Verify all manual lifecycle revisions carry source_session === "web-manager"
      const manualRevs = await harness.dispatch(MANAGER_REVISIONS_PATH, {
        query: `memoryId=${encodeURIComponent(manualMem.id)}`,
      });
      assert.equal(manualRevs.status, 200);
      assert.equal(manualRevs.data.items.length, 4);
      assert.ok(manualRevs.data.items.every((r: any) => r.source_session === "web-manager"));

      // 2. Query /revisions/recent with source & action & source_session & pagination
      const allRecent = await harness.dispatch(MANAGER_REVISIONS_RECENT_PATH);
      assert.equal(allRecent.status, 200);
      assert.equal(allRecent.data.total, 7);
      assert.equal(allRecent.data.items.length, 7);

      const managerOnly = await harness.dispatch(MANAGER_REVISIONS_RECENT_PATH, {
        query: "source=manager",
      });
      assert.equal(managerOnly.status, 200);
      assert.equal(managerOnly.data.total, 4);
      assert.ok(managerOnly.data.items.every((r: any) => r.source_session === "web-manager"));

      const consolidatorOnly = await harness.dispatch(MANAGER_REVISIONS_RECENT_PATH, {
        query: "source=consolidator",
      });
      assert.equal(consolidatorOnly.status, 200);
      assert.equal(consolidatorOnly.data.total, 1);
      assert.equal(consolidatorOnly.data.items[0].source_session, "litemem-consolidator-2026-04-01");

      const sessionOnly = await harness.dispatch(MANAGER_REVISIONS_RECENT_PATH, {
        query: "source=session",
      });
      assert.equal(sessionOnly.status, 200);
      assert.equal(sessionOnly.data.total, 2);

      const deleteOnly = await harness.dispatch(MANAGER_REVISIONS_RECENT_PATH, {
        query: "action=delete",
      });
      assert.equal(deleteOnly.status, 200);
      assert.equal(deleteOnly.data.total, 1);
      assert.equal(deleteOnly.data.items[0].action, "delete");

      const bySession = await harness.dispatch(MANAGER_REVISIONS_RECENT_PATH, {
        query: "source_session=custom-caller-session-99",
      });
      assert.equal(bySession.status, 200);
      assert.equal(bySession.data.total, 1);
      assert.equal(bySession.data.items[0].memory_title, "Explicit session fact");

      // Limit > 200 clamps cleanly to 200; pagination offset works
      const clamped = await harness.dispatch(MANAGER_REVISIONS_RECENT_PATH, {
        query: "limit=500&offset=2",
      });
      assert.equal(clamped.status, 200);
      assert.equal(clamped.data.limit, 200);
      assert.equal(clamped.data.offset, 2);
      assert.equal(clamped.data.items.length, 5);

      // 3. Strict validation rejects bad action/source/source_session/limit/offset
      for (const badQuery of [
        "action=bogus",
        "source=unknown",
        `source_session=${"a".repeat(257)}`,
        "source_session=bad%00null",
        "source_session=bad%0Anewline",
        "limit=0",
        "limit=-1",
        "limit=1e20",
        "offset=-1",
        "offset=99999999999999999999",
      ]) {
        const res = await harness.dispatch(MANAGER_REVISIONS_RECENT_PATH, { query: badQuery });
        assert.equal(res.status, 400, `Expected 400 for query: ${badQuery}`);
      }
    } finally {
      host.dispose();
      await srv.close();
      store.close();
    }
  });

  it("handles GET /consolidator across missing file, legacy v1 lastSummary-only, full history (>50 capped), malformed JSON, oversized (>2 MiB), and env thresholds", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-mgr-cons-"));
    const missingPath = path.join(tmpDir, "does-not-exist.json");
    const legacyPath = path.join(tmpDir, "legacy-v1.json");
    const fullPath = path.join(tmpDir, "full-history.json");
    const malformedPath = path.join(tmpDir, "malformed.json");
    const oversizedPath = path.join(tmpDir, "oversized.json");

    const sampleRun = (idx: number, extra: Record<string, unknown> = {}) => ({
      status: "completed",
      trigger: idx % 2 === 0 ? "auto_threshold" : "auto_weekly",
      sourceSession: `litemem-consolidator-2026-04-${String((idx % 28) + 1).padStart(2, "0")}`,
      startedAt: 1_740_000_000_000 + idx * 1000,
      finishedAt: 1_740_000_005_000 + idx * 1000,
      clustersPresented: 2,
      createdIds: [],
      updatedIds: [`mem_${idx}`],
      supersededIds: [],
      deletedIds: [],
      writesUsed: 1,
      deletesUsed: 0,
      guardrailRejections: 0,
      toolCallsExecuted: 3,
      summary: `Run #${idx} summary`,
      ...extra,
    });

    try {
      // 1. Missing file -> 200 graceful empty state, never 500
      const missingHarness = createMockManagerContext({ hostShape: "dsh-cordis-proxy" });
      const missingHost = apply(missingHarness.ctx, {
        baseUrl: "http://127.0.0.1:1940",
        consolidatorStatePath: missingPath,
      });
      try {
        const res = await missingHarness.dispatch(MANAGER_CONSOLIDATOR_PATH);
        assert.equal(res.status, 200);
        assert.equal(res.data.ok, true);
        assert.equal(res.data.exists, false);
        assert.equal(res.data.malformed, false);
        assert.equal(res.data.last_run_at, 0);
        assert.equal(res.data.last_doctor_at, 0);
        assert.equal(res.data.writes_since_last_run, 0);
        assert.equal(res.data.last_summary, null);
        assert.deepEqual(res.data.history, []);
        assert.equal(res.data.write_threshold, 20);
        assert.equal(res.data.min_interval_ms, 24 * 3_600_000);
        assert.equal(res.data.weekly_interval_ms, 7 * 24 * 3_600_000);
        assert.equal(typeof res.data.now, "number");
      } finally {
        missingHost.dispose();
      }

      // 2. Legacy v1 file with lastSummary only (no history array) -> synthesizes history: [lastSummary]
      const legacySummary = sampleRun(1, { status: "noop_clean", summary: "Legacy clean check" });
      fs.writeFileSync(
        legacyPath,
        JSON.stringify({
          version: 1,
          lastRunAt: 1_740_000_005_000,
          lastDoctorAt: 1_740_000_005_000,
          writesSinceLastRun: 7,
          lastSummary: legacySummary,
        }),
        "utf8",
      );
      const legacyHarness = createMockManagerContext({ hostShape: "dsh-cordis-proxy" });
      const legacyHost = apply(legacyHarness.ctx, {
        baseUrl: "http://127.0.0.1:1940",
        consolidatorStatePath: legacyPath,
      });
      try {
        const res = await legacyHarness.dispatch(MANAGER_CONSOLIDATOR_PATH);
        assert.equal(res.status, 200);
        assert.equal(res.data.exists, true);
        assert.equal(res.data.malformed, false);
        assert.equal(res.data.writes_since_last_run, 7);
        assert.equal(res.data.history.length, 1);
        assert.equal(res.data.history[0].summary, "Legacy clean check");
        assert.equal(res.data.last_summary.status, "noop_clean");
      } finally {
        legacyHost.dispose();
      }

      // 3. Full history array (>50 entries capped at 50, invalid entries skipped)
      const manyRuns: unknown[] = [];
      for (let i = 0; i < 60; i++) {
        manyRuns.push(sampleRun(i));
      }
      manyRuns.splice(2, 0, { invalid: true }, "not-an-object", null);
      fs.writeFileSync(
        fullPath,
        JSON.stringify({
          version: 1,
          lastRunAt: 1_740_000_060_000,
          lastDoctorAt: 1_740_000_060_000,
          writesSinceLastRun: 14,
          lastSummary: sampleRun(0),
          history: manyRuns,
        }),
        "utf8",
      );
      const fullHarness = createMockManagerContext({ hostShape: "dsh-cordis-proxy" });
      const fullHost = apply(fullHarness.ctx, {
        baseUrl: "http://127.0.0.1:1940",
        consolidatorStatePath: fullPath,
      });
      try {
        const res = await fullHarness.dispatch(MANAGER_CONSOLIDATOR_PATH);
        assert.equal(res.status, 200);
        assert.equal(res.data.exists, true);
        assert.equal(res.data.malformed, false);
        assert.equal(res.data.history.length, 50);
        assert.equal(res.data.history[0].summary, "Run #0 summary");
        assert.equal(res.data.history[49].summary, "Run #49 summary");
      } finally {
        fullHost.dispose();
      }

      // 4. Malformed JSON -> 200 malformed=true, never 500
      fs.writeFileSync(malformedPath, "{not valid json", "utf8");
      const malformedRes = await readConsolidatorStateResponse(malformedPath, {}, 1_740_000_999_000);
      assert.equal(malformedRes.ok, true);
      assert.equal(malformedRes.exists, true);
      assert.equal(malformedRes.malformed, true);
      assert.deepEqual(malformedRes.history, []);

      // 5. Oversized file (>2 MiB) -> 200 malformed=true, never 500
      fs.writeFileSync(oversizedPath, "x".repeat(2 * 1024 * 1024 + 64), "utf8");
      const oversizedRes = await readConsolidatorStateResponse(oversizedPath, {}, 1_740_000_999_000);
      assert.equal(oversizedRes.ok, true);
      assert.equal(oversizedRes.exists, true);
      assert.equal(oversizedRes.malformed, true);
      assert.deepEqual(oversizedRes.history, []);

      // 6. Custom env thresholds respected
      const customEnvRes = await readConsolidatorStateResponse(
        legacyPath,
        {
          LITEMEM_AUTO_CONSOLIDATION: "false",
          LITEMEM_CONSOLIDATE_WRITE_THRESHOLD: "35",
          LITEMEM_CONSOLIDATE_MIN_INTERVAL_MS: "3600000",
          LITEMEM_CONSOLIDATE_WEEKLY_INTERVAL_MS: "172800000",
        },
        1_740_000_999_000,
      );
      assert.equal(customEnvRes.auto_enabled, false);
      assert.equal(customEnvRes.write_threshold, 35);
      assert.equal(customEnvRes.min_interval_ms, 3_600_000);
      assert.equal(customEnvRes.weekly_interval_ms, 172_800_000);
      assert.equal(customEnvRes.now, 1_740_000_999_000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("A3 regression: reads consolidator-state.json via a single opened handle with exact 2 MiB boundary enforcement (no path stat/readFile TOCTOU)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-mgr-a3-"));
    const exactSmallPath = path.join(tmpDir, "exact-small.json");
    const overSmallPath = path.join(tmpDir, "over-small.json");
    const exact2MiBPath = path.join(tmpDir, "exact-2mib.json");
    const over2MiBPath = path.join(tmpDir, "over-2mib.json");

    try {
      // 1. Exact boundary & +1 byte checks on readBoundedTextFile
      fs.writeFileSync(exactSmallPath, "a".repeat(128), "utf8");
      fs.writeFileSync(overSmallPath, "a".repeat(129), "utf8");
      const okSmall = await readBoundedTextFile(exactSmallPath, 128);
      assert.equal(okSmall.kind, "ok");
      if (okSmall.kind === "ok") assert.equal(okSmall.text.length, 128);
      const bigSmall = await readBoundedTextFile(overSmallPath, 128);
      assert.equal(bigSmall.kind, "oversized");

      // Non-regular file (directory) returns missing cleanly
      const dirRes = await readBoundedTextFile(tmpDir, 128);
      assert.equal(dirRes.kind, "missing");

      // 2. Exact 2 MiB valid JSON passes, 2 MiB + 1 byte is rejected as malformed/oversized
      const prefix = '{"version":1,"lastRunAt":1000,"lastDoctorAt":1000,"writesSinceLastRun":5,"lastSummary":null,"history":[],"pad":"';
      const suffix = '"}';
      const padLen = MAX_CONSOLIDATOR_STATE_BYTES - Buffer.byteLength(prefix + suffix, "utf8");
      assert.ok(padLen > 0);
      fs.writeFileSync(exact2MiBPath, prefix + "x".repeat(padLen) + suffix, "utf8");
      fs.writeFileSync(over2MiBPath, prefix + "x".repeat(padLen + 1) + suffix, "utf8");
      assert.equal(fs.statSync(exact2MiBPath).size, MAX_CONSOLIDATOR_STATE_BYTES);
      assert.equal(fs.statSync(over2MiBPath).size, MAX_CONSOLIDATOR_STATE_BYTES + 1);

      // Spy on fs.promises.stat & fs.promises.readFile to prove single-handle open+fstat+read is used
      const origStat = fs.promises.stat;
      const origReadFile = fs.promises.readFile;
      let pathStatCalls = 0;
      let pathReadFileCalls = 0;
      (fs.promises as any).stat = (...args: any[]) => {
        pathStatCalls++;
        return (origStat as any)(...args);
      };
      (fs.promises as any).readFile = (...args: any[]) => {
        pathReadFileCalls++;
        return (origReadFile as any)(...args);
      };
      try {
        const exactRes = await readConsolidatorStateResponse(exact2MiBPath, {}, 1_740_000_000_000);
        assert.equal(exactRes.ok, true);
        assert.equal(exactRes.exists, true);
        assert.equal(exactRes.malformed, false);
        assert.equal(exactRes.writes_since_last_run, 5);

        const overRes = await readConsolidatorStateResponse(over2MiBPath, {}, 1_740_000_000_000);
        assert.equal(overRes.ok, true);
        assert.equal(overRes.exists, true);
        assert.equal(overRes.malformed, true);
        assert.deepEqual(overRes.history, []);

        assert.equal(pathStatCalls, 0, "Must never call path-based fs.promises.stat");
        assert.equal(pathReadFileCalls, 0, "Must never call unbounded fs.promises.readFile");
      } finally {
        (fs.promises as any).stat = origStat;
        (fs.promises as any).readFile = origReadFile;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. client.js Web UI Panel Component & Slot Registration Tests
// ---------------------------------------------------------------------------

describe("@local/dsh-litemem-manager: client.js slots, i18n, and interactive Web UI", () => {
  it("registers DSH 0.4.0-rc.1 sidebar.panellist + main keyed slot, switches ZH/EN locale, and cleans up on teardown", () => {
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
        getLocale: () => currentLocaleSnapshot,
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
    const host = apply(hostHarness.ctx, { baseUrl: srv.url, consolidatorStatePath: null });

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
      store.config.skillAssetsDir,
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
      assert.ok(enText.includes("Activity Logs"));
      enHarness.unmount();
    } finally {
      reactHarness.unmount();
      host.dispose();
      await srv.close();
      store.close();
    }
  });

  it("renders Doctor consolidator status banner and full Activity Logs tab (run history, error banner, ID chip jump, source_session filter, action/source pills, snapshot toggle, ZH/EN)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-ui-logs-"));
    const statePath = path.join(tmpDir, "consolidator-state.json");

    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const hostHarness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(hostHarness.ctx, { baseUrl: srv.url, consolidatorStatePath: statePath });

    // Seed real memories across all 3 write sources
    const consMem = (
      await store.create({
        kind: "skill",
        scope: "global",
        title: "Consolidated Release SOP",
        content: "Merged skill content from consolidator.",
        source_session: "litemem-consolidator-2026-04-10",
        reason: "merged near-duplicates",
        pinned: true,
        force: true,
      })
    ).memory!;
    await store.update({
      id: consMem.id,
      content: "Merged skill content v2 from consolidator.",
      source_session: "litemem-consolidator-2026-04-10",
      reason: "refined step 2",
    });

    const deletedMem = (
      await store.create({
        kind: "fact",
        scope: "global",
        title: "Obsolete Temp Port Fact",
        content: "Old staging port was 9999.",
        source_session: "sess-user-7",
        reason: "captured during chat",
        force: true,
      })
    ).memory!;
    await store.delete({
      id: deletedMem.id,
      source_session: "litemem-consolidator-2026-04-10",
      reason: "pruned stale fact",
    });

    // Manual write via Host route (defaults source_session to "web-manager")
    const manualRes = await hostHarness.dispatch(MANAGER_MEMORIES_PATH, {
      method: "POST",
      body: {
        kind: "preference",
        scope: "global",
        title: "Prefer concise logs",
        content: "Keep log summaries compact and actionable.",
        reason: "manual preference",
        force: true,
      },
    });
    assert.equal(manualRes.status, 200);

    const nowMs = Date.now();
    const run1 = {
      status: "completed",
      trigger: "auto_threshold",
      sourceSession: "litemem-consolidator-2026-04-10",
      startedAt: nowMs - 3_600_000,
      finishedAt: nowMs - 3_600_000 + 12_400,
      clustersPresented: 3,
      createdIds: [consMem.id],
      updatedIds: [],
      supersededIds: [],
      deletedIds: [deletedMem.id],
      writesUsed: 2,
      deletesUsed: 1,
      guardrailRejections: 1,
      toolCallsExecuted: 5,
      cooledCount: 2,
      summary: "Consolidated duplicate SOP and pruned 1 stale fact.",
    };
    const run2 = {
      status: "error",
      trigger: "auto_weekly",
      sourceSession: "litemem-consolidator-2026-04-03",
      startedAt: nowMs - 7 * 86_400_000,
      finishedAt: nowMs - 7 * 86_400_000 + 60_000,
      clustersPresented: 2,
      createdIds: [],
      updatedIds: [],
      supersededIds: [],
      deletedIds: [],
      writesUsed: 0,
      deletesUsed: 0,
      guardrailRejections: 0,
      toolCallsExecuted: 1,
      summary: "Consolidation aborted on timeout.",
      error: "LLM stream timed out after 60000ms",
    };
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        lastRunAt: run1.finishedAt,
        lastDoctorAt: run1.finishedAt,
        writesSinceLastRun: 8,
        lastSummary: run1,
        history: [run1, run2],
      }),
      "utf8",
    );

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
      let tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      // 1. Switch to Doctor tab -> verify compact consolidator status banner + 1-click button to Logs tab
      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      const banner = findNodeByTestId(tree, "lmm-doctor-consolidator-banner");
      assert.ok(banner, "Doctor tab must render compact consolidator status banner");
      const bannerText = collectText(banner);
      assert.ok(bannerText.includes("最近一次自动体检 / 整理状态"));
      assert.ok(bannerText.includes("写入计数 8 / 20"));
      assert.ok(bannerText.includes("Consolidated duplicate SOP and pruned 1 stale fact."));

      // Click 1-click button to jump to Activity Logs tab
      findNodeByTestId(tree, "lmm-doctor-to-logs-btn").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      const logsView = findNodeByTestId(tree, "lmm-logs-view");
      assert.ok(logsView, "Clicking banner CTA must open Activity Logs tab");
      const logsText = collectText(logsView);
      assert.ok(logsText.includes("体检与自动整理状态 & 运行日志"));
      assert.ok(logsText.includes("近期记忆写入日志"));
      assert.ok(logsText.includes("写入计数 8 / 20"));
      assert.ok(logsText.includes("60.0s"), "Should display formatted 60.0s duration");
      assert.ok(logsText.includes("LLM stream timed out after 60000ms"), "Should display error banner");
      assert.ok(findNodeByTestId(tree, "lmm-run-error-1"), "Error run must render error box");
      assert.equal(collectText(findNodeByTestId(tree, "lmm-run-cooled-0")), "冷却 2 组");
      assert.equal(findNodeByTestId(tree, "lmm-run-cooled-1"), null);

      // 2. Click "查看本次写入明细" on run 0 -> filters Section 2 by run.sourceSession
      findNodeByTestId(tree, "lmm-run-filter-0").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      const sessionPill = findNodeByTestId(tree, "lmm-log-session-pill");
      assert.ok(sessionPill, "Active source_session filter pill must appear");
      assert.ok(collectText(sessionPill).includes("litemem-consolidator-2026-04-10"));
      const filteredListText = collectText(findNodeByTestId(tree, "lmm-recent-writes-list"));
      assert.ok(filteredListText.includes("Consolidated Release SOP"));
      assert.equal(filteredListText.includes("Prefer concise logs"), false);

      // Clear session filter -> all writes return
      findNodeByTestId(tree, "lmm-log-session-clear").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.equal(findNodeByTestId(tree, "lmm-log-session-pill"), null);
      assert.ok(collectText(findNodeByTestId(tree, "lmm-recent-writes-list")).includes("Prefer concise logs"));

      // 3. Source pill filter ("面板手动" -> only web-manager writes)
      findNodeByTestId(tree, "lmm-log-source-manager").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      const mgrText = collectText(findNodeByTestId(tree, "lmm-recent-writes-list"));
      assert.ok(mgrText.includes("Prefer concise logs"));
      assert.equal(mgrText.includes("Consolidated Release SOP"), false);

      // 4. Reset source to all + Action pill filter ("更新") -> test expandable prev_snapshot toggle
      findNodeByTestId(tree, "lmm-log-source-all").props.onClick();
      findNodeByTestId(tree, "lmm-log-action-update").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      const updateList = findNodeByTestId(tree, "lmm-recent-writes-list");
      const updateRevRow = Array.isArray(updateList.props.children)
        ? updateList.props.children[0]
        : updateList.props.children;
      const updateRevId = String(updateRevRow.props["data-testid"]).replace("lmm-write-row-", "");
      const snapToggle = findNodeByTestId(tree, `lmm-write-snap-toggle-${updateRevId}`);
      assert.ok(snapToggle, "Update write row must offer prev_snapshot toggle");
      snapToggle.props.onClick();
      tree = reactHarness.renderTree(Page);
      const snapPre = findNodeByTestId(tree, `lmm-write-snap-${updateRevId}`);
      assert.ok(snapPre, "Clicking toggle must reveal prev_snapshot preview");
      assert.ok(collectText(snapPre).includes("Merged skill content from consolidator."));

      // 5. Clicking a run history ID chip jumps directly to that memory detail
      findNodeByTestId(tree, `lmm-run-chip-${consMem.id}`).props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.equal(collectText(findNodeByTestId(tree, "lmm-detail-title")), "Consolidated Release SOP");

      // 6. Jump back to Logs -> filter deleted -> click deleted memory title -> opens Trash tab with live detail
      findNodeByTestId(tree, "lmm-tab-logs").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      findNodeByTestId(tree, "lmm-log-action-delete").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      const delList = findNodeByTestId(tree, "lmm-recent-writes-list");
      const delRow = Array.isArray(delList.props.children)
        ? delList.props.children[0]
        : delList.props.children;
      const delRevId = String(delRow.props["data-testid"]).replace("lmm-write-row-", "");
      findNodeByTestId(tree, `lmm-write-jump-${delRevId}`).props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.equal(collectText(findNodeByTestId(tree, "lmm-detail-title")), "Obsolete Temp Port Fact");
      assert.ok(findNodeByTestId(tree, "lmm-restore-btn"), "Deleted memory should open in Trash with Restore button");

      // 7. English i18n on Activity Logs tab & Doctor banner
      const enHarness = createReactTestHarness();
      const { mod: enMod } = loadManagerClientModule(enHarness.ReactStub, {
        fetchImpl: bridgedFetch as typeof globalThis.fetch,
        language: "en-US",
      });
      let enTree = enHarness.renderTree(enMod.MemoryManagerPage);
      await flushMicrotasks();
      enTree = enHarness.renderTree(enMod.MemoryManagerPage);
      findNodeByTestId(enTree, "lmm-tab-doctor").props.onClick();
      enTree = enHarness.renderTree(enMod.MemoryManagerPage);
      await flushMicrotasks();
      enTree = enHarness.renderTree(enMod.MemoryManagerPage);
      assert.ok(collectText(enTree).includes("Latest Auto Health-Check & Consolidation"));
      assert.ok(collectText(enTree).includes("View Activity Logs →"));

      findNodeByTestId(enTree, "lmm-tab-logs").props.onClick();
      enTree = enHarness.renderTree(enMod.MemoryManagerPage);
      await flushMicrotasks();
      enTree = enHarness.renderTree(enMod.MemoryManagerPage);
      const enLogsText = collectText(enTree);
      assert.ok(enLogsText.includes("Health-Check & Consolidation Logs"));
      assert.ok(enLogsText.includes("Recent Memory Writes"));
      assert.ok(enLogsText.includes("Filter writes"));
      assert.ok(enLogsText.includes("Cooled 2"), "EN run card with cooledCount > 0 must display Cooled N badge");
      assert.equal(findNodeByTestId(enTree, "lmm-run-cooled-1"), null, "Run card with cooledCount === 0 must omit Cooled badge");
      enHarness.unmount();
    } finally {
      reactHarness.unmount();
      host.dispose();
      await srv.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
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
    const host = apply(hostHarness.ctx, { baseUrl: srv.url, consolidatorStatePath: null });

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

  it("Auditor A1 regression: sequenced consolidator loader prevents an older slow Doctor response from overwriting a newer Logs response", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const hostHarness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(hostHarness.ctx, { baseUrl: srv.url, consolidatorStatePath: null });

    let consolidatorCallNum = 0;
    let releaseSlowDoctorConsolidator: (() => void) | null = null;
    const nowMs = Date.now();

    const makeConsolidatorPayload = (writes: number, summaryText: string) => ({
      ok: true,
      state_path: "/tmp/mock-consolidator.json",
      exists: true,
      malformed: false,
      auto_enabled: true,
      last_run_at: nowMs - 60_000,
      last_doctor_at: nowMs - 60_000,
      writes_since_last_run: writes,
      last_summary: {
        status: "completed",
        trigger: "auto_threshold",
        sourceSession: "litemem-consolidator-2026-04-15",
        startedAt: nowMs - 70_000,
        finishedAt: nowMs - 60_000,
        clustersPresented: 1,
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        writesUsed: 1,
        deletesUsed: 0,
        guardrailRejections: 0,
        toolCallsExecuted: 2,
        summary: summaryText,
      },
      history: [
        {
          status: "completed",
          trigger: "auto_threshold",
          sourceSession: "litemem-consolidator-2026-04-15",
          startedAt: nowMs - 70_000,
          finishedAt: nowMs - 60_000,
          clustersPresented: 1,
          createdIds: [],
          updatedIds: [],
          supersededIds: [],
          deletedIds: [],
          writesUsed: 1,
          deletesUsed: 0,
          guardrailRejections: 0,
          toolCallsExecuted: 2,
          summary: summaryText,
        },
      ],
      write_threshold: 20,
      min_interval_ms: 86_400_000,
      weekly_interval_ms: 604_800_000,
      now: nowMs,
    });

    const controlledFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const urlStr =
        typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      const parsed = new URL(urlStr, "http://127.0.0.1:3000");

      if (parsed.pathname === MANAGER_CONSOLIDATOR_PATH) {
        const callId = ++consolidatorCallNum;
        if (callId === 1) {
          // Initial mount call
          return new Response(JSON.stringify(makeConsolidatorPayload(1, "INITIAL-MOUNT-RUN")), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (callId === 2) {
          // Slow Doctor tab call — intentionally held until AFTER Logs tab call #3 completes!
          await new Promise<void>((resolve) => {
            releaseSlowDoctorConsolidator = resolve;
          });
          return new Response(
            JSON.stringify(makeConsolidatorPayload(3, "STALE-DOCTOR-CONSOLIDATOR-RESPONSE")),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        // Newer Logs tab call #3 — resolves immediately!
        return new Response(
          JSON.stringify(makeConsolidatorPayload(19, "FRESH-LOGS-CONSOLIDATOR-RESPONSE")),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      const route = hostHarness.routes.get(parsed.pathname);
      assert.ok(route, `Unexpected fetch to unregistered route: ${parsed.pathname}`);
      return route.fetch(new Request(parsed.toString(), init));
    };

    const reactHarness = createReactTestHarness();
    const { mod } = loadManagerClientModule(reactHarness.ReactStub, {
      fetchImpl: controlledFetch as typeof globalThis.fetch,
      language: "zh-CN",
    });
    const Page = mod.MemoryManagerPage;

    try {
      // 1. Initial mount (consumes call #1)
      let tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      // 2. Click Doctor tab -> starts slow consolidator call #2
      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks(2);
      assert.ok(releaseSlowDoctorConsolidator, "Slow Doctor consolidator request must be in-flight");

      // 3. Before Doctor call #2 finishes, switch to Logs tab -> fires fast consolidator call #3
      findNodeByTestId(tree, "lmm-tab-logs").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      const logsTextBefore = collectText(findNodeByTestId(tree, "lmm-logs-view"));
      assert.ok(logsTextBefore.includes("FRESH-LOGS-CONSOLIDATOR-RESPONSE"));
      assert.ok(logsTextBefore.includes("写入计数 19 / 20"));

      // 4. Now resolve the older Doctor call #2 out-of-order -> MUST be ignored!
      (releaseSlowDoctorConsolidator as (() => void) | null)?.();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      const logsTextAfter = collectText(findNodeByTestId(tree, "lmm-logs-view"));
      assert.ok(
        logsTextAfter.includes("FRESH-LOGS-CONSOLIDATOR-RESPONSE"),
        "Newer Logs consolidator response must win",
      );
      assert.ok(logsTextAfter.includes("写入计数 19 / 20"));
      assert.equal(
        logsTextAfter.includes("STALE-DOCTOR-CONSOLIDATOR-RESPONSE"),
        false,
        "Older late Doctor consolidator response must never overwrite newer Logs state",
      );
    } finally {
      reactHarness.unmount();
      host.dispose();
      await srv.close();
      store.close();
    }
  });

  it("Auditor A2 regression: clears stale rows/total on failed Logs filter fetch and isolates in-flight errors across tab switches", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const hostHarness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(hostHarness.ctx, { baseUrl: srv.url, consolidatorStatePath: null });

    await store.create({
      kind: "fact",
      scope: "global",
      title: "A2 Stale Row Sentinel Fact",
      content: "Must disappear when subsequent filter fetch fails.",
      source_session: "web-manager",
      force: true,
    });

    let recentMode: "pass" | "fail-502" | "hold-then-fail" = "pass";
    let releasePendingRecentFail: (() => void) | null = null;
    let doctorHealthMode: "pass" | "hold-then-fail" = "pass";
    let releasePendingDoctorFail: (() => void) | null = null;

    const controlledFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const urlStr =
        typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      const parsed = new URL(urlStr, "http://127.0.0.1:3000");

      if (parsed.pathname === MANAGER_REVISIONS_RECENT_PATH) {
        if (recentMode === "fail-502") {
          return new Response(
            JSON.stringify({ ok: false, error: "UPSTREAM_UNAVAILABLE", message: "Simulated Logs 502" }),
            { status: 502, headers: { "content-type": "application/json" } },
          );
        }
        if (recentMode === "hold-then-fail") {
          await new Promise<void>((resolve) => {
            releasePendingRecentFail = resolve;
          });
          return new Response(
            JSON.stringify({ ok: false, error: "UPSTREAM_UNAVAILABLE", message: "Late Logs 502 leak" }),
            { status: 502, headers: { "content-type": "application/json" } },
          );
        }
      }

      if (parsed.pathname === MANAGER_HEALTH_PATH && doctorHealthMode === "hold-then-fail") {
        await new Promise<void>((resolve) => {
          releasePendingDoctorFail = resolve;
        });
        return new Response(
          JSON.stringify({ ok: false, error: "UPSTREAM_UNAVAILABLE", message: "Late Doctor 502 leak" }),
          { status: 502, headers: { "content-type": "application/json" } },
        );
      }

      const route = hostHarness.routes.get(parsed.pathname);
      assert.ok(route, `Unexpected fetch to unregistered route: ${parsed.pathname}`);
      return route.fetch(new Request(parsed.toString(), init));
    };

    const reactHarness = createReactTestHarness();
    const { mod } = loadManagerClientModule(reactHarness.ReactStub, {
      fetchImpl: controlledFetch as typeof globalThis.fetch,
      language: "zh-CN",
    });
    const Page = mod.MemoryManagerPage;

    try {
      let tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      // 1. Open Logs tab -> loads 1 real write row
      findNodeByTestId(tree, "lmm-tab-logs").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.ok(collectText(findNodeByTestId(tree, "lmm-recent-writes-list")).includes("A2 Stale Row Sentinel Fact"));
      assert.ok(collectText(findNodeByTestId(tree, "lmm-writes-pagination")).includes("共 1 条"));

      // 2. Fail next filter fetch -> MUST clear stale rows AND reset total to 0 alongside error banner
      recentMode = "fail-502";
      findNodeByTestId(tree, "lmm-log-action-delete").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      const errBanner = findNodeByTestId(tree, "lmm-error");
      assert.ok(errBanner, "Error banner must be displayed on failed Logs filter fetch");
      assert.ok(collectText(errBanner).includes("Simulated Logs 502"));
      const failedListText = collectText(findNodeByTestId(tree, "lmm-recent-writes-list"));
      assert.equal(
        failedListText.includes("A2 Stale Row Sentinel Fact"),
        false,
        "Stale rows from previous filter must be cleared on failure",
      );
      assert.ok(
        collectText(findNodeByTestId(tree, "lmm-writes-pagination")).includes("共 0 条"),
        "Stale total must be reset to 0 on failure",
      );

      // 3. Switching tabs clears existing tab-local error banner immediately
      recentMode = "pass";
      findNodeByTestId(tree, "lmm-tab-active").props.onClick();
      tree = reactHarness.renderTree(Page);
      assert.equal(findNodeByTestId(tree, "lmm-error"), null, "Tab switch must clear prior tab error banner");
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      // 4. Switch to Logs with an in-flight request that will fail, then leave Logs for Doctor BEFORE it fails
      recentMode = "hold-then-fail";
      findNodeByTestId(tree, "lmm-tab-logs").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks(2);
      assert.ok(releasePendingRecentFail, "Pending Logs request must be in-flight");

      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      // Now let the stale Logs request fail -> MUST NOT leak onto Doctor tab!
      (releasePendingRecentFail as (() => void) | null)?.();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.equal(
        findNodeByTestId(tree, "lmm-error"),
        null,
        "Late Logs failure after leaving Logs tab must not leak onto Doctor tab",
      );

      // 5. Same check in reverse: slow failing Doctor request invalidated when leaving Doctor for Active tab
      findNodeByTestId(tree, "lmm-tab-active").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      doctorHealthMode = "hold-then-fail";
      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks(2);
      assert.ok(releasePendingDoctorFail, "Pending Doctor request must be in-flight");

      doctorHealthMode = "pass";
      findNodeByTestId(tree, "lmm-tab-active").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      (releasePendingDoctorFail as (() => void) | null)?.();
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.equal(
        findNodeByTestId(tree, "lmm-error"),
        null,
        "Late Doctor failure after leaving Doctor tab must not leak onto Active tab",
      );
    } finally {
      reactHarness.unmount();
      host.dispose();
      await srv.close();
      store.close();
    }
  });

  it("validates and proxies POST & DELETE /api/local/litemem-manager/doctor/cooldowns (400/405, single & batch, default source=manual)", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-mgr-cd-"));
    const statePath = path.join(tmpDir, "consolidator-state.json");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        lastRunAt: 1_740_000_005_000,
        lastDoctorAt: 1_740_000_005_000,
        writesSinceLastRun: 4,
        lastSummary: {
          status: "completed",
          trigger: "auto_threshold",
          sourceSession: "litemem-consolidator-2026-04-16",
          startedAt: 1_740_000_000_000,
          finishedAt: 1_740_000_005_000,
          clustersPresented: 3,
          createdIds: [],
          updatedIds: [],
          supersededIds: [],
          deletedIds: [],
          writesUsed: 0,
          deletesUsed: 0,
          guardrailRejections: 0,
          toolCallsExecuted: 2,
          cooledCount: 3,
          summary: "Cooled 3 intentionally skipped clusters.",
        },
      }),
      "utf8",
    );

    const harness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(harness.ctx, { baseUrl: srv.url, consolidatorStatePath: statePath });

    try {
      // Consolidator state preserves cooledCount
      const consRes = await harness.dispatch(MANAGER_CONSOLIDATOR_PATH);
      assert.equal(consRes.status, 200);
      assert.equal(consRes.data.last_summary.cooledCount, 3);
      assert.equal(consRes.data.history[0].cooledCount, 3);

      // 405 on unsupported methods
      const getMethod = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, { method: "GET" });
      assert.equal(getMethod.status, 405);
      assert.equal(getMethod.headers.get("allow"), "POST, DELETE");

      const patchMethod = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "PATCH",
        body: {},
      });
      assert.equal(patchMethod.status, 405);

      // Use a path Doctor can inspect even when HOME is temporary.
      const missingScriptPath = path.join(
        store.config.skillAssetsDir,
        ".litemem-nonexistent-manager-cd-test",
        "run.sh",
      );
      await store.create({
        kind: "fact",
        scope: "global",
        title: "Missing script path fact",
        content: `Run ${missingScriptPath} to check health.`,
        force: true,
      });

      const docBefore = await harness.dispatch(MANAGER_DOCTOR_PATH);
      assert.equal(docBefore.status, 200);
      assert.equal(docBefore.data.dead_path_candidates.length, 1);
      const realFp: string = docBefore.data.dead_path_candidates[0].fingerprint;
      assert.ok(realFp.length > 0);

      // POST validation rejections (400)
      const unknownKey = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "POST",
        body: { fingerprint: realFp, category: "dead_path", evil: true },
      });
      assert.equal(unknownKey.status, 400);

      const bothShapes = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "POST",
        body: {
          fingerprint: realFp,
          category: "dead_path",
          items: [{ fingerprint: realFp, category: "dead_path" }],
        },
      });
      assert.equal(bothShapes.status, 400);

      const emptyItems = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "POST",
        body: { items: [] },
      });
      assert.equal(emptyItems.status, 400);

      const tooManyItems = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "POST",
        body: {
          items: Array.from({ length: 51 }, (_, i) => ({
            fingerprint: `fp-${i}`,
            category: "dead_path",
          })),
        },
      });
      assert.equal(tooManyItems.status, 400);

      const longFp = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "POST",
        body: { fingerprint: "x".repeat(513), category: "dead_path" },
      });
      assert.equal(longFp.status, 400);

      const badCat = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "POST",
        body: { fingerprint: realFp, category: "unknown_category" },
      });
      assert.equal(badCat.status, 400);

      const badSource = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "POST",
        body: { fingerprint: realFp, category: "dead_path", source: "bot" },
      });
      assert.equal(badSource.status, 400);

      const longReason = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "POST",
        body: { fingerprint: realFp, category: "dead_path", reason: "r".repeat(501) },
      });
      assert.equal(longReason.status, 400);

      const badTtl = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "POST",
        body: { fingerprint: realFp, category: "dead_path", ttl_ms: -100 },
      });
      assert.equal(badTtl.status, 400);

      // POST single object without source -> defaults to "manual" and suppresses candidate in GET /doctor
      const postSingle = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "POST",
        body: {
          fingerprint: realFp,
          category: "dead_path",
          reason: "Verified intentional path placeholder",
        },
      });
      assert.equal(postSingle.status, 200);
      assert.equal(postSingle.data.recorded, 1);
      assert.equal(postSingle.data.items[0].source, "manual");
      assert.equal(postSingle.data.items[0].reason, "Verified intentional path placeholder");

      const docSuppressed = await harness.dispatch(MANAGER_DOCTOR_PATH);
      assert.equal(docSuppressed.status, 200);
      assert.equal(docSuppressed.data.dead_path_candidates.length, 0);
      assert.equal(docSuppressed.data.suppressed_count, 1);
      assert.equal(docSuppressed.data.suppressed_candidates[0].fingerprint, realFp);

      // POST batch items with explicit source & ttl_ms
      const postBatch = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "POST",
        body: {
          items: [
            {
              fingerprint: "extra-fp-1",
              category: "near_duplicate",
              source: "consolidator",
              reason: "Distinct topics",
              ttl_ms: 86_400_000,
            },
            {
              fingerprint: "extra-fp-2",
              category: "cold_stale_fact",
              ttl_ms: 86_400_000,
            },
          ],
        },
      });
      assert.equal(postBatch.status, 200);
      assert.equal(postBatch.data.recorded, 2);
      assert.equal(postBatch.data.items[0].source, "consolidator");
      assert.equal(postBatch.data.items[1].source, "manual");

      // DELETE validation rejections (400)
      const delBadKey = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "DELETE",
        body: { fingerprint: realFp, extra: 1 },
      });
      assert.equal(delBadKey.status, 400);

      const delBoth = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "DELETE",
        body: { fingerprint: realFp, fingerprints: [realFp] },
      });
      assert.equal(delBoth.status, 400);

      const delNeither = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "DELETE",
        body: {},
      });
      assert.equal(delNeither.status, 400);

      const delEmptyArr = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "DELETE",
        body: { fingerprints: [] },
      });
      assert.equal(delEmptyArr.status, 400);

      const delTooMany = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "DELETE",
        body: { fingerprints: Array.from({ length: 51 }, (_, i) => `fp-${i}`) },
      });
      assert.equal(delTooMany.status, 400);

      // DELETE single fingerprint -> restores candidate in GET /doctor
      const delSingle = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "DELETE",
        body: { fingerprint: realFp },
      });
      assert.equal(delSingle.status, 200);
      assert.equal(delSingle.data.deleted, 1);

      const docRestored = await harness.dispatch(MANAGER_DOCTOR_PATH);
      assert.equal(docRestored.status, 200);
      assert.equal(docRestored.data.suppressed_count, 0);
      assert.equal(docRestored.data.dead_path_candidates.length, 1);

      // DELETE batch fingerprints
      const delBatch = await harness.dispatch(MANAGER_DOCTOR_COOLDOWNS_PATH, {
        method: "DELETE",
        body: { fingerprints: ["extra-fp-1", "extra-fp-2"] },
      });
      assert.equal(delBatch.status, 200);
      assert.equal(delBatch.data.deleted, 2);
    } finally {
      host.dispose();
      await srv.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders Doctor Snooze 30d on all candidate categories, collapsible Cooled drawer with Restore (ZH & EN), and guards same-tab clicks", async () => {
    const store = new MemoryStore({
      config: {
        dbPath: ":memory:",
        embedding: { enabled: true, model: "test-embed-v1" },
      },
      embeddingProvider: createDeterministicEmbeddingProvider(),
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const hostHarness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(hostHarness.ctx, { baseUrl: srv.url, consolidatorStatePath: null });

    const zhHarness = createReactTestHarness();

    try {
      // Seed real near-duplicate pair + dead-path candidate in SQLite
      const dupA = (
        await store.create({
          kind: "preference",
          scope: "global",
          title: "Strict TypeScript checks A",
          content: "Always enforce TypeScript strict null checks in tsconfig.",
          force: true,
        })
      ).memory!;
      const dupB = (
        await store.create({
          kind: "preference",
          scope: "global",
          title: "Strict TypeScript checks B",
          content: "Always enable TypeScript strict mode across all packages.",
          force: true,
        })
      ).memory!;
      const missingDeployPath = path.join(
        store.config.skillAssetsDir,
        ".litemem-nonexistent-ui-cooldown-test",
        "deploy.sh",
      );
      const deadMem = (
        await store.create({
          kind: "fact",
          scope: "global",
          title: "Legacy deploy path note",
          content: `Check ${missingDeployPath} before release.`,
          force: true,
        })
      ).memory!;

      // Seed 3 similar experiences (>= 600 chars) to trigger a real skill_promotion cluster
      const longExpPad = "Verify staging deploy release SOP steps carefully. ".repeat(6);
      for (let i = 1; i <= 3; i++) {
        await store.create({
          kind: "experience",
          scope: "global",
          title: `Deploy release SOP lesson ${i}`,
          content: `Step ${i}: ${longExpPad}`,
          force: true,
        });
      }

      // Seed an unpinned fact and backdate last_confirmed_at by 120d to trigger a real cold_stale_fact
      const staleFact = (
        await store.create({
          kind: "fact",
          scope: "global",
          title: "Ancient staging port note",
          content: "Old staging port was 8123.",
          force: true,
        })
      ).memory!;
      const oldTs = Date.now() - 120 * 86_400_000;
      (store as any).db
        .prepare("UPDATE memories SET created_at = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
        .run(oldTs, oldTs, oldTs, staleFact.id);

      // Pre-record one consolidator auto-cooldown on the preference near-duplicate cluster so both source badges render!
      const initialDoctor = await store.doctor();
      const prefNearDup = initialDoctor.near_duplicate_clusters.find((c) => c.kind === "preference");
      assert.ok(prefNearDup, "Preference near-duplicate cluster must be present");
      assert.ok(initialDoctor.skill_promotion_clusters.length >= 1, "Skill promotion cluster must be present");
      assert.equal(initialDoctor.dead_path_candidates.length, 1);
      assert.equal(initialDoctor.cold_stale_facts.length, 1);
      const nearDupFp = prefNearDup.fingerprint;
      const deadPathFp = initialDoctor.dead_path_candidates[0]!.fingerprint;
      store.recordDoctorCooldowns([
        {
          fingerprint: nearDupFp,
          category: "near_duplicate",
          source: "consolidator",
          reason: "Reviewed and kept distinct",
        },
      ]);

      let holdLogsOnce = false;
      let releaseLogsFetch: (() => void) | null = null;
      let recentFetchCount = 0;
      let holdPostCooldownOnce = false;
      let releasePostCooldown: (() => void) | null = null;

      const controlledFetch = async (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        const urlStr =
          typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
        const parsed = new URL(urlStr, "http://127.0.0.1:3000");
        const method = (init?.method ?? "GET").toUpperCase();

        if (parsed.pathname === MANAGER_DOCTOR_COOLDOWNS_PATH && method === "POST" && holdPostCooldownOnce) {
          holdPostCooldownOnce = false;
          await new Promise<void>((resolve) => {
            releasePostCooldown = resolve;
          });
        }

        if (parsed.pathname === MANAGER_REVISIONS_RECENT_PATH) {
          recentFetchCount++;
          if (holdLogsOnce) {
            holdLogsOnce = false;
            await new Promise<void>((resolve) => {
              releaseLogsFetch = resolve;
            });
          }
        }

        const route = hostHarness.routes.get(parsed.pathname);
        assert.ok(route, `Unexpected fetch to unregistered route: ${parsed.pathname}`);
        return route.fetch(new Request(parsed.toString(), init));
      };

      const { mod: zhMod } = loadManagerClientModule(zhHarness.ReactStub, {
        fetchImpl: controlledFetch as typeof globalThis.fetch,
        language: "zh-CN",
      });

      let tree = zhHarness.renderTree(zhMod.MemoryManagerPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(zhMod.MemoryManagerPage);

      // 1. Open Doctor tab -> sees 1 active dead_path candidate with Snooze 30d + 1 auto-cooled cluster
      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = zhHarness.renderTree(zhMod.MemoryManagerPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(zhMod.MemoryManagerPage);

      const doctorView = findNodeByTestId(tree, "lmm-doctor-view");
      assert.ok(doctorView);
      const cooledPill = findNodeByTestId(tree, "lmm-doctor-cooled-pill");
      assert.ok(cooledPill, "Doctor header must show subtle cooled pill when suppressed_count > 0");
      assert.equal(collectText(cooledPill), "已冷却 1 项");

      // Collapsible section starts collapsed
      assert.ok(findNodeByTestId(tree, "lmm-doctor-cooled-section"));
      assert.equal(findNodeByTestId(tree, "lmm-doctor-cooled-list"), null);

      // Active candidate cards across ALL 4 categories render Snooze 30d button
      assert.ok(findNodeByTestId(tree, "lmm-doctor-snooze-near-dup-0"), "Near-dup card must render Snooze 30d");
      assert.ok(findNodeByTestId(tree, "lmm-doctor-snooze-skill-promote-0"), "Skill-promote card must render Snooze 30d");
      assert.ok(findNodeByTestId(tree, "lmm-doctor-snooze-cold-stale-0"), "Cold-stale-fact card must render Snooze 30d");
      const snoozeBtn = findNodeByTestId(tree, "lmm-doctor-snooze-dead-path-0");
      assert.ok(snoozeBtn, "Dead-path card must render Snooze 30d button");
      assert.equal(collectText(snoozeBtn), "忽略 30 天");
      assert.equal(snoozeBtn.props["data-fingerprint"], deadPathFp);

      // Click Snooze 30d with held POST -> verifies disabled state while in-flight, then reloads Doctor
      holdPostCooldownOnce = true;
      snoozeBtn.props.onClick();
      tree = zhHarness.renderTree(zhMod.MemoryManagerPage);
      await flushMicrotasks(2);
      assert.ok(releasePostCooldown, "POST /doctor/cooldowns must be in-flight");
      const busySnoozeBtn = findNodeByTestId(tree, "lmm-doctor-snooze-dead-path-0");
      assert.equal(busySnoozeBtn.props.disabled, true, "Snooze button must be disabled while in-flight");
      assert.equal(collectText(busySnoozeBtn), "处理中…");

      (releasePostCooldown as (() => void) | null)?.();
      await flushMicrotasks();
      tree = zhHarness.renderTree(zhMod.MemoryManagerPage);

      assert.ok(collectText(findNodeByTestId(tree, "lmm-notice")).includes("已忽略 30 天"));
      assert.equal(findNodeByTestId(tree, "lmm-doctor-snooze-dead-path-0"), null);
      assert.equal(collectText(findNodeByTestId(tree, "lmm-doctor-cooled-pill")), "已冷却 2 项");
      assert.ok(
        collectText(findNodeByTestId(tree, "lmm-doctor-cooled-toggle")).includes("审阅冷却中 (2 项)"),
      );

      // Expand cooled drawer -> shows both auto-skipped and manual-snoozed entries with jump links & Restore
      findNodeByTestId(tree, "lmm-doctor-cooled-toggle").props.onClick();
      tree = zhHarness.renderTree(zhMod.MemoryManagerPage);
      const cooledList = findNodeByTestId(tree, "lmm-doctor-cooled-list");
      assert.ok(cooledList, "Clicking toggle must expand cooled drawer");
      const cooledText = collectText(cooledList);
      assert.ok(cooledText.includes("近重复簇"));
      assert.ok(cooledText.includes("失效路径"));
      assert.ok(cooledText.includes("自动整理跳过"));
      assert.ok(cooledText.includes("手动忽略"));
      assert.ok(cooledText.includes("Reviewed and kept distinct"));
      assert.ok(cooledText.includes("Snoozed from Web Manager"));
      assert.ok(cooledText.includes("Strict TypeScript checks A"));
      assert.ok(cooledText.includes("Legacy deploy path note"));
      assert.ok(findNodeByTestId(tree, `lmm-cooled-jump-${dupA.id}`));
      assert.ok(findNodeByTestId(tree, `lmm-cooled-jump-${dupB.id}`));
      assert.ok(findNodeByTestId(tree, `lmm-cooled-jump-${deadMem.id}`));

      // Verify EN i18n renders cleanly for the same cooled state (before restoring)
      const enHarness = createReactTestHarness();
      const { mod: enMod } = loadManagerClientModule(enHarness.ReactStub, {
        fetchImpl: controlledFetch as typeof globalThis.fetch,
        language: "en-US",
      });
      try {
        let enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        await flushMicrotasks();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        findNodeByTestId(enTree, "lmm-tab-doctor").props.onClick();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        await flushMicrotasks();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        assert.equal(collectText(findNodeByTestId(enTree, "lmm-doctor-cooled-pill")), "2 cooled");
        assert.ok(
          collectText(findNodeByTestId(enTree, "lmm-doctor-cooled-toggle")).includes(
            "Under Review Cooldown (2)",
          ),
        );
        findNodeByTestId(enTree, "lmm-doctor-cooled-toggle").props.onClick();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        const enCooledText = collectText(findNodeByTestId(enTree, "lmm-doctor-cooled-list"));
        assert.ok(enCooledText.includes("Auto-skipped"));
        assert.ok(enCooledText.includes("Manual snooze"));
        assert.ok(enCooledText.includes("Restore"));
      } finally {
        enHarness.unmount();
      }

      // Click Restore on the dead_path entry -> restores it back to active Doctor section!
      const restoreDeadBtn = findNodeByTestId(tree, "lmm-cooled-restore-1");
      assert.ok(restoreDeadBtn);
      assert.equal(collectText(restoreDeadBtn), "解除冷却");
      restoreDeadBtn.props.onClick();
      tree = zhHarness.renderTree(zhMod.MemoryManagerPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(zhMod.MemoryManagerPage);

      assert.ok(collectText(findNodeByTestId(tree, "lmm-notice")).includes("已解除冷却"));
      assert.equal(collectText(findNodeByTestId(tree, "lmm-doctor-cooled-pill")), "已冷却 1 项");
      assert.ok(
        findNodeByTestId(tree, "lmm-doctor-snooze-dead-path-0"),
        "Restored dead-path candidate must reappear in active Doctor section",
      );

      // Same-tab click guard: hold in-flight Logs fetch, re-click Logs tab, release -> data MUST still land!
      holdLogsOnce = true;
      const beforeCount = recentFetchCount;
      findNodeByTestId(tree, "lmm-tab-logs").props.onClick();
      tree = zhHarness.renderTree(zhMod.MemoryManagerPage);
      await flushMicrotasks(2);
      assert.ok(releaseLogsFetch, "Logs request should be in-flight");
      assert.equal(recentFetchCount, beforeCount + 1);

      // Re-click the already-selected Logs tab -> MUST be a no-op (does not invalidate in-flight fetch)
      findNodeByTestId(tree, "lmm-tab-logs").props.onClick();
      tree = zhHarness.renderTree(zhMod.MemoryManagerPage);
      assert.equal(recentFetchCount, beforeCount + 1, "Same-tab click must not trigger duplicate fetch");

      (releaseLogsFetch as (() => void) | null)?.();
      await flushMicrotasks();
      tree = zhHarness.renderTree(zhMod.MemoryManagerPage);
      const writesText = collectText(findNodeByTestId(tree, "lmm-recent-writes-list"));
      assert.ok(
        writesText.includes("Legacy deploy path note"),
        "In-flight Logs response must render cleanly after same-tab click",
      );
    } finally {
      zhHarness.unmount();
      host.dispose();
      await srv.close();
      store.close();
    }
  });

  it("Auditor F4 regression: retains Doctor cooldown refresh across rapid tab navigation without cross-tab notice/error leaks or stuck busy state", async () => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const hostHarness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(hostHarness.ctx, { baseUrl: srv.url, consolidatorStatePath: null });
    const reactHarness = createReactTestHarness();

    try {
      const missingPath = path.join(
        store.config.skillAssetsDir,
        ".litemem-nonexistent-f4-rapid-nav",
        "check.sh",
      );
      await store.create({
        kind: "fact",
        scope: "global",
        title: "F4 Rapid Nav Dead Path",
        content: `Run ${missingPath} for verification.`,
        force: true,
      });

      let holdCooldownMode: "none" | "hold-pass" | "hold-502" = "none";
      let releaseCooldownReq: (() => void) | null = null;
      let doctorFetchCount = 0;

      const controlledFetch = async (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        const urlStr =
          typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
        const parsed = new URL(urlStr, "http://127.0.0.1:3000");
        const method = (init?.method ?? "GET").toUpperCase();

        if (parsed.pathname === MANAGER_DOCTOR_PATH && method === "GET") {
          doctorFetchCount++;
        }

        if (
          parsed.pathname === MANAGER_DOCTOR_COOLDOWNS_PATH &&
          (method === "POST" || method === "DELETE") &&
          holdCooldownMode !== "none"
        ) {
          const mode = holdCooldownMode;
          holdCooldownMode = "none";
          await new Promise<void>((resolve) => {
            releaseCooldownReq = resolve;
          });
          if (mode === "hold-502") {
            return new Response(
              JSON.stringify({ ok: false, error: "UPSTREAM_UNAVAILABLE", message: "Simulated F4 502" }),
              { status: 502, headers: { "content-type": "application/json" } },
            );
          }
        }

        const route = hostHarness.routes.get(parsed.pathname);
        assert.ok(route, `Unexpected fetch to unregistered route: ${parsed.pathname}`);
        return route.fetch(new Request(parsed.toString(), init));
      };

      const { mod } = loadManagerClientModule(reactHarness.ReactStub, {
        fetchImpl: controlledFetch as typeof globalThis.fetch,
        language: "zh-CN",
      });
      const Page = mod.MemoryManagerPage;

      // Initial mount -> open Doctor tab
      let tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      assert.ok(findNodeByTestId(tree, "lmm-doctor-snooze-dead-path-0"));

      // Case 1: Snooze 30d -> switch to Logs while POST is pending -> POST resolves while on Logs
      // -> NO notice/error leaks onto Logs -> switch back to Doctor -> fresh GET /doctor renders snoozed state
      holdCooldownMode = "hold-pass";
      releaseCooldownReq = null;
      findNodeByTestId(tree, "lmm-doctor-snooze-dead-path-0").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks(2);
      assert.ok(releaseCooldownReq, "POST /doctor/cooldowns must be in-flight");

      findNodeByTestId(tree, "lmm-tab-logs").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      (releaseCooldownReq as (() => void) | null)?.();
      releaseCooldownReq = null;
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      assert.equal(findNodeByTestId(tree, "lmm-notice"), null, "Must not leak Doctor notice onto Logs tab");
      assert.equal(findNodeByTestId(tree, "lmm-error"), null, "Must not leak Doctor error onto Logs tab");

      const docCountBeforeReturn = doctorFetchCount;
      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      assert.ok(doctorFetchCount > docCountBeforeReturn, "Returning to Doctor must fetch fresh GET /doctor");
      assert.equal(
        findNodeByTestId(tree, "lmm-doctor-snooze-dead-path-0"),
        null,
        "Snoozed candidate must not reappear as stale pre-mutation state",
      );
      assert.equal(collectText(findNodeByTestId(tree, "lmm-doctor-cooled-pill")), "已冷却 1 项");

      // Case 2: Expand cooled drawer -> click Restore -> switch to Logs -> switch BACK to Doctor BEFORE DELETE resolves
      // (return-to-Doctor GET /doctor fetches stale pre-mutation state) -> DELETE resolves -> Doctor MUST reload fresh restored state!
      findNodeByTestId(tree, "lmm-doctor-cooled-toggle").props.onClick();
      tree = reactHarness.renderTree(Page);
      const restoreBtn = findNodeByTestId(tree, "lmm-cooled-restore-0");
      assert.ok(restoreBtn);
      assert.equal(restoreBtn.props.disabled, false, "Busy state must not be stuck after tab switch");

      holdCooldownMode = "hold-pass";
      releaseCooldownReq = null;
      restoreBtn.props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks(2);
      assert.ok(releaseCooldownReq, "DELETE /doctor/cooldowns must be in-flight");

      // Leave Doctor -> Logs -> return to Doctor BEFORE DELETE resolves
      findNodeByTestId(tree, "lmm-tab-logs").props.onClick();
      tree = reactHarness.renderTree(Page);
      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      // Still pre-mutation stale state because DELETE hasn't resolved yet
      assert.equal(collectText(findNodeByTestId(tree, "lmm-doctor-cooled-pill")), "已冷却 1 项");

      // Now DELETE resolves while back on Doctor -> MUST trigger post-mutation reload & clear stale view!
      (releaseCooldownReq as (() => void) | null)?.();
      releaseCooldownReq = null;
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      assert.equal(findNodeByTestId(tree, "lmm-doctor-cooled-pill"), null, "Post-mutation Doctor reload must clear cooled pill");
      const restoredSnoozeBtn = findNodeByTestId(tree, "lmm-doctor-snooze-dead-path-0");
      assert.ok(restoredSnoozeBtn, "Restored candidate must immediately reappear on Doctor tab");
      assert.equal(restoredSnoozeBtn.props.disabled, false, "Busy state must clear cleanly after completion");

      // Case 3: Trigger Snooze 30d -> switch to Active tab -> POST fails (502) -> NO error leaks onto Active tab
      holdCooldownMode = "hold-502";
      releaseCooldownReq = null;
      restoredSnoozeBtn.props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks(2);
      assert.ok(releaseCooldownReq, "Failing POST /doctor/cooldowns must be in-flight");

      findNodeByTestId(tree, "lmm-tab-active").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      (releaseCooldownReq as (() => void) | null)?.();
      releaseCooldownReq = null;
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);

      assert.equal(findNodeByTestId(tree, "lmm-error"), null, "Failed Doctor mutation must not leak error onto Active tab");
      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = reactHarness.renderTree(Page);
      await flushMicrotasks();
      tree = reactHarness.renderTree(Page);
      const snoozeAfterFail = findNodeByTestId(tree, "lmm-doctor-snooze-dead-path-0");
      assert.ok(snoozeAfterFail);
      assert.equal(snoozeAfterFail.props.disabled, false, "Busy state must not be stuck after off-tab failure");
    } finally {
      reactHarness.unmount();
      host.dispose();
      await srv.close();
      store.close();
    }
  });

  it("enriches GET /consolidator with can_trigger/running/active_started_at and handles POST /consolidator/run (405, 503 unavailable, 202 accepted, 409 already running, 503 NO_LLM_ROUTE)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-mgr-cons-run-"));
    const statePath = path.join(tmpDir, "consolidator-state.json");
    const harness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(harness.ctx, {
      baseUrl: "http://127.0.0.1:1940",
      consolidatorStatePath: statePath,
    });

    try {
      // 1. 405 Method Not Allowed on GET / DELETE
      const getMethod = await harness.dispatch(MANAGER_CONSOLIDATOR_RUN_PATH, { method: "GET" });
      assert.equal(getMethod.status, 405);
      assert.equal(getMethod.headers.get("allow"), "POST");
      const delMethod = await harness.dispatch(MANAGER_CONSOLIDATOR_RUN_PATH, { method: "DELETE" });
      assert.equal(delMethod.status, 405);
      assert.equal(delMethod.headers.get("allow"), "POST");

      // 2. Without litememConsolidator service -> GET /consolidator reports can_trigger=false, POST -> 503 CONSOLIDATOR_UNAVAILABLE
      const consNoSvc = await harness.dispatch(MANAGER_CONSOLIDATOR_PATH);
      assert.equal(consNoSvc.status, 200);
      assert.equal(consNoSvc.data.ok, true);
      assert.equal(consNoSvc.data.can_trigger, false);
      assert.equal(consNoSvc.data.running, false);
      assert.equal(consNoSvc.data.active_started_at, null);

      const runNoSvc = await harness.dispatch(MANAGER_CONSOLIDATOR_RUN_PATH, { method: "POST" });
      assert.equal(runNoSvc.status, 503);
      assert.equal(runNoSvc.data.ok, false);
      assert.equal(runNoSvc.data.error, "CONSOLIDATOR_UNAVAILABLE");
      assert.equal(runNoSvc.data.running, false);
      assert.ok(String(runNoSvc.data.message).includes("@local/dsh-litemem-memory"));

      // 3. With litememConsolidator service -> idle -> 202 accepted -> running -> 409 ALREADY_RUNNING -> finish -> idle -> 503 NO_LLM_ROUTE
      let isRunning = false;
      let activeStartedAt: number | null = null;
      let nextMode: "accept" | "no-llm-route" = "accept";

      harness.setConsolidatorService({
        isRunning: () => isRunning,
        getActiveStartedAt: () => activeStartedAt,
        triggerManualRun: () => {
          if (isRunning) {
            return {
              accepted: false,
              alreadyRunning: true,
              running: true,
              startedAt: activeStartedAt,
            };
          }
          if (nextMode === "no-llm-route") {
            return {
              accepted: false,
              alreadyRunning: false,
              running: false,
              startedAt: null,
              error: "NO_LLM_ROUTE",
              message: "No default LLM model configured yet",
            };
          }
          isRunning = true;
          activeStartedAt = 1_750_000_123_456;
          return {
            accepted: true,
            alreadyRunning: false,
            running: true,
            startedAt: activeStartedAt,
          };
        },
      });

      const consIdle = await harness.dispatch(MANAGER_CONSOLIDATOR_PATH);
      assert.equal(consIdle.status, 200);
      assert.equal(consIdle.data.can_trigger, true);
      assert.equal(consIdle.data.running, false);
      assert.equal(consIdle.data.active_started_at, null);

      // Accepted -> 202
      const runAccepted = await harness.dispatch(MANAGER_CONSOLIDATOR_RUN_PATH, { method: "POST" });
      assert.equal(runAccepted.status, 202);
      assert.equal(runAccepted.data.ok, true);
      assert.equal(runAccepted.data.accepted, true);
      assert.equal(runAccepted.data.already_running, false);
      assert.equal(runAccepted.data.running, true);
      assert.equal(runAccepted.data.started_at, 1_750_000_123_456);

      // While running -> GET /consolidator reflects running=true and active_started_at
      const consRunning = await harness.dispatch(MANAGER_CONSOLIDATOR_PATH);
      assert.equal(consRunning.status, 200);
      assert.equal(consRunning.data.can_trigger, true);
      assert.equal(consRunning.data.running, true);
      assert.equal(consRunning.data.active_started_at, 1_750_000_123_456);

      // Concurrent trigger -> 409 ALREADY_RUNNING
      const runConflict = await harness.dispatch(MANAGER_CONSOLIDATOR_RUN_PATH, { method: "POST" });
      assert.equal(runConflict.status, 409);
      assert.equal(runConflict.data.ok, false);
      assert.equal(runConflict.data.error, "ALREADY_RUNNING");
      assert.equal(runConflict.data.accepted, false);
      assert.equal(runConflict.data.already_running, true);
      assert.equal(runConflict.data.running, true);
      assert.equal(runConflict.data.started_at, 1_750_000_123_456);

      // Finish run -> NO_LLM_ROUTE -> 503
      isRunning = false;
      activeStartedAt = null;
      nextMode = "no-llm-route";
      const runNoRoute = await harness.dispatch(MANAGER_CONSOLIDATOR_RUN_PATH, { method: "POST" });
      assert.equal(runNoRoute.status, 503);
      assert.equal(runNoRoute.data.ok, false);
      assert.equal(runNoRoute.data.error, "NO_LLM_ROUTE");
      assert.equal(runNoRoute.data.accepted, false);
      assert.equal(runNoRoute.data.already_running, false);
      assert.equal(runNoRoute.data.running, false);
      assert.equal(runNoRoute.data.message, "No default LLM model configured yet");
      assert.equal(harness.getAdmitCallCount(), 0);
    } finally {
      host.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders Run Consolidation UI on Doctor & Logs (ZH & EN), enforces disabled tooltip when !can_trigger, polls every 2500ms with overlap guard, and auto-reloads on completion without cross-tab leakage", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-ui-cons-run-"));
    const statePath = path.join(tmpDir, "consolidator-state.json");
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const hostHarness = createMockManagerContext({ hostShape: "dsh-cordis-proxy", useCordisInject: true });
    const host = apply(hostHarness.ctx, { baseUrl: srv.url, consolidatorStatePath: statePath });

    // Seed one memory so Doctor & Logs have real data
    await store.create({
      kind: "experience",
      scope: "global",
      title: "Manual Consolidate UI Seed",
      content: "Initial seed record for manual consolidation UI test.",
      source_session: "sess-seed-1",
      force: true,
    });

    const writeStateFile = (summary: Record<string, unknown> | null) => {
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          lastRunAt: summary ? (summary["finishedAt"] as number) : 0,
          lastDoctorAt: summary ? (summary["finishedAt"] as number) : 0,
          writesSinceLastRun: 0,
          lastSummary: summary,
          history: summary ? [summary] : [],
        }),
        "utf8",
      );
    };

    // Fake interval registry for deterministic 2500ms polling & overlap assertions
    const createFakeTimers = () => {
      let nextId = 1;
      const active = new Map<number, { fn: () => void; ms: number }>();
      let clearedCount = 0;
      const setIntervalImpl = ((fn: () => void, ms: number) => {
        const id = nextId++;
        active.set(id, { fn, ms });
        return id as unknown as ReturnType<typeof setInterval>;
      }) as typeof globalThis.setInterval;
      const clearIntervalImpl = ((id: any) => {
        if (active.delete(Number(id))) clearedCount++;
      }) as typeof globalThis.clearInterval;
      return {
        active,
        getClearedCount: () => clearedCount,
        setIntervalImpl,
        clearIntervalImpl,
        tickAll() {
          for (const entry of [...active.values()]) {
            entry.fn();
          }
        },
      };
    };

    let doctorFetchCount = 0;
    let recentWritesFetchCount = 0;
    let consolidatorFetchCount = 0;
    let holdConsolidatorOnce = false;
    let releaseConsolidatorFetch: (() => void) | null = null;
    let holdRunOnce = false;
    let releaseRunFetch: (() => void) | null = null;

    const controlledFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const urlStr =
        typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      const parsed = new URL(urlStr, "http://127.0.0.1:3000");
      const method = (init?.method ?? "GET").toUpperCase();

      if (parsed.pathname === MANAGER_DOCTOR_PATH && method === "GET") doctorFetchCount++;
      if (parsed.pathname === MANAGER_REVISIONS_RECENT_PATH && method === "GET") recentWritesFetchCount++;
      if (parsed.pathname === MANAGER_CONSOLIDATOR_PATH && method === "GET") {
        consolidatorFetchCount++;
        if (holdConsolidatorOnce) {
          holdConsolidatorOnce = false;
          await new Promise<void>((resolve) => {
            releaseConsolidatorFetch = resolve;
          });
        }
      }
      if (parsed.pathname === MANAGER_CONSOLIDATOR_RUN_PATH && method === "POST" && holdRunOnce) {
        holdRunOnce = false;
        await new Promise<void>((resolve) => {
          releaseRunFetch = resolve;
        });
      }

      const route = hostHarness.routes.get(parsed.pathname);
      assert.ok(route, `Unexpected fetch to unregistered route: ${parsed.pathname}`);
      return route.fetch(new Request(parsed.toString(), init));
    };

    const zhHarness = createReactTestHarness();
    const zhTimers = createFakeTimers();

    try {
      // -----------------------------------------------------------------------
      // A. Without litememConsolidator (!can_trigger): disabled with ZH tooltip
      // -----------------------------------------------------------------------
      const { mod: zhMod } = loadManagerClientModule(zhHarness.ReactStub, {
        fetchImpl: controlledFetch as typeof globalThis.fetch,
        language: "zh-CN",
        setIntervalImpl: zhTimers.setIntervalImpl,
        clearIntervalImpl: zhTimers.clearIntervalImpl,
      });
      const ZhPage = zhMod.MemoryManagerPage;

      let tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      const docDisabledBtn = findNodeByTestId(tree, "lmm-doctor-run-consolidation-btn");
      assert.ok(docDisabledBtn, "Doctor tab must render Run Consolidation button");
      assert.equal(docDisabledBtn.props.disabled, true);
      assert.equal(collectText(docDisabledBtn), "立即整理");
      assert.equal(
        docDisabledBtn.props.title,
        "需启用 @local/dsh-litemem-memory 插件以支持手动整理",
      );

      findNodeByTestId(tree, "lmm-tab-logs").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      const logsDisabledBtn = findNodeByTestId(tree, "lmm-logs-run-consolidation-btn");
      assert.ok(logsDisabledBtn, "Logs tab must render Run Consolidation button");
      assert.equal(logsDisabledBtn.props.disabled, true);
      assert.equal(
        logsDisabledBtn.props.title,
        "需启用 @local/dsh-litemem-memory 插件以支持手动整理",
      );

      // -----------------------------------------------------------------------
      // B. Enable litememConsolidator -> Doctor trigger -> 202 -> 2500ms poll + overlap guard -> completion auto-reload
      // -----------------------------------------------------------------------
      let svcRunning = false;
      let svcStartedAt: number | null = null;
      let svcTriggerMode: "accept" | "no-llm-route" = "accept";

      hostHarness.setConsolidatorService({
        isRunning: () => svcRunning,
        getActiveStartedAt: () => svcStartedAt,
        triggerManualRun: () => {
          if (svcRunning) {
            return {
              accepted: false,
              alreadyRunning: true,
              running: true,
              startedAt: svcStartedAt,
            };
          }
          if (svcTriggerMode === "no-llm-route") {
            return {
              accepted: false,
              alreadyRunning: false,
              running: false,
              startedAt: null,
              error: "NO_LLM_ROUTE",
              message: "No LLM route available for manual consolidation",
            };
          }
          svcRunning = true;
          svcStartedAt = Date.now() - 3_000;
          return {
            accepted: true,
            alreadyRunning: false,
            running: true,
            startedAt: svcStartedAt,
          };
        },
      });

      // Return to Doctor tab -> button becomes enabled
      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      const docRunBtn = findNodeByTestId(tree, "lmm-doctor-run-consolidation-btn");
      assert.equal(docRunBtn.props.disabled, false);
      assert.equal(docRunBtn.props.title, undefined);
      assert.equal(zhTimers.active.size, 0, "Polling must not run while idle");

      // Click "立即整理" -> POST /consolidator/run -> 202 -> notice + running state + 2500ms interval
      docRunBtn.props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      assert.ok(collectText(findNodeByTestId(tree, "lmm-notice")).includes("已启动后台整理，正在运行…"));
      const docBusyBtn = findNodeByTestId(tree, "lmm-doctor-run-consolidation-btn");
      assert.equal(docBusyBtn.props.disabled, true);
      assert.match(collectText(docBusyBtn), /整理运行中… \(\d+s\)/u);
      assert.equal(zhTimers.active.size, 1, "Polling interval must start while running=true");
      assert.equal([...zhTimers.active.values()][0]!.ms, 2500);

      // Verify overlap guard: hold poll #1 in-flight and tick again -> MUST NOT fire duplicate GET /consolidator
      holdConsolidatorOnce = true;
      const consBeforePoll = consolidatorFetchCount;
      zhTimers.tickAll();
      await flushMicrotasks(2);
      assert.equal(consolidatorFetchCount, consBeforePoll + 1);
      assert.ok(releaseConsolidatorFetch, "Poll #1 must be in-flight");

      zhTimers.tickAll();
      await flushMicrotasks(2);
      assert.equal(
        consolidatorFetchCount,
        consBeforePoll + 1,
        "Overlapping poll tick must be skipped while previous poll is in-flight",
      );

      // Complete run before releasing poll #1 -> running transitions true -> false -> auto-reloads Doctor + shows completion notice!
      const finishTs1 = Date.now();
      svcRunning = false;
      svcStartedAt = null;
      writeStateFile({
        status: "completed",
        trigger: "manual",
        sourceSession: "litemem-consolidator-manual-1",
        startedAt: finishTs1 - 4_000,
        finishedAt: finishTs1,
        clustersPresented: 2,
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        writesUsed: 2,
        deletesUsed: 0,
        guardrailRejections: 0,
        toolCallsExecuted: 3,
        cooledCount: 1,
        summary: "Manual run merged 2 entries and cooled 1 cluster.",
      });

      const docFetchesBeforeFinish = doctorFetchCount;
      (releaseConsolidatorFetch as (() => void) | null)?.();
      releaseConsolidatorFetch = null;
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      assert.equal(zhTimers.active.size, 0, "Polling interval must clear when running becomes false");
      assert.ok(zhTimers.getClearedCount() >= 1);
      assert.ok(
        doctorFetchCount > docFetchesBeforeFinish,
        "Transition running true -> false on Doctor tab must immediately reload Doctor",
      );
      assert.ok(
        collectText(findNodeByTestId(tree, "lmm-notice")).includes("整理完成：写入 2 项，冷却 1 组。"),
      );
      assert.equal(findNodeByTestId(tree, "lmm-doctor-run-consolidation-btn").props.disabled, false);

      // -----------------------------------------------------------------------
      // C. Trigger from Logs tab -> noop_clean completion auto-reloads Logs + marks Doctor dirty
      // -----------------------------------------------------------------------
      findNodeByTestId(tree, "lmm-tab-logs").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      const logsRunBtn = findNodeByTestId(tree, "lmm-logs-run-consolidation-btn");
      assert.equal(logsRunBtn.props.disabled, false);
      logsRunBtn.props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      assert.equal(zhTimers.active.size, 1);

      const finishTs2 = Date.now();
      svcRunning = false;
      svcStartedAt = null;
      writeStateFile({
        status: "noop_clean",
        trigger: "manual",
        sourceSession: "litemem-consolidator-manual-2",
        startedAt: finishTs2 - 1_000,
        finishedAt: finishTs2,
        clustersPresented: 0,
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        writesUsed: 0,
        deletesUsed: 0,
        guardrailRejections: 0,
        toolCallsExecuted: 0,
        cooledCount: 0,
        summary: "Store clean.",
      });

      const writesBeforeFinish = recentWritesFetchCount;
      zhTimers.tickAll();
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      assert.ok(
        recentWritesFetchCount > writesBeforeFinish,
        "Transition running true -> false on Logs tab must immediately reload recent writes",
      );
      assert.ok(
        collectText(findNodeByTestId(tree, "lmm-notice")).includes(
          "整理完成：记忆库状态良好，无需变更。",
        ),
      );

      // Returning to Doctor tab triggers fresh GET /doctor
      const docCountBeforeReturn = doctorFetchCount;
      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      assert.ok(doctorFetchCount > docCountBeforeReturn);

      // -----------------------------------------------------------------------
      // D. Cross-tab isolation: running completes while on Active tab -> NO notice/error leak!
      // -----------------------------------------------------------------------
      findNodeByTestId(tree, "lmm-doctor-run-consolidation-btn").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      assert.equal(zhTimers.active.size, 1);

      // Navigate away to Active tab while running
      findNodeByTestId(tree, "lmm-tab-active").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      assert.equal(findNodeByTestId(tree, "lmm-notice"), null);

      // Complete run with error while user is on Active tab -> MUST NOT leak onto Active tab!
      const finishTs3 = Date.now();
      svcRunning = false;
      svcStartedAt = null;
      writeStateFile({
        status: "error",
        trigger: "manual",
        sourceSession: "litemem-consolidator-manual-3",
        startedAt: finishTs3 - 2_000,
        finishedAt: finishTs3,
        clustersPresented: 1,
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        writesUsed: 0,
        deletesUsed: 0,
        guardrailRejections: 0,
        toolCallsExecuted: 0,
        cooledCount: 0,
        summary: "Failed.",
        error: "Simulated background error",
      });
      zhTimers.tickAll();
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      assert.equal(
        findNodeByTestId(tree, "lmm-notice"),
        null,
        "Completion notice must never leak onto Active tab",
      );
      assert.equal(
        findNodeByTestId(tree, "lmm-error"),
        null,
        "Completion error must never leak onto Active tab",
      );
      assert.equal(zhTimers.active.size, 0);

      // -----------------------------------------------------------------------
      // E. 503 NO_LLM_ROUTE shows error on active Doctor tab, and does NOT leak if user navigated away!
      // -----------------------------------------------------------------------
      svcTriggerMode = "no-llm-route";
      findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      findNodeByTestId(tree, "lmm-doctor-run-consolidation-btn").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      assert.ok(
        collectText(findNodeByTestId(tree, "lmm-error")).includes(
          "No LLM route available for manual consolidation",
        ),
      );

      // Navigate away while 503 is in-flight -> NO leak onto Active tab
      holdRunOnce = true;
      findNodeByTestId(tree, "lmm-doctor-run-consolidation-btn").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks(2);
      assert.ok(releaseRunFetch, "Held 503 POST /consolidator/run must be in-flight");

      findNodeByTestId(tree, "lmm-tab-active").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      (releaseRunFetch as (() => void) | null)?.();
      releaseRunFetch = null;
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      assert.equal(
        findNodeByTestId(tree, "lmm-error"),
        null,
        "In-flight 503 error must never leak onto another tab after navigation",
      );

      // -----------------------------------------------------------------------
      // F. English i18n: disabled tooltip, enabled button, running label, completion notice
      // -----------------------------------------------------------------------
      const enHarness = createReactTestHarness();
      const enTimers = createFakeTimers();
      try {
        hostHarness.setConsolidatorService(null);
        const { mod: enMod } = loadManagerClientModule(enHarness.ReactStub, {
          fetchImpl: controlledFetch as typeof globalThis.fetch,
          language: "en-US",
          setIntervalImpl: enTimers.setIntervalImpl,
          clearIntervalImpl: enTimers.clearIntervalImpl,
        });
        let enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        await flushMicrotasks();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);

        findNodeByTestId(enTree, "lmm-tab-doctor").props.onClick();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        await flushMicrotasks();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);

        const enDisabledBtn = findNodeByTestId(enTree, "lmm-doctor-run-consolidation-btn");
        assert.equal(enDisabledBtn.props.disabled, true);
        assert.equal(collectText(enDisabledBtn), "Run Consolidation");
        assert.equal(
          enDisabledBtn.props.title,
          "Enable @local/dsh-litemem-memory plugin to run consolidation",
        );

        // Enable service -> click -> 202 -> running label -> error completion notice
        svcTriggerMode = "accept";
        hostHarness.setConsolidatorService({
          isRunning: () => svcRunning,
          getActiveStartedAt: () => svcStartedAt,
          triggerManualRun: () => {
            svcRunning = true;
            svcStartedAt = Date.now() - 2_000;
            return {
              accepted: true,
              alreadyRunning: false,
              running: true,
              startedAt: svcStartedAt,
            };
          },
        });
        findNodeByTestId(enTree, "lmm-refresh-btn").props.onClick();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        await flushMicrotasks();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);

        const enEnabledBtn = findNodeByTestId(enTree, "lmm-doctor-run-consolidation-btn");
        assert.equal(enEnabledBtn.props.disabled, false);
        enEnabledBtn.props.onClick();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        await flushMicrotasks();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);

        assert.ok(
          collectText(findNodeByTestId(enTree, "lmm-notice")).includes(
            "Background consolidation started…",
          ),
        );
        assert.match(
          collectText(findNodeByTestId(enTree, "lmm-doctor-run-consolidation-btn")),
          /Consolidating… \(\d+s\)/u,
        );

        const finishTsEn = Date.now();
        svcRunning = false;
        svcStartedAt = null;
        writeStateFile({
          status: "completed",
          trigger: "manual",
          sourceSession: "litemem-consolidator-en",
          startedAt: finishTsEn - 2_000,
          finishedAt: finishTsEn,
          clustersPresented: 1,
          createdIds: [],
          updatedIds: [],
          supersededIds: [],
          deletedIds: [],
          writesUsed: 3,
          deletesUsed: 0,
          guardrailRejections: 0,
          toolCallsExecuted: 4,
          cooledCount: 2,
          summary: "EN run done.",
        });
        enTimers.tickAll();
        await flushMicrotasks();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        await flushMicrotasks();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        assert.ok(
          collectText(findNodeByTestId(enTree, "lmm-notice")).includes(
            "Consolidation completed: 3 writes, 2 cooled.",
          ),
        );
      } finally {
        enHarness.unmount();
      }
    } finally {
      zhHarness.unmount();
      host.dispose();
      await srv.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates & proxies GET/PATCH /config, POST /config/test-embedding, and POST /reindex with strict allowlists and secret masking", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-mgr-cfg-proxy-"));
    const cfgPath = path.join(tmpDir, "config.toml");
    const prevCfgEnv = process.env["LITEMEM_CONFIG_PATH"];
    process.env["LITEMEM_CONFIG_PATH"] = cfgPath;

    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const srv = await startHttpServer(store, {
      host: "127.0.0.1",
      port: 0,
      configPath: cfgPath,
    });
    const harness = createMockManagerContext({
      hostShape: "dsh-cordis-proxy",
      useCordisInject: true,
    });
    const host = apply(harness.ctx, {
      baseUrl: srv.url,
      consolidatorStatePath: null,
      configPath: cfgPath,
    });

    try {
      // 1. 405 Method Not Allowed guards
      const cfgDelete = await harness.dispatch(MANAGER_CONFIG_PATH, { method: "DELETE" });
      assert.equal(cfgDelete.status, 405);
      assert.equal(cfgDelete.headers.get("allow"), "GET, PATCH");

      const testEmbGet = await harness.dispatch(MANAGER_CONFIG_TEST_EMBEDDING_PATH, {
        method: "GET",
      });
      assert.equal(testEmbGet.status, 405);
      assert.equal(testEmbGet.headers.get("allow"), "POST");

      const reindexGet = await harness.dispatch(MANAGER_REINDEX_PATH, { method: "GET" });
      assert.equal(reindexGet.status, 405);
      assert.equal(reindexGet.headers.get("allow"), "POST");

      // 2. Strict validation errors
      const badUnknownKey = await harness.dispatch(MANAGER_CONFIG_PATH, {
        method: "PATCH",
        body: { patch: {}, extra_field: true },
      });
      assert.equal(badUnknownKey.status, 400);

      const emptyPatch = await harness.dispatch(MANAGER_CONFIG_PATH, {
        method: "PATCH",
        body: {},
      });
      assert.equal(emptyPatch.status, 400);

      const badProtoKey = await harness.dispatch(MANAGER_CONFIG_PATH, {
        method: "PATCH",
        rawBody: '{"patch":{"constructor":{"polluted":true}}}',
      });
      assert.equal(badProtoKey.status, 400);

      const badUnsetPath = await harness.dispatch(MANAGER_CONFIG_PATH, {
        method: "PATCH",
        body: { unset: ["../evil.path"] },
      });
      assert.equal(badUnsetPath.status, 400);

      const badTestUrl = await harness.dispatch(MANAGER_CONFIG_TEST_EMBEDDING_PATH, {
        method: "POST",
        body: { base_url: "file:///etc/passwd", model: "m" },
      });
      assert.equal(badTestUrl.status, 400);

      const badTestEnv = await harness.dispatch(MANAGER_CONFIG_TEST_EMBEDDING_PATH, {
        method: "POST",
        body: { api_key_env: "BAD-ENV-NAME!" },
      });
      assert.equal(badTestEnv.status, 400);

      const badReindexField = await harness.dispatch(MANAGER_REINDEX_PATH, {
        method: "POST",
        body: { force: "yes" },
      });
      assert.equal(badReindexField.status, 400);

      const badReindexUnknown = await harness.dispatch(MANAGER_REINDEX_PATH, {
        method: "POST",
        body: { unknown: true },
      });
      assert.equal(badReindexUnknown.status, 400);

      // 3. GET /config initial snapshot -> PATCH with secret -> masked response -> preserve key on second PATCH -> 409 on stale etag
      const initial = await harness.dispatch(MANAGER_CONFIG_PATH);
      assert.equal(initial.status, 200);
      assert.equal(initial.data.ok, true);
      assert.equal(initial.data.config_path, cfgPath);
      assert.equal(initial.data.etag, "empty");

      const savedSecret = "sk-proxy-secret-9876543210abcd";
      const patch1 = await harness.dispatch(MANAGER_CONFIG_PATH, {
        method: "PATCH",
        body: {
          expected_etag: initial.data.etag,
          patch: {
            embedding: {
              api_key: savedSecret,
              model: "custom-embed-v1",
            },
            reminder: { enabled: false },
          },
        },
      });
      assert.equal(patch1.status, 200);
      assert.equal(patch1.data.ok, true);
      assert.ok(!JSON.stringify(patch1.data).includes(savedSecret), "Secret must never be echoed");
      assert.equal(patch1.data.file.embedding.api_key_configured, true);
      assert.equal(patch1.data.file.embedding.api_key_masked, "sk-****abcd");
      assert.ok(patch1.data.applied_immediately.includes("embedding.model"));
      assert.ok(patch1.data.restart_required.includes("dsh"));

      // Stale etag returns 409 CONFIG_CONFLICT
      const conflict = await harness.dispatch(MANAGER_CONFIG_PATH, {
        method: "PATCH",
        body: {
          expected_etag: "empty",
          patch: { reminder: { enabled: true } },
        },
      });
      assert.equal(conflict.status, 409);

      // Updating another field without embedding.api_key preserves saved secret
      const patch2 = await harness.dispatch(MANAGER_CONFIG_PATH, {
        method: "PATCH",
        body: {
          expected_etag: patch1.data.etag,
          patch: { recall: { limit: 8 } },
        },
      });
      assert.equal(patch2.status, 200);
      assert.equal(patch2.data.file.embedding.api_key_configured, true);
      assert.equal(patch2.data.file.embedding.api_key_masked, "sk-****abcd");

      // Explicit unset removes saved key
      const patch3 = await harness.dispatch(MANAGER_CONFIG_PATH, {
        method: "PATCH",
        body: {
          expected_etag: patch2.data.etag,
          unset: ["embedding.api_key"],
        },
      });
      assert.equal(patch3.status, 200);
      assert.equal(patch3.data.file.embedding.api_key_configured, undefined);

      // 4. POST /config/test-embedding (disabled mode returns 200 status=disabled)
      const disabledProbe = await harness.dispatch(MANAGER_CONFIG_TEST_EMBEDDING_PATH, {
        method: "POST",
        body: { enabled: false, model: "custom-embed-v1" },
      });
      assert.equal(disabledProbe.status, 200);
      assert.equal(disabledProbe.data.status, "disabled");

      // 5. POST /reindex succeeds and includes embedding_status
      await store.create({
        kind: "fact",
        scope: "global",
        title: "Reindex proxy smoke",
        content: "Reindex proxy body",
      });
      const reindexRes = await harness.dispatch(MANAGER_REINDEX_PATH, {
        method: "POST",
        body: { fts_only: true },
      });
      assert.equal(reindexRes.status, 200);
      assert.equal(reindexRes.data.ok, true);
      assert.equal(reindexRes.data.fts_indexed, 1);
      assert.ok(reindexRes.data.embedding_status);
    } finally {
      host.dispose();
      await srv.close();
      store.close();
      if (prevCfgEnv === undefined) delete process.env["LITEMEM_CONFIG_PATH"];
      else process.env["LITEMEM_CONFIG_PATH"] = prevCfgEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders Settings Tab (ZH & EN): env badges, sparse edits/unset, masked API key preservation/clear, Test Embedding, Reindex banner, Overrides & Advanced sections, and 409 conflict reload", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-mgr-settings-ui-"));
    const cfgPath = path.join(tmpDir, "config.toml");
    const prevCfgEnv = process.env["LITEMEM_CONFIG_PATH"];
    const prevReminderEnv = process.env["LITEMEM_REMINDER_ENABLED"];
    process.env["LITEMEM_CONFIG_PATH"] = cfgPath;
    process.env["LITEMEM_REMINDER_ENABLED"] = "false";

    fs.writeFileSync(
      cfgPath,
      [
        "schema_version = 1",
        "[embedding]",
        "enabled = false",
        'model = "initial-model"',
        'api_key = "sk-saved-secret-1234567890wxyz"',
        "[recall]",
        "limit = 7",
        "[workspace]",
        'read_only_dirs = ["/tmp/ro-a"]',
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
    });
    await store.create({
      kind: "fact",
      scope: "global",
      title: "Needs vector",
      content: "Active memory for reindex banner test.",
    });

    const srv = await startHttpServer(store, {
      host: "127.0.0.1",
      port: 0,
      configPath: cfgPath,
    });
    const hostHarness = createMockManagerContext({
      hostShape: "dsh-cordis-proxy",
      useCordisInject: true,
    });
    const host = apply(hostHarness.ctx, {
      baseUrl: srv.url,
      consolidatorStatePath: null,
      configPath: cfgPath,
    });

    const bridgeFetch: typeof globalThis.fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(urlStr, "http://dsh.internal");
      const route = hostHarness.routes.get(parsed.pathname);
      assert.ok(route, `Unexpected fetch to ${parsed.pathname}`);
      const req = new Request(`http://dsh.internal${parsed.pathname}${parsed.search}`, {
        method: init?.method ?? "GET",
        headers: init?.headers,
        body: init?.body as any,
      });
      return route.fetch(req);
    };

    const zhHarness = createReactTestHarness();
    try {
      const { mod: zhMod } = loadManagerClientModule(zhHarness.ReactStub, {
        fetchImpl: bridgeFetch,
        language: "zh-CN",
      });
      const ZhPage = zhMod.MemoryManagerPage;
      let tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      // 1. Switch to 5th tab "设置"
      const settingsTab = findNodeByTestId(tree, "lmm-tab-settings");
      assert.ok(settingsTab);
      assert.equal(collectText(settingsTab), "设置");
      settingsTab.props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      assert.ok(findNodeByTestId(tree, "lmm-settings-view"));
      assert.equal(collectText(findNodeByTestId(tree, "lmm-settings-path")), cfgPath);

      // Env override badge shown on reminder.enabled
      const envBadge = findNodeByTestId(tree, "lmm-cfg-reminder-enabled-env-badge");
      assert.ok(envBadge);
      assert.ok(collectText(envBadge).includes("LITEMEM_REMINDER_ENABLED"));

      // Masked saved key shown; plaintext never rendered anywhere in tree
      const fullTreeText = collectText(tree);
      assert.ok(!fullTreeText.includes("sk-saved-secret-1234567890wxyz"));
      const keyStatus = findNodeByTestId(tree, "lmm-cfg-embedding-api-key-status");
      assert.ok(keyStatus && collectText(keyStatus).includes("sk-****wxyz"));

      // Overrides and Advanced sections collapsed by default
      assert.equal(findNodeByTestId(tree, "lmm-settings-overrides-body"), null);
      assert.equal(findNodeByTestId(tree, "lmm-settings-advanced-body"), null);

      // Expand Overrides & Advanced
      findNodeByTestId(tree, "lmm-settings-overrides-toggle").props.onClick();
      findNodeByTestId(tree, "lmm-settings-advanced-toggle").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      assert.ok(findNodeByTestId(tree, "lmm-settings-overrides-body"));
      assert.ok(findNodeByTestId(tree, "lmm-settings-advanced-body"));

      // 2. Test Embedding connection (disabled -> shows disabled pill)
      findNodeByTestId(tree, "lmm-settings-test-embedding-btn").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      const testResult = findNodeByTestId(tree, "lmm-settings-test-embedding-result");
      assert.ok(testResult && collectText(testResult).includes("Embedding 已禁用"));

      // 3. Edit embedding.model, add a read-only dir, set [adapters.codex].idle_exit_ms, and reset recall.limit -> Save (leaving api_key blank preserves saved key!)
      findNodeByTestId(tree, "lmm-cfg-embedding-model").props.onChange({
        target: { value: "new-embed-v2" },
      });
      findNodeByTestId(tree, "lmm-cfg-ro-add").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      findNodeByTestId(tree, "lmm-cfg-ro-input-1").props.onChange({
        target: { value: "/tmp/ro-b" },
      });
      findNodeByTestId(tree, "lmm-cfg-adapters-codex-idle_exit_ms").props.onChange({
        target: { value: "45000" },
      });
      findNodeByTestId(tree, "lmm-cfg-recall-limit-reset").props.onClick();
      tree = zhHarness.renderTree(ZhPage);

      assert.ok(findNodeByTestId(tree, "lmm-settings-dirty"));
      findNodeByTestId(tree, "lmm-settings-save").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      // Save feedback shows immediate Core hot reload + restart notices (dsh & codex)
      const feedback = findNodeByTestId(tree, "lmm-settings-save-feedback");
      assert.ok(feedback);
      assert.ok(collectText(feedback).includes("embedding.model"));
      const restartNotice = findNodeByTestId(tree, "lmm-settings-restart-notice");
      assert.ok(restartNotice && collectText(restartNotice).includes("Codex"));

      // Saved API key was preserved!
      assert.ok(
        collectText(findNodeByTestId(tree, "lmm-cfg-embedding-api-key-status")).includes(
          "sk-****wxyz",
        ),
      );

      // 4. Clear saved API key explicitly (local no-auth) and save
      findNodeByTestId(tree, "lmm-cfg-embedding-api-key-clear").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      findNodeByTestId(tree, "lmm-settings-save").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      assert.ok(
        collectText(findNodeByTestId(tree, "lmm-cfg-embedding-api-key-status")).includes(
          "已设为本地免认证",
        ),
      );

      // 5. Trigger Reindex banner by enabling embedding (store has 1 active memory with 0 vectors -> reindex_recommended = true)
      findNodeByTestId(tree, "lmm-cfg-embedding-enabled").props.onChange({
        target: { checked: true },
      });
      tree = zhHarness.renderTree(ZhPage);
      findNodeByTestId(tree, "lmm-settings-save").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);

      const reindexBanner = findNodeByTestId(tree, "lmm-settings-reindex-banner");
      assert.ok(reindexBanner, "Reindex banner should show when embedding is enabled and active memories lack vectors");

      // 6. Simulate external config.toml modification -> 409 conflict banner & reload button
      fs.appendFileSync(cfgPath, "\n# external edit\n");
      findNodeByTestId(tree, "lmm-cfg-embedding-batch_size").props.onChange({
        target: { value: "16" },
      });
      tree = zhHarness.renderTree(ZhPage);
      findNodeByTestId(tree, "lmm-settings-save").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      assert.ok(findNodeByTestId(tree, "lmm-settings-conflict"));

      findNodeByTestId(tree, "lmm-settings-reload-conflict").props.onClick();
      tree = zhHarness.renderTree(ZhPage);
      await flushMicrotasks();
      tree = zhHarness.renderTree(ZhPage);
      assert.equal(findNodeByTestId(tree, "lmm-settings-conflict"), null);

      // 7. English i18n smoke check
      const enHarness = createReactTestHarness();
      try {
        const { mod: enMod } = loadManagerClientModule(enHarness.ReactStub, {
          fetchImpl: bridgeFetch,
          language: "en-US",
        });
        let enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        await flushMicrotasks();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);

        const enTab = findNodeByTestId(enTree, "lmm-tab-settings");
        assert.equal(collectText(enTab), "Settings");
        enTab.props.onClick();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);
        await flushMicrotasks();
        enTree = enHarness.renderTree(enMod.MemoryManagerPage);

        assert.ok(
          collectText(findNodeByTestId(enTree, "lmm-cfg-reminder-enabled-env-badge")).includes(
            "Env LITEMEM_REMINDER_ENABLED takes precedence",
          ),
        );
        assert.equal(
          collectText(findNodeByTestId(enTree, "lmm-settings-test-embedding-btn")),
          "Test Connection",
        );
        assert.equal(
          collectText(findNodeByTestId(enTree, "lmm-settings-save")),
          "Save Settings",
        );
      } finally {
        enHarness.unmount();
      }
    } finally {
      zhHarness.unmount();
      host.dispose();
      await srv.close();
      store.close();
      if (prevCfgEnv === undefined) delete process.env["LITEMEM_CONFIG_PATH"];
      else process.env["LITEMEM_CONFIG_PATH"] = prevCfgEnv;
      if (prevReminderEnv === undefined) delete process.env["LITEMEM_REMINDER_ENABLED"];
      else process.env["LITEMEM_REMINDER_ENABLED"] = prevReminderEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Auditor A2 regression: keeps API key mode switches, explicit clear (no-auth), reset-to-default, and test-embedding payloads 100% consistent with Core", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-mgr-a2-key-"));
    const cfgPath = path.join(tmpDir, "config.toml");
    const prevCfgEnv = process.env["LITEMEM_CONFIG_PATH"];
    const prevOpenAiEnv = process.env["OPENAI_API_KEY"];
    const prevCustomEnv = process.env["LITEMEM_A2_CUSTOM_KEY"];
    const prevEmbKeyEnv = process.env["LITEMEM_EMBEDDING_API_KEY"];
    process.env["LITEMEM_CONFIG_PATH"] = cfgPath;
    process.env["OPENAI_API_KEY"] = "sk-host-openai-fallback-9999";
    process.env["LITEMEM_A2_CUSTOM_KEY"] = "sk-custom-env-key-7777";
    delete process.env["LITEMEM_EMBEDDING_API_KEY"];

    fs.writeFileSync(
      cfgPath,
      [
        "schema_version = 1",
        "[embedding]",
        "enabled = false",
        'model = "a2-model"',
        'api_key = "sk-initial-direct-111122223333"',
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
    });
    const srv = await startHttpServer(store, {
      host: "127.0.0.1",
      port: 0,
      configPath: cfgPath,
    });
    const hostHarness = createMockManagerContext({
      hostShape: "dsh-cordis-proxy",
      useCordisInject: true,
    });
    const host = apply(hostHarness.ctx, {
      baseUrl: srv.url,
      consolidatorStatePath: null,
      configPath: cfgPath,
    });

    const recordedPayloads: Array<{ path: string; method: string; body: any }> = [];
    const spyFetch: typeof globalThis.fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(urlStr, "http://dsh.internal");
      const method = (init?.method ?? "GET").toUpperCase();
      if (init?.body && typeof init.body === "string") {
        recordedPayloads.push({ path: parsed.pathname, method, body: JSON.parse(init.body) });
      }
      const route = hostHarness.routes.get(parsed.pathname);
      assert.ok(route, `Unexpected fetch to ${parsed.pathname}`);
      const req = new Request(`http://dsh.internal${parsed.pathname}${parsed.search}`, {
        method,
        headers: init?.headers,
        body: init?.body as any,
      });
      return route.fetch(req);
    };

    const uiHarness = createReactTestHarness();
    try {
      const { mod } = loadManagerClientModule(uiHarness.ReactStub, {
        fetchImpl: spyFetch,
        language: "en-US",
      });
      const Page = mod.MemoryManagerPage;
      let tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);

      findNodeByTestId(tree, "lmm-tab-settings").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);

      assert.equal(store.config.embedding.apiKey, "sk-initial-direct-111122223333");

      // 1. Click Clear key (no auth): pre-save Test Connection MUST send { api_key: "" } (NEVER use_saved_key!)
      findNodeByTestId(tree, "lmm-cfg-embedding-api-key-clear").props.onClick();
      tree = uiHarness.renderTree(Page);

      recordedPayloads.length = 0;
      findNodeByTestId(tree, "lmm-settings-test-embedding-btn").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      const preSaveClearProbe = recordedPayloads.find((r) => r.path === MANAGER_CONFIG_TEST_EMBEDDING_PATH);
      assert.ok(preSaveClearProbe);
      assert.equal(preSaveClearProbe.body.api_key, "");
      assert.equal(preSaveClearProbe.body.use_saved_key, undefined);
      assert.equal(preSaveClearProbe.body.api_key_env, undefined);

      // Save clear -> writes explicit empty api_key="" and api_key_env="", NEVER falls back to OPENAI_API_KEY!
      recordedPayloads.length = 0;
      findNodeByTestId(tree, "lmm-settings-save").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      const clearPatch = recordedPayloads.find((r) => r.path === MANAGER_CONFIG_PATH && r.method === "PATCH");
      assert.ok(clearPatch);
      assert.equal(clearPatch.body.patch.embedding.api_key, "");
      assert.equal(clearPatch.body.patch.embedding.api_key_env, "");
      assert.equal(store.config.embedding.apiKey, "", "Cleared key must NOT fall back to host OPENAI_API_KEY");

      // Post-save Test Connection also sends { api_key: "" }
      recordedPayloads.length = 0;
      findNodeByTestId(tree, "lmm-settings-test-embedding-btn").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      const postSaveClearProbe = recordedPayloads.find((r) => r.path === MANAGER_CONFIG_TEST_EMBEDDING_PATH);
      assert.equal(postSaveClearProbe?.body.api_key, "");
      assert.equal(postSaveClearProbe?.body.use_saved_key, undefined);

      // 2. Click Reset to default (allow env fallback): pre-save probe uses OPENAI_API_KEY, save unsets both fields -> Core falls back to OPENAI_API_KEY
      findNodeByTestId(tree, "lmm-cfg-embedding-api-key-reset").props.onClick();
      tree = uiHarness.renderTree(Page);

      recordedPayloads.length = 0;
      findNodeByTestId(tree, "lmm-settings-test-embedding-btn").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      const resetProbe = recordedPayloads.find((r) => r.path === MANAGER_CONFIG_TEST_EMBEDDING_PATH);
      assert.equal(resetProbe?.body.api_key_env, "OPENAI_API_KEY");
      assert.equal(resetProbe?.body.api_key, undefined);

      recordedPayloads.length = 0;
      findNodeByTestId(tree, "lmm-settings-save").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      const resetPatch = recordedPayloads.find((r) => r.path === MANAGER_CONFIG_PATH && r.method === "PATCH");
      assert.ok(resetPatch?.body.unset.includes("embedding.api_key"));
      assert.ok(resetPatch?.body.unset.includes("embedding.api_key_env"));
      assert.equal(store.config.embedding.apiKey, "sk-host-openai-fallback-9999");

      // 3. Switch to env mode and set LITEMEM_A2_CUSTOM_KEY -> probe uses api_key_env, save activates it
      findNodeByTestId(tree, "lmm-cfg-key-mode-env").props.onClick();
      tree = uiHarness.renderTree(Page);
      findNodeByTestId(tree, "lmm-cfg-embedding-api_key_env").props.onChange({
        target: { value: "LITEMEM_A2_CUSTOM_KEY" },
      });
      tree = uiHarness.renderTree(Page);

      recordedPayloads.length = 0;
      findNodeByTestId(tree, "lmm-settings-test-embedding-btn").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      const envProbe = recordedPayloads.find((r) => r.path === MANAGER_CONFIG_TEST_EMBEDDING_PATH);
      assert.equal(envProbe?.body.api_key_env, "LITEMEM_A2_CUSTOM_KEY");
      assert.equal(envProbe?.body.api_key, undefined);

      findNodeByTestId(tree, "lmm-settings-save").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      assert.equal(store.config.embedding.apiKey, "sk-custom-env-key-7777");

      // 4. Switch from env (LITEMEM_A2_CUSTOM_KEY) -> direct mode and enter new direct key:
      //    probe MUST NOT attach old api_key_env, and Save MUST unset old api_key_env so new direct key is NOT shadowed!
      findNodeByTestId(tree, "lmm-cfg-key-mode-direct").props.onClick();
      tree = uiHarness.renderTree(Page);
      findNodeByTestId(tree, "lmm-cfg-embedding-api-key").props.onChange({
        target: { value: "sk-new-direct-wins-55556666" },
      });
      tree = uiHarness.renderTree(Page);

      recordedPayloads.length = 0;
      findNodeByTestId(tree, "lmm-settings-test-embedding-btn").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      const directProbe = recordedPayloads.find((r) => r.path === MANAGER_CONFIG_TEST_EMBEDDING_PATH);
      assert.equal(directProbe?.body.api_key, "sk-new-direct-wins-55556666");
      assert.equal(directProbe?.body.api_key_env, undefined);

      recordedPayloads.length = 0;
      findNodeByTestId(tree, "lmm-settings-save").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      const directPatch = recordedPayloads.find((r) => r.path === MANAGER_CONFIG_PATH && r.method === "PATCH");
      assert.equal(directPatch?.body.patch.embedding.api_key, "sk-new-direct-wins-55556666");
      assert.ok(directPatch?.body.unset.includes("embedding.api_key_env"));
      assert.equal(
        store.config.embedding.apiKey,
        "sk-new-direct-wins-55556666",
        "New direct key must not be shadowed by stale api_key_env",
      );

      // 5. Switch from direct -> env mode with LITEMEM_A2_CUSTOM_KEY: Save MUST unset old direct api_key too!
      findNodeByTestId(tree, "lmm-cfg-key-mode-env").props.onClick();
      tree = uiHarness.renderTree(Page);
      findNodeByTestId(tree, "lmm-cfg-embedding-api_key_env").props.onChange({
        target: { value: "LITEMEM_A2_CUSTOM_KEY" },
      });
      tree = uiHarness.renderTree(Page);

      recordedPayloads.length = 0;
      findNodeByTestId(tree, "lmm-settings-save").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      const backToEnvPatch = recordedPayloads.find((r) => r.path === MANAGER_CONFIG_PATH && r.method === "PATCH");
      assert.equal(backToEnvPatch?.body.patch.embedding.api_key_env, "LITEMEM_A2_CUSTOM_KEY");
      assert.ok(backToEnvPatch?.body.unset.includes("embedding.api_key"));
      assert.equal(store.config.embedding.apiKey, "sk-custom-env-key-7777");

      // 6. Switch from env (LITEMEM_A2_CUSTOM_KEY) -> direct mode with blank input -> Save disables auth explicitly
      findNodeByTestId(tree, "lmm-cfg-key-mode-direct").props.onClick();
      tree = uiHarness.renderTree(Page);
      assert.ok(findNodeByTestId(tree, "lmm-settings-dirty"));

      recordedPayloads.length = 0;
      findNodeByTestId(tree, "lmm-settings-test-embedding-btn").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      const blankSwitchProbe = recordedPayloads.find((r) => r.path === MANAGER_CONFIG_TEST_EMBEDDING_PATH);
      assert.equal(blankSwitchProbe?.body.api_key, "");
      assert.equal(blankSwitchProbe?.body.api_key_env, undefined);

      findNodeByTestId(tree, "lmm-settings-save").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      assert.equal(store.config.embedding.apiKey, "");
    } finally {
      uiHarness.unmount();
      host.dispose();
      await srv.close();
      store.close();
      if (prevCfgEnv === undefined) delete process.env["LITEMEM_CONFIG_PATH"];
      else process.env["LITEMEM_CONFIG_PATH"] = prevCfgEnv;
      if (prevOpenAiEnv === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prevOpenAiEnv;
      if (prevCustomEnv === undefined) delete process.env["LITEMEM_A2_CUSTOM_KEY"];
      else process.env["LITEMEM_A2_CUSTOM_KEY"] = prevCustomEnv;
      if (prevEmbKeyEnv === undefined) delete process.env["LITEMEM_EMBEDDING_API_KEY"];
      else process.env["LITEMEM_EMBEDDING_API_KEY"] = prevEmbKeyEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Auditor A2 round-2 regression: coexisting api_key + api_key_env stays clean on load, env->direct blank probes saved direct key via {use_saved_key:true, api_key_env:''}, and CLI key override takes precedence", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-mgr-a2-r2-"));
    const cfgPath = path.join(tmpDir, "config.toml");
    const prevCfgEnv = process.env["LITEMEM_CONFIG_PATH"];
    const prevCustomEnv = process.env["LITEMEM_A2_R2_ENV_KEY"];
    const prevEmbKeyEnv = process.env["LITEMEM_EMBEDDING_API_KEY"];
    process.env["LITEMEM_CONFIG_PATH"] = cfgPath;
    process.env["LITEMEM_A2_R2_ENV_KEY"] = "sk-env-r2-key-11112222";
    delete process.env["LITEMEM_EMBEDDING_API_KEY"];

    // Mock OpenAI-compatible embedding HTTP endpoint recording exact Authorization headers
    const seenAuthHeaders: Array<string | undefined> = [];
    const mockEmbServer = http.createServer((req, res) => {
      seenAuthHeaders.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ index: 0, embedding: [1, 0, 0] }],
          model: "r2-embed-model",
        }),
      );
    });
    await new Promise<void>((resolve) => mockEmbServer.listen(0, "127.0.0.1", resolve));
    const embAddr = mockEmbServer.address() as { port: number };
    const mockEmbUrl = `http://127.0.0.1:${embAddr.port}/v1`;

    // Write config.toml with BOTH api_key_env AND backup api_key coexisting
    fs.writeFileSync(
      cfgPath,
      [
        "schema_version = 1",
        "[embedding]",
        "enabled = true",
        `base_url = ${JSON.stringify(mockEmbUrl)}`,
        'model = "r2-embed-model"',
        'api_key_env = "LITEMEM_A2_R2_ENV_KEY"',
        'api_key = "sk-backup-direct-88889999"',
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    const store = new MemoryStore({
      config: { dbPath: ":memory:" },
    });
    const srv = await startHttpServer(store, {
      host: "127.0.0.1",
      port: 0,
      configPath: cfgPath,
    });
    const hostHarness = createMockManagerContext({
      hostShape: "dsh-cordis-proxy",
      useCordisInject: true,
    });
    const host = apply(hostHarness.ctx, {
      baseUrl: srv.url,
      consolidatorStatePath: null,
      configPath: cfgPath,
    });

    const recordedPayloads: Array<{ path: string; method: string; body: any }> = [];
    const spyFetch: typeof globalThis.fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(urlStr, "http://dsh.internal");
      const method = (init?.method ?? "GET").toUpperCase();
      if (init?.body && typeof init.body === "string") {
        recordedPayloads.push({ path: parsed.pathname, method, body: JSON.parse(init.body) });
      }
      const route = hostHarness.routes.get(parsed.pathname);
      assert.ok(route, `Unexpected fetch to ${parsed.pathname}`);
      const req = new Request(`http://dsh.internal${parsed.pathname}${parsed.search}`, {
        method,
        headers: init?.headers,
        body: init?.body as any,
      });
      return route.fetch(req);
    };

    const uiHarness = createReactTestHarness();
    try {
      const { mod } = loadManagerClientModule(uiHarness.ReactStub, {
        fetchImpl: spyFetch,
        language: "en-US",
      });
      const Page = mod.MemoryManagerPage;
      let tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);

      findNodeByTestId(tree, "lmm-tab-settings").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);

      // 1. Coexisting api_key + api_key_env: MUST NOT be marked dirty on load!
      assert.equal(
        findNodeByTestId(tree, "lmm-settings-dirty"),
        null,
        "Coexisting api_key and api_key_env must NOT mark Settings Tab dirty on initial load",
      );
      assert.equal(findNodeByTestId(tree, "lmm-settings-save").props.disabled, true);

      // Saving an unrelated field (recall.limit) MUST NOT unset backup embedding.api_key!
      findNodeByTestId(tree, "lmm-cfg-recall-limit").props.onChange({
        target: { value: "9" },
      });
      tree = uiHarness.renderTree(Page);
      recordedPayloads.length = 0;
      findNodeByTestId(tree, "lmm-settings-save").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);

      const unrelatedPatch = recordedPayloads.find(
        (r) => r.path === MANAGER_CONFIG_PATH && r.method === "PATCH",
      );
      assert.ok(unrelatedPatch);
      assert.equal(unrelatedPatch.body.patch.recall.limit, 9);
      assert.equal(unrelatedPatch.body.patch.embedding, undefined);
      assert.equal(unrelatedPatch.body.unset, undefined);
      assert.ok(
        fs.readFileSync(cfgPath, "utf8").includes("sk-backup-direct-88889999"),
        "Backup direct api_key must remain intact in config.toml after saving unrelated field",
      );

      // 2. Switch from env -> direct with blank input:
      //    Pre-save Test Connection MUST send { use_saved_key: true, api_key_env: "" }
      //    and Core MUST send Authorization: Bearer sk-backup-direct-88889999 (skipping stale api_key_env)!
      findNodeByTestId(tree, "lmm-cfg-key-mode-direct").props.onClick();
      tree = uiHarness.renderTree(Page);
      assert.ok(findNodeByTestId(tree, "lmm-settings-dirty"));

      recordedPayloads.length = 0;
      seenAuthHeaders.length = 0;
      findNodeByTestId(tree, "lmm-settings-test-embedding-btn").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks(20);
      tree = uiHarness.renderTree(Page);

      const switchProbe = recordedPayloads.find(
        (r) => r.path === MANAGER_CONFIG_TEST_EMBEDDING_PATH,
      );
      assert.ok(switchProbe);
      assert.equal(switchProbe.body.use_saved_key, true);
      assert.equal(switchProbe.body.api_key_env, "");
      assert.equal(switchProbe.body.api_key, undefined);
      assert.equal(
        seenAuthHeaders[0],
        "Bearer sk-backup-direct-88889999",
        "Pre-save probe must skip stale api_key_env and use saved direct api_key",
      );

      // Save -> unsets embedding.api_key_env and activates saved direct api_key
      recordedPayloads.length = 0;
      findNodeByTestId(tree, "lmm-settings-save").props.onClick();
      tree = uiHarness.renderTree(Page);
      await flushMicrotasks();
      tree = uiHarness.renderTree(Page);
      const switchPatch = recordedPayloads.find(
        (r) => r.path === MANAGER_CONFIG_PATH && r.method === "PATCH",
      );
      assert.deepEqual(switchPatch?.body.unset, ["embedding.api_key_env"]);
      assert.equal(store.config.embedding.apiKey, "sk-backup-direct-88889999");

      // 3. CLI --embedding-key override (source === "cli"): highest precedence in probe AND UI badge in both modes
      const cliStore = new MemoryStore({
        config: {
          dbPath: ":memory:",
          embedding: { apiKey: "sk-cli-supreme-99998888" },
        },
      });
      const cliSrv = await startHttpServer(cliStore, {
        host: "127.0.0.1",
        port: 0,
        configPath: cfgPath,
      });
      const cliHostHarness = createMockManagerContext({
        hostShape: "dsh-cordis-proxy",
        useCordisInject: true,
      });
      const cliHost = apply(cliHostHarness.ctx, {
        baseUrl: cliSrv.url,
        consolidatorStatePath: null,
        configPath: cfgPath,
      });
      const cliRecorded: Array<{ path: string; body: any }> = [];
      const cliFetch: typeof globalThis.fetch = async (input, init) => {
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const parsed = new URL(urlStr, "http://dsh.internal");
        const method = (init?.method ?? "GET").toUpperCase();
        if (init?.body && typeof init.body === "string") {
          cliRecorded.push({ path: parsed.pathname, body: JSON.parse(init.body) });
        }
        const route = cliHostHarness.routes.get(parsed.pathname);
        assert.ok(route, `Unexpected fetch to ${parsed.pathname}`);
        return route.fetch(
          new Request(`http://dsh.internal${parsed.pathname}${parsed.search}`, {
            method,
            headers: init?.headers,
            body: init?.body as any,
          }),
        );
      };
      const cliUi = createReactTestHarness();
      try {
        const { mod: cliMod } = loadManagerClientModule(cliUi.ReactStub, {
          fetchImpl: cliFetch,
          language: "en-US",
        });
        let cliTree = cliUi.renderTree(cliMod.MemoryManagerPage);
        await flushMicrotasks();
        cliTree = cliUi.renderTree(cliMod.MemoryManagerPage);

        findNodeByTestId(cliTree, "lmm-tab-settings").props.onClick();
        cliTree = cliUi.renderTree(cliMod.MemoryManagerPage);
        await flushMicrotasks();
        cliTree = cliUi.renderTree(cliMod.MemoryManagerPage);

        // Direct mode shows CLI override badge
        const directCliBadge = findNodeByTestId(cliTree, "lmm-cfg-embedding-api-key-cli-badge");
        assert.ok(directCliBadge && collectText(directCliBadge).includes("CLI flag takes precedence"));

        // Even when typing a new direct key or clicking Clear, Test Connection respects CLI override (use_saved_key: true)
        findNodeByTestId(cliTree, "lmm-cfg-embedding-api-key").props.onChange({
          target: { value: "sk-ignored-under-cli-0000" },
        });
        cliTree = cliUi.renderTree(cliMod.MemoryManagerPage);

        cliRecorded.length = 0;
        seenAuthHeaders.length = 0;
        findNodeByTestId(cliTree, "lmm-settings-test-embedding-btn").props.onClick();
        cliTree = cliUi.renderTree(cliMod.MemoryManagerPage);
        await flushMicrotasks(20);
        cliTree = cliUi.renderTree(cliMod.MemoryManagerPage);

        const cliProbe = cliRecorded.find((r) => r.path === MANAGER_CONFIG_TEST_EMBEDDING_PATH);
        assert.equal(cliProbe?.body.use_saved_key, true);
        assert.equal(cliProbe?.body.api_key, undefined);
        assert.equal(seenAuthHeaders[0], "Bearer sk-cli-supreme-99998888");

        // Switch to env mode -> CLI override badge STILL displayed!
        findNodeByTestId(cliTree, "lmm-cfg-key-mode-env").props.onClick();
        cliTree = cliUi.renderTree(cliMod.MemoryManagerPage);
        assert.ok(findNodeByTestId(cliTree, "lmm-cfg-embedding-api-key-cli-badge"));
      } finally {
        cliUi.unmount();
        cliHost.dispose();
        await cliSrv.close();
        cliStore.close();
      }
    } finally {
      uiHarness.unmount();
      host.dispose();
      await srv.close();
      store.close();
      mockEmbServer.close();
      if (prevCfgEnv === undefined) delete process.env["LITEMEM_CONFIG_PATH"];
      else process.env["LITEMEM_CONFIG_PATH"] = prevCfgEnv;
      if (prevCustomEnv === undefined) delete process.env["LITEMEM_A2_R2_ENV_KEY"];
      else process.env["LITEMEM_A2_R2_ENV_KEY"] = prevCustomEnv;
      if (prevEmbKeyEnv === undefined) delete process.env["LITEMEM_EMBEDDING_API_KEY"];
      else process.env["LITEMEM_EMBEDDING_API_KEY"] = prevEmbKeyEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
