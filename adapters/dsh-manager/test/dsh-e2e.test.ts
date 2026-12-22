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
  MANAGER_CONSOLIDATOR_PATH,
  MANAGER_CONSOLIDATOR_RUN_PATH,
  MANAGER_DOCTOR_COOLDOWNS_PATH,
  MANAGER_DOCTOR_PATH,
  MANAGER_MEMORIES_PATH,
  MANAGER_REVISIONS_RECENT_PATH,
} from "../index.ts";

const MANAGER_DIR = path.resolve(import.meta.dirname, "..");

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

describe("@local/dsh-litemem-manager: real DSH 0.2.3-alpha.4 Host E2E (positive + negative) & client.js render smoke", () => {
  it("runs real Context + WebServer + HostConnectionService + manager plugin with 401/403 negative gates, 200 owner positive data, and live client.js smoke render", {
    skip: process.env.LITEMEM_TEST_REAL_DSH !== "1" && "Opt in with npm run test:integration",
  }, async () => {
    const dshRoot = resolveInstalledDshRoot();
    assert.ok(
      dshRoot,
      "Installed DSH 0.2.3-alpha.4 packages must exist on this host (failed unexpectedly instead of silently skipping)",
    );

    const dshPkg = JSON.parse(fs.readFileSync(path.join(dshRoot, "package.json"), "utf8"));
    assert.equal(dshPkg.version, "0.2.3-alpha.4");

    const nm = path.join(dshRoot, "node_modules", "@deepseek-ai");
    const { Context } = await import(pathToFileURL(path.join(nm, "cordis", "lib", "index.js")).href);
    const webServerMod = await import(
      pathToFileURL(path.join(nm, "dsh-host-webserver", "lib", "index.js")).href
    );
    const connectionMod = await import(
      pathToFileURL(path.join(nm, "dsh-client-connection", "lib", "index.js")).href
    );
    const { Peer } = connectionMod;

    // 1. Spin up real LiteMem MemoryStore + HTTP daemon + temp consolidator-state.json
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-dsh-e2e-"));
    const statePath = path.join(tmpDir, "consolidator-state.json");
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const litememSrv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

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

    // 2. Spin up REAL DSH 0.2.3-alpha.4 Cordis Context + WebServer + HostConnectionService + manager plugin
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
      });

      await Promise.all([webFork.await(), connFork.await(), mgrFork.await()]);

      // Wait briefly for Cordis injections & WebServer port binding
      const deadline = Date.now() + 5_000;
      while (
        (!ctx.webServer?.port || !ctx["connection.authentication"]) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(ctx.webServer?.port, "Real DSH WebServer must bind an ephemeral loopback port");
      assert.ok(ctx["connection.authentication"], "Real ConnectionAuthentication service must be active");

      ownerPeer = new Peer(ctx, { principal: { kind: "owner" } });
      guestPeer = new Peer(ctx, { principal: { kind: "guest", id: "guest-1" } });

      ctx["connection.authentication"].register({
        authenticate(req: any) {
          const auth = readHeader(req.headers, "authorization");
          if (auth === `Bearer ${OWNER_TOKEN}`) return ownerPeer;
          if (auth === `Bearer ${GUEST_TOKEN}`) return guestPeer;
          return undefined;
        },
      });

      const origin = ctx.webServer.getOrigin();

      // -----------------------------------------------------------------------
      // NEGATIVE PATHS (real DSH 0.2.3-alpha.4 WebServer + HostConnectionService)
      // -----------------------------------------------------------------------

      // N1: Unauthenticated requests -> 401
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

      // N2: Non-owner (guest) principal -> 403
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

      // -----------------------------------------------------------------------
      // POSITIVE PATHS (authenticated owner through real DSH 0.2.3-alpha.4 stack)
      // -----------------------------------------------------------------------

      // P1: Owner manual write omits source_session -> stamped "web-manager" in SQLite
      const createRes = await fetch(`${origin}${MANAGER_MEMORIES_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          "content-type": "application/json",
          origin,
          "sec-fetch-site": "same-origin",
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

      // Also verify real DSH 0.2.3-alpha.4 bundled React 19 createElement compatibility
      const dshUiReactLib = path.join(nm, "dsh-client-ui-react", "lib");
      const dshReactFile = path.join(dshUiReactLib, "client.react.js");
      const dshRuntimeFile = path.join(dshUiReactLib, "client.rolldown-runtime.js");
      if (fs.existsSync(dshReactFile) && fs.existsSync(dshRuntimeFile)) {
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
          Promise: globalThis.Promise,
          Error: globalThis.Error,
          TypeError: globalThis.TypeError,
          Math: globalThis.Math,
          Date: globalThis.Date,
        };
        vm.runInNewContext(fs.readFileSync(dshRuntimeFile, "utf8"), reactSandbox);
        vm.runInNewContext(fs.readFileSync(dshReactFile, "utf8"), reactSandbox);
        const rtEntry = chunks.get("client.rolldown-runtime.js");
        const reactEntry = chunks.get("client.react.js");
        assert.ok(rtEntry && reactEntry, "DSH React 19 chunks must register with __ModuleLoader__");
        const rtMod = rtEntry.factory(() => ({}));
        const realReact = reactEntry.factory((dep: string) => {
          if (dep === "./client.rolldown-runtime.js") return rtMod;
          throw new Error(`Unexpected DSH React dep: ${dep}`);
        });
        assert.equal(typeof realReact.createElement, "function");
        assert.equal(typeof realReact.useState, "function");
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
