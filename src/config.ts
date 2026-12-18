import os from "node:os";
import path from "node:path";
import type { LiteMemConfig, PartialLiteMemConfig } from "./types.ts";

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

export function resolveConfig(
  overrides: PartialLiteMemConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): LiteMemConfig {
  const defaultDbPath = path.join(os.homedir(), ".litemem", "litemem.db");

  return {
    dbPath: overrides.dbPath ?? env.LITEMEM_DB_PATH ?? defaultDbPath,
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
  };
}
