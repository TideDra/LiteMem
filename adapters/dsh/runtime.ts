import fs from "node:fs";
import os from "node:os";
import path, { delimiter } from "node:path";
import {
  DEFAULT_SKILL_ASSETS_PLACEHOLDER,
  formatSkillAssetsPlaceholder,
  resolveDefaultSkillAssetsDir,
} from "../../src/config.ts";
import { LiteMemClient, LiteMemClientError } from "./client.ts";
import {
  DEFAULT_CONSOLIDATE_MAX_CLUSTERS_PER_RUN,
  DEFAULT_CONSOLIDATE_MAX_DELETES_PER_RUN,
  DEFAULT_CONSOLIDATE_MAX_WRITES_PER_RUN,
  DEFAULT_CONSOLIDATE_MIN_INTERVAL_MS,
  DEFAULT_CONSOLIDATE_REVIEW_COOLDOWN_MS,
  DEFAULT_CONSOLIDATE_TIMEOUT_MS,
  DEFAULT_CONSOLIDATE_WEEKLY_INTERVAL_MS,
  DEFAULT_CONSOLIDATE_WRITE_THRESHOLD,
  GlobalConsolidator,
  MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS,
  MAX_CONSOLIDATE_TIMEOUT_MS,
  resolveDefaultConsolidatorStatePath,
} from "./consolidator.ts";
import {
  extractAssistantToolCallIds,
  extractCompletePairedPrefix,
  isInsideForkLlmCall,
} from "./fork-runner.ts";
import { runForkReadWatcher } from "./read-watcher.ts";
import {
  DEFAULT_RECALL_GATE_CANDIDATE_LIMIT,
  DEFAULT_RECALL_GATE_TIMEOUT_MS,
  runRecallGate,
  type RecallGateRoute,
} from "./recall-gate.ts";
import {
  gateReply,
  hasReminderContext,
  type ReminderActivityEvent,
  type ReminderUsageRecord,
} from "./reminder.ts";
import {
  createAdapterUserMessage,
  extractAlreadySurfacedIds,
  extractHumanPromptText,
  extractSurfacedMemoryIds,
  isHumanUserMessage,
  messageText,
  renderBootstrapBlock,
  renderRecallBlock,
} from "./render.ts";
import {
  getDefaultReadOnlyDirectories,
  isReadOnlyDirectory,
  resolveRepoScope,
} from "./scope.ts";
import {
  DEFAULT_SESSION_SEARCH_MAX_TOKENS,
  DEFAULT_SESSION_SEARCH_SYNC_BUDGET_MS,
  resolveDefaultSessionSearchDbPath,
  resolveDefaultSessionsDir,
  SessionSearchIndex,
  type SessionSearchEmbedder,
} from "./session-search.ts";
import {
  clampCompactionRatios,
  DEFAULT_SHADOW_COMPACTION_TARGET_RATIO,
  DEFAULT_SHADOW_COMPACTION_TRIGGER_RATIO,
  ParallelShadowSession,
  resolveSidecarRoute,
} from "./shadow-session.ts";
import { buildUnifiedDshTools, evaluateToolAccess } from "./tools.ts";
import {
  LITEMEM_CONSOLIDATOR_SERVICE_NAME,
  LITEMEM_MEMORY_ITEM_PATH,
  LITEMEM_MESSAGE_SOURCE_KIND,
  LITEMEM_SESSION_ACTIVITY_PATH,
  LITEMEM_SESSION_ACTIVITY_STREAM_PATH,
  LITEMEM_TOOL_NAMES,
  type BootstrapResponse,
  type ConsolidatorLlmRoute,
  type ConsolidatorRunSummary,
  type ConsolidatorState,
  type ConsolidatorTrigger,
  type DeleteParams,
  type DshAgentLike,
  type DshConnectionLike,
  type DshContextLike,
  type DshGenerateOptions,
  type DshLlmLike,
  type DshMessage,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshPreToolDecision,
  type DshSessionEvent,
  type DshSessionLike,
  type DshStreamChunk,
  type DshToolExecution,
  type DshToolRunContext,
  type DshToolSchema,
  type ForkRequestSnapshot,
  type LiteMemConsolidatorService,
  type LiteMemDshConfig,
  type ManualConsolidationTriggerResult,
  type MemoryKind,
  type PartialLiteMemDshConfig,
  type ReadWatcherResult,
  type RecallMode,
  type SearchParams,
  type SearchResponse,
  type SearchResultItem,
  type SessionMemoryActivityResponse,
  type SessionRevisionItem,
  type SidecarMode,
  type TurnMemoryActivity,
  type TurnReadActivityItem,
  type TurnReminderActivityItem,
  type TurnWriteActivityItem,
  type UpdateParams,
  type WriteExtractionSummary,
} from "./types.ts";
import { SessionWriteExtractor } from "./write-extractor.ts";

export {
  DEFAULT_SKILL_ASSETS_PLACEHOLDER,
  formatSkillAssetsPlaceholder,
  resolveDefaultSkillAssetsDir,
  resolveSidecarRoute,
};

/**
 * Optionally resolve DSH's real WeakSet-backed `isAgentLoopRequest` marker when
 * loaded inside a real DSH host runtime (audit D2). Remains null in standalone mode.
 */
let dshNativeIsAgentLoopRequest: ((request: unknown) => boolean) | null = null;
try {
  const modName = "@deepseek-ai/dsh-llm";
  const mod = (await import(modName)) as { isAgentLoopRequest?: (request: unknown) => boolean };
  if (typeof mod?.isAgentLoopRequest === "function") {
    dshNativeIsAgentLoopRequest = mod.isAgentLoopRequest;
  }
} catch {
  // Standalone Node 26 environment without @deepseek-ai/dsh-llm installed.
}

export const DEFAULT_LITEMEM_DSH_CONFIG: LiteMemDshConfig = {
  baseUrl: "http://127.0.0.1:1940",
  httpTimeoutMs: 5000,
  skipSubagentSessions: true,
  readOnlyDirectories: getDefaultReadOnlyDirectories(),
  bootstrapMaxTokens: 5000,
  bootstrapTitleMapLimit: 18,
  recallLimit: 5,
  recallMode: "session_gate",
  recallGateCandidateLimit: DEFAULT_RECALL_GATE_CANDIDATE_LIMIT,
  recallGateTimeoutMs: DEFAULT_RECALL_GATE_TIMEOUT_MS,
  readWatcherStepInterval: 4,
  readWatcherMaxRounds: 3,
  readWatcherMaxSelected: 3,
  readWatcherTimeoutMs: 25_000,
  enableReminder: true,
  reminderTimeoutMs: 25_000,
  reminderMaxContinuations: 2,
  writeExtractorMaxRounds: 5,
  writeExtractorTimeoutMs: 45_000,
  writerLeaseTtlMs: 60_000,
  writerLeaseWaitMs: 30_000,
  writeThrottleUserTurns: 5,
  idleFlushMs: 3_600_000,
  forkReasoningPolicy: "inherit_main_effort",
  sidecarMode: "auto",
  parallelShadowModelPatterns: ["gemini"],
  shadowCompactionTriggerRatio: DEFAULT_SHADOW_COMPACTION_TRIGGER_RATIO,
  shadowCompactionTargetRatio: DEFAULT_SHADOW_COMPACTION_TARGET_RATIO,
  enableSessionSearch: true,
  skillAssetsDir: resolveDefaultSkillAssetsDir(),
  sessionsDir: resolveDefaultSessionsDir(),
  sessionSearchDbPath: resolveDefaultSessionSearchDbPath(),
  sessionSearchDefaultMaxTokens: DEFAULT_SESSION_SEARCH_MAX_TOKENS,
  sessionSearchSyncBudgetMs: DEFAULT_SESSION_SEARCH_SYNC_BUDGET_MS,
  enableAutoConsolidation: true,
  consolidatorStatePath: resolveDefaultConsolidatorStatePath(undefined),
  consolidateMinIntervalMs: DEFAULT_CONSOLIDATE_MIN_INTERVAL_MS,
  consolidateWeeklyIntervalMs: DEFAULT_CONSOLIDATE_WEEKLY_INTERVAL_MS,
  consolidateWriteThreshold: DEFAULT_CONSOLIDATE_WRITE_THRESHOLD,
  consolidateMaxClustersPerRun: DEFAULT_CONSOLIDATE_MAX_CLUSTERS_PER_RUN,
  consolidateMaxDeletesPerRun: DEFAULT_CONSOLIDATE_MAX_DELETES_PER_RUN,
  consolidateMaxWritesPerRun: DEFAULT_CONSOLIDATE_MAX_WRITES_PER_RUN,
  consolidateTimeoutMs: DEFAULT_CONSOLIDATE_TIMEOUT_MS,
  consolidateReviewCooldownMs: DEFAULT_CONSOLIDATE_REVIEW_COOLDOWN_MS,
  allowAutoConsolidationInTests: false,
  now: () => Date.now(),
};

function parseSidecarModeEnv(raw: string | undefined): SidecarMode | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (trimmed === "auto" || trimmed === "fork" || trimmed === "parallel_shadow") {
    return trimmed;
  }
  return undefined;
}

function parseRecallModeEnv(raw: string | undefined): RecallMode | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (trimmed === "session_gate" || trimmed === "heuristic" || trimmed === "off") {
    return trimmed;
  }
  return undefined;
}

function parsePositiveIntOption(raw: string | number | undefined): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : undefined;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Number(raw.trim());
    return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : undefined;
  }
  return undefined;
}

function parseNonNegativeIntOption(raw: string | number | undefined): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Number(raw.trim());
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
  }
  return undefined;
}

function parseRatioOption(raw: string | number | undefined): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Number(raw.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseBooleanEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "1" || trimmed === "true" || trimmed === "yes" || trimmed === "on") return true;
  if (trimmed === "0" || trimmed === "false" || trimmed === "no" || trimmed === "off") return false;
  return undefined;
}

function parseReadOnlyDirsEnv(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  return trimmed
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function resolveDefaultActivityStorePath(
  inputPath: string | null | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  if (inputPath !== undefined) {
    if (inputPath === null) return null;
    const trimmed = inputPath.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const envActivity = env["LITEMEM_ACTIVITY_STORE_PATH"];
  if (envActivity !== undefined) {
    const trimmed = envActivity.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const envDb = env["LITEMEM_DB_PATH"]?.trim();
  if (envDb && envDb !== ":memory:" && !envDb.startsWith("file:")) {
    return path.join(path.dirname(path.resolve(envDb)), "dsh-turn-activity.json");
  }
  if (Boolean(env["NODE_TEST_CONTEXT"]) || process.execArgv.includes("--test")) {
    return null;
  }
  return path.join(os.homedir(), ".litemem", "dsh-turn-activity.json");
}

export function resolveAdapterConfig(
  input: PartialLiteMemDshConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): LiteMemDshConfig {
  const envUrl = env["LITEMEM_URL"]?.trim();
  const envBootstrapMaxTokens = parsePositiveIntOption(env["LITEMEM_BOOTSTRAP_MAX_TOKENS"]);
  const envRecallMode = parseRecallModeEnv(env["LITEMEM_RECALL_MODE"]);
  const envRecallGateCandidateLimit = parsePositiveIntOption(
    env["LITEMEM_RECALL_GATE_CANDIDATE_LIMIT"],
  );
  const envRecallGateTimeoutMs = parsePositiveIntOption(
    env["LITEMEM_RECALL_GATE_TIMEOUT_MS"],
  );
  const envRecallGateProvider = env["LITEMEM_RECALL_GATE_PROVIDER"]?.trim();
  const envRecallGateModel = env["LITEMEM_RECALL_GATE_MODEL"]?.trim();
  const envRecallGateReasoningEffort = env["LITEMEM_RECALL_GATE_REASONING_EFFORT"]?.trim();
  const envSidecarMode = parseSidecarModeEnv(env["LITEMEM_SIDECAR_MODE"]);
  const envShadowProvider = env["LITEMEM_SHADOW_PROVIDER"]?.trim();
  const envShadowModel = env["LITEMEM_SHADOW_MODEL"]?.trim();
  const envShadowReasoningEffort = env["LITEMEM_SHADOW_REASONING_EFFORT"]?.trim();
  const envShadowMaxContextTokens = parsePositiveIntOption(
    env["LITEMEM_SHADOW_MAX_CONTEXT_TOKENS"],
  );
  const envShadowTriggerRatio = parseRatioOption(env["LITEMEM_SHADOW_COMPACTION_TRIGGER_RATIO"]);
  const envShadowTargetRatio = parseRatioOption(env["LITEMEM_SHADOW_COMPACTION_TARGET_RATIO"]);
  const envReadOnlyDirs = parseReadOnlyDirsEnv(env["LITEMEM_READ_ONLY_DIRS"]);
  const envEnableSessionSearch = parseBooleanEnv(env["LITEMEM_SESSION_SEARCH_ENABLED"]);
  const envEnableAutoConsolidation = parseBooleanEnv(env["LITEMEM_AUTO_CONSOLIDATION"]);
  const envConsolidateMinIntervalMs = parsePositiveIntOption(
    env["LITEMEM_CONSOLIDATE_MIN_INTERVAL_MS"],
  );
  const envConsolidateWeeklyIntervalMs = parsePositiveIntOption(
    env["LITEMEM_CONSOLIDATE_WEEKLY_INTERVAL_MS"],
  );
  const envConsolidateWriteThreshold = parsePositiveIntOption(
    env["LITEMEM_CONSOLIDATE_WRITE_THRESHOLD"],
  );
  const envConsolidateMaxClusters = parsePositiveIntOption(
    env["LITEMEM_CONSOLIDATE_MAX_CLUSTERS"],
  );
  const envConsolidateMaxDeletes = parsePositiveIntOption(
    env["LITEMEM_CONSOLIDATE_MAX_DELETES"],
  );
  const envConsolidateMaxWrites = parsePositiveIntOption(
    env["LITEMEM_CONSOLIDATE_MAX_WRITES"],
  );
  const envConsolidateTimeoutMs = parsePositiveIntOption(
    env["LITEMEM_CONSOLIDATE_TIMEOUT_MS"],
  );
  const envConsolidateReviewCooldownMs = parseNonNegativeIntOption(
    env["LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS"],
  );
  const resolvedSkillAssetsDir =
    input.skillAssetsDir !== undefined && input.skillAssetsDir.trim().length > 0
      ? input.skillAssetsDir.trim()
      : resolveDefaultSkillAssetsDir(env);
  const resolvedSessionsDir =
    input.sessionsDir !== undefined && input.sessionsDir.trim().length > 0
      ? input.sessionsDir.trim()
      : resolveDefaultSessionsDir(env);
  const resolvedSessionSearchDbPath =
    input.sessionSearchDbPath !== undefined && input.sessionSearchDbPath.trim().length > 0
      ? input.sessionSearchDbPath.trim()
      : resolveDefaultSessionSearchDbPath(env);
  const resolvedEnableSessionSearch =
    input.enableSessionSearch !== undefined
      ? Boolean(input.enableSessionSearch)
      : (envEnableSessionSearch ?? DEFAULT_LITEMEM_DSH_CONFIG.enableSessionSearch);
  const resolvedSessionSearchMaxTokens =
    parsePositiveIntOption(input.sessionSearchDefaultMaxTokens) ??
    DEFAULT_LITEMEM_DSH_CONFIG.sessionSearchDefaultMaxTokens;
  const resolvedSessionSearchSyncBudgetMs =
    typeof input.sessionSearchSyncBudgetMs === "number" &&
    Number.isFinite(input.sessionSearchSyncBudgetMs) &&
    input.sessionSearchSyncBudgetMs >= 0
      ? Math.floor(input.sessionSearchSyncBudgetMs)
      : DEFAULT_LITEMEM_DSH_CONFIG.sessionSearchSyncBudgetMs;

  const resolvedReadOnlyDirectories =
    input.readOnlyDirectories !== undefined
      ? [...input.readOnlyDirectories]
      : (envReadOnlyDirs ?? getDefaultReadOnlyDirectories(env));

  const resolvedMaxContextTokens =
    input.shadowMaxContextTokens !== undefined
      ? parsePositiveIntOption(input.shadowMaxContextTokens)
      : envShadowMaxContextTokens;
  const clampedRatios = clampCompactionRatios(
    input.shadowCompactionTriggerRatio ?? envShadowTriggerRatio,
    input.shadowCompactionTargetRatio ?? envShadowTargetRatio,
  );
  const resolvedActivityStorePath = resolveDefaultActivityStorePath(input.activityStorePath, env);
  const resolvedConsolidatorStatePath = resolveDefaultConsolidatorStatePath(
    input.consolidatorStatePath,
    env,
  );
  const resolvedEnableAutoConsolidation =
    input.enableAutoConsolidation !== undefined
      ? Boolean(input.enableAutoConsolidation)
      : (envEnableAutoConsolidation ?? DEFAULT_LITEMEM_DSH_CONFIG.enableAutoConsolidation);
  const resolvedConsolidateMinIntervalMs =
    typeof input.consolidateMinIntervalMs === "number" &&
    Number.isFinite(input.consolidateMinIntervalMs) &&
    input.consolidateMinIntervalMs >= 0
      ? Math.floor(input.consolidateMinIntervalMs)
      : (envConsolidateMinIntervalMs ?? DEFAULT_LITEMEM_DSH_CONFIG.consolidateMinIntervalMs);
  const resolvedConsolidateWeeklyIntervalMs =
    typeof input.consolidateWeeklyIntervalMs === "number" &&
    Number.isFinite(input.consolidateWeeklyIntervalMs) &&
    input.consolidateWeeklyIntervalMs >= 0
      ? Math.floor(input.consolidateWeeklyIntervalMs)
      : (envConsolidateWeeklyIntervalMs ?? DEFAULT_LITEMEM_DSH_CONFIG.consolidateWeeklyIntervalMs);
  const resolvedConsolidateWriteThreshold =
    parsePositiveIntOption(input.consolidateWriteThreshold) ??
    envConsolidateWriteThreshold ??
    DEFAULT_LITEMEM_DSH_CONFIG.consolidateWriteThreshold;
  const resolvedConsolidateMaxClusters =
    parsePositiveIntOption(input.consolidateMaxClustersPerRun) ??
    envConsolidateMaxClusters ??
    DEFAULT_LITEMEM_DSH_CONFIG.consolidateMaxClustersPerRun;
  const resolvedConsolidateMaxDeletes =
    typeof input.consolidateMaxDeletesPerRun === "number" &&
    Number.isFinite(input.consolidateMaxDeletesPerRun) &&
    input.consolidateMaxDeletesPerRun >= 0
      ? Math.floor(input.consolidateMaxDeletesPerRun)
      : (envConsolidateMaxDeletes ?? DEFAULT_LITEMEM_DSH_CONFIG.consolidateMaxDeletesPerRun);
  const resolvedConsolidateMaxWrites =
    parsePositiveIntOption(input.consolidateMaxWritesPerRun) ??
    envConsolidateMaxWrites ??
    DEFAULT_LITEMEM_DSH_CONFIG.consolidateMaxWritesPerRun;
  const resolvedConsolidateTimeoutMs = Math.min(
    MAX_CONSOLIDATE_TIMEOUT_MS,
    parsePositiveIntOption(input.consolidateTimeoutMs) ??
      envConsolidateTimeoutMs ??
      DEFAULT_LITEMEM_DSH_CONFIG.consolidateTimeoutMs,
  );
  const resolvedConsolidateReviewCooldownMs = Math.min(
    MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS,
    parseNonNegativeIntOption(input.consolidateReviewCooldownMs) ??
      envConsolidateReviewCooldownMs ??
      DEFAULT_LITEMEM_DSH_CONFIG.consolidateReviewCooldownMs,
  );

  const merged: LiteMemDshConfig = {
    ...DEFAULT_LITEMEM_DSH_CONFIG,
    ...(envUrl ? { baseUrl: envUrl } : {}),
    ...(envBootstrapMaxTokens !== undefined ? { bootstrapMaxTokens: envBootstrapMaxTokens } : {}),
    ...(envRecallMode ? { recallMode: envRecallMode } : {}),
    ...(envRecallGateCandidateLimit !== undefined
      ? { recallGateCandidateLimit: envRecallGateCandidateLimit }
      : {}),
    ...(envRecallGateTimeoutMs !== undefined
      ? { recallGateTimeoutMs: envRecallGateTimeoutMs }
      : {}),
    ...(envRecallGateProvider ? { recallGateProvider: envRecallGateProvider } : {}),
    ...(envRecallGateModel ? { recallGateModel: envRecallGateModel } : {}),
    ...(envRecallGateReasoningEffort
      ? { recallGateReasoningEffort: envRecallGateReasoningEffort }
      : {}),
    ...(envSidecarMode ? { sidecarMode: envSidecarMode } : {}),
    ...(envShadowProvider ? { shadowProvider: envShadowProvider } : {}),
    ...(envShadowModel ? { shadowModel: envShadowModel } : {}),
    ...(envShadowReasoningEffort ? { shadowReasoningEffort: envShadowReasoningEffort } : {}),
    ...input,
    recallMode:
      (input.recallMode !== undefined ? parseRecallModeEnv(input.recallMode) : undefined) ??
      envRecallMode ??
      DEFAULT_LITEMEM_DSH_CONFIG.recallMode,
    recallGateCandidateLimit:
      parsePositiveIntOption(input.recallGateCandidateLimit) ??
      envRecallGateCandidateLimit ??
      DEFAULT_LITEMEM_DSH_CONFIG.recallGateCandidateLimit,
    recallGateTimeoutMs:
      parsePositiveIntOption(input.recallGateTimeoutMs) ??
      envRecallGateTimeoutMs ??
      DEFAULT_LITEMEM_DSH_CONFIG.recallGateTimeoutMs,
    enableReminder: input.enableReminder ?? parseBooleanEnv(env["LITEMEM_REMINDER_ENABLED"]) ??
      DEFAULT_LITEMEM_DSH_CONFIG.enableReminder,
    reminderTimeoutMs: parsePositiveIntOption(input.reminderTimeoutMs) ??
      parsePositiveIntOption(env["LITEMEM_REMINDER_TIMEOUT_MS"]) ?? DEFAULT_LITEMEM_DSH_CONFIG.reminderTimeoutMs,
    reminderMaxContinuations: parseNonNegativeIntOption(input.reminderMaxContinuations) ??
      parseNonNegativeIntOption(env["LITEMEM_REMINDER_MAX_CONTINUATIONS"]) ??
      DEFAULT_LITEMEM_DSH_CONFIG.reminderMaxContinuations,
    readOnlyDirectories: resolvedReadOnlyDirectories,
    shadowCompactionTriggerRatio: clampedRatios.triggerRatio,
    shadowCompactionTargetRatio: clampedRatios.targetRatio,
    activityStorePath: resolvedActivityStorePath,
    enableSessionSearch: resolvedEnableSessionSearch,
    skillAssetsDir: resolvedSkillAssetsDir,
    sessionsDir: resolvedSessionsDir,
    sessionSearchDbPath: resolvedSessionSearchDbPath,
    sessionSearchDefaultMaxTokens: resolvedSessionSearchMaxTokens,
    sessionSearchSyncBudgetMs: resolvedSessionSearchSyncBudgetMs,
    enableAutoConsolidation: resolvedEnableAutoConsolidation,
    consolidatorStatePath: resolvedConsolidatorStatePath,
    consolidateMinIntervalMs: resolvedConsolidateMinIntervalMs,
    consolidateWeeklyIntervalMs: resolvedConsolidateWeeklyIntervalMs,
    consolidateWriteThreshold: resolvedConsolidateWriteThreshold,
    consolidateMaxClustersPerRun: resolvedConsolidateMaxClusters,
    consolidateMaxDeletesPerRun: resolvedConsolidateMaxDeletes,
    consolidateMaxWritesPerRun: resolvedConsolidateMaxWrites,
    consolidateTimeoutMs: resolvedConsolidateTimeoutMs,
    consolidateReviewCooldownMs: resolvedConsolidateReviewCooldownMs,
    allowAutoConsolidationInTests: Boolean(input.allowAutoConsolidationInTests),
    // Always enforce Step 0 KV-Cache probe finding for Fork mode: never downgrade fork reasoning effort.
    forkReasoningPolicy: "inherit_main_effort",
  };

  if (resolvedMaxContextTokens !== undefined) {
    merged.shadowMaxContextTokens = resolvedMaxContextTokens;
  } else {
    delete merged.shadowMaxContextTokens;
  }

  return merged;
}

interface MutableTurnActivityRecord {
  turn: number;
  reads: TurnReadActivityItem[];
  writes: TurnWriteActivityItem[];
  reminders: TurnReminderActivityItem[];
  updatedAt: number;
}

interface SessionActivityRecord {
  turns: Map<number, MutableTurnActivityRecord>;
  updatedAt: number;
  hydrated: boolean;
}

interface PersistedSessionTurnWrites {
  turn: number;
  updatedAt: number;
  writes: TurnWriteActivityItem[];
}

interface PersistedActivityStoreFile {
  version: 1;
  sessions: Record<
    string,
    {
      updatedAt: number;
      turns: PersistedSessionTurnWrites[];
    }
  >;
}

interface SessionActivitySseEvent {
  readonly type: "activity";
  readonly sessionId: string;
  readonly turn: number;
  readonly updatedAt: number;
}

const MAX_TRACKED_ACTIVITY_SESSIONS = 64;
const MAX_TRACKED_ACTIVITY_TURNS = 200;
const MAX_TRACKED_ITEMS_PER_TURN = 50;
const SSE_KEEPALIVE_MS = 25_000;
const TEXT_ENCODER = new TextEncoder();
let persistWriteSeq = 0;

function readPersistedActivityFile(filePath: string): PersistedActivityStoreFile | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedActivityStoreFile>;
    if (parsed?.version !== 1 || !parsed.sessions || typeof parsed.sessions !== "object") {
      return null;
    }
    return { version: 1, sessions: parsed.sessions };
  } catch {
    return null;
  }
}

function writePersistedActivityFile(filePath: string, data: PersistedActivityStoreFile): void {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${++persistWriteSeq}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Strictly best-effort: unwritable or read-only filesystems must never break runtime.
  }
}

const ALLOWED_MEMORY_KINDS = new Set<MemoryKind>(["preference", "experience", "fact", "skill"]);
const PATCH_MEMORY_ALLOWED_KEYS = new Set([
  "id",
  "title",
  "content",
  "kind",
  "scope",
  "applies_when",
  "keywords",
  "pinned",
  "expected_updated_at",
  "reason",
  "sessionId",
]);
const DELETE_MEMORY_ALLOWED_KEYS = new Set([
  "id",
  "expected_updated_at",
  "reason",
  "sessionId",
]);
const MAX_MEMORY_ID_LENGTH = 256;

function parseStrictMemoryId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_MEMORY_ID_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  return trimmed;
}

async function readOptionalJsonObjectBody(
  request: Request,
  required: boolean,
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; status: number; error: string; message: string }
> {
  let raw: string;
  try {
    raw = (await request.text()).trim();
  } catch {
    return { ok: false, status: 400, error: "BAD_REQUEST", message: "Failed to read request body" };
  }
  if (raw.length === 0) {
    if (required) {
      return { ok: false, status: 400, error: "BAD_REQUEST", message: "Expected JSON object body" };
    }
    return { ok: true, value: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, status: 400, error: "BAD_REQUEST", message: "Malformed JSON body" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "BAD_REQUEST", message: "Expected JSON object body" };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function jsonHttpResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(extraHeaders ?? {}),
    },
  });
}

function summarizeSearchQuery(params: SearchParams): string | undefined {
  if (typeof params.query === "string" && params.query.trim().length > 0) {
    return params.query.trim();
  }
  if (Array.isArray(params.queries)) {
    const parts = params.queries
      .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
      .map((q) => q.trim());
    if (parts.length > 0) return parts.join(" · ");
  }
  return undefined;
}

function normalizeRetrievalChannels(raw: unknown): Array<"bm25" | "vector"> | undefined {
  if (!Array.isArray(raw)) return undefined;
  let hasBm25 = false;
  let hasVector = false;
  for (const ch of raw) {
    if (ch === "bm25") hasBm25 = true;
    else if (ch === "vector") hasVector = true;
  }
  const out: Array<"bm25" | "vector"> = [];
  if (hasBm25) out.push("bm25");
  if (hasVector) out.push("vector");
  return out.length > 0 ? out : undefined;
}

function bootstrapToReadItems(resp: BootstrapResponse, nowMs: number): TurnReadActivityItem[] {
  const items: TurnReadActivityItem[] = [];
  for (const pref of resp.preferences) {
    items.push({
      source: "bootstrap",
      id: pref.id,
      kind: pref.kind,
      scope: pref.scope,
      title: pref.title,
      ...(pref.applies_when.trim().length > 0 ? { appliesWhen: pref.applies_when } : {}),
      content: pref.content,
      isTitleMap: false,
      timestamp: nowMs,
    });
  }
  for (const entry of resp.title_map) {
    items.push({
      source: "bootstrap",
      id: entry.id,
      kind: entry.kind,
      scope: entry.scope,
      title: entry.title,
      ...(entry.applies_when.trim().length > 0 ? { appliesWhen: entry.applies_when } : {}),
      isTitleMap: true,
      timestamp: nowMs,
    });
  }
  return items;
}

interface SessionRuntimeState {
  readonly sessionId: string;
  agent?: DshAgentLike;
  session: DshSessionLike;
  scope: string;
  readOnly: boolean;
  turnEpoch: number;
  lastSeenTurnNumber: number | null;
  turnAbortController: AbortController;
  activeReply?: AbortController;
  reminderContinuations: number;
  activeWatcherAbortController: AbortController | null;
  stepsSinceLastWatch: number;
  recentSuccessfulTools: Set<string>;
  callIdToToolName: Map<string, string>;
  pendingToolBatchCallIds: Set<string>;
  deferredWatcherTrigger: { failedTool?: { name: string; errorSummary: string } } | null;
  countedUserMessageIds: Set<string>;
  pendingBootstrapText: string | null;
  pendingBootstrapReadItems: TurnReadActivityItem[] | null;
  pendingWatcherInjection: ReadWatcherResult | null;
  lastMainRequestSnapshot: ForkRequestSnapshot | null;
  inFlightWatchers: Set<Promise<void>>;
  shadowSession: ParallelShadowSession;
  writeExtractor: SessionWriteExtractor;
  disposed: boolean;
}

function hasAllUnifiedLiteMemTools(tools: readonly DshToolSchema[] | undefined): boolean {
  if (!Array.isArray(tools) || tools.length < LITEMEM_TOOL_NAMES.length) return false;
  const names = new Set(tools.map((t) => t?.name));
  for (const required of LITEMEM_TOOL_NAMES) {
    if (!names.has(required)) return false;
  }
  return true;
}

function extractToolErrorSummary(eventData: Record<string, unknown> | undefined): string {
  const errObj =
    eventData?.["error"] && typeof eventData["error"] === "object"
      ? (eventData["error"] as Record<string, unknown>)
      : null;
  if (typeof errObj?.["reason"] === "string" && errObj["reason"].trim().length > 0) {
    return errObj["reason"].trim();
  }
  if (typeof errObj?.["code"] === "string" && errObj["code"].trim().length > 0) {
    return errObj["code"].trim();
  }
  const msg = eventData?.["message"] as DshMessage | undefined;
  if (msg) {
    const text = messageText(msg).trim();
    if (text.length > 0) return text.slice(0, 240);
  }
  return "tool execution failed";
}

function compareToolNameCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function projectToolSchemas(ctx: DshContextLike, scope?: unknown): DshToolSchema[] {
  const all = scope !== undefined ? (ctx.tools?.getAll?.(scope) ?? []) : (ctx.tools?.getAll?.() ?? []);
  const schemas = all.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    ...(t.deferLoading ? { deferLoading: true as const } : {}),
  }));
  const systemPrompt = ctx.get?.("systemPrompt") as
    | { toolOrder?(): readonly string[] | undefined }
    | undefined;
  const toolOrder = systemPrompt?.toolOrder?.();
  if (!Array.isArray(toolOrder) || toolOrder.length === 0) {
    return schemas.sort((a, b) => compareToolNameCodeUnit(a.name, b.name));
  }
  const listed = new Set(toolOrder);
  const rest = schemas
    .filter((t) => !listed.has(t.name))
    .sort((a, b) => compareToolNameCodeUnit(a.name, b.name));
  return toolOrder.flatMap((name) =>
    name === "<unlisted-tools>" ? rest : schemas.filter((t) => t.name === name),
  );
}

/**
 * Core LiteMem DSH Adapter Runtime.
 * Implements DESIGN.md §4 (Unified 5 tools + Single-Writer interception + 3-layer Read Path +
 * Fork Read Watcher + Fork Write Extractor) while strictly obeying Step 0 KV-Cache probe rules.
 */
export class LiteMemDshAdapter {
  readonly config: LiteMemDshConfig;
  readonly client: LiteMemClient;
  private readonly ctx: DshContextLike;
  private readonly sessions = new Map<string, SessionRuntimeState>();
  private readonly sessionActivity = new Map<string, SessionActivityRecord>();
  private readonly activitySseSubscribers = new Map<
    string,
    Set<(event: SessionActivitySseEvent) => void>
  >();
  private readonly activeSseCleanups = new Set<() => void>();
  private readonly disposers: Array<() => void | Promise<void>> = [];
  private readonly consolidator: GlobalConsolidator;
  private lastCapturedRoute: ConsolidatorLlmRoute | null = null;
  private lastCapturedLlm: DshLlmLike | null = null;
  private sessionSearchIndex: SessionSearchIndex | null = null;
  private mounted = false;
  private disposing = false;

  constructor(ctx: DshContextLike, input: PartialLiteMemDshConfig = {}, client?: LiteMemClient) {
    this.ctx = ctx;
    this.config = resolveAdapterConfig(input);
    this.client =
      client ??
      new LiteMemClient({
        baseUrl: this.config.baseUrl,
        timeoutMs: this.config.httpTimeoutMs,
      });
    this.consolidator = new GlobalConsolidator({
      client: this.client,
      statePath: this.config.consolidatorStatePath,
      skillAssetsDir: this.config.skillAssetsDir,
      enableAutoConsolidation: this.config.enableAutoConsolidation,
      minIntervalMs: this.config.consolidateMinIntervalMs,
      weeklyIntervalMs: this.config.consolidateWeeklyIntervalMs,
      writeThreshold: this.config.consolidateWriteThreshold,
      maxClustersPerRun: this.config.consolidateMaxClustersPerRun,
      maxDeletesPerRun: this.config.consolidateMaxDeletesPerRun,
      maxWritesPerRun: this.config.consolidateMaxWritesPerRun,
      timeoutMs: this.config.consolidateTimeoutMs,
      reviewCooldownMs: this.config.consolidateReviewCooldownMs,
      writerLeaseTtlMs: this.config.writerLeaseTtlMs,
      writerLeaseWaitMs: this.config.writerLeaseWaitMs,
      now: this.config.now,
      log: (msg) => this.log(msg),
    });
  }

  private log(message: string): void {
    this.ctx.logger?.debug?.(`[litemem:dsh] ${message}`);
  }

  private shouldSkipSession(session: DshSessionLike | undefined): boolean {
    if (!session) return true;
    return this.config.skipSubagentSessions && session.header?.origin === "subagent";
  }

  private isReadOnlySession(session: DshSessionLike | undefined): boolean {
    if (!session) return false;
    return this.sessions.get(session.id)?.readOnly ??
      isReadOnlyDirectory(session.header?.cwd, this.config.readOnlyDirectories);
  }

  /** Inspect per-session state (for diagnostics & isolated verification). */
  getSessionState(sessionId: string): {
    scope: string;
    readOnly: boolean;
    turnEpoch: number;
    stepsSinceLastWatch: number;
    recentSuccessfulTools: string[];
    hasPendingBootstrap: boolean;
    hasPendingWatcherInjection: boolean;
    hasMainRequestSnapshot: boolean;
    shadowSession: ReturnType<ParallelShadowSession["getState"]>;
    writeExtractor: ReturnType<SessionWriteExtractor["getState"]>;
  } | null {
    const st = this.sessions.get(sessionId);
    if (!st) return null;
    return {
      scope: st.scope,
      readOnly: st.readOnly,
      turnEpoch: st.turnEpoch,
      stepsSinceLastWatch: st.stepsSinceLastWatch,
      recentSuccessfulTools: [...st.recentSuccessfulTools],
      hasPendingBootstrap: st.pendingBootstrapText !== null,
      hasPendingWatcherInjection: st.pendingWatcherInjection !== null,
      hasMainRequestSnapshot: st.lastMainRequestSnapshot !== null,
      shadowSession: st.shadowSession.getState(),
      writeExtractor: st.writeExtractor.getState(),
    };
  }

  /** Access the per-session ParallelShadowSession (for diagnostics & tests). */
  getShadowSession(sessionId: string): ParallelShadowSession | null {
    return this.sessions.get(sessionId)?.shadowSession ?? null;
  }

  /** Access the isolated read-only SessionSearchIndex (for diagnostics & tests). */
  getSessionSearchIndex(): SessionSearchIndex | null {
    return this.sessionSearchIndex;
  }

  /** Inspect persisted/in-memory GlobalConsolidator state (for diagnostics & tests). */
  getConsolidatorState(): ConsolidatorState {
    return this.consolidator.getState();
  }

  private resolveConsolidationLlmAndRoute(options: {
    sessionId?: string;
    llm?: DshLlmLike;
    route?: ConsolidatorLlmRoute;
  } = {}): { llm?: DshLlmLike; route?: ConsolidatorLlmRoute } {
    let llm = options.llm;
    let route = options.route;

    const extractRouteFromState = (st: SessionRuntimeState): ConsolidatorLlmRoute | undefined => {
      const snap = this.resolveForkSnapshot(st);
      if (!snap?.provider || !snap?.model) return undefined;
      return {
        provider: snap.provider,
        model: snap.model,
        ...(snap.reasoningEffort !== undefined ? { reasoningEffort: snap.reasoningEffort } : {}),
        ...(snap.temperature !== undefined ? { temperature: snap.temperature } : {}),
        ...(snap.maxTokens !== undefined ? { maxTokens: snap.maxTokens } : {}),
      };
    };

    if ((!llm || !route) && options.sessionId) {
      const st = this.sessions.get(options.sessionId);
      if (st) {
        llm = llm ?? this.resolveLlm(st);
        route = route ?? extractRouteFromState(st);
      }
    }

    if (!llm || !route) {
      for (const st of this.sessions.values()) {
        if (st.disposed || st.readOnly || this.shouldSkipSession(st.session)) continue;
        llm = llm ?? this.resolveLlm(st);
        route = route ?? extractRouteFromState(st);
        if (llm && route) break;
      }
    }

    if (!llm) {
      llm = this.lastCapturedLlm ?? undefined;
    }
    if (!llm) {
      try {
        llm = this.ctx.llm;
      } catch {
        // Cordis strict service proxy may throw if `llm` is not declared on this fiber; fall back to ctx.get("llm").
      }
    }
    if (!llm) {
      try {
        const ctxLlm = this.ctx.get?.("llm") as DshLlmLike | undefined;
        if (ctxLlm && typeof ctxLlm.stream === "function") {
          llm = ctxLlm;
        }
      } catch {
        // Ignore unavailable Cordis llm service lookup.
      }
    }

    route = route ?? this.lastCapturedRoute ?? undefined;
    if (!route) {
      try {
        const defaultModelSvc = this.ctx.get?.("agentDefaultModel") as
          | {
              currentSelection?():
                | { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
                | undefined;
            }
          | undefined;
        const selection = defaultModelSvc?.currentSelection?.();
        const provider = typeof selection?.provider === "string" ? selection.provider.trim() : "";
        const model = typeof selection?.model === "string" ? selection.model.trim() : "";
        const reasoningEffort =
          typeof selection?.reasoningEffort === "string" && selection.reasoningEffort.trim()
            ? selection.reasoningEffort.trim()
            : undefined;
        if (provider && model) {
          route = {
            provider,
            model,
            ...(reasoningEffort ? { reasoningEffort } : {}),
          };
        }
      } catch {
        // Ignore unavailable or throwing agentDefaultModel service.
      }
    }

    return { llm, route };
  }

  /**
   * Explicitly run the autonomous global consolidator (used by tests or manual triggers).
   * Resolves active LLM + model route from explicit options, target session, active non-readonly
   * sessions, last captured Main AgentLoop route, or cold-start `agentDefaultModel` fallback.
   */
  async runConsolidationNow(options: {
    sessionId?: string;
    llm?: DshLlmLike;
    route?: ConsolidatorLlmRoute;
    trigger?: ConsolidatorTrigger;
    signal?: AbortSignal;
  } = {}): Promise<ConsolidatorRunSummary> {
    const { llm, route } = this.resolveConsolidationLlmAndRoute(options);

    return this.consolidator.run({
      llm,
      route,
      trigger: options.trigger ?? "manual",
      signal: options.signal,
    });
  }

  /**
   * Fire-and-forget manual consolidation trigger exposed via the decoupled Cordis
   * `litememConsolidator` service. Detached from any HTTP request AbortSignal so browser
   * navigation/refresh never cancels an active run, while still aborting cleanly on `dispose()`.
   */
  triggerManualConsolidation(): ManualConsolidationTriggerResult {
    if (this.disposing || !this.mounted) {
      return {
        accepted: false,
        alreadyRunning: false,
        running: false,
        startedAt: null,
        error: "ADAPTER_DISPOSED",
        message: "LiteMem adapter is not active",
      };
    }

    if (this.consolidator.isRunning()) {
      return {
        accepted: false,
        alreadyRunning: true,
        running: true,
        startedAt: this.consolidator.getActiveStartedAt(),
      };
    }

    const { llm, route } = this.resolveConsolidationLlmAndRoute({});
    if (!llm || !route?.provider || !route?.model) {
      return {
        accepted: false,
        alreadyRunning: false,
        running: false,
        startedAt: null,
        error: "NO_LLM_ROUTE",
        message: "No active LLM service or model route available for consolidation",
      };
    }

    void this.consolidator
      .run({ llm, route, trigger: "manual" })
      .catch((err) => {
        this.log(
          `manual consolidation error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });

    return {
      accepted: true,
      alreadyRunning: false,
      running: true,
      startedAt: this.consolidator.getActiveStartedAt(),
    };
  }

  private maybeTriggerAutoConsolidation(st: SessionRuntimeState): void {
    if (this.disposing || st.readOnly || this.shouldSkipSession(st.session)) return;
    const inTestRunner =
      Boolean(process.env["NODE_TEST_CONTEXT"]) || process.execArgv.includes("--test");
    if (inTestRunner && !this.config.allowAutoConsolidationInTests) {
      return;
    }
    const trigger = this.consolidator.shouldAutoTrigger(this.config.now());
    if (!trigger) return;

    const snap = this.resolveForkSnapshot(st);
    const route: ConsolidatorLlmRoute | undefined =
      snap?.provider && snap?.model
        ? {
            provider: snap.provider,
            model: snap.model,
            ...(snap.reasoningEffort !== undefined ? { reasoningEffort: snap.reasoningEffort } : {}),
            ...(snap.temperature !== undefined ? { temperature: snap.temperature } : {}),
            ...(snap.maxTokens !== undefined ? { maxTokens: snap.maxTokens } : {}),
          }
        : (this.lastCapturedRoute ?? undefined);
    const llm = this.resolveLlm(st) ?? this.lastCapturedLlm ?? this.ctx.llm;

    void this.consolidator
      .run({ llm, route, trigger })
      .catch((err) => {
        this.log(
          `background consolidator error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  /**
   * Lazily hydrate out-of-band persisted per-turn write attributions for `sessionId`
   * after a DSH Host restart or LRU eviction, without duplicating any writes already
   * in memory. Hydration state lives strictly on the bounded resident LRU record so
   * evicted sessions always re-hydrate cleanly on next access with bounded memory.
   */
  private hydratePersistedSessionActivity(sessionId: string): void {
    const storePath = this.config.activityStorePath;
    if (!storePath || !sessionId) return;

    const existing = this.sessionActivity.get(sessionId);
    if (existing?.hydrated) {
      // Refresh LRU position on cache hit
      this.sessionActivity.delete(sessionId);
      this.sessionActivity.set(sessionId, existing);
      return;
    }

    const file = readPersistedActivityFile(storePath);
    const saved = file?.sessions?.[sessionId];
    if (!saved || !Array.isArray(saved.turns)) {
      if (existing) {
        existing.hydrated = true;
      }
      return;
    }

    for (const savedTurn of saved.turns) {
      if (
        !savedTurn ||
        typeof savedTurn.turn !== "number" ||
        savedTurn.turn < 1 ||
        !Array.isArray(savedTurn.writes) ||
        savedTurn.writes.length === 0
      ) {
        continue;
      }
      const turnRec = this.ensureTurnActivity(
        sessionId,
        savedTurn.turn,
        typeof savedTurn.updatedAt === "number" ? savedTurn.updatedAt : saved.updatedAt || 0,
      );
      for (const w of savedTurn.writes) {
        if (!w || typeof w.id !== "string" || typeof w.action !== "string") continue;
        const alreadyPresent = turnRec.writes.some((existingWrite) =>
          typeof existingWrite.revisionId === "number" && typeof w.revisionId === "number"
            ? existingWrite.revisionId === w.revisionId
            : existingWrite.action === w.action &&
              existingWrite.id === w.id &&
              existingWrite.timestamp === w.timestamp,
        );
        if (!alreadyPresent) {
          if (turnRec.writes.length >= MAX_TRACKED_ITEMS_PER_TURN) {
            turnRec.writes.shift();
          }
          turnRec.writes.push({ ...w });
        }
      }
    }

    const hydratedRec = this.sessionActivity.get(sessionId);
    if (hydratedRec) {
      hydratedRec.hydrated = true;
    }
  }

  /**
   * Persist out-of-band per-turn write attributions (`sessionId -> turn -> writes[]`
   * with exact `revisionId` and `triggerReason`) so DSH Host restarts preserve exact
   * per-turn write attribution with zero LLM message mutation.
   */
  private persistSessionTurnWrites(sessionId: string): void {
    const storePath = this.config.activityStorePath;
    if (!storePath || !sessionId) return;
    const rec = this.sessionActivity.get(sessionId);
    if (!rec) return;

    const persistedTurns: PersistedSessionTurnWrites[] = [];
    for (const turnNum of [...rec.turns.keys()].sort((a, b) => a - b)) {
      const t = rec.turns.get(turnNum);
      if (!t || t.writes.length === 0) continue;
      persistedTurns.push({
        turn: t.turn,
        updatedAt: t.updatedAt,
        writes: t.writes.map((w) => ({ ...w })),
      });
    }
    if (persistedTurns.length === 0) return;

    const current: PersistedActivityStoreFile = readPersistedActivityFile(storePath) ?? {
      version: 1,
      sessions: {},
    };
    current.sessions[sessionId] = {
      updatedAt: rec.updatedAt,
      turns: persistedTurns.slice(-MAX_TRACKED_ACTIVITY_TURNS),
    };

    // Enforce bounded session count on disk (keep newest MAX_TRACKED_ACTIVITY_SESSIONS)
    const entries = Object.entries(current.sessions);
    if (entries.length > MAX_TRACKED_ACTIVITY_SESSIONS) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
      current.sessions = Object.fromEntries(entries.slice(0, MAX_TRACKED_ACTIVITY_SESSIONS));
    }

    writePersistedActivityFile(storePath, current);
  }

  private emitSessionActivityEvent(sessionId: string, turn: number, updatedAt: number): void {
    const listeners = this.activitySseSubscribers.get(sessionId);
    if (!listeners || listeners.size === 0) return;
    const event: SessionActivitySseEvent = {
      type: "activity",
      sessionId,
      turn,
      updatedAt,
    };
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Ignore broken listener; stream cleanup will detach it.
      }
    }
  }

  /**
   * Read per-turn memory read/write activity for a DSH session, merging exact
   * live/persisted per-turn attributions with point-in-time LiteMem
   * `GET /v1/revisions?source_session=<id>` matched strictly by exact `revision_id`
   * (zero FIFO or `action:id` guessing).
   */
  async getSessionActivity(
    sessionId: string,
    options: { includeRevisionsFallback?: boolean; limit?: number; signal?: AbortSignal } = {},
  ): Promise<SessionMemoryActivityResponse> {
    const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
    const now = this.config.now();
    if (trimmed.length > 0) {
      this.hydratePersistedSessionActivity(trimmed);
    }
    const record = trimmed.length > 0 ? this.sessionActivity.get(trimmed) : undefined;
    const includeFallback = options.includeRevisionsFallback !== false;

    const clonedTurns: Array<{
      turn: number;
      reads: TurnReadActivityItem[];
      writes: TurnWriteActivityItem[];
      reminders?: TurnReminderActivityItem[];
      updatedAt: number;
    }> = [];
    if (record) {
      const sortedTurnKeys = [...record.turns.keys()].sort((a, b) => a - b);
      for (const turnNum of sortedTurnKeys) {
        const entry = record.turns.get(turnNum);
        if (!entry) continue;
        clonedTurns.push({
          turn: entry.turn,
          reads: entry.reads.map((r) => ({
            ...r,
            ...(r.channels ? { channels: [...r.channels] } : {}),
          })),
          writes: entry.writes.map((w) => ({ ...w })),
          ...(entry.reminders.length > 0
            ? { reminders: entry.reminders.map((item) => ({ ...item })) }
            : {}),
          updatedAt: entry.updatedAt,
        });
      }
    }

    const unattributedWrites: TurnWriteActivityItem[] = [];

    if (includeFallback && trimmed.length > 0) {
      let revisions: SessionRevisionItem[] = [];
      try {
        const revRes = await this.client.listSessionRevisions(
          { source_session: trimmed, limit: options.limit ?? 200 },
          options.signal,
        );
        if (Array.isArray(revRes?.items)) {
          revisions = revRes.items;
        }
      } catch (err) {
        this.log(
          `listSessionRevisions fallback skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (revisions.length > 0) {
        // Strict exact revisionId matching ONLY (zero FIFO or action:id guessing).
        const liveByRevisionId = new Map<
          number,
          { turnObj: (typeof clonedTurns)[number]; index: number }
        >();
        for (const turnObj of clonedTurns) {
          for (let i = 0; i < turnObj.writes.length; i++) {
            const w = turnObj.writes[i]!;
            if (typeof w.revisionId === "number") {
              liveByRevisionId.set(w.revisionId, { turnObj, index: i });
            }
          }
        }

        const enrichMatched = (
          matched: { turnObj: (typeof clonedTurns)[number]; index: number },
          rev: SessionRevisionItem,
        ): void => {
          const current = matched.turnObj.writes[matched.index]!;
          matched.turnObj.writes[matched.index] = {
            ...current,
            revisionId: rev.revision_id,
            ...(current.kind === undefined && rev.kind !== null ? { kind: rev.kind } : {}),
            ...(current.scope === undefined && rev.scope !== null ? { scope: rev.scope } : {}),
            ...(current.title === undefined && rev.title !== null ? { title: rev.title } : {}),
            ...(current.content === undefined && rev.content !== null ? { content: rev.content } : {}),
            ...(current.reason === undefined && rev.reason !== null ? { reason: rev.reason } : {}),
          };
        };

        for (const rev of revisions) {
          const exactMatch = liveByRevisionId.get(rev.revision_id);
          if (exactMatch) {
            enrichMatched(exactMatch, rev);
            continue;
          }

          unattributedWrites.push({
            triggerReason: "revision",
            action: rev.action,
            id: rev.memory_id,
            revisionId: rev.revision_id,
            ...(rev.kind !== null ? { kind: rev.kind } : {}),
            ...(rev.scope !== null ? { scope: rev.scope } : {}),
            ...(rev.title !== null ? { title: rev.title } : {}),
            ...(rev.content !== null ? { content: rev.content } : {}),
            ...(rev.reason !== null ? { reason: rev.reason } : {}),
            timestamp: rev.created_at,
          });
        }
      }
    }

    let latestUpdatedAt = record?.updatedAt ?? 0;
    for (const w of unattributedWrites) {
      if (w.timestamp > latestUpdatedAt) latestUpdatedAt = w.timestamp;
    }

    const turns: TurnMemoryActivity[] = clonedTurns.filter(
      (t) => t.reads.length > 0 || t.writes.length > 0 || (t.reminders?.length ?? 0) > 0,
    );

    const live = this.sessions.get(trimmed);
    return {
      ok: true,
      sessionId: trimmed,
      ...(live && !live.disposed && live.session.header?.origin !== "subagent"
        ? { readOnly: live.readOnly }
        : {}),
      turns,
      unattributedWrites,
      updatedAt: latestUpdatedAt > 0 ? latestUpdatedAt : now,
    };
  }

  private handleSessionActivityStreamRequest(request: Request): Response {
    const url = new URL(request.url, "http://localhost");
    const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
    if (sessionId.length === 0) {
      return jsonHttpResponse(400, {
        ok: false,
        error: "sessionId query parameter is required",
      });
    }

    let cleanup: () => void = () => {};

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let closed = false;
        let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

        const enqueueChunk = (chunk: string): boolean => {
          if (closed) return false;
          try {
            controller.enqueue(TEXT_ENCODER.encode(chunk));
            return true;
          } catch {
            cleanup();
            return false;
          }
        };

        const listener = (ev: SessionActivitySseEvent): void => {
          enqueueChunk(`event: activity\ndata: ${JSON.stringify(ev)}\n\n`);
        };

        cleanup = () => {
          if (closed) return;
          closed = true;
          if (keepaliveTimer !== null) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
          }
          request.signal?.removeEventListener("abort", cleanup);
          this.activeSseCleanups.delete(cleanup);
          const set = this.activitySseSubscribers.get(sessionId);
          if (set) {
            set.delete(listener);
            if (set.size === 0) {
              this.activitySseSubscribers.delete(sessionId);
            }
          }
          try {
            controller.close();
          } catch {
            // Stream may already be closed/cancelled.
          }
        };

        if (request.signal?.aborted) {
          cleanup();
          return;
        }

        let set = this.activitySseSubscribers.get(sessionId);
        if (!set) {
          set = new Set();
          this.activitySseSubscribers.set(sessionId, set);
        }
        set.add(listener);
        this.activeSseCleanups.add(cleanup);
        request.signal?.addEventListener("abort", cleanup, { once: true });

        if (!enqueueChunk(`event: ready\ndata: ${JSON.stringify({ sessionId })}\n\n`)) {
          return;
        }

        keepaliveTimer = setInterval(() => {
          enqueueChunk(": ping\n\n");
        }, SSE_KEEPALIVE_MS);
        keepaliveTimer.unref?.();
      },
      cancel: () => {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  }

  private async handleSessionActivityRequest(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url, "http://localhost");
      const sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
      if (sessionId.length === 0) {
        return jsonHttpResponse(400, {
          ok: false,
          error: "sessionId query parameter is required",
        });
      }
      if (request.method === "PATCH") {
        const body = await readOptionalJsonObjectBody(request, true);
        if (!body.ok || body.value.readOnly !== false) {
          return jsonHttpResponse(400, { ok: false, error: "Expected readOnly=false" });
        }
        const st = this.sessions.get(sessionId);
        if (!st || st.disposed || this.disposing || st.session.header?.origin === "subagent") {
          return jsonHttpResponse(404, { ok: false, error: "No active main session" });
        }
        if (st.readOnly) {
          // Start at the current boundary. Retried requests must never skip new messages.
          const count = st.session.deriveMessages().length;
          st.writeExtractor.seedResumedCursor(count, st.session.seq ?? count);
          st.readOnly = false;
          this.markPendingBoundary(st);
          this.emitSessionActivityEvent(sessionId, 0, this.config.now());
        }
        return jsonHttpResponse(200, { ok: true, sessionId, readOnly: false });
      }
      const rawLimit = url.searchParams.get("limit");
      let limit = 200;
      if (rawLimit !== null && rawLimit.trim().length > 0) {
        const parsed = Number(rawLimit.trim());
        if (!Number.isInteger(parsed) || parsed < 1) {
          return jsonHttpResponse(400, {
            ok: false,
            error: "limit must be a positive integer",
          });
        }
        limit = Math.min(500, parsed);
      }
      const payload = await this.getSessionActivity(sessionId, {
        includeRevisionsFallback: true,
        limit,
        signal: request.signal,
      });
      return jsonHttpResponse(200, payload);
    } catch (err) {
      return jsonHttpResponse(500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private memoryItemErrorResponse(err: unknown): Response {
    if (err instanceof LiteMemClientError) {
      const status =
        typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 600
          ? err.statusCode
          : err.code === "ABORTED"
            ? 499
            : 502;
      return jsonHttpResponse(status, {
        ok: false,
        error: err.code,
        message: err.message,
        ...(err.details ?? {}),
      });
    }
    return jsonHttpResponse(502, {
      ok: false,
      error: "UPSTREAM_ERROR",
      message: "Failed to communicate with LiteMem service",
    });
  }

  /**
   * User-initiated out-of-band Memory CRUD endpoint (`GET` / `PATCH` / `DELETE`
   * `/api/local/litemem-memory/memory`).
   * Strictly 0 KV-cache impact: NEVER mutates LLM conversation `messages[]`.
   * Lockless user edits rely on `expected_updated_at` CAS and preserve `409 CONFLICT`
   * with the latest `current` record on concurrent modification.
   */
  private async handleMemoryItemRequest(request: Request): Promise<Response> {
    const method = (request.method || "GET").toUpperCase();
    const url = new URL(request.url, "http://localhost");

    try {
      if (method === "GET") {
        const id = parseStrictMemoryId(url.searchParams.get("id"));
        if (!id) {
          return jsonHttpResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: "Valid id query parameter is required",
          });
        }
        const res = await this.client.getMemory(id, request.signal);
        return jsonHttpResponse(200, { ok: true, memory: res.memory });
      }

      if (method === "PATCH") {
        const parsed = await readOptionalJsonObjectBody(request, true);
        if (!parsed.ok) {
          return jsonHttpResponse(parsed.status, {
            ok: false,
            error: parsed.error,
            message: parsed.message,
          });
        }
        const body = parsed.value;
        for (const key of Object.keys(body)) {
          if (!PATCH_MEMORY_ALLOWED_KEYS.has(key)) {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: `Unsupported field: ${key}`,
            });
          }
        }
        const id = parseStrictMemoryId(body["id"]);
        if (!id) {
          return jsonHttpResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: "Valid non-empty id is required",
          });
        }

        const updateParams: UpdateParams = { id };
        let editableFieldCount = 0;

        if (body["title"] !== undefined) {
          if (typeof body["title"] !== "string" || body["title"].trim().length === 0) {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "title must be a non-empty string",
            });
          }
          updateParams.title = body["title"].trim();
          editableFieldCount++;
        }
        if (body["content"] !== undefined) {
          if (typeof body["content"] !== "string" || body["content"].trim().length === 0) {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "content must be a non-empty string",
            });
          }
          updateParams.content = body["content"].trim();
          editableFieldCount++;
        }
        if (body["kind"] !== undefined) {
          if (
            typeof body["kind"] !== "string" ||
            !ALLOWED_MEMORY_KINDS.has(body["kind"] as MemoryKind)
          ) {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "kind must be one of preference, experience, fact, skill",
            });
          }
          updateParams.kind = body["kind"] as MemoryKind;
          editableFieldCount++;
        }
        if (body["scope"] !== undefined) {
          if (typeof body["scope"] !== "string" || body["scope"].trim().length === 0) {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "scope must be a non-empty string",
            });
          }
          updateParams.scope = body["scope"].trim();
          editableFieldCount++;
        }
        if (body["applies_when"] !== undefined) {
          if (typeof body["applies_when"] !== "string") {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "applies_when must be a string",
            });
          }
          updateParams.applies_when = body["applies_when"].trim();
          editableFieldCount++;
        }
        if (body["keywords"] !== undefined) {
          if (typeof body["keywords"] !== "string") {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "keywords must be a string",
            });
          }
          updateParams.keywords = body["keywords"].trim();
          editableFieldCount++;
        }
        if (body["pinned"] !== undefined) {
          if (typeof body["pinned"] !== "boolean") {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "pinned must be a boolean",
            });
          }
          updateParams.pinned = body["pinned"];
          editableFieldCount++;
        }
        if (body["expected_updated_at"] !== undefined) {
          if (
            typeof body["expected_updated_at"] !== "number" ||
            !Number.isFinite(body["expected_updated_at"])
          ) {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "expected_updated_at must be a finite number",
            });
          }
          updateParams.expected_updated_at = body["expected_updated_at"];
        }
        if (body["reason"] !== undefined) {
          if (typeof body["reason"] !== "string") {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "reason must be a string",
            });
          }
          if (body["reason"].trim().length > 0) {
            updateParams.reason = body["reason"].trim();
          }
        }
        let sessionId = "";
        if (body["sessionId"] !== undefined) {
          if (typeof body["sessionId"] !== "string") {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "sessionId must be a string",
            });
          }
          sessionId = body["sessionId"].trim();
        }
        if (editableFieldCount === 0) {
          return jsonHttpResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: "At least one editable field is required",
          });
        }
        if (!updateParams.reason) {
          updateParams.reason = "Edited via DSH Web UI";
        }

        const res = await this.client.update(updateParams, { signal: request.signal });
        if (sessionId.length > 0) {
          this.emitSessionActivityEvent(sessionId, 0, this.config.now());
        }
        return jsonHttpResponse(200, {
          ok: true,
          memory: res.memory,
          revision_id: res.revision_id,
        });
      }

      if (method === "DELETE") {
        const parsed = await readOptionalJsonObjectBody(request, false);
        if (!parsed.ok) {
          return jsonHttpResponse(parsed.status, {
            ok: false,
            error: parsed.error,
            message: parsed.message,
          });
        }
        const body = parsed.value;
        for (const key of Object.keys(body)) {
          if (!DELETE_MEMORY_ALLOWED_KEYS.has(key)) {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: `Unsupported field: ${key}`,
            });
          }
        }
        const rawId = body["id"] !== undefined ? body["id"] : url.searchParams.get("id");
        const id = parseStrictMemoryId(rawId);
        if (!id) {
          return jsonHttpResponse(400, {
            ok: false,
            error: "VALIDATION_ERROR",
            message: "Valid non-empty id is required",
          });
        }

        const deleteParams: DeleteParams = { id };
        if (body["expected_updated_at"] !== undefined) {
          if (
            typeof body["expected_updated_at"] !== "number" ||
            !Number.isFinite(body["expected_updated_at"])
          ) {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "expected_updated_at must be a finite number",
            });
          }
          deleteParams.expected_updated_at = body["expected_updated_at"];
        }
        if (body["reason"] !== undefined) {
          if (typeof body["reason"] !== "string") {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "reason must be a string",
            });
          }
          if (body["reason"].trim().length > 0) {
            deleteParams.reason = body["reason"].trim();
          }
        }
        let sessionId = "";
        if (body["sessionId"] !== undefined) {
          if (typeof body["sessionId"] !== "string") {
            return jsonHttpResponse(400, {
              ok: false,
              error: "VALIDATION_ERROR",
              message: "sessionId must be a string",
            });
          }
          sessionId = body["sessionId"].trim();
        } else {
          sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
        }
        if (!deleteParams.reason) {
          deleteParams.reason = "Deleted via DSH Web UI";
        }

        const res = await this.client.delete(deleteParams, { signal: request.signal });
        if (sessionId.length > 0) {
          this.emitSessionActivityEvent(sessionId, 0, this.config.now());
        }
        return jsonHttpResponse(200, {
          ok: true,
          deleted: true,
          id: res.id,
          revision_id: res.revision_id,
        });
      }

      return jsonHttpResponse(
        405,
        { ok: false, error: "METHOD_NOT_ALLOWED", message: `Method ${method} not allowed` },
        { allow: "GET, PATCH, DELETE" },
      );
    } catch (err) {
      return this.memoryItemErrorResponse(err);
    }
  }

  private registerHostActivityRoute(): void {
    let routeDisposed = false;
    const currentDisposers: Array<() => void> = [];

    const cleanupRoutes = (): void => {
      while (currentDisposers.length > 0) {
        const fn = currentDisposers.pop();
        try {
          fn?.();
        } catch {
          // Ignore route teardown errors.
        }
      }
      for (const closeStream of [...this.activeSseCleanups]) {
        try {
          closeStream();
        } catch {
          // Ignore stream teardown errors.
        }
      }
      this.activeSseCleanups.clear();
      this.activitySseSubscribers.clear();
    };

    const bindConnection = (conn: DshConnectionLike | undefined): (() => void) | undefined => {
      if (routeDisposed) return undefined;
      if (!conn?.fetch || typeof conn.fetch.register !== "function") return undefined;
      cleanupRoutes();

      const disposeActivity = conn.fetch.register({
        path: LITEMEM_SESSION_ACTIVITY_PATH,
        methods: ["GET", "PATCH"],
        requestBody: "buffered",
        fetch: (request: Request) => this.handleSessionActivityRequest(request),
      });
      if (typeof disposeActivity === "function") {
        currentDisposers.push(() => {
          void disposeActivity();
        });
      }

      const disposeStream = conn.fetch.register({
        path: LITEMEM_SESSION_ACTIVITY_STREAM_PATH,
        methods: ["GET"],
        requestBody: "buffered",
        fetch: (request: Request) => this.handleSessionActivityStreamRequest(request),
      });
      if (typeof disposeStream === "function") {
        currentDisposers.push(() => {
          void disposeStream();
        });
      }

      const disposeMemoryItem = conn.fetch.register({
        path: LITEMEM_MEMORY_ITEM_PATH,
        methods: ["GET", "PATCH", "DELETE"],
        requestBody: "buffered",
        fetch: (request: Request) => this.handleMemoryItemRequest(request),
      });
      if (typeof disposeMemoryItem === "function") {
        currentDisposers.push(() => {
          void disposeMemoryItem();
        });
      }

      return cleanupRoutes;
    };

    if (typeof this.ctx.inject === "function") {
      try {
        const fork = this.ctx.inject(["connection"], (scope) => {
          const conn =
            (scope.connection as DshConnectionLike | undefined) ??
            (scope.get?.("connection") as DshConnectionLike | undefined);
          return bindConnection(conn);
        });
        this.disposers.push(() => {
          routeDisposed = true;
          cleanupRoutes();
          try {
            fork?.dispose?.();
          } catch {
            // Ignore Cordis scope disposal errors.
          }
        });
        return;
      } catch (err) {
        this.log(
          `optional connection inject skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const directConn =
      this.ctx.connection ?? (this.ctx.get?.("connection") as DshConnectionLike | undefined);
    bindConnection(directConn);
    this.disposers.push(() => {
      routeDisposed = true;
      cleanupRoutes();
    });
  }

  private activeTurnNumber(st: SessionRuntimeState): number {
    if (st.lastSeenTurnNumber !== null && st.lastSeenTurnNumber > 0) {
      return st.lastSeenTurnNumber;
    }
    return Math.max(1, st.turnEpoch);
  }

  private ensureTurnActivity(
    sessionId: string,
    turn: number,
    nowMs: number,
  ): MutableTurnActivityRecord {
    const safeTurn = Math.max(1, Math.floor(turn));
    let sessionRec = this.sessionActivity.get(sessionId);
    if (sessionRec) {
      // Refresh LRU position
      this.sessionActivity.delete(sessionId);
      this.sessionActivity.set(sessionId, sessionRec);
    } else {
      sessionRec = {
        turns: new Map<number, MutableTurnActivityRecord>(),
        updatedAt: nowMs,
        hydrated: false,
      };
      this.sessionActivity.set(sessionId, sessionRec);
      while (this.sessionActivity.size > MAX_TRACKED_ACTIVITY_SESSIONS) {
        const oldestKey = this.sessionActivity.keys().next().value;
        if (oldestKey === undefined) break;
        this.sessionActivity.delete(oldestKey);
      }
    }
    sessionRec.updatedAt = Math.max(sessionRec.updatedAt, nowMs);

    let turnRec = sessionRec.turns.get(safeTurn);
    if (!turnRec) {
      turnRec = { turn: safeTurn, reads: [], writes: [], reminders: [], updatedAt: nowMs };
      sessionRec.turns.set(safeTurn, turnRec);
      while (sessionRec.turns.size > MAX_TRACKED_ACTIVITY_TURNS) {
        const oldestTurn = sessionRec.turns.keys().next().value;
        if (oldestTurn === undefined) break;
        sessionRec.turns.delete(oldestTurn);
      }
    } else {
      turnRec.updatedAt = Math.max(turnRec.updatedAt, nowMs);
    }
    return turnRec;
  }

  private recordTurnReads(
    sessionId: string,
    turn: number,
    items: readonly TurnReadActivityItem[],
  ): void {
    if (!sessionId || items.length === 0) return;
    const nowMs = this.config.now();
    const turnRec = this.ensureTurnActivity(sessionId, turn, nowMs);
    for (const item of items) {
      const existingIdx = turnRec.reads.findIndex(
        (r) =>
          r.source === item.source &&
          r.id === item.id &&
          Boolean(r.isTitleMap) === Boolean(item.isTitleMap),
      );
      if (existingIdx !== -1) {
        const existing = turnRec.reads[existingIdx]!;
        const mergedChannels = normalizeRetrievalChannels([
          ...(existing.channels ?? []),
          ...(item.channels ?? []),
        ]);
        const nextVectorScore =
          typeof item.vectorScore === "number" && Number.isFinite(item.vectorScore)
            ? item.vectorScore
            : typeof existing.vectorScore === "number" && Number.isFinite(existing.vectorScore)
              ? existing.vectorScore
              : undefined;
        turnRec.reads[existingIdx] = {
          ...existing,
          ...item,
          ...(nextVectorScore !== undefined ? { vectorScore: nextVectorScore } : {}),
          ...(mergedChannels !== undefined ? { channels: mergedChannels } : {}),
        };
      } else {
        if (turnRec.reads.length >= MAX_TRACKED_ITEMS_PER_TURN) {
          turnRec.reads.shift();
        }
        turnRec.reads.push(item);
      }
    }
    this.emitSessionActivityEvent(sessionId, turnRec.turn, nowMs);
  }

  private recordTurnWrites(
    sessionId: string,
    turn: number,
    items: readonly TurnWriteActivityItem[],
  ): void {
    if (!sessionId || items.length === 0) return;
    this.hydratePersistedSessionActivity(sessionId);
    const nowMs = this.config.now();
    const turnRec = this.ensureTurnActivity(sessionId, turn, nowMs);
    for (const item of items) {
      if (turnRec.writes.length >= MAX_TRACKED_ITEMS_PER_TURN) {
        turnRec.writes.shift();
      }
      turnRec.writes.push(item);
    }
    this.persistSessionTurnWrites(sessionId);
    this.emitSessionActivityEvent(sessionId, turnRec.turn, nowMs);
  }

  private static readonly REMINDER_USAGE_LOG_MAX_BYTES = 2 * 1024 * 1024;

  private appendReminderUsageLog(turn: number, record: ReminderUsageRecord): void {
    const statePath = this.config.consolidatorStatePath;
    if (!statePath) return;
    const logPath = path.join(path.dirname(statePath), "reminder-usage.jsonl");
    const { usage } = record;
    const hitRate = usage.promptTokens > 0
      ? Number(((usage.cacheReadTokens / usage.promptTokens) * 100).toFixed(1))
      : 0;
    const line = JSON.stringify({
      time: new Date(this.config.now()).toISOString(),
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      turn,
      provider: record.provider,
      model: record.model,
      outcome: record.outcome,
      promptTokens: usage.promptTokens,
      inputTokens: usage.inputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      hitRate,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
    }) + "\n";
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      try {
        if (fs.statSync(logPath).size >= LiteMemDshAdapter.REMINDER_USAGE_LOG_MAX_BYTES) {
          fs.renameSync(logPath, `${logPath}.1`);
        }
      } catch {
        // File does not exist yet or stat/rename raced; append normally.
      }
      fs.appendFile(logPath, line, "utf8", () => undefined);
    } catch {
      // Non-fatal: never disrupt reply gating on log I/O failure.
    }
  }

  private recordTurnReminder(
    sessionId: string,
    turn: number,
    event: ReminderActivityEvent,
  ): void {
    if (!sessionId || !event.id) return;
    const nowMs = this.config.now();
    if (event.status === "cancelled") {
      const sessionRec = this.sessionActivity.get(sessionId);
      const turnRec = sessionRec?.turns.get(Math.max(1, Math.floor(turn)));
      if (!turnRec) return;
      const idx = turnRec.reminders.findIndex((item) => item.id === event.id && item.status === "reviewing");
      if (idx === -1) return;
      turnRec.reminders.splice(idx, 1);
      turnRec.updatedAt = Math.max(turnRec.updatedAt, nowMs);
      sessionRec!.updatedAt = Math.max(sessionRec!.updatedAt, nowMs);
      this.emitSessionActivityEvent(sessionId, turnRec.turn, nowMs);
      return;
    }
    const turnRec = this.ensureTurnActivity(sessionId, turn, nowMs);
    const nextItem: TurnReminderActivityItem = {
      id: event.id,
      status: event.status,
      ...(event.hint !== undefined ? { hint: event.hint } : {}),
      ...(event.detail !== undefined ? { detail: event.detail } : {}),
      timestamp: nowMs,
    };
    const existingIdx = turnRec.reminders.findIndex((item) => item.id === event.id);
    if (existingIdx !== -1) {
      turnRec.reminders[existingIdx] = nextItem;
    } else {
      if (turnRec.reminders.length >= MAX_TRACKED_ITEMS_PER_TURN) {
        turnRec.reminders.shift();
      }
      turnRec.reminders.push(nextItem);
    }
    this.emitSessionActivityEvent(sessionId, turnRec.turn, nowMs);
  }

  /** Mount tools and DSH lifecycle hooks onto the Cordis context. */
  mount(): () => void {
    if (this.mounted) return () => this.dispose();
    this.mounted = true;
    this.disposing = false;

    // 1. Initialize isolated SessionSearchIndex (if enabled) & register unified tools globally
    if (this.config.enableSessionSearch) {
      const sessionSearchEmbedder: SessionSearchEmbedder = {
        embed: async (texts, mode, options) => {
          try {
            return await this.client.embed(
              { texts, mode },
              {
                signal: options?.signal,
                ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
              },
            );
          } catch (err) {
            if (err instanceof LiteMemClientError) {
              if (err.code !== "ABORTED") {
                this.log(`session-search embed fallback (${err.code}): ${err.message}`);
              }
              return null;
            }
            this.log(
              `session-search embed fallback: ${err instanceof Error ? err.message : String(err)}`,
            );
            return null;
          }
        },
      };
      this.sessionSearchIndex = new SessionSearchIndex({
        sessionsDir: this.config.sessionsDir,
        dbPath: this.config.sessionSearchDbPath,
        defaultMaxTokens: this.config.sessionSearchDefaultMaxTokens,
        syncBudgetMs: this.config.sessionSearchSyncBudgetMs,
        embedder: sessionSearchEmbedder,
        log: (msg) => this.log(msg),
      });
    }

    if (this.ctx.tools) {
      const tools = buildUnifiedDshTools({
        client: this.client,
        skillAssetsDir: this.config.skillAssetsDir,
        enableReminder: this.config.enableReminder,
        resolveScope: (exec: DshToolRunContext) => {
          const sid = exec.agent?.session?.id;
          if (sid && this.sessions.has(sid)) {
            return this.sessions.get(sid)!.scope;
          }
          return resolveRepoScope(exec.agent?.session?.header?.cwd, {
            readOnlyDirectories: this.config.readOnlyDirectories,
          });
        },
        ...(this.sessionSearchIndex
          ? {
              onSessionSearch: (params, exec) =>
                this.sessionSearchIndex!.execute(params, {
                  currentSessionId: exec.agent?.session?.id,
                  signal: exec.signal,
                }),
            }
          : {}),
        onTriggerMemoryUpdate: async (exec) => {
          const agent = exec.agent;
          if (!agent?.session) {
            return {
              status: "skipped",
              reason: "explicit_tool",
              createdIds: [],
              updatedIds: [],
              supersededIds: [],
              deletedIds: [],
              toolCallsExecuted: 0,
              cursorAdvancedTo: 0,
              summary: "No active session available for memory update.",
            };
          }
          if (this.shouldSkipSession(agent.session)) {
            return {
              status: "skipped",
              reason: "explicit_tool",
              createdIds: [],
              updatedIds: [],
              supersededIds: [],
              deletedIds: [],
              toolCallsExecuted: 0,
              cursorAdvancedTo: 0,
              summary:
                "Subagent sessions do not trigger memory updates; report durable findings back to the main agent.",
            };
          }
          if (this.isReadOnlySession(agent.session)) {
            return {
              status: "skipped",
              reason: "explicit_tool",
              createdIds: [],
              updatedIds: [],
              supersededIds: [],
              deletedIds: [],
              toolCallsExecuted: 0,
              cursorAdvancedTo: 0,
              summary:
                "Read-only temporary session: memory updates are disabled in temporary workspaces.",
            };
          }
          const st = this.ensureSessionState(agent.session, agent);
          return st.writeExtractor.triggerExplicit(exec.signal, this.activeTurnNumber(st));
        },
        onMemorySearchResult: (
          exec: DshToolRunContext,
          searchParams: SearchParams,
          result: SearchResponse,
        ) => {
          const session = exec.agent?.session;
          if (!session || this.shouldSkipSession(session)) return;
          if (!Array.isArray(result?.results) || result.results.length === 0) return;
          const st = this.sessions.get(session.id) ?? this.ensureSessionState(session, exec.agent);
          const nowMs = this.config.now();
          const query = summarizeSearchQuery(searchParams);
          this.recordTurnReads(
            st.sessionId,
            this.activeTurnNumber(st),
            result.results.map((r) => {
              const vectorScore =
                typeof r.vector_score === "number" && Number.isFinite(r.vector_score)
                  ? r.vector_score
                  : undefined;
              const channels = normalizeRetrievalChannels(r.channels);
              return {
                source: "memory_search" as const,
                id: r.memory.id,
                kind: r.memory.kind,
                scope: r.memory.scope,
                title: r.memory.title,
                ...(r.memory.applies_when.trim().length > 0
                  ? { appliesWhen: r.memory.applies_when }
                  : {}),
                content: r.memory.content,
                ...(r.content_mode ? { contentMode: r.content_mode } : {}),
                ...(typeof r.total_chars === "number" ? { totalChars: r.total_chars } : {}),
                ...(Array.isArray(r.sections) && r.sections.length > 0
                  ? { sections: [...r.sections] }
                  : {}),
                score: r.score,
                ...(vectorScore !== undefined ? { vectorScore } : {}),
                ...(channels !== undefined ? { channels } : {}),
                ...(query !== undefined ? { query } : {}),
                timestamp: nowMs,
              };
            }),
          );
        },
        onMemoryGetResult: (exec: DshToolRunContext, _id: string, memory) => {
          const session = exec.agent?.session;
          if (!session || this.shouldSkipSession(session)) return;
          if (memory.status !== "active") return;
          const st = this.sessions.get(session.id) ?? this.ensureSessionState(session, exec.agent);
          const nowMs = this.config.now();
          this.recordTurnReads(st.sessionId, this.activeTurnNumber(st), [
            {
              source: "memory_get" as const,
              id: memory.id,
              kind: memory.kind,
              scope: memory.scope,
              title: memory.title,
              ...(memory.applies_when.trim().length > 0 ? { appliesWhen: memory.applies_when } : {}),
              content: memory.content,
              contentMode: "full",
              timestamp: nowMs,
            },
          ]);
        },
      });
      for (const tool of tools) {
        const unregister = this.ctx.tools.register(tool);
        if (typeof unregister === "function") this.disposers.push(unregister);
      }
    }

    // 2. Strict Single-Writer hard interception on Main Agent & Subagent tool calls
    const offPreExec = this.ctx.on(
      "tools/pre-execute",
      async (exec: DshToolExecution, next: () => Promise<DshPreToolDecision>) => {
        const decision = evaluateToolAccess("main", exec.name);
        if (!decision.allowed) {
          return { kind: "deny" as const, reason: decision.reason! };
        }
        if (
          exec.name === "trigger_memory_update" &&
          exec.agent?.session &&
          this.shouldSkipSession(exec.agent.session)
        ) {
          return {
            kind: "deny" as const,
            reason:
              "Subagent sessions do not trigger memory updates; report durable findings back to the main agent so it can persist them.",
          };
        }
        if (
          exec.name === "trigger_memory_update" &&
          exec.agent?.session &&
          this.isReadOnlySession(exec.agent.session)
        ) {
          return {
            kind: "deny" as const,
            reason:
              "Read-only temporary session: memory writes and trigger_memory_update are disabled in temporary workspaces (memory_search and memory_get remain available).",
          };
        }
        return next();
      },
    );
    if (typeof offPreExec === "function") this.disposers.push(offPreExec);

    // 3. Capture the main request and gate its final reply before DSH publishes chunks.
    const offLlmStream = this.ctx.on(
      "llm/stream",
      (options: DshGenerateOptions, next: () => AsyncIterable<DshStreamChunk>) => {
        if (options && options.sessionId) {
          const st = this.sessions.get(options.sessionId);
          if (st && this.isPositiveMainLoopRequest(options, st)) {
            st.lastMainRequestSnapshot = {
              provider: options.provider,
              model: options.model,
              ...(options.reasoningEffort !== undefined
                ? { reasoningEffort: options.reasoningEffort }
                : {}),
              tools: options.tools ? [...options.tools] : [],
              ...(options.toolHistory !== undefined ? { toolHistory: options.toolHistory } : {}),
              ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
              ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
              sessionId: options.sessionId,
            };
            if (!st.readOnly && !this.shouldSkipSession(st.session)) {
              this.lastCapturedRoute = {
                provider: options.provider,
                model: options.model,
                ...(options.reasoningEffort !== undefined
                  ? { reasoningEffort: options.reasoningEffort }
                  : {}),
                ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
                ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
              };
              this.lastCapturedLlm = this.resolveLlm(st) ?? this.ctx.llm ?? null;
            }
            // A context overflow can retry the same step after compaction without
            // another pre-step. The watcher signal may still be aborted then.
            st.activeReply?.abort();
            st.activeReply = undefined;
            const agent = st.agent;
            const llm = this.resolveLlm(st);
            if (
              this.config.enableReminder && agent && llm && !st.disposed &&
              st.session.header?.origin !== "subagent" &&
              st.reminderContinuations < this.config.reminderMaxContinuations &&
              hasReminderContext(options.messages)
            ) {
              const reply = new AbortController();
              st.activeReply = reply;
              const reminderTurn = this.activeTurnNumber(st);
              return gateReply(next(), {
                request: options,
                llm,
                signal: options.signal ? AbortSignal.any([options.signal, reply.signal]) : reply.signal,
                systemInHistory: st.session.requestContext?.()?.systemPromptUpdate === "in-history",
                timeoutMs: this.config.reminderTimeoutMs,
                hasNextStep: () => Boolean(agent.inbox?.nextStep.length),
                inject: (message) => {
                  agent.inject(message);
                  st.reminderContinuations++;
                },
                onActivity: (event) => {
                  this.recordTurnReminder(st.sessionId, reminderTurn, event);
                },
                onUsage: (record) => {
                  this.appendReminderUsageLog(reminderTurn, record);
                },
                onSettled: () => {
                  if (st.activeReply === reply) st.activeReply = undefined;
                },
                log: (message) => this.log(message),
                logUsage: (message) => {
                  if (this.ctx.logger?.info) {
                    this.ctx.logger.info(`[litemem:dsh] ${message}`);
                  } else {
                    this.log(message);
                  }
                },
              });
            }
          }
        }
        return next();
      },
    );
    if (typeof offLlmStream === "function") this.disposers.push(offLlmStream);

    // 4. Session start & compaction bootstrap (`agent/created`)
    const offCreated = this.ctx.on(
      "agent/created",
      async (payload: { agent: DshAgentLike; source?: string; signal?: AbortSignal }) => {
        const { agent, source, signal } = payload;
        if (this.shouldSkipSession(agent?.session)) return undefined;
        const st = this.ensureSessionState(agent.session, agent);
        const existingMessages = st.session.deriveMessages();
        if (!st.readOnly && source === "resume" && existingMessages.length > 0) {
          st.writeExtractor.seedResumedCursor(
            existingMessages.length,
            st.session.seq ?? existingMessages.length,
          );
        }
        const alreadyHasBootstrap = existingMessages.some(
          (m) =>
            m.source?.["kind"] === LITEMEM_MESSAGE_SOURCE_KIND &&
            messageText(m).includes("<litemem-bootstrap"),
        );
        if (!alreadyHasBootstrap) {
          await this.loadBootstrap(st, signal, agent.status === "idle");
        }
        return undefined;
      },
    );
    if (typeof offCreated === "function") this.disposers.push(offCreated);

    // 5. Per-step Recall + Pending Bootstrap + Pending Fork Read Watcher consumption
    const offPreStep = this.ctx.on(
      "agent/pre-step",
      async (
        payload: DshPreStepPayload,
        next: () => Promise<DshPreStepDecision>,
      ): Promise<DshPreStepDecision> => {
        const decision = await next();
        if (decision.kind !== "enter" || payload.signal.aborted) return decision;
        if (this.shouldSkipSession(payload.agent?.session)) return decision;

        const st = this.ensureSessionState(payload.agent.session, payload.agent);

        // Advance turnEpoch if a new turn number starts or if the previous turn had ended/aborted.
        if (
          (typeof payload.turn === "number" && st.lastSeenTurnNumber !== payload.turn) ||
          st.turnAbortController.signal.aborted
        ) {
          this.beginNewTurn(st, typeof payload.turn === "number" ? payload.turn : null);
        }

        const extraMessages: DshMessage[] = [];

        // 5a. Deferred bootstrap (e.g. post-compaction or non-idle startup)
        if (st.pendingBootstrapText) {
          extraMessages.push(
            createAdapterUserMessage(st.pendingBootstrapText, "instructions", {
              stage: "bootstrap",
            }),
          );
          st.pendingBootstrapText = null;
          if (st.pendingBootstrapReadItems && st.pendingBootstrapReadItems.length > 0) {
            this.recordTurnReads(
              st.sessionId,
              this.activeTurnNumber(st),
              st.pendingBootstrapReadItems,
            );
            st.pendingBootstrapReadItems = null;
          }
        } else if (st.pendingBootstrapReadItems && st.pendingBootstrapReadItems.length > 0) {
          // Idle-injected bootstrap from agent/created or compaction/end lands on this turn.
          this.recordTurnReads(
            st.sessionId,
            this.activeTurnNumber(st),
            st.pendingBootstrapReadItems,
          );
          st.pendingBootstrapReadItems = null;
        }

        // 5b. Derive separated full vs hinted surfaced IDs LIVE from active messages
        // (resets automatically after compaction!).
        // - Fast Recall excludes union(fullSurfacedIds, hintedSkillIds) so hints never repeat.
        // - Read Watcher excludes ONLY fullSurfacedIds so it can upgrade a hinted skill to full body,
        //   while skipping any skill the Main Agent already fetched via memory_get(id).
        const sessionMessages = st.session.deriveMessages();
        const stepMessages = [...decision.messages, ...extraMessages];
        const activeMessages = [...sessionMessages, ...stepMessages];
        const { fullSurfacedIds, hintedSkillIds } = extractSurfacedMemoryIds(activeMessages);
        const fullSurfacedSet = new Set<string>(fullSurfacedIds);
        const recallExcludeSet = new Set<string>([...fullSurfacedIds, ...hintedSkillIds]);

        // 5c. Layer 2: New human user message -> Session Recall Gate (default) | heuristic /v1/recall | off
        const humanPrompt = extractHumanPromptText(decision.messages);
        if (humanPrompt.length > 0) {
          for (const msg of decision.messages) {
            if (isHumanUserMessage(msg)) {
              this.countUserMessageOnce(st, msg);
            }
          }

          const injectRecallHits = (
            hits: readonly SearchResultItem[],
            reportHits: boolean,
          ): void => {
            if (hits.length === 0 || payload.signal.aborted) return;
            const nowMs = this.config.now();
            const rendered = renderRecallBlock(hits, "recall", nowMs);
            if (!rendered || payload.signal.aborted) return;

            extraMessages.push(
              createAdapterUserMessage(rendered, "recall", { stage: "recall" }),
            );
            for (const hit of hits) {
              recallExcludeSet.add(hit.memory.id);
              const isSummaryOnly =
                hit.memory.kind === "skill" && hit.content_mode === "summary";
              if (!isSummaryOnly) {
                fullSurfacedSet.add(hit.memory.id);
              }
            }
            this.recordTurnReads(
              st.sessionId,
              this.activeTurnNumber(st),
              hits.map((r) => {
                const vectorScore =
                  typeof r.vector_score === "number" && Number.isFinite(r.vector_score)
                    ? r.vector_score
                    : undefined;
                const channels = normalizeRetrievalChannels(r.channels);
                return {
                  source: "recall" as const,
                  id: r.memory.id,
                  kind: r.memory.kind,
                  scope: r.memory.scope,
                  title: r.memory.title,
                  ...(r.memory.applies_when.trim().length > 0
                    ? { appliesWhen: r.memory.applies_when }
                    : {}),
                  content: r.memory.content,
                  ...(r.content_mode ? { contentMode: r.content_mode } : {}),
                  ...(typeof r.total_chars === "number" ? { totalChars: r.total_chars } : {}),
                  ...(Array.isArray(r.sections) && r.sections.length > 0
                    ? { sections: [...r.sections] }
                    : {}),
                  score: r.score,
                  ...(vectorScore !== undefined ? { vectorScore } : {}),
                  ...(channels !== undefined ? { channels } : {}),
                  query: humanPrompt,
                  timestamp: nowMs,
                };
              }),
            );
            if (reportHits) {
              const selectedIds = hits.map((h) => h.memory.id);
              void this.client.reportUsageHits(selectedIds).catch((err) => {
                this.log(
                  `recall-gate usage-hits report failed (non-blocking): ${err instanceof Error ? err.message : String(err)}`,
                );
              });
            }
          };

          if (this.config.recallMode === "heuristic") {
            try {
              const recallRes = await this.client.recall(
                {
                  query: humanPrompt,
                  scope: st.scope,
                  exclude_ids: [...recallExcludeSet],
                  limit: this.config.recallLimit,
                },
                payload.signal,
              );
              const freshRecallHits = recallRes.results.filter(
                (r) => !recallExcludeSet.has(r.memory.id),
              );
              injectRecallHits(freshRecallHits, false);
            } catch (err) {
              this.log(
                `recall failed (non-blocking): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          } else if (this.config.recallMode === "session_gate") {
            try {
              const searchRes = await this.client.search(
                {
                  query: humanPrompt,
                  scope: st.scope,
                  exclude_ids: [...recallExcludeSet],
                  limit: this.config.recallGateCandidateLimit,
                },
                payload.signal,
              );
              const candidates = (searchRes.results ?? []).filter(
                (r) =>
                  r?.memory?.id &&
                  r.memory.status === "active" &&
                  !recallExcludeSet.has(r.memory.id),
              );
              if (candidates.length > 0 && !payload.signal.aborted) {
                const llm = this.resolveLlm(st);
                if (llm) {
                  const rawSnapshot = this.resolveForkSnapshot(st);
                  const fallbackRoute = this.resolveTurnOneFallbackRoute(payload);
                  const stepSelection =
                    payload.modelSelection?.provider?.trim() && payload.modelSelection?.model?.trim()
                      ? {
                          provider: payload.modelSelection.provider.trim(),
                          model: payload.modelSelection.model.trim(),
                          ...(payload.modelSelection.reasoningEffort?.trim()
                            ? { reasoningEffort: payload.modelSelection.reasoningEffort.trim() }
                            : {}),
                        }
                      : undefined;
                  const recordedHeader = st.session.requestHeader?.();
                  const snapshotEffortWasAdapterDefault = Boolean(
                    rawSnapshot &&
                      recordedHeader &&
                      recordedHeader.config.provider === rawSnapshot.provider &&
                      recordedHeader.config.model === rawSnapshot.model &&
                      recordedHeader.config.reasoningEffort === rawSnapshot.reasoningEffort &&
                      recordedHeader.adapterDefaults?.reasoningEffort === true,
                  );
                  const previousEffort = snapshotEffortWasAdapterDefault
                    ? undefined
                    : rawSnapshot?.reasoningEffort?.trim() || undefined;
                  const selectionDiffersFromSnapshot = Boolean(
                    rawSnapshot &&
                      stepSelection &&
                      (rawSnapshot.provider !== stepSelection.provider ||
                        rawSnapshot.model !== stepSelection.model ||
                        previousEffort !== stepSelection.reasoningEffort),
                  );
                  const snapshot: ForkRequestSnapshot | undefined = selectionDiffersFromSnapshot
                    ? {
                        provider: stepSelection!.provider,
                        model: stepSelection!.model,
                        ...(stepSelection!.reasoningEffort !== undefined
                          ? { reasoningEffort: stepSelection!.reasoningEffort }
                          : {}),
                        tools: rawSnapshot!.tools,
                        ...(rawSnapshot!.toolHistory !== undefined
                          ? { toolHistory: rawSnapshot!.toolHistory }
                          : {}),
                        ...(rawSnapshot!.temperature !== undefined
                          ? { temperature: rawSnapshot!.temperature }
                          : {}),
                        ...(rawSnapshot!.maxTokens !== undefined
                          ? { maxTokens: rawSnapshot!.maxTokens }
                          : {}),
                        sessionId: rawSnapshot!.sessionId,
                      }
                    : rawSnapshot;
                  const gateResult = await runRecallGate({
                    llm,
                    config: this.config,
                    sessionId: st.sessionId,
                    scope: st.scope,
                    humanPrompt,
                    sessionMessages,
                    stepMessages,
                    candidates,
                    maxSelected: this.config.recallLimit,
                    timeoutMs: this.config.recallGateTimeoutMs,
                    snapshot,
                    hasMainSnapshot:
                      st.lastMainRequestSnapshot !== null && !selectionDiffersFromSnapshot,
                    fallbackRoute,
                    shadowSession: st.shadowSession,
                    expectedGeneration: st.shadowSession.getGeneration(),
                    systemInHistory:
                      st.session.requestContext?.()?.systemPromptUpdate === "in-history",
                    signal: payload.signal,
                    log: (msg) => this.log(msg),
                  });
                  injectRecallHits(gateResult.selectedItems, true);
                } else {
                  this.log("recall-gate skipped (no LLM service available; fail-closed)");
                }
              }
            } catch (err) {
              this.log(
                `recall-gate failed (non-blocking, fail-closed): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }

        // 5d. Layer 3: Consume Fork Read Watcher result ONLY if turnEpoch matches exactly!
        if (st.pendingWatcherInjection !== null) {
          const candidate = st.pendingWatcherInjection;
          st.pendingWatcherInjection = null;
          if (candidate.turnEpoch === st.turnEpoch) {
            const freshWatcherMemories = candidate.memories.filter(
              (m) => m.status === "active" && !fullSurfacedSet.has(m.id),
            );
            const nowMs = this.config.now();
            const rendered = renderRecallBlock(
              freshWatcherMemories,
              "fork-watcher",
              nowMs,
            );
            if (rendered && !payload.signal.aborted) {
              extraMessages.push(
                createAdapterUserMessage(rendered, "recall", {
                  stage: "fork-watcher",
                  turnEpoch: candidate.turnEpoch,
                }),
              );
              for (const m of freshWatcherMemories) {
                fullSurfacedSet.add(m.id);
                recallExcludeSet.add(m.id);
              }
              this.recordTurnReads(
                st.sessionId,
                this.activeTurnNumber(st),
                freshWatcherMemories.map((m) => ({
                  source: "fork-watcher" as const,
                  id: m.id,
                  kind: m.kind,
                  scope: m.scope,
                  title: m.title,
                  ...(m.applies_when.trim().length > 0 ? { appliesWhen: m.applies_when } : {}),
                  content: m.content,
                  contentMode: "full",
                  timestamp: nowMs,
                })),
              );
              const watcherHitIds = freshWatcherMemories.map((m) => m.id);
              void this.client.reportUsageHits(watcherHitIds).catch((err) => {
                this.log(
                  `read-watcher usage-hits report failed (non-blocking): ${err instanceof Error ? err.message : String(err)}`,
                );
              });
            }
          } else {
            this.log(
              `discarded stale fork-watcher result (resultEpoch=${candidate.turnEpoch}, currentEpoch=${st.turnEpoch})`,
            );
          }
        }

        if (extraMessages.length === 0) return decision;
        return {
          ...decision,
          messages: [...decision.messages, ...extraMessages],
        };
      },
      { prepend: true },
    );
    if (typeof offPreStep === "function") this.disposers.push(offPreStep);

    // 6. Durable Session events (`turn/start`, `turn/end`, `tool/call`, `tool/result`, `compaction/*`, `user/message`)
    const offSessionEvent = this.ctx.on(
      "session/event",
      (session: DshSessionLike, event: DshSessionEvent) => {
        if (this.shouldSkipSession(session) || !event?.type) return;
        const st = this.ensureSessionState(session);
        this.handleSessionEvent(st, event);
      },
    );
    if (typeof offSessionEvent === "function") this.disposers.push(offSessionEvent);

    // 7. Session flush (`session/flush`)
    // Guard against re-entrancy (`dsh-session-checkpoint-policy` calls `sessions.flush()`
    // inside `llm/stream`, `tools/execute`, and `agent/pre-step`). Never self-deadlock
    // inside a Fork LLM call and never block mid-turn main-loop checkpoints.
    // In one-shot `dsh-headless` (`headlessStartup` service present), the final idle
    // `sessions.flush()` runs right before `io.exit()` tears down plugins under a 5s cap,
    // so drain SessionEnd extraction there while `llm` is still live.
    const offFlush = this.ctx.on("session/flush", async (session: DshSessionLike) => {
      if (isInsideForkLlmCall()) return;
      const st = this.sessions.get(session?.id);
      if (!st || st.disposed) return;
      if (st.agent && st.agent.status !== "idle") return;
      if (this.ctx.get?.("headlessStartup") !== undefined) {
        await this.endSession(st.sessionId);
        return;
      }
      await Promise.all([
        ...(st.readOnly ? [] : [st.writeExtractor.flush()]),
        Promise.all([...st.inFlightWatchers]),
      ]);
    });
    if (typeof offFlush === "function") this.disposers.push(offFlush);

    // 8. SessionEnd (`agent/disposed`) -> abort watchers + bypass-throttle Write Extractor flush
    const offDisposed = this.ctx.on(
      "agent/disposed",
      (payload: { agent: DshAgentLike }) => {
        const sid = payload?.agent?.session?.id;
        if (!sid) return;
        void this.endSession(sid);
      },
    );
    if (typeof offDisposed === "function") this.disposers.push(offDisposed);

    // 9. Optional read-only Host HTTP route for DSH Web UI turn-tail memory activity
    this.registerHostActivityRoute();

    // 10. Expose decoupled Cordis 4 consolidator service for sibling plugins (e.g. @local/dsh-litemem-manager)
    if (typeof this.ctx.provide === "function") {
      try {
        const consolidatorService: LiteMemConsolidatorService = {
          isRunning: () => this.consolidator.isRunning(),
          getActiveStartedAt: () => this.consolidator.getActiveStartedAt(),
          getState: () => this.consolidator.getState(),
          triggerManualRun: () => this.triggerManualConsolidation(),
        };
        const unprovide = this.ctx.provide(LITEMEM_CONSOLIDATOR_SERVICE_NAME, consolidatorService);
        if (typeof unprovide === "function") {
          this.disposers.push(unprovide);
        }
      } catch (err) {
        this.log(
          `failed to provide ${LITEMEM_CONSOLIDATOR_SERVICE_NAME} service: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 11. Lightweight non-blocking background warm-up for session_search FTS5 cache.
    // Skip automatic warm-up against default host ~/.cache/litemem when running inside Node's test runner.
    if (this.sessionSearchIndex) {
      const inTestRunner =
        Boolean(process.env["NODE_TEST_CONTEXT"]) || process.execArgv.includes("--test");
      const usingDefaultHostCache =
        this.config.sessionSearchDbPath === resolveDefaultSessionSearchDbPath();
      if (!inTestRunner || !usingDefaultHostCache) {
        this.sessionSearchIndex.startBackgroundWarmup(inTestRunner ? 200 : 1000);
      }
    }

    // Cordis teardown effect
    this.ctx.effect?.(() => () => this.dispose(), "litememMemory.dispose()");

    return () => this.dispose();
  }

  /** Wait for all background watchers & write extractors in a session to finish. */
  async flushSession(sessionId: string): Promise<void> {
    const st = this.sessions.get(sessionId);
    if (!st) return;
    await Promise.all([
      ...(st.readOnly ? [] : [st.writeExtractor.flush()]),
      Promise.all([...st.inFlightWatchers]),
    ]);
  }

  /** Trigger SessionEnd lifecycle explicitly (used by `agent/disposed` and plugin unload). */
  async endSession(sessionId: string): Promise<WriteExtractionSummary | null> {
    const st = this.sessions.get(sessionId);
    if (!st || st.disposed) return null;
    st.disposed = true;
    this.abortTurnWork(st, "Session ended");
    let summary: WriteExtractionSummary;
    if (st.readOnly) {
      st.writeExtractor.cancelIdleTimer();
      summary = {
        status: "skipped",
        reason: "session_end",
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        toolCallsExecuted: 0,
        cursorAdvancedTo: 0,
        summary: "Skipped session_end extraction for read-only temporary session.",
      };
    } else {
      summary = await st.writeExtractor.onSessionEnd(this.activeTurnNumber(st));
    }
    await Promise.all([...st.inFlightWatchers]);
    if (!st.readOnly && !this.disposing) {
      this.maybeTriggerAutoConsolidation(st);
    }
    this.sessions.delete(sessionId);
    this.emitSessionActivityEvent(sessionId, 0, this.config.now());
    return summary;
  }

  /** Cleanly shut down the adapter and release all timers, controllers, and tool registrations. */
  async dispose(): Promise<void> {
    if (!this.mounted) return;
    this.mounted = false;
    this.disposing = true;

    this.consolidator.abortActive("Adapter disposed");

    const sessionIds = [...this.sessions.keys()];
    await Promise.all(sessionIds.map((sid) => this.endSession(sid).catch(() => null)));
    await this.consolidator.waitForIdle();

    if (this.sessionSearchIndex) {
      const idx = this.sessionSearchIndex;
      this.sessionSearchIndex = null;
      await idx.dispose().catch(() => undefined);
    }

    while (this.disposers.length > 0) {
      const fn = this.disposers.pop();
      try {
        await fn?.();
      } catch {
        // Ignore cleanup errors during teardown.
      }
    }
  }

  private ensureSessionState(
    session: DshSessionLike,
    agent?: DshAgentLike,
  ): SessionRuntimeState {
    const existing = this.sessions.get(session.id);
    if (existing) {
      existing.session = session;
      if (agent) existing.agent = agent;
      return existing;
    }

    const readOnly = this.isReadOnlySession(session);
    const scope = resolveRepoScope(session.header?.cwd, {
      readOnlyDirectories: this.config.readOnlyDirectories,
    });
    const state: SessionRuntimeState = {
      sessionId: session.id,
      agent,
      session,
      scope,
      readOnly,
      turnEpoch: 0,
      lastSeenTurnNumber: null,
      turnAbortController: new AbortController(),
      reminderContinuations: 0,
      activeWatcherAbortController: null,
      stepsSinceLastWatch: 0,
      recentSuccessfulTools: new Set<string>(),
      callIdToToolName: new Map<string, string>(),
      pendingToolBatchCallIds: new Set<string>(),
      deferredWatcherTrigger: null,
      countedUserMessageIds: new Set<string>(),
      pendingBootstrapText: null,
      pendingBootstrapReadItems: null,
      pendingWatcherInjection: null,
      lastMainRequestSnapshot: null,
      inFlightWatchers: new Set<Promise<void>>(),
      shadowSession: new ParallelShadowSession(session.id, {
        skillAssetsDir: this.config.skillAssetsDir,
        ...(this.config.shadowMaxContextTokens !== undefined
          ? { maxContextTokens: this.config.shadowMaxContextTokens }
          : {}),
        compactionTriggerRatio: this.config.shadowCompactionTriggerRatio,
        compactionTargetRatio: this.config.shadowCompactionTargetRatio,
        log: (msg) => this.log(msg),
      }),
      disposed: false,
      writeExtractor: null as unknown as SessionWriteExtractor,
    };

    state.writeExtractor = new SessionWriteExtractor({
      sessionId: session.id,
      client: this.client,
      skillAssetsDir: this.config.skillAssetsDir,
      provider: {
        getLlm: () => this.resolveLlm(state),
        getSnapshot: () => this.resolveForkSnapshot(state),
        getPrefixMessages: () => state.session.deriveMessages(),
        appendBoundary: (message) => {
          if (state.readOnly || !state.session.append || state.disposed) return;
          state.session.append("user/message", message, { surfaceOp: "append" });
        },
        getCurrentSeq: () => state.session.seq ?? state.session.deriveMessages().length,
        getScope: () => state.scope,
        resolveSidecarRoute: (snap) => resolveSidecarRoute(this.config, snap),
        getShadowSession: () => state.shadowSession,
      },
      maxRounds: this.config.writeExtractorMaxRounds,
      timeoutMs: this.config.writeExtractorTimeoutMs,
      writerLeaseTtlMs: this.config.writerLeaseTtlMs,
      writerLeaseWaitMs: this.config.writerLeaseWaitMs,
      throttleUserTurns: this.config.writeThrottleUserTurns,
      idleFlushMs: this.config.idleFlushMs,
      now: this.config.now,
      onExtractionSettled: (summary, meta) => {
        const writeCount =
          summary.createdIds.length + summary.updatedIds.length + summary.deletedIds.length;
        if (!state.readOnly && writeCount > 0) {
          this.consolidator.recordWrites(writeCount);
        }
        const mutations = meta.mutations;
        if (mutations.length > 0) {
          const targetTurn =
            meta.triggerTurn !== null && meta.triggerTurn > 0
              ? meta.triggerTurn
              : this.activeTurnNumber(state);
          this.recordTurnWrites(
            state.sessionId,
            targetTurn,
            mutations.map((m) => ({
              triggerReason: summary.reason,
              action: m.action,
              id: m.id,
              ...(typeof m.revisionId === "number" ? { revisionId: m.revisionId } : {}),
              ...(m.kind !== undefined ? { kind: m.kind } : {}),
              ...(m.scope !== undefined ? { scope: m.scope } : {}),
              ...(m.title !== undefined ? { title: m.title } : {}),
              ...(m.content !== undefined ? { content: m.content } : {}),
              ...(m.reason !== undefined ? { reason: m.reason } : {}),
              timestamp: meta.completedAt,
            })),
          );
        }
        if (!state.readOnly && summary.reason === "idle_timer") {
          this.maybeTriggerAutoConsolidation(state);
        }
      },
      log: (msg) => this.log(msg),
    });

    this.sessions.set(session.id, state);
    this.emitSessionActivityEvent(session.id, 0, this.config.now());
    return state;
  }

  /**
   * Positive predicate identifying genuine Main AgentLoop requests (audit D2).
   * Prevents auxiliary same-session requests (compaction summarizers, title generators,
   * recall compressors, or our own forks) from overwriting the Main snapshot.
   */
  private isPositiveMainLoopRequest(
    options: DshGenerateOptions,
    st: SessionRuntimeState,
  ): boolean {
    if (options.sessionId !== st.sessionId) return false;
    if (options.purpose !== undefined || isInsideForkLlmCall()) return false;

    // 1. Explicit predicate injected via config (highest priority, testable)
    if (this.config.isAgentLoopRequest) {
      return this.config.isAgentLoopRequest(options) === true;
    }

    // 2. Real DSH host runtime: authoritative WeakSet marker from @deepseek-ai/dsh-llm
    if (dshNativeIsAgentLoopRequest !== null) {
      return dshNativeIsAgentLoopRequest(options) === true;
    }

    // 3. Standalone fallback: strict positive structural invariants of a loop-built request
    if (options.system !== undefined) return false;
    if (!hasAllUnifiedLiteMemTools(options.tools)) return false;

    const header = st.session.requestHeader?.();
    if (header?.config?.provider && header?.config?.model) {
      if (options.provider !== header.config.provider || options.model !== header.config.model) {
        return false;
      }
    }
    return true;
  }

  private resolveLlm(st: SessionRuntimeState): DshLlmLike | undefined {
    return st.agent?.ctx?.llm ?? this.ctx.llm;
  }

  private resolveTurnOneFallbackRoute(payload: DshPreStepPayload): RecallGateRoute | undefined {
    const sel = payload.modelSelection;
    if (sel?.provider?.trim() && sel?.model?.trim()) {
      const effort = sel.reasoningEffort?.trim();
      return {
        provider: sel.provider.trim(),
        model: sel.model.trim(),
        ...(effort ? { reasoningEffort: effort } : {}),
      };
    }
    try {
      const defaultModelSvc = this.ctx.get?.("agentDefaultModel") as
        | {
            currentSelection?():
              | { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
              | undefined;
          }
        | undefined;
      const selection = defaultModelSvc?.currentSelection?.();
      const provider = typeof selection?.provider === "string" ? selection.provider.trim() : "";
      const model = typeof selection?.model === "string" ? selection.model.trim() : "";
      const reasoningEffort =
        typeof selection?.reasoningEffort === "string" && selection.reasoningEffort.trim()
          ? selection.reasoningEffort.trim()
          : undefined;
      if (provider && model) {
        return {
          provider,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        };
      }
    } catch {
      // Ignore unavailable or throwing agentDefaultModel service.
    }
    return undefined;
  }

  /**
   * Build the ForkRequestSnapshot for KV-cache sharing.
   * Priority:
   *   1) Exact latest `llm/stream` main request snapshot (100% byte-identical!)
   *   2) `session.requestHeader()` + `session.toolHistory()`
   *   3) `agent.model.current()` / `agent.options` + registered `ctx.tools.getAll()`
   */
  private resolveForkSnapshot(st: SessionRuntimeState): ForkRequestSnapshot | undefined {
    if (st.lastMainRequestSnapshot) {
      return st.lastMainRequestSnapshot;
    }

    const header = st.session.requestHeader?.();
    if (header?.config?.provider && header?.config?.model) {
      return {
        provider: header.config.provider,
        model: header.config.model,
        ...(header.config.reasoningEffort !== undefined
          ? { reasoningEffort: header.config.reasoningEffort }
          : {}),
        tools: header.tools ? [...header.tools] : projectToolSchemas(this.ctx, st.agent),
        ...(st.session.toolHistory ? { toolHistory: st.session.toolHistory() } : {}),
        ...(header.config.temperature !== undefined ? { temperature: header.config.temperature } : {}),
        ...(header.config.maxTokens !== undefined ? { maxTokens: header.config.maxTokens } : {}),
        sessionId: st.sessionId,
      };
    }

    const current = st.agent?.model?.current?.();
    const provider = current?.provider ?? st.agent?.options?.provider;
    const model = current?.model ?? st.agent?.options?.model;
    if (!provider || !model) return undefined;

    const reasoningEffort = current?.reasoningEffort ?? st.agent?.options?.reasoningEffort;
    return {
      provider,
      model,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      tools: projectToolSchemas(this.ctx, st.agent),
      ...(st.agent?.options?.maxTokens !== undefined
        ? { maxTokens: st.agent.options.maxTokens }
        : {}),
      sessionId: st.sessionId,
    };
  }

  private countUserMessageOnce(st: SessionRuntimeState, msg: DshMessage): void {
    if (st.readOnly) return;
    const key = msg.id ?? `anon:${st.session.seq ?? 0}:${messageText(msg).slice(0, 64)}`;
    if (st.countedUserMessageIds.has(key)) return;
    st.countedUserMessageIds.add(key);
    st.writeExtractor.noteUserTurn();
  }

  private beginNewTurn(st: SessionRuntimeState, turnNumber: number | null): void {
    this.abortTurnWork(st, "New turn started");
    // Compaction can restart the watcher epoch in the same user turn.
    if (turnNumber === null || turnNumber !== st.lastSeenTurnNumber) st.reminderContinuations = 0;
    st.turnAbortController = new AbortController();
    st.turnEpoch++;
    st.lastSeenTurnNumber = turnNumber;
    st.stepsSinceLastWatch = 0;
    st.recentSuccessfulTools.clear();
    st.pendingToolBatchCallIds.clear();
    st.deferredWatcherTrigger = null;
    st.pendingWatcherInjection = null;
    if (
      st.pendingBootstrapText === null &&
      st.pendingBootstrapReadItems &&
      st.pendingBootstrapReadItems.length > 0
    ) {
      this.recordTurnReads(
        st.sessionId,
        this.activeTurnNumber(st),
        st.pendingBootstrapReadItems,
      );
      st.pendingBootstrapReadItems = null;
    }
    if (!st.readOnly) {
      st.writeExtractor.cancelIdleTimer();
    }
  }

  private abortTurnWork(st: SessionRuntimeState, reason: string): void {
    const err = new Error(reason);
    st.activeReply?.abort(err);
    st.activeReply = undefined;
    if (!st.turnAbortController.signal.aborted) {
      st.turnAbortController.abort(err);
    }
    if (st.activeWatcherAbortController && !st.activeWatcherAbortController.signal.aborted) {
      st.activeWatcherAbortController.abort(err);
    }
    st.activeWatcherAbortController = null;
    st.pendingWatcherInjection = null;
  }

  private async loadBootstrap(
    st: SessionRuntimeState,
    signal?: AbortSignal,
    injectImmediatelyIfIdle: boolean = false,
  ): Promise<void> {
    try {
      const resp = await this.client.bootstrap(
        {
          scope: st.scope,
          max_tokens: this.config.bootstrapMaxTokens,
          title_map_limit: this.config.bootstrapTitleMapLimit,
        },
        signal,
      );
      const nowMs = this.config.now();
      const rendered = renderBootstrapBlock(resp, nowMs);
      if (!rendered || signal?.aborted) return;

      const readItems = bootstrapToReadItems(resp, nowMs);
      if (injectImmediatelyIfIdle && st.agent && st.agent.status === "idle") {
        st.agent.inject(
          createAdapterUserMessage(rendered, "instructions", { stage: "bootstrap" }),
        );
        st.pendingBootstrapText = null;
        st.pendingBootstrapReadItems = readItems.length > 0 ? readItems : null;
      } else {
        st.pendingBootstrapText = rendered;
        st.pendingBootstrapReadItems = readItems.length > 0 ? readItems : null;
      }
    } catch (err) {
      this.log(
        `bootstrap failed (non-blocking): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private markPendingBoundary(st: SessionRuntimeState): void {
    if (st.readOnly || st.disposed || !st.session.append) return;
    const snapshot = this.resolveForkSnapshot(st);
    const isFork = snapshot
      ? resolveSidecarRoute(this.config, snapshot).mode === "fork"
      : this.config.sidecarMode !== "parallel_shadow";
    if (isFork) {
      st.writeExtractor.markPendingBoundary();
    }
  }

  private handleSessionEvent(st: SessionRuntimeState, event: DshSessionEvent): void {
    const data = event.data;

    switch (event.type) {
      case "step/start": {
        // DSH forbids reentrant append while publishing a session event. The next
        // microtask runs before request assembly and before new input is committed.
        if (st.writeExtractor.needsCheckpoint) queueMicrotask(() => this.markPendingBoundary(st));
        break;
      }
      case "turn/start": {
        const turnNum = typeof data?.["turn"] === "number" ? data["turn"] : null;
        if (turnNum === null || st.lastSeenTurnNumber !== turnNum) {
          this.beginNewTurn(st, turnNum);
        }
        break;
      }

      case "user/message": {
        const msg = data as unknown as DshMessage | undefined;
        if (msg && msg.role === "user" && isHumanUserMessage(msg)) {
          this.countUserMessageOnce(st, msg);
        }
        break;
      }

      case "assistant/message": {
        const msg = data?.["message"] as DshMessage | undefined;
        st.pendingToolBatchCallIds.clear();
        st.deferredWatcherTrigger = null;
        if (msg) {
          const callIds = extractAssistantToolCallIds(msg);
          for (const cid of callIds) {
            st.pendingToolBatchCallIds.add(cid);
          }
        }
        break;
      }

      case "tool/call": {
        const callId = typeof data?.["callId"] === "string" ? data["callId"] : "";
        const name = typeof data?.["name"] === "string" ? data["name"] : "";
        if (callId && name) {
          st.callIdToToolName.set(callId, name);
        }
        if (callId) {
          st.pendingToolBatchCallIds.add(callId);
        }
        break;
      }

      case "tool/result": {
        const msg = data?.["message"] as DshMessage | undefined;
        const callId =
          (typeof msg?.toolCallId === "string" && msg.toolCallId.length > 0
            ? msg.toolCallId
            : undefined) ??
          (typeof msg?.callId === "string" && msg.callId.length > 0 ? msg.callId : undefined) ??
          (typeof msg?.source?.["callId"] === "string"
            ? (msg.source["callId"] as string)
            : "");
        if (callId) {
          st.pendingToolBatchCallIds.delete(callId);
        }
        const toolName =
          (callId ? st.callIdToToolName.get(callId) : undefined) ??
          (typeof data?.["name"] === "string" ? data["name"] : "unknown_tool");
        const isError = Boolean(msg?.isError || data?.["error"]);

        let wantsWatch = false;
        let failedTool: { name: string; errorSummary: string } | undefined;

        if (isError) {
          st.stepsSinceLastWatch = 0;
          wantsWatch = true;
          failedTool = {
            name: toolName,
            errorSummary: extractToolErrorSummary(data),
          };
        } else {
          if (
            toolName !== "memory_search" &&
            toolName !== "memory_get" &&
            toolName !== "trigger_memory_update" &&
            toolName !== "session_search"
          ) {
            st.recentSuccessfulTools.add(toolName);
          }
          st.stepsSinceLastWatch++;
          if (st.stepsSinceLastWatch >= this.config.readWatcherStepInterval) {
            st.stepsSinceLastWatch = 0;
            wantsWatch = true;
          }
        }

        // D1: Wait until the full parallel tool batch completes before launching Read Watcher
        // so the Fork snapshot includes ALL paired tool_results (never half a parallel batch!).
        if (st.pendingToolBatchCallIds.size > 0) {
          if (wantsWatch) {
            if (failedTool) {
              st.deferredWatcherTrigger = { failedTool };
            } else if (!st.deferredWatcherTrigger) {
              st.deferredWatcherTrigger = {};
            }
          }
        } else if (wantsWatch || st.deferredWatcherTrigger !== null) {
          const triggerFailedTool = failedTool ?? st.deferredWatcherTrigger?.failedTool;
          st.deferredWatcherTrigger = null;
          this.launchReadWatcherAsync(st, triggerFailedTool);
        }
        break;
      }

      case "turn/end": {
        st.pendingToolBatchCallIds.clear();
        st.deferredWatcherTrigger = null;
        this.abortTurnWork(st, "Turn ended");
        const endedTurn =
          typeof data?.["turn"] === "number" && data["turn"] > 0
            ? data["turn"]
            : this.activeTurnNumber(st);
        if (!st.readOnly) {
          const p = st.writeExtractor.onTurnEnd(endedTurn);
          if (p) {
            void p
              .catch((err) => {
                this.log(
                  `turn/end write extractor error: ${err instanceof Error ? err.message : String(err)}`,
                );
              })
              .finally(() => {
                this.maybeTriggerAutoConsolidation(st);
              });
          } else {
            this.maybeTriggerAutoConsolidation(st);
          }
        }
        break;
      }

      case "compaction/start": {
        // Abort any active turn watcher before pre-compaction extraction runs.
        this.abortTurnWork(st, "Compaction started");
        if (!st.readOnly) {
          // D4: Synchronously freeze pre-compaction snapshot & enqueue before history rewrites.
          void st.writeExtractor.onPreCompact(this.activeTurnNumber(st)).catch((err) => {
            this.log(
              `pre-compact write extractor error: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }
        break;
      }

      case "compaction/end": {
        // D4: If compaction failed (`data.error` present), preserve cursor/dirty/shadow and do NOT re-bootstrap!
        const compactionError = data?.["error"];
        const hasError =
          (typeof compactionError === "string" && compactionError.trim().length > 0) ||
          (compactionError !== undefined &&
            compactionError !== null &&
            compactionError !== false &&
            typeof compactionError !== "string");
        const postMessages = st.session.deriveMessages();
        if (!st.readOnly) {
          st.writeExtractor.onCompactionEnd(
            postMessages.length,
            st.session.seq ?? postMessages.length,
            compactionError,
          );
        }
        st.shadowSession.onCompactionEnd(compactionError);
        if (!hasError) {
          void this.loadBootstrap(st, undefined, st.agent?.status === "idle");
        }
        break;
      }

      default:
        break;
    }
  }

  /**
   * Launch an asynchronous, non-blocking Fork Read Watcher bound to the current
   * Turn's AbortController and turnEpoch.
   */
  private launchReadWatcherAsync(
    st: SessionRuntimeState,
    failedTool?: { name: string; errorSummary: string },
  ): void {
    if (st.disposed || st.turnAbortController.signal.aborted) return;

    const llm = this.resolveLlm(st);
    const snapshot = this.resolveForkSnapshot(st);
    if (!llm || !snapshot) return;

    // Supersede any older watcher still running inside the same turn.
    if (st.activeWatcherAbortController && !st.activeWatcherAbortController.signal.aborted) {
      st.activeWatcherAbortController.abort(new Error("Superseded by newer Fork Read Watcher"));
    }

    const launchEpoch = st.turnEpoch;
    const turnSignal = st.turnAbortController.signal;
    const watcherController = new AbortController();
    st.activeWatcherAbortController = watcherController;

    const onTurnAbort = (): void => {
      watcherController.abort(turnSignal.reason);
    };
    if (turnSignal.aborted) {
      onTurnAbort();
      return;
    }
    turnSignal.addEventListener("abort", onTurnAbort, { once: true });

    // D1 defense-in-depth: guarantee Fork Read Watcher prefix has zero unpaired tool calls.
    // For Parallel Shadow mode (plain-text transcript delta), pass monotonic rawMessages so
    // Shadow's ingestedMessageIndex stays aligned with Write Extractor without duplicate/shrunk slices.
    const rawMessages = st.session.deriveMessages();
    const { prefix: prefixMessages } = extractCompletePairedPrefix(rawMessages);
    const sidecarRoute = resolveSidecarRoute(this.config, snapshot);
    const watcherMessages =
      sidecarRoute.mode === "parallel_shadow" ? rawMessages : prefixMessages;
    const alreadySurfacedIds = extractAlreadySurfacedIds(watcherMessages);
    const recentSuccessfulTools = [...st.recentSuccessfulTools];
    const launchGeneration = st.shadowSession.getGeneration();
    const unextractedCursorIndex = st.readOnly
      ? undefined
      : st.writeExtractor.getState().cursorMessageIndex;

    const task = (async () => {
      try {
        // Zero-LLM pre-check (<1ms SQLite count): skip launching Read Watcher when
        // DB is empty or every reachable active memory is already in already_surfaced.
        try {
          const preCheck = await this.client.countUnsurfacedCandidates(
            {
              scope: st.scope,
              ...(alreadySurfacedIds.length > 0 ? { exclude_ids: alreadySurfacedIds } : {}),
            },
            watcherController.signal,
          );
          if (
            st.disposed ||
            watcherController.signal.aborted ||
            turnSignal.aborted ||
            st.turnEpoch !== launchEpoch
          ) {
            return;
          }
          if (preCheck.unsurfaced_count === 0) {
            this.log(
              `skipped read watcher (unsurfaced_count=0, total_active=${preCheck.total_active}, surfaced=${alreadySurfacedIds.length})`,
            );
            return;
          }
        } catch (err) {
          if (
            st.disposed ||
            watcherController.signal.aborted ||
            turnSignal.aborted ||
            st.turnEpoch !== launchEpoch
          ) {
            return;
          }
          // Fall back gracefully on transient HTTP/network errors or legacy servers without /v1/watch-candidates.
          this.log(
            `watch-candidates pre-check failed (falling back to watcher): ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        const result = await runForkReadWatcher({
          llm,
          client: this.client,
          snapshot,
          prefixMessages: watcherMessages,
          scope: st.scope,
          sessionId: st.sessionId,
          turnEpoch: launchEpoch,
          alreadySurfacedIds,
          recentSuccessfulTools,
          failedTool,
          maxRounds: this.config.readWatcherMaxRounds,
          maxSelected: this.config.readWatcherMaxSelected,
          timeoutMs: this.config.readWatcherTimeoutMs,
          signal: watcherController.signal,
          sidecarRoute,
          shadowSession: st.shadowSession,
          expectedGeneration: launchGeneration,
          unextractedCursorIndex,
        });

        // Strict turnEpoch + AbortSignal guard: discard stale/aborted outputs silently!
        if (
          !result ||
          st.disposed ||
          watcherController.signal.aborted ||
          turnSignal.aborted ||
          st.turnEpoch !== launchEpoch
        ) {
          return;
        }
        if (result.memories.length > 0) {
          st.pendingWatcherInjection = result;
        }
      } catch (err) {
        this.log(
          `fork read watcher error: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        turnSignal.removeEventListener("abort", onTurnAbort);
        if (st.activeWatcherAbortController === watcherController) {
          st.activeWatcherAbortController = null;
        }
      }
    })();

    st.inFlightWatchers.add(task);
    void task.finally(() => {
      st.inFlightWatchers.delete(task);
    });
  }
}
