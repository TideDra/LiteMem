import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { startHttpServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import * as managerPlugin from "../index.ts";
import {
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
} from "../index.ts";

const MANAGER_DIR = path.resolve(import.meta.dirname, "..");

function assertDshVersionAtLeast040(version: unknown): string {
  assert.equal(typeof version, "string", "Installed DSH package.json version must be a string");
  const trimmed = (version as string).trim();
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.exec(trimmed);
  assert.ok(match, `Installed DSH version must be a valid semver string, got: ${JSON.stringify(version)}`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  assert.ok(
    major > 0 || minor >= 4,
    `Installed DSH version must be >=0.4.0, got: ${trimmed}`,
  );
  return trimmed;
}

function resolveInstalledDshRoot(): string | null {
  const candidates: string[] = [];
  if (process.env["DSH_INSTALL_DIR"]?.trim()) {
    candidates.push(process.env["DSH_INSTALL_DIR"].trim());
  }
  try {
    const dshBin = execFileSync("which", ["dsh"], { encoding: "utf8" }).trim();
    if (dshBin) {
      const realBin = fs.realpathSync(dshBin);
      candidates.push(path.resolve(path.dirname(realBin), ".."));
    }
  } catch {
    // Fall back to standard local install path
  }
  candidates.push(
    path.join(os.homedir(), ".local", "lib", "node_modules", "@deepseek-ai", "dsh"),
  );

  for (const root of candidates) {
    const nm = path.join(root, "node_modules", "@deepseek-ai");
    if (
      fs.existsSync(path.join(nm, "cordis", "lib", "index.js")) &&
      fs.existsSync(path.join(nm, "dsh-host-webserver", "lib", "index.js")) &&
      fs.existsSync(path.join(nm, "dsh-client-connection", "lib", "index.js"))
    ) {
      return root;
    }
  }
  return null;
}

function readHeader(
  headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
  name: string,
): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const lower = name.toLowerCase();
  const val = headers[lower] ?? headers[name];
  if (Array.isArray(val)) return val[0];
  return typeof val === "string" ? val : undefined;
}

function createMinimalReactHookRunner() {
  const Fragment = Symbol.for("react.fragment");
  let stateSlots: any[] = [];
  let refSlots: any[] = [];
  let memoSlots: any[] = [];
  let effectSlots: Array<{ deps?: any[]; cleanup?: any }> = [];
  let cursor = { state: 0, ref: 0, memo: 0, effect: 0 };

  const ReactStub = {
    Fragment,
    createElement(type: any, props: Record<string, any> | null, ...children: any[]) {
      const flat = children
        .flat(Infinity)
        .filter((c) => c !== null && c !== undefined && c !== false);
      return {
        type,
        props: {
          ...(props ?? {}),
          children: flat.length === 0 ? undefined : flat.length === 1 ? flat[0] : flat,
        },
      };
    },
    useState(initial: any) {
      const i = cursor.state++;
      if (!(i in stateSlots)) {
        stateSlots[i] = typeof initial === "function" ? initial() : initial;
      }
      return [
        stateSlots[i],
        (next: any) => {
          stateSlots[i] = typeof next === "function" ? next(stateSlots[i]) : next;
        },
      ];
    },
    useRef(initial: any) {
      const i = cursor.ref++;
      if (!(i in refSlots)) refSlots[i] = { current: initial };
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
        effectSlots[i] = { deps, cleanup: cb() };
      }
    },
  };

  function renderTree(Component: any, props: Record<string, any> = {}): any {
    cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
    const expand = (node: any): any => {
      if (node === null || node === undefined || typeof node !== "object") return node;
      if (Array.isArray(node)) return node.map(expand);
      if (node.type === Fragment) return expand(node.props?.children);
      if (typeof node.type === "function") return expand(node.type(node.props ?? {}));
      const nextProps = { ...node.props };
      if (nextProps.children !== undefined) nextProps.children = expand(nextProps.children);
      return { ...node, props: nextProps };
    };
    return expand(Component(props));
  }

  function unmount() {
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
  if (typeof node === "object" && node.props) return collectText(node.props.children);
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
  if (node.props?.children !== undefined) return findNodeByTestId(node.props.children, testId);
  return null;
}

describe("@local/dsh-litemem-manager: real DSH 0.4.0-rc.1 Host E2E (positive + negative) & client.js render smoke", () => {
  it("runs real Context + WebServer + HostConnectionService + manager plugin with 401/403 negative gates, 200 owner positive CRUD/search/restore/revisions/doctor/cooldowns/consolidator flows, and live client.js React 19 render smoke", {
    skip: process.env.LITEMEM_TEST_REAL_DSH !== "1" && "Opt in with npm run test:integration",
  }, async () => {
    const dshRoot = resolveInstalledDshRoot();
    assert.ok(
      dshRoot,
      "Installed DSH >=0.4.0 packages must exist on this host (failed unexpectedly instead of silently skipping)",
    );

    const dshPkg = JSON.parse(fs.readFileSync(path.join(dshRoot, "package.json"), "utf8"));
    const installedDshVersion = assertDshVersionAtLeast040(dshPkg.version);

    const nm = path.join(dshRoot, "node_modules", "@deepseek-ai");
    const appBootPath = path.join(nm, "dsh-app-boot", "lib", "index.js");
    assert.ok(fs.existsSync(appBootPath), "Installed @deepseek-ai/dsh-app-boot must exist");
    const appBootMod = await import(pathToFileURL(appBootPath).href);
    const managerPkg = JSON.parse(fs.readFileSync(path.join(MANAGER_DIR, "package.json"), "utf8"));
    const compatIssue = appBootMod.evaluatePluginCompatibility(managerPkg, {}, installedDshVersion);
    assert.equal(
      compatIssue,
      undefined,
      `Manager package.json engines.dsh must satisfy installed DSH ${installedDshVersion}, got: ${JSON.stringify(compatIssue)}`,
    );

    const { Context } = await import(pathToFileURL(path.join(nm, "cordis", "lib", "index.js")).href);
    const webServerMod = await import(
      pathToFileURL(path.join(nm, "dsh-host-webserver", "lib", "index.js")).href
    );
    const connectionMod = await import(
      pathToFileURL(path.join(nm, "dsh-client-connection", "lib", "index.js")).href
    );
    const { Peer } = connectionMod;

    // 1. Spin up real LiteMem MemoryStore + HTTP daemon + temp consolidator-state.json & config.toml
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-dsh-e2e-"));
    const statePath = path.join(tmpDir, "consolidator-state.json");
    const configPath = path.join(tmpDir, "config.toml");
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const litememSrv = await startHttpServer(store, {
      host: "127.0.0.1",
      port: 0,
      configPath,
    });

    // Seed real consolidator write & session write in SQLite
    const consMem = (
      await store.create({
        kind: "experience",
        scope: "global",
        title: "Real E2E Consolidated Experience",
        content: "Merged via consolidator during E2E test.",
        source_session: "litemem-consolidator-2026-04-12",
        reason: "e2e consolidation",
        force: true,
      })
    ).memory!;

    const missingE2ePath = path.join(
      store.config.skillAssetsDir,
      ".litemem-nonexistent-e2e-dead-path-99999",
      "run.sh",
    );
    await store.create({
      kind: "fact",
      scope: "global",
      title: "Real E2E Session Fact",
      content: `Captured during DSH session. References ${missingE2ePath}.`,
      source_session: "dsh-sess-e2e-1",
      reason: "e2e session write",
      force: true,
    });

    const nowMs = Date.now();
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        lastRunAt: nowMs - 1_800_000,
        lastDoctorAt: nowMs - 1_800_000,
        writesSinceLastRun: 11,
        lastSummary: {
          status: "completed",
          trigger: "auto_threshold",
          sourceSession: "litemem-consolidator-2026-04-12",
          startedAt: nowMs - 1_815_000,
          finishedAt: nowMs - 1_800_000,
          clustersPresented: 2,
          createdIds: [consMem.id],
          updatedIds: [],
          supersededIds: [],
          deletedIds: [],
          writesUsed: 1,
          deletesUsed: 0,
          guardrailRejections: 0,
          toolCallsExecuted: 4,
          cooledCount: 2,
          summary: "Real E2E consolidation completed cleanly.",
        },
        history: [
          {
            status: "completed",
            trigger: "auto_threshold",
            sourceSession: "litemem-consolidator-2026-04-12",
            startedAt: nowMs - 1_815_000,
            finishedAt: nowMs - 1_800_000,
            clustersPresented: 2,
            createdIds: [consMem.id],
            updatedIds: [],
            supersededIds: [],
            deletedIds: [],
            writesUsed: 1,
            deletesUsed: 0,
            guardrailRejections: 0,
            toolCallsExecuted: 4,
            cooledCount: 2,
            summary: "Real E2E consolidation completed cleanly.",
          },
          {
            status: "error",
            trigger: "auto_weekly",
            sourceSession: "litemem-consolidator-2026-04-05",
            startedAt: nowMs - 7 * 86_400_000,
            finishedAt: nowMs - 7 * 86_400_000 + 60_000,
            clustersPresented: 1,
            createdIds: [],
            updatedIds: [],
            supersededIds: [],
            deletedIds: [],
            writesUsed: 0,
            deletesUsed: 0,
            guardrailRejections: 0,
            toolCallsExecuted: 1,
            summary: "Previous weekly run timed out.",
            error: "E2E simulated 60s timeout",
          },
        ],
      }),
      "utf8",
    );

    // 2. Spin up REAL DSH 0.4.0-rc.1 Cordis Context + WebServer + HostConnectionService + manager plugin
    const ctx = new Context();
    const OWNER_TOKEN = "dsh-e2e-owner-secret";
    const GUEST_TOKEN = "dsh-e2e-guest-secret";
    let ownerPeer: any = null;
    let guestPeer: any = null;

    try {
      const webFork = ctx.plugin(webServerMod.default ?? webServerMod.WebServer, {
        host: "127.0.0.1",
        port: 0,
      });
      const connFork = ctx.plugin(connectionMod);
      const mgrFork = ctx.plugin(managerPlugin, {
        baseUrl: litememSrv.url,
        consolidatorStatePath: statePath,
        configPath,
      });

      await Promise.all([webFork.await(), connFork.await(), mgrFork.await()]);

      // Wait briefly for Cordis injections & WebServer port binding
      const deadline = Date.now() + 5_000;
      while (
        (!ctx.webServer?.port || !ctx["connection:authentication"]) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(ctx.webServer?.port, "Real DSH WebServer must bind an ephemeral loopback port");
      assert.ok(
        ctx["connection:authentication"],
        "Real ConnectionAuthentication (connection:authentication) service must be active",
      );

      ownerPeer = new Peer(ctx, { principal: { kind: "owner" } });
      guestPeer = new Peer(ctx, { principal: { kind: "guest", id: "guest-1" } });

      ctx["connection:authentication"].register({
        authenticate(req: any) {
          const auth = readHeader(req.headers, "authorization");
          if (auth === `Bearer ${OWNER_TOKEN}`) return ownerPeer;
          if (auth === `Bearer ${GUEST_TOKEN}`) return guestPeer;
          return undefined;
        },
      });

      const origin = ctx.webServer.getOrigin();

      // -----------------------------------------------------------------------
      // NEGATIVE PATHS (real DSH 0.4.0-rc.1 WebServer + HostConnectionService)
      // -----------------------------------------------------------------------

      // N1: Unauthenticated requests -> 401
      const unauthHealth = await fetch(`${origin}${MANAGER_HEALTH_PATH}`);
      assert.equal(unauthHealth.status, 401, "Unauthenticated /health must return 401");

      const unauthMemories = await fetch(`${origin}${MANAGER_MEMORIES_PATH}`);
      assert.equal(unauthMemories.status, 401, "Unauthenticated GET /memories must return 401");

      const unauthSearch = await fetch(`${origin}${MANAGER_SEARCH_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "e2e" }),
      });
      assert.equal(unauthSearch.status, 401, "Unauthenticated POST /search must return 401");

      const unauthRestore = await fetch(`${origin}${MANAGER_MEMORY_RESTORE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: consMem.id }),
      });
      assert.equal(unauthRestore.status, 401, "Unauthenticated POST /memory/restore must return 401");

      const unauthDoctor = await fetch(`${origin}${MANAGER_DOCTOR_PATH}`);
      assert.equal(unauthDoctor.status, 401, "Unauthenticated /doctor must return 401");
      const unauthRev = await fetch(`${origin}${MANAGER_REVISIONS_RECENT_PATH}`);
      assert.equal(unauthRev.status, 401, "Unauthenticated /revisions/recent must return 401");

      const unauthCons = await fetch(`${origin}${MANAGER_CONSOLIDATOR_PATH}`);
      assert.equal(unauthCons.status, 401, "Unauthenticated /consolidator must return 401");

      const unauthPostCooldown = await fetch(`${origin}${MANAGER_DOCTOR_COOLDOWNS_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fingerprint: "fp-unauth", category: "dead_path" }),
      });
      assert.equal(
        unauthPostCooldown.status,
        401,
        "Unauthenticated POST /doctor/cooldowns must return 401",
      );

      const unauthDelCooldown = await fetch(`${origin}${MANAGER_DOCTOR_COOLDOWNS_PATH}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fingerprint: "fp-unauth" }),
      });
      assert.equal(
        unauthDelCooldown.status,
        401,
        "Unauthenticated DELETE /doctor/cooldowns must return 401",
      );

      const unauthConsRun = await fetch(`${origin}${MANAGER_CONSOLIDATOR_RUN_PATH}`, {
        method: "POST",
      });
      assert.equal(
        unauthConsRun.status,
        401,
        "Unauthenticated POST /consolidator/run must return 401",
      );

      const unauthConfigGet = await fetch(`${origin}${MANAGER_CONFIG_PATH}`);
      assert.equal(unauthConfigGet.status, 401, "Unauthenticated GET /config must return 401");

      const unauthConfigPatch = await fetch(`${origin}${MANAGER_CONFIG_PATH}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ patch: { reminder: { enabled: false } } }),
      });
      assert.equal(unauthConfigPatch.status, 401, "Unauthenticated PATCH /config must return 401");

      const unauthTestEmb = await fetch(`${origin}${MANAGER_CONFIG_TEST_EMBEDDING_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(
        unauthTestEmb.status,
        401,
        "Unauthenticated POST /config/test-embedding must return 401",
      );

      const unauthReindex = await fetch(`${origin}${MANAGER_REINDEX_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fts_only: true }),
      });
      assert.equal(unauthReindex.status, 401, "Unauthenticated POST /reindex must return 401");

      // N2: Non-owner (guest) principal -> 403
      const guestMemories = await fetch(`${origin}${MANAGER_MEMORIES_PATH}`, {
        headers: { authorization: `Bearer ${GUEST_TOKEN}` },
      });
      assert.equal(guestMemories.status, 403, "Guest GET /memories must return 403");

      const guestSearch = await fetch(`${origin}${MANAGER_SEARCH_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${GUEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ query: "e2e" }),
      });
      assert.equal(guestSearch.status, 403, "Guest POST /search must return 403");

      const guestRev = await fetch(`${origin}${MANAGER_REVISIONS_RECENT_PATH}`, {
        headers: { authorization: `Bearer ${GUEST_TOKEN}` },
      });
      assert.equal(guestRev.status, 403, "Guest /revisions/recent must return 403");

      const guestCons = await fetch(`${origin}${MANAGER_CONSOLIDATOR_PATH}`, {
        headers: { authorization: `Bearer ${GUEST_TOKEN}` },
      });
      assert.equal(guestCons.status, 403, "Guest /consolidator must return 403");

      const guestPostCooldown = await fetch(`${origin}${MANAGER_DOCTOR_COOLDOWNS_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${GUEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ fingerprint: "fp-guest", category: "dead_path" }),
      });
      assert.equal(guestPostCooldown.status, 403, "Guest POST /doctor/cooldowns must return 403");

      const guestDelCooldown = await fetch(`${origin}${MANAGER_DOCTOR_COOLDOWNS_PATH}`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${GUEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ fingerprint: "fp-guest" }),
      });
      assert.equal(guestDelCooldown.status, 403, "Guest DELETE /doctor/cooldowns must return 403");

      const guestConsRun = await fetch(`${origin}${MANAGER_CONSOLIDATOR_RUN_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${GUEST_TOKEN}` },
      });
      assert.equal(guestConsRun.status, 403, "Guest POST /consolidator/run must return 403");

      const guestConfigGet = await fetch(`${origin}${MANAGER_CONFIG_PATH}`, {
        headers: { authorization: `Bearer ${GUEST_TOKEN}` },
      });
      assert.equal(guestConfigGet.status, 403, "Guest GET /config must return 403");

      const guestConfigPatch = await fetch(`${origin}${MANAGER_CONFIG_PATH}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${GUEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ patch: { reminder: { enabled: false } } }),
      });
      assert.equal(guestConfigPatch.status, 403, "Guest PATCH /config must return 403");

      const guestTestEmb = await fetch(`${origin}${MANAGER_CONFIG_TEST_EMBEDDING_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${GUEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(
        guestTestEmb.status,
        403,
        "Guest POST /config/test-embedding must return 403",
      );

      const guestReindex = await fetch(`${origin}${MANAGER_REINDEX_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${GUEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ fts_only: true }),
      });
      assert.equal(guestReindex.status, 403, "Guest POST /reindex must return 403");

      // N3: Cross-site request (even with owner token) -> 403
      const crossSiteRev = await fetch(`${origin}${MANAGER_REVISIONS_RECENT_PATH}`, {
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
      });
      assert.equal(crossSiteRev.status, 403, "Cross-site /revisions/recent must return 403");

      const crossSiteCons = await fetch(`${origin}${MANAGER_CONSOLIDATOR_PATH}`, {
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
      });
      assert.equal(crossSiteCons.status, 403, "Cross-site /consolidator must return 403");

      const crossSitePostCooldown = await fetch(`${origin}${MANAGER_DOCTOR_COOLDOWNS_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          "content-type": "application/json",
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ fingerprint: "fp-xsrf", category: "dead_path" }),
      });
      assert.equal(
        crossSitePostCooldown.status,
        403,
        "Cross-site POST /doctor/cooldowns must return 403",
      );

      const crossSiteDelCooldown = await fetch(`${origin}${MANAGER_DOCTOR_COOLDOWNS_PATH}`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          "content-type": "application/json",
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ fingerprint: "fp-xsrf" }),
      });
      assert.equal(
        crossSiteDelCooldown.status,
        403,
        "Cross-site DELETE /doctor/cooldowns must return 403",
      );

      const crossSiteConsRun = await fetch(`${origin}${MANAGER_CONSOLIDATOR_RUN_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
      });
      assert.equal(
        crossSiteConsRun.status,
        403,
        "Cross-site POST /consolidator/run must return 403",
      );

      const crossSiteConfigGet = await fetch(`${origin}${MANAGER_CONFIG_PATH}`, {
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
      });
      assert.equal(crossSiteConfigGet.status, 403, "Cross-site GET /config must return 403");

      const crossSiteConfigPatch = await fetch(`${origin}${MANAGER_CONFIG_PATH}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          "content-type": "application/json",
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ patch: { reminder: { enabled: false } } }),
      });
      assert.equal(crossSiteConfigPatch.status, 403, "Cross-site PATCH /config must return 403");

      const crossSiteTestEmb = await fetch(`${origin}${MANAGER_CONFIG_TEST_EMBEDDING_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          "content-type": "application/json",
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(
        crossSiteTestEmb.status,
        403,
        "Cross-site POST /config/test-embedding must return 403",
      );

      const crossSiteReindex = await fetch(`${origin}${MANAGER_REINDEX_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          "content-type": "application/json",
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ fts_only: true }),
      });
      assert.equal(crossSiteReindex.status, 403, "Cross-site POST /reindex must return 403");

      // -----------------------------------------------------------------------
      // POSITIVE PATHS (authenticated owner through real DSH 0.4.0-rc.1 stack)
      // -----------------------------------------------------------------------

      const ownerSameOriginHeaders = {
        authorization: `Bearer ${OWNER_TOKEN}`,
        origin,
        "sec-fetch-site": "same-origin",
      };

      // P0: Owner GET /health -> 200
      const healthRes = await fetch(`${origin}${MANAGER_HEALTH_PATH}`, {
        headers: ownerSameOriginHeaders,
      });
      assert.equal(healthRes.status, 200);
      const healthJson: any = await healthRes.json();
      assert.equal(healthJson.status, "ok");

      // P1: Owner manual write omits source_session -> stamped "web-manager" in SQLite
      const createRes = await fetch(`${origin}${MANAGER_MEMORIES_PATH}`, {
        method: "POST",
        headers: {
          ...ownerSameOriginHeaders,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "preference",
          scope: "global",
          title: "Real E2E Manual Preference",
          content: "Created via authenticated owner POST through real DSH WebServer.",
          reason: "e2e manual write",
          force: true,
        }),
      });
      assert.equal(createRes.status, 200);
      const createdJson: any = await createRes.json();
      assert.equal(createdJson.status, "created");
      assert.equal(createdJson.memory.source_session, "web-manager");
      const createdId: string = createdJson.memory.id;

      // P2: Owner GET /revisions/recent returns REAL recent writes from SQLite
      const recentRes = await fetch(`${origin}${MANAGER_REVISIONS_RECENT_PATH}`, {
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin,
          "sec-fetch-site": "same-origin",
        },
      });
      assert.equal(recentRes.status, 200);
      const recentJson: any = await recentRes.json();
      assert.equal(recentJson.total, 3);
      assert.equal(recentJson.items[0].source_session, "web-manager");
      assert.equal(recentJson.items[0].memory_title, "Real E2E Manual Preference");

      // Filter by source=manager
      const recentMgrRes = await fetch(`${origin}${MANAGER_REVISIONS_RECENT_PATH}?source=manager`, {
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin,
          "sec-fetch-site": "same-origin",
        },
      });
      assert.equal(recentMgrRes.status, 200);
      const recentMgrJson: any = await recentMgrRes.json();
      assert.equal(recentMgrJson.total, 1);
      assert.equal(recentMgrJson.items[0].source_session, "web-manager");

      // Filter by source=consolidator
      const recentConsRes = await fetch(
        `${origin}${MANAGER_REVISIONS_RECENT_PATH}?source=consolidator`,
        {
          headers: {
            authorization: `Bearer ${OWNER_TOKEN}`,
            origin,
            "sec-fetch-site": "same-origin",
          },
        },
      );
      assert.equal(recentConsRes.status, 200);
      const recentConsJson: any = await recentConsRes.json();
      assert.equal(recentConsJson.total, 1);
      assert.equal(recentConsJson.items[0].source_session, "litemem-consolidator-2026-04-12");
      assert.equal(recentConsJson.items[0].memory_title, "Real E2E Consolidated Experience");

      // P2b: Full authenticated owner CRUD + search + revisions + delete + restore through REAL DSH WebServer
      const listRes = await fetch(`${origin}${MANAGER_MEMORIES_PATH}?status=active`, {
        headers: ownerSameOriginHeaders,
      });
      assert.equal(listRes.status, 200);
      const listJson: any = await listRes.json();
      assert.equal(listJson.total, 3);
      assert.ok(listJson.memories.some((m: any) => m.id === createdId));

      const getOneRes = await fetch(
        `${origin}${MANAGER_MEMORY_PATH}?id=${encodeURIComponent(createdId)}`,
        { headers: ownerSameOriginHeaders },
      );
      assert.equal(getOneRes.status, 200);
      const getOneJson: any = await getOneRes.json();
      assert.equal(getOneJson.memory.id, createdId);
      assert.equal(getOneJson.memory.title, "Real E2E Manual Preference");

      const patchRes = await fetch(
        `${origin}${MANAGER_MEMORY_PATH}?id=${encodeURIComponent(createdId)}`,
        {
          method: "PATCH",
          headers: { ...ownerSameOriginHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            content: "Updated via authenticated owner PATCH through real DSH 0.4.0-rc.1 WebServer.",
            reason: "e2e manual update",
            expected_updated_at: getOneJson.memory.updated_at,
          }),
        },
      );
      assert.equal(patchRes.status, 200);
      const patchJson: any = await patchRes.json();
      assert.equal(patchJson.status, "updated");
      assert.equal(patchJson.memory.source_session, "web-manager");

      const searchRes = await fetch(`${origin}${MANAGER_SEARCH_PATH}`, {
        method: "POST",
        headers: { ...ownerSameOriginHeaders, "content-type": "application/json" },
        body: JSON.stringify({ query: "Manual Preference PATCH", scope: "global", limit: 5 }),
      });
      assert.equal(searchRes.status, 200);
      const searchJson: any = await searchRes.json();
      assert.ok(
        Array.isArray(searchJson.results) &&
          searchJson.results.some((r: any) => r.memory?.id === createdId),
        "POST /search must locate updated memory through real DSH WebServer",
      );

      const memRevsRes = await fetch(
        `${origin}${MANAGER_REVISIONS_PATH}?memoryId=${encodeURIComponent(createdId)}`,
        { headers: ownerSameOriginHeaders },
      );
      assert.equal(memRevsRes.status, 200);
      const memRevsJson: any = await memRevsRes.json();
      assert.ok(
        Array.isArray(memRevsJson.items) && memRevsJson.items.length >= 2,
        "GET /revisions must return create and update revisions",
      );

      const delMemRes = await fetch(
        `${origin}${MANAGER_MEMORY_PATH}?id=${encodeURIComponent(createdId)}`,
        {
          method: "DELETE",
          headers: { ...ownerSameOriginHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            reason: "e2e soft delete",
            expected_updated_at: patchJson.memory.updated_at,
          }),
        },
      );
      assert.equal(delMemRes.status, 200);
      const delMemJson: any = await delMemRes.json();
      assert.equal(delMemJson.status, "deleted");

      const restoreRes = await fetch(`${origin}${MANAGER_MEMORY_RESTORE_PATH}`, {
        method: "POST",
        headers: { ...ownerSameOriginHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          id: createdId,
          reason: "e2e restore",
        }),
      });
      assert.equal(restoreRes.status, 200);
      const restoreJson: any = await restoreRes.json();
      assert.equal(restoreJson.status, "restored");
      assert.equal(restoreJson.memory.status, "active");

      // P3: Owner GET /consolidator returns REAL history from consolidator-state.json
      const consRes = await fetch(`${origin}${MANAGER_CONSOLIDATOR_PATH}`, {
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin,
          "sec-fetch-site": "same-origin",
        },
      });
      assert.equal(consRes.status, 200);
      const consJson: any = await consRes.json();
      assert.equal(consJson.ok, true);
      assert.equal(consJson.exists, true);
      assert.equal(consJson.malformed, false);
      assert.equal(consJson.writes_since_last_run, 11);
      assert.equal(consJson.write_threshold, 20);
      assert.equal(consJson.history.length, 2);
      assert.equal(consJson.history[0].status, "completed");
      assert.equal(consJson.history[0].cooledCount, 2);
      assert.equal(consJson.history[0].summary, "Real E2E consolidation completed cleanly.");
      assert.equal(consJson.history[1].status, "error");
      assert.equal(consJson.history[1].cooledCount, 0);
      assert.equal(consJson.history[1].error, "E2E simulated 60s timeout");
      // Before providing "litememConsolidator" on the real Cordis Context:
      assert.equal(consJson.can_trigger, false);
      assert.equal(consJson.running, false);
      assert.equal(consJson.active_started_at, null);

      const consRunUnavailableRes = await fetch(`${origin}${MANAGER_CONSOLIDATOR_RUN_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin,
          "sec-fetch-site": "same-origin",
        },
      });
      assert.equal(consRunUnavailableRes.status, 503);
      const consRunUnavailableJson: any = await consRunUnavailableRes.json();
      assert.equal(consRunUnavailableJson.ok, false);
      assert.equal(consRunUnavailableJson.error, "CONSOLIDATOR_UNAVAILABLE");
      assert.equal(consRunUnavailableJson.running, false);

      // P3b: Provide "litememConsolidator" on the REAL Cordis Context -> 200 can_trigger=true, 202 accepted, 409 ALREADY_RUNNING, finish -> running=false
      let e2eConsRunning = false;
      let e2eConsStartedAt: number | null = null;
      ctx.provide("litememConsolidator", {
        isRunning: () => e2eConsRunning,
        getActiveStartedAt: () => e2eConsStartedAt,
        triggerManualRun: () => {
          if (e2eConsRunning) {
            return {
              accepted: false,
              alreadyRunning: true,
              running: true,
              startedAt: e2eConsStartedAt,
            };
          }
          e2eConsRunning = true;
          e2eConsStartedAt = Date.now();
          return {
            accepted: true,
            alreadyRunning: false,
            running: true,
            startedAt: e2eConsStartedAt,
          };
        },
      });

      const consReadyRes = await fetch(`${origin}${MANAGER_CONSOLIDATOR_PATH}`, {
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin,
          "sec-fetch-site": "same-origin",
        },
      });
      assert.equal(consReadyRes.status, 200);
      const consReadyJson: any = await consReadyRes.json();
      assert.equal(consReadyJson.can_trigger, true);
      assert.equal(consReadyJson.running, false);
      assert.equal(consReadyJson.active_started_at, null);

      const consRun202Res = await fetch(`${origin}${MANAGER_CONSOLIDATOR_RUN_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin,
          "sec-fetch-site": "same-origin",
        },
      });
      assert.equal(consRun202Res.status, 202);
      const consRun202Json: any = await consRun202Res.json();
      assert.equal(consRun202Json.ok, true);
      assert.equal(consRun202Json.accepted, true);
      assert.equal(consRun202Json.already_running, false);
      assert.equal(consRun202Json.running, true);
      assert.equal(typeof consRun202Json.started_at, "number");
      assert.ok(consRun202Json.started_at > 0);

      // Concurrent POST /consolidator/run -> 409 ALREADY_RUNNING
      const consRun409Res = await fetch(`${origin}${MANAGER_CONSOLIDATOR_RUN_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin,
          "sec-fetch-site": "same-origin",
        },
      });
      assert.equal(consRun409Res.status, 409);
      const consRun409Json: any = await consRun409Res.json();
      assert.equal(consRun409Json.ok, false);
      assert.equal(consRun409Json.error, "ALREADY_RUNNING");
      assert.equal(consRun409Json.already_running, true);
      assert.equal(consRun409Json.running, true);
      assert.equal(consRun409Json.started_at, consRun202Json.started_at);

      // GET /consolidator while running -> running=true, active_started_at matches
      const consActiveRes = await fetch(`${origin}${MANAGER_CONSOLIDATOR_PATH}`, {
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin,
          "sec-fetch-site": "same-origin",
        },
      });
      assert.equal(consActiveRes.status, 200);
      const consActiveJson: any = await consActiveRes.json();
      assert.equal(consActiveJson.can_trigger, true);
      assert.equal(consActiveJson.running, true);
      assert.equal(consActiveJson.active_started_at, consRun202Json.started_at);

      // Finish run -> GET /consolidator returns running=false
      e2eConsRunning = false;
      e2eConsStartedAt = null;
      const consFinishedRes = await fetch(`${origin}${MANAGER_CONSOLIDATOR_PATH}`, {
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          origin,
          "sec-fetch-site": "same-origin",
        },
      });
      assert.equal(consFinishedRes.status, 200);
      const consFinishedJson: any = await consFinishedRes.json();
      assert.equal(consFinishedJson.can_trigger, true);
      assert.equal(consFinishedJson.running, false);
      assert.equal(consFinishedJson.active_started_at, null);

      // P4: Owner Doctor review cooldown full lifecycle through REAL DSH WebServer:
      // GET /doctor -> POST /doctor/cooldowns (200) -> GET /doctor (suppressed) -> DELETE /doctor/cooldowns (200) -> GET /doctor (restored)
      const ownerHeaders = {
        authorization: `Bearer ${OWNER_TOKEN}`,
        origin,
        "sec-fetch-site": "same-origin",
      };

      const doc1Res = await fetch(`${origin}${MANAGER_DOCTOR_PATH}`, { headers: ownerHeaders });
      assert.equal(doc1Res.status, 200);
      const doc1Json: any = await doc1Res.json();
      assert.equal(doc1Json.suppressed_count, 0);
      assert.equal(doc1Json.dead_path_candidates.length, 1);
      const candidateFp: string = doc1Json.dead_path_candidates[0].fingerprint;
      assert.ok(
        candidateFp.length > 0 && candidateFp.length <= 80 && /^dead_path:[0-9a-f]{64}$/u.test(candidateFp),
        `Real Doctor candidate must have a bounded SHA-256 fingerprint, got: ${candidateFp}`,
      );

      const postCdRes = await fetch(`${origin}${MANAGER_DOCTOR_COOLDOWNS_PATH}`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          fingerprint: candidateFp,
          category: "dead_path",
          source: "manual",
          reason: "Real DSH E2E snooze",
        }),
      });
      assert.equal(postCdRes.status, 200);
      const postCdJson: any = await postCdRes.json();
      assert.equal(postCdJson.recorded, 1);
      assert.equal(postCdJson.items[0].fingerprint, candidateFp);
      assert.equal(postCdJson.items[0].source, "manual");

      const doc2Res = await fetch(`${origin}${MANAGER_DOCTOR_PATH}`, { headers: ownerHeaders });
      assert.equal(doc2Res.status, 200);
      const doc2Json: any = await doc2Res.json();
      assert.ok(doc2Json.suppressed_count >= 1, "Cooldown must suppress candidate in GET /doctor");
      assert.equal(doc2Json.dead_path_candidates.length, 0);
      const suppressedEntry = doc2Json.suppressed_candidates.find(
        (c: any) => c.fingerprint === candidateFp,
      );
      assert.ok(suppressedEntry, "Candidate must appear in suppressed_candidates");
      assert.equal(suppressedEntry.source, "manual");
      assert.equal(suppressedEntry.reason, "Real DSH E2E snooze");
      assert.ok(suppressedEntry.titles.includes("Real E2E Session Fact"));

      const delCdRes = await fetch(`${origin}${MANAGER_DOCTOR_COOLDOWNS_PATH}`, {
        method: "DELETE",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ fingerprint: candidateFp }),
      });
      assert.equal(delCdRes.status, 200);
      const delCdJson: any = await delCdRes.json();
      assert.equal(delCdJson.deleted, 1);

      const doc3Res = await fetch(`${origin}${MANAGER_DOCTOR_PATH}`, { headers: ownerHeaders });
      assert.equal(doc3Res.status, 200);
      const doc3Json: any = await doc3Res.json();
      assert.equal(doc3Json.suppressed_count, 0);
      assert.equal(doc3Json.dead_path_candidates.length, 1);
      assert.equal(doc3Json.dead_path_candidates[0].fingerprint, candidateFp);

      // P5: Owner GET/PATCH /config, POST /config/test-embedding, and POST /reindex through REAL DSH WebServer
      const cfgGetRes = await fetch(`${origin}${MANAGER_CONFIG_PATH}`, { headers: ownerHeaders });
      assert.equal(cfgGetRes.status, 200);
      const cfgGetJson: any = await cfgGetRes.json();
      assert.equal(cfgGetJson.ok, true);
      assert.equal(cfgGetJson.config_path, configPath);
      assert.equal(cfgGetJson.etag, "empty");

      const e2eSecret = "sk-real-dsh-e2e-secret-9876543210";
      const cfgPatchRes = await fetch(`${origin}${MANAGER_CONFIG_PATH}`, {
        method: "PATCH",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          expected_etag: cfgGetJson.etag,
          patch: {
            embedding: {
              enabled: false,
              model: "e2e-embed-model",
              api_key: e2eSecret,
            },
            reminder: { enabled: false },
          },
        }),
      });
      assert.equal(cfgPatchRes.status, 200);
      const cfgPatchJson: any = await cfgPatchRes.json();
      assert.equal(cfgPatchJson.ok, true);
      assert.ok(
        !JSON.stringify(cfgPatchJson).includes(e2eSecret),
        "Real DSH E2E PATCH /config must never echo plaintext api_key",
      );
      assert.equal(cfgPatchJson.file.embedding.api_key_configured, true);
      assert.equal(cfgPatchJson.file.embedding.api_key_masked, "sk-****3210");
      assert.ok(cfgPatchJson.applied_immediately.includes("embedding.model"));
      assert.ok(cfgPatchJson.restart_required.includes("dsh"));

      const testEmbRes = await fetch(`${origin}${MANAGER_CONFIG_TEST_EMBEDDING_PATH}`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ enabled: false, model: "e2e-embed-model" }),
      });
      assert.equal(testEmbRes.status, 200);
      const testEmbJson: any = await testEmbRes.json();
      assert.equal(testEmbJson.ok, true);
      assert.equal(testEmbJson.status, "disabled");

      const reindexRes = await fetch(`${origin}${MANAGER_REINDEX_PATH}`, {
        method: "POST",
        headers: { ...ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ fts_only: true }),
      });
      assert.equal(reindexRes.status, 200);
      const reindexJson: any = await reindexRes.json();
      assert.equal(reindexJson.ok, true);
      assert.ok(reindexJson.fts_indexed >= 2);
      assert.ok(reindexJson.embedding_status);

      // -----------------------------------------------------------------------
      // CLIENT.JS SYNTAX + MODULE LOADER + LIVE HTTP REACT RENDER SMOKE CHECK
      // -----------------------------------------------------------------------
      const clientPath = path.join(MANAGER_DIR, "client.js");
      const clientSource = fs.readFileSync(clientPath, "utf8");
      // 1. Parse/syntax check via vm.Script
      new vm.Script(clientSource, { filename: "adapters/dsh-manager/client.js" });

      // 2. Load via window.__ModuleLoader__.load and render live against REAL DSH WebServer!
      let loadedEntry: any = null;
      const hookRunner = createMinimalReactHookRunner();
      const ownerFetch = (input: string | URL | Request, init?: RequestInit) => {
        const rel = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
        const target = rel.startsWith("http") ? rel : `${origin}${rel}`;
        return fetch(target, {
          ...(init ?? {}),
          headers: {
            ...((init?.headers as Record<string, string>) ?? {}),
            authorization: `Bearer ${OWNER_TOKEN}`,
            origin,
            "sec-fetch-site": "same-origin",
          },
        });
      };

      const sandbox: Record<string, any> = {
        window: {
          __ModuleLoader__: {
            load(entry: any) {
              loadedEntry = entry;
            },
          },
        },
        document: {
          head: { append() {} },
          getElementById: () => null,
          createElement: () => ({ id: "", textContent: "", remove() {} }),
        },
        navigator: { language: "zh-CN" },
        fetch: ownerFetch,
        AbortController: globalThis.AbortController,
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
        setInterval: globalThis.setInterval,
        clearInterval: globalThis.clearInterval,
        Date: globalThis.Date,
        console: globalThis.console,
        URLSearchParams: globalThis.URLSearchParams,
        encodeURIComponent: globalThis.encodeURIComponent,
      };
      vm.runInNewContext(clientSource, sandbox, { filename: "adapters/dsh-manager/client.js" });
      assert.ok(loadedEntry, "client.js must register with window.__ModuleLoader__.load");
      assert.equal(loadedEntry.id, "@local/dsh-litemem-manager");

      // Also verify real DSH 0.4.0-rc.1 bundled React 19 createElement compatibility (never silently skip)
      const dshUiReactLib = path.join(nm, "dsh-client-ui-react", "lib");
      const dshUiReactEntryFile = path.join(dshUiReactLib, "client.js");
      const dshReactFile = path.join(dshUiReactLib, "client.react.js");
      const dshRuntimeFile = path.join(dshUiReactLib, "client.rolldown-runtime.js");
      assert.ok(
        fs.existsSync(dshUiReactEntryFile) &&
          fs.existsSync(dshReactFile) &&
          fs.existsSync(dshRuntimeFile),
        "Installed DSH 0.4.0-rc.1 @deepseek-ai/dsh-client-ui-react React 19 chunks must exist",
      );
      {
        const chunks = new Map<string, any>();
        const reactSandbox: Record<string, any> = {
          window: {
            __ModuleLoader__: {
              load(entry: any) {
                chunks.set(entry.chunk ?? entry.id, entry);
              },
            },
          },
          console: globalThis.console,
          Symbol: globalThis.Symbol,
          Object: globalThis.Object,
          Array: globalThis.Array,
          Map: globalThis.Map,
          Set: globalThis.Set,
          WeakMap: globalThis.WeakMap,
          WeakSet: globalThis.WeakSet,
          JSON: globalThis.JSON,
          queueMicrotask: globalThis.queueMicrotask,
          Promise: globalThis.Promise,
          Error: globalThis.Error,
          TypeError: globalThis.TypeError,
          Math: globalThis.Math,
          Date: globalThis.Date,
        };
        vm.runInNewContext(fs.readFileSync(dshUiReactEntryFile, "utf8"), reactSandbox);
        vm.runInNewContext(fs.readFileSync(dshRuntimeFile, "utf8"), reactSandbox);
        vm.runInNewContext(fs.readFileSync(dshReactFile, "utf8"), reactSandbox);
        const uiReactEntry = chunks.get("@deepseek-ai/dsh-client-ui-react");
        const rtEntry = chunks.get("client.rolldown-runtime.js");
        const reactEntry = chunks.get("client.react.js");
        assert.ok(
          uiReactEntry?.provides?.["react"] && rtEntry && reactEntry,
          "DSH 0.4.0-rc.1 React 19 entry + chunks must register with __ModuleLoader__ and provide react",
        );
        const rtMod = rtEntry.factory(() => ({}));
        const realReact = uiReactEntry.provides["react"]((dep: string) => {
          if (dep === "./client.react.js") {
            return reactEntry.factory((innerDep: string) => {
              if (innerDep === "./client.rolldown-runtime.js") return rtMod;
              throw new Error(`Unexpected DSH React dep: ${innerDep}`);
            });
          }
          throw new Error(`Unexpected DSH ui-react provides dep: ${dep}`);
        });
        assert.equal(typeof realReact.createElement, "function");
        assert.equal(typeof realReact.useState, "function");
        assert.match(String(realReact.version ?? ""), /^19\./u, "Bundled DSH React must be React 19");
        const modWithRealReact = loadedEntry.factory((id: string) => {
          if (id === "react") return realReact;
          throw new Error(`Unexpected require(${id})`);
        });
        const elPage = realReact.createElement(modWithRealReact.MemoryManagerPage);
        const elIcon = realReact.createElement(modWithRealReact.MemoryManagerPanelIcon, {
          size: 18,
          active: true,
        });
        assert.equal(elPage.type, modWithRealReact.MemoryManagerPage);
        assert.equal(elIcon.type, modWithRealReact.MemoryManagerPanelIcon);

        // Also verify real DSH 0.4.0-rc.1 SlotCore + resolveSlotLabel contract for `main` & `sidebar.panellist`
        const dshUiSlotsFile = path.join(nm, "dsh-client-ui-slots", "lib", "client.js");
        assert.ok(fs.existsSync(dshUiSlotsFile), "Installed DSH 0.4.0-rc.1 dsh-client-ui-slots client bundle must exist");
        vm.runInNewContext(fs.readFileSync(dshUiSlotsFile, "utf8"), reactSandbox);
        const uiSlotsEntry = chunks.get("@deepseek-ai/dsh-client-ui-slots");
        assert.ok(uiSlotsEntry, "DSH 0.4.0-rc.1 ui-slots must register with __ModuleLoader__");
        const uiSlotsMod = uiSlotsEntry.factory(() => ({}));
        const slotCore = new uiSlotsMod.SlotCore();
        // Mirror real dsh-client-ui-layout (`root` declares `main` keyed/root)
        // and dsh-client-ui-sidebar (`sidebar.panel.icon` factory declares `sidebar.panellist` list/root)
        slotCore.register(
          {
            name: "root",
            children: { main: { kind: "keyed", scope: "root" } },
          },
          () => null,
        );
        slotCore.registerFactory(
          {
            name: "sidebar.panel.icon",
            scope: "root",
            inline: true,
            children: { "sidebar.panellist": { kind: "list", scope: "root" } },
          },
          () => null,
        );
        let localeSnap = {
          active: "zh",
          locales: [
            { id: "zh", label: "中文", fallback: "en" },
            { id: "en", label: "English" },
          ],
          revision: 1,
        };
        const slotLocaleSubs = new Set<() => void>();
        const teardownSlots = modWithRealReact.apply({
          slots: {
            inject(_slotKey: string, cb: () => () => void) {
              return cb();
            },
            register: (opts: any, comp: any) => slotCore.register(opts, comp),
          },
          locale: {
            getSnapshot: () => localeSnap,
            getLocale: () => localeSnap,
            subscribe(fn: () => void) {
              slotLocaleSubs.add(fn);
              return () => slotLocaleSubs.delete(fn);
            },
          },
        });
        const mainEntries = slotCore.entriesOfSlot("main");
        assert.equal(mainEntries.length, 1);
        assert.equal(mainEntries[0].options.key, "litemem-manager");
        assert.equal(mainEntries[0].component, modWithRealReact.MemoryManagerPage);

        const sidebarEntries = slotCore.entriesOfSlot("sidebar.panellist");
        assert.equal(sidebarEntries.length, 1);
        assert.equal(sidebarEntries[0].options.id, "litemem-manager");
        assert.equal(sidebarEntries[0].component, modWithRealReact.MemoryManagerPanelIcon);
        assert.equal(uiSlotsMod.resolveSlotLabel(sidebarEntries[0].options.label), "记忆管理");

        localeSnap = { ...localeSnap, active: "en", revision: 2 };
        for (const fn of slotLocaleSubs) fn();
        assert.equal(uiSlotsMod.resolveSlotLabel(sidebarEntries[0].options.label), "Memory");

        teardownSlots();
        assert.equal(slotCore.entriesOfSlot("main").length, 0);
        assert.equal(slotCore.entriesOfSlot("sidebar.panellist").length, 0);
      }

      const clientMod = loadedEntry.factory((id: string) => {
        if (id === "react") return hookRunner.ReactStub;
        throw new Error(`Unexpected require(${id})`);
      });

      const waitTicks = async () => {
        for (let i = 0; i < 15; i++) {
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      try {
        let tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        await waitTicks();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        assert.ok(collectText(tree).includes("Real E2E Manual Preference"));

        // Switch to Doctor tab -> verify live consolidator banner + live Snooze 30d / Restore round-trip
        findNodeByTestId(tree, "lmm-tab-doctor").props.onClick();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        await waitTicks();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        assert.ok(collectText(tree).includes("Real E2E consolidation completed cleanly."));
        const liveSnoozeBtn = findNodeByTestId(tree, "lmm-doctor-snooze-dead-path-0");
        assert.ok(liveSnoozeBtn, "Live Doctor tab must render Snooze 30d button");
        liveSnoozeBtn.props.onClick();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        await waitTicks();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        assert.equal(collectText(findNodeByTestId(tree, "lmm-doctor-cooled-pill")), "已冷却 1 项");
        findNodeByTestId(tree, "lmm-doctor-cooled-toggle").props.onClick();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        findNodeByTestId(tree, "lmm-cooled-restore-0").props.onClick();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        await waitTicks();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        assert.equal(findNodeByTestId(tree, "lmm-doctor-cooled-pill"), null);
        assert.ok(findNodeByTestId(tree, "lmm-doctor-snooze-dead-path-0"));

        // Live client.js Run Consolidation trigger smoke against REAL DSH WebServer!
        const liveRunBtn = findNodeByTestId(tree, "lmm-doctor-run-consolidation-btn");
        assert.ok(liveRunBtn, "Live Doctor tab must render Run Consolidation button");
        assert.equal(liveRunBtn.props.disabled, false);
        assert.equal(collectText(liveRunBtn), "立即整理");

        liveRunBtn.props.onClick();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        await waitTicks();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        assert.equal(e2eConsRunning, true, "Live UI click must trigger real Cordis litememConsolidator");
        assert.equal(findNodeByTestId(tree, "lmm-doctor-run-consolidation-btn").props.disabled, true);
        assert.ok(
          collectText(findNodeByTestId(tree, "lmm-doctor-run-consolidation-btn")).includes("整理运行中…"),
        );
        assert.ok(collectText(findNodeByTestId(tree, "lmm-notice")).includes("已启动后台整理，正在运行…"));

        // Finish live run and refresh -> running true -> false transitions cleanly with completion notice
        e2eConsRunning = false;
        e2eConsStartedAt = null;
        findNodeByTestId(tree, "lmm-refresh-btn").props.onClick();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        await waitTicks();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        await waitTicks();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        assert.equal(findNodeByTestId(tree, "lmm-doctor-run-consolidation-btn").props.disabled, false);
        assert.ok(collectText(findNodeByTestId(tree, "lmm-notice")).includes("整理完成"));

        // Switch to Activity Logs tab -> verify live SQLite writes + real consolidator history + cooledCount badge + Run Consolidation button
        findNodeByTestId(tree, "lmm-tab-logs").props.onClick();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        await waitTicks();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        const liveLogsRunBtn = findNodeByTestId(tree, "lmm-logs-run-consolidation-btn");
        assert.ok(liveLogsRunBtn, "Live Logs tab must render Run Consolidation button");
        assert.equal(liveLogsRunBtn.props.disabled, false);
        const liveLogsText = collectText(findNodeByTestId(tree, "lmm-logs-view"));
        assert.ok(liveLogsText.includes("Real E2E consolidation completed cleanly."));
        assert.ok(liveLogsText.includes("冷却 2 组"));
        assert.ok(liveLogsText.includes("E2E simulated 60s timeout"));
        assert.ok(liveLogsText.includes("Real E2E Manual Preference"));
        assert.ok(liveLogsText.includes("Real E2E Consolidated Experience"));
        assert.ok(liveLogsText.includes("Real E2E Session Fact"));

        // Switch to Settings tab -> verify live GET /config, masked key, and live Test Connection
        findNodeByTestId(tree, "lmm-tab-settings").props.onClick();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        await waitTicks();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        assert.equal(collectText(findNodeByTestId(tree, "lmm-settings-path")), configPath);
        assert.ok(
          collectText(findNodeByTestId(tree, "lmm-cfg-embedding-api-key-status")).includes(
            "sk-****3210",
          ),
        );
        assert.ok(!collectText(tree).includes(e2eSecret));
        findNodeByTestId(tree, "lmm-settings-test-embedding-btn").props.onClick();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        await waitTicks();
        tree = hookRunner.renderTree(clientMod.MemoryManagerPage);
        assert.ok(
          collectText(findNodeByTestId(tree, "lmm-settings-test-embedding-result")).includes(
            "Embedding 已禁用",
          ),
        );
      } finally {
        hookRunner.unmount();
      }
    } finally {
      if (ownerPeer) await ownerPeer.dispose().catch(() => {});
      if (guestPeer) await guestPeer.dispose().catch(() => {});
      await ctx.fiber.dispose().catch(() => {});
      await litememSrv.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
