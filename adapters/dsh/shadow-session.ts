import { formatSkillAssetsPlaceholder } from "../../src/config.ts";
import {
  consumeStreamTurn,
  extractToolResultCallId,
  runInsideForkLlmContext,
  runSidecarLlmLoop,
  type ForkToolOutcome,
  type SidecarLoopResult,
} from "./fork-runner.ts";
import {
  createAdapterUserMessage,
  extractAlreadySurfacedIds,
  extractSkillHintIds,
  isHumanUserMessage,
  messageText,
} from "./render.ts";
import { buildShadowToolSchemas } from "./tools.ts";
import {
  LITEMEM_MESSAGE_SOURCE_KIND,
  type DshContentBlock,
  type DshGenerateOptions,
  type DshLlmLike,
  type DshMessage,
  type DshResolvedModelInfo,
  type DshToolSchema,
  type ForkRequestSnapshot,
  type LiteMemDshConfig,
  type ResolvedSidecarRoute,
} from "./types.ts";

export const DEFAULT_COPILOT_SHADOW_MODEL = "gemini-4-hydrogen";
export const DEFAULT_COPILOT_SHADOW_REASONING_EFFORT = "medium";
export const DEFAULT_SHADOW_MAX_TOOL_RESULT_CHARS = 32_768;
export const DEFAULT_SHADOW_COMPACTION_TRIGGER_RATIO = 0.75;
export const DEFAULT_SHADOW_COMPACTION_TARGET_RATIO = 0.5;
export const SHADOW_COMPACTION_PURPOSE = "litemem-shadow-compaction";

const MODEL_LIMITS_LOOKUP_TIMEOUT_MS = 2_000;
const MIN_COMPACTION_TRIGGER_RATIO = 0.2;
const MAX_COMPACTION_TRIGGER_RATIO = 0.95;
const MIN_COMPACTION_TARGET_RATIO = 0.1;
const MIN_TRIGGER_TARGET_GAP = 0.05;

const COPILOT_PROVIDERS = new Set(["github-copilot-live", "github-copilot"]);

/**
 * Fixed 4-tool schema array sent identically on BOTH `[WATCH]` and `[EXTRACT]` rounds
 * of the Parallel Shadow Memory Agent (excludes `trigger_memory_update` to prevent
 * recursive triggers while keeping Shadow's own KV-Cache prefix 100% invariant).
 */
export const SHADOW_FOUR_TOOL_SCHEMAS: readonly DshToolSchema[] = buildShadowToolSchemas();

/**
 * CJK / non-ASCII-aware deterministic token estimator (A2b, zero external dependencies):
 * - ASCII chars (`<= 0x7f`): ~4 chars/token
 * - Non-ASCII / CJK code units (`> 0x7f`): ~1.5 tokens/char (conservative BPE upper bound
 *   so Chinese/Japanese/Korean messages are never underestimated).
 */
export function estimateShadowTextTokens(text: string): number {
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

/** Deterministic token estimate for a single DSH message including tool calls & reasoning blocks. */
export function estimateShadowMessageTokens(msg: DshMessage): number {
  let tokens = 8; // Role + envelope overhead
  if (!Array.isArray(msg.content)) return tokens;
  for (const block of msg.content) {
    if (!block) continue;
    if (block.type === "text" && typeof block["text"] === "string") {
      tokens += estimateShadowTextTokens(block["text"]);
    } else if (
      (block.type === "reasoning" || block.type === "thinking") &&
      typeof block["text"] === "string"
    ) {
      tokens += estimateShadowTextTokens(block["text"]);
    } else if (block.type === "tool-call" || block.type === "tool_use") {
      const name = typeof block["name"] === "string" ? block["name"] : "";
      const args =
        typeof block["arguments"] === "string"
          ? block["arguments"]
          : block["arguments"] !== undefined
            ? JSON.stringify(block["arguments"])
            : "";
      tokens += 12 + estimateShadowTextTokens(name) + estimateShadowTextTokens(args);
    } else {
      try {
        tokens += estimateShadowTextTokens(JSON.stringify(block));
      } catch {
        tokens += 16;
      }
    }
  }
  return tokens;
}

/** Deterministic total token estimate across a message array. */
export function estimateShadowMessagesTokens(messages: readonly DshMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateShadowMessageTokens(msg);
  }
  return total;
}

const SHADOW_TOOL_SCHEMAS_ESTIMATED_TOKENS = estimateShadowTextTokens(
  JSON.stringify(SHADOW_FOUR_TOOL_SCHEMAS),
);

/**
 * Safely clamp compaction trigger & target ratios so `0 < targetRatio < triggerRatio < 1`
 * always holds regardless of invalid/out-of-range user configuration.
 */
export function clampCompactionRatios(
  triggerRatio?: number,
  targetRatio?: number,
): { triggerRatio: number; targetRatio: number } {
  const rawTrigger =
    typeof triggerRatio === "number" && Number.isFinite(triggerRatio)
      ? triggerRatio
      : DEFAULT_SHADOW_COMPACTION_TRIGGER_RATIO;
  const clampedTrigger = Math.min(
    MAX_COMPACTION_TRIGGER_RATIO,
    Math.max(MIN_COMPACTION_TRIGGER_RATIO, rawTrigger),
  );

  const maxTarget = Math.max(
    MIN_COMPACTION_TARGET_RATIO,
    Number((clampedTrigger - MIN_TRIGGER_TARGET_GAP).toFixed(4)),
  );
  const defaultTarget = Math.min(DEFAULT_SHADOW_COMPACTION_TARGET_RATIO, maxTarget);
  const rawTarget =
    typeof targetRatio === "number" && Number.isFinite(targetRatio) ? targetRatio : defaultTarget;
  const clampedTarget = Math.min(maxTarget, Math.max(MIN_COMPACTION_TARGET_RATIO, rawTarget));

  return { triggerRatio: clampedTrigger, targetRatio: clampedTarget };
}

function firstPositiveInt(...values: Array<number | undefined>): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
      return Math.floor(value);
    }
  }
  return undefined;
}

/**
 * Dynamically derive Shadow's effective input token budget from runtime model metadata
 * with zero hardcoded model-window magic numbers:
 * `effectiveInputBudget = maxInputTokens ?? Math.max(1, contextWindow - maxOutputTokens)`.
 */
export function deriveEffectiveInputBudget(
  info: DshResolvedModelInfo | undefined | null,
): number | null {
  if (!info || typeof info !== "object") return null;

  const maxInputTokens = firstPositiveInt(
    info.maxInputTokens,
    info.maxPromptTokens,
    info.context?.maxInputTokens,
    info.context?.maxPromptTokens,
  );
  if (maxInputTokens !== undefined) {
    return maxInputTokens;
  }

  const contextWindow = firstPositiveInt(info.context?.contextWindow, info.contextWindow);
  if (contextWindow === undefined) {
    return null;
  }

  const maxOutputTokens =
    firstPositiveInt(
      info.maxOutputTokens,
      info.context?.maxOutputTokens,
      info.defaultMaxTokens,
      info.maxTokens,
    ) ?? 0;

  return Math.max(1, contextWindow - maxOutputTokens);
}

const OVERFLOW_FAILURE_CODES = new Set([
  "CONTEXT_WINDOW_EXCEEDED",
  "CONTEXT_LENGTH_EXCEEDED",
  "PROMPT_TOO_LONG",
  "REQUEST_TOO_LARGE",
  "MAX_PROMPT_TOKENS_EXCEEDED",
  "TOKEN_LIMIT_EXCEEDED",
]);

const STRUCTURED_OVERFLOW_RE =
  /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])/i;
const MAX_CONTEXT_RE =
  /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i;
const PROMPT_TOO_LONG_RE =
  /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:long|large)\b/i;
const EXCEEDS_LIMIT_RE =
  /\b(?:input|prompt|request|messages?|token\s+count)\b.{0,50}\b(?:exceed(?:s|ed)?|overflows?|is\s+(?:larger|greater)\s+than)\b.{0,50}\b(?:(?:the\s+)?(?:model(?:'s)?\s+)?(?:context(?:\s+(?:length|window))?|max(?:imum)?\s+(?:number\s+of\s+)?(?:input\s+|prompt\s+)?tokens|limit|allowed))\b/i;
const TOKEN_LIMIT_RE = /\b(?:max_prompt_tokens|token_limit_exceeded|too\s+many\s+tokens)\b/i;

/**
 * Recognize upstream context-length / prompt-too-long errors across DSH, OpenAI,
 * Gemini, Anthropic, and OpenAI-compatible/Copilot gateways.
 */
export function isContextOverflowError(finishCode?: string, errorText?: string): boolean {
  if (typeof finishCode === "string" && finishCode.trim().length > 0) {
    const normalized = finishCode.trim().toUpperCase().replaceAll("-", "_");
    if (OVERFLOW_FAILURE_CODES.has(normalized)) return true;
  }
  const detail = `${finishCode ?? ""} ${errorText ?? ""}`.trim();
  if (!detail) return false;
  return (
    STRUCTURED_OVERFLOW_RE.test(detail) ||
    MAX_CONTEXT_RE.test(detail) ||
    PROMPT_TOO_LONG_RE.test(detail) ||
    EXCEEDS_LIMIT_RE.test(detail) ||
    TOKEN_LIMIT_RE.test(detail)
  );
}

const UNSUPPORTED_EFFORT_FAILURE_CODES = new Set([
  "UNSUPPORTED_REASONING_EFFORT",
]);

const UNSUPPORTED_EFFORT_RE =
  /\b(?:UNSUPPORTED_REASONING_EFFORT|does\s+not\s+support\s+reasoning(?:[\s_-]+effort)?|unsupported\s+reasoning(?:[\s_-]+effort)?|reasoning(?:[\s_-]+effort)?\s+(?:is\s+)?not\s+supported)\b/i;

/**
 * Recognize DSH `UNSUPPORTED_REASONING_EFFORT` (and equivalent provider errors) from
 * either structured `finishCode` or error message text.
 */
export function isUnsupportedReasoningEffortError(
  finishCode?: string,
  errorText?: string,
): boolean {
  if (typeof finishCode === "string" && finishCode.trim().length > 0) {
    const normalized = finishCode.trim().toUpperCase().replaceAll("-", "_");
    if (UNSUPPORTED_EFFORT_FAILURE_CODES.has(normalized)) return true;
  }
  const detail = `${finishCode ?? ""} ${errorText ?? ""}`.trim();
  if (!detail) return false;
  return UNSUPPORTED_EFFORT_RE.test(detail);
}

function extractReasoningEffortIds(raw: unknown): string[] | null {
  if (Array.isArray(raw)) {
    const ids: string[] = [];
    for (const item of raw) {
      if (typeof item === "string" && item.trim().length > 0) {
        ids.push(item.trim());
      } else if (
        item &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string" &&
        (item as { id: string }).id.trim().length > 0
      ) {
        ids.push((item as { id: string }).id.trim());
      }
    }
    return ids;
  }
  if (raw && typeof raw === "object") {
    const ids: string[] = [];
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (key.trim().length > 0 && value !== undefined && value !== null && value !== false) {
        ids.push(key.trim());
      }
    }
    return ids;
  }
  return null;
}

/**
 * Guard a requested Shadow `reasoningEffort` against resolved host model metadata:
 * - When `info` is unavailable (`undefined` / `null`), preserves `requestedEffort`
 *   (runtime reactive fallback still catches `UNSUPPORTED_REASONING_EFFORT`).
 * - When `info` is present (e.g. from `ctx.llm.resolveModelInfo`), keeps `requestedEffort`
 *   ONLY if declared in `info.reasoning.efforts` or `info.reasoningEfforts`; otherwise
 *   omits `reasoningEffort` cleanly (`undefined`) so models without declared reasoning
 *   efforts never fail with `UNSUPPORTED_REASONING_EFFORT`.
 */
export function resolveSupportedReasoningEffort(
  requestedEffort: string | undefined,
  info: DshResolvedModelInfo | undefined | null,
): string | undefined {
  if (typeof requestedEffort !== "string") return undefined;
  const trimmed = requestedEffort.trim();
  if (trimmed.length === 0) return undefined;
  if (!info || typeof info !== "object") return trimmed;

  if (info.reasoning === false) return undefined;
  if (info.reasoning && typeof info.reasoning === "object") {
    const ids = extractReasoningEffortIds(info.reasoning.efforts);
    return ids !== null && ids.includes(trimmed) ? trimmed : undefined;
  }
  if (info.reasoningEfforts !== undefined) {
    const ids = extractReasoningEffortIds(info.reasoningEfforts);
    return ids !== null && ids.includes(trimmed) ? trimmed : undefined;
  }
  // Resolved model info omits both `reasoning.efforts` and `reasoningEfforts`
  // (e.g. custom/pi-ai models with `reasoning: true` or no declared efforts -> DSH rejects effort).
  return undefined;
}

/**
 * Build the static system prompt placed at index 0 of Shadow's append-only conversation
 * (never mutated across turns), parameterized by the instance's resolved `skillAssetsDir`.
 */
export function buildShadowSystemPrompt(skillAssetsDir?: string): string {
  const skillAssetsPlaceholder = formatSkillAssetsPlaceholder(skillAssetsDir);
  return [
  "You are the LiteMem Parallel Shadow Memory Agent, observing the Main Agent's conversation incrementally via append-only transcript deltas.",
  "Visible Main Agent reasoning summaries are provided verbatim as `[Thinking Summary]` blocks so full intent is preserved without model-specific encrypted signatures.",
  "Your tool list is fixed across all turns. Each user message ends with an explicit mode header: `[WATCH]` or `[EXTRACT]`.",
  "",
  "## Mode 1: `[WATCH]` (Read-Only Background Memory Check)",
  "- ONLY `memory_search` (0–2 calls) and `memory_get` are permitted. All write tools (`memory_create`, `memory_update`, `memory_delete`) are hard-blocked during `[WATCH]`.",
  "- Goal: decide whether any NOT-YET-SURFACED personal memory (pitfall, redline, constraint, project fact, or relevant skill SOP) is genuinely critical for the Main Agent's immediate next step.",
  "- Suppress basic usage instructions or routine how-to docs for tools that already succeeded in the current turn; prioritize critical pitfalls, warnings, hard redlines, or failure workarounds.",
  "- Do NOT paraphrase or rewrite memory content.",
  "- Return ONLY strict JSON: `{\"selected_ids\": [\"id1\", ...]}` (or `{\"selected_ids\": []}` if nothing new is needed). Every ID MUST come verbatim from a `memory_search` or `memory_get` response in THIS `[WATCH]` turn.",
  "",
  "## Mode 2: `[EXTRACT]` (Single-Writer Memory Persistence & Consolidation)",
  "- Allowed tools: `memory_search`, `memory_get`, `memory_create`, `memory_update`, `memory_delete`.",
  "- Respect the specified incremental extraction window (`Main messages #from..#to`): earlier messages in your history provide full conversation intent and consolidation context, not redundant re-extraction targets.",
  "- Classification (`kind`, `scope`, `origin`):",
  "  * `preference`: user rules, redlines, and workflow/style preferences (`origin: \"user\"` when stated by the user; `scope: \"global\"` for cross-project habits, current `repo:...` for project-specific conventions).",
  "  * `experience`: verified reusable debugging pitfalls, hard-won root-cause lessons & non-obvious invariants from substantial bugfixes/PRs, workarounds, distilled workflows for recurring tasks, engineering/experimental lessons, and standalone reusable repository build/test/toolchain workflows & environment quirks (package manager, targeted test flags, build/typecheck prerequisites, known pre-existing failing tests — dedicated memory rather than buried in PR summaries).",
  "  * `fact`: verified non-obvious external/project facts not visible in code (hosts/IPs/SSH/storage paths, ports, domain rules), plus cross-session durable architectural decisions, verified experimental conclusions (key metrics & artifact/report paths), completed development milestones, and substantial / high-impact single-PR or bugfix work introducing contract or verified behavior changes.",
  `  * \`skill\`: durable multi-step SOP/playbook/runbook (structured \`#\`/\`##\` markdown sections, exact commands/flags, parameter tables, verification steps, exact durable absolute script paths—repo path or \`${skillAssetsPlaceholder}\` for global helpers, never \`/tmp\`; \`scope: "repo:..."\` for repo procedures or \`"global"\` for cross-repo procedures).`,
  "- What NOT to save:",
  "  * Routine code structure, function signatures, or docs easily derivable from current repo files or `git log`.",
  "  * Trivial/routine patch changelogs (minor localized diffs or mechanical edit summaries with no reusable lesson), unverified fixes whose tests/verifications did NOT pass, ephemeral step-by-step progress, transient chatter, or secrets, API keys, tokens, or passwords.",
  "- Field & granularity discipline:",
  "  * `applies_when`: concrete trigger condition so future agents know when the memory applies; `keywords`: exact identifiers, error codes, CLI flags, and bilingual aliases.",
  "  * `content`: concise and self-contained for `preference`/`experience`/`fact` (convert relative dates to `YYYY-MM-DD`); for `skill`, preserve complete structured markdown SOP (never compress into 400 chars).",
  "  * `pinned`: default `false`. Set `pinned: true` ONLY for unconditional strong user preferences or explicit must-follow requirements/redlines that belong in every bootstrap; for `skill`, set `pinned: true` ONLY for core repo SOPs or must-not-miss global SOPs deserving a 1-line bootstrap title (never full body); keep scenario-specific `global` rules `false`.",
  "  * Keep one cohesive topic per memory; consolidate/promote multiple recurring same-topic `experience` entries into ONE `skill` (or concise workflow) via `memory_update(..., kind: \"skill\", replaces: [...])`.",
  "- Write & concurrency discipline:",
  "  1. ALWAYS call `memory_search` first to check for existing memories before creating new ones.",
  "  2. SKILL ANTI-SHRINKAGE: `memory_search` returns truncated summaries (`content_mode: \"summary\"`) for long skills. Before calling `memory_update` on ANY existing `skill`, ALWAYS call `memory_get(id)` first to fetch its full untruncated content; apply targeted incremental additions/corrections only and NEVER compress or drop still-valid commands, CLI flags, checklists, or parameter tables.",
  "  3. Update/consolidate matching topics via `memory_update(..., replaces: [...], expected_updated_at)` preserving all still-valid details; on `CONFLICT`, merge with `current` and retry with `current.updated_at`. Soft-delete contradicted/obsolete memories via `memory_delete(..., expected_updated_at)`.",
  "  4. Batch `memory_search(queries: [...])` and issue independent writes in parallel to stay within round budget. Reply with a brief 1-sentence acknowledgement when finished.",
  ].join("\n");
}

/**
 * Static system prompt placed at index 0 of Shadow's append-only conversation and NEVER mutated.
 * Establishes the dual `[WATCH]` (read-only) and `[EXTRACT]` (single-writer) contract.
 */
export const SHADOW_SYSTEM_PROMPT = buildShadowSystemPrompt();

function createShadowSystemMessage(systemPrompt: string = SHADOW_SYSTEM_PROMPT): DshMessage {
  return Object.freeze({
    id: "litemem-shadow-system-v1",
    role: "system" as const,
    content: Object.freeze([Object.freeze({ type: "text" as const, text: systemPrompt })]),
    source: Object.freeze({
      kind: "system-prompt",
      plugin: "@litemem/dsh-adapter",
      role: "parallel_shadow",
    }),
  });
}

/**
 * Config-driven Dual-Mode Sidecar router:
 * - `"fork"` -> shared-prefix Fork (byte-identical Main prefix/tools/effort).
 * - `"parallel_shadow"` -> persistent append-only Parallel Shadow Memory Agent.
 * - `"auto"` -> routes models matching `parallelShadowModelPatterns` (case-insensitive substring)
 *   to `parallel_shadow`, and all other models (e.g. GPT-6) to `fork`.
 */
export function resolveSidecarRoute(
  config: Pick<
    LiteMemDshConfig,
    | "sidecarMode"
    | "parallelShadowModelPatterns"
    | "shadowProvider"
    | "shadowModel"
    | "shadowReasoningEffort"
  >,
  snapshot: Pick<ForkRequestSnapshot, "provider" | "model" | "reasoningEffort">,
  modelInfo?: DshResolvedModelInfo | null,
): ResolvedSidecarRoute {
  if (config.sidecarMode === "fork") {
    return { mode: "fork" };
  }

  if (config.sidecarMode === "auto") {
    const modelLower = snapshot.model.toLowerCase();
    const matched = config.parallelShadowModelPatterns.some((pattern) => {
      const trimmed = pattern.trim().toLowerCase();
      return trimmed.length > 0 && modelLower.includes(trimmed);
    });
    if (!matched) {
      return { mode: "fork" };
    }
  }

  const provider = config.shadowProvider?.trim() || snapshot.provider;
  const isCopilot = COPILOT_PROVIDERS.has(provider.toLowerCase());
  const explicitModel = config.shadowModel?.trim();
  const model = explicitModel || (isCopilot ? DEFAULT_COPILOT_SHADOW_MODEL : snapshot.model);

  const explicitEffort = config.shadowReasoningEffort?.trim();
  let reasoningEffort: string | undefined;
  if (explicitEffort) {
    reasoningEffort = explicitEffort;
  } else if (isCopilot && model === DEFAULT_COPILOT_SHADOW_MODEL) {
    // Fast & guaranteed-valid reasoning effort for Copilot's gemini-4-hydrogen shadow model
    // (avoids UNSUPPORTED_REASONING_EFFORT if Main uses xhigh/max and caps output latency).
    reasoningEffort = DEFAULT_COPILOT_SHADOW_REASONING_EFFORT;
  } else if (snapshot.reasoningEffort !== undefined) {
    reasoningEffort = snapshot.reasoningEffort;
  }

  if (modelInfo !== undefined) {
    reasoningEffort = resolveSupportedReasoningEffort(reasoningEffort, modelInfo);
  }

  return {
    mode: "parallel_shadow",
    provider,
    model,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  };
}

function capText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n...[truncated ${omitted} chars]`;
}

function extractVisibleThinkingText(block: DshContentBlock): string {
  const rec = block as Record<string, unknown>;
  if (typeof rec["text"] === "string" && rec["text"].trim().length > 0) {
    return rec["text"];
  }
  if (typeof rec["thinking"] === "string" && rec["thinking"].trim().length > 0) {
    return rec["thinking"];
  }
  const summary = rec["summary"];
  if (typeof summary === "string" && summary.trim().length > 0) {
    return summary;
  }
  if (Array.isArray(summary)) {
    const parts: string[] = [];
    for (const item of summary) {
      if (typeof item === "string" && item.trim().length > 0) {
        parts.push(item);
      } else if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>)["text"] === "string"
      ) {
        const raw = (item as Record<string, unknown>)["text"] as string;
        if (raw.trim().length > 0) parts.push(raw);
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return "";
}

function formatSingleMainMessage(
  msg: DshMessage,
  indexLabel: string,
  maxToolResultChars: number,
): string | null {
  if (msg.role === "system" || msg.role === "developer") {
    return null;
  }

  if (msg.role === "user") {
    const rawText = messageText(msg);
    // A4: Classify strictly via source.kind — never match raw substrings on genuine human prompts!
    const isLiteMemMsg = msg.source?.["kind"] === LITEMEM_MESSAGE_SOURCE_KIND;

    if (isLiteMemMsg) {
      const surfacedIds = extractAlreadySurfacedIds([msg]);
      const idList = surfacedIds.length > 0 ? surfacedIds.join(", ") : "none";
      if (rawText.includes("<litemem-bootstrap")) {
        return `[${indexLabel}] [LiteMem Bootstrap Injected] surfaced_memory_ids=[${idList}]`;
      }
      if (rawText.includes("<litemem-recall")) {
        const srcMatch = /<litemem-recall\b[^>]*\bsource="([^"]+)"/u.exec(rawText);
        const srcLabel = srcMatch?.[1] ? ` source=${srcMatch[1]}` : "";
        const hintedIds = extractSkillHintIds([msg]);
        const hintSuffix =
          hintedIds.length > 0 ? ` hinted_skill_ids=[${hintedIds.join(", ")}]` : "";
        return `[${indexLabel}] [LiteMem Recall Injected${srcLabel}] surfaced_memory_ids=[${idList}]${hintSuffix}`;
      }
      return `[${indexLabel}] [LiteMem Notice] ${rawText.trim()}`;
    }

    const parts: string[] = [];
    if (rawText.trim().length > 0) {
      // Preserve verbatim whitespace/indentation (e.g. pasted code blocks or indented lists)
      // and never apply the tool-output cap to human user messages or context messages.
      parts.push(rawText);
    }
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block && block.type !== "text") {
          parts.push(`[Attachment: ${block.type}]`);
        }
      }
    }
    if (parts.length === 0) return null;

    if (isHumanUserMessage(msg)) {
      return `[${indexLabel}] [User]\n${parts.join("\n")}`;
    }
    const sourceKind =
      typeof msg.source?.["kind"] === "string" && msg.source["kind"].length > 0
        ? msg.source["kind"]
        : "notice";
    const label = sourceKind === "compaction" ? "Compaction Summary" : `Context (${sourceKind})`;
    return `[${indexLabel}] [${label}]\n${parts.join("\n")}`;
  }

  if (msg.role === "assistant") {
    // NEVER read or forward msg.source?.replayState (encrypted provider signatures cannot transfer).
    // Preserve assistant visible thinking summaries, verbatim text indentation, and tool calls without capping.
    const parts: string[] = [];
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block) continue;
        if (block.type === "reasoning" || block.type === "thinking") {
          const thinkingText = extractVisibleThinkingText(block);
          if (thinkingText.length > 0) {
            parts.push(`[Thinking Summary]\n${thinkingText}`);
          }
          continue;
        }
        if (block.type === "text" && typeof block["text"] === "string") {
          if (block["text"].trim().length > 0) {
            parts.push(block["text"]);
          }
          continue;
        }
        if (block.type === "tool-call" || block.type === "tool_use") {
          const id = typeof block["id"] === "string" && block["id"].length > 0 ? block["id"] : "unknown";
          const name = typeof block["name"] === "string" ? block["name"] : "unknown_tool";
          let rawArgs = "";
          if (typeof block["arguments"] === "string") {
            rawArgs = block["arguments"];
          } else if (block["arguments"] !== undefined) {
            rawArgs = JSON.stringify(block["arguments"]);
          } else if (block["input"] !== undefined) {
            rawArgs = JSON.stringify(block["input"]);
          }
          parts.push(`[Tool Call id=${id}] ${name}(${rawArgs})`);
          continue;
        }
      }
    }
    if (parts.length === 0) return null;
    return `[${indexLabel}] [Assistant]\n${parts.join("\n")}`;
  }

  if (msg.role === "tool") {
    const callId = extractToolResultCallId(msg) ?? "unknown";
    const errTag = msg.isError ? " ERROR" : "";
    const textParts: string[] = [];
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block) continue;
        if (block.type === "text" && typeof block["text"] === "string") {
          textParts.push(block["text"]);
        } else {
          textParts.push(`[Non-text tool output: ${block.type}]`);
        }
      }
    }
    const body = capText(textParts.join("\n").trim(), maxToolResultChars);
    return `[${indexLabel}] [Tool Result call_id=${callId}${errTag}]\n${body || "(empty)"}`;
  }

  return null;
}

export interface FormatMainDeltaOptions {
  /** Maximum characters per individual `role === "tool"` result (default: 32768). */
  maxToolResultChars?: number;
}

/**
 * Full-intent verbatim incremental transcript builder for the Parallel Shadow Memory Agent.
 * Converts newly arrived Main messages (`fromIndex .. messages.length`, labeled 1-based `#1..#N`)
 * into a faithful user-role delta block while NEVER copying Main's encrypted `replayState`.
 */
export function formatMainDeltaForShadow(
  messages: readonly DshMessage[],
  fromIndex: number,
  options: FormatMainDeltaOptions = {},
): string {
  const safeFrom = Math.max(0, Math.min(fromIndex, messages.length));
  const maxToolResultChars = options.maxToolResultChars ?? DEFAULT_SHADOW_MAX_TOOL_RESULT_CHARS;
  const sections: string[] = [];

  if (safeFrom < messages.length) {
    const formatted: string[] = [];
    for (let i = safeFrom; i < messages.length; i++) {
      const msg = messages[i]!;
      const rendered = formatSingleMainMessage(msg, `Msg #${i + 1}`, maxToolResultChars);
      if (rendered !== null) {
        formatted.push(rendered);
      }
    }
    const startOneBased = safeFrom + 1;
    const endOneBased = messages.length;
    const rangeLabel =
      startOneBased === endOneBased
        ? `message #${startOneBased}`
        : `messages #${startOneBased}..#${endOneBased}`;
    sections.push(
      `[Main Conversation Delta: ${rangeLabel}]`,
      formatted.length > 0 ? formatted.join("\n\n") : "(Only non-conversational system messages in this range.)",
    );
  } else {
    sections.push(`[Main Conversation Delta: no new messages since #${safeFrom}]`);
  }

  return sections.join("\n\n");
}

export type ShadowModelLimitsResolver = (
  provider: string,
  model: string,
  signal?: AbortSignal,
) => Promise<DshResolvedModelInfo | undefined> | DshResolvedModelInfo | undefined;

export interface ShadowSessionOptions {
  /** Resolved global `skill` helper script/asset directory advertised in Shadow prompt & tool schemas. */
  skillAssetsDir?: string;
  /** Maximum characters per individual `role === "tool"` result (default: 32768). */
  maxToolResultChars?: number;
  /** Optional explicit override for Shadow's effective input token budget (`shadowMaxContextTokens`). */
  maxContextTokens?: number;
  /** Proactive compaction high-watermark ratio (default: 0.75, clamped safely). */
  compactionTriggerRatio?: number;
  /** Post-compaction target ratio (default: 0.50, clamped strictly < triggerRatio). */
  compactionTargetRatio?: number;
  /** Timeout in ms for runtime model-limits lookup (`resolveModelInfo` / `getModelLimits`). Default: 2000. */
  modelLimitsTimeoutMs?: number;
  /** Optional host model-limits resolver (e.g. wired to `ctx.llm.resolveModelInfo`). */
  resolveModelLimits?: ShadowModelLimitsResolver;
  /** Optional debug logger. */
  log?: (message: string) => void;
}

export type ShadowRouteConfig = Extract<ResolvedSidecarRoute, { mode: "parallel_shadow" }>;

/**
 * Strictly read-only transient branch snapshot of Parallel Shadow's cached prefix
 * used by synchronous single-shot callers (such as Session Recall Gate).
 * Never mutates Shadow's persistent `conversation[]` or `ingestedMessageIndex`.
 */
export interface ShadowTransientBranchSnapshot {
  readonly sessionId: string;
  readonly route: ShadowRouteConfig;
  readonly tools: readonly DshToolSchema[];
  readonly prefixMessages: readonly DshMessage[];
  readonly ingestedMessageIndex: number;
  readonly maxToolResultChars: number;
}

export interface ShadowTurnParams {
  llm: DshLlmLike;
  route: ShadowRouteConfig;
  mainMessages: readonly DshMessage[];
  truncatedMessages?: readonly DshMessage[];
  instruction: string;
  maxRounds: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /**
   * Optional expected compaction generation (used for frozen pre-compaction jobs).
   * If Shadow has already reset to a newer generation via `onCompactionEnd`, the turn
   * automatically executes as an isolated one-shot shadow call so it NEVER corrupts
   * the new-generation Shadow trajectory.
   */
  expectedGeneration?: number;
  /**
   * Optional read-only hint of `SessionWriteExtractor`'s current unextracted cursor index.
   * Used ONLY to preserve unextracted raw messages verbatim during `[EXTRACT]` and prioritize
   * recent verbatim tail retention during `[WATCH]` Tier 2 compaction; Shadow NEVER mutates
   * Write Extractor state.
   */
  unextractedCursorIndex?: number;
  /**
   * Optional character offset inside the formatted message at `unextractedCursorIndex` when
   * an ultra-long single message is chunked losslessly across sequential `[EXTRACT]` turns (A2b).
   */
  unextractedCharOffset?: number;
  /** Optional per-turn model-limits lookup override. */
  resolveModelLimits?: ShadowModelLimitsResolver;
  /** Optional extra gate before committing a clean `stop` turn to `this.conversation`. */
  shouldCommit?: (result: SidecarLoopResult) => boolean;
  /**
   * Optional predicate checked before reactive overflow retry (A3).
   * Returns `false` if any side-effecting write tool already executed during attempt 1
   * so Shadow NEVER replays committed write mutations.
   */
  canRetryAfterOverflow?: () => boolean;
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

export interface ShadowTurnResult extends SidecarLoopResult {
  skipped: boolean;
  isolated: boolean;
  committed: boolean;
  /**
   * Exact Main message count (`0..allMainMessages.length`) actually covered/processed
   * by this Shadow turn. For sequential forward-batched `[EXTRACT]` turns under a tight
   * context budget, this is strictly `batchEnd <= allMainMessages.length` so callers
   * never advance `cursorMessageIndex` past unseen messages (A2).
   */
  processedThroughMessageIndex: number;
  /**
   * Non-zero only when an ultra-long single unextracted message was sliced into sequential
   * character chunks and additional chunks of message `#(processedThroughMessageIndex + 1)`
   * remain to be delivered (A2b). Always `0` when aligned on a complete message boundary.
   */
  processedThroughCharOffset?: number;
}

interface ShadowLockHandle {
  readonly kind: "watch" | "extract";
  readonly signal?: AbortSignal;
  readonly done: Promise<void>;
  release: () => void;
}

interface FormattedMainEntry {
  readonly index: number;
  readonly rendered: string;
  readonly tokens: number;
}

type CompactionOutcome =
  | {
      readonly status: "compacted";
      readonly tier: "tier1_reseed" | "tier2_summary" | "tier2_fallback" | "extract_batch";
      readonly workingBase: DshMessage[];
      readonly baseIngestedIndex: number;
      readonly processedThroughIndex: number;
      readonly processedThroughCharOffset: number;
      readonly verbatimCoveredFromIndex: number;
      readonly deltaUserMsg: DshMessage;
    }
  | { readonly status: "aborted" }
  | { readonly status: "stale_generation" };

const WRITE_TOOL_NAMES = new Set(["memory_create", "memory_update", "memory_delete"]);

function isShadowWriteTool(toolName: string): boolean {
  return WRITE_TOOL_NAMES.has(toolName);
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Race an arbitrary promise against an AbortSignal without leaking listeners or
 * causing unhandled promise rejections if the underlying non-cooperative promise settles later (A4).
 */
function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ settled: true; value: T } | { settled: false }> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.resolve({ settled: false });
  }
  return new Promise<{ settled: true; value: T } | { settled: false }>((resolve, reject) => {
    const onAbort = (): void => {
      void promise.catch(() => undefined);
      resolve({ settled: false });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ settled: true, value });
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export const SHADOW_COMPACTION_SYSTEM_PROMPT = [
  "You are condensing older conversation history for the LiteMem Parallel Shadow Memory Agent.",
  "Produce a concise, structured rolling summary that preserves all durable memory-relevant facts and intent:",
  "- User preferences, workflow rules, and explicit redlines (with rationale)",
  "- Verified debugging pitfalls, hard-won root-cause lessons, non-obvious invariants, and standalone reusable repository build/test/toolchain workflows & environment quirks (package manager, targeted test command flags, build prerequisites, known pre-existing failing tests)",
  "- Non-obvious project/external facts (hosts, IPs, ports, paths, commands, domain constraints)",
  "- Durable architectural/contract decisions, verified experimental conclusions (with key metrics & artifact/report paths), completed development milestones, and substantial high-impact single-PR/bugfix changes worth recalling in future sessions",
  "- Omit trivial/routine patch changelogs (minor localized diffs or mechanical \"Outcome: fixed/edited X in file Y\" summaries with no reusable lesson or broader impact) and omit unverified fixes whose tests/verifications did NOT pass",
  "- Open tasks, key decisions, and already-surfaced LiteMem memory IDs",
  "- Merge any prior rolling summary cleanly without repeating obsolete chatter or raw tool output dumps.",
  "Output ONLY the plain-text summary. Do NOT call any tools.",
].join("\n");

function makeRouteKey(route: ShadowRouteConfig): string {
  return JSON.stringify([route.provider, route.model, route.reasoningEffort ?? ""]);
}

function makeModelKey(route: ShadowRouteConfig): string {
  return JSON.stringify([route.provider, route.model]);
}

function makeEffortKey(provider: string, model: string, effort: string): string {
  return JSON.stringify([provider, model, effort]);
}

function waitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<boolean> {
  if (!signal) {
    return promise.then(() => true);
  }
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(!signal.aborted);
    });
  });
}

function isCompactionError(error: unknown): boolean {
  return (
    (typeof error === "string" && error.trim().length > 0) ||
    (error !== undefined && error !== null && error !== false && typeof error !== "string")
  );
}

function countAllMainMessages(params: ShadowTurnParams): number {
  return params.mainMessages.length + (params.truncatedMessages?.length ?? 0);
}

function capTextToTokenBudget(text: string, maxTokens: number): string {
  const safeMaxTokens = Math.max(16, Math.floor(maxTokens));
  const currentTokens = estimateShadowTextTokens(text);
  if (currentTokens <= safeMaxTokens) return text;
  const suffix = "\n...[truncated for shadow context budget]";
  const suffixTokens = estimateShadowTextTokens(suffix);
  const targetTokens = Math.max(8, safeMaxTokens - suffixTokens);
  // Scale character cut proportionally using the observed chars-per-token ratio of this text.
  const charsPerToken = Math.max(1, text.length / Math.max(1, currentTokens));
  let cutChars = Math.max(16, Math.floor(targetTokens * charsPerToken));
  if (cutChars >= text.length) cutChars = Math.max(16, text.length - 1);
  let sliced = text.slice(0, cutChars);
  while (sliced.length > 16 && estimateShadowTextTokens(sliced) > targetTokens) {
    cutChars = Math.max(16, Math.floor(cutChars * 0.8));
    sliced = text.slice(0, cutChars);
  }
  return `${sliced}${suffix}`;
}

function formatMainRangeEntries(
  messages: readonly DshMessage[],
  fromIndex: number,
  toIndex: number,
  maxToolResultChars: number,
): FormattedMainEntry[] {
  const safeFrom = Math.max(0, Math.min(fromIndex, messages.length));
  const safeTo = Math.max(safeFrom, Math.min(toIndex, messages.length));
  const entries: FormattedMainEntry[] = [];
  for (let i = safeFrom; i < safeTo; i++) {
    const rendered = formatSingleMainMessage(messages[i]!, `Msg #${i + 1}`, maxToolResultChars);
    if (rendered !== null) {
      entries.push({
        index: i,
        rendered,
        tokens: estimateShadowTextTokens(rendered) + 2,
      });
    }
  }
  return entries;
}

function formatMainSliceText(
  messages: readonly DshMessage[],
  fromIndex: number,
  toIndex: number,
  header: string,
  maxToolResultChars: number,
): string {
  const entries = formatMainRangeEntries(messages, fromIndex, toIndex, maxToolResultChars);
  const body =
    entries.length > 0
      ? entries.map((e) => e.rendered).join("\n\n")
      : "(Only non-conversational system messages in this range.)";
  return `${header}\n\n${body}`;
}

function formatRangeLabel(fromIndex: number, toIndex: number): string {
  if (fromIndex >= toIndex) {
    return `no messages in range #${fromIndex}`;
  }
  const startOneBased = fromIndex + 1;
  const endOneBased = toIndex;
  return startOneBased === endOneBased
    ? `message #${startOneBased}`
    : `messages #${startOneBased}..#${endOneBased}`;
}

function selectRecentTailRange(params: {
  messages: readonly DshMessage[];
  fromIndex: number;
  toIndex: number;
  minTailStart: number;
  tailBudget: number;
  priorityBudget: number;
  unextractedCursorIndex?: number;
  maxToolResultChars: number;
  requireAtLeastOne: boolean;
}): { tailStartIndex: number; tailTokens: number; entries: FormattedMainEntry[] } {
  const entries = formatMainRangeEntries(
    params.messages,
    params.fromIndex,
    params.toIndex,
    params.maxToolResultChars,
  );
  if (entries.length === 0) {
    return { tailStartIndex: params.toIndex, tailTokens: 0, entries: [] };
  }

  const cursorHint =
    typeof params.unextractedCursorIndex === "number" &&
    Number.isFinite(params.unextractedCursorIndex) &&
    params.unextractedCursorIndex >= 0
      ? Math.floor(params.unextractedCursorIndex)
      : undefined;

  const selected: FormattedMainEntry[] = [];
  let tokens = 0;

  for (let idx = entries.length - 1; idx >= 0; idx--) {
    const entry = entries[idx]!;
    if (entry.index < params.minTailStart) break;
    const isUnextracted = cursorHint !== undefined && entry.index >= cursorHint;
    const effectiveLimit = isUnextracted
      ? Math.max(params.tailBudget, params.priorityBudget)
      : params.tailBudget;

    if (tokens + entry.tokens <= effectiveLimit) {
      selected.push(entry);
      tokens += entry.tokens;
      continue;
    }

    if (selected.length === 0 && params.requireAtLeastOne) {
      const capped = capTextToTokenBudget(entry.rendered, Math.max(32, effectiveLimit));
      selected.push({
        index: entry.index,
        rendered: capped,
        tokens: estimateShadowTextTokens(capped) + 2,
      });
      tokens += selected[0]!.tokens;
    }
    break;
  }

  selected.reverse();
  const tailStartIndex = selected.length > 0 ? selected[0]!.index : params.toIndex;
  return { tailStartIndex, tailTokens: tokens, entries: selected };
}

/**
 * Exact binary-search slice of `text` starting at `startOffset` whose estimated tokens fit
 * strictly within `maxTokens` without splitting UTF-16 surrogate pairs (A2b).
 */
function sliceTextChunkWithinTokenBudget(
  text: string,
  startOffset: number,
  maxTokens: number,
): { chunk: string; nextOffset: number; isComplete: boolean } {
  const safeStart = Math.max(0, Math.min(startOffset, text.length));
  if (safeStart >= text.length) {
    return { chunk: "", nextOffset: text.length, isComplete: true };
  }
  const safeMax = Math.max(32, Math.floor(maxTokens));
  const rest = text.slice(safeStart);
  if (estimateShadowTextTokens(rest) <= safeMax) {
    return { chunk: rest, nextOffset: text.length, isComplete: true };
  }

  let lo = safeStart + 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateShadowTextTokens(text.slice(safeStart, mid)) <= safeMax) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let end = Math.max(safeStart + 1, lo);
  // Avoid splitting a UTF-16 surrogate pair across chunk boundaries.
  if (end < text.length && end > safeStart + 1) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end--;
    }
  }
  return {
    chunk: text.slice(safeStart, end),
    nextOffset: end,
    isComplete: end >= text.length,
  };
}

/**
 * Select the longest contiguous FORWARD prefix `[fromIndex .. batchEndIndex)` of raw
 * unextracted Main messages that fits inside `contentBudget` (A2 + A2b).
 * - Packs ONLY complete messages when multiple messages fit inside `contentBudget`.
 * - If the very first message alone exceeds `contentBudget` but fits within `singleMessageCeiling`,
 *   delivers that single message 100% complete and verbatim (zero suffix truncation!).
 * - If even a single ultra-long message exceeds `singleMessageCeiling`, chunks it losslessly
 *   via `nextCharOffset` so EVERY character (including end-of-message suffix sentinels) reaches
 *   the LLM across sequential batches before `batchEndIndex` advances past that message!
 */
function selectForwardBatchRange(params: {
  messages: readonly DshMessage[];
  fromIndex: number;
  toIndex: number;
  startCharOffset?: number;
  contentBudget: number;
  singleMessageCeiling?: number;
  maxToolResultChars: number;
}): {
  batchEndIndex: number;
  nextCharOffset: number;
  batchTokens: number;
  entries: FormattedMainEntry[];
  exceededTargetBudget: boolean;
  chunkedSingleMessage: boolean;
} {
  const safeFrom = Math.max(0, Math.min(params.fromIndex, params.messages.length));
  const safeTo = Math.max(safeFrom, Math.min(params.toIndex, params.messages.length));
  const startCharOffset = Math.max(0, Math.floor(params.startCharOffset ?? 0));
  if (safeFrom >= safeTo) {
    return {
      batchEndIndex: safeTo,
      nextCharOffset: 0,
      batchTokens: 0,
      entries: [],
      exceededTargetBudget: false,
      chunkedSingleMessage: false,
    };
  }

  const entries = formatMainRangeEntries(
    params.messages,
    safeFrom,
    safeTo,
    params.maxToolResultChars,
  );
  if (entries.length === 0) {
    // Only non-conversational system messages in this span.
    return {
      batchEndIndex: safeTo,
      nextCharOffset: 0,
      batchTokens: 0,
      entries: [],
      exceededTargetBudget: false,
      chunkedSingleMessage: false,
    };
  }

  const budget = Math.max(64, Math.floor(params.contentBudget));
  const singleCeiling = Math.max(budget, Math.floor(params.singleMessageCeiling ?? budget));

  // Resume an in-progress lossless character chunk of the first message.
  if (startCharOffset > 0) {
    const first = entries[0]!;
    const sliced = sliceTextChunkWithinTokenBudget(
      first.rendered,
      startCharOffset,
      Math.max(48, singleCeiling - 32),
    );
    const labeled =
      `[Main Message #${first.index + 1} — Chunk chars ${startCharOffset}..${sliced.nextOffset} of ${first.rendered.length}${
        sliced.isComplete ? " (final chunk)" : "; remaining chunks follow next"
      }]\n${sliced.chunk}`;
    const tok = estimateShadowTextTokens(labeled) + 2;
    const batchEndIndex = sliced.isComplete
      ? entries.length === 1
        ? safeTo
        : Math.min(safeTo, first.index + 1)
      : first.index;
    return {
      batchEndIndex,
      nextCharOffset: sliced.isComplete ? 0 : sliced.nextOffset,
      batchTokens: tok,
      entries: [{ index: first.index, rendered: labeled, tokens: tok }],
      exceededTargetBudget: tok > budget,
      chunkedSingleMessage: !sliced.isComplete,
    };
  }

  const selected: FormattedMainEntry[] = [];
  let tokens = 0;

  for (const entry of entries) {
    if (tokens + entry.tokens <= budget) {
      selected.push(entry);
      tokens += entry.tokens;
      continue;
    }
    if (selected.length === 0) {
      // Very first message exceeds `budget`: deliver it 100% complete if it fits inside `singleCeiling`!
      if (entry.tokens <= singleCeiling) {
        selected.push(entry);
        tokens += entry.tokens;
        const batchEndIndex =
          entries.length === 1 ? safeTo : Math.min(safeTo, entry.index + 1);
        return {
          batchEndIndex,
          nextCharOffset: 0,
          batchTokens: tokens,
          entries: selected,
          exceededTargetBudget: true,
          chunkedSingleMessage: false,
        };
      }
      // True monster single message exceeding even `singleCeiling`: lossless sequential char chunking!
      const sliced = sliceTextChunkWithinTokenBudget(
        entry.rendered,
        0,
        Math.max(48, singleCeiling - 32),
      );
      const labeled =
        `[Main Message #${entry.index + 1} — Chunk chars 0..${sliced.nextOffset} of ${entry.rendered.length}${
          sliced.isComplete ? " (final chunk)" : "; remaining chunks follow next"
        }]\n${sliced.chunk}`;
      const tok = estimateShadowTextTokens(labeled) + 2;
      const batchEndIndex = sliced.isComplete
        ? entries.length === 1
          ? safeTo
          : Math.min(safeTo, entry.index + 1)
        : entry.index;
      return {
        batchEndIndex,
        nextCharOffset: sliced.isComplete ? 0 : sliced.nextOffset,
        batchTokens: tok,
        entries: [{ index: entry.index, rendered: labeled, tokens: tok }],
        exceededTargetBudget: true,
        chunkedSingleMessage: !sliced.isComplete,
      };
    }
    break;
  }

  const lastEntry = selected[selected.length - 1]!;
  // If we consumed all conversational entries in `[safeFrom, safeTo)`, advance through `safeTo`
  // so trailing non-conversational system messages don't leave a dangling remainder.
  const batchEndIndex =
    selected.length === entries.length ? safeTo : Math.min(safeTo, lastEntry.index + 1);
  return {
    batchEndIndex,
    nextCharOffset: 0,
    batchTokens: tokens,
    entries: selected,
    exceededTargetBudget: false,
    chunkedSingleMessage: false,
  };
}

function formatForwardBatchNotice(
  fromIndex: number,
  batchEndIndex: number,
  totalMessages: number,
): string {
  if (batchEndIndex >= totalMessages) return "";
  return (
    `[Shadow Sequential Extraction Batch: delivering Main ${formatRangeLabel(fromIndex, batchEndIndex)} ` +
    `of #${totalMessages} to fit context budget; inspect ONLY ${formatRangeLabel(fromIndex, batchEndIndex)} ` +
    `in this batch — remaining Main ${formatRangeLabel(batchEndIndex, totalMessages)} will follow in subsequent batches.]`
  );
}

function buildTrimmedMainBlock(params: {
  messages: readonly DshMessage[];
  fromIndex: number;
  toIndex: number;
  contentBudget: number;
  unextractedCursorIndex?: number;
  maxToolResultChars: number;
  headerBuilder: (keptFrom: number, totalEnd: number, omittedCount: number) => string;
}): { keptFromIndex: number; text: string } {
  const safeFrom = Math.max(0, Math.min(params.fromIndex, params.messages.length));
  const safeTo = Math.max(safeFrom, Math.min(params.toIndex, params.messages.length));
  if (safeFrom >= safeTo) {
    return {
      keptFromIndex: safeTo,
      text: params.headerBuilder(safeTo, safeTo, 0),
    };
  }

  const headerReserve = 36;
  const bodyBudget = Math.max(32, params.contentBudget - headerReserve);
  const picked = selectRecentTailRange({
    messages: params.messages,
    fromIndex: safeFrom,
    toIndex: safeTo,
    minTailStart: safeFrom,
    tailBudget: bodyBudget,
    priorityBudget: bodyBudget,
    unextractedCursorIndex: params.unextractedCursorIndex,
    maxToolResultChars: params.maxToolResultChars,
    requireAtLeastOne: true,
  });

  const keptFromIndex = picked.entries.length > 0 ? picked.entries[0]!.index : safeTo;
  const omittedCount = Math.max(0, keptFromIndex - safeFrom);
  const header = params.headerBuilder(keptFromIndex, safeTo, omittedCount);
  const body =
    picked.entries.length > 0
      ? picked.entries.map((e) => e.rendered).join("\n\n")
      : "(Only non-conversational system messages in this range.)";
  const combined = `${header}\n\n${body}`;
  return {
    keptFromIndex,
    text: capTextToTokenBudget(combined, Math.max(64, params.contentBudget)),
  };
}

function makeSkippedResult(finishReason: string, processedThrough = 0): ShadowTurnResult {
  return {
    skipped: true,
    isolated: false,
    committed: false,
    completed: false,
    aborted: false,
    finishReason,
    finalText: "",
    rounds: 0,
    toolCallsExecuted: 0,
    appendedMessages: [],
    processedThroughMessageIndex: processedThrough,
  };
}

function makeAbortedResult(isolated = false, processedThrough = 0): ShadowTurnResult {
  return {
    skipped: false,
    isolated,
    committed: false,
    completed: false,
    aborted: true,
    finishReason: "aborted",
    finalText: "",
    rounds: 0,
    toolCallsExecuted: 0,
    error: "aborted",
    appendedMessages: [],
    processedThroughMessageIndex: processedThrough,
  };
}

/**
 * Persistent append-only Parallel Shadow Memory Agent for a single DSH session.
 *
 * Handles BOTH `[WATCH]` (Read Watcher) and `[EXTRACT]` (Write Extractor) on one
 * independent append-only trajectory with:
 * - Distinct `sessionId`: `litemem-shadow-${mainSessionId}`
 * - Static Shadow system prompt at index 0 (never mutated)
 * - Fixed 4-tool `tools[]` array (`SHADOW_FOUR_TOOL_SCHEMAS`)
 * - Shadow's own `replayState` preserved across Shadow turns (never leaking Main's `replayState`)
 * - Strict turn serialization lock (`[WATCH]` skips when busy; `[EXTRACT]` waits)
 * - Dynamic runtime context-window budgeting & two-tier self-compaction (Tier 1 lightweight
 *   re-seed, Tier 2 rolling LLM summary + deterministic fallback, plus reactive overflow retry)
 * - Strict append-only KV-cache prefix invariance below compaction watermark
 * - Strict atomic commit/rollback (only commits on clean `finishReason === "stop"`)
 * - Compaction generation isolation & isolated one-shot execution for stale frozen retries
 * - Automatic clean reset on Shadow provider/model/effort switch
 */
export class ParallelShadowSession {
  readonly mainSessionId: string;
  readonly shadowSessionId: string;
  private readonly maxToolResultChars: number;
  private readonly maxContextTokens: number | undefined;
  private readonly compactionTriggerRatio: number;
  private readonly compactionTargetRatio: number;
  private readonly modelLimitsTimeoutMs: number;
  private readonly resolveModelLimits?: ShadowModelLimitsResolver;
  private readonly log?: (message: string) => void;
  private readonly systemMessage: DshMessage;
  private readonly toolSchemas: readonly DshToolSchema[];
  private readonly toolSchemasTokenOverhead: number;

  private conversation: DshMessage[];
  private ingestedMessageIndex = 0;
  private ingestedMessageIds: Array<string | undefined> = [];
  /**
   * Earliest Main message index still represented verbatim in `this.conversation`
   * (0 when full history from #1 is verbatim; advances when Tier 2 summarizes/trims older prefix).
   * Used by `[EXTRACT]` (A2) so an earlier `[WATCH]` Tier 2 compaction can NEVER cause
   * unextracted Main messages to be silently skipped!
   */
  private verbatimCoveredFromIndex = 0;
  private generation = 0;
  private routeKey: string | null = null;
  private activeLock: ShadowLockHandle | null = null;
  private isolatedNonce = 0;

  private compactionCount = 0;
  private lastObservedPromptTokens: number | null = null;
  private lastObservedMessageCount = 0;
  private lastObservedOutputTokens = 0;
  private effectiveInputBudget: number | null = null;
  private resolvedBudgetModelKey: string | null = null;
  private resolvedModelInfo: DshResolvedModelInfo | null = null;
  private learnedReactiveBudget: number | null = null;
  private readonly unsupportedReasoningEfforts = new Set<string>();

  constructor(mainSessionId: string, options: ShadowSessionOptions = {}) {
    this.mainSessionId = mainSessionId;
    this.shadowSessionId = `litemem-shadow-${mainSessionId}`;
    this.maxToolResultChars = options.maxToolResultChars ?? DEFAULT_SHADOW_MAX_TOOL_RESULT_CHARS;
    this.maxContextTokens = firstPositiveInt(options.maxContextTokens);
    const ratios = clampCompactionRatios(
      options.compactionTriggerRatio,
      options.compactionTargetRatio,
    );
    this.compactionTriggerRatio = ratios.triggerRatio;
    this.compactionTargetRatio = ratios.targetRatio;
    this.modelLimitsTimeoutMs =
      firstPositiveInt(options.modelLimitsTimeoutMs) ?? MODEL_LIMITS_LOOKUP_TIMEOUT_MS;
    this.resolveModelLimits = options.resolveModelLimits;
    this.log = options.log;
    this.effectiveInputBudget = this.maxContextTokens ?? null;
    const systemPrompt =
      options.skillAssetsDir !== undefined
        ? buildShadowSystemPrompt(options.skillAssetsDir)
        : SHADOW_SYSTEM_PROMPT;
    this.systemMessage = createShadowSystemMessage(systemPrompt);
    this.toolSchemas =
      options.skillAssetsDir !== undefined
        ? buildShadowToolSchemas(options.skillAssetsDir)
        : SHADOW_FOUR_TOOL_SCHEMAS;
    this.toolSchemasTokenOverhead =
      options.skillAssetsDir !== undefined
        ? estimateShadowTextTokens(JSON.stringify(this.toolSchemas))
        : SHADOW_TOOL_SCHEMAS_ESTIMATED_TOKENS;
    this.conversation = [this.systemMessage];
  }

  getGeneration(): number {
    return this.generation;
  }

  getIngestedMessageIndex(): number {
    return this.ingestedMessageIndex;
  }

  getConversationSnapshot(): DshMessage[] {
    return [...this.conversation];
  }

  /** Returns true when a `[WATCH]` or `[EXTRACT]` turn currently holds Shadow's serialization lock. */
  isBusy(): boolean {
    return this.activeLock !== null;
  }

  /**
   * Capture a strictly read-only snapshot of Shadow's warm cached prefix for a
   * non-mutating transient 1-shot branch (e.g. synchronous Session Recall Gate).
   *
   * Returns `null` (caller should fall back to stateless 1-shot) whenever:
   * - Shadow's lock is currently busy (never waits on the lock),
   * - Shadow has no cached turns yet (`conversation.length <= 1`),
   * - compaction generation or route does not match Shadow's cached prefix, or
   * - `mainMessages` shrank or diverged from `ingestedMessageIds`.
   */
  getTransientBranchSnapshot(params: {
    route: ShadowRouteConfig;
    mainMessages: readonly DshMessage[];
    expectedGeneration?: number;
  }): ShadowTransientBranchSnapshot | null {
    if (this.activeLock !== null) return null;
    if (this.conversation.length <= 1) return null;
    if (params.expectedGeneration !== undefined && params.expectedGeneration !== this.generation) {
      return null;
    }

    const effectiveRoute = this.applyShadowReasoningGuard(params.route, this.resolvedModelInfo);
    if (
      this.routeKey !== null &&
      makeRouteKey(params.route) !== this.routeKey &&
      makeRouteKey(effectiveRoute) !== this.routeKey
    ) {
      return null;
    }

    if (params.mainMessages.length < this.ingestedMessageIndex) return null;
    if (this.hasPrefixDivergence(params.mainMessages)) return null;

    return {
      sessionId: this.shadowSessionId,
      route: effectiveRoute,
      tools: [...this.toolSchemas],
      prefixMessages: [...this.conversation],
      ingestedMessageIndex: this.ingestedMessageIndex,
      maxToolResultChars: this.maxToolResultChars,
    };
  }

  getState(): {
    sessionId: string;
    generation: number;
    ingestedMessageIndex: number;
    conversationLength: number;
    routeKey: string | null;
    activeLockKind: "watch" | "extract" | null;
    hasSystemPrompt: boolean;
    compactionCount: number;
    lastObservedPromptTokens: number | null;
    effectiveInputBudget: number | null;
  } {
    return {
      sessionId: this.shadowSessionId,
      generation: this.generation,
      ingestedMessageIndex: this.ingestedMessageIndex,
      conversationLength: this.conversation.length,
      routeKey: this.routeKey,
      activeLockKind: this.activeLock?.kind ?? null,
      hasSystemPrompt: this.conversation[0]?.role === "system",
      compactionCount: this.compactionCount,
      lastObservedPromptTokens: this.lastObservedPromptTokens,
      effectiveInputBudget: this.effectiveInputBudget,
    };
  }

  /** Reset Shadow conversation & cursor cleanly (e.g., on model switch or compaction). */
  reset(): void {
    this.conversation = [this.systemMessage];
    this.ingestedMessageIndex = 0;
    this.ingestedMessageIds = [];
    this.verbatimCoveredFromIndex = 0;
    this.lastObservedPromptTokens = null;
    this.lastObservedMessageCount = 0;
    this.lastObservedOutputTokens = 0;
  }

  /**
   * Called on `compaction/end`.
   * D4: Ignores failed `compaction/end` (`error` present). On success, increments generation
   * and resets Shadow conversation and `ingestedMessageIndex = 0`.
   */
  onCompactionEnd(error?: unknown): void {
    if (isCompactionError(error)) {
      return;
    }
    this.generation++;
    this.reset();
  }

  private createLock(kind: "watch" | "extract", signal?: AbortSignal): ShadowLockHandle {
    let releaseFn!: () => void;
    const done = new Promise<void>((resolve) => {
      releaseFn = () => {
        if (this.activeLock === handle) {
          this.activeLock = null;
        }
        resolve();
      };
    });
    const handle: ShadowLockHandle = { kind, signal, done, release: releaseFn };
    this.activeLock = handle;
    return handle;
  }

  /**
   * Detect stale snapshots that MUST NOT mutate or reset live Shadow:
   * - Cross-generation stale snapshot (`expectedGeneration !== this.generation`).
   * - Same-generation stale shorter snapshot (`totalMessages < this.ingestedMessageIndex`,
   *   e.g. an earlier `turn/end` blocked on WriterLease while a newer `[WATCH]` already
   *   advanced live Shadow further in the same generation).
   */
  private isStaleSnapshot(params: ShadowTurnParams): "generation" | "shorter" | null {
    if (params.expectedGeneration !== undefined && params.expectedGeneration !== this.generation) {
      return "generation";
    }
    if (countAllMainMessages(params) < this.ingestedMessageIndex) {
      return "shorter";
    }
    return null;
  }

  private hasPrefixDivergence(allMainMessages: readonly DshMessage[]): boolean {
    const checkLen = Math.min(this.ingestedMessageIndex, this.ingestedMessageIds.length);
    for (let i = 0; i < checkLen; i++) {
      const prevId = this.ingestedMessageIds[i];
      const curId = allMainMessages[i]?.id;
      if (prevId !== undefined && curId !== undefined && prevId !== curId) {
        return true;
      }
    }
    return false;
  }

  private ensureRouteAndPrefixAlignment(
    route: ShadowRouteConfig,
    allMainMessages: readonly DshMessage[],
  ): string {
    const nextKey = makeRouteKey(route);
    if (this.routeKey !== null && this.routeKey !== nextKey) {
      // Model/provider/effort changed mid-session: reset so stale incompatible replayState
      // and previous model's cached limits are never reused.
      this.reset();
      this.resolvedBudgetModelKey = null;
      this.resolvedModelInfo = null;
      this.learnedReactiveBudget = null;
      this.effectiveInputBudget = this.maxContextTokens ?? null;
    } else if (this.hasPrefixDivergence(allMainMessages)) {
      // Genuine in-place mutation of previously ingested Main message IDs -> reset safely.
      this.reset();
    }
    this.routeKey = nextKey;
    return nextKey;
  }

  private collectModelLimitResolvers(
    llm: DshLlmLike,
    overrideResolver?: ShadowModelLimitsResolver,
  ): ShadowModelLimitsResolver[] {
    const resolvers: ShadowModelLimitsResolver[] = [];
    if (overrideResolver) resolvers.push(overrideResolver);
    if (this.resolveModelLimits) resolvers.push(this.resolveModelLimits);
    if (typeof llm.resolveModelInfo === "function") {
      resolvers.push((p, m, s) => llm.resolveModelInfo!(p, m, s));
    }
    if (typeof llm.getModelLimits === "function") {
      resolvers.push((p, m, s) => llm.getModelLimits!(p, m, s));
    }
    return resolvers;
  }

  private stripShadowReasoningEffort(route: ShadowRouteConfig): ShadowRouteConfig {
    if (route.reasoningEffort === undefined) return route;
    const { reasoningEffort: _omitted, ...withoutEffort } = route;
    return withoutEffort;
  }

  private applyShadowReasoningGuard(
    route: ShadowRouteConfig,
    modelInfo: DshResolvedModelInfo | null,
  ): ShadowRouteConfig {
    if (route.reasoningEffort === undefined) return route;
    const effortKey = makeEffortKey(route.provider, route.model, route.reasoningEffort);
    if (this.unsupportedReasoningEfforts.has(effortKey)) {
      return this.stripShadowReasoningEffort(route);
    }
    const supported = resolveSupportedReasoningEffort(route.reasoningEffort, modelInfo);
    if (supported === undefined) {
      this.log?.(
        `omitting unsupported shadow reasoningEffort="${route.reasoningEffort}" for ${route.provider}/${route.model} based on resolved model capabilities`,
      );
      return this.stripShadowReasoningEffort(route);
    }
    return route;
  }

  private queryModelMetadataSyncOrAsync(
    route: ShadowRouteConfig,
    llm: DshLlmLike,
    signal?: AbortSignal,
    overrideResolver?: ShadowModelLimitsResolver,
  ):
    | { ok: boolean; budget: number | null; modelInfo: DshResolvedModelInfo | null }
    | Promise<{ ok: boolean; budget: number | null; modelInfo: DshResolvedModelInfo | null }> {
    const resolvers = this.collectModelLimitResolvers(llm, overrideResolver);
    if (resolvers.length === 0) {
      return { ok: true, budget: null, modelInfo: null };
    }

    // Fast synchronous pass while resolvers return plain values / undefined (zero extra microtasks!).
    let anySucceeded = false;
    let firstModelInfo: DshResolvedModelInfo | null = null;
    for (let idx = 0; idx < resolvers.length; idx++) {
      if (signal?.aborted) {
        return { ok: false, budget: null, modelInfo: null };
      }
      const resolver = resolvers[idx]!;
      const lookupController = new AbortController();
      let timedOut = false;
      const onExternalAbort = (): void => {
        lookupController.abort(signal?.reason ?? new Error("Model limits lookup aborted"));
      };
      if (signal) {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        lookupController.abort(new Error("Model limits lookup timed out"));
      }, this.modelLimitsTimeoutMs);
      timer.unref?.();

      let rawResult: ReturnType<ShadowModelLimitsResolver>;
      try {
        rawResult = resolver(route.provider, route.model, lookupController.signal);
      } catch (err) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onExternalAbort);
        if (signal?.aborted) {
          return { ok: false, budget: null, modelInfo: null };
        }
        this.log?.(
          `shadow model limits lookup failed for ${route.provider}/${route.model}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        continue;
      }

      if (isPromiseLike<DshResolvedModelInfo | undefined>(rawResult)) {
        // Transition cleanly into async path for this and any remaining resolvers (A4).
        return this.continueModelMetadataAsync(
          route,
          resolvers,
          idx,
          Promise.resolve(rawResult),
          lookupController,
          timer,
          onExternalAbort,
          () => timedOut,
          anySucceeded,
          firstModelInfo,
          signal,
        );
      }

      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
      anySucceeded = true;
      if (rawResult && typeof rawResult === "object" && firstModelInfo === null) {
        firstModelInfo = rawResult;
      }
      const derived = deriveEffectiveInputBudget(rawResult);
      if (derived !== null) {
        return {
          ok: true,
          budget: derived,
          modelInfo: rawResult && typeof rawResult === "object" ? rawResult : firstModelInfo,
        };
      }
    }

    return { ok: anySucceeded, budget: null, modelInfo: firstModelInfo };
  }

  private async continueModelMetadataAsync(
    route: ShadowRouteConfig,
    resolvers: readonly ShadowModelLimitsResolver[],
    startIdx: number,
    firstPromise: Promise<DshResolvedModelInfo | undefined>,
    firstController: AbortController,
    firstTimer: ReturnType<typeof setTimeout>,
    firstOnExternalAbort: () => void,
    firstTimedOut: () => boolean,
    initialAnySucceeded: boolean,
    initialModelInfo: DshResolvedModelInfo | null,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; budget: number | null; modelInfo: DshResolvedModelInfo | null }> {
    let anySucceeded = initialAnySucceeded;
    let bestModelInfo = initialModelInfo;

    const finishOne = async (
      rawPromise: Promise<DshResolvedModelInfo | undefined>,
      lookupController: AbortController,
      timer: ReturnType<typeof setTimeout>,
      onExternalAbort: () => void,
      wasTimedOut: () => boolean,
    ): Promise<{ budget: number | null; info: DshResolvedModelInfo | null } | "aborted"> => {
      try {
        // A4: Race non-cooperative resolvers against BOTH external abort and bounded timeout
        // so a hanging resolveModelInfo/getModelLimits NEVER holds the Shadow lock indefinitely.
        const raced = await raceWithAbort(rawPromise, lookupController.signal);
        if (!raced.settled) {
          if (signal?.aborted) {
            return "aborted";
          }
          if (wasTimedOut()) {
            this.log?.(
              `shadow model limits lookup timed out after ${this.modelLimitsTimeoutMs}ms for ${route.provider}/${route.model}`,
            );
          }
          return { budget: null, info: null };
        }
        anySucceeded = true;
        const info = raced.value && typeof raced.value === "object" ? raced.value : null;
        if (info !== null && bestModelInfo === null) {
          bestModelInfo = info;
        }
        return { budget: deriveEffectiveInputBudget(raced.value), info };
      } catch (err) {
        if (signal?.aborted) {
          return "aborted";
        }
        this.log?.(
          `shadow model limits lookup failed for ${route.provider}/${route.model}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return { budget: null, info: null };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onExternalAbort);
      }
    };

    const firstOutcome = await finishOne(
      firstPromise,
      firstController,
      firstTimer,
      firstOnExternalAbort,
      firstTimedOut,
    );
    if (firstOutcome === "aborted") {
      return { ok: false, budget: null, modelInfo: null };
    }
    if (firstOutcome.budget !== null) {
      return { ok: true, budget: firstOutcome.budget, modelInfo: firstOutcome.info ?? bestModelInfo };
    }

    for (let idx = startIdx + 1; idx < resolvers.length; idx++) {
      if (signal?.aborted) {
        return { ok: false, budget: null, modelInfo: null };
      }
      const resolver = resolvers[idx]!;
      const lookupController = new AbortController();
      let timedOut = false;
      const onExternalAbort = (): void => {
        lookupController.abort(signal?.reason ?? new Error("Model limits lookup aborted"));
      };
      if (signal) {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        lookupController.abort(new Error("Model limits lookup timed out"));
      }, this.modelLimitsTimeoutMs);
      timer.unref?.();

      const rawPromise = Promise.resolve().then(() =>
        resolver(route.provider, route.model, lookupController.signal),
      );
      const nextOutcome = await finishOne(
        rawPromise,
        lookupController,
        timer,
        onExternalAbort,
        () => timedOut,
      );
      if (nextOutcome === "aborted") {
        return { ok: false, budget: null, modelInfo: null };
      }
      if (nextOutcome.budget !== null) {
        return { ok: true, budget: nextOutcome.budget, modelInfo: nextOutcome.info ?? bestModelInfo };
      }
    }

    return { ok: anySucceeded, budget: null, modelInfo: bestModelInfo };
  }

  /**
   * Resolve Shadow's effective input budget and host model metadata dynamically for `route`:
   * 1) Explicit config override (`shadowMaxContextTokens`)
   * 2) Runtime host model metadata (`maxInputTokens ?? max(1, contextWindow - maxOutputTokens)` + reasoning capability)
   * 3) Dynamically learned reactive overflow bound (if upstream overflow occurred with no metadata)
   *
   * Returns synchronously when cached, overridden, or when host resolvers are absent/sync
   * (zero unnecessary microtask delay before `llm.stream`).
   */
  private resolveModelMetadataSyncOrAsync(
    route: ShadowRouteConfig,
    llm: DshLlmLike,
    signal?: AbortSignal,
    overrideResolver?: ShadowModelLimitsResolver,
    mutateLiveCache: boolean = true,
  ):
    | { effectiveInputBudget: number | null; modelInfo: DshResolvedModelInfo | null }
    | Promise<{ effectiveInputBudget: number | null; modelInfo: DshResolvedModelInfo | null }> {
    if (this.maxContextTokens !== undefined) {
      if (mutateLiveCache) {
        this.effectiveInputBudget = this.maxContextTokens;
      }
      return { effectiveInputBudget: this.maxContextTokens, modelInfo: null };
    }

    const modelKey = makeModelKey(route);
    if (mutateLiveCache && this.resolvedBudgetModelKey === modelKey) {
      const budget =
        this.effectiveInputBudget !== null && this.learnedReactiveBudget !== null
          ? Math.min(this.effectiveInputBudget, this.learnedReactiveBudget)
          : (this.effectiveInputBudget ?? this.learnedReactiveBudget);
      return { effectiveInputBudget: budget, modelInfo: this.resolvedModelInfo };
    }

    const applyQueried = (queried: {
      ok: boolean;
      budget: number | null;
      modelInfo: DshResolvedModelInfo | null;
    }): { effectiveInputBudget: number | null; modelInfo: DshResolvedModelInfo | null } => {
      let resolved = queried.budget;
      if (mutateLiveCache) {
        if (this.learnedReactiveBudget !== null) {
          resolved =
            resolved !== null
              ? Math.min(resolved, this.learnedReactiveBudget)
              : this.learnedReactiveBudget;
        }
        if (queried.ok) {
          this.resolvedBudgetModelKey = modelKey;
          this.resolvedModelInfo = queried.modelInfo;
        }
        this.effectiveInputBudget = resolved;
      }
      return { effectiveInputBudget: resolved, modelInfo: queried.modelInfo };
    };

    const queried = this.queryModelMetadataSyncOrAsync(route, llm, signal, overrideResolver);
    if (
      isPromiseLike<{
        ok: boolean;
        budget: number | null;
        modelInfo: DshResolvedModelInfo | null;
      }>(queried)
    ) {
      return Promise.resolve(queried).then(applyQueried);
    }
    return applyQueried(queried);
  }

  /**
   * Compute both the projected base token count and observed tokenizer scale factor (A3b).
   * Always takes `Math.max(fullEstimate, usageAnchoredBase)` where `usageAnchoredBase` adds
   * EVERY message appended AFTER `this.lastObservedMessageCount` (e.g. Round-1 assistant +
   * tool results + Round-2 final assistant when Round 2 omitted `usage`), so missing final-round
   * usage can NEVER underestimate committed conversation size!
   */
  private computeObservedBaseTokens(
    baseMessages: readonly DshMessage[],
    useObservedBaseline: boolean = true,
  ): { projectedBase: number; observedScale: number } {
    const fullBaseEstimate =
      estimateShadowMessagesTokens(baseMessages) + this.toolSchemasTokenOverhead;
    if (
      !useObservedBaseline ||
      this.lastObservedPromptTokens === null ||
      this.lastObservedMessageCount <= 0 ||
      this.lastObservedMessageCount > baseMessages.length
    ) {
      return { projectedBase: fullBaseEstimate, observedScale: 1 };
    }

    const observedPrefixEstimate =
      estimateShadowMessagesTokens(baseMessages.slice(0, this.lastObservedMessageCount)) +
      this.toolSchemasTokenOverhead;
    const observedScale =
      observedPrefixEstimate > 0
        ? Math.max(1, this.lastObservedPromptTokens / observedPrefixEstimate)
        : 1;

    let unobservedTailTokens = 0;
    if (this.lastObservedMessageCount < baseMessages.length) {
      // The message at index `lastObservedMessageCount` is the assistant message produced by
      // the round whose prompt was `lastObservedPromptTokens`.
      const firstUnobserved = baseMessages[this.lastObservedMessageCount]!;
      unobservedTailTokens += Math.max(
        this.lastObservedOutputTokens,
        estimateShadowMessageTokens(firstUnobserved),
      );
      if (this.lastObservedMessageCount + 1 < baseMessages.length) {
        unobservedTailTokens += estimateShadowMessagesTokens(
          baseMessages.slice(this.lastObservedMessageCount + 1),
        );
      }
    }

    const usageAnchoredBase =
      this.lastObservedPromptTokens + Math.ceil(unobservedTailTokens * observedScale);
    return {
      projectedBase: Math.max(fullBaseEstimate, usageAnchoredBase),
      observedScale,
    };
  }

  private computeProjectedPromptTokens(
    baseMessages: readonly DshMessage[],
    deltaUserMsg: DshMessage,
    useObservedBaseline: boolean = true,
  ): number {
    const deltaTokens = estimateShadowMessageTokens(deltaUserMsg);
    const fullTotal =
      estimateShadowMessagesTokens(baseMessages) +
      deltaTokens +
      this.toolSchemasTokenOverhead;
    const { projectedBase, observedScale } = this.computeObservedBaseTokens(
      baseMessages,
      useObservedBaseline,
    );
    const anchoredTotal = projectedBase + Math.ceil(deltaTokens * observedScale);
    return Math.max(fullTotal, anchoredTotal);
  }

  private getPriorRollingSummaryFromBase(
    base: readonly DshMessage[],
    maxEndIndex: number,
  ): {
    text: string;
    coveredTo: number;
  } | null {
    const candidate = base[1];
    if (!candidate || candidate.source?.["shadowCompaction"] !== "tier2_summary") {
      return null;
    }
    const rawCovered = candidate.source["coveredTo"];
    if (typeof rawCovered !== "number" || !Number.isFinite(rawCovered) || rawCovered <= 0) {
      return null;
    }
    const covered = Math.floor(rawCovered);
    if (covered > maxEndIndex) {
      // Prior summary covers messages past `maxEndIndex` (e.g. from a `[WATCH]` pass that
      // summarized unextracted messages); do NOT reuse it as summary of `[0..maxEndIndex)`.
      return null;
    }
    const text = messageText(candidate).trim();
    if (!text) return null;
    return {
      text,
      coveredTo: covered,
    };
  }

  private isGenerationAndRouteValid(
    startGeneration: number,
    startRouteKey: string,
    expectedGeneration?: number,
  ): boolean {
    return (
      this.generation === startGeneration &&
      (expectedGeneration === undefined || this.generation === expectedGeneration) &&
      this.routeKey === startRouteKey
    );
  }

  private async summarizeOlderShadowPrefix(params: {
    llm: DshLlmLike;
    route: ShadowRouteConfig;
    allMainMessages: readonly DshMessage[];
    olderEndIndex: number;
    priorSummary: { text: string; coveredTo: number } | null;
    effectiveInputBudget: number;
    summaryMaxTokens: number;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<{ ok: true; text: string } | { ok: false; aborted: boolean; error: string }> {
    if (params.signal?.aborted) {
      return { ok: false, aborted: true, error: "aborted" };
    }

    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = (): void => {
      controller.abort(params.signal?.reason ?? new Error("Shadow compaction summary aborted"));
    };
    if (params.signal) {
      params.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const summaryTimeoutMs = Math.max(500, Math.min(params.timeoutMs, 30_000));
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Shadow compaction summary timed out after ${summaryTimeoutMs}ms`));
    }, summaryTimeoutMs);
    timer.unref?.();

    try {
      // Strictly cap summarizer input so the summary call itself never overflows Shadow's window.
      const sysPromptTokens = estimateShadowTextTokens(SHADOW_COMPACTION_SYSTEM_PROMPT) + 16;
      const maxSummaryInputTokens = Math.max(
        256,
        Math.floor(params.effectiveInputBudget * 0.75) - sysPromptTokens,
      );

      const sections: string[] = [];
      let remainingInputBudget = maxSummaryInputTokens;
      let startIndex = 0;

      if (params.priorSummary && params.priorSummary.coveredTo <= params.olderEndIndex) {
        const cappedPrior = capTextToTokenBudget(
          params.priorSummary.text,
          Math.max(128, Math.floor(maxSummaryInputTokens * 0.35)),
        );
        sections.push(
          `[Previous Rolling Summary covering Main #1..#${params.priorSummary.coveredTo}]\n${cappedPrior}`,
        );
        remainingInputBudget = Math.max(
          128,
          remainingInputBudget - estimateShadowTextTokens(sections[0]!),
        );
        startIndex = params.priorSummary.coveredTo;
      }

      if (startIndex < params.olderEndIndex) {
        const rangeBlock = buildTrimmedMainBlock({
          messages: params.allMainMessages,
          fromIndex: startIndex,
          toIndex: params.olderEndIndex,
          contentBudget: remainingInputBudget,
          maxToolResultChars: Math.min(this.maxToolResultChars, 4_096),
          headerBuilder: (keptFrom, totalEnd, omitted) =>
            omitted > 0
              ? `[Aged-Out Main Messages (${formatRangeLabel(keptFrom, totalEnd)}; ${omitted} earliest messages trimmed to fit summarizer budget)]`
              : `[Aged-Out Main Messages (${formatRangeLabel(keptFrom, totalEnd)})]`,
        });
        sections.push(rangeBlock.text);
      }

      sections.push(
        `Produce an updated rolling summary covering Main messages #1..#${params.olderEndIndex} in under ${params.summaryMaxTokens} tokens.`,
      );

      const summaryMessages: DshMessage[] = [
        Object.freeze({
          id: "litemem-shadow-compaction-system-v1",
          role: "system" as const,
          content: Object.freeze([
            Object.freeze({ type: "text" as const, text: SHADOW_COMPACTION_SYSTEM_PROMPT }),
          ]),
          source: Object.freeze({
            kind: "system-prompt",
            plugin: "@litemem/dsh-adapter",
            role: "parallel_shadow_compaction",
          }),
        }),
        createAdapterUserMessage(sections.join("\n\n"), "instructions", {
          shadowRole: "compaction",
          coveredFrom: 0,
          coveredTo: params.olderEndIndex,
        }),
      ];

      // Tool-free single-turn summarization call (intentionally omits `tools`).
      const runSummaryOnce = (route: ShadowRouteConfig) => {
        const summaryRequest: DshGenerateOptions = {
          provider: route.provider,
          model: route.model,
          ...(route.reasoningEffort !== undefined
            ? { reasoningEffort: route.reasoningEffort }
            : {}),
          messages: summaryMessages,
          maxTokens: params.summaryMaxTokens,
          sessionId: this.shadowSessionId,
          purpose: SHADOW_COMPACTION_PURPOSE,
          signal: controller.signal,
        };
        return runInsideForkLlmContext(() =>
          consumeStreamTurn(params.llm, summaryRequest, controller.signal),
        );
      };

      let effectiveRoute = params.route;
      let turn: Awaited<ReturnType<typeof consumeStreamTurn>>;
      try {
        turn = await runSummaryOnce(effectiveRoute);
      } catch (err) {
        const errCode =
          err && typeof err === "object" && typeof (err as Record<string, unknown>)["code"] === "string"
            ? ((err as Record<string, unknown>)["code"] as string)
            : undefined;
        const errMsg = err instanceof Error ? err.message : String(err);
        if (
          !params.signal?.aborted &&
          !controller.signal.aborted &&
          effectiveRoute.reasoningEffort !== undefined &&
          isUnsupportedReasoningEffortError(errCode, errMsg)
        ) {
          this.unsupportedReasoningEfforts.add(
            makeEffortKey(effectiveRoute.provider, effectiveRoute.model, effectiveRoute.reasoningEffort),
          );
          effectiveRoute = this.stripShadowReasoningEffort(effectiveRoute);
          turn = await runSummaryOnce(effectiveRoute);
        } else {
          throw err;
        }
      }

      if (
        !params.signal?.aborted &&
        !controller.signal.aborted &&
        (!turn.sawFinish || turn.finishKind !== "stop") &&
        effectiveRoute.reasoningEffort !== undefined &&
        isUnsupportedReasoningEffortError(turn.finishCode, turn.finishError)
      ) {
        this.unsupportedReasoningEfforts.add(
          makeEffortKey(effectiveRoute.provider, effectiveRoute.model, effectiveRoute.reasoningEffort),
        );
        effectiveRoute = this.stripShadowReasoningEffort(effectiveRoute);
        turn = await runSummaryOnce(effectiveRoute);
      }

      if (params.signal?.aborted) {
        return { ok: false, aborted: true, error: "aborted" };
      }

      if (!turn.sawFinish || turn.finishKind !== "stop") {
        return {
          ok: false,
          aborted: turn.finishKind === "aborted" && Boolean(params.signal?.aborted),
          error:
            turn.finishError ??
            `Shadow compaction summary did not finish cleanly (${turn.finishKind})`,
        };
      }

      const trimmed = turn.text.trim();
      if (!trimmed) {
        return {
          ok: false,
          aborted: false,
          error: "Shadow compaction summary returned empty text",
        };
      }

      return {
        ok: true,
        text: capTextToTokenBudget(trimmed, params.summaryMaxTokens),
      };
    } catch (err) {
      if (params.signal?.aborted || (!timedOut && controller.signal.aborted)) {
        return { ok: false, aborted: true, error: "aborted" };
      }
      return {
        ok: false,
        aborted: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /**
   * Pure staged two-tier Shadow self-compaction (A1 + A2):
   * - NEVER mutates `this.conversation`, `this.ingestedMessageIndex`, `this.ingestedMessageIds`,
   *   `this.verbatimCoveredFromIndex`, or `this.compactionCount`; callers commit staged output
   *   ONLY after `runSidecarLlmLoop` finishes cleanly AND `canCommit` passes (A1)!
   * - For `[EXTRACT]` turns (A2): NEVER summarizes or drops raw unextracted Main messages
   *   `[unextractedStart .. end)`. Compacts ONLY already-extracted `[0 .. unextractedStart)`
   *   and sequentially forward-batches `[unextractedStart .. batchEnd]` so every single
   *   unextracted message is observed by the LLM before `cursorMessageIndex` advances!
   * - For `[WATCH]` turns: Tier 1 re-seed -> Tier 2 rolling LLM summary + verbatim recent tail
   *   -> deterministic tail-window fallback on summary failure.
   */
  private async stageShadowCompaction(args: {
    kind: "watch" | "extract";
    params: ShadowTurnParams;
    effectiveRoute: ShadowRouteConfig;
    allMainMessages: readonly DshMessage[];
    currentBase: readonly DshMessage[];
    currentBaseIsLive: boolean;
    currentVerbatimCoveredFrom: number;
    fromIndex: number;
    deltaUserMsg: DshMessage;
    effectiveInputBudget: number;
    triggerBudget: number;
    targetBudget: number;
    projectedPromptTokens: number;
    startGeneration: number;
    startRouteKey: string;
    forceTier2: boolean;
    missingEarlierUnextracted: boolean;
  }): Promise<CompactionOutcome> {
    const {
      kind,
      params,
      effectiveRoute,
      allMainMessages,
      currentBase,
      currentBaseIsLive,
      currentVerbatimCoveredFrom,
      fromIndex,
      deltaUserMsg,
      effectiveInputBudget,
      triggerBudget,
      targetBudget,
      projectedPromptTokens,
      startGeneration,
      startRouteKey,
      forceTier2,
      missingEarlierUnextracted,
    } = args;

    const sysMsg = this.systemMessage;
    const fixedOverhead =
      estimateShadowMessageTokens(sysMsg) + this.toolSchemasTokenOverhead;
    const availableHistoryBudget =
      targetBudget > fixedOverhead + 128
        ? targetBudget - fixedOverhead
        : Math.max(128, Math.floor(targetBudget * 0.6));

    // --- Tier 1: Lightweight Re-Seed (zero extra LLM calls) ---
    const alreadyCleanTier1 =
      currentBase.length === 2 &&
      currentBase[1]?.source?.["shadowCompaction"] === "tier1_reseed" &&
      currentBase[1]?.source?.["coveredTo"] === fromIndex;

    if (
      !forceTier2 &&
      !missingEarlierUnextracted &&
      !alreadyCleanTier1 &&
      fromIndex > 0 &&
      currentBase.length > 1
    ) {
      const reseedHeader = `[Shadow Context Re-Seed: Main ${formatRangeLabel(0, fromIndex)} (prior sidecar tool outputs pruned)]`;
      const reseedText = formatMainSliceText(
        allMainMessages,
        0,
        fromIndex,
        reseedHeader,
        this.maxToolResultChars,
      );
      const reseedMsg = createAdapterUserMessage(reseedText, "instructions", {
        shadowCompaction: "tier1_reseed",
        coveredFrom: 0,
        coveredTo: fromIndex,
      });
      const tier1Base: DshMessage[] = [sysMsg, reseedMsg];
      const tier1Projected =
        estimateShadowMessagesTokens(tier1Base) +
        estimateShadowMessageTokens(deltaUserMsg) +
        this.toolSchemasTokenOverhead;
      const estimatedCurrentBase =
        estimateShadowMessagesTokens(currentBase) + this.toolSchemasTokenOverhead;
      const estimatedCurrentTotal = estimatedCurrentBase + estimateShadowMessageTokens(deltaUserMsg);
      const { observedScale } = this.computeObservedBaseTokens(currentBase, currentBaseIsLive);
      const scaledTier1Projected = Math.ceil(tier1Projected * observedScale);

      if (
        scaledTier1Projected <= targetBudget &&
        scaledTier1Projected < projectedPromptTokens &&
        tier1Projected < estimatedCurrentTotal
      ) {
        if (params.signal?.aborted) return { status: "aborted" };
        if (
          !this.isGenerationAndRouteValid(
            startGeneration,
            startRouteKey,
            params.expectedGeneration,
          )
        ) {
          return { status: "stale_generation" };
        }
        return {
          status: "compacted",
          tier: "tier1_reseed",
          workingBase: [...tier1Base],
          baseIngestedIndex: fromIndex,
          processedThroughIndex: allMainMessages.length,
          processedThroughCharOffset: 0,
          verbatimCoveredFromIndex: 0,
          deltaUserMsg,
        };
      }
    }

    // --- A2 + A2b: `[EXTRACT]` Strict Unextracted Preservation + CJK-Aware Lossless Forward Batching ---
    if (kind === "extract") {
      const unextractedStart = Math.max(
        0,
        Math.min(params.unextractedCursorIndex ?? fromIndex, allMainMessages.length),
      );
      const startCharOffset = Math.max(0, Math.floor(params.unextractedCharOffset ?? 0));
      const instructionTokens = estimateShadowTextTokens(params.instruction) + 64;
      const safeTurnContentCeiling = Math.max(
        96,
        Math.floor(effectiveInputBudget * 0.85) - fixedOverhead - instructionTokens,
      );

      // Case E2: Append-only forward batching without rewriting `currentBase` when `currentBase`
      // still has room for >= 1 full unextracted raw message (preserves KV-cache prefix across batches!).
      if (
        !forceTier2 &&
        !missingEarlierUnextracted &&
        startCharOffset === 0 &&
        fromIndex < allMainMessages.length
      ) {
        const { projectedBase: currentBaseTokens } = this.computeObservedBaseTokens(
          currentBase,
          currentBaseIsLive,
        );
        const batchCeiling = currentBase.length === 1 ? targetBudget : triggerBudget;
        const remainingForBatch = batchCeiling - currentBaseTokens - instructionTokens - 32;
        const appendSingleCeiling =
          currentBase.length === 1
            ? Math.max(remainingForBatch, safeTurnContentCeiling)
            : remainingForBatch;
        if (remainingForBatch >= 96 || (currentBase.length === 1 && appendSingleCeiling >= 96)) {
          const picked = selectForwardBatchRange({
            messages: allMainMessages,
            fromIndex,
            toIndex: allMainMessages.length,
            startCharOffset: 0,
            contentBudget: Math.max(96, remainingForBatch),
            singleMessageCeiling: appendSingleCeiling,
            maxToolResultChars: this.maxToolResultChars,
          });
          // Only take the append-only batch path if we didn't have to chunk a message
          // while an older prefix could be compacted to give more room, AND the total
          // prompt stays strictly within safe turn budget.
          const fitsAppendBudget =
            currentBaseTokens + picked.batchTokens + instructionTokens + 32 <=
            Math.floor(effectiveInputBudget * 0.85);
          if (
            fitsAppendBudget &&
            (picked.batchEndIndex > fromIndex || picked.nextCharOffset > 0) &&
            (!picked.chunkedSingleMessage || currentBase.length === 1) &&
            (!picked.exceededTargetBudget || currentBase.length === 1)
          ) {
            if (params.signal?.aborted) return { status: "aborted" };
            if (
              !this.isGenerationAndRouteValid(
                startGeneration,
                startRouteKey,
                params.expectedGeneration,
              )
            ) {
              return { status: "stale_generation" };
            }
            const body =
              picked.entries.length > 0
                ? picked.entries.map((e) => e.rendered).join("\n\n")
                : "(Only non-conversational system messages in this range.)";
            const deltaHeader =
              picked.nextCharOffset > 0
                ? `[Main Conversation Delta: message #${fromIndex + 1} (chunked)]`
                : `[Main Conversation Delta: ${formatRangeLabel(fromIndex, picked.batchEndIndex)}]`;
            const batchNotice =
              picked.nextCharOffset > 0
                ? `[Shadow Sequential Extraction Batch: delivering chunk of Main message #${fromIndex + 1} of #${allMainMessages.length}; remaining chunks and messages will follow in subsequent batches.]`
                : formatForwardBatchNotice(fromIndex, picked.batchEndIndex, allMainMessages.length);
            const parts = [deltaHeader, body, ...(batchNotice ? [batchNotice] : []), params.instruction];
            const batchDeltaMsg = createAdapterUserMessage(parts.join("\n\n"), "instructions", {
              shadowRole: "extract",
              deltaFrom: fromIndex,
              deltaTo: picked.batchEndIndex,
              batchedForBudget:
                picked.batchEndIndex < allMainMessages.length || picked.nextCharOffset > 0,
            });
            return {
              status: "compacted",
              tier: "extract_batch",
              workingBase: [...currentBase],
              baseIngestedIndex: fromIndex,
              processedThroughIndex: picked.batchEndIndex,
              processedThroughCharOffset: picked.nextCharOffset,
              verbatimCoveredFromIndex: currentVerbatimCoveredFrom,
              deltaUserMsg: batchDeltaMsg,
            };
          }
        }
      }

      // Case E3: Tier 2 compaction STRICTLY restricted to already-extracted `[0 .. unextractedStart)`
      // + lossless forward batching/chunking of raw unextracted `[unextractedStart .. batchEnd]`.
      const safeOlderEnd = unextractedStart;
      const contentBudget = Math.max(96, availableHistoryBudget - instructionTokens);
      let workingBase: DshMessage[] = [sysMsg];
      let tier: "tier2_summary" | "tier2_fallback" | "extract_batch" = "extract_batch";
      let unextractedBudget = contentBudget;
      let olderMsgTokens = 0;

      if (safeOlderEnd > 0) {
        const olderBudget = Math.max(64, Math.min(Math.floor(contentBudget * 0.35), 1_024));
        const priorSummary = this.getPriorRollingSummaryFromBase(currentBase, safeOlderEnd);
        const summaryRes = await this.summarizeOlderShadowPrefix({
          llm: params.llm,
          route: effectiveRoute,
          allMainMessages,
          olderEndIndex: safeOlderEnd,
          priorSummary,
          effectiveInputBudget,
          summaryMaxTokens: Math.max(64, olderBudget - 16),
          timeoutMs: params.timeoutMs,
          signal: params.signal,
        });

        if (params.signal?.aborted || (!summaryRes.ok && summaryRes.aborted)) {
          return { status: "aborted" };
        }
        if (
          !this.isGenerationAndRouteValid(startGeneration, startRouteKey, params.expectedGeneration)
        ) {
          return { status: "stale_generation" };
        }

        if (summaryRes.ok) {
          const rollingSummaryMsg = createAdapterUserMessage(
            `[Shadow Rolling Summary: Main ${formatRangeLabel(0, safeOlderEnd)}]\n\n${summaryRes.text}`,
            "instructions",
            {
              shadowCompaction: "tier2_summary",
              coveredFrom: 0,
              coveredTo: safeOlderEnd,
            },
          );
          olderMsgTokens = estimateShadowMessageTokens(rollingSummaryMsg);
          workingBase.push(rollingSummaryMsg);
          tier = "tier2_summary";
          unextractedBudget = Math.max(96, contentBudget - olderMsgTokens);
        } else {
          this.log?.(
            `shadow [EXTRACT] Tier 2 summary of already-extracted prefix failed (${summaryRes.error}); falling back deterministically for already-extracted #1..#${safeOlderEnd}`,
          );
          const trimmedOlder = buildTrimmedMainBlock({
            messages: allMainMessages,
            fromIndex: 0,
            toIndex: safeOlderEnd,
            contentBudget: olderBudget,
            maxToolResultChars: this.maxToolResultChars,
            headerBuilder: (keptFrom, totalEnd, omitted) =>
              omitted > 0
                ? `[Shadow Context Trimmed (Deterministic Fallback): already-extracted Main ${formatRangeLabel(0, keptFrom)} omitted after summary failure; retaining ${formatRangeLabel(keptFrom, totalEnd)}]`
                : `[Shadow Context Retained (Deterministic Fallback): already-extracted Main ${formatRangeLabel(keptFrom, totalEnd)}]`,
          });
          const fallbackMsg = createAdapterUserMessage(trimmedOlder.text, "instructions", {
            shadowCompaction: "tier2_fallback",
            coveredFrom: 0,
            coveredTo: safeOlderEnd,
            retainedFrom: trimmedOlder.keptFromIndex,
          });
          olderMsgTokens = estimateShadowMessageTokens(fallbackMsg);
          workingBase.push(fallbackMsg);
          tier = "tier2_fallback";
          unextractedBudget = Math.max(96, contentBudget - olderMsgTokens);
        }
      }

      if (params.signal?.aborted) return { status: "aborted" };
      if (
        !this.isGenerationAndRouteValid(startGeneration, startRouteKey, params.expectedGeneration)
      ) {
        return { status: "stale_generation" };
      }

      const singleMsgWithOlderCeiling = Math.max(
        unextractedBudget,
        safeTurnContentCeiling - olderMsgTokens,
      );
      let picked = selectForwardBatchRange({
        messages: allMainMessages,
        fromIndex: unextractedStart,
        toIndex: allMainMessages.length,
        startCharOffset,
        contentBudget: unextractedBudget,
        singleMessageCeiling: singleMsgWithOlderCeiling,
        maxToolResultChars: this.maxToolResultChars,
      });

      // If retaining optional already-extracted context forced a single unextracted message to be
      // split into chunks, drop the optional older context for this turn so the unextracted message
      // can fit 100% complete and verbatim within safe turn budget!
      if (picked.chunkedSingleMessage && workingBase.length > 1) {
        const withoutOlder = selectForwardBatchRange({
          messages: allMainMessages,
          fromIndex: unextractedStart,
          toIndex: allMainMessages.length,
          startCharOffset,
          contentBudget: contentBudget,
          singleMessageCeiling: safeTurnContentCeiling,
          maxToolResultChars: this.maxToolResultChars,
        });
        if (!withoutOlder.chunkedSingleMessage || withoutOlder.batchTokens > picked.batchTokens) {
          workingBase = [sysMsg];
          picked = withoutOlder;
        }
      }

      const batchEnd = picked.batchEndIndex;
      const body =
        unextractedStart >= allMainMessages.length
          ? `[Main Conversation Delta: no new messages since #${unextractedStart}]`
          : `${
              picked.nextCharOffset > 0
                ? `[Main Conversation Delta: message #${unextractedStart + 1} (chunked)]`
                : `[Main Conversation Delta: ${formatRangeLabel(unextractedStart, batchEnd)}]`
            }\n\n${
              picked.entries.length > 0
                ? picked.entries.map((e) => e.rendered).join("\n\n")
                : "(Only non-conversational system messages in this range.)"
            }`;
      const batchNotice =
        picked.nextCharOffset > 0
          ? `[Shadow Sequential Extraction Batch: delivering chunk of Main message #${unextractedStart + 1} of #${allMainMessages.length}; remaining chunks and messages will follow in subsequent batches.]`
          : formatForwardBatchNotice(unextractedStart, batchEnd, allMainMessages.length);
      const parts = [body, ...(batchNotice ? [batchNotice] : []), params.instruction];
      const batchDeltaMsg = createAdapterUserMessage(parts.join("\n\n"), "instructions", {
        shadowRole: "extract",
        deltaFrom: unextractedStart,
        deltaTo: batchEnd,
        batchedForBudget: batchEnd < allMainMessages.length || picked.nextCharOffset > 0,
      });

      return {
        status: "compacted",
        tier,
        workingBase,
        baseIngestedIndex: unextractedStart,
        processedThroughIndex: batchEnd,
        processedThroughCharOffset: picked.nextCharOffset,
        verbatimCoveredFromIndex: unextractedStart,
        deltaUserMsg: batchDeltaMsg,
      };
    }

    // --- Tier 2 for `[WATCH]`: Rolling LLM Summary Compaction + Deterministic Fallback ---
    const deltaTokens = estimateShadowMessageTokens(deltaUserMsg);
    const keepExistingDelta =
      fromIndex > 0 && deltaTokens <= Math.floor(availableHistoryBudget * 0.55);

    if (keepExistingDelta) {
      const baseHistoryBudget = Math.max(96, availableHistoryBudget - deltaTokens);
      const tailBudget = Math.min(
        Math.max(48, Math.floor(targetBudget * 0.35)),
        Math.floor(baseHistoryBudget * 0.65),
      );
      const priorityBudget = Math.min(
        Math.floor(baseHistoryBudget * 0.7),
        Math.max(tailBudget, Math.floor(targetBudget * 0.45)),
      );
      const minTailStart = fromIndex > 1 ? 1 : fromIndex;
      const tail = selectRecentTailRange({
        messages: allMainMessages,
        fromIndex: 0,
        toIndex: fromIndex,
        minTailStart,
        tailBudget,
        priorityBudget,
        unextractedCursorIndex: params.unextractedCursorIndex,
        maxToolResultChars: this.maxToolResultChars,
        requireAtLeastOne: false,
      });

      const olderEndIndex = Math.max(1, tail.tailStartIndex);
      const summaryMaxTokens = Math.max(
        96,
        Math.min(2_048, baseHistoryBudget - tail.tailTokens - 16),
      );
      const priorSummary = this.getPriorRollingSummaryFromBase(currentBase, olderEndIndex);

      const summaryRes = await this.summarizeOlderShadowPrefix({
        llm: params.llm,
        route: effectiveRoute,
        allMainMessages,
        olderEndIndex,
        priorSummary,
        effectiveInputBudget,
        summaryMaxTokens,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });

      if (params.signal?.aborted || (!summaryRes.ok && summaryRes.aborted)) {
        return { status: "aborted" };
      }
      if (
        !this.isGenerationAndRouteValid(startGeneration, startRouteKey, params.expectedGeneration)
      ) {
        return { status: "stale_generation" };
      }

      if (summaryRes.ok) {
        const rollingSummaryMsg = createAdapterUserMessage(
          `[Shadow Rolling Summary: Main ${formatRangeLabel(0, olderEndIndex)}]\n\n${summaryRes.text}`,
          "instructions",
          {
            shadowCompaction: "tier2_summary",
            coveredFrom: 0,
            coveredTo: olderEndIndex,
          },
        );
        const workingBase: DshMessage[] = [sysMsg, rollingSummaryMsg];
        if (tail.entries.length > 0 && olderEndIndex < fromIndex) {
          const tailMsg = createAdapterUserMessage(
            `[Shadow Recent Verbatim Tail: Main ${formatRangeLabel(olderEndIndex, fromIndex)}]\n\n${tail.entries
              .map((e) => e.rendered)
              .join("\n\n")}`,
            "instructions",
            {
              shadowCompaction: "tier2_tail",
              coveredFrom: olderEndIndex,
              coveredTo: fromIndex,
            },
          );
          workingBase.push(tailMsg);
        }
        return {
          status: "compacted",
          tier: "tier2_summary",
          workingBase,
          baseIngestedIndex: fromIndex,
          processedThroughIndex: allMainMessages.length,
          processedThroughCharOffset: 0,
          verbatimCoveredFromIndex: olderEndIndex,
          deltaUserMsg,
        };
      }

      // Deterministic Fallback (summary LLM failed/timed out): retain newest Main messages fitting in budget.
      this.log?.(
        `shadow Tier 2 summary failed (${summaryRes.error}); falling back deterministically to recent tail window`,
      );
      const trimmed = buildTrimmedMainBlock({
        messages: allMainMessages,
        fromIndex: 0,
        toIndex: fromIndex,
        contentBudget: baseHistoryBudget,
        unextractedCursorIndex: params.unextractedCursorIndex,
        maxToolResultChars: this.maxToolResultChars,
        headerBuilder: (keptFrom, totalEnd, omitted) =>
          omitted > 0
            ? `[Shadow Context Trimmed (Deterministic Fallback): older Main ${formatRangeLabel(0, keptFrom)} omitted after summary failure; retaining recent Main ${formatRangeLabel(keptFrom, totalEnd)}]`
            : `[Shadow Context Retained (Deterministic Fallback): Main ${formatRangeLabel(keptFrom, totalEnd)}]`,
      });
      const fallbackMsg = createAdapterUserMessage(trimmed.text, "instructions", {
        shadowCompaction: "tier2_fallback",
        coveredFrom: 0,
        coveredTo: fromIndex,
        retainedFrom: trimmed.keptFromIndex,
      });
      return {
        status: "compacted",
        tier: "tier2_fallback",
        workingBase: [sysMsg, fallbackMsg],
        baseIngestedIndex: fromIndex,
        processedThroughIndex: allMainMessages.length,
        processedThroughCharOffset: 0,
        verbatimCoveredFromIndex: trimmed.keptFromIndex,
        deltaUserMsg,
      };
    }

    // Case B for `[WATCH]`: Incoming delta itself is too large (e.g. fromIndex=0 on giant resumed session or huge turn burst).
    const instructionTokens = estimateShadowTextTokens(params.instruction) + 24;
    const contentBudget = Math.max(96, availableHistoryBudget - instructionTokens);
    const tailBudget =
      allMainMessages.length <= 1
        ? contentBudget
        : Math.min(
            Math.max(48, Math.floor(targetBudget * 0.35)),
            Math.floor(contentBudget * 0.65),
          );
    const priorityBudget = Math.min(
      Math.floor(contentBudget * 0.7),
      Math.max(tailBudget, Math.floor(targetBudget * 0.45)),
    );
    const tail = selectRecentTailRange({
      messages: allMainMessages,
      fromIndex: 0,
      toIndex: allMainMessages.length,
      minTailStart: allMainMessages.length > 1 ? 1 : 0,
      tailBudget,
      priorityBudget,
      unextractedCursorIndex: params.unextractedCursorIndex,
      maxToolResultChars: this.maxToolResultChars,
      requireAtLeastOne: true,
    });

    const olderEndIndex = tail.tailStartIndex;

    if (olderEndIndex > 0) {
      const summaryMaxTokens = Math.max(
        96,
        Math.min(2_048, contentBudget - tail.tailTokens - 16),
      );
      const priorSummary = this.getPriorRollingSummaryFromBase(currentBase, olderEndIndex);

      const summaryRes = await this.summarizeOlderShadowPrefix({
        llm: params.llm,
        route: effectiveRoute,
        allMainMessages,
        olderEndIndex,
        priorSummary,
        effectiveInputBudget,
        summaryMaxTokens,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });

      if (params.signal?.aborted || (!summaryRes.ok && summaryRes.aborted)) {
        return { status: "aborted" };
      }
      if (
        !this.isGenerationAndRouteValid(startGeneration, startRouteKey, params.expectedGeneration)
      ) {
        return { status: "stale_generation" };
      }

      if (summaryRes.ok) {
        const rollingSummaryMsg = createAdapterUserMessage(
          `[Shadow Rolling Summary: Main ${formatRangeLabel(0, olderEndIndex)}]\n\n${summaryRes.text}`,
          "instructions",
          {
            shadowCompaction: "tier2_summary",
            coveredFrom: 0,
            coveredTo: olderEndIndex,
          },
        );
        const workingBase: DshMessage[] = [sysMsg, rollingSummaryMsg];
        const remainingDeltaBudget = Math.max(
          64,
          contentBudget - estimateShadowMessageTokens(rollingSummaryMsg),
        );
        const rebuiltDelta = buildTrimmedMainBlock({
          messages: allMainMessages,
          fromIndex: olderEndIndex,
          toIndex: allMainMessages.length,
          contentBudget: remainingDeltaBudget,
          unextractedCursorIndex: params.unextractedCursorIndex,
          maxToolResultChars: this.maxToolResultChars,
          headerBuilder: (keptFrom, totalEnd) =>
            `[Main Conversation Delta: ${formatRangeLabel(keptFrom, totalEnd)}]`,
        });
        const newDeltaUserMsg = createAdapterUserMessage(
          `${rebuiltDelta.text}\n\n${params.instruction}`,
          "instructions",
          {
            shadowRole: kind,
            deltaFrom: rebuiltDelta.keptFromIndex,
            deltaTo: allMainMessages.length,
          },
        );
        return {
          status: "compacted",
          tier: "tier2_summary",
          workingBase,
          baseIngestedIndex: olderEndIndex,
          processedThroughIndex: allMainMessages.length,
          processedThroughCharOffset: 0,
          verbatimCoveredFromIndex: rebuiltDelta.keptFromIndex,
          deltaUserMsg: newDeltaUserMsg,
        };
      }

      // Deterministic Fallback for `[WATCH]` Case B when summary LLM fails/times out.
      this.log?.(
        `shadow Tier 2 summary failed (${summaryRes.error}); falling back deterministically to recent tail window`,
      );
      const trimmedDelta = buildTrimmedMainBlock({
        messages: allMainMessages,
        fromIndex: 0,
        toIndex: allMainMessages.length,
        contentBudget: Math.max(64, contentBudget - 40),
        unextractedCursorIndex: params.unextractedCursorIndex,
        maxToolResultChars: this.maxToolResultChars,
        headerBuilder: (keptFrom, totalEnd) =>
          `[Main Conversation Delta: ${formatRangeLabel(keptFrom, totalEnd)}]`,
      });
      const fallbackBaseIndex = trimmedDelta.keptFromIndex;
      const workingBase: DshMessage[] = [sysMsg];
      if (fallbackBaseIndex > 0) {
        workingBase.push(
          createAdapterUserMessage(
            `[Shadow Context Trimmed (Deterministic Fallback): older Main ${formatRangeLabel(0, fallbackBaseIndex)} omitted after summary failure.]`,
            "instructions",
            {
              shadowCompaction: "tier2_fallback",
              coveredFrom: 0,
              coveredTo: fallbackBaseIndex,
            },
          ),
        );
      }
      const newDeltaUserMsg = createAdapterUserMessage(
        `${trimmedDelta.text}\n\n${params.instruction}`,
        "instructions",
        {
          shadowRole: kind,
          deltaFrom: fallbackBaseIndex,
          deltaTo: allMainMessages.length,
        },
      );
      return {
        status: "compacted",
        tier: "tier2_fallback",
        workingBase,
        baseIngestedIndex: fallbackBaseIndex,
        processedThroughIndex: allMainMessages.length,
        processedThroughCharOffset: 0,
        verbatimCoveredFromIndex: fallbackBaseIndex,
        deltaUserMsg: newDeltaUserMsg,
      };
    }

    // Degenerate `[WATCH]` Case B: single oversized message at index 0 (no earlier prefix to summarize).
    if (params.signal?.aborted) return { status: "aborted" };
    if (
      !this.isGenerationAndRouteValid(startGeneration, startRouteKey, params.expectedGeneration)
    ) {
      return { status: "stale_generation" };
    }
    const trimmedSingle = buildTrimmedMainBlock({
      messages: allMainMessages,
      fromIndex: 0,
      toIndex: allMainMessages.length,
      contentBudget,
      unextractedCursorIndex: params.unextractedCursorIndex,
      maxToolResultChars: this.maxToolResultChars,
      headerBuilder: (keptFrom, totalEnd) =>
        `[Main Conversation Delta: ${formatRangeLabel(keptFrom, totalEnd)}]`,
    });
    const newDeltaUserMsg = createAdapterUserMessage(
      `${trimmedSingle.text}\n\n${params.instruction}`,
      "instructions",
      {
        shadowRole: kind,
        deltaFrom: 0,
        deltaTo: allMainMessages.length,
      },
    );
    return {
      status: "compacted",
      tier: "tier2_fallback",
      workingBase: [sysMsg],
      baseIngestedIndex: 0,
      processedThroughIndex: allMainMessages.length,
      processedThroughCharOffset: 0,
      verbatimCoveredFromIndex: 0,
      deltaUserMsg: newDeltaUserMsg,
    };
  }

  /**
   * Run a read-only `[WATCH]` turn on the persistent Shadow session.
   * Skips cleanly (zero LLM calls) if `[EXTRACT]` or another `[WATCH]` holds the lock,
   * or if the snapshot is stale (older generation or shorter than already-ingested live Shadow).
   */
  async runWatchTurn(params: ShadowTurnParams): Promise<ShadowTurnResult> {
    if (params.signal?.aborted) {
      return makeAbortedResult(false, this.ingestedMessageIndex);
    }

    // If a superseded older `[WATCH]` was already aborted and is draining its finally block,
    // wait for it to release cleanly instead of spuriously skipping the newer watcher.
    while (
      this.activeLock !== null &&
      this.activeLock.kind === "watch" &&
      this.activeLock.signal?.aborted
    ) {
      const ok = await waitWithAbort(this.activeLock.done, params.signal);
      if (!ok || params.signal?.aborted) {
        return makeAbortedResult(false, this.ingestedMessageIndex);
      }
    }

    const staleKind = this.isStaleSnapshot(params);
    if (this.activeLock !== null || staleKind !== null) {
      return makeSkippedResult(
        staleKind === "generation"
          ? "skipped_stale_generation"
          : staleKind === "shorter"
            ? "skipped_stale_snapshot"
            : "skipped_lock_busy",
        this.ingestedMessageIndex,
      );
    }

    const lock = this.createLock("watch", params.signal);
    try {
      return await this.executePersistentTurn("watch", params);
    } finally {
      lock.release();
    }
  }

  /**
   * Run a single-writer `[EXTRACT]` turn on the persistent Shadow session.
   * - If `expectedGeneration` differs from current Shadow generation OR the captured snapshot
   *   is shorter than live Shadow's already-ingested prefix (`totalMessages < ingestedMessageIndex`),
   *   runs in an isolated one-shot Shadow call so live Shadow's append-only trajectory is NEVER
   *   reset, truncated, or polluted.
   * - Otherwise waits for any in-flight `[WATCH]` to finish/abort (respecting `params.signal`)
   *   before running exclusively on the persistent append-only trajectory.
   */
  async runExtractTurn(params: ShadowTurnParams): Promise<ShadowTurnResult> {
    if (params.signal?.aborted) {
      return makeAbortedResult(false, this.ingestedMessageIndex);
    }

    const initialStale = this.isStaleSnapshot(params);
    if (initialStale !== null) {
      return this.executeIsolatedExtractTurn(params, initialStale);
    }

    while (this.activeLock !== null) {
      const ok = await waitWithAbort(this.activeLock.done, params.signal);
      if (!ok || params.signal?.aborted) {
        return makeAbortedResult(false, this.ingestedMessageIndex);
      }
      const postWaitStale = this.isStaleSnapshot(params);
      if (postWaitStale !== null) {
        return this.executeIsolatedExtractTurn(params, postWaitStale);
      }
    }

    const lock = this.createLock("extract", params.signal);
    try {
      const postLockStale = this.isStaleSnapshot(params);
      if (postLockStale !== null) {
        lock.release();
        return await this.executeIsolatedExtractTurn(params, postLockStale);
      }
      return await this.executePersistentTurn("extract", params);
    } finally {
      lock.release();
    }
  }

  private async executePersistentTurn(
    kind: "watch" | "extract",
    params: ShadowTurnParams,
  ): Promise<ShadowTurnResult> {
    const allMainMessages =
      params.truncatedMessages && params.truncatedMessages.length > 0
        ? [...params.mainMessages, ...params.truncatedMessages]
        : params.mainMessages;

    const startRouteKey = this.ensureRouteAndPrefixAlignment(params.route, allMainMessages);
    const startGeneration = this.generation;
    const initialIngestedIndex = this.ingestedMessageIndex;

    // A1: Keep ALL compaction & turn working state strictly staged in local variables
    // until final commit succeeds (`canCommit === true`)!
    let baseIngestedIndex = initialIngestedIndex;
    let processedThroughIndex = allMainMessages.length;
    let processedThroughCharOffset = 0;
    let workingBase = [...this.conversation];
    let workingBaseIsLive = true;
    let stagedVerbatimCoveredFrom = this.verbatimCoveredFromIndex;
    let stagedCompactionCount = 0;

    const maybeMeta = this.resolveModelMetadataSyncOrAsync(
      params.route,
      params.llm,
      params.signal,
      params.resolveModelLimits,
      true,
    );
    const resolvedMeta = isPromiseLike<{
      effectiveInputBudget: number | null;
      modelInfo: DshResolvedModelInfo | null;
    }>(maybeMeta)
      ? await maybeMeta
      : maybeMeta;
    const effectiveInputBudget = resolvedMeta.effectiveInputBudget;
    let effectiveRoute = this.applyShadowReasoningGuard(params.route, resolvedMeta.modelInfo);

    if (params.signal?.aborted) {
      return makeAbortedResult(false, initialIngestedIndex);
    }
    if (
      !this.isGenerationAndRouteValid(startGeneration, startRouteKey, params.expectedGeneration)
    ) {
      return makeSkippedResult("skipped_stale_generation", initialIngestedIndex);
    }

    const deltaBlock = formatMainDeltaForShadow(allMainMessages, baseIngestedIndex, {
      maxToolResultChars: this.maxToolResultChars,
    });
    const combinedText = `${deltaBlock}\n\n${params.instruction}`;
    let deltaUserMsg = createAdapterUserMessage(combinedText, "instructions", {
      shadowRole: kind,
      deltaFrom: baseIngestedIndex,
      deltaTo: allMainMessages.length,
    });

    // A2: Detect if an earlier `[WATCH]` Tier 2 compaction condensed/dropped unextracted messages
    // prior to `this.verbatimCoveredFromIndex`; `[EXTRACT]` MUST restore raw unextracted messages!
    const unextractedStart =
      kind === "extract"
        ? Math.max(0, Math.min(params.unextractedCursorIndex ?? baseIngestedIndex, allMainMessages.length))
        : baseIngestedIndex;
    const missingEarlierUnextracted =
      kind === "extract" && unextractedStart < stagedVerbatimCoveredFrom;
    const resumingMidMessageChunk =
      kind === "extract" && (params.unextractedCharOffset ?? 0) > 0;

    // Proactive two-tier self-compaction ONLY when projected prompt exceeds trigger watermark
    // (or when `[EXTRACT]` must recover unextracted messages condensed by an earlier `[WATCH]`,
    // or resume an in-progress sub-message character chunk).
    // Below watermark: `workingBase` stays 100% untouched for strict append-only KV-cache hits!
    let proactivelyCompacted = false;
    if (effectiveInputBudget !== null || missingEarlierUnextracted || resumingMidMessageChunk) {
      const activeBudget =
        effectiveInputBudget ??
        Math.max(
          4_096,
          this.computeProjectedPromptTokens(workingBase, deltaUserMsg, workingBaseIsLive),
        );
      const triggerBudget = Math.max(
        1,
        Math.floor(activeBudget * this.compactionTriggerRatio),
      );
      const targetBudget = Math.max(
        1,
        Math.floor(activeBudget * this.compactionTargetRatio),
      );
      const projectedPromptTokens = this.computeProjectedPromptTokens(
        workingBase,
        deltaUserMsg,
        workingBaseIsLive,
      );
      const hasCompactableContent =
        missingEarlierUnextracted ||
        resumingMidMessageChunk ||
        workingBase.length > 1 ||
        allMainMessages.length > 1 ||
        estimateShadowMessageTokens(deltaUserMsg) > targetBudget;

      if (
        (missingEarlierUnextracted ||
          resumingMidMessageChunk ||
          (effectiveInputBudget !== null && projectedPromptTokens > triggerBudget)) &&
        hasCompactableContent
      ) {
        const compacted = await this.stageShadowCompaction({
          kind,
          params,
          effectiveRoute,
          allMainMessages,
          currentBase: workingBase,
          currentBaseIsLive: workingBaseIsLive,
          currentVerbatimCoveredFrom: stagedVerbatimCoveredFrom,
          fromIndex: baseIngestedIndex,
          deltaUserMsg,
          effectiveInputBudget: activeBudget,
          triggerBudget,
          targetBudget,
          projectedPromptTokens,
          startGeneration,
          startRouteKey,
          forceTier2: false,
          missingEarlierUnextracted,
        });
        effectiveRoute = this.applyShadowReasoningGuard(effectiveRoute, resolvedMeta.modelInfo);
        if (compacted.status === "aborted") {
          return makeAbortedResult(false, initialIngestedIndex);
        }
        if (compacted.status === "stale_generation") {
          return makeSkippedResult("skipped_stale_generation", initialIngestedIndex);
        }
        workingBase = compacted.workingBase;
        baseIngestedIndex = compacted.baseIngestedIndex;
        processedThroughIndex = compacted.processedThroughIndex;
        processedThroughCharOffset = compacted.processedThroughCharOffset;
        stagedVerbatimCoveredFrom = compacted.verbatimCoveredFromIndex;
        deltaUserMsg = compacted.deltaUserMsg;
        if (compacted.tier !== "extract_batch") {
          workingBaseIsLive = false;
          stagedCompactionCount++;
          proactivelyCompacted = true;
        }
      }
    }

    const purpose =
      kind === "watch" ? "litemem-shadow-read-watcher" : "litemem-shadow-write-extractor";

    // A3: Track whether ANY side-effecting write tool executed during attempt 1 so Shadow
    // NEVER replays committed write mutations on reactive overflow!
    let executedWriteToolInAttempt = false;
    const trackedExecuteTool: ShadowTurnParams["executeTool"] = (
      toolName,
      args,
      callId,
      signal,
      round,
    ) => {
      if (isShadowWriteTool(toolName)) {
        executedWriteToolInAttempt = true;
      }
      return params.executeTool(toolName, args, callId, signal, round);
    };

    const runOnce = (
      base: DshMessage[],
      userMsg: DshMessage,
      roundBudget: number | null,
      routeToUse: ShadowRouteConfig,
    ): Promise<SidecarLoopResult> =>
      runSidecarLlmLoop({
        llm: params.llm,
        provider: routeToUse.provider,
        model: routeToUse.model,
        ...(routeToUse.reasoningEffort !== undefined
          ? { reasoningEffort: routeToUse.reasoningEffort }
          : {}),
        tools: this.toolSchemas,
        sessionId: this.shadowSessionId,
        baseMessages: base,
        enforcePairedPrefix: false,
        userMessage: userMsg,
        purpose,
        maxRounds: params.maxRounds,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
        budgetLabel: "LiteMem Shadow Budget",
        ...(roundBudget !== null ? { roundInputBudgetTokens: roundBudget } : {}),
        maxToolResultChars: this.maxToolResultChars,
        toolSchemasTokenOverhead: this.toolSchemasTokenOverhead,
        onInvalidToolArguments: params.onInvalidToolArguments,
        executeTool: trackedExecuteTool,
      });

    let res = await runOnce(workingBase, deltaUserMsg, effectiveInputBudget, effectiveRoute);

    // Reactive UNSUPPORTED_REASONING_EFFORT recovery: omit reasoningEffort and retry ONCE
    // strictly before any write tool runs, and remember unsupported effort for subsequent turns.
    if (
      !res.completed &&
      !res.aborted &&
      !params.signal?.aborted &&
      effectiveRoute.reasoningEffort !== undefined &&
      isUnsupportedReasoningEffortError(res.finishCode, res.error) &&
      this.isGenerationAndRouteValid(startGeneration, startRouteKey, params.expectedGeneration)
    ) {
      this.unsupportedReasoningEfforts.add(
        makeEffortKey(effectiveRoute.provider, effectiveRoute.model, effectiveRoute.reasoningEffort),
      );
      const retryAllowed =
        !executedWriteToolInAttempt &&
        (!params.canRetryAfterOverflow || params.canRetryAfterOverflow());
      if (!retryAllowed) {
        this.log?.(
          `shadow UNSUPPORTED_REASONING_EFFORT after write mutation executed; refusing to replay committed writes`,
        );
      } else {
        this.log?.(
          `shadow provider rejected reasoningEffort="${effectiveRoute.reasoningEffort}" for ${effectiveRoute.provider}/${effectiveRoute.model}; retrying once without reasoningEffort`,
        );
        effectiveRoute = this.stripShadowReasoningEffort(effectiveRoute);
        res = await runOnce(workingBase, deltaUserMsg, effectiveInputBudget, effectiveRoute);
      }
    }

    // Reactive overflow recovery (defense-in-depth): on upstream context-length / prompt-too-long
    // error, tighten dynamic budget and retry ONCE — STRICTLY ONLY when zero write mutations executed (A3)!
    if (
      !res.completed &&
      !res.aborted &&
      !params.signal?.aborted &&
      isContextOverflowError(res.finishCode, res.error) &&
      this.isGenerationAndRouteValid(startGeneration, startRouteKey, params.expectedGeneration)
    ) {
      const failingTokens =
        res.usage?.promptTokens && res.usage.promptTokens > 0
          ? res.usage.promptTokens
          : this.computeProjectedPromptTokens(workingBase, deltaUserMsg, workingBaseIsLive);
      const learnedBound = Math.max(256, Math.floor(failingTokens * 0.85));
      if (this.maxContextTokens === undefined) {
        this.learnedReactiveBudget =
          this.learnedReactiveBudget !== null
            ? Math.min(this.learnedReactiveBudget, learnedBound)
            : learnedBound;
        this.effectiveInputBudget =
          this.effectiveInputBudget !== null
            ? Math.min(this.effectiveInputBudget, this.learnedReactiveBudget)
            : this.learnedReactiveBudget;
      }

      const retryAllowed =
        !executedWriteToolInAttempt &&
        (!params.canRetryAfterOverflow || params.canRetryAfterOverflow());

      if (!retryAllowed) {
        this.log?.(
          `shadow context overflow after write mutation executed; refusing to replay committed writes (tightened effectiveInputBudget=${this.effectiveInputBudget})`,
        );
      } else {
        const reactiveBudget =
          this.effectiveInputBudget !== null
            ? Math.min(this.effectiveInputBudget, learnedBound)
            : learnedBound;
        const reactiveTriggerBudget = Math.max(
          1,
          Math.floor(reactiveBudget * this.compactionTriggerRatio),
        );
        const reactiveTargetBudget = Math.max(
          1,
          Math.min(
            Math.floor(reactiveBudget * this.compactionTargetRatio),
            Math.floor(failingTokens * 0.65),
          ),
        );

        this.log?.(
          `shadow upstream context overflow detected (${res.finishCode ?? res.error ?? "overflow"}); triggering reactive compaction (target=${reactiveTargetBudget}) and retrying once`,
        );

        const compacted = await this.stageShadowCompaction({
          kind,
          params,
          effectiveRoute,
          allMainMessages,
          currentBase: workingBase,
          currentBaseIsLive: workingBaseIsLive,
          currentVerbatimCoveredFrom: stagedVerbatimCoveredFrom,
          fromIndex: baseIngestedIndex,
          deltaUserMsg,
          effectiveInputBudget: reactiveBudget,
          triggerBudget: reactiveTriggerBudget,
          targetBudget: reactiveTargetBudget,
          projectedPromptTokens: failingTokens,
          startGeneration,
          startRouteKey,
          forceTier2: proactivelyCompacted,
          missingEarlierUnextracted,
        });
        effectiveRoute = this.applyShadowReasoningGuard(effectiveRoute, resolvedMeta.modelInfo);

        if (compacted.status === "aborted") {
          return makeAbortedResult(false, initialIngestedIndex);
        }
        if (compacted.status === "stale_generation") {
          return makeSkippedResult("skipped_stale_generation", initialIngestedIndex);
        }

        workingBase = compacted.workingBase;
        baseIngestedIndex = compacted.baseIngestedIndex;
        processedThroughIndex = compacted.processedThroughIndex;
        processedThroughCharOffset = compacted.processedThroughCharOffset;
        stagedVerbatimCoveredFrom = compacted.verbatimCoveredFromIndex;
        deltaUserMsg = compacted.deltaUserMsg;
        if (compacted.tier !== "extract_batch") {
          workingBaseIsLive = false;
          stagedCompactionCount++;
        }
        res = await runOnce(workingBase, deltaUserMsg, reactiveBudget, effectiveRoute);
      }
    }

    const generationMatches = this.isGenerationAndRouteValid(
      startGeneration,
      startRouteKey,
      params.expectedGeneration,
    );

    const canCommit =
      res.completed &&
      res.finishReason === "stop" &&
      !res.aborted &&
      res.appendedMessages.length >= 2 &&
      (!params.shouldCommit || params.shouldCommit(res)) &&
      generationMatches &&
      this.ingestedMessageIndex === initialIngestedIndex &&
      (processedThroughIndex >= this.ingestedMessageIndex || missingEarlierUnextracted);

    // A1 + A3b: Atomic commit of BOTH staged compaction base AND turn appendedMessages ONLY when `canCommit === true`!
    if (canCommit) {
      this.conversation = [...workingBase, ...res.appendedMessages];
      this.ingestedMessageIndex = processedThroughIndex;
      this.ingestedMessageIds = allMainMessages.slice(0, processedThroughIndex).map((m) => m.id);
      this.verbatimCoveredFromIndex = stagedVerbatimCoveredFrom;
      this.compactionCount += stagedCompactionCount;
      if (res.usage && res.usage.promptTokens > 0) {
        const observedAt =
          typeof res.usageObservedAtMessageCount === "number" &&
          res.usageObservedAtMessageCount > 0 &&
          res.usageObservedAtMessageCount <= this.conversation.length
            ? res.usageObservedAtMessageCount
            : Math.max(0, this.conversation.length - 1);
        this.lastObservedPromptTokens = res.usage.promptTokens;
        this.lastObservedMessageCount = observedAt;
        this.lastObservedOutputTokens = res.usage.outputTokens;
      } else {
        this.lastObservedPromptTokens = null;
        this.lastObservedMessageCount = 0;
        this.lastObservedOutputTokens = 0;
      }
    }

    return {
      ...res,
      skipped: false,
      isolated: false,
      committed: canCommit,
      processedThroughMessageIndex: canCommit ? processedThroughIndex : initialIngestedIndex,
      processedThroughCharOffset: canCommit ? processedThroughCharOffset : (params.unextractedCharOffset ?? 0),
    };
  }

  /**
   * Isolated one-shot Shadow call for stale extraction snapshots (cross-generation frozen/delayed
   * jobs OR same-generation stale shorter snapshots overtaken by a newer `[WATCH]`).
   * Never mutates, resets, or locks the live persistent Shadow trajectory, safely trims/batches
   * oversized stale snapshots starting from `unextractedCursorIndex` forward (A2), budgets
   * per-round tool outputs (A3), and never replays write mutations on reactive overflow (A3).
   */
  private async executeIsolatedExtractTurn(
    params: ShadowTurnParams,
    reason: "generation" | "shorter" = "generation",
  ): Promise<ShadowTurnResult> {
    const genTag = params.expectedGeneration ?? this.generation;
    const prefix = reason === "generation" ? "frozen" : "isolated";
    const isolatedSessionId = `${this.shadowSessionId}-${prefix}-g${genTag}-${++this.isolatedNonce}`;
    const allMainMessages =
      params.truncatedMessages && params.truncatedMessages.length > 0
        ? [...params.mainMessages, ...params.truncatedMessages]
        : params.mainMessages;
    const unextractedStart = Math.max(
      0,
      Math.min(params.unextractedCursorIndex ?? 0, allMainMessages.length),
    );

    const maybeMeta = this.resolveModelMetadataSyncOrAsync(
      params.route,
      params.llm,
      params.signal,
      params.resolveModelLimits,
      false,
    );
    const resolvedMeta = isPromiseLike<{
      effectiveInputBudget: number | null;
      modelInfo: DshResolvedModelInfo | null;
    }>(maybeMeta)
      ? await maybeMeta
      : maybeMeta;
    const effectiveInputBudget = resolvedMeta.effectiveInputBudget;
    let effectiveRoute = this.applyShadowReasoningGuard(params.route, resolvedMeta.modelInfo);

    if (params.signal?.aborted) {
      return makeAbortedResult(true, unextractedStart);
    }

    const sysMsg = this.systemMessage;
    const fixedOverhead =
      estimateShadowMessageTokens(sysMsg) + this.toolSchemasTokenOverhead;

    const startCharOffset = Math.max(0, Math.floor(params.unextractedCharOffset ?? 0));

    const buildIsolatedUserMsg = (
      targetBudget: number | null,
      effectiveBudget: number | null,
    ): { msg: DshMessage; processedThrough: number; nextCharOffset: number } => {
      const fullDelta = formatMainDeltaForShadow(allMainMessages, 0, {
        maxToolResultChars: this.maxToolResultChars,
      });
      const fullCombined = `${fullDelta}\n\n${params.instruction}`;
      if (targetBudget !== null || startCharOffset > 0) {
        const estimatedTotal = fixedOverhead + estimateShadowTextTokens(fullCombined) + 8;
        if (startCharOffset > 0 || (targetBudget !== null && estimatedTotal > targetBudget)) {
          const safeTarget = targetBudget ?? estimatedTotal;
          const availableHistoryBudget =
            safeTarget > fixedOverhead + 128
              ? safeTarget - fixedOverhead
              : Math.max(128, Math.floor(safeTarget * 0.6));
          const instructionTokens = estimateShadowTextTokens(params.instruction) + 64;
          const contentBudget = Math.max(96, availableHistoryBudget - instructionTokens);
          const safeSingleCeiling =
            effectiveBudget !== null
              ? Math.max(
                  contentBudget,
                  Math.floor(effectiveBudget * 0.85) - fixedOverhead - instructionTokens,
                )
              : contentBudget;

          const picked = selectForwardBatchRange({
            messages: allMainMessages,
            fromIndex: unextractedStart,
            toIndex: allMainMessages.length,
            startCharOffset,
            contentBudget,
            singleMessageCeiling: safeSingleCeiling,
            maxToolResultChars: this.maxToolResultChars,
          });
          const batchEnd = picked.batchEndIndex;
          const header =
            picked.nextCharOffset > 0
              ? `[Isolated Shadow Snapshot Trimmed: delivering chunk of Main message #${unextractedStart + 1} of #${allMainMessages.length} to fit shadow context budget]`
              : unextractedStart > 0
                ? `[Isolated Shadow Snapshot Trimmed: older Main ${formatRangeLabel(0, unextractedStart)} omitted to fit shadow context budget; retaining Main ${formatRangeLabel(unextractedStart, batchEnd)}]`
                : `[Isolated Shadow Snapshot Trimmed: delivering Main ${formatRangeLabel(unextractedStart, batchEnd)} of #${allMainMessages.length} to fit shadow context budget]`;
          const body =
            picked.entries.length > 0
              ? picked.entries.map((e) => e.rendered).join("\n\n")
              : "(Only non-conversational system messages in this range.)";
          const batchNotice =
            picked.nextCharOffset > 0
              ? `[Shadow Sequential Extraction Batch: delivering chunk of Main message #${unextractedStart + 1} of #${allMainMessages.length}; remaining chunks and messages will follow in subsequent batches.]`
              : formatForwardBatchNotice(unextractedStart, batchEnd, allMainMessages.length);
          const parts = [header, body, ...(batchNotice ? [batchNotice] : []), params.instruction];
          return {
            processedThrough: batchEnd,
            nextCharOffset: picked.nextCharOffset,
            msg: createAdapterUserMessage(parts.join("\n\n"), "instructions", {
              shadowRole: "extract",
              isolatedReason: reason,
              isolatedGeneration: genTag,
              deltaFrom: unextractedStart,
              deltaTo: batchEnd,
              trimmedForBudget: true,
            }),
          };
        }
      }
      return {
        processedThrough: allMainMessages.length,
        nextCharOffset: 0,
        msg: createAdapterUserMessage(fullCombined, "instructions", {
          shadowRole: "extract",
          isolatedReason: reason,
          isolatedGeneration: genTag,
          deltaFrom: 0,
          deltaTo: allMainMessages.length,
        }),
      };
    };

    const initialTargetBudget =
      effectiveInputBudget !== null
        ? Math.max(1, Math.floor(effectiveInputBudget * this.compactionTargetRatio))
        : null;
    let built = buildIsolatedUserMsg(initialTargetBudget, effectiveInputBudget);

    let executedWriteToolInAttempt = false;
    const trackedExecuteTool: ShadowTurnParams["executeTool"] = (
      toolName,
      args,
      callId,
      signal,
      round,
    ) => {
      if (isShadowWriteTool(toolName)) {
        executedWriteToolInAttempt = true;
      }
      return params.executeTool(toolName, args, callId, signal, round);
    };

    const runIsolatedOnce = (
      userMsg: DshMessage,
      roundBudget: number | null,
      routeToUse: ShadowRouteConfig,
    ): Promise<SidecarLoopResult> =>
      runSidecarLlmLoop({
        llm: params.llm,
        provider: routeToUse.provider,
        model: routeToUse.model,
        ...(routeToUse.reasoningEffort !== undefined
          ? { reasoningEffort: routeToUse.reasoningEffort }
          : {}),
        tools: this.toolSchemas,
        sessionId: isolatedSessionId,
        baseMessages: [sysMsg],
        enforcePairedPrefix: false,
        userMessage: userMsg,
        purpose: "litemem-shadow-write-extractor",
        maxRounds: params.maxRounds,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
        budgetLabel: "LiteMem Shadow Budget",
        ...(roundBudget !== null ? { roundInputBudgetTokens: roundBudget } : {}),
        maxToolResultChars: this.maxToolResultChars,
        toolSchemasTokenOverhead: this.toolSchemasTokenOverhead,
        onInvalidToolArguments: params.onInvalidToolArguments,
        executeTool: trackedExecuteTool,
      });

    let res = await runIsolatedOnce(built.msg, effectiveInputBudget, effectiveRoute);

    if (
      !res.completed &&
      !res.aborted &&
      !params.signal?.aborted &&
      effectiveRoute.reasoningEffort !== undefined &&
      isUnsupportedReasoningEffortError(res.finishCode, res.error)
    ) {
      this.unsupportedReasoningEfforts.add(
        makeEffortKey(effectiveRoute.provider, effectiveRoute.model, effectiveRoute.reasoningEffort),
      );
      const retryEffortAllowed =
        !executedWriteToolInAttempt &&
        (!params.canRetryAfterOverflow || params.canRetryAfterOverflow());
      if (!retryEffortAllowed) {
        this.log?.(
          `isolated shadow UNSUPPORTED_REASONING_EFFORT after write mutation executed; refusing to replay committed writes`,
        );
      } else {
        this.log?.(
          `isolated shadow provider rejected reasoningEffort="${effectiveRoute.reasoningEffort}" for ${effectiveRoute.provider}/${effectiveRoute.model}; retrying once without reasoningEffort`,
        );
        effectiveRoute = this.stripShadowReasoningEffort(effectiveRoute);
        res = await runIsolatedOnce(built.msg, effectiveInputBudget, effectiveRoute);
      }
    }

    const retryAllowed =
      !executedWriteToolInAttempt &&
      (!params.canRetryAfterOverflow || params.canRetryAfterOverflow());

    if (
      !res.completed &&
      !res.aborted &&
      !params.signal?.aborted &&
      retryAllowed &&
      isContextOverflowError(res.finishCode, res.error)
    ) {
      const failingTokens =
        res.usage?.promptTokens && res.usage.promptTokens > 0
          ? res.usage.promptTokens
          : fixedOverhead + estimateShadowMessageTokens(built.msg);
      const reactiveBudget = Math.max(256, Math.floor(failingTokens * 0.85));
      const reactiveTarget = Math.max(
        1,
        Math.floor(failingTokens * Math.min(this.compactionTargetRatio, 0.5)),
      );
      built = buildIsolatedUserMsg(reactiveTarget, reactiveBudget);
      res = await runIsolatedOnce(built.msg, reactiveBudget, effectiveRoute);
    }

    return {
      ...res,
      skipped: false,
      isolated: true,
      committed: false,
      processedThroughMessageIndex:
        res.completed && res.finishReason === "stop" ? built.processedThrough : unextractedStart,
      processedThroughCharOffset:
        res.completed && res.finishReason === "stop" ? built.nextCharOffset : startCharOffset,
    };
  }
}
