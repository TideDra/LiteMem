import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml, stringify as stringifyToml, TomlError } from "smol-toml";
import {
  CONFIG_ADAPTER_NAMES,
  CONFIG_RECALL_MODES,
  CONFIG_SIDECAR_MODES,
  D2D_CALIBRATION_MODES,
  type AdapterBootstrapConfigFileSection,
  type AdapterConfigOverrides,
  type AdapterOverrideConfigFileSection,
  type AdapterRecallConfigFileSection,
  type AdapterServerConfigFileSection,
  type ApiKeyResolution,
  type CodexAdapterOverrideConfigFileSection,
  type ConfigAdapterName,
  type ConfigChangeEffects,
  type ConfigFieldSource,
  type ConfigFileLoadResult,
  type ConfigFileWriteResult,
  type ConfigRecallMode,
  type ConfigRestartTarget,
  type ConfigSidecarMode,
  type ConfigValidationIssue,
  type EmbeddingConfigFileSection,
  type LiteMemConfigFile,
  type MaskedEmbeddingConfigFileSection,
  type MaskedLiteMemConfigFile,
  type ResolveConfigOptions,
  type ResolvedAdapterConfigWithSources,
  type ResolvedAdapterEffectiveConfig,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Constants & Errors
// ---------------------------------------------------------------------------

export const CONFIG_SCHEMA_VERSION = 1;
export const EMPTY_CONFIG_ETAG = "empty";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const MAX_CONSOLIDATE_TIMEOUT_MS = 600_000;
export const MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS = 365 * 24 * 3_600_000; // 31_536_000_000
export const MAX_CODEX_IDLE_EXIT_MS = 2_147_483_647;

export class ConfigValidationError extends Error {
  readonly code = "CONFIG_INVALID" as const;
  readonly issues: ConfigValidationIssue[];

  constructor(issues: ConfigValidationIssue[], message?: string) {
    const summary =
      message ??
      (issues.length > 0
        ? `Invalid LiteMem configuration: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`
        : "Invalid LiteMem configuration");
    super(summary);
    this.name = "ConfigValidationError";
    this.issues = issues;
  }
}

export class ConfigConflictError extends Error {
  readonly code = "CONFIG_CONFLICT" as const;
  readonly expectedEtag: string;
  readonly actualEtag: string;

  constructor(expectedEtag: string, actualEtag: string) {
    super(
      `Configuration file changed concurrently (expected etag ${expectedEtag}, actual ${actualEtag}).`,
    );
    this.name = "ConfigConflictError";
    this.expectedEtag = expectedEtag;
    this.actualEtag = actualEtag;
  }
}

function extractSafeTomlParseSummary(cause: unknown): {
  line?: number;
  column?: number;
  summary: string;
} {
  if (cause instanceof TomlError) {
    const line =
      typeof cause.line === "number" && Number.isInteger(cause.line) && cause.line >= 1
        ? cause.line
        : undefined;
    const column =
      typeof cause.column === "number" && Number.isInteger(cause.column) && cause.column >= 1
        ? cause.column
        : undefined;
    const location =
      line !== undefined && column !== undefined
        ? `at line ${line}, column ${column}`
        : line !== undefined
          ? `at line ${line}`
          : "";
    return {
      line,
      column,
      summary: location ? `Invalid TOML syntax ${location}` : "Invalid TOML syntax",
    };
  }
  if (cause instanceof Error && cause.message === "expected a regular file") {
    return { summary: "expected a regular file" };
  }
  return { summary: "Invalid TOML syntax" };
}

export class ConfigParseError extends Error {
  readonly code = "CONFIG_PARSE_ERROR" as const;
  readonly filePath: string;
  readonly line?: number;
  readonly column?: number;

  constructor(filePath: string, cause: unknown) {
    const safe = extractSafeTomlParseSummary(cause);
    super(`Failed to parse TOML configuration at ${filePath}: ${safe.summary}`);
    this.name = "ConfigParseError";
    this.filePath = filePath;
    if (safe.line !== undefined) this.line = safe.line;
    if (safe.column !== undefined) this.column = safe.column;
    // Intentionally do NOT attach the raw TomlError as `this.cause`: smol-toml's
    // TomlError.message and .codeblock embed adjacent source lines from config.toml
    // (which can contain plaintext `api_key = "..."`).
  }
}

// ---------------------------------------------------------------------------
// Path Resolution & Test Isolation
// ---------------------------------------------------------------------------

export function expandHomePath(rawPath: string, homeDir: string = os.homedir()): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export function isTestEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  execArgv?: readonly string[],
): boolean {
  if (execArgv !== undefined) {
    return Boolean(env["NODE_TEST_CONTEXT"]) || execArgv.includes("--test");
  }
  return (
    Boolean(env["NODE_TEST_CONTEXT"]) ||
    Boolean(process.env["NODE_TEST_CONTEXT"]) ||
    process.execArgv.includes("--test")
  );
}

export function getDefaultConfigPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".litemem", "config.toml");
}

export interface ResolvedConfigPathInfo {
  path: string;
  explicit: boolean;
  skippedByTestIsolation: boolean;
}

export function resolveConfigPath(options?: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  allowDefaultInTests?: boolean;
  execArgv?: readonly string[];
}): ResolvedConfigPathInfo {
  const env = options?.env ?? process.env;
  const execArgv = options?.execArgv;

  const explicitArg = options?.configPath?.trim();
  if (explicitArg && explicitArg.length > 0) {
    return {
      path: path.resolve(expandHomePath(explicitArg)),
      explicit: true,
      skippedByTestIsolation: false,
    };
  }

  const envPath = env["LITEMEM_CONFIG_PATH"]?.trim();
  if (envPath && envPath.length > 0) {
    return {
      path: path.resolve(expandHomePath(envPath)),
      explicit: true,
      skippedByTestIsolation: false,
    };
  }

  const skippedByTestIsolation =
    !options?.allowDefaultInTests && isTestEnvironment(env, execArgv);
  return {
    path: getDefaultConfigPath(),
    explicit: false,
    skippedByTestIsolation,
  };
}

export function computeConfigEtag(raw: string | Buffer | null): string {
  if (raw === null) return EMPTY_CONFIG_ETAG;
  return `sha256:${createHash("sha256").update(raw).digest("hex")}`;
}

// ---------------------------------------------------------------------------
// Secret Masking & API Key Resolution
// ---------------------------------------------------------------------------

export function maskSecret(secret: string): string {
  if (!secret || secret.length === 0) return "";
  if (secret.length < 10) return "****";
  if (secret.startsWith("sk-")) {
    return `sk-****${secret.slice(-4)}`;
  }
  if (secret.length >= 12) {
    return `${secret.slice(0, 3)}****${secret.slice(-4)}`;
  }
  return "****";
}

export function maskConfigFile(config: LiteMemConfigFile): MaskedLiteMemConfigFile {
  const cloned = structuredClone(config) as Record<string, unknown>;
  const rawEmb = config.embedding;
  if (rawEmb && typeof rawEmb === "object") {
    const maskedEmb: MaskedEmbeddingConfigFileSection = {};
    if (rawEmb.enabled !== undefined) maskedEmb.enabled = rawEmb.enabled;
    if (rawEmb.base_url !== undefined) maskedEmb.base_url = rawEmb.base_url;
    if (rawEmb.model !== undefined) maskedEmb.model = rawEmb.model;
    if (rawEmb.api_key !== undefined) {
      maskedEmb.api_key_configured = rawEmb.api_key.length > 0;
      maskedEmb.api_key_masked = maskSecret(rawEmb.api_key);
    }
    if (rawEmb.api_key_env !== undefined) maskedEmb.api_key_env = rawEmb.api_key_env;
    if (rawEmb.timeout_ms !== undefined) maskedEmb.timeout_ms = rawEmb.timeout_ms;
    if (rawEmb.batch_size !== undefined) maskedEmb.batch_size = rawEmb.batch_size;
    if (rawEmb.query_instruction !== undefined) {
      maskedEmb.query_instruction = rawEmb.query_instruction;
    }
    cloned["embedding"] = maskedEmb;
  }
  return cloned as MaskedLiteMemConfigFile;
}

/**
 * Resolve `embedding.api_key` following strict precedence and explicit-empty protection:
 * 1. CLI / plugin explicit override
 * 2. `env.LITEMEM_EMBEDDING_API_KEY` (even when `""`, does NOT fall back to `OPENAI_API_KEY`)
 * 3. `file.embedding.api_key_env` pointing to `env[varName]` (if configured, never falls back to `OPENAI_API_KEY`)
 * 4. `file.embedding.api_key` (even when `""`, does NOT fall back to `OPENAI_API_KEY`)
 * 5. `file.embedding.api_key_env === ""` explicit blank (does NOT fall back to `OPENAI_API_KEY`)
 * 6. `env.OPENAI_API_KEY`
 * 7. `""` (default)
 */
export function resolveEmbeddingApiKey(params: {
  cliApiKey?: string;
  env?: NodeJS.ProcessEnv;
  fileEmbedding?: EmbeddingConfigFileSection;
  overrideSourceKind?: "cli" | "plugin";
}): ApiKeyResolution {
  const env = params.env ?? process.env;
  const overrideSource = params.overrideSourceKind ?? "cli";
  const fileEmb = params.fileEmbedding;

  if (params.cliApiKey !== undefined) {
    return {
      value: params.cliApiKey,
      source: overrideSource,
      configured: params.cliApiKey.length > 0,
      masked: maskSecret(params.cliApiKey),
    };
  }

  const envPrimary = env["LITEMEM_EMBEDDING_API_KEY"];
  if (envPrimary !== undefined) {
    return {
      value: envPrimary,
      source: "env",
      envVar: "LITEMEM_EMBEDDING_API_KEY",
      configured: envPrimary.length > 0,
      masked: maskSecret(envPrimary),
    };
  }

  const keyEnvName = fileEmb?.api_key_env?.trim();
  if (keyEnvName && keyEnvName.length > 0) {
    const referencedValue = env[keyEnvName];
    if (referencedValue !== undefined) {
      return {
        value: referencedValue,
        source: "env",
        envVar: keyEnvName,
        configured: referencedValue.length > 0,
        masked: maskSecret(referencedValue),
      };
    }
    if (fileEmb?.api_key !== undefined) {
      return {
        value: fileEmb.api_key,
        source: "file",
        configured: fileEmb.api_key.length > 0,
        masked: maskSecret(fileEmb.api_key),
      };
    }
    return {
      value: "",
      source: "file",
      envVar: keyEnvName,
      configured: false,
      masked: "",
    };
  }

  if (fileEmb?.api_key !== undefined) {
    return {
      value: fileEmb.api_key,
      source: "file",
      configured: fileEmb.api_key.length > 0,
      masked: maskSecret(fileEmb.api_key),
    };
  }

  if (fileEmb?.api_key_env === "") {
    return {
      value: "",
      source: "file",
      configured: false,
      masked: "",
    };
  }

  const envOpenAI = env["OPENAI_API_KEY"];
  if (envOpenAI !== undefined) {
    return {
      value: envOpenAI,
      source: "env",
      envVar: "OPENAI_API_KEY",
      configured: envOpenAI.length > 0,
      masked: maskSecret(envOpenAI),
    };
  }

  return {
    value: "",
    source: "default",
    configured: false,
    masked: "",
  };
}

// ---------------------------------------------------------------------------
// Declarative Schema Registry
// ---------------------------------------------------------------------------

export type ConfigFieldKind =
  | "string"
  | "int"
  | "number"
  | "boolean"
  | "string[]"
  | "enum"
  | "url";

export interface ConfigFieldDescriptor {
  readonly path: string;
  readonly kind: ConfigFieldKind;
  readonly allowEmpty?: boolean;
  readonly envVarNameOnly?: boolean;
  readonly enumValues?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly exclusiveMin?: number;
  readonly exclusiveMax?: number;
  readonly nonEmptyItems?: boolean;
  readonly isPath?: boolean;
  readonly sensitive?: boolean;
  readonly envVar?: string;
  readonly hotReloadCore: boolean;
  readonly restartTargets: readonly ConfigRestartTarget[];
  readonly mayTriggerReindex?: boolean;
  readonly adapterOverridable?: boolean;
  readonly codexOnly?: boolean;
}

const FIELD_LIST: readonly ConfigFieldDescriptor[] = [
  // Top-level
  {
    path: "schema_version",
    kind: "int",
    min: CONFIG_SCHEMA_VERSION,
    max: CONFIG_SCHEMA_VERSION,
    hotReloadCore: false,
    restartTargets: [],
  },

  // [server]
  {
    path: "server.host",
    kind: "string",
    envVar: "LITEMEM_HOST",
    hotReloadCore: false,
    restartTargets: ["core"],
  },
  {
    path: "server.port",
    kind: "int",
    min: 0,
    max: 65535,
    envVar: "LITEMEM_PORT",
    hotReloadCore: false,
    restartTargets: ["core"],
  },
  {
    path: "server.url",
    kind: "url",
    envVar: "LITEMEM_URL",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "server.max_body_bytes",
    kind: "int",
    min: 1024,
    envVar: "LITEMEM_MAX_BODY_BYTES",
    hotReloadCore: true,
    restartTargets: ["codex"],
  },

  // [storage]
  {
    path: "storage.db_path",
    kind: "string",
    isPath: true,
    envVar: "LITEMEM_DB_PATH",
    hotReloadCore: false,
    restartTargets: ["core"],
  },
  {
    path: "storage.skill_assets_dir",
    kind: "string",
    isPath: true,
    envVar: "LITEMEM_SKILL_ASSETS_DIR",
    hotReloadCore: true,
    restartTargets: ["dsh", "codex"],
  },

  // [embedding]
  {
    path: "embedding.enabled",
    kind: "boolean",
    envVar: "LITEMEM_EMBEDDING_ENABLED",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "embedding.base_url",
    kind: "url",
    envVar: "LITEMEM_EMBEDDING_URL",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "embedding.model",
    kind: "string",
    envVar: "LITEMEM_EMBEDDING_MODEL",
    hotReloadCore: true,
    restartTargets: [],
    mayTriggerReindex: true,
  },
  {
    path: "embedding.api_key",
    kind: "string",
    allowEmpty: true,
    sensitive: true,
    envVar: "LITEMEM_EMBEDDING_API_KEY",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "embedding.api_key_env",
    kind: "string",
    allowEmpty: true,
    envVarNameOnly: true,
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "embedding.timeout_ms",
    kind: "int",
    min: 100,
    envVar: "LITEMEM_EMBEDDING_TIMEOUT_MS",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "embedding.batch_size",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_EMBEDDING_BATCH_SIZE",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "embedding.query_instruction",
    kind: "string",
    allowEmpty: true,
    envVar: "LITEMEM_EMBEDDING_QUERY_INSTRUCTION",
    hotReloadCore: true,
    restartTargets: [],
  },

  // [workspace]
  {
    path: "workspace.read_only_dirs",
    kind: "string[]",
    nonEmptyItems: true,
    isPath: true,
    envVar: "LITEMEM_READ_ONLY_DIRS",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },

  // [recall]
  {
    path: "recall.mode",
    kind: "enum",
    enumValues: CONFIG_RECALL_MODES,
    envVar: "LITEMEM_RECALL_MODE",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "recall.limit",
    kind: "int",
    min: 1,
    hotReloadCore: true,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "recall.gate_candidate_limit",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_RECALL_GATE_CANDIDATE_LIMIT",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "recall.gate_timeout_ms",
    kind: "int",
    min: 100,
    envVar: "LITEMEM_RECALL_GATE_TIMEOUT_MS",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "recall.gate_provider",
    kind: "string",
    envVar: "LITEMEM_RECALL_GATE_PROVIDER",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "recall.gate_model",
    kind: "string",
    envVar: "LITEMEM_RECALL_GATE_MODEL",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "recall.gate_reasoning_effort",
    kind: "string",
    envVar: "LITEMEM_RECALL_GATE_REASONING_EFFORT",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },

  // [recall.heuristic]
  {
    path: "recall.heuristic.consensus_min_vec",
    kind: "number",
    min: 0,
    max: 1,
    envVar: "LITEMEM_RECALL_CONSENSUS_VEC",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "recall.heuristic.strong_vec_threshold",
    kind: "number",
    min: 0,
    max: 1,
    envVar: "LITEMEM_RECALL_STRONG_VEC",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "recall.heuristic.strong_bm25_threshold",
    kind: "number",
    min: 0,
    envVar: "LITEMEM_RECALL_STRONG_BM25",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "recall.heuristic.title_keyword_min_coverage",
    kind: "number",
    min: 0,
    max: 1,
    envVar: "LITEMEM_RECALL_TITLE_COVERAGE",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "recall.heuristic.cross_repo_consensus_min_vec",
    kind: "number",
    min: 0,
    max: 1,
    envVar: "LITEMEM_RECALL_CROSS_REPO_CONSENSUS_VEC",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "recall.heuristic.cross_repo_strong_vec_threshold",
    kind: "number",
    min: 0,
    max: 1,
    envVar: "LITEMEM_RECALL_CROSS_REPO_STRONG_VEC",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "recall.heuristic.cross_repo_strong_bm25_threshold",
    kind: "number",
    min: 0,
    envVar: "LITEMEM_RECALL_CROSS_REPO_STRONG_BM25",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "recall.heuristic.cross_repo_title_keyword_min_coverage",
    kind: "number",
    min: 0,
    max: 1,
    envVar: "LITEMEM_RECALL_CROSS_REPO_TITLE_COVERAGE",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "recall.heuristic.embedding_timeout_ms",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_RECALL_EMBEDDING_TIMEOUT_MS",
    hotReloadCore: true,
    restartTargets: [],
  },

  // [reminder]
  {
    path: "reminder.enabled",
    kind: "boolean",
    envVar: "LITEMEM_REMINDER_ENABLED",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "reminder.timeout_ms",
    kind: "int",
    min: 100,
    envVar: "LITEMEM_REMINDER_TIMEOUT_MS",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "reminder.max_continuations",
    kind: "int",
    min: 0,
    envVar: "LITEMEM_REMINDER_MAX_CONTINUATIONS",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },

  // [sidecar]
  {
    path: "sidecar.mode",
    kind: "enum",
    enumValues: CONFIG_SIDECAR_MODES,
    envVar: "LITEMEM_SIDECAR_MODE",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "sidecar.parallel_shadow_model_patterns",
    kind: "string[]",
    nonEmptyItems: true,
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "sidecar.shadow_provider",
    kind: "string",
    envVar: "LITEMEM_SHADOW_PROVIDER",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "sidecar.shadow_model",
    kind: "string",
    envVar: "LITEMEM_SHADOW_MODEL",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "sidecar.shadow_reasoning_effort",
    kind: "string",
    envVar: "LITEMEM_SHADOW_REASONING_EFFORT",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "sidecar.shadow_max_context_tokens",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_SHADOW_MAX_CONTEXT_TOKENS",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "sidecar.compaction_trigger_ratio",
    kind: "number",
    exclusiveMin: 0,
    exclusiveMax: 1,
    envVar: "LITEMEM_SHADOW_COMPACTION_TRIGGER_RATIO",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "sidecar.compaction_target_ratio",
    kind: "number",
    exclusiveMin: 0,
    exclusiveMax: 1,
    envVar: "LITEMEM_SHADOW_COMPACTION_TARGET_RATIO",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },

  // [consolidator]
  {
    path: "consolidator.enabled",
    kind: "boolean",
    envVar: "LITEMEM_AUTO_CONSOLIDATION",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "consolidator.state_path",
    kind: "string",
    allowEmpty: true,
    isPath: true,
    envVar: "LITEMEM_CONSOLIDATOR_STATE_PATH",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "consolidator.write_threshold",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_CONSOLIDATE_WRITE_THRESHOLD",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "consolidator.min_interval_ms",
    kind: "int",
    min: 0,
    envVar: "LITEMEM_CONSOLIDATE_MIN_INTERVAL_MS",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "consolidator.weekly_interval_ms",
    kind: "int",
    min: 0,
    envVar: "LITEMEM_CONSOLIDATE_WEEKLY_INTERVAL_MS",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "consolidator.max_clusters",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_CONSOLIDATE_MAX_CLUSTERS",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "consolidator.max_writes",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_CONSOLIDATE_MAX_WRITES",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "consolidator.max_deletes",
    kind: "int",
    min: 0,
    envVar: "LITEMEM_CONSOLIDATE_MAX_DELETES",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "consolidator.timeout_ms",
    kind: "int",
    min: 1,
    max: MAX_CONSOLIDATE_TIMEOUT_MS,
    envVar: "LITEMEM_CONSOLIDATE_TIMEOUT_MS",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "consolidator.review_cooldown_ms",
    kind: "int",
    min: 0,
    max: MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS,
    envVar: "LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },

  // [session_search]
  {
    path: "session_search.enabled",
    kind: "boolean",
    envVar: "LITEMEM_SESSION_SEARCH_ENABLED",
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "session_search.sessions_dir",
    kind: "string",
    isPath: true,
    envVar: "LITEMEM_DSH_SESSIONS_DIR",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "session_search.db_path",
    kind: "string",
    isPath: true,
    envVar: "LITEMEM_SESSION_SEARCH_DB_PATH",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "session_search.default_max_tokens",
    kind: "int",
    min: 256,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "session_search.sync_budget_ms",
    kind: "int",
    min: 0,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },

  // [bootstrap]
  {
    path: "bootstrap.max_tokens",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_BOOTSTRAP_MAX_TOKENS",
    hotReloadCore: true,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "bootstrap.title_map_limit",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_BOOTSTRAP_TITLE_MAP_LIMIT",
    hotReloadCore: true,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "bootstrap.title_map_reserved_tokens",
    kind: "int",
    min: 0,
    hotReloadCore: true,
    restartTargets: [],
  },

  // [retrieval]
  {
    path: "retrieval.rrf_k",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_RRF_K",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "retrieval.bm25_topk",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_BM25_TOPK",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "retrieval.vec_topk",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_VEC_TOPK",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "retrieval.scope_boost",
    kind: "number",
    exclusiveMin: 0,
    envVar: "LITEMEM_SCOPE_BOOST",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "retrieval.other_repo_boost",
    kind: "number",
    exclusiveMin: 0,
    envVar: "LITEMEM_OTHER_REPO_BOOST",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "retrieval.default_search_limit",
    kind: "int",
    min: 1,
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "retrieval.max_query_tokens",
    kind: "int",
    min: 1,
    hotReloadCore: true,
    restartTargets: [],
  },

  // [conflict_guard]
  {
    path: "conflict_guard.cosine_threshold",
    kind: "number",
    min: 0,
    max: 1,
    envVar: "LITEMEM_CONFLICT_COSINE",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "conflict_guard.lexical_overlap_threshold",
    kind: "number",
    min: 0,
    max: 1,
    envVar: "LITEMEM_CONFLICT_LEXICAL",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "conflict_guard.title_overlap_threshold",
    kind: "number",
    min: 0,
    max: 1,
    envVar: "LITEMEM_CONFLICT_TITLE",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "conflict_guard.max_similar",
    kind: "int",
    min: 1,
    hotReloadCore: true,
    restartTargets: [],
  },

  // [d2d_calibration]
  {
    path: "d2d_calibration.mode",
    kind: "enum",
    enumValues: D2D_CALIBRATION_MODES,
    envVar: "LITEMEM_D2D_CALIBRATION_MODE",
    hotReloadCore: true,
    restartTargets: [],
  },

  // [doctor]
  {
    path: "doctor.stale_fact_days",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_CONSOLIDATE_STALE_FACT_DAYS",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "doctor.near_duplicate_cosine",
    kind: "number",
    min: 0,
    max: 1,
    envVar: "LITEMEM_CONSOLIDATE_NEAR_DUP_COSINE",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "doctor.skill_promote_cosine",
    kind: "number",
    min: 0,
    max: 1,
    envVar: "LITEMEM_CONSOLIDATE_SKILL_PROMOTE_COSINE",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "doctor.skill_absorb_cosine",
    kind: "number",
    min: 0,
    max: 1,
    envVar: "LITEMEM_CONSOLIDATE_SKILL_ABSORB_COSINE",
    hotReloadCore: true,
    restartTargets: [],
  },
  {
    path: "doctor.usage_flush_interval_ms",
    kind: "int",
    min: 1,
    envVar: "LITEMEM_USAGE_FLUSH_INTERVAL_MS",
    hotReloadCore: true,
    restartTargets: [],
  },

  // [watcher]
  {
    path: "watcher.step_interval",
    kind: "int",
    min: 1,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "watcher.max_rounds",
    kind: "int",
    min: 1,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "watcher.max_selected",
    kind: "int",
    min: 1,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "watcher.timeout_ms",
    kind: "int",
    min: 100,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },

  // [extractor]
  {
    path: "extractor.max_rounds",
    kind: "int",
    min: 1,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "extractor.timeout_ms",
    kind: "int",
    min: 100,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "extractor.writer_lease_ttl_ms",
    kind: "int",
    min: 1000,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "extractor.writer_lease_wait_ms",
    kind: "int",
    min: 0,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "extractor.throttle_user_turns",
    kind: "int",
    min: 1,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "extractor.idle_flush_ms",
    kind: "int",
    min: 0,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },

  // [client]
  {
    path: "client.http_timeout_ms",
    kind: "int",
    min: 100,
    hotReloadCore: false,
    restartTargets: ["dsh", "codex"],
    adapterOverridable: true,
  },
  {
    path: "client.skip_subagent_sessions",
    kind: "boolean",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
  {
    path: "client.activity_store_path",
    kind: "string",
    allowEmpty: true,
    isPath: true,
    envVar: "LITEMEM_ACTIVITY_STORE_PATH",
    hotReloadCore: false,
    restartTargets: ["dsh"],
    adapterOverridable: true,
  },
] as const;

const CODEX_IDLE_EXIT_DESCRIPTOR: ConfigFieldDescriptor = {
  path: "adapters.codex.idle_exit_ms",
  kind: "int",
  min: 1,
  max: MAX_CODEX_IDLE_EXIT_MS,
  envVar: "LITEMEM_CODEX_IDLE_MS",
  hotReloadCore: false,
  restartTargets: ["codex"],
  codexOnly: true,
};

export const CONFIG_FIELD_DESCRIPTORS: ReadonlyMap<string, ConfigFieldDescriptor> = new Map(
  FIELD_LIST.map((desc) => [desc.path, desc]),
);

// Build a tree of allowed keys so strict validation knows every legal section & field.
interface SchemaTreeNode {
  readonly leaf?: ConfigFieldDescriptor;
  readonly children?: Map<string, SchemaTreeNode>;
}

function addTreeLeaf(root: Map<string, SchemaTreeNode>, dotPath: string, desc: ConfigFieldDescriptor): void {
  const parts = dotPath.split(".");
  let cursor = root;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    if (i === parts.length - 1) {
      cursor.set(seg, { leaf: desc });
    } else {
      let next = cursor.get(seg);
      if (!next) {
        next = { children: new Map() };
        cursor.set(seg, next);
      }
      cursor = next.children!;
    }
  }
}

function buildRootSchemaTree(): Map<string, SchemaTreeNode> {
  const root = new Map<string, SchemaTreeNode>();
  for (const desc of FIELD_LIST) {
    addTreeLeaf(root, desc.path, desc);
  }
  for (const adapter of CONFIG_ADAPTER_NAMES) {
    for (const desc of FIELD_LIST) {
      if (!desc.adapterOverridable) continue;
      addTreeLeaf(root, `adapters.${adapter}.${desc.path}`, {
        ...desc,
        path: `adapters.${adapter}.${desc.path}`,
        hotReloadCore: false,
        restartTargets: desc.restartTargets.includes(adapter) ? [adapter] : [],
      });
    }
  }
  addTreeLeaf(root, CODEX_IDLE_EXIT_DESCRIPTOR.path, CODEX_IDLE_EXIT_DESCRIPTOR);
  return root;
}

const ROOT_SCHEMA_TREE = buildRootSchemaTree();

export function getConfigFieldDescriptor(dotPath: string): ConfigFieldDescriptor | undefined {
  const direct = CONFIG_FIELD_DESCRIPTORS.get(dotPath);
  if (direct) return direct;
  if (dotPath === CODEX_IDLE_EXIT_DESCRIPTOR.path) return CODEX_IDLE_EXIT_DESCRIPTOR;

  const parts = dotPath.split(".");
  if (parts.length < 3 || parts[0] !== "adapters") return undefined;
  const adapter = parts[1];
  if (adapter !== "dsh" && adapter !== "codex") return undefined;
  const subPath = parts.slice(2).join(".");
  const base = CONFIG_FIELD_DESCRIPTORS.get(subPath);
  if (!base || !base.adapterOverridable) return undefined;
  return {
    ...base,
    path: dotPath,
    hotReloadCore: false,
    restartTargets: base.restartTargets.includes(adapter) ? [adapter] : [],
  };
}

// ---------------------------------------------------------------------------
// Strict Schema Validation
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function validateLeafValue(
  desc: ConfigFieldDescriptor,
  value: unknown,
  pathStr: string,
  issues: ConfigValidationIssue[],
): unknown {
  switch (desc.kind) {
    case "boolean": {
      if (typeof value !== "boolean") {
        issues.push({ path: pathStr, message: "must be a boolean" });
        return undefined;
      }
      return value;
    }

    case "int": {
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
        issues.push({ path: pathStr, message: "must be an integer" });
        return undefined;
      }
      if (desc.min !== undefined && value < desc.min) {
        issues.push({ path: pathStr, message: `must be >= ${desc.min}` });
        return undefined;
      }
      if (desc.max !== undefined && value > desc.max) {
        issues.push({ path: pathStr, message: `must be <= ${desc.max}` });
        return undefined;
      }
      return value;
    }

    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        issues.push({ path: pathStr, message: "must be a finite number" });
        return undefined;
      }
      if (desc.min !== undefined && value < desc.min) {
        issues.push({ path: pathStr, message: `must be >= ${desc.min}` });
        return undefined;
      }
      if (desc.max !== undefined && value > desc.max) {
        issues.push({ path: pathStr, message: `must be <= ${desc.max}` });
        return undefined;
      }
      if (desc.exclusiveMin !== undefined && value <= desc.exclusiveMin) {
        issues.push({ path: pathStr, message: `must be > ${desc.exclusiveMin}` });
        return undefined;
      }
      if (desc.exclusiveMax !== undefined && value >= desc.exclusiveMax) {
        issues.push({ path: pathStr, message: `must be < ${desc.exclusiveMax}` });
        return undefined;
      }
      return value;
    }

    case "string": {
      if (typeof value !== "string") {
        issues.push({ path: pathStr, message: "must be a string" });
        return undefined;
      }
      if (!desc.allowEmpty && value.trim().length === 0) {
        issues.push({ path: pathStr, message: "must be a non-empty string" });
        return undefined;
      }
      if (desc.envVarNameOnly && value.length > 0 && !ENV_VAR_NAME_RE.test(value)) {
        issues.push({
          path: pathStr,
          message: "must be a valid environment variable name (e.g. OPENAI_API_KEY) or empty string",
        });
        return undefined;
      }
      return value;
    }

    case "url": {
      if (typeof value !== "string" || !isValidHttpUrl(value.trim())) {
        issues.push({ path: pathStr, message: "must be a valid http(s) URL" });
        return undefined;
      }
      return value.trim();
    }

    case "enum": {
      if (typeof value !== "string" || !desc.enumValues?.includes(value)) {
        issues.push({
          path: pathStr,
          message: `must be one of: ${(desc.enumValues ?? []).join(", ")}`,
        });
        return undefined;
      }
      return value;
    }

    case "string[]": {
      if (!Array.isArray(value)) {
        issues.push({ path: pathStr, message: "must be an array of strings" });
        return undefined;
      }
      const out: string[] = [];
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (typeof item !== "string") {
          issues.push({ path: `${pathStr}[${i}]`, message: "must be a string" });
          continue;
        }
        if (desc.nonEmptyItems && item.trim().length === 0) {
          issues.push({ path: `${pathStr}[${i}]`, message: "must be a non-empty string" });
          continue;
        }
        out.push(item);
      }
      return out;
    }
  }
}

function validateNode(
  raw: Record<string, unknown>,
  tree: Map<string, SchemaTreeNode>,
  prefix: string,
  issues: ConfigValidationIssue[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    const pathStr = prefix ? `${prefix}.${key}` : key;
    if (FORBIDDEN_KEYS.has(key)) {
      issues.push({ path: pathStr, message: "forbidden key" });
      continue;
    }
    const val = raw[key];
    if (val === undefined) continue;

    const schemaNode = tree.get(key);
    if (!schemaNode) {
      issues.push({ path: pathStr, message: "unknown configuration key" });
      continue;
    }

    if (schemaNode.leaf) {
      const validated = validateLeafValue(schemaNode.leaf, val, pathStr, issues);
      if (validated !== undefined) {
        out[key] = validated;
      }
    } else if (schemaNode.children) {
      if (!isPlainRecord(val)) {
        issues.push({ path: pathStr, message: "must be a table/object" });
        continue;
      }
      const childOut = validateNode(val, schemaNode.children, pathStr, issues);
      if (Object.keys(childOut).length > 0) {
        out[key] = childOut;
      }
    }
  }
  return out;
}

export function validateConfigFileObject(raw: unknown): LiteMemConfigFile {
  if (!isPlainRecord(raw)) {
    throw new ConfigValidationError([{ path: "$", message: "configuration root must be an object" }]);
  }
  const issues: ConfigValidationIssue[] = [];
  const validated = validateNode(raw, ROOT_SCHEMA_TREE, "", issues);
  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }
  return validated as LiteMemConfigFile;
}

export function parseConfigValueForPath(dotPath: string, rawString: string): unknown {
  const desc = getConfigFieldDescriptor(dotPath);
  if (!desc) {
    throw new ConfigValidationError([{ path: dotPath, message: "unknown configuration key" }]);
  }

  const trimmed = rawString.trim();
  let candidate: unknown;

  switch (desc.kind) {
    case "boolean": {
      const lowered = trimmed.toLowerCase();
      if (lowered === "true" || lowered === "1" || lowered === "yes" || lowered === "on") {
        candidate = true;
      } else if (lowered === "false" || lowered === "0" || lowered === "no" || lowered === "off") {
        candidate = false;
      } else {
        throw new ConfigValidationError([
          { path: dotPath, message: `invalid boolean value: ${JSON.stringify(rawString)}` },
        ]);
      }
      break;
    }
    case "int": {
      if (trimmed.length === 0 || !/^-?\d+$/.test(trimmed)) {
        throw new ConfigValidationError([
          { path: dotPath, message: `must be an integer (got ${JSON.stringify(rawString)})` },
        ]);
      }
      candidate = Number(trimmed);
      break;
    }
    case "number": {
      if (trimmed.length === 0) {
        throw new ConfigValidationError([{ path: dotPath, message: "must be a finite number" }]);
      }
      candidate = Number(trimmed);
      break;
    }
    case "string[]": {
      if (trimmed.length === 0) {
        candidate = [];
      } else if (trimmed.startsWith("[")) {
        try {
          candidate = JSON.parse(trimmed);
        } catch {
          throw new ConfigValidationError([
            { path: dotPath, message: "invalid JSON array syntax" },
          ]);
        }
      } else {
        candidate = trimmed
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
      }
      break;
    }
    case "string":
    case "enum":
    case "url": {
      candidate = rawString;
      break;
    }
  }

  const issues: ConfigValidationIssue[] = [];
  const validated = validateLeafValue(desc, candidate, dotPath, issues);
  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }
  return validated;
}

// ---------------------------------------------------------------------------
// Sparse Pruning, Dot-Path Access, Patching, & Change Effects
// ---------------------------------------------------------------------------

function pruneObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const val = obj[key];
    if (val === undefined) continue;
    if (isPlainRecord(val)) {
      const prunedChild = pruneObject(val);
      if (Object.keys(prunedChild).length > 0) {
        out[key] = prunedChild;
      }
    } else {
      out[key] = Array.isArray(val) ? [...val] : val;
    }
  }
  return out;
}

export function pruneSparseConfig(config: LiteMemConfigFile): LiteMemConfigFile {
  return pruneObject(config as Record<string, unknown>) as LiteMemConfigFile;
}

function splitAndCheckDotPath(dotPath: string): string[] {
  const parts = dotPath.split(".");
  if (parts.length === 0 || parts.some((p) => p.length === 0 || FORBIDDEN_KEYS.has(p))) {
    throw new ConfigValidationError([{ path: dotPath, message: "invalid configuration path" }]);
  }
  return parts;
}

export function getConfigValueByPath(obj: unknown, dotPath: string): unknown {
  const parts = splitAndCheckDotPath(dotPath);
  let cursor: unknown = obj;
  for (const part of parts) {
    if (!isPlainRecord(cursor) || !Object.hasOwn(cursor, part)) {
      return undefined;
    }
    cursor = cursor[part];
  }
  return cursor;
}

export function setConfigValueByPath(
  config: LiteMemConfigFile,
  dotPath: string,
  value: unknown,
): LiteMemConfigFile {
  const desc = getConfigFieldDescriptor(dotPath);
  if (!desc) {
    throw new ConfigValidationError([{ path: dotPath, message: "unknown configuration key" }]);
  }
  const cloned = structuredClone(config) as Record<string, unknown>;
  const parts = splitAndCheckDotPath(dotPath);
  let cursor = cloned;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    const existing = cursor[part];
    if (!isPlainRecord(existing)) {
      const fresh: Record<string, unknown> = {};
      cursor[part] = fresh;
      cursor = fresh;
    } else {
      cursor = existing;
    }
  }
  cursor[parts[parts.length - 1]!] = value;
  return validateConfigFileObject(cloned);
}

export function unsetConfigValueByPath(
  config: LiteMemConfigFile,
  dotPath: string,
): LiteMemConfigFile {
  const desc = getConfigFieldDescriptor(dotPath);
  if (!desc) {
    throw new ConfigValidationError([{ path: dotPath, message: "unknown configuration key" }]);
  }
  const cloned = structuredClone(config) as Record<string, unknown>;
  const parts = splitAndCheckDotPath(dotPath);
  let cursor: Record<string, unknown> | undefined = cloned;
  for (let i = 0; i < parts.length - 1; i++) {
    const next: unknown = cursor[parts[i]!];
    if (!isPlainRecord(next)) {
      cursor = undefined;
      break;
    }
    cursor = next;
  }
  if (cursor) {
    delete cursor[parts[parts.length - 1]!];
  }
  return pruneSparseConfig(cloned as LiteMemConfigFile);
}

function collectLeafMap(
  obj: Record<string, unknown>,
  prefix: string,
  out: Map<string, unknown>,
): void {
  for (const key of Object.keys(obj)) {
    const pathStr = prefix ? `${prefix}.${key}` : key;
    const val = obj[key];
    if (isPlainRecord(val)) {
      collectLeafMap(val, pathStr, out);
    } else if (val !== undefined) {
      out.set(pathStr, val);
    }
  }
}

function leafValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, idx) => v === b[idx]);
  }
  return false;
}

function applyPatchRecursive(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
  prefix: string,
  issues: ConfigValidationIssue[],
): void {
  for (const key of Object.keys(patch)) {
    const pathStr = prefix ? `${prefix}.${key}` : key;
    if (FORBIDDEN_KEYS.has(key)) {
      issues.push({ path: pathStr, message: "forbidden key" });
      continue;
    }
    const patchVal = patch[key];
    if (patchVal === undefined) continue;
    if (patchVal === null) {
      delete target[key];
      continue;
    }
    if (isPlainRecord(patchVal)) {
      const existing = target[key];
      const childTarget = isPlainRecord(existing) ? existing : {};
      target[key] = childTarget;
      applyPatchRecursive(childTarget, patchVal, pathStr, issues);
    } else {
      target[key] = Array.isArray(patchVal) ? [...patchVal] : patchVal;
    }
  }
}

export function mergeConfigPatch(
  current: LiteMemConfigFile,
  patch?: Record<string, unknown>,
  unset?: readonly string[],
): { config: LiteMemConfigFile; changedPaths: string[] } {
  const cloned = structuredClone(current) as Record<string, unknown>;
  const issues: ConfigValidationIssue[] = [];

  if (patch !== undefined) {
    if (!isPlainRecord(patch)) {
      throw new ConfigValidationError([{ path: "patch", message: "patch must be an object" }]);
    }
    applyPatchRecursive(cloned, patch, "", issues);
  }

  if (unset !== undefined) {
    for (const dotPath of unset) {
      if (typeof dotPath !== "string" || !getConfigFieldDescriptor(dotPath)) {
        issues.push({ path: String(dotPath), message: "unknown configuration key in unset" });
        continue;
      }
      const parts = splitAndCheckDotPath(dotPath);
      let cursor: Record<string, unknown> | undefined = cloned;
      for (let i = 0; i < parts.length - 1; i++) {
        const next: unknown = cursor[parts[i]!];
        if (!isPlainRecord(next)) {
          cursor = undefined;
          break;
        }
        cursor = next;
      }
      if (cursor) {
        delete cursor[parts[parts.length - 1]!];
      }
    }
  }

  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }

  const next = validateConfigFileObject(pruneObject(cloned));

  const beforeLeaves = new Map<string, unknown>();
  const afterLeaves = new Map<string, unknown>();
  collectLeafMap(current as Record<string, unknown>, "", beforeLeaves);
  collectLeafMap(next as Record<string, unknown>, "", afterLeaves);

  const allKeys = new Set<string>([...beforeLeaves.keys(), ...afterLeaves.keys()]);
  const changedPaths: string[] = [];
  for (const k of [...allKeys].sort()) {
    if (!leafValuesEqual(beforeLeaves.get(k), afterLeaves.get(k))) {
      changedPaths.push(k);
    }
  }

  return { config: next, changedPaths };
}

export function computeChangeEffects(changedPaths: readonly string[]): ConfigChangeEffects {
  const appliedImmediately: string[] = [];
  const restartSet = new Set<ConfigRestartTarget>();
  const restartFields: Record<string, ConfigRestartTarget[]> = {};
  let mayTriggerReindex = false;

  for (const dotPath of changedPaths) {
    const desc = getConfigFieldDescriptor(dotPath);
    if (!desc) continue;
    if (desc.hotReloadCore) {
      appliedImmediately.push(dotPath);
    }
    if (desc.restartTargets.length > 0) {
      const targets = [...desc.restartTargets];
      restartFields[dotPath] = targets;
      for (const t of targets) restartSet.add(t);
    }
    if (desc.mayTriggerReindex) {
      mayTriggerReindex = true;
    }
  }

  const targetOrder: readonly ConfigRestartTarget[] = ["core", "dsh", "codex"];
  const restartRequired = targetOrder.filter((t) => restartSet.has(t));

  return {
    appliedImmediately,
    restartRequired,
    restartFields,
    mayTriggerReindex,
  };
}

// ---------------------------------------------------------------------------
// TOML Parse / Serialize / Load / Atomic Write / Patch
// ---------------------------------------------------------------------------

export function parseConfigToml(raw: string, filePath = "<memory>"): LiteMemConfigFile {
  let parsed: unknown;
  try {
    parsed = parseToml(raw);
  } catch (err) {
    throw new ConfigParseError(filePath, err);
  }
  return validateConfigFileObject(parsed);
}

export function serializeConfigFile(config: LiteMemConfigFile): string {
  const validated = validateConfigFileObject(config);
  const pruned = pruneSparseConfig(validated);
  if (Object.keys(pruned).length === 0) {
    return "";
  }
  const toml = stringifyToml(pruned as Record<string, unknown>);
  return toml.endsWith("\n") ? toml : `${toml}\n`;
}

function readDiskConfigFile(targetPath: string): {
  exists: boolean;
  raw: string | null;
  etag: string;
  config: LiteMemConfigFile;
} {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!stat) {
    return {
      exists: false,
      raw: null,
      etag: EMPTY_CONFIG_ETAG,
      config: {},
    };
  }
  if (!stat.isFile() && !stat.isSymbolicLink()) {
    throw new ConfigParseError(targetPath, new Error("expected a regular file"));
  }
  const raw = fs.readFileSync(targetPath, "utf8");
  const etag = computeConfigEtag(raw);
  const config = parseConfigToml(raw, targetPath);
  return { exists: true, raw, etag, config };
}

export function loadConfigFile(options?: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  allowDefaultInTests?: boolean;
  execArgv?: readonly string[];
}): ConfigFileLoadResult {
  const resolved = resolveConfigPath(options);
  if (resolved.skippedByTestIsolation) {
    return {
      path: resolved.path,
      exists: false,
      skippedByTestIsolation: true,
      etag: EMPTY_CONFIG_ETAG,
      config: {},
      raw: null,
    };
  }
  const disk = readDiskConfigFile(resolved.path);
  return {
    path: resolved.path,
    exists: disk.exists,
    skippedByTestIsolation: false,
    etag: disk.etag,
    config: disk.config,
    raw: disk.raw,
  };
}

export function readActualConfigFile(options?: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}): ConfigFileLoadResult {
  const resolved = resolveConfigPath({ ...options, allowDefaultInTests: true });
  const disk = readDiskConfigFile(resolved.path);
  return {
    path: resolved.path,
    exists: disk.exists,
    skippedByTestIsolation: false,
    etag: disk.etag,
    config: disk.config,
    raw: disk.raw,
  };
}

const CONFIG_LOCK_TIMEOUT_MS = 5_000;
const CONFIG_LOCK_STALE_MS = 30_000;
const CONFIG_LOCK_DEAD_PID_GRACE_MS = 150;
const CONFIG_LOCK_EMPTY_FILE_STALE_MS = 2_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(delayMs: number): void {
  if (delayMs <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, delayMs);
}

function isProcessDefinitelyDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function tryReclaimStaleLock(lockPath: string, now: number): boolean {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  } catch {
    return false;
  }
  if (!stat) return true;

  let raw = "";
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    return false;
  }

  let parsedPid: number | undefined;
  let parsedCreatedAt: number | undefined;
  if (raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown; createdAt?: unknown };
      if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        parsedPid = parsed.pid;
      }
      if (typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)) {
        parsedCreatedAt = parsed.createdAt;
      }
    } catch {
      // Corrupt or partially written lock file; fall back to mtime staleness below.
    }
  }

  const mtimeAgeMs = now - stat.mtimeMs;
  const createdAgeMs = parsedCreatedAt !== undefined ? now - parsedCreatedAt : mtimeAgeMs;

  if (parsedPid !== undefined) {
    // When a valid positive PID is recorded, NEVER steal the lock on timeout alone
    // while that process is still alive; only reclaim once ESRCH confirms it is dead.
    const isDeadHolder =
      mtimeAgeMs > CONFIG_LOCK_DEAD_PID_GRACE_MS && isProcessDefinitelyDead(parsedPid);
    if (!isDeadHolder) {
      return false;
    }
  } else {
    // No valid PID (corrupt or empty lock file): allow age-based stale reclamation.
    const isExpired = createdAgeMs > CONFIG_LOCK_STALE_MS && mtimeAgeMs > CONFIG_LOCK_STALE_MS;
    const isEmptyStale = raw.trim().length === 0 && mtimeAgeMs > CONFIG_LOCK_EMPTY_FILE_STALE_MS;
    if (!isExpired && !isEmptyStale) {
      return false;
    }
  }

  // Re-verify the file was not already replaced by a fresh live holder before unlinking.
  try {
    const latestStat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!latestStat) return true;
    if (latestStat.ino !== stat.ino || latestStat.mtimeMs !== stat.mtimeMs) {
      return false;
    }
    fs.unlinkSync(lockPath);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function withConfigFileLock<T>(
  targetPath: string,
  fn: () => T,
  lockTimeoutMs: number = CONFIG_LOCK_TIMEOUT_MS,
): T {
  const parentDir = path.dirname(targetPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(parentDir, `.${path.basename(targetPath)}.lock`);
  const token = randomBytes(12).toString("hex");
  const effectiveTimeoutMs =
    Number.isFinite(lockTimeoutMs) && lockTimeoutMs > 0 ? lockTimeoutMs : CONFIG_LOCK_TIMEOUT_MS;
  const deadline = Date.now() + effectiveTimeoutMs;
  let backoffMs = 5;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600,
      );
      try {
        const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }) + "\n";
        fs.writeSync(fd, payload, null, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.chmodSync(lockPath, 0o600);
      } catch {
        // Best-effort permission hardening.
      }
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }
      const now = Date.now();
      if (tryReclaimStaleLock(lockPath, now)) {
        continue;
      }
      if (now >= deadline) {
        const timeoutErr = new Error(
          `Timed out waiting for configuration lock at ${lockPath} after ${effectiveTimeoutMs}ms`,
        ) as NodeJS.ErrnoException;
        timeoutErr.code = "CONFIG_LOCK_TIMEOUT";
        throw timeoutErr;
      }
      const jitter = Math.floor(Math.random() * 5);
      sleepSyncMs(Math.min(backoffMs + jitter, Math.max(1, deadline - now)));
      backoffMs = Math.min(40, backoffMs * 2);
    }
  }

  try {
    return fn();
  } finally {
    try {
      const currentRaw = fs.readFileSync(lockPath, "utf8");
      if (currentRaw.includes(`"token":"${token}"`)) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Lock already removed or unreadable; nothing left to clean up.
    }
  }
}

function writeConfigFileUnlocked(
  config: LiteMemConfigFile,
  targetPath: string,
  options?: {
    expectedEtag?: string;
    ensureSchemaVersion?: boolean;
  },
): ConfigFileWriteResult {
  const toSave: LiteMemConfigFile =
    options?.ensureSchemaVersion && config.schema_version === undefined
      ? { schema_version: CONFIG_SCHEMA_VERSION, ...config }
      : config;
  const validated = validateConfigFileObject(toSave);
  const pruned = pruneSparseConfig(validated);
  const serialized = serializeConfigFile(pruned);

  if (options?.expectedEtag !== undefined) {
    const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
    const currentRaw = stat ? fs.readFileSync(targetPath, "utf8") : null;
    const currentEtag = computeConfigEtag(currentRaw);
    if (options.expectedEtag !== currentEtag) {
      throw new ConfigConflictError(options.expectedEtag, currentEtag);
    }
  }

  const parentDir = path.dirname(targetPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });

  const tmpPath = path.join(
    parentDir,
    `.config.toml.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, serialized, { flag: "wx", mode: 0o600, encoding: "utf8" });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err;
  }

  return {
    path: targetPath,
    etag: computeConfigEtag(serialized),
    config: pruned,
    raw: serialized,
  };
}

export function writeConfigFile(
  config: LiteMemConfigFile,
  options?: {
    configPath?: string;
    env?: NodeJS.ProcessEnv;
    expectedEtag?: string;
    ensureSchemaVersion?: boolean;
    lockTimeoutMs?: number;
  },
): ConfigFileWriteResult {
  // Validate before acquiring the filesystem lock so bad configs fail fast.
  const toSave: LiteMemConfigFile =
    options?.ensureSchemaVersion && config.schema_version === undefined
      ? { schema_version: CONFIG_SCHEMA_VERSION, ...config }
      : config;
  validateConfigFileObject(toSave);

  const resolved = resolveConfigPath({
    configPath: options?.configPath,
    env: options?.env,
    allowDefaultInTests: true,
  });
  return withConfigFileLock(
    resolved.path,
    () =>
      writeConfigFileUnlocked(config, resolved.path, {
        expectedEtag: options?.expectedEtag,
        ensureSchemaVersion: options?.ensureSchemaVersion,
      }),
    options?.lockTimeoutMs,
  );
}

export function patchConfigFile(params: {
  patch?: Record<string, unknown>;
  unset?: readonly string[];
  expectedEtag?: string;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  ensureSchemaVersion?: boolean;
}): ConfigFileWriteResult & {
  previousConfig: LiteMemConfigFile;
  changedPaths: string[];
  effects: ConfigChangeEffects;
} {
  const resolved = resolveConfigPath({
    configPath: params.configPath,
    env: params.env,
    allowDefaultInTests: true,
  });

  return withConfigFileLock(resolved.path, () => {
    const disk = readDiskConfigFile(resolved.path);
    if (params.expectedEtag !== undefined && params.expectedEtag !== disk.etag) {
      throw new ConfigConflictError(params.expectedEtag, disk.etag);
    }

    const { config: nextConfig, changedPaths } = mergeConfigPatch(
      disk.config,
      params.patch,
      params.unset,
    );
    const written = writeConfigFileUnlocked(nextConfig, resolved.path, {
      expectedEtag: disk.etag,
      ensureSchemaVersion: params.ensureSchemaVersion,
    });
    const effects = computeChangeEffects(changedPaths);
    return {
      ...written,
      previousConfig: disk.config,
      changedPaths,
      effects,
    };
  });
}

// ---------------------------------------------------------------------------
// Five-Layer Resolution Helpers (Shared by Core & Adapters)
// ---------------------------------------------------------------------------

function parseEnvBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const lowered = raw.trim().toLowerCase();
  if (lowered === "1" || lowered === "true" || lowered === "yes" || lowered === "on") return true;
  if (lowered === "0" || lowered === "false" || lowered === "no" || lowered === "off") return false;
  return undefined;
}

function parseEnvInt(
  raw: string | undefined,
  min: number,
  max?: number,
): number | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min) return undefined;
  return max !== undefined ? Math.min(max, parsed) : parsed;
}

function parseEnvNumber(
  raw: string | undefined,
  opts?: { exclusiveMin?: number; exclusiveMax?: number },
): number | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const parsed = Number.parseFloat(raw.trim());
  if (!Number.isFinite(parsed)) return undefined;
  if (opts?.exclusiveMin !== undefined && parsed <= opts.exclusiveMin) return undefined;
  if (opts?.exclusiveMax !== undefined && parsed >= opts.exclusiveMax) return undefined;
  return parsed;
}

function parseEnvEnum<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
): T | undefined {
  if (raw === undefined) return undefined;
  const lowered = raw.trim().toLowerCase() as T;
  return allowed.includes(lowered) ? lowered : undefined;
}

function parseEnvNonEmptyString(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function parseEnvReadOnlyDirs(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  return trimmed
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => expandHomePath(entry));
}

function isConcreteDbPath(dbPath: string | undefined): dbPath is string {
  if (!dbPath) return false;
  const trimmed = dbPath.trim();
  return trimmed.length > 0 && trimmed !== ":memory:" && !trimmed.startsWith("file:");
}

export function deriveServerUrl(host: string, port: number): string {
  const trimmed = host.trim();
  let urlHost = trimmed.length > 0 ? trimmed : "127.0.0.1";
  if (urlHost === "0.0.0.0") {
    urlHost = "127.0.0.1";
  } else if (urlHost === "::") {
    urlHost = "[::1]";
  } else if (urlHost.includes(":") && !urlHost.startsWith("[")) {
    urlHost = `[${urlHost}]`;
  }
  return `http://${urlHost}:${port}`;
}

export function resolveClientServerUrl(
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveConfigOptions & { adapter?: ConfigAdapterName },
): string {
  const envUrl = parseEnvNonEmptyString(env["LITEMEM_URL"]);
  if (envUrl) return envUrl.replace(/\/+$/, "");

  const loaded = options?.fileConfig
    ? { config: validateConfigFileObject(options.fileConfig) }
    : loadConfigFile({
        configPath: options?.configPath,
        env,
        allowDefaultInTests: options?.allowDefaultInTests,
        execArgv: options?.execArgv,
      });

  const adapterUrl = options?.adapter
    ? loaded.config.adapters?.[options.adapter]?.server?.url
    : undefined;
  if (adapterUrl) return adapterUrl.replace(/\/+$/, "");
  if (loaded.config.server?.url) return loaded.config.server.url.replace(/\/+$/, "");

  const host = parseEnvNonEmptyString(env["LITEMEM_HOST"]) ?? loaded.config.server?.host ?? "127.0.0.1";
  const port = parseEnvInt(env["LITEMEM_PORT"], 0, 65535) ?? loaded.config.server?.port ?? 1940;
  return deriveServerUrl(host, port);
}

interface LayeredFieldResult<T> {
  value: T;
  source: ConfigFieldSource;
}

function resolveFiveLayer<T>(params: {
  overrideValue: T | undefined;
  overrideSourceKind: "cli" | "plugin";
  envValue: T | undefined;
  envVar?: string;
  adapterFileValue: T | undefined;
  fileValue: T | undefined;
  defaultValue: T;
}): LayeredFieldResult<T> {
  if (params.overrideValue !== undefined) {
    return { value: params.overrideValue, source: { source: params.overrideSourceKind } };
  }
  if (params.envValue !== undefined) {
    return {
      value: params.envValue,
      source: params.envVar ? { source: "env", envVar: params.envVar } : { source: "env" },
    };
  }
  if (params.adapterFileValue !== undefined) {
    return { value: params.adapterFileValue, source: { source: "file:adapter" } };
  }
  if (params.fileValue !== undefined) {
    return { value: params.fileValue, source: { source: "file" } };
  }
  return { value: params.defaultValue, source: { source: "default" } };
}

function defaultReadOnlyDirs(env: NodeJS.ProcessEnv): string[] {
  const rawDshHome = env["DSH_HOME"]?.trim();
  const dshHome = rawDshHome
    ? expandHomePath(rawDshHome)
    : path.join(os.homedir(), ".dsh");
  return [path.join(dshHome, "temp-workspaces")];
}

function defaultSkillAssetsDir(env: NodeJS.ProcessEnv, dbPath?: string): string {
  const candidate = dbPath !== undefined ? dbPath.trim() : env["LITEMEM_DB_PATH"]?.trim();
  if (isConcreteDbPath(candidate)) {
    return path.join(path.dirname(path.resolve(expandHomePath(candidate))), "skill-assets");
  }
  const xdg = env["XDG_DATA_HOME"]?.trim();
  const root = xdg && xdg.length > 0 ? expandHomePath(xdg) : path.join(os.homedir(), ".local", "share");
  return path.join(root, "litemem", "skill-assets");
}

function defaultSessionsDir(env: NodeJS.ProcessEnv): string {
  const dshHome = env["DSH_HOME"]?.trim();
  const root = dshHome && dshHome.length > 0 ? expandHomePath(dshHome) : path.join(os.homedir(), ".dsh");
  return path.join(root, "sessions");
}

function defaultSessionSearchDbPath(env: NodeJS.ProcessEnv): string {
  const xdgCache = env["XDG_CACHE_HOME"]?.trim();
  const root = xdgCache && xdgCache.length > 0 ? expandHomePath(xdgCache) : path.join(os.homedir(), ".cache");
  return path.join(root, "litemem", "sessions-fts.sqlite");
}

function defaultConsolidatorStatePath(
  env: NodeJS.ProcessEnv,
  execArgv?: readonly string[],
): string | null {
  if (isTestEnvironment(env, execArgv)) return null;
  const xdg = env["XDG_DATA_HOME"]?.trim();
  const root = xdg && xdg.length > 0 ? expandHomePath(xdg) : path.join(os.homedir(), ".local", "share");
  return path.join(root, "litemem", "consolidator-state.json");
}

function defaultActivityStorePath(
  env: NodeJS.ProcessEnv,
  execArgv?: readonly string[],
  fileDbPath?: string,
): string | null {
  const dbCandidate = env["LITEMEM_DB_PATH"]?.trim() || fileDbPath?.trim();
  if (isConcreteDbPath(dbCandidate)) {
    return path.join(path.dirname(path.resolve(expandHomePath(dbCandidate))), "dsh-turn-activity.json");
  }
  if (isTestEnvironment(env, execArgv)) return null;
  return path.join(os.homedir(), ".litemem", "dsh-turn-activity.json");
}

function normalizeOptionalNullablePath(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? expandHomePath(trimmed) : null;
}

export function resolveEffectiveAdapterConfig(
  adapter: ConfigAdapterName,
  options?: ResolveConfigOptions & {
    overrides?: AdapterConfigOverrides;
    env?: NodeJS.ProcessEnv;
  },
): ResolvedAdapterConfigWithSources {
  const env = options?.env ?? process.env;
  const execArgv = options?.execArgv;
  const overrideSourceKind = options?.sourceKind ?? "plugin";
  const ov = options?.overrides ?? {};

  const loaded: ConfigFileLoadResult = options?.fileConfig
    ? {
        path: resolveConfigPath({
          configPath: options.configPath,
          env,
          allowDefaultInTests: options.allowDefaultInTests,
          execArgv,
        }).path,
        exists: true,
        skippedByTestIsolation: false,
        etag: computeConfigEtag(serializeConfigFile(options.fileConfig)),
        config: validateConfigFileObject(options.fileConfig),
        raw: null,
      }
    : loadConfigFile({
        configPath: options?.configPath,
        env,
        allowDefaultInTests: options?.allowDefaultInTests,
        execArgv,
      });

  const file = loaded.config;
  const adapterFile: AdapterOverrideConfigFileSection | undefined = file.adapters?.[adapter];
  const codexAdapterFile: CodexAdapterOverrideConfigFileSection | undefined =
    adapter === "codex" ? file.adapters?.codex : undefined;

  const sources: Record<string, ConfigFieldSource> = {};
  const record = <T>(dotPath: string, res: LayeredFieldResult<T>): T => {
    sources[dotPath] = res.source;
    return res.value;
  };

  // server.url (default derived from effective server.host + server.port)
  const effectiveHost =
    parseEnvNonEmptyString(env["LITEMEM_HOST"]) ?? file.server?.host ?? "127.0.0.1";
  const effectivePort = parseEnvInt(env["LITEMEM_PORT"], 0, 65535) ?? file.server?.port ?? 1940;
  const derivedUrl = deriveServerUrl(effectiveHost, effectivePort);
  const serverUrl = record(
    "server.url",
    resolveFiveLayer<string>({
      overrideValue: parseEnvNonEmptyString(ov.server?.url)?.replace(/\/+$/, ""),
      overrideSourceKind,
      envValue: parseEnvNonEmptyString(env["LITEMEM_URL"])?.replace(/\/+$/, ""),
      envVar: "LITEMEM_URL",
      adapterFileValue: adapterFile?.server?.url?.replace(/\/+$/, ""),
      fileValue: file.server?.url?.replace(/\/+$/, ""),
      defaultValue: derivedUrl,
    }),
  );

  const serverMaxBodyBytes = record(
    "server.max_body_bytes",
    resolveFiveLayer<number>({
      overrideValue: ov.server?.max_body_bytes,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_MAX_BODY_BYTES"], 1024),
      envVar: "LITEMEM_MAX_BODY_BYTES",
      adapterFileValue: undefined,
      fileValue: file.server?.max_body_bytes,
      defaultValue: 2 * 1024 * 1024,
    }),
  );

  const skillAssetsDir = record(
    "storage.skill_assets_dir",
    resolveFiveLayer<string>({
      overrideValue: ov.storage?.skill_assets_dir
        ? expandHomePath(ov.storage.skill_assets_dir.trim())
        : undefined,
      overrideSourceKind,
      envValue: parseEnvNonEmptyString(env["LITEMEM_SKILL_ASSETS_DIR"])
        ? expandHomePath(env["LITEMEM_SKILL_ASSETS_DIR"]!.trim())
        : undefined,
      envVar: "LITEMEM_SKILL_ASSETS_DIR",
      adapterFileValue: undefined,
      fileValue: file.storage?.skill_assets_dir
        ? expandHomePath(file.storage.skill_assets_dir)
        : undefined,
      defaultValue: defaultSkillAssetsDir(env, file.storage?.db_path),
    }),
  );

  const readOnlyDirs = record(
    "workspace.read_only_dirs",
    resolveFiveLayer<string[]>({
      overrideValue: ov.workspace?.read_only_dirs?.map((d) => expandHomePath(d)),
      overrideSourceKind,
      envValue: parseEnvReadOnlyDirs(env["LITEMEM_READ_ONLY_DIRS"]),
      envVar: "LITEMEM_READ_ONLY_DIRS",
      adapterFileValue: adapterFile?.workspace?.read_only_dirs?.map((d) => expandHomePath(d)),
      fileValue: file.workspace?.read_only_dirs?.map((d) => expandHomePath(d)),
      defaultValue: defaultReadOnlyDirs(env),
    }),
  );

  // [bootstrap]
  const bootstrapMaxTokens = record(
    "bootstrap.max_tokens",
    resolveFiveLayer<number>({
      overrideValue: ov.bootstrap?.max_tokens,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_BOOTSTRAP_MAX_TOKENS"], 1),
      envVar: "LITEMEM_BOOTSTRAP_MAX_TOKENS",
      adapterFileValue: adapterFile?.bootstrap?.max_tokens,
      fileValue: file.bootstrap?.max_tokens,
      defaultValue: 5000,
    }),
  );

  const bootstrapTitleMapLimit = record(
    "bootstrap.title_map_limit",
    resolveFiveLayer<number>({
      overrideValue: ov.bootstrap?.title_map_limit,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_BOOTSTRAP_TITLE_MAP_LIMIT"], 1),
      envVar: "LITEMEM_BOOTSTRAP_TITLE_MAP_LIMIT",
      adapterFileValue: adapterFile?.bootstrap?.title_map_limit,
      fileValue: file.bootstrap?.title_map_limit,
      defaultValue: 18,
    }),
  );

  // [recall]
  const recallMode = record(
    "recall.mode",
    resolveFiveLayer<ConfigRecallMode>({
      overrideValue: ov.recall?.mode,
      overrideSourceKind,
      envValue: parseEnvEnum(env["LITEMEM_RECALL_MODE"], CONFIG_RECALL_MODES),
      envVar: "LITEMEM_RECALL_MODE",
      adapterFileValue: adapterFile?.recall?.mode,
      fileValue: file.recall?.mode,
      defaultValue: "session_gate",
    }),
  );

  const recallLimit = record(
    "recall.limit",
    resolveFiveLayer<number>({
      overrideValue: ov.recall?.limit,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.recall?.limit,
      fileValue: file.recall?.limit,
      defaultValue: 5,
    }),
  );

  const recallGateCandidateLimit = record(
    "recall.gate_candidate_limit",
    resolveFiveLayer<number>({
      overrideValue: ov.recall?.gate_candidate_limit,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_RECALL_GATE_CANDIDATE_LIMIT"], 1),
      envVar: "LITEMEM_RECALL_GATE_CANDIDATE_LIMIT",
      adapterFileValue: adapterFile?.recall?.gate_candidate_limit,
      fileValue: file.recall?.gate_candidate_limit,
      defaultValue: 10,
    }),
  );

  const recallGateTimeoutMs = record(
    "recall.gate_timeout_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.recall?.gate_timeout_ms,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_RECALL_GATE_TIMEOUT_MS"], 1),
      envVar: "LITEMEM_RECALL_GATE_TIMEOUT_MS",
      adapterFileValue: adapterFile?.recall?.gate_timeout_ms,
      fileValue: file.recall?.gate_timeout_ms,
      defaultValue: 15_000,
    }),
  );

  const recallGateProvider = record(
    "recall.gate_provider",
    resolveFiveLayer<string | undefined>({
      overrideValue: parseEnvNonEmptyString(ov.recall?.gate_provider),
      overrideSourceKind,
      envValue: parseEnvNonEmptyString(env["LITEMEM_RECALL_GATE_PROVIDER"]),
      envVar: "LITEMEM_RECALL_GATE_PROVIDER",
      adapterFileValue: adapterFile?.recall?.gate_provider,
      fileValue: file.recall?.gate_provider,
      defaultValue: undefined,
    }),
  );

  const recallGateModel = record(
    "recall.gate_model",
    resolveFiveLayer<string | undefined>({
      overrideValue: parseEnvNonEmptyString(ov.recall?.gate_model),
      overrideSourceKind,
      envValue: parseEnvNonEmptyString(env["LITEMEM_RECALL_GATE_MODEL"]),
      envVar: "LITEMEM_RECALL_GATE_MODEL",
      adapterFileValue: adapterFile?.recall?.gate_model,
      fileValue: file.recall?.gate_model,
      defaultValue: undefined,
    }),
  );

  const recallGateReasoningEffort = record(
    "recall.gate_reasoning_effort",
    resolveFiveLayer<string | undefined>({
      overrideValue: parseEnvNonEmptyString(ov.recall?.gate_reasoning_effort),
      overrideSourceKind,
      envValue: parseEnvNonEmptyString(env["LITEMEM_RECALL_GATE_REASONING_EFFORT"]),
      envVar: "LITEMEM_RECALL_GATE_REASONING_EFFORT",
      adapterFileValue: adapterFile?.recall?.gate_reasoning_effort,
      fileValue: file.recall?.gate_reasoning_effort,
      defaultValue: undefined,
    }),
  );

  // [reminder]
  const reminderEnabled = record(
    "reminder.enabled",
    resolveFiveLayer<boolean>({
      overrideValue: ov.reminder?.enabled,
      overrideSourceKind,
      envValue: parseEnvBool(env["LITEMEM_REMINDER_ENABLED"]),
      envVar: "LITEMEM_REMINDER_ENABLED",
      adapterFileValue: adapterFile?.reminder?.enabled,
      fileValue: file.reminder?.enabled,
      defaultValue: false,
    }),
  );

  const reminderTimeoutMs = record(
    "reminder.timeout_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.reminder?.timeout_ms,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_REMINDER_TIMEOUT_MS"], 1),
      envVar: "LITEMEM_REMINDER_TIMEOUT_MS",
      adapterFileValue: adapterFile?.reminder?.timeout_ms,
      fileValue: file.reminder?.timeout_ms,
      defaultValue: 25_000,
    }),
  );

  const reminderMaxContinuations = record(
    "reminder.max_continuations",
    resolveFiveLayer<number>({
      overrideValue: ov.reminder?.max_continuations,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_REMINDER_MAX_CONTINUATIONS"], 0),
      envVar: "LITEMEM_REMINDER_MAX_CONTINUATIONS",
      adapterFileValue: adapterFile?.reminder?.max_continuations,
      fileValue: file.reminder?.max_continuations,
      defaultValue: 2,
    }),
  );

  // [sidecar]
  const sidecarMode = record(
    "sidecar.mode",
    adapter === "codex"
      ? { value: "fork" as ConfigSidecarMode, source: { source: "default" } }
      : resolveFiveLayer<ConfigSidecarMode>({
          overrideValue: ov.sidecar?.mode,
          overrideSourceKind,
          envValue: parseEnvEnum(env["LITEMEM_SIDECAR_MODE"], CONFIG_SIDECAR_MODES),
          envVar: "LITEMEM_SIDECAR_MODE",
          adapterFileValue: adapterFile?.sidecar?.mode,
          fileValue: file.sidecar?.mode,
          defaultValue: "auto",
        }),
  );

  const parallelShadowModelPatterns = record(
    "sidecar.parallel_shadow_model_patterns",
    resolveFiveLayer<string[]>({
      overrideValue: ov.sidecar?.parallel_shadow_model_patterns
        ? [...ov.sidecar.parallel_shadow_model_patterns]
        : undefined,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.sidecar?.parallel_shadow_model_patterns
        ? [...adapterFile.sidecar.parallel_shadow_model_patterns]
        : undefined,
      fileValue: file.sidecar?.parallel_shadow_model_patterns
        ? [...file.sidecar.parallel_shadow_model_patterns]
        : undefined,
      defaultValue: ["gemini"],
    }),
  );

  const shadowProvider = record(
    "sidecar.shadow_provider",
    resolveFiveLayer<string | undefined>({
      overrideValue: parseEnvNonEmptyString(ov.sidecar?.shadow_provider),
      overrideSourceKind,
      envValue: parseEnvNonEmptyString(env["LITEMEM_SHADOW_PROVIDER"]),
      envVar: "LITEMEM_SHADOW_PROVIDER",
      adapterFileValue: adapterFile?.sidecar?.shadow_provider,
      fileValue: file.sidecar?.shadow_provider,
      defaultValue: undefined,
    }),
  );

  const shadowModel = record(
    "sidecar.shadow_model",
    resolveFiveLayer<string | undefined>({
      overrideValue: parseEnvNonEmptyString(ov.sidecar?.shadow_model),
      overrideSourceKind,
      envValue: parseEnvNonEmptyString(env["LITEMEM_SHADOW_MODEL"]),
      envVar: "LITEMEM_SHADOW_MODEL",
      adapterFileValue: adapterFile?.sidecar?.shadow_model,
      fileValue: file.sidecar?.shadow_model,
      defaultValue: undefined,
    }),
  );

  const shadowReasoningEffort = record(
    "sidecar.shadow_reasoning_effort",
    resolveFiveLayer<string | undefined>({
      overrideValue: parseEnvNonEmptyString(ov.sidecar?.shadow_reasoning_effort),
      overrideSourceKind,
      envValue: parseEnvNonEmptyString(env["LITEMEM_SHADOW_REASONING_EFFORT"]),
      envVar: "LITEMEM_SHADOW_REASONING_EFFORT",
      adapterFileValue: adapterFile?.sidecar?.shadow_reasoning_effort,
      fileValue: file.sidecar?.shadow_reasoning_effort,
      defaultValue: undefined,
    }),
  );

  const shadowMaxContextTokens = record(
    "sidecar.shadow_max_context_tokens",
    resolveFiveLayer<number | undefined>({
      overrideValue: ov.sidecar?.shadow_max_context_tokens,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_SHADOW_MAX_CONTEXT_TOKENS"], 1),
      envVar: "LITEMEM_SHADOW_MAX_CONTEXT_TOKENS",
      adapterFileValue: adapterFile?.sidecar?.shadow_max_context_tokens,
      fileValue: file.sidecar?.shadow_max_context_tokens,
      defaultValue: undefined,
    }),
  );

  const compactionTriggerRatio = record(
    "sidecar.compaction_trigger_ratio",
    resolveFiveLayer<number>({
      overrideValue: ov.sidecar?.compaction_trigger_ratio,
      overrideSourceKind,
      envValue: parseEnvNumber(env["LITEMEM_SHADOW_COMPACTION_TRIGGER_RATIO"], {
        exclusiveMin: 0,
        exclusiveMax: 1,
      }),
      envVar: "LITEMEM_SHADOW_COMPACTION_TRIGGER_RATIO",
      adapterFileValue: adapterFile?.sidecar?.compaction_trigger_ratio,
      fileValue: file.sidecar?.compaction_trigger_ratio,
      defaultValue: 0.75,
    }),
  );

  const compactionTargetRatio = record(
    "sidecar.compaction_target_ratio",
    resolveFiveLayer<number>({
      overrideValue: ov.sidecar?.compaction_target_ratio,
      overrideSourceKind,
      envValue: parseEnvNumber(env["LITEMEM_SHADOW_COMPACTION_TARGET_RATIO"], {
        exclusiveMin: 0,
        exclusiveMax: 1,
      }),
      envVar: "LITEMEM_SHADOW_COMPACTION_TARGET_RATIO",
      adapterFileValue: adapterFile?.sidecar?.compaction_target_ratio,
      fileValue: file.sidecar?.compaction_target_ratio,
      defaultValue: 0.5,
    }),
  );

  // [watcher]
  const watcherStepInterval = record(
    "watcher.step_interval",
    resolveFiveLayer<number>({
      overrideValue: ov.watcher?.step_interval,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.watcher?.step_interval,
      fileValue: file.watcher?.step_interval,
      defaultValue: 4,
    }),
  );

  const watcherMaxRounds = record(
    "watcher.max_rounds",
    resolveFiveLayer<number>({
      overrideValue: ov.watcher?.max_rounds,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.watcher?.max_rounds,
      fileValue: file.watcher?.max_rounds,
      defaultValue: 3,
    }),
  );

  const watcherMaxSelected = record(
    "watcher.max_selected",
    resolveFiveLayer<number>({
      overrideValue: ov.watcher?.max_selected,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.watcher?.max_selected,
      fileValue: file.watcher?.max_selected,
      defaultValue: 3,
    }),
  );

  const watcherTimeoutMs = record(
    "watcher.timeout_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.watcher?.timeout_ms,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.watcher?.timeout_ms,
      fileValue: file.watcher?.timeout_ms,
      defaultValue: 25_000,
    }),
  );

  // [extractor]
  const extractorMaxRounds = record(
    "extractor.max_rounds",
    resolveFiveLayer<number>({
      overrideValue: ov.extractor?.max_rounds,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.extractor?.max_rounds,
      fileValue: file.extractor?.max_rounds,
      defaultValue: 5,
    }),
  );

  const extractorTimeoutMs = record(
    "extractor.timeout_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.extractor?.timeout_ms,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.extractor?.timeout_ms,
      fileValue: file.extractor?.timeout_ms,
      defaultValue: 45_000,
    }),
  );

  const extractorWriterLeaseTtlMs = record(
    "extractor.writer_lease_ttl_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.extractor?.writer_lease_ttl_ms,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.extractor?.writer_lease_ttl_ms,
      fileValue: file.extractor?.writer_lease_ttl_ms,
      defaultValue: 60_000,
    }),
  );

  const extractorWriterLeaseWaitMs = record(
    "extractor.writer_lease_wait_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.extractor?.writer_lease_wait_ms,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.extractor?.writer_lease_wait_ms,
      fileValue: file.extractor?.writer_lease_wait_ms,
      defaultValue: 30_000,
    }),
  );

  const extractorThrottleUserTurns = record(
    "extractor.throttle_user_turns",
    resolveFiveLayer<number>({
      overrideValue: ov.extractor?.throttle_user_turns,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.extractor?.throttle_user_turns,
      fileValue: file.extractor?.throttle_user_turns,
      defaultValue: 5,
    }),
  );

  const extractorIdleFlushMs = record(
    "extractor.idle_flush_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.extractor?.idle_flush_ms,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.extractor?.idle_flush_ms,
      fileValue: file.extractor?.idle_flush_ms,
      defaultValue: 3_600_000,
    }),
  );

  // [consolidator]
  const consolidatorEnabled = record(
    "consolidator.enabled",
    resolveFiveLayer<boolean>({
      overrideValue: ov.consolidator?.enabled,
      overrideSourceKind,
      envValue: parseEnvBool(env["LITEMEM_AUTO_CONSOLIDATION"]),
      envVar: "LITEMEM_AUTO_CONSOLIDATION",
      adapterFileValue: adapterFile?.consolidator?.enabled,
      fileValue: file.consolidator?.enabled,
      defaultValue: true,
    }),
  );

  const consolidatorStatePath = record(
    "consolidator.state_path",
    resolveFiveLayer<string | null>({
      overrideValue: normalizeOptionalNullablePath(ov.consolidator?.state_path),
      overrideSourceKind,
      envValue:
        env["LITEMEM_CONSOLIDATOR_STATE_PATH"] !== undefined
          ? normalizeOptionalNullablePath(env["LITEMEM_CONSOLIDATOR_STATE_PATH"])
          : undefined,
      envVar: "LITEMEM_CONSOLIDATOR_STATE_PATH",
      adapterFileValue: normalizeOptionalNullablePath(adapterFile?.consolidator?.state_path),
      fileValue: normalizeOptionalNullablePath(file.consolidator?.state_path),
      defaultValue: defaultConsolidatorStatePath(env, execArgv),
    }),
  );

  const consolidatorWriteThreshold = record(
    "consolidator.write_threshold",
    resolveFiveLayer<number>({
      overrideValue: ov.consolidator?.write_threshold,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_CONSOLIDATE_WRITE_THRESHOLD"], 1),
      envVar: "LITEMEM_CONSOLIDATE_WRITE_THRESHOLD",
      adapterFileValue: adapterFile?.consolidator?.write_threshold,
      fileValue: file.consolidator?.write_threshold,
      defaultValue: 20,
    }),
  );

  const consolidatorMinIntervalMs = record(
    "consolidator.min_interval_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.consolidator?.min_interval_ms,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_CONSOLIDATE_MIN_INTERVAL_MS"], 0),
      envVar: "LITEMEM_CONSOLIDATE_MIN_INTERVAL_MS",
      adapterFileValue: adapterFile?.consolidator?.min_interval_ms,
      fileValue: file.consolidator?.min_interval_ms,
      defaultValue: 86_400_000,
    }),
  );

  const consolidatorWeeklyIntervalMs = record(
    "consolidator.weekly_interval_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.consolidator?.weekly_interval_ms,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_CONSOLIDATE_WEEKLY_INTERVAL_MS"], 0),
      envVar: "LITEMEM_CONSOLIDATE_WEEKLY_INTERVAL_MS",
      adapterFileValue: adapterFile?.consolidator?.weekly_interval_ms,
      fileValue: file.consolidator?.weekly_interval_ms,
      defaultValue: 604_800_000,
    }),
  );

  const consolidatorMaxClusters = record(
    "consolidator.max_clusters",
    resolveFiveLayer<number>({
      overrideValue: ov.consolidator?.max_clusters,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_CONSOLIDATE_MAX_CLUSTERS"], 1),
      envVar: "LITEMEM_CONSOLIDATE_MAX_CLUSTERS",
      adapterFileValue: adapterFile?.consolidator?.max_clusters,
      fileValue: file.consolidator?.max_clusters,
      defaultValue: 5,
    }),
  );

  const consolidatorMaxWrites = record(
    "consolidator.max_writes",
    resolveFiveLayer<number>({
      overrideValue: ov.consolidator?.max_writes,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_CONSOLIDATE_MAX_WRITES"], 1),
      envVar: "LITEMEM_CONSOLIDATE_MAX_WRITES",
      adapterFileValue: adapterFile?.consolidator?.max_writes,
      fileValue: file.consolidator?.max_writes,
      defaultValue: 10,
    }),
  );

  const consolidatorMaxDeletes = record(
    "consolidator.max_deletes",
    resolveFiveLayer<number>({
      overrideValue: ov.consolidator?.max_deletes,
      overrideSourceKind,
      envValue: parseEnvInt(env["LITEMEM_CONSOLIDATE_MAX_DELETES"], 0),
      envVar: "LITEMEM_CONSOLIDATE_MAX_DELETES",
      adapterFileValue: adapterFile?.consolidator?.max_deletes,
      fileValue: file.consolidator?.max_deletes,
      defaultValue: 3,
    }),
  );

  const consolidatorTimeoutMs = record(
    "consolidator.timeout_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.consolidator?.timeout_ms,
      overrideSourceKind,
      envValue: parseEnvInt(
        env["LITEMEM_CONSOLIDATE_TIMEOUT_MS"],
        1,
        MAX_CONSOLIDATE_TIMEOUT_MS,
      ),
      envVar: "LITEMEM_CONSOLIDATE_TIMEOUT_MS",
      adapterFileValue: adapterFile?.consolidator?.timeout_ms,
      fileValue: file.consolidator?.timeout_ms,
      defaultValue: 180_000,
    }),
  );

  const consolidatorReviewCooldownMs = record(
    "consolidator.review_cooldown_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.consolidator?.review_cooldown_ms,
      overrideSourceKind,
      envValue: parseEnvInt(
        env["LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS"],
        0,
        MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS,
      ),
      envVar: "LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS",
      adapterFileValue: adapterFile?.consolidator?.review_cooldown_ms,
      fileValue: file.consolidator?.review_cooldown_ms,
      defaultValue: 2_592_000_000,
    }),
  );

  // [session_search]
  const sessionSearchEnabled = record(
    "session_search.enabled",
    resolveFiveLayer<boolean>({
      overrideValue: ov.session_search?.enabled,
      overrideSourceKind,
      envValue: parseEnvBool(env["LITEMEM_SESSION_SEARCH_ENABLED"]),
      envVar: "LITEMEM_SESSION_SEARCH_ENABLED",
      adapterFileValue: adapterFile?.session_search?.enabled,
      fileValue: file.session_search?.enabled,
      defaultValue: true,
    }),
  );

  const sessionSearchSessionsDir = record(
    "session_search.sessions_dir",
    resolveFiveLayer<string>({
      overrideValue: ov.session_search?.sessions_dir
        ? expandHomePath(ov.session_search.sessions_dir.trim())
        : undefined,
      overrideSourceKind,
      envValue: parseEnvNonEmptyString(env["LITEMEM_DSH_SESSIONS_DIR"])
        ? expandHomePath(env["LITEMEM_DSH_SESSIONS_DIR"]!.trim())
        : undefined,
      envVar: "LITEMEM_DSH_SESSIONS_DIR",
      adapterFileValue: adapterFile?.session_search?.sessions_dir
        ? expandHomePath(adapterFile.session_search.sessions_dir)
        : undefined,
      fileValue: file.session_search?.sessions_dir
        ? expandHomePath(file.session_search.sessions_dir)
        : undefined,
      defaultValue: defaultSessionsDir(env),
    }),
  );

  const sessionSearchDbPath = record(
    "session_search.db_path",
    resolveFiveLayer<string>({
      overrideValue: ov.session_search?.db_path
        ? expandHomePath(ov.session_search.db_path.trim())
        : undefined,
      overrideSourceKind,
      envValue: parseEnvNonEmptyString(env["LITEMEM_SESSION_SEARCH_DB_PATH"])
        ? expandHomePath(env["LITEMEM_SESSION_SEARCH_DB_PATH"]!.trim())
        : undefined,
      envVar: "LITEMEM_SESSION_SEARCH_DB_PATH",
      adapterFileValue: adapterFile?.session_search?.db_path
        ? expandHomePath(adapterFile.session_search.db_path)
        : undefined,
      fileValue: file.session_search?.db_path
        ? expandHomePath(file.session_search.db_path)
        : undefined,
      defaultValue: defaultSessionSearchDbPath(env),
    }),
  );

  const sessionSearchDefaultMaxTokens = record(
    "session_search.default_max_tokens",
    resolveFiveLayer<number>({
      overrideValue: ov.session_search?.default_max_tokens,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.session_search?.default_max_tokens,
      fileValue: file.session_search?.default_max_tokens,
      defaultValue: 3500,
    }),
  );

  const sessionSearchSyncBudgetMs = record(
    "session_search.sync_budget_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.session_search?.sync_budget_ms,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.session_search?.sync_budget_ms,
      fileValue: file.session_search?.sync_budget_ms,
      defaultValue: 2500,
    }),
  );

  // [client]
  const clientHttpTimeoutMs = record(
    "client.http_timeout_ms",
    resolveFiveLayer<number>({
      overrideValue: ov.client?.http_timeout_ms,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.client?.http_timeout_ms,
      fileValue: file.client?.http_timeout_ms,
      defaultValue: 5000,
    }),
  );

  const clientSkipSubagentSessions = record(
    "client.skip_subagent_sessions",
    resolveFiveLayer<boolean>({
      overrideValue: ov.client?.skip_subagent_sessions,
      overrideSourceKind,
      envValue: undefined,
      adapterFileValue: adapterFile?.client?.skip_subagent_sessions,
      fileValue: file.client?.skip_subagent_sessions,
      defaultValue: true,
    }),
  );

  const clientActivityStorePath = record(
    "client.activity_store_path",
    resolveFiveLayer<string | null>({
      overrideValue: normalizeOptionalNullablePath(ov.client?.activity_store_path),
      overrideSourceKind,
      envValue:
        env["LITEMEM_ACTIVITY_STORE_PATH"] !== undefined
          ? normalizeOptionalNullablePath(env["LITEMEM_ACTIVITY_STORE_PATH"])
          : undefined,
      envVar: "LITEMEM_ACTIVITY_STORE_PATH",
      adapterFileValue: normalizeOptionalNullablePath(adapterFile?.client?.activity_store_path),
      fileValue: normalizeOptionalNullablePath(file.client?.activity_store_path),
      defaultValue: defaultActivityStorePath(env, execArgv, file.storage?.db_path),
    }),
  );

  const effective: ResolvedAdapterEffectiveConfig = {
    server: {
      url: serverUrl,
      max_body_bytes: serverMaxBodyBytes,
    },
    storage: {
      skill_assets_dir: skillAssetsDir,
    },
    workspace: {
      read_only_dirs: readOnlyDirs,
    },
    bootstrap: {
      max_tokens: bootstrapMaxTokens,
      title_map_limit: bootstrapTitleMapLimit,
    },
    recall: {
      mode: recallMode,
      limit: recallLimit,
      gate_candidate_limit: recallGateCandidateLimit,
      gate_timeout_ms: recallGateTimeoutMs,
      ...(recallGateProvider !== undefined ? { gate_provider: recallGateProvider } : {}),
      ...(recallGateModel !== undefined ? { gate_model: recallGateModel } : {}),
      ...(recallGateReasoningEffort !== undefined
        ? { gate_reasoning_effort: recallGateReasoningEffort }
        : {}),
    },
    reminder: {
      enabled: reminderEnabled,
      timeout_ms: reminderTimeoutMs,
      max_continuations: reminderMaxContinuations,
    },
    sidecar: {
      mode: sidecarMode,
      parallel_shadow_model_patterns: parallelShadowModelPatterns,
      ...(shadowProvider !== undefined ? { shadow_provider: shadowProvider } : {}),
      ...(shadowModel !== undefined ? { shadow_model: shadowModel } : {}),
      ...(shadowReasoningEffort !== undefined
        ? { shadow_reasoning_effort: shadowReasoningEffort }
        : {}),
      ...(shadowMaxContextTokens !== undefined
        ? { shadow_max_context_tokens: shadowMaxContextTokens }
        : {}),
      compaction_trigger_ratio: compactionTriggerRatio,
      compaction_target_ratio: compactionTargetRatio,
    },
    watcher: {
      step_interval: watcherStepInterval,
      max_rounds: watcherMaxRounds,
      max_selected: watcherMaxSelected,
      timeout_ms: watcherTimeoutMs,
    },
    extractor: {
      max_rounds: extractorMaxRounds,
      timeout_ms: extractorTimeoutMs,
      writer_lease_ttl_ms: extractorWriterLeaseTtlMs,
      writer_lease_wait_ms: extractorWriterLeaseWaitMs,
      throttle_user_turns: extractorThrottleUserTurns,
      idle_flush_ms: extractorIdleFlushMs,
    },
    consolidator: {
      enabled: consolidatorEnabled,
      state_path: consolidatorStatePath,
      write_threshold: consolidatorWriteThreshold,
      min_interval_ms: consolidatorMinIntervalMs,
      weekly_interval_ms: consolidatorWeeklyIntervalMs,
      max_clusters: consolidatorMaxClusters,
      max_writes: consolidatorMaxWrites,
      max_deletes: consolidatorMaxDeletes,
      timeout_ms: consolidatorTimeoutMs,
      review_cooldown_ms: consolidatorReviewCooldownMs,
    },
    session_search: {
      enabled: sessionSearchEnabled,
      sessions_dir: sessionSearchSessionsDir,
      db_path: sessionSearchDbPath,
      default_max_tokens: sessionSearchDefaultMaxTokens,
      sync_budget_ms: sessionSearchSyncBudgetMs,
    },
    client: {
      http_timeout_ms: clientHttpTimeoutMs,
      skip_subagent_sessions: clientSkipSubagentSessions,
      activity_store_path: clientActivityStorePath,
    },
  };

  if (adapter === "codex") {
    const rawEnvCodexIdle = env["LITEMEM_CODEX_IDLE_MS"];
    let envCodexIdle: number | undefined;
    if (rawEnvCodexIdle !== undefined && rawEnvCodexIdle.trim().length > 0) {
      const n = Number(rawEnvCodexIdle.trim());
      if (Number.isSafeInteger(n) && n > 0 && n <= MAX_CODEX_IDLE_EXIT_MS) {
        envCodexIdle = n;
      }
    }
    const idleExitMs = record(
      "adapters.codex.idle_exit_ms",
      resolveFiveLayer<number>({
        overrideValue: ov.idle_exit_ms,
        overrideSourceKind,
        envValue: envCodexIdle,
        envVar: "LITEMEM_CODEX_IDLE_MS",
        adapterFileValue: codexAdapterFile?.idle_exit_ms,
        fileValue: undefined,
        defaultValue: extractorIdleFlushMs,
      }),
    );
    effective.idle_exit_ms = idleExitMs;
  }

  return {
    adapter,
    config: effective,
    sources,
    configPath: loaded.path,
    fileExists: loaded.exists,
    skippedByTestIsolation: loaded.skippedByTestIsolation,
    etag: loaded.etag,
    file,
  };
}
