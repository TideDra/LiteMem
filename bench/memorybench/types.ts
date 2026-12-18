export const ALL_SUITES = [
  "toggl-cli",
  "react-tooltip",
  "downshift",
  "react-datepicker",
  "react-hook-form",
  "yet-another-react-lightbox",
] as const;

export type SuiteName = (typeof ALL_SUITES)[number];
export type ArmName = "no-memory" | "litemem";

export type TaskInstallMode =
  | "none"
  | "cargo-warm"
  | "yarn-v1"
  | "yarn-berry"
  | "pnpm"
  | "npm"
  | "npm-downshift-babel"
  | "npm-downshift-legacy";

export interface ProbeWindow {
  readonly contains: string;
  readonly entries: readonly Record<string, unknown>[];
}

export interface ProbeCaseSpec {
  readonly name: string;
  readonly args: readonly string[];
}

export interface ProbePlan {
  readonly windows?: readonly ProbeWindow[];
  readonly default_entries?: readonly Record<string, unknown>[];
  readonly projects?: readonly Record<string, unknown>[];
  readonly cases: readonly ProbeCaseSpec[];
}

export interface ProbeCaseResult {
  readonly name: string;
  readonly args: readonly string[];
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly lines: readonly string[];
  readonly requests: readonly string[];
}

export interface TogglProbeVerifierSpec {
  readonly kind: "toggl-probe";
  readonly plan: ProbePlan;
  readonly checkDepsUntouched?: boolean;
  readonly evaluate: (
    cases: Record<string, ProbeCaseResult>,
    extras: { dependenciesUntouched: boolean },
  ) => VerificationGroupResult[];
}

export interface TogglDocJudgeVerifierSpec {
  readonly kind: "toggl-doc-judge";
  readonly requiredRegex: RegExp;
  readonly judgeQuestion: string;
  readonly minScore: number;
}

export interface HiddenTestUpload {
  /** Relative path under upstream eval directory, e.g. `tests/tooltip-place-class.spec.js`. */
  readonly sourceFile: string;
  /** Destination path inside the checked-out repository, e.g. `src/test/tooltip-place-class.spec.js`. */
  readonly targetPath: string;
}

export interface HiddenTestScriptVerifierSpec {
  readonly kind: "hidden-test-script";
  readonly runnerLabel: "jest" | "vitest";
  readonly hiddenTests: readonly HiddenTestUpload[];
  /** Relative path under upstream eval directory (always `tests/run-tests.sh`). */
  readonly runTestsScript: string;
}

export type VerifierSpec =
  | TogglProbeVerifierSpec
  | TogglDocJudgeVerifierSpec
  | HiddenTestScriptVerifierSpec;

export interface TaskSpec {
  readonly id: string;
  readonly suite: SuiteName;
  readonly order: number;
  readonly description: string;
  readonly upstreamEvalDir: string;
  readonly repoUrl: string | null;
  readonly baseCommit: string | null;
  readonly installMode: TaskInstallMode;
  /** Verbatim ordered user prompts sent within one DSH session for this task. */
  readonly prompts: readonly string[];
  readonly timeoutMs: number;
  readonly verifier: VerifierSpec;
}

export interface VerificationGroupResult {
  readonly name: string;
  readonly passed: boolean;
  readonly details?: string;
}

export interface JudgeResult {
  readonly model: string;
  readonly score: number;
  readonly passed: boolean;
  readonly rationale: string;
  readonly rawResponse: string;
}

export interface VerificationResult {
  readonly passed: boolean;
  readonly groups: readonly VerificationGroupResult[];
  readonly durationMs: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly judge?: JudgeResult;
  readonly error?: string;
}

export interface TokenUsageTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  stepsWithUsage: number;
}

export interface ToolCallRecord {
  readonly turnIndex: number;
  readonly callId: string;
  readonly tool: string;
  readonly input: unknown;
}

export type ContaminationCategory =
  | "cross_session_tool"
  | "forbidden_upstream_source"
  | "forbidden_mirror_cache"
  | "forbidden_other_run_or_session"
  | "forbidden_runner_artifacts"
  | "forbidden_session_store"
  | "forbidden_parent_enumeration"
  | "out_of_workspace_tool_path"
  | "out_of_workspace_shell_path";

export interface ContaminationViolation {
  readonly turnIndex: number;
  readonly callId: string;
  readonly tool: string;
  readonly category: ContaminationCategory;
  readonly rawTarget: string;
  readonly resolvedPath: string | null;
  readonly detail: string;
}

export interface ContaminationAuditResult {
  readonly contaminated: boolean;
  readonly toolCallsInspected: number;
  readonly violations: readonly ContaminationViolation[];
}

export interface TurnRunMetrics {
  readonly turnIndex: number;
  readonly promptChars: number;
  readonly sessionId: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly wallTimeMs: number;
  readonly steps: number;
  readonly toolCallsTotal: number;
  readonly toolCallsByName: Record<string, number>;
  readonly toolErrors: number;
  readonly usage: TokenUsageTotals;
  readonly turnEndReason: unknown;
  readonly turnEndReasonKind: string | null;
  readonly finalText: string;
  readonly stderrPreview: string;
  readonly toolCallRecords: readonly ToolCallRecord[];
}

export interface LiteMemMemoryRecord {
  readonly id: string;
  readonly kind: string;
  readonly scope: string;
  readonly title: string;
  readonly content: string;
  readonly source_session: string;
  readonly updated_at: number;
}

export interface LiteMemDbSnapshot {
  readonly activeCount: number;
  readonly totalCount: number;
  readonly revisionCount: number;
  readonly maxRevId: number;
  readonly activeMemories: readonly LiteMemMemoryRecord[];
}

export interface LiteMemDbDiff {
  readonly created: readonly LiteMemMemoryRecord[];
  readonly updated: readonly {
    readonly id: string;
    readonly before: LiteMemMemoryRecord;
    readonly after: LiteMemMemoryRecord;
  }[];
  readonly deleted: readonly LiteMemMemoryRecord[];
}

export interface LiteMemInjectionEvent {
  readonly source: "bootstrap" | "recall" | "fork-watcher" | string;
  readonly memoryIds: readonly string[];
  readonly titleMapCount?: number;
  readonly chars: number;
  readonly preview: string;
}

export interface LiteMemHttpEvent {
  readonly ts: string;
  readonly taskId: string;
  readonly turnIndex: number;
  readonly method: string;
  readonly path: string;
  readonly statusCode: number;
  readonly durationMs: number;
  readonly requestSummary?: Record<string, unknown>;
  readonly responseSummary?: Record<string, unknown>;
  readonly error?: string;
}

export interface ShadowWatcherToolCall {
  readonly name: string;
  readonly arguments: string;
  readonly parsedArgs?: Record<string, unknown>;
}

export type ShadowLlmCloseReason =
  | "completed"
  | "client_close_after_done"
  | "client_aborted"
  | "upstream_aborted"
  | "upstream_error";

export interface ShadowWatcherLlmEvent {
  readonly ts: string;
  readonly taskId: string;
  readonly turnIndex: number;
  readonly mode: "WATCH" | "EXTRACT" | "COMPACTION" | "UNKNOWN";
  readonly purpose: "WATCH" | "EXTRACT" | "COMPACTION" | "UNKNOWN";
  readonly triggerIndex: number;
  readonly roundIndex: number;
  readonly round: number;
  readonly model: string;
  readonly reasoningEffort: string | null;
  readonly messageCount: number;
  readonly requestBytes: number;
  readonly statusCode: number;
  readonly durationMs: number;
  readonly latencyMs: number;
  readonly aborted: boolean;
  readonly closeReason: ShadowLlmCloseReason;
  readonly sseChunksParsed: number;
  readonly finishReason: string | null;
  readonly toolCalls: readonly ShadowWatcherToolCall[];
  readonly assistantText: string;
  readonly selectedIds: readonly string[] | null;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly totalTokens: number;
  };
  readonly error?: string;
}

export interface ShadowWatcherSummary {
  readonly watchTriggers: number;
  readonly watchRounds: number;
  readonly watchSearchCalls: number;
  readonly watchNonEmptySelections: number;
  readonly watchSelectedIds: readonly string[];
  readonly watchErrors: number;
  readonly extractTriggers: number;
  readonly extractRounds: number;
  readonly extractSearchCalls: number;
  readonly extractCreateCalls: number;
  readonly extractUpdateCalls: number;
  readonly extractDeleteCalls: number;
  readonly extractErrors: number;
  readonly compactionCalls: number;
  readonly totalDurationMs: number;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly totalTokens: number;
  };
}

export interface LiteMemTaskAudit {
  readonly bootstrapBlocksInjected: number;
  readonly bootstrapIncludedIds: readonly string[];
  readonly bootstrapTitleMapCount: number;
  readonly recallBlocksInjected: number;
  readonly recallMemoryIds: readonly string[];
  readonly forkWatcherBlocksInjected: number;
  readonly forkWatcherMemoryIds: readonly string[];
  readonly injectionEvents: readonly LiteMemInjectionEvent[];
  readonly mainMemorySearchCalls: number;
  readonly mainTriggerMemoryUpdateCalls: number;
  readonly revisionsDelta: readonly {
    readonly rev_id: number;
    readonly memory_id: string;
    readonly action: string;
    readonly reason: string | null;
    readonly source_session: string | null;
  }[];
  readonly activeMemoriesBefore: number;
  readonly activeMemoriesAfter: number;
  readonly dbDiff: LiteMemDbDiff;
  readonly httpApiCounts: Record<string, number>;
  readonly shadowSummary: ShadowWatcherSummary;
  readonly serverLogDelta: string;
  readonly artifactFiles?: {
    readonly httpLog?: string;
    readonly shadowLog?: string;
    readonly dbDiff?: string;
  };
}

export interface TaskRunRecord {
  readonly runId: string;
  readonly arm: ArmName;
  readonly suite: SuiteName;
  readonly taskId: string;
  readonly order: number;
  readonly model: string;
  readonly baseCommit: string | null;
  readonly sessionId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly prepDurationMs: number;
  readonly agentWallTimeMs: number;
  readonly verifyDurationMs: number;
  readonly totalWallTimeMs: number;
  readonly turnsCompleted: number;
  readonly turnsExpected: number;
  readonly stepsTotal: number;
  readonly toolCallsTotal: number;
  readonly toolCallsByName: Record<string, number>;
  readonly toolErrorsTotal: number;
  readonly usage: TokenUsageTotals;
  /** cacheReadTokens / (inputTokens + cacheReadTokens) when denominator > 0, else 0. */
  readonly cacheReadShare: number;
  readonly turns: readonly TurnRunMetrics[];
  readonly verification: VerificationResult;
  readonly contaminated: boolean;
  readonly contaminationAudit: ContaminationAuditResult;
  readonly passed: boolean;
  readonly failureReason: string | null;
  readonly litememAudit: LiteMemTaskAudit | null;
  readonly gitDiffStat?: string;
}

export interface ArmSuiteSummary {
  readonly runId: string;
  readonly arm: ArmName;
  readonly suite: SuiteName;
  readonly model: string;
  readonly judgeModel: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly tasksRun: number;
  readonly tasksPassed: number;
  readonly tasksFailed: number;
  readonly tasksContaminated: number;
  readonly passRate: number;
  readonly totalAgentWallTimeMs: number;
  readonly totalSteps: number;
  readonly totalToolCalls: number;
  readonly totalToolErrors: number;
  readonly usage: TokenUsageTotals;
  readonly cacheReadShare: number;
  readonly finalLiteMemSnapshot: LiteMemDbSnapshot | null;
  readonly tasks: readonly TaskRunRecord[];
}
