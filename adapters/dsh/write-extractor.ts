import { formatSkillAssetsPlaceholder } from "../../src/config.ts";
import { LiteMemClientError, type LiteMemClient } from "./client.ts";
import {
  extractCompletePairedPrefix,
  runForkLlmLoop,
  summarizeTruncatedTail,
  type ForkLoopResult,
  type ForkToolOutcome,
} from "./fork-runner.ts";
import { writerBoundary, writerBoundaryId } from "./render.ts";
import type { ParallelShadowSession } from "./shadow-session.ts";
import { executeLiteMemForkTool } from "./tools.ts";
import type {
  CreateResponse,
  DeleteResponse,
  DshLlmLike,
  DshMessage,
  ForkRequestSnapshot,
  FrozenExtractionInput,
  MemoryRecord,
  ResolvedSidecarRoute,
  SearchResponse,
  UpdateResponse,
  WriteExtractionSummary,
  WriteMutationRecord,
  WriteTriggerReason,
} from "./types.ts";

export interface WriteExtractorContextProvider {
  getLlm(): DshLlmLike | undefined;
  getSnapshot(): ForkRequestSnapshot | undefined;
  getPrefixMessages(): readonly DshMessage[];
  getCurrentSeq(): number;
  appendBoundary?(message: DshMessage): void;
  getScope(): string;
  resolveSidecarRoute?(snapshot: ForkRequestSnapshot): ResolvedSidecarRoute;
  getShadowSession?(): ParallelShadowSession | undefined;
}

export interface WriteExtractorOptions {
  sessionId: string;
  client: LiteMemClient;
  provider: WriteExtractorContextProvider;
  skillAssetsDir?: string;
  maxRounds: number;
  timeoutMs: number;
  writerLeaseTtlMs?: number;
  writerLeaseWaitMs?: number;
  throttleUserTurns: number;
  idleFlushMs: number;
  now?: () => number;
  onExtractionSettled?: (
    summary: WriteExtractionSummary,
    meta: {
      triggerTurn: number | null;
      completedAt: number;
      mutations: readonly WriteMutationRecord[];
    },
  ) => void;
  log?: (message: string) => void;
}

interface ExplicitWaiter {
  signal?: AbortSignal;
  triggerTurn: number | null;
  resolve: (summary: WriteExtractionSummary) => void;
  cleanup: () => void;
  aborted: boolean;
}

interface PendingBackground {
  reason: WriteTriggerReason;
  triggerTurn: number | null;
  waiters: Array<(summary: WriteExtractionSummary) => void>;
}

interface FrozenCompactionJob {
  reason: "pre_compact";
  triggerTurn: number | null;
  frozen: FrozenExtractionInput;
  waiters: Array<(summary: WriteExtractionSummary) => void>;
}

const TRIGGER_PRIORITY: Record<WriteTriggerReason, number> = {
  idle_timer: 1,
  turn_end_throttle: 2,
  explicit_tool: 3,
  pre_compact: 4,
  session_end: 5,
};

const MAX_RETAINED_FAILED_FROZEN = 3;

export function buildWriteExtractorPrompt(params: {
  scope: string;
  reason: WriteTriggerReason;
  cursorFromMessageIndex: number;
  totalMessages: number;
  checkpoint?: string;
  includePreviousBatch?: boolean;
  truncatedTailSummary?: string;
  maxRounds?: number;
  skillAssetsDir?: string;
}): string {
  const skillAssetsPlaceholder = formatSkillAssetsPlaceholder(params.skillAssetsDir);
  const start = params.includePreviousBatch
    ? "Start with the assistant tool calls and their results immediately BEFORE this marker, then include everything after it up to this instruction."
    : "Inspect only content after this marker and before this instruction.";
  const lines: string[] = [
    "[LiteMem Fork Write Extractor — Single-Writer Memory Persistence]",
    `Current scope: ${params.scope}`,
    `Trigger reason: ${params.reason}`,
    params.checkpoint
      ? `Incremental window: the last committed boundary is <litemem-checkpoint id="${params.checkpoint}" /> in the conversation. ${start} Earlier content is background only. Ignore all other checkpoints, including later failed attempts. Never extract checkpoint notices.`
      : params.cursorFromMessageIndex === 0
        ? "Incremental window: no prior checkpoint is committed. Inspect the conversation before this instruction. Ignore all checkpoint notices."
        : `Incremental window: inspect ONLY new conversation content after message #${params.cursorFromMessageIndex} (paired prefix length: ${params.totalMessages}).`,
  ];

  if (typeof params.maxRounds === "number" && params.maxRounds > 0) {
    lines.push(
      `Round budget: ${params.maxRounds} rounds total (your final round must stop without calling tools). Batch \`memory_search(queries: [...])\` and issue independent create/update/delete calls in parallel so all updates finish within budget.`,
    );
  }

  if (params.truncatedTailSummary && params.truncatedTailSummary.trim().length > 0) {
    lines.push(
      "Additional in-progress turn delta (pending tool batch omitted from prefix to preserve valid tool_call/tool_result pairing):",
      params.truncatedTailSummary.trim(),
    );
  }

  lines.push(
    "What to extract & classification (`kind`, `scope`, `origin`):",
    "- `preference`: user rules, redlines, and workflow/style preferences (`origin: \"user\"` when stated by the user; `scope: \"global\"` for cross-project habits, current `repo:...` for project-specific conventions).",
    "- `experience`: verified reusable debugging pitfalls, hard-won root-cause lessons & non-obvious invariants from substantial bugfixes/PRs, workarounds, distilled workflows for recurring tasks, engineering/experimental lessons, and **standalone reusable repository build/test/toolchain workflows & environment quirks** (exact package manager, targeted test command flags, build/typecheck prerequisites, known pre-existing failing tests — distill these into their own dedicated memory rather than burying them inside PR summaries).",
    "- `fact`: verified non-obvious external/project facts not visible in code (hosts/IPs/SSH/storage paths, ports, domain rules), plus cross-session durable architectural/contract decisions, verified experimental conclusions (key metrics & artifact/report paths), completed development milestones, and substantial single-PR/bugfix work that introduces important contract changes or verified behavior changes worth recalling in future sessions.",
    `- \`skill\`: durable multi-step SOP/playbook/runbook (structured \`#\`/\`##\` markdown sections, exact commands/flags, parameter tables, verification steps, exact durable absolute script paths—repo path for \`repo:...\` skills or \`${skillAssetsPlaceholder}\` for \`global\` helpers, never ephemeral \`/tmp\` paths; \`scope: "repo:..."\` for repo procedures or \`"global"\` for cross-repo procedures).`,
    "What NOT to save:",
    "- Routine code structure, function signatures, or docs easily derivable from current repo files or `git log`.",
    "- Trivial/routine patch changelogs — minor localized diffs or mechanical `\"Outcome: fixed/edited X in file Y\"` summaries (including raw test pass counts) with no reusable lesson or broader impact already captured in `git log` (DO still capture substantial / high-impact single-PR or bugfix work when it introduces important architectural/contract changes, non-obvious invariants, hard-won root-cause lessons, or verified behavior changes worth recalling in future sessions, as well as cross-session architectural decisions, verified experimental conclusions with key metrics & artifact/report paths, and completed development milestones).",
    "- Unverified fixes, speculative root causes, or changes whose tests/verifications did NOT pass (never persist an unverified fix or speculative guard as a verified `fact` or `experience`).",
    "- Ephemeral step-by-step progress, transient chatter, one-off status updates, or unverified hypotheses/guesses.",
    "- Secrets, API keys, tokens, or passwords.",
    "Field & granularity discipline:",
    "- `applies_when`: concrete trigger condition so future agents know when the memory applies.",
    "- `keywords`: exact identifiers, error codes, CLI flags, and bilingual/alias terms (high-weight BM25 index).",
    "- `content`: concise and self-contained for `preference`/`experience`/`fact` (`preference`: Rule + Why; `experience`: Symptom + Root Cause + Fix (or ordered Steps + Verification + Gotchas); decisions/milestones: Outcome + Key Metrics/Rationale + Artifact/Report Paths; convert relative dates to `YYYY-MM-DD`). For `skill`: keep complete structured `#`/`##` markdown SOP (do NOT compress into 400 chars).",
    "- `pinned`: default `false`. Set `pinned: true` ONLY for unconditional strong user preferences or explicit must-follow requirements/redlines that belong in every bootstrap; for `skill`, set `pinned: true` ONLY for core repo SOPs or must-not-miss global SOPs deserving a 1-line bootstrap title (never full body); keep scenario-specific `global` rules `false` for on-demand recall.",
    "- Keep one cohesive topic per memory (neither cram unrelated topics into one mega-entry nor fragment one rule into multiple micro-entries).",
    "- Recurring tasks -> unified workflow: when the user repeatedly asks for similar multi-step tasks or multiple recurring same-topic `experience` entries accumulate, consolidate/promote them into ONE `skill` (or concise `experience`/`preference`) with a clear `applies_when` trigger and ordered steps via `memory_update(..., kind: \"skill\", replaces: [...])`.",
    "Instructions:",
    "1. ALWAYS call `memory_search` first to check for existing memories before creating new ones.",
    "2. SKILL ANTI-SHRINKAGE: `memory_search` returns truncated summaries (`content_mode: \"summary\"`) for long skills. Before calling `memory_update` on ANY existing `skill`, ALWAYS call `memory_get(id)` first to fetch its full untruncated content; apply targeted incremental additions/corrections only and NEVER compress, summarize away, or drop still-valid commands, flags, checklists, or parameter tables.",
    "3. If an existing memory covers the same topic (or `memory_create` returns `status: 'similar_exists'`), call `memory_update` (using `replaces: [...]` to supersede redundant duplicates atomically) instead of creating duplicates, preserving all still-valid, non-conflicting details from every merged memory. Always pass `expected_updated_at` set to that memory's `updated_at` from `memory_search`/`memory_get`; if `memory_update` returns `CONFLICT` with a newer `current` record, merge with `current` and retry using `current.updated_at`.",
    "4. Soft-delete contradicted/obsolete memories via `memory_delete` when clearly invalidated, passing `expected_updated_at` from `memory_search`/`memory_get` (and re-evaluating `current` if `CONFLICT` is returned).",
    "5. Only `memory_search`, `memory_get`, `memory_create`, `memory_update`, and `memory_delete` are allowed. Do NOT call `trigger_memory_update` or any host tools.",
    "6. When finished (or if nothing durable needs saving), reply with a brief 1-sentence acknowledgement.",
  );

  return lines.join("\n");
}

/**
 * Build the concise `[EXTRACT]` instruction appended after the Main delta block
 * in Parallel Shadow mode (detailed extraction/consolidation rules live in the static
 * Shadow system prompt at index 0).
 *
 * A5: Uses exact, unambiguous inclusive 1-based message indexing matching `[Msg #1]..[Msg #N]`
 * in `formatMainDeltaForShadow` (e.g. `cursorFromMessageIndex = 0, totalMessages = 1` ->
 * `new Main message #1`; `cursorFromMessageIndex = 5, totalMessages = 6` -> `new Main message #6`).
 */
export function buildShadowExtractInstruction(params: {
  scope: string;
  reason: WriteTriggerReason;
  cursorFromMessageIndex: number;
  totalMessages: number;
  hasTruncatedTail?: boolean;
  maxRounds?: number;
}): string {
  const safeCursor = Math.max(0, params.cursorFromMessageIndex);
  const safeTotal = Math.max(0, params.totalMessages);
  const startOneBased = safeCursor + 1;
  const endOneBased = safeTotal;

  let windowLine: string;
  if (safeTotal === 0 || startOneBased > endOneBased) {
    windowLine = `Incremental extraction window: no new Main messages beyond #${safeTotal} (total messages: ${safeTotal}).`;
  } else {
    const targetPhrase =
      startOneBased === endOneBased
        ? `new Main message #${startOneBased}`
        : `new Main messages #${startOneBased}..#${endOneBased}`;
    const priorNote =
      safeCursor > 0
        ? `; messages #1..#${safeCursor} are background intent/consolidation context only`
        : "";
    const tailNote = params.hasTruncatedTail
      ? " (including in-progress pending tool-call messages)"
      : "";
    windowLine = `Incremental extraction window: inspect ONLY ${targetPhrase}${tailNote} (total messages: ${safeTotal}${priorNote}).`;
  }

  const lines: string[] = [
    "[EXTRACT]",
    `Current scope: ${params.scope}`,
    `Trigger reason: ${params.reason}`,
    windowLine,
  ];

  if (typeof params.maxRounds === "number" && params.maxRounds > 0) {
    lines.push(
      `Round budget: ${params.maxRounds} rounds total (final round must stop without calling tools). Batch \`memory_search(queries: [...])\` and issue independent create/update/delete calls in parallel.`,
    );
  }

  lines.push(
    "Always call `memory_search` first before creating; before updating any existing `skill`, ALWAYS call `memory_get(id)` first to fetch full untruncated content (never shrink or drop valid commands/flags/tables); use `memory_update(..., replaces: [...], expected_updated_at)` to consolidate duplicates/updates (merge & retry on `CONFLICT`); soft-delete invalidated memories with `memory_delete(..., expected_updated_at)`. Reply with a brief 1-sentence acknowledgement when finished.",
  );

  return lines.join("\n");
}

interface RunMutationTracker {
  createdIds: string[];
  updatedIds: string[];
  supersededIds: string[];
  deletedIds: string[];
  mutations: WriteMutationRecord[];
  toolCallsExecuted: number;
}

function readOptionalReason(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const raw = (args as Record<string, unknown>)["reason"];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

function isWriteToolName(toolName: string): boolean {
  return (
    toolName === "memory_create" ||
    toolName === "memory_update" ||
    toolName === "memory_delete"
  );
}

function writeTargetKey(
  toolName: string,
  args: unknown,
  fallbackIndex: number,
  prefix: "unkeyed" | "invalid" = "unkeyed",
): string {
  const obj =
    args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : null;
  if (typeof obj?.["id"] === "string" && obj["id"].trim().length > 0) {
    return `id:${obj["id"].trim()}`;
  }
  if (typeof obj?.["title"] === "string" && obj["title"].trim().length > 0) {
    return `title:${obj["title"].trim().toLowerCase()}`;
  }
  return `${prefix}:${toolName}#${fallbackIndex}`;
}

interface WriteFailureEntry {
  message: string;
  atRound: number;
}

function clearRecoveredWriteError(
  errors: Map<string, WriteFailureEntry>,
  toolName: "memory_create" | "memory_update" | "memory_delete",
  args: unknown,
  currentRound: number,
): void {
  if (errors.size === 0) return;

  const obj =
    args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : null;
  let clearedExact = false;
  if (typeof obj?.["id"] === "string" && obj["id"].trim().length > 0) {
    const k = `id:${obj["id"].trim()}`;
    const entry = errors.get(k);
    if (entry && entry.atRound < currentRound) {
      errors.delete(k);
      clearedExact = true;
    }
  }
  if (typeof obj?.["title"] === "string" && obj["title"].trim().length > 0) {
    const k = `title:${obj["title"].trim().toLowerCase()}`;
    const entry = errors.get(k);
    if (entry && entry.atRound < currentRound) {
      errors.delete(k);
      clearedExact = true;
    }
  }
  if (clearedExact) return;

  // Clear one oldest earlier-round unkeyed/invalid failure for the same write tool.
  const prefixes =
    toolName === "memory_update"
      ? [
          "invalid:memory_update#",
          "unkeyed:memory_update#",
          "invalid:memory_create#",
          "unkeyed:memory_create#",
        ]
      : [`invalid:${toolName}#`, `unkeyed:${toolName}#`];

  for (const [key, entry] of errors.entries()) {
    if (entry.atRound < currentRound && prefixes.some((p) => key.startsWith(p))) {
      errors.delete(key);
      return;
    }
  }
}

/**
 * Single-Writer Fork Write Extractor per DESIGN.md §4.3 + Audit D1/D3a/D3b/D4 fixes:
 * - Maintains per-session incremental cursor + compaction generation isolation.
 * - Uses complete tool_call/tool_result paired prefixes without mutating history or faking results (D1).
 * - Full `exec.signal` propagation with queued/in-flight cancellation isolation & listener cleanup (D3a).
 * - Strict terminal completion & unrecovered write error verification; factual summaries only (D3b).
 * - Synchronous pre-compaction snapshot freeze preserved across queueing & retries; failed compaction
 *   preserves dirty/cursor; old-generation completion never clears new-generation state (D4).
 */
export class SessionWriteExtractor {
  private readonly opts: WriteExtractorOptions;
  private pendingBatchId?: string;
  private batchCheckpoint?: string;
  private needsBaseline = false;

  private cursorSeq = 0;
  private cursorMessageIndex = 0;
  private compactionGeneration = 0;
  private userTurnsSinceCursor = 0;
  private dirtySinceCursor = false;

  private inFlight: Promise<WriteExtractionSummary> | null = null;
  private readonly frozenCompactionQueue: FrozenCompactionJob[] = [];
  private readonly failedFrozenJobs: Array<{ frozen: FrozenExtractionInput; triggerTurn: number | null }> = [];
  private pendingBackground: PendingBackground | null = null;
  private readonly pendingExplicit: ExplicitWaiter[] = [];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(opts: WriteExtractorOptions) {
    this.opts = opts;
  }

  /** Only the committed cursor identifies a usable checkpoint. A later marker may
   * belong to a failed attempt, even when it is still the last surface node. */
  private appendCheckpoint(index: number): number {
    const provider = this.opts.provider;
    if (!provider.appendBoundary || index === 0) return index;
    try {
      const messages = provider.getPrefixMessages();
      if (messages.length !== index || writerBoundaryId(messages.at(-1))) return index;
      if (extractCompletePairedPrefix(messages).truncatedMessages.length) return index;
      const marker = writerBoundary();
      provider.appendBoundary(marker);
      if (provider.getPrefixMessages()[index]?.id === marker.id) return index + 1;
    } catch (err) {
      this.opts.log?.(`Unable to append writer checkpoint: ${String(err)}`);
    }
    return index;
  }

  get needsCheckpoint(): boolean {
    return this.needsBaseline || !!this.pendingBatchId;
  }

  markPendingBoundary(): void {
    if (this.needsBaseline) {
      this.needsBaseline = false;
      this.cursorMessageIndex = this.appendCheckpoint(this.cursorMessageIndex);
    }
    if (!this.pendingBatchId) return;
    const messages = this.opts.provider.getPrefixMessages();
    const batch = messages.slice(this.cursorMessageIndex);
    const id = this.pendingBatchId;
    this.pendingBatchId = undefined;
    if (batch[0]?.id !== id || batch[0].role !== "assistant" || batch.length < 2 ||
        !batch.slice(1).every(m => m.role === "tool")) return;
    const end = messages.length;
    if (this.appendCheckpoint(end) > end) {
      this.batchCheckpoint = writerBoundaryId(this.opts.provider.getPrefixMessages()[end]);
    }
  }

  /** Current cursor & queue telemetry for diagnostics and tests. */
  getState(): {
    cursorSeq: number;
    cursorMessageIndex: number;
    compactionGeneration: number;
    userTurnsSinceCursor: number;
    dirtySinceCursor: boolean;
    isInFlight: boolean;
    hasPending: boolean;
    pendingFrozenCount: number;
    failedFrozenCount: number;
    hasIdleTimer: boolean;
  } {
    return {
      cursorSeq: this.cursorSeq,
      cursorMessageIndex: this.cursorMessageIndex,
      compactionGeneration: this.compactionGeneration,
      userTurnsSinceCursor: this.userTurnsSinceCursor,
      dirtySinceCursor: this.dirtySinceCursor,
      isInFlight: this.inFlight !== null,
      hasPending:
        this.frozenCompactionQueue.length > 0 ||
        this.pendingBackground !== null ||
        this.pendingExplicit.length > 0,
      pendingFrozenCount: this.frozenCompactionQueue.length,
      failedFrozenCount: this.failedFrozenJobs.length,
      hasIdleTimer: this.idleTimer !== null,
    };
  }

  /** Content after a mid-turn extraction still needs an idle or exit flush. */
  noteAdditionalContent(): void {
    this.dirtySinceCursor = true;
  }

  noteUserTurn(): void {
    this.cancelIdleTimer();
    this.userTurnsSinceCursor++;
    this.dirtySinceCursor = true;
  }

  /**
   * Initialize the incremental cursor when adopting/resuming an already-persisted session
   * so subsequent extractions focus on newly appended messages without re-scanning older turns.
   */
  seedResumedCursor(messageCount: number, currentSeq: number): void {
    if (this.cursorMessageIndex === 0 && !this.dirtySinceCursor && messageCount > 0) {
      this.needsBaseline = true;
      this.cursorMessageIndex = Math.max(0, messageCount);
      this.cursorSeq = Math.max(this.cursorSeq, currentSeq);
    }
  }

  /**
   * Called on `compaction/end`.
   * D4: When compaction FAILED (`error` present), DO NOT reset cursor, generation, or dirty state!
   * Only advance generation and reset message index when compaction succeeded.
   */
  onCompactionEnd(newMessageCount: number, currentSeq: number, error?: unknown): void {
    const hasError =
      (typeof error === "string" && error.trim().length > 0) ||
      (error !== undefined && error !== null && error !== false && typeof error !== "string");
    if (hasError) {
      this.opts.log?.(
        `compaction/end reported error (${String(error)}); preserving pre-compaction cursor and dirty state`,
      );
      return;
    }

    this.compactionGeneration++;
    this.needsBaseline = newMessageCount > 0;
    this.pendingBatchId = this.batchCheckpoint = undefined;
    this.cursorMessageIndex = Math.max(0, newMessageCount);
    this.cursorSeq = Math.max(this.cursorSeq, currentSeq);
    this.userTurnsSinceCursor = 0;
    // Keep dirty if any failed pre-compaction frozen snapshot still awaits retry!
    this.dirtySinceCursor = this.failedFrozenJobs.length > 0;
  }

  cancelIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /**
   * Entry point 1: Explicit Main Agent `trigger_memory_update()`.
   * D3a: Propagates caller `signal` through queueing, Fork LLM, and HTTP MCP calls;
   * refuses to start if already aborted; cancelling a queued explicit request produces
   * zero DB writes and never affects independent background extractions.
   */
  triggerExplicit(
    signal?: AbortSignal,
    triggerTurn: number | null = null,
  ): Promise<WriteExtractionSummary> {
    if (signal?.aborted) {
      return Promise.resolve(this.abortedSummary("explicit_tool"));
    }

    this.cancelIdleTimer();
    this.requeueFailedFrozenJobs();

    return new Promise<WriteExtractionSummary>((resolve) => {
      const waiter: ExplicitWaiter = {
        signal,
        triggerTurn,
        resolve,
        cleanup: () => {},
        aborted: false,
      };

      if (signal) {
        const onAbort = (): void => {
          if (waiter.aborted) return;
          waiter.aborted = true;
          waiter.cleanup();
          const idx = this.pendingExplicit.indexOf(waiter);
          if (idx !== -1) {
            this.pendingExplicit.splice(idx, 1);
          }
          waiter.resolve(this.abortedSummary("explicit_tool"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }

      this.pendingExplicit.push(waiter);
      this.pump();
    });
  }

  /**
   * Entry points 2 & 3: Called on `turn/end`.
   * - If userTurns >= throttleUserTurns (default 5) or failed frozen pre-compaction jobs
   *   await retry, triggers immediately (tool call counts do not trigger extraction).
   * - Otherwise, if dirty, arms idle timer (default 1 hour).
   */
  onTurnEnd(triggerTurn: number | null = null): Promise<WriteExtractionSummary> | null {
    if (this.disposed) return null;
    if (
      this.userTurnsSinceCursor >= this.opts.throttleUserTurns ||
      this.failedFrozenJobs.length > 0
    ) {
      this.cancelIdleTimer();
      return this.enqueueBackground("turn_end_throttle", triggerTurn);
    }

    if (this.dirtySinceCursor && this.opts.idleFlushMs > 0) {
      this.armIdleTimer(triggerTurn);
    }
    return null;
  }

  /**
   * Entry point 4a: `PreCompact` (`compaction/start`).
   * D4: Synchronously freezes the pre-compaction messages, seq, route snapshot, scope,
   * and delta BEFORE compaction rewrites history, queuing it in `frozenCompactionQueue`
   * so later triggers/coalescing can NEVER drop or overwrite it!
   */
  onPreCompact(triggerTurn: number | null = null): Promise<WriteExtractionSummary> {
    this.cancelIdleTimer();
    this.requeueFailedFrozenJobs();

    const snapshot = this.opts.provider.getSnapshot();
    const rawMessages = this.opts.provider.getPrefixMessages();
    const { prefix, truncatedMessages } = extractCompletePairedPrefix(rawMessages);
    const currentSeq = this.opts.provider.getCurrentSeq();
    const scope = this.opts.provider.getScope();

    const hasNewContent =
      this.dirtySinceCursor || prefix.length > this.cursorMessageIndex || truncatedMessages.length > 0;

    if (!hasNewContent && this.frozenCompactionQueue.length === 0) {
      return Promise.resolve(this.skippedSummary("pre_compact", "No new content since cursor."));
    }

    if (!snapshot) {
      return Promise.resolve(
        this.skippedSummary(
          "pre_compact",
          "Main LLM route snapshot not yet available for PreCompact extraction.",
        ),
      );
    }

    const frozen: FrozenExtractionInput = {
      generation: this.compactionGeneration,
      prefixMessages: [...prefix],
      truncatedMessages: [...truncatedMessages],
      snapshot: {
        ...snapshot,
        tools: [...snapshot.tools],
      },
      scope,
      targetSeq: currentSeq,
      cursorFromMessageIndex: this.cursorMessageIndex,
      turnsDelta: this.userTurnsSinceCursor,
    };

    return new Promise<WriteExtractionSummary>((resolve) => {
      this.frozenCompactionQueue.push({
        reason: "pre_compact",
        triggerTurn,
        frozen,
        waiters: [resolve],
      });
      this.pump();
    });
  }

  /** Entry point 4b: `SessionEnd` (`agent/disposed` / `session/dispose`). */
  onSessionEnd(triggerTurn: number | null = null): Promise<WriteExtractionSummary> {
    this.cancelIdleTimer();
    this.disposed = true;
    this.requeueFailedFrozenJobs();

    if (
      !this.dirtySinceCursor &&
      this.inFlight === null &&
      this.frozenCompactionQueue.length === 0 &&
      this.pendingBackground === null &&
      this.pendingExplicit.length === 0
    ) {
      return Promise.resolve(this.skippedSummary("session_end", "No new content since cursor."));
    }
    return this.enqueueBackground("session_end", triggerTurn);
  }

  /** Wait for all in-flight and queued extractions to settle (`session/flush`). */
  async flush(): Promise<void> {
    while (
      this.inFlight !== null ||
      this.frozenCompactionQueue.length > 0 ||
      this.pendingBackground !== null ||
      this.pendingExplicit.length > 0
    ) {
      this.pump();
      if (this.inFlight !== null) {
        await this.inFlight.catch(() => undefined);
      } else {
        break;
      }
    }
  }

  private armIdleTimer(triggerTurn: number | null): void {
    this.cancelIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.disposed || (!this.dirtySinceCursor && this.failedFrozenJobs.length === 0)) return;
      void this.enqueueBackground("idle_timer", triggerTurn).catch((err) => {
        this.opts.log?.(
          `idle_timer extraction failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, this.opts.idleFlushMs);
    this.idleTimer.unref?.();
  }

  private requeueFailedFrozenJobs(): void {
    while (this.failedFrozenJobs.length > 0) {
      const entry = this.failedFrozenJobs.shift()!;
      this.frozenCompactionQueue.push({
        reason: "pre_compact",
        triggerTurn: entry.triggerTurn,
        frozen: entry.frozen,
        waiters: [],
      });
    }
  }

  private retainFailedFrozen(frozen: FrozenExtractionInput, triggerTurn: number | null = null): void {
    this.failedFrozenJobs.push({ frozen, triggerTurn });
    if (this.failedFrozenJobs.length > MAX_RETAINED_FAILED_FROZEN) {
      this.failedFrozenJobs.shift();
    }
    this.dirtySinceCursor = true;
  }

  private enqueueBackground(
    reason: WriteTriggerReason,
    triggerTurn: number | null = null,
  ): Promise<WriteExtractionSummary> {
    this.requeueFailedFrozenJobs();
    return new Promise<WriteExtractionSummary>((resolve) => {
      if (this.pendingBackground === null) {
        this.pendingBackground = { reason, triggerTurn, waiters: [resolve] };
      } else {
        if (TRIGGER_PRIORITY[reason] >= TRIGGER_PRIORITY[this.pendingBackground.reason]) {
          this.pendingBackground.reason = reason;
        }
        if (triggerTurn !== null) {
          this.pendingBackground.triggerTurn = triggerTurn;
        }
        this.pendingBackground.waiters.push(resolve);
      }
      this.pump();
    });
  }

  /**
   * Single-flight dispatcher with strict priority & cancellation isolation:
   * 1) Frozen `pre_compact` snapshots (FIFO, never overwritten, never aborted by explicit callers)
   * 2) Active non-aborted `pendingExplicit` requests (latest-wins coalesced, cancellable via `exec.signal`)
   * 3) Coalesced `pendingBackground` triggers (latest-wins, isolated from explicit cancellation)
   */
  private pump(): void {
    if (this.inFlight !== null) return;

    // Priority 1: Frozen pre-compaction jobs (D4)
    if (this.frozenCompactionQueue.length > 0) {
      const job = this.frozenCompactionQueue.shift()!;
      const tracker: RunMutationTracker = {
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        mutations: [],
        toolCallsExecuted: 0,
      };
      const p = this.runSingleFlight(job.reason, {
        frozen: job.frozen,
        tracker,
        triggerTurn: job.triggerTurn,
      });
      this.attachInFlight(p, job.triggerTurn, tracker, (summary) => {
        for (const w of job.waiters) w(summary);
      });
      return;
    }

    // Priority 2: Active explicit requests (D3a: drop any already-aborted waiters before launching!)
    while (this.pendingExplicit.length > 0) {
      const activeWaiters = this.pendingExplicit.splice(0, this.pendingExplicit.length).filter((w) => {
        w.cleanup();
        if (w.aborted || w.signal?.aborted) {
          if (!w.aborted) {
            w.aborted = true;
            w.resolve(this.abortedSummary("explicit_tool"));
          }
          return false;
        }
        return true;
      });

      if (activeWaiters.length === 0) {
        // Every queued explicit request was cancelled before launch -> zero LLM/DB calls!
        break;
      }

      // Link run-scoped AbortController to active explicit waiters.
      // Only abort the run when ALL explicit waiters on this run have aborted,
      // and ALWAYS preserve any already-committed memory IDs in the returned summary!
      const runController = new AbortController();
      const tracker: RunMutationTracker = {
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        mutations: [],
        toolCallsExecuted: 0,
      };
      let explicitTriggerTurn: number | null = null;
      for (const w of activeWaiters) {
        if (w.triggerTurn !== null) explicitTriggerTurn = w.triggerTurn;
      }
      const remaining = new Set<ExplicitWaiter>(activeWaiters);
      const detachFns: Array<() => void> = [];
      let activeNonAbortedCount = activeWaiters.length;

      for (const w of activeWaiters) {
        if (!w.signal) continue;
        const onAbort = (): void => {
          if (w.aborted) return;
          w.aborted = true;
          activeNonAbortedCount = Math.max(0, activeNonAbortedCount - 1);
          if (activeNonAbortedCount === 0) {
            // Last active waiter aborted: abort the run and let `p` settle so `w`
            // receives the exact settled summary with ALL committed memory IDs!
            if (!runController.signal.aborted) {
              runController.abort(w.signal?.reason ?? new Error("Explicit memory update aborted"));
            }
          } else {
            // Other explicit waiters keep the shared run alive: resolve only `w` now
            // with a live snapshot of all IDs already committed so far.
            remaining.delete(w);
            w.resolve(this.abortedSummary("explicit_tool", tracker));
          }
        };
        if (w.signal.aborted) {
          onAbort();
        } else {
          w.signal.addEventListener("abort", onAbort, { once: true });
          detachFns.push(() => w.signal?.removeEventListener("abort", onAbort));
        }
      }

      if (activeNonAbortedCount === 0) {
        for (const fn of detachFns) fn();
        for (const w of remaining) {
          w.resolve(this.abortedSummary("explicit_tool", tracker));
        }
        remaining.clear();
        break;
      }

      const p = this.runSingleFlight("explicit_tool", {
        signal: runController.signal,
        tracker,
        triggerTurn: explicitTriggerTurn,
      }).finally(() => {
        for (const fn of detachFns) fn();
      });

      this.attachInFlight(p, explicitTriggerTurn, tracker, (summary) => {
        for (const w of remaining) {
          w.resolve(summary);
        }
        remaining.clear();
      });
      return;
    }

    // Priority 3: Background triggers (completely isolated from explicit caller aborts)
    if (this.pendingBackground !== null) {
      const bg = this.pendingBackground;
      this.pendingBackground = null;
      const tracker: RunMutationTracker = {
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        mutations: [],
        toolCallsExecuted: 0,
      };
      const p = this.runSingleFlight(bg.reason, { tracker, triggerTurn: bg.triggerTurn });
      this.attachInFlight(p, bg.triggerTurn, tracker, (summary) => {
        for (const w of bg.waiters) w(summary);
      });
    }
  }

  private attachInFlight(
    promise: Promise<WriteExtractionSummary>,
    triggerTurn: number | null,
    tracker: RunMutationTracker,
    onSettled: (summary: WriteExtractionSummary) => void,
  ): void {
    this.inFlight = promise;
    const notifyObserver = (summary: WriteExtractionSummary): void => {
      try {
        this.opts.onExtractionSettled?.(summary, {
          triggerTurn,
          completedAt: (this.opts.now ?? Date.now)(),
          mutations: [...tracker.mutations],
        });
      } catch {
        // Activity observer must never disrupt write extraction settlement.
      }
    };
    promise
      .then(
        (summary) => {
          notifyObserver(summary);
          onSettled(summary);
        },
        (err) => {
          const errSummary: WriteExtractionSummary = {
            status: "error",
            reason: "explicit_tool",
            createdIds: [],
            updatedIds: [],
            supersededIds: [],
            deletedIds: [],
            toolCallsExecuted: 0,
            cursorAdvancedTo: this.cursorSeq,
            summary: "Fork Write Extractor threw an unexpected error.",
            error: err instanceof Error ? err.message : String(err),
          };
          notifyObserver(errSummary);
          onSettled(errSummary);
        },
      )
      .finally(() => {
        if (this.inFlight === promise) {
          this.inFlight = null;
        }
        this.pump();
      });
  }

  private abortedSummary(
    reason: WriteTriggerReason,
    tracker?: RunMutationTracker,
  ): WriteExtractionSummary {
    const createdIds = tracker ? [...tracker.createdIds] : [];
    const updatedIds = tracker ? [...tracker.updatedIds] : [];
    const supersededIds = tracker ? [...tracker.supersededIds] : [];
    const deletedIds = tracker ? [...tracker.deletedIds] : [];
    const committedCount = createdIds.length + updatedIds.length + deletedIds.length;
    return {
      status: "error",
      reason,
      createdIds,
      updatedIds,
      supersededIds,
      deletedIds,
      toolCallsExecuted: tracker?.toolCallsExecuted ?? 0,
      cursorAdvancedTo: this.cursorSeq,
      summary:
        committedCount > 0
          ? `Memory update cancelled by caller signal; committed before abort: created=${createdIds.length}, updated=${updatedIds.length}, superseded=${supersededIds.length}, deleted=${deletedIds.length}.`
          : "Memory update cancelled by caller signal.",
      error: "aborted",
    };
  }

  private skippedSummary(reason: WriteTriggerReason, summary: string): WriteExtractionSummary {
    return {
      status: "skipped",
      reason,
      createdIds: [],
      updatedIds: [],
      supersededIds: [],
      deletedIds: [],
      toolCallsExecuted: 0,
      cursorAdvancedTo: this.cursorSeq,
      summary,
    };
  }

  private async runSingleFlight(
    reason: WriteTriggerReason,
    options: {
      signal?: AbortSignal;
      frozen?: FrozenExtractionInput;
      tracker?: RunMutationTracker;
      triggerTurn?: number | null;
    },
  ): Promise<WriteExtractionSummary> {
    if (options.signal?.aborted) {
      return this.abortedSummary(reason, options.tracker);
    }

    const llm = this.opts.provider.getLlm();
    const frozen = options.frozen;
    const triggerTurn = options.triggerTurn ?? null;

    const snapshot = frozen ? frozen.snapshot : this.opts.provider.getSnapshot();
    if (!llm || !snapshot) {
      if (frozen) this.retainFailedFrozen(frozen, triggerTurn);
      return this.skippedSummary(
        reason,
        "Main LLM route snapshot not yet available for Fork Write Extractor.",
      );
    }

    const runGeneration = frozen ? frozen.generation : this.compactionGeneration;
    const scope = frozen ? frozen.scope : this.opts.provider.getScope();
    const targetSeq = frozen ? frozen.targetSeq : this.opts.provider.getCurrentSeq();

    let prefixMessages: readonly DshMessage[];
    let truncatedMessages: readonly DshMessage[];
    let cursorFromMessageIndex: number;
    let turnsAtStart: number;

    if (frozen) {
      prefixMessages = frozen.prefixMessages;
      truncatedMessages = frozen.truncatedMessages;
      cursorFromMessageIndex = frozen.cursorFromMessageIndex;
      turnsAtStart = frozen.turnsDelta;
    } else {
      const rawMessages = this.opts.provider.getPrefixMessages();
      const paired = extractCompletePairedPrefix(rawMessages);
      prefixMessages = paired.prefix;
      truncatedMessages = paired.truncatedMessages;
      cursorFromMessageIndex = this.cursorMessageIndex;
      turnsAtStart = this.userTurnsSinceCursor;
    }

    if (
      !frozen &&
      reason !== "explicit_tool" &&
      !this.dirtySinceCursor &&
      prefixMessages.length <= this.cursorMessageIndex &&
      truncatedMessages.length === 0
    ) {
      return this.skippedSummary(reason, "No new messages after incremental cursor.");
    }

    const sidecarRoute = this.opts.provider.resolveSidecarRoute?.(snapshot) ?? {
      mode: "fork" as const,
    };
    const shadowSession = this.opts.provider.getShadowSession?.();

    const usedDshFork = !llm.runNativeFork && !(sidecarRoute.mode === "parallel_shadow" && shadowSession);
    let checkpointEnd = prefixMessages.length;
    if (usedDshFork && !frozen && !truncatedMessages.length && checkpointEnd > cursorFromMessageIndex) {
      // Session event handlers cannot append reentrantly. Reserve the boundary before
      // waiting for the lease/model, without committing it until the run succeeds.
      await Promise.resolve();
      if (this.compactionGeneration === runGeneration && !options.signal?.aborted) {
        checkpointEnd = this.appendCheckpoint(checkpointEnd);
      }
    }

    const tracker: RunMutationTracker = options.tracker ?? {
      createdIds: [],
      updatedIds: [],
      supersededIds: [],
      deletedIds: [],
      mutations: [],
      toolCallsExecuted: 0,
    };
    const { createdIds, updatedIds, supersededIds, deletedIds, mutations } = tracker;
    const seenSearchMemories = new Map<string, MemoryRecord>();
    const unrecoveredWriteErrors = new Map<string, WriteFailureEntry>();
    let writeAttemptIndex = 0;

    const leaseTtlMs = this.opts.writerLeaseTtlMs ?? 60_000;
    const leaseWaitMs = this.opts.writerLeaseWaitMs ?? 30_000;
    let leaseToken: string;
    try {
      const lease = await this.opts.client.acquireWriterLease(
        {
          owner: `dsh:${this.opts.sessionId}:${reason}`,
          ttl_ms: leaseTtlMs,
          wait_ms: leaseWaitMs,
        },
        options.signal,
      );
      leaseToken = lease.token;
    } catch (err) {
      const isAborted =
        Boolean(options.signal?.aborted) ||
        (err instanceof LiteMemClientError && err.code === "ABORTED");
      if (isAborted) {
        if (frozen) this.retainFailedFrozen(frozen, triggerTurn);
        return this.abortedSummary(reason, tracker);
      }
      if (frozen) {
        this.retainFailedFrozen(frozen, triggerTurn);
      } else if (this.compactionGeneration === runGeneration) {
        this.dirtySinceCursor = true;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const errCode = err instanceof LiteMemClientError ? err.code : "LEASE_ACQUIRE_FAILED";
      return {
        status: "error",
        reason,
        createdIds,
        updatedIds,
        supersededIds,
        deletedIds,
        toolCallsExecuted: 0,
        cursorAdvancedTo: this.cursorSeq,
        summary: `Could not acquire LiteMem writer lease (${errCode}): ${errMsg}`,
        error: `${errCode}: ${errMsg}`,
      };
    }

    let loopResult!: ForkLoopResult;
    let processedThroughMessageIndex = prefixMessages.length;
    let renewTimer: ReturnType<typeof setInterval> | null = null;
    const leaseLostController = new AbortController();
    const loopController = new AbortController();
    let leaseLostReason: string | null = null;

    const markLeaseLost = (detail: string): void => {
      if (leaseLostReason === null) {
        leaseLostReason = detail;
      }
      if (!leaseLostController.signal.aborted) {
        leaseLostController.abort(new Error(`LEASE_EXPIRED: ${detail}`));
      }
      if (!loopController.signal.aborted) {
        loopController.abort(leaseLostController.signal.reason);
      }
    };

    const onCallerAbort = (): void => {
      if (!loopController.signal.aborted) {
        loopController.abort(options.signal?.reason ?? new Error("Memory update aborted"));
      }
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onCallerAbort();
      } else {
        options.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }

    try {
      if (options.signal?.aborted) {
        if (frozen) this.retainFailedFrozen(frozen, triggerTurn);
        return this.abortedSummary(reason, tracker);
      }

      const renewIntervalMs = Math.max(25, Math.floor(leaseTtlMs / 2));
      renewTimer = setInterval(() => {
        void this.opts.client.renewWriterLease(leaseToken, leaseTtlMs).catch((err) => {
          if (
            err instanceof LiteMemClientError &&
            (err.code === "LEASE_NOT_FOUND" ||
              err.code === "LEASE_EXPIRED" ||
              err.statusCode === 404 ||
              err.statusCode === 409)
          ) {
            markLeaseLost(err.message);
          }
        });
      }, renewIntervalMs);
      renewTimer.unref?.();

      let anyWriteToolAttemptedInBatch = false;

      const onInvalidToolArguments = (
        toolName: string,
        _rawArgs: string,
        error: string,
        _callId: string,
        round: number,
      ): void => {
        tracker.toolCallsExecuted++;
        if (isWriteToolName(toolName)) {
          anyWriteToolAttemptedInBatch = true;
          const key = `invalid:${toolName}#${++writeAttemptIndex}`;
          unrecoveredWriteErrors.set(key, { message: `${toolName}: ${error}`, atRound: round });
        }
      };

      const executeTool = async (
        toolName: string,
        args: unknown,
        _callId: string,
        signal: AbortSignal,
        round: number = 1,
      ): Promise<ForkToolOutcome> => {
        tracker.toolCallsExecuted++;
        const isWriteTool = isWriteToolName(toolName);
        if (isWriteTool) {
          // A3: Record write attempt BEFORE calling LiteMem so reactive overflow NEVER replays mutations!
          anyWriteToolAttemptedInBatch = true;
        }
        const res = await executeLiteMemForkTool({
          role: "fork_write_extractor",
          toolName,
          args,
          client: this.opts.client,
          defaultScope: scope,
          sessionId: this.opts.sessionId,
          leaseToken,
          signal,
        });

        if (!res.ok) {
          if (res.errorCode === "LEASE_EXPIRED" || res.errorCode === "LEASE_NOT_FOUND") {
            markLeaseLost(res.error);
          }
          if (isWriteTool) {
            const key = writeTargetKey(toolName, args, ++writeAttemptIndex, "unkeyed");
            unrecoveredWriteErrors.set(key, {
              message: `${toolName}: ${res.error}`,
              atRound: round,
            });
          }
          return {
            ok: false,
            output: {
              error: res.errorCode ?? "TOOL_ERROR",
              message: res.error,
              ...(res.details ?? {}),
            },
          };
        }

        if (toolName === "memory_search" && res.value && typeof res.value === "object") {
          const sr = res.value as SearchResponse;
          if (Array.isArray(sr.results)) {
            for (const item of sr.results) {
              if (item?.memory?.id) {
                seenSearchMemories.set(item.memory.id, item.memory);
              }
            }
          }
        } else if (toolName === "memory_create" && res.value && typeof res.value === "object") {
          const cr = res.value as CreateResponse;
          if (cr.status === "created" && cr.memory?.id) {
            createdIds.push(cr.memory.id);
            seenSearchMemories.set(cr.memory.id, cr.memory);
            const argReason = readOptionalReason(args);
            mutations.push({
              action: "create",
              id: cr.memory.id,
              ...(typeof cr.revision_id === "number" ? { revisionId: cr.revision_id } : {}),
              kind: cr.memory.kind,
              scope: cr.memory.scope,
              title: cr.memory.title,
              content: cr.memory.content,
              ...(argReason !== undefined ? { reason: argReason } : {}),
            });
            clearRecoveredWriteError(unrecoveredWriteErrors, "memory_create", args, round);
          } else if (cr.status === "duplicate") {
            clearRecoveredWriteError(unrecoveredWriteErrors, "memory_create", args, round);
          }
        } else if (toolName === "memory_update" && res.value && typeof res.value === "object") {
          const ur = res.value as UpdateResponse;
          if (ur.status === "updated" && ur.memory?.id) {
            updatedIds.push(ur.memory.id);
            seenSearchMemories.set(ur.memory.id, ur.memory);
            const argReason = readOptionalReason(args);
            mutations.push({
              action: "update",
              id: ur.memory.id,
              ...(typeof ur.revision_id === "number" ? { revisionId: ur.revision_id } : {}),
              kind: ur.memory.kind,
              scope: ur.memory.scope,
              title: ur.memory.title,
              content: ur.memory.content,
              ...(argReason !== undefined ? { reason: argReason } : {}),
            });
            if (Array.isArray(ur.superseded_ids)) {
              for (const sid of ur.superseded_ids) {
                supersededIds.push(sid);
                const prev = seenSearchMemories.get(sid);
                const supRevId = ur.superseded_revision_ids?.[sid];
                mutations.push({
                  action: "supersede",
                  id: sid,
                  ...(typeof supRevId === "number" ? { revisionId: supRevId } : {}),
                  ...(prev
                    ? {
                        kind: prev.kind,
                        scope: prev.scope,
                        title: prev.title,
                        content: prev.content,
                      }
                    : {}),
                  reason: argReason ?? `Superseded by ${ur.memory.id}`,
                });
              }
            }
            clearRecoveredWriteError(unrecoveredWriteErrors, "memory_update", args, round);
          }
        } else if (toolName === "memory_delete" && res.value && typeof res.value === "object") {
          const dr = res.value as DeleteResponse;
          if (dr.status === "deleted" && dr.id) {
            deletedIds.push(dr.id);
            const prev = seenSearchMemories.get(dr.id);
            const argReason = readOptionalReason(args);
            mutations.push({
              action: "delete",
              id: dr.id,
              ...(typeof dr.revision_id === "number" ? { revisionId: dr.revision_id } : {}),
              ...(prev
                ? {
                    kind: prev.kind,
                    scope: prev.scope,
                    title: prev.title,
                    content: prev.content,
                  }
                : {}),
              ...(argReason !== undefined ? { reason: argReason } : {}),
            });
            clearRecoveredWriteError(unrecoveredWriteErrors, "memory_delete", args, round);
          }
        }

        return { ok: true, output: res.value };
      };

      if (sidecarRoute.mode === "parallel_shadow" && shadowSession) {
        const totalShadowMessages = prefixMessages.length + truncatedMessages.length;
        let batchCursor = cursorFromMessageIndex;
        let batchCharOffset = 0;
        processedThroughMessageIndex = cursorFromMessageIndex;
        let totalShadowToolCalls = 0;
        let lastShadowResult: ForkLoopResult | null = null;

        // A2 + A2b: Drain raw unextracted messages sequentially in forward batches (and lossless
        // sub-message character chunks if a single monster message alone exceeds budget), advancing
        // cursor strictly through actually-observed complete messages after each clean batch!
        while (true) {
          anyWriteToolAttemptedInBatch = false;
          const instruction = buildShadowExtractInstruction({
            scope,
            reason,
            cursorFromMessageIndex: batchCursor,
            totalMessages: totalShadowMessages,
            hasTruncatedTail: truncatedMessages.length > 0,
            maxRounds: this.opts.maxRounds,
          });
          const shadowRes = await shadowSession.runExtractTurn({
            llm,
            route: sidecarRoute,
            mainMessages: prefixMessages,
            truncatedMessages,
            // A1: Guard EVERY Shadow write job (both frozen and ordinary) with its runGeneration!
            expectedGeneration: runGeneration,
            // A2 + A2b: Authoritative unextracted cursor + char offset so Shadow NEVER drops/truncates raw unextracted messages!
            unextractedCursorIndex: batchCursor,
            ...(batchCharOffset > 0 ? { unextractedCharOffset: batchCharOffset } : {}),
            instruction,
            maxRounds: this.opts.maxRounds,
            timeoutMs: this.opts.timeoutMs,
            signal: loopController.signal,
            // A1: Only commit Shadow conversation & advance ingestedMessageIndex when lease is intact
            // AND zero unrecovered write errors remain!
            shouldCommit: () => leaseLostReason === null && unrecoveredWriteErrors.size === 0,
            // A3: Never replay Round 1 after any write mutation already executed in this batch!
            canRetryAfterOverflow: () => !anyWriteToolAttemptedInBatch,
            onInvalidToolArguments,
            executeTool,
          });
          totalShadowToolCalls += shadowRes.toolCallsExecuted;
          lastShadowResult = { ...shadowRes, toolCallsExecuted: totalShadowToolCalls };

          const batchClean =
            shadowRes.completed &&
            !shadowRes.aborted &&
            !shadowRes.skipped &&
            unrecoveredWriteErrors.size === 0 &&
            leaseLostReason === null;

          if (!batchClean) {
            break;
          }

          const nextCursor = Math.max(
            batchCursor,
            Math.min(totalShadowMessages, shadowRes.processedThroughMessageIndex),
          );
          const nextCharOffset = Math.max(0, Math.floor(shadowRes.processedThroughCharOffset ?? 0));
          processedThroughMessageIndex = nextCursor;

          if (this.compactionGeneration === runGeneration) {
            const safePrefixCursor = Math.min(prefixMessages.length, processedThroughMessageIndex);
            this.cursorMessageIndex = Math.max(this.cursorMessageIndex, safePrefixCursor);
            if (processedThroughMessageIndex < totalShadowMessages || nextCharOffset > 0) {
              this.dirtySinceCursor = true;
            }
          }

          if (nextCursor >= totalShadowMessages && nextCharOffset === 0) {
            break;
          }
          const madeProgress =
            nextCursor > batchCursor ||
            (nextCursor === batchCursor && nextCharOffset > batchCharOffset);
          if (!madeProgress) {
            lastShadowResult = {
              ...lastShadowResult,
              completed: false,
              finishReason: "batch_stalled",
              error: `Shadow sequential extraction batch made no forward progress at message #${batchCursor}/${totalShadowMessages} (offset=${batchCharOffset})`,
            };
            break;
          }
          batchCursor = nextCursor;
          batchCharOffset = nextCharOffset;
        }

        loopResult = lastShadowResult!;
      } else {
        let forkMessages = prefixMessages;
        let checkpoint: string | undefined;
        const batchCheckpoint = !frozen && usedDshFork ? this.batchCheckpoint : undefined;
        const includePreviousBatch = !!batchCheckpoint && prefixMessages.some(m => writerBoundaryId(m) === batchCheckpoint);
        if (includePreviousBatch) {
          checkpoint = batchCheckpoint;
        } else if (usedDshFork && cursorFromMessageIndex > 0) {
          const index = Math.min(cursorFromMessageIndex, prefixMessages.length);
          checkpoint = writerBoundaryId(prefixMessages[index - 1]);
          if (!checkpoint) {
            // A late completion, compaction or unfinished batch can leave no appendable
            // main-session boundary. Repair only this private fork, never rewrite history.
            const marker = writerBoundary();
            checkpoint = writerBoundaryId(marker);
            const first = prefixMessages[index];
            forkMessages = first?.role === "tool"
              ? [...prefixMessages.slice(0, index), { ...first, content: [...marker.content, ...first.content] }, ...prefixMessages.slice(index + 1)]
              : [...prefixMessages.slice(0, index), marker, ...prefixMessages.slice(index)];
          }
        }
        const truncatedTailSummary = summarizeTruncatedTail(truncatedMessages.slice(
          usedDshFork ? Math.max(0, cursorFromMessageIndex - prefixMessages.length) : 0,
        ));
        const prompt = buildWriteExtractorPrompt({
          ...(checkpoint ? { checkpoint, includePreviousBatch } : {}),
          scope,
          reason,
          cursorFromMessageIndex,
          totalMessages: prefixMessages.length,
          truncatedTailSummary,
          maxRounds: this.opts.maxRounds,
          ...(this.opts.skillAssetsDir !== undefined
            ? { skillAssetsDir: this.opts.skillAssetsDir }
            : {}),
        });

        loopResult = await runForkLlmLoop({
          llm,
          snapshot,
          prefixMessages: forkMessages,
          forkPrompt: prompt,
          incrementalFrom: cursorFromMessageIndex,
          purpose: "litemem-fork-write-extractor",
          maxRounds: this.opts.maxRounds,
          timeoutMs: this.opts.timeoutMs,
          signal: loopController.signal,
          onInvalidToolArguments,
          executeTool,
        });
      }
    } finally {
      if (renewTimer !== null) {
        clearInterval(renewTimer);
        renewTimer = null;
      }
      options.signal?.removeEventListener("abort", onCallerAbort);
      if (leaseLostReason === null) {
        // Always release without passing the potentially-aborted caller signal
        await this.opts.client.releaseWriterLease(leaseToken).catch((err) => {
          this.opts.log?.(
            `releaseWriterLease failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
    }

    const hasWriteFailure = unrecoveredWriteErrors.size > 0;
    const isCleanSuccess =
      loopResult.completed && !loopResult.aborted && !hasWriteFailure && leaseLostReason === null;

    // D3b & t9: Any abnormal termination (aborted, timeout, lease loss, max-tokens, missing finish,
    // maxRounds exhausted, or unrecovered write/argument validation error) MUST fail,
    // preserve ALL already-committed IDs, and keep retry state accurate!
    if (!isCleanSuccess) {
      if (frozen) {
        // Frozen pre-compaction background jobs have no explicit caller cancellation;
        // ANY non-clean failure (including internal timeout/abort/lease loss) MUST retain the frozen snapshot for retry,
        // preserving forward progress from any already-completed earlier sequential batches (A2)!
        const resumeCursor = Math.max(
          frozen.cursorFromMessageIndex,
          Math.min(
            frozen.prefixMessages.length + frozen.truncatedMessages.length,
            // Only Shadow can acknowledge individual batches within a frozen job.
            usedDshFork || llm.runNativeFork ? frozen.cursorFromMessageIndex : processedThroughMessageIndex,
          ),
        );
        this.retainFailedFrozen(
          resumeCursor > frozen.cursorFromMessageIndex
            ? { ...frozen, cursorFromMessageIndex: resumeCursor }
            : frozen,
          triggerTurn,
        );
      } else if (
        this.compactionGeneration === runGeneration &&
        !(reason === "explicit_tool" && options.signal?.aborted)
      ) {
        // Never turn a caller-cancelled explicit request into a silent background retry on a clean session.
        this.dirtySinceCursor = true;
      }

      if (leaseLostReason !== null) {
        return {
          status: "error",
          reason,
          createdIds,
          updatedIds,
          supersededIds,
          deletedIds,
          toolCallsExecuted: loopResult.toolCallsExecuted,
          cursorAdvancedTo: this.cursorSeq,
          summary:
            `Memory extraction aborted due to expired writer lease (${leaseLostReason}); committed so far: ` +
            `created=${createdIds.length}, updated=${updatedIds.length}, superseded=${supersededIds.length}, deleted=${deletedIds.length}.`,
          error: "LEASE_EXPIRED",
        };
      }

      if (loopResult.aborted && !hasWriteFailure) {
        return this.abortedSummary(reason, tracker);
      }

      const errorReasons: string[] = [];
      if (!loopResult.completed) {
        errorReasons.push(
          loopResult.error ?? `Fork Write Extractor did not finish cleanly (${loopResult.finishReason})`,
        );
      }
      if (hasWriteFailure) {
        errorReasons.push(
          `Unrecovered write failures: ${[...unrecoveredWriteErrors.values()].map((e) => e.message).join("; ")}`,
        );
      }
      const errorText = errorReasons.join(" | ");

      return {
        status: "error",
        reason,
        createdIds,
        updatedIds,
        supersededIds,
        deletedIds,
        toolCallsExecuted: loopResult.toolCallsExecuted,
        cursorAdvancedTo: this.cursorSeq,
        summary:
          `Memory extraction incomplete (${errorText}); committed so far: ` +
          `created=${createdIds.length}, updated=${updatedIds.length}, superseded=${supersededIds.length}, deleted=${deletedIds.length}.`,
        error: errorText,
      };
    }

    // D1 + D4 + A2: Only advance cursor when still in the same compaction generation,
    // and strictly never advance past `processedThroughMessageIndex`!
    const totalWindowMessages = prefixMessages.length + truncatedMessages.length;
    const safeProcessedPrefix = Math.min(prefixMessages.length, processedThroughMessageIndex);
    const allWindowMessagesCovered = processedThroughMessageIndex >= totalWindowMessages;

    if (this.compactionGeneration === runGeneration) {
      this.batchCheckpoint = undefined;
      this.pendingBatchId = usedDshFork && !frozen && safeProcessedPrefix >= this.cursorMessageIndex
        ? truncatedMessages[0]?.id : undefined;
      if (truncatedMessages.length > 0 || !allWindowMessagesCovered) {
        // D1 + A2: Only advance message cursor through the actually-processed paired prefix;
        // keep dirty so any unprocessed truncated tail or remaining batch is never lost!
        this.cursorMessageIndex = Math.max(this.cursorMessageIndex, safeProcessedPrefix);
        this.dirtySinceCursor = true;
      } else {
        this.cursorSeq = Math.max(this.cursorSeq, targetSeq);
        this.cursorMessageIndex = Math.max(this.cursorMessageIndex, checkpointEnd);
        this.userTurnsSinceCursor = Math.max(0, this.userTurnsSinceCursor - turnsAtStart);
        this.dirtySinceCursor =
          this.userTurnsSinceCursor > 0 ||
          this.failedFrozenJobs.length > 0;
      }
    }

    // D3b: Factual summary strictly derived from observed tool mutations — NEVER pass off model prose as facts!
    const totalMutations = createdIds.length + updatedIds.length + deletedIds.length;
    const summaryText =
      totalMutations > 0
        ? `Persisted memory updates: created=${createdIds.length}, updated=${updatedIds.length}, superseded=${supersededIds.length}, deleted=${deletedIds.length}.`
        : `No durable memory mutations executed (toolCalls=${loopResult.toolCallsExecuted}).`;

    return {
      status: "completed",
      reason,
      createdIds,
      updatedIds,
      supersededIds,
      deletedIds,
      toolCallsExecuted: loopResult.toolCallsExecuted,
      cursorAdvancedTo: this.cursorSeq,
      summary: summaryText,
    };
  }
}
