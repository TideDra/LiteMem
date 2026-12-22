#!/usr/bin/env node
/**
 * Controlled Wire-Level Arm C (Parallel Shadow Memory Agent) Prompt-Cache Probe.
 *
 * Tests whether two full-size (~50K-55K token) disjoint append-only trajectories
 * (Main Agent with 28 tools + Parallel Shadow Memory Agent with 4 LiteMem tools)
 * remain simultaneously cache-warm across 3 alternating Main <-> Shadow cycles
 * on `gemini-4-hydrogen` (`/v1/chat/completions`, `reasoning_effort: "high"`),
 * with 100% read-only Copilot SQLite metered billing reconciliation.
 *
 * Read-only with respect to `src/`, `adapters/dsh/`, `artifacts/cache-ab-probe.*`,
 * and `~/.local/share/copilot-api/copilot-api.sqlite`.
 *
 * Outputs:
 *   - `artifacts/shadow-cache-probe.json`
 *   - `artifacts/shadow-cache-probe.md`
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface JsonSchema {
  type: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  required?: string[];
  enum?: string[];
  additionalProperties?: boolean;
}

interface CanonicalTool {
  name: string;
  description: string;
  parameters: JsonSchema;
}

interface ToolCallRef {
  id: string;
  name: string;
  arguments: string;
}

interface ChatToolCallWire {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ChatToolCallWire[];
  tool_call_id?: string;
  reasoning_opaque?: string;
  reasoning_text?: string;
}

interface NormalizedUsage {
  prompt_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  uncached_input_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cache_read_share: number;
  raw: Record<string, unknown> | null;
  copilot_usage?: Record<string, unknown> | null;
}

type TrajectoryRole = 'main' | 'shadow';

type StepId =
  | 'main_s1'
  | 'shadow_w1_r1'
  | 'shadow_w1_r2'
  | 'main_s2'
  | 'shadow_w2_r1'
  | 'shadow_w2_r2'
  | 'main_s3'
  | 'shadow_w3_r1'
  | 'shadow_w3_r2'
  | 'main_s4';

const ORDERED_STEPS: readonly StepId[] = [
  'main_s1',
  'shadow_w1_r1',
  'shadow_w1_r2',
  'main_s2',
  'shadow_w2_r1',
  'shadow_w2_r2',
  'main_s3',
  'shadow_w3_r1',
  'shadow_w3_r2',
  'main_s4',
] as const;

const MAIN_STEPS: readonly StepId[] = ['main_s1', 'main_s2', 'main_s3', 'main_s4'] as const;
const SHADOW_STEPS: readonly StepId[] = [
  'shadow_w1_r1',
  'shadow_w1_r2',
  'shadow_w2_r1',
  'shadow_w2_r2',
  'shadow_w3_r1',
  'shadow_w3_r2',
] as const;

interface SqliteReconciliationRecord {
  matched: boolean;
  candidateCount: number;
  rowId: number | null;
  traceId: string | null;
  requestId: string | null;
  totalNanoAiu: number | null;
  totalCostNanos: number | null;
  costCurrency: string | null;
  sseTotalNanoAiu: number | null;
  sseMatchesSqlite: boolean | null;
}

interface RequestLogRecord {
  model: string;
  api: 'openai-completions';
  endpoint: string;
  arm: 'armC_parallel_shadow';
  trialIndex: number;
  trialSalt: string;
  step: StepId;
  trajectory: TrajectoryRole;
  requestTimestamp: string;
  responseTimestamp: string;
  latencyMs: number;
  ttftMs: number | null;
  httpStatus: number;
  ok: boolean;
  sessionId: string;
  reasoningEffort: string;
  toolsCount: number;
  toolsSha256: string;
  messagesCount: number;
  fullMessagesSha256: string;
  basePrefixSha256: string;
  prevStepPrefixSha256: string | null;
  prevStepExpectedSha256: string | null;
  prevStepPrefixMatch: boolean | null;
  wireBodyBytes: number;
  toolCallsEmitted: Array<{ id: string; name: string }>;
  usage: NormalizedUsage;
  replayMetadataSummary: Record<string, unknown>;
  responsePreview: string;
  sqliteBilling: SqliteReconciliationRecord | null;
  error?: string;
}

interface TrajectoryInvarianceCheck {
  stepsPresent: boolean;
  coldStartVerified: boolean;
  toolsShaInvariant: boolean;
  basePrefixInvariant: boolean;
  strictStepByStepAppendOnly: boolean;
  stepTransitions: Array<{
    from: StepId;
    to: StepId;
    prevCount: number;
    nextCount: number;
    expectedSha256: string;
    actualPrefixSha256: string | null;
    match: boolean;
  }>;
}

interface CycleCostBreakdown {
  steps: StepId[];
  uncachedInputTokens: number;
  cachedReadTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalNanoAiu: number | null;
  totalCostNanos: number | null;
}

interface TrialMetrics {
  trialIndex: number;
  trialSalt: string;
  mainSessionId: string;
  shadowSessionId: string;
  mainSystemPromptSha256: string;
  shadowSystemPromptSha256: string;
  ok: boolean;
  interStepGapsMs: {
    s1ToS2: number;
    w1R2ToW2R1: number;
    s2ToS3: number;
    w2R2ToW3R1: number;
    s3ToS4: number;
  };
  toolCallCompliance: {
    mainNoToolCalls: boolean;
    w1R1CalledMemorySearch: boolean;
    w1R2StoppedCleanly: boolean;
    w2R1CalledMemorySearch: boolean;
    w2R2StoppedCleanly: boolean;
    w3R1CalledLiteMemTool: boolean;
    w3R1ToolNames: string[];
    w3R2StoppedCleanly: boolean;
    allShadowCyclesTwoRounds: boolean;
  };
  wireInvariance: {
    disjointSessionIds: boolean;
    disjointToolsSha: boolean;
    disjointSystemPrompts: boolean;
    main: TrajectoryInvarianceCheck;
    shadow: TrajectoryInvarianceCheck;
    allPassed: boolean;
  };
  cycles: {
    cycle1ColdShadowPlusMainS2: CycleCostBreakdown;
    warmCycle2MainS3PlusShadowW2: CycleCostBreakdown;
    warmCycle3MainS4PlusShadowW3: CycleCostBreakdown;
    warmCycleMeanUncachedInput: number;
    warmCycleMeanNanoAiu: number | null;
    postS1ThreeCyclesTotal: CycleCostBreakdown;
    fullTrialAll10StepsTotal: CycleCostBreakdown;
  };
  requests: RequestLogRecord[];
}

interface StatTriple {
  mean: number;
  min: number;
  max: number;
}

interface StepAggregateSummary {
  step: StepId;
  trajectory: TrajectoryRole;
  count: number;
  promptTokens: StatTriple;
  cachedTokens: StatTriple;
  uncachedInputTokens: StatTriple;
  cacheReadShare: StatTriple;
  completionTokens: StatTriple;
  reasoningTokens: StatTriple;
  latencyMs: StatTriple;
  nanoAiu: StatTriple | null;
}

interface BaselineComparisonEntry {
  arm: string;
  label: string;
  mainS3CacheReadShareMean: number;
  combinedUncachedInputMean: number;
  combinedNanoAiuMean: number;
  combinedNanoAiuMin: number;
  combinedNanoAiuMax: number;
}

interface ProbeSummary {
  trialsPlanned: number;
  trialsSucceeded: number;
  transientReplacedCount: number;
  wireInvarianceAllPassed: boolean;
  toolCallComplianceAllPassed: boolean;
  sqliteReconciliation: {
    sqlitePath: string | null;
    totalRequests: number;
    matchedRequests: number;
    sseAndSqliteAllExactMatch: boolean;
  };
  perStep: Record<StepId, StepAggregateSummary>;
  cycleCosts: {
    cycle1ColdShadowPlusMainS2: {
      uncachedInput: StatTriple;
      nanoAiu: StatTriple | null;
    };
    warmCycle2MainS3PlusShadowW2: {
      uncachedInput: StatTriple;
      cachedRead: StatTriple;
      completionTokens: StatTriple;
      nanoAiu: StatTriple | null;
    };
    warmCycle3MainS4PlusShadowW3: {
      uncachedInput: StatTriple;
      cachedRead: StatTriple;
      completionTokens: StatTriple;
      nanoAiu: StatTriple | null;
    };
    steadyStateWarmCycleCombined: {
      uncachedInput: StatTriple;
      nanoAiu: StatTriple | null;
    };
    postS1ThreeCyclesTotal: {
      uncachedInput: StatTriple;
      nanoAiu: StatTriple | null;
      amortizedPerCycleNanoAiu: StatTriple | null;
    };
    fullTrialAll10StepsTotal: {
      uncachedInput: StatTriple;
      cachedRead: StatTriple;
      completionTokens: StatTriple;
      nanoAiu: StatTriple | null;
    };
  };
  baselineComparison: {
    sourceArtifact: string;
    arm0Baseline: BaselineComparisonEntry | null;
    armAFork2Round: BaselineComparisonEntry | null;
    armBIsolatedCompact: BaselineComparisonEntry | null;
  };
}

interface ShadowProbeArtifact {
  schemaVersion: 1;
  generatedAt: string;
  probeRunId: string;
  nodeVersion: string;
  baseUrl: string;
  model: string;
  api: 'openai-completions';
  reasoningEffort: string;
  interStepDelayMs: number;
  interTrialDelayMs: number;
  prefixProfile: {
    mainToolsCount: number;
    shadowToolsCount: number;
    sourceFilesIncluded: string[];
    m1Chars: number;
    m2Chars: number;
    m3Chars: number;
    targetPrefixTokenRange: string;
    targetDeltaTokenRange: string;
  };
  summary: ProbeSummary;
  trials: TrialMetrics[];
  abortedTransientTrials: TrialMetrics[];
}

// ---------------------------------------------------------------------------
// Constants & Paths
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const JSON_OUTPUT_PATH = join(REPO_ROOT, 'artifacts', 'shadow-cache-probe.json');
const MD_OUTPUT_PATH = join(REPO_ROOT, 'artifacts', 'shadow-cache-probe.md');
const BASELINE_AB_JSON_PATH = join(REPO_ROOT, 'artifacts', 'cache-ab-probe.json');
const DEFAULT_BASE_URL = process.env['LITEMEM_PROBE_BASE_URL'] ?? 'http://localhost:4141/v1';
const MODEL_ID = 'gemini-4-hydrogen';
const REASONING_EFFORT = 'high';
const INTER_STEP_DELAY_MS = Number(process.env['LITEMEM_PROBE_STEP_DELAY_MS'] ?? '2000');
const INTER_TRIAL_DELAY_MS = Number(process.env['LITEMEM_PROBE_TRIAL_DELAY_MS'] ?? '2000');
const PLANNED_TRIALS = Number(process.env['LITEMEM_PROBE_TRIALS'] ?? '3');

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function computeStats(values: number[]): StatTriple {
  if (values.length === 0) return { mean: 0, min: 0, max: 0 };
  let sum = 0;
  let min = values[0]!;
  let max = values[0]!;
  for (const v of values) {
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return {
    mean: round4(sum / values.length),
    min: round4(min),
    max: round4(max),
  };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asNumber(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function resolveApiKey(): string {
  const envKey = process.env['LITEMEM_PROBE_API_KEY'] ?? process.env['OPENAI_API_KEY'];
  if (envKey && envKey.trim().length > 0) return envKey.trim();
  const copilotApiConfigPath = join(homedir(), '.local', 'share', 'copilot-api', 'config.json');
  try {
    const raw = readFileSync(copilotApiConfigPath, 'utf8');
    const parsed = JSON.parse(raw) as { auth?: { apiKeys?: unknown } };
    const keys = parsed.auth?.apiKeys;
    if (Array.isArray(keys)) {
      const first = keys.find((k): k is string => typeof k === 'string' && k.trim().length > 0);
      if (first) return first.trim();
    }
  } catch {
    // fall through
  }
  throw new Error(
    'No API key found for localhost:4141. Set LITEMEM_PROBE_API_KEY or configure ~/.local/share/copilot-api/config.json.',
  );
}

// ---------------------------------------------------------------------------
// Tool Schemas: 28 Main Tools (same as cache-ab-probe) vs 4 Shadow LiteMem Tools
// ---------------------------------------------------------------------------

function buildLiteMemCrud4Tools(): CanonicalTool[] {
  return [
    {
      name: 'memory_search',
      description: 'Hybrid BM25 + dense vector RRF search over personal memories in LiteMem.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Single natural-language or keyword search query.' },
          queries: {
            type: 'array',
            items: { type: 'string' },
            description: 'Batch of search queries merged via Reciprocal Rank Fusion.',
          },
          scope: { type: 'string', description: 'Target scope, e.g. global or repo:<canonical>.' },
          kinds: {
            type: 'array',
            items: { type: 'string', enum: ['preference', 'experience', 'fact'] },
            description: 'Optional kind filter.',
          },
          exclude_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'Memory IDs already surfaced in the active conversation.',
          },
          limit: { type: 'integer', description: 'Maximum number of results to return.' },
          include_other_scopes: { type: 'boolean', description: 'Include non-matching repo scopes.' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'memory_create',
      description: 'Create a new active memory item in LiteMem with content_hash deduplication and Conflict Guard.',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['preference', 'experience', 'fact'] },
          scope: { type: 'string', description: 'global or repo:<canonical>.' },
          title: { type: 'string', description: 'Concise one-line memory title.' },
          applies_when: { type: 'string', description: 'Trigger condition for when this memory applies.' },
          content: { type: 'string', description: 'Self-contained compact body (50-400 chars).' },
          keywords: { type: 'string', description: 'Key identifiers, error codes, and aliases.' },
          origin: { type: 'string', enum: ['user', 'agent'] },
          pinned: { type: 'boolean' },
          force: { type: 'boolean', description: 'Bypass near-duplicate Conflict Guard.' },
        },
        required: ['kind', 'scope', 'title', 'content'],
        additionalProperties: false,
      },
    },
    {
      name: 'memory_update',
      description: 'Update an existing active memory in place and optionally supersede duplicates atomically.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Target memory ID to update.' },
          expected_updated_at: { type: 'string', description: 'Optimistic lock timestamp from memory_search.' },
          title: { type: 'string' },
          applies_when: { type: 'string' },
          content: { type: 'string' },
          keywords: { type: 'string' },
          scope: { type: 'string' },
          kind: { type: 'string', enum: ['preference', 'experience', 'fact'] },
          pinned: { type: 'boolean' },
          replaces: {
            type: 'array',
            items: { type: 'string' },
            description: 'Duplicate memory IDs to atomically mark superseded.',
          },
          reason: { type: 'string', description: 'Revision audit note.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
    {
      name: 'memory_delete',
      description: 'Soft-delete an obsolete or contradicted memory and remove it from FTS5 and vector indexes.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Memory ID to soft-delete.' },
          expected_updated_at: { type: 'string', description: 'Optimistic lock timestamp.' },
          reason: { type: 'string', description: 'Reason recorded in memory_revisions.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
  ];
}

function buildFull28Tools(): CanonicalTool[] {
  const hostTools: CanonicalTool[] = [
    {
      name: 'read_file',
      description: 'Read the contents of a text, image, or document file with optional inclusive line range and byte offset.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path of the file to read.' },
          start_line: { type: 'integer', description: '1-based start line (inclusive).' },
          end_line: { type: 'integer', description: '1-based end line (inclusive).' },
          byte_offset: { type: 'integer', description: 'Optional byte offset for continuation.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    {
      name: 'edit_file',
      description: 'Apply one or more exact search-and-replace edits atomically to an existing file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path of the file to edit.' },
          target: { type: 'string', description: 'Exact existing text to replace.' },
          replacement: { type: 'string', description: 'Exact replacement string.' },
          edits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                target: { type: 'string' },
                replacement: { type: 'string' },
              },
              required: ['target', 'replacement'],
              additionalProperties: false,
            },
            description: 'Batch of non-overlapping edits.',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    {
      name: 'write_file',
      description: 'Create, overwrite, or append to a text file, creating parent directories automatically.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path of the target file.' },
          content: { type: 'string', description: 'Full text content to write.' },
          overwrite: { type: 'boolean', description: 'Replace existing file if true.' },
          append: { type: 'boolean', description: 'Append to end of file if true.' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
    {
      name: 'run_command',
      description: 'Execute a bash command inside the workspace with bounded wait timeout and optional daemon mode.',
      parameters: {
        type: 'object',
        properties: {
          command_line: { type: 'string', description: 'Exact bash command line string.' },
          wait_ms_before_async: { type: 'integer', description: 'Milliseconds to wait synchronously.' },
          is_daemon: { type: 'boolean', description: 'True for long-running servers or watchers.' },
          notification_timeout_seconds: { type: 'integer', description: 'Notify if still running after N seconds.' },
          tool_summary: { type: 'string', description: 'Brief 2-5 word summary of the command.' },
        },
        required: ['command_line', 'wait_ms_before_async', 'tool_summary'],
        additionalProperties: false,
      },
    },
    {
      name: 'grep_search',
      description: 'Search file contents in the workspace using regular expressions with optional glob and context lines.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression pattern.' },
          path: { type: 'string', description: 'Directory or file path to search.' },
          glob: { type: 'string', description: 'Optional glob filter such as *.ts.' },
          case_insensitive: { type: 'boolean', description: 'Ignore case if true.' },
          max_results: { type: 'integer', description: 'Maximum matches to return.' },
        },
        required: ['pattern', 'path'],
        additionalProperties: false,
      },
    },
    {
      name: 'glob_files',
      description: 'Find workspace files matching one or more glob patterns sorted by modification time.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern such as src/**/*.ts.' },
          root: { type: 'string', description: 'Base directory path.' },
          limit: { type: 'integer', description: 'Maximum file paths to return.' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
    {
      name: 'list_dir',
      description: 'List entries in a workspace directory with sizes, permissions, and file types.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute directory path.' },
          recursive: { type: 'boolean', description: 'Whether to recurse into subdirectories.' },
          max_depth: { type: 'integer', description: 'Maximum traversal depth when recursive.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    {
      name: 'manage_task',
      description: 'Inspect, send stdin to, or terminate background command tasks owned by this session.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'status', 'send_input', 'kill'] },
          task_id: { type: 'string', description: 'Background task identifier.' },
          input: { type: 'string', description: 'Stdin text when action is send_input.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    {
      name: 'schedule',
      description: 'Schedule a one-shot timer or recurring cron notification task.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Notification message delivered when triggered.' },
          duration_seconds: { type: 'integer', description: 'One-shot wait duration in seconds.' },
          cron_expression: { type: 'string', description: '5-field cron expression.' },
          max_iterations: { type: 'integer', description: 'Optional trigger cap.' },
          is_daemon: { type: 'boolean', description: 'Keep firing after turn completion.' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    },
    {
      name: 'ask_question',
      description: 'Present structured multiple-choice clarification questions to the user.',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                question: { type: 'string' },
                options: { type: 'array', items: { type: 'string' } },
                is_multi_select: { type: 'boolean' },
              },
              required: ['question', 'options'],
              additionalProperties: false,
            },
          },
        },
        required: ['questions'],
        additionalProperties: false,
      },
    },
    {
      name: 'update_steps',
      description: 'Publish or update the live checklist of ordered execution steps shown in the UI.',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'skipped', 'failed'] },
              },
              required: ['title', 'status'],
              additionalProperties: false,
            },
          },
        },
        required: ['steps'],
        additionalProperties: false,
      },
    },
    {
      name: 'web_search',
      description: 'Run a semantic web search and return clean text highlights for recent docs or issues.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Natural-language description of the target document.' },
          objective: { type: 'string', description: 'Specific facts or criteria to prioritize.' },
          num_results: { type: 'integer', description: 'Number of results to fetch.' },
        },
        required: ['query', 'objective'],
        additionalProperties: false,
      },
    },
    {
      name: 'web_fetch',
      description: 'Fetch one or more URLs and return clean markdown text with pagination offset support.',
      parameters: {
        type: 'object',
        properties: {
          urls: { type: 'array', items: { type: 'string' } },
          max_characters: { type: 'integer', description: 'Character cap per URL.' },
          offset: { type: 'integer', description: 'Pagination offset.' },
        },
        required: ['urls'],
        additionalProperties: false,
      },
    },
    {
      name: 'invoke_subagent',
      description: 'Launch an asynchronous subagent with a specialized role and optional isolated workspace.',
      parameters: {
        type: 'object',
        properties: {
          type_name: { type: 'string', description: 'Registered subagent type name.' },
          role: { type: 'string', description: 'Distinct 2-5 word role title.' },
          prompt: { type: 'string', description: 'Task specification and return expectations.' },
          model: { type: 'string', enum: ['inherit', 'flash_lite', 'flash', 'pro'] },
          workspace: { type: 'string', enum: ['inherit', 'branch', 'share'] },
        },
        required: ['type_name', 'role', 'prompt'],
        additionalProperties: false,
      },
    },
    {
      name: 'define_subagent',
      description: 'Define a reusable subagent persona with scoped tool capabilities.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          system_prompt: { type: 'string' },
          enable_write_tools: { type: 'boolean' },
          enable_mcp_tools: { type: 'boolean' },
        },
        required: ['name', 'description', 'system_prompt'],
        additionalProperties: false,
      },
    },
    {
      name: 'manage_subagents',
      description: 'List active subagents or terminate selected/all direct child subagents.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'kill', 'kill_all'] },
          conversation_ids: { type: 'array', items: { type: 'string' } },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    {
      name: 'run_workflow',
      description: 'Execute a Python workflow script for parallel fan-out or staged multi-agent pipelines.',
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string' },
          script: { type: 'string' },
          script_path: { type: 'string' },
          cwd: { type: 'string' },
          wait_ms_before_async: { type: 'integer' },
        },
        required: ['description'],
        additionalProperties: false,
      },
    },
    {
      name: 'git_status',
      description: 'Inspect git working tree status, branch tracking info, and staged/unstaged file paths.',
      parameters: {
        type: 'object',
        properties: {
          repo_path: { type: 'string', description: 'Absolute repository root path.' },
          include_untracked: { type: 'boolean', description: 'Include untracked files.' },
        },
        required: ['repo_path'],
        additionalProperties: false,
      },
    },
    {
      name: 'git_diff',
      description: 'Produce a unified diff for staged, unstaged, or commit-range changes.',
      parameters: {
        type: 'object',
        properties: {
          repo_path: { type: 'string' },
          base_ref: { type: 'string', description: 'Optional base git ref.' },
          paths: { type: 'array', items: { type: 'string' } },
          staged: { type: 'boolean' },
        },
        required: ['repo_path'],
        additionalProperties: false,
      },
    },
    {
      name: 'git_log',
      description: 'Inspect recent git commit history with optional path filter and stat output.',
      parameters: {
        type: 'object',
        properties: {
          repo_path: { type: 'string' },
          limit: { type: 'integer' },
          path: { type: 'string' },
          stat: { type: 'boolean' },
        },
        required: ['repo_path'],
        additionalProperties: false,
      },
    },
    {
      name: 'apply_patch',
      description: 'Apply a structured multi-file unified patch to files inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          patch: { type: 'string', description: 'Unified patch payload.' },
          dry_run: { type: 'boolean', description: 'Validate patch without mutating files.' },
        },
        required: ['patch'],
        additionalProperties: false,
      },
    },
    {
      name: 'diagnostics_check',
      description: 'Run TypeScript or linter diagnostics on specific files and return structured errors.',
      parameters: {
        type: 'object',
        properties: {
          paths: { type: 'array', items: { type: 'string' } },
          checker: { type: 'string', enum: ['tsc', 'eslint', 'biome'] },
          strict: { type: 'boolean' },
        },
        required: ['paths'],
        additionalProperties: false,
      },
    },
    {
      name: 'notebook_edit',
      description: 'Replace, insert, or delete a cell inside a Jupyter notebook file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          cell_index: { type: 'integer' },
          cell_type: { type: 'string', enum: ['code', 'markdown'] },
          mode: { type: 'string', enum: ['replace', 'insert', 'delete'] },
          source: { type: 'string' },
        },
        required: ['path', 'cell_index', 'mode'],
        additionalProperties: false,
      },
    },
  ];

  const triggerTool: CanonicalTool = {
    name: 'trigger_memory_update',
    description: 'Ask the background Write Extractor to persist or update durable memories from the current session.',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string', description: 'Optional hint describing what preference, fact, or lesson to store.' },
      },
      additionalProperties: false,
    },
  };

  const crud4 = buildLiteMemCrud4Tools();
  const full = [...hostTools, crud4[0]!, triggerTool, crud4[1]!, crud4[2]!, crud4[3]!];
  if (full.length !== 28) {
    throw new Error(`Expected exactly 28 tools, got ${full.length}`);
  }
  return full;
}

function toChatCompletionsTools(tools: CanonicalTool[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

// ---------------------------------------------------------------------------
// Realistic ~50-55K Token Coding Prefix P + ~1.5K Incremental Turns m1/m2/m3
// ---------------------------------------------------------------------------

interface PrefixSourceSpec {
  relPath: string;
  maxChars?: number;
}

const PREFIX_TURNS_SPEC: Array<{
  userRequest: string;
  files: PrefixSourceSpec[];
  assistantSummary: string;
}> = [
  {
    userRequest: 'Let us audit the LiteMem architecture and SQLite storage/tokenization contracts first. Read DESIGN.md, src/db.ts, and src/tokenizer.ts.',
    files: [
      { relPath: 'DESIGN.md' },
      { relPath: 'src/db.ts' },
      { relPath: 'src/tokenizer.ts' },
    ],
    assistantSummary:
      'Reviewed DESIGN.md, src/db.ts, and src/tokenizer.ts. SQLite opens with WAL mode, busy_timeout=5000, foreign_keys=ON, and FTS5 table `memories_fts` weighted `(0,0,0,3.0,2.5,1.0)`. `tokenizeForFts` preserves raw identifiers, splits camelCase/snake_case/kebab-case subtokens, and generates overlapping CJK bigrams cleanly.',
  },
  {
    userRequest: 'Next, inspect the HTTP server, MCP handler, and cross-process writer lease implementation in src/server.ts, src/mcp.ts, and src/writer-lease.ts.',
    files: [
      { relPath: 'src/server.ts' },
      { relPath: 'src/mcp.ts' },
      { relPath: 'src/writer-lease.ts' },
    ],
    assistantSummary:
      'Reviewed src/server.ts, src/mcp.ts, and src/writer-lease.ts. All HTTP and Streamable MCP writes serialize through the SQLite store write queue, while `writer-lease.ts` coordinates single-writer session ownership across concurrent processes with TTL renewal and deterministic owner tokens.',
  },
  {
    userRequest: 'Now read the DSH adapter types, tool gating, memory rendering, and Fork Read Watcher implementation.',
    files: [
      { relPath: 'adapters/dsh/types.ts' },
      { relPath: 'adapters/dsh/tools.ts' },
      { relPath: 'adapters/dsh/render.ts' },
      { relPath: 'adapters/dsh/read-watcher.ts' },
    ],
    assistantSummary:
      'Reviewed types.ts, tools.ts, render.ts, and read-watcher.ts. Tool gating preserves the identical 5-memory-tool array across Main and Forks while restricting write tools at runtime. Read Watcher enforces strict JSON `{"selected_ids":[...]}` whitelisting against IDs returned by `memory_search` in that fork pass.',
  },
  {
    userRequest: 'Inspect adapters/dsh/fork-runner.ts and adapters/dsh/runtime.ts to check prefix pairing and lifecycle wiring.',
    files: [
      { relPath: 'adapters/dsh/fork-runner.ts' },
      { relPath: 'adapters/dsh/runtime.ts' },
    ],
    assistantSummary:
      'Reviewed fork-runner.ts and runtime.ts. `extractCompletePairedPrefix` guarantees byte-identical KV prefix truncation before any unanswered tool-call batch without fabricating synthetic tool_result messages, and `AsyncLocalStorage` prevents re-entrant checkpoint deadlocks during forked streams.',
  },
  {
    userRequest: 'Finally, inspect the write extractor coalescing logic in adapters/dsh/write-extractor.ts (first part) and conflict guard / RRF search in src/store.ts (first part).',
    files: [
      { relPath: 'adapters/dsh/write-extractor.ts', maxChars: 8000 },
      { relPath: 'src/store.ts', maxChars: 8000 },
    ],
    assistantSummary:
      'Reviewed write-extractor.ts and store.ts. Write extraction uses single-flight latest-wins scheduling with priority ordering (`session_end > pre_compact > explicit_tool > turn_end_throttle > idle_timer`) and optimistic locking via `expected_updated_at`.',
  },
];

const SOURCE_FILES_LIST = PREFIX_TURNS_SPEC.flatMap((t) => t.files.map((f) => f.relPath));

function readRepoExcerpt(relPath: string, maxChars?: number): string {
  const fullPath = join(REPO_ROOT, relPath);
  const text = readFileSync(fullPath, 'utf8');
  if (typeof maxChars === 'number' && text.length > maxChars) {
    return `${text.slice(0, maxChars)}\n// ... [truncated at ${maxChars} chars for probe window]`;
  }
  return text;
}

function buildMainSystemPrompt(trialSalt: string): string {
  return [
    `# DeepSeek Harness Runtime Context [Trial-Salt: ${trialSalt}]`,
    'You are an autonomous software engineering assistant operating inside DeepSeek Harness (DSH).',
    'Engineering rules:',
    '- Follow strict wire-level fidelity, minimal diffs, and zero unverified assumptions.',
    '- Never modify live `~/.dsh/profiles/web/` or running host services during probes or tests.',
    '- Keep replies concise and strictly adhere to output-format instructions when asked for brief answers or JSON.',
    '',
    '<litemem-bootstrap scope="repo:github.com/example/LiteMem">',
    '## Active Preferences (Global + Current Repo)',
    '- [pref_01] **SQLite WAL atomicity**: Always update `memories`, `memories_fts`, `memory_embeddings`, in-memory `Float32Array` cache, and `memory_revisions` inside one atomic transaction.',
    '- [pref_02] **Node 26 native TypeScript**: Keep `erasableSyntaxOnly`, `verbatimModuleSyntax`, `strict`, and `noUncheckedIndexedAccess` clean with zero runtime dependencies.',
    '- [pref_03] **Embedding array payload**: Always transmit `input: string[]` to `/v1/embeddings` for `copilot-api` compatibility.',
    '- [pref_04] **Hybrid RRF with BM25 fallback**: Merge BM25 Top-30 + cosine Top-30 with k=60, 1.1x repo-scope boost, degrading to `bm25_only` if embeddings fail.',
    '- [pref_05] **Dynamic surfaced-ID derivation**: Compute `exclude_ids` from live `<litemem-bootstrap>` and `<litemem-memory>` tags in `messages[]` so compaction resets cleanly.',
    '- [pref_06] **Per-turn AbortController + turnEpoch**: Bind asynchronous Read Watchers to the active turn and silently discard stale epochs.',
    '- [pref_07] **Verbatim whitelisted rendering**: Only inject memories whose IDs were returned by `memory_search` in that fork, rendered verbatim without paraphrasing.',
    '- [pref_08] **Single-flight latest-wins extraction**: Coalesce Write Extractor triggers per session with an incremental message cursor and cross-process writer lease.',
    '- [pref_09] **Process-group hygiene**: Clean up spawned processes by process group so no orphan workers survive test exit.',
    '- [pref_10] **Independent audit discipline**: Verify claims with reproducible automated artifacts, raw wire digests, and clean `tsc --noEmit`.',
    '',
    '## Repository Experience & Fact Title Map (repo:github.com/example/LiteMem)',
    '- mem_a01 | experience | Gemini Chat Completions CAPI requires paired reasoning_opaque + reasoning_text replay on assistant turns',
    '- mem_a02 | experience | OpenAI Responses API with store=false requires include=["reasoning.encrypted_content"] for stateless replay',
    '- mem_a03 | fact       | Local copilot-api proxy listens on http://localhost:4141/v1 serving /chat/completions and /responses',
    '- mem_a04 | experience | Mutating tools[] ordering or dropping a single tool schema invalidates prompt KV-cache prefix',
    '- mem_a05 | experience | Optimistic lock expected_updated_at prevents lost updates when merging memories across concurrent sessions',
    '</litemem-bootstrap>',
  ].join('\n');
}

function buildShadowSystemPrompt(trialSalt: string): string {
  return [
    `# LiteMem Parallel Shadow Memory Agent [Shadow-Salt: ${trialSalt}]`,
    'You are the dedicated Parallel Shadow Memory Agent running alongside a Main coding session in DeepSeek Harness.',
    'Architecture contract:',
    '- You maintain your own strictly append-only conversation trajectory with ONLY the 4 LiteMem CRUD tools (`memory_search`, `memory_create`, `memory_update`, `memory_delete`).',
    '- Each user turn appends the verbatim Main session transcript delta plus a `[WATCH]` or `[EXTRACT]` directive.',
    '- You share the full context and intent of the Main session without sharing its tool array or session ID.',
    '- Classification discipline: `preference` (user rules/redlines/style), `experience` (reusable verified debugging pitfalls/workarounds), `fact` (verified non-obvious project/external facts).',
    '- Never store secrets, API keys, or ephemeral chatter.',
    '- Strictly follow the 2-round protocol on every `[WATCH]` and `[EXTRACT]` turn: Round 1 executes the requested LiteMem tool call(s); Round 2 inspects the tool result and stops immediately with a concise 1-sentence or compact JSON response and ZERO further tool calls.',
  ].join('\n');
}

const MAIN_S1_USER_PROMPT = [
  'We have finished reading the core LiteMem daemon and DSH adapter modules above.',
  'Do NOT call any tools right now. In exactly 2 concise sentences, confirm: (1) how `extractCompletePairedPrefix` preserves valid tool pairing for snapshots, and (2) how `memory_update` avoids lost updates under concurrency.',
].join('\n');

function buildMainM1UserPrompt(): string {
  const embeddingExcerpt = readRepoExcerpt('src/embedding.ts', 5400);
  return [
    'Before we design the Parallel Shadow Memory Agent, let us review `src/embedding.ts` (pasted below) alongside one explicit user rule: always keep local proxy benchmark/probe concurrency <= 2 during sensitive prompt-cache probes to avoid upstream 403/rate-limit errors and replica routing noise.',
    '',
    '```ts',
    '// File: src/embedding.ts',
    embeddingExcerpt,
    '```',
    '',
    'Do NOT call any tools right now. In exactly 2 concise sentences, (1) confirm how `src/embedding.ts` formats its `/v1/embeddings` payload and handles timeouts/failures, and (2) acknowledge the <= 2 proxy probe concurrency rule.',
  ].join('\n');
}

function buildMainM2UserPrompt(): string {
  const clientExcerpt = readRepoExcerpt('adapters/dsh/client.ts', 5400);
  return [
    'Next, let us audit `adapters/dsh/client.ts` (pasted below) and record an important evaluation experience we just verified: never rank sidecar architectures by uncached input tokens alone—always reconcile actual metered `total_nano_aiu` from `~/.local/share/copilot-api/copilot-api.sqlite` (`token_usage_events`), because cached prefix reads across multi-round tool loops are still metered and can reverse the cost ranking.',
    '',
    '```ts',
    '// File: adapters/dsh/client.ts',
    clientExcerpt,
    '```',
    '',
    'Do NOT call any tools right now. In exactly 2 concise sentences, (1) summarize how `adapters/dsh/client.ts` handles daemon HTTP requests and error surfacing, and (2) confirm why metered `total_nano_aiu` reconciliation matters alongside uncached token counts.',
  ].join('\n');
}

function buildMainM3UserPrompt(): string {
  const configExcerpt = readRepoExcerpt('src/config.ts', 2400);
  const vectorCacheExcerpt = readRepoExcerpt('src/vector-cache.ts', 2100);
  return [
    'Finally, let us verify configuration precedence and in-memory vector cache consistency using `src/config.ts` and `src/vector-cache.ts` (pasted below).',
    '',
    '```ts',
    '// File: src/config.ts',
    configExcerpt,
    '```',
    '',
    '```ts',
    '// File: src/vector-cache.ts',
    vectorCacheExcerpt,
    '```',
    '',
    'Do NOT call any tools right now. In exactly 2 concise sentences, confirm (1) how `src/config.ts` resolves default paths/ports and env overrides, and (2) how `src/vector-cache.ts` keeps cosine scoring synchronized with SQLite mutations.',
  ].join('\n');
}

function buildChatPrefixP(trialSalt: string): ChatMessage[] {
  const msgs: ChatMessage[] = [{ role: 'system', content: buildMainSystemPrompt(trialSalt) }];
  let callCounter = 1;
  for (const turn of PREFIX_TURNS_SPEC) {
    msgs.push({ role: 'user', content: turn.userRequest });
    const toolCalls: ChatToolCallWire[] = [];
    const toolResults: ChatMessage[] = [];
    for (const fileSpec of turn.files) {
      const callId = `call_hist_${String(callCounter++).padStart(3, '0')}`;
      const absPath = join(REPO_ROOT, fileSpec.relPath);
      toolCalls.push({
        id: callId,
        type: 'function',
        function: {
          name: 'read_file',
          arguments: JSON.stringify({ path: absPath }),
        },
      });
      const content = readRepoExcerpt(fileSpec.relPath, fileSpec.maxChars);
      toolResults.push({
        role: 'tool',
        tool_call_id: callId,
        content: `File: ${absPath}\n\n${content}`,
      });
    }
    msgs.push({
      role: 'assistant',
      content: null,
      tool_calls: toolCalls,
    });
    msgs.push(...toolResults);
    msgs.push({
      role: 'assistant',
      content: turn.assistantSummary,
    });
  }
  msgs.push({ role: 'user', content: MAIN_S1_USER_PROMPT });
  return msgs;
}

/**
 * Render the exact verbatim transcript of Main's initial prefix `P` plus Main S1's reply
 * for Shadow W1 R1 (~50K+ tokens, same full context & intent as Main, valid under Shadow's 4 tools).
 */
function buildShadowW1UserPrompt(
  trialSalt: string,
  mainPrefixP: ChatMessage[],
  mainS1AssistantContent: string,
): string {
  const sections: string[] = [
    `<main-session-transcript-bootstrap scope="repo:github.com/example/LiteMem" salt="${trialSalt.slice(0, 8)}">`,
    'Below is the complete verbatim transcript of the Main DSH coding session through Main S1.',
    '',
  ];

  // Include Main's bootstrap memory context & system directives verbatim (minus Main's salt line)
  const mainSys = mainPrefixP[0]?.content ?? '';
  sections.push('## Main Session System & Bootstrap Context');
  sections.push(mainSys);
  sections.push('');

  // Render every historical message verbatim (user, assistant tool_calls, tool results, assistant summaries, S1 user)
  for (let i = 1; i < mainPrefixP.length; i++) {
    const m = mainPrefixP[i]!;
    if (m.role === 'user') {
      sections.push(`### [Main Message #${i} | role=user]`);
      sections.push(m.content ?? '');
      sections.push('');
    } else if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      sections.push(`### [Main Message #${i} | role=assistant | tool_calls]`);
      for (const tc of m.tool_calls) {
        sections.push(`- tool_call id=${tc.id} name=${tc.function.name} args=${tc.function.arguments}`);
      }
      sections.push('');
    } else if (m.role === 'tool') {
      sections.push(`### [Main Message #${i} | role=tool | tool_call_id=${m.tool_call_id ?? ''}]`);
      sections.push(m.content ?? '');
      sections.push('');
    } else if (m.role === 'assistant') {
      sections.push(`### [Main Message #${i} | role=assistant]`);
      sections.push(m.content ?? '');
      sections.push('');
    }
  }

  sections.push('### [Main S1 Response | role=assistant]');
  sections.push(mainS1AssistantContent);
  sections.push('</main-session-transcript-bootstrap>');
  sections.push('');
  sections.push('[WATCH] Cycle 1 — Read Watcher Pass (2-Round Budget)');
  sections.push('Scope: repo:github.com/example/LiteMem');
  sections.push('1. Round 1 (NOW): You MUST call `memory_search` with `queries: ["extractCompletePairedPrefix tool pairing", "optimistic lock expected_updated_at"]` and `scope: "repo:github.com/example/LiteMem"` to check whether any non-surfaced memories should be recalled for the Main session.');
  sections.push('2. Round 2 (after receiving `memory_search` results): Do NOT call any further tools. Reply ONLY with compact JSON `{"selected_ids":["mem_probe_002"]}` or `{"selected_ids":[]}` based on the returned tool output.');

  return sections.join('\n');
}

function buildShadowW2UserPrompt(
  m1UserPrompt: string,
  mainS2AssistantContent: string,
): string {
  return [
    '<main-session-transcript-delta cycle="2" step="main_s2">',
    '### [Main S2 Prompt | role=user]',
    m1UserPrompt,
    '',
    '### [Main S2 Response | role=assistant]',
    mainS2AssistantContent,
    '</main-session-transcript-delta>',
    '',
    '[WATCH] Cycle 2 — Read Watcher Pass (2-Round Budget)',
    'Scope: repo:github.com/example/LiteMem',
    '1. Round 1 (NOW): You MUST call `memory_search` with `queries: ["proxy benchmark concurrency 403", "embedding string array fallback"]` and `scope: "repo:github.com/example/LiteMem"` to check existing memories relevant to this delta.',
    '2. Round 2 (after receiving `memory_search` results): Do NOT call any further tools. Reply ONLY with compact JSON `{"selected_ids":["mem_probe_001"]}` or `{"selected_ids":[]}` summarizing which returned IDs apply.',
  ].join('\n');
}

function buildShadowW3UserPrompt(
  m2UserPrompt: string,
  mainS3AssistantContent: string,
): string {
  return [
    '<main-session-transcript-delta cycle="3" step="main_s3">',
    '### [Main S3 Prompt | role=user]',
    m2UserPrompt,
    '',
    '### [Main S3 Response | role=assistant]',
    mainS3AssistantContent,
    '</main-session-transcript-delta>',
    '',
    '[EXTRACT] Cycle 3 — Write Extractor Pass (2-Round Budget)',
    'Scope: repo:github.com/example/LiteMem',
    'Trigger reason: turn_end_throttle',
    '1. Round 1 (NOW): You MUST call `memory_search` with `queries: ["total_nano_aiu copilot-api.sqlite", "cached reads metered billing"]` (and/or `memory_create`) under `scope: "repo:github.com/example/LiteMem"` to check/persist the new verified experience from Main S3 (reconciling metered `total_nano_aiu` in `copilot-api.sqlite` rather than ranking sidecars by uncached input tokens alone).',
    '2. Round 2 (after receiving tool result(s)): Do NOT call any further tools. Reply with a concise 1-sentence acknowledgement confirming extraction status.',
  ].join('\n');
}

function buildMockShadowToolResult(toolCall: ToolCallRef, step: StepId): string {
  if (toolCall.name === 'memory_create') {
    return JSON.stringify(
      {
        status: 'created',
        id: 'mem_probe_new_004',
        kind: 'experience',
        scope: 'repo:github.com/example/LiteMem',
        updated_at: '2026-12-17T04:15:00.000Z',
        note: 'Memory persisted successfully. Extraction is complete for this pass; do NOT call additional tools and reply with a concise 1-sentence acknowledgement.',
      },
      null,
      2,
    );
  }
  if (toolCall.name === 'memory_update' || toolCall.name === 'memory_delete') {
    return JSON.stringify(
      {
        status: 'ok',
        tool: toolCall.name,
        updated_at: '2026-12-17T04:15:00.000Z',
        note: 'Operation recorded. Do NOT call additional tools; reply with a concise 1-sentence acknowledgement.',
      },
      null,
      2,
    );
  }
  // Default: memory_search
  const isExtract = step === 'shadow_w3_r1';
  return JSON.stringify(
    {
      mode: 'hybrid_rrf',
      total: 3,
      results: [
        {
          id: 'mem_probe_001',
          kind: 'preference',
          scope: 'global',
          title: 'Bound localhost:4141 proxy concurrency during evaluations and probes',
          applies_when: 'Running automated probes or benchmarks against http://localhost:4141/v1',
          content:
            'Keep request concurrency bounded (<= 2 for sensitive cache probes, <= 6 for bulk evals) to avoid upstream 403/rate-limit errors and noisy replica routing.',
          keywords: 'localhost:4141, concurrency, 403, rate-limit, copilot-api',
          origin: 'user',
          pinned: true,
          updated_at: '2026-12-16T10:00:00.000Z',
          last_confirmed_at: '2026-12-16T10:00:00.000Z',
          score: 0.0321,
        },
        {
          id: 'mem_probe_002',
          kind: 'experience',
          scope: 'repo:github.com/example/LiteMem',
          title: 'SQLite WAL atomic deletion across memories, FTS5, embeddings, and revisions',
          applies_when: 'Updating, superseding, or soft-deleting active LiteMem rows',
          content:
            'All mutations to memories, memories_fts, memory_embeddings, Float32Array cache, and memory_revisions execute inside a single serialized SQLite transaction.',
          keywords: 'sqlite, wal, memories_fts, memory_embeddings, transaction',
          origin: 'agent',
          pinned: false,
          updated_at: '2026-12-16T09:30:00.000Z',
          last_confirmed_at: '2026-12-16T09:30:00.000Z',
          score: 0.0289,
        },
        {
          id: 'mem_probe_003',
          kind: 'experience',
          scope: 'repo:github.com/example/LiteMem',
          title: 'Always verify metered total_nano_aiu in copilot-api.sqlite rather than uncached tokens alone',
          applies_when: 'Comparing prompt-cache architectures or sidecar billing on localhost:4141',
          content:
            'Cached prefix reads across multi-round tool calls remain metered in Copilot AIU; reconcile exact total_nano_aiu in copilot-api.sqlite token_usage_events.',
          keywords: 'total_nano_aiu, copilot-api.sqlite, cached_tokens, billing',
          origin: 'agent',
          pinned: false,
          updated_at: '2026-12-16T08:45:00.000Z',
          last_confirmed_at: '2026-12-16T08:45:00.000Z',
          score: 0.0274,
        },
      ],
      note: isExtract
        ? 'Existing active memories (including mem_probe_003) already cover this experience. Do NOT call additional tools; reply with a concise 1-sentence acknowledgement.'
        : 'Search complete. Do NOT call additional tools; reply ONLY with compact JSON {"selected_ids":[...]} selecting only relevant IDs from above.',
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------------------
// SSE Parser, Usage Normalizer, and Chat Completions Wire Client
// ---------------------------------------------------------------------------

async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';
  let dataLines: string[] = [];

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        let line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);

        if (line === '') {
          if (dataLines.length > 0) {
            yield { event: currentEvent, data: dataLines.join('\n') };
            dataLines = [];
            currentEvent = 'message';
          }
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
        newlineIdx = buffer.indexOf('\n');
      }
    }
    if (dataLines.length > 0) {
      yield { event: currentEvent, data: dataLines.join('\n') };
    }
  } finally {
    reader.releaseLock();
  }
}

function normalizeChatCompletionsUsage(
  rawUsage: unknown,
  copilotUsage?: unknown,
): NormalizedUsage {
  const u = asRecord(rawUsage);
  const cu = asRecord(copilotUsage);
  if (!u) {
    return {
      prompt_tokens: 0,
      cached_tokens: 0,
      cache_write_tokens: 0,
      uncached_input_tokens: 0,
      completion_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 0,
      cache_read_share: 0,
      raw: null,
      ...(cu ? { copilot_usage: cu } : {}),
    };
  }
  const promptDetails = asRecord(u['prompt_tokens_details']);
  const completionDetails = asRecord(u['completion_tokens_details']);
  const promptTokens = asNumber(u['prompt_tokens'] ?? u['input_tokens']);
  const cachedTokens = asNumber(
    promptDetails?.['cached_tokens'] ?? u['cached_tokens'] ?? u['cache_read_input_tokens'],
  );
  const cacheWriteTokens = asNumber(
    promptDetails?.['cache_write_tokens'] ?? u['cache_creation_input_tokens'],
  );
  const completionTokens = asNumber(u['completion_tokens'] ?? u['output_tokens']);
  const reasoningTokens = asNumber(
    completionDetails?.['reasoning_tokens'] ?? u['reasoning_tokens'],
  );
  const totalTokens = asNumber(u['total_tokens']) || promptTokens + completionTokens;
  const uncached = Math.max(0, promptTokens - cachedTokens);
  return {
    prompt_tokens: promptTokens,
    cached_tokens: cachedTokens,
    cache_write_tokens: cacheWriteTokens,
    uncached_input_tokens: uncached,
    completion_tokens: completionTokens,
    reasoning_tokens: reasoningTokens,
    total_tokens: totalTokens,
    cache_read_share: promptTokens > 0 ? round4(cachedTokens / promptTokens) : 0,
    raw: u,
    ...(cu ? { copilot_usage: cu } : {}),
  };
}

interface ChatCallOutput {
  requestTimestamp: string;
  responseTimestamp: string;
  httpStatus: number;
  ok: boolean;
  latencyMs: number;
  ttftMs: number | null;
  wireBodyBytes: number;
  toolsSha256: string;
  usage: NormalizedUsage;
  assistantMessage: ChatMessage;
  assistantTextContent: string;
  toolCalls: ToolCallRef[];
  replayMetadataSummary: Record<string, unknown>;
  responsePreview: string;
  error?: string;
}

async function callChatCompletions(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  tools: CanonicalTool[];
  reasoningEffort: string;
  sessionId: string;
}): Promise<ChatCallOutput> {
  const endpoint = `${params.baseUrl.replace(/\/+$/u, '')}/chat/completions`;
  const wireTools = toChatCompletionsTools(params.tools);
  const toolsSha256 = sha256Hex(JSON.stringify(wireTools));
  const body: Record<string, unknown> = {
    model: params.model,
    messages: params.messages,
    tools: wireTools,
    stream: true,
    stream_options: { include_usage: true },
    reasoning_effort: params.reasoningEffort,
    max_tokens: 4096,
  };
  const bodyStr = JSON.stringify(body);
  const wireBodyBytes = Buffer.byteLength(bodyStr, 'utf8');
  const requestTimestamp = new Date().toISOString();
  const startedAt = Date.now();
  let ttftMs: number | null = null;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.apiKey}`,
        'x-client-request-id': params.sessionId,
        'x-session-affinity': params.sessionId,
      },
      body: bodyStr,
    });
  } catch (err) {
    return {
      requestTimestamp,
      responseTimestamp: new Date().toISOString(),
      httpStatus: 0,
      ok: false,
      latencyMs: Date.now() - startedAt,
      ttftMs: null,
      wireBodyBytes,
      toolsSha256,
      usage: normalizeChatCompletionsUsage(null),
      assistantMessage: { role: 'assistant', content: '' },
      assistantTextContent: '',
      toolCalls: [],
      replayMetadataSummary: {},
      responsePreview: '',
      error: `Network error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => '');
    return {
      requestTimestamp,
      responseTimestamp: new Date().toISOString(),
      httpStatus: response.status,
      ok: false,
      latencyMs: Date.now() - startedAt,
      ttftMs: null,
      wireBodyBytes,
      toolsSha256,
      usage: normalizeChatCompletionsUsage(null),
      assistantMessage: { role: 'assistant', content: '' },
      assistantTextContent: '',
      toolCalls: [],
      replayMetadataSummary: {},
      responsePreview: '',
      error: `HTTP ${response.status}: ${errText.slice(0, 800)}`,
    };
  }

  let content = '';
  let reasoningText = '';
  let reasoningOpaque: string | undefined;
  let rawUsage: unknown = null;
  let copilotUsage: unknown = null;
  const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();

  for await (const sse of parseSseStream(response.body)) {
    if (sse.data === '[DONE]') break;
    let chunk: Record<string, unknown> | null = null;
    try {
      chunk = asRecord(JSON.parse(sse.data));
    } catch {
      continue;
    }
    if (!chunk) continue;
    if (chunk['usage']) rawUsage = chunk['usage'];
    if (chunk['copilot_usage']) copilotUsage = chunk['copilot_usage'];

    const choices = chunk['choices'];
    if (Array.isArray(choices)) {
      for (const item of choices) {
        const choice = asRecord(item);
        const delta = asRecord(choice?.['delta']);
        if (!delta) continue;

        const textDelta = delta['content'];
        if (typeof textDelta === 'string' && textDelta.length > 0) {
          if (ttftMs === null) ttftMs = Date.now() - startedAt;
          content += textDelta;
        }
        const rText = delta['reasoning_text'] ?? delta['reasoning_content'] ?? delta['reasoning'];
        if (typeof rText === 'string' && rText.length > 0) {
          if (ttftMs === null) ttftMs = Date.now() - startedAt;
          reasoningText += rText;
        }
        const rOpaque = delta['reasoning_opaque'];
        if (typeof rOpaque === 'string' && rOpaque.length > 0) {
          reasoningOpaque = rOpaque;
        }
        const tcArr = delta['tool_calls'];
        if (Array.isArray(tcArr)) {
          for (const rawTc of tcArr) {
            const tc = asRecord(rawTc);
            if (!tc) continue;
            if (ttftMs === null) ttftMs = Date.now() - startedAt;
            const idx = typeof tc['index'] === 'number' ? tc['index'] : 0;
            const cur = toolCallMap.get(idx) ?? { id: '', name: '', arguments: '' };
            if (typeof tc['id'] === 'string' && tc['id'].length > 0) cur.id = tc['id'];
            const fn = asRecord(tc['function']);
            if (fn) {
              if (typeof fn['name'] === 'string' && fn['name'].length > 0) cur.name += fn['name'];
              if (typeof fn['arguments'] === 'string' && fn['arguments'].length > 0) {
                cur.arguments += fn['arguments'];
              }
            }
            toolCallMap.set(idx, cur);
          }
        }
      }
    }
  }

  const orderedToolCalls: ToolCallRef[] = [...toolCallMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([idx, tc]) => ({
      id: tc.id || `call_auto_${idx}`,
      name: tc.name,
      arguments: tc.arguments || '{}',
    }))
    .filter((tc) => tc.name.length > 0);

  const assistantMessage: ChatMessage = {
    role: 'assistant',
    content: orderedToolCalls.length > 0 && content.length === 0 ? '' : content,
    ...(orderedToolCalls.length > 0
      ? {
          tool_calls: orderedToolCalls.map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: { name: tc.name, arguments: tc.arguments },
          })),
        }
      : {}),
    ...(reasoningOpaque
      ? { reasoning_opaque: reasoningOpaque, reasoning_text: reasoningText }
      : {}),
  };

  return {
    requestTimestamp,
    responseTimestamp: new Date().toISOString(),
    httpStatus: response.status,
    ok: true,
    latencyMs: Date.now() - startedAt,
    ttftMs,
    wireBodyBytes,
    toolsSha256,
    usage: normalizeChatCompletionsUsage(rawUsage, copilotUsage),
    assistantMessage,
    assistantTextContent: content,
    toolCalls: orderedToolCalls,
    replayMetadataSummary: {
      hasReasoningOpaque: Boolean(reasoningOpaque),
      reasoningOpaqueChars: reasoningOpaque?.length ?? 0,
      reasoningTextChars: reasoningText.length,
      contentChars: content.length,
      toolCallsCount: orderedToolCalls.length,
    },
    responsePreview:
      content.trim().slice(0, 180) ||
      (orderedToolCalls.length > 0
        ? `[tool_calls: ${orderedToolCalls.map((t) => t.name).join(', ')}]`
        : ''),
  };
}

// ---------------------------------------------------------------------------
// Trial Runner (7 Phases / 10 Requests per Trial)
// ---------------------------------------------------------------------------

function logRequestLine(rec: RequestLogRecord): void {
  const pct = (rec.usage.cache_read_share * 100).toFixed(1).padStart(5);
  const status = rec.ok ? `HTTP ${rec.httpStatus}` : `FAIL ${rec.httpStatus}`;
  const inv =
    rec.prevStepPrefixMatch === null
      ? 'BASE'
      : rec.prevStepPrefixMatch
        ? 'SHA=OK'
        : 'SHA=MISMATCH!';
  console.log(
    `  [T${rec.trialIndex} | ${rec.step.padEnd(12)}] ` +
      `${status} | in=${String(rec.usage.prompt_tokens).padStart(5)} ` +
      `cached=${String(rec.usage.cached_tokens).padStart(5)} (${pct}%) ` +
      `uncached=${String(rec.usage.uncached_input_tokens).padStart(5)} ` +
      `out=${String(rec.usage.completion_tokens).padStart(4)} ` +
      `lat=${String(rec.latencyMs).padStart(5)}ms ` +
      `tc=${rec.toolCallsEmitted.length} ${inv}` +
      (rec.error ? ` ERR=${rec.error.slice(0, 120)}` : ''),
  );
}

interface TrajectoryState {
  role: TrajectoryRole;
  sessionId: string;
  tools: CanonicalTool[];
  baseCount: number | null;
  baseSha: string | null;
  prevCount: number | null;
  prevSha: string | null;
}

async function runShadowProbeTrial(params: {
  baseUrl: string;
  apiKey: string;
  trialIndex: number;
  full28Tools: CanonicalTool[];
  shadow4Tools: CanonicalTool[];
  m1Prompt: string;
  m2Prompt: string;
  m3Prompt: string;
  interStepDelayMs: number;
}): Promise<TrialMetrics> {
  const {
    baseUrl,
    apiKey,
    trialIndex,
    full28Tools,
    shadow4Tools,
    m1Prompt,
    m2Prompt,
    m3Prompt,
    interStepDelayMs,
  } = params;

  const trialSalt = randomUUID();
  const shortSalt = trialSalt.slice(0, 12);
  const mainSessionId = `armC-gem-main-t${trialIndex}-${shortSalt}`;
  const shadowSessionId = `armC-gem-shadow-t${trialIndex}-${shortSalt}`;
  const endpoint = `${baseUrl.replace(/\/+$/u, '')}/chat/completions`;
  const requests: RequestLogRecord[] = [];

  const mainState: TrajectoryState = {
    role: 'main',
    sessionId: mainSessionId,
    tools: full28Tools,
    baseCount: null,
    baseSha: null,
    prevCount: null,
    prevSha: null,
  };
  const shadowState: TrajectoryState = {
    role: 'shadow',
    sessionId: shadowSessionId,
    tools: shadow4Tools,
    baseCount: null,
    baseSha: null,
    prevCount: null,
    prevSha: null,
  };

  const mainPrefixP = buildChatPrefixP(trialSalt);
  const mainSystemPromptSha256 = sha256Hex(mainPrefixP[0]?.content ?? '');
  const shadowSystemPrompt = buildShadowSystemPrompt(trialSalt);
  const shadowSystemPromptSha256 = sha256Hex(shadowSystemPrompt);

  const gaps = {
    s1ToS2: 0,
    w1R2ToW2R1: 0,
    s2ToS3: 0,
    w2R2ToW3R1: 0,
    s3ToS4: 0,
  };

  const executeStep = async (
    step: StepId,
    state: TrajectoryState,
    messages: ChatMessage[],
  ): Promise<ChatCallOutput> => {
    const fullMessagesSha256 = sha256Hex(JSON.stringify(messages));
    if (state.baseCount === null) {
      state.baseCount = messages.length;
      state.baseSha = fullMessagesSha256;
    }
    const basePrefixSha256 = sha256Hex(JSON.stringify(messages.slice(0, state.baseCount)));
    let prevStepPrefixSha256: string | null = null;
    let prevStepExpectedSha256: string | null = null;
    let prevStepPrefixMatch: boolean | null = null;
    if (state.prevCount !== null && state.prevSha !== null) {
      prevStepExpectedSha256 = state.prevSha;
      prevStepPrefixSha256 = sha256Hex(JSON.stringify(messages.slice(0, state.prevCount)));
      prevStepPrefixMatch =
        prevStepPrefixSha256 === state.prevSha && messages.length > state.prevCount;
    }

    const out = await callChatCompletions({
      baseUrl,
      apiKey,
      model: MODEL_ID,
      messages,
      tools: state.tools,
      reasoningEffort: REASONING_EFFORT,
      sessionId: state.sessionId,
    });

    const rec: RequestLogRecord = {
      model: MODEL_ID,
      api: 'openai-completions',
      endpoint,
      arm: 'armC_parallel_shadow',
      trialIndex,
      trialSalt,
      step,
      trajectory: state.role,
      requestTimestamp: out.requestTimestamp,
      responseTimestamp: out.responseTimestamp,
      latencyMs: out.latencyMs,
      ttftMs: out.ttftMs,
      httpStatus: out.httpStatus,
      ok: out.ok,
      sessionId: state.sessionId,
      reasoningEffort: REASONING_EFFORT,
      toolsCount: state.tools.length,
      toolsSha256: out.toolsSha256,
      messagesCount: messages.length,
      fullMessagesSha256,
      basePrefixSha256,
      prevStepPrefixSha256,
      prevStepExpectedSha256,
      prevStepPrefixMatch,
      wireBodyBytes: out.wireBodyBytes,
      toolCallsEmitted: out.toolCalls.map((t) => ({ id: t.id, name: t.name })),
      usage: out.usage,
      replayMetadataSummary: out.replayMetadataSummary,
      responsePreview: out.responsePreview,
      sqliteBilling: null,
      ...(out.error ? { error: out.error } : {}),
    };
    requests.push(rec);
    logRequestLine(rec);

    state.prevCount = messages.length;
    state.prevSha = fullMessagesSha256;
    return out;
  };

  const finish = (): TrialMetrics =>
    buildTrialMetrics({
      trialIndex,
      trialSalt,
      mainSessionId,
      shadowSessionId,
      mainSystemPromptSha256,
      shadowSystemPromptSha256,
      interStepGapsMs: gaps,
      requests,
    });

  // 1. Main S1 (prime Main P)
  const mainHistory: ChatMessage[] = [...mainPrefixP];
  const s1Out = await executeStep('main_s1', mainState, mainHistory);
  if (!s1Out.ok) return finish();
  const s1FinishedAt = Date.now();
  mainHistory.push(s1Out.assistantMessage);
  await sleep(interStepDelayMs);

  // 2. Shadow W1 (2 rounds: R1 prime full P transcript + [WATCH] -> memory_search; R2 tool result -> stop)
  const shadowHistory: ChatMessage[] = [
    { role: 'system', content: shadowSystemPrompt },
    {
      role: 'user',
      content: buildShadowW1UserPrompt(trialSalt, mainPrefixP, s1Out.assistantTextContent),
    },
  ];
  const w1r1Out = await executeStep('shadow_w1_r1', shadowState, shadowHistory);
  if (!w1r1Out.ok) return finish();
  shadowHistory.push(w1r1Out.assistantMessage);
  if (w1r1Out.toolCalls.length === 0) return finish();
  await sleep(interStepDelayMs);

  for (const tc of w1r1Out.toolCalls) {
    shadowHistory.push({
      role: 'tool',
      tool_call_id: tc.id,
      content: buildMockShadowToolResult(tc, 'shadow_w1_r1'),
    });
  }
  const w1r2Out = await executeStep('shadow_w1_r2', shadowState, shadowHistory);
  if (!w1r2Out.ok) return finish();
  const w1r2FinishedAt = Date.now();
  shadowHistory.push(w1r2Out.assistantMessage);
  await sleep(interStepDelayMs);

  // 3. Main S2 (append m1 ~1.5K to Main)
  gaps.s1ToS2 = Date.now() - s1FinishedAt;
  mainHistory.push({ role: 'user', content: m1Prompt });
  const s2Out = await executeStep('main_s2', mainState, mainHistory);
  if (!s2Out.ok) return finish();
  const s2FinishedAt = Date.now();
  mainHistory.push(s2Out.assistantMessage);
  await sleep(interStepDelayMs);

  // 4. Shadow W2 (append m1 transcript + [WATCH], 2 rounds)
  gaps.w1R2ToW2R1 = Date.now() - w1r2FinishedAt;
  shadowHistory.push({
    role: 'user',
    content: buildShadowW2UserPrompt(m1Prompt, s2Out.assistantTextContent),
  });
  const w2r1Out = await executeStep('shadow_w2_r1', shadowState, shadowHistory);
  if (!w2r1Out.ok) return finish();
  shadowHistory.push(w2r1Out.assistantMessage);
  if (w2r1Out.toolCalls.length === 0) return finish();
  await sleep(interStepDelayMs);

  for (const tc of w2r1Out.toolCalls) {
    shadowHistory.push({
      role: 'tool',
      tool_call_id: tc.id,
      content: buildMockShadowToolResult(tc, 'shadow_w2_r1'),
    });
  }
  const w2r2Out = await executeStep('shadow_w2_r2', shadowState, shadowHistory);
  if (!w2r2Out.ok) return finish();
  const w2r2FinishedAt = Date.now();
  shadowHistory.push(w2r2Out.assistantMessage);
  await sleep(interStepDelayMs);

  // 5. Main S3 (append m2 ~1.5K to Main)
  gaps.s2ToS3 = Date.now() - s2FinishedAt;
  mainHistory.push({ role: 'user', content: m2Prompt });
  const s3Out = await executeStep('main_s3', mainState, mainHistory);
  if (!s3Out.ok) return finish();
  const s3FinishedAt = Date.now();
  mainHistory.push(s3Out.assistantMessage);
  await sleep(interStepDelayMs);

  // 6. Shadow W3 (append m2 transcript + [EXTRACT], 2 rounds)
  gaps.w2R2ToW3R1 = Date.now() - w2r2FinishedAt;
  shadowHistory.push({
    role: 'user',
    content: buildShadowW3UserPrompt(m2Prompt, s3Out.assistantTextContent),
  });
  const w3r1Out = await executeStep('shadow_w3_r1', shadowState, shadowHistory);
  if (!w3r1Out.ok) return finish();
  shadowHistory.push(w3r1Out.assistantMessage);
  if (w3r1Out.toolCalls.length === 0) return finish();
  await sleep(interStepDelayMs);

  for (const tc of w3r1Out.toolCalls) {
    shadowHistory.push({
      role: 'tool',
      tool_call_id: tc.id,
      content: buildMockShadowToolResult(tc, 'shadow_w3_r1'),
    });
  }
  const w3r2Out = await executeStep('shadow_w3_r2', shadowState, shadowHistory);
  if (!w3r2Out.ok) return finish();
  shadowHistory.push(w3r2Out.assistantMessage);
  await sleep(interStepDelayMs);

  // 7. Main S4 (append m3 ~1.5K to Main)
  gaps.s3ToS4 = Date.now() - s3FinishedAt;
  mainHistory.push({ role: 'user', content: m3Prompt });
  await executeStep('main_s4', mainState, mainHistory);

  return finish();
}

// ---------------------------------------------------------------------------
// Invariance Verification, Metrics, and SQLite Billing Reconciliation
// ---------------------------------------------------------------------------

function extractSseNanoAiu(rec: RequestLogRecord | undefined): number | null {
  const cu = rec?.usage.copilot_usage;
  const val = cu ? cu['total_nano_aiu'] : undefined;
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function getEffectiveNanoAiu(rec: RequestLogRecord | undefined): number | null {
  if (!rec) return null;
  if (rec.sqliteBilling?.matched && typeof rec.sqliteBilling.totalNanoAiu === 'number') {
    return rec.sqliteBilling.totalNanoAiu;
  }
  return extractSseNanoAiu(rec);
}

function getEffectiveCostNanos(rec: RequestLogRecord | undefined): number | null {
  if (!rec) return null;
  if (rec.sqliteBilling?.matched && typeof rec.sqliteBilling.totalCostNanos === 'number') {
    return rec.sqliteBilling.totalCostNanos;
  }
  return null;
}

function computeCycleBreakdown(
  byStep: Map<StepId, RequestLogRecord>,
  steps: StepId[],
): CycleCostBreakdown {
  let uncached = 0;
  let cached = 0;
  let completion = 0;
  let reasoning = 0;
  const aiuVals: Array<number | null> = [];
  const costVals: Array<number | null> = [];

  for (const s of steps) {
    const rec = byStep.get(s);
    if (rec) {
      uncached += rec.usage.uncached_input_tokens;
      cached += rec.usage.cached_tokens;
      completion += rec.usage.completion_tokens;
      reasoning += rec.usage.reasoning_tokens;
      aiuVals.push(getEffectiveNanoAiu(rec));
      costVals.push(getEffectiveCostNanos(rec));
    } else {
      aiuVals.push(null);
      costVals.push(null);
    }
  }

  const totalNanoAiu =
    aiuVals.length > 0 && aiuVals.every((v): v is number => v !== null)
      ? aiuVals.reduce((acc, v) => acc + v, 0)
      : null;
  const totalCostNanos =
    costVals.length > 0 && costVals.every((v): v is number => v !== null)
      ? costVals.reduce((acc, v) => acc + v, 0)
      : null;

  return {
    steps,
    uncachedInputTokens: uncached,
    cachedReadTokens: cached,
    completionTokens: completion,
    reasoningTokens: reasoning,
    totalNanoAiu,
    totalCostNanos,
  };
}

function verifyTrajectoryInvariance(
  byStep: Map<StepId, RequestLogRecord>,
  stepChain: readonly StepId[],
): TrajectoryInvarianceCheck {
  const recs = stepChain.map((s) => byStep.get(s));
  const stepsPresent = recs.every((r): r is RequestLogRecord => Boolean(r && r.ok));
  const first = recs[0];
  const coldStartVerified = Boolean(first?.ok && first.usage.cached_tokens === 0);
  const toolsShaInvariant =
    stepsPresent &&
    Boolean(first?.toolsSha256) &&
    recs.every((r) => r!.toolsSha256 === first!.toolsSha256);
  const basePrefixInvariant =
    stepsPresent &&
    Boolean(first?.fullMessagesSha256) &&
    recs.every((r) => r!.basePrefixSha256 === first!.fullMessagesSha256);

  const stepTransitions: TrajectoryInvarianceCheck['stepTransitions'] = [];
  for (let i = 1; i < stepChain.length; i++) {
    const prev = recs[i - 1];
    const next = recs[i];
    if (prev && next) {
      const match =
        next.prevStepPrefixMatch === true &&
        next.prevStepPrefixSha256 === prev.fullMessagesSha256 &&
        next.messagesCount > prev.messagesCount;
      stepTransitions.push({
        from: stepChain[i - 1]!,
        to: stepChain[i]!,
        prevCount: prev.messagesCount,
        nextCount: next.messagesCount,
        expectedSha256: prev.fullMessagesSha256,
        actualPrefixSha256: next.prevStepPrefixSha256,
        match,
      });
    } else {
      stepTransitions.push({
        from: stepChain[i - 1]!,
        to: stepChain[i]!,
        prevCount: prev?.messagesCount ?? 0,
        nextCount: next?.messagesCount ?? 0,
        expectedSha256: prev?.fullMessagesSha256 ?? '',
        actualPrefixSha256: null,
        match: false,
      });
    }
  }

  const strictStepByStepAppendOnly =
    stepsPresent &&
    stepTransitions.length === stepChain.length - 1 &&
    stepTransitions.every((t) => t.match);

  return {
    stepsPresent,
    coldStartVerified,
    toolsShaInvariant,
    basePrefixInvariant,
    strictStepByStepAppendOnly,
    stepTransitions,
  };
}

function buildTrialMetrics(params: {
  trialIndex: number;
  trialSalt: string;
  mainSessionId: string;
  shadowSessionId: string;
  mainSystemPromptSha256: string;
  shadowSystemPromptSha256: string;
  interStepGapsMs: TrialMetrics['interStepGapsMs'];
  requests: RequestLogRecord[];
}): TrialMetrics {
  const {
    trialIndex,
    trialSalt,
    mainSessionId,
    shadowSessionId,
    mainSystemPromptSha256,
    shadowSystemPromptSha256,
    interStepGapsMs,
    requests,
  } = params;

  const byStep = new Map(requests.map((r) => [r.step, r]));
  const all10Ok = ORDERED_STEPS.every((s) => Boolean(byStep.get(s)?.ok));

  const mainInv = verifyTrajectoryInvariance(byStep, MAIN_STEPS);
  const shadowInv = verifyTrajectoryInvariance(byStep, SHADOW_STEPS);

  const s1 = byStep.get('main_s1');
  const w1r1 = byStep.get('shadow_w1_r1');
  const w1r2 = byStep.get('shadow_w1_r2');
  const w2r1 = byStep.get('shadow_w2_r1');
  const w2r2 = byStep.get('shadow_w2_r2');
  const w3r1 = byStep.get('shadow_w3_r1');
  const w3r2 = byStep.get('shadow_w3_r2');

  const disjointSessionIds = mainSessionId !== shadowSessionId;
  const disjointToolsSha = Boolean(
    s1?.toolsSha256 && w1r1?.toolsSha256 && s1.toolsSha256 !== w1r1.toolsSha256,
  );
  const disjointSystemPrompts = mainSystemPromptSha256 !== shadowSystemPromptSha256;

  const wireInvarianceAllPassed =
    disjointSessionIds &&
    disjointToolsSha &&
    disjointSystemPrompts &&
    mainInv.stepsPresent &&
    mainInv.coldStartVerified &&
    mainInv.toolsShaInvariant &&
    mainInv.basePrefixInvariant &&
    mainInv.strictStepByStepAppendOnly &&
    shadowInv.stepsPresent &&
    shadowInv.coldStartVerified &&
    shadowInv.toolsShaInvariant &&
    shadowInv.basePrefixInvariant &&
    shadowInv.strictStepByStepAppendOnly;

  const mainNoToolCalls = MAIN_STEPS.every(
    (s) => (byStep.get(s)?.toolCallsEmitted.length ?? 0) === 0,
  );
  const w1R1CalledMemorySearch = Boolean(
    w1r1?.toolCallsEmitted.some((t) => t.name === 'memory_search'),
  );
  const w1R2StoppedCleanly = Boolean(w1r2?.ok && w1r2.toolCallsEmitted.length === 0);
  const w2R1CalledMemorySearch = Boolean(
    w2r1?.toolCallsEmitted.some((t) => t.name === 'memory_search'),
  );
  const w2R2StoppedCleanly = Boolean(w2r2?.ok && w2r2.toolCallsEmitted.length === 0);
  const w3R1ToolNames = w3r1?.toolCallsEmitted.map((t) => t.name) ?? [];
  const w3R1CalledLiteMemTool = w3R1ToolNames.some(
    (n) => n === 'memory_search' || n === 'memory_create' || n === 'memory_update',
  );
  const w3R2StoppedCleanly = Boolean(w3r2?.ok && w3r2.toolCallsEmitted.length === 0);
  const allShadowCyclesTwoRounds =
    w1R1CalledMemorySearch &&
    w1R2StoppedCleanly &&
    w2R1CalledMemorySearch &&
    w2R2StoppedCleanly &&
    w3R1CalledLiteMemTool &&
    w3R2StoppedCleanly;

  const cycle1 = computeCycleBreakdown(byStep, ['main_s2', 'shadow_w1_r1', 'shadow_w1_r2']);
  const warmCycle2 = computeCycleBreakdown(byStep, ['main_s3', 'shadow_w2_r1', 'shadow_w2_r2']);
  const warmCycle3 = computeCycleBreakdown(byStep, ['main_s4', 'shadow_w3_r1', 'shadow_w3_r2']);
  const postS1Total = computeCycleBreakdown(byStep, [
    'shadow_w1_r1',
    'shadow_w1_r2',
    'main_s2',
    'shadow_w2_r1',
    'shadow_w2_r2',
    'main_s3',
    'shadow_w3_r1',
    'shadow_w3_r2',
    'main_s4',
  ]);
  const fullTrialTotal = computeCycleBreakdown(byStep, [...ORDERED_STEPS]);

  const warmCycleMeanUncachedInput = round4(
    (warmCycle2.uncachedInputTokens + warmCycle3.uncachedInputTokens) / 2,
  );
  const warmCycleMeanNanoAiu =
    warmCycle2.totalNanoAiu !== null && warmCycle3.totalNanoAiu !== null
      ? round4((warmCycle2.totalNanoAiu + warmCycle3.totalNanoAiu) / 2)
      : null;

  return {
    trialIndex,
    trialSalt,
    mainSessionId,
    shadowSessionId,
    mainSystemPromptSha256,
    shadowSystemPromptSha256,
    ok: all10Ok,
    interStepGapsMs,
    toolCallCompliance: {
      mainNoToolCalls,
      w1R1CalledMemorySearch,
      w1R2StoppedCleanly,
      w2R1CalledMemorySearch,
      w2R2StoppedCleanly,
      w3R1CalledLiteMemTool,
      w3R1ToolNames,
      w3R2StoppedCleanly,
      allShadowCyclesTwoRounds,
    },
    wireInvariance: {
      disjointSessionIds,
      disjointToolsSha,
      disjointSystemPrompts,
      main: mainInv,
      shadow: shadowInv,
      allPassed: wireInvarianceAllPassed,
    },
    cycles: {
      cycle1ColdShadowPlusMainS2: cycle1,
      warmCycle2MainS3PlusShadowW2: warmCycle2,
      warmCycle3MainS4PlusShadowW3: warmCycle3,
      warmCycleMeanUncachedInput,
      warmCycleMeanNanoAiu,
      postS1ThreeCyclesTotal: postS1Total,
      fullTrialAll10StepsTotal: fullTrialTotal,
    },
    requests,
  };
}

function isTransientTrialFailure(tm: TrialMetrics): boolean {
  if (tm.ok) return false;
  return tm.requests.some(
    (r) => !r.ok && (r.httpStatus === 0 || r.httpStatus === 429 || r.httpStatus >= 500),
  );
}

function reconcileSqliteBillingForTrials(trials: TrialMetrics[]): {
  sqlitePath: string | null;
  totalRequests: number;
  matchedRequests: number;
  sseAndSqliteAllExactMatch: boolean;
} {
  const sqlitePath =
    process.env['LITEMEM_PROBE_COPILOT_SQLITE'] ??
    join(homedir(), '.local', 'share', 'copilot-api', 'copilot-api.sqlite');

  let db: DatabaseSync | null = null;
  let openedPath: string | null = null;
  if (existsSync(sqlitePath)) {
    try {
      db = new DatabaseSync(sqlitePath, { readOnly: true });
      openedPath = sqlitePath;
    } catch {
      db = null;
    }
  }

  let totalRequests = 0;
  let matchedRequests = 0;
  let sseAndSqliteAllExactMatch = true;

  try {
    const stmtWithSession = db
      ? db.prepare(`
          SELECT id, trace_id, request_id, total_nano_aiu, total_cost_nanos, cost_currency
          FROM token_usage_events
          WHERE model = ?
            AND session_id = ?
            AND created_at_ms BETWEEN ? AND ?
            AND (input_tokens + cache_creation_input_tokens) = ?
            AND cache_read_input_tokens = ?
            AND cache_creation_input_tokens = ?
            AND output_tokens = ?
            AND total_tokens = ?
        `)
      : null;

    const stmtFallback = db
      ? db.prepare(`
          SELECT id, trace_id, request_id, total_nano_aiu, total_cost_nanos, cost_currency
          FROM token_usage_events
          WHERE model = ?
            AND created_at_ms BETWEEN ? AND ?
            AND (input_tokens + cache_creation_input_tokens) = ?
            AND cache_read_input_tokens = ?
            AND cache_creation_input_tokens = ?
            AND output_tokens = ?
            AND total_tokens = ?
        `)
      : null;

    for (const trial of trials) {
      for (const req of trial.requests) {
        totalRequests++;
        const sseVal = extractSseNanoAiu(req);
        if (!stmtWithSession || !stmtFallback) {
          req.sqliteBilling = {
            matched: false,
            candidateCount: 0,
            rowId: null,
            traceId: null,
            requestId: null,
            totalNanoAiu: null,
            totalCostNanos: null,
            costCurrency: null,
            sseTotalNanoAiu: sseVal,
            sseMatchesSqlite: null,
          };
          sseAndSqliteAllExactMatch = false;
          continue;
        }

        const t0 = Date.parse(req.requestTimestamp) - 2000;
        const t1 = Date.parse(req.responseTimestamp) + 5000;
        let rows = stmtWithSession.all(
          req.model,
          req.sessionId,
          t0,
          t1,
          req.usage.uncached_input_tokens,
          req.usage.cached_tokens,
          req.usage.cache_write_tokens,
          req.usage.completion_tokens,
          req.usage.total_tokens,
        ) as Array<{
          id?: unknown;
          trace_id?: unknown;
          request_id?: unknown;
          total_nano_aiu?: unknown;
          total_cost_nanos?: unknown;
          cost_currency?: unknown;
        }>;

        if (rows.length === 0) {
          rows = stmtFallback.all(
            req.model,
            t0,
            t1,
            req.usage.uncached_input_tokens,
            req.usage.cached_tokens,
            req.usage.cache_write_tokens,
            req.usage.completion_tokens,
            req.usage.total_tokens,
          ) as typeof rows;
        }

        const row = rows[0];
        if (
          rows.length === 1 &&
          row &&
          typeof row.total_nano_aiu === 'number' &&
          Number.isFinite(row.total_nano_aiu)
        ) {
          matchedRequests++;
          const sseMatch = sseVal !== null ? sseVal === row.total_nano_aiu : null;
          if (sseMatch === false) sseAndSqliteAllExactMatch = false;
          req.sqliteBilling = {
            matched: true,
            candidateCount: 1,
            rowId: typeof row.id === 'number' ? row.id : null,
            traceId: typeof row.trace_id === 'string' ? row.trace_id : null,
            requestId: typeof row.request_id === 'string' ? row.request_id : null,
            totalNanoAiu: row.total_nano_aiu,
            totalCostNanos: typeof row.total_cost_nanos === 'number' ? row.total_cost_nanos : null,
            costCurrency: typeof row.cost_currency === 'string' ? row.cost_currency : null,
            sseTotalNanoAiu: sseVal,
            sseMatchesSqlite: sseMatch,
          };
        } else {
          sseAndSqliteAllExactMatch = false;
          req.sqliteBilling = {
            matched: false,
            candidateCount: rows.length,
            rowId: null,
            traceId: null,
            requestId: null,
            totalNanoAiu: null,
            totalCostNanos: null,
            costCurrency: null,
            sseTotalNanoAiu: sseVal,
            sseMatchesSqlite: false,
          };
        }
      }

      // Recompute trial cycle totals now that sqliteBilling is attached
      const byStep = new Map(trial.requests.map((r) => [r.step, r]));
      const cycle1 = computeCycleBreakdown(byStep, ['main_s2', 'shadow_w1_r1', 'shadow_w1_r2']);
      const warmCycle2 = computeCycleBreakdown(byStep, ['main_s3', 'shadow_w2_r1', 'shadow_w2_r2']);
      const warmCycle3 = computeCycleBreakdown(byStep, ['main_s4', 'shadow_w3_r1', 'shadow_w3_r2']);
      const postS1Total = computeCycleBreakdown(byStep, [
        'shadow_w1_r1',
        'shadow_w1_r2',
        'main_s2',
        'shadow_w2_r1',
        'shadow_w2_r2',
        'main_s3',
        'shadow_w3_r1',
        'shadow_w3_r2',
        'main_s4',
      ]);
      const fullTrialTotal = computeCycleBreakdown(byStep, [...ORDERED_STEPS]);

      trial.cycles = {
        cycle1ColdShadowPlusMainS2: cycle1,
        warmCycle2MainS3PlusShadowW2: warmCycle2,
        warmCycle3MainS4PlusShadowW3: warmCycle3,
        warmCycleMeanUncachedInput: round4(
          (warmCycle2.uncachedInputTokens + warmCycle3.uncachedInputTokens) / 2,
        ),
        warmCycleMeanNanoAiu:
          warmCycle2.totalNanoAiu !== null && warmCycle3.totalNanoAiu !== null
            ? round4((warmCycle2.totalNanoAiu + warmCycle3.totalNanoAiu) / 2)
            : null,
        postS1ThreeCyclesTotal: postS1Total,
        fullTrialAll10StepsTotal: fullTrialTotal,
      };
    }
  } finally {
    db?.close();
  }

  return {
    sqlitePath: openedPath,
    totalRequests,
    matchedRequests,
    sseAndSqliteAllExactMatch: totalRequests > 0 && matchedRequests === totalRequests && sseAndSqliteAllExactMatch,
  };
}

function loadBaselineComparison(): ProbeSummary['baselineComparison'] {
  const empty: ProbeSummary['baselineComparison'] = {
    sourceArtifact: 'artifacts/cache-ab-probe.json',
    arm0Baseline: null,
    armAFork2Round: null,
    armBIsolatedCompact: null,
  };
  if (!existsSync(BASELINE_AB_JSON_PATH)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(BASELINE_AB_JSON_PATH, 'utf8')) as {
      models?: Record<
        string,
        {
          arms?: Record<
            string,
            {
              summary?: {
                arm: string;
                label: string;
                mainS3CacheReadShare?: StatTriple;
                combinedUncachedInput?: StatTriple;
                combinedNanoAiu?: StatTriple | null;
              };
            }
          >;
        }
      >;
    };
    const gemArms = parsed.models?.['gemini-4-hydrogen']?.arms;
    if (!gemArms) return empty;
    const mapEntry = (key: string): BaselineComparisonEntry | null => {
      const s = gemArms[key]?.summary;
      if (!s || !s.mainS3CacheReadShare || !s.combinedUncachedInput || !s.combinedNanoAiu) {
        return null;
      }
      return {
        arm: s.arm,
        label: s.label,
        mainS3CacheReadShareMean: s.mainS3CacheReadShare.mean,
        combinedUncachedInputMean: s.combinedUncachedInput.mean,
        combinedNanoAiuMean: s.combinedNanoAiu.mean,
        combinedNanoAiuMin: s.combinedNanoAiu.min,
        combinedNanoAiuMax: s.combinedNanoAiu.max,
      };
    };
    return {
      sourceArtifact: 'artifacts/cache-ab-probe.json',
      arm0Baseline: mapEntry('arm0_baseline'),
      armAFork2Round: mapEntry('armA_fork_2round'),
      armBIsolatedCompact: mapEntry('armB_isolated_compact'),
    };
  } catch {
    return empty;
  }
}

function summarizeProbe(
  trials: TrialMetrics[],
  transientReplacedCount: number,
  sqliteReconciliation: ProbeSummary['sqliteReconciliation'],
): ProbeSummary {
  const okTrials = trials.filter((t) => t.ok);
  const perStep = {} as Record<StepId, StepAggregateSummary>;

  for (const step of ORDERED_STEPS) {
    const recs = okTrials
      .map((t) => t.requests.find((r) => r.step === step))
      .filter((r): r is RequestLogRecord => r !== undefined);
    const aiuVals = recs
      .map((r) => getEffectiveNanoAiu(r))
      .filter((v): v is number => v !== null);
    perStep[step] = {
      step,
      trajectory: step.startsWith('main_') ? 'main' : 'shadow',
      count: recs.length,
      promptTokens: computeStats(recs.map((r) => r.usage.prompt_tokens)),
      cachedTokens: computeStats(recs.map((r) => r.usage.cached_tokens)),
      uncachedInputTokens: computeStats(recs.map((r) => r.usage.uncached_input_tokens)),
      cacheReadShare: computeStats(recs.map((r) => r.usage.cache_read_share)),
      completionTokens: computeStats(recs.map((r) => r.usage.completion_tokens)),
      reasoningTokens: computeStats(recs.map((r) => r.usage.reasoning_tokens)),
      latencyMs: computeStats(recs.map((r) => r.latencyMs)),
      nanoAiu: aiuVals.length === recs.length && aiuVals.length > 0 ? computeStats(aiuVals) : null,
    };
  }

  const statOrNull = (vals: Array<number | null>): StatTriple | null => {
    const present = vals.filter((v): v is number => v !== null);
    return present.length === vals.length && present.length > 0 ? computeStats(present) : null;
  };

  const c1Aiu = statOrNull(okTrials.map((t) => t.cycles.cycle1ColdShadowPlusMainS2.totalNanoAiu));
  const wc2Aiu = statOrNull(okTrials.map((t) => t.cycles.warmCycle2MainS3PlusShadowW2.totalNanoAiu));
  const wc3Aiu = statOrNull(okTrials.map((t) => t.cycles.warmCycle3MainS4PlusShadowW3.totalNanoAiu));
  const allWarmCycleUncached = okTrials.flatMap((t) => [
    t.cycles.warmCycle2MainS3PlusShadowW2.uncachedInputTokens,
    t.cycles.warmCycle3MainS4PlusShadowW3.uncachedInputTokens,
  ]);
  const allWarmCycleAiu = statOrNull(
    okTrials.flatMap((t) => [
      t.cycles.warmCycle2MainS3PlusShadowW2.totalNanoAiu,
      t.cycles.warmCycle3MainS4PlusShadowW3.totalNanoAiu,
    ]),
  );
  const postS1Aiu = statOrNull(okTrials.map((t) => t.cycles.postS1ThreeCyclesTotal.totalNanoAiu));
  const postS1Amortized = statOrNull(
    okTrials.map((t) =>
      t.cycles.postS1ThreeCyclesTotal.totalNanoAiu !== null
        ? round4(t.cycles.postS1ThreeCyclesTotal.totalNanoAiu / 3)
        : null,
    ),
  );
  const full10Aiu = statOrNull(okTrials.map((t) => t.cycles.fullTrialAll10StepsTotal.totalNanoAiu));

  return {
    trialsPlanned: trials.length,
    trialsSucceeded: okTrials.length,
    transientReplacedCount,
    wireInvarianceAllPassed:
      okTrials.length === trials.length &&
      okTrials.length > 0 &&
      okTrials.every((t) => t.wireInvariance.allPassed),
    toolCallComplianceAllPassed:
      okTrials.length === trials.length &&
      okTrials.length > 0 &&
      okTrials.every(
        (t) => t.toolCallCompliance.mainNoToolCalls && t.toolCallCompliance.allShadowCyclesTwoRounds,
      ),
    sqliteReconciliation,
    perStep,
    cycleCosts: {
      cycle1ColdShadowPlusMainS2: {
        uncachedInput: computeStats(
          okTrials.map((t) => t.cycles.cycle1ColdShadowPlusMainS2.uncachedInputTokens),
        ),
        nanoAiu: c1Aiu,
      },
      warmCycle2MainS3PlusShadowW2: {
        uncachedInput: computeStats(
          okTrials.map((t) => t.cycles.warmCycle2MainS3PlusShadowW2.uncachedInputTokens),
        ),
        cachedRead: computeStats(
          okTrials.map((t) => t.cycles.warmCycle2MainS3PlusShadowW2.cachedReadTokens),
        ),
        completionTokens: computeStats(
          okTrials.map((t) => t.cycles.warmCycle2MainS3PlusShadowW2.completionTokens),
        ),
        nanoAiu: wc2Aiu,
      },
      warmCycle3MainS4PlusShadowW3: {
        uncachedInput: computeStats(
          okTrials.map((t) => t.cycles.warmCycle3MainS4PlusShadowW3.uncachedInputTokens),
        ),
        cachedRead: computeStats(
          okTrials.map((t) => t.cycles.warmCycle3MainS4PlusShadowW3.cachedReadTokens),
        ),
        completionTokens: computeStats(
          okTrials.map((t) => t.cycles.warmCycle3MainS4PlusShadowW3.completionTokens),
        ),
        nanoAiu: wc3Aiu,
      },
      steadyStateWarmCycleCombined: {
        uncachedInput: computeStats(allWarmCycleUncached),
        nanoAiu: allWarmCycleAiu,
      },
      postS1ThreeCyclesTotal: {
        uncachedInput: computeStats(
          okTrials.map((t) => t.cycles.postS1ThreeCyclesTotal.uncachedInputTokens),
        ),
        nanoAiu: postS1Aiu,
        amortizedPerCycleNanoAiu: postS1Amortized,
      },
      fullTrialAll10StepsTotal: {
        uncachedInput: computeStats(
          okTrials.map((t) => t.cycles.fullTrialAll10StepsTotal.uncachedInputTokens),
        ),
        cachedRead: computeStats(
          okTrials.map((t) => t.cycles.fullTrialAll10StepsTotal.cachedReadTokens),
        ),
        completionTokens: computeStats(
          okTrials.map((t) => t.cycles.fullTrialAll10StepsTotal.completionTokens),
        ),
        nanoAiu: full10Aiu,
      },
    },
    baselineComparison: loadBaselineComparison(),
  };
}

// ---------------------------------------------------------------------------
// Markdown Report Generator
// ---------------------------------------------------------------------------

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function fmtPct2(v: number): string {
  return `${(v * 100).toFixed(2)}%`;
}

function fmtInt(v: number): string {
  return Math.round(v).toLocaleString('en-US');
}

function fmtNum1(v: number): string {
  return Number.isInteger(v)
    ? v.toLocaleString('en-US')
    : v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

function fmtNum2(v: number): string {
  return Number.isInteger(v)
    ? v.toLocaleString('en-US')
    : v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtBillions(nanoAiu: number): string {
  return `${(nanoAiu / 1e9).toFixed(4)}B`;
}

function fmtTriplePct(s: StatTriple): string {
  return `${fmtPct(s.mean)} (${fmtPct(s.min)}–${fmtPct(s.max)})`;
}

function fmtTripleInt(s: StatTriple): string {
  return `${fmtInt(s.mean)} (${fmtInt(s.min)}–${fmtInt(s.max)})`;
}

function fmtTripleBillions(s: StatTriple | null): string {
  return s ? `${fmtBillions(s.mean)} (${fmtBillions(s.min)}–${fmtBillions(s.max)})` : 'n/a';
}

function buildMarkdownReport(artifact: ShadowProbeArtifact): string {
  const s = artifact.summary;
  const ps = s.perStep;
  const cc = s.cycleCosts;
  const base = s.baselineComparison;

  const lines: string[] = [
    '# Controlled Arm C (Parallel Shadow Memory Agent) Prompt-Cache Probe Report',
    '',
    `- **Generated**: \`${artifact.generatedAt}\``,
    `- **Probe Run ID**: \`${artifact.probeRunId}\``,
    `- **Endpoint**: \`${artifact.baseUrl}/chat/completions\``,
    `- **Model / Reasoning**: \`${artifact.model}\` (\`reasoning_effort=${artifact.reasoningEffort}\`)`,
    `- **Node**: \`${artifact.nodeVersion}\``,
    `- **Trials**: ${s.trialsSucceeded}/${s.trialsPlanned} succeeded (sequential, unique per-trial UUID salt, inter-step delay ${artifact.interStepDelayMs} ms, transient retries replaced: ${s.transientReplacedCount})`,
    `- **Prefix & Tool Profile**: Main = ${artifact.prefixProfile.mainToolsCount} tools + ~${fmtInt(ps.main_s1.promptTokens.mean)} token coding prefix \`P\`; Shadow = ${artifact.prefixProfile.shadowToolsCount} LiteMem CRUD tools (a subset included in Main's ${artifact.prefixProfile.mainToolsCount} tools, yielding distinct tool-list SHA-256 hashes) + full verbatim transcript of \`P\` (~${fmtInt(ps.shadow_w1_r1.promptTokens.mean)} tokens); incremental Main turns \`m1\`/\`m2\`/\`m3\` = ${artifact.prefixProfile.m1Chars.toLocaleString('en-US')} / ${artifact.prefixProfile.m2Chars.toLocaleString('en-US')} / ${artifact.prefixProfile.m3Chars.toLocaleString('en-US')} chars (~1.5K tokens each).`,
    '',
    '## Executive Summary',
    '',
    '> Scope: All observations below apply strictly to alternating sequential Main ↔ Shadow requests on `http://localhost:4141/v1/chat/completions` (`gemini-4-hydrogen`, `reasoning_effort=high`) under this synthetic ~53K–62K token workload; do not generalize unconditionally to other models, concurrent traffic, backend cache topologies, or untested production schedules.',
    '',
    `- **Alternating Sequential Cache-Read Persistence**: Under this sampled \`localhost:4141/v1\` \`gemini-4-hydrogen\` synthetic workload (${s.trialsSucceeded}/${s.trialsPlanned} cold-started trials, ${s.trialsSucceeded * 10}/${s.trialsPlanned * 10} sequential requests), high \`cache_read_share\` persisted across both ~53K–62K trajectories on alternating sequential Main ↔ Shadow requests — **Main S2 \`${fmtPct2(ps.main_s2.cacheReadShare.mean)}\`**, **Main S3 \`${fmtPct2(ps.main_s3.cacheReadShare.mean)}\`**, **Main S4 \`${fmtPct2(ps.main_s4.cacheReadShare.mean)}\`** (vs \`0.00%\` cold on Main S1), and **Shadow W1 R2 \`${fmtPct2(ps.shadow_w1_r2.cacheReadShare.mean)}\`**, **W2 R1 \`${fmtPct2(ps.shadow_w2_r1.cacheReadShare.mean)}\`**, **W2 R2 \`${fmtPct2(ps.shadow_w2_r2.cacheReadShare.mean)}\`**, **W3 R1 \`${fmtPct2(ps.shadow_w3_r1.cacheReadShare.mean)}\`**, **W3 R2 \`${fmtPct2(ps.shadow_w3_r2.cacheReadShare.mean)}\`** (vs \`0.00%\` cold on W1 R1). The API exposes token-level cache-read counts only, not backend physical cache residency.`,
    `- **Strict Append-Only Wire Invariance & Tool Compliance**: SHA-256 step-by-step prefix invariance (Main \`S1→S2→S3→S4\` and Shadow \`W1 R1→W1 R2→W2 R1→W2 R2→W3 R1→W3 R2\`), distinct session IDs, distinct system prompts, distinct tool-list SHA-256 hashes (Shadow's 4 LiteMem CRUD tools are a subset included in Main's 28 tools, not disjoint tool sets), and dual cold-start verification: **${s.wireInvarianceAllPassed ? 'PASS' : 'CHECK'}**. Model-emitted 2-round tool calls on W1/W2/W3 with mocked/synthetic tool results (not live LiteMem DB calls) and clean R2 stop: **${s.toolCallComplianceAllPassed ? 'PASS' : 'CHECK'}**.`,
    `- **SQLite Metered Billing Reconciliation**: Read-only reconciliation against \`${s.sqliteReconciliation.sqlitePath ?? 'copilot-api.sqlite'}\` (\`token_usage_events\`) uniquely matched **${s.sqliteReconciliation.matchedRequests}/${s.sqliteReconciliation.totalRequests}** probe requests (SSE \`copilot_usage.total_nano_aiu\` vs SQLite exact match: **${s.sqliteReconciliation.sseAndSqliteAllExactMatch ? '100% EXACT' : 'CHECK'}**).`,
  ];

  if (cc.steadyStateWarmCycleCombined.nanoAiu && base.armAFork2Round && base.armBIsolatedCompact) {
    const warmMeanAiu = cc.steadyStateWarmCycleCombined.nanoAiu.mean;
    const vsArmARatio = (base.armAFork2Round.combinedNanoAiuMean / Math.max(1, warmMeanAiu)).toFixed(2);
    const vsArmBRatio = (warmMeanAiu / Math.max(1, base.armBIsolatedCompact.combinedNanoAiuMean)).toFixed(2);
    const vsArmBPct = (
      ((warmMeanAiu - base.armBIsolatedCompact.combinedNanoAiuMean) /
        Math.max(1, base.armBIsolatedCompact.combinedNanoAiuMean)) *
      100
    ).toFixed(1);
    lines.push(
      `- **Steady-State Warm Cycle Cost (Uncached Tokens vs Metered \`total_nano_aiu\`)**: Mean steady-state warm cycle (\`Main S3 + Shadow W2\` and \`Main S4 + Shadow W3\`) averaged **${fmtNum1(cc.steadyStateWarmCycleCombined.uncachedInput.mean)} uncached input tokens** and **${fmtBillions(warmMeanAiu)} nano-AIU** (\`Main S3 + W2\`: **${fmtBillions(cc.warmCycle2MainS3PlusShadowW2.nanoAiu?.mean ?? 0)}**; \`Main S4 + W3\`: **${fmtBillions(cc.warmCycle3MainS4PlusShadowW3.nanoAiu?.mean ?? 0)}**). Relative to \`artifacts/cache-ab-probe.json\`, a steady-state Arm C warm cycle is **${vsArmARatio}x cheaper** than Gemini Arm A Fork (**${fmtBillions(base.armAFork2Round.combinedNanoAiuMean)}**) and **${vsArmBRatio}x** (${Number(vsArmBPct) >= 0 ? '+' : ''}${vsArmBPct}%) relative to Gemini Arm B Isolated Compact (**${fmtBillions(base.armBIsolatedCompact.combinedNanoAiuMean)}**), noting the workload caveats below.`,
    );
  }

  if (cc.postS1ThreeCyclesTotal.nanoAiu && cc.fullTrialAll10StepsTotal.nanoAiu) {
    lines.push(
      `- **Full 3-Cycle Cold+Warm Totals**: Excluding Main S1 initial priming, 3 full cycles (\`Main S2..S4 + Shadow W1..W3\`, including Shadow's one-time ~52K cold prime on W1 R1) totaled **${fmtInt(cc.postS1ThreeCyclesTotal.uncachedInput.mean)} uncached tokens** and **${fmtBillions(cc.postS1ThreeCyclesTotal.nanoAiu.mean)} nano-AIU** (**${fmtBillions(cc.postS1ThreeCyclesTotal.amortizedPerCycleNanoAiu?.mean ?? 0)}/cycle** amortized over 3 cycles). Including Main S1 cold prime, all 10 requests totaled **${fmtInt(cc.fullTrialAll10StepsTotal.uncachedInput.mean)} uncached tokens** and **${fmtBillions(cc.fullTrialAll10StepsTotal.nanoAiu.mean)} nano-AIU**.`,
    );
  }

  lines.push('');
  lines.push('## Per-Step Cache & Billing Summary (Mean / Min–Max Across 3 Trials)');
  lines.push('');
  lines.push(
    '| # | Step | Trajectory | Prompt Tok | Cached Tok | Cache Read Share | Uncached Input | Output Tok | Latency | Metered Cost (nano-AIU) |',
  );
  lines.push('| :---: | --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |');
  ORDERED_STEPS.forEach((step, idx) => {
    const st = ps[step];
    lines.push(
      `| ${idx + 1} | \`${step}\` | ${st.trajectory} | ${fmtInt(st.promptTokens.mean)} | ${fmtInt(st.cachedTokens.mean)} | **${fmtTriplePct(st.cacheReadShare)}** | ${fmtTripleInt(st.uncachedInputTokens)} | ${fmtInt(st.completionTokens.mean)} | ${(st.latencyMs.mean / 1000).toFixed(1)}s | ${fmtTripleBillions(st.nanoAiu)} |`,
    );
  });

  lines.push('');
  lines.push('## Cycle Cost Breakdown & Reference Comparison vs `cache-ab-probe.json`');
  lines.push('');
  lines.push(
    '| Window / Reference Arm | Steps Included | Main Cache Share | Uncached Input Tokens (mean / min–max) | **Metered Cost (`total_nano_aiu`, mean / min–max)** | Notes |',
  );
  lines.push('| --- | --- | :---: | :---: | :---: | --- |');
  lines.push(
    `| **Arm C — Warm Cycle 2** | \`Main S3 + Shadow W2 (R1+R2)\` | ${fmtPct2(ps.main_s3.cacheReadShare.mean)} | ${fmtTripleInt(cc.warmCycle2MainS3PlusShadowW2.uncachedInput)} | **${fmtTripleBillions(cc.warmCycle2MainS3PlusShadowW2.nanoAiu)}** | Steady-state \`[WATCH]\` warm cycle (~1.5K Main delta) |`,
  );
  lines.push(
    `| **Arm C — Warm Cycle 3** | \`Main S4 + Shadow W3 (R1+R2)\` | ${fmtPct2(ps.main_s4.cacheReadShare.mean)} | ${fmtTripleInt(cc.warmCycle3MainS4PlusShadowW3.uncachedInput)} | **${fmtTripleBillions(cc.warmCycle3MainS4PlusShadowW3.nanoAiu)}** | Steady-state \`[EXTRACT]\` warm cycle (~1.5K Main delta) |`,
  );
  lines.push(
    `| **Arm C — Steady-State Warm Mean** | Avg of Warm Cycle 2 & 3 (6 samples) | ${fmtPct2((ps.main_s3.cacheReadShare.mean + ps.main_s4.cacheReadShare.mean) / 2)} | ${fmtTripleInt(cc.steadyStateWarmCycleCombined.uncachedInput)} | **${fmtTripleBillions(cc.steadyStateWarmCycleCombined.nanoAiu)}** | Full ~53K–62K Shadow transcript + 2-round mocked tool loop |`,
  );
  lines.push(
    `| **Arm C — Cycle 1 (Cold Shadow Prime)** | \`Main S2 + Shadow W1 (R1+R2)\` | ${fmtPct2(ps.main_s2.cacheReadShare.mean)} | ${fmtTripleInt(cc.cycle1ColdShadowPlusMainS2.uncachedInput)} | **${fmtTripleBillions(cc.cycle1ColdShadowPlusMainS2.nanoAiu)}** | Includes one-time ~52K cold Shadow W1 R1 prime |`,
  );
  lines.push(
    `| **Arm C — 3-Cycle Post-S1 Total** | \`Main S2..S4 + Shadow W1..W3\` (9 reqs) | ${fmtPct2((ps.main_s2.cacheReadShare.mean + ps.main_s3.cacheReadShare.mean + ps.main_s4.cacheReadShare.mean) / 3)} | ${fmtTripleInt(cc.postS1ThreeCyclesTotal.uncachedInput)} | **${fmtTripleBillions(cc.postS1ThreeCyclesTotal.nanoAiu)}** | Amortized: ${fmtTripleBillions(cc.postS1ThreeCyclesTotal.amortizedPerCycleNanoAiu)} / cycle |`,
  );
  lines.push(
    `| **Arm C — Full 10-Request Total** | \`Main S1..S4 + Shadow W1..W3\` (10 reqs) | — | ${fmtTripleInt(cc.fullTrialAll10StepsTotal.uncachedInput)} | **${fmtTripleBillions(cc.fullTrialAll10StepsTotal.nanoAiu)}** | Includes both Main S1 and Shadow W1 R1 cold primes |`,
  );

  if (base.arm0Baseline) {
    lines.push(
      `| *Ref (\`cache-ab-probe\`)* Arm 0 Baseline | \`Main S3\` only (no sidecar) | ${fmtPct2(base.arm0Baseline.mainS3CacheReadShareMean)} | ${fmtInt(base.arm0Baseline.combinedUncachedInputMean)} | **${fmtBillions(base.arm0Baseline.combinedNanoAiuMean)}** (${fmtBillions(base.arm0Baseline.combinedNanoAiuMin)}–${fmtBillions(base.arm0Baseline.combinedNanoAiuMax)}) | Short ~60-tok Main S3 prompt |`,
    );
  }
  if (base.armAFork2Round) {
    lines.push(
      `| *Ref (\`cache-ab-probe\`)* Arm A Fork | \`Main S3 + Fork R1+R2\` (28 tools) | ${fmtPct2(base.armAFork2Round.mainS3CacheReadShareMean)} | ${fmtInt(base.armAFork2Round.combinedUncachedInputMean)} | **${fmtBillions(base.armAFork2Round.combinedNanoAiuMean)}** (${fmtBillions(base.armAFork2Round.combinedNanoAiuMin)}–${fmtBillions(base.armAFork2Round.combinedNanoAiuMax)}) | Fork caused Main S3 cache-read drop to 7.89% |`,
    );
  }
  if (base.armBIsolatedCompact) {
    lines.push(
      `| *Ref (\`cache-ab-probe\`)* Arm B Isolated | \`Main S3 + Isolated R1+R2\` (4 tools, ~4.5K) | ${fmtPct2(base.armBIsolatedCompact.mainS3CacheReadShareMean)} | ${fmtInt(base.armBIsolatedCompact.combinedUncachedInputMean)} | **${fmtBillions(base.armBIsolatedCompact.combinedNanoAiuMean)}** (${fmtBillions(base.armBIsolatedCompact.combinedNanoAiuMin)}–${fmtBillions(base.armBIsolatedCompact.combinedNanoAiuMax)}) | Compact delta only (no full-session context); short S3 |`,
    );
  }

  lines.push('');
  lines.push('## Per-Trial Cache Share, Prefix Invariance & Metered Cost');
  lines.push('');
  lines.push(
    '| Trial | S1 Cached | W1 R1 Cached | W1 R2 Share | S2 Share | W2 R1→R2 Share | S3 Share | W3 R1→R2 Share | S4 Share | Warm C2 / C3 (nano-AIU) | 3-Cycle Post-S1 (nano-AIU) | SHA / Tools |',
  );
  lines.push('| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |');
  for (const t of artifact.trials) {
    const byStep = new Map(t.requests.map((r) => [r.step, r]));
    const pct = (step: StepId) => {
      const r = byStep.get(step);
      return r ? fmtPct(r.usage.cache_read_share) : 'n/a';
    };
    const wc2 = t.cycles.warmCycle2MainS3PlusShadowW2.totalNanoAiu;
    const wc3 = t.cycles.warmCycle3MainS4PlusShadowW3.totalNanoAiu;
    const postS1 = t.cycles.postS1ThreeCyclesTotal.totalNanoAiu;
    lines.push(
      `| T${t.trialIndex} | ${byStep.get('main_s1')?.usage.cached_tokens ?? 'n/a'} | ${byStep.get('shadow_w1_r1')?.usage.cached_tokens ?? 'n/a'} | ${pct('shadow_w1_r2')} | ${pct('main_s2')} | ${pct('shadow_w2_r1')} → ${pct('shadow_w2_r2')} | ${pct('main_s3')} | ${pct('shadow_w3_r1')} → ${pct('shadow_w3_r2')} | ${pct('main_s4')} | ${wc2 !== null ? fmtBillions(wc2) : 'n/a'} / ${wc3 !== null ? fmtBillions(wc3) : 'n/a'} | ${postS1 !== null ? fmtBillions(postS1) : 'n/a'} | ${t.wireInvariance.allPassed ? 'PASS' : 'FAIL'} / ${t.toolCallCompliance.allShadowCyclesTwoRounds ? 'OK' : 'CHECK'} |`,
    );
  }

  lines.push('');
  lines.push('## Interpretation Boundaries & Fair-Comparison Caveats');
  lines.push('');
  const mainWarmMeanAiu =
    ps.main_s3.nanoAiu && ps.main_s4.nanoAiu
      ? (ps.main_s3.nanoAiu.mean + ps.main_s4.nanoAiu.mean) / 2
      : null;
  const shadowW2MeanAiu =
    ps.shadow_w2_r1.nanoAiu && ps.shadow_w2_r2.nanoAiu
      ? ps.shadow_w2_r1.nanoAiu.mean + ps.shadow_w2_r2.nanoAiu.mean
      : null;
  const shadowW3MeanAiu =
    ps.shadow_w3_r1.nanoAiu && ps.shadow_w3_r2.nanoAiu
      ? ps.shadow_w3_r1.nanoAiu.mean + ps.shadow_w3_r2.nanoAiu.mean
      : null;
  if (mainWarmMeanAiu !== null && shadowW2MeanAiu !== null && shadowW3MeanAiu !== null) {
    lines.push(
      `- **Warm-Cycle Cost Decomposition (Main vs Shadow)**: Across warm cycles, warm Main turns (\`S3\`/\`S4\` with ~1.5K code deltas) averaged **${fmtBillions(mainWarmMeanAiu)} nano-AIU**, while warm 2-round Shadow passes averaged **${fmtBillions(shadowW2MeanAiu)} nano-AIU** for \`W2 [WATCH]\` (output mean ${fmtInt(ps.shadow_w2_r1.completionTokens.mean + ps.shadow_w2_r2.completionTokens.mean)} tok) and **${fmtBillions(shadowW3MeanAiu)} nano-AIU** for \`W3 [EXTRACT]\` (output mean ${fmtInt(ps.shadow_w3_r1.completionTokens.mean + ps.shadow_w3_r2.completionTokens.mean)} tok). Output/reasoning token variance (especially on \`[EXTRACT]\`) materially affects metered \`total_nano_aiu\`.`,
    );
  }
  const shadowW2CachedSum =
    Math.round((ps.shadow_w2_r1.cachedTokens.mean + ps.shadow_w2_r2.cachedTokens.mean) * 100) / 100;
  const shadowW3CachedSum =
    Math.round((ps.shadow_w3_r1.cachedTokens.mean + ps.shadow_w3_r2.cachedTokens.mean) * 100) / 100;
  const shadowWarmPerReqMinK = (
    Math.min(
      ps.shadow_w2_r1.cachedTokens.mean,
      ps.shadow_w2_r2.cachedTokens.mean,
      ps.shadow_w3_r1.cachedTokens.mean,
      ps.shadow_w3_r2.cachedTokens.mean,
    ) / 1000
  ).toFixed(1);
  const shadowWarmPerReqMaxK = (
    Math.max(
      ps.shadow_w2_r1.cachedTokens.mean,
      ps.shadow_w2_r2.cachedTokens.mean,
      ps.shadow_w3_r1.cachedTokens.mean,
      ps.shadow_w3_r2.cachedTokens.mean,
    ) / 1000
  ).toFixed(1);
  const minDeltaCharsK = (
    Math.min(artifact.prefixProfile.m1Chars, artifact.prefixProfile.m2Chars, artifact.prefixProfile.m3Chars) /
    1000
  ).toFixed(1);
  const maxDeltaCharsK = (
    Math.max(artifact.prefixProfile.m1Chars, artifact.prefixProfile.m2Chars, artifact.prefixProfile.m3Chars) /
    1000
  ).toFixed(1);

  lines.push(
    `- **Uncached Tokens vs Metered Cost (\`total_nano_aiu\`)**: Even when high cache-read shares persist across both trajectories, \`gemini-4-hydrogen\` bills cached prefix reads (plus output/reasoning tokens). Warm Shadow requests individually read ~${shadowWarmPerReqMinK}K–${shadowWarmPerReqMaxK}K cached tokens per request (\`W2 R1\` mean \`${fmtNum2(ps.shadow_w2_r1.cachedTokens.mean)}\`, \`W2 R2\` mean \`${fmtNum2(ps.shadow_w2_r2.cachedTokens.mean)}\`, \`W3 R1\` mean \`${fmtNum2(ps.shadow_w3_r1.cachedTokens.mean)}\`, \`W3 R2\` mean \`${fmtNum2(ps.shadow_w3_r2.cachedTokens.mean)}\`), so a full 2-round warm Shadow cycle (\`R1 + R2\`) sums to **${fmtNum2(shadowW2CachedSum)}** cached read tokens in \`W2\` and **${fmtNum2(shadowW3CachedSum)}** cached read tokens in \`W3\`, creating a non-zero metered cost floor above Arm B's ~4.5K stateless isolated prompt.`,
  );
  lines.push(
    `- **Delta Size Difference vs \`artifacts/cache-ab-probe.json\`**: In this Arm C probe, each Main turn (\`m1\`/\`m2\`/\`m3\`) appends ~1.5K tokens of realistic code + discussion (${minDeltaCharsK}K–${maxDeltaCharsK}K chars), and Shadow W2/W3 appends that same ~1.5K transcript delta, whereas \`cache-ab-probe.json\` used a ~60-token \`Main S3\` prompt. Therefore Arm C's warm-cycle cost includes ~1.5K larger Main input deltas than \`cache-ab-probe.json\` Arm 0/A/B; comparisons across artifacts should account for this.`,
  );
  lines.push(
    `- **Cold-Prime Amortization in This Sample**: In this mid-session cold-start probe, Arm C incurred a one-time cold Shadow prime (\`shadow_w1_r1\`, mean \`${fmtInt(ps.shadow_w1_r1.uncachedInputTokens.mean)}\` uncached tokens, \`${ps.shadow_w1_r1.nanoAiu ? fmtBillions(ps.shadow_w1_r1.nanoAiu.mean) : 'n/a'}\` nano-AIU), raising the 3-cycle post-S1 amortized cost (${cc.postS1ThreeCyclesTotal.amortizedPerCycleNanoAiu ? fmtBillions(cc.postS1ThreeCyclesTotal.amortizedPerCycleNanoAiu.mean) : 'n/a'}/cycle) above the steady-state warm-cycle mean (${cc.steadyStateWarmCycleCombined.nanoAiu ? fmtBillions(cc.steadyStateWarmCycleCombined.nanoAiu.mean) : 'n/a'}/cycle). Production turn-1 incremental growth was not tested in this probe and is not claimed here.`,
  );
  lines.push(
    '- **Exact Scope of Wire Verification & Mocked Tool Responses**: Verified step-by-step SHA-256 invariance of `JSON.stringify(messages.slice(0, prevCount))` across `main_s1 → main_s2 → main_s3 → main_s4` and `shadow_w1_r1 → shadow_w1_r2 → shadow_w2_r1 → shadow_w2_r2 → shadow_w3_r1 → shadow_w3_r2`, invariant `toolsSha256` within each trajectory, distinct session IDs, distinct system prompts, distinct tool-list SHA-256 hashes (Shadow\'s 4 LiteMem CRUD tools are a subset included in Main\'s 28 tools), and cold starts (`cached_tokens === 0`) on both `main_s1` and `shadow_w1_r1`. On W1/W2/W3 Round 1, the model issued real tool calls, while Round 2 received mocked/synthetic JSON tool results rather than live LiteMem database calls.',
  );
  lines.push('');

  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));

  if (args.has('--render-only')) {
    const artifact = JSON.parse(readFileSync(JSON_OUTPUT_PATH, 'utf8')) as ShadowProbeArtifact;
    const sqliteRec = reconcileSqliteBillingForTrials(artifact.trials);
    artifact.summary = summarizeProbe(
      artifact.trials,
      artifact.abortedTransientTrials.length,
      sqliteRec,
    );
    writeFileSync(MD_OUTPUT_PATH, buildMarkdownReport(artifact), 'utf8');
    console.log(
      `Re-rendered ${MD_OUTPUT_PATH} from existing JSON (SQLite matched ${sqliteRec.matchedRequests}/${sqliteRec.totalRequests}).`,
    );
    return;
  }

  const apiKey = resolveApiKey();
  const baseUrl = DEFAULT_BASE_URL;
  const full28Tools = buildFull28Tools();
  const shadow4Tools = buildLiteMemCrud4Tools();
  const m1Prompt = buildMainM1UserPrompt();
  const m2Prompt = buildMainM2UserPrompt();
  const m3Prompt = buildMainM3UserPrompt();

  if (args.has('--calibrate')) {
    console.log('=== Calibration Mode (1 full 10-step trial check) ===');
    const tm = await runShadowProbeTrial({
      baseUrl,
      apiKey,
      trialIndex: 1,
      full28Tools,
      shadow4Tools,
      m1Prompt,
      m2Prompt,
      m3Prompt,
      interStepDelayMs: INTER_STEP_DELAY_MS,
    });
    const rec = reconcileSqliteBillingForTrials([tm]);
    console.log('\nCalibration summary:', {
      ok: tm.ok,
      wireInvarianceAllPassed: tm.wireInvariance.allPassed,
      toolCallCompliance: tm.toolCallCompliance,
      sqliteMatched: `${rec.matchedRequests}/${rec.totalRequests}`,
      sseMatchesSqlite: rec.sseAndSqliteAllExactMatch,
      s1PromptTokens: tm.requests.find((r) => r.step === 'main_s1')?.usage.prompt_tokens,
      w1R1PromptTokens: tm.requests.find((r) => r.step === 'shadow_w1_r1')?.usage.prompt_tokens,
      warmCycle2NanoAiu: tm.cycles.warmCycle2MainS3PlusShadowW2.totalNanoAiu,
      warmCycle3NanoAiu: tm.cycles.warmCycle3MainS4PlusShadowW3.totalNanoAiu,
    });
    return;
  }

  const probeRunId = randomUUID();
  console.log(`=== LiteMem Controlled Arm C (Parallel Shadow) Prompt-Cache Probe (${probeRunId}) ===`);
  console.log(
    `Base URL: ${baseUrl} | model=${MODEL_ID} | reasoning_effort=${REASONING_EFFORT} | trials=${PLANNED_TRIALS} | stepDelay=${INTER_STEP_DELAY_MS}ms`,
  );
  console.log(
    `Delta sizes: m1=${m1Prompt.length} chars, m2=${m2Prompt.length} chars, m3=${m3Prompt.length} chars`,
  );

  const trials: TrialMetrics[] = [];
  const abortedTransientTrials: TrialMetrics[] = [];

  for (let t = 1; t <= PLANNED_TRIALS; t++) {
    console.log(`\n>> Trial ${t}/${PLANNED_TRIALS}`);
    let tm: TrialMetrics | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      tm = await runShadowProbeTrial({
        baseUrl,
        apiKey,
        trialIndex: t,
        full28Tools,
        shadow4Tools,
        m1Prompt,
        m2Prompt,
        m3Prompt,
        interStepDelayMs: INTER_STEP_DELAY_MS,
      });
      if (!isTransientTrialFailure(tm) || attempt === 3) break;
      console.log(
        `  [retry] Transient 5xx/429/network error on Trial ${t} (attempt ${attempt}); abandoning salt and retrying fresh trial...`,
      );
      abortedTransientTrials.push(tm);
      await sleep(3000);
    }
    trials.push(tm!);
    if (t < PLANNED_TRIALS) {
      await sleep(INTER_TRIAL_DELAY_MS);
    }
  }

  // Wait briefly so copilot-api flushes the final SQLite usage row before read-only reconciliation
  await sleep(1000);
  const sqliteRec = reconcileSqliteBillingForTrials(trials);
  const summary = summarizeProbe(trials, abortedTransientTrials.length, sqliteRec);

  const artifact: ShadowProbeArtifact = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    probeRunId,
    nodeVersion: process.version,
    baseUrl,
    model: MODEL_ID,
    api: 'openai-completions',
    reasoningEffort: REASONING_EFFORT,
    interStepDelayMs: INTER_STEP_DELAY_MS,
    interTrialDelayMs: INTER_TRIAL_DELAY_MS,
    prefixProfile: {
      mainToolsCount: full28Tools.length,
      shadowToolsCount: shadow4Tools.length,
      sourceFilesIncluded: SOURCE_FILES_LIST,
      m1Chars: m1Prompt.length,
      m2Chars: m2Prompt.length,
      m3Chars: m3Prompt.length,
      targetPrefixTokenRange: '50K-55K tokens',
      targetDeltaTokenRange: '~1.5K tokens per turn (m1/m2/m3)',
    },
    summary,
    trials,
    abortedTransientTrials,
  };

  mkdirSync(dirname(JSON_OUTPUT_PATH), { recursive: true });
  writeFileSync(JSON_OUTPUT_PATH, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  writeFileSync(MD_OUTPUT_PATH, buildMarkdownReport(artifact), 'utf8');

  console.log(`\nSaved JSON: ${JSON_OUTPUT_PATH}`);
  console.log(`Saved Markdown: ${MD_OUTPUT_PATH}`);
  console.log(
    `SQLite reconciled: ${sqliteRec.matchedRequests}/${sqliteRec.totalRequests} | ` +
      `SSE==SQLite exact: ${sqliteRec.sseAndSqliteAllExactMatch} | ` +
      `Wire invariance: ${summary.wireInvarianceAllPassed ? 'PASS' : 'FAIL'} | ` +
      `Tool compliance: ${summary.toolCallComplianceAllPassed ? 'PASS' : 'FAIL'}`,
  );
}

main().catch((err) => {
  console.error('Probe failed:', err);
  process.exit(1);
});
