#!/usr/bin/env node
/**
 * Step 0: Read-only KV-Cache Fork Probe for LiteMem DSH Adapter.
 *
 * Verifies real prompt-cache (`cacheRead` / `cached_tokens`) behavior on local DSH
 * primary model routes (`http://localhost:4141/v1`, backed by GitHub Copilot CAPI):
 *   - `gemini-4-neon` via `/v1/chat/completions` (matching dsh-copilot-live / openai-completions)
 *   - `gpt-6.3-astra` via `/v1/responses` (matching dsh-copilot-live / openai-responses)
 *
 * Tests:
 *   1. Cold start prime (`effort=high`, full unified tools[])
 *   2. Main turn 2 warm baseline (`effort=high`, full unified tools[])
 *   3. Fork Watcher with identical `model + systemPrompt + tools[] + sessionId/prompt_cache_key + effort=high`
 *   4. Fork Watcher with `reasoning_effort` lowered `high -> low` (two consecutive probes to rule out replica jitter)
 *   5. Main continuation back at `effort=high` (verifying whether a `low` fork pollutes/evicts the `high` cache)
 *   6. Control: mutating `tools[]` (removing the 3 memory write tools) at `effort=high`
 *   7. Control: changing `sessionId` / `prompt_cache_key` at `effort=high`
 *
 * Strictly read-only: never modifies ~/.dsh/profiles/web/ or any running DSH process,
 * and never writes credentials to stdout or artifact files.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

interface NormalizedUsage {
  inputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  raw: Record<string, unknown> | null;
}

interface ProbeStepRecord {
  step: string;
  description: string;
  model: string;
  api: 'openai-completions' | 'openai-responses';
  endpoint: string;
  reasoningEffort: string;
  toolsCount: number;
  toolsDigest: string;
  sessionId: string;
  promptCacheKey: string | null;
  prefixMessageCount: number;
  httpStatus: number;
  ok: boolean;
  latencyMs: number;
  ttftMs: number | null;
  usage: NormalizedUsage;
  cacheHitRateOfInput: number;
  cacheHitRateOfWarmBaseline: number | null;
  replayMetadataSummary: Record<string, unknown>;
  responsePreview: string;
  error?: string;
}

interface ModelConclusion {
  model: string;
  api: 'openai-completions' | 'openai-responses';
  coldStartVerified: boolean;
  mainTurn2HitRate: number;
  forkSameEffortHitRate: number;
  forkSameEffortRepeatHitRate: number;
  forkLowEffortFirstHitRate: number;
  forkLowEffortRepeatHitRate: number;
  mainAfterLowForkHitRate: number;
  mutatedToolsControlHitRate: number;
  differentCacheKeyControlHitRate: number;
  forkPreservesKvCacheAtSameEffort: boolean;
  loweringEffortToLowBreaksCache: 'yes' | 'no' | 'inconclusive';
  lowForkPollutesMainHighCache: 'yes' | 'no' | 'inconclusive';
  mutatingToolsBreaksCache: 'yes' | 'no' | 'inconclusive';
  recommendedForkReasoningPolicy: 'inherit_main_effort' | 'low_effort_safe';
  rationale: string;
}

interface ProbeArtifact {
  schemaVersion: 1;
  timestamp: string;
  nodeVersion: string;
  baseUrl: string;
  probeRunId: string;
  interStepDelayMs: number;
  sharedPrefixSummary: {
    systemPromptChars: number;
    unifiedToolsCount: number;
    mutatedToolsCount: number;
    unifiedToolsJsonChars: number;
    userTurn1Chars: number;
    userTurn2Chars: number;
  };
  resultsByModel: Record<string, {
    api: 'openai-completions' | 'openai-responses';
    mainEffort: string;
    forkLowEffort: string;
    primarySessionId: string;
    alternateSessionId: string;
    steps: ProbeStepRecord[];
    conclusion: ModelConclusion;
  }>;
  adapterRecommendationsForT4: {
    unifiedFiveToolsRequired: boolean;
    preserveSystemPromptAndToolsByteIdentical: boolean;
    preserveSessionIdAndPromptCacheKey: boolean;
    preserveReplaySignatures: string[];
    reasoningEffortPolicyByModel: Record<string, {
      policy: 'inherit_main_effort' | 'low_effort_safe';
      evidence: string;
    }>;
    defaultGlobalReasoningPolicy: 'inherit_main_effort' | 'low_effort_safe';
  };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const DEFAULT_OUTPUT_PATH = join(REPO_ROOT, 'artifacts', 'kv-cache-probe.json');
const DEFAULT_BASE_URL = process.env['LITEMEM_PROBE_BASE_URL'] ?? 'http://localhost:4141/v1';
const INTER_STEP_DELAY_MS = Number(process.env['LITEMEM_PROBE_DELAY_MS'] ?? '1500');

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function sha256Short(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function roundRate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 10000) / 10000;
}

function resolveApiKey(): string {
  const envKey = process.env['LITEMEM_PROBE_API_KEY'] ?? process.env['OPENAI_API_KEY'];
  if (envKey && envKey.trim().length > 0) {
    return envKey.trim();
  }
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
    // Fall through to explicit error below.
  }
  throw new Error(
    'No API key found for localhost:4141. Set LITEMEM_PROBE_API_KEY or configure ~/.local/share/copilot-api/config.json.',
  );
}

function buildUnifiedTools(): CanonicalTool[] {
  return [
    // Representative host DSH development tools
    {
      name: 'read_file',
      description: 'Read a UTF-8 text file from the local workspace with optional inclusive line range.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute file path to read.' },
          start_line: { type: 'integer', description: '1-based start line (inclusive).' },
          end_line: { type: 'integer', description: '1-based end line (inclusive).' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    {
      name: 'edit_file',
      description: 'Apply one or more exact search-and-replace edits to an existing workspace file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute file path to modify.' },
          target: { type: 'string', description: 'Exact existing text to replace.' },
          replacement: { type: 'string', description: 'Exact replacement text.' },
        },
        required: ['path', 'target', 'replacement'],
        additionalProperties: false,
      },
    },
    {
      name: 'write_file',
      description: 'Create or overwrite a text file in the workspace, creating missing parent directories.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute file path to write.' },
          content: { type: 'string', description: 'Complete file contents.' },
          overwrite: { type: 'boolean', description: 'Whether to overwrite an existing file.' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
    {
      name: 'run_command',
      description: 'Execute a bash command inside the workspace with a bounded wait timeout.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command string to execute.' },
          cwd: { type: 'string', description: 'Optional working directory.' },
          timeout_ms: { type: 'integer', description: 'Timeout in milliseconds.' },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
    {
      name: 'grep_search',
      description: 'Search files in the workspace using a regular expression pattern.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regex pattern to search for.' },
          path: { type: 'string', description: 'Directory or file path to search.' },
          glob: { type: 'string', description: 'Optional filename glob filter.' },
        },
        required: ['pattern', 'path'],
        additionalProperties: false,
      },
    },
    {
      name: 'list_dir',
      description: 'List entries in a directory with file sizes and types.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute directory path.' },
          recursive: { type: 'boolean', description: 'Whether to recurse into subdirectories.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    // Unified 5 LiteMem tools per DESIGN.md §4.1 (registered identically on Main & all Forks)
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
            description: 'Optional batch of search queries merged by RRF.',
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
          include_other_scopes: { type: 'boolean', description: 'Whether to include non-matching repo scopes.' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'trigger_memory_update',
      description: 'Ask the background Fork Write Extractor to persist or update durable memories from the current session.',
      parameters: {
        type: 'object',
        properties: {
          note: { type: 'string', description: 'Optional hint describing what preference, fact, or lesson to store.' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'memory_create',
      description: 'Create a new active memory item in LiteMem with automatic content_hash deduplication and near-duplicate Conflict Guard.',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['preference', 'experience', 'fact'] },
          scope: { type: 'string', description: 'global or repo:<canonical>.' },
          title: { type: 'string', description: 'Concise one-line memory title.' },
          applies_when: { type: 'string', description: 'Condition under which this memory applies.' },
          content: { type: 'string', description: 'Self-contained compact body (50-400 chars recommended).' },
          keywords: { type: 'string', description: 'Key entities, identifiers, and aliases.' },
          origin: { type: 'string', enum: ['user', 'agent'] },
          pinned: { type: 'boolean' },
          force: { type: 'boolean', description: 'Bypass near-duplicate Conflict Guard when creating a distinct item.' },
        },
        required: ['kind', 'scope', 'title', 'content'],
        additionalProperties: false,
      },
    },
    {
      name: 'memory_update',
      description: 'Update an existing active memory in place and optionally supersede duplicate IDs in one SQLite transaction.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Target memory ID to update.' },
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
            description: 'Optional duplicate memory IDs to atomically mark superseded.',
          },
          reason: { type: 'string', description: 'Revision note recorded in memory_revisions.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
    {
      name: 'memory_delete',
      description: 'Soft-delete an obsolete or incorrect memory and immediately remove it from FTS5 and vector indexes.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Memory ID to soft-delete.' },
          reason: { type: 'string', description: 'Reason for deletion recorded in memory_revisions.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
  ];
}

function buildMutatedTools(unifiedTools: CanonicalTool[]): CanonicalTool[] {
  const drop = new Set(['memory_create', 'memory_update', 'memory_delete']);
  return unifiedTools.filter((t) => !drop.has(t.name));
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

/**
 * Generates a rich, varied, ~5,000-token realistic DSH system prompt + LiteMem bootstrap context
 * seeded with a unique per-run nonce so Turn 1 is guaranteed to start cold (cached_tokens == 0)
 * while exceeding both OpenAI (1024-token) and Gemini (4096-token) implicit prompt cache minimums.
 */
function buildRealisticSystemPrompt(probeRunId: string): string {
  const sections: string[] = [
    `# DeepSeek Harness Runtime Context (Probe Run ${probeRunId})`,
    `You are an autonomous software engineering assistant running inside DeepSeek Harness (DSH).`,
    `Follow strict engineering discipline: keep changes minimal, verify with automated tests, never modify live user profiles outside the assigned repository, and keep answers concise when asked for brief structured replies.`,
    '',
    '## Workspace Architectural Reference: LiteMem Local-First Memory Service',
    'LiteMem is a standalone local-first personal memory daemon targeting Node.js 26+ native TypeScript (`erasableSyntaxOnly`, zero build step, zero production dependencies).',
    'Storage uses a single SQLite file via `node:sqlite` (`DatabaseSync`) with WAL journaling (`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA user_version = 1;`).',
    '',
    '### Schema Contracts',
    '1. `memories`: Primary source of truth storing `id`, `kind` (`preference` | `experience` | `fact`), `scope` (`global` | `repo:<canonical>`), `title`, `applies_when`, `content`, `keywords`, `origin` (`user` | `agent`), `pinned`, `status` (`active` | `superseded` | `deleted`), `superseded_by`, `content_hash`, `source_session`, `created_at`, `updated_at`, `last_confirmed_at`.',
    '2. `memories_fts`: FTS5 virtual table indexing ONLY `active` rows with `unicode61 remove_diacritics 2` and BM25 column weights `(0, 0, 0, 3.0, 2.5, 1.0)` over `title_tokens`, `keyword_tokens`, `body_tokens`. Application-layer `tokenizeForFts(text)` keeps raw identifiers intact, splits `camelCase`/`snake_case`/`kebab-case`, and emits contiguous CJK bigrams.',
    '3. `memory_embeddings`: 1:1 active vector table storing L2-normalized `Float32Array` blobs (`model`, `dim`, `vector`, `content_hash`, `updated_at`). Startup eagerly loads all active vectors into an in-process typed-array index enabling exact dot-product similarity scans in under 2 ms.',
    '4. `memory_revisions`: Append-only safety net storing JSON snapshots before `create`, `update`, `supersede`, and `delete` operations so mistakes can be audited or rolled back via CLI.',
    '',
    '### Hybrid Retrieval & Conflict Guard Specifications',
    'Hybrid search merges FTS5 BM25 Top-30 with exact cosine Top-30 via Reciprocal Rank Fusion (`score = sum(1 / (60 + rank))`). Active repository scope entries receive a `1.1x` multiplier. When the upstream `/v1/embeddings` endpoint is unreachable or unconfigured, retrieval degrades transparently to `bm25_only` mode without failing the request.',
    'Writes execute through an in-process single-writer serialized queue. `memory_create` first checks exact `content_hash` idempotency against active rows. Before inserting a new row, Conflict Guard computes cosine similarity (and BM25 fallback) against active rows in the same `scope` or `global`. If a near-duplicate exceeds threshold and `force !== true`, the endpoint returns `{ status: "similar_exists", similar: [...] }` so the extractor prefers `memory_update` with optional `replaces: string[]`.',
    '',
    '### Harness Integration Rules (DSH Fork Watcher & Single-Writer)',
    'All five memory tools (`memory_search`, `trigger_memory_update`, `memory_create`, `memory_update`, `memory_delete`) are registered uniformly across the entire session so that Main Agent, Fork Read Watcher, and Fork Write Extractor share byte-identical `systemPrompt` and `tools[]`.',
    'Tool gating is enforced at execution time rather than by removing tool definitions:',
    '- Main Agent: permits `memory_search` and `trigger_memory_update`; rejects `memory_create`, `memory_update`, and `memory_delete` with guidance to call `trigger_memory_update`.',
    '- Fork Read Watcher: permits ONLY `memory_search`; rejects every write tool and every host filesystem/shell tool.',
    '- Fork Write Extractor: permits `memory_search`, `memory_create`, `memory_update`, and `memory_delete`; rejects `trigger_memory_update` and all host development tools.',
    '',
    '<litemem-bootstrap scope="repo:github.com/gongrui/LiteMem">',
    '## Active Preferences (Global + Current Repo)',
  ];

  // Add realistic, distinct preference & repository map entries (~4,500 tokens total across sections)
  const domains = [
    ['sqlite-wal-transactions', 'SQLite WAL transaction atomicity', 'When modifying memory status to superseded or deleted, delete matching rows from memories_fts, memory_embeddings, and the in-memory Float32Array cache inside the exact same transaction and append a memory_revisions snapshot before committing.'],
    ['node26-erasable-ts', 'Node 26 native TypeScript syntax rules', 'Avoid TypeScript parameter properties, enums, and namespaces so files run directly under Node 26 strip-types without a transpiler. Always use `import type` under `verbatimModuleSyntax` and handle `noUncheckedIndexedAccess` cleanly.'],
    ['embedding-array-payload', 'OpenAI embeddings input payload compatibility', 'Always transmit `input: string[]` (never a bare string) to `/v1/embeddings` so local proxies such as `copilot-api` and strict OpenAI-compatible gateways accept single and batched embedding requests uniformly.'],
    ['rrf-scoring-degradation', 'RRF rank fusion and BM25-only fallback', 'Combine BM25 Top-30 and exact Float32Array cosine Top-30 with k=60, apply 1.1x boost to matching repo scope, and fall back to bm25_only when embeddings fail or time out rather than blocking agent turns.'],
    ['recall-quality-gate', 'Signal-based recall filtering without stoplists', 'Do not maintain brittle hardcoded chitchat stoplists in `/v1/recall`; filter low-information user prompts via dual-path consensus or strong single-path semantic/title score thresholds while excluding `exclude_ids`.'],
    ['already-surfaced-derivation', 'Derive already_surfaced dynamically from live messages', 'Compute `exclude_ids` directly from `<litemem-bootstrap>` and `<litemem-memory>` tags present in the current active `messages[]` array on every turn so context compaction automatically resets surfaced state without stale side tables.'],
    ['turn-abort-controller', 'Bind Fork Read Watcher to per-turn AbortController', 'Every asynchronous Fork Read Watcher launched mid-turn (default every K=4 steps or on tool failure) must bind to the active turn AbortController and carry a monotonic `turnEpoch`. Abort immediately on turn end/interruption and silently discard results from stale epochs.'],
    ['verbatim-memory-rendering', 'Whitelist selected_ids and render verbatim content', 'Fork Read Watcher must return strictly `{"selected_ids": [...]}` validated against IDs actually returned by `memory_search` in that fork. The adapter renders original stored memory text verbatim rather than letting the watcher paraphrase facts.'],
    ['staleness-age-annotations', 'Relative age and staleness warning on experience/fact', 'When rendering `experience` or `fact` memories, annotate human-readable relative age (`today`, `yesterday`, `N days ago`) based on `last_confirmed_at` and attach a drift verification notice when older than 1 day. Never add staleness warnings to `preference` items.'],
    ['write-extractor-coalescing', 'Single-flight latest-wins Fork Write Extractor', 'Maintain a per-session incremental message cursor and coalesce concurrent write triggers with single-flight latest-wins scheduling across explicit `trigger_memory_update`, throttled `TurnEnd` (>=3 user turns or >=6 tool calls), short idle timer (2-3 min), and immediate `PreCompact`/`SessionEnd` flush.'],
    ['dsh-profile-isolation', 'Strict isolation from live DSH web profile', 'Never mutate `~/.dsh/profiles/web/`, live `~/.dsh/sessions/`, or running DSH hub processes during development, probing, or automated testing. Run all plugin and adapter tests inside isolated temporary directories.'],
    ['process-group-cleanup', 'Process-group lifecycle hygiene', 'Any spawned child process in test harnesses or background services must be terminated cleanly via process-group cleanup (`SIGTERM` followed by bounded grace period) so no orphan Node workers or dangling sockets survive test exit.'],
    ['http-mcp-streamable', 'Streamable HTTP MCP and stdio bridge parity', 'Expose the four standard CRUD tools (`memory_search`, `memory_create`, `memory_update`, `memory_delete`) over Streamable HTTP `POST /mcp` on `127.0.0.1:1940` and reuse identical schemas and handlers in `litemem mcp-stdio`.'],
    ['cli-ops-surface', 'CLI-only operational maintenance commands', 'Keep administrative operations (`serve`, `mcp-stdio`, `reindex`, `stats`, `list`) strictly inside the local CLI rather than exposing unauthenticated management HTTP endpoints.'],
    ['conflict-guard-threshold', 'Near-duplicate soft rejection and atomic supersede', 'When `memory_create` finds active memories in the same scope or global exceeding similarity threshold and `force` is false, return `similar_exists` with top candidates so the extractor calls `memory_update` with `replaces` instead of creating fragmented duplicates.'],
    ['cjk-bigram-tokenization', 'Mixed English identifier and CJK bigram tokenization', 'Preserve full identifiers like `prompt_cache_key`, split `camelCase`, `snake_case`, and `kebab-case` into searchable subtokens, and emit overlapping 2-character CJK grams so both Chinese queries and code symbols achieve high BM25 recall.'],
    ['bootstrap-token-budget', 'Deterministic bootstrap packing order', 'Order active preferences by `pinned DESC`, current repo scope before global, `origin = user` before `agent`, and `updated_at DESC` within `max_tokens`, followed by a compact 15-20 item single-line title map of top repo experiences and facts.'],
    ['kv-cache-prefix-invariance', 'Byte-level prefix invariance for forked LLM calls', 'Preserve `model`, `systemPrompt`, full `tools[]` order and schemas, `sessionId`/`prompt_cache_key`, and provider replay signatures (`reasoning_opaque`/`reasoning_text` for Gemini CAPI, `reasoning.encrypted_content` for OpenAI Responses) across forked calls.'],
    ['openviking-readonly-migration', 'Read-only OpenViking migration dry-run discipline', 'Extract existing personal memories from OpenViking strictly read-only, map profiles/preferences/entities/cases to LiteMem `preference`/`experience`/`fact` records with canonical scopes, verify idempotency via `content_hash`, and never delete or edit upstream OpenViking data.'],
    ['auditor-model-contract', 'Independent audit verification standard', 'Every implementation milestone must include reproducible automated tests, clean `tsc --noEmit` verification, and clear artifact evidence so an independent auditor can verify behavior without relying on unverified claims.'],
  ] as const;

  for (let i = 0; i < domains.length; i++) {
    const entry = domains[i];
    if (!entry) continue;
    const [slug, title, body] = entry;
    sections.push(`- [pref_${String(i + 1).padStart(2, '0')}] (${slug}) **${title}**: ${body}`);
  }

  sections.push('');
  sections.push('## Repository Experience & Fact Title Map (repo:github.com/gongrui/LiteMem)');
  const mapEntries = [
    'mem_a01 | experience | Copilot CAPI Gemini Chat Completions requires reasoning_opaque + reasoning_text paired replay on assistant turns',
    'mem_a02 | experience | OpenAI Responses API with store=false requires include=["reasoning.encrypted_content"] for stateless multi-turn replay',
    'mem_a03 | fact       | Local copilot-api proxy listens on http://127.0.0.1:4141/v1 and serves both /chat/completions and /responses',
    'mem_a04 | fact       | gemini-4-neon supports /chat/completions with reasoning efforts [low, medium, high, xhigh]',
    'mem_a05 | fact       | gpt-6.3-astra supports /responses with reasoning efforts [low, medium, high, xhigh, max]',
    'mem_a06 | experience | copilot-api reads session affinity from x-session-affinity / x-client-request-id and forwards x-interaction-id upstream',
    'mem_a07 | experience | pi-ai openai-responses sends prompt_cache_key=sessionId and headers session-id + x-client-request-id when cacheRetention != none',
    'mem_a08 | experience | Node 26 node:sqlite DatabaseSync supports FTS5 virtual tables natively without external native addons',
    'mem_a09 | fact       | LiteMem HTTP service defaults to 127.0.0.1:1940 with /mcp, /v1/bootstrap, /v1/recall, and /v1/health',
    'mem_a10 | experience | Changing tools[] ordering or dropping even one tool schema invalidates prefix KV-cache on both OpenAI and Gemini backends',
    'mem_a11 | fact       | Prompt caching requires a minimum shared prefix (1024 tokens on OpenAI Responses; ~1024-4096 tokens on Gemini implicit cache)',
    'mem_a12 | experience | Serializing SQLite writes through an in-process promise queue eliminates SQLITE_BUSY contention under concurrent MCP/HTTP requests',
    'mem_a13 | experience | Storing pre-normalized Float32Array vectors in BLOB columns lets cosine similarity reduce to a plain dot product loop',
    'mem_a14 | fact       | memory_revisions stores prev_snapshot JSON for create, update, supersede, and delete actions with source_session attribution',
    'mem_a15 | experience | Mid-turn Fork Read Watcher should suppress basic tool-usage docs for tools that already succeeded recently and focus on pitfalls/redlines',
    'mem_a16 | fact       | Default Fork Read Watcher cadence is every K=4 tool steps or immediately after a tool execution error',
    'mem_a17 | experience | Fork Write Extractor short-idle timer (2-3 min after turn/end) runs while the main session KV-cache is still inside its hot TTL window',
    'mem_a18 | fact       | Text embedding models available on localhost:4141 include text-embedding-3-small and text-embedding-ada-002',
  ];
  for (const line of mapEntries) {
    sections.push(`- ${line}`);
  }
  sections.push('</litemem-bootstrap>');
  sections.push('');
  sections.push('## Detailed Protocol & Diagnostics Reference');
  // Add concrete protocol walkthrough paragraphs so total system+tools+turn1 comfortably exceeds 5,000 tokens
  // with rich, realistic non-repetitive technical vocabulary.
  const referenceModules = [
    {
      name: 'Module A: Streamable HTTP MCP Transport Lifecycle',
      notes: 'Clients initialize an MCP session by posting JSON-RPC `initialize` to `POST /mcp` with `Accept: application/json, text/event-stream`. The server validates `protocolVersion`, advertises `tools` capability without requiring stateful SSE streams for simple request-response tool calls, and responds with `Content-Type: application/json` plus optional `Mcp-Session-Id` header. Subsequent `tools/list` requests return the four canonical schemas (`memory_search`, `memory_create`, `memory_update`, `memory_delete`) with deterministic key ordering. `tools/call` validates inputs strictly against typed guards, routes reads directly against WAL snapshots, and enqueues writes into the single-writer mutex so FTS5, `memory_embeddings`, in-memory `Float32Array` maps, and `memory_revisions` never diverge even when multiple agents or CLI tools hit the server simultaneously.',
    },
    {
      name: 'Module B: FTS5 Tokenizer & Query Builder Edge Cases',
      notes: 'User queries frequently mix Chinese prose, file paths, HTTP endpoints, version numbers, and dotted identifiers such as `gpt-6.3-astra`, `prompt_cache_key`, `node:sqlite`, or `reasoning_opaque`. Naive FTS5 `MATCH` throws syntax errors on colons, hyphens, slashes, quotes, and unmatched parentheses. Therefore both index-time `tokenizeForFts` and query-time `buildFtsQuery` normalize punctuation into whitespace-delimited alphanumeric/CJK tokens, retain compound words alongside split camelCase/snake_case subtokens, expand contiguous CJK runs of length >= 2 into overlapping bigrams while preserving isolated single CJK characters, deduplicate emitted tokens to avoid artificial term-frequency inflation, and wrap each query token in double quotes joined with OR (or weighted phrase clauses) so `MATCH` never fails on arbitrary user prompts.',
    },
    {
      name: 'Module C: Vector Index Hydration & Model Migration Safety',
      notes: 'At server startup, LiteMem queries all rows from `memory_embeddings` joined with `memories WHERE status = "active"` and populates an in-memory `Map<string, { scope: string; kind: string; model: string; dim: number; vec: Float32Array }>`. Before computing dot products for a query embedding `(queryModel, queryDim, queryVec)`, the scanner verifies `entry.model === queryModel && entry.dim === queryDim` so switching embedding models never computes meaningless cross-space inner products. Any active memory missing an embedding for the active model is flagged in `/v1/health` and can be backfilled lazily or deterministically via `litemem reindex`.',
    },
    {
      name: 'Module D: DSH Fork Watcher Turn Lifecycle & Race Prevention',
      notes: 'During a multi-step agent turn in DSH, the adapter assigns a monotonically increasing `turnEpoch` when a new user prompt starts and constructs a fresh `AbortController` scoped exclusively to that turn. On each tool completion, the adapter tracks `stepsSinceLastWatch` and `lastToolFailed`. When `stepsSinceLastWatch >= K` (default 4) or `lastToolFailed === true`, it snapshots the current conversation history, checks that no previous watcher is still in flight for the same epoch (or supersedes it), and spawns a non-blocking forked LLM call using the exact main model, system prompt, full 5-memory-tool + host-tool declaration array, and session cache affinity key. The watcher may invoke `memory_search` to inspect candidate pitfalls and must finish with strict JSON `{"selected_ids":[...]}`. Only IDs returned by `memory_search` during that fork are accepted. On the next `pre-step` of the SAME `turnEpoch`, the adapter renders those verbatim memories with relative age labels and injects them into the step context; if the turn already ended or advanced to a new epoch, the watcher is aborted or its late output is discarded silently.',
    },
    {
      name: 'Module E: Fork Write Extractor Cursor & Single-Flight Semantics',
      notes: 'Unlike Read Watcher, Write Extractor persists durable personal knowledge across sessions. Each DSH session maintains `lastExtractedCursor` (message index or durable message ID watermark), `inFlightExtraction` promise, and `pendingTriggerReason`. If a new trigger arrives while an extraction fork is already running, the adapter records the pending trigger (latest-wins) instead of launching parallel writers. Upon completion, if the cursor has fallen behind newly appended messages, exactly one follow-up extraction runs covering the incremental delta. Explicit `trigger_memory_update(note)` awaits the extraction so the main agent receives an honest summary of created/updated/superseded memory IDs rather than a fire-and-forget stub.',
    },
    {
      name: 'Module F: Provider Replay Fidelity & Cache Affinity Mechanics',
      notes: 'Prompt caching on modern frontier LLM backends depends on exact token-level prefix equality across system instructions, tool declarations, and prior conversation turns. On OpenAI Responses (`/v1/responses`), `prompt_cache_key` steers requests to warm KV-cache replicas while `store: false` plus `include: ["reasoning.encrypted_content"]` enables stateless continuation without losing reasoning state. On GitHub Copilot Chat Completions (`/v1/chat/completions`) for Gemini 4 models, CAPI pairs `reasoning_opaque` with `reasoning_text` on assistant messages and uses `x-interaction-id` (derived by `copilot-api` from `x-session-affinity` / `x-client-request-id`) for session routing. Crucially, changing `reasoning_effort` between the main session and a forked watcher may or may not invalidate the cached prefix depending on whether the upstream serving stack includes effort tokens or control prefixes inside the KV-cache hash—which is precisely what this Step 0 probe measures empirically.',
    },
  ];
  for (const mod of referenceModules) {
    sections.push(`### ${mod.name}`);
    sections.push(mod.notes);
    sections.push('');
  }

  return sections.join('\n');
}

const USER_TURN_1 = [
  'We are preparing Step 0 and Step 1 of LiteMem in `/home/gongrui/projects/LiteMem`.',
  'Below is a snapshot of our planned `tokenizeForFts` and `rrfMerge` pseudocode for review:',
  '```ts',
  'export function tokenizeForFts(input: string): string {',
  '  const out: string[] = [];',
  '  const seen = new Set<string>();',
  '  const push = (tok: string) => {',
  '    const lower = tok.toLowerCase();',
  '    if (!lower || seen.has(lower)) return;',
  '    seen.add(lower);',
  '    out.push(lower);',
  '  };',
  '  for (const seg of input.split(/[^\\p{L}\\p{N}_-]+/u)) {',
  '    if (!seg) continue;',
  '    if (/[\\p{Script=Han}]/u.test(seg)) {',
  '      const chars = Array.from(seg);',
  '      if (chars.length === 1) push(chars[0]!);',
  '      for (let i = 0; i < chars.length - 1; i++) push(chars[i]! + chars[i + 1]!);',
  '    } else {',
  '      push(seg);',
  '      for (const part of seg.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[_\\-\\s]+/)) {',
  '        if (part.length >= 2) push(part);',
  '      }',
  '    }',
  '  }',
  '  return out.join(" ");',
  '}',
  '```',
  'Do NOT call any tools right now. In exactly 2 concise sentences, confirm whether keeping full identifiers plus camelCase/snake_case subtokens and CJK bigrams satisfies DESIGN.md §2.2, and note one edge case for mixed ASCII+Han tokens like `Qwen4模型`.',
].join('\n');

const USER_TURN_2 = [
  'Good catch on mixed ASCII+Han tokens—we should split Han runs from ASCII runs before emitting bigrams.',
  'Do NOT call any tools right now. In exactly 1 concise sentence, acknowledge that we will handle mixed ASCII+Han segments and keep `bm25(memories_fts, 0, 0, 0, 3.0, 2.5, 1.0)` unchanged.',
].join('\n');

function buildForkWatcherPrompt(tag: string): string {
  return [
    `[LiteMem Fork Read Watcher — Probe ${tag}]`,
    'You are running as a read-only forked memory watcher sharing this exact session prefix.',
    'For this diagnostic probe, do NOT call any tools and do NOT write prose.',
    `Reply ONLY with exact JSON: {"selected_ids":[],"probe_tag":"${tag}"}`,
  ].join('\n');
}

const USER_TURN_3_MAIN = [
  'Proceeding with the main conversation after background checks.',
  'Do NOT call any tools right now. Reply with exactly one short sentence confirming we are ready to implement the SQLite storage layer.',
].join('\n');

// ---------------------------------------------------------------------------
// SSE Stream Helpers & Protocol Clients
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

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asNumber(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function normalizeChatCompletionsUsage(rawUsage: unknown): NormalizedUsage {
  const u = asRecord(rawUsage);
  if (!u) {
    return {
      inputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      raw: null,
    };
  }
  const promptDetails = asRecord(u['prompt_tokens_details']);
  const completionDetails = asRecord(u['completion_tokens_details']);
  const inputTokens = asNumber(u['prompt_tokens'] ?? u['input_tokens']);
  const cachedTokens = asNumber(
    promptDetails?.['cached_tokens'] ?? u['cached_tokens'] ?? u['cache_read_input_tokens'],
  );
  const cacheWriteTokens = asNumber(
    promptDetails?.['cache_write_tokens'] ?? u['cache_creation_input_tokens'],
  );
  const outputTokens = asNumber(u['completion_tokens'] ?? u['output_tokens']);
  const reasoningTokens = asNumber(
    completionDetails?.['reasoning_tokens'] ?? u['reasoning_tokens'],
  );
  const totalTokens = asNumber(u['total_tokens']) || inputTokens + outputTokens;
  return {
    inputTokens,
    cachedTokens,
    cacheWriteTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedTokens),
    outputTokens,
    reasoningTokens,
    totalTokens,
    raw: u,
  };
}

function normalizeResponsesUsage(rawUsage: unknown): NormalizedUsage {
  const u = asRecord(rawUsage);
  if (!u) {
    return {
      inputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      raw: null,
    };
  }
  const inputDetails = asRecord(u['input_tokens_details']);
  const outputDetails = asRecord(u['output_tokens_details']);
  const inputTokens = asNumber(u['input_tokens'] ?? u['prompt_tokens']);
  const cachedTokens = asNumber(inputDetails?.['cached_tokens'] ?? u['cached_tokens']);
  const cacheWriteTokens = asNumber(inputDetails?.['cache_write_tokens']);
  const outputTokens = asNumber(u['output_tokens'] ?? u['completion_tokens']);
  const reasoningTokens = asNumber(outputDetails?.['reasoning_tokens'] ?? u['reasoning_tokens']);
  const totalTokens = asNumber(u['total_tokens']) || inputTokens + outputTokens;
  return {
    inputTokens,
    cachedTokens,
    cacheWriteTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedTokens),
    outputTokens,
    reasoningTokens,
    totalTokens,
    raw: u,
  };
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions Probe Runner (for gemini-4-neon)
// ---------------------------------------------------------------------------

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  reasoning_opaque?: string;
  reasoning_text?: string;
}

interface ChatCallResult {
  httpStatus: number;
  ok: boolean;
  latencyMs: number;
  ttftMs: number | null;
  usage: NormalizedUsage;
  assistantMessage: ChatMessage;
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
}): Promise<ChatCallResult> {
  const endpoint = `${params.baseUrl.replace(/\/+$/u, '')}/chat/completions`;
  const wireTools = toChatCompletionsTools(params.tools);
  const body: Record<string, unknown> = {
    model: params.model,
    messages: params.messages,
    tools: wireTools,
    stream: true,
    stream_options: { include_usage: true },
    reasoning_effort: params.reasoningEffort,
    max_tokens: 2048,
  };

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
    body: JSON.stringify(body),
  });

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => '');
    return {
      httpStatus: response.status,
      ok: false,
      latencyMs: Date.now() - startedAt,
      ttftMs: null,
      usage: normalizeChatCompletionsUsage(null),
      assistantMessage: { role: 'assistant', content: '' },
      replayMetadataSummary: {},
      responsePreview: '',
      error: `HTTP ${response.status}: ${errText.slice(0, 600)}`,
    };
  }

  let content = '';
  let reasoningText = '';
  let reasoningOpaque: string | undefined;
  let rawUsage: unknown = null;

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
      }
    }
  }

  // Exact dsh-copilot-live gemini-signatures.js CAPI contract:
  // replay reasoning_opaque and reasoning_text together whenever opaque token is present.
  const assistantMessage: ChatMessage = {
    role: 'assistant',
    content,
    ...(reasoningOpaque
      ? { reasoning_opaque: reasoningOpaque, reasoning_text: reasoningText }
      : {}),
  };

  return {
    httpStatus: response.status,
    ok: true,
    latencyMs: Date.now() - startedAt,
    ttftMs,
    usage: normalizeChatCompletionsUsage(rawUsage),
    assistantMessage,
    replayMetadataSummary: {
      hasReasoningOpaque: Boolean(reasoningOpaque),
      reasoningOpaqueChars: reasoningOpaque?.length ?? 0,
      reasoningTextChars: reasoningText.length,
      contentChars: content.length,
    },
    responsePreview: content.trim().slice(0, 200),
  };
}

// ---------------------------------------------------------------------------
// OpenAI Responses Probe Runner (for gpt-6.3-astra)
// ---------------------------------------------------------------------------

type ResponsesInputItem = Record<string, unknown>;

interface ResponsesCallResult {
  httpStatus: number;
  ok: boolean;
  latencyMs: number;
  ttftMs: number | null;
  usage: NormalizedUsage;
  replayItems: ResponsesInputItem[];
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
}): Promise<ResponsesCallResult> {
  const endpoint = `${params.baseUrl.replace(/\/+$/u, '')}/responses`;
  const wireTools = toResponsesTools(params.tools);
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
    body: JSON.stringify(body),
  });

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => '');
    return {
      httpStatus: response.status,
      ok: false,
      latencyMs: Date.now() - startedAt,
      ttftMs: null,
      usage: normalizeResponsesUsage(null),
      replayItems: [],
      replayMetadataSummary: {},
      responsePreview: '',
      error: `HTTP ${response.status}: ${errText.slice(0, 600)}`,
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
      evtType === 'response.reasoning_summary_text.delta'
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

  // Build stateless replay items matching pi-ai's openai-responses serializer:
  // preserve reasoning item (with encrypted_content) and assistant message items verbatim.
  const replayItems: ResponsesInputItem[] = [];
  let encryptedReasoningCount = 0;
  let assistantText = '';

  for (const item of rawOutput) {
    const itemType = item['type'];
    if (itemType === 'reasoning') {
      if (typeof item['encrypted_content'] === 'string' && item['encrypted_content'].length > 0) {
        encryptedReasoningCount++;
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
  const usage = normalizeResponsesUsage(completedResponse?.['usage']);

  return {
    httpStatus: response.status,
    ok: true,
    latencyMs: Date.now() - startedAt,
    ttftMs,
    usage,
    replayItems,
    replayMetadataSummary: {
      outputItemTypes: rawOutput.map((i) => String(i['type'] ?? 'unknown')),
      encryptedReasoningItems: encryptedReasoningCount,
      contentChars: assistantText.length,
    },
    responsePreview: assistantText.trim().slice(0, 200),
  };
}

// ---------------------------------------------------------------------------
// Probe Orchestration & Conclusion Synthesis
// ---------------------------------------------------------------------------

function buildModelConclusion(
  model: string,
  api: 'openai-completions' | 'openai-responses',
  steps: ProbeStepRecord[],
): ModelConclusion {
  const byStep = new Map(steps.map((s) => [s.step, s]));
  const s1 = byStep.get('step1_main_turn1_cold');
  const s2 = byStep.get('step2_main_turn2_warm');
  const s3 = byStep.get('step3_fork_same_effort');
  const s3b = byStep.get('step3b_fork_same_effort_repeat');
  const s4a = byStep.get('step4a_fork_low_effort');
  const s4b = byStep.get('step4b_fork_low_effort_repeat');
  const s5 = byStep.get('step5_main_after_low_fork');
  const s6 = byStep.get('step6_control_mutated_tools');
  const s7 = byStep.get('step7_control_different_cache_key');

  const mainTurn2HitRate = s2?.cacheHitRateOfInput ?? 0;
  const forkSameEffortHitRate = s3?.cacheHitRateOfInput ?? 0;
  const forkSameEffortRepeatHitRate = s3b?.cacheHitRateOfInput ?? 0;
  const forkLowEffortFirstHitRate = s4a?.cacheHitRateOfInput ?? 0;
  const forkLowEffortRepeatHitRate = s4b?.cacheHitRateOfInput ?? 0;
  const mainAfterLowForkHitRate = s5?.cacheHitRateOfInput ?? 0;
  const mutatedToolsControlHitRate = s6?.cacheHitRateOfInput ?? 0;
  const differentCacheKeyControlHitRate = s7?.cacheHitRateOfInput ?? 0;

  const coldStartVerified = Boolean(s1?.ok && s1.usage.cachedTokens === 0);
  const forkPreservesKvCacheAtSameEffort = Boolean(
    s3?.ok && forkSameEffortHitRate >= 0.6 && s3.usage.cachedTokens > 0,
  );

  // Determine whether lowering reasoning_effort high -> low breaks cache:
  // Compare step4a (first low fork right after high) against step3 (same-effort fork).
  let loweringEffortToLowBreaksCache: 'yes' | 'no' | 'inconclusive' = 'inconclusive';
  if (s3?.ok && s4a?.ok && forkPreservesKvCacheAtSameEffort) {
    if (forkLowEffortFirstHitRate >= forkSameEffortHitRate * 0.8 && forkLowEffortFirstHitRate >= 0.6) {
      loweringEffortToLowBreaksCache = 'no';
    } else if (forkLowEffortFirstHitRate < 0.25) {
      loweringEffortToLowBreaksCache = 'yes';
    }
  }

  let lowForkPollutesMainHighCache: 'yes' | 'no' | 'inconclusive' = 'inconclusive';
  if (s3?.ok && s5?.ok && forkPreservesKvCacheAtSameEffort) {
    if (mainAfterLowForkHitRate >= forkSameEffortHitRate * 0.8 && mainAfterLowForkHitRate >= 0.6) {
      lowForkPollutesMainHighCache = 'no';
    } else if (mainAfterLowForkHitRate < 0.25) {
      lowForkPollutesMainHighCache = 'yes';
    }
  }

  let mutatingToolsBreaksCache: 'yes' | 'no' | 'inconclusive' = 'inconclusive';
  if (s3?.ok && s6?.ok && forkPreservesKvCacheAtSameEffort) {
    if (mutatedToolsControlHitRate < forkSameEffortHitRate * 0.5) {
      mutatingToolsBreaksCache = 'yes';
    } else if (mutatedToolsControlHitRate >= forkSameEffortHitRate * 0.85) {
      mutatingToolsBreaksCache = 'no';
    }
  }

  const recommendedForkReasoningPolicy: 'inherit_main_effort' | 'low_effort_safe' =
    loweringEffortToLowBreaksCache === 'no' && lowForkPollutesMainHighCache === 'no'
      ? 'low_effort_safe'
      : 'inherit_main_effort';

  const parts: string[] = [];
  parts.push(
    `Same-effort forks hit ${(forkSameEffortHitRate * 100).toFixed(1)}% (${s3?.usage.cachedTokens ?? 0}/${s3?.usage.inputTokens ?? 0}) and ${(forkSameEffortRepeatHitRate * 100).toFixed(1)}% (${s3b?.usage.cachedTokens ?? 0}/${s3b?.usage.inputTokens ?? 0}) vs main turn-2 ${(mainTurn2HitRate * 100).toFixed(1)}%.`,
  );
  parts.push(
    `Lowering reasoning_effort high->low hit ${(forkLowEffortFirstHitRate * 100).toFixed(1)}% on first fork (${s4a?.usage.cachedTokens ?? 0}/${s4a?.usage.inputTokens ?? 0}) and ${(forkLowEffortRepeatHitRate * 100).toFixed(1)}% on repeat low fork.`,
  );
  parts.push(
    `Returning to high hit ${(mainAfterLowForkHitRate * 100).toFixed(1)}%.`,
  );
  parts.push(
    `Mutating tools[] dropped hit rate to ${(mutatedToolsControlHitRate * 100).toFixed(1)}%, and changing cache key/sessionId hit ${(differentCacheKeyControlHitRate * 100).toFixed(1)}%.`,
  );

  return {
    model,
    api,
    coldStartVerified,
    mainTurn2HitRate,
    forkSameEffortHitRate,
    forkSameEffortRepeatHitRate,
    forkLowEffortFirstHitRate,
    forkLowEffortRepeatHitRate,
    mainAfterLowForkHitRate,
    mutatedToolsControlHitRate,
    differentCacheKeyControlHitRate,
    forkPreservesKvCacheAtSameEffort,
    loweringEffortToLowBreaksCache,
    lowForkPollutesMainHighCache,
    mutatingToolsBreaksCache,
    recommendedForkReasoningPolicy,
    rationale: parts.join(' '),
  };
}

async function probeGeminiModel(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  unifiedTools: CanonicalTool[];
  mutatedTools: CanonicalTool[];
  primarySessionId: string;
  alternateSessionId: string;
  delayMs: number;
}): Promise<ProbeStepRecord[]> {
  const {
    baseUrl,
    apiKey,
    model,
    systemPrompt,
    unifiedTools,
    mutatedTools,
    primarySessionId,
    alternateSessionId,
    delayMs,
  } = params;

  const endpoint = `${baseUrl.replace(/\/+$/u, '')}/chat/completions`;
  const unifiedDigest = sha256Short(JSON.stringify(toChatCompletionsTools(unifiedTools)));
  const mutatedDigest = sha256Short(JSON.stringify(toChatCompletionsTools(mutatedTools)));
  const steps: ProbeStepRecord[] = [];
  let warmBaselineTokens = 0;

  const recordStep = (
    step: string,
    description: string,
    effort: string,
    tools: CanonicalTool[],
    toolsDigest: string,
    sessionId: string,
    prefixMessageCount: number,
    res: ChatCallResult,
  ): ProbeStepRecord => {
    const rec: ProbeStepRecord = {
      step,
      description,
      model,
      api: 'openai-completions',
      endpoint,
      reasoningEffort: effort,
      toolsCount: tools.length,
      toolsDigest,
      sessionId,
      promptCacheKey: null,
      prefixMessageCount,
      httpStatus: res.httpStatus,
      ok: res.ok,
      latencyMs: res.latencyMs,
      ttftMs: res.ttftMs,
      usage: res.usage,
      cacheHitRateOfInput: roundRate(res.usage.cachedTokens, res.usage.inputTokens),
      cacheHitRateOfWarmBaseline:
        warmBaselineTokens > 0 ? roundRate(res.usage.cachedTokens, warmBaselineTokens) : null,
      replayMetadataSummary: res.replayMetadataSummary,
      responsePreview: res.responsePreview,
      ...(res.error ? { error: res.error } : {}),
    };
    steps.push(rec);
    logStep(rec);
    return rec;
  };

  // Step 1: Cold prime
  const msg1: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: USER_TURN_1 },
  ];
  const r1 = await callChatCompletions({
    baseUrl,
    apiKey,
    model,
    messages: msg1,
    tools: unifiedTools,
    reasoningEffort: 'high',
    sessionId: primarySessionId,
  });
  recordStep('step1_main_turn1_cold', 'Main turn 1 cold prime (effort=high, full unified tools)', 'high', unifiedTools, unifiedDigest, primarySessionId, msg1.length, r1);
  if (!r1.ok) return steps;
  warmBaselineTokens = r1.usage.inputTokens;
  await sleep(delayMs);

  // Step 2: Main turn 2 warm baseline
  const msg2: ChatMessage[] = [
    ...msg1,
    r1.assistantMessage,
    { role: 'user', content: USER_TURN_2 },
  ];
  const r2 = await callChatCompletions({
    baseUrl,
    apiKey,
    model,
    messages: msg2,
    tools: unifiedTools,
    reasoningEffort: 'high',
    sessionId: primarySessionId,
  });
  recordStep('step2_main_turn2_warm', 'Main turn 2 warm baseline (effort=high, full unified tools)', 'high', unifiedTools, unifiedDigest, primarySessionId, msg2.length, r2);
  if (!r2.ok) return steps;
  warmBaselineTokens = r2.usage.inputTokens;
  await sleep(delayMs);

  const sharedForkPrefix: ChatMessage[] = [...msg2, r2.assistantMessage];

  // Step 3: Fork Read Watcher — identical effort=high, identical tools[], identical sessionId
  const msg3: ChatMessage[] = [
    ...sharedForkPrefix,
    { role: 'user', content: buildForkWatcherPrompt('same_effort_high') },
  ];
  const r3 = await callChatCompletions({
    baseUrl,
    apiKey,
    model,
    messages: msg3,
    tools: unifiedTools,
    reasoningEffort: 'high',
    sessionId: primarySessionId,
  });
  recordStep('step3_fork_same_effort', 'Fork Watcher keeping model+systemPrompt+tools[]+sessionId+effort=high identical', 'high', unifiedTools, unifiedDigest, primarySessionId, msg3.length, r3);
  await sleep(delayMs);

  // Step 3b: Second same-effort Fork Read Watcher (confirms consecutive high-effort forks stay warm)
  const msg3b: ChatMessage[] = [
    ...sharedForkPrefix,
    { role: 'user', content: buildForkWatcherPrompt('same_effort_high_repeat') },
  ];
  const r3b = await callChatCompletions({
    baseUrl,
    apiKey,
    model,
    messages: msg3b,
    tools: unifiedTools,
    reasoningEffort: 'high',
    sessionId: primarySessionId,
  });
  recordStep('step3b_fork_same_effort_repeat', 'Second same-effort Fork Watcher confirming consecutive high-effort cache stability', 'high', unifiedTools, unifiedDigest, primarySessionId, msg3b.length, r3b);
  await sleep(delayMs);

  // Step 4a: Fork Read Watcher — effort lowered high -> low
  const msg4a: ChatMessage[] = [
    ...sharedForkPrefix,
    { role: 'user', content: buildForkWatcherPrompt('low_effort_first') },
  ];
  const r4a = await callChatCompletions({
    baseUrl,
    apiKey,
    model,
    messages: msg4a,
    tools: unifiedTools,
    reasoningEffort: 'low',
    sessionId: primarySessionId,
  });
  recordStep('step4a_fork_low_effort', 'Fork Watcher lowering reasoning_effort high->low (first probe)', 'low', unifiedTools, unifiedDigest, primarySessionId, msg4a.length, r4a);
  await sleep(delayMs);

  // Step 4b: Fork Read Watcher — second low-effort probe to separate effort-namespace miss from jitter
  const msg4b: ChatMessage[] = [
    ...sharedForkPrefix,
    { role: 'user', content: buildForkWatcherPrompt('low_effort_repeat') },
  ];
  const r4b = await callChatCompletions({
    baseUrl,
    apiKey,
    model,
    messages: msg4b,
    tools: unifiedTools,
    reasoningEffort: 'low',
    sessionId: primarySessionId,
  });
  recordStep('step4b_fork_low_effort_repeat', 'Fork Watcher second reasoning_effort=low probe (checks low-effort cache warmth)', 'low', unifiedTools, unifiedDigest, primarySessionId, msg4b.length, r4b);
  await sleep(delayMs);

  // Step 5: Main turn continuation back at effort=high
  const msg5: ChatMessage[] = [
    ...sharedForkPrefix,
    { role: 'user', content: USER_TURN_3_MAIN },
  ];
  const r5 = await callChatCompletions({
    baseUrl,
    apiKey,
    model,
    messages: msg5,
    tools: unifiedTools,
    reasoningEffort: 'high',
    sessionId: primarySessionId,
  });
  recordStep('step5_main_after_low_fork', 'Main continuation returning to effort=high after low forks', 'high', unifiedTools, unifiedDigest, primarySessionId, msg5.length, r5);
  await sleep(delayMs);

  // Step 6: Negative control — mutating tools[] (dropping 3 write tools)
  const msg6: ChatMessage[] = [
    ...sharedForkPrefix,
    { role: 'user', content: buildForkWatcherPrompt('control_mutated_tools') },
  ];
  const r6 = await callChatCompletions({
    baseUrl,
    apiKey,
    model,
    messages: msg6,
    tools: mutatedTools,
    reasoningEffort: 'high',
    sessionId: primarySessionId,
  });
  recordStep('step6_control_mutated_tools', 'Negative control: dropping 3 memory write tools from tools[] at effort=high', 'high', mutatedTools, mutatedDigest, primarySessionId, msg6.length, r6);
  await sleep(delayMs);

  // Step 7: Control — different sessionId
  const msg7: ChatMessage[] = [
    ...sharedForkPrefix,
    { role: 'user', content: buildForkWatcherPrompt('control_different_session') },
  ];
  const r7 = await callChatCompletions({
    baseUrl,
    apiKey,
    model,
    messages: msg7,
    tools: unifiedTools,
    reasoningEffort: 'high',
    sessionId: alternateSessionId,
  });
  recordStep('step7_control_different_cache_key', 'Control: changing sessionId affinity header at effort=high', 'high', unifiedTools, unifiedDigest, alternateSessionId, msg7.length, r7);

  return steps;
}

async function probeResponsesModel(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  unifiedTools: CanonicalTool[];
  mutatedTools: CanonicalTool[];
  primarySessionId: string;
  alternateSessionId: string;
  delayMs: number;
}): Promise<ProbeStepRecord[]> {
  const {
    baseUrl,
    apiKey,
    model,
    systemPrompt,
    unifiedTools,
    mutatedTools,
    primarySessionId,
    alternateSessionId,
    delayMs,
  } = params;

  const endpoint = `${baseUrl.replace(/\/+$/u, '')}/responses`;
  const unifiedDigest = sha256Short(JSON.stringify(toResponsesTools(unifiedTools)));
  const mutatedDigest = sha256Short(JSON.stringify(toResponsesTools(mutatedTools)));
  const steps: ProbeStepRecord[] = [];
  let warmBaselineTokens = 0;

  const recordStep = (
    step: string,
    description: string,
    effort: string,
    tools: CanonicalTool[],
    toolsDigest: string,
    sessionId: string,
    promptCacheKey: string,
    prefixMessageCount: number,
    res: ResponsesCallResult,
  ): ProbeStepRecord => {
    const rec: ProbeStepRecord = {
      step,
      description,
      model,
      api: 'openai-responses',
      endpoint,
      reasoningEffort: effort,
      toolsCount: tools.length,
      toolsDigest,
      sessionId,
      promptCacheKey,
      prefixMessageCount,
      httpStatus: res.httpStatus,
      ok: res.ok,
      latencyMs: res.latencyMs,
      ttftMs: res.ttftMs,
      usage: res.usage,
      cacheHitRateOfInput: roundRate(res.usage.cachedTokens, res.usage.inputTokens),
      cacheHitRateOfWarmBaseline:
        warmBaselineTokens > 0 ? roundRate(res.usage.cachedTokens, warmBaselineTokens) : null,
      replayMetadataSummary: res.replayMetadataSummary,
      responsePreview: res.responsePreview,
      ...(res.error ? { error: res.error } : {}),
    };
    steps.push(rec);
    logStep(rec);
    return rec;
  };

  // Step 1: Cold prime
  const input1: ResponsesInputItem[] = [
    { role: 'developer', content: systemPrompt },
    { role: 'user', content: [{ type: 'input_text', text: USER_TURN_1 }] },
  ];
  const r1 = await callResponsesApi({
    baseUrl,
    apiKey,
    model,
    input: input1,
    tools: unifiedTools,
    reasoningEffort: 'high',
    sessionId: primarySessionId,
    promptCacheKey: primarySessionId,
  });
  recordStep('step1_main_turn1_cold', 'Main turn 1 cold prime (effort=high, full unified tools)', 'high', unifiedTools, unifiedDigest, primarySessionId, primarySessionId, input1.length, r1);
  if (!r1.ok) return steps;
  warmBaselineTokens = r1.usage.inputTokens;
  await sleep(delayMs);

  // Step 2: Main turn 2 warm baseline
  const input2: ResponsesInputItem[] = [
    ...input1,
    ...r1.replayItems,
    { role: 'user', content: [{ type: 'input_text', text: USER_TURN_2 }] },
  ];
  const r2 = await callResponsesApi({
    baseUrl,
    apiKey,
    model,
    input: input2,
    tools: unifiedTools,
    reasoningEffort: 'high',
    sessionId: primarySessionId,
    promptCacheKey: primarySessionId,
  });
  recordStep('step2_main_turn2_warm', 'Main turn 2 warm baseline (effort=high, full unified tools)', 'high', unifiedTools, unifiedDigest, primarySessionId, primarySessionId, input2.length, r2);
  if (!r2.ok) return steps;
  warmBaselineTokens = r2.usage.inputTokens;
  await sleep(delayMs);

  const sharedForkPrefix: ResponsesInputItem[] = [...input2, ...r2.replayItems];

  // Step 3: Fork Read Watcher — identical effort=high, tools[], prompt_cache_key
  const input3: ResponsesInputItem[] = [
    ...sharedForkPrefix,
    { role: 'user', content: [{ type: 'input_text', text: buildForkWatcherPrompt('same_effort_high') }] },
  ];
  const r3 = await callResponsesApi({
    baseUrl,
    apiKey,
    model,
    input: input3,
    tools: unifiedTools,
    reasoningEffort: 'high',
    sessionId: primarySessionId,
    promptCacheKey: primarySessionId,
  });
  recordStep('step3_fork_same_effort', 'Fork Watcher keeping model+systemPrompt+tools[]+prompt_cache_key+effort=high identical', 'high', unifiedTools, unifiedDigest, primarySessionId, primarySessionId, input3.length, r3);
  await sleep(delayMs);

  // Step 3b: Second same-effort Fork Read Watcher
  const input3b: ResponsesInputItem[] = [
    ...sharedForkPrefix,
    { role: 'user', content: [{ type: 'input_text', text: buildForkWatcherPrompt('same_effort_high_repeat') }] },
  ];
  const r3b = await callResponsesApi({
    baseUrl,
    apiKey,
    model,
    input: input3b,
    tools: unifiedTools,
    reasoningEffort: 'high',
    sessionId: primarySessionId,
    promptCacheKey: primarySessionId,
  });
  recordStep('step3b_fork_same_effort_repeat', 'Second same-effort Fork Watcher confirming consecutive high-effort cache stability', 'high', unifiedTools, unifiedDigest, primarySessionId, primarySessionId, input3b.length, r3b);
  await sleep(delayMs);

  // Step 4a: Fork Read Watcher — effort lowered high -> low
  const input4a: ResponsesInputItem[] = [
    ...sharedForkPrefix,
    { role: 'user', content: [{ type: 'input_text', text: buildForkWatcherPrompt('low_effort_first') }] },
  ];
  const r4a = await callResponsesApi({
    baseUrl,
    apiKey,
    model,
    input: input4a,
    tools: unifiedTools,
    reasoningEffort: 'low',
    sessionId: primarySessionId,
    promptCacheKey: primarySessionId,
  });
  recordStep('step4a_fork_low_effort', 'Fork Watcher lowering reasoning.effort high->low (first probe)', 'low', unifiedTools, unifiedDigest, primarySessionId, primarySessionId, input4a.length, r4a);
  await sleep(delayMs);

  // Step 4b: Fork Read Watcher — second low-effort probe
  const input4b: ResponsesInputItem[] = [
    ...sharedForkPrefix,
    { role: 'user', content: [{ type: 'input_text', text: buildForkWatcherPrompt('low_effort_repeat') }] },
  ];
  const r4b = await callResponsesApi({
    baseUrl,
    apiKey,
    model,
    input: input4b,
    tools: unifiedTools,
    reasoningEffort: 'low',
    sessionId: primarySessionId,
    promptCacheKey: primarySessionId,
  });
  recordStep('step4b_fork_low_effort_repeat', 'Fork Watcher second reasoning.effort=low probe (checks low-effort cache warmth)', 'low', unifiedTools, unifiedDigest, primarySessionId, primarySessionId, input4b.length, r4b);
  await sleep(delayMs);

  // Step 5: Main turn continuation back at effort=high
  const input5: ResponsesInputItem[] = [
    ...sharedForkPrefix,
    { role: 'user', content: [{ type: 'input_text', text: USER_TURN_3_MAIN }] },
  ];
  const r5 = await callResponsesApi({
    baseUrl,
    apiKey,
    model,
    input: input5,
    tools: unifiedTools,
    reasoningEffort: 'high',
    sessionId: primarySessionId,
    promptCacheKey: primarySessionId,
  });
  recordStep('step5_main_after_low_fork', 'Main continuation returning to effort=high after low forks', 'high', unifiedTools, unifiedDigest, primarySessionId, primarySessionId, input5.length, r5);
  await sleep(delayMs);

  // Step 6: Negative control — mutating tools[]
  const input6: ResponsesInputItem[] = [
    ...sharedForkPrefix,
    { role: 'user', content: [{ type: 'input_text', text: buildForkWatcherPrompt('control_mutated_tools') }] },
  ];
  const r6 = await callResponsesApi({
    baseUrl,
    apiKey,
    model,
    input: input6,
    tools: mutatedTools,
    reasoningEffort: 'high',
    sessionId: primarySessionId,
    promptCacheKey: primarySessionId,
  });
  recordStep('step6_control_mutated_tools', 'Negative control: dropping 3 memory write tools from tools[] at effort=high', 'high', mutatedTools, mutatedDigest, primarySessionId, primarySessionId, input6.length, r6);
  await sleep(delayMs);

  // Step 7: Control — different prompt_cache_key / sessionId
  const input7: ResponsesInputItem[] = [
    ...sharedForkPrefix,
    { role: 'user', content: [{ type: 'input_text', text: buildForkWatcherPrompt('control_different_cache_key') }] },
  ];
  const r7 = await callResponsesApi({
    baseUrl,
    apiKey,
    model,
    input: input7,
    tools: unifiedTools,
    reasoningEffort: 'high',
    sessionId: alternateSessionId,
    promptCacheKey: alternateSessionId,
  });
  recordStep('step7_control_different_cache_key', 'Control: changing prompt_cache_key & sessionId at effort=high', 'high', unifiedTools, unifiedDigest, alternateSessionId, alternateSessionId, input7.length, r7);

  return steps;
}

function logStep(rec: ProbeStepRecord): void {
  const pct = (rec.cacheHitRateOfInput * 100).toFixed(1).padStart(5, ' ');
  const status = rec.ok ? `HTTP ${rec.httpStatus}` : `ERR ${rec.httpStatus}`;
  console.log(
    `  [${rec.model}] ${rec.step.padEnd(34, ' ')} | ${status} | effort=${rec.reasoningEffort.padEnd(4, ' ')} | tools=${String(rec.toolsCount).padStart(2, ' ')} | cached=${String(rec.usage.cachedTokens).padStart(5, ' ')}/${String(rec.usage.inputTokens).padStart(5, ' ')} (${pct}%) | out=${String(rec.usage.outputTokens).padStart(4, ' ')} (r=${rec.usage.reasoningTokens}) | ${rec.latencyMs}ms`,
  );
  if (rec.error) {
    console.error(`    ERROR: ${rec.error}`);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let baseUrl = DEFAULT_BASE_URL;
  let outputPath = DEFAULT_OUTPUT_PATH;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--base-url' && args[i + 1]) {
      baseUrl = args[++i]!;
    } else if (arg === '--output' && args[i + 1]) {
      outputPath = resolve(args[++i]!);
    }
  }

  const apiKey = resolveApiKey();
  const probeRunId = randomUUID();
  const unifiedTools = buildUnifiedTools();
  const mutatedTools = buildMutatedTools(unifiedTools);
  const unifiedToolsJsonChars = JSON.stringify(unifiedTools).length;

  console.log(`LiteMem Step 0 KV-Cache Fork Probe`);
  console.log(`  probeRunId : ${probeRunId}`);
  console.log(`  baseUrl    : ${baseUrl}`);
  console.log(`  outputPath : ${outputPath}`);
  console.log(`  tools      : ${unifiedTools.length} unified (${mutatedTools.length} in mutated control)`);
  console.log('');

  // Separate unique system prompt nonce per model so each model starts 100% cold.
  const geminiSystemPrompt = buildRealisticSystemPrompt(`${probeRunId}:gemini-4-neon`);
  const astraSystemPrompt = buildRealisticSystemPrompt(`${probeRunId}:gpt-6.3-astra`);

  const geminiPrimarySession = `litemem-probe-gemini-${probeRunId.slice(0, 12)}`;
  const geminiAltSession = `litemem-probe-gemini-alt-${probeRunId.slice(0, 12)}`;
  const astraPrimarySession = `litemem-probe-astra-${probeRunId.slice(0, 12)}`;
  const astraAltSession = `litemem-probe-astra-alt-${probeRunId.slice(0, 12)}`;

  console.log('--- Probing gemini-4-neon (/v1/chat/completions) ---');
  const geminiSteps = await probeGeminiModel({
    baseUrl,
    apiKey,
    model: 'gemini-4-neon',
    systemPrompt: geminiSystemPrompt,
    unifiedTools,
    mutatedTools,
    primarySessionId: geminiPrimarySession,
    alternateSessionId: geminiAltSession,
    delayMs: INTER_STEP_DELAY_MS,
  });
  const geminiConclusion = buildModelConclusion('gemini-4-neon', 'openai-completions', geminiSteps);

  console.log('');
  console.log('--- Probing gpt-6.3-astra (/v1/responses) ---');
  const astraSteps = await probeResponsesModel({
    baseUrl,
    apiKey,
    model: 'gpt-6.3-astra',
    systemPrompt: astraSystemPrompt,
    unifiedTools,
    mutatedTools,
    primarySessionId: astraPrimarySession,
    alternateSessionId: astraAltSession,
    delayMs: INTER_STEP_DELAY_MS,
  });
  const astraConclusion = buildModelConclusion('gpt-6.3-astra', 'openai-responses', astraSteps);

  const allLowSafe =
    geminiConclusion.recommendedForkReasoningPolicy === 'low_effort_safe' &&
    astraConclusion.recommendedForkReasoningPolicy === 'low_effort_safe';

  const artifact: ProbeArtifact = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    baseUrl,
    probeRunId,
    interStepDelayMs: INTER_STEP_DELAY_MS,
    sharedPrefixSummary: {
      systemPromptChars: geminiSystemPrompt.length,
      unifiedToolsCount: unifiedTools.length,
      mutatedToolsCount: mutatedTools.length,
      unifiedToolsJsonChars,
      userTurn1Chars: USER_TURN_1.length,
      userTurn2Chars: USER_TURN_2.length,
    },
    resultsByModel: {
      'gemini-4-neon': {
        api: 'openai-completions',
        mainEffort: 'high',
        forkLowEffort: 'low',
        primarySessionId: geminiPrimarySession,
        alternateSessionId: geminiAltSession,
        steps: geminiSteps,
        conclusion: geminiConclusion,
      },
      'gpt-6.3-astra': {
        api: 'openai-responses',
        mainEffort: 'high',
        forkLowEffort: 'low',
        primarySessionId: astraPrimarySession,
        alternateSessionId: astraAltSession,
        steps: astraSteps,
        conclusion: astraConclusion,
      },
    },
    adapterRecommendationsForT4: {
      unifiedFiveToolsRequired:
        geminiConclusion.mutatingToolsBreaksCache === 'yes' ||
        astraConclusion.mutatingToolsBreaksCache === 'yes',
      preserveSystemPromptAndToolsByteIdentical: true,
      preserveSessionIdAndPromptCacheKey: true,
      preserveReplaySignatures: [
        'gemini-4-neon (openai-completions): preserve paired reasoning_opaque + reasoning_text and extra_content.google.thought_signature',
        'gpt-6.3-astra (openai-responses): preserve store=false, prompt_cache_key=sessionId, and reasoning.encrypted_content items',
      ],
      reasoningEffortPolicyByModel: {
        'gemini-4-neon': {
          policy: geminiConclusion.recommendedForkReasoningPolicy,
          evidence: geminiConclusion.rationale,
        },
        'gpt-6.3-astra': {
          policy: astraConclusion.recommendedForkReasoningPolicy,
          evidence: astraConclusion.rationale,
        },
      },
      defaultGlobalReasoningPolicy: allLowSafe ? 'low_effort_safe' : 'inherit_main_effort',
    },
  };

  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');

  console.log('');
  console.log('=== Conclusions ===');
  for (const c of [geminiConclusion, astraConclusion]) {
    console.log(`Model: ${c.model} (${c.api})`);
    console.log(`  coldStartVerified                : ${c.coldStartVerified}`);
    console.log(`  forkPreservesKvCacheAtSameEffort : ${c.forkPreservesKvCacheAtSameEffort} (first=${(c.forkSameEffortHitRate * 100).toFixed(1)}%, repeat=${(c.forkSameEffortRepeatHitRate * 100).toFixed(1)}%)`);
    console.log(`  loweringEffortToLowBreaksCache   : ${c.loweringEffortToLowBreaksCache} (first=${(c.forkLowEffortFirstHitRate * 100).toFixed(1)}%, repeat=${(c.forkLowEffortRepeatHitRate * 100).toFixed(1)}%)`);
    console.log(`  lowForkPollutesMainHighCache     : ${c.lowForkPollutesMainHighCache} (back-to-high=${(c.mainAfterLowForkHitRate * 100).toFixed(1)}%)`);
    console.log(`  mutatingToolsBreaksCache         : ${c.mutatingToolsBreaksCache} (mutated-tools=${(c.mutatedToolsControlHitRate * 100).toFixed(1)}%)`);
    console.log(`  differentCacheKeyHitRate         : ${(c.differentCacheKeyControlHitRate * 100).toFixed(1)}%`);
    console.log(`  recommendedForkReasoningPolicy   : ${c.recommendedForkReasoningPolicy}`);
  }
  console.log(`Saved raw probe artifact to ${outputPath}`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  console.error(`Probe failed: ${message}`);
  process.exitCode = 1;
});
