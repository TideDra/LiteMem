import { LiteMemDshAdapter, resolveAdapterConfig } from "./runtime.ts";
import type { DshContextLike, PartialLiteMemDshConfig } from "./types.ts";

export const name = "litemem-memory";
export const inject = ["agents", "sessions", "tools", "llm"] as const;

/**
 * Cordis plugin entrypoint for DeepSeek Harness (DSH).
 * Registers the unified 5 LiteMem tools, enforces strict Single-Writer interception,
 * and wires the 3-layer Read Path (Bootstrap, Recall, Fork Read Watcher) plus
 * Single-Writer Fork Write Extractor.
 */
export function apply(ctx: DshContextLike, input: PartialLiteMemDshConfig = {}): LiteMemDshAdapter {
  const adapter = new LiteMemDshAdapter(ctx, resolveAdapterConfig(input));
  adapter.mount();
  return adapter;
}

export {
  LiteMemClient,
  LiteMemClientError,
  type LiteMemClientOptions,
  type LiteMemRequestOptions,
} from "./client.ts";
export {
  buildConsolidatorClusterPrompt,
  buildConsolidatorD2dFeedbackEvents,
  buildConsolidatorSystemPrompt,
  CONSOLIDATOR_PURPOSE,
  DEFAULT_CONSOLIDATE_MAX_CLUSTERS_PER_RUN,
  DEFAULT_CONSOLIDATE_MAX_DELETES_PER_RUN,
  DEFAULT_CONSOLIDATE_MAX_ROUNDS,
  DEFAULT_CONSOLIDATE_MAX_WRITES_PER_RUN,
  DEFAULT_CONSOLIDATE_MIN_INTERVAL_MS,
  DEFAULT_CONSOLIDATE_REVIEW_COOLDOWN_MS,
  DEFAULT_CONSOLIDATE_TIMEOUT_MS,
  DEFAULT_CONSOLIDATE_WEEKLY_INTERVAL_MS,
  DEFAULT_CONSOLIDATE_WRITE_THRESHOLD,
  DEFAULT_CONSOLIDATOR_HISTORY_LIMIT,
  formatConsolidatorSessionId,
  GlobalConsolidator,
  MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS,
  MAX_CONSOLIDATE_TIMEOUT_MS,
  resolveDefaultConsolidatorStatePath,
  selectConsolidationWorkItems,
  type ConsolidationWorkItem,
  type GlobalConsolidatorOptions,
  type RunConsolidationOptions,
} from "./consolidator.ts";
export {
  consumeStreamTurn,
  extractAssistantToolCallIds,
  extractCompletePairedPrefix,
  extractToolResultCallId,
  formatForkRoundBudgetNotice,
  isInsideForkLlmCall,
  runForkLlmLoop,
  runInsideForkLlmContext,
  runSidecarLlmLoop,
  summarizeTruncatedTail,
  type AssembledTurn,
  type ForkLoopParams,
  type ForkLoopResult,
  type ForkToolOutcome,
  type SidecarLoopParams,
  type SidecarLoopResult,
} from "./fork-runner.ts";
export {
  buildReadWatcherPrompt,
  buildShadowWatchInstruction,
  MAX_WATCHER_FULL_SKILLS,
  parseSelectedIdsJson,
  runForkReadWatcher,
} from "./read-watcher.ts";
export {
  DEFAULT_RECALL_GATE_CANDIDATE_LIMIT,
  DEFAULT_RECALL_GATE_TIMEOUT_MS,
  formatRecallGateCandidates,
  parseRecallGateSelectedIds,
  RECALL_GATE_PURPOSE,
  resolveRecallGateRoute,
  runRecallGate,
  type RecallGateExecutionPath,
  type RecallGateParams,
  type RecallGateResult,
  type RecallGateRoute,
  type RecallGateRoutingConfig,
} from "./recall-gate.ts";
export {
  createAdapterAssistantMessage,
  createAdapterToolResultMessage,
  createAdapterUserMessage,
  extractAlreadySurfacedIds,
  extractHumanPromptText,
  extractSkillHintIds,
  extractSurfacedMemoryIds,
  formatRelativeAge,
  isHumanUserMessage,
  messageText,
  MS_PER_DAY,
  renderBootstrapBlock,
  renderMemoryVerbatim,
  renderRecallBlock,
  renderSkillSummary,
} from "./render.ts";
export {
  DEFAULT_LITEMEM_DSH_CONFIG,
  DEFAULT_SKILL_ASSETS_PLACEHOLDER,
  formatSkillAssetsPlaceholder,
  LiteMemDshAdapter,
  resolveAdapterConfig,
  resolveDefaultSkillAssetsDir,
  resolveSidecarRoute,
  type ResolveAdapterConfigOptions,
} from "./runtime.ts";
export {
  canonicalizeGitRemoteUrl,
  getDefaultReadOnlyDirectories,
  isReadOnlyDirectory,
  resolveRepoScope,
  type ResolveRepoScopeOptions,
} from "./scope.ts";
export {
  buildShadowSystemPrompt,
  clampCompactionRatios,
  DEFAULT_COPILOT_SHADOW_MODEL,
  DEFAULT_COPILOT_SHADOW_REASONING_EFFORT,
  DEFAULT_SHADOW_COMPACTION_TARGET_RATIO,
  DEFAULT_SHADOW_COMPACTION_TRIGGER_RATIO,
  DEFAULT_SHADOW_MAX_TOOL_RESULT_CHARS,
  deriveEffectiveInputBudget,
  estimateShadowMessagesTokens,
  estimateShadowMessageTokens,
  estimateShadowTextTokens,
  formatMainDeltaForShadow,
  isContextOverflowError,
  isUnsupportedReasoningEffortError,
  ParallelShadowSession,
  resolveSupportedReasoningEffort,
  SHADOW_COMPACTION_PURPOSE,
  SHADOW_COMPACTION_SYSTEM_PROMPT,
  SHADOW_FOUR_TOOL_SCHEMAS,
  SHADOW_SYSTEM_PROMPT,
  type FormatMainDeltaOptions,
  type ShadowModelLimitsResolver,
  type ShadowRouteConfig,
  type ShadowSessionOptions,
  type ShadowTransientBranchSnapshot,
  type ShadowTurnParams,
  type ShadowTurnResult,
} from "./shadow-session.ts";
export {
  buildCompactionSemanticChunks,
  buildHighlightedSnippet,
  buildTurnSemanticChunks,
  cleanCompactionSummaryText,
  cropMessageAroundMatch,
  DEFAULT_SESSION_SEARCH_MAX_TOKENS,
  DEFAULT_SESSION_SEARCH_SYNC_BUDGET_MS,
  denoiseSessionText,
  findBestMatchSpan,
  MAX_COMPACTION_CHUNKS_PER_EVENT,
  MAX_COMPACTION_CHUNKS_PER_SESSION,
  MAX_SEMANTIC_CHUNK_CHARS,
  MAX_SESSION_SEARCH_MAX_TOKENS,
  MIN_SEMANTIC_SIMILARITY,
  MIN_SESSION_SEARCH_MAX_TOKENS,
  parseTimeBound,
  redactSecrets,
  resolveDefaultSessionSearchDbPath,
  resolveDefaultSessionsDir,
  SESSION_SEARCH_SCHEMA_VERSION,
  SessionSearchIndex,
  splitCompactionSummaryIntoChunks,
  type EmbedPendingChunksResult,
  type ParsedCompactionEvent,
  type SessionMessageRole,
  type SessionSearchBrowseResponse,
  type SessionSearchDetail,
  type SessionSearchDiscoveryItem,
  type SessionSearchDiscoveryResponse,
  type SessionSearchEmbedder,
  type SessionSearchEmbedResult,
  type SessionSearchIndexOptions,
  type SessionSearchIndexStatus,
  type SessionSearchMatchChannel,
  type SessionSearchMessageView,
  type SessionSearchMode,
  type SessionSearchParams,
  type SessionSearchReadResponse,
  type SessionSearchResponse,
  type SessionSearchScrollResponse,
  type SessionSearchSessionMeta,
  type SessionSearchShape,
  type SessionSemanticChunkInput,
  type SessionSemanticChunkKind,
} from "./session-search.ts";
export {
  buildShadowToolSchemas,
  buildUnifiedDshTools,
  buildUnifiedToolSchemas,
  evaluateToolAccess,
  executeLiteMemForkTool,
  isLiteMemToolName,
  REMINDER_DECISION_TOOL_SCHEMA,
  SESSION_SEARCH_TOOL_SCHEMA,
  UNIFIED_FIVE_TOOL_SCHEMAS,
} from "./tools.ts";
export {
  buildShadowExtractInstruction,
  buildWriteExtractorPrompt,
  SessionWriteExtractor,
} from "./write-extractor.ts";
export {
  LITEMEM_CONSOLIDATOR_SERVICE_NAME,
  LITEMEM_MEMORY_ITEM_PATH,
  LITEMEM_SESSION_ACTIVITY_PATH,
  LITEMEM_SESSION_ACTIVITY_STREAM_PATH,
  REMINDER_DECISION_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
} from "./types.ts";
export type * from "./types.ts";
