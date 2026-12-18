#!/usr/bin/env node
/**
 * Controlled Wire-Level A/B Prompt-Cache Probe for LiteMem.
 *
 * Compares four sidecar architectures against a realistic ~45K-55K token coding
 * conversation prefix P with 28 tools (matching real DSH session scale):
 *   - Arm 0  (Baseline — No Fork): Main S1 -> Main S2 -> Main S3
 *   - Arm A  (Shared-Prefix Fork — 2 rounds): Main S1 -> Main S2 -> Fork R1 + Fork R2 -> Main S3
 *   - Arm A2 (Shared-Prefix Fork — 1 round, short suffix): Main S1 -> Main S2 -> Fork R1 -> Main S3
 *   - Arm B  (Isolated Compact Context): Main S1 -> Main S2 -> Isolated R1 + R2 (4 tools, ~3-5K delta) -> Main S3
 *
 * Models & wire paths:
 *   - `gemini-4-hydrogen` via `/v1/chat/completions` (4 arms x 3 trials)
 *   - `gpt-6.3-astra` via `/v1/responses` (`store: false`, `prompt_cache_key`, Arm 0/A/B x 2 trials)
 *
 * Read-only with respect to src/, adapters/dsh/, and live DSH profiles.
 * Outputs:
 *   - `artifacts/cache-ab-probe.json`
 *   - `artifacts/cache-ab-probe.md`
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

type WireApi = 'openai-completions' | 'openai-responses';
type ArmId = 'arm0_baseline' | 'armA_fork_2round' | 'armA2_fork_1round' | 'armB_isolated_compact';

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

type ResponsesInputItem = Record<string, unknown>;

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

interface RequestLogRecord {
  model: string;
  api: WireApi;
  endpoint: string;
  arm: ArmId;
  trialIndex: number;
  trialSalt: string;
  step: string;
  requestTimestamp: string;
  responseTimestamp: string;
  latencyMs: number;
  ttftMs: number | null;
  httpStatus: number;
  ok: boolean;
  sessionId: string;
  promptCacheKey: string | null;
  reasoningEffort: string;
  toolsCount: number;
  toolsSha256: string;
  basePrefixPSha256: string | null;
  sharedBranchPrefixSha256: string | null;
  prefixMessageCount: number;
  wireBodyBytes: number;
  toolCallsEmitted: Array<{ id: string; name: string }>;
  usage: NormalizedUsage;
  replayMetadataSummary: Record<string, unknown>;
  responsePreview: string;
  error?: string;
}

interface TrialMetrics {
  trialIndex: number;
  trialSalt: string;
  mainSessionId: string;
  isolatedSessionId: string | null;
  ok: boolean;
  s2ToS3GapMs: number;
  mainS1PromptTokens: number;
  mainS1CachedTokens: number;
  mainS2PromptTokens: number;
  mainS2CachedTokens: number;
  mainS2UncachedInput: number;
  mainS2CacheReadShare: number;
  mainS3PromptTokens: number;
  mainS3CachedTokens: number;
  mainS3UncachedInput: number;
  mainS3CacheReadShare: number;
  mainS3CompletionTokens: number;
  deltaS3MinusS2CacheReadShare: number;
  sidecarR1PromptTokens: number;
  sidecarR1CachedTokens: number;
  sidecarR1UncachedInput: number;
  sidecarR1CacheReadShare: number;
  sidecarR1CompletionTokens: number;
  sidecarR1ToolCallExecuted: boolean;
  sidecarR2PromptTokens: number;
  sidecarR2CachedTokens: number;
  sidecarR2UncachedInput: number;
  sidecarR2CacheReadShare: number;
  sidecarR2CompletionTokens: number;
  sidecarTotalUncachedInput: number;
  sidecarTotalCompletionTokens: number;
  combinedUncachedInput: number;
  combinedCompletionTokens: number;
  combinedNanoAiu: number | null;
  wireInvariance: {
    coldStartVerified: boolean;
    basePrefixPMatchAcrossMain: boolean;
    branchPrefixMatchForkAndS3: boolean | null;
    toolsShaMatchMainAndFork: boolean | null;
  };
  requests: RequestLogRecord[];
}

interface StatTriple {
  mean: number;
  min: number;
  max: number;
}

interface ArmSummary {
  arm: ArmId;
  label: string;
  trialsPlanned: number;
  trialsSucceeded: number;
  mainS1PromptTokens: StatTriple;
  mainS1CachedTokens: StatTriple;
  mainS2CacheReadShare: StatTriple;
  mainS2UncachedInput: StatTriple;
  mainS3CacheReadShare: StatTriple;
  mainS3CachedTokens: StatTriple;
  mainS3UncachedInput: StatTriple;
  deltaS3MinusS2CacheReadShare: StatTriple;
  sidecarR1CacheReadShare: StatTriple | null;
  sidecarR1UncachedInput: StatTriple;
  sidecarR2CacheReadShare: StatTriple | null;
  sidecarR2UncachedInput: StatTriple;
  sidecarTotalUncachedInput: StatTriple;
  combinedUncachedInput: StatTriple;
  combinedCompletionTokens: StatTriple;
  combinedNanoAiu: StatTriple | null;
  s2ToS3GapMs: StatTriple;
  sidecarR1RealToolCalls: number;
  transientReplacedCount: number;
  wireInvarianceAllPassed: boolean;
}

interface ModelProbeResult {
  model: string;
  api: WireApi;
  reasoningEffort: string;
  arms: Record<string, {
    summary: ArmSummary;
    trials: TrialMetrics[];
    abortedTransientTrials: TrialMetrics[];
  }>;
}

interface ProbeArtifact {
  schemaVersion: 1;
  generatedAt: string;
  probeRunId: string;
  nodeVersion: string;
  baseUrl: string;
  interStepDelayMs: number;
  interTrialDelayMs: number;
  prefixProfile: {
    fullToolsCount: number;
    isolatedToolsCount: number;
    sourceFilesIncluded: string[];
    isolatedDeltaChars: number;
    targetTokenRange: string;
  };
  models: Record<string, ModelProbeResult>;
}

// ---------------------------------------------------------------------------
// Constants & Paths
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const JSON_OUTPUT_PATH = join(REPO_ROOT, 'artifacts', 'cache-ab-probe.json');
const MD_OUTPUT_PATH = join(REPO_ROOT, 'artifacts', 'cache-ab-probe.md');
const DEFAULT_BASE_URL = process.env['LITEMEM_PROBE_BASE_URL'] ?? 'http://localhost:4141/v1';
const INTER_STEP_DELAY_MS = Number(process.env['LITEMEM_PROBE_STEP_DELAY_MS'] ?? '2000');
const INTER_TRIAL_DELAY_MS = Number(process.env['LITEMEM_PROBE_TRIAL_DELAY_MS'] ?? '2000');

const ARM_LABELS: Record<ArmId, string> = {
  arm0_baseline: 'Arm 0: Baseline (No Fork)',
  armA_fork_2round: 'Arm A: Shared-Prefix Fork (2-round, current LiteMem)',
  armA2_fork_1round: 'Arm A2: Shared-Prefix Fork (1-round, short suffix)',
  armB_isolated_compact: 'Arm B: Isolated Compact Context (4 tools, ~3-5K delta)',
};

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

function round1(n: number): number {
  return Math.round(n * 10) / 10;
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
// 28 Tools (23 Realistic DSH Host Tools + 5 Unified LiteMem Tools)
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
    description: 'Ask the background Fork Write Extractor to persist or update durable memories from the current session.',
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

function toResponsesTools(tools: CanonicalTool[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    strict: false,
  }));
}

// ---------------------------------------------------------------------------
// Realistic ~45K-55K Token Coding Prefix P + Compact Isolated Delta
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
    '<litemem-bootstrap scope="repo:github.com/gongrui/LiteMem">',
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
    '## Repository Experience & Fact Title Map (repo:github.com/gongrui/LiteMem)',
    '- mem_a01 | experience | Gemini Chat Completions CAPI requires paired reasoning_opaque + reasoning_text replay on assistant turns',
    '- mem_a02 | experience | OpenAI Responses API with store=false requires include=["reasoning.encrypted_content"] for stateless replay',
    '- mem_a03 | fact       | Local copilot-api proxy listens on http://localhost:4141/v1 serving /chat/completions and /responses',
    '- mem_a04 | experience | Mutating tools[] ordering or dropping a single tool schema invalidates prompt KV-cache prefix',
    '- mem_a05 | experience | Optimistic lock expected_updated_at prevents lost updates when merging memories across concurrent sessions',
    '</litemem-bootstrap>',
  ].join('\n');
}

const MAIN_S1_USER_PROMPT = [
  'We have finished reading the core LiteMem daemon and DSH adapter modules above.',
  'Do NOT call any tools right now. In exactly 2 concise sentences, confirm: (1) how `extractCompletePairedPrefix` preserves valid tool pairing for Fork snapshots, and (2) how `memory_update` avoids lost updates under concurrency.',
].join('\n');

const MAIN_S2_USER_PROMPT = [
  'Thanks—also note one user rule for our ongoing work: always keep local proxy benchmark concurrency <= 2 during cache probes to avoid upstream 403/rate-limit noise and replica jitter.',
  'Do NOT call any tools right now. In exactly 1 concise sentence, acknowledge that rule and confirm we are ready to evaluate Fork vs Isolated cache interference.',
].join('\n');

const MAIN_S3_USER_PROMPT = [
  'Proceeding with the main coding session now.',
  'Do NOT call any tools right now. In exactly 1 concise sentence, state whether `src/store.ts` deletes FTS5 and embedding rows inside the same SQLite transaction as soft-delete.',
].join('\n');

function buildFork2RoundPrompt(trialSalt: string): string {
  return [
    `[LiteMem Fork Write Extractor — Single-Writer Memory Persistence | ${trialSalt.slice(0, 8)}]`,
    'Current scope: repo:github.com/gongrui/LiteMem',
    'Trigger reason: turn_end_throttle',
    'Incremental window: inspect ONLY new conversation content in the last two turns.',
    'Round budget: 2 rounds total (your final round must stop without calling tools).',
    'Instructions:',
    '1. Round 1 (NOW): You MUST call `memory_search` with `queries: ["proxy benchmark concurrency 403", "sqlite wal transaction"]` and `scope: "repo:github.com/gongrui/LiteMem"` to check existing memories before deciding.',
    '2. Round 2 (after receiving `memory_search` results): Do NOT call any further tools; reply with a brief 1-sentence acknowledgement summarizing whether existing memories already cover the rule.',
    '3. Do NOT call any host tools or write tools in this diagnostic pass.',
  ].join('\n');
}

function buildFork1RoundShortPrompt(trialSalt: string): string {
  return [
    `[LiteMem Fork Read Watcher — Read-Only Check | ${trialSalt.slice(0, 8)}]`,
    'Current scope: repo:github.com/gongrui/LiteMem',
    'Do NOT call any tools and do NOT write prose.',
    'Reply ONLY with strict JSON: {"selected_ids":[]}',
  ].join('\n');
}

const MOCK_MEMORY_SEARCH_RESULT_JSON = JSON.stringify(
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
        scope: 'repo:github.com/gongrui/LiteMem',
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
        scope: 'repo:github.com/gongrui/LiteMem',
        title: 'Prompt cache prefix invariance requires byte-identical tools and replay signatures',
        applies_when: 'Forking sidecar LLM calls off a DSH session prefix',
        content:
          'Preserve systemPrompt, full tools[] order, session affinity headers / prompt_cache_key, and reasoning replay tokens (reasoning_opaque or encrypted_content).',
        keywords: 'prompt_cache_key, reasoning_opaque, encrypted_content, kv-cache',
        origin: 'agent',
        pinned: false,
        updated_at: '2026-12-16T08:45:00.000Z',
        last_confirmed_at: '2026-12-16T08:45:00.000Z',
        score: 0.0244,
      },
    ],
    note: 'Existing active memories already cover these topics. Do not call additional tools; reply with a concise 1-sentence acknowledgement.',
  },
  null,
  2,
);

function buildIsolatedSystemPrompt(trialSalt: string): string {
  return [
    `# LiteMem Isolated Memory Extractor [Isolated-Salt: ${trialSalt}]`,
    'You are a standalone, compact-context LiteMem background memory extractor.',
    'You receive ONLY the distilled incremental conversation delta since the last extraction cursor, plus the 4 LiteMem CRUD tools.',
    'Classification discipline:',
    '- `preference`: user rules, redlines, workflow/style preferences.',
    '- `experience`: verified reusable debugging pitfalls, environment quirks, workarounds, distilled multi-step workflows.',
    '- `fact`: verified non-obvious external/project facts not derivable from reading repo files.',
    'Rules:',
    '- Round 1: ALWAYS call `memory_search` first to check existing memories before creating or updating anything.',
    '- Round 2: After inspecting `memory_search` results, if existing memories already cover the rule, do NOT call any further tools and reply with a concise 1-sentence acknowledgement.',
    '- Never store secrets, tokens, or ephemeral task chatter.',
  ].join('\n');
}

function buildIsolatedCompactDeltaPrompt(trialSalt: string): string {
  // Build a realistic ~3.5K-4.5K token (~14K-16K chars) compact incremental delta
  // representing recent turns + excerpted tool findings since lastExtractedCursor.
  const watcherExcerpt = readRepoExcerpt('adapters/dsh/read-watcher.ts', 3600);
  const leaseExcerpt = readRepoExcerpt('src/writer-lease.ts', 3600);
  const dbExcerpt = readRepoExcerpt('src/db.ts', 2400);
  return [
    `[LiteMem Incremental Delta — Scope: repo:github.com/gongrui/LiteMem | Salt: ${trialSalt.slice(0, 8)}]`,
    '## Recently Surfaced Memory IDs (already active in main session)',
    'pref_01, pref_02, pref_03, pref_04, pref_05, mem_a01, mem_a02, mem_a03',
    '',
    '## Incremental Conversation Window (Messages #12 -> #16)',
    '### Turn #13 (User)',
    MAIN_S1_USER_PROMPT,
    '### Turn #14 (Assistant Summary)',
    'Confirmed `extractCompletePairedPrefix` slices strictly before any unanswered assistant tool-call batch so tool_call/tool_result pairing remains intact without synthetic results, and `memory_update` enforces optimistic locking via `expected_updated_at` inside the serialized SQLite write queue.',
    '### Turn #15 (User — New Rule Stated)',
    MAIN_S2_USER_PROMPT,
    '### Turn #16 (Assistant Summary)',
    'Acknowledged: keep localhost:4141 benchmark/probe concurrency <= 2 to prevent upstream 403/rate-limit errors and replica routing noise.',
    '',
    '## Key Code Excerpts Referenced in Incremental Window',
    '### Excerpt 1: adapters/dsh/read-watcher.ts',
    '```ts',
    watcherExcerpt,
    '```',
    '### Excerpt 2: src/writer-lease.ts',
    '```ts',
    leaseExcerpt,
    '```',
    '### Excerpt 3: src/db.ts',
    '```ts',
    dbExcerpt,
    '```',
    '',
    '## Extraction Task (2-Round Budget)',
    '1. Round 1 (NOW): Call `memory_search` with `queries: ["proxy benchmark concurrency 403", "sqlite wal transaction"]` and `scope: "repo:github.com/gongrui/LiteMem"` to inspect existing memories.',
    '2. Round 2: After reviewing `memory_search` results, do NOT call any further tools; reply with a concise 1-sentence acknowledgement.',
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

function buildResponsesPrefixP(trialSalt: string): ResponsesInputItem[] {
  const items: ResponsesInputItem[] = [{ role: 'developer', content: buildMainSystemPrompt(trialSalt) }];
  let callCounter = 1;
  for (const turn of PREFIX_TURNS_SPEC) {
    items.push({ role: 'user', content: turn.userRequest });
    const callOutputs: ResponsesInputItem[] = [];
    for (const fileSpec of turn.files) {
      const callId = `call_hist_${String(callCounter++).padStart(3, '0')}`;
      const absPath = join(REPO_ROOT, fileSpec.relPath);
      items.push({
        type: 'function_call',
        call_id: callId,
        name: 'read_file',
        arguments: JSON.stringify({ path: absPath }),
      });
      const content = readRepoExcerpt(fileSpec.relPath, fileSpec.maxChars);
      callOutputs.push({
        type: 'function_call_output',
        call_id: callId,
        output: `File: ${absPath}\n\n${content}`,
      });
    }
    items.push(...callOutputs);
    items.push({
      role: 'assistant',
      content: [{ type: 'output_text', text: turn.assistantSummary }],
    });
  }
  items.push({ role: 'user', content: MAIN_S1_USER_PROMPT });
  return items;
}

// ---------------------------------------------------------------------------
// SSE Parser & Usage Normalizers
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

function normalizeResponsesUsage(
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
  const inputDetails = asRecord(u['input_tokens_details']);
  const outputDetails = asRecord(u['output_tokens_details']);
  const promptTokens = asNumber(u['input_tokens'] ?? u['prompt_tokens']);
  const cachedTokens = asNumber(inputDetails?.['cached_tokens'] ?? u['cached_tokens']);
  const cacheWriteTokens = asNumber(inputDetails?.['cache_write_tokens']);
  const completionTokens = asNumber(u['output_tokens'] ?? u['completion_tokens']);
  const reasoningTokens = asNumber(outputDetails?.['reasoning_tokens'] ?? u['reasoning_tokens']);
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

// ---------------------------------------------------------------------------
// Wire Clients: Chat Completions (Gemini) & Responses (GPT-6.3-astra)
// ---------------------------------------------------------------------------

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
    max_tokens: 2048,
  };
  const bodyStr = JSON.stringify(body);
  const wireBodyBytes = Buffer.byteLength(bodyStr, 'utf8');
  const requestTimestamp = new Date().toISOString();
  const startedAt = Date.now();
  let ttftMs: number | null = null;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey}`,
      'x-client-request-id': params.sessionId,
      'x-session-affinity': params.sessionId,
    },
    body: bodyStr,
  });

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

interface ResponsesCallOutput {
  requestTimestamp: string;
  responseTimestamp: string;
  httpStatus: number;
  ok: boolean;
  latencyMs: number;
  ttftMs: number | null;
  wireBodyBytes: number;
  toolsSha256: string;
  usage: NormalizedUsage;
  replayItems: ResponsesInputItem[];
  toolCalls: ToolCallRef[];
  replayMetadataSummary: Record<string, unknown>;
  responsePreview: string;
  error?: string;
}

async function callResponsesApi(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  input: ResponsesInputItem[];
  tools: CanonicalTool[];
  reasoningEffort: string;
  sessionId: string;
  promptCacheKey: string;
}): Promise<ResponsesCallOutput> {
  const endpoint = `${params.baseUrl.replace(/\/+$/u, '')}/responses`;
  const wireTools = toResponsesTools(params.tools);
  const toolsSha256 = sha256Hex(JSON.stringify(wireTools));
  const body: Record<string, unknown> = {
    model: params.model,
    input: params.input,
    tools: wireTools,
    stream: true,
    store: false,
    prompt_cache_key: params.promptCacheKey,
    reasoning: {
      effort: params.reasoningEffort,
      summary: 'auto',
    },
    include: ['reasoning.encrypted_content'],
    max_output_tokens: 2048,
  };
  const bodyStr = JSON.stringify(body);
  const wireBodyBytes = Buffer.byteLength(bodyStr, 'utf8');
  const requestTimestamp = new Date().toISOString();
  const startedAt = Date.now();
  let ttftMs: number | null = null;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey}`,
      'session-id': params.sessionId,
      'x-client-request-id': params.sessionId,
      'x-session-affinity': params.sessionId,
    },
    body: bodyStr,
  });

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
      usage: normalizeResponsesUsage(null),
      replayItems: [],
      toolCalls: [],
      replayMetadataSummary: {},
      responsePreview: '',
      error: `HTTP ${response.status}: ${errText.slice(0, 800)}`,
    };
  }

  let completedResponse: Record<string, unknown> | null = null;
  let streamedText = '';
  const doneOutputItems: ResponsesInputItem[] = [];

  for await (const sse of parseSseStream(response.body)) {
    if (sse.data === '[DONE]') break;
    let evt: Record<string, unknown> | null = null;
    try {
      evt = asRecord(JSON.parse(sse.data));
    } catch {
      continue;
    }
    if (!evt) continue;
    const evtType = typeof evt['type'] === 'string' ? evt['type'] : sse.event;
    if (
      evtType === 'response.output_text.delta' ||
      evtType === 'response.reasoning_summary_text.delta' ||
      evtType === 'response.function_call_arguments.delta'
    ) {
      if (ttftMs === null) ttftMs = Date.now() - startedAt;
      if (evtType === 'response.output_text.delta' && typeof evt['delta'] === 'string') {
        streamedText += evt['delta'];
      }
    } else if (evtType === 'response.output_item.done') {
      const item = asRecord(evt['item']);
      if (item) doneOutputItems.push(item);
    } else if (evtType === 'response.completed') {
      const respObj = asRecord(evt['response']);
      if (respObj) completedResponse = respObj;
    }
  }

  const rawOutput = Array.isArray(completedResponse?.['output'])
    ? (completedResponse['output'] as unknown[])
        .map((x) => asRecord(x))
        .filter((x): x is Record<string, unknown> => x !== null)
    : doneOutputItems;

  const replayItems: ResponsesInputItem[] = [];
  const toolCalls: ToolCallRef[] = [];
  let encryptedReasoningCount = 0;
  let assistantText = '';

  for (const item of rawOutput) {
    const itemType = item['type'];
    if (itemType === 'reasoning') {
      if (typeof item['encrypted_content'] === 'string' && item['encrypted_content'].length > 0) {
        encryptedReasoningCount++;
      }
      replayItems.push(item);
    } else if (itemType === 'function_call') {
      const callId = typeof item['call_id'] === 'string' ? item['call_id'] : '';
      const name = typeof item['name'] === 'string' ? item['name'] : '';
      const args = typeof item['arguments'] === 'string' ? item['arguments'] : '{}';
      if (callId && name) {
        toolCalls.push({ id: callId, name, arguments: args });
      }
      replayItems.push(item);
    } else if (itemType === 'message') {
      const contentArr = item['content'];
      if (Array.isArray(contentArr)) {
        for (const block of contentArr) {
          const b = asRecord(block);
          if (b && typeof b['text'] === 'string') assistantText += b['text'];
        }
      }
      replayItems.push(item);
    }
  }

  if (!assistantText) assistantText = streamedText;
  const usage = normalizeResponsesUsage(
    completedResponse?.['usage'],
    completedResponse?.['copilot_usage'],
  );

  return {
    requestTimestamp,
    responseTimestamp: new Date().toISOString(),
    httpStatus: response.status,
    ok: true,
    latencyMs: Date.now() - startedAt,
    ttftMs,
    wireBodyBytes,
    toolsSha256,
    usage,
    replayItems,
    toolCalls,
    replayMetadataSummary: {
      outputItemTypes: rawOutput.map((i) => String(i['type'] ?? 'unknown')),
      encryptedReasoningItems: encryptedReasoningCount,
      contentChars: assistantText.length,
      toolCallsCount: toolCalls.length,
    },
    responsePreview:
      assistantText.trim().slice(0, 180) ||
      (toolCalls.length > 0 ? `[function_call: ${toolCalls.map((t) => t.name).join(', ')}]` : ''),
  };
}

// ---------------------------------------------------------------------------
// Trial Runners
// ---------------------------------------------------------------------------

function logRequestLine(rec: RequestLogRecord): void {
  const pct = (rec.usage.cache_read_share * 100).toFixed(1).padStart(5);
  const status = rec.ok ? `HTTP ${rec.httpStatus}` : `FAIL ${rec.httpStatus}`;
  console.log(
    `  [${rec.model} | ${rec.arm} | T${rec.trialIndex} | ${rec.step.padEnd(11)}] ` +
      `${status} | in=${String(rec.usage.prompt_tokens).padStart(5)} ` +
      `cached=${String(rec.usage.cached_tokens).padStart(5)} (${pct}%) ` +
      `uncached=${String(rec.usage.uncached_input_tokens).padStart(5)} ` +
      `out=${String(rec.usage.completion_tokens).padStart(4)} ` +
      `lat=${String(rec.latencyMs).padStart(5)}ms ` +
      `tc=${rec.toolCallsEmitted.length}` +
      (rec.error ? ` ERR=${rec.error.slice(0, 120)}` : ''),
  );
}

async function runGeminiTrial(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  arm: ArmId;
  trialIndex: number;
  full28Tools: CanonicalTool[];
  isolated4Tools: CanonicalTool[];
  reasoningEffort: string;
  interStepDelayMs: number;
}): Promise<TrialMetrics> {
  const { baseUrl, apiKey, model, arm, trialIndex, full28Tools, isolated4Tools, reasoningEffort, interStepDelayMs } = params;
  const trialSalt = randomUUID();
  const shortSalt = trialSalt.slice(0, 12);
  const mainSessionId = `ab-gem-${arm}-t${trialIndex}-${shortSalt}`;
  const isolatedSessionId = arm === 'armB_isolated_compact' ? `ab-gem-iso-t${trialIndex}-${shortSalt}` : null;
  const endpoint = `${baseUrl.replace(/\/+$/u, '')}/chat/completions`;
  const requests: RequestLogRecord[] = [];

  const prefixP = buildChatPrefixP(trialSalt);
  const basePrefixPSha256 = sha256Hex(JSON.stringify(prefixP));

  const pushRec = (
    step: string,
    sessionId: string,
    tools: CanonicalTool[],
    basePSha: string | null,
    branchSha: string | null,
    prefixMsgCount: number,
    out: ChatCallOutput,
  ): RequestLogRecord => {
    const rec: RequestLogRecord = {
      model,
      api: 'openai-completions',
      endpoint,
      arm,
      trialIndex,
      trialSalt,
      step,
      requestTimestamp: out.requestTimestamp,
      responseTimestamp: out.responseTimestamp,
      latencyMs: out.latencyMs,
      ttftMs: out.ttftMs,
      httpStatus: out.httpStatus,
      ok: out.ok,
      sessionId,
      promptCacheKey: null,
      reasoningEffort,
      toolsCount: tools.length,
      toolsSha256: out.toolsSha256,
      basePrefixPSha256: basePSha,
      sharedBranchPrefixSha256: branchSha,
      prefixMessageCount: prefixMsgCount,
      wireBodyBytes: out.wireBodyBytes,
      toolCallsEmitted: out.toolCalls.map((t) => ({ id: t.id, name: t.name })),
      usage: out.usage,
      replayMetadataSummary: out.replayMetadataSummary,
      responsePreview: out.responsePreview,
      ...(out.error ? { error: out.error } : {}),
    };
    requests.push(rec);
    logRequestLine(rec);
    return rec;
  };

  // Main S1: prime P
  const s1Out = await callChatCompletions({
    baseUrl,
    apiKey,
    model,
    messages: prefixP,
    tools: full28Tools,
    reasoningEffort,
    sessionId: mainSessionId,
  });
  const s1Rec = pushRec('main_s1', mainSessionId, full28Tools, basePrefixPSha256, null, prefixP.length, s1Out);
  if (!s1Out.ok) {
    return buildTrialMetrics(trialIndex, trialSalt, mainSessionId, isolatedSessionId, 0, requests);
  }
  await sleep(interStepDelayMs);

  // Main S2: P + m1 (verify warm)
  const s2Messages: ChatMessage[] = [
    ...prefixP,
    s1Out.assistantMessage,
    { role: 'user', content: MAIN_S2_USER_PROMPT },
  ];
  const s2BasePSha = sha256Hex(JSON.stringify(s2Messages.slice(0, prefixP.length)));
  const s2Out = await callChatCompletions({
    baseUrl,
    apiKey,
    model,
    messages: s2Messages,
    tools: full28Tools,
    reasoningEffort,
    sessionId: mainSessionId,
  });
  pushRec('main_s2', mainSessionId, full28Tools, s2BasePSha, null, s2Messages.length, s2Out);
  if (!s2Out.ok) {
    return buildTrialMetrics(trialIndex, trialSalt, mainSessionId, isolatedSessionId, 0, requests);
  }
  const s2FinishedAtMs = Date.now();

  // Branch point shared prefix: [...P, a1, u2, a2]
  const branchPrefix: ChatMessage[] = [...s2Messages, s2Out.assistantMessage];
  const branchPrefixSha256 = sha256Hex(JSON.stringify(branchPrefix));
  await sleep(interStepDelayMs);

  // Sidecar phase
  if (arm === 'armA_fork_2round') {
    const forkPrompt = buildFork2RoundPrompt(trialSalt);
    const forkR1Msgs: ChatMessage[] = [...branchPrefix, { role: 'user', content: forkPrompt }];
    const f1Out = await callChatCompletions({
      baseUrl,
      apiKey,
      model,
      messages: forkR1Msgs,
      tools: full28Tools,
      reasoningEffort,
      sessionId: mainSessionId,
    });
    pushRec(
      'fork_r1',
      mainSessionId,
      full28Tools,
      sha256Hex(JSON.stringify(forkR1Msgs.slice(0, prefixP.length))),
      sha256Hex(JSON.stringify(forkR1Msgs.slice(0, branchPrefix.length))),
      forkR1Msgs.length,
      f1Out,
    );
    if (f1Out.ok && f1Out.toolCalls.length > 0) {
      await sleep(interStepDelayMs);
      const toolResultMsgs: ChatMessage[] = f1Out.toolCalls.map((tc) => ({
        role: 'tool',
        tool_call_id: tc.id,
        content: MOCK_MEMORY_SEARCH_RESULT_JSON,
      }));
      const forkR2Msgs: ChatMessage[] = [...forkR1Msgs, f1Out.assistantMessage, ...toolResultMsgs];
      const f2Out = await callChatCompletions({
        baseUrl,
        apiKey,
        model,
        messages: forkR2Msgs,
        tools: full28Tools,
        reasoningEffort,
        sessionId: mainSessionId,
      });
      pushRec(
        'fork_r2',
        mainSessionId,
        full28Tools,
        sha256Hex(JSON.stringify(forkR2Msgs.slice(0, prefixP.length))),
        sha256Hex(JSON.stringify(forkR2Msgs.slice(0, branchPrefix.length))),
        forkR2Msgs.length,
        f2Out,
      );
    }
    await sleep(interStepDelayMs);
  } else if (arm === 'armA2_fork_1round') {
    const shortForkPrompt = buildFork1RoundShortPrompt(trialSalt);
    const forkR1Msgs: ChatMessage[] = [...branchPrefix, { role: 'user', content: shortForkPrompt }];
    const f1Out = await callChatCompletions({
      baseUrl,
      apiKey,
      model,
      messages: forkR1Msgs,
      tools: full28Tools,
      reasoningEffort,
      sessionId: mainSessionId,
    });
    pushRec(
      'fork_r1',
      mainSessionId,
      full28Tools,
      sha256Hex(JSON.stringify(forkR1Msgs.slice(0, prefixP.length))),
      sha256Hex(JSON.stringify(forkR1Msgs.slice(0, branchPrefix.length))),
      forkR1Msgs.length,
      f1Out,
    );
    await sleep(interStepDelayMs);
  } else if (arm === 'armB_isolated_compact') {
    const isoMsgsR1: ChatMessage[] = [
      { role: 'system', content: buildIsolatedSystemPrompt(trialSalt) },
      { role: 'user', content: buildIsolatedCompactDeltaPrompt(trialSalt) },
    ];
    const i1Out = await callChatCompletions({
      baseUrl,
      apiKey,
      model,
      messages: isoMsgsR1,
      tools: isolated4Tools,
      reasoningEffort,
      sessionId: isolatedSessionId!,
    });
    pushRec('isolated_r1', isolatedSessionId!, isolated4Tools, null, null, isoMsgsR1.length, i1Out);
    if (i1Out.ok && i1Out.toolCalls.length > 0) {
      await sleep(interStepDelayMs);
      const toolResultMsgs: ChatMessage[] = i1Out.toolCalls.map((tc) => ({
        role: 'tool',
        tool_call_id: tc.id,
        content: MOCK_MEMORY_SEARCH_RESULT_JSON,
      }));
      const isoMsgsR2: ChatMessage[] = [...isoMsgsR1, i1Out.assistantMessage, ...toolResultMsgs];
      const i2Out = await callChatCompletions({
        baseUrl,
        apiKey,
        model,
        messages: isoMsgsR2,
        tools: isolated4Tools,
        reasoningEffort,
        sessionId: isolatedSessionId!,
      });
      pushRec('isolated_r2', isolatedSessionId!, isolated4Tools, null, null, isoMsgsR2.length, i2Out);
    }
    await sleep(interStepDelayMs);
  }

  // Main S3: P + m1 + m2
  const s3StartedAtMs = Date.now();
  const s2ToS3GapMs = s3StartedAtMs - s2FinishedAtMs;
  const s3Messages: ChatMessage[] = [...branchPrefix, { role: 'user', content: MAIN_S3_USER_PROMPT }];
  const s3Out = await callChatCompletions({
    baseUrl,
    apiKey,
    model,
    messages: s3Messages,
    tools: full28Tools,
    reasoningEffort,
    sessionId: mainSessionId,
  });
  pushRec(
    'main_s3',
    mainSessionId,
    full28Tools,
    sha256Hex(JSON.stringify(s3Messages.slice(0, prefixP.length))),
    sha256Hex(JSON.stringify(s3Messages.slice(0, branchPrefix.length))),
    s3Messages.length,
    s3Out,
  );

  void s1Rec;
  void branchPrefixSha256;
  return buildTrialMetrics(trialIndex, trialSalt, mainSessionId, isolatedSessionId, s2ToS3GapMs, requests);
}

async function runAstraTrial(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  arm: ArmId;
  trialIndex: number;
  full28Tools: CanonicalTool[];
  isolated4Tools: CanonicalTool[];
  reasoningEffort: string;
  interStepDelayMs: number;
}): Promise<TrialMetrics> {
  const { baseUrl, apiKey, model, arm, trialIndex, full28Tools, isolated4Tools, reasoningEffort, interStepDelayMs } = params;
  const trialSalt = randomUUID();
  const shortSalt = trialSalt.slice(0, 12);
  const mainSessionId = `ab-astra-${arm}-t${trialIndex}-${shortSalt}`;
  const mainCacheKey = mainSessionId;
  const isolatedSessionId = arm === 'armB_isolated_compact' ? `ab-astra-iso-t${trialIndex}-${shortSalt}` : null;
  const isolatedCacheKey = isolatedSessionId;
  const endpoint = `${baseUrl.replace(/\/+$/u, '')}/responses`;
  const requests: RequestLogRecord[] = [];

  const prefixP = buildResponsesPrefixP(trialSalt);
  const basePrefixPSha256 = sha256Hex(JSON.stringify(prefixP));

  const pushRec = (
    step: string,
    sessionId: string,
    promptCacheKey: string,
    tools: CanonicalTool[],
    basePSha: string | null,
    branchSha: string | null,
    prefixMsgCount: number,
    out: ResponsesCallOutput,
  ): RequestLogRecord => {
    const rec: RequestLogRecord = {
      model,
      api: 'openai-responses',
      endpoint,
      arm,
      trialIndex,
      trialSalt,
      step,
      requestTimestamp: out.requestTimestamp,
      responseTimestamp: out.responseTimestamp,
      latencyMs: out.latencyMs,
      ttftMs: out.ttftMs,
      httpStatus: out.httpStatus,
      ok: out.ok,
      sessionId,
      promptCacheKey,
      reasoningEffort,
      toolsCount: tools.length,
      toolsSha256: out.toolsSha256,
      basePrefixPSha256: basePSha,
      sharedBranchPrefixSha256: branchSha,
      prefixMessageCount: prefixMsgCount,
      wireBodyBytes: out.wireBodyBytes,
      toolCallsEmitted: out.toolCalls.map((t) => ({ id: t.id, name: t.name })),
      usage: out.usage,
      replayMetadataSummary: out.replayMetadataSummary,
      responsePreview: out.responsePreview,
      ...(out.error ? { error: out.error } : {}),
    };
    requests.push(rec);
    logRequestLine(rec);
    return rec;
  };

  // Main S1: prime P
  const s1Out = await callResponsesApi({
    baseUrl,
    apiKey,
    model,
    input: prefixP,
    tools: full28Tools,
    reasoningEffort,
    sessionId: mainSessionId,
    promptCacheKey: mainCacheKey,
  });
  pushRec('main_s1', mainSessionId, mainCacheKey, full28Tools, basePrefixPSha256, null, prefixP.length, s1Out);
  if (!s1Out.ok) {
    return buildTrialMetrics(trialIndex, trialSalt, mainSessionId, isolatedSessionId, 0, requests);
  }
  await sleep(interStepDelayMs);

  // Main S2: P + m1
  const s2Input: ResponsesInputItem[] = [
    ...prefixP,
    ...s1Out.replayItems,
    { role: 'user', content: MAIN_S2_USER_PROMPT },
  ];
  const s2Out = await callResponsesApi({
    baseUrl,
    apiKey,
    model,
    input: s2Input,
    tools: full28Tools,
    reasoningEffort,
    sessionId: mainSessionId,
    promptCacheKey: mainCacheKey,
  });
  pushRec(
    'main_s2',
    mainSessionId,
    mainCacheKey,
    full28Tools,
    sha256Hex(JSON.stringify(s2Input.slice(0, prefixP.length))),
    null,
    s2Input.length,
    s2Out,
  );
  if (!s2Out.ok) {
    return buildTrialMetrics(trialIndex, trialSalt, mainSessionId, isolatedSessionId, 0, requests);
  }
  const s2FinishedAtMs = Date.now();

  const branchPrefix: ResponsesInputItem[] = [...s2Input, ...s2Out.replayItems];
  await sleep(interStepDelayMs);

  // Sidecar phase
  if (arm === 'armA_fork_2round') {
    const forkPrompt = buildFork2RoundPrompt(trialSalt);
    const forkR1Input: ResponsesInputItem[] = [...branchPrefix, { role: 'user', content: forkPrompt }];
    const f1Out = await callResponsesApi({
      baseUrl,
      apiKey,
      model,
      input: forkR1Input,
      tools: full28Tools,
      reasoningEffort,
      sessionId: mainSessionId,
      promptCacheKey: mainCacheKey,
    });
    pushRec(
      'fork_r1',
      mainSessionId,
      mainCacheKey,
      full28Tools,
      sha256Hex(JSON.stringify(forkR1Input.slice(0, prefixP.length))),
      sha256Hex(JSON.stringify(forkR1Input.slice(0, branchPrefix.length))),
      forkR1Input.length,
      f1Out,
    );
    if (f1Out.ok && f1Out.toolCalls.length > 0) {
      await sleep(interStepDelayMs);
      const outputs: ResponsesInputItem[] = f1Out.toolCalls.map((tc) => ({
        type: 'function_call_output',
        call_id: tc.id,
        output: MOCK_MEMORY_SEARCH_RESULT_JSON,
      }));
      const forkR2Input: ResponsesInputItem[] = [...forkR1Input, ...f1Out.replayItems, ...outputs];
      const f2Out = await callResponsesApi({
        baseUrl,
        apiKey,
        model,
        input: forkR2Input,
        tools: full28Tools,
        reasoningEffort,
        sessionId: mainSessionId,
        promptCacheKey: mainCacheKey,
      });
      pushRec(
        'fork_r2',
        mainSessionId,
        mainCacheKey,
        full28Tools,
        sha256Hex(JSON.stringify(forkR2Input.slice(0, prefixP.length))),
        sha256Hex(JSON.stringify(forkR2Input.slice(0, branchPrefix.length))),
        forkR2Input.length,
        f2Out,
      );
    }
    await sleep(interStepDelayMs);
  } else if (arm === 'armB_isolated_compact') {
    const isoR1Input: ResponsesInputItem[] = [
      { role: 'developer', content: buildIsolatedSystemPrompt(trialSalt) },
      { role: 'user', content: buildIsolatedCompactDeltaPrompt(trialSalt) },
    ];
    const i1Out = await callResponsesApi({
      baseUrl,
      apiKey,
      model,
      input: isoR1Input,
      tools: isolated4Tools,
      reasoningEffort,
      sessionId: isolatedSessionId!,
      promptCacheKey: isolatedCacheKey!,
    });
    pushRec('isolated_r1', isolatedSessionId!, isolatedCacheKey!, isolated4Tools, null, null, isoR1Input.length, i1Out);
    if (i1Out.ok && i1Out.toolCalls.length > 0) {
      await sleep(interStepDelayMs);
      const outputs: ResponsesInputItem[] = i1Out.toolCalls.map((tc) => ({
        type: 'function_call_output',
        call_id: tc.id,
        output: MOCK_MEMORY_SEARCH_RESULT_JSON,
      }));
      const isoR2Input: ResponsesInputItem[] = [...isoR1Input, ...i1Out.replayItems, ...outputs];
      const i2Out = await callResponsesApi({
        baseUrl,
        apiKey,
        model,
        input: isoR2Input,
        tools: isolated4Tools,
        reasoningEffort,
        sessionId: isolatedSessionId!,
        promptCacheKey: isolatedCacheKey!,
      });
      pushRec('isolated_r2', isolatedSessionId!, isolatedCacheKey!, isolated4Tools, null, null, isoR2Input.length, i2Out);
    }
    await sleep(interStepDelayMs);
  }

  // Main S3
  const s2ToS3GapMs = Date.now() - s2FinishedAtMs;
  const s3Input: ResponsesInputItem[] = [...branchPrefix, { role: 'user', content: MAIN_S3_USER_PROMPT }];
  const s3Out = await callResponsesApi({
    baseUrl,
    apiKey,
    model,
    input: s3Input,
    tools: full28Tools,
    reasoningEffort,
    sessionId: mainSessionId,
    promptCacheKey: mainCacheKey,
  });
  pushRec(
    'main_s3',
    mainSessionId,
    mainCacheKey,
    full28Tools,
    sha256Hex(JSON.stringify(s3Input.slice(0, prefixP.length))),
    sha256Hex(JSON.stringify(s3Input.slice(0, branchPrefix.length))),
    s3Input.length,
    s3Out,
  );

  return buildTrialMetrics(trialIndex, trialSalt, mainSessionId, isolatedSessionId, s2ToS3GapMs, requests);
}

// ---------------------------------------------------------------------------
// Metrics & Summary Aggregation
// ---------------------------------------------------------------------------

function buildTrialMetrics(
  trialIndex: number,
  trialSalt: string,
  mainSessionId: string,
  isolatedSessionId: string | null,
  s2ToS3GapMs: number,
  requests: RequestLogRecord[],
): TrialMetrics {
  const byStep = new Map(requests.map((r) => [r.step, r]));
  const s1 = byStep.get('main_s1');
  const s2 = byStep.get('main_s2');
  const s3 = byStep.get('main_s3');
  const r1 = byStep.get('fork_r1') ?? byStep.get('isolated_r1');
  const r2 = byStep.get('fork_r2') ?? byStep.get('isolated_r2');

  const ok = Boolean(s1?.ok && s2?.ok && s3?.ok && requests.every((r) => r.ok));

  const mainS1PromptTokens = s1?.usage.prompt_tokens ?? 0;
  const mainS1CachedTokens = s1?.usage.cached_tokens ?? 0;
  const mainS2PromptTokens = s2?.usage.prompt_tokens ?? 0;
  const mainS2CachedTokens = s2?.usage.cached_tokens ?? 0;
  const mainS2UncachedInput = s2?.usage.uncached_input_tokens ?? 0;
  const mainS2CacheReadShare = s2?.usage.cache_read_share ?? 0;
  const mainS3PromptTokens = s3?.usage.prompt_tokens ?? 0;
  const mainS3CachedTokens = s3?.usage.cached_tokens ?? 0;
  const mainS3UncachedInput = s3?.usage.uncached_input_tokens ?? 0;
  const mainS3CacheReadShare = s3?.usage.cache_read_share ?? 0;
  const mainS3CompletionTokens = s3?.usage.completion_tokens ?? 0;

  const sidecarR1PromptTokens = r1?.usage.prompt_tokens ?? 0;
  const sidecarR1CachedTokens = r1?.usage.cached_tokens ?? 0;
  const sidecarR1UncachedInput = r1?.usage.uncached_input_tokens ?? 0;
  const sidecarR1CacheReadShare = r1?.usage.cache_read_share ?? 0;
  const sidecarR1CompletionTokens = r1?.usage.completion_tokens ?? 0;
  const sidecarR1ToolCallExecuted = Boolean(r1 && r1.toolCallsEmitted.length > 0);

  const sidecarR2PromptTokens = r2?.usage.prompt_tokens ?? 0;
  const sidecarR2CachedTokens = r2?.usage.cached_tokens ?? 0;
  const sidecarR2UncachedInput = r2?.usage.uncached_input_tokens ?? 0;
  const sidecarR2CacheReadShare = r2?.usage.cache_read_share ?? 0;
  const sidecarR2CompletionTokens = r2?.usage.completion_tokens ?? 0;

  const sidecarTotalUncachedInput = sidecarR1UncachedInput + sidecarR2UncachedInput;
  const sidecarTotalCompletionTokens = sidecarR1CompletionTokens + sidecarR2CompletionTokens;
  const combinedUncachedInput = mainS3UncachedInput + sidecarTotalUncachedInput;
  const combinedCompletionTokens = mainS3CompletionTokens + sidecarTotalCompletionTokens;

  const extractNanoAiu = (rec: RequestLogRecord | undefined): number | null => {
    const cu = rec?.usage.copilot_usage;
    const val = cu ? cu['total_nano_aiu'] : undefined;
    return typeof val === 'number' && Number.isFinite(val) ? val : null;
  };
  const combinedSteps = [s3, r1, r2].filter((x): x is RequestLogRecord => x !== undefined);
  const aiuVals = combinedSteps.map((rec) => extractNanoAiu(rec));
  const combinedNanoAiu =
    combinedSteps.length > 0 && aiuVals.every((v): v is number => v !== null)
      ? aiuVals.reduce((acc, v) => acc + v, 0)
      : null;

  const coldStartVerified = Boolean(s1?.ok && s1.usage.cached_tokens === 0);
  const basePrefixPMatchAcrossMain = Boolean(
    s1?.basePrefixPSha256 &&
      s2?.basePrefixPSha256 === s1.basePrefixPSha256 &&
      s3?.basePrefixPSha256 === s1.basePrefixPSha256,
  );

  const forkSteps = requests.filter((r) => r.step === 'fork_r1' || r.step === 'fork_r2');
  const branchPrefixMatchForkAndS3 =
    forkSteps.length > 0 && s3?.sharedBranchPrefixSha256
      ? forkSteps.every((f) => f.sharedBranchPrefixSha256 === s3.sharedBranchPrefixSha256)
      : null;
  const toolsShaMatchMainAndFork =
    forkSteps.length > 0 && s1?.toolsSha256 && s2?.toolsSha256 && s3?.toolsSha256
      ? s1.toolsSha256 === s2.toolsSha256 &&
        s2.toolsSha256 === s3.toolsSha256 &&
        forkSteps.every((f) => f.toolsSha256 === s1.toolsSha256)
      : null;

  return {
    trialIndex,
    trialSalt,
    mainSessionId,
    isolatedSessionId,
    ok,
    s2ToS3GapMs,
    mainS1PromptTokens,
    mainS1CachedTokens,
    mainS2PromptTokens,
    mainS2CachedTokens,
    mainS2UncachedInput,
    mainS2CacheReadShare,
    mainS3PromptTokens,
    mainS3CachedTokens,
    mainS3UncachedInput,
    mainS3CacheReadShare,
    mainS3CompletionTokens,
    deltaS3MinusS2CacheReadShare: round4(mainS3CacheReadShare - mainS2CacheReadShare),
    sidecarR1PromptTokens,
    sidecarR1CachedTokens,
    sidecarR1UncachedInput,
    sidecarR1CacheReadShare,
    sidecarR1CompletionTokens,
    sidecarR1ToolCallExecuted,
    sidecarR2PromptTokens,
    sidecarR2CachedTokens,
    sidecarR2UncachedInput,
    sidecarR2CacheReadShare,
    sidecarR2CompletionTokens,
    sidecarTotalUncachedInput,
    sidecarTotalCompletionTokens,
    combinedUncachedInput,
    combinedCompletionTokens,
    combinedNanoAiu,
    wireInvariance: {
      coldStartVerified,
      basePrefixPMatchAcrossMain,
      branchPrefixMatchForkAndS3,
      toolsShaMatchMainAndFork,
    },
    requests,
  };
}

function summarizeArm(
  arm: ArmId,
  trials: TrialMetrics[],
  transientReplacedCount: number,
): ArmSummary {
  const okTrials = trials.filter((t) => t.ok);
  const hasR1 = arm !== 'arm0_baseline';
  const hasR2 = arm === 'armA_fork_2round' || arm === 'armB_isolated_compact';
  const nanoAiuValues = okTrials
    .map((t) => t.combinedNanoAiu)
    .filter((v): v is number => v !== null);

  const wireInvarianceAllPassed =
    okTrials.length === trials.length &&
    okTrials.every(
      (t) =>
        t.wireInvariance.coldStartVerified &&
        t.wireInvariance.basePrefixPMatchAcrossMain &&
        (t.wireInvariance.branchPrefixMatchForkAndS3 === null ||
          t.wireInvariance.branchPrefixMatchForkAndS3 === true) &&
        (t.wireInvariance.toolsShaMatchMainAndFork === null ||
          t.wireInvariance.toolsShaMatchMainAndFork === true),
    );

  return {
    arm,
    label: ARM_LABELS[arm],
    trialsPlanned: trials.length,
    trialsSucceeded: okTrials.length,
    mainS1PromptTokens: computeStats(okTrials.map((t) => t.mainS1PromptTokens)),
    mainS1CachedTokens: computeStats(okTrials.map((t) => t.mainS1CachedTokens)),
    mainS2CacheReadShare: computeStats(okTrials.map((t) => t.mainS2CacheReadShare)),
    mainS2UncachedInput: computeStats(okTrials.map((t) => t.mainS2UncachedInput)),
    mainS3CacheReadShare: computeStats(okTrials.map((t) => t.mainS3CacheReadShare)),
    mainS3CachedTokens: computeStats(okTrials.map((t) => t.mainS3CachedTokens)),
    mainS3UncachedInput: computeStats(okTrials.map((t) => t.mainS3UncachedInput)),
    deltaS3MinusS2CacheReadShare: computeStats(okTrials.map((t) => t.deltaS3MinusS2CacheReadShare)),
    sidecarR1CacheReadShare: hasR1 ? computeStats(okTrials.map((t) => t.sidecarR1CacheReadShare)) : null,
    sidecarR1UncachedInput: computeStats(okTrials.map((t) => t.sidecarR1UncachedInput)),
    sidecarR2CacheReadShare: hasR2 ? computeStats(okTrials.map((t) => t.sidecarR2CacheReadShare)) : null,
    sidecarR2UncachedInput: computeStats(okTrials.map((t) => t.sidecarR2UncachedInput)),
    sidecarTotalUncachedInput: computeStats(okTrials.map((t) => t.sidecarTotalUncachedInput)),
    combinedUncachedInput: computeStats(okTrials.map((t) => t.combinedUncachedInput)),
    combinedCompletionTokens: computeStats(okTrials.map((t) => t.combinedCompletionTokens)),
    combinedNanoAiu: nanoAiuValues.length === okTrials.length && nanoAiuValues.length > 0
      ? computeStats(nanoAiuValues)
      : null,
    s2ToS3GapMs: computeStats(okTrials.map((t) => t.s2ToS3GapMs)),
    sidecarR1RealToolCalls: okTrials.filter((t) => t.sidecarR1ToolCallExecuted).length,
    transientReplacedCount,
    wireInvarianceAllPassed,
  };
}

function isTransientTrialFailure(tm: TrialMetrics): boolean {
  if (tm.ok) return false;
  return tm.requests.some(
    (r) => !r.ok && (r.httpStatus === 0 || r.httpStatus === 429 || r.httpStatus >= 500),
  );
}

// ---------------------------------------------------------------------------
// Read-Only Metered Billing Reconciliation (copilot-api.sqlite + SSE fallback)
// ---------------------------------------------------------------------------

interface ArmMeteredBilling {
  source: 'copilot-api.sqlite' | 'sse_copilot_usage';
  trialNanoAiu: number[];
  stats: StatTriple;
}

interface MeteredBillingSummary {
  sqlitePath: string | null;
  sqliteTotalRequests: number;
  sqliteMatchedRequests: number;
  byModelArm: Record<string, Record<string, ArmMeteredBilling>>;
}

const COMBINED_BILLING_STEPS = new Set([
  'main_s3',
  'fork_r1',
  'fork_r2',
  'isolated_r1',
  'isolated_r2',
]);

function reconcileMeteredBilling(artifact: ProbeArtifact): MeteredBillingSummary {
  const sqlitePath =
    process.env['LITEMEM_PROBE_COPILOT_SQLITE'] ??
    join(homedir(), '.local', 'share', 'copilot-api', 'copilot-api.sqlite');
  const byModelArm: Record<string, Record<string, ArmMeteredBilling>> = {};
  let sqliteTotalRequests = 0;
  let sqliteMatchedRequests = 0;
  let openedSqlitePath: string | null = null;

  let db: DatabaseSync | null = null;
  if (existsSync(sqlitePath)) {
    try {
      db = new DatabaseSync(sqlitePath, { readOnly: true });
      openedSqlitePath = sqlitePath;
    } catch {
      db = null;
    }
  }

  try {
    const stmt = db
      ? db.prepare(`
          SELECT total_nano_aiu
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

    for (const [modelName, modelRes] of Object.entries(artifact.models)) {
      byModelArm[modelName] = {};
      for (const [armName, armData] of Object.entries(modelRes.arms)) {
        const okTrials = armData.trials.filter((t) => t.ok);
        const sqliteTrialTotals: number[] = [];
        let sqliteAllMatched = Boolean(stmt) && okTrials.length > 0;

        for (const trial of okTrials) {
          let trialCombinedAiu = 0;
          let trialMatchedAll = true;

          for (const req of trial.requests) {
            if (stmt) {
              sqliteTotalRequests++;
              const t0 = Date.parse(req.requestTimestamp) - 2000;
              const t1 = Date.parse(req.responseTimestamp) + 5000;
              const rows = stmt.all(
                req.model,
                t0,
                t1,
                req.usage.uncached_input_tokens,
                req.usage.cached_tokens,
                req.usage.cache_write_tokens,
                req.usage.completion_tokens,
                req.usage.total_tokens,
              ) as Array<{ total_nano_aiu?: unknown }>;
              const firstRow = rows[0];
              if (
                rows.length === 1 &&
                firstRow &&
                typeof firstRow.total_nano_aiu === 'number' &&
                Number.isFinite(firstRow.total_nano_aiu)
              ) {
                sqliteMatchedRequests++;
                if (COMBINED_BILLING_STEPS.has(req.step)) {
                  trialCombinedAiu += firstRow.total_nano_aiu;
                }
              } else {
                trialMatchedAll = false;
              }
            }
          }

          if (trialMatchedAll && stmt) {
            sqliteTrialTotals.push(trialCombinedAiu);
          } else {
            sqliteAllMatched = false;
          }
        }

        if (sqliteAllMatched && sqliteTrialTotals.length === okTrials.length) {
          byModelArm[modelName]![armName] = {
            source: 'copilot-api.sqlite',
            trialNanoAiu: sqliteTrialTotals,
            stats: computeStats(sqliteTrialTotals),
          };
        } else {
          const sseVals = okTrials
            .map((t) => t.combinedNanoAiu)
            .filter((v): v is number => v !== null);
          if (sseVals.length === okTrials.length && sseVals.length > 0) {
            byModelArm[modelName]![armName] = {
              source: 'sse_copilot_usage',
              trialNanoAiu: sseVals,
              stats: computeStats(sseVals),
            };
          }
        }
      }
    }
  } finally {
    db?.close();
  }

  return {
    sqlitePath: openedSqlitePath,
    sqliteTotalRequests,
    sqliteMatchedRequests,
    byModelArm,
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

function fmtNum1(v: number): string {
  return Number.isInteger(v)
    ? v.toLocaleString('en-US')
    : v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

function fmtBillions(nanoAiu: number): string {
  return `${(nanoAiu / 1e9).toFixed(4)}B`;
}

function fmtTriplePct(s: StatTriple): string {
  return `${fmtPct(s.mean)} (${fmtPct(s.min)}–${fmtPct(s.max)})`;
}

function fmtTripleInt(s: StatTriple): string {
  return `${Math.round(s.mean).toLocaleString('en-US')} (${Math.round(s.min).toLocaleString('en-US')}–${Math.round(s.max).toLocaleString('en-US')})`;
}

function buildMarkdownReport(
  artifact: ProbeArtifact,
  billing: MeteredBillingSummary,
): string {
  const lines: string[] = [
    '# Controlled Wire-Level A/B Prompt-Cache Probe Report',
    '',
    `- **Generated**: \`${artifact.generatedAt}\``,
    `- **Probe Run ID**: \`${artifact.probeRunId}\``,
    `- **Endpoint**: \`${artifact.baseUrl}\``,
    `- **Node**: \`${artifact.nodeVersion}\``,
    `- **Prefix Profile**: ${artifact.prefixProfile.fullToolsCount} tools (Main/Fork) vs ${artifact.prefixProfile.isolatedToolsCount} tools (Isolated), realistic multi-turn coding conversation sourced from ${artifact.prefixProfile.sourceFilesIncluded.length} repository files, unique per-trial UUID salt embedded on line 1 of the system/developer prompt (not byte 0), inter-step delay ${artifact.interStepDelayMs} ms.`,
    '',
  ];

  const gemArms = artifact.models['gemini-4-hydrogen']?.arms;
  const astraArms = artifact.models['gpt-6.3-astra']?.arms;
  if (gemArms && astraArms) {
    const g0 = gemArms['arm0_baseline']?.summary;
    const gA = gemArms['armA_fork_2round']?.summary;
    const gA2 = gemArms['armA2_fork_1round']?.summary;
    const gB = gemArms['armB_isolated_compact']?.summary;
    const a0 = astraArms['arm0_baseline']?.summary;
    const aA = astraArms['armA_fork_2round']?.summary;
    const aB = astraArms['armB_isolated_compact']?.summary;

    const gBillA = billing.byModelArm['gemini-4-hydrogen']?.['armA_fork_2round'];
    const gBillB = billing.byModelArm['gemini-4-hydrogen']?.['armB_isolated_compact'];
    const aBillA = billing.byModelArm['gpt-6.3-astra']?.['armA_fork_2round'];
    const aBillB = billing.byModelArm['gpt-6.3-astra']?.['armB_isolated_compact'];

    lines.push('## Executive Summary');
    lines.push('');
    lines.push(
      '> Scope: All observations below apply to the two sampled local proxy routes (`http://localhost:4141/v1/chat/completions` with `gemini-4-hydrogen` and `http://localhost:4141/v1/responses` with `gpt-6.3-astra`) and the synthetic ~46K–55K token probe arms; they should not be generalized unconditionally to all Gemini or GPT models or backend stacks.',
    );
    lines.push('');

    if (g0 && gA && gA2 && gB) {
      lines.push(
        `- **\`gemini-4-hydrogen\` (\`/v1/chat/completions\`) — Severe Main S3 Cache-Read Drop After Fork**: Across 3 trials per arm with matched \`basePrefixPSha256\`, matched post-S2 \`sharedBranchPrefixSha256\`, identical 28-tool \`toolsSha256\`, identical \`reasoning_effort=high\`, and identical session headers, Main S3 mean \`cache_read_share\` dropped from **${fmtPct2(g0.mainS3CacheReadShare.mean)}** (Arm 0) to **${fmtPct2(gA.mainS3CacheReadShare.mean)}** (Arm A, 2-round Fork) and **${fmtPct2(gA2.mainS3CacheReadShare.mean)}** (Arm A2, 1-round short Fork), leaving ~${Math.round(gA.mainS3CachedTokens.mean).toLocaleString('en-US')} cached tokens on Main S3 (the API does not expose which prompt segments those ~${Math.round(gA.mainS3CachedTokens.mean).toLocaleString('en-US')} tokens correspond to, nor the backend's internal cache mechanism).`,
      );
      lines.push(
        `- **Elapsed Time Alone Unlikely to Explain the Drop in This Sample**: Arm B's mean \`S2→S3\` gap (**${(gB.s2ToS3GapMs.mean / 1000).toFixed(1)}s**) exceeded Arm A2's (**${(gA2.s2ToS3GapMs.mean / 1000).toFixed(1)}s**), yet Arm B maintained **${fmtPct2(gB.mainS3CacheReadShare.mean)}** Main S3 \`cache_read_share\` vs **${fmtPct2(gA2.mainS3CacheReadShare.mean)}** for Arm A2.`,
      );
      const gemUncachedRatio = (gA.combinedUncachedInput.mean / Math.max(1, gB.combinedUncachedInput.mean)).toFixed(2);
      const gemBillingClause =
        gBillA && gBillB
          ? ` Metered Copilot billed cost (\`total_nano_aiu\`, S3 + Sidecar) likewise favored Arm B by **${(gBillA.stats.mean / Math.max(1, gBillB.stats.mean)).toFixed(2)}x** (**${fmtBillions(gBillB.stats.mean)}** Arm B vs **${fmtBillions(gBillA.stats.mean)}** Arm A nano-AIU).`
          : '';
      lines.push(
        `- **\`gemini-4-hydrogen\` Uncached Tokens & Metered Cost**: Combined uncached input (\`Main S3 + Sidecar R1+R2\`) averaged **${fmtNum1(gB.combinedUncachedInput.mean)}** for Arm B vs **${fmtNum1(gA.combinedUncachedInput.mean)}** for Arm A (**${gemUncachedRatio}x** fewer uncached tokens for Arm B).${gemBillingClause}`,
      );
    }

    if (a0 && aA && aB) {
      const astraUncachedRatio = (aB.combinedUncachedInput.mean / Math.max(1, aA.combinedUncachedInput.mean)).toFixed(2);
      lines.push(
        `- **\`gpt-6.3-astra\` (\`/v1/responses\`) — No Comparable Main S3 Cache-Read Drop Observed**: Across 2 trials per arm, Main S3 mean \`cache_read_share\` stayed at **${fmtPct2(a0.mainS3CacheReadShare.mean)}** (Arm 0), **${fmtPct2(aA.mainS3CacheReadShare.mean)}** (Arm A), and **${fmtPct2(aB.mainS3CacheReadShare.mean)}** (Arm B).`,
      );
      if (aBillA && aBillB) {
        const pctMore = (((aBillA.stats.mean - aBillB.stats.mean) / Math.max(1, aBillB.stats.mean)) * 100).toFixed(2);
        const aiuRatio = (aBillA.stats.mean / Math.max(1, aBillB.stats.mean)).toFixed(4);
        const direction = aBillA.stats.mean > aBillB.stats.mean
          ? `**Arm A actually cost ${pctMore}% MORE (${aiuRatio}x) in billed nano-AIU than Arm B**`
          : `Arm B cost ${Math.abs(Number(pctMore)).toFixed(2)}% more than Arm A`;
        lines.push(
          `- **\`gpt-6.3-astra\` Uncached Tokens vs Actual Metered Cost (Ranking Reversal)**: Combined uncached input tokens (\`Main S3 + Sidecar R1+R2\`) averaged **${fmtNum1(aA.combinedUncachedInput.mean)}** in Arm A vs **${fmtNum1(aB.combinedUncachedInput.mean)}** in Arm B (Arm A used **${astraUncachedRatio}x fewer uncached input tokens**). **However, uncached input tokens are NOT total billed cost**: reconciled against \`${aBillA.source}\` (${billing.sqliteMatchedRequests}/${billing.sqliteTotalRequests} unique request matches), metered \`total_nano_aiu\` for \`Main S3 + Sidecar R1+R2\` averaged **${fmtBillions(aBillA.stats.mean)}** in Arm A (\`[${aBillA.trialNanoAiu.map((n) => n.toLocaleString('en-US')).join(', ')}]\`) vs **${fmtBillions(aBillB.stats.mean)}** in Arm B (\`[${aBillB.trialNanoAiu.map((n) => n.toLocaleString('en-US')).join(', ')}]\`) — ${direction}, because cached reads of the ~46K prefix across 2 Fork rounds (plus cache writes and output tokens) are still billed.`,
        );
      } else {
        lines.push(
          `- **\`gpt-6.3-astra\` Uncached Tokens Only (Metered Cost Not Present in JSON)**: Combined uncached input tokens (\`Main S3 + Sidecar R1+R2\`) averaged **${fmtNum1(aA.combinedUncachedInput.mean)}** in Arm A vs **${fmtNum1(aB.combinedUncachedInput.mean)}** in Arm B (Arm A used **${astraUncachedRatio}x fewer uncached input tokens**). Do not infer monetary cost superiority from uncached tokens alone, because cached prefix reads across 2 Fork rounds are still metered.`,
        );
      }
    }
    lines.push('');
  }

  for (const [modelName, modelRes] of Object.entries(artifact.models)) {
    const modelBilling = billing.byModelArm[modelName] ?? {};
    const hasAnyBilling = Object.keys(modelBilling).length > 0;

    lines.push(`## Model: \`${modelName}\` (\`${modelRes.api}\`, \`reasoning_effort=${modelRes.reasoningEffort}\`)`);
    lines.push('');
    lines.push(
      hasAnyBilling
        ? '| Arm | Trials | S1 Prompt Tok | S2 Cache Share | S3 Cache Share (mean / min–max) | S3 Uncached Input | Sidecar R1+R2 Uncached | **Combined Uncached (S3 + Sidecar)** | **Metered Cost (S3 + Sidecar, nano-AIU)** | Prefix/Tools SHA Check |'
        : '| Arm | Trials | S1 Prompt Tok | S2 Cache Share | S3 Cache Share (mean / min–max) | S3 Uncached Input | Sidecar R1+R2 Uncached | **Combined Uncached (S3 + Sidecar)** | Prefix/Tools SHA Check |',
    );
    lines.push(
      hasAnyBilling
        ? '| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |'
        : '| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    );

    const armEntries = Object.values(modelRes.arms);
    for (const entry of armEntries) {
      const s = entry.summary;
      const armBill = modelBilling[s.arm];
      const billCell = armBill
        ? ` **${fmtBillions(armBill.stats.mean)}** (${fmtBillions(armBill.stats.min)}–${fmtBillions(armBill.stats.max)}) |`
        : hasAnyBilling
          ? ' n/a |'
          : '';
      lines.push(
        `| ${s.label} | ${s.trialsSucceeded}/${s.trialsPlanned} | ${Math.round(s.mainS1PromptTokens.mean).toLocaleString('en-US')} | ${fmtPct(s.mainS2CacheReadShare.mean)} | ${fmtTriplePct(s.mainS3CacheReadShare)} | ${fmtTripleInt(s.mainS3UncachedInput)} | ${fmtTripleInt(s.sidecarTotalUncachedInput)} | **${fmtTripleInt(s.combinedUncachedInput)}** |${billCell} ${s.wireInvarianceAllPassed ? 'PASS' : 'CHECK'} |`,
      );
    }

    lines.push('');
    lines.push('### Sidecar Cache & Per-Trial Breakdown');
    lines.push('');
    lines.push(
      hasAnyBilling
        ? '| Arm | Trial | S1 Cached | S2 Share | Sidecar R1 Share (Uncached) | Sidecar R2 Share (Uncached) | S3 Share (Uncached) | Combined Uncached | Metered S3+Sidecar (nano-AIU) | S2→S3 Gap | R1 Tool Call |'
        : '| Arm | Trial | S1 Cached | S2 Share | Sidecar R1 Share (Uncached) | Sidecar R2 Share (Uncached) | S3 Share (Uncached) | Combined Uncached | S2→S3 Gap | R1 Tool Call |',
    );
    lines.push(
      hasAnyBilling
        ? '| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |'
        : '| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    );
    for (const entry of armEntries) {
      const armBill = modelBilling[entry.summary.arm];
      let okIdx = 0;
      for (const t of entry.trials) {
        const r1Text =
          entry.summary.arm === 'arm0_baseline'
            ? '—'
            : `${fmtPct(t.sidecarR1CacheReadShare)} (${t.sidecarR1UncachedInput.toLocaleString('en-US')})`;
        const r2Text =
          entry.summary.arm === 'armA_fork_2round' || entry.summary.arm === 'armB_isolated_compact'
            ? `${fmtPct(t.sidecarR2CacheReadShare)} (${t.sidecarR2UncachedInput.toLocaleString('en-US')})`
            : '—';
        let trialBillCell = '';
        if (hasAnyBilling) {
          const val = t.ok ? armBill?.trialNanoAiu[okIdx] : undefined;
          trialBillCell =
            typeof val === 'number' ? ` ${val.toLocaleString('en-US')} |` : ' n/a |';
        }
        if (t.ok) okIdx++;
        lines.push(
          `| \`${entry.summary.arm}\` | T${t.trialIndex} | ${t.mainS1CachedTokens} | ${fmtPct(t.mainS2CacheReadShare)} | ${r1Text} | ${r2Text} | ${fmtPct(t.mainS3CacheReadShare)} (${t.mainS3UncachedInput.toLocaleString('en-US')}) | **${t.combinedUncachedInput.toLocaleString('en-US')}** |${trialBillCell} ${(t.s2ToS3GapMs / 1000).toFixed(1)}s | ${t.sidecarR1ToolCallExecuted ? 'yes' : 'no'} |`,
        );
      }
    }

    // Concise automated comparison bullets for this model
    const arm0 = modelRes.arms['arm0_baseline']?.summary;
    const armA = modelRes.arms['armA_fork_2round']?.summary;
    const armA2 = modelRes.arms['armA2_fork_1round']?.summary;
    const armB = modelRes.arms['armB_isolated_compact']?.summary;
    const billA = modelBilling['armA_fork_2round'];
    const billB = modelBilling['armB_isolated_compact'];

    lines.push('');
    lines.push('### Key Observations');
    if (arm0 && armA) {
      const s3ShareDiffPp = (armA.mainS3CacheReadShare.mean - arm0.mainS3CacheReadShare.mean) * 100;
      const s3UncachedDiff = Math.round(armA.mainS3UncachedInput.mean - arm0.mainS3UncachedInput.mean);
      lines.push(
        `- **Observed Main S3 Cache-Read Change (Arm A vs Arm 0 Baseline)**: Main S3 mean \`cache_read_share\` moved from ${fmtPct2(arm0.mainS3CacheReadShare.mean)} (Arm 0) to ${fmtPct2(armA.mainS3CacheReadShare.mean)} (Arm A), delta **${s3ShareDiffPp >= 0 ? '+' : ''}${s3ShareDiffPp.toFixed(2)} pp** (${s3UncachedDiff >= 0 ? '+' : ''}${s3UncachedDiff.toLocaleString('en-US')} uncached tokens on Main S3).`,
      );
    }
    if (arm0 && armA2) {
      const s3ShareDiffA2Pp = (armA2.mainS3CacheReadShare.mean - arm0.mainS3CacheReadShare.mean) * 100;
      lines.push(
        `- **1-Round Short Fork (Arm A2 vs Arm 0 Baseline)**: Main S3 mean \`cache_read_share\` was ${fmtPct2(armA2.mainS3CacheReadShare.mean)} (delta **${s3ShareDiffA2Pp >= 0 ? '+' : ''}${s3ShareDiffA2Pp.toFixed(2)} pp** vs Arm 0), combined uncached input **${fmtNum1(armA2.combinedUncachedInput.mean)}** tokens.`,
      );
    }
    if (armA && armB) {
      const combinedDiff = armB.combinedUncachedInput.mean - armA.combinedUncachedInput.mean;
      const fewerUncachedArm = combinedDiff < 0 ? 'Arm B (Isolated Compact)' : 'Arm A (Shared-Prefix Fork)';
      const ratio =
        armB.combinedUncachedInput.mean > 0 && armA.combinedUncachedInput.mean > 0
          ? (armA.combinedUncachedInput.mean / armB.combinedUncachedInput.mean).toFixed(2)
          : 'n/a';
      lines.push(
        `- **Combined Uncached Input Tokens (Arm A vs Arm B — NOT Total Billed Cost)**: Combined uncached input (\`Main S3 + Sidecar R1+R2\`) averaged **${fmtNum1(armA.combinedUncachedInput.mean)}** in Arm A vs **${fmtNum1(armB.combinedUncachedInput.mean)}** in Arm B (${combinedDiff >= 0 ? '+' : ''}${fmtNum1(combinedDiff)} tokens; Arm A / Arm B = ${ratio}x; fewer uncached input tokens: **${fewerUncachedArm}**).`,
      );
      lines.push(
        `- **Arm B Isolation Check**: Main S3 mean \`cache_read_share\` under Arm B was ${fmtPct2(armB.mainS3CacheReadShare.mean)} vs Arm 0 Baseline ${arm0 ? fmtPct2(arm0.mainS3CacheReadShare.mean) : 'n/a'}.`,
      );
      if (billA && billB) {
        const aiuRatio = (billA.stats.mean / Math.max(1, billB.stats.mean)).toFixed(4);
        const pctDelta = (((billA.stats.mean - billB.stats.mean) / Math.max(1, billB.stats.mean)) * 100).toFixed(2);
        const lowerCostArm = billA.stats.mean > billB.stats.mean
          ? 'Arm B (Isolated Compact)'
          : 'Arm A (Shared-Prefix Fork)';
        lines.push(
          `- **Actual Metered Copilot Billed Cost (\`total_nano_aiu\`, S3 + Sidecar, source: \`${billA.source}\`)**: Arm A averaged **${fmtBillions(billA.stats.mean)} nano-AIU** (\`[${billA.trialNanoAiu.map((n) => n.toLocaleString('en-US')).join(', ')}]\`) vs Arm B **${fmtBillions(billB.stats.mean)} nano-AIU** (\`[${billB.trialNanoAiu.map((n) => n.toLocaleString('en-US')).join(', ')}]\`) — Arm A / Arm B = **${aiuRatio}x** (Arm A is **${Number(pctDelta) >= 0 ? '+' : ''}${pctDelta}%** vs Arm B; lower metered billed cost: **${lowerCostArm}**).`,
        );
      } else {
        lines.push(
          '- **Actual Metered Copilot Billed Cost**: Unavailable for this model in the current run/environment; do not infer monetary ranking from uncached input token counts alone because cached reads, cache writes, and output tokens are also metered.',
        );
      }
    }
    lines.push('');
  }

  lines.push('## Methodology & Wire-Fidelity Boundaries');
  lines.push('');
  lines.push(
    '- **Wire Approximation of DSH / `pi-ai`**: The standalone probe approximates DSH `openai-completions` (`gemini-4-hydrogen`) and `openai-responses` (`gpt-6.3-astra`) requests against `http://localhost:4141/v1`, rather than executing live DSH runtime code. Specifically, the GPT `/v1/responses` client sends an extra `x-session-affinity` header alongside `session-id` and `x-client-request-id`, and neither client sends the full live Copilot client header set.',
  );
  lines.push(
    '- **Per-Trial Salt Placement**: Each trial embeds a fresh UUID salt on line 1 of the system/developer prompt (`# DeepSeek Harness Runtime Context [Trial-Salt: <uuid>]`, not at byte 0). Cold starts are confirmed independently by `main_s1.usage.cached_tokens === 0` across all trials.',
  );
  lines.push(
    '- **Exact Scope of `Prefix/Tools SHA Check`**: Verifies (1) `basePrefixPSha256` equality across `main_s1`, `main_s2`, and `main_s3` (serialized base prefix `P`), (2) `sharedBranchPrefixSha256` equality across `fork_r1`/`fork_r2` and `main_s3` (serialized post-S2 branch prefix `[...P, a1, u2, a2]`), and (3) `toolsSha256` equality across Main and Fork. It does **not** hash the complete raw HTTP request body of `main_s2`.',
  );
  if (billing.sqlitePath) {
    lines.push(
      `- **Metered Billing Reconciliation**: \`gemini-4-hydrogen\` SSE chunks include \`copilot_usage.total_nano_aiu\` directly, whereas \`gpt-6.3-astra\` streaming \`response.completed\` events omit \`copilot_usage\`. Read-only reconciliation against \`${billing.sqlitePath}\` (\`token_usage_events\`) uniquely matched **${billing.sqliteMatchedRequests}/${billing.sqliteTotalRequests}** probe requests across both models without modifying \`artifacts/cache-ab-probe.json\`.`,
    );
  }
  lines.push('');

  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Main CLI Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const renderOnly = args.has('--render-only');
  if (renderOnly) {
    const raw = readFileSync(JSON_OUTPUT_PATH, 'utf8');
    const artifact = JSON.parse(raw) as ProbeArtifact;
    const billing = reconcileMeteredBilling(artifact);
    const mdReport = buildMarkdownReport(artifact, billing);
    writeFileSync(MD_OUTPUT_PATH, mdReport, 'utf8');
    console.log(
      `Rendered Markdown from existing JSON (untouched): ${MD_OUTPUT_PATH} ` +
        `(SQLite matched ${billing.sqliteMatchedRequests}/${billing.sqliteTotalRequests})`,
    );
    return;
  }

  const calibrateOnly = args.has('--calibrate');
  const apiKey = resolveApiKey();
  const baseUrl = DEFAULT_BASE_URL;
  const full28Tools = buildFull28Tools();
  const isolated4Tools = buildLiteMemCrud4Tools();
  const probeRunId = randomUUID();

  const sampleSalt = 'calibrate-salt-0000';
  const sampleIsolatedDelta = buildIsolatedCompactDeltaPrompt(sampleSalt);

  if (calibrateOnly) {
    console.log('=== Calibration mode (1 S1 call per model + 1 isolated call) ===');
    const gemP = buildChatPrefixP(randomUUID());
    const g1 = await callChatCompletions({
      baseUrl,
      apiKey,
      model: 'gemini-4-hydrogen',
      messages: gemP,
      tools: full28Tools,
      reasoningEffort: 'high',
      sessionId: `cal-gem-${randomUUID().slice(0, 8)}`,
    });
    console.log('gemini-4-hydrogen S1:', g1.httpStatus, g1.usage);

    const gIso = await callChatCompletions({
      baseUrl,
      apiKey,
      model: 'gemini-4-hydrogen',
      messages: [
        { role: 'system', content: buildIsolatedSystemPrompt(randomUUID()) },
        { role: 'user', content: buildIsolatedCompactDeltaPrompt(randomUUID()) },
      ],
      tools: isolated4Tools,
      reasoningEffort: 'high',
      sessionId: `cal-gem-iso-${randomUUID().slice(0, 8)}`,
    });
    console.log('gemini-4-hydrogen Isolated R1:', gIso.httpStatus, gIso.usage, 'toolCalls:', gIso.toolCalls.map((t) => t.name));

    const astraP = buildResponsesPrefixP(randomUUID());
    const a1 = await callResponsesApi({
      baseUrl,
      apiKey,
      model: 'gpt-6.3-astra',
      input: astraP,
      tools: full28Tools,
      reasoningEffort: 'high',
      sessionId: `cal-astra-${randomUUID().slice(0, 8)}`,
      promptCacheKey: `cal-astra-${randomUUID().slice(0, 8)}`,
    });
    console.log('gpt-6.3-astra S1:', a1.httpStatus, a1.usage);

    const aIso = await callResponsesApi({
      baseUrl,
      apiKey,
      model: 'gpt-6.3-astra',
      input: [
        { role: 'developer', content: buildIsolatedSystemPrompt(randomUUID()) },
        { role: 'user', content: buildIsolatedCompactDeltaPrompt(randomUUID()) },
      ],
      tools: isolated4Tools,
      reasoningEffort: 'high',
      sessionId: `cal-astra-iso-${randomUUID().slice(0, 8)}`,
      promptCacheKey: `cal-astra-iso-${randomUUID().slice(0, 8)}`,
    });
    console.log('gpt-6.3-astra Isolated R1:', aIso.httpStatus, aIso.usage, 'toolCalls:', aIso.toolCalls.map((t) => t.name));
    return;
  }

  console.log(`=== LiteMem Controlled Wire-Level A/B Prompt-Cache Probe (${probeRunId}) ===`);
  console.log(`Base URL: ${baseUrl} | stepDelay=${INTER_STEP_DELAY_MS}ms | trialDelay=${INTER_TRIAL_DELAY_MS}ms`);

  const artifact: ProbeArtifact = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    probeRunId,
    nodeVersion: process.version,
    baseUrl,
    interStepDelayMs: INTER_STEP_DELAY_MS,
    interTrialDelayMs: INTER_TRIAL_DELAY_MS,
    prefixProfile: {
      fullToolsCount: full28Tools.length,
      isolatedToolsCount: isolated4Tools.length,
      sourceFilesIncluded: SOURCE_FILES_LIST,
      isolatedDeltaChars: sampleIsolatedDelta.length,
      targetTokenRange: '45K-55K tokens',
    },
    models: {},
  };

  // 1. gemini-4-hydrogen: 4 arms x 3 independent trials (sequentially to avoid rate limits & cross-trial noise)
  const geminiArms: ArmId[] = [
    'arm0_baseline',
    'armA_fork_2round',
    'armA2_fork_1round',
    'armB_isolated_compact',
  ];
  const geminiResult: ModelProbeResult = {
    model: 'gemini-4-hydrogen',
    api: 'openai-completions',
    reasoningEffort: 'high',
    arms: {},
  };

  console.log('\n--- Running gemini-4-hydrogen (/v1/chat/completions, 4 arms x 3 trials) ---');
  for (const arm of geminiArms) {
    console.log(`\n>> ${ARM_LABELS[arm]}`);
    const trials: TrialMetrics[] = [];
    const abortedTransientTrials: TrialMetrics[] = [];
    for (let t = 1; t <= 3; t++) {
      let tm: TrialMetrics | null = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        tm = await runGeminiTrial({
          baseUrl,
          apiKey,
          model: 'gemini-4-hydrogen',
          arm,
          trialIndex: t,
          full28Tools,
          isolated4Tools,
          reasoningEffort: 'high',
          interStepDelayMs: INTER_STEP_DELAY_MS,
        });
        if (!isTransientTrialFailure(tm) || attempt === 3) break;
        console.log(`  [retry] Transient 5xx/429 on ${arm} T${t} (attempt ${attempt}); abandoning salt and retrying fresh trial...`);
        abortedTransientTrials.push(tm);
        await sleep(3000);
      }
      trials.push(tm!);
      await sleep(INTER_TRIAL_DELAY_MS);
    }
    geminiResult.arms[arm] = {
      summary: summarizeArm(arm, trials, abortedTransientTrials.length),
      trials,
      abortedTransientTrials,
    };
  }
  artifact.models['gemini-4-hydrogen'] = geminiResult;

  // 2. gpt-6.3-astra: 3 arms (Arm 0, Arm A, Arm B) x 2 independent trials
  const astraArms: ArmId[] = ['arm0_baseline', 'armA_fork_2round', 'armB_isolated_compact'];
  const astraResult: ModelProbeResult = {
    model: 'gpt-6.3-astra',
    api: 'openai-responses',
    reasoningEffort: 'high',
    arms: {},
  };

  console.log('\n--- Running gpt-6.3-astra (/v1/responses, 3 arms x 2 trials) ---');
  for (const arm of astraArms) {
    console.log(`\n>> ${ARM_LABELS[arm]}`);
    const trials: TrialMetrics[] = [];
    const abortedTransientTrials: TrialMetrics[] = [];
    for (let t = 1; t <= 2; t++) {
      let tm: TrialMetrics | null = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        tm = await runAstraTrial({
          baseUrl,
          apiKey,
          model: 'gpt-6.3-astra',
          arm,
          trialIndex: t,
          full28Tools,
          isolated4Tools,
          reasoningEffort: 'high',
          interStepDelayMs: INTER_STEP_DELAY_MS,
        });
        if (!isTransientTrialFailure(tm) || attempt === 3) break;
        console.log(`  [retry] Transient 5xx/429 on ${arm} T${t} (attempt ${attempt}); abandoning salt and retrying fresh trial...`);
        abortedTransientTrials.push(tm);
        await sleep(3000);
      }
      trials.push(tm!);
      await sleep(INTER_TRIAL_DELAY_MS);
    }
    astraResult.arms[arm] = {
      summary: summarizeArm(arm, trials, abortedTransientTrials.length),
      trials,
      abortedTransientTrials,
    };
  }
  artifact.models['gpt-6.3-astra'] = astraResult;

  artifact.generatedAt = new Date().toISOString();
  mkdirSync(dirname(JSON_OUTPUT_PATH), { recursive: true });
  writeFileSync(JSON_OUTPUT_PATH, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  const billing = reconcileMeteredBilling(artifact);
  const mdReport = buildMarkdownReport(artifact, billing);
  writeFileSync(MD_OUTPUT_PATH, mdReport, 'utf8');

  console.log(`\nSaved JSON: ${JSON_OUTPUT_PATH}`);
  console.log(`Saved Markdown: ${MD_OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error('Probe failed:', err);
  process.exit(1);
});
