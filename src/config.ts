import os from "node:os";
import path from "node:path";
import type { D2dCalibrationMode, LiteMemConfig, PartialLiteMemConfig } from "./types.ts";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseNumber(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === "") return fallback;
  const lowered = raw.trim().toLowerCase();
  if (lowered === "false" || lowered === "0" || lowered === "no" || lowered === "off") return false;
  if (lowered === "true" || lowered === "1" || lowered === "yes" || lowered === "on") return true;
  return fallback;
}

function parseD2dCalibrationMode(
  raw: string | undefined,
  fallback: D2dCalibrationMode,
): D2dCalibrationMode {
  if (raw === undefined || raw === "") return fallback;
  const lowered = raw.trim().toLowerCase();
  if (lowered === "auto" || lowered === "off") return lowered;
  return fallback;
}

function hasExplicitFiniteNumber(
  overrideValue: number | undefined,
  envRaw: string | undefined,
): boolean {
  if (typeof overrideValue === "number" && Number.isFinite(overrideValue)) {
    return true;
  }
  if (envRaw !== undefined && envRaw.trim().length > 0) {
    const parsed = Number.parseFloat(envRaw);
    if (Number.isFinite(parsed)) {
      return true;
    }
  }
  return false;
}

function isConcreteDbFilePath(dbPath: string | undefined): dbPath is string {
  if (!dbPath) return false;
  const trimmed = dbPath.trim();
  return trimmed.length > 0 && trimmed !== ":memory:" && !trimmed.startsWith("file:");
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
  const envOverride = env.LITEMEM_SKILL_ASSETS_DIR?.trim();
  if (envOverride) return envOverride;

  const candidateDbPath =
    explicitDbPath !== undefined ? explicitDbPath.trim() : env.LITEMEM_DB_PATH?.trim();
  if (isConcreteDbFilePath(candidateDbPath)) {
    return path.join(path.dirname(path.resolve(candidateDbPath)), "skill-assets");
  }

  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  const dataRoot =
    xdgDataHome && xdgDataHome.length > 0
      ? xdgDataHome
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
      ? explicit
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

export function resolveConfig(
  overrides: PartialLiteMemConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): LiteMemConfig {
  const defaultDbPath = path.join(os.homedir(), ".litemem", "litemem.db");
  const explicitSkillAssetsDir = overrides.skillAssetsDir?.trim();

  return {
    dbPath: overrides.dbPath ?? env.LITEMEM_DB_PATH ?? defaultDbPath,
    skillAssetsDir:
      explicitSkillAssetsDir && explicitSkillAssetsDir.length > 0
        ? explicitSkillAssetsDir
        : resolveDefaultSkillAssetsDir(env, overrides.dbPath),
    host: overrides.host ?? env.LITEMEM_HOST ?? "127.0.0.1",
    port: overrides.port ?? parseNonNegativeInt(env.LITEMEM_PORT, 1940),
    maxBodyBytes: overrides.maxBodyBytes ?? parsePositiveInt(env.LITEMEM_MAX_BODY_BYTES, 2 * 1024 * 1024),
    embedding: {
      enabled: overrides.embedding?.enabled ?? parseBool(env.LITEMEM_EMBEDDING_ENABLED, true),
      baseUrl: (overrides.embedding?.baseUrl ?? env.LITEMEM_EMBEDDING_URL ?? "http://localhost:4141/v1").replace(
        /\/+$/,
        "",
      ),
      model: overrides.embedding?.model ?? env.LITEMEM_EMBEDDING_MODEL ?? "text-embedding-3-small",
      apiKey:
        overrides.embedding?.apiKey ??
        env.LITEMEM_EMBEDDING_API_KEY ??
        env.OPENAI_API_KEY ??
        "",
      timeoutMs: overrides.embedding?.timeoutMs ?? parsePositiveInt(env.LITEMEM_EMBEDDING_TIMEOUT_MS, 5000),
      batchSize: overrides.embedding?.batchSize ?? parsePositiveInt(env.LITEMEM_EMBEDDING_BATCH_SIZE, 32),
      queryInstruction: (
        overrides.embedding?.queryInstruction ??
        env.LITEMEM_EMBEDDING_QUERY_INSTRUCTION ??
        ""
      ).trim(),
    },
    retrieval: {
      rrfK: overrides.retrieval?.rrfK ?? parsePositiveInt(env.LITEMEM_RRF_K, 60),
      bm25TopK: overrides.retrieval?.bm25TopK ?? parsePositiveInt(env.LITEMEM_BM25_TOPK, 30),
      vecTopK: overrides.retrieval?.vecTopK ?? parsePositiveInt(env.LITEMEM_VEC_TOPK, 30),
      scopeBoost: overrides.retrieval?.scopeBoost ?? parsePositiveNumber(env.LITEMEM_SCOPE_BOOST, 1.1),
      otherRepoBoost:
        overrides.retrieval?.otherRepoBoost ?? parsePositiveNumber(env.LITEMEM_OTHER_REPO_BOOST, 0.8),
      bm25Weights: overrides.retrieval?.bm25Weights ?? [0, 0, 0, 3.0, 2.5, 1.0],
      defaultSearchLimit: overrides.retrieval?.defaultSearchLimit ?? 10,
      maxQueryTokens: overrides.retrieval?.maxQueryTokens ?? 64,
    },
    conflictGuard: {
      cosineThreshold:
        overrides.conflictGuard?.cosineThreshold ?? parseNumber(env.LITEMEM_CONFLICT_COSINE, 0.84),
      lexicalOverlapThreshold:
        overrides.conflictGuard?.lexicalOverlapThreshold ?? parseNumber(env.LITEMEM_CONFLICT_LEXICAL, 0.62),
      titleOverlapThreshold:
        overrides.conflictGuard?.titleOverlapThreshold ?? parseNumber(env.LITEMEM_CONFLICT_TITLE, 0.8),
      maxSimilar: overrides.conflictGuard?.maxSimilar ?? 3,
    },
    recall: {
      defaultLimit: overrides.recall?.defaultLimit ?? 5,
      consensusMinVec:
        overrides.recall?.consensusMinVec ?? parseNumber(env.LITEMEM_RECALL_CONSENSUS_VEC, 0.44),
      strongVecThreshold:
        overrides.recall?.strongVecThreshold ?? parseNumber(env.LITEMEM_RECALL_STRONG_VEC, 0.64),
      strongBm25Threshold:
        overrides.recall?.strongBm25Threshold ?? parseNumber(env.LITEMEM_RECALL_STRONG_BM25, 4.0),
      titleKeywordMinCoverage:
        overrides.recall?.titleKeywordMinCoverage ?? parseNumber(env.LITEMEM_RECALL_TITLE_COVERAGE, 0.5),
      crossRepoConsensusMinVec:
        overrides.recall?.crossRepoConsensusMinVec ??
        parseNumber(env.LITEMEM_RECALL_CROSS_REPO_CONSENSUS_VEC, 0.5),
      crossRepoStrongVecThreshold:
        overrides.recall?.crossRepoStrongVecThreshold ??
        parseNumber(env.LITEMEM_RECALL_CROSS_REPO_STRONG_VEC, 0.72),
      crossRepoStrongBm25Threshold:
        overrides.recall?.crossRepoStrongBm25Threshold ??
        parseNumber(env.LITEMEM_RECALL_CROSS_REPO_STRONG_BM25, 6.0),
      crossRepoTitleKeywordMinCoverage:
        overrides.recall?.crossRepoTitleKeywordMinCoverage ??
        parseNumber(env.LITEMEM_RECALL_CROSS_REPO_TITLE_COVERAGE, 0.65),
      embeddingTimeoutMs:
        overrides.recall?.embeddingTimeoutMs ??
        parsePositiveInt(env.LITEMEM_RECALL_EMBEDDING_TIMEOUT_MS, 1200),
    },
    bootstrap: {
      defaultMaxTokens:
        overrides.bootstrap?.defaultMaxTokens ?? parsePositiveInt(env.LITEMEM_BOOTSTRAP_MAX_TOKENS, 5000),
      defaultTitleMapLimit:
        overrides.bootstrap?.defaultTitleMapLimit ?? parsePositiveInt(env.LITEMEM_BOOTSTRAP_TITLE_MAP_LIMIT, 20),
      titleMapReservedTokens: overrides.bootstrap?.titleMapReservedTokens ?? 1000,
    },
    consolidation: {
      staleFactDays:
        overrides.consolidation?.staleFactDays ??
        parsePositiveInt(env.LITEMEM_CONSOLIDATE_STALE_FACT_DAYS, 90),
      nearDuplicateCosine:
        overrides.consolidation?.nearDuplicateCosine ??
        parseNumber(env.LITEMEM_CONSOLIDATE_NEAR_DUP_COSINE, 0.76),
      skillPromoteCosine:
        overrides.consolidation?.skillPromoteCosine ??
        parseNumber(env.LITEMEM_CONSOLIDATE_SKILL_PROMOTE_COSINE, 0.68),
      skillAbsorbCosine:
        overrides.consolidation?.skillAbsorbCosine ??
        parseNumber(env.LITEMEM_CONSOLIDATE_SKILL_ABSORB_COSINE, 0.7),
      usageFlushIntervalMs:
        overrides.consolidation?.usageFlushIntervalMs ??
        parsePositiveInt(env.LITEMEM_USAGE_FLUSH_INTERVAL_MS, 5000),
    },
    d2dCalibration: {
      mode:
        overrides.d2dCalibration?.mode ??
        parseD2dCalibrationMode(env.LITEMEM_D2D_CALIBRATION_MODE, "auto"),
    },
    explicitOverrides: {
      conflictGuardCosine: hasExplicitFiniteNumber(
        overrides.conflictGuard?.cosineThreshold,
        env.LITEMEM_CONFLICT_COSINE,
      ),
      nearDuplicateCosine: hasExplicitFiniteNumber(
        overrides.consolidation?.nearDuplicateCosine,
        env.LITEMEM_CONSOLIDATE_NEAR_DUP_COSINE,
      ),
      skillPromoteCosine: hasExplicitFiniteNumber(
        overrides.consolidation?.skillPromoteCosine,
        env.LITEMEM_CONSOLIDATE_SKILL_PROMOTE_COSINE,
      ),
      skillAbsorbCosine: hasExplicitFiniteNumber(
        overrides.consolidation?.skillAbsorbCosine,
        env.LITEMEM_CONSOLIDATE_SKILL_ABSORB_COSINE,
      ),
    },
  };
}
