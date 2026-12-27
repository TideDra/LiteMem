import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { resolveConfig } from "../../../src/config.ts";
import { startHttpServer, type StartedServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import {
  getDefaultReadOnlyDirectories,
  isReadOnlyDirectory,
  LiteMemClient,
  LiteMemDshAdapter,
  messageText,
  resolveAdapterConfig,
  resolveRepoScope,
  type DshAgentLike,
  type DshContextLike,
  type DshEpochHeader,
  type DshGenerateOptions,
  type DshMessage,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshPreToolDecision,
  type DshSessionEvent,
  type DshSessionLike,
  type DshStreamChunk,
  type DshToolDefinition,
  type DshToolExecution,
  type WriteExtractionSummary,
} from "../index.ts";

function toPosix(p: string): string {
  return p.replace(/\\/gu, "/");
}

function initGitRepoWithCommit(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["-C", dir, "init", "-q"], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "config", "user.name", "LiteMem Test"], { stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
  execFileSync("git", ["-C", dir, "add", "README.md"], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"], { stdio: "ignore" });
}

class MockSession implements DshSessionLike {
  readonly id: string;
  readonly header: { cwd?: string; origin?: string };
  readonly messages: DshMessage[] = [];
  seq = 0;
  headerSnapshot?: DshEpochHeader;

  constructor(id: string, cwd?: string, origin = "interactive") {
    this.id = id;
    this.header = { ...(cwd ? { cwd } : {}), origin };
  }

  push(msg: DshMessage): void {
    this.messages.push(msg);
    this.seq++;
  }

  deriveMessages(): readonly DshMessage[] {
    return [...this.messages];
  }

  requestHeader(): DshEpochHeader | undefined {
    return this.headerSnapshot;
  }
}

class MockHost {
  readonly tools = new Map<string, DshToolDefinition>();
  readonly listeners = new Map<string, Array<(...args: any[]) => any>>();
  readonly llmCalls: DshGenerateOptions[] = [];
  llmHandler: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>;

  constructor(llmHandler: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk>) {
    this.llmHandler = llmHandler;
  }

  get ctx(): DshContextLike {
    const self = this;
    return {
      tools: {
        register(tool: DshToolDefinition) {
          self.tools.set(tool.name, tool);
          return () => {
            self.tools.delete(tool.name);
          };
        },
        getAll() {
          return [...self.tools.values()];
        },
      },
      llm: {
        stream(options: DshGenerateOptions) {
          self.llmCalls.push(options);
          return self.llmHandler(options);
        },
      },
      on(event: string, listener: (...args: any[]) => any, opts?: { prepend?: boolean }) {
        const list = self.listeners.get(event) ?? [];
        if (opts?.prepend) list.unshift(listener);
        else list.push(listener);
        self.listeners.set(event, list);
        return () => {
          const cur = self.listeners.get(event);
          if (!cur) return;
          const idx = cur.indexOf(listener);
          if (idx !== -1) cur.splice(idx, 1);
        };
      },
    };
  }

  async runPreExecute(exec: DshToolExecution): Promise<DshPreToolDecision> {
    const list = this.listeners.get("tools/pre-execute") ?? [];
    let idx = 0;
    const next = async (): Promise<DshPreToolDecision> => {
      if (idx >= list.length) return { kind: "allow" };
      const fn = list[idx++]!;
      return fn(exec, next);
    };
    return next();
  }

  async runPreStep(payload: DshPreStepPayload): Promise<DshPreStepDecision> {
    const list = this.listeners.get("agent/pre-step") ?? [];
    let idx = 0;
    const next = async (): Promise<DshPreStepDecision> => {
      if (idx >= list.length) return { kind: "enter", messages: payload.messages };
      const fn = list[idx++]!;
      return fn(payload, next);
    };
    return next();
  }

  async emitSerial(event: string, ...args: unknown[]): Promise<void> {
    for (const fn of this.listeners.get(event) ?? []) {
      await fn(...args);
    }
  }

  emitSessionEvent(session: DshSessionLike, event: DshSessionEvent): void {
    for (const fn of this.listeners.get("session/event") ?? []) {
      fn(session, event);
    }
  }
}

function makeHuman(id: string, text: string): DshMessage {
  return { id, role: "user", content: [{ type: "text", text }], source: { kind: "user" } };
}

function makeSystem(id: string, text: string): DshMessage {
  return { id, role: "system", content: [{ type: "text", text }], source: { kind: "system" } };
}

function makeToolResult(id: string, callId: string, text: string, isError = false): DshMessage {
  return {
    id,
    role: "tool",
    toolCallId: callId,
    callId,
    isError,
    content: [{ type: "text", text }],
    source: { kind: "tool", callId },
  };
}

function makeAgent(
  host: MockHost,
  session: MockSession,
  model: { provider: string; model: string; reasoningEffort?: string },
): DshAgentLike {
  return {
    id: `agent-${session.id}`,
    status: "idle",
    options: model,
    session,
    model: { current: () => model },
    ctx: host.ctx,
    inject(msg: DshMessage) {
      session.push(msg);
    },
  };
}

describe("DSH Scope Resolution (Canonical Local Paths)", () => {
  let fixtureRoot: string;

  before(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), "litemem-scope-test-"));
  });

  after(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  it("resolves main git repo, subdirectory, linked worktree, and symlinks to the exact same canonical repo:<path> scope independent of git remote", () => {
    // Pass a custom tempDir so fixtures created under OS tmpdir() exercise non-ephemeral resolution.
    const opts = { tempDir: "/__litemem_unused_tmpdir__", readOnlyDirectories: [] as string[] };

    const mainRepo = join(fixtureRoot, "main-project");
    initGitRepoWithCommit(mainRepo);
    const subDir = join(mainRepo, "packages", "core", "src");
    mkdirSync(subDir, { recursive: true });

    const expectedScope = `repo:${toPosix(realpathSync(mainRepo))}`;

    // Main repo without remote
    assert.equal(resolveRepoScope(mainRepo, opts), expectedScope);
    // Nested subdirectory
    assert.equal(resolveRepoScope(subDir, opts), expectedScope);

    // Adding and changing `git remote origin` MUST NOT alter scope
    execFileSync(
      "git",
      ["-C", mainRepo, "remote", "add", "origin", "https://github.com/acme/alpha.git"],
      { stdio: "ignore" },
    );
    assert.equal(resolveRepoScope(mainRepo, opts), expectedScope);
    execFileSync(
      "git",
      ["-C", mainRepo, "remote", "set-url", "origin", "git@gitlab.example.com:team/beta.git"],
      { stdio: "ignore" },
    );
    assert.equal(resolveRepoScope(mainRepo, opts), expectedScope);

    // Linked Git worktree (like dsh-git-worktrees) and a subdirectory inside it
    const worktreeDir = join(fixtureRoot, "worktrees", "feature-branch");
    mkdirSync(join(fixtureRoot, "worktrees"), { recursive: true });
    execFileSync(
      "git",
      ["-C", mainRepo, "worktree", "add", "-q", "-b", "feature-branch", worktreeDir],
      { stdio: "ignore" },
    );
    const worktreeSubDir = join(worktreeDir, "nested", "dir");
    mkdirSync(worktreeSubDir, { recursive: true });

    assert.equal(resolveRepoScope(worktreeDir, opts), expectedScope);
    assert.equal(resolveRepoScope(worktreeSubDir, opts), expectedScope);

    // Symlinks pointing to main repo, subdir, and linked worktree
    const symMain = join(fixtureRoot, "sym-main");
    const symSub = join(fixtureRoot, "sym-sub");
    const symWt = join(fixtureRoot, "sym-wt");
    symlinkSync(mainRepo, symMain);
    symlinkSync(subDir, symSub);
    symlinkSync(worktreeDir, symWt);

    assert.equal(resolveRepoScope(symMain, opts), expectedScope);
    assert.equal(resolveRepoScope(symSub, opts), expectedScope);
    assert.equal(resolveRepoScope(symWt, opts), expectedScope);

    // Use the same persistent-workspace options for checkouts in a temporary CI directory.
    const realRepoRoot = toPosix(realpathSync(process.cwd()));
    assert.equal(resolveRepoScope(process.cwd(), opts), `repo:${realRepoRoot}`);
    assert.equal(
      resolveRepoScope(join(process.cwd(), "adapters", "dsh"), opts),
      `repo:${realRepoRoot}`,
    );
  });

  it("handles bare repositories and linked worktrees of bare repositories safely", () => {
    const opts = { tempDir: "/__litemem_unused_tmpdir__", readOnlyDirectories: [] as string[] };

    const srcRepo = join(fixtureRoot, "bare-source");
    initGitRepoWithCommit(srcRepo);

    const bareRepo = join(fixtureRoot, "bare-project.git");
    execFileSync("git", ["clone", "-q", "--bare", srcRepo, bareRepo], { stdio: "ignore" });
    const expectedBareScope = `repo:${toPosix(realpathSync(bareRepo))}`;

    assert.equal(resolveRepoScope(bareRepo, opts), expectedBareScope);

    const bareWt = join(fixtureRoot, "bare-wt-1");
    execFileSync("git", ["-C", bareRepo, "worktree", "add", "-q", "-b", "wt-bare", bareWt], {
      stdio: "ignore",
    });
    assert.equal(resolveRepoScope(bareWt, opts), expectedBareScope);
  });

  it("resolves persistent non-git directories (existing, symlinked, and non-existent fallback) to repo:<canonical-abs-path>", () => {
    const opts = { tempDir: "/__litemem_unused_tmpdir__", readOnlyDirectories: [] as string[] };

    const notesDir = join(fixtureRoot, "my_notes");
    mkdirSync(notesDir, { recursive: true });
    const expectedNotesScope = `repo:${toPosix(realpathSync(notesDir))}`;

    assert.equal(resolveRepoScope(notesDir, opts), expectedNotesScope);

    const symNotes = join(fixtureRoot, "sym-notes");
    symlinkSync(notesDir, symNotes);
    assert.equal(resolveRepoScope(symNotes, opts), expectedNotesScope);

    // Non-existent leaf under symlinked parent still canonicalizes parent via realpathSync
    const missingLeafViaSym = join(symNotes, "future-subdir");
    assert.equal(resolveRepoScope(missingLeafViaSym, opts), `${expectedNotesScope}/future-subdir`);

    // Completely non-existent persistent path falls back cleanly to path.resolve
    assert.equal(
      resolveRepoScope("/litemem-nonexistent-persistent/my_notes"),
      "repo:/litemem-nonexistent-persistent/my_notes",
    );
  });

  it("maps generic and ephemeral roots (/, ~, tmpdir(), subpaths inside tmpdir(), and readOnlyDirectories) to 'global'", () => {
    assert.equal(resolveRepoScope(undefined), "global");
    assert.equal(resolveRepoScope(""), "global");
    assert.equal(resolveRepoScope("   "), "global");
    assert.equal(resolveRepoScope("/"), "global");
    assert.equal(resolveRepoScope("~"), "global");
    assert.equal(resolveRepoScope(homedir()), "global");
    assert.equal(resolveRepoScope(tmpdir()), "global");
    assert.equal(resolveRepoScope(join(tmpdir(), "some-ephemeral-dir")), "global");

    // Even a real git repository located inside OS tmpdir() MUST resolve to "global"
    const tmpGitRepo = join(fixtureRoot, "git-inside-tmp");
    initGitRepoWithCommit(tmpGitRepo);
    assert.equal(resolveRepoScope(tmpGitRepo), "global");

    // Default read-only directory (~/.dsh/temp-workspaces/temp-*) and custom DSH_HOME
    const fakeHome = join(fixtureRoot, "fake-home");
    const defaultTempWs = join(fakeHome, ".dsh", "temp-workspaces", "temp-001");
    mkdirSync(defaultTempWs, { recursive: true });
    assert.equal(
      resolveRepoScope(defaultTempWs, {
        homeDir: fakeHome,
        env: {},
        tempDir: "/__litemem_unused_tmpdir__",
      }),
      "global",
    );

    const customDshHome = join(fixtureRoot, "custom-dsh");
    const customTempWs = join(customDshHome, "temp-workspaces", "temp-002");
    initGitRepoWithCommit(customTempWs);
    assert.equal(
      resolveRepoScope(customTempWs, {
        homeDir: fakeHome,
        env: { DSH_HOME: customDshHome },
        tempDir: "/__litemem_unused_tmpdir__",
      }),
      "global",
    );
  });

  it("enforces path-boundary and realpath checks in isReadOnlyDirectory and parses config/env overrides", () => {
    const fakeHome = join(fixtureRoot, "cfg-home");
    assert.deepEqual(getDefaultReadOnlyDirectories({}, fakeHome), [
      join(fakeHome, ".dsh", "temp-workspaces"),
    ]);
    assert.deepEqual(getDefaultReadOnlyDirectories({ DSH_HOME: "/opt/my-dsh" }, fakeHome), [
      "/opt/my-dsh/temp-workspaces",
    ]);

    const roRoot = join(fixtureRoot, "ro-foo");
    const roNested = join(roRoot, "temp-abc");
    const siblingPrefixTrap = join(fixtureRoot, "ro-foobar");
    mkdirSync(roNested, { recursive: true });
    mkdirSync(siblingPrefixTrap, { recursive: true });

    const symIntoRo = join(fixtureRoot, "sym-into-ro");
    symlinkSync(roNested, symIntoRo);

    // Exact match, nested subpath, and symlink into read-only root -> true
    assert.equal(isReadOnlyDirectory(roRoot, [roRoot]), true);
    assert.equal(isReadOnlyDirectory(roNested, [roRoot]), true);
    assert.equal(isReadOnlyDirectory(symIntoRo, [roRoot]), true);

    // Strict path-boundary check: `/tmp/.../ro-foo` MUST NOT match `/tmp/.../ro-foobar`
    assert.equal(isReadOnlyDirectory(siblingPrefixTrap, [roRoot]), false);
    assert.equal(isReadOnlyDirectory(join(siblingPrefixTrap, "child"), [roRoot]), false);
    assert.equal(isReadOnlyDirectory("/tmp/foobar", ["/tmp/foo"]), false);
    assert.equal(isReadOnlyDirectory("/tmp/foo", ["/tmp/foo"]), true);
    assert.equal(isReadOnlyDirectory("/tmp/foo/sub", ["/tmp/foo"]), true);
    assert.equal(isReadOnlyDirectory(undefined, [roRoot]), false);
    assert.equal(isReadOnlyDirectory(roNested, []), false);

    // resolveAdapterConfig precedence: input > LITEMEM_READ_ONLY_DIRS > getDefaultReadOnlyDirectories(env)
    const cfgDefault = resolveAdapterConfig({}, { DSH_HOME: "/custom/dsh-root" });
    assert.deepEqual(cfgDefault.readOnlyDirectories, ["/custom/dsh-root/temp-workspaces"]);

    const cfgEnv = resolveAdapterConfig(
      {},
      {
        DSH_HOME: "/custom/dsh-root",
        LITEMEM_READ_ONLY_DIRS: ["/ro/one", "/ro/two"].join(delimiter),
      },
    );
    assert.deepEqual(cfgEnv.readOnlyDirectories, ["/ro/one", "/ro/two"]);

    const cfgEnvDisabled = resolveAdapterConfig({}, { LITEMEM_READ_ONLY_DIRS: "" });
    assert.deepEqual(cfgEnvDisabled.readOnlyDirectories, []);

    const cfgExplicit = resolveAdapterConfig(
      { readOnlyDirectories: ["/explicit/ro"] },
      { LITEMEM_READ_ONLY_DIRS: "/ro/one" },
    );
    assert.deepEqual(cfgExplicit.readOnlyDirectories, ["/explicit/ro"]);
  });
});

describe("DSH Read-Only Temporary Session Enforcement", () => {
  let tmpDir: string;
  let store: MemoryStore;
  let server: StartedServer;
  let baseUrl: string;
  let recallMemoryId: string;
  let watcherMemoryId: string;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "litemem-readonly-session-test-"));
    const cfg = resolveConfig({
      dbPath: join(tmpDir, "litemem.db"),
      host: "127.0.0.1",
      port: 0,
      embedding: { enabled: false },
    });
    store = new MemoryStore({ config: cfg });
    await store.create({
      kind: "preference",
      scope: "global",
      title: "Global concise style",
      applies_when: "Always",
      content: "Keep engineering replies concise and verify with tests.",
      keywords: "concise style tests",
      origin: "user",
      pinned: true,
      force: true,
    });
    const rec = await store.create({
      kind: "experience",
      scope: "global",
      title: "QuantumFlux deployment checklist",
      applies_when: "Deploying QuantumFlux service",
      content: "Always flush QuantumFlux ring buffers before restarting workers.",
      keywords: "QuantumFlux deployment ring buffers",
      origin: "agent",
      force: true,
    });
    recallMemoryId = rec.memory!.id;

    const watchRec = await store.create({
      kind: "experience",
      scope: "global",
      title: "ECONNRESET proxy retry pitfall",
      applies_when: "When curl or fetch fails with ECONNRESET",
      content: "Reset HTTP keep-alive pool and check local proxy port 4141 on ECONNRESET.",
      keywords: "ECONNRESET proxy 4141 keep-alive",
      origin: "agent",
      force: true,
    });
    watcherMemoryId = watchRec.memory!.id;

    server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    baseUrl = server.url;
  });

  after(async () => {
    await server.close();
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const scenario of [
    { label: "Fork mode (gpt-6.3-astra)", model: "gpt-6.3-astra" },
    { label: "Parallel Shadow mode (gemini-4-neon)", model: "gemini-4-neon" },
  ] as const) {
    it(`keeps full READ path active while blocking the entire WRITE path in temporary workspaces — ${scenario.label}`, async () => {
      const fakeTempWorkspacesRoot = join(tmpDir, `dsh-temp-workspaces-${scenario.model}`);
      const sessionTempDir = join(fakeTempWorkspacesRoot, "temp-20261218-abc");
      mkdirSync(sessionTempDir, { recursive: true });

      let writerLeaseHttpCalls = 0;
      let memoryWriteHttpCalls = 0;
      const instrumentedClient = new LiteMemClient({
        baseUrl,
        fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.includes("/v1/writer-lease")) {
            writerLeaseHttpCalls++;
          }
          if (
            url.includes("/v1/memories") &&
            (method === "POST" || method === "PATCH" || method === "DELETE")
          ) {
            memoryWriteHttpCalls++;
          }
          return globalThis.fetch(input, init);
        },
      });

      let watcherLlmRound = 0;
      const host = new MockHost(async function* (options) {
        // Every LLM call inside a read-only session MUST be a Read Watcher call, NEVER a Write Extractor call.
        // Check user instruction messages (excluding static Shadow system prompt at role="system").
        const userTurnTexts = options.messages
          .filter((m) => m.role === "user")
          .map((m) => messageText(m))
          .join("\n");
        assert.doesNotMatch(
          userTurnTexts,
          /\[EXTRACT\]|Fork Write Extractor/u,
          `${scenario.label}: Write Extractor LLM call must NEVER execute in a read-only session`,
        );

        if (options.purpose === "litemem-recall-gate") {
          yield {
            type: "text-delta",
            index: 0,
            text: JSON.stringify({ selected_ids: [recallMemoryId] }),
          };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }

        watcherLlmRound++;
        if (watcherLlmRound === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "watch-call-1",
              name: "memory_search",
              arguments: JSON.stringify({ query: "ECONNRESET proxy" }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield {
          type: "text-delta",
          index: 0,
          text: JSON.stringify({ selected_ids: [watcherMemoryId] }),
        };
        yield { type: "finish", reason: { kind: "stop" } };
      });

      const adapter = new LiteMemDshAdapter(
        host.ctx,
        {
          baseUrl,
          readOnlyDirectories: [fakeTempWorkspacesRoot],
          readWatcherStepInterval: 4,
          writeThrottleUserTurns: 2,
          idleFlushMs: 15,
        },
        instrumentedClient,
      );
      adapter.mount();

      try {
        const session = new MockSession(`ro-${scenario.model}`, sessionTempDir);
        const agent = makeAgent(host, session, {
          provider: "github-copilot-live",
          model: scenario.model,
          reasoningEffort: "high",
        });
        session.headerSnapshot = {
          config: {
            provider: "github-copilot-live",
            model: scenario.model,
            reasoningEffort: "high",
          },
          tools: [...host.tools.values()].map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        };
        session.push(makeSystem("sys-1", "System prompt"));

        // 1. Bootstrap (READ path) runs with scope="global"
        await host.emitSerial("agent/created", { agent, source: "new" });
        const st = adapter.getSessionState(session.id);
        assert.ok(st, "read-only session must still initialize runtime state for READ path");
        assert.equal(st.scope, "global");
        assert.equal(st.readOnly, true);
        assert.ok(
          session.messages.some(
            (m) =>
              messageText(m).includes('<litemem-bootstrap scope="global">') &&
              messageText(m).includes("Global concise style"),
          ),
          "Bootstrap must inject global preferences for read-only session",
        );

        // 2. Per-turn /v1/recall (READ path) runs on human prompt
        host.emitSessionEvent(session, { type: "turn/start", seq: 1, data: { turn: 1 } });
        const prompt1 = makeHuman("u1", "Check QuantumFlux deployment ring buffers checklist");
        const step1 = await host.runPreStep({
          agent,
          messages: [prompt1],
          turn: 1,
          step: 1,
          signal: new AbortController().signal,
        });
        assert.equal(step1.kind, "enter");
        assert.ok(
          step1.messages.some(
            (m) =>
              messageText(m).includes('<litemem-recall source="recall">') &&
              messageText(m).includes(recallMemoryId),
          ),
          "Per-turn /v1/recall must remain active for read-only session",
        );
        for (const m of step1.messages) session.push(m);

        // 3. Read Watcher (READ path) runs on tool error and injects memory at next pre-step
        const callId = "bash-err-1";
        const aMsg: DshMessage = {
          id: "a1",
          role: "assistant",
          content: [{ type: "tool-call", id: callId, name: "bash", arguments: "{}" }],
          source: { kind: "model" },
        };
        const trErr = makeToolResult("tr1", callId, "curl: ECONNRESET on proxy port 4141", true);
        session.push(aMsg);
        host.emitSessionEvent(session, {
          type: "assistant/message",
          seq: 2,
          data: { turn: 1, step: 1, message: aMsg },
        });
        host.emitSessionEvent(session, {
          type: "tool/call",
          seq: 3,
          data: { turn: 1, step: 1, callId, name: "bash" },
        });
        session.push(trErr);
        host.emitSessionEvent(session, {
          type: "tool/result",
          seq: 4,
          data: { turn: 1, step: 1, message: trErr, error: { reason: "ECONNRESET" } },
        });
        await adapter.flushSession(session.id);

        assert.ok(host.llmCalls.length >= 1, "Read Watcher must run in read-only session");
        const step2 = await host.runPreStep({
          agent,
          messages: [],
          turn: 1,
          step: 2,
          signal: new AbortController().signal,
        });
        assert.equal(step2.kind, "enter");
        assert.ok(
          step2.messages.some(
            (m) =>
              messageText(m).includes('<litemem-recall source="fork-watcher">') &&
              messageText(m).includes(watcherMemoryId),
          ),
          "Read Watcher injection must be delivered in read-only session",
        );

        // 4. memory_search tool (READ path) is allowed and works
        const searchPre = await host.runPreExecute({
          name: "memory_search",
          arguments: { query: "QuantumFlux" },
          agent,
        });
        assert.equal(searchPre.kind, "allow");
        const searchRes = (await host.tools
          .get("memory_search")!
          .execute({ query: "QuantumFlux" }, { agent })) as { results: Array<{ memory: { id: string } }> };
        assert.ok(searchRes.results.some((r) => r.memory.id === recallMemoryId));

        // 5. Explicit write gates:
        //    - tools/pre-execute denies trigger_memory_update with read-only reason
        //    - memory_create / memory_update / memory_delete stay hard-denied
        //    - direct trigger_memory_update.execute() defense-in-depth skips with 0 LLM calls
        const llmCallsBeforeWrites = host.llmCalls.length;

        const triggerPre = await host.runPreExecute({
          name: "trigger_memory_update",
          arguments: {},
          agent,
        });
        assert.equal(triggerPre.kind, "deny");
        assert.match(triggerPre.reason, /read-only|temporary/iu);

        for (const writeTool of ["memory_create", "memory_update", "memory_delete"] as const) {
          const decision = await host.runPreExecute({ name: writeTool, arguments: {}, agent });
          assert.equal(decision.kind, "deny", `${writeTool} must remain hard-denied`);
          await assert.rejects(
            () => host.tools.get(writeTool)!.execute({}, { agent }),
            /trigger_memory_update/u,
          );
        }

        const explicitRes = (await host.tools
          .get("trigger_memory_update")!
          .execute({}, { agent })) as WriteExtractionSummary;
        assert.equal(explicitRes.status, "skipped");
        assert.equal(explicitRes.reason, "explicit_tool");
        assert.equal(explicitRes.toolCallsExecuted, 0);
        assert.deepEqual(explicitRes.createdIds, []);
        assert.deepEqual(explicitRes.updatedIds, []);
        assert.deepEqual(explicitRes.supersededIds, []);
        assert.deepEqual(explicitRes.deletedIds, []);
        assert.match(explicitRes.summary, /read-only|temporary/iu);

        // 6. Automatic write triggers MUST all stay completely inert:
        //    (a) turn_end_throttle (exceed writeThrottleUserTurns=2 across turns)
        //    (b) idle_timer (idleFlushMs=15, wait 60ms)
        for (let t = 2; t <= 5; t++) {
          host.emitSessionEvent(session, { type: "turn/start", seq: t * 10, data: { turn: t } });
          const uMsg = makeHuman(`u-${t}`, `Always prefer rule ${t} in this temp session`);
          session.push(uMsg);
          host.emitSessionEvent(session, {
            type: "user/message",
            seq: t * 10 + 1,
            data: uMsg as unknown as Record<string, unknown>,
          });
          host.emitSessionEvent(session, {
            type: "turn/end",
            seq: t * 10 + 2,
            data: { turn: t, reason: { kind: "stop" } },
          });
        }

        const stateAfterTurns = adapter.getSessionState(session.id)!;
        assert.equal(stateAfterTurns.writeExtractor.userTurnsSinceCursor, 0);
        assert.equal(stateAfterTurns.writeExtractor.dirtySinceCursor, false);
        assert.equal(stateAfterTurns.writeExtractor.hasIdleTimer, false);
        assert.equal(stateAfterTurns.writeExtractor.isInFlight, false);
        assert.equal(stateAfterTurns.writeExtractor.hasPending, false);

        // Wait past idleFlushMs (15ms) to confirm zero idle timer ever fires
        await new Promise((r) => setTimeout(r, 60));

        //    (c) pre_compact (`compaction/start` + `compaction/end`)
        const countBeforeCompaction = session.messages.length;
        host.emitSessionEvent(session, { type: "compaction/start", seq: 100, data: {} });
        session.messages.splice(1); // simulate compacted history
        host.emitSessionEvent(session, { type: "compaction/end", seq: 101, data: {} });
        // Give post-compaction async loadBootstrap a brief tick
        await new Promise((r) => setTimeout(r, 40));
        assert.ok(countBeforeCompaction > 1);
        assert.ok(
          session.messages.some((m) =>
            messageText(m).includes('<litemem-bootstrap scope="global">'),
          ),
          "Post-compaction re-bootstrap must still work in read-only session",
        );

        //    (d) session_end (`endSession`)
        const endSummary = await adapter.endSession(session.id);
        assert.ok(endSummary !== null);
        assert.equal(endSummary.status, "skipped");
        assert.equal(endSummary.reason, "session_end");
        assert.equal(endSummary.toolCallsExecuted, 0);
        assert.equal(adapter.getSessionState(session.id), null);

        // Verify ZERO write LLM calls, ZERO writer-lease calls, ZERO memory write HTTP calls
        assert.equal(
          host.llmCalls.length,
          llmCallsBeforeWrites,
          `${scenario.label}: zero write LLM calls may happen during explicit/auto/compaction/end triggers`,
        );
        assert.equal(writerLeaseHttpCalls, 0, "Read-only session must never acquire writer lease");
        assert.equal(memoryWriteHttpCalls, 0, "Read-only session must never write to /v1/memories");
      } finally {
        await adapter.dispose();
      }
    });
  }
});
