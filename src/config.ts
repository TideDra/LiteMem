import os from "node:os";
import path from "node:path";
import {
  computeConfigEtag,
  deriveServerUrl,
  expandHomePath,
  loadConfigFile,
  maskConfigFile,
  resolveConfigPath,
  resolveEffectiveAdapterConfig,
  resolveEmbeddingApiKey,
  serializeConfigFile,
  validateConfigFileObject,
} from "./config-file.ts";
import type {
  ConfigFieldSource,
  ConfigFileLoadResult,
  D2dCalibrationMode,
  LiteMemConfig,
  LiteMemConfigFile,
  MaskedLiteMemConfigFile,
  PartialLiteMemConfig,
  ResolveConfigOptions,
  ResolvedAdapterEffectiveConfig,
  ResolvedCoreConfigWithSources,
} from "./types.ts";

function parsePositiveIntOpt(raw: string | undefined): number | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseNonNegativeIntOpt(raw: string | undefined, max?: number): number | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n < 0) return undefined;
  if (max !== undefined && n > max) return undefined;
  return n;
}

function parseNumberOpt(raw: string | undefined): number | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const n = Number.parseFloat(raw.trim());
  return Number.isFinite(n) ? n : undefined;
}

function parsePositiveNumberOpt(raw: string | undefined): number | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const n = Number.parseFloat(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseBoolOpt(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const lowered = raw.trim().toLowerCase();
  if (lowered === "false" || lowered === "0" || lowered === "no" || lowered === "off") return false;
  if (lowered === "true" || lowered === "1" || lowered === "yes" || lowered === "on") return true;
  return undefined;
}

function parseD2dCalibrationModeOpt(raw: string | undefined): D2dCalibrationMode | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const lowered = raw.trim().toLowerCase();
  if (lowered === "auto" || lowered === "off") return lowered;
  return undefined;
}

function finiteNumberOrUndefined(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isConcreteDbFilePath(dbPath: string | undefined): dbPath is string {
  if (!dbPath) return false;
  const trimmed = dbPath.trim();
  return trimmed.length > 0 && trimmed !== ":memory:" && !trimmed.startsWith("file:");
}

function expandIfConcretePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === ":memory:" || trimmed.startsWith("file:")) return raw;
  return expandHomePath(raw);
}

/**
 * Dynamically resolve the canonical root directory for global `kind='skill'` external helper
 * scripts/assets without any hardcoded user home path:
 * 1. `LITEMEM_SKILL_ASSETS_DIR` override
 * 2. `path.join(path.dirname(path.resolve(dbPath)), "skill-assets")` when an explicit/env concrete DB path is configured
 * 3. `path.join(XDG_DATA_HOME, "litemem", "skill-assets")`
 * 4. `path.join(os.homedir(), ".local", "share", "litemem", "skill-assets")`
 */
export function resolveDefaultSkillAssetsDir(
  env: NodeJS.ProcessEnv = process.env,
  explicitDbPath?: string,
): string {
  const envOverride = env["LITEMEM_SKILL_ASSETS_DIR"]?.trim();
  if (envOverride) return expandHomePath(envOverride);

  const candidateDbPath =
    explicitDbPath !== undefined ? explicitDbPath.trim() : env["LITEMEM_DB_PATH"]?.trim();
  if (isConcreteDbFilePath(candidateDbPath)) {
    return path.join(path.dirname(path.resolve(expandHomePath(candidateDbPath))), "skill-assets");
  }

  const xdgDataHome = env["XDG_DATA_HOME"]?.trim();
  const dataRoot =
    xdgDataHome && xdgDataHome.length > 0
      ? expandHomePath(xdgDataHome)
      : path.join(os.homedir(), ".local", "share");
  return path.join(dataRoot, "litemem", "skill-assets");
}

export const DEFAULT_SKILL_ASSETS_PLACEHOLDER =
  "~/.local/share/litemem/skill-assets/<skill-slug>/";

/**
 * Format a resolved `skillAssetsDir` as a canonical `<dir>/<skill-slug>/` placeholder for
 * tool schemas and extraction prompts. Preserves portable `~/.local/share/litemem/skill-assets/<skill-slug>/`
 * when matching the standard default path, and displays any custom override / XDG / dbPath
 * sibling path verbatim without trailing-slash duplication.
 */
export function formatSkillAssetsPlaceholder(
  skillAssetsDir?: string,
  env?: NodeJS.ProcessEnv,
): string {
  const explicit = skillAssetsDir?.trim();
  const resolved =
    explicit && explicit.length > 0
      ? expandHomePath(explicit)
      : env !== undefined
        ? resolveDefaultSkillAssetsDir(env)
        : undefined;
  if (!resolved) {
    return DEFAULT_SKILL_ASSETS_PLACEHOLDER;
  }

  const normalized = resolved.replace(/[\\/]+$/, "");
  if (normalized.length === 0) {
    return "/<skill-slug>/";
  }

  const defaultDir = path.join(os.homedir(), ".local", "share", "litemem", "skill-assets");
  if (normalized === defaultDir || path.resolve(normalized) === path.resolve(defaultDir)) {
    return DEFAULT_SKILL_ASSETS_PLACEHOLDER;
  }
  return `${normalized}/<skill-slug>/`;
}

interface CoreFieldResult<T> {
  value: T;
  source: ConfigFieldSource;
}

function resolveFourLayer<T>(params: {
  overrideValue: T | undefined;
  overrideSourceKind: "cli" | "plugin";
  envValue: T | undefined;
  envVar?: string;
  fileValue: T | undefined;
  defaultValue: T;
}): CoreFieldResult<T> {
  if (params.overrideValue !== undefined) {
    return { value: params.overrideValue, source: { source: params.overrideSourceKind } };
  }
  if (params.envValue !== undefined) {
    return {
      value: params.envValue,
      source: params.envVar ? { source: "env", envVar: params.envVar } : { source: "env" },
    };
  }
  if (params.fileValue !== undefined) {
    return { value: params.fileValue, source: { source: "file" } };
  }
  return { value: params.defaultValue, source: { source: "default" } };
}

export function resolveConfigWithSources(
  overrides: PartialLiteMemConfig = {},
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveConfigOptions,
): ResolvedCoreConfigWithSources {
  const overrideSourceKind = options?.sourceKind ?? "cli";
  const execArgv = options?.execArgv ?? process.execArgv;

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

  const file: LiteMemConfigFile = loaded.config;
  const sources: Record<string, ConfigFieldSource> = {};
  const record = <T>(dotPath: string, res: CoreFieldResult<T>): T => {
    sources[dotPath] = res.source;
    return res.value;
  };

  // [storage]
  const defaultDbPath = path.join(os.homedir(), ".litemem", "litemem.db");
  const envDbPath = env["LITEMEM_DB_PATH"]?.trim();
  const dbPath = record(
    "storage.db_path",
    resolveFourLayer<string>({
      overrideValue: overrides.dbPath !== undefined ? expandIfConcretePath(overrides.dbPath) : undefined,
      overrideSourceKind,
      envValue: envDbPath && envDbPath.length > 0 ? expandIfConcretePath(envDbPath) : undefined,
      envVar: "LITEMEM_DB_PATH",
      fileValue:
        file.storage?.db_path !== undefined
          ? expandIfConcretePath(file.storage.db_path)
          : undefined,
      defaultValue: defaultDbPath,
    }),
  );

  const explicitSkillAssetsDir = overrides.skillAssetsDir?.trim();
  const envSkillAssetsDir = env["LITEMEM_SKILL_ASSETS_DIR"]?.trim();
  const fileSkillAssetsDir = file.storage?.skill_assets_dir?.trim();
  const explicitDbForSkillAssets =
    overrides.dbPath !== undefined
      ? expandIfConcretePath(overrides.dbPath)
      : envDbPath && envDbPath.length > 0
        ? undefined // let resolveDefaultSkillAssetsDir read env.LITEMEM_DB_PATH
        : file.storage?.db_path !== undefined
          ? expandIfConcretePath(file.storage.db_path)
          : undefined;
  const skillAssetsDir = record(
    "storage.skill_assets_dir",
    resolveFourLayer<string>({
      overrideValue:
        explicitSkillAssetsDir && explicitSkillAssetsDir.length > 0
          ? expandHomePath(explicitSkillAssetsDir)
          : undefined,
      overrideSourceKind,
      envValue:
        envSkillAssetsDir && envSkillAssetsDir.length > 0
          ? expandHomePath(envSkillAssetsDir)
          : undefined,
      envVar: "LITEMEM_SKILL_ASSETS_DIR",
      fileValue:
        fileSkillAssetsDir && fileSkillAssetsDir.length > 0
          ? expandHomePath(fileSkillAssetsDir)
          : undefined,
      defaultValue: resolveDefaultSkillAssetsDir(env, explicitDbForSkillAssets),
    }),
  );

  // [server]
  const envHost = env["LITEMEM_HOST"]?.trim();
  const host = record(
    "server.host",
    resolveFourLayer<string>({
      overrideValue: overrides.host,
      overrideSourceKind,
      envValue: envHost && envHost.length > 0 ? envHost : undefined,
      envVar: "LITEMEM_HOST",
      fileValue: file.server?.host,
      defaultValue: "127.0.0.1",
    }),
  );

  const port = record(
    "server.port",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.port),
      overrideSourceKind,
      envValue: parseNonNegativeIntOpt(env["LITEMEM_PORT"], 65535),
      envVar: "LITEMEM_PORT",
      fileValue: file.server?.port,
      defaultValue: 1940,
    }),
  );

  const maxBodyBytes = record(
    "server.max_body_bytes",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.maxBodyBytes),
      overrideSourceKind,
      envValue: parsePositiveIntOpt(env["LITEMEM_MAX_BODY_BYTES"]),
      envVar: "LITEMEM_MAX_BODY_BYTES",
      fileValue: file.server?.max_body_bytes,
      defaultValue: 2 * 1024 * 1024,
    }),
  );

  // [embedding]
  const embeddingEnabled = record(
    "embedding.enabled",
    resolveFourLayer<boolean>({
      overrideValue: overrides.embedding?.enabled,
      overrideSourceKind,
      envValue: parseBoolOpt(env["LITEMEM_EMBEDDING_ENABLED"]),
      envVar: "LITEMEM_EMBEDDING_ENABLED",
      fileValue: file.embedding?.enabled,
      defaultValue: true,
    }),
  );

  const envEmbUrl = env["LITEMEM_EMBEDDING_URL"]?.trim();
  const embeddingBaseUrl = record(
    "embedding.base_url",
    resolveFourLayer<string>({
      overrideValue: overrides.embedding?.baseUrl?.replace(/\/+$/, ""),
      overrideSourceKind,
      envValue: envEmbUrl && envEmbUrl.length > 0 ? envEmbUrl.replace(/\/+$/, "") : undefined,
      envVar: "LITEMEM_EMBEDDING_URL",
      fileValue: file.embedding?.base_url?.replace(/\/+$/, ""),
      defaultValue: "http://localhost:4141/v1",
    }),
  );

  const envEmbModel = env["LITEMEM_EMBEDDING_MODEL"]?.trim();
  const embeddingModel = record(
    "embedding.model",
    resolveFourLayer<string>({
      overrideValue: overrides.embedding?.model,
      overrideSourceKind,
      envValue: envEmbModel && envEmbModel.length > 0 ? envEmbModel : undefined,
      envVar: "LITEMEM_EMBEDDING_MODEL",
      fileValue: file.embedding?.model,
      defaultValue: "text-embedding-3-small",
    }),
  );

  const apiKey = resolveEmbeddingApiKey({
    cliApiKey: overrides.embedding?.apiKey,
    env,
    fileEmbedding: file.embedding,
    overrideSourceKind,
  });
  sources["embedding.api_key"] = apiKey.envVar
    ? { source: apiKey.source, envVar: apiKey.envVar }
    : { source: apiKey.source };
  sources["embedding.api_key_env"] =
    file.embedding?.api_key_env !== undefined ? { source: "file" } : { source: "default" };

  const embeddingTimeoutMs = record(
    "embedding.timeout_ms",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.embedding?.timeoutMs),
      overrideSourceKind,
      envValue: parsePositiveIntOpt(env["LITEMEM_EMBEDDING_TIMEOUT_MS"]),
      envVar: "LITEMEM_EMBEDDING_TIMEOUT_MS",
      fileValue: file.embedding?.timeout_ms,
      defaultValue: 5000,
    }),
  );

  const embeddingBatchSize = record(
    "embedding.batch_size",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.embedding?.batchSize),
      overrideSourceKind,
      envValue: parsePositiveIntOpt(env["LITEMEM_EMBEDDING_BATCH_SIZE"]),
      envVar: "LITEMEM_EMBEDDING_BATCH_SIZE",
      fileValue: file.embedding?.batch_size,
      defaultValue: 32,
    }),
  );

  const embeddingQueryInstruction = record(
    "embedding.query_instruction",
    resolveFourLayer<string>({
      overrideValue:
        overrides.embedding?.queryInstruction !== undefined
          ? overrides.embedding.queryInstruction.trim()
          : undefined,
      overrideSourceKind,
      envValue:
        env["LITEMEM_EMBEDDING_QUERY_INSTRUCTION"] !== undefined
          ? env["LITEMEM_EMBEDDING_QUERY_INSTRUCTION"].trim()
          : undefined,
      envVar: "LITEMEM_EMBEDDING_QUERY_INSTRUCTION",
      fileValue:
        file.embedding?.query_instruction !== undefined
          ? file.embedding.query_instruction.trim()
          : undefined,
      defaultValue: "",
    }),
  );

  // [retrieval]
  const rrfK = record(
    "retrieval.rrf_k",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.retrieval?.rrfK),
      overrideSourceKind,
      envValue: parsePositiveIntOpt(env["LITEMEM_RRF_K"]),
      envVar: "LITEMEM_RRF_K",
      fileValue: file.retrieval?.rrf_k,
      defaultValue: 60,
    }),
  );

  const bm25TopK = record(
    "retrieval.bm25_topk",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.retrieval?.bm25TopK),
      overrideSourceKind,
      envValue: parsePositiveIntOpt(env["LITEMEM_BM25_TOPK"]),
      envVar: "LITEMEM_BM25_TOPK",
      fileValue: file.retrieval?.bm25_topk,
      defaultValue: 30,
    }),
  );

  const vecTopK = record(
    "retrieval.vec_topk",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.retrieval?.vecTopK),
      overrideSourceKind,
      envValue: parsePositiveIntOpt(env["LITEMEM_VEC_TOPK"]),
      envVar: "LITEMEM_VEC_TOPK",
      fileValue: file.retrieval?.vec_topk,
      defaultValue: 30,
    }),
  );

  const scopeBoost = record(
    "retrieval.scope_boost",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.retrieval?.scopeBoost),
      overrideSourceKind,
      envValue: parsePositiveNumberOpt(env["LITEMEM_SCOPE_BOOST"]),
      envVar: "LITEMEM_SCOPE_BOOST",
      fileValue: file.retrieval?.scope_boost,
      defaultValue: 1.1,
    }),
  );

  const otherRepoBoost = record(
    "retrieval.other_repo_boost",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.retrieval?.otherRepoBoost),
      overrideSourceKind,
      envValue: parsePositiveNumberOpt(env["LITEMEM_OTHER_REPO_BOOST"]),
      envVar: "LITEMEM_OTHER_REPO_BOOST",
      fileValue: file.retrieval?.other_repo_boost,
      defaultValue: 0.8,
    }),
  );

  const defaultSearchLimit = record(
    "retrieval.default_search_limit",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.retrieval?.defaultSearchLimit),
      overrideSourceKind,
      envValue: undefined,
      fileValue: file.retrieval?.default_search_limit,
      defaultValue: 10,
    }),
  );

  const maxQueryTokens = record(
    "retrieval.max_query_tokens",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.retrieval?.maxQueryTokens),
      overrideSourceKind,
      envValue: undefined,
      fileValue: file.retrieval?.max_query_tokens,
      defaultValue: 64,
    }),
  );

  // [conflict_guard]
  const conflictCosineThreshold = record(
    "conflict_guard.cosine_threshold",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.conflictGuard?.cosineThreshold),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_CONFLICT_COSINE"]),
      envVar: "LITEMEM_CONFLICT_COSINE",
      fileValue: file.conflict_guard?.cosine_threshold,
      defaultValue: 0.84,
    }),
  );

  const conflictLexicalOverlap = record(
    "conflict_guard.lexical_overlap_threshold",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.conflictGuard?.lexicalOverlapThreshold),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_CONFLICT_LEXICAL"]),
      envVar: "LITEMEM_CONFLICT_LEXICAL",
      fileValue: file.conflict_guard?.lexical_overlap_threshold,
      defaultValue: 0.62,
    }),
  );

  const conflictTitleOverlap = record(
    "conflict_guard.title_overlap_threshold",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.conflictGuard?.titleOverlapThreshold),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_CONFLICT_TITLE"]),
      envVar: "LITEMEM_CONFLICT_TITLE",
      fileValue: file.conflict_guard?.title_overlap_threshold,
      defaultValue: 0.8,
    }),
  );

  const conflictMaxSimilar = record(
    "conflict_guard.max_similar",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.conflictGuard?.maxSimilar),
      overrideSourceKind,
      envValue: undefined,
      fileValue: file.conflict_guard?.max_similar,
      defaultValue: 3,
    }),
  );

  // [recall] & [recall.heuristic]
  const recallDefaultLimit = record(
    "recall.limit",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.recall?.defaultLimit),
      overrideSourceKind,
      envValue: undefined,
      fileValue: file.recall?.limit,
      defaultValue: 5,
    }),
  );

  const consensusMinVec = record(
    "recall.heuristic.consensus_min_vec",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.recall?.consensusMinVec),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_RECALL_CONSENSUS_VEC"]),
      envVar: "LITEMEM_RECALL_CONSENSUS_VEC",
      fileValue: file.recall?.heuristic?.consensus_min_vec,
      defaultValue: 0.44,
    }),
  );

  const strongVecThreshold = record(
    "recall.heuristic.strong_vec_threshold",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.recall?.strongVecThreshold),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_RECALL_STRONG_VEC"]),
      envVar: "LITEMEM_RECALL_STRONG_VEC",
      fileValue: file.recall?.heuristic?.strong_vec_threshold,
      defaultValue: 0.64,
    }),
  );

  const strongBm25Threshold = record(
    "recall.heuristic.strong_bm25_threshold",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.recall?.strongBm25Threshold),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_RECALL_STRONG_BM25"]),
      envVar: "LITEMEM_RECALL_STRONG_BM25",
      fileValue: file.recall?.heuristic?.strong_bm25_threshold,
      defaultValue: 4.0,
    }),
  );

  const titleKeywordMinCoverage = record(
    "recall.heuristic.title_keyword_min_coverage",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.recall?.titleKeywordMinCoverage),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_RECALL_TITLE_COVERAGE"]),
      envVar: "LITEMEM_RECALL_TITLE_COVERAGE",
      fileValue: file.recall?.heuristic?.title_keyword_min_coverage,
      defaultValue: 0.5,
    }),
  );

  const crossRepoConsensusMinVec = record(
    "recall.heuristic.cross_repo_consensus_min_vec",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.recall?.crossRepoConsensusMinVec),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_RECALL_CROSS_REPO_CONSENSUS_VEC"]),
      envVar: "LITEMEM_RECALL_CROSS_REPO_CONSENSUS_VEC",
      fileValue: file.recall?.heuristic?.cross_repo_consensus_min_vec,
      defaultValue: 0.5,
    }),
  );

  const crossRepoStrongVecThreshold = record(
    "recall.heuristic.cross_repo_strong_vec_threshold",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.recall?.crossRepoStrongVecThreshold),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_RECALL_CROSS_REPO_STRONG_VEC"]),
      envVar: "LITEMEM_RECALL_CROSS_REPO_STRONG_VEC",
      fileValue: file.recall?.heuristic?.cross_repo_strong_vec_threshold,
      defaultValue: 0.72,
    }),
  );

  const crossRepoStrongBm25Threshold = record(
    "recall.heuristic.cross_repo_strong_bm25_threshold",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.recall?.crossRepoStrongBm25Threshold),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_RECALL_CROSS_REPO_STRONG_BM25"]),
      envVar: "LITEMEM_RECALL_CROSS_REPO_STRONG_BM25",
      fileValue: file.recall?.heuristic?.cross_repo_strong_bm25_threshold,
      defaultValue: 6.0,
    }),
  );

  const crossRepoTitleKeywordMinCoverage = record(
    "recall.heuristic.cross_repo_title_keyword_min_coverage",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.recall?.crossRepoTitleKeywordMinCoverage),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_RECALL_CROSS_REPO_TITLE_COVERAGE"]),
      envVar: "LITEMEM_RECALL_CROSS_REPO_TITLE_COVERAGE",
      fileValue: file.recall?.heuristic?.cross_repo_title_keyword_min_coverage,
      defaultValue: 0.65,
    }),
  );

  const recallEmbeddingTimeoutMs = record(
    "recall.heuristic.embedding_timeout_ms",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.recall?.embeddingTimeoutMs),
      overrideSourceKind,
      envValue: parsePositiveIntOpt(env["LITEMEM_RECALL_EMBEDDING_TIMEOUT_MS"]),
      envVar: "LITEMEM_RECALL_EMBEDDING_TIMEOUT_MS",
      fileValue: file.recall?.heuristic?.embedding_timeout_ms,
      defaultValue: 1200,
    }),
  );

  // [bootstrap]
  const bootstrapMaxTokens = record(
    "bootstrap.max_tokens",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.bootstrap?.defaultMaxTokens),
      overrideSourceKind,
      envValue: parsePositiveIntOpt(env["LITEMEM_BOOTSTRAP_MAX_TOKENS"]),
      envVar: "LITEMEM_BOOTSTRAP_MAX_TOKENS",
      fileValue: file.bootstrap?.max_tokens,
      defaultValue: 5000,
    }),
  );

  const bootstrapTitleMapLimit = record(
    "bootstrap.title_map_limit",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.bootstrap?.defaultTitleMapLimit),
      overrideSourceKind,
      envValue: parsePositiveIntOpt(env["LITEMEM_BOOTSTRAP_TITLE_MAP_LIMIT"]),
      envVar: "LITEMEM_BOOTSTRAP_TITLE_MAP_LIMIT",
      fileValue: file.bootstrap?.title_map_limit,
      defaultValue: 20,
    }),
  );

  const bootstrapReservedTokens = record(
    "bootstrap.title_map_reserved_tokens",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.bootstrap?.titleMapReservedTokens),
      overrideSourceKind,
      envValue: undefined,
      fileValue: file.bootstrap?.title_map_reserved_tokens,
      defaultValue: 1000,
    }),
  );

  // [doctor] (Core consolidation config)
  const staleFactDays = record(
    "doctor.stale_fact_days",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.consolidation?.staleFactDays),
      overrideSourceKind,
      envValue: parsePositiveIntOpt(env["LITEMEM_CONSOLIDATE_STALE_FACT_DAYS"]),
      envVar: "LITEMEM_CONSOLIDATE_STALE_FACT_DAYS",
      fileValue: file.doctor?.stale_fact_days,
      defaultValue: 90,
    }),
  );

  const nearDuplicateCosine = record(
    "doctor.near_duplicate_cosine",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.consolidation?.nearDuplicateCosine),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_CONSOLIDATE_NEAR_DUP_COSINE"]),
      envVar: "LITEMEM_CONSOLIDATE_NEAR_DUP_COSINE",
      fileValue: file.doctor?.near_duplicate_cosine,
      defaultValue: 0.76,
    }),
  );

  const skillPromoteCosine = record(
    "doctor.skill_promote_cosine",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.consolidation?.skillPromoteCosine),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_CONSOLIDATE_SKILL_PROMOTE_COSINE"]),
      envVar: "LITEMEM_CONSOLIDATE_SKILL_PROMOTE_COSINE",
      fileValue: file.doctor?.skill_promote_cosine,
      defaultValue: 0.68,
    }),
  );

  const skillAbsorbCosine = record(
    "doctor.skill_absorb_cosine",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.consolidation?.skillAbsorbCosine),
      overrideSourceKind,
      envValue: parseNumberOpt(env["LITEMEM_CONSOLIDATE_SKILL_ABSORB_COSINE"]),
      envVar: "LITEMEM_CONSOLIDATE_SKILL_ABSORB_COSINE",
      fileValue: file.doctor?.skill_absorb_cosine,
      defaultValue: 0.7,
    }),
  );

  const usageFlushIntervalMs = record(
    "doctor.usage_flush_interval_ms",
    resolveFourLayer<number>({
      overrideValue: finiteNumberOrUndefined(overrides.consolidation?.usageFlushIntervalMs),
      overrideSourceKind,
      envValue: parsePositiveIntOpt(env["LITEMEM_USAGE_FLUSH_INTERVAL_MS"]),
      envVar: "LITEMEM_USAGE_FLUSH_INTERVAL_MS",
      fileValue: file.doctor?.usage_flush_interval_ms,
      defaultValue: 5000,
    }),
  );

  // [d2d_calibration]
  const d2dMode = record(
    "d2d_calibration.mode",
    resolveFourLayer<D2dCalibrationMode>({
      overrideValue: overrides.d2dCalibration?.mode,
      overrideSourceKind,
      envValue: parseD2dCalibrationModeOpt(env["LITEMEM_D2D_CALIBRATION_MODE"]),
      envVar: "LITEMEM_D2D_CALIBRATION_MODE",
      fileValue: file.d2d_calibration?.mode,
      defaultValue: "auto",
    }),
  );

  const config: LiteMemConfig = {
    dbPath,
    skillAssetsDir,
    host,
    port,
    maxBodyBytes,
    embedding: {
      enabled: embeddingEnabled,
      baseUrl: embeddingBaseUrl,
      model: embeddingModel,
      apiKey: apiKey.value,
      timeoutMs: embeddingTimeoutMs,
      batchSize: embeddingBatchSize,
      queryInstruction: embeddingQueryInstruction,
    },
    retrieval: {
      rrfK,
      bm25TopK,
      vecTopK,
      scopeBoost,
      otherRepoBoost,
      bm25Weights: overrides.retrieval?.bm25Weights ?? [0, 0, 0, 3.0, 2.5, 1.0],
      defaultSearchLimit,
      maxQueryTokens,
    },
    conflictGuard: {
      cosineThreshold: conflictCosineThreshold,
      lexicalOverlapThreshold: conflictLexicalOverlap,
      titleOverlapThreshold: conflictTitleOverlap,
      maxSimilar: conflictMaxSimilar,
    },
    recall: {
      defaultLimit: recallDefaultLimit,
      consensusMinVec,
      strongVecThreshold,
      strongBm25Threshold,
      titleKeywordMinCoverage,
      crossRepoConsensusMinVec,
      crossRepoStrongVecThreshold,
      crossRepoStrongBm25Threshold,
      crossRepoTitleKeywordMinCoverage,
      embeddingTimeoutMs: recallEmbeddingTimeoutMs,
    },
    bootstrap: {
      defaultMaxTokens: bootstrapMaxTokens,
      defaultTitleMapLimit: bootstrapTitleMapLimit,
      titleMapReservedTokens: bootstrapReservedTokens,
    },
    consolidation: {
      staleFactDays,
      nearDuplicateCosine,
      skillPromoteCosine,
      skillAbsorbCosine,
      usageFlushIntervalMs,
    },
    d2dCalibration: {
      mode: d2dMode,
    },
    explicitOverrides: {
      conflictGuardCosine: sources["conflict_guard.cosine_threshold"]!.source !== "default",
      nearDuplicateCosine: sources["doctor.near_duplicate_cosine"]!.source !== "default",
      skillPromoteCosine: sources["doctor.skill_promote_cosine"]!.source !== "default",
      skillAbsorbCosine: sources["doctor.skill_absorb_cosine"]!.source !== "default",
    },
  };

  return {
    config,
    sources,
    configPath: loaded.path,
    fileExists: loaded.exists,
    skippedByTestIsolation: loaded.skippedByTestIsolation,
    etag: loaded.etag,
    file,
    apiKey,
  };
}

export function resolveConfig(
  overrides: PartialLiteMemConfig = {},
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveConfigOptions,
): LiteMemConfig {
  return resolveConfigWithSources(overrides, env, options).config;
}

export interface MaskedEffectiveCoreConfig {
  server: {
    host: string;
    port: number;
    url: string;
    max_body_bytes: number;
  };
  storage: {
    db_path: string;
    skill_assets_dir: string;
  };
  embedding: {
    enabled: boolean;
    base_url: string;
    model: string;
    api_key_configured: boolean;
    api_key_masked: string;
    api_key_source: ConfigFieldSource;
    api_key_env: string;
    timeout_ms: number;
    batch_size: number;
    query_instruction: string;
  };
  bootstrap: {
    max_tokens: number;
    title_map_limit: number;
    title_map_reserved_tokens: number;
  };
  retrieval: {
    rrf_k: number;
    bm25_topk: number;
    vec_topk: number;
    scope_boost: number;
    other_repo_boost: number;
    default_search_limit: number;
    max_query_tokens: number;
  };
  conflict_guard: {
    cosine_threshold: number;
    lexical_overlap_threshold: number;
    title_overlap_threshold: number;
    max_similar: number;
  };
  d2d_calibration: {
    mode: D2dCalibrationMode;
  };
  recall: {
    limit: number;
    heuristic: {
      consensus_min_vec: number;
      strong_vec_threshold: number;
      strong_bm25_threshold: number;
      title_keyword_min_coverage: number;
      cross_repo_consensus_min_vec: number;
      cross_repo_strong_vec_threshold: number;
      cross_repo_strong_bm25_threshold: number;
      cross_repo_title_keyword_min_coverage: number;
      embedding_timeout_ms: number;
    };
  };
  doctor: {
    stale_fact_days: number;
    near_duplicate_cosine: number;
    skill_promote_cosine: number;
    skill_absorb_cosine: number;
    usage_flush_interval_ms: number;
  };
}

export interface EffectiveConfigSnapshot {
  config_path: string;
  exists: boolean;
  etag: string;
  file: MaskedLiteMemConfigFile;
  effective: {
    core: MaskedEffectiveCoreConfig;
    adapters: {
      dsh: ResolvedAdapterEffectiveConfig;
      codex: ResolvedAdapterEffectiveConfig;
    };
  };
  sources: Record<string, ConfigFieldSource>;
}

/**
 * Build a complete masked configuration snapshot (file + Core effective + DSH/Codex
 * adapter previews + full per-field source provenance), shared by `GET /v1/config`
 * and `litemem config show`.
 */
export function buildEffectiveConfigSnapshot(
  overrides: PartialLiteMemConfig = {},
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveConfigOptions,
): EffectiveConfigSnapshot {
  const coreResolved = resolveConfigWithSources(overrides, env, options);
  const sharedFileOptions: ResolveConfigOptions & { env: NodeJS.ProcessEnv } = {
    ...options,
    env,
    fileConfig: coreResolved.file,
  };
  const dshResolved = resolveEffectiveAdapterConfig("dsh", sharedFileOptions);
  const codexResolved = resolveEffectiveAdapterConfig("codex", sharedFileOptions);

  const envUrl = env["LITEMEM_URL"]?.trim();
  const coreServerUrl =
    (envUrl && envUrl.length > 0 ? envUrl.replace(/\/+$/, "") : undefined) ??
    coreResolved.file.server?.url?.replace(/\/+$/, "") ??
    deriveServerUrl(coreResolved.config.host, coreResolved.config.port);

  const coreServerUrlSource: ConfigFieldSource =
    envUrl && envUrl.length > 0
      ? { source: "env", envVar: "LITEMEM_URL" }
      : coreResolved.file.server?.url !== undefined
        ? { source: "file" }
        : { source: "default" };

  const c = coreResolved.config;
  const maskedCore: MaskedEffectiveCoreConfig = {
    server: {
      host: c.host,
      port: c.port,
      url: coreServerUrl,
      max_body_bytes: c.maxBodyBytes,
    },
    storage: {
      db_path: c.dbPath,
      skill_assets_dir: c.skillAssetsDir,
    },
    embedding: {
      enabled: c.embedding.enabled,
      base_url: c.embedding.baseUrl,
      model: c.embedding.model,
      api_key_configured: coreResolved.apiKey.configured,
      api_key_masked: coreResolved.apiKey.masked,
      api_key_source: coreResolved.sources["embedding.api_key"]!,
      api_key_env: coreResolved.file.embedding?.api_key_env ?? "",
      timeout_ms: c.embedding.timeoutMs,
      batch_size: c.embedding.batchSize,
      query_instruction: c.embedding.queryInstruction ?? "",
    },
    bootstrap: {
      max_tokens: c.bootstrap.defaultMaxTokens,
      title_map_limit: c.bootstrap.defaultTitleMapLimit,
      title_map_reserved_tokens: c.bootstrap.titleMapReservedTokens,
    },
    retrieval: {
      rrf_k: c.retrieval.rrfK,
      bm25_topk: c.retrieval.bm25TopK,
      vec_topk: c.retrieval.vecTopK,
      scope_boost: c.retrieval.scopeBoost,
      other_repo_boost: c.retrieval.otherRepoBoost,
      default_search_limit: c.retrieval.defaultSearchLimit,
      max_query_tokens: c.retrieval.maxQueryTokens,
    },
    conflict_guard: {
      cosine_threshold: c.conflictGuard.cosineThreshold,
      lexical_overlap_threshold: c.conflictGuard.lexicalOverlapThreshold,
      title_overlap_threshold: c.conflictGuard.titleOverlapThreshold,
      max_similar: c.conflictGuard.maxSimilar,
    },
    d2d_calibration: {
      mode: c.d2dCalibration.mode,
    },
    recall: {
      limit: c.recall.defaultLimit,
      heuristic: {
        consensus_min_vec: c.recall.consensusMinVec,
        strong_vec_threshold: c.recall.strongVecThreshold,
        strong_bm25_threshold: c.recall.strongBm25Threshold,
        title_keyword_min_coverage: c.recall.titleKeywordMinCoverage,
        cross_repo_consensus_min_vec: c.recall.crossRepoConsensusMinVec,
        cross_repo_strong_vec_threshold: c.recall.crossRepoStrongVecThreshold,
        cross_repo_strong_bm25_threshold: c.recall.crossRepoStrongBm25Threshold,
        cross_repo_title_keyword_min_coverage: c.recall.crossRepoTitleKeywordMinCoverage,
        embedding_timeout_ms: c.recall.embeddingTimeoutMs,
      },
    },
    doctor: {
      stale_fact_days: c.consolidation.staleFactDays,
      near_duplicate_cosine: c.consolidation.nearDuplicateCosine,
      skill_promote_cosine: c.consolidation.skillPromoteCosine,
      skill_absorb_cosine: c.consolidation.skillAbsorbCosine,
      usage_flush_interval_ms: c.consolidation.usageFlushIntervalMs,
    },
  };

  // Merge sources: base fields from Core + adapter-only fields from DSH + adapter-prefixed sources.
  const mergedSources: Record<string, ConfigFieldSource> = {
    ...dshResolved.sources,
    ...coreResolved.sources,
    "server.url": coreServerUrlSource,
  };
  for (const [k, v] of Object.entries(dshResolved.sources)) {
    if (v.source === "file:adapter") {
      mergedSources[`adapters.dsh.${k}`] = v;
    }
  }
  for (const [k, v] of Object.entries(codexResolved.sources)) {
    if (k === "adapters.codex.idle_exit_ms") {
      mergedSources[k] = v;
    } else if (v.source === "file:adapter") {
      mergedSources[`adapters.codex.${k}`] = v;
    }
  }

  return {
    config_path: coreResolved.configPath,
    exists: coreResolved.fileExists,
    etag: coreResolved.etag,
    file: maskConfigFile(coreResolved.file),
    effective: {
      core: maskedCore,
      adapters: {
        dsh: dshResolved.config,
        codex: codexResolved.config,
      },
    },
    sources: mergedSources,
  };
}
