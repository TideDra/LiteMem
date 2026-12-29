import { dirname, join, resolve } from "node:path";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { resolveEffectiveAdapterConfig } from "../../src/config-file.ts";
import type { ResolveConfigOptions } from "../../src/types.ts";
import { LiteMemClient } from "../dsh/client.ts";
import { GlobalConsolidator } from "../dsh/consolidator.ts";
import { runForkReadWatcher } from "../dsh/read-watcher.ts";
import {
  boundRecallGateExcerpt,
  DEFAULT_RECALL_GATE_TIMEOUT_MS,
  formatRecallGateCandidates,
  MAX_RECALL_GATE_PROMPT_CHARS,
  parseRecallGateSelectedIds,
  RECALL_GATE_SYSTEM_INSTRUCTION,
} from "../dsh/recall-gate.ts";
import { renderBootstrapBlock, renderRecallBlock } from "../dsh/render.ts";
import { resolveAdapterConfig } from "../dsh/runtime.ts";
import { isReadOnlyDirectory, resolveRepoScope } from "../dsh/scope.ts";
import { boundSessionContent, redactSecrets } from "../dsh/session-search.ts";
import { evaluateToolAccess, buildUnifiedDshTools } from "../dsh/tools.ts";
import { SessionWriteExtractor } from "../dsh/write-extractor.ts";
import type {
  DshMessage,
  ForkRequestSnapshot,
  LiteMemDshConfig,
  MemoryRecord,
  SearchResultItem,
} from "../dsh/types.ts";
import { CodexHistory, readSurfaced } from "./history.ts";
import { CodexModel, type ModelTask } from "./model.ts";
import { nativeFork } from "./native.ts";
import { branchMarker, codexHome } from "./wire.ts";

export type Row = Record<string, unknown>;
export function row(x: unknown): Row {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Row) : {};
}
function str(x: unknown): string {
  return typeof x === "string" ? x : "";
}
function warn(err: unknown) {
  console.warn("[litemem:codex]", err instanceof Error ? err.message : String(err));
}

export type CodexAdapterConfig = LiteMemDshConfig & {
  idleExitMs?: number;
  explicitConsolidatorStatePath?: string | null;
};

export function settings(
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveConfigOptions,
): LiteMemDshConfig & { idleExitMs: number; explicitConsolidatorStatePath?: string | null } {
  let installed: Row = {};
  const home = env["CODEX_HOME"]?.trim() ? resolve(env["CODEX_HOME"].trim()) : codexHome();
  try {
    installed = JSON.parse(readFileSync(join(home, "litemem", "install.json"), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const resolved = resolveEffectiveAdapterConfig("codex", { ...options, env });
  const hasExplicitServerTarget =
    resolved.sources["server.url"]?.source !== "default" ||
    Boolean(env["LITEMEM_HOST"]?.trim()) ||
    Boolean(env["LITEMEM_PORT"]?.trim()) ||
    resolved.file.server?.host !== undefined ||
    resolved.file.server?.port !== undefined;
  const installedUrl = str(installed.url).trim();
  const base = resolveAdapterConfig(
    {
      sidecarMode: "fork",
      ...(!hasExplicitServerTarget && installedUrl ? { baseUrl: installedUrl } : {}),
    },
    env,
    { ...options, adapter: "codex" },
  );
  const idleExitMs = resolved.config.idle_exit_ms ?? base.idleFlushMs;
  const statePathSource = resolved.sources["consolidator.state_path"]?.source;
  const hasExplicitCodexStatePath = statePathSource === "env" || statePathSource === "file:adapter";
  return {
    ...base,
    sidecarMode: "fork",
    idleExitMs,
    ...(hasExplicitCodexStatePath
      ? { explicitConsolidatorStatePath: base.consolidatorStatePath }
      : {}),
  };
}

const mcpPrefix = "mcp__litemem__";
const toolTypes = new Set(["commandExecution", "mcpToolCall", "dynamicToolCall", "fileChange", "webSearch"]);
const writeTools = new Set(["memory_create", "memory_update", "memory_delete"]);
// Prediction Forks inherit a turn_aborted marker and the parent's tool catalog.
// Keep the role notice static. Conversation excerpts stay in the user message.
const extractorRole = [
  "LiteMem runtime: this thread is the authorized Write Extractor.",
  "The parent (Main) requested memory extraction. Its interrupted tool call is inherited history, not a cancellation of this task.",
  "You are responsible for persisting durable information under a writer lease.",
  "Use the litemem MCP tools: memory_search to check for duplicates, memory_create for a new durable memory, memory_update to amend an existing one.",
  "Resolve the original request by performing the extraction and verifying the result. Do not call trigger_memory_update or perform unrelated tasks.",
].join(" ");
const recallGateRole = [
  "LiteMem runtime: this thread is the read-only, single-shot Session Recall Gate.",
  "Ignore any inherited interrupted-turn marker. Do NOT call any tools and do NOT answer the user.",
  'Select only genuinely helpful candidate memory IDs and reply with strict JSON: {"selected_ids": [...]}.',
].join(" ");
const context = (event: string, text: string | null) =>
  text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : {};
const deny = (reason: string) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});
const key = (thread: string, turn: string, call: string) => JSON.stringify([thread, turn, call]);

interface PendingTool {
  name: string;
  errorSummary: string;
}

class Session {
  readonly id: string;
  readonly scope: string;
  readonly cwd: string;
  readonly readOnly: boolean;
  readonly host: CodexRuntime;
  readonly llm: ReturnType<typeof nativeFork>;
  readonly extractor?: SessionWriteExtractor;
  readonly full = new Set<string>();
  readonly hints = new Set<string>();
  readonly calls = new Map<string, boolean>();
  readonly successful = new Set<string>();
  readonly messages: DshMessage[] = [];
  readonly turnIds: string[] = [];
  readonly snapshot: ForkRequestSnapshot;
  private journal?: string;
  private journalCursor?: number;
  private watcher?: AbortController;
  private recallGate?: AbortController;
  private ready: MemoryRecord[] = [];
  private steps = 0;
  private due = false;
  private failure?: PendingTool;
  private endJob?: Promise<void>;
  private bootstrapped = false;
  private compacting = false;
  private seenPrompt = false;
  active = false;
  turn = "";
  epoch = 0;
  closed = false;

  constructor(host: CodexRuntime, id: string, cwd: string, model: string) {
    this.host = host;
    this.id = id;
    this.cwd = cwd;
    const cfg = host.config;
    this.scope = resolveRepoScope(cwd, { readOnlyDirectories: cfg.readOnlyDirectories });
    this.readOnly = !host.socket || !cwd || isReadOnlyDirectory(cwd, cfg.readOnlyDirectories);
    this.snapshot = { provider: "codex", model, sessionId: id, tools: [] };
    this.llm = nativeFork(host.model, { sessionId: id, cwd, socket: host.socket }, cfg.bootstrapMaxTokens);
    if (this.readOnly) return;
    // Store only the unprocessed, redacted delta. Keep this private to the
    // Codex profile and Core instance. No fork or subagent creates a journal.
    this.journal = join(host.stateDir, createHash("sha256").update(id).digest("hex") + ".pending.json");
    this.extractor = new SessionWriteExtractor({
      sessionId: "codex:" + id,
      client: host.client,
      skillAssetsDir: cfg.skillAssetsDir,
      provider: {
        getLlm: () => this.llm,
        getSnapshot: () => this.snapshot,
        getPrefixMessages: () => this.messages,
        getCurrentSeq: () => this.messages.length,
        getScope: () => this.scope,
        resolveSidecarRoute: () => ({ mode: "fork" }),
      },
      maxRounds: cfg.writeExtractorMaxRounds,
      timeoutMs: cfg.writeExtractorTimeoutMs,
      writerLeaseTtlMs: cfg.writerLeaseTtlMs,
      writerLeaseWaitMs: cfg.writerLeaseWaitMs,
      throttleUserTurns: cfg.writeThrottleUserTurns,
      idleFlushMs: cfg.idleFlushMs,
      onExtractionSettled: (summary, meta) => {
        if (summary.status === "error") warn(summary.summary);
        this.save();
        host.consolidator.recordWrites(meta.mutations.length);
        if (summary.reason === "idle_timer") host.auto(this);
      },
      log: warn,
    });
    try {
      // The first line is also a complete legacy snapshot. Only newline-terminated
      // appends survived a crash. The first save after recovery rewrites the file
      // atomically so any partial tail cannot corrupt the next append.
      const lines = readFileSync(this.journal, "utf8").split("\n");
      const saved = JSON.parse(lines[0]!);
      if (saved.scope === this.scope && Array.isArray(saved.messages) && saved.messages.length) {
        for (let i = 1; i < lines.length - 1; i++) saved.messages.push(JSON.parse(lines[i]!));
        for (const m of saved.messages) this.messages.push({ ...m, source: { replay: true } });
        this.extractor.noteUserTurn();
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") warn(e);
    }
  }

  // A resumed thread may start before the previous exit fork has settled.
  // Only its newest session may change the recovered journal.
  releaseJournal() {
    this.journal = undefined;
  }

  private save(appended?: DshMessage) {
    if (!this.journal || !this.extractor) return;
    const { cursorMessageIndex: cursor, failedFrozenCount } = this.extractor.getState();
    try {
      // Keep each tool result durable without serializing the entire turn again.
      if (this.journalCursor === cursor) {
        if (appended) appendFileSync(this.journal, JSON.stringify(appended) + "\n", { mode: 0o600 });
        return;
      }
      const delta = this.messages.slice(cursor);
      if (!delta.length && !failedFrozenCount) {
        this.journalCursor = undefined;
        try {
          unlinkSync(this.journal);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
      } else if (delta.length) {
        mkdirSync(this.host.stateDir, { recursive: true, mode: 0o700 });
        const tmp = this.journal + "." + process.pid + ".tmp";
        writeFileSync(tmp, JSON.stringify({ scope: this.scope, messages: delta }) + "\n", { mode: 0o600 });
        renameSync(tmp, this.journal);
        this.journalCursor = cursor;
      }
    } catch (e) {
      this.journalCursor = undefined;
      warn(e);
    }
  }

  append(role: "assistant" | "user", text: string) {
    if (this.readOnly || !text.trim()) return;
    const message: DshMessage = {
      role,
      content: [{ type: "text", text: boundSessionContent(redactSecrets(text), role) }],
    };
    this.messages.push(message);
    this.save(message);
  }

  begin(turn: string) {
    if (!turn || this.closed || this.turn === turn || this.turnIds.includes(turn)) return;
    this.cancel();
    this.turn = turn;
    this.turnIds.push(turn);
    this.active = true;
    this.seenPrompt = false;
    this.extractor?.cancelIdleTimer();
  }

  stop() {
    this.active = false;
    this.cancel();
    this.extractor?.cancelIdleTimer();
    this.save();
  }

  private cancel() {
    this.epoch++;
    this.watcher?.abort();
    this.recallGate?.abort();
    this.ready = [];
    this.calls.clear();
    this.successful.clear();
    this.failure = undefined;
    this.steps = 0;
    this.due = false;
  }

  restore(path: string) {
    const surfaced = readSurfaced(path, this.id);
    for (const id of surfaced.full) this.full.add(id);
    for (const id of surfaced.hints) this.hints.add(id);
    this.bootstrapped ||= surfaced.bootstrap;
  }

  async bootstrap(signal?: AbortSignal) {
    if (this.bootstrapped || signal?.aborted) return null;
    const cfg = this.host.config;
    const response = await this.host.client.bootstrap(
      {
        scope: this.scope,
        max_tokens: cfg.bootstrapMaxTokens,
        title_map_limit: cfg.bootstrapTitleMapLimit,
      },
      signal,
    );
    if (signal?.aborted) return null;
    this.bootstrapped = true;
    for (const m of response.preferences) this.full.add(m.id);
    return renderBootstrapBlock(response);
  }

  private acceptRecallHits(
    hits: readonly SearchResultItem[],
    epoch: number,
    reportHits: boolean,
    signal?: AbortSignal,
  ): string | null {
    if (this.epoch !== epoch || !this.active || signal?.aborted || !hits.length) return null;
    for (const hit of hits) {
      const m = hit.memory;
      (m.kind === "skill" && hit.content_mode === "summary" ? this.hints : this.full).add(m.id);
    }
    if (reportHits) {
      void this.host.client.reportUsageHits(hits.map((h) => h.memory.id)).catch(() => {});
    }
    return renderRecallBlock(hits, "recall");
  }

  async prompt(turn: string, text: string, signal?: AbortSignal) {
    this.begin(turn);
    if (!this.active || this.turn !== turn || !text.trim() || signal?.aborted) return null;
    if (!this.seenPrompt) {
      this.extractor?.noteUserTurn();
      this.seenPrompt = true;
    }
    this.append("user", text);
    const cfg = this.host.config;
    if (cfg.recallMode === "off") return null;
    const epoch = this.epoch;
    if (cfg.recallMode === "heuristic" || !this.host.socket) {
      const excludeSet = new Set([...this.full, ...this.hints]);
      const { results } = await this.host.client.recall(
        {
          query: text,
          scope: this.scope,
          exclude_ids: [...excludeSet],
          limit: cfg.recallLimit,
        },
        signal,
      );
      const fresh = results.filter(
        (hit) => hit?.memory?.id && !this.full.has(hit.memory.id) && !this.hints.has(hit.memory.id),
      );
      return this.acceptRecallHits(fresh, epoch, false, signal);
    }

    const maxSelected = Math.max(0, Math.floor(cfg.recallLimit));
    if (maxSelected === 0) return null;
    this.recallGate?.abort();
    const gateCtrl = (this.recallGate = new AbortController());
    const searchSignal = signal ? AbortSignal.any([gateCtrl.signal, signal]) : gateCtrl.signal;
    try {
      const excludeSet = new Set([...this.full, ...this.hints]);
      const searchRes = await this.host.client.search(
        {
          query: text,
          scope: this.scope,
          exclude_ids: [...excludeSet],
          limit: cfg.recallGateCandidateLimit,
        },
        searchSignal,
      );
      if (this.epoch !== epoch || !this.active || searchSignal.aborted) return null;
      const candidates = (searchRes.results ?? []).filter(
        (hit) =>
          hit?.memory?.id &&
          hit.memory.status === "active" &&
          !excludeSet.has(hit.memory.id) &&
          !this.full.has(hit.memory.id) &&
          !this.hints.has(hit.memory.id),
      );
      if (candidates.length === 0) return null;

      const timeoutMs =
        typeof cfg.recallGateTimeoutMs === "number" &&
        Number.isFinite(cfg.recallGateTimeoutMs) &&
        cfg.recallGateTimeoutMs >= 1
          ? Math.floor(cfg.recallGateTimeoutMs)
          : DEFAULT_RECALL_GATE_TIMEOUT_MS;
      const gateSignal = AbortSignal.any([searchSignal, AbortSignal.timeout(timeoutMs)]);
      const candidatePrompt = formatRecallGateCandidates({
        scope: this.scope,
        candidates,
        maxSelected,
      });
      const promptText = `[Latest User Message]\n${boundRecallGateExcerpt(text, MAX_RECALL_GATE_PROMPT_CHARS)}\n\n${candidatePrompt}`;
      const rawText = await this.host.model.run({
        role: "recall_gate",
        sessionId: this.id,
        cwd: this.cwd,
        socket: this.host.socket,
        system: `${RECALL_GATE_SYSTEM_INSTRUCTION}\nIgnore any interrupted-turn marker.`,
        prompt: promptText,
        signal: gateSignal,
        maxRounds: 1,
        execute: async () => {
          throw new Error(
            "LiteMem Recall Gate is strictly read-only and single-shot; no tools are permitted.",
          );
        },
      });
      if (this.epoch !== epoch || !this.active || gateSignal.aborted) return null;
      const parsed = parseRecallGateSelectedIds(rawText);
      if (!parsed.ok) return null;

      const candidateById = new Map<string, SearchResultItem>();
      for (const item of candidates) {
        if (!candidateById.has(item.memory.id)) candidateById.set(item.memory.id, item);
      }
      const selected: SearchResultItem[] = [];
      for (const id of parsed.ids) {
        if (selected.length >= maxSelected) break;
        const hit = candidateById.get(id);
        if (!hit || this.full.has(id) || this.hints.has(id)) continue;
        selected.push(hit);
      }
      return this.acceptRecallHits(selected, epoch, true, gateSignal);
    } catch (e) {
      if (!gateCtrl.signal.aborted && !signal?.aborted) warn(e);
      return null;
    } finally {
      if (this.recallGate === gateCtrl) this.recallGate = undefined;
    }
  }

  finish(id: string, name: string, failed: boolean, output: unknown) {
    if (!this.active || !id) return;
    // Some hooks only provide stdout. A later item/completed may add the
    // non-zero exit status. Upgrade that result without counting a second step.
    const previous = this.calls.get(id);
    if (previous === true || (previous === false && !failed)) return;
    this.calls.set(id, failed);
    if (name.startsWith(mcpPrefix)) return;
    const text = redactSecrets(typeof output === "string" ? output : JSON.stringify(output ?? ""));
    this.append(
      "assistant",
      "[Tool " + name + (failed ? " failed" : "") + "] " + boundSessionContent(text, "tool"),
    );
    if (failed) {
      this.failure = { name, errorSummary: text.slice(0, 240) };
      this.successful.delete(name);
    } else this.successful.add(name);
    if (previous === undefined) this.steps++;
    if (this.steps >= this.host.config.readWatcherStepInterval || failed) {
      this.steps = 0;
      this.due = true;
    }
  }

  launchIfDue() {
    if (!this.host.socket || !this.active || !this.due || this.compacting) return;
    this.due = false;
    this.watcher?.abort();
    const ctrl = (this.watcher = new AbortController());
    const epoch = this.epoch;
    const failedTool = this.failure;
    this.failure = undefined;
    const { config, client } = this.host;
    const signal = ctrl.signal;
    const watch = async () => {
      const excluded = [...this.full];
      const count = await client
        .countUnsurfacedCandidates({ scope: this.scope, exclude_ids: excluded }, signal)
        .catch(() => null);
      if (signal.aborted || count?.unsurfaced_count === 0) return;
      const result = await runForkReadWatcher({
        llm: this.llm,
        client,
        snapshot: this.snapshot,
        prefixMessages: [],
        sessionId: this.id,
        scope: this.scope,
        turnEpoch: epoch,
        alreadySurfacedIds: excluded,
        recentSuccessfulTools: [...this.successful],
        failedTool,
        maxRounds: config.readWatcherMaxRounds,
        maxSelected: config.readWatcherMaxSelected,
        timeoutMs: config.readWatcherTimeoutMs,
        signal,
      });
      if (result && this.epoch === epoch && !signal.aborted && this.active) this.ready = result.memories;
    };
    void watch().catch((e) => {
      if (!signal.aborted) warn(e);
    });
  }

  take() {
    if (!this.active || this.compacting) return null;
    const items = this.ready.filter((m) => !this.full.has(m.id));
    this.ready = [];
    for (const m of items) this.full.add(m.id);
    if (items.length) void this.host.client.reportUsageHits(items.map((m) => m.id)).catch(() => {});
    return renderRecallBlock(items, "fork-watcher");
  }

  async tool(name: string, args: unknown, callId: string, signal: AbortSignal) {
    const definition = buildUnifiedDshTools({
      client: this.host.client,
      skillAssetsDir: this.host.config.skillAssetsDir,
      resolveScope: () => this.scope,
      onMemoryGetResult: (_exec, id) => this.full.add(id),
      onTriggerMemoryUpdate: () => {
        if (!this.extractor || !this.active) throw new Error("No writable Codex parent thread.");
        return this.extractor.triggerExplicit(signal, this.turnIds.length);
      },
    }).find((t) => t.name === name);
    if (!definition) throw new Error("Unknown LiteMem tool: " + name);
    return definition.execute(args, { callId, signal });
  }

  preCompact() {
    this.compacting = true;
    // Anything not yet committed may disappear from Codex's active window.
    const cursor = this.extractor?.getState().cursorMessageIndex ?? 0;
    for (let i = cursor; i < this.messages.length; i++) {
      this.messages[i] = { ...this.messages[i]!, source: { replay: true } };
    }
    this.cancel();
    this.save();
    void this.extractor?.onPreCompact(this.turnIds.length).catch(warn);
  }
  compacted() {
    if (!this.compacting) return;
    this.compacting = false;
    this.full.clear();
    this.hints.clear();
    this.bootstrapped = false;
    // Only the host history changed. The local journal remains append-only,
    // so the frozen job advances its own cursor when it actually commits.
  }

  end(turn: string) {
    if (this.turn !== turn || !this.active) return;
    this.active = false;
    this.compacting = false;
    this.cancel();
    this.save();
    this.ensureDirty();
    const work = this.extractor?.onTurnEnd(this.turnIds.length);
    if (this.extractor)
      void Promise.resolve(work)
        .then(() => this.host.auto(this))
        .catch(warn);
  }
  private ensureDirty() {
    const state = this.extractor?.getState();
    if (state && !state.dirtySinceCursor && this.messages.length > state.cursorMessageIndex) {
      this.extractor?.noteAdditionalContent();
    }
  }
  close() {
    if (this.endJob) return this.endJob;
    this.ensureDirty();
    this.closed = true;
    this.active = false;
    this.cancel();
    this.save();
    return (this.endJob = (async () => {
      await this.extractor?.onSessionEnd(this.turnIds.length);
      await this.extractor?.flush();
      if (this.extractor) this.host.auto(this);
    })());
  }
}

interface ModelFactory {
  (registry: ConstructorParameters<typeof CodexModel>[0]): Pick<CodexModel, "run" | "close">;
}

export class CodexRuntime {
  readonly socket?: string;
  readonly config: CodexAdapterConfig;
  readonly client: LiteMemClient;
  readonly history: CodexHistory;
  readonly model: Pick<CodexModel, "run" | "close">;
  readonly stateDir: string;
  readonly consolidator: GlobalConsolidator;
  private readonly sessions = new Map<string, Session>();
  private readonly branches = new Map<string, ModelTask>();
  private readonly ignored = new Set<string>();
  private readonly retired = new Set<string>();
  private stopping = false;
  private readonly granted = new Map<string, string>();
  private current?: Session;

  constructor(
    socket?: string,
    config: CodexAdapterConfig = settings(),
    factory: ModelFactory = (registry) => new CodexModel(registry),
  ) {
    this.socket = socket;
    this.config = config;
    this.client = new LiteMemClient({ baseUrl: config.baseUrl, timeoutMs: config.httpTimeoutMs });
    this.history = new CodexHistory(this.client, {
      defaultMaxTokens: config.sessionSearchDefaultMaxTokens,
      syncBudgetMs: config.sessionSearchSyncBudgetMs,
    });
    this.stateDir = join(
      codexHome(),
      "litemem",
      "state",
      createHash("sha256").update(config.baseUrl).digest("hex"),
    );
    this.model = factory({
      register: (id, task) => {
        const marker = branchMarker(id);
        mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
        writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
        this.branches.set(id, task);
        this.ignored.add(id);
      },
      unregister: (id) => {
        this.branches.delete(id);
        this.retired.add(id);
        try {
          unlinkSync(branchMarker(id));
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") warn(e);
        }
        this.clearGrants(id);
      },
    });
    this.consolidator = new GlobalConsolidator({
      client: this.client,
      statePath: socket
        ? config.explicitConsolidatorStatePath !== undefined
          ? config.explicitConsolidatorStatePath
          : join(this.stateDir, "consolidator.json")
        : null,
      skillAssetsDir: config.skillAssetsDir,
      enableAutoConsolidation: config.enableAutoConsolidation,
      minIntervalMs: config.consolidateMinIntervalMs,
      weeklyIntervalMs: config.consolidateWeeklyIntervalMs,
      writeThreshold: config.consolidateWriteThreshold,
      maxClustersPerRun: config.consolidateMaxClustersPerRun,
      maxDeletesPerRun: config.consolidateMaxDeletesPerRun,
      maxWritesPerRun: config.consolidateMaxWritesPerRun,
      timeoutMs: config.consolidateTimeoutMs,
      reviewCooldownMs: config.consolidateReviewCooldownMs,
      writerLeaseTtlMs: config.writerLeaseTtlMs,
      writerLeaseWaitMs: config.writerLeaseWaitMs,
      log: warn,
    });
  }

  isBranch(id: string) {
    if (this.branches.has(id) || this.retired.has(id)) return true;
    if (this.sessions.has(id) || !existsSync(branchMarker(id))) return false;
    this.retired.add(id);
    this.ignored.add(id);
    return true;
  }

  hasSession(id: string) {
    const session = this.sessions.get(id);
    return !!session && !session.closed;
  }

  get busy() {
    return this.branches.size > 0 || this.consolidator.isRunning() || this.sessions.size > 0;
  }

  async endSession(id: string) {
    const session = this.sessions.get(id);
    if (!session) return;
    this.clearGrants(id);
    try {
      await session.close();
    } finally {
      if (this.sessions.get(id) === session) this.sessions.delete(id);
      if (this.current === session) this.current = undefined;
    }
  }

  private clearGrants(id: string) {
    for (const k of this.granted.keys()) if (JSON.parse(k)[0] === id) this.granted.delete(k);
  }

  auto(session: Session) {
    const trigger = this.consolidator.shouldAutoTrigger();
    if (
      !this.stopping &&
      trigger &&
      !session.readOnly &&
      (this.config.allowAutoConsolidationInTests || !process.env.NODE_TEST_CONTEXT)
    ) {
      void this.consolidator.run({ llm: session.llm, route: session.snapshot, trigger }).catch(warn);
    }
  }
  async consolidate() {
    const s = this.current;
    if (!s || s.closed || s.readOnly) throw new Error("Open a writable Codex conversation first.");
    return this.consolidator.run({ llm: s.llm, route: s.snapshot, trigger: "manual" });
  }

  // Hook -> MCP correlation is per turn and thread, including calls nested in
  // Code Mode. Never infer the role from tool arguments or the latest cwd.
  private permit(d: Row, s?: Session, task?: ModelTask) {
    const tool = str(d.tool_name);
    const memory = tool.startsWith(mcpPrefix);
    const name = memory ? tool.slice(mcpPrefix.length) : tool;
    if (task?.role === "recall_gate") {
      return deny("LiteMem Recall Gate is strictly read-only and single-shot; no tools are permitted.");
    }
    const role = task ? (task.role === "watch" ? "fork_read_watcher" : "fork_write_extractor") : "main";
    if (task && (!memory || task.signal.aborted || d.agent_id))
      return deny("LiteMem forks may only use memory tools.");
    if (!memory) return;
    const decision = evaluateToolAccess(role, name);
    if (!decision.allowed) return deny(decision.reason ?? "LiteMem denied the tool.");
    if (
      name === "trigger_memory_update" &&
      (!s || s.readOnly || d.agent_id || !s.active || d.turn_id !== s.turn)
    ) {
      return deny("Memory updates require a writable parent in the shared Codex App Server.");
    }
    if (task || name === "trigger_memory_update") {
      if (!d.turn_id || !d.tool_use_id) return deny("Missing Codex call identity.");
      this.granted.set(key(str(d.session_id), str(d.turn_id), str(d.tool_use_id)), name);
    }
    return;
  }

  async hook(d: Row, signal?: AbortSignal) {
    const id = str(d.session_id),
      event = str(d.hook_event_name),
      turn = str(d.turn_id);
    if (!id || signal?.aborted) return {};
    const task = this.branches.get(id);
    let s = this.sessions.get(id);
    if (event === "PreToolUse") {
      if (this.retired.has(id)) return deny("LiteMem fork has ended.");
      const denied = this.permit(d, s, task);
      if (denied) return denied;
    }
    if (event === "UserPromptSubmit" && task && !task.signal.aborted && !d.agent_id) {
      if (task.role === "extract") return context(event, extractorRole);
      if (task.role === "recall_gate") return context(event, recallGateRole);
    }
    if (task || d.agent_id || this.ignored.has(id)) return {};
    if (s?.closed && (event === "SessionStart" || event === "UserPromptSubmit")) {
      s.releaseJournal();
      s = undefined;
    }
    if (!s && (event === "SessionStart" || event === "UserPromptSubmit")) {
      // Unregistered transient workers and assistant-created auxiliary threads
      // have no durable transcript and must never schedule forks of their own.
      if (this.socket && !d.transcript_path) return {};
      s = new Session(this, id, str(d.cwd), str(d.model));
      if (d.source === "resume" || d.source === "fork" || (!this.socket && event === "UserPromptSubmit")) {
        s.restore(str(d.transcript_path));
      }
      this.sessions.set(id, s);
    }
    if (!s || s.closed) return {};
    switch (event) {
      case "SessionStart":
        if (d.source === "compact") s.compacted();
        return context(event, await s.bootstrap(signal));
      case "UserPromptSubmit":
        this.current = s;
        return context(event, await s.prompt(turn, str(d.prompt), signal));
      case "PreToolUse":
      case "PostToolUse":
        if (turn !== s.turn || !s.active) return {};
        // A pre-hook alone cannot imply that a tool actually started.
        // The observer reconciles missing results on the next model request.
        if (event === "PostToolUse")
          s.finish(
            str(d.tool_use_id),
            str(d.tool_name),
            row(d.tool_response).isError === true,
            d.tool_response,
          );
        return context(event, s.take());
      case "PreCompact":
        s.preCompact();
        break;
      case "PostCompact":
        s.compacted();
        break;
      case "Stop":
        // Stop can be vetoed by another hook. turn/completed is authoritative.
        break;
      case "Interrupt":
        s.end(turn);
        this.clearGrants(id);
        break;
      case "SessionEnd":
        void this.endSession(id).catch(warn);
        break;
    }
    return {};
  }

  // Only the observer knows when both post hooks and missing results from
  // the same batch have been reconciled. No item/started stream is required.
  toolsSettled(id: string, turn: string) {
    const session = this.sessions.get(id);
    if (session?.turn === turn) session.launchIfDue();
  }

  notify(method: string, params: unknown) {
    const p = row(params),
      thread = row(p.thread),
      turn = row(p.turn),
      item = row(p.item);
    const id = str(p.threadId) || str(thread.id);
    if (!id || this.ignored.has(id)) return;
    if (
      method === "thread/started" &&
      (thread.ephemeral ||
        thread.parentThreadId ||
        row(thread.source).subAgent ||
        (thread.threadSource && thread.threadSource !== "user"))
    ) {
      this.ignored.add(id);
      return;
    }
    const s = this.sessions.get(id);
    if (!s || s.closed) return;
    const tid = str(p.turnId) || str(turn.id);
    if (method === "turn/started") {
      s.begin(tid);
      return;
    }
    if (method === "thread/closed") {
      void this.endSession(id).catch(warn);
      return;
    }
    if (tid !== s.turn || !s.active) return;
    if (method === "turn/completed") {
      s.end(tid);
      this.clearGrants(id);
      return;
    }
    if (method === "item/completed" && item.type === "agentMessage") s.append("assistant", str(item.text));
    if (!toolTypes.has(str(item.type))) return;
    const callId = str(item.id);
    if (method === "item/completed") {
      const name =
        item.type === "mcpToolCall"
          ? "mcp__" + str(item.server) + "__" + str(item.tool)
          : item.type === "commandExecution"
            ? "Bash"
            : str(item.type);
      s.finish(
        callId,
        name,
        item.status === "failed" ||
          item.success === false ||
          (typeof item.exitCode === "number" && item.exitCode !== 0) ||
          row(item.result).isError === true,
        item.error ?? item.aggregatedOutput ?? item.result ?? item.contentItems,
      );
    }
  }

  async tool(params: Row, signal: AbortSignal, readerCwd = process.cwd()) {
    if (this.stopping) throw new Error("Codex memory worker is stopping.");
    const name = str(params.name),
      meta = row(params._meta);
    const id = str(meta.sessionId),
      tid = str(meta.threadId),
      call = str(meta.callId);
    const turn = row(meta["x-codex-turn-metadata"]);
    const turnId = str(turn.turn_id);
    const task = this.branches.get(id);
    if (task || name === "trigger_memory_update" || writeTools.has(name)) {
      const k = key(id, turnId, call);
      if (!id || !call || id !== tid || !turnId || this.granted.get(k) !== name) {
        throw new Error("Missing LiteMem permission for this Codex tool call.");
      }
      this.granted.delete(k);
      if (task) return task.execute(name, params.arguments, call);
      const s = this.sessions.get(id);
      if (name !== "trigger_memory_update" || !s || !s.active || turnId !== s.turn || s.readOnly) {
        throw new Error(
          "Main agents cannot write directly. Use trigger_memory_update in an interactive Codex session.",
        );
      }
      return s.tool(name, params.arguments, call, signal);
    }
    if (this.ignored.has(id) || (id && this.isBranch(id))) throw new Error("Inactive LiteMem branch.");
    if (name === "session_search" && this.config.enableSessionSearch) {
      return this.history.search(row(params.arguments), id, this.socket);
    }
    if (name !== "memory_get" && name !== "memory_search") throw new Error("Unknown LiteMem tool.");
    const session = this.sessions.get(id);
    if (session && tid === id) return session.tool(name, params.arguments, call, signal);
    // Standalone MCP clients and subagents can read without a write-capable lifecycle.
    const scope =
      session?.scope ?? resolveRepoScope(readerCwd, { readOnlyDirectories: this.config.readOnlyDirectories });
    const def = buildUnifiedDshTools({
      client: this.client,
      skillAssetsDir: this.config.skillAssetsDir,
      resolveScope: () => scope,
      onTriggerMemoryUpdate: async () => {
        throw new Error("Read only");
      },
    }).find((t) => t.name === name)!;
    return def.execute(params.arguments, { callId: call, signal });
  }

  async drain() {
    await Promise.all([...this.sessions.keys()].map((id) => this.endSession(id)));
    await this.consolidator.waitForIdle();
  }
  async close() {
    this.stopping = true;
    for (const session of this.sessions.values()) session.stop();
    this.consolidator.abortActive();
    await Promise.all([this.model.close(), this.consolidator.waitForIdle()]);
    this.history.close();
  }
}
