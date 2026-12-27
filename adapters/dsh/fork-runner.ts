import { AsyncLocalStorage } from "node:async_hooks";
import {
  createAdapterAssistantMessage,
  createAdapterToolResultMessage,
  createAdapterUserMessage,
  messageText,
} from "./render.ts";
import type {
  DshContentBlock,
  DshGenerateOptions,
  DshLlmLike,
  DshMessage,
  DshObservedUsage,
  DshStreamChunk,
  DshToolCallBlock,
  DshToolSchema,
  ForkRequestSnapshot,
} from "./types.ts";

export interface ForkToolOutcome {
  ok: boolean;
  output: unknown;
}

export interface ForkLoopParams {
  llm: DshLlmLike;
  snapshot: ForkRequestSnapshot;
  prefixMessages: readonly DshMessage[];
  forkPrompt: string;
  purpose: string;
  maxRounds: number;
  incrementalFrom?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  onInvalidToolArguments?: (
    toolName: string,
    rawArguments: string,
    error: string,
    callId: string,
    round: number,
  ) => void;
  executeTool: (
    toolName: string,
    args: unknown,
    callId: string,
    signal: AbortSignal,
    round?: number,
  ) => Promise<ForkToolOutcome>;
}

export interface ForkLoopResult {
  completed: boolean;
  aborted: boolean;
  finishReason: string;
  finishCode?: string;
  finalText: string;
  rounds: number;
  toolCallsExecuted: number;
  usage?: DshObservedUsage;
  /**
   * Exact length of the `messages[]` array sent to the provider on the round that produced
   * `usage` (A3b). Allows callers to account accurately for any messages appended AFTER that
   * round even when a later round (such as final `stop`) omits a `usage` chunk.
   */
  usageObservedAtMessageCount?: number;
  error?: string;
}

export interface SidecarLoopParams {
  llm: DshLlmLike;
  provider: string;
  model: string;
  reasoningEffort?: string;
  tools: readonly DshToolSchema[];
  toolHistory?: unknown;
  temperature?: number;
  maxTokens?: number;
  sessionId: string;
  baseMessages: readonly DshMessage[];
  /** Default true: guarantees baseMessages ends at a complete paired tool boundary (D1). */
  enforcePairedPrefix?: boolean;
  userMessage: DshMessage;
  purpose: string;
  maxRounds: number;
  incrementalFrom?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  budgetLabel?: string;
  /**
   * Optional dynamic input token budget for multi-round sidecar loops (derived at runtime
   * from Shadow's `effectiveInputBudget`, never hardcoded). When set, tool results appended
   * between rounds are dynamically capped to fit remaining round budget, and follow-up rounds
   * verify projected prompt size before dispatching.
   */
  roundInputBudgetTokens?: number;
  /** Optional character ceiling per individual tool output in multi-round sidecar loops. */
  maxToolResultChars?: number;
  /** Optional fixed tool-schema token overhead for `roundInputBudgetTokens` accounting. */
  toolSchemasTokenOverhead?: number;
  onInvalidToolArguments?: (
    toolName: string,
    rawArguments: string,
    error: string,
    callId: string,
    round: number,
  ) => void;
  executeTool: (
    toolName: string,
    args: unknown,
    callId: string,
    signal: AbortSignal,
    round?: number,
  ) => Promise<ForkToolOutcome>;
}

export interface SidecarLoopResult extends ForkLoopResult {
  /**
   * Complete sequence of newly appended messages (`[userMessage, ...assistant/tool turns, finalAssistantMsg]`)
   * returned ONLY when the turn finishes cleanly with `completed === true && finishReason === "stop"`.
   * Empty on any abort, timeout, error, or incomplete exit so callers can commit atomically.
   */
  appendedMessages: DshMessage[];
}

export interface PairedPrefixResult {
  prefix: DshMessage[];
  truncatedMessages: DshMessage[];
}

export interface AssembledTurn {
  blocks: DshContentBlock[];
  text: string;
  toolCalls: DshToolCallBlock[];
  sawFinish: boolean;
  finishKind: string;
  finishCode?: string;
  finishError?: string;
  replayState?: unknown;
  usage?: DshObservedUsage;
}

/** Extract tool_call IDs declared inside an assistant message. */
export function extractAssistantToolCallIds(msg: DshMessage): string[] {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return [];
  const ids: string[] = [];
  for (const block of msg.content) {
    if (
      block &&
      block.type === "tool-call" &&
      typeof block["id"] === "string" &&
      block["id"].length > 0
    ) {
      ids.push(block["id"]);
    }
  }
  return ids;
}

const forkLlmContext = new AsyncLocalStorage<boolean>();

/**
 * Returns true while executing inside a LiteMem Fork LLM stream call.
 * Prevents re-entrant self-deadlocks when host durability hooks (such as DSH's
 * `dsh-session-checkpoint-policy`) invoke `sessions.flush()` inside `llm/stream`.
 */
export function isInsideForkLlmCall(): boolean {
  return forkLlmContext.getStore() === true;
}

/**
 * Execute an asynchronous callback inside `forkLlmContext` so `isInsideForkLlmCall()`
 * returns `true` for its entire lifetime (used by sidecar/compaction `llm.stream` calls
 * to prevent DSH checkpoint `session/flush` re-entrancy deadlocks).
 */
export function runInsideForkLlmContext<T>(fn: () => Promise<T>): Promise<T> {
  return forkLlmContext.run(true, fn);
}

/** Extract the paired callId from a tool-role message. */
export function extractToolResultCallId(msg: DshMessage): string | null {
  if (msg.role !== "tool") return null;
  if (typeof msg.toolCallId === "string" && msg.toolCallId.length > 0) return msg.toolCallId;
  if (typeof msg.callId === "string" && msg.callId.length > 0) return msg.callId;
  const srcId = msg.source?.["callId"];
  if (typeof srcId === "string" && srcId.length > 0) return srcId;
  return null;
}

/**
 * Compute the longest prefix of `messages` where EVERY assistant `tool-call`
 * has its matching `tool` result message present and NO orphan `tool` result exists.
 *
 * Guarantees (audit D1):
 * - Never mutates any historical message.
 * - Never fabricates synthetic `tool_result` blocks.
 * - Preserves 100% byte-identical KV-cache prefix up to the cut point.
 */
export function extractCompletePairedPrefix(
  messages: readonly DshMessage[],
): PairedPrefixResult {
  let safeEnd = 0;
  let pendingStartIndex: number | null = null;
  const pendingCalls = new Set<string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;

    if (msg.role === "assistant") {
      if (pendingCalls.size > 0) {
        // Previous assistant's tool calls were never completely answered.
        break;
      }
      const callIds = extractAssistantToolCallIds(msg);
      if (callIds.length > 0) {
        pendingStartIndex = i;
        for (const id of callIds) pendingCalls.add(id);
      } else {
        safeEnd = i + 1;
      }
      continue;
    }

    if (msg.role === "tool") {
      const cid = extractToolResultCallId(msg);
      if (pendingCalls.size === 0) {
        // Orphan tool result with no open assistant tool-call batch.
        break;
      }
      if (!cid || !pendingCalls.has(cid)) {
        // Mismatched or duplicate orphan tool result inside an incomplete batch.
        break;
      }
      pendingCalls.delete(cid);
      if (pendingCalls.size === 0) {
        safeEnd = i + 1;
        pendingStartIndex = null;
      }
      continue;
    }

    // system / developer / user
    if (pendingCalls.size === 0) {
      safeEnd = i + 1;
    }
    // If pendingCalls.size > 0, allow interleaved mid-step user notices only if
    // the batch eventually completes; if not, safeEnd stays before pendingStartIndex.
  }

  void pendingStartIndex;
  return {
    prefix: messages.slice(0, safeEnd),
    truncatedMessages: messages.slice(safeEnd),
  };
}

/**
 * Build a compact read-only textual summary of truncated in-progress tail messages
 * (e.g. during explicit `trigger_memory_update` while its own tool_result does not yet exist)
 * so the Fork prompt has necessary incremental context without mutating history or faking tool_results.
 */
export function summarizeTruncatedTail(truncatedMessages: readonly DshMessage[]): string {
  if (truncatedMessages.length === 0) return "";
  const lines: string[] = [];
  for (const msg of truncatedMessages) {
    if (msg.role === "assistant") {
      const text = messageText(msg).trim();
      if (text) {
        lines.push(`- In-progress assistant text: ${text.slice(0, 600)}`);
      }
      const calls: string[] = [];
      for (const b of msg.content) {
        if (b && b.type === "tool-call" && typeof b["name"] === "string") {
          const argPreview =
            typeof b["arguments"] === "string" && b["arguments"].length > 0
              ? `(${b["arguments"].slice(0, 200)})`
              : "()";
          calls.push(`${b["name"]}${argPreview}`);
        }
      }
      if (calls.length > 0) {
        lines.push(`- In-progress tool calls (results pending): ${calls.join(", ")}`);
      }
    } else if (msg.role === "tool") {
      const cid = extractToolResultCallId(msg) ?? "unknown";
      const text = messageText(msg).trim();
      lines.push(
        `- Completed sibling tool result [${cid}]${msg.isError ? " (ERROR)" : ""}: ${text.slice(0, 400)}`,
      );
    } else if (msg.role === "user") {
      const text = messageText(msg).trim();
      if (text) {
        lines.push(`- Recent user message: ${text.slice(0, 400)}`);
      }
    }
  }
  return lines.join("\n");
}

function parseJsonArgsStrict(
  raw: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: {} };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        error: "Malformed JSON tool arguments: expected a JSON object",
      };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      error: `Malformed JSON tool arguments: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function nextChunkWithAbort(
  iterator: AsyncIterator<DshStreamChunk>,
  signal: AbortSignal,
): Promise<IteratorResult<DshStreamChunk>> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Fork LLM stream aborted"));
  }
  return new Promise<IteratorResult<DshStreamChunk>>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new Error("Fork LLM stream aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    iterator.next().then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function readNonNegInt(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      return Math.floor(val);
    }
  }
  return undefined;
}

function parseObservedUsage(raw: Record<string, unknown> | undefined): DshObservedUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;

  const dshInput = readNonNegInt(raw, "inputTokens", "input_tokens");
  const openaiPrompt = readNonNegInt(raw, "prompt_tokens", "promptTokens");
  const cacheReadTokens =
    readNonNegInt(raw, "cacheReadTokens", "cache_read_tokens", "cache_read_input_tokens", "cached_tokens") ??
    (raw["prompt_tokens_details"] && typeof raw["prompt_tokens_details"] === "object"
      ? readNonNegInt(raw["prompt_tokens_details"] as Record<string, unknown>, "cached_tokens")
      : undefined) ??
    0;
  const cacheWriteTokens =
    readNonNegInt(raw, "cacheWriteTokens", "cache_write_tokens", "cache_creation_input_tokens") ?? 0;
  const outputTokens =
    readNonNegInt(raw, "outputTokens", "output_tokens", "completion_tokens") ?? 0;
  const rawTotal = readNonNegInt(raw, "totalTokens", "total_tokens");

  if (
    dshInput === undefined &&
    openaiPrompt === undefined &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0 &&
    outputTokens === 0 &&
    rawTotal === undefined
  ) {
    return undefined;
  }

  const inputTokens = dshInput ?? openaiPrompt ?? 0;
  let promptTokens: number;

  if (dshInput !== undefined) {
    // DSH native TokenUsage reports disjoint inputTokens + cacheReadTokens + cacheWriteTokens.
    // If a caller/mock provides an inclusive totalTokens consistent with inputTokens already
    // containing cache tokens, avoid double-counting.
    const disjointPrompt = dshInput + cacheReadTokens + cacheWriteTokens;
    if (
      rawTotal !== undefined &&
      rawTotal > 0 &&
      cacheReadTokens + cacheWriteTokens > 0 &&
      rawTotal >= dshInput + outputTokens &&
      disjointPrompt + outputTokens > rawTotal
    ) {
      promptTokens = Math.max(dshInput, rawTotal - outputTokens);
    } else {
      promptTokens = disjointPrompt;
    }
  } else if (openaiPrompt !== undefined) {
    // OpenAI prompt_tokens already includes cached tokens.
    promptTokens = openaiPrompt;
  } else if (rawTotal !== undefined) {
    promptTokens = Math.max(0, rawTotal - outputTokens);
  } else {
    promptTokens = cacheReadTokens + cacheWriteTokens;
  }

  const totalTokens = rawTotal ?? promptTokens + outputTokens;

  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens,
    promptTokens,
  };
}

export async function consumeStreamTurn(
  llm: DshLlmLike,
  options: DshGenerateOptions,
  signal: AbortSignal,
): Promise<AssembledTurn> {
  const turn = createTurnAssembler();
  const iterator = llm.stream(options)[Symbol.asyncIterator]();
  try {
    while (true) {
      signal.throwIfAborted();
      const step = await nextChunkWithAbort(iterator, signal);
      if (step.done) break;
      const chunk = step.value;
      signal.throwIfAborted();
      turn.push(chunk);
    }
  } finally {
    if (signal.aborted && typeof iterator.return === "function") {
      void Promise.resolve(iterator.return()).catch(() => undefined);
    }
  }

  return turn.result();
}

/** Shared by private LLM calls and the pending main reply. DSH orders blocks by
 * first appearance, with block-end authoritative over the provisional deltas. */
export function createTurnAssembler() {
  const indices = new Set<number>();
  const blocksByIndex = new Map<number, DshContentBlock>();
  const textDeltas = new Map<number, string>();
  const reasoningDeltas = new Map<number, string>();
  const toolCallDeltas = new Map<number, { id: string; name: string; args: string }>();

  let sawFinish = false;
  let finishKind = "missing_finish";
  let finishCode: string | undefined;
  let finishError: string | undefined;
  let replayState: unknown = undefined;
  let usage: DshObservedUsage | undefined;

  function push(chunk: DshStreamChunk): void {
    if ("index" in chunk) indices.add(chunk.index);
    switch (chunk.type) {
      case "block-start":
        if (chunk.blockType === "text" && !textDeltas.has(chunk.index)) textDeltas.set(chunk.index, "");
        if (chunk.blockType === "reasoning" && !reasoningDeltas.has(chunk.index)) reasoningDeltas.set(chunk.index, "");
        break;
      case "text-delta": {
        textDeltas.set(chunk.index, (textDeltas.get(chunk.index) ?? "") + chunk.text);
        break;
      }
      case "reasoning-delta": {
        reasoningDeltas.set(chunk.index, (reasoningDeltas.get(chunk.index) ?? "") + chunk.text);
        break;
      }
      case "tool-call-delta": {
        const cur = toolCallDeltas.get(chunk.index) ?? {
          id: chunk.id,
          name: chunk.name ?? "",
          args: "",
        };
        if (chunk.id) cur.id = chunk.id;
        if (chunk.name) cur.name = chunk.name;
        cur.args += chunk.argumentsDelta;
        toolCallDeltas.set(chunk.index, cur);
        break;
      }
      case "block-end": {
        if (!blocksByIndex.has(chunk.index)) blocksByIndex.set(chunk.index, chunk.block);
        break;
      }
      case "usage": {
        const parsed = parseObservedUsage(chunk.usage);
        if (parsed) {
          usage = parsed;
        }
        break;
      }
      case "finish": {
        sawFinish = true;
        finishKind = chunk.reason.kind;
        if (chunk.reason.failure?.code) {
          finishCode = chunk.reason.failure.code;
        }
        if (chunk.reason.failure?.message) {
          finishError = chunk.reason.failure.message;
        }
        if (chunk.replayState !== undefined) {
          replayState = chunk.replayState;
        }
        break;
      }
      default:
        break;
    }
  }

  function result(): AssembledTurn {
    const blocks: DshContentBlock[] = [];
    const textParts: string[] = [];
    const toolCalls: DshToolCallBlock[] = [];

    for (const idx of indices) {
      const finalized = blocksByIndex.get(idx);
      if (finalized) {
        blocks.push(finalized);
        if (finalized.type === "text" && typeof finalized["text"] === "string") {
          textParts.push(finalized["text"]);
        } else if (finalized.type === "tool-call") {
          toolCalls.push(finalized as DshToolCallBlock);
        }
        continue;
      }

      const tc = toolCallDeltas.get(idx);
      if (tc) {
        const block: DshToolCallBlock = {
          type: "tool-call",
          id: tc.id,
          name: tc.name,
          arguments: tc.args,
        };
        blocks.push(block);
        toolCalls.push(block);
        continue;
      }

      const r = reasoningDeltas.get(idx);
      if (r !== undefined) {
        blocks.push({ type: "reasoning", text: r });
      }

      const t = textDeltas.get(idx);
      if (t !== undefined) {
        blocks.push({ type: "text", text: t });
        textParts.push(t);
      }
    }

    return {
      blocks,
      text: textParts.join("\n").trim(),
      toolCalls,
      sawFinish,
      finishKind,
      ...(finishCode !== undefined ? { finishCode } : {}),
      finishError,
      replayState,
      ...(usage !== undefined ? { usage } : {}),
    };
  }

  return { push, result };
}

/**
 * Format an append-only per-round remaining-budget notice delivered on the final
 * tool result of each tool-calling round so the model can pace tool calls and
 * finish cleanly within `maxRounds` without mutating earlier KV-cache prefix messages.
 */
export function formatForkRoundBudgetNotice(
  completedRound: number,
  maxRounds: number,
  label: string = "LiteMem Fork Budget",
): string | null {
  const remaining = maxRounds - completedRound;
  if (remaining <= 0) return null;
  if (remaining === 1) {
    return (
      `[${label}] Round ${completedRound}/${maxRounds} completed; ` +
      `1 round remaining (FINAL ROUND). Do NOT call any more tools — return your final response now so this run completes cleanly within budget.`
    );
  }
  if (remaining === 2) {
    return (
      `[${label}] Round ${completedRound}/${maxRounds} completed; ` +
      `2 rounds remaining (at most 1 tool-call round left before your final response). Batch/parallelize all remaining tool calls now and finish within budget.`
    );
  }
  return (
    `[${label}] Round ${completedRound}/${maxRounds} completed; ` +
    `${remaining} rounds remaining (the final round must end without tool calls). Batch/parallelize tool calls to finish within budget.`
  );
}

/**
 * Shared sidecar LLM loop used by both shared-prefix Fork calls and persistent
 * Parallel Shadow Memory Agent turns:
 * - Executes inside `forkLlmContext` so `isInsideForkLlmCall()` guards host flush hooks.
 * - Preserves `replayState` on every emitted assistant turn (both intermediate tool-call
 *   rounds and the final `stop` round).
 * - Executes tool calls ONLY on complete `finish.reason.kind === "tool-calls"` rounds (D3b).
 * - Succeeds ONLY on clean `finish.reason.kind === "stop"` with zero pending tool calls (D3b),
 *   returning the full `appendedMessages` slice for atomic append-only commit.
 */
/**
 * CJK / non-ASCII-aware deterministic token estimator (A2b):
 * - ASCII chars (`<= 0x7f`): ~4 chars/token
 * - Non-ASCII / CJK code units (`> 0x7f`): ~1.5 tokens/char (conservative BPE upper bound
 *   so Chinese/Japanese/Korean prompts are never underestimated).
 */
function estimateLoopTextTokens(text: string): number {
  if (!text) return 0;
  let asciiCount = 0;
  let nonAsciiCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) {
      asciiCount++;
    } else {
      nonAsciiCount++;
    }
  }
  return Math.max(1, Math.ceil(asciiCount / 4 + nonAsciiCount * 1.5));
}

function estimateLoopMessageTokens(msg: DshMessage): number {
  let tokens = 8;
  if (!Array.isArray(msg.content)) return tokens;
  for (const block of msg.content) {
    if (!block) continue;
    if (block.type === "text" && typeof block["text"] === "string") {
      tokens += estimateLoopTextTokens(block["text"]);
    } else if (
      (block.type === "reasoning" || block.type === "thinking") &&
      typeof block["text"] === "string"
    ) {
      tokens += estimateLoopTextTokens(block["text"]);
    } else if (block.type === "tool-call" || block.type === "tool_use") {
      const name = typeof block["name"] === "string" ? block["name"] : "";
      const args =
        typeof block["arguments"] === "string"
          ? block["arguments"]
          : block["arguments"] !== undefined
            ? JSON.stringify(block["arguments"])
            : "";
      tokens += 12 + estimateLoopTextTokens(name) + estimateLoopTextTokens(args);
    } else {
      try {
        tokens += estimateLoopTextTokens(JSON.stringify(block));
      } catch {
        tokens += 16;
      }
    }
  }
  return tokens;
}

function estimateLoopMessagesTokens(messages: readonly DshMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += estimateLoopMessageTokens(m);
  }
  return total;
}

function truncateToolOutputToTokenBudget(text: string, maxTokens: number): string {
  const safeMax = Math.max(24, Math.floor(maxTokens));
  const currentTokens = estimateLoopTextTokens(text);
  if (currentTokens <= safeMax) return text;
  const suffix = `\n...[tool output truncated from ${text.length} chars to fit sidecar round budget]`;
  const suffixTokens = estimateLoopTextTokens(suffix);
  const targetTokens = Math.max(8, safeMax - suffixTokens);
  const charsPerToken = Math.max(1, text.length / Math.max(1, currentTokens));
  let cutChars = Math.max(16, Math.floor(targetTokens * charsPerToken));
  if (cutChars >= text.length) cutChars = Math.max(16, text.length - 1);
  let sliced = text.slice(0, cutChars);
  while (sliced.length > 16 && estimateLoopTextTokens(sliced) > targetTokens) {
    cutChars = Math.max(16, Math.floor(cutChars * 0.8));
    sliced = text.slice(0, cutChars);
  }
  return `${sliced}${suffix}`;
}

export async function runSidecarLlmLoop(params: SidecarLoopParams): Promise<SidecarLoopResult> {
  if (params.llm.runNativeFork) return params.llm.runNativeFork(params);
  if (params.signal?.aborted) {
    return {
      completed: false,
      aborted: true,
      finishReason: "aborted",
      finalText: "",
      rounds: 0,
      toolCallsExecuted: 0,
      error: "aborted",
      appendedMessages: [],
    };
  }

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = (): void => {
    controller.abort(params.signal?.reason ?? new Error("Sidecar LLM loop aborted by caller/lifecycle"));
  };
  if (params.signal) {
    params.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Sidecar LLM loop timed out after ${params.timeoutMs}ms`));
  }, params.timeoutMs);
  timer.unref?.();

  let rounds = 0;
  let toolCallsExecuted = 0;
  let finalText = "";
  let lastUsage: DshObservedUsage | undefined;
  let usageObservedAtMessageCount: number | undefined;
  let tokensAddedSinceLastUsage = 0;
  const usageMeta = (): {
    usage?: DshObservedUsage;
    usageObservedAtMessageCount?: number;
  } => ({
    ...(lastUsage !== undefined ? { usage: lastUsage } : {}),
    ...(usageObservedAtMessageCount !== undefined ? { usageObservedAtMessageCount } : {}),
  });
  const budgetLabel = params.budgetLabel ?? "LiteMem Fork Budget";
  const roundInputBudgetTokens =
    typeof params.roundInputBudgetTokens === "number" &&
    Number.isFinite(params.roundInputBudgetTokens) &&
    params.roundInputBudgetTokens >= 1
      ? Math.floor(params.roundInputBudgetTokens)
      : undefined;
  const maxToolResultChars =
    typeof params.maxToolResultChars === "number" &&
    Number.isFinite(params.maxToolResultChars) &&
    params.maxToolResultChars >= 64
      ? Math.floor(params.maxToolResultChars)
      : undefined;
  const toolSchemasOverhead =
    typeof params.toolSchemasTokenOverhead === "number" &&
    Number.isFinite(params.toolSchemasTokenOverhead) &&
    params.toolSchemasTokenOverhead >= 0
      ? Math.floor(params.toolSchemasTokenOverhead)
      : 0;

  try {
    // Defense-in-depth D1: guarantee base prefix never contains unpaired tool_call / tool_result.
    const safePrefix =
      params.enforcePairedPrefix === false
        ? [...params.baseMessages]
        : extractCompletePairedPrefix(params.baseMessages).prefix;
    const conversation: DshMessage[] = [...safePrefix, params.userMessage];
    const appendedMessages: DshMessage[] = [params.userMessage];

    for (let round = 0; round < params.maxRounds; round++) {
      controller.signal.throwIfAborted();
      rounds = round + 1;

      // A3 + A3b: Guard follow-up rounds against dispatching an overflowing prompt blindly.
      if (round > 0 && roundInputBudgetTokens !== undefined) {
        const fullEstimate = estimateLoopMessagesTokens(conversation) + toolSchemasOverhead;
        const usageAnchored =
          lastUsage && lastUsage.promptTokens > 0
            ? lastUsage.promptTokens + tokensAddedSinceLastUsage
            : 0;
        const projectedPromptTokens = Math.max(fullEstimate, usageAnchored);
        if (projectedPromptTokens > roundInputBudgetTokens) {
          return {
            completed: false,
            aborted: false,
            finishReason: "error",
            finishCode: "CONTEXT_WINDOW_EXCEEDED",
            finalText,
            rounds,
            toolCallsExecuted,
            ...usageMeta(),
            error: `Sidecar round ${rounds} projected prompt (${projectedPromptTokens} tokens) exceeds input budget (${roundInputBudgetTokens} tokens)`,
            appendedMessages: [],
          };
        }
      }

      const requestMessageCount = conversation.length;
      const requestOptions: DshGenerateOptions = {
        provider: params.provider,
        model: params.model,
        ...(params.reasoningEffort !== undefined
          ? { reasoningEffort: params.reasoningEffort }
          : {}),
        messages: [...conversation],
        tools: [...params.tools],
        ...(params.toolHistory !== undefined ? { toolHistory: params.toolHistory } : {}),
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
        ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
        sessionId: params.sessionId,
        purpose: params.purpose,
        signal: controller.signal,
      };

      const turn = await forkLlmContext.run(true, () =>
        consumeStreamTurn(params.llm, requestOptions, controller.signal),
      );

      if (turn.usage !== undefined) {
        lastUsage = turn.usage;
        usageObservedAtMessageCount = requestMessageCount;
        tokensAddedSinceLastUsage = 0;
      }

      // D3b: Reject missing terminal finish chunk before running any tools.
      if (!turn.sawFinish) {
        return {
          completed: false,
          aborted: false,
          finishReason: "missing_finish",
          ...(turn.finishCode !== undefined ? { finishCode: turn.finishCode } : {}),
          finalText: turn.text,
          rounds,
          toolCallsExecuted,
          ...usageMeta(),
          error: "Fork LLM stream ended without a terminal finish chunk",
          appendedMessages: [],
        };
      }

      if (turn.finishKind === "aborted") {
        return {
          completed: false,
          aborted: true,
          finishReason: "aborted",
          ...(turn.finishCode !== undefined ? { finishCode: turn.finishCode } : {}),
          finalText: turn.text,
          rounds,
          toolCallsExecuted,
          ...usageMeta(),
          error: turn.finishError ?? "aborted",
          appendedMessages: [],
        };
      }

      if (turn.finishKind === "error") {
        return {
          completed: false,
          aborted: false,
          finishReason: "error",
          ...(turn.finishCode !== undefined ? { finishCode: turn.finishCode } : {}),
          finalText: turn.text,
          rounds,
          toolCallsExecuted,
          ...usageMeta(),
          error: turn.finishError ?? "Fork LLM stream finished with error",
          appendedMessages: [],
        };
      }

      // D3b: Truncated response at max-tokens MUST NOT execute partial tool calls or succeed.
      if (turn.finishKind === "max-tokens") {
        return {
          completed: false,
          aborted: false,
          finishReason: "max-tokens",
          ...(turn.finishCode !== undefined ? { finishCode: turn.finishCode } : {}),
          finalText: turn.text,
          rounds,
          toolCallsExecuted,
          ...usageMeta(),
          error: "Fork LLM response truncated at max-tokens",
          appendedMessages: [],
        };
      }

      if (turn.text.length > 0) {
        finalText = turn.text;
      }

      // Clean stop with no pending tool calls -> ONLY valid success exit!
      if (turn.finishKind === "stop" && turn.toolCalls.length === 0) {
        const finalBlocks: readonly DshContentBlock[] =
          turn.blocks.length > 0 ? turn.blocks : [{ type: "text", text: turn.text }];
        const finalAssistantMsg = createAdapterAssistantMessage(
          finalBlocks,
          params.provider,
          params.model,
          turn.replayState,
        );
        appendedMessages.push(finalAssistantMsg);
        return {
          completed: true,
          aborted: false,
          finishReason: "stop",
          finalText,
          rounds,
          toolCallsExecuted,
          ...usageMeta(),
          appendedMessages,
        };
      }

      // D3b: Only execute tool calls on a genuine complete `tool-calls` turn with calls present.
      if (turn.finishKind !== "tool-calls" || turn.toolCalls.length === 0) {
        return {
          completed: false,
          aborted: false,
          finishReason: turn.finishKind,
          ...(turn.finishCode !== undefined ? { finishCode: turn.finishCode } : {}),
          finalText,
          rounds,
          toolCallsExecuted,
          ...usageMeta(),
          error: `Unexpected Fork LLM finish reason '${turn.finishKind}' (toolCalls=${turn.toolCalls.length})`,
          appendedMessages: [],
        };
      }

      // Append assistant message with replayState preserved for multi-round calls.
      const assistantMsg = createAdapterAssistantMessage(
        turn.blocks,
        params.provider,
        params.model,
        turn.replayState,
      );
      conversation.push(assistantMsg);
      appendedMessages.push(assistantMsg);

      const assistantTokens =
        turn.usage && turn.usage.outputTokens > 0
          ? turn.usage.outputTokens
          : estimateLoopMessageTokens(assistantMsg);
      tokensAddedSinceLastUsage += assistantTokens;

      const budgetNotice = formatForkRoundBudgetNotice(rounds, params.maxRounds, budgetLabel);

      // A3 + A3b: Dynamically budget tool outputs for this round so follow-up rounds fit inside input budget.
      let remainingBatchTokens: number | undefined;
      if (roundInputBudgetTokens !== undefined) {
        const fullUsedEstimate = estimateLoopMessagesTokens(conversation) + toolSchemasOverhead;
        const usageUsed =
          lastUsage && lastUsage.promptTokens > 0
            ? lastUsage.promptTokens + tokensAddedSinceLastUsage
            : 0;
        const usedTokens = Math.max(fullUsedEstimate, usageUsed);
        const safetyReserve = Math.max(64, Math.floor(roundInputBudgetTokens * 0.08));
        remainingBatchTokens = Math.max(0, roundInputBudgetTokens - safetyReserve - usedTokens);
      }

      const boundToolOutput = (
        rawText: string,
        remainingCalls: number,
        isLastCall: boolean,
      ): string => {
        let text = rawText;
        if (maxToolResultChars !== undefined && text.length > maxToolResultChars) {
          const omitted = text.length - maxToolResultChars;
          text = `${text.slice(0, maxToolResultChars)}\n...[truncated ${omitted} chars]`;
        }
        if (remainingBatchTokens !== undefined) {
          const noticeTokens =
            isLastCall && budgetNotice ? estimateLoopTextTokens(budgetNotice) + 4 : 0;
          const perToolTokens = Math.max(
            24,
            Math.floor(remainingBatchTokens / Math.max(1, remainingCalls)) - noticeTokens - 10,
          );
          text = truncateToolOutputToTokenBudget(text, perToolTokens);
        }
        return text;
      };

      for (let i = 0; i < turn.toolCalls.length; i++) {
        const tc = turn.toolCalls[i]!;
        const remainingCalls = turn.toolCalls.length - i;
        const isLastToolCall = i === turn.toolCalls.length - 1;
        const appendBudget = (text: string): string =>
          isLastToolCall && budgetNotice ? `${text}\n\n${budgetNotice}` : text;

        controller.signal.throwIfAborted();
        toolCallsExecuted++;
        const parsed = parseJsonArgsStrict(tc.arguments);
        if (!parsed.ok) {
          params.onInvalidToolArguments?.(tc.name, tc.arguments, parsed.error, tc.id, rounds);
          const boundedErr = boundToolOutput(
            JSON.stringify({ error: "INVALID_ARGUMENTS", message: parsed.error }),
            remainingCalls,
            isLastToolCall,
          );
          const errToolMsg = createAdapterToolResultMessage(
            tc.id,
            appendBudget(boundedErr),
            true,
          );
          conversation.push(errToolMsg);
          appendedMessages.push(errToolMsg);
          const msgTokens = estimateLoopMessageTokens(errToolMsg);
          tokensAddedSinceLastUsage += msgTokens;
          if (remainingBatchTokens !== undefined) {
            remainingBatchTokens = Math.max(0, remainingBatchTokens - msgTokens);
          }
          continue;
        }
        const outcome = await params.executeTool(
          tc.name,
          parsed.value,
          tc.id,
          controller.signal,
          rounds,
        );
        controller.signal.throwIfAborted();
        const serialized =
          typeof outcome.output === "string"
            ? outcome.output
            : JSON.stringify(outcome.output);
        const boundedOutput = boundToolOutput(serialized, remainingCalls, isLastToolCall);
        const toolMsg = createAdapterToolResultMessage(
          tc.id,
          appendBudget(boundedOutput),
          !outcome.ok,
        );
        conversation.push(toolMsg);
        appendedMessages.push(toolMsg);
        const msgTokens = estimateLoopMessageTokens(toolMsg);
        tokensAddedSinceLastUsage += msgTokens;
        if (remainingBatchTokens !== undefined) {
          remainingBatchTokens = Math.max(0, remainingBatchTokens - msgTokens);
        }
      }
    }

    // D3b: Exhausting maxRounds without a clean `stop` is ALWAYS a failure!
    return {
      completed: false,
      aborted: false,
      finishReason: "max_rounds_exhausted",
      finalText,
      rounds,
      toolCallsExecuted,
      ...usageMeta(),
      error: `Fork LLM loop exhausted maxRounds (${params.maxRounds}) without normal completion`,
      appendedMessages: [],
    };
  } catch (err) {
    if (controller.signal.aborted) {
      if (timedOut && !params.signal?.aborted) {
        return {
          completed: false,
          aborted: false,
          finishReason: "timeout",
          finalText,
          rounds,
          toolCallsExecuted,
          ...usageMeta(),
          error:
            err instanceof Error
              ? err.message
              : `Fork LLM loop timed out after ${params.timeoutMs}ms`,
          appendedMessages: [],
        };
      }
      return {
        completed: false,
        aborted: true,
        finishReason: "aborted",
        finalText,
        rounds,
        toolCallsExecuted,
        ...usageMeta(),
        error: err instanceof Error ? err.message : "aborted",
        appendedMessages: [],
      };
    }
    const errCode =
      err && typeof err === "object" && typeof (err as Record<string, unknown>)["code"] === "string"
        ? ((err as Record<string, unknown>)["code"] as string)
        : undefined;
    return {
      completed: false,
      aborted: false,
      finishReason: "exception",
      ...(errCode !== undefined ? { finishCode: errCode } : {}),
      finalText,
      rounds,
      toolCallsExecuted,
      ...usageMeta(),
      error: err instanceof Error ? err.message : String(err),
      appendedMessages: [],
    };
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onExternalAbort);
  }
}

/**
 * Execute a KV-cache-preserving Fork LLM loop:
 * - Preserves 100% byte-identical `provider`, `model`, inherited `reasoningEffort`,
 *   full `tools[]`, `toolHistory`, `temperature`, `maxTokens`, `sessionId`, and
 *   safe complete-paired `prefixMessages` (including `system/message` & assistant `replayState`).
 * - Appends ONLY the Fork user instruction at the tail.
 * - Executes tool calls ONLY on complete `finish.reason.kind === "tool-calls"` rounds (D3b).
 * - Succeeds ONLY on clean `finish.reason.kind === "stop"` with zero pending tool calls (D3b).
 */
export async function runForkLlmLoop(params: ForkLoopParams): Promise<ForkLoopResult> {
  const forkUserMsg = createAdapterUserMessage(params.forkPrompt, "instructions", {
    forkPurpose: params.purpose,
  });
  const res = await runSidecarLlmLoop({
    llm: params.llm,
    provider: params.snapshot.provider,
    model: params.snapshot.model,
    // Strictly inherit main reasoningEffort per Step 0 KV-Cache probe (t2).
    ...(params.snapshot.reasoningEffort !== undefined
      ? { reasoningEffort: params.snapshot.reasoningEffort }
      : {}),
    // Keep exact full tools[] array identical to Main Agent.
    tools: params.snapshot.tools,
    ...(params.snapshot.toolHistory !== undefined
      ? { toolHistory: params.snapshot.toolHistory }
      : {}),
    ...(params.snapshot.temperature !== undefined
      ? { temperature: params.snapshot.temperature }
      : {}),
    ...(params.snapshot.maxTokens !== undefined ? { maxTokens: params.snapshot.maxTokens } : {}),
    sessionId: params.snapshot.sessionId,
    baseMessages: params.prefixMessages,
    enforcePairedPrefix: true,
    userMessage: forkUserMsg,
    incrementalFrom: params.incrementalFrom,
    purpose: params.purpose,
    maxRounds: params.maxRounds,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    budgetLabel: "LiteMem Fork Budget",
    onInvalidToolArguments: params.onInvalidToolArguments,
    executeTool: params.executeTool,
  });

  return {
    completed: res.completed,
    aborted: res.aborted,
    finishReason: res.finishReason,
    ...(res.finishCode !== undefined ? { finishCode: res.finishCode } : {}),
    finalText: res.finalText,
    rounds: res.rounds,
    toolCallsExecuted: res.toolCallsExecuted,
    ...(res.usage !== undefined ? { usage: res.usage } : {}),
    ...(res.usageObservedAtMessageCount !== undefined
      ? { usageObservedAtMessageCount: res.usageObservedAtMessageCount }
      : {}),
    ...(res.error !== undefined ? { error: res.error } : {}),
  };
}
