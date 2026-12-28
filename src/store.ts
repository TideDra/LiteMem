import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { resolveConfig } from "./config.ts";
import {
  buildDefaultD2dState,
  computeCorpusD2dBaseline,
  extractConfiguredD2dThresholds,
  findLatestCalibratedDimForModel,
  fitD2dCalibration,
  hydratePersistedD2dState,
  insertD2dEventsAndPrune,
  loadD2dEvents,
  loadPersistedD2dState,
  savePersistedD2dState,
  shouldRecomputeCorpusBaseline,
  type NormalizedD2dFeedbackEvent,
} from "./d2d-calibration.ts";
import { openDatabase, withTransaction } from "./db.ts";
import {
  blobToFloat32,
  extractMarkdownSections,
  float32ToBlob,
  formatEmbeddingInput,
  formatQueryForEmbedding,
  normalizeVector,
  OpenAIEmbeddingClient,
  type EmbedOptions,
  type EmbeddingProvider,
} from "./embedding.ts";

export { extractMarkdownSections };
export const SKILL_SUMMARY_PREVIEW_CHARS = 320;
import { computeContentHash, estimateTokens, generateMemoryId } from "./id.ts";
import {
  buildFtsQuery,
  computeLexicalSimilarity,
  extractQuerySegments,
  extractTokenSet,
  tokenizeForFts,
} from "./tokenizer.ts";
import {
  D2D_CALIBRATION_SOURCES,
  D2D_CALIBRATION_TASKS,
  DEFAULT_DOCTOR_COOLDOWN_TTL_MS,
  DOCTOR_COOLDOWN_CATEGORIES,
  DOCTOR_COOLDOWN_SOURCES,
  EMBED_MODES,
  MAX_D2D_FEEDBACK_BATCH,
  MAX_D2D_FEEDBACK_WEIGHT,
  MAX_D2D_PAIR_KEY_CHARS,
  MAX_DOCTOR_COOLDOWN_TTL_MS,
  MAX_EMBED_TEXT_CHARS,
  MAX_EMBED_TEXTS_PER_REQUEST,
  MEMORY_KINDS,
  MEMORY_LIST_SORTS,
  MEMORY_LIST_STATUSES,
  MEMORY_ORIGINS,
  MEMORY_STATUSES,
  RECENT_REVISION_SOURCES,
  REVISION_ACTIONS,
  type BootstrapParams,
  type BootstrapResponse,
  type CreateParams,
  type CreateResponse,
  type D2dCalibrationFeedbackSource,
  type D2dCalibrationState,
  type D2dCalibrationTask,
  type D2dThresholds,
  type DeleteDoctorCooldownsResponse,
  type DeleteParams,
  type DeleteResponse,
  type DoctorColdStaleFact,
  type DoctorCooldownCategory,
  type DoctorCooldownRecord,
  type DoctorCooldownSource,
  type DoctorDeadPathCandidate,
  type DoctorMemoryBrief,
  type DoctorNearDuplicateCluster,
  type DoctorParams,
  type DoctorReport,
  type DoctorSkillPromotionCluster,
  type DoctorSuppressedCandidate,
  type EmbedMode,
  type EmbedTextsParams,
  type EmbedTextsResult,
  type EmbeddingStatusSummary,
  type HealthResponse,
  type ListMemoriesPageParams,
  type ListMemoriesPageResponse,
  type ListParams,
  type ListRecentRevisionsParams,
  type ListRecentRevisionsResult,
  type ListResponse,
  type LiteMemConfig,
  type MemoryKind,
  type MemoryListSort,
  type MemoryListStatusFilter,
  type MemoryOrigin,
  type MemoryRecord,
  type MemoryRevisionItem,
  type MemoryStatus,
  type PartialLiteMemConfig,
  type RecallParams,
  type RecallResponse,
  type RecentRevisionItem,
  type RecentRevisionSourceFilter,
  type RecordD2dFeedbackParams,
  type RecordD2dFeedbackResponse,
  type RecordDoctorCooldownInput,
  type RecordDoctorCooldownsResponse,
  type ReindexParams,
  type ReindexResponse,
  type RestoreParams,
  type RestoreResponse,
  type RetrievalMode,
  type RevisionAction,
  type RevisionRecord,
  type SearchParams,
  type SearchResponse,
  type SearchResultItem,
  type SessionRevisionItem,
  type SimilarCandidate,
  type StatsResponse,
  type TitleMapItem,
  type UpdateParams,
  type UpdateResponse,
  type WatchCandidatesParams,
  type WatchCandidatesResponse,
} from "./types.ts";
import { dotProduct, VectorCache, type VectorEntry } from "./vector-cache.ts";
import { WriteQueue } from "./write-queue.ts";

export class LiteMemError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    statusCode: number = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LiteMemError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

interface RawMemoryRow {
  id: string;
  kind: string;
  scope: string;
  title: string;
  applies_when: string;
  content: string;
  keywords: string;
  origin: string;
  pinned: number;
  status: string;
  superseded_by: string | null;
  content_hash: string;
  source_session: string;
  created_at: number;
  updated_at: number;
  last_confirmed_at: number;
  recall_count?: number;
  last_recalled_at?: number;
}

interface RawDoctorCooldownRow {
  fingerprint: string;
  category: string;
  source: string;
  reason: string | null;
  reviewed_at: number;
  expires_at: number;
}

const MAX_DOCTOR_COOLDOWN_BATCH = 50;
const MAX_DOCTOR_COOLDOWN_FINGERPRINT_CHARS = 512;
const MAX_DOCTOR_COOLDOWN_REASON_CHARS = 500;
const CONFLICT_CANDIDATE_TTL_MS = 15 * 60 * 1000;
const MAX_PENDING_CONFLICT_CANDIDATES = 200;

interface PendingConflictGuardEntry {
  scope: string;
  contentHash: string;
  sourceSession: string;
  model: string;
  dim: number;
  candidates: Array<{ memoryId: string; cosine: number }>;
  recordedAt: number;
}

function buildConflictPairKey(contentHash: string, candidateMemoryId: string): string {
  return `cg:${sha256Hex(`${contentHash}:${candidateMemoryId}`).slice(0, 24)}`;
}

function validateD2dFeedbackEvents(params: unknown): NormalizedD2dFeedbackEvent[] {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new LiteMemError("VALIDATION_ERROR", "Expected JSON object body with events array", 400);
  }
  const rawEvents = (params as { events?: unknown }).events;
  if (!Array.isArray(rawEvents)) {
    throw new LiteMemError("VALIDATION_ERROR", 'Field "events" must be an array', 400);
  }
  if (rawEvents.length < 1 || rawEvents.length > MAX_D2D_FEEDBACK_BATCH) {
    throw new LiteMemError(
      "VALIDATION_ERROR",
      `Field "events" must contain between 1 and ${MAX_D2D_FEEDBACK_BATCH} items (got ${rawEvents.length})`,
      400,
    );
  }

  const normalized: NormalizedD2dFeedbackEvent[] = [];
  for (let i = 0; i < rawEvents.length; i++) {
    const raw = rawEvents[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new LiteMemError("VALIDATION_ERROR", `events[${i}] must be a JSON object`, 400);
    }
    const obj = raw as Record<string, unknown>;

    const rawTask = obj["task"];
    if (
      typeof rawTask !== "string" ||
      !(D2D_CALIBRATION_TASKS as readonly string[]).includes(rawTask)
    ) {
      throw new LiteMemError(
        "VALIDATION_ERROR",
        `events[${i}].task must be one of: ${D2D_CALIBRATION_TASKS.join(", ")}`,
        400,
      );
    }

    const rawCosine = obj["cosine"];
    if (
      typeof rawCosine !== "number" ||
      !Number.isFinite(rawCosine) ||
      rawCosine < -1 ||
      rawCosine > 1
    ) {
      throw new LiteMemError(
        "VALIDATION_ERROR",
        `events[${i}].cosine must be a finite number in [-1, 1]`,
        400,
      );
    }

    const rawLabel = obj["label"];
    if (rawLabel !== 0 && rawLabel !== 1) {
      throw new LiteMemError("VALIDATION_ERROR", `events[${i}].label must be 0 or 1`, 400);
    }

    let weight = 1.0;
    if (obj["weight"] !== undefined) {
      const rawWeight = obj["weight"];
      if (
        typeof rawWeight !== "number" ||
        !Number.isFinite(rawWeight) ||
        rawWeight <= 0 ||
        rawWeight > MAX_D2D_FEEDBACK_WEIGHT
      ) {
        throw new LiteMemError(
          "VALIDATION_ERROR",
          `events[${i}].weight must be a finite number in (0, ${MAX_D2D_FEEDBACK_WEIGHT}]`,
          400,
        );
      }
      weight = rawWeight;
    }

    let source: D2dCalibrationFeedbackSource = "manual";
    if (obj["source"] !== undefined) {
      const rawSource = obj["source"];
      if (
        typeof rawSource !== "string" ||
        !(D2D_CALIBRATION_SOURCES as readonly string[]).includes(rawSource)
      ) {
        throw new LiteMemError(
          "VALIDATION_ERROR",
          `events[${i}].source must be one of: ${D2D_CALIBRATION_SOURCES.join(", ")}`,
          400,
        );
      }
      source = rawSource as D2dCalibrationFeedbackSource;
    }

    let pairKey: string | null = null;
    if (obj["pair_key"] !== undefined && obj["pair_key"] !== null) {
      const rawPairKey = obj["pair_key"];
      if (typeof rawPairKey !== "string") {
        throw new LiteMemError("VALIDATION_ERROR", `events[${i}].pair_key must be a string`, 400);
      }
      const trimmed = rawPairKey.trim();
      if (trimmed.length > MAX_D2D_PAIR_KEY_CHARS) {
        throw new LiteMemError(
          "VALIDATION_ERROR",
          `events[${i}].pair_key must be at most ${MAX_D2D_PAIR_KEY_CHARS} characters`,
          400,
        );
      }
      pairKey = trimmed.length > 0 ? trimmed : null;
    }

    normalized.push({
      task: rawTask as D2dCalibrationTask,
      cosine: rawCosine,
      label: rawLabel,
      weight,
      source,
      pair_key: pairKey,
    });
  }

  return normalized;
}

function sha256Hex(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function computeNearDuplicateFingerprint(
  members: readonly { id: string; updated_at: number }[],
): string {
  const sortedMembers = members.map((m) => `${m.id}@${m.updated_at}`).sort();
  const canonical = JSON.stringify({
    v: 1,
    category: "near_duplicate",
    members: sortedMembers,
  });
  return `near_duplicate:${sha256Hex(canonical)}`;
}

function computeSkillPromotionFingerprint(
  type: "promote_new" | "absorb_into_skill",
  members: readonly { id: string; updated_at: number }[],
  targetSkill?: { id: string; updated_at: number },
): string {
  const sortedMembers = members.map((m) => `${m.id}@${m.updated_at}`).sort();
  const canonical = JSON.stringify({
    v: 1,
    category: "skill_promotion",
    type,
    target_skill: targetSkill ? `${targetSkill.id}@${targetSkill.updated_at}` : null,
    members: sortedMembers,
  });
  return `skill_promotion:${sha256Hex(canonical)}`;
}

function computeDeadPathFingerprint(
  memory: { id: string; updated_at: number },
  missingPaths: readonly string[],
): string {
  const sortedPaths = [...missingPaths].sort();
  const canonical = JSON.stringify({
    v: 1,
    category: "dead_path",
    memory: `${memory.id}@${memory.updated_at}`,
    missing_paths: sortedPaths,
  });
  return `dead_path:${sha256Hex(canonical)}`;
}

function computeColdStaleFactFingerprint(memory: { id: string; updated_at: number }): string {
  const canonical = JSON.stringify({
    v: 1,
    category: "cold_stale_fact",
    memory: `${memory.id}@${memory.updated_at}`,
  });
  return `cold_stale_fact:${sha256Hex(canonical)}`;
}

function assertDoctorCooldownCategory(category: unknown): DoctorCooldownCategory {
  if (
    typeof category !== "string" ||
    !(DOCTOR_COOLDOWN_CATEGORIES as readonly string[]).includes(category)
  ) {
    throw new LiteMemError(
      "VALIDATION_ERROR",
      `Invalid cooldown category "${String(category)}". Expected one of: ${DOCTOR_COOLDOWN_CATEGORIES.join(", ")}`,
      400,
    );
  }
  return category as DoctorCooldownCategory;
}

function assertDoctorCooldownSource(source: unknown): DoctorCooldownSource {
  if (
    typeof source !== "string" ||
    !(DOCTOR_COOLDOWN_SOURCES as readonly string[]).includes(source)
  ) {
    throw new LiteMemError(
      "VALIDATION_ERROR",
      `Invalid cooldown source "${String(source)}". Expected one of: ${DOCTOR_COOLDOWN_SOURCES.join(", ")}`,
      400,
    );
  }
  return source as DoctorCooldownSource;
}

function assertDoctorCooldownFingerprint(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new LiteMemError("VALIDATION_ERROR", "fingerprint must be a non-empty string", 400);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_DOCTOR_COOLDOWN_FINGERPRINT_CHARS) {
    throw new LiteMemError(
      "VALIDATION_ERROR",
      `fingerprint must be a non-empty string of at most ${MAX_DOCTOR_COOLDOWN_FINGERPRINT_CHARS} characters`,
      400,
    );
  }
  return trimmed;
}

function rowToMemory(row: RawMemoryRow): MemoryRecord {
  return {
    id: row.id,
    kind: row.kind as MemoryKind,
    scope: row.scope,
    title: row.title,
    applies_when: row.applies_when,
    content: row.content,
    keywords: row.keywords,
    origin: row.origin as MemoryOrigin,
    pinned: Boolean(row.pinned),
    status: row.status as MemoryStatus,
    superseded_by: row.superseded_by ?? null,
    content_hash: row.content_hash,
    source_session: row.source_session,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    last_confirmed_at: Number(row.last_confirmed_at),
    recall_count: Number(row.recall_count ?? 0),
    last_recalled_at: Number(row.last_recalled_at ?? 0),
  };
}

function assertKind(kind: unknown): MemoryKind {
  if (typeof kind !== "string" || !(MEMORY_KINDS as readonly string[]).includes(kind)) {
    throw new LiteMemError(
      "INVALID_KIND",
      `Invalid kind "${String(kind)}". Expected one of: ${MEMORY_KINDS.join(", ")}`,
      400,
    );
  }
  return kind as MemoryKind;
}

function assertOrigin(origin: unknown): MemoryOrigin {
  if (typeof origin !== "string" || !(MEMORY_ORIGINS as readonly string[]).includes(origin)) {
    throw new LiteMemError(
      "INVALID_ORIGIN",
      `Invalid origin "${String(origin)}". Expected one of: ${MEMORY_ORIGINS.join(", ")}`,
      400,
    );
  }
  return origin as MemoryOrigin;
}

function assertStatus(status: unknown): MemoryStatus {
  if (typeof status !== "string" || !(MEMORY_STATUSES as readonly string[]).includes(status)) {
    throw new LiteMemError(
      "INVALID_STATUS",
      `Invalid status "${String(status)}". Expected one of: ${MEMORY_STATUSES.join(", ")}`,
      400,
    );
  }
  return status as MemoryStatus;
}

function assertListStatus(status: unknown): MemoryListStatusFilter {
  if (typeof status !== "string" || !(MEMORY_LIST_STATUSES as readonly string[]).includes(status)) {
    throw new LiteMemError(
      "INVALID_STATUS",
      `Invalid status "${String(status)}". Expected one of: ${MEMORY_LIST_STATUSES.join(", ")}`,
      400,
    );
  }
  return status as MemoryListStatusFilter;
}

function assertListSort(sort: unknown): MemoryListSort {
  if (typeof sort !== "string" || !(MEMORY_LIST_SORTS as readonly string[]).includes(sort)) {
    throw new LiteMemError(
      "INVALID_SORT",
      `Invalid sort "${String(sort)}". Expected one of: ${MEMORY_LIST_SORTS.join(", ")}`,
      400,
    );
  }
  return sort as MemoryListSort;
}

function assertRevisionAction(action: unknown): RevisionAction {
  if (typeof action !== "string" || !(REVISION_ACTIONS as readonly string[]).includes(action)) {
    throw new LiteMemError(
      "VALIDATION_ERROR",
      `Invalid action "${String(action)}". Expected one of: ${REVISION_ACTIONS.join(", ")}`,
      400,
    );
  }
  return action as RevisionAction;
}

function assertRecentRevisionSource(source: unknown): RecentRevisionSourceFilter {
  if (
    typeof source !== "string" ||
    !(RECENT_REVISION_SOURCES as readonly string[]).includes(source)
  ) {
    throw new LiteMemError(
      "VALIDATION_ERROR",
      `Invalid source "${String(source)}". Expected one of: ${RECENT_REVISION_SOURCES.join(", ")}`,
      400,
    );
  }
  return source as RecentRevisionSourceFilter;
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/\\/gu, "\\\\").replace(/%/gu, "\\%").replace(/_/gu, "\\_");
}

function parseRevisionSnapshot(raw: string | null): Partial<MemoryRecord> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Partial<MemoryRecord>;
    }
    return null;
  } catch {
    return null;
  }
}

const CROSS_REPO_SHARED_KINDS: ReadonlySet<MemoryKind> = new Set<MemoryKind>([
  "experience",
  "fact",
  "skill",
]);

interface RawSearchResultItem {
  memory: MemoryRecord;
  score: number;
  bm25_score: number | null;
  vector_score: number | null;
  channels: Array<"bm25" | "vector">;
}

function buildSkillSummaryPreview(
  content: string,
  maxChars: number = SKILL_SUMMARY_PREVIEW_CHARS,
): string {
  if (content.length <= maxChars) return content;
  const budget = Math.max(1, maxChars - 3);
  const rawSlice = content.slice(0, budget);
  const minCut = Math.floor(budget * 0.75);
  const cut = Math.max(rawSlice.lastIndexOf("\n"), rawSlice.lastIndexOf(" "));
  const end = cut >= minCut ? cut : budget;
  return `${content.slice(0, end).trimEnd()}...`;
}

function projectSearchResultItem(raw: RawSearchResultItem): SearchResultItem {
  const mem = raw.memory;
  if (mem.kind !== "skill") {
    return {
      memory: mem,
      score: raw.score,
      bm25_score: raw.bm25_score,
      vector_score: raw.vector_score,
      channels: raw.channels,
      content_mode: "full",
      truncated: false,
    };
  }

  const sections = extractMarkdownSections(mem.content);
  if (mem.content.length > SKILL_SUMMARY_PREVIEW_CHARS) {
    return {
      memory: {
        ...mem,
        content: buildSkillSummaryPreview(mem.content, SKILL_SUMMARY_PREVIEW_CHARS),
      },
      score: raw.score,
      bm25_score: raw.bm25_score,
      vector_score: raw.vector_score,
      channels: raw.channels,
      content_mode: "summary",
      truncated: true,
      total_chars: mem.content.length,
      sections,
    };
  }

  return {
    memory: mem,
    score: raw.score,
    bm25_score: raw.bm25_score,
    vector_score: raw.vector_score,
    channels: raw.channels,
    content_mode: "full",
    truncated: false,
    total_chars: mem.content.length,
    sections,
  };
}

function normalizeScope(scope: string | undefined): string {
  const trimmed = (scope ?? "global").trim();
  return trimmed.length > 0 ? trimmed : "global";
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new LiteMemError("INVALID_FIELD", `Field "${field}" must be a non-empty string`, 400);
  }
  return value.trim();
}

function assertOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new LiteMemError("INVALID_FIELD", `Field "${field}" must be a boolean`, 400);
  }
  return value;
}

function estimatePreferenceTokens(mem: MemoryRecord): number {
  const rendered = mem.applies_when
    ? `${mem.title}\nWhen: ${mem.applies_when}\n${mem.content}`
    : `${mem.title}\n${mem.content}`;
  return estimateTokens(rendered);
}

function areScopesCompatible(scopeA: string, scopeB: string): boolean {
  return scopeA === scopeB || scopeA === "global" || scopeB === "global";
}

function toDoctorBrief(mem: MemoryRecord): DoctorMemoryBrief {
  return {
    id: mem.id,
    kind: mem.kind,
    scope: mem.scope,
    title: mem.title,
    pinned: mem.pinned,
    recall_count: mem.recall_count,
    last_recalled_at: mem.last_recalled_at,
    last_confirmed_at: mem.last_confirmed_at,
    updated_at: mem.updated_at,
    created_at: mem.created_at,
  };
}

class UnionFind {
  private readonly parent: number[];
  private readonly rank: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
    this.rank = new Array<number>(size).fill(0);
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root]! !== root) {
      root = this.parent[root]!;
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent[cur]!;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    const rankA = this.rank[ra]!;
    const rankB = this.rank[rb]!;
    if (rankA < rankB) {
      this.parent[ra] = rb;
    } else if (rankA > rankB) {
      this.parent[rb] = ra;
    } else {
      this.parent[rb] = ra;
      this.rank[ra] = rankA + 1;
    }
  }
}

const URL_PATTERN = /\b(?:https?|file|ssh|git|ws|wss|s3|ftp|ftps):\/\/\S+/giu;
const REMOTE_SCP_PATTERN = /\b[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\/[^\s"'`<>()[\]{},;]+/gu;
const HOST_COLON_PATH_PATTERN = /\b[A-Za-z0-9][A-Za-z0-9._-]{1,}:\/[^\s"'`<>()[\]{},;]+/gu;
const MS_PER_DAY = 86_400_000;

function isPathWithinRoot(resolvedPath: string, resolvedRoot: string): boolean {
  const rootClean = resolvedRoot.replace(/\/+$/, "");
  if (rootClean.length === 0) return false;
  return resolvedPath.startsWith(`${rootClean}/`);
}

function extractLocalDeadPaths(text: string, skillAssetsDir: string): string[] {
  if (!text || (!text.includes("/") && !text.includes("~/"))) {
    return [];
  }

  const sanitized = text
    .replace(URL_PATTERN, " ")
    .replace(REMOTE_SCP_PATTERN, " ")
    .replace(HOST_COLON_PATH_PATTERN, " ");

  const homeDir = path.resolve(os.homedir());
  const resolvedSkillAssetsDir =
    skillAssetsDir.trim().length > 0 ? path.resolve(skillAssetsDir) : "";
  const xdgDataHomeRaw = process.env.XDG_DATA_HOME?.trim();
  const resolvedXdgDataHome =
    xdgDataHomeRaw &&
    path.isAbsolute(xdgDataHomeRaw) &&
    path.resolve(xdgDataHomeRaw) !== "/tmp" &&
    !isPathWithinRoot(path.resolve(xdgDataHomeRaw), "/tmp")
      ? path.resolve(xdgDataHomeRaw)
      : "";

  const tokenRe = /(?:^|[\s"'`([=,：：（【《、，；])((?:~\/|\/)[^\s"'`)\],;：）。】》、，；]+)/gu;
  const missing: string[] = [];
  const seen = new Set<string>();

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(sanitized)) !== null) {
    let rawCandidate = match[1]!;
    rawCandidate = rawCandidate.replace(/[.,:;!?]+$/u, "");
    rawCandidate = rawCandidate.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/u, "");
    if (rawCandidate.length < 3) continue;

    // Exclude placeholders (<slug>, <project>), template braces/vars, globs (*, ?), and ellipses
    if (
      rawCandidate.includes("<") ||
      rawCandidate.includes(">") ||
      rawCandidate.includes("{") ||
      rawCandidate.includes("}") ||
      rawCandidate.includes("$") ||
      rawCandidate.includes("*") ||
      rawCandidate.includes("?") ||
      rawCandidate.includes("[") ||
      rawCandidate.includes("]") ||
      rawCandidate.includes("...")
    ) {
      continue;
    }

    const expanded = rawCandidate.startsWith("~/")
      ? path.join(homeDir, rawCandidate.slice(2))
      : rawCandidate;
    if (!path.isAbsolute(expanded)) continue;
    const resolved = path.resolve(expanded);

    // Exclude unmounted remote paths like /mnt/example-remote/... when mount root is absent
    const mntMatch = /^\/mnt\/([^/]+)/u.exec(resolved);
    if (mntMatch) {
      const mountRoot = `/mnt/${mntMatch[1]}`;
      if (!fs.existsSync(mountRoot)) {
        continue;
      }
    }

    const underSkillAssets =
      resolvedSkillAssetsDir.length > 0 && isPathWithinRoot(resolved, resolvedSkillAssetsDir);

    // Exclude ephemeral /tmp paths unless explicitly inside configured skillAssetsDir
    if (!underSkillAssets && (resolved === "/tmp" || resolved.startsWith("/tmp/"))) {
      continue;
    }

    const underHomeDir = isPathWithinRoot(resolved, homeDir);
    const underSlashHome =
      resolved.startsWith("/home/") && resolved.split("/").filter(Boolean).length >= 3;
    const underXdgData =
      resolvedXdgDataHome.length > 0 && isPathWithinRoot(resolved, resolvedXdgDataHome);

    if (!underSkillAssets && !underHomeDir && !underSlashHome && !underXdgData) {
      continue;
    }

    if (seen.has(resolved)) continue;
    seen.add(resolved);

    if (!fs.existsSync(resolved)) {
      missing.push(rawCandidate);
    }
  }

  return missing;
}

export interface MemoryStoreOptions {
  config?: PartialLiteMemConfig;
  configPath?: string;
  embeddingProvider?: EmbeddingProvider;
  onWarning?: (message: string, err?: unknown) => void;
}

export interface WriteFenceOptions {
  /**
   * Optional pre-commit fencing assertion (e.g. Writer Lease validation).
   * Invoked both upon entering `WriteQueue` and inside the `BEGIN IMMEDIATE`
   * transaction right before executing SQLite mutations (after async `embedSafe()`).
   */
  assertWriteAllowed?: () => void;
}

export class MemoryStore {
  private _config: LiteMemConfig;
  readonly cliOverrides: PartialLiteMemConfig;
  readonly configPath?: string;
  readonly db: DatabaseSync;
  readonly vectorCache: VectorCache;
  readonly writeQueue: WriteQueue;
  private embeddingProvider: EmbeddingProvider;
  private readonly hasInjectedEmbeddingProvider: boolean;
  private configReloaded = false;
  private readonly onWarning?: (message: string, err?: unknown) => void;
  private readonly startedAt = Date.now();
  private lastDataVersion = 0;
  private closed = false;
  private readonly pendingUsageHits = new Map<string, { count: number; lastAt: number }>();
  private usageFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly activeVectors = new Map<string, VectorEntry>();
  private readonly d2dStateCache = new Map<string, D2dCalibrationState>();
  private readonly pendingConflictCandidates = new Map<string, PendingConflictGuardEntry>();

  constructor(options: MemoryStoreOptions = {}) {
    this.cliOverrides = options.config ? structuredClone(options.config) : {};
    this.configPath = options.configPath;
    this._config = resolveConfig(options.config, process.env, {
      configPath: options.configPath,
    });
    this.db = openDatabase(this._config.dbPath);
    this.vectorCache = new VectorCache();
    this.writeQueue = new WriteQueue();
    this.hasInjectedEmbeddingProvider = options.embeddingProvider !== undefined;
    this.embeddingProvider =
      options.embeddingProvider ?? new OpenAIEmbeddingClient(this._config.embedding);
    this.onWarning = options.onWarning;

    this.lastDataVersion = this.readDataVersion();
    this.loadVectorCacheFromDb();
  }

  get config(): LiteMemConfig {
    return this._config;
  }

  /**
   * Safely hot-reload mutable Core configuration fields in memory without reopening
   * SQLite or rebinding the HTTP listener. Rebuilds `OpenAIEmbeddingClient` when not
   * using an injected test provider, and resets D2D calibration caches so updated
   * thresholds / `explicitOverrides` / calibration mode take effect immediately.
   */
  reloadMutableConfig(nextConfig: LiteMemConfig): void {
    const prev = this._config;
    this._config = {
      // Immutable process-lifetime bindings require Core restart:
      dbPath: prev.dbPath,
      host: prev.host,
      port: prev.port,
      // Mutable runtime configuration hot-reloaded immediately:
      maxBodyBytes: nextConfig.maxBodyBytes,
      skillAssetsDir: nextConfig.skillAssetsDir,
      embedding: { ...nextConfig.embedding },
      retrieval: {
        ...nextConfig.retrieval,
        bm25Weights: [...nextConfig.retrieval.bm25Weights] as [
          number,
          number,
          number,
          number,
          number,
          number,
        ],
      },
      conflictGuard: { ...nextConfig.conflictGuard },
      recall: { ...nextConfig.recall },
      bootstrap: { ...nextConfig.bootstrap },
      consolidation: { ...nextConfig.consolidation },
      d2dCalibration: { ...nextConfig.d2dCalibration },
      explicitOverrides: { ...nextConfig.explicitOverrides },
    };
    this.configReloaded = true;
    if (!this.hasInjectedEmbeddingProvider) {
      this.embeddingProvider = new OpenAIEmbeddingClient(this._config.embedding);
    }
    this.d2dStateCache.clear();
    this.pendingConflictCandidates.clear();
  }

  /**
   * Inspect active memories vs active embeddings to determine whether reindexing is
   * recommended (e.g. after switching `embedding.model` or enabling embeddings).
   */
  embeddingStatus(): EmbeddingStatusSummary {
    this.syncVectorCacheIfExternallyModified();
    const activeRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM memories WHERE status = 'active'")
      .get() as { c: number };
    const activeMemories = Number(activeRow.c);

    const activeEmbeddingModels: Record<string, number> = {};
    for (const row of this.db
      .prepare(
        `SELECT e.model AS model, COUNT(*) AS c
         FROM memory_embeddings e
         JOIN memories m ON m.id = e.memory_id
         WHERE m.status = 'active'
         GROUP BY e.model`,
      )
      .all() as unknown as Array<{ model: string; c: number }>) {
      activeEmbeddingModels[row.model] = Number(row.c);
    }

    const useConfigEmb = !this.hasInjectedEmbeddingProvider || this.configReloaded;
    const configuredModel = useConfigEmb
      ? this._config.embedding.model
      : this.embeddingProvider.model;
    const embeddingEnabled = useConfigEmb
      ? this._config.embedding.enabled
      : this.embeddingProvider.enabled;

    let reindexRecommended = false;
    if (embeddingEnabled && activeMemories > 0) {
      const matchingCount = activeEmbeddingModels[configuredModel] ?? 0;
      const hasOtherModel = Object.entries(activeEmbeddingModels).some(
        ([model, count]) => model !== configuredModel && count > 0,
      );
      reindexRecommended = hasOtherModel || matchingCount < activeMemories;
    }

    return {
      configured_model: configuredModel,
      active_embedding_models: activeEmbeddingModels,
      active_memories: activeMemories,
      reindex_recommended: reindexRecommended,
    };
  }

  private readDataVersion(): number {
    const row = this.db.prepare("PRAGMA data_version").get() as
      | { data_version?: number }
      | undefined;
    return Number(row?.data_version ?? 0);
  }

  /**
   * Detect commits made by other database connections / OS processes (e.g. CLI `reindex`
   * running against the same SQLite file) via SQLite's `PRAGMA data_version` and reload
   * the in-memory VectorCache transparently before serving reads or writes.
   */
  private syncVectorCacheIfExternallyModified(): void {
    if (this.closed) return;
    const current = this.readDataVersion();
    if (current !== this.lastDataVersion) {
      // Record version BEFORE loading so any external commit during loadVectorCacheFromDb
      // will still trigger a reload on the subsequent call.
      this.lastDataVersion = current;
      this.d2dStateCache.clear();
      this.loadVectorCacheFromDb();
    }
  }

  private setCachedVector(entry: VectorEntry): void {
    this.vectorCache.set(entry);
    this.activeVectors.set(entry.memoryId, entry);
  }

  private deleteCachedVector(memoryId: string): void {
    this.vectorCache.delete(memoryId);
    this.activeVectors.delete(memoryId);
  }

  private d2dCacheKey(model: string, dim: number): string {
    return `${model}\0${dim}`;
  }

  private resolveActiveDimForModel(model: string): number {
    const dimCounts = new Map<number, number>();
    for (const entry of this.activeVectors.values()) {
      if (entry.model === model && entry.dim > 0) {
        dimCounts.set(entry.dim, (dimCounts.get(entry.dim) ?? 0) + 1);
      }
    }
    if (dimCounts.size > 0) {
      let bestDim = 0;
      let bestCount = -1;
      for (const [dim, count] of dimCounts.entries()) {
        if (count > bestCount || (count === bestCount && dim > bestDim)) {
          bestDim = dim;
          bestCount = count;
        }
      }
      return bestDim;
    }
    return findLatestCalibratedDimForModel(this.db, model) ?? 0;
  }

  private getActiveVectorsForModelDim(
    model: string,
    dim: number,
  ): Array<{ memoryId: string; vector: Float32Array }> {
    if (dim <= 0) return [];
    const out: Array<{ memoryId: string; vector: Float32Array }> = [];
    for (const entry of this.activeVectors.values()) {
      if (entry.model === model && entry.dim === dim) {
        out.push({ memoryId: entry.memoryId, vector: entry.vector });
      }
    }
    return out;
  }

  private prunePendingConflictCandidates(now: number): void {
    for (const [key, entry] of this.pendingConflictCandidates.entries()) {
      if (now - entry.recordedAt > CONFLICT_CANDIDATE_TTL_MS) {
        this.pendingConflictCandidates.delete(key);
      }
    }
    while (this.pendingConflictCandidates.size > MAX_PENDING_CONFLICT_CANDIDATES) {
      const oldestKey = this.pendingConflictCandidates.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingConflictCandidates.delete(oldestKey);
    }
  }

  /**
   * Read the active D2D calibration state for `(model, dim)`, automatically syncing
   * cross-connection updates via `PRAGMA data_version`, computing unsupervised corpus
   * D2D warm baselines when sufficient active vectors exist (>= 15), and always
   * enforcing explicit user config overrides and `LITEMEM_D2D_CALIBRATION_MODE`.
   */
  getD2dCalibrationState(options?: {
    model?: string;
    dim?: number;
    now?: number;
  }): D2dCalibrationState {
    this.syncVectorCacheIfExternallyModified();
    const model = options?.model ?? this.embeddingProvider.model;
    const dim = options?.dim ?? this.resolveActiveDimForModel(model);
    const now =
      typeof options?.now === "number" && Number.isFinite(options.now) && options.now > 0
        ? Math.floor(options.now)
        : Date.now();
    const configured = extractConfiguredD2dThresholds(this.config);

    if (this.config.d2dCalibration.mode === "off") {
      return buildDefaultD2dState({
        model,
        dim,
        mode: "off",
        configured,
        explicitOverrides: this.config.explicitOverrides,
        corpusBaseline: null,
        now,
      });
    }

    const cacheKey = this.d2dCacheKey(model, dim);
    const activeVecs = this.getActiveVectorsForModelDim(model, dim);
    const cached = this.d2dStateCache.get(cacheKey);
    if (cached && !shouldRecomputeCorpusBaseline(cached.corpus_baseline, activeVecs.length)) {
      return cached;
    }

    const persisted = loadPersistedD2dState(this.db, model, dim);
    const existingBaseline = persisted?.corpus_baseline ?? null;
    const needsBaseline = shouldRecomputeCorpusBaseline(existingBaseline, activeVecs.length);

    if (persisted && !needsBaseline) {
      const hydrated = hydratePersistedD2dState(
        persisted,
        this.config.d2dCalibration.mode,
        configured,
        this.config.explicitOverrides,
      );
      this.d2dStateCache.set(cacheKey, hydrated);
      return hydrated;
    }

    const corpusBaseline = needsBaseline
      ? computeCorpusD2dBaseline(activeVecs, now)
      : existingBaseline;

    if (!persisted && !corpusBaseline) {
      const defState = buildDefaultD2dState({
        model,
        dim,
        mode: this.config.d2dCalibration.mode,
        configured,
        explicitOverrides: this.config.explicitOverrides,
        corpusBaseline: null,
        now,
      });
      this.d2dStateCache.set(cacheKey, defState);
      return defState;
    }

    const events =
      persisted && persisted.total_events > 0 ? loadD2dEvents(this.db, model, dim) : [];
    const fitRes = fitD2dCalibration({
      model,
      dim,
      events,
      corpusBaseline,
      previousState: persisted,
      configured,
      explicitOverrides: this.config.explicitOverrides,
      mode: this.config.d2dCalibration.mode,
      now,
    });
    this.d2dStateCache.set(cacheKey, fitRes.state);
    return fitRes.state;
  }

  private recordD2dFeedbackSyncInWriteQueue(
    normalizedEvents: readonly NormalizedD2dFeedbackEvent[],
    options: {
      model: string;
      dim: number;
      now: number;
      assertWriteAllowed?: () => void;
    },
  ): RecordD2dFeedbackResponse {
    const { model, dim, now, assertWriteAllowed } = options;
    const configured = extractConfiguredD2dThresholds(this.config);

    if (this.config.d2dCalibration.mode === "off") {
      return {
        recorded: 0,
        calibrated: false,
        state: buildDefaultD2dState({
          model,
          dim,
          mode: "off",
          configured,
          explicitOverrides: this.config.explicitOverrides,
          corpusBaseline: null,
          now,
        }),
      };
    }

    return withTransaction(this.db, () => {
      assertWriteAllowed?.();
      this.syncVectorCacheIfExternallyModified();
      const recorded = insertD2dEventsAndPrune(this.db, model, dim, normalizedEvents, now);
      const allEvents = loadD2dEvents(this.db, model, dim);
      const previousState = loadPersistedD2dState(this.db, model, dim);
      const activeVecs = this.getActiveVectorsForModelDim(model, dim);
      const corpusBaseline = shouldRecomputeCorpusBaseline(
        previousState?.corpus_baseline ?? null,
        activeVecs.length,
      )
        ? computeCorpusD2dBaseline(activeVecs, now)
        : (previousState?.corpus_baseline ?? null);

      const fitRes = fitD2dCalibration({
        model,
        dim,
        events: allEvents,
        corpusBaseline,
        previousState,
        configured,
        explicitOverrides: this.config.explicitOverrides,
        mode: this.config.d2dCalibration.mode,
        now,
      });

      savePersistedD2dState(this.db, fitRes.state);
      this.d2dStateCache.set(this.d2dCacheKey(model, dim), fitRes.state);

      return {
        recorded,
        calibrated: fitRes.committed,
        state: fitRes.state,
      };
    });
  }

  /**
   * Record 1..100 labeled D2D cosine feedback events for the active `(model, dim)`,
   * prune to the sliding window, and run the online MAP + PAVA calibrator.
   */
  async recordD2dFeedback(
    params: RecordD2dFeedbackParams,
    options?: WriteFenceOptions & { model?: string; dim?: number; now?: number },
  ): Promise<RecordD2dFeedbackResponse> {
    const normalizedEvents = validateD2dFeedbackEvents(params);

    return this.writeQueue.enqueue(() => {
      options?.assertWriteAllowed?.();
      this.syncVectorCacheIfExternallyModified();
      const model = options?.model ?? this.embeddingProvider.model;
      const dim = options?.dim ?? this.resolveActiveDimForModel(model);
      const now =
        typeof options?.now === "number" && Number.isFinite(options.now) && options.now > 0
          ? Math.floor(options.now)
          : Date.now();
      return this.recordD2dFeedbackSyncInWriteQueue(normalizedEvents, {
        model,
        dim,
        now,
        assertWriteAllowed: options?.assertWriteAllowed,
      });
    });
  }

  private warn(message: string, err?: unknown): void {
    this.onWarning?.(message, err);
  }

  private loadVectorCacheFromDb(): void {
    const rows = this.db
      .prepare(
        `SELECT e.memory_id, m.scope, m.kind, e.model, e.dim, e.vector
         FROM memory_embeddings e
         JOIN memories m ON m.id = e.memory_id
         WHERE m.status = 'active'`,
      )
      .all() as unknown as Array<{
      memory_id: string;
      scope: string;
      kind: string;
      model: string;
      dim: number;
      vector: Uint8Array;
    }>;

    const entries = [];
    for (const row of rows) {
      try {
        const vec = blobToFloat32(row.vector, Number(row.dim));
        entries.push({
          memoryId: row.memory_id,
          scope: row.scope,
          kind: row.kind as MemoryKind,
          model: row.model,
          dim: Number(row.dim),
          vector: vec,
        });
      } catch (err) {
        this.warn(`Skipping corrupted embedding for memory ${row.memory_id}`, err);
      }
    }
    this.vectorCache.loadAll(entries);
    this.activeVectors.clear();
    for (const entry of entries) {
      this.activeVectors.set(entry.memoryId, entry);
    }
  }

  private clearUsageFlushTimer(): void {
    if (this.usageFlushTimer !== null) {
      clearTimeout(this.usageFlushTimer);
      this.usageFlushTimer = null;
    }
  }

  private applyPendingUsageHit(mem: MemoryRecord): MemoryRecord {
    if (mem.status !== "active") return mem;
    const pending = this.pendingUsageHits.get(mem.id);
    if (!pending) return mem;
    return {
      ...mem,
      recall_count: mem.recall_count + pending.count,
      last_recalled_at: Math.max(mem.last_recalled_at, pending.lastAt),
    };
  }

  /**
   * Buffer genuine on-demand recall/read hits in O(1) with zero blocking on the hot path.
   * Flushes asynchronously via an unref()'d throttled timer inside WriteQueue without ever
   * touching `updated_at`, `memory_revisions`, FTS5, or `VectorCache`.
   */
  recordUsageHits(ids: readonly string[], timestamp?: number): number {
    if (this.closed || !Array.isArray(ids) || ids.length === 0) {
      return 0;
    }
    const ts =
      typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0
        ? Math.floor(timestamp)
        : Date.now();
    const unique = new Set<string>();
    for (const raw of ids) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        unique.add(trimmed);
      }
    }
    if (unique.size === 0) {
      return 0;
    }

    for (const id of unique) {
      const prev = this.pendingUsageHits.get(id);
      if (prev) {
        prev.count += 1;
        if (ts > prev.lastAt) {
          prev.lastAt = ts;
        }
      } else {
        this.pendingUsageHits.set(id, { count: 1, lastAt: ts });
      }
    }

    if (this.usageFlushTimer === null && !this.closed) {
      const delayMs = this.config.consolidation.usageFlushIntervalMs;
      this.usageFlushTimer = setTimeout(() => {
        this.usageFlushTimer = null;
        void this.flushUsageHits().catch((err) => {
          this.warn("Failed to flush pending usage hits", err);
        });
      }, delayMs);
      this.usageFlushTimer.unref?.();
    }

    return unique.size;
  }

  private flushUsageHitsSyncInTx(): number {
    if (this.closed || this.pendingUsageHits.size === 0) {
      return 0;
    }
    const entries = Array.from(this.pendingUsageHits.entries());
    let updatedRows = 0;
    withTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `UPDATE memories
         SET recall_count = recall_count + ?,
             last_recalled_at = MAX(last_recalled_at, ?)
         WHERE id = ? AND status = 'active'`,
      );
      for (const [id, hit] of entries) {
        const info = stmt.run(hit.count, hit.lastAt, id);
        if (Number(info.changes) > 0) {
          updatedRows++;
        }
      }
    });
    for (const [id] of entries) {
      this.pendingUsageHits.delete(id);
    }
    return updatedRows;
  }

  /**
   * Flush all buffered recall usage hits into SQLite in a single transaction via WriteQueue.
   * Never modifies `updated_at`, `memory_revisions`, FTS5, or `VectorCache`.
   */
  async flushUsageHits(): Promise<number> {
    this.clearUsageFlushTimer();
    if (this.closed || this.pendingUsageHits.size === 0) {
      return 0;
    }
    return this.writeQueue.enqueue(() => {
      if (this.closed || this.pendingUsageHits.size === 0) {
        return 0;
      }
      return this.flushUsageHitsSyncInTx();
    });
  }

  close(): void {
    if (!this.closed) {
      this.clearUsageFlushTimer();
      try {
        this.flushUsageHitsSyncInTx();
      } catch (err) {
        this.warn("Failed to flush pending usage hits on close", err);
      }
      this.closed = true;
      this.pendingUsageHits.clear();
      this.pendingConflictCandidates.clear();
      this.d2dStateCache.clear();
      this.activeVectors.clear();
      this.vectorCache.clear();
      this.db.close();
    }
  }

  getById(id: string): MemoryRecord | null {
    const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as
      | RawMemoryRow
      | undefined;
    return row ? this.applyPendingUsageHit(rowToMemory(row)) : null;
  }

  getRevisions(memoryId: string): RevisionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM memory_revisions WHERE memory_id = ? ORDER BY rev_id ASC")
      .all(memoryId) as unknown as RevisionRecord[];
    return rows.map((r) => ({
      rev_id: Number(r.rev_id),
      memory_id: r.memory_id,
      action: r.action,
      prev_snapshot: r.prev_snapshot ?? null,
      reason: r.reason ?? null,
      source_session: r.source_session ?? null,
      created_at: Number(r.created_at),
    }));
  }

  /**
   * List revisions created by a specific `source_session` with exact point-in-time
   * kind/scope/title/content/status reconstruction (never leaking later edits from
   * a live `memories` row into earlier revisions). Selects up to the newest `limit`
   * revisions (default 100, clamped 1..500) and returns them ordered chronologically
   * (`created_at ASC, revision_id ASC`) with a stable tiebreak.
   */
  listRevisionsBySession(sourceSession: string, limit: number = 100): SessionRevisionItem[] {
    const normalizedSession = typeof sourceSession === "string" ? sourceSession.trim() : "";
    if (normalizedSession.length === 0) {
      throw new LiteMemError("VALIDATION_ERROR", "source_session is required", 400);
    }
    const safeLimit =
      typeof limit === "number" && Number.isFinite(limit)
        ? Math.max(1, Math.min(500, Math.floor(limit)))
        : 100;

    interface RawSessionRevisionRow {
      revision_id: number;
      memory_id: string;
      action: RevisionAction;
      reason: string | null;
      created_at: number;
      source_session: string;
      prev_snapshot: string | null;
      next_prev_snapshot: string | null;
      kind: MemoryKind | null;
      scope: string | null;
      title: string | null;
      content: string | null;
      status: MemoryStatus | null;
    }

    const parseSnapshot = (
      raw: string | null,
    ): {
      kind: MemoryKind | null;
      scope: string | null;
      title: string | null;
      content: string | null;
      status: MemoryStatus | null;
    } | null => {
      if (!raw) return null;
      try {
        const snap = JSON.parse(raw) as Record<string, unknown>;
        return {
          kind: typeof snap["kind"] === "string" ? (snap["kind"] as MemoryKind) : null,
          scope: typeof snap["scope"] === "string" ? snap["scope"] : null,
          title: typeof snap["title"] === "string" ? snap["title"] : null,
          content: typeof snap["content"] === "string" ? snap["content"] : null,
          status: typeof snap["status"] === "string" ? (snap["status"] as MemoryStatus) : null,
        };
      } catch {
        return null;
      }
    };

    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT
             r.rev_id AS revision_id,
             r.memory_id AS memory_id,
             r.action AS action,
             r.reason AS reason,
             r.created_at AS created_at,
             r.source_session AS source_session,
             r.prev_snapshot AS prev_snapshot,
             (
               SELECT nr.prev_snapshot
               FROM memory_revisions nr
               WHERE nr.memory_id = r.memory_id AND nr.rev_id > r.rev_id
               ORDER BY nr.rev_id ASC
               LIMIT 1
             ) AS next_prev_snapshot,
             m.kind AS kind,
             m.scope AS scope,
             m.title AS title,
             m.content AS content,
             m.status AS status
           FROM memory_revisions r
           LEFT JOIN memories m ON m.id = r.memory_id
           WHERE r.source_session = ?
           ORDER BY r.created_at DESC, r.rev_id DESC
           LIMIT ?
         )
         ORDER BY created_at ASC, revision_id ASC`,
      )
      .all(normalizedSession, safeLimit) as unknown as RawSessionRevisionRow[];

    return rows.map((r) => {
      const prevSnap = parseSnapshot(r.prev_snapshot);
      const nextPrevSnap = parseSnapshot(r.next_prev_snapshot);

      let kind: MemoryKind | null = null;
      let scope: string | null = null;
      let title: string | null = null;
      let content: string | null = null;
      let status: MemoryStatus | null = null;

      if (r.action === "delete" || r.action === "supersede") {
        // Exact state at deletion/supersede: metadata comes from prev_snapshot (exact pre-op row),
        // status reflects the resulting terminal state of this revision.
        const source = prevSnap ?? nextPrevSnap;
        kind = source?.kind ?? r.kind ?? null;
        scope = source?.scope ?? r.scope ?? null;
        title = source?.title ?? r.title ?? null;
        content = source?.content ?? r.content ?? null;
        status = r.action === "delete" ? "deleted" : "superseded";
      } else if (nextPrevSnap !== null) {
        // A newer revision exists for this memory_id (in this or any other session):
        // its prev_snapshot IS the exact point-in-time state immediately after revision r!
        kind = nextPrevSnap.kind ?? r.kind ?? null;
        scope = nextPrevSnap.scope ?? r.scope ?? null;
        title = nextPrevSnap.title ?? r.title ?? null;
        content = nextPrevSnap.content ?? r.content ?? null;
        status = nextPrevSnap.status ?? "active";
      } else {
        // Latest revision for this memory_id: live `memories` row is the exact current state.
        kind = r.kind ?? prevSnap?.kind ?? null;
        scope = r.scope ?? prevSnap?.scope ?? null;
        title = r.title ?? prevSnap?.title ?? null;
        content = r.content ?? prevSnap?.content ?? null;
        status = r.status ?? prevSnap?.status ?? null;
      }

      return {
        revision_id: Number(r.revision_id),
        memory_id: r.memory_id,
        action: r.action,
        reason: r.reason ?? null,
        created_at: Number(r.created_at),
        kind,
        scope,
        title,
        content,
        status,
        source_session: r.source_session || normalizedSession,
      };
    });
  }

  /**
   * List up to `limit` (default 100, clamped 1..500) newest-first revisions for a single
   * `memory_id`, with `prev_snapshot` parsed cleanly for UI revision-history inspection.
   */
  listRevisionsByMemory(memoryId: string, limit: number = 100): MemoryRevisionItem[] {
    const normalizedId = typeof memoryId === "string" ? memoryId.trim() : "";
    if (normalizedId.length === 0) {
      throw new LiteMemError("VALIDATION_ERROR", "memory_id is required", 400);
    }
    const safeLimit =
      typeof limit === "number" && Number.isFinite(limit)
        ? Math.max(1, Math.min(500, Math.floor(limit)))
        : 100;

    const rows = this.db
      .prepare(
        `SELECT rev_id, memory_id, action, prev_snapshot, reason, source_session, created_at
         FROM memory_revisions
         WHERE memory_id = ?
         ORDER BY rev_id DESC
         LIMIT ?`,
      )
      .all(normalizedId, safeLimit) as unknown as RevisionRecord[];

    return rows.map((r) => ({
      rev_id: Number(r.rev_id),
      memory_id: r.memory_id,
      action: r.action,
      reason: r.reason ?? null,
      source_session: r.source_session ?? null,
      created_at: Number(r.created_at),
      prev_snapshot: parseRevisionSnapshot(r.prev_snapshot ?? null),
    }));
  }

  /**
   * List recent revisions across the entire store ordered newest-first
   * (`r.created_at DESC, r.rev_id DESC`), joined with current `memories` metadata,
   * with optional action / source / source_session filters and limit/offset pagination.
   */
  listRecentRevisions(params: ListRecentRevisionsParams = {}): ListRecentRevisionsResult {
    const action: RevisionAction | undefined =
      params.action !== undefined ? assertRevisionAction(params.action) : undefined;
    const source: RecentRevisionSourceFilter =
      params.source !== undefined ? assertRecentRevisionSource(params.source) : "all";

    let sourceSession: string | undefined;
    if (params.source_session !== undefined) {
      if (typeof params.source_session !== "string") {
        throw new LiteMemError("VALIDATION_ERROR", "source_session must be a string", 400);
      }
      if (params.source_session.length > 256) {
        throw new LiteMemError(
          "VALIDATION_ERROR",
          "source_session must be at most 256 characters",
          400,
        );
      }
      const trimmed = params.source_session.trim();
      if (trimmed.length > 0) {
        sourceSession = trimmed;
      }
    }

    const MAX_SAFE_OFFSET = 2_147_483_647;
    const limit =
      typeof params.limit === "number" && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(200, Math.floor(params.limit)))
        : 50;
    const offset =
      typeof params.offset === "number" && Number.isFinite(params.offset)
        ? Math.max(0, Math.min(MAX_SAFE_OFFSET, Math.floor(params.offset)))
        : 0;

    const whereParts: string[] = [];
    const sqlParams: SQLInputValue[] = [];

    if (action !== undefined) {
      whereParts.push("r.action = ?");
      sqlParams.push(action);
    }

    if (sourceSession !== undefined) {
      whereParts.push("r.source_session = ?");
      sqlParams.push(sourceSession);
    }

    if (source === "consolidator") {
      whereParts.push("r.source_session LIKE 'litemem-consolidator-%'");
    } else if (source === "manager") {
      whereParts.push("r.source_session LIKE 'web-manager%'");
    } else if (source === "session") {
      whereParts.push(
        "(r.source_session IS NOT NULL AND r.source_session != '' AND r.source_session NOT LIKE 'litemem-consolidator-%' AND r.source_session NOT LIKE 'web-manager%')",
      );
    }

    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM memory_revisions r ${whereClause}`)
      .get(...sqlParams) as { c: number };

    interface RawRecentRevisionRow {
      rev_id: number;
      memory_id: string;
      action: RevisionAction;
      prev_snapshot: string | null;
      reason: string | null;
      source_session: string | null;
      created_at: number;
      memory_title: string | null;
      memory_kind: MemoryKind | null;
      memory_scope: string | null;
      memory_status: MemoryStatus | null;
      memory_pinned: number | null;
    }

    const rows = this.db
      .prepare(
        `SELECT
           r.rev_id AS rev_id,
           r.memory_id AS memory_id,
           r.action AS action,
           r.prev_snapshot AS prev_snapshot,
           r.reason AS reason,
           r.source_session AS source_session,
           r.created_at AS created_at,
           m.title AS memory_title,
           m.kind AS memory_kind,
           m.scope AS memory_scope,
           m.status AS memory_status,
           m.pinned AS memory_pinned
         FROM memory_revisions r
         LEFT JOIN memories m ON m.id = r.memory_id
         ${whereClause}
         ORDER BY r.created_at DESC, r.rev_id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...sqlParams, limit, offset) as unknown as RawRecentRevisionRow[];

    const items: RecentRevisionItem[] = rows.map((r) => ({
      rev_id: Number(r.rev_id),
      memory_id: r.memory_id,
      action: r.action,
      reason: r.reason ?? null,
      source_session: r.source_session ?? null,
      created_at: Number(r.created_at),
      prev_snapshot: parseRevisionSnapshot(r.prev_snapshot ?? null),
      memory_title: r.memory_title ?? null,
      memory_kind: r.memory_kind ?? null,
      memory_scope: r.memory_scope ?? null,
      memory_status: r.memory_status ?? null,
      memory_pinned:
        r.memory_pinned === null || r.memory_pinned === undefined
          ? null
          : Boolean(r.memory_pinned),
    }));

    return {
      items,
      total: Number(countRow.c),
      limit,
      offset,
    };
  }

  private async embedSafe(
    texts: string[],
    options?: { timeoutMs?: number },
  ): Promise<Float32Array[] | null> {
    if (!this.embeddingProvider.enabled || texts.length === 0) {
      return null;
    }

    const timeoutMs =
      options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : undefined;

    if (timeoutMs === undefined) {
      try {
        return await this.embeddingProvider.embed(texts);
      } catch (err) {
        this.warn("Embedding provider unavailable; degrading gracefully to bm25_only", err);
        return null;
      }
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const embedPromise = Promise.resolve().then(() =>
        this.embeddingProvider.embed(texts, {
          signal: controller.signal,
          timeoutMs,
        }),
      );
      // Guard against late rejection after timeout wins the race
      embedPromise.catch(() => {});

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const reason = new Error(`Embedding budget exceeded (${timeoutMs}ms)`);
          controller.abort(reason);
          reject(reason);
        }, timeoutMs);
      });

      return await Promise.race([embedPromise, timeoutPromise]);
    } catch (err) {
      this.warn("Embedding timed out or unavailable; degrading gracefully to bm25_only", err);
      return null;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Stateless embedding endpoint backing `POST /v1/embed`.
   * Reuses this MemoryStore's configured EmbeddingProvider and asymmetric
   * `queryInstruction` without touching `memory.sqlite`.
   */
  async embedTexts(
    params: EmbedTextsParams,
    options?: EmbedOptions,
  ): Promise<EmbedTextsResult> {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      throw new LiteMemError("VALIDATION_ERROR", "Expected JSON object body with texts array", 400);
    }

    const rawTexts = (params as { texts?: unknown }).texts;
    if (!Array.isArray(rawTexts)) {
      throw new LiteMemError(
        "VALIDATION_ERROR",
        'Field "texts" must be a non-empty array of strings',
        400,
      );
    }
    if (rawTexts.length < 1 || rawTexts.length > MAX_EMBED_TEXTS_PER_REQUEST) {
      throw new LiteMemError(
        "VALIDATION_ERROR",
        `Field "texts" must contain between 1 and ${MAX_EMBED_TEXTS_PER_REQUEST} items (got ${rawTexts.length})`,
        400,
      );
    }

    const validatedTexts: string[] = [];
    for (let i = 0; i < rawTexts.length; i++) {
      const item = rawTexts[i];
      if (typeof item !== "string") {
        throw new LiteMemError("VALIDATION_ERROR", `Field "texts[${i}]" must be a string`, 400);
      }
      if (item.trim().length === 0) {
        throw new LiteMemError(
          "VALIDATION_ERROR",
          `Field "texts[${i}]" must be a non-empty string`,
          400,
        );
      }
      if (item.length > MAX_EMBED_TEXT_CHARS) {
        throw new LiteMemError(
          "VALIDATION_ERROR",
          `Field "texts[${i}]" exceeds maximum length of ${MAX_EMBED_TEXT_CHARS} characters`,
          400,
        );
      }
      validatedTexts.push(item);
    }

    const rawMode = (params as { mode?: unknown }).mode;
    let mode: EmbedMode = "document";
    if (rawMode !== undefined) {
      if (
        typeof rawMode !== "string" ||
        !(EMBED_MODES as readonly string[]).includes(rawMode)
      ) {
        const modeLabel =
          typeof rawMode === "string"
            ? JSON.stringify(rawMode)
            : rawMode === null
              ? "null"
              : typeof rawMode;
        throw new LiteMemError(
          "VALIDATION_ERROR",
          `Invalid mode ${modeLabel}. Expected one of: ${EMBED_MODES.join(", ")}`,
          400,
        );
      }
      mode = rawMode as EmbedMode;
    }

    if (!this.embeddingProvider.enabled) {
      throw new LiteMemError(
        "EMBEDDING_DISABLED",
        "Embedding provider is not configured or disabled",
        503,
      );
    }

    const prepared =
      mode === "query"
        ? validatedTexts.map((text) =>
            formatQueryForEmbedding(text, this.config.embedding.queryInstruction),
          )
        : validatedTexts;

    let rawVectors: Float32Array[];
    try {
      rawVectors = await this.embeddingProvider.embed(prepared, options);
    } catch (err) {
      if (err instanceof LiteMemError) {
        throw err;
      }
      let message: string;
      if (err instanceof Error) {
        message = err.message;
      } else {
        try {
          message = String(err);
        } catch {
          message = "Upstream embedding provider error";
        }
      }
      throw new LiteMemError("EMBEDDING_ERROR", message, 502);
    }

    if (!Array.isArray(rawVectors) || rawVectors.length !== validatedTexts.length) {
      throw new LiteMemError(
        "EMBEDDING_ERROR",
        `Embedding provider returned ${Array.isArray(rawVectors) ? rawVectors.length : 0} vectors for ${validatedTexts.length} texts`,
        502,
      );
    }

    let dims = 0;
    const normalizedVectors: number[][] = [];
    for (let i = 0; i < rawVectors.length; i++) {
      const vec = rawVectors[i];
      if (!vec || typeof vec.length !== "number" || vec.length <= 0) {
        throw new LiteMemError(
          "EMBEDDING_ERROR",
          `Embedding provider returned empty vector at index ${i}`,
          502,
        );
      }
      if (i === 0) {
        dims = vec.length;
      } else if (vec.length !== dims) {
        throw new LiteMemError(
          "EMBEDDING_ERROR",
          `Embedding vector dimension mismatch at index ${i}: expected ${dims}, got ${vec.length}`,
          502,
        );
      }

      let sumSq = 0;
      for (let j = 0; j < vec.length; j++) {
        const v = vec[j]!;
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw new LiteMemError(
            "EMBEDDING_ERROR",
            `Embedding vector contains non-finite value at index ${i}[${j}]`,
            502,
          );
        }
        sumSq += v * v;
      }

      const finalVec =
        sumSq > 0 && Math.abs(sumSq - 1) > 1e-4 ? normalizeVector(vec) : vec;
      normalizedVectors.push(Array.from(finalVec));
    }

    return {
      model: this.embeddingProvider.model,
      dims,
      vectors: normalizedVectors,
    };
  }

  private insertFtsRow(mem: {
    id: string;
    scope: string;
    kind: MemoryKind;
    title: string;
    applies_when: string;
    content: string;
    keywords: string;
  }): void {
    const titleTokens = tokenizeForFts(mem.title);
    const keywordTokens = tokenizeForFts(mem.keywords);
    const bodyTokens = tokenizeForFts(
      mem.applies_when ? `${mem.applies_when}\n${mem.content}` : mem.content,
    );
    this.db
      .prepare(
        `INSERT INTO memories_fts (memory_id, scope, kind, title_tokens, keyword_tokens, body_tokens)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(mem.id, mem.scope, mem.kind, titleTokens, keywordTokens, bodyTokens);
  }

  private deleteFtsRow(memoryId: string): void {
    this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(memoryId);
  }

  private upsertEmbeddingRow(
    memoryId: string,
    vector: Float32Array,
    contentHash: string,
    now: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO memory_embeddings (memory_id, model, dim, vector, content_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(memory_id) DO UPDATE SET
           model = excluded.model,
           dim = excluded.dim,
           vector = excluded.vector,
           content_hash = excluded.content_hash,
           updated_at = excluded.updated_at`,
      )
      .run(
        memoryId,
        this.embeddingProvider.model,
        vector.length,
        float32ToBlob(vector),
        contentHash,
        now,
      );
  }

  private deleteEmbeddingRow(memoryId: string): void {
    this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(memoryId);
  }

  private insertRevisionRow(
    memoryId: string,
    action: "create" | "update" | "supersede" | "delete",
    prevSnapshot: MemoryRecord | null,
    reason: string | null,
    sourceSession: string | null,
    now: number,
  ): number {
    const info = this.db
      .prepare(
        `INSERT INTO memory_revisions (memory_id, action, prev_snapshot, reason, source_session, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        memoryId,
        action,
        prevSnapshot ? JSON.stringify(prevSnapshot) : null,
        reason,
        sourceSession,
        now,
      );
    return Number(info.lastInsertRowid);
  }

  private loadActiveMemoriesByIds(ids: string[]): Map<string, MemoryRecord> {
    const map = new Map<string, MemoryRecord>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM memories WHERE status = 'active' AND id IN (${placeholders})`)
      .all(...ids) as unknown as RawMemoryRow[];
    for (const row of rows) {
      map.set(row.id, this.applyPendingUsageHit(rowToMemory(row)));
    }
    return map;
  }

  private queryFtsBm25(
    query: string,
    options: {
      topK: number;
      allowedScopes: ReadonlySet<string> | null;
      crossScopeKinds?: ReadonlySet<MemoryKind> | null;
      kinds: ReadonlySet<MemoryKind> | null;
      excludeIds: ReadonlySet<string> | null;
    },
  ): Array<{ memoryId: string; score: number }> {
    const ftsMatch = buildFtsQuery(query, this.config.retrieval.maxQueryTokens);
    if (!ftsMatch) return [];

    const weights = this.config.retrieval.bm25Weights.map((w) => {
      if (!Number.isFinite(w)) {
        throw new LiteMemError("INVALID_CONFIG", "bm25Weights must be finite numbers", 500);
      }
      return w;
    });

    const whereParts: string[] = ["memories_fts MATCH ?"];
    const params: SQLInputValue[] = [ftsMatch];

    if (options.allowedScopes && options.allowedScopes.size > 0) {
      const scopes = Array.from(options.allowedScopes);
      const scopeClause = `scope IN (${scopes.map(() => "?").join(", ")})`;
      const crossKinds = options.crossScopeKinds ? Array.from(options.crossScopeKinds) : [];
      if (crossKinds.length > 0) {
        whereParts.push(`(${scopeClause} OR kind IN (${crossKinds.map(() => "?").join(", ")}))`);
        params.push(...scopes, ...crossKinds);
      } else {
        whereParts.push(scopeClause);
        params.push(...scopes);
      }
    }

    if (options.kinds && options.kinds.size > 0) {
      const kindArr = Array.from(options.kinds);
      whereParts.push(`kind IN (${kindArr.map(() => "?").join(", ")})`);
      params.push(...kindArr);
    }

    const excludeCount = options.excludeIds ? options.excludeIds.size : 0;
    const fetchLimit = options.topK + excludeCount;
    params.push(fetchLimit);

    const sql = `
      SELECT memory_id, bm25(memories_fts, ${weights.join(", ")}) AS raw_score
      FROM memories_fts
      WHERE ${whereParts.join(" AND ")}
      ORDER BY raw_score ASC
      LIMIT ?
    `;

    const rows = this.db.prepare(sql).all(...params) as unknown as Array<{
      memory_id: string;
      raw_score: number;
    }>;

    const results: Array<{ memoryId: string; score: number }> = [];
    for (const row of rows) {
      if (options.excludeIds && options.excludeIds.has(row.memory_id)) continue;
      // SQLite FTS5 bm25() returns negative scores where more negative = better match.
      // Convert to positive magnitude for downstream fusion & quality gates.
      const positiveScore = Math.max(0.0001, -Number(row.raw_score));
      results.push({ memoryId: row.memory_id, score: positiveScore });
      if (results.length >= options.topK) break;
    }
    return results;
  }

  /**
   * Hybrid search: FTS5 BM25 Top-K + in-memory Float32Array exact dot-product Top-K -> RRF(k=60).
   * Supports single `query` or batch `queries[]`, current-repo scope boost (x1.1), graceful bm25_only fallback,
   * and explicit `content_mode` ("full" | "summary") projection for long `skill` records.
   */
  async search(params: SearchParams): Promise<SearchResponse> {
    const raw = await this.searchInternal(params);
    return {
      mode: raw.mode,
      results: raw.results.map(projectSearchResultItem),
    };
  }

  private async searchInternal(
    params: SearchParams,
    options?: { embeddingTimeoutMs?: number },
  ): Promise<{ mode: RetrievalMode; results: RawSearchResultItem[] }> {
    this.syncVectorCacheIfExternallyModified();
    const rawQueries: string[] = [];
    if (Array.isArray(params.queries)) {
      for (const q of params.queries) {
        if (typeof q === "string" && q.trim().length > 0) {
          rawQueries.push(q.trim());
        }
      }
    }
    if (typeof params.query === "string" && params.query.trim().length > 0) {
      rawQueries.push(params.query.trim());
    }

    const limit = Math.max(
      1,
      Math.min(100, Math.floor(params.limit ?? this.config.retrieval.defaultSearchLimit)),
    );

    if (rawQueries.length === 0) {
      return {
        mode: this.embeddingProvider.enabled && this.vectorCache.size > 0 ? "hybrid" : "bm25_only",
        results: [],
      };
    }

    const scope = params.scope ? normalizeScope(params.scope) : undefined;
    const isRepoScope = scope !== undefined && scope !== "global";
    let allowedScopes: ReadonlySet<string> | null = null;
    let crossScopeKinds: ReadonlySet<MemoryKind> | null = null;
    if (scope) {
      if (params.include_other_scopes === true) {
        // Explicit opt-in: search all scopes for all kinds.
        allowedScopes = null;
        crossScopeKinds = null;
      } else if (isRepoScope) {
        allowedScopes = new Set<string>(["global", scope]);
        // Default (`include_other_scopes === undefined`): keep `preference` strictly isolated to
        // `global + current_repo`, while allowing `experience` & `fact` from other repos (soft-penalized).
        // Explicit `include_other_scopes === false`: strictly restrict ALL kinds to `global + current_repo`.
        crossScopeKinds = params.include_other_scopes === false ? null : CROSS_REPO_SHARED_KINDS;
      } else {
        // Explicit `scope === "global"` without `include_other_scopes: true` searches strictly `global`.
        allowedScopes = new Set<string>(["global"]);
        crossScopeKinds = null;
      }
    }

    let kinds: Set<MemoryKind> | null = null;
    if (Array.isArray(params.kinds) && params.kinds.length > 0) {
      kinds = new Set<MemoryKind>(params.kinds.map((k) => assertKind(k)));
    }

    const excludeIds =
      Array.isArray(params.exclude_ids) && params.exclude_ids.length > 0
        ? new Set<string>(params.exclude_ids)
        : null;

    // Batch-embed all queries in one HTTP call when vector cache has active vectors
    let queryVectors: Float32Array[] | null = null;
    if (this.embeddingProvider.enabled && this.vectorCache.size > 0) {
      const embedQueries = rawQueries.map((q) =>
        formatQueryForEmbedding(q, this.config.embedding.queryInstruction),
      );
      queryVectors = await this.embedSafe(embedQueries, {
        timeoutMs: options?.embeddingTimeoutMs,
      });
      this.syncVectorCacheIfExternallyModified();
    }

    const canUseVector =
      queryVectors !== null &&
      queryVectors.length === rawQueries.length &&
      this.vectorCache.hasMatchingModel(this.embeddingProvider.model, queryVectors[0]?.length);

    const mode: RetrievalMode = canUseVector ? "hybrid" : "bm25_only";
    const rrfK = this.config.retrieval.rrfK;

    interface AggregatedCandidate {
      bestScore: number;
      bm25Score: number | null;
      vectorScore: number | null;
      hasBm25: boolean;
      hasVector: boolean;
    }

    const aggregated = new Map<string, AggregatedCandidate>();

    for (let qi = 0; qi < rawQueries.length; qi++) {
      const q = rawQueries[qi]!;
      const bm25Hits = this.queryFtsBm25(q, {
        topK: this.config.retrieval.bm25TopK,
        allowedScopes,
        crossScopeKinds,
        kinds,
        excludeIds,
      });

      const vecHits = canUseVector
        ? this.vectorCache.search(queryVectors![qi]!, {
            topK: this.config.retrieval.vecTopK,
            model: this.embeddingProvider.model,
            allowedScopes,
            crossScopeKinds,
            kinds,
            excludeIds,
          })
        : [];

      const queryScores = new Map<
        string,
        { rrf: number; bm25: number | null; vec: number | null }
      >();

      for (let i = 0; i < bm25Hits.length; i++) {
        const hit = bm25Hits[i]!;
        const rrf = 1 / (rrfK + i + 1);
        queryScores.set(hit.memoryId, { rrf, bm25: hit.score, vec: null });
      }

      for (let i = 0; i < vecHits.length; i++) {
        const hit = vecHits[i]!;
        const rrf = 1 / (rrfK + i + 1);
        const existing = queryScores.get(hit.memoryId);
        if (existing) {
          existing.rrf += rrf;
          existing.vec = hit.score;
        } else {
          queryScores.set(hit.memoryId, { rrf, bm25: null, vec: hit.score });
        }
      }

      for (const [memoryId, qs] of queryScores.entries()) {
        const prev = aggregated.get(memoryId);
        if (!prev) {
          aggregated.set(memoryId, {
            bestScore: qs.rrf,
            bm25Score: qs.bm25,
            vectorScore: qs.vec,
            hasBm25: qs.bm25 !== null,
            hasVector: qs.vec !== null,
          });
        } else {
          if (qs.rrf > prev.bestScore) prev.bestScore = qs.rrf;
          if (qs.bm25 !== null && (prev.bm25Score === null || qs.bm25 > prev.bm25Score)) {
            prev.bm25Score = qs.bm25;
          }
          if (qs.vec !== null && (prev.vectorScore === null || qs.vec > prev.vectorScore)) {
            prev.vectorScore = qs.vec;
          }
          if (qs.bm25 !== null) prev.hasBm25 = true;
          if (qs.vec !== null) prev.hasVector = true;
        }
      }
    }

    if (aggregated.size === 0) {
      return { mode, results: [] };
    }

    const memMap = this.loadActiveMemoriesByIds(Array.from(aggregated.keys()));
    const results: RawSearchResultItem[] = [];
    const boostScope = isRepoScope ? scope : null;
    const otherRepoBoost =
      Number.isFinite(this.config.retrieval.otherRepoBoost) && this.config.retrieval.otherRepoBoost > 0
        ? this.config.retrieval.otherRepoBoost
        : 0.8;

    for (const [memoryId, agg] of aggregated.entries()) {
      const mem = memMap.get(memoryId);
      if (!mem || mem.status !== "active") continue;
      if (excludeIds && excludeIds.has(mem.id)) continue;
      if (kinds && !kinds.has(mem.kind)) continue;
      if (allowedScopes && !allowedScopes.has(mem.scope)) {
        if (!crossScopeKinds || !crossScopeKinds.has(mem.kind)) {
          continue;
        }
      }
      if (
        isRepoScope &&
        params.include_other_scopes !== true &&
        mem.scope !== "global" &&
        mem.scope !== scope &&
        mem.kind === "preference"
      ) {
        continue;
      }
      let finalScore = agg.bestScore;
      if (boostScope) {
        if (mem.scope === boostScope) {
          finalScore *= this.config.retrieval.scopeBoost;
        } else if (mem.scope !== "global") {
          finalScore *= otherRepoBoost;
        }
      }
      const channels: Array<"bm25" | "vector"> = [];
      if (agg.hasBm25) channels.push("bm25");
      if (agg.hasVector) channels.push("vector");

      results.push({
        memory: mem,
        score: finalScore,
        bm25_score: agg.bm25Score,
        vector_score: agg.vectorScore,
        channels,
      });
    }

    results.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.memory.pinned !== b.memory.pinned) return a.memory.pinned ? -1 : 1;
      return b.memory.updated_at - a.memory.updated_at;
    });

    return {
      mode,
      results: results.slice(0, limit),
    };
  }

  /**
   * Local <1ms lexical/FTS5 near-duplicate check for Conflict Guard.
   */
  private findLexicalNearDuplicates(
    scope: string,
    title: string,
    appliesWhen: string,
    content: string,
  ): SimilarCandidate[] {
    const allowedScopes = new Set<string>(["global", scope]);
    const fullText = `${title}\n${appliesWhen}\n${content}`;
    const ftsHits = this.queryFtsBm25(fullText, {
      topK: 10,
      allowedScopes,
      kinds: null,
      excludeIds: null,
    });
    if (ftsHits.length === 0) return [];

    const candidateMemories = this.loadActiveMemoriesByIds(ftsHits.map((h) => h.memoryId));
    const newBodyTokens = extractTokenSet(fullText);
    const newTitleTokens = extractTokenSet(title);

    const similar: SimilarCandidate[] = [];
    for (const hit of ftsHits) {
      const mem = candidateMemories.get(hit.memoryId);
      if (!mem) continue;
      const existingBodyTokens = extractTokenSet(
        `${mem.title}\n${mem.applies_when}\n${mem.content}`,
      );
      const existingTitleTokens = extractTokenSet(mem.title);
      const bodySim = computeLexicalSimilarity(newBodyTokens, existingBodyTokens);
      const titleSim = computeLexicalSimilarity(newTitleTokens, existingTitleTokens);

      const passesBody = bodySim.jaccard >= this.config.conflictGuard.lexicalOverlapThreshold;
      const passesTitle =
        titleSim.jaccard >= this.config.conflictGuard.titleOverlapThreshold &&
        titleSim.shared >= 2;

      if (passesBody || passesTitle) {
        similar.push({
          memory: mem,
          similarity: Math.max(bodySim.jaccard, titleSim.jaccard),
          match_type: "lexical",
        });
      }
    }

    similar.sort((a, b) => b.similarity - a.similarity);
    return similar.slice(0, this.config.conflictGuard.maxSimilar);
  }

  /**
   * Create a memory with:
   * 1) Exact content_hash idempotent deduplication
   * 2) <2ms Conflict Guard near-duplicate soft interception (unless force=true)
   * 3) Single atomic transaction across memories + memories_fts + memory_embeddings + memory_revisions
   */
  async create(params: CreateParams, options?: WriteFenceOptions): Promise<CreateResponse> {
    const kind = assertKind(params.kind);
    const scope = normalizeScope(params.scope);
    const title = requireNonEmptyString(params.title, "title");
    const content = requireNonEmptyString(params.content, "content");
    const appliesWhen = (params.applies_when ?? "").trim();
    const keywords = (params.keywords ?? "").trim();
    const origin = params.origin ? assertOrigin(params.origin) : "agent";
    const pinned = assertOptionalBoolean(params.pinned, "pinned") ?? false;
    const sourceSession = (params.source_session ?? "").trim();
    const reason = params.reason?.trim() || null;
    const force = Boolean(params.force);

    return this.writeQueue.enqueue(async () => {
      options?.assertWriteAllowed?.();
      this.syncVectorCacheIfExternallyModified();
      const now = Date.now();
      const contentHash = computeContentHash(title, appliesWhen, content);

      // 1. Exact idempotent deduplication via content_hash within the same scope
      const existingExact = this.db
        .prepare(
          `SELECT * FROM memories
           WHERE status = 'active' AND content_hash = ? AND scope = ?
           LIMIT 1`,
        )
        .get(contentHash, scope) as RawMemoryRow | undefined;

      if (existingExact) {
        this.db
          .prepare("UPDATE memories SET last_confirmed_at = ? WHERE id = ?")
          .run(now, existingExact.id);
        const refreshed = this.applyPendingUsageHit(
          rowToMemory({ ...existingExact, last_confirmed_at: now }),
        );
        return {
          status: "duplicate",
          memory: refreshed,
        };
      }

      // 2a. Fast local <1ms lexical Conflict Guard (avoids even an embedding RTT on obvious near-dups)
      if (!force) {
        const lexicalSimilar = this.findLexicalNearDuplicates(scope, title, appliesWhen, content);
        if (lexicalSimilar.length > 0) {
          return {
            status: "similar_exists",
            similar: lexicalSimilar,
            guidance:
              "Near-duplicate active memory already exists. Call memory_update (optionally with replaces) to merge/update, or retry memory_create with force=true if this is genuinely distinct.",
          };
        }
      }

      // Compute embedding (reused for both vector Conflict Guard and final insert)
      const embedInput = formatEmbeddingInput({
        kind,
        scope,
        title,
        applies_when: appliesWhen,
        keywords,
        content,
      });
      const embedResult = await this.embedSafe([embedInput]);
      const vector = embedResult?.[0] ?? null;
      options?.assertWriteAllowed?.();
      this.syncVectorCacheIfExternallyModified();

      // 2b. <1ms in-memory vector Conflict Guard scan
      if (!force && vector !== null && this.vectorCache.size > 0) {
        const effectiveConflictCosine = this.getD2dCalibrationState({
          model: this.embeddingProvider.model,
          dim: vector.length,
          now,
        }).effective_thresholds.conflict_guard;
        const vecHits = this.vectorCache.search(vector, {
          topK: this.config.conflictGuard.maxSimilar,
          model: this.embeddingProvider.model,
          allowedScopes: new Set<string>(["global", scope]),
          minScore: effectiveConflictCosine,
        });
        if (vecHits.length > 0) {
          const memMap = this.loadActiveMemoriesByIds(vecHits.map((h) => h.memoryId));
          const similar: SimilarCandidate[] = [];
          for (const hit of vecHits) {
            const mem = memMap.get(hit.memoryId);
            if (mem) {
              similar.push({
                memory: mem,
                similarity: hit.score,
                match_type: "vector",
              });
            }
          }
          if (similar.length > 0) {
            if (this.config.d2dCalibration.mode !== "off") {
              const pendingKey = `${scope}\0${sourceSession}\0${contentHash}`;
              this.pendingConflictCandidates.delete(pendingKey);
              this.pendingConflictCandidates.set(pendingKey, {
                scope,
                contentHash,
                sourceSession,
                model: this.embeddingProvider.model,
                dim: vector.length,
                candidates: similar.map((s) => ({
                  memoryId: s.memory.id,
                  cosine: Math.max(-1, Math.min(1, s.similarity)),
                })),
                recordedAt: now,
              });
              this.prunePendingConflictCandidates(now);
            }
            return {
              status: "similar_exists",
              similar,
              guidance:
                "Semantically similar active memory already exists. Call memory_update (optionally with replaces) to merge/update, or retry memory_create with force=true if this is genuinely distinct.",
            };
          }
        }
      }

      // 3. Atomic create transaction
      const id = generateMemoryId(now);
      const record: MemoryRecord = {
        id,
        kind,
        scope,
        title,
        applies_when: appliesWhen,
        content,
        keywords,
        origin,
        pinned,
        status: "active",
        superseded_by: null,
        content_hash: contentHash,
        source_session: sourceSession,
        created_at: now,
        updated_at: now,
        last_confirmed_at: now,
        recall_count: 0,
        last_recalled_at: 0,
      };

      let createdRevisionId = 0;

      withTransaction(this.db, () => {
        options?.assertWriteAllowed?.();
        this.db
          .prepare(
            `INSERT INTO memories (
               id, kind, scope, title, applies_when, content, keywords,
               origin, pinned, status, superseded_by, content_hash,
               source_session, created_at, updated_at, last_confirmed_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?, ?)`,
          )
          .run(
            record.id,
            record.kind,
            record.scope,
            record.title,
            record.applies_when,
            record.content,
            record.keywords,
            record.origin,
            record.pinned ? 1 : 0,
            record.content_hash,
            record.source_session,
            record.created_at,
            record.updated_at,
            record.last_confirmed_at,
          );

        this.insertFtsRow(record);
        if (vector !== null) {
          this.upsertEmbeddingRow(record.id, vector, record.content_hash, now);
        }
        createdRevisionId = this.insertRevisionRow(
          record.id,
          "create",
          null,
          reason,
          sourceSession || null,
          now,
        );
      });

      if (vector !== null) {
        this.setCachedVector({
          memoryId: record.id,
          scope: record.scope,
          kind: record.kind,
          model: this.embeddingProvider.model,
          dim: vector.length,
          vector,
        });
      }

      // Auto-capture Conflict Guard negative feedback (label=0) when force=true overrides a prior vector interception
      if (force && this.config.d2dCalibration.mode !== "off") {
        this.prunePendingConflictCandidates(now);
        const pendingKey = `${scope}\0${sourceSession}\0${contentHash}`;
        const pending = this.pendingConflictCandidates.get(pendingKey);
        if (
          pending &&
          pending.sourceSession === sourceSession &&
          pending.model === this.embeddingProvider.model &&
          (vector === null || pending.dim === vector.length)
        ) {
          this.pendingConflictCandidates.delete(pendingKey);
          const feedbackEvents: NormalizedD2dFeedbackEvent[] = pending.candidates.map((cand) => ({
            task: "conflict_guard",
            cosine: cand.cosine,
            label: 0,
            weight: 1.0,
            source: "write_extractor",
            pair_key: buildConflictPairKey(pending.contentHash, cand.memoryId),
          }));
          if (feedbackEvents.length > 0) {
            try {
              this.recordD2dFeedbackSyncInWriteQueue(feedbackEvents, {
                model: pending.model,
                dim: pending.dim,
                now,
              });
            } catch (err) {
              this.warn("Failed to record conflict-guard negative feedback", err);
            }
          }
        }
      }

      return {
        status: "created",
        memory: record,
        revision_id: createdRevisionId,
      };
    });
  }

  /**
   * Update a memory in-place, optionally superseding multiple redundant old memories atomically
   * within the same SQLite transaction (clearing their FTS, DB embedding, and in-memory VectorCache).
   */
  async update(params: UpdateParams, options?: WriteFenceOptions): Promise<UpdateResponse> {
    const id = requireNonEmptyString(params.id, "id");
    const explicitPinned = assertOptionalBoolean(params.pinned, "pinned");
    const preservePinned = assertOptionalBoolean(params.preserve_pinned, "preserve_pinned") ?? false;
    if (
      params.expected_updated_at !== undefined &&
      (typeof params.expected_updated_at !== "number" ||
        !Number.isFinite(params.expected_updated_at))
    ) {
      throw new LiteMemError(
        "VALIDATION_ERROR",
        "expected_updated_at must be a finite number",
        400,
      );
    }

    return this.writeQueue.enqueue(async () => {
      options?.assertWriteAllowed?.();
      this.syncVectorCacheIfExternallyModified();
      const existingRow = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as
        | RawMemoryRow
        | undefined;
      if (!existingRow) {
        throw new LiteMemError("NOT_FOUND", `Memory "${id}" not found`, 404);
      }

      const prev = rowToMemory(existingRow);
      if (existingRow.status !== "active") {
        if (params.expected_updated_at !== undefined) {
          throw new LiteMemError(
            "CONFLICT",
            `Memory "${id}" was modified concurrently (status="${existingRow.status}", expected updated_at=${params.expected_updated_at}, actual=${prev.updated_at}). Inspect 'current' and retry.`,
            409,
            { current: prev },
          );
        }
        throw new LiteMemError(
          "NOT_ACTIVE",
          `Memory "${id}" is not active (status="${existingRow.status}")`,
          409,
          { current: prev },
        );
      }

      if (
        params.expected_updated_at !== undefined &&
        prev.updated_at !== params.expected_updated_at
      ) {
        throw new LiteMemError(
          "CONFLICT",
          `Memory "${id}" was modified concurrently (expected updated_at=${params.expected_updated_at}, actual=${prev.updated_at}). Inspect 'current' and retry.`,
          409,
          { current: prev },
        );
      }
      const nextKind = params.kind !== undefined ? assertKind(params.kind) : prev.kind;
      const nextScope = params.scope !== undefined ? normalizeScope(params.scope) : prev.scope;
      const nextTitle =
        params.title !== undefined ? requireNonEmptyString(params.title, "title") : prev.title;
      const nextAppliesWhen =
        params.applies_when !== undefined ? params.applies_when.trim() : prev.applies_when;
      const nextContent =
        params.content !== undefined
          ? requireNonEmptyString(params.content, "content")
          : prev.content;
      const nextKeywords = params.keywords !== undefined ? params.keywords.trim() : prev.keywords;
      const nextOrigin = params.origin !== undefined ? assertOrigin(params.origin) : prev.origin;
      const nextPinned = explicitPinned !== undefined ? explicitPinned : prev.pinned;
      const nextSourceSession =
        params.source_session !== undefined ? params.source_session.trim() : prev.source_session;
      const reason = params.reason?.trim() || null;

      const nextContentHash = computeContentHash(nextTitle, nextAppliesWhen, nextContent);
      const embeddingInputsChanged =
        nextKind !== prev.kind ||
        nextScope !== prev.scope ||
        nextTitle !== prev.title ||
        nextAppliesWhen !== prev.applies_when ||
        nextContent !== prev.content ||
        ((nextKind === "skill" || prev.kind === "skill") && nextKeywords !== prev.keywords);

      // Validate and snapshot memories to be superseded
      const replaceIds = Array.from(
        new Set((params.replaces ?? []).map((rid) => rid.trim()).filter((rid) => rid && rid !== id)),
      );
      const replaceTargets: MemoryRecord[] = [];
      for (const rid of replaceIds) {
        const repRow = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(rid) as
          | RawMemoryRow
          | undefined;
        if (!repRow) {
          throw new LiteMemError("REPLACE_NOT_FOUND", `Replaced memory "${rid}" not found`, 404);
        }
        if (repRow.status === "active") {
          replaceTargets.push(rowToMemory(repRow));
        }
      }

      let newVector: Float32Array | null = null;
      const shouldReembed = embeddingInputsChanged || !this.vectorCache.get(id);
      if (shouldReembed) {
        const embedInput = formatEmbeddingInput({
          kind: nextKind,
          scope: nextScope,
          title: nextTitle,
          applies_when: nextAppliesWhen,
          keywords: nextKeywords,
          content: nextContent,
        });
        const embedResult = await this.embedSafe([embedInput]);
        newVector = embedResult?.[0] ?? null;
      }

      this.syncVectorCacheIfExternallyModified();

      let updated!: MemoryRecord;
      let updatedRevisionId = 0;
      let hasSubstantiveContentChange = false;
      const supersededIds: string[] = [];
      const supersededRevisionIds: Record<string, number> = {};

      withTransaction(this.db, () => {
        options?.assertWriteAllowed?.();
        // Re-verify target row inside BEGIN IMMEDIATE so cross-process commits during embedSafe are caught atomically
        const freshRow = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as
          | RawMemoryRow
          | undefined;
        if (!freshRow) {
          throw new LiteMemError("NOT_FOUND", `Memory "${id}" not found`, 404);
        }
        const freshPrev = rowToMemory(freshRow);
        if (freshRow.status !== "active") {
          if (params.expected_updated_at !== undefined) {
            throw new LiteMemError(
              "CONFLICT",
              `Memory "${id}" was modified concurrently (status="${freshRow.status}", expected updated_at=${params.expected_updated_at}, actual=${freshPrev.updated_at}). Inspect 'current' and retry.`,
              409,
              { current: freshPrev },
            );
          }
          throw new LiteMemError(
            "NOT_ACTIVE",
            `Memory "${id}" is not active (status="${freshRow.status}")`,
            409,
            { current: freshPrev },
          );
        }
        const finalNextPinned = explicitPinned !== undefined ? explicitPinned : freshPrev.pinned;
        if (preservePinned) {
          if (freshPrev.pinned && !finalNextPinned) {
            throw new LiteMemError(
              "PINNED_PROTECTED",
              `Cannot unpin memory "${id}" when preserve_pinned is enabled`,
              409,
              { current: this.applyPendingUsageHit(freshPrev) },
            );
          }
          for (const rid of replaceIds) {
            const liveRepRow = this.db
              .prepare("SELECT * FROM memories WHERE id = ?")
              .get(rid) as RawMemoryRow | undefined;
            if (!liveRepRow || liveRepRow.status !== "active") {
              continue;
            }
            const liveRep = rowToMemory(liveRepRow);
            if (liveRep.pinned && !finalNextPinned) {
              throw new LiteMemError(
                "PINNED_PROTECTED",
                `Cannot supersede pinned memory "${rid}" into unpinned memory "${id}" when preserve_pinned is enabled`,
                409,
                {
                  current: this.applyPendingUsageHit(freshPrev),
                  pinned_replaced_memory: this.applyPendingUsageHit(liveRep),
                },
              );
            }
          }
        }
        if (
          params.expected_updated_at !== undefined &&
          freshPrev.updated_at !== params.expected_updated_at
        ) {
          throw new LiteMemError(
            "CONFLICT",
            `Memory "${id}" was modified concurrently (expected updated_at=${params.expected_updated_at}, actual=${freshPrev.updated_at}). Inspect 'current' and retry.`,
            409,
            { current: freshPrev },
          );
        }

        // Monotonic updated_at guarantees every update strictly advances the CAS version even within the same millisecond
        const now = Math.max(Date.now(), freshPrev.updated_at + 1);
        const lastConfirmedAt = Math.max(now, freshPrev.last_confirmed_at);
        hasSubstantiveContentChange =
          nextTitle !== freshPrev.title ||
          nextAppliesWhen !== freshPrev.applies_when ||
          nextContent !== freshPrev.content ||
          nextKeywords !== freshPrev.keywords;
        updated = {
          ...freshPrev,
          kind: nextKind,
          scope: nextScope,
          title: nextTitle,
          applies_when: nextAppliesWhen,
          content: nextContent,
          keywords: nextKeywords,
          origin: nextOrigin,
          pinned: finalNextPinned,
          content_hash: nextContentHash,
          source_session: nextSourceSession,
          updated_at: now,
          last_confirmed_at: lastConfirmedAt,
        };

        this.db
          .prepare(
            `UPDATE memories
             SET kind = ?, scope = ?, title = ?, applies_when = ?, content = ?, keywords = ?,
                 origin = ?, pinned = ?, content_hash = ?, source_session = ?,
                 updated_at = ?, last_confirmed_at = ?
             WHERE id = ?`,
          )
          .run(
            updated.kind,
            updated.scope,
            updated.title,
            updated.applies_when,
            updated.content,
            updated.keywords,
            updated.origin,
            updated.pinned ? 1 : 0,
            updated.content_hash,
            updated.source_session,
            updated.updated_at,
            updated.last_confirmed_at,
            updated.id,
          );

        this.deleteFtsRow(updated.id);
        this.insertFtsRow(updated);

        if (newVector !== null) {
          this.upsertEmbeddingRow(updated.id, newVector, updated.content_hash, now);
        } else if (embeddingInputsChanged) {
          // Never keep stale vector when text/scope/kind changed and embedding failed
          this.deleteEmbeddingRow(updated.id);
        }

        updatedRevisionId = this.insertRevisionRow(
          updated.id,
          "update",
          freshPrev,
          reason,
          updated.source_session || null,
          now,
        );

        for (const rep of replaceTargets) {
          const freshRepRow = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(rep.id) as
            | RawMemoryRow
            | undefined;
          if (!freshRepRow || freshRepRow.status !== "active") {
            continue;
          }
          const freshRep = rowToMemory(freshRepRow);
          const repNow = Math.max(now, freshRep.updated_at + 1);
          this.db
            .prepare(
              `UPDATE memories
               SET status = 'superseded', superseded_by = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(updated.id, repNow, freshRep.id);
          this.deleteFtsRow(freshRep.id);
          this.deleteEmbeddingRow(freshRep.id);
          const supRevId = this.insertRevisionRow(
            freshRep.id,
            "supersede",
            freshRep,
            reason ?? `Superseded by ${updated.id}`,
            updated.source_session || null,
            repNow,
          );
          supersededIds.push(freshRep.id);
          supersededRevisionIds[freshRep.id] = supRevId;
        }
      });

      // Synchronize in-memory VectorCache after successful commit
      if (newVector !== null) {
        this.setCachedVector({
          memoryId: updated.id,
          scope: updated.scope,
          kind: updated.kind,
          model: this.embeddingProvider.model,
          dim: newVector.length,
          vector: newVector,
        });
      } else if (embeddingInputsChanged) {
        this.deleteCachedVector(updated.id);
      } else {
        const existingVec = this.vectorCache.get(updated.id);
        if (existingVec) {
          this.setCachedVector({
            ...existingVec,
            scope: updated.scope,
            kind: updated.kind,
          });
        }
      }

      for (const sid of supersededIds) {
        this.deleteCachedVector(sid);
        this.pendingUsageHits.delete(sid);
      }

      // Auto-capture Conflict Guard positive feedback (label=1) when update() substantively merges or supersedes a recent conflict candidate
      if (
        this.config.d2dCalibration.mode !== "off" &&
        this.pendingConflictCandidates.size > 0 &&
        (hasSubstantiveContentChange || supersededIds.length > 0)
      ) {
        this.prunePendingConflictCandidates(updated.updated_at);
        const updateCallerSession = (params.source_session ?? "").trim();
        const supersededIdSet = new Set<string>(supersededIds);
        const consumedKeys: string[] = [];
        const eventsByModelDim = new Map<
          string,
          { model: string; dim: number; events: NormalizedD2dFeedbackEvent[] }
        >();

        for (const [key, entry] of this.pendingConflictCandidates.entries()) {
          // Strictly correlate by source_session so unrelated sessions or untagged external edits
          // never steal another session's pending conflict candidate.
          if (entry.sourceSession !== updateCallerSession) {
            continue;
          }
          const matchedCandidates = entry.candidates.filter(
            (c) =>
              supersededIdSet.has(c.memoryId) ||
              (c.memoryId === updated.id &&
                (hasSubstantiveContentChange || supersededIds.length > 0)),
          );
          if (matchedCandidates.length === 0) continue;
          consumedKeys.push(key);
          const groupKey = this.d2dCacheKey(entry.model, entry.dim);
          let group = eventsByModelDim.get(groupKey);
          if (!group) {
            group = { model: entry.model, dim: entry.dim, events: [] };
            eventsByModelDim.set(groupKey, group);
          }
          for (const cand of matchedCandidates) {
            group.events.push({
              task: "conflict_guard",
              cosine: cand.cosine,
              label: 1,
              weight: 1.0,
              source: "write_extractor",
              pair_key: buildConflictPairKey(entry.contentHash, cand.memoryId),
            });
          }
        }

        for (const key of consumedKeys) {
          this.pendingConflictCandidates.delete(key);
        }

        for (const group of eventsByModelDim.values()) {
          if (group.events.length === 0) continue;
          try {
            this.recordD2dFeedbackSyncInWriteQueue(group.events, {
              model: group.model,
              dim: group.dim,
              now: updated.updated_at,
            });
          } catch (err) {
            this.warn("Failed to record conflict-guard positive feedback", err);
          }
        }
      }

      return {
        status: "updated",
        memory: this.applyPendingUsageHit(updated),
        revision_id: updatedRevisionId,
        superseded_ids: supersededIds,
        ...(Object.keys(supersededRevisionIds).length > 0
          ? { superseded_revision_ids: supersededRevisionIds }
          : {}),
      };
    });
  }

  /**
   * Soft-delete a memory in a single atomic transaction, removing it from FTS5,
   * memory_embeddings, and the in-memory VectorCache, and recording a revision snapshot.
   */
  async delete(params: DeleteParams, options?: WriteFenceOptions): Promise<DeleteResponse> {
    const id = requireNonEmptyString(params.id, "id");
    const reason = params.reason?.trim() || null;
    const sourceSession = params.source_session?.trim() || null;
    const preservePinned = assertOptionalBoolean(params.preserve_pinned, "preserve_pinned") ?? false;
    if (
      params.expected_updated_at !== undefined &&
      (typeof params.expected_updated_at !== "number" ||
        !Number.isFinite(params.expected_updated_at))
    ) {
      throw new LiteMemError(
        "VALIDATION_ERROR",
        "expected_updated_at must be a finite number",
        400,
      );
    }

    return this.writeQueue.enqueue(() => {
      options?.assertWriteAllowed?.();
      this.syncVectorCacheIfExternallyModified();

      let deletedRevisionId = 0;

      withTransaction(this.db, () => {
        options?.assertWriteAllowed?.();
        const existingRow = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as
          | RawMemoryRow
          | undefined;
        if (!existingRow) {
          throw new LiteMemError("NOT_FOUND", `Memory "${id}" not found`, 404);
        }

        const prev = rowToMemory(existingRow);
        if (existingRow.status !== "active") {
          if (params.expected_updated_at !== undefined) {
            throw new LiteMemError(
              "CONFLICT",
              `Memory "${id}" was modified concurrently (status="${existingRow.status}", expected updated_at=${params.expected_updated_at}, actual=${prev.updated_at}). Inspect 'current' and retry.`,
              409,
              { current: prev },
            );
          }
          throw new LiteMemError(
            "NOT_ACTIVE",
            `Memory "${id}" is already ${existingRow.status}`,
            409,
            { current: prev },
          );
        }

        if (preservePinned) {
          if (prev.pinned) {
            throw new LiteMemError(
              "PINNED_PROTECTED",
              `Cannot delete pinned memory "${id}" when preserve_pinned is enabled`,
              409,
              { current: this.applyPendingUsageHit(prev) },
            );
          }
          if (prev.kind !== "fact") {
            throw new LiteMemError(
              "PINNED_PROTECTED",
              `Cannot delete ${prev.kind} memory "${id}" when preserve_pinned is enabled (only unpinned facts are eligible)`,
              409,
              { current: this.applyPendingUsageHit(prev) },
            );
          }
        }

        if (
          params.expected_updated_at !== undefined &&
          prev.updated_at !== params.expected_updated_at
        ) {
          throw new LiteMemError(
            "CONFLICT",
            `Memory "${id}" was modified concurrently (expected updated_at=${params.expected_updated_at}, actual=${prev.updated_at}). Inspect 'current' and retry.`,
            409,
            { current: prev },
          );
        }

        const now = Math.max(Date.now(), prev.updated_at + 1);
        this.db
          .prepare("UPDATE memories SET status = 'deleted', updated_at = ? WHERE id = ?")
          .run(now, id);
        this.deleteFtsRow(id);
        this.deleteEmbeddingRow(id);
        deletedRevisionId = this.insertRevisionRow(id, "delete", prev, reason, sourceSession, now);
      });

      this.deleteCachedVector(id);
      this.pendingUsageHits.delete(id);

      return {
        status: "deleted",
        id,
        revision_id: deletedRevisionId,
      };
    });
  }

  /**
   * Losslessly restore a `deleted` or `superseded` memory back to `status = 'active'`,
   * clearing `superseded_by`, re-indexing FTS5 + embedding + VectorCache, and recording
   * an `update` revision with `prev_snapshot` and `"restore: ..."` reason.
   */
  async restore(params: RestoreParams, options?: WriteFenceOptions): Promise<RestoreResponse> {
    const id = requireNonEmptyString(params.id, "id");
    const rawReason = params.reason?.trim() || "";
    const sourceSession = params.source_session?.trim() || null;
    if (
      params.expected_updated_at !== undefined &&
      (typeof params.expected_updated_at !== "number" ||
        !Number.isFinite(params.expected_updated_at))
    ) {
      throw new LiteMemError(
        "VALIDATION_ERROR",
        "expected_updated_at must be a finite number",
        400,
      );
    }

    return this.writeQueue.enqueue(async () => {
      options?.assertWriteAllowed?.();
      this.syncVectorCacheIfExternallyModified();

      const existingRow = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as
        | RawMemoryRow
        | undefined;
      if (!existingRow) {
        throw new LiteMemError("NOT_FOUND", `Memory "${id}" not found`, 404);
      }
      const prev = rowToMemory(existingRow);
      if (existingRow.status === "active") {
        throw new LiteMemError(
          "ALREADY_ACTIVE",
          `Memory "${id}" is already active`,
          409,
          { current: this.applyPendingUsageHit(prev) },
        );
      }
      if (
        params.expected_updated_at !== undefined &&
        prev.updated_at !== params.expected_updated_at
      ) {
        throw new LiteMemError(
          "CONFLICT",
          `Memory "${id}" was modified concurrently (expected updated_at=${params.expected_updated_at}, actual=${prev.updated_at}). Inspect 'current' and retry.`,
          409,
          { current: prev },
        );
      }

      // Fast pre-check for active content_hash collision in the same scope before calling embedSafe
      const preCollision = this.db
        .prepare(
          `SELECT * FROM memories
           WHERE status = 'active' AND content_hash = ? AND scope = ? AND id != ?
           LIMIT 1`,
        )
        .get(prev.content_hash, prev.scope, id) as RawMemoryRow | undefined;
      if (preCollision) {
        const collisionMem = this.applyPendingUsageHit(rowToMemory(preCollision));
        throw new LiteMemError(
          "CONTENT_HASH_CONFLICT",
          `Cannot restore memory "${id}": active memory "${collisionMem.id}" with identical content already exists in scope "${prev.scope}"`,
          409,
          { conflicting_memory: collisionMem },
        );
      }

      // Compute embedding outside SQLite write lock
      const embedInput = formatEmbeddingInput({
        kind: prev.kind,
        scope: prev.scope,
        title: prev.title,
        applies_when: prev.applies_when,
        keywords: prev.keywords,
        content: prev.content,
      });
      const embedResult = await this.embedSafe([embedInput]);
      const vector = embedResult?.[0] ?? null;
      options?.assertWriteAllowed?.();
      this.syncVectorCacheIfExternallyModified();

      let restored!: MemoryRecord;
      let restoredRevisionId = 0;

      withTransaction(this.db, () => {
        options?.assertWriteAllowed?.();
        const freshRow = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as
          | RawMemoryRow
          | undefined;
        if (!freshRow) {
          throw new LiteMemError("NOT_FOUND", `Memory "${id}" not found`, 404);
        }
        const freshPrev = rowToMemory(freshRow);
        if (freshRow.status === "active") {
          throw new LiteMemError(
            "ALREADY_ACTIVE",
            `Memory "${id}" is already active`,
            409,
            { current: this.applyPendingUsageHit(freshPrev) },
          );
        }
        if (
          params.expected_updated_at !== undefined &&
          freshPrev.updated_at !== params.expected_updated_at
        ) {
          throw new LiteMemError(
            "CONFLICT",
            `Memory "${id}" was modified concurrently (expected updated_at=${params.expected_updated_at}, actual=${freshPrev.updated_at}). Inspect 'current' and retry.`,
            409,
            { current: freshPrev },
          );
        }

        const collisionRow = this.db
          .prepare(
            `SELECT * FROM memories
             WHERE status = 'active' AND content_hash = ? AND scope = ? AND id != ?
             LIMIT 1`,
          )
          .get(freshPrev.content_hash, freshPrev.scope, id) as RawMemoryRow | undefined;
        if (collisionRow) {
          const collisionMem = this.applyPendingUsageHit(rowToMemory(collisionRow));
          throw new LiteMemError(
            "CONTENT_HASH_CONFLICT",
            `Cannot restore memory "${id}": active memory "${collisionMem.id}" with identical content already exists in scope "${freshPrev.scope}"`,
            409,
            { conflicting_memory: collisionMem },
          );
        }

        const now = Math.max(Date.now(), freshPrev.updated_at + 1);
        const lastConfirmedAt = Math.max(now, freshPrev.last_confirmed_at);
        restored = {
          ...freshPrev,
          status: "active",
          superseded_by: null,
          updated_at: now,
          last_confirmed_at: lastConfirmedAt,
        };

        this.db
          .prepare(
            `UPDATE memories
             SET status = 'active', superseded_by = NULL, updated_at = ?, last_confirmed_at = ?
             WHERE id = ?`,
          )
          .run(restored.updated_at, restored.last_confirmed_at, restored.id);

        this.deleteFtsRow(restored.id);
        this.insertFtsRow(restored);
        if (vector !== null) {
          this.upsertEmbeddingRow(restored.id, vector, restored.content_hash, now);
        } else {
          this.deleteEmbeddingRow(restored.id);
        }

        const auditReason = rawReason
          ? rawReason.startsWith("restore:")
            ? rawReason
            : `restore: ${rawReason}`
          : `restore: restored from ${freshPrev.status}`;
        restoredRevisionId = this.insertRevisionRow(
          restored.id,
          "update",
          freshPrev,
          auditReason,
          sourceSession ?? (freshPrev.source_session || null),
          now,
        );
      });

      this.pendingUsageHits.delete(restored.id);
      if (vector !== null) {
        this.setCachedVector({
          memoryId: restored.id,
          scope: restored.scope,
          kind: restored.kind,
          model: this.embeddingProvider.model,
          dim: vector.length,
          vector,
        });
      } else {
        this.deleteCachedVector(restored.id);
      }

      return {
        status: "restored",
        memory: restored,
        revision_id: restoredRevisionId,
      };
    });
  }

  /**
   * POST /v1/bootstrap
   * Strict pinned-only full-body preference bootstrap:
   * - Full-body `preferences` includes ONLY `pinned = 1` active preferences for
   *   `current_scope` + `global`, ordered strictly by:
   *     scope priority (current_scope before global), origin='user' priority,
   *     last_confirmed_at DESC, updated_at DESC
   *   and packed in strict priority order (no low-priority short-item jumping) within max_tokens.
   * - Overflowed pinned preferences downgrade into single-line `[preference]` entries in
   *   `title_map` (prioritized ahead of routine current-scope entries inside `reservedForMap`).
   * - Non-pinned preferences (`pinned = 0`) are NEVER injected full-body:
   *   * Current-scope non-pinned preferences are listed in `title_map` alongside current-scope
   *     `experience`/`fact` entries (prioritized ahead of routine experience/fact entries).
   *   * Non-pinned `global` preferences are excluded from repo-scoped `title_map` as well so
   *     domain/scenario-specific global rules (e.g. GPU clusters, benchmarks) never crowd
   *     unrelated repos and instead surface on demand via `/v1/recall` & Read Watcher.
   * - Only full-body `preferences` are placed in `included_ids`; all `title_map` items and
   *   unpinned preferences remain unsurfaced so `/v1/recall` & Read Watcher can surface their
   *   full bodies when relevant.
   */
  bootstrap(params: BootstrapParams = {}): BootstrapResponse {
    const scope = normalizeScope(params.scope);
    const maxTokens = Math.max(
      50,
      Math.floor(params.max_tokens ?? this.config.bootstrap.defaultMaxTokens),
    );
    const titleMapLimit = Math.max(
      0,
      Math.min(50, Math.floor(params.title_map_limit ?? this.config.bootstrap.defaultTitleMapLimit)),
    );

    const prefRows = (
      scope === "global"
        ? this.db
            .prepare(
              `SELECT * FROM memories
               WHERE status = 'active' AND kind = 'preference' AND pinned = 1 AND scope = 'global'
               ORDER BY CASE WHEN origin = 'user' THEN 0 ELSE 1 END ASC,
                        last_confirmed_at DESC,
                        updated_at DESC`,
            )
            .all()
        : this.db
            .prepare(
              `SELECT * FROM memories
               WHERE status = 'active' AND kind = 'preference' AND pinned = 1 AND scope IN (?, 'global')
               ORDER BY CASE WHEN scope = ? THEN 0 ELSE 1 END ASC,
                        CASE WHEN origin = 'user' THEN 0 ELSE 1 END ASC,
                        last_confirmed_at DESC,
                        updated_at DESC`,
            )
            .all(scope, scope)
    ) as unknown as RawMemoryRow[];

    interface RawTitleMapRow {
      id: string;
      kind: string;
      scope: string;
      title: string;
      applies_when: string;
      source_session: string;
      updated_at: number;
    }

    const pinnedSkillRows: RawTitleMapRow[] =
      titleMapLimit > 0
        ? ((scope === "global"
            ? this.db
                .prepare(
                  `SELECT id, kind, scope, title, applies_when, source_session, updated_at
                   FROM memories
                   WHERE status = 'active'
                     AND kind = 'skill'
                     AND pinned = 1
                     AND scope = 'global'
                   ORDER BY CASE WHEN origin = 'user' THEN 0 ELSE 1 END ASC,
                            last_confirmed_at DESC,
                            updated_at DESC
                   LIMIT ?`,
                )
                .all(titleMapLimit)
            : this.db
                .prepare(
                  `SELECT id, kind, scope, title, applies_when, source_session, updated_at
                   FROM memories
                   WHERE status = 'active'
                     AND kind = 'skill'
                     AND pinned = 1
                     AND scope IN (?, 'global')
                   ORDER BY CASE WHEN scope = ? THEN 0 ELSE 1 END ASC,
                            CASE WHEN origin = 'user' THEN 0 ELSE 1 END ASC,
                            last_confirmed_at DESC,
                            updated_at DESC
                   LIMIT ?`,
                )
                .all(scope, scope, titleMapLimit)) as unknown as RawTitleMapRow[])
        : [];

    const mapRows: RawTitleMapRow[] =
      titleMapLimit > 0
        ? (this.db
            .prepare(
              `SELECT id, kind, scope, title, applies_when, source_session, updated_at
               FROM memories
               WHERE status = 'active'
                 AND scope = ?
                 AND (
                   (kind = 'skill' AND pinned = 0)
                   OR (kind = 'preference' AND pinned = 0)
                   OR kind IN ('experience', 'fact')
                 )
               ORDER BY CASE WHEN kind = 'skill' THEN 0
                             WHEN kind = 'preference' THEN 1
                             ELSE 2 END ASC,
                        pinned DESC,
                        CASE WHEN origin = 'user' THEN 0 ELSE 1 END ASC,
                        last_confirmed_at DESC,
                        updated_at DESC
               LIMIT ?`,
            )
            .all(scope, titleMapLimit) as unknown as RawTitleMapRow[])
        : [];

    const estimateTitleMapLineTokens = (item: {
      kind: string;
      title: string;
      applies_when: string;
      source_session: string;
    }): number => {
      const sessionSuffix = item.source_session ? ` [session=${item.source_session}]` : "";
      const line = item.applies_when
        ? `[${item.kind}] ${item.title} (${item.applies_when})${sessionSuffix}`
        : `[${item.kind}] ${item.title}${sessionSuffix}`;
      return estimateTokens(line);
    };

    const reservedForMap =
      titleMapLimit > 0
        ? Math.min(this.config.bootstrap.titleMapReservedTokens, Math.floor(maxTokens * 0.3))
        : 0;

    // Measure baseline title_map token footprint (pinned skills + current-scope non-pinned items)
    // so preferences can use all unused budget when there is no overflow, while reserving
    // `reservedForMap` when preferences overflow.
    let baselineWorkspaceMapTokens = 0;
    let baselineWorkspaceMapCount = 0;
    const seenBaselineIds = new Set<string>();
    for (const row of [...pinnedSkillRows, ...mapRows]) {
      if (seenBaselineIds.has(row.id)) continue;
      if (baselineWorkspaceMapCount >= titleMapLimit) break;
      const lineTokens = estimateTitleMapLineTokens(row);
      if (
        baselineWorkspaceMapCount > 0 &&
        baselineWorkspaceMapTokens + lineTokens > reservedForMap
      ) {
        break;
      }
      if (baselineWorkspaceMapTokens + lineTokens > maxTokens) {
        break;
      }
      seenBaselineIds.add(row.id);
      baselineWorkspaceMapTokens += lineTokens;
      baselineWorkspaceMapCount++;
    }

    const prefItems = prefRows.map((row) => {
      const mem = this.applyPendingUsageHit(rowToMemory(row));
      return { mem, tokens: estimatePreferenceTokens(mem) };
    });
    let totalPrefTokens = 0;
    for (const item of prefItems) {
      totalPrefTokens += item.tokens;
    }

    const allPrefsFitWithWorkspaceMap =
      totalPrefTokens <= Math.max(0, maxTokens - baselineWorkspaceMapTokens);
    const prefBudget = allPrefsFitWithWorkspaceMap
      ? Math.max(0, maxTokens - baselineWorkspaceMapTokens)
      : Math.max(0, maxTokens - reservedForMap);

    // Pack full-body preferences strictly in priority order (no cross-priority jumping).
    const preferences: MemoryRecord[] = [];
    const overflowedPrefs: MemoryRecord[] = [];
    let prefTokens = 0;
    let truncated = false;

    for (let i = 0; i < prefItems.length; i++) {
      const { mem, tokens } = prefItems[i]!;
      if (prefTokens + tokens > prefBudget) {
        truncated = true;
        for (let j = i; j < prefItems.length; j++) {
          overflowedPrefs.push(prefItems[j]!.mem);
        }
        break;
      }
      preferences.push(mem);
      prefTokens += tokens;
    }

    // Build title_map in strict priority order:
    //   (a) overflowed pinned=1 preferences
    //   (b) pinned=1 skills for current_scope + global
    //   (c) current-scope remaining items: non-pinned skill, non-pinned preference, experience/fact
    // All excluded from `included_ids`, zero duplicate IDs, strictly respecting `titleMapLimit` and `maxTokens`.
    const titleMap: TitleMapItem[] = [];
    let mapTokens = 0;
    const includedIdSet = new Set(preferences.map((p) => p.id));
    const seenTitleMapIds = new Set<string>();

    if (titleMapLimit > 0) {
      const remainingBudget = Math.max(0, maxTokens - prefTokens);
      const mapCandidates: TitleMapItem[] = [
        ...overflowedPrefs.map((mem) => ({
          id: mem.id,
          kind: mem.kind,
          scope: mem.scope,
          title: mem.title,
          applies_when: mem.applies_when,
          source_session: mem.source_session,
          updated_at: mem.updated_at,
        })),
        ...pinnedSkillRows.map((row) => ({
          id: row.id,
          kind: row.kind as MemoryKind,
          scope: row.scope,
          title: row.title,
          applies_when: row.applies_when,
          source_session: row.source_session,
          updated_at: Number(row.updated_at),
        })),
        ...mapRows.map((row) => ({
          id: row.id,
          kind: row.kind as MemoryKind,
          scope: row.scope,
          title: row.title,
          applies_when: row.applies_when,
          source_session: row.source_session,
          updated_at: Number(row.updated_at),
        })),
      ];

      for (const candidate of mapCandidates) {
        if (seenTitleMapIds.has(candidate.id) || includedIdSet.has(candidate.id)) {
          continue;
        }
        if (titleMap.length >= titleMapLimit) {
          break;
        }
        const lineTokens = estimateTitleMapLineTokens(candidate);
        if (titleMap.length > 0 && mapTokens + lineTokens > reservedForMap) {
          truncated = true;
          break;
        }
        if (mapTokens + lineTokens > remainingBudget) {
          truncated = true;
          break;
        }
        seenTitleMapIds.add(candidate.id);
        titleMap.push(candidate);
        mapTokens += lineTokens;
      }
    }

    return {
      scope,
      preferences,
      title_map: titleMap,
      included_ids: preferences.map((p) => p.id),
      title_map_ids: titleMap.map((t) => t.id),
      estimated_tokens: prefTokens + mapTokens,
      truncated,
    };
  }

  /**
   * POST /v1/watch-candidates
   * Pure <1ms SQLite count of active, reachable memories not in `exclude_ids`,
   * applying the exact same scope visibility rules as default Read Watcher `search()`:
   * - `status = 'active'`
   * - When `scope` is repo-scoped (`scope !== "global"`): `scope IN ('global', scope)` for ALL kinds,
   *   PLUS cross-repo `experience`/`fact` (`preference` from other repos is strictly excluded).
   * - When `scope` is omitted or `"global"`: all active scopes & kinds are reachable.
   */
  countUnsurfacedCandidates(params: WatchCandidatesParams = {}): WatchCandidatesResponse {
    const scope = normalizeScope(params.scope);
    const isRepoScope = scope !== "global";

    const totalRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM memories WHERE status = 'active'")
      .get() as { c: number };
    const totalActive = Number(totalRow.c);

    if (totalActive === 0) {
      return { unsurfaced_count: 0, total_active: 0 };
    }

    const excludeIds = Array.isArray(params.exclude_ids)
      ? Array.from(
          new Set(
            params.exclude_ids
              .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
              .map((id) => id.trim()),
          ),
        )
      : [];

    const whereParts: string[] = ["status = 'active'"];
    const sqlParams: SQLInputValue[] = [];

    if (isRepoScope) {
      const crossKinds = Array.from(CROSS_REPO_SHARED_KINDS);
      whereParts.push(
        `(scope IN ('global', ?) OR kind IN (${crossKinds.map(() => "?").join(", ")}))`,
      );
      sqlParams.push(scope, ...crossKinds);
    }

    if (excludeIds.length > 0) {
      if (excludeIds.length <= 900) {
        whereParts.push(`id NOT IN (${excludeIds.map(() => "?").join(", ")})`);
        sqlParams.push(...excludeIds);
      } else {
        const excludeSet = new Set(excludeIds);
        const rows = this.db
          .prepare(`SELECT id FROM memories WHERE ${whereParts.join(" AND ")}`)
          .all(...sqlParams) as unknown as Array<{ id: string }>;
        let count = 0;
        for (const r of rows) {
          if (!excludeSet.has(r.id)) count++;
        }
        return { unsurfaced_count: count, total_active: totalActive };
      }
    }

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM memories WHERE ${whereParts.join(" AND ")}`)
      .get(...sqlParams) as { c: number };

    return {
      unsurfaced_count: Number(countRow.c),
      total_active: totalActive,
    };
  }

  /**
   * POST /v1/recall
   * Fast per-turn hybrid RAG with retrieval quality gates (no hardcoded chitchat wordlist):
   * - Dual-channel consensus hit (BM25 + Vector with vector_score >= consensusMinVec)
   * - OR strong vector hit (vector_score >= strongVecThreshold)
   * - OR strong high-weight title/keyword BM25 hit (bm25_score >= strongBm25Threshold + title/keyword match coverage)
   */
  async recall(params: RecallParams): Promise<RecallResponse> {
    const started = performance.now();
    this.syncVectorCacheIfExternallyModified();
    const query = typeof params.query === "string" ? params.query.trim() : "";
    const limit = Math.max(
      1,
      Math.min(50, Math.floor(params.limit ?? this.config.recall.defaultLimit)),
    );

    if (!query) {
      return {
        mode: this.embeddingProvider.enabled && this.vectorCache.size > 0 ? "hybrid" : "bm25_only",
        results: [],
        filtered: true,
        latency_ms: Number((performance.now() - started).toFixed(2)),
      };
    }

    const candidateLimit = Math.max(limit * 3, 15);
    const normalizedScope = params.scope ? normalizeScope(params.scope) : undefined;
    const isRepoScope = normalizedScope !== undefined && normalizedScope !== "global";
    // Workspace-agnostic (`scope` omitted or `"global"`) searches all scopes for all kinds.
    // Repo-scoped recall uses default search mode (`include_other_scopes: undefined`):
    // `preference` stays strictly isolated to `global + current_repo`, while `experience` & `fact`
    // from other repos participate with soft score penalty + stricter cross-repo noise gates below.
    const searchRes = await this.searchInternal(
      {
        query,
        scope: normalizedScope,
        ...(isRepoScope ? {} : { include_other_scopes: true }),
        exclude_ids: params.exclude_ids,
        limit: candidateLimit,
      },
      {
        embeddingTimeoutMs: this.config.recall.embeddingTimeoutMs,
      },
    );

    const queryTokens = extractTokenSet(query);
    const querySegments = extractQuerySegments(query);
    const activeCountRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM memories WHERE status = 'active'")
      .get() as { c: number };
    const activeCount = Number(activeCountRow.c);
    // In tiny cold-start corpora (N <= 4), SQLite FTS5 IDF = log((N - n + 0.5)/(n + 0.5)) collapses near 0.
    // Derive the effective BM25 threshold from runtime corpus size while still enforcing title/keyword coverage.
    const smallCorpusIdf =
      activeCount > 2 ? Math.max(0, Math.log((activeCount - 0.5) / 1.5)) : 0;
    const referenceIdf = Math.log((10 - 0.5) / 1.5);
    const effectiveBm25Threshold =
      activeCount >= 10
        ? this.config.recall.strongBm25Threshold
        : this.config.recall.strongBm25Threshold * Math.min(1, smallCorpusIdf / referenceIdf);

    const passed: RawSearchResultItem[] = [];

    for (const item of searchRes.results) {
      const isCrossRepoHit =
        isRepoScope && item.memory.scope !== "global" && item.memory.scope !== normalizedScope;
      // Defense-in-depth: never let another repo's preference leak into repo-scoped recall.
      if (isCrossRepoHit && item.memory.kind === "preference") {
        continue;
      }

      const hasBm25 = item.channels.includes("bm25");
      const hasVector = item.channels.includes("vector");
      const vecScore = item.vector_score ?? 0;
      const bm25Score = item.bm25_score ?? 0;

      const minConsensusVec = isCrossRepoHit
        ? Math.max(this.config.recall.consensusMinVec, this.config.recall.crossRepoConsensusMinVec)
        : this.config.recall.consensusMinVec;
      const minStrongVec = isCrossRepoHit
        ? Math.max(
            this.config.recall.strongVecThreshold,
            this.config.recall.crossRepoStrongVecThreshold,
          )
        : this.config.recall.strongVecThreshold;
      // Keep cross-repo BM25 threshold unscaled (never scaled down to 0 on tiny/cold-start corpora)
      // and strictly >= the local/global threshold at every corpus size.
      const minStrongBm25 = isCrossRepoHit
        ? Math.max(effectiveBm25Threshold, this.config.recall.crossRepoStrongBm25Threshold)
        : effectiveBm25Threshold;
      const minTitleCoverage = isCrossRepoHit
        ? Math.max(
            this.config.recall.titleKeywordMinCoverage,
            this.config.recall.crossRepoTitleKeywordMinCoverage,
          )
        : this.config.recall.titleKeywordMinCoverage;

      const tkTokens = hasBm25
        ? extractTokenSet(`${item.memory.title} ${item.memory.keywords}`)
        : null;
      const tkSim =
        tkTokens && queryTokens.size > 0
          ? computeLexicalSimilarity(queryTokens, tkTokens)
          : { jaccard: 0, overlap: 0, shared: 0 };
      const tkQueryCoverage = queryTokens.size > 0 ? tkSim.shared / queryTokens.size : 0;

      // Gate 1: Dual-channel consensus hit
      // When lexical overlap is weak (single generic token/segment in a multi-term query, or
      // weak body-only overlap with zero title/keyword match), require a higher vector floor
      // (midpoint toward minStrongVec) to prevent generic single-repo boilerplate saturation.
      let dualConsensus = false;
      if (hasBm25 && hasVector && bm25Score > 0) {
        let effectiveConsensusMinVec = minConsensusVec;
        if (queryTokens.size > 0) {
          const docTokens = extractTokenSet(
            `${item.memory.title} ${item.memory.keywords} ${item.memory.applies_when} ${item.memory.content}`,
          );
          const docSim = computeLexicalSimilarity(queryTokens, docTokens);
          const docCoverage = docSim.shared / queryTokens.size;
          let matchedDocSegments = 0;
          for (const seg of querySegments) {
            for (const tok of seg.tokens) {
              if (docTokens.has(tok)) {
                matchedDocSegments++;
                break;
              }
            }
          }
          const isSingleTokenOverlap = queryTokens.size >= 2 && docSim.shared <= 1;
          const isSingleSegmentOverlap = querySegments.length >= 2 && matchedDocSegments <= 1;
          const isWeakBodyOnlyOverlap =
            tkSim.shared === 0 && docCoverage < 0.5 && matchedDocSegments < 3;
          if (isSingleTokenOverlap || isSingleSegmentOverlap || isWeakBodyOnlyOverlap) {
            effectiveConsensusMinVec =
              minConsensusVec + Math.max(0, minStrongVec - minConsensusVec) * 0.5;
          }
        }
        dualConsensus = vecScore >= effectiveConsensusMinVec;
      }

      // Gate 2: Strong vector-only hit
      const strongVector = hasVector && vecScore >= minStrongVec;

      // Gate 3: Strong high-weight title/keyword BM25 hit
      let strongTitleKeywordBm25 = false;
      if (hasBm25 && bm25Score >= minStrongBm25 && queryTokens.size > 0 && tkTokens) {
        let matchedTkSegments = 0;
        for (const seg of querySegments) {
          for (const tok of seg.tokens) {
            if (tkTokens.has(tok)) {
              matchedTkSegments++;
              break;
            }
          }
        }
        const tkSegmentCoverage =
          querySegments.length > 0 ? matchedTkSegments / querySegments.length : 0;
        // Use the stricter of token-level and segment-level coverage so a single expanded
        // compound segment (e.g. `react-datepicker` -> 3 tokens) can never inflate coverage
        // on a multi-segment query.
        const effectiveTkCoverage = Math.min(tkQueryCoverage, tkSegmentCoverage);
        const hasEnoughSegments =
          querySegments.length <= 1 ? matchedTkSegments >= 1 : matchedTkSegments >= 2;

        if (isCrossRepoHit) {
          // Stricter cross-repo lexical gate: ALWAYS require unscaled crossRepoStrongBm25Threshold,
          // >= 2 distinct matched title/keyword segments, AND effectiveTkCoverage >= crossRepoTitleKeywordMinCoverage
          // (never allowing a cold-start, hyphenated single-term expansion, or token-count shortcut to bypass coverage).
          strongTitleKeywordBm25 =
            tkSim.shared >= 2 &&
            matchedTkSegments >= 2 &&
            effectiveTkCoverage >= minTitleCoverage;
        } else {
          const meetsColdStartGuard =
            activeCount > 2 || matchedTkSegments >= 2 || effectiveTkCoverage === 1;
          strongTitleKeywordBm25 =
            hasEnoughSegments &&
            meetsColdStartGuard &&
            ((tkSim.shared >= 1 && effectiveTkCoverage >= minTitleCoverage) ||
              (matchedTkSegments >= 4 && tkSegmentCoverage >= 0.4) ||
              (tkSim.shared >= 2 &&
                matchedTkSegments >= 2 &&
                bm25Score >= this.config.recall.strongBm25Threshold * 1.5));
        }
      }

      if (dualConsensus || strongVector || strongTitleKeywordBm25) {
        passed.push(item);
        if (passed.length >= limit) break;
      }
    }

    const hitTimestamp = Date.now();
    if (passed.length > 0) {
      this.recordUsageHits(
        passed.map((item) => item.memory.id),
        hitTimestamp,
      );
    }

    const projectedResults = passed.map((item) =>
      projectSearchResultItem({
        ...item,
        memory: {
          ...item.memory,
          recall_count: item.memory.recall_count + 1,
          last_recalled_at: Math.max(item.memory.last_recalled_at, hitTimestamp),
        },
      }),
    );

    return {
      mode: searchRes.mode,
      results: projectedResults,
      filtered: passed.length === 0,
      latency_ms: Number((performance.now() - started).toFixed(2)),
    };
  }

  /**
   * Rebuild FTS5 index and (unless fts_only=true) vector embeddings for all active memories.
   */
  async reindex(params: ReindexParams = {}): Promise<ReindexResponse> {
    const force = Boolean(params.force);
    const ftsOnly = Boolean(params.fts_only);

    return this.writeQueue.enqueue(async () => {
      let ftsIndexed = 0;
      let toEmbed: MemoryRecord[] = [];
      let embeddingsSkipped = 0;

      // Step 1: Rebuild FTS5 strictly from LIVE active rows read inside BEGIN IMMEDIATE,
      // purge orphaned embeddings, and snapshot the initial embedding worklist atomically.
      withTransaction(this.db, () => {
        const liveRows = this.db
          .prepare("SELECT * FROM memories WHERE status = 'active' ORDER BY created_at ASC")
          .all() as unknown as RawMemoryRow[];
        const activeMemories = liveRows.map(rowToMemory);
        ftsIndexed = activeMemories.length;

        this.db.exec("DELETE FROM memories_fts;");
        for (const mem of activeMemories) {
          this.insertFtsRow(mem);
        }
        this.db.exec(
          "DELETE FROM memory_embeddings WHERE memory_id NOT IN (SELECT id FROM memories WHERE status = 'active');",
        );

        if (!ftsOnly && this.embeddingProvider.enabled && activeMemories.length > 0) {
          const existingEmbRows = this.db
            .prepare("SELECT memory_id, model, content_hash FROM memory_embeddings")
            .all() as unknown as Array<{ memory_id: string; model: string; content_hash: string }>;
          const existingMap = new Map(existingEmbRows.map((r) => [r.memory_id, r]));

          for (const mem of activeMemories) {
            const existing = existingMap.get(mem.id);
            if (
              !force &&
              existing &&
              existing.model === this.embeddingProvider.model &&
              existing.content_hash === mem.content_hash
            ) {
              embeddingsSkipped++;
            } else {
              toEmbed.push(mem);
            }
          }
        }
      });

      let embeddingsUpdated = 0;
      let embeddingsFailed = 0;
      let mode: RetrievalMode = "bm25_only";

      // Step 2: Embed batches outside DB lock, then verify each row is STILL unchanged inside
      // BEGIN IMMEDIATE before upserting so concurrent updates can never be clobbered by stale vectors.
      if (!ftsOnly && this.embeddingProvider.enabled) {
        const batchSize = Math.max(1, this.config.embedding.batchSize);
        let anySuccess = embeddingsSkipped > 0;
        const maxPasses = 3; // initial pass + up to 2 bounded follow-up passes for rows mutated mid-embed
        let passQueue = toEmbed;

        for (let pass = 0; pass < maxPasses && passQueue.length > 0; pass++) {
          const nextPassMap = new Map<string, MemoryRecord>();

          for (let i = 0; i < passQueue.length; i += batchSize) {
            const batch = passQueue.slice(i, i + batchSize);
            const inputs = batch.map((m) => formatEmbeddingInput(m));
            const vectors = await this.embedSafe(inputs);
            if (!vectors || vectors.length !== batch.length) {
              embeddingsFailed += batch.length;
              continue;
            }
            const now = Date.now();
            withTransaction(this.db, () => {
              for (let j = 0; j < batch.length; j++) {
                const snap = batch[j]!;
                const vec = vectors[j]!;
                const liveRow = this.db
                  .prepare("SELECT * FROM memories WHERE id = ?")
                  .get(snap.id) as RawMemoryRow | undefined;

                if (!liveRow || liveRow.status !== "active") {
                  // Row was concurrently deleted/superseded -> never write a stale embedding
                  this.deleteEmbeddingRow(snap.id);
                  continue;
                }

                const unchanged =
                  liveRow.content_hash === snap.content_hash &&
                  Number(liveRow.updated_at) === snap.updated_at &&
                  liveRow.kind === snap.kind &&
                  liveRow.scope === snap.scope;

                if (unchanged) {
                  this.upsertEmbeddingRow(snap.id, vec, snap.content_hash, now);
                  embeddingsUpdated++;
                  anySuccess = true;
                  continue;
                }

                // Row changed concurrently during embedSafe()! Never overwrite with stale vector.
                // Check whether the concurrent writer already committed a fresh embedding for the new content.
                const curEmb = this.db
                  .prepare("SELECT model, content_hash FROM memory_embeddings WHERE memory_id = ?")
                  .get(snap.id) as { model: string; content_hash: string } | undefined;
                if (
                  curEmb &&
                  curEmb.model === this.embeddingProvider.model &&
                  curEmb.content_hash === liveRow.content_hash
                ) {
                  embeddingsSkipped++;
                  anySuccess = true;
                } else {
                  if (curEmb && curEmb.content_hash !== liveRow.content_hash) {
                    this.deleteEmbeddingRow(snap.id);
                  }
                  nextPassMap.set(snap.id, rowToMemory(liveRow));
                }
              }
            });
          }

          passQueue = Array.from(nextPassMap.values());
        }

        if (anySuccess) {
          mode = "hybrid";
        }
      }

      // Record data_version BEFORE reloading VectorCache so any external commit during load is detected next time
      this.lastDataVersion = this.readDataVersion();
      this.loadVectorCacheFromDb();

      if (!ftsOnly && this.embeddingProvider.enabled && this.vectorCache.size > 0) {
        mode = "hybrid";
      }

      return {
        fts_indexed: ftsIndexed,
        embeddings_updated: embeddingsUpdated,
        embeddings_skipped: embeddingsSkipped,
        embeddings_failed: embeddingsFailed,
        vector_cache_size: this.vectorCache.size,
        mode,
      };
    });
  }

  /**
   * Transactionally upsert 1..50 review cooldowns into `doctor_cooldowns` and prune expired rows.
   */
  recordDoctorCooldowns(
    items: readonly RecordDoctorCooldownInput[],
    now?: number,
  ): RecordDoctorCooldownsResponse {
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_DOCTOR_COOLDOWN_BATCH) {
      throw new LiteMemError(
        "VALIDATION_ERROR",
        `items must be an array of 1 to ${MAX_DOCTOR_COOLDOWN_BATCH} cooldown entries`,
        400,
      );
    }

    const effectiveNow =
      typeof now === "number" && Number.isFinite(now) && now > 0 ? Math.floor(now) : Date.now();

    const validatedMap = new Map<string, DoctorCooldownRecord>();
    for (let i = 0; i < items.length; i++) {
      const raw = items[i];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new LiteMemError(
          "VALIDATION_ERROR",
          `items[${i}] must be a JSON object`,
          400,
        );
      }
      const fingerprint = assertDoctorCooldownFingerprint(raw.fingerprint);
      const category = assertDoctorCooldownCategory(raw.category);
      const source = assertDoctorCooldownSource(raw.source);

      let reason: string | null = null;
      if (raw.reason !== undefined && raw.reason !== null) {
        if (typeof raw.reason !== "string") {
          throw new LiteMemError("VALIDATION_ERROR", `items[${i}].reason must be a string or null`, 400);
        }
        const trimmedReason = raw.reason.trim();
        if (trimmedReason.length > MAX_DOCTOR_COOLDOWN_REASON_CHARS) {
          throw new LiteMemError(
            "VALIDATION_ERROR",
            `items[${i}].reason must be at most ${MAX_DOCTOR_COOLDOWN_REASON_CHARS} characters`,
            400,
          );
        }
        reason = trimmedReason.length > 0 ? trimmedReason : null;
      }

      let ttlMs = DEFAULT_DOCTOR_COOLDOWN_TTL_MS;
      if (raw.ttl_ms !== undefined) {
        if (typeof raw.ttl_ms !== "number" || !Number.isFinite(raw.ttl_ms) || raw.ttl_ms <= 0) {
          throw new LiteMemError(
            "VALIDATION_ERROR",
            `items[${i}].ttl_ms must be a positive finite number`,
            400,
          );
        }
        ttlMs = Math.max(1, Math.min(MAX_DOCTOR_COOLDOWN_TTL_MS, Math.floor(raw.ttl_ms)));
      }

      validatedMap.set(fingerprint, {
        fingerprint,
        category,
        source,
        reason,
        reviewed_at: effectiveNow,
        expires_at: effectiveNow + ttlMs,
      });
    }

    const records = Array.from(validatedMap.values());

    return withTransaction(this.db, () => {
      this.db.prepare("DELETE FROM doctor_cooldowns WHERE expires_at <= ?").run(effectiveNow);
      const upsertStmt = this.db.prepare(
        `INSERT INTO doctor_cooldowns (fingerprint, category, source, reason, reviewed_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(fingerprint) DO UPDATE SET
           category = excluded.category,
           source = excluded.source,
           reason = excluded.reason,
           reviewed_at = excluded.reviewed_at,
           expires_at = excluded.expires_at`,
      );
      for (const rec of records) {
        upsertStmt.run(
          rec.fingerprint,
          rec.category,
          rec.source,
          rec.reason,
          rec.reviewed_at,
          rec.expires_at,
        );
      }
      return {
        recorded: records.length,
        items: records,
      };
    });
  }

  /**
   * Transactionally delete 1..50 review cooldowns by exact fingerprint.
   */
  deleteDoctorCooldowns(fingerprints: readonly string[]): DeleteDoctorCooldownsResponse {
    if (
      !Array.isArray(fingerprints) ||
      fingerprints.length === 0 ||
      fingerprints.length > MAX_DOCTOR_COOLDOWN_BATCH
    ) {
      throw new LiteMemError(
        "VALIDATION_ERROR",
        `fingerprints must be an array of 1 to ${MAX_DOCTOR_COOLDOWN_BATCH} strings`,
        400,
      );
    }

    const unique = Array.from(new Set(fingerprints.map((fp) => assertDoctorCooldownFingerprint(fp))));

    return withTransaction(this.db, () => {
      const delStmt = this.db.prepare("DELETE FROM doctor_cooldowns WHERE fingerprint = ?");
      let deleted = 0;
      for (const fp of unique) {
        const res = delStmt.run(fp);
        deleted += Number(res.changes ?? 0);
      }
      return { deleted };
    });
  }

  /**
   * Zero-LLM deterministic memory health & consolidation report (<20ms on local SQLite + VectorCache).
   * Flushes pending usage hits and syncs VectorCache before scanning active memories.
   */
  async doctor(params: DoctorParams = {}): Promise<DoctorReport> {
    await this.flushUsageHits();
    this.syncVectorCacheIfExternallyModified();

    const now =
      typeof params.now === "number" && Number.isFinite(params.now) && params.now > 0
        ? Math.floor(params.now)
        : Date.now();
    const staleFactDays =
      typeof params.stale_fact_days === "number" &&
      Number.isFinite(params.stale_fact_days) &&
      params.stale_fact_days > 0
        ? params.stale_fact_days
        : this.config.consolidation.staleFactDays;
    const staleWindowMs = staleFactDays * MS_PER_DAY;
    let d2dCalibration = this.getD2dCalibrationState({ now });

    // Persist freshly computed unsupervised corpus warm baseline if not yet stored in SQLite.
    // Always re-check persisted state and corpus baseline INSIDE WriteQueue + BEGIN IMMEDIATE
    // so concurrent feedback refits (in-process or from another connection) can never be clobbered.
    if (
      this.config.d2dCalibration.mode !== "off" &&
      d2dCalibration.dim > 0 &&
      d2dCalibration.corpus_baseline !== null
    ) {
      const targetModel = d2dCalibration.model;
      const targetDim = d2dCalibration.dim;
      const prePersisted = loadPersistedD2dState(this.db, targetModel, targetDim);
      const preNeedsPersist =
        !prePersisted ||
        !prePersisted.corpus_baseline ||
        prePersisted.corpus_baseline.vector_count !== d2dCalibration.corpus_baseline.vector_count ||
        prePersisted.corpus_baseline.p95 !== d2dCalibration.corpus_baseline.p95 ||
        prePersisted.corpus_baseline.p98 !== d2dCalibration.corpus_baseline.p98;
      if (preNeedsPersist) {
        d2dCalibration = await this.writeQueue.enqueue(() => {
          return withTransaction(this.db, () => {
            this.syncVectorCacheIfExternallyModified();
            const configured = extractConfiguredD2dThresholds(this.config);
            const freshPersisted = loadPersistedD2dState(this.db, targetModel, targetDim);
            const activeVecs = this.getActiveVectorsForModelDim(targetModel, targetDim);
            const cacheKey = this.d2dCacheKey(targetModel, targetDim);

            if (!shouldRecomputeCorpusBaseline(freshPersisted?.corpus_baseline ?? null, activeVecs.length)) {
              const latest = freshPersisted
                ? hydratePersistedD2dState(
                    freshPersisted,
                    this.config.d2dCalibration.mode,
                    configured,
                    this.config.explicitOverrides,
                  )
                : buildDefaultD2dState({
                    model: targetModel,
                    dim: targetDim,
                    mode: this.config.d2dCalibration.mode,
                    configured,
                    explicitOverrides: this.config.explicitOverrides,
                    corpusBaseline: null,
                    now,
                  });
              this.d2dStateCache.set(cacheKey, latest);
              return latest;
            }

            const freshBaseline = computeCorpusD2dBaseline(activeVecs, now);
            const freshEvents = loadD2dEvents(this.db, targetModel, targetDim);
            const fitNow = Math.max(now, (freshPersisted?.updated_at ?? 0) + 1);
            const fitRes = fitD2dCalibration({
              model: targetModel,
              dim: targetDim,
              events: freshEvents,
              corpusBaseline: freshBaseline,
              previousState: freshPersisted,
              configured,
              explicitOverrides: this.config.explicitOverrides,
              mode: this.config.d2dCalibration.mode,
              now: fitNow,
            });
            savePersistedD2dState(this.db, fitRes.state);
            this.d2dStateCache.set(cacheKey, fitRes.state);
            return fitRes.state;
          });
        });
      }
    }

    const thresholdsByModelDim = new Map<string, D2dThresholds>();
    thresholdsByModelDim.set(
      this.d2dCacheKey(d2dCalibration.model, d2dCalibration.dim),
      d2dCalibration.effective_thresholds,
    );
    const getThresholdsFor = (model: string, dim: number): D2dThresholds => {
      const key = this.d2dCacheKey(model, dim);
      const existing = thresholdsByModelDim.get(key);
      if (existing) return existing;
      const resolved = this.getD2dCalibrationState({ model, dim, now }).effective_thresholds;
      thresholdsByModelDim.set(key, resolved);
      return resolved;
    };

    // Prune expired cooldown rows and load active cooldowns into a lookup Map.
    this.db.prepare("DELETE FROM doctor_cooldowns WHERE expires_at <= ?").run(now);
    const activeCooldownRows = this.db
      .prepare(
        "SELECT fingerprint, category, source, reason, reviewed_at, expires_at FROM doctor_cooldowns WHERE expires_at > ?",
      )
      .all(now) as unknown as RawDoctorCooldownRow[];
    const activeCooldowns = new Map<string, DoctorCooldownRecord>();
    for (const row of activeCooldownRows) {
      activeCooldowns.set(row.fingerprint, {
        fingerprint: row.fingerprint,
        category: row.category as DoctorCooldownCategory,
        source: row.source as DoctorCooldownSource,
        reason: row.reason ?? null,
        reviewed_at: Number(row.reviewed_at),
        expires_at: Number(row.expires_at),
      });
    }

    const activeRows = this.db
      .prepare("SELECT * FROM memories WHERE status = 'active' ORDER BY created_at ASC")
      .all() as unknown as RawMemoryRow[];
    const activeMemories = activeRows.map((row) => this.applyPendingUsageHit(rowToMemory(row)));

    const byKind: Record<MemoryKind, number> = {
      preference: 0,
      experience: 0,
      fact: 0,
      skill: 0,
    };
    let pinnedCount = 0;
    let pinnedPreferenceTokens = 0;
    let totalRecallHits = 0;
    let neverRecalledCount = 0;

    const byKindList: Record<MemoryKind, MemoryRecord[]> = {
      preference: [],
      experience: [],
      fact: [],
      skill: [],
    };

    const deadPathCandidates: DoctorDeadPathCandidate[] = [];
    const coldStaleFacts: DoctorColdStaleFact[] = [];

    for (const mem of activeMemories) {
      byKind[mem.kind]++;
      byKindList[mem.kind].push(mem);
      if (mem.pinned) {
        pinnedCount++;
        if (mem.kind === "preference") {
          pinnedPreferenceTokens += estimatePreferenceTokens(mem);
        }
      }
      totalRecallHits += mem.recall_count;
      if (mem.recall_count === 0) {
        neverRecalledCount++;
      }

      // Dead-path detection for fact / experience / skill ONLY
      if (mem.kind === "fact" || mem.kind === "experience" || mem.kind === "skill") {
        const textToScan = mem.applies_when ? `${mem.applies_when}\n${mem.content}` : mem.content;
        const missingPaths = extractLocalDeadPaths(textToScan, this.config.skillAssetsDir);
        if (missingPaths.length > 0) {
          deadPathCandidates.push({
            fingerprint: computeDeadPathFingerprint(mem, missingPaths),
            memory: toDoctorBrief(mem),
            missing_paths: missingPaths,
          });
        }
      }

      // Cold stale facts: STRICTLY kind === "fact" && pinned === false
      if (mem.kind === "fact" && !mem.pinned) {
        const lastActivityAt = Math.max(mem.last_confirmed_at, mem.last_recalled_at);
        const meetsActivityAge = now - lastActivityAt >= staleWindowMs;
        const meetsRecallAge =
          mem.recall_count === 0 || now - mem.last_recalled_at >= staleWindowMs;
        if (meetsActivityAge && meetsRecallAge) {
          coldStaleFacts.push({
            fingerprint: computeColdStaleFactFingerprint(mem),
            memory: toDoctorBrief(mem),
            age_days: Math.floor((now - lastActivityAt) / MS_PER_DAY),
            last_activity_at: lastActivityAt,
          });
        }
      }
    }

    // 1. Near-duplicate clusters: Union-Find over same-kind active memories in compatible scopes
    const nearDuplicateClusters: DoctorNearDuplicateCluster[] = [];
    const MAX_NEAR_DUP_MEMBERS = 6;

    for (const kind of MEMORY_KINDS) {
      const candidates = byKindList[kind]
        .map((mem) => ({ mem, vec: this.vectorCache.get(mem.id) }))
        .filter((item): item is { mem: MemoryRecord; vec: NonNullable<ReturnType<VectorCache["get"]>> } =>
          item.vec !== undefined && item.vec.dim > 0,
        );

      const n = candidates.length;
      if (n < 2) continue;

      const uf = new UnionFind(n);
      const maxEdgeSim = new Float64Array(n);
      const pairSims = new Map<string, number>();

      for (let i = 0; i < n; i++) {
        const a = candidates[i]!;
        for (let j = i + 1; j < n; j++) {
          const b = candidates[j]!;
          if (a.vec.model !== b.vec.model || a.vec.dim !== b.vec.dim) continue;
          if (!areScopesCompatible(a.mem.scope, b.mem.scope)) continue;
          const nearDupThreshold = getThresholdsFor(a.vec.model, a.vec.dim).near_duplicate;
          const sim = dotProduct(a.vec.vector, b.vec.vector, a.vec.dim);
          if (sim >= nearDupThreshold) {
            uf.union(i, j);
            pairSims.set(`${i}:${j}`, sim);
            if (sim > maxEdgeSim[i]!) maxEdgeSim[i] = sim;
            if (sim > maxEdgeSim[j]!) maxEdgeSim[j] = sim;
          }
        }
      }

      const groups = new Map<number, number[]>();
      for (let i = 0; i < n; i++) {
        const root = uf.find(i);
        const list = groups.get(root);
        if (list) list.push(i);
        else groups.set(root, [i]);
      }

      for (const indices of groups.values()) {
        if (indices.length < 2) continue;
        // Compute canonical fingerprint & full ID list over FULL untruncated cluster membership BEFORE display capping
        // so adding, deleting, or editing any omitted 7th+ member immediately invalidates cooldown and excludes auto-cooling.
        const fullMembers = indices.map((idx) => candidates[idx]!.mem);
        const fingerprint = computeNearDuplicateFingerprint(fullMembers);
        const allMemberIds = fullMembers.map((m) => m.id).sort();

        let selected = indices;
        if (selected.length > MAX_NEAR_DUP_MEMBERS) {
          selected = [...indices]
            .sort((ia, ib) => {
              const simDiff = maxEdgeSim[ib]! - maxEdgeSim[ia]!;
              if (Math.abs(simDiff) > 1e-9) return simDiff;
              const ma = candidates[ia]!.mem;
              const mb = candidates[ib]!.mem;
              if (mb.updated_at !== ma.updated_at) return mb.updated_at - ma.updated_at;
              return ma.id.localeCompare(mb.id);
            })
            .slice(0, MAX_NEAR_DUP_MEMBERS);
        }

        let clusterMaxSim = 0;
        let clusterMinSim = Infinity;
        let clusterSimSum = 0;
        let clusterEdgeCount = 0;
        for (let p = 0; p < selected.length; p++) {
          for (let q = p + 1; q < selected.length; q++) {
            const lo = Math.min(selected[p]!, selected[q]!);
            const hi = Math.max(selected[p]!, selected[q]!);
            const s = pairSims.get(`${lo}:${hi}`);
            if (s !== undefined) {
              if (s > clusterMaxSim) clusterMaxSim = s;
              if (s < clusterMinSim) clusterMinSim = s;
              clusterSimSum += s;
              clusterEdgeCount++;
            }
          }
        }
        const clusterAvgSim = clusterEdgeCount > 0 ? clusterSimSum / clusterEdgeCount : clusterMaxSim;
        if (!Number.isFinite(clusterMinSim)) clusterMinSim = clusterMaxSim;

        const members = selected
          .map((idx) => candidates[idx]!.mem)
          .sort((a, b) => {
            if (b.recall_count !== a.recall_count) return b.recall_count - a.recall_count;
            if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
            return a.id.localeCompare(b.id);
          });
        const scopes = Array.from(new Set(members.map((m) => m.scope))).sort();

        nearDuplicateClusters.push({
          fingerprint,
          kind,
          scopes,
          max_similarity: Number(clusterMaxSim.toFixed(4)),
          min_cosine: Number(clusterMinSim.toFixed(4)),
          avg_cosine: Number(clusterAvgSim.toFixed(4)),
          members: members.map(toDoctorBrief),
          all_member_ids: allMemberIds,
        });
      }
    }

    nearDuplicateClusters.sort((a, b) => {
      if (b.max_similarity !== a.max_similarity) return b.max_similarity - a.max_similarity;
      if (b.members.length !== a.members.length) return b.members.length - a.members.length;
      return (a.members[0]?.id ?? "").localeCompare(b.members[0]?.id ?? "");
    });

    // 2. Skill promotion clusters: (a) promote_new + (b) absorb_into_skill
    const skillPromotionClusters: DoctorSkillPromotionCluster[] = [];

    // 2a. promote_new: same scope, >= 3 active experience memories connected at cosine >= 0.68
    //     with combined content >= 600 chars OR combined recall_count >= 3
    const experiencesByScope = new Map<string, MemoryRecord[]>();
    for (const exp of byKindList.experience) {
      const list = experiencesByScope.get(exp.scope);
      if (list) list.push(exp);
      else experiencesByScope.set(exp.scope, [exp]);
    }

    for (const [scope, exps] of experiencesByScope.entries()) {
      const withVec = exps
        .map((mem) => ({ mem, vec: this.vectorCache.get(mem.id) }))
        .filter((item): item is { mem: MemoryRecord; vec: NonNullable<ReturnType<VectorCache["get"]>> } =>
          item.vec !== undefined && item.vec.dim > 0,
        );
      const n = withVec.length;
      if (n < 3) continue;

      const uf = new UnionFind(n);
      const pairSims = new Map<string, number>();

      for (let i = 0; i < n; i++) {
        const a = withVec[i]!;
        for (let j = i + 1; j < n; j++) {
          const b = withVec[j]!;
          if (a.vec.model !== b.vec.model || a.vec.dim !== b.vec.dim) continue;
          const skillPromoteThreshold = getThresholdsFor(a.vec.model, a.vec.dim).skill_promote;
          const sim = dotProduct(a.vec.vector, b.vec.vector, a.vec.dim);
          if (sim >= skillPromoteThreshold) {
            uf.union(i, j);
            pairSims.set(`${i}:${j}`, sim);
          }
        }
      }

      const groups = new Map<number, number[]>();
      for (let i = 0; i < n; i++) {
        const root = uf.find(i);
        const list = groups.get(root);
        if (list) list.push(i);
        else groups.set(root, [i]);
      }

      for (const indices of groups.values()) {
        if (indices.length < 3) continue;
        const members = indices.map((idx) => withVec[idx]!.mem);
        let totalContentChars = 0;
        let totalRecallCount = 0;
        for (const m of members) {
          totalContentChars += m.content.length;
          totalRecallCount += m.recall_count;
        }
        if (totalContentChars < 600 && totalRecallCount < 3) continue;

        let maxSim = 0;
        let minSim = Infinity;
        let simSum = 0;
        let edgeCount = 0;
        for (let p = 0; p < indices.length; p++) {
          for (let q = p + 1; q < indices.length; q++) {
            const lo = Math.min(indices[p]!, indices[q]!);
            const hi = Math.max(indices[p]!, indices[q]!);
            const s = pairSims.get(`${lo}:${hi}`);
            if (s !== undefined) {
              if (s > maxSim) maxSim = s;
              if (s < minSim) minSim = s;
              simSum += s;
              edgeCount++;
            }
          }
        }
        const avgSim = edgeCount > 0 ? simSum / edgeCount : maxSim;
        if (!Number.isFinite(minSim)) minSim = maxSim;

        members.sort((a, b) => {
          if (b.recall_count !== a.recall_count) return b.recall_count - a.recall_count;
          if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
          return a.id.localeCompare(b.id);
        });

        skillPromotionClusters.push({
          fingerprint: computeSkillPromotionFingerprint("promote_new", members),
          type: "promote_new",
          scope,
          max_similarity: Number(maxSim.toFixed(4)),
          min_cosine: Number(minSim.toFixed(4)),
          avg_cosine: Number(avgSim.toFixed(4)),
          total_content_chars: totalContentChars,
          total_recall_count: totalRecallCount,
          members: members.map(toDoctorBrief),
        });
      }
    }

    // 2b. absorb_into_skill: active skill with >= 2 active experiences in compatible scope at cosine >= 0.70
    const activeExpWithVec = byKindList.experience
      .map((mem) => ({ mem, vec: this.vectorCache.get(mem.id) }))
      .filter((item): item is { mem: MemoryRecord; vec: NonNullable<ReturnType<VectorCache["get"]>> } =>
        item.vec !== undefined && item.vec.dim > 0,
      );

    for (const skill of byKindList.skill) {
      const skillVec = this.vectorCache.get(skill.id);
      if (!skillVec || skillVec.dim === 0) continue;

      const skillAbsorbThreshold = getThresholdsFor(skillVec.model, skillVec.dim).skill_absorb;
      const matched: Array<{ mem: MemoryRecord; sim: number }> = [];
      for (const exp of activeExpWithVec) {
        if (exp.vec.model !== skillVec.model || exp.vec.dim !== skillVec.dim) continue;
        if (!areScopesCompatible(skill.scope, exp.mem.scope)) continue;
        const sim = dotProduct(skillVec.vector, exp.vec.vector, skillVec.dim);
        if (sim >= skillAbsorbThreshold) {
          matched.push({ mem: exp.mem, sim });
        }
      }

      if (matched.length >= 2) {
        matched.sort((a, b) => {
          if (b.sim !== a.sim) return b.sim - a.sim;
          if (b.mem.updated_at !== a.mem.updated_at) return b.mem.updated_at - a.mem.updated_at;
          return a.mem.id.localeCompare(b.mem.id);
        });
        let totalContentChars = 0;
        let totalRecallCount = 0;
        let simSum = 0;
        for (const item of matched) {
          totalContentChars += item.mem.content.length;
          totalRecallCount += item.mem.recall_count;
          simSum += item.sim;
        }
        const matchedMems = matched.map((item) => item.mem);
        const maxSim = matched[0]!.sim;
        const minSim = matched[matched.length - 1]!.sim;
        const avgSim = simSum / matched.length;
        skillPromotionClusters.push({
          fingerprint: computeSkillPromotionFingerprint("absorb_into_skill", matchedMems, skill),
          type: "absorb_into_skill",
          scope: skill.scope,
          target_skill: toDoctorBrief(skill),
          max_similarity: Number(maxSim.toFixed(4)),
          min_cosine: Number(minSim.toFixed(4)),
          avg_cosine: Number(avgSim.toFixed(4)),
          total_content_chars: totalContentChars,
          total_recall_count: totalRecallCount,
          members: matchedMems.map(toDoctorBrief),
        });
      }
    }

    skillPromotionClusters.sort((a, b) => {
      if (b.max_similarity !== a.max_similarity) return b.max_similarity - a.max_similarity;
      return b.members.length - a.members.length;
    });

    coldStaleFacts.sort((a, b) => {
      if (a.last_activity_at !== b.last_activity_at) return a.last_activity_at - b.last_activity_at;
      return a.memory.id.localeCompare(b.memory.id);
    });

    // Filter out actively cooled candidates into suppressed_candidates (preserving member_ids & titles for UI).
    const suppressedCandidates: DoctorSuppressedCandidate[] = [];

    const activeNearDuplicates: DoctorNearDuplicateCluster[] = [];
    for (const cluster of nearDuplicateClusters) {
      const cd = activeCooldowns.get(cluster.fingerprint);
      if (cd) {
        suppressedCandidates.push({
          ...cd,
          member_ids: cluster.members.map((m) => m.id),
          titles: cluster.members.map((m) => m.title),
        });
      } else {
        activeNearDuplicates.push(cluster);
      }
    }

    const activeSkillPromotions: DoctorSkillPromotionCluster[] = [];
    for (const cluster of skillPromotionClusters) {
      const cd = activeCooldowns.get(cluster.fingerprint);
      if (cd) {
        suppressedCandidates.push({
          ...cd,
          member_ids: [
            ...(cluster.target_skill ? [cluster.target_skill.id] : []),
            ...cluster.members.map((m) => m.id),
          ],
          titles: [
            ...(cluster.target_skill ? [cluster.target_skill.title] : []),
            ...cluster.members.map((m) => m.title),
          ],
        });
      } else {
        activeSkillPromotions.push(cluster);
      }
    }

    const activeDeadPaths: DoctorDeadPathCandidate[] = [];
    for (const candidate of deadPathCandidates) {
      const cd = activeCooldowns.get(candidate.fingerprint);
      if (cd) {
        suppressedCandidates.push({
          ...cd,
          member_ids: [candidate.memory.id],
          titles: [candidate.memory.title],
        });
      } else {
        activeDeadPaths.push(candidate);
      }
    }

    const activeColdStaleFacts: DoctorColdStaleFact[] = [];
    for (const fact of coldStaleFacts) {
      const cd = activeCooldowns.get(fact.fingerprint);
      if (cd) {
        suppressedCandidates.push({
          ...cd,
          member_ids: [fact.memory.id],
          titles: [fact.memory.title],
        });
      } else {
        activeColdStaleFacts.push(fact);
      }
    }

    const hotMemories = activeMemories
      .filter((m) => m.recall_count > 0)
      .sort((a, b) => {
        if (b.recall_count !== a.recall_count) return b.recall_count - a.recall_count;
        if (b.last_recalled_at !== a.last_recalled_at) return b.last_recalled_at - a.last_recalled_at;
        if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
        return a.id.localeCompare(b.id);
      })
      .slice(0, 10)
      .map(toDoctorBrief);

    const coldMemories = activeMemories
      .filter((m) => m.recall_count === 0)
      .sort((a, b) => {
        if (a.created_at !== b.created_at) return a.created_at - b.created_at;
        if (a.last_confirmed_at !== b.last_confirmed_at) return a.last_confirmed_at - b.last_confirmed_at;
        return a.id.localeCompare(b.id);
      })
      .slice(0, 10)
      .map(toDoctorBrief);

    const needsConsolidation =
      activeNearDuplicates.length > 0 ||
      activeSkillPromotions.length > 0 ||
      activeDeadPaths.length > 0 ||
      activeColdStaleFacts.length > 0 ||
      pinnedPreferenceTokens > this.config.bootstrap.defaultMaxTokens;

    return {
      generated_at: now,
      stale_fact_days: staleFactDays,
      summary: {
        total_active: activeMemories.length,
        by_kind: byKind,
        pinned_count: pinnedCount,
        pinned_preference_tokens: pinnedPreferenceTokens,
        bootstrap_max_tokens: this.config.bootstrap.defaultMaxTokens,
        total_recall_hits: totalRecallHits,
        never_recalled_count: neverRecalledCount,
      },
      near_duplicate_clusters: activeNearDuplicates,
      skill_promotion_clusters: activeSkillPromotions,
      dead_path_candidates: activeDeadPaths,
      cold_stale_facts: activeColdStaleFacts,
      hot_memories: hotMemories,
      cold_memories: coldMemories,
      suppressed_count: suppressedCandidates.length,
      suppressed_candidates: suppressedCandidates,
      needs_consolidation: needsConsolidation,
      d2d_calibration: d2dCalibration,
    };
  }

  health(): HealthResponse {
    this.syncVectorCacheIfExternallyModified();
    const totalRow = this.db.prepare("SELECT COUNT(*) AS c FROM memories").get() as { c: number };
    const activeRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM memories WHERE status = 'active'")
      .get() as { c: number };
    const embRow = this.db.prepare("SELECT COUNT(*) AS c FROM memory_embeddings").get() as {
      c: number;
    };

    return {
      status: "ok",
      total_memories: Number(totalRow.c),
      active_memories: Number(activeRow.c),
      active_embeddings: Number(embRow.c),
      vector_cache_size: this.vectorCache.size,
      embedding_model: this.embeddingProvider.model,
      embedding_enabled: this.embeddingProvider.enabled,
      db_path: this.config.dbPath,
      uptime_ms: Date.now() - this.startedAt,
    };
  }

  stats(): StatsResponse {
    this.syncVectorCacheIfExternallyModified();
    const byStatus: Record<string, number> = {};
    for (const row of this.db
      .prepare("SELECT status, COUNT(*) AS c FROM memories GROUP BY status")
      .all() as unknown as Array<{ status: string; c: number }>) {
      byStatus[row.status] = Number(row.c);
    }

    const byKind: Record<string, number> = {};
    for (const row of this.db
      .prepare("SELECT kind, COUNT(*) AS c FROM memories WHERE status = 'active' GROUP BY kind")
      .all() as unknown as Array<{ kind: string; c: number }>) {
      byKind[row.kind] = Number(row.c);
    }

    const byScope: Record<string, number> = {};
    for (const row of this.db
      .prepare("SELECT scope, COUNT(*) AS c FROM memories WHERE status = 'active' GROUP BY scope")
      .all() as unknown as Array<{ scope: string; c: number }>) {
      byScope[row.scope] = Number(row.c);
    }

    const embeddingModels: Record<string, number> = {};
    for (const row of this.db
      .prepare("SELECT model, COUNT(*) AS c FROM memory_embeddings GROUP BY model")
      .all() as unknown as Array<{ model: string; c: number }>) {
      embeddingModels[row.model] = Number(row.c);
    }

    const totalRow = this.db.prepare("SELECT COUNT(*) AS c FROM memories").get() as { c: number };
    const embRow = this.db.prepare("SELECT COUNT(*) AS c FROM memory_embeddings").get() as {
      c: number;
    };
    const revRow = this.db.prepare("SELECT COUNT(*) AS c FROM memory_revisions").get() as {
      c: number;
    };

    let dbSizeBytes = 0;
    if (this.config.dbPath !== ":memory:" && !this.config.dbPath.startsWith("file:")) {
      try {
        dbSizeBytes = fs.statSync(this.config.dbPath).size;
      } catch {
        dbSizeBytes = 0;
      }
    }

    return {
      db_path: this.config.dbPath,
      db_size_bytes: dbSizeBytes,
      total_memories: Number(totalRow.c),
      by_status: byStatus,
      by_kind: byKind,
      by_scope: byScope,
      active_embeddings: Number(embRow.c),
      embedding_models: embeddingModels,
      revisions_count: Number(revRow.c),
      d2d_calibration: this.getD2dCalibrationState(),
    };
  }

  async list(params: ListParams = {}): Promise<ListResponse> {
    const limit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 20)));
    const offset = Math.max(0, Math.floor(params.offset ?? 0));

    if (params.query && params.query.trim().length > 0) {
      const searchRes = await this.searchInternal({
        query: params.query.trim(),
        scope: params.scope,
        kinds: params.kind ? [assertKind(params.kind)] : undefined,
        include_other_scopes: !params.scope,
        limit: limit + offset,
      });
      const sliced = searchRes.results.slice(offset, offset + limit).map((r) => r.memory);
      return {
        total: searchRes.results.length,
        limit,
        offset,
        items: sliced,
      };
    }

    const whereParts: string[] = [];
    const sqlParams: SQLInputValue[] = [];

    if (params.status) {
      whereParts.push("status = ?");
      sqlParams.push(assertStatus(params.status));
    } else {
      whereParts.push("status = 'active'");
    }

    if (params.scope) {
      whereParts.push("scope = ?");
      sqlParams.push(normalizeScope(params.scope));
    }

    if (params.kind) {
      whereParts.push("kind = ?");
      sqlParams.push(assertKind(params.kind));
    }

    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM memories ${whereClause}`)
      .get(...sqlParams) as { c: number };

    const rows = this.db
      .prepare(
        `SELECT * FROM memories ${whereClause}
         ORDER BY pinned DESC, updated_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...sqlParams, limit, offset) as unknown as RawMemoryRow[];

    return {
      total: Number(countRow.c),
      limit,
      offset,
      items: rows.map((row) => this.applyPendingUsageHit(rowToMemory(row))),
    };
  }

  /**
   * Paginated, filterable, sortable listing of memories with instant UI filter facets
   * (`scopes`, `counts_by_kind` for active memories, `counts_by_status`).
   * Flushes pending usage hits before SQL ordering when sorting by `recall_count` or
   * `last_recalled_at`, and always overlays any pending hits onto returned records.
   */
  async listMemoriesPage(params: ListMemoriesPageParams = {}): Promise<ListMemoriesPageResponse> {
    const status: MemoryListStatusFilter =
      params.status !== undefined ? assertListStatus(params.status) : "active";
    const kind: MemoryKind | undefined =
      params.kind !== undefined ? assertKind(params.kind) : undefined;
    const pinned: boolean | undefined = assertOptionalBoolean(params.pinned, "pinned");
    const sort: MemoryListSort =
      params.sort !== undefined ? assertListSort(params.sort) : "updated_at";
    const scope =
      typeof params.scope === "string" && params.scope.trim().length > 0
        ? params.scope.trim()
        : undefined;
    const q =
      typeof params.q === "string" && params.q.trim().length > 0 ? params.q.trim() : undefined;

    const MAX_SAFE_OFFSET = 2_147_483_647;
    const limit =
      typeof params.limit === "number" && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(200, Math.floor(params.limit)))
        : 50;
    const offset =
      typeof params.offset === "number" && Number.isFinite(params.offset)
        ? Math.max(0, Math.min(MAX_SAFE_OFFSET, Math.floor(params.offset)))
        : 0;

    if (sort === "recall_count" || sort === "last_recalled_at") {
      await this.flushUsageHits();
    }

    const whereParts: string[] = [];
    const sqlParams: SQLInputValue[] = [];

    if (status !== "all") {
      whereParts.push("status = ?");
      sqlParams.push(status);
    }

    if (kind !== undefined) {
      whereParts.push("kind = ?");
      sqlParams.push(kind);
    }

    if (scope !== undefined) {
      whereParts.push("scope = ?");
      sqlParams.push(scope);
    }

    if (pinned !== undefined) {
      whereParts.push("pinned = ?");
      sqlParams.push(pinned ? 1 : 0);
    }

    if (q !== undefined) {
      const pattern = `%${escapeSqlLikePattern(q.toLowerCase())}%`;
      whereParts.push(
        `(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(content) LIKE ? ESCAPE '\\' OR LOWER(keywords) LIKE ? ESCAPE '\\' OR LOWER(applies_when) LIKE ? ESCAPE '\\')`,
      );
      sqlParams.push(pattern, pattern, pattern, pattern);
    }

    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";

    let orderByClause: string;
    switch (sort) {
      case "recall_count":
        orderByClause = "ORDER BY recall_count DESC, last_recalled_at DESC, updated_at DESC, id DESC";
        break;
      case "last_recalled_at":
        orderByClause = "ORDER BY last_recalled_at DESC, recall_count DESC, updated_at DESC, id DESC";
        break;
      case "created_at":
        orderByClause = "ORDER BY created_at DESC, updated_at DESC, id DESC";
        break;
      case "updated_at":
      default:
        orderByClause = "ORDER BY updated_at DESC, created_at DESC, id DESC";
        break;
    }

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS c FROM memories ${whereClause}`)
      .get(...sqlParams) as { c: number };

    const rows = this.db
      .prepare(
        `SELECT * FROM memories ${whereClause}
         ${orderByClause}
         LIMIT ? OFFSET ?`,
      )
      .all(...sqlParams, limit, offset) as unknown as RawMemoryRow[];

    const scopeRows = this.db
      .prepare(
        `SELECT DISTINCT scope FROM memories
         ORDER BY CASE WHEN scope = 'global' THEN 0 ELSE 1 END, scope ASC`,
      )
      .all() as unknown as Array<{ scope: string }>;

    const countsByKind: Record<MemoryKind, number> = {
      preference: 0,
      experience: 0,
      fact: 0,
      skill: 0,
    };
    const kindRows = this.db
      .prepare("SELECT kind, COUNT(*) AS c FROM memories WHERE status = 'active' GROUP BY kind")
      .all() as unknown as Array<{ kind: string; c: number }>;
    for (const row of kindRows) {
      if (row.kind in countsByKind) {
        countsByKind[row.kind as MemoryKind] = Number(row.c);
      }
    }

    const countsByStatus: Record<MemoryStatus, number> = {
      active: 0,
      superseded: 0,
      deleted: 0,
    };
    const statusRows = this.db
      .prepare("SELECT status, COUNT(*) AS c FROM memories GROUP BY status")
      .all() as unknown as Array<{ status: string; c: number }>;
    for (const row of statusRows) {
      if (row.status in countsByStatus) {
        countsByStatus[row.status as MemoryStatus] = Number(row.c);
      }
    }

    return {
      memories: rows.map((row) => this.applyPendingUsageHit(rowToMemory(row))),
      total: Number(countRow.c),
      limit,
      offset,
      scopes: scopeRows.map((r) => r.scope),
      counts_by_kind: countsByKind,
      counts_by_status: countsByStatus,
    };
  }
}
