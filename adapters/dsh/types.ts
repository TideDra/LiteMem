import type {
  BootstrapResponse,
  ContentMode,
  CreateParams,
  CreateResponse,
  DeleteDoctorCooldownsParams,
  DeleteDoctorCooldownsResponse,
  DeleteParams,
  DeleteResponse,
  DoctorColdStaleFact,
  DoctorCooldownCategory,
  DoctorCooldownRecord,
  DoctorCooldownSource,
  DoctorDeadPathCandidate,
  DoctorMemoryBrief,
  DoctorNearDuplicateCluster,
  DoctorParams,
  DoctorReport,
  DoctorSkillPromotionCluster,
  DoctorSummary,
  DoctorSuppressedCandidate,
  EmbedMode,
  EmbedTextsParams,
  EmbedTextsResult,
  GetMemoryResponse,
  HealthResponse,
  ListSessionRevisionsResponse,
  MemoryKind,
  MemoryRecord,
  RecallResponse,
  RecordDoctorCooldownInput,
  RecordDoctorCooldownsParams,
  RecordDoctorCooldownsResponse,
  RestoreParams,
  RestoreResponse,
  SearchParams,
  SearchResponse,
  SearchResultItem,
  SessionRevisionItem,
  UpdateParams,
  UpdateResponse,
  UsageHitsParams,
  UsageHitsResponse,
  WatchCandidatesParams,
  WatchCandidatesResponse,
  WriterLeaseAcquireParams,
  WriterLeaseAcquireResponse,
  WriterLeaseReleaseResponse,
  WriterLeaseRenewResponse,
} from "../../src/types.ts";

export type {
  BootstrapResponse,
  ContentMode,
  CreateParams,
  CreateResponse,
  DeleteDoctorCooldownsParams,
  DeleteDoctorCooldownsResponse,
  DeleteParams,
  DeleteResponse,
  DoctorColdStaleFact,
  DoctorCooldownCategory,
  DoctorCooldownRecord,
  DoctorCooldownSource,
  DoctorDeadPathCandidate,
  DoctorMemoryBrief,
  DoctorNearDuplicateCluster,
  DoctorParams,
  DoctorReport,
  DoctorSkillPromotionCluster,
  DoctorSummary,
  DoctorSuppressedCandidate,
  EmbedMode,
  EmbedTextsParams,
  EmbedTextsResult,
  GetMemoryResponse,
  HealthResponse,
  ListSessionRevisionsResponse,
  MemoryKind,
  MemoryRecord,
  RecallResponse,
  RecordDoctorCooldownInput,
  RecordDoctorCooldownsParams,
  RecordDoctorCooldownsResponse,
  RestoreParams,
  RestoreResponse,
  SearchParams,
  SearchResponse,
  SearchResultItem,
  SessionRevisionItem,
  UpdateParams,
  UpdateResponse,
  UsageHitsParams,
  UsageHitsResponse,
  WatchCandidatesParams,
  WatchCandidatesResponse,
  WriterLeaseAcquireParams,
  WriterLeaseAcquireResponse,
  WriterLeaseReleaseResponse,
  WriterLeaseRenewResponse,
};

export interface EmbedRequestParams {
  texts: readonly string[];
  mode?: EmbedMode;
}

export interface EmbedResponse {
  model: string;
  dims: number;
  vectors: Float32Array[];
}

/** Three strictly isolated tool-execution roles per DESIGN.md §4.1. */
export type AdapterRole = "main" | "fork_read_watcher" | "fork_write_extractor";

/**
 * Per-turn Layer 2 recall mode on the DSH read path:
 * - `"session_gate"`: default synchronous single-shot LLM Recall Gate over `/v1/search` candidates.
 * - `"heuristic"`: legacy `/v1/recall` rule-based threshold gate.
 * - `"off"`: disable Layer 2 per-turn recall completely.
 */
export type RecallMode = "session_gate" | "heuristic" | "off";

/**
 * Dual-Mode Sidecar routing strategy:
 * - `"auto"`: route models matching `parallelShadowModelPatterns` (e.g. Gemini) to
 *   the persistent append-only Parallel Shadow Memory Agent, and keep shared-prefix Fork
 *   for prefix-sharing models (e.g. GPT-6).
 * - `"fork"`: force shared-prefix Fork for all models.
 * - `"parallel_shadow"`: force persistent Parallel Shadow Memory Agent for all models.
 */
export type SidecarMode = "auto" | "fork" | "parallel_shadow";

export type ResolvedSidecarRoute =
  | { readonly mode: "fork" }
  | {
      readonly mode: "parallel_shadow";
      readonly provider: string;
      readonly model: string;
      readonly reasoningEffort?: string;
    };

export const LITEMEM_TOOL_NAMES = [
  "memory_search",
  "memory_get",
  "trigger_memory_update",
  "memory_create",
  "memory_update",
  "memory_delete",
] as const;

export const SESSION_SEARCH_TOOL_NAME = "session_search" as const;
export const REMINDER_DECISION_TOOL_NAME = "submit_reply_review" as const;

export type LiteMemToolName = (typeof LITEMEM_TOOL_NAMES)[number];

export const LITEMEM_WRITE_TOOL_NAMES: readonly LiteMemToolName[] = [
  "memory_create",
  "memory_update",
  "memory_delete",
] as const;

export const LITEMEM_MESSAGE_SOURCE_KIND = "litemem-memory" as const;
export const LITEMEM_SESSION_ACTIVITY_PATH = "/api/local/litemem-memory/session-activity" as const;
export const LITEMEM_SESSION_ACTIVITY_STREAM_PATH =
  "/api/local/litemem-memory/session-activity/stream" as const;
export const LITEMEM_MEMORY_ITEM_PATH = "/api/local/litemem-memory/memory" as const;
export const LITEMEM_CONSOLIDATOR_SERVICE_NAME = "litememConsolidator" as const;

export interface DshTextBlock {
  readonly type: "text";
  readonly text: string;
}

export interface DshReasoningBlock {
  readonly type: "reasoning";
  readonly text: string;
}

export interface DshToolCallBlock {
  readonly type: "tool-call";
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface DshGenericBlock {
  readonly type: string;
  readonly [key: string]: unknown;
}

export type DshContentBlock =
  | DshTextBlock
  | DshReasoningBlock
  | DshToolCallBlock
  | DshGenericBlock;

export interface DshMessage {
  readonly id?: string;
  readonly role: "system" | "developer" | "user" | "assistant" | "tool";
  readonly content: readonly DshContentBlock[];
  readonly source?: Record<string, unknown>;
  readonly isError?: boolean;
  readonly toolCallId?: string;
  readonly callId?: string;
}

export interface DshToolSchema {
  readonly deferLoading?: true;
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface DshToolOutputDefinition {
  readonly schema: Record<string, unknown>;
  render(args: unknown, value: unknown): DshContentBlock[];
}

export interface DshToolRunContext {
  readonly callId?: string;
  readonly agent?: DshAgentLike;
  readonly signal?: AbortSignal;
}

export interface DshToolDefinition extends DshToolSchema {
  readonly host?: "bound" | "explicit" | "independent";
  readonly timeoutMs?: number;
  readonly output: DshToolOutputDefinition;
  isConcurrencySafe?(args: unknown): boolean;
  execute(args: unknown, exec: DshToolRunContext): Promise<unknown>;
}

export interface DshLlmCallConfig {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
}

export interface DshLlmCallConfigAdapterDefaults {
  readonly reasoningEffort?: true;
  readonly maxTokens?: true;
}

export interface DshEpochHeader {
  readonly config: DshLlmCallConfig;
  readonly adapterDefaults?: DshLlmCallConfigAdapterDefaults;
  readonly tools?: readonly DshToolSchema[];
}

export interface DshGenerateOptions {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly messages: readonly DshMessage[];
  readonly system?: string;
  readonly tools?: readonly DshToolSchema[];
  readonly toolHistory?: unknown;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
  readonly sessionId?: string;
  readonly purpose?: string;
}

export type DshStreamChunk =
  | { readonly type: "block-start"; readonly index: number; readonly blockType: string }
  | { readonly type: "text-delta"; readonly index: number; readonly text: string }
  | { readonly type: "reasoning-delta"; readonly index: number; readonly text: string }
  | {
      readonly type: "tool-call-delta";
      readonly index: number;
      readonly id: string;
      readonly name?: string;
      readonly argumentsDelta: string;
    }
  | { readonly type: "block-end"; readonly index: number; readonly block: DshContentBlock }
  | { readonly type: "usage"; readonly usage: Record<string, unknown> }
  | {
      readonly type: "finish";
      readonly reason: { readonly kind: string; readonly failure?: { readonly message?: string; readonly code?: string } };
      readonly replayState?: unknown;
    };

export interface DshModelContextInfo {
  readonly contextWindow?: number;
  readonly maxInputTokens?: number;
  readonly maxPromptTokens?: number;
  readonly maxOutputTokens?: number;
}

export interface DshModelReasoningEffortInfo {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
}

export interface DshModelReasoningInfo {
  readonly efforts?: readonly (string | DshModelReasoningEffortInfo)[];
  readonly defaultEffort?: string;
}

export interface DshResolvedModelInfo {
  readonly provider?: string;
  readonly id?: string;
  readonly context?: DshModelContextInfo;
  readonly contextWindow?: number;
  readonly maxInputTokens?: number;
  readonly maxPromptTokens?: number;
  readonly maxOutputTokens?: number;
  readonly defaultMaxTokens?: number;
  readonly maxTokens?: number;
  /** DSH `LlmResolvedModelInfo.reasoning` metadata when exposed by the adapter. */
  readonly reasoning?: DshModelReasoningInfo | boolean;
  /** Optional flat reasoning efforts map or list (e.g. pi-ai / custom model catalog entries). */
  readonly reasoningEfforts?:
    | readonly (string | DshModelReasoningEffortInfo)[]
    | Readonly<Record<string, unknown>>;
}

export interface DshObservedUsage {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  /**
   * Effective full prompt size reported for the latest LLM round.
   * In DSH `TokenUsage`, `inputTokens`, `cacheReadTokens`, and `cacheWriteTokens`
   * are disjoint, so `promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens`
   * (or the provider's inclusive prompt total when reported that way).
   */
  readonly promptTokens: number;
}

export interface DshLlmLike {
  /** Native harnesses may own the generation/tool loop while reusing the memory executors. */
  runNativeFork?(params: import("./fork-runner.ts").SidecarLoopParams): Promise<import("./fork-runner.ts").SidecarLoopResult>;
  stream(options: DshGenerateOptions): AsyncIterable<DshStreamChunk>;
  /**
   * Optional DSH `LlmRuntime.resolveModelInfo(provider, model, signal)` hook used
   * to derive dynamic model context limits at runtime without hardcoded numbers.
   */
  resolveModelInfo?(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<DshResolvedModelInfo | undefined>;
  /** Optional lighter model-limits hook for custom hosts or tests. */
  getModelLimits?(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<DshResolvedModelInfo | undefined> | DshResolvedModelInfo | undefined;
}

export interface DshSessionHeader {
  readonly cwd?: string;
  readonly origin?: string;
  readonly [key: string]: unknown;
}

export interface DshSessionEvent {
  readonly type: string;
  readonly seq?: number;
  readonly time?: number;
  readonly data?: Record<string, unknown>;
}

export interface DshSessionLike {
  readonly id: string;
  readonly header?: DshSessionHeader;
  readonly seq?: number;
  deriveMessages(): readonly DshMessage[];
  append?(
    type: "system/message" | "user/message",
    data: { turn: number; step: number; message: DshMessage } | DshMessage,
    intent: { surfaceOp: "append" },
  ): unknown;
  requestHeader?(): DshEpochHeader | undefined;
  requestContext?(): { readonly systemPromptUpdate?: "in-history" } | undefined;
  toolHistory?(): unknown;
}

export interface DshAgentLike {
  readonly id?: string;
  readonly status?: "idle" | "running";
  readonly inbox?: { readonly nextStep: readonly DshMessage[] };
  readonly options?: {
    readonly provider?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly maxTokens?: number;
  };
  readonly session: DshSessionLike;
  readonly model?: {
    current?(): Readonly<{ provider: string; model: string; reasoningEffort?: string }> | undefined;
  };
  readonly ctx?: DshContextLike;
  inject(message: DshMessage): void;
}

export interface DshPreStepPayload {
  readonly agent: DshAgentLike;
  readonly messages: DshMessage[];
  readonly turn?: number;
  readonly step?: number;
  readonly signal: AbortSignal;
  readonly modelSelection?: Readonly<{ provider: string; model: string; reasoningEffort?: string }>;
}

export type DshPreStepDecision =
  | { readonly kind: "reject" }
  | { readonly kind: "enter"; messages: DshMessage[]; readonly startsRequestSeries?: true };

export interface DshToolExecution {
  readonly callId?: string;
  readonly name: string;
  readonly arguments: unknown;
  readonly agent?: DshAgentLike;
  readonly signal?: AbortSignal;
}

export type DshPreToolDecision =
  | { readonly kind: "allow" }
  | { readonly kind: "deny"; readonly reason: string }
  | { readonly kind: "cancel"; readonly reason?: string };

export interface DshToolsServiceLike {
  register(tool: DshToolDefinition): () => void;
  getAll?(scope?: unknown): readonly DshToolDefinition[];
}

export interface DshLoggerLike {
  debug?(message: string): void;
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

export interface DshFetchRouteDefinition {
  readonly path: string;
  readonly methods: readonly string[];
  readonly requestBody?: "buffered" | "streaming";
  fetch(request: Request): Promise<Response> | Response;
}

export interface DshConnectionLike {
  readonly fetch?: {
    register(route: DshFetchRouteDefinition): (() => unknown) | void;
  };
}

export interface DshContextLike {
  readonly tools?: DshToolsServiceLike;
  readonly llm?: DshLlmLike;
  readonly logger?: DshLoggerLike;
  readonly connection?: DshConnectionLike;
  get?(name: string): unknown;
  provide?(name: string, value?: unknown): (() => void | Promise<void>) | void;
  inject?(
    services: readonly string[],
    callback: (scope: DshContextLike) => (() => unknown) | void,
  ): { dispose?(): void } | void;
  on(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): (() => void) | void;
  effect?(callback: () => (() => unknown) | void, label?: string): (() => void) | void;
}

/**
 * Runtime configuration for the LiteMem DSH adapter plugin.
 * Reasoning policy defaults strictly to "inherit_main_effort" per Step 0 KV-Cache probe (t2).
 */
export interface LiteMemDshConfig {
  /** LiteMem HTTP+MCP daemon base URL. Default: http://127.0.0.1:1940 */
  baseUrl: string;
  /** HTTP request timeout in ms for LiteMem calls. Default: 5000 */
  httpTimeoutMs: number;
  /** Skip memory hooks for subagent child sessions. Default: true */
  skipSubagentSessions: boolean;
  /**
   * Directories whose sessions start in read-only memory mode (full read path with `global`
   * scope, writes disabled until the user enables them for the active session).
   * Default: `[join(DSH_HOME || ~/.dsh, "temp-workspaces")]`.
   * Overridable via config or `LITEMEM_READ_ONLY_DIRS` (path-delimiter-separated; empty string disables).
   */
  readOnlyDirectories: readonly string[];
  /** Bootstrap token budget (env: `LITEMEM_BOOTSTRAP_MAX_TOKENS`). Default: 5000 */
  bootstrapMaxTokens: number;
  /** Bootstrap title map limit. Default: 18 */
  bootstrapTitleMapLimit: number;
  /** Max items per /v1/recall or Session Recall Gate injection. Default: 5 */
  recallLimit: number;
  /** Per-turn Layer 2 recall mode (env: `LITEMEM_RECALL_MODE`). Default: `"session_gate"` */
  recallMode: RecallMode;
  /** Top-K candidates fetched from `/v1/search` for Session Recall Gate (env: `LITEMEM_RECALL_GATE_CANDIDATE_LIMIT`). Default: 10 */
  recallGateCandidateLimit: number;
  /** Hard wall-clock timeout in ms for Session Recall Gate LLM call (env: `LITEMEM_RECALL_GATE_TIMEOUT_MS`). Default: 15000 */
  recallGateTimeoutMs: number;
  /** Optional explicit provider override for Session Recall Gate (env: `LITEMEM_RECALL_GATE_PROVIDER`). */
  recallGateProvider?: string;
  /** Optional explicit model override for Session Recall Gate (env: `LITEMEM_RECALL_GATE_MODEL`). */
  recallGateModel?: string;
  /** Optional explicit reasoningEffort override for Session Recall Gate (env: `LITEMEM_RECALL_GATE_REASONING_EFFORT`). */
  recallGateReasoningEffort?: string;
  /** Mid-turn Fork Read Watcher cadence in tool steps (DESIGN.md §4.2: default K=4). */
  readWatcherStepInterval: number;
  /** Max tool-call rounds inside Fork Read Watcher. Default: 3 */
  readWatcherMaxRounds: number;
  /** Max items injected by a single Fork Read Watcher run. Default: 3 */
  readWatcherMaxSelected: number;
  /** Timeout for a Fork Read Watcher LLM run in ms. Default: 25000 */
  readWatcherTimeoutMs: number;
  /** Review pending main-agent replies against memories already in context. */
  enableReminder: boolean;
  /** Per-draft deadline for the single private review. */
  reminderTimeoutMs: number;
  /** Maximum times a reviewer can send the main agent back to work per user turn. */
  reminderMaxContinuations: number;
  /** Max tool-call rounds inside Fork Write Extractor. Default: 5 */
  writeExtractorMaxRounds: number;
  /** Timeout for a Fork Write Extractor LLM run in ms. Default: 45000 */
  writeExtractorTimeoutMs: number;
  /** Server-side exclusive Writer Lease TTL in ms. Default: 60000 */
  writerLeaseTtlMs: number;
  /** Max time to wait in FIFO queue for server-side Writer Lease in ms. Default: 30000 */
  writerLeaseWaitMs: number;
  /** TurnEnd throttle: min user turns since cursor. Default: 5 (DESIGN.md §4.3) */
  writeThrottleUserTurns: number;
  /** Idle timer after turn/end in ms (DESIGN.md §4.3: 1 hour; default 3_600_000 ms). */
  idleFlushMs: number;
  /**
   * Reasoning effort policy for Fork calls.
   * Per Step 0 KV-Cache probe (artifacts/kv-cache-probe.json), lowering effort to `low`
   * drops KV-cache hit rate to 0% on both gemini-4-neon and gpt-6.3-astra (and evicts
   * the main `high` cache on gemini-4-neon). Therefore MUST default to "inherit_main_effort".
   */
  forkReasoningPolicy: "inherit_main_effort";
  /**
   * Dual-Mode Sidecar routing strategy (`"auto"` | `"fork"` | `"parallel_shadow"`).
   * Default: `"auto"`.
   */
  sidecarMode: SidecarMode;
  /**
   * Case-insensitive substring patterns matched against `snapshot.model` when
   * `sidecarMode === "auto"`. Default: `["gemini"]`.
   */
  parallelShadowModelPatterns: readonly string[];
  /**
   * Optional provider override for Parallel Shadow Memory Agent.
   * Defaults to `snapshot.provider`.
   */
  shadowProvider?: string;
  /**
   * Optional model override for Parallel Shadow Memory Agent (env: `LITEMEM_SHADOW_MODEL`).
   * Defaults to `"gemini-4-hydrogen"` when resolved provider is `github-copilot-live`
   * or `github-copilot`, otherwise inherits `snapshot.model`.
   */
  shadowModel?: string;
  /**
   * Optional reasoningEffort override for Parallel Shadow Memory Agent
   * (env: `LITEMEM_SHADOW_REASONING_EFFORT`). Defaults to `"medium"` when routing to
   * Copilot's `gemini-4-hydrogen`, otherwise inherits `snapshot.reasoningEffort`.
   * Automatically omitted when `resolveModelInfo` reports the model does not support the
   * requested effort (or declares no reasoning efforts), and retried once without
   * `reasoningEffort` on `UNSUPPORTED_REASONING_EFFORT` before any write tool runs.
   */
  shadowReasoningEffort?: string;
  /**
   * Optional explicit override for Parallel Shadow's effective input token budget
   * (env: `LITEMEM_SHADOW_MAX_CONTEXT_TOKENS`). When omitted, Shadow derives the
   * budget dynamically at runtime from host model metadata (`maxInputTokens ??
   * max(1, contextWindow - maxOutputTokens)`).
   */
  shadowMaxContextTokens?: number;
  /**
   * High-watermark ratio of Shadow's effective input budget that triggers proactive
   * two-tier self-compaction. Default: `0.75` (clamped safely to `(0, 1)`).
   */
  shadowCompactionTriggerRatio: number;
  /**
   * Post-compaction target ratio of Shadow's effective input budget.
   * Default: `0.50` (clamped safely to strictly `< shadowCompactionTriggerRatio`).
   */
  shadowCompactionTargetRatio: number;
  /**
   * Optional positive predicate identifying genuine DSH AgentLoop main requests.
   * When omitted, the adapter dynamically resolves `@deepseek-ai/dsh-llm`'s
   * `isAgentLoopRequest` if installed in the host runtime, or falls back to a
   * strict positive structural check (purpose unset, system unset, sessionId match,
   * all 5 unified LiteMem tools present).
   */
  isAgentLoopRequest?: (options: DshGenerateOptions) => boolean;
  /**
   * Optional path for persisting out-of-band per-turn write attribution JSON across
   * DSH Host restarts (`LITEMEM_ACTIVITY_STORE_PATH`). Pass `""` or `null` to keep
   * activity strictly in-memory. Never injected into LLM `messages[]`.
   */
  activityStorePath?: string | null;
  /** Enable read-only `session_search` tool (env: `LITEMEM_SESSION_SEARCH_ENABLED`). Default: true */
  enableSessionSearch: boolean;
  /**
   * Canonical root directory for cross-repo global `kind='skill'` external helper scripts/assets
   * (env: `LITEMEM_SKILL_ASSETS_DIR`, else `dirname(LITEMEM_DB_PATH)/skill-assets`, else
   * `$XDG_DATA_HOME/litemem/skill-assets`, defaulting to `~/.local/share/litemem/skill-assets`).
   */
  skillAssetsDir: string;
  /** DSH sessions archive directory (env: `LITEMEM_DSH_SESSIONS_DIR`). Default: `join(DSH_HOME || ~/.dsh, "sessions")` */
  sessionsDir: string;
  /** Isolated derived FTS5 cache path (env: `LITEMEM_SESSION_SEARCH_DB_PATH`). Default: `join(XDG_CACHE_HOME || ~/.cache, "litemem", "sessions-fts.sqlite")` */
  sessionSearchDbPath: string;
  /** Default `max_tokens` budget for `session_search` responses. Default: 3500 */
  sessionSearchDefaultMaxTokens: number;
  /** Per-call incremental sync time budget in ms for `session_search`. Default: 2500 */
  sessionSearchSyncBudgetMs: number;
  /** Enable autonomous background global consolidator (env: `LITEMEM_AUTO_CONSOLIDATION`). Default: true */
  enableAutoConsolidation: boolean;
  /** Path for consolidator JSON state persistence (`LITEMEM_CONSOLIDATOR_STATE_PATH`). Default: `~/.local/share/litemem/consolidator-state.json` (null in test runner unless configured). */
  consolidatorStatePath: string | null;
  /** Minimum interval between threshold-triggered consolidation runs in ms. Default: 24h */
  consolidateMinIntervalMs: number;
  /** Maximum interval between zero-LLM doctor checks in ms. Default: 7d */
  consolidateWeeklyIntervalMs: number;
  /** Minimum successful write mutations since last run to trigger threshold consolidation. Default: 20 */
  consolidateWriteThreshold: number;
  /** Max doctor clusters/candidates presented to LLM per consolidation run. Default: 5 */
  consolidateMaxClustersPerRun: number;
  /** Hard code-level cap on memory_delete executions per consolidation run. Default: 3 */
  consolidateMaxDeletesPerRun: number;
  /** Hard code-level cap on total write mutations per consolidation run. Default: 10 */
  consolidateMaxWritesPerRun: number;
  /** Wall-clock timeout for a GlobalConsolidator LLM run in ms (env: `LITEMEM_CONSOLIDATE_TIMEOUT_MS`, capped at 600000). Default: 180000 */
  consolidateTimeoutMs: number;
  /** Review cooldown TTL in ms automatically recorded for intentionally skipped clusters after clean GlobalConsolidator runs (env: `LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS`, 0 disables, capped at 365d). Default: 30d */
  consolidateReviewCooldownMs: number;
  /** Allow automatic background consolidation triggering inside Node test runner (for isolated scheduling tests). Default: false */
  allowAutoConsolidationInTests?: boolean;
  /** Clock function override (for deterministic tests). */
  now: () => number;
}

export type PartialLiteMemDshConfig = Partial<LiteMemDshConfig>;

export type WriteTriggerReason =
  | "explicit_tool"
  | "turn_end_throttle"
  | "idle_timer"
  | "pre_compact"
  | "session_end";

export interface WriteMutationRecord {
  readonly action: "create" | "update" | "supersede" | "delete";
  readonly id: string;
  readonly revisionId?: number;
  readonly kind?: MemoryKind;
  readonly scope?: string;
  readonly title?: string;
  readonly content?: string;
  readonly reason?: string;
}

/**
 * Slim tool summary returned to the Main Agent for `trigger_memory_update()`.
 * MUST NEVER contain full memory bodies or `mutations[]` (delivered strictly
 * out-of-band to the Host activity tracker so LLM context / KV-cache stays clean).
 */
export interface WriteExtractionSummary {
  status: "completed" | "skipped" | "error";
  reason: WriteTriggerReason;
  createdIds: string[];
  updatedIds: string[];
  supersededIds: string[];
  deletedIds: string[];
  toolCallsExecuted: number;
  cursorAdvancedTo: number;
  summary: string;
  error?: string;
}

export type TurnReadSource =
  | "bootstrap"
  | "recall"
  | "fork-watcher"
  | "memory_search"
  | "memory_get";

export interface TurnReadActivityItem {
  readonly source: TurnReadSource;
  readonly id: string;
  readonly kind?: MemoryKind;
  readonly scope?: string;
  readonly title: string;
  readonly appliesWhen?: string;
  readonly content?: string;
  readonly contentMode?: ContentMode;
  readonly totalChars?: number;
  readonly sections?: readonly string[];
  readonly score?: number;
  readonly vectorScore?: number;
  readonly channels?: readonly ("bm25" | "vector")[];
  readonly query?: string;
  readonly isTitleMap?: boolean;
  readonly timestamp: number;
}

export interface TurnWriteActivityItem {
  readonly triggerReason: WriteTriggerReason | "revision";
  readonly action: "create" | "update" | "supersede" | "delete";
  readonly id: string;
  readonly revisionId?: number;
  readonly kind?: MemoryKind;
  readonly scope?: string;
  readonly title?: string;
  readonly content?: string;
  readonly reason?: string;
  readonly timestamp: number;
}

export type TurnReminderStatus = "reviewing" | "passed" | "continued" | "fallback";

export interface TurnReminderActivityItem {
  readonly id: string;
  readonly status: TurnReminderStatus;
  readonly hint?: string;
  readonly detail?: string;
  readonly timestamp: number;
}

export interface TurnMemoryActivity {
  readonly turn: number;
  readonly reads: readonly TurnReadActivityItem[];
  readonly writes: readonly TurnWriteActivityItem[];
  readonly reminders?: readonly TurnReminderActivityItem[];
  readonly updatedAt: number;
}

export interface SessionMemoryActivityResponse {
  /** Absent for historical sessions without an active runtime. */
  readonly readOnly?: boolean;
  readonly ok: true;
  readonly sessionId: string;
  readonly turns: readonly TurnMemoryActivity[];
  readonly unattributedWrites: readonly TurnWriteActivityItem[];
  readonly updatedAt: number;
}

export interface ReadWatcherResult {
  turnEpoch: number;
  selectedIds: string[];
  rejectedIds: string[];
  memories: MemoryRecord[];
  toolCallsExecuted: number;
}

export interface ForkRequestSnapshot {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly tools: readonly DshToolSchema[];
  readonly toolHistory?: unknown;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly sessionId: string;
  readonly messages?: readonly DshMessage[];
}

export interface FrozenExtractionInput {
  readonly generation: number;
  readonly prefixMessages: readonly DshMessage[];
  readonly truncatedMessages: readonly DshMessage[];
  readonly snapshot: ForkRequestSnapshot;
  readonly scope: string;
  readonly targetSeq: number;
  readonly cursorFromMessageIndex: number;
  readonly turnsDelta: number;
}

export type ConsolidatorTrigger = "auto_threshold" | "auto_weekly" | "manual";

export interface ConsolidatorLlmRoute {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
}

export interface ConsolidatorRunSummary {
  readonly status: "completed" | "noop_clean" | "skipped" | "error";
  readonly trigger: ConsolidatorTrigger;
  readonly sourceSession: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly clustersPresented: number;
  readonly createdIds: string[];
  readonly updatedIds: string[];
  readonly supersededIds: string[];
  readonly deletedIds: string[];
  readonly writesUsed: number;
  readonly deletesUsed: number;
  readonly guardrailRejections: number;
  readonly toolCallsExecuted: number;
  readonly cooledCount?: number;
  readonly summary: string;
  readonly error?: string;
}

export const DEFAULT_CONSOLIDATOR_HISTORY_LIMIT = 50;

export interface ConsolidatorState {
  version: 1;
  lastRunAt: number;
  lastDoctorAt: number;
  writesSinceLastRun: number;
  lastSummary: ConsolidatorRunSummary | null;
  history?: ConsolidatorRunSummary[];
}

export interface ManualConsolidationTriggerResult {
  readonly accepted: boolean;
  readonly alreadyRunning: boolean;
  readonly running: boolean;
  readonly startedAt: number | null;
  readonly error?: string;
  readonly message?: string;
}

export interface LiteMemConsolidatorService {
  isRunning(): boolean;
  getActiveStartedAt(): number | null;
  getState(): ConsolidatorState;
  triggerManualRun(): ManualConsolidationTriggerResult;
}

export type D2dCalibrationTask =
  | "conflict_guard"
  | "near_duplicate"
  | "skill_promote"
  | "skill_absorb";

export type D2dCalibrationFeedbackSource = "write_extractor" | "consolidator" | "manual";

export interface D2dCalibrationFeedbackEvent {
  task: D2dCalibrationTask;
  cosine: number;
  label: 0 | 1;
  weight?: number;
  source?: D2dCalibrationFeedbackSource;
  pair_key?: string;
}

export type D2dCalibrationMode = "auto" | "off";

export type D2dCalibrationStateSource =
  | "default"
  | "corpus_baseline"
  | "online_calibrated"
  | "disabled";

export interface D2dThresholds {
  conflict_guard: number;
  near_duplicate: number;
  skill_promote: number;
  skill_absorb: number;
}

export interface D2dCorpusBaseline {
  vector_count: number;
  pair_count: number;
  p50: number;
  p90: number;
  p95: number;
  p98: number;
  p99: number;
  computed_at: number;
}

export interface D2dTaskStats {
  event_count: number;
  effective_pos: number;
  effective_neg: number;
  n_eff: number;
  fitted_threshold: number;
  prior_threshold: number;
  calibrated_threshold: number;
  applied_threshold: number;
  overridden: boolean;
}

export interface D2dCalibrationState {
  mode: D2dCalibrationMode;
  model: string;
  dim: number;
  source: D2dCalibrationStateSource;
  thresholds: D2dThresholds;
  effective_thresholds: D2dThresholds;
  overridden_tasks: D2dCalibrationTask[];
  corpus_baseline: D2dCorpusBaseline | null;
  tasks: Record<D2dCalibrationTask, D2dTaskStats>;
  total_events: number;
  refit_count: number;
  updated_at: number;
}

export interface D2dFeedbackResponse {
  recorded: number;
  calibrated: boolean;
  state: D2dCalibrationState | null;
}
