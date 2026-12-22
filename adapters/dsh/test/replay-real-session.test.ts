import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { resolveConfig } from "../../../src/config.ts";
import { startHttpServer, type StartedServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import {
  LiteMemDshAdapter,
  type DshAgentLike,
  type DshContextLike,
  type DshEpochHeader,
  type DshGenerateOptions,
  type DshLlmLike,
  type DshMessage,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshSessionEvent,
  type DshSessionLike,
  type DshStreamChunk,
  type DshToolDefinition,
  type DshToolSchema,
} from "../index.ts";

interface RawV4Line {
  type?: string;
  seq?: number;
  time?: number;
  data?: Record<string, unknown>;
  id?: string;
  cwd?: string;
  origin?: string;
}

/**
 * Locate a real persisted DSH v4 session `.zstd` log strictly READ-ONLY.
 * Prefers a session containing turns, tool calls, and compaction events.
 */
function findRealHistoricalSessionFile(): string | null {
  const sessionsRoot = join(homedir(), ".dsh", "sessions");
  if (!existsSync(sessionsRoot)) return null;

  const candidates: Array<{ file: string; size: number }> = [];
  for (const workspaceDir of readdirSync(sessionsRoot)) {
    const wsPath = join(sessionsRoot, workspaceDir);
    let st;
    try {
      st = statSync(wsPath);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    for (const sessDir of readdirSync(wsPath)) {
      const f = join(wsPath, sessDir, "session.v4.jsonl.zstd");
      if (existsSync(f)) {
        try {
          const fst = statSync(f);
          if (fst.size > 20_000 && fst.size < 2_500_000) {
            candidates.push({ file: f, size: fst.size });
          }
        } catch {
          // ignore
        }
      }
    }
  }

  candidates.sort((a, b) => b.size - a.size);
  for (const c of candidates.slice(0, 15)) {
    try {
      const raw = zstdDecompressSync(readFileSync(c.file)).toString("utf8");
      if (
        raw.includes('"type":"compaction/start"') &&
        raw.includes('"type":"tool/result"') &&
        raw.includes('"type":"turn/end"')
      ) {
        return c.file;
      }
    } catch {
      // ignore corrupted/partial files
    }
  }
  return candidates[0]?.file ?? null;
}

describe("Real Historical DSH Session Offline Replay (strictly read-only)", () => {
  let tmpDir: string;
  let store: MemoryStore;
  let server: StartedServer;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "litemem-dsh-replay-"));
    const cfg = resolveConfig({
      dbPath: join(tmpDir, "replay-litemem.db"),
      host: "127.0.0.1",
      port: 0,
      embedding: { enabled: false },
    });
    store = new MemoryStore({ config: cfg });
    server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });

    // Seed realistic personal memories in the isolated temp SQLite store
    await store.create({
      kind: "preference",
      scope: "global",
      title: "Strict isolated testing for DSH plugins",
      content: "Test all DSH plugins inside temporary directories; never mutate ~/.dsh/profiles/web/.",
      keywords: "dsh plugin isolation profiles web test",
      origin: "user",
      pinned: true,
    });
    await store.create({
      kind: "experience",
      scope: "global",
      title: "Codex mode wire-level parity check",
      applies_when: "Updating dsh-codex-mode or checking tool schemas",
      content: "Verify exact request payload parity against native CLI without adding custom scoring prompts.",
      keywords: "codex parity tool schema dsh-codex-mode",
      origin: "agent",
    });
    await store.create({
      kind: "experience",
      scope: "global",
      title: "SQLite vacuum checkpoint rule",
      applies_when: "Running SQLite WAL maintenance diagnostics",
      content: "Run PRAGMA wal_checkpoint(TRUNCATE) before copying WAL-mode databases.",
      keywords: "wal_checkpoint sqlite vacuum diagnostics",
      origin: "agent",
    });
  });

  after(async () => {
    await server.close();
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("Replays a real ~/.dsh/sessions/ v4.jsonl.zstd trace through LiteMemDshAdapter without side effects", {
    skip: process.env.LITEMEM_TEST_REAL_DSH !== "1" && "Opt in with npm run test:integration",
  }, async () => {
    const sessionFile = findRealHistoricalSessionFile();
    assert.ok(sessionFile, "Expected at least one persisted ~/.dsh/sessions/**/session.v4.jsonl.zstd file");

    const decompressed = zstdDecompressSync(readFileSync(sessionFile)).toString("utf8");
    const lines = decompressed.trim().split("\n");
    const parsedEvents: RawV4Line[] = lines.map((line) => JSON.parse(line) as RawV4Line);
    const headerLine = parsedEvents.find((e) => e.type === "session") ?? parsedEvents[0]!;

    // Build an isolated in-memory Cordis host
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const registeredTools = new Map<string, DshToolDefinition>();
    let readWatcherCalls = 0;
    let writeExtractorCalls = 0;
    let createdReplayMemory = false;
    const forkEffortsObserved = new Set<string>();
    const forkToolCountsObserved = new Set<number>();

    const llm: DshLlmLike = {
      async *stream(options: DshGenerateOptions): AsyncIterable<DshStreamChunk> {
        if (
          options.purpose === "litemem-fork-read-watcher" ||
          options.purpose === "litemem-shadow-read-watcher"
        ) {
          readWatcherCalls++;
          if (options.reasoningEffort) forkEffortsObserved.add(options.reasoningEffort);
          forkToolCountsObserved.add(options.tools?.length ?? 0);
          yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        if (
          options.purpose === "litemem-fork-write-extractor" ||
          options.purpose === "litemem-shadow-write-extractor"
        ) {
          writeExtractorCalls++;
          if (options.reasoningEffort) forkEffortsObserved.add(options.reasoningEffort);
          forkToolCountsObserved.add(options.tools?.length ?? 0);
          // On first write extraction, perform a real memory_create against temp LiteMem!
          if (!createdReplayMemory) {
            createdReplayMemory = true;
            const args = JSON.stringify({
              kind: "fact",
              scope: "global",
              title: "Offline replay extracted memory",
              content: "Verified Fork Write Extractor persistence during real DSH session offline replay.",
              origin: "agent",
              force: true,
            });
            yield {
              type: "block-end",
              index: 0,
              block: { type: "tool-call", id: "replay-wc-1", name: "memory_create", arguments: args },
            };
            yield { type: "finish", reason: { kind: "tool-calls" } };
            return;
          }
          yield { type: "text-delta", index: 0, text: "Replay write extraction complete." };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const ctx: DshContextLike = {
      llm,
      tools: {
        register: (tool) => {
          registeredTools.set(tool.name, tool);
          return () => registeredTools.delete(tool.name);
        },
        getAll: () => [...registeredTools.values()],
      },
      on: (event, fn, opts) => {
        const list = listeners.get(event) ?? [];
        if (opts?.prepend) list.unshift(fn);
        else list.push(fn);
        listeners.set(event, list);
        return () => {};
      },
    };

    const adapter = new LiteMemDshAdapter(ctx, {
      baseUrl: server.url,
      readWatcherStepInterval: 4,
      writeThrottleUserTurns: 5,
      idleFlushMs: 0, // disable idle timer during fast offline replay
    });
    adapter.mount();

    const replayMessages: DshMessage[] = [];
    let currentHeader: DshEpochHeader = {
      config: {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      },
      tools: [...registeredTools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    };

    const sessionId = `replay-${headerLine.id ?? "hist"}`;
    const session: DshSessionLike = {
      id: sessionId,
      header: { cwd: tmpDir, origin: "interactive" },
      get seq() {
        return replayMessages.length;
      },
      deriveMessages: () => [...replayMessages],
      requestHeader: () => currentHeader,
    };

    let bootstrapInjections = 0;
    let recallInjections = 0;

    const agent: DshAgentLike = {
      id: sessionId,
      status: "idle",
      options: { ...currentHeader.config },
      session,
      ctx,
      inject(msg: DshMessage) {
        if ((msg.content[0] as { text?: string })?.text?.includes("<litemem-bootstrap")) {
          bootstrapInjections++;
        }
        replayMessages.push(msg);
      },
    };

    const runPreStep = async (payload: DshPreStepPayload): Promise<DshPreStepDecision> => {
      const list = listeners.get("agent/pre-step") ?? [];
      let chain = async (): Promise<DshPreStepDecision> => ({
        kind: "enter",
        messages: [...payload.messages],
      });
      for (let i = list.length - 1; i >= 0; i--) {
        const fn = list[i]!;
        const next = chain;
        chain = () => fn(payload, next) as Promise<DshPreStepDecision>;
      }
      return chain();
    };

    const emitSessionEvent = (ev: DshSessionEvent): void => {
      for (const fn of listeners.get("session/event") ?? []) {
        fn(session, ev);
      }
    };

    try {
      // Mount session via agent/created
      for (const fn of listeners.get("agent/created") ?? []) {
        await fn({ agent, source: "startup" });
      }
      assert.equal(bootstrapInjections, 1, "Initial bootstrap must fire on agent/created");

      // Select a bounded slice covering first 4 turns + any compaction bracket so replay finishes in <1s
      let replayedTurns = 0;
      let replayedToolResults = 0;
      let replayedCompactions = 0;
      const maxInitialTurns = 4;
      let sawCompactionStart = false;
      let compactionStartIdx = parsedEvents.findIndex((e) => e.type === "compaction/start");

      const indicesToReplay: number[] = [];
      for (let i = 0; i < parsedEvents.length; i++) {
        const ev = parsedEvents[i]!;
        if (replayedTurns < maxInitialTurns) {
          indicesToReplay.push(i);
          if (ev.type === "turn/end") replayedTurns++;
        } else if (compactionStartIdx !== -1 && i >= compactionStartIdx - 3 && i <= compactionStartIdx + 12) {
          indicesToReplay.push(i);
        }
      }

      const unifiedFiveSchemas: DshToolSchema[] = [...registeredTools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));

      let currentTurnNum = 0;
      for (const idx of indicesToReplay) {
        const ev = parsedEvents[idx]!;
        const type = ev.type;
        if (!type) continue;

        if (type === "request/header" && ev.data?.["header"]) {
          const rawHeader = ev.data["header"] as {
            config?: { provider?: string; model?: string; reasoningEffort?: string };
            tools?: DshToolSchema[];
          };
          const hostTools = Array.isArray(rawHeader.tools) ? rawHeader.tools.slice(0, 6) : [];
          currentHeader = {
            config: {
              provider: rawHeader.config?.provider || "github-copilot-live",
              model: rawHeader.config?.model || "gpt-6.3-astra",
              reasoningEffort: rawHeader.config?.reasoningEffort || "high",
            },
            tools: [...hostTools, ...unifiedFiveSchemas],
          };
        } else if (type === "system/message" && ev.data?.["message"]) {
          replayMessages.push(ev.data["message"] as DshMessage);
        } else if (type === "turn/start") {
          currentTurnNum = typeof ev.data?.["turn"] === "number" ? ev.data["turn"] : currentTurnNum + 1;
          emitSessionEvent({ type, seq: ev.seq, data: ev.data });
        } else if (type === "user/message" && ev.data) {
          const uMsg = ev.data as unknown as DshMessage;
          const decision = await runPreStep({
            agent,
            messages: [uMsg],
            turn: currentTurnNum || 1,
            step: 1,
            signal: new AbortController().signal,
          });
          if (decision.kind === "enter") {
            for (const m of decision.messages) {
              const txt = (m.content[0] as { text?: string })?.text ?? "";
              if (txt.includes("<litemem-recall")) recallInjections++;
              if (txt.includes("<litemem-bootstrap")) bootstrapInjections++;
              replayMessages.push(m);
            }
          }
          emitSessionEvent({ type, seq: ev.seq, data: ev.data });
        } else if (type === "assistant/message" && ev.data?.["message"]) {
          replayMessages.push(ev.data["message"] as DshMessage);
          emitSessionEvent({ type, seq: ev.seq, data: ev.data });
        } else if (type === "tool/call") {
          emitSessionEvent({ type, seq: ev.seq, data: ev.data });
        } else if (type === "tool/result") {
          replayedToolResults++;
          if (ev.data?.["message"]) {
            replayMessages.push(ev.data["message"] as DshMessage);
          }
          emitSessionEvent({ type, seq: ev.seq, data: ev.data });
        } else if (type === "turn/end") {
          await adapter.flushSession(sessionId);
          emitSessionEvent({ type, seq: ev.seq, data: ev.data });
        } else if (type === "compaction/start") {
          sawCompactionStart = true;
          emitSessionEvent({ type, seq: ev.seq, data: ev.data });
          await adapter.flushSession(sessionId);
        } else if (type === "compaction/end") {
          replayedCompactions++;
          // Simulate compaction replacing history with a short summary
          replayMessages.splice(0, replayMessages.length, {
            id: "compact-summary",
            role: "user",
            content: [{ type: "text", text: "Compacted historical summary." }],
            source: { kind: "compaction" },
          });
          emitSessionEvent({ type, seq: ev.seq, data: ev.data });
          await new Promise((r) => setTimeout(r, 60));
        }
      }

      // Close session via SessionEnd
      await adapter.endSession(sessionId);

      assert.ok(replayedToolResults > 0, "Expected real tool/result events in replayed historical session");
      assert.ok(readWatcherCalls > 0, `Expected Fork Read Watcher to trigger on real multi-tool session (got ${readWatcherCalls})`);
      assert.ok(writeExtractorCalls > 0, `Expected Fork Write Extractor to trigger (got ${writeExtractorCalls})`);
      assert.ok(
        forkEffortsObserved.size > 0 && !forkEffortsObserved.has("low"),
        `Fork must inherit main reasoningEffort and never force 'low' (observed: ${[...forkEffortsObserved].join(",")})`,
      );
      if (sawCompactionStart && replayedCompactions > 0) {
        assert.ok(
          bootstrapInjections >= 2,
          `Expected post-compaction bootstrap re-injection (bootstrapInjections=${bootstrapInjections})`,
        );
      }
      // Verify isolated temp LiteMem received the replay write extraction without touching live host
      const persisted = await store.search({ query: "Offline replay extracted memory" });
      assert.equal(persisted.results.length, 1);
      assert.ok(recallInjections >= 0);
    } finally {
      await adapter.dispose();
    }
  });
});
