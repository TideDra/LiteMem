export type MemoryKind = "preference" | "experience" | "fact" | "skill";
export type MemoryOrigin = "user" | "agent";
export type MemoryStatus = "active" | "superseded" | "deleted";
export type RevisionAction = "create" | "update" | "supersede" | "delete";
export type RetrievalMode = "hybrid" | "bm25_only";
export type ContentMode = "full" | "summary";

export const MEMORY_KINDS: readonly MemoryKind[] = [
  "preference",
  "experience",
  "fact",
  "skill",
] as const;
export const MEMORY_ORIGINS: readonly MemoryOrigin[] = ["user", "agent"] as const;
export const MEMORY_STATUSES: readonly MemoryStatus[] = ["active", "superseded", "deleted"] as const;
export type MemoryListStatusFilter = MemoryStatus | "all";
export type MemoryListSort = "updated_at" | "recall_count" | "last_recalled_at" | "created_at";
export const MEMORY_LIST_STATUSES: readonly MemoryListStatusFilter[] = [
  "active",
  "superseded",
  "deleted",
  "all",
] as const;
export const MEMORY_LIST_SORTS: readonly MemoryListSort[] = [
  "updated_at",
  "recall_count",
  "last_recalled_at",
  "created_at",
] as const;
export const REVISION_ACTIONS: readonly RevisionAction[] = [
  "create",
  "update",
  "supersede",
  "delete",
] as const;
export type RecentRevisionSourceFilter = "all" | "consolidator" | "session" | "manager";
export const RECENT_REVISION_SOURCES: readonly RecentRevisionSourceFilter[] = [
  "all",
  "consolidator",
  "session",
  "manager",
] as const;

export const EMBED_MODES = ["document", "query"] as const;
export type EmbedMode = (typeof EMBED_MODES)[number];
export const MAX_EMBED_TEXTS_PER_REQUEST = 32;
export const MAX_EMBED_TEXT_CHARS = 8192;

export interface EmbedTextsParams {
  texts: string[];
  mode?: EmbedMode;
}

export interface EmbedTextsResult {
  model: string;
  dims: number;
  vectors: number[][];
}

export interface MemoryRecord {
  id: string;
  kind: MemoryKind;
  scope: string;
  title: string;
  applies_when: string;
  content: string;
  keywords: string;
  origin: MemoryOrigin;
  pinned: boolean;
  status: MemoryStatus;
  superseded_by: string | null;
  content_hash: string;
  source_session: string;
  created_at: number;
  updated_at: number;
  last_confirmed_at: number;
  recall_count: number;
  last_recalled_at: number;
}

export interface RevisionRecord {
  rev_id: number;
  memory_id: string;
  action: RevisionAction;
  prev_snapshot: string | null;
  reason: string | null;
  source_session: string | null;
  created_at: number;
}

export interface SessionRevisionItem {
  revision_id: number;
  memory_id: string;
  action: RevisionAction;
  reason: string | null;
  created_at: number;
  kind: MemoryKind | null;
  scope: string | null;
  title: string | null;
  content: string | null;
  status: MemoryStatus | null;
  source_session: string;
}

export interface ListSessionRevisionsResponse {
  source_session: string;
  items: SessionRevisionItem[];
}

export interface MemoryRevisionItem {
  rev_id: number;
  memory_id: string;
  action: RevisionAction;
  reason: string | null;
  source_session: string | null;
  created_at: number;
  prev_snapshot: Partial<MemoryRecord> | null;
}

export interface ListMemoryRevisionsResponse {
  memory_id: string;
  items: MemoryRevisionItem[];
}

export interface RecentRevisionItem extends MemoryRevisionItem {
  memory_title: string | null;
  memory_kind: MemoryKind | null;
  memory_scope: string | null;
  memory_status: MemoryStatus | null;
  memory_pinned: boolean | null;
}

export interface ListRecentRevisionsParams {
  action?: RevisionAction;
  source?: RecentRevisionSourceFilter;
  source_session?: string;
  limit?: number;
  offset?: number;
}

export interface ListRecentRevisionsResult {
  items: RecentRevisionItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface SearchParams {
  query?: string;
  queries?: string[];
  scope?: string;
  kinds?: MemoryKind[];
  exclude_ids?: string[];
  limit?: number;
  include_other_scopes?: boolean;
}

export interface SearchResultItem {
  memory: MemoryRecord;
  score: number;
  bm25_score: number | null;
  vector_score: number | null;
  channels: Array<"bm25" | "vector">;
  content_mode: ContentMode;
  truncated: boolean;
  total_chars?: number;
  sections?: string[];
}

export interface SearchResponse {
  mode: RetrievalMode;
  results: SearchResultItem[];
}

export interface CreateParams {
  kind: MemoryKind;
  scope?: string;
  title: string;
  applies_when?: string;
  content: string;
  keywords?: string;
  origin?: MemoryOrigin;
  pinned?: boolean;
  source_session?: string;
  reason?: string;
  force?: boolean;
}

export interface SimilarCandidate {
  memory: MemoryRecord;
  similarity: number;
  match_type: "vector" | "lexical";
}

export interface CreateResponse {
  status: "created" | "duplicate" | "similar_exists";
  memory?: MemoryRecord;
  revision_id?: number;
  similar?: SimilarCandidate[];
  guidance?: string;
}

export interface UpdateParams {
  id: string;
  kind?: MemoryKind;
  scope?: string;
  title?: string;
  applies_when?: string;
  content?: string;
  keywords?: string;
  origin?: MemoryOrigin;
  pinned?: boolean;
  source_session?: string;
  reason?: string;
  replaces?: string[];
  expected_updated_at?: number;
  preserve_pinned?: boolean;
}

export interface UpdateResponse {
  status: "updated";
  memory: MemoryRecord;
  revision_id?: number;
  superseded_ids: string[];
  superseded_revision_ids?: Record<string, number>;
}

export interface DeleteParams {
  id: string;
  reason?: string;
  source_session?: string;
  expected_updated_at?: number;
  preserve_pinned?: boolean;
}

export interface DeleteResponse {
  status: "deleted";
  id: string;
  revision_id?: number;
}

export interface RestoreParams {
  id: string;
  reason?: string;
  source_session?: string;
  expected_updated_at?: number;
}

export interface RestoreResponse {
  status: "restored";
  memory: MemoryRecord;
  revision_id: number;
}

export interface UsageHitsParams {
  ids: string[];
  timestamp?: number;
}

export interface UsageHitsResponse {
  recorded: number;
}

export interface DoctorParams {
  stale_fact_days?: number;
  now?: number;
}

export interface DoctorMemoryBrief {
  id: string;
  kind: MemoryKind;
  scope: string;
  title: string;
  pinned: boolean;
  recall_count: number;
  last_recalled_at: number;
  last_confirmed_at: number;
  updated_at: number;
  created_at: number;
}

export type DoctorCooldownCategory =
  | "near_duplicate"
  | "skill_promotion"
  | "dead_path"
  | "cold_stale_fact";
export type DoctorCooldownSource = "consolidator" | "manual";

export const DOCTOR_COOLDOWN_CATEGORIES: readonly DoctorCooldownCategory[] = [
  "near_duplicate",
  "skill_promotion",
  "dead_path",
  "cold_stale_fact",
] as const;

export const DOCTOR_COOLDOWN_SOURCES: readonly DoctorCooldownSource[] = [
  "consolidator",
  "manual",
] as const;

export const DEFAULT_DOCTOR_COOLDOWN_TTL_MS = 30 * 24 * 3_600_000;
export const MAX_DOCTOR_COOLDOWN_TTL_MS = 365 * 24 * 3_600_000;

export type D2dCalibrationMode = "auto" | "off";
export type D2dCalibrationTask =
  | "conflict_guard"
  | "near_duplicate"
  | "skill_promote"
  | "skill_absorb";
export type D2dCalibrationFeedbackSource = "write_extractor" | "consolidator" | "manual";
export type D2dCalibrationStateSource =
  | "default"
  | "corpus_baseline"
  | "online_calibrated"
  | "disabled";

export const D2D_CALIBRATION_MODES: readonly D2dCalibrationMode[] = ["auto", "off"] as const;
export const D2D_CALIBRATION_TASKS: readonly D2dCalibrationTask[] = [
  "conflict_guard",
  "near_duplicate",
  "skill_promote",
  "skill_absorb",
] as const;
export const D2D_CALIBRATION_SOURCES: readonly D2dCalibrationFeedbackSource[] = [
  "write_extractor",
  "consolidator",
  "manual",
] as const;
export const MAX_D2D_FEEDBACK_BATCH = 100;
export const MAX_D2D_FEEDBACK_WEIGHT = 10;
export const MAX_D2D_PAIR_KEY_CHARS = 256;

export interface D2dThresholds {
  conflict_guard: number;
  near_duplicate: number;
  skill_promote: number;
  skill_absorb: number;
}

export interface D2dCorpusBaseline {
  vector_count: number;
  pair_count: number;
  p50: number;
  p75?: number;
  p90: number;
  p95: number;
  p98: number;
  p99: number;
  computed_at: number;
}

export interface D2dTaskStats {
  event_count: number;
  effective_pos: number;
  effective_neg: number;
  n_eff: number;
  fitted_threshold: number;
  prior_threshold: number;
  calibrated_threshold: number;
  applied_threshold: number;
  overridden: boolean;
}

export interface D2dCalibrationState {
  mode: D2dCalibrationMode;
  model: string;
  dim: number;
  source: D2dCalibrationStateSource;
  thresholds: D2dThresholds;
  effective_thresholds: D2dThresholds;
  overridden_tasks: D2dCalibrationTask[];
  corpus_baseline: D2dCorpusBaseline | null;
  tasks: Record<D2dCalibrationTask, D2dTaskStats>;
  total_events: number;
  refit_count: number;
  updated_at: number;
}

export interface D2dCalibrationFeedbackEvent {
  task: D2dCalibrationTask;
  cosine: number;
  label: 0 | 1;
  weight?: number;
  source?: D2dCalibrationFeedbackSource;
  pair_key?: string;
}

export interface RecordD2dFeedbackParams {
  events: D2dCalibrationFeedbackEvent[];
}

export interface RecordD2dFeedbackResponse {
  recorded: number;
  calibrated: boolean;
  state: D2dCalibrationState | null;
}

export interface DoctorCooldownRecord {
  fingerprint: string;
  category: DoctorCooldownCategory;
  source: DoctorCooldownSource;
  reason: string | null;
  reviewed_at: number;
  expires_at: number;
}

export interface DoctorSuppressedCandidate extends DoctorCooldownRecord {
  member_ids: string[];
  titles: string[];
}

export interface RecordDoctorCooldownInput {
  fingerprint: string;
  category: DoctorCooldownCategory;
  source: DoctorCooldownSource;
  reason?: string | null;
  ttl_ms?: number;
}

export interface RecordDoctorCooldownsParams {
  items: RecordDoctorCooldownInput[];
}

export interface RecordDoctorCooldownsResponse {
  recorded: number;
  items: DoctorCooldownRecord[];
}

export interface DeleteDoctorCooldownsParams {
  fingerprint?: string;
  fingerprints?: string[];
}

export interface DeleteDoctorCooldownsResponse {
  deleted: number;
}

export interface DoctorNearDuplicateCluster {
  fingerprint: string;
  kind: MemoryKind;
  scopes: string[];
  max_similarity: number;
  min_cosine?: number;
  avg_cosine?: number;
  members: DoctorMemoryBrief[];
  all_member_ids: string[];
}

export interface DoctorSkillPromotionCluster {
  fingerprint: string;
  type: "promote_new" | "absorb_into_skill";
  scope: string;
  target_skill?: DoctorMemoryBrief;
  max_similarity: number;
  min_cosine?: number;
  avg_cosine?: number;
  total_content_chars: number;
  total_recall_count: number;
  members: DoctorMemoryBrief[];
}

export interface DoctorDeadPathCandidate {
  fingerprint: string;
  memory: DoctorMemoryBrief;
  missing_paths: string[];
}

export interface DoctorColdStaleFact {
  fingerprint: string;
  memory: DoctorMemoryBrief;
  age_days: number;
  last_activity_at: number;
}

export interface DoctorSummary {
  total_active: number;
  by_kind: Record<MemoryKind, number>;
  pinned_count: number;
  pinned_preference_tokens: number;
  bootstrap_max_tokens: number;
  total_recall_hits: number;
  never_recalled_count: number;
}

export interface DoctorReport {
  generated_at: number;
  stale_fact_days: number;
  summary: DoctorSummary;
  near_duplicate_clusters: DoctorNearDuplicateCluster[];
  skill_promotion_clusters: DoctorSkillPromotionCluster[];
  dead_path_candidates: DoctorDeadPathCandidate[];
  cold_stale_facts: DoctorColdStaleFact[];
  hot_memories: DoctorMemoryBrief[];
  cold_memories: DoctorMemoryBrief[];
  suppressed_count: number;
  suppressed_candidates: DoctorSuppressedCandidate[];
  needs_consolidation: boolean;
  d2d_calibration?: D2dCalibrationState;
}

export interface GetMemoryResponse {
  memory: MemoryRecord;
}

export interface WriterLeaseAcquireParams {
  owner?: string;
  ttl_ms?: number;
  wait_ms?: number;
}

export interface WriterLeaseAcquireResponse {
  acquired: true;
  token: string;
  owner: string;
  expires_at: number;
}

export interface WriterLeaseRenewResponse {
  ok: true;
  token: string;
  owner: string;
  expires_at: number;
}

export interface WriterLeaseReleaseResponse {
  released: boolean;
}

export interface BootstrapParams {
  scope?: string;
  max_tokens?: number;
  title_map_limit?: number;
}

export interface TitleMapItem {
  id: string;
  kind: MemoryKind;
  scope: string;
  title: string;
  applies_when: string;
  source_session: string;
  updated_at: number;
}

export interface BootstrapResponse {
  scope: string;
  preferences: MemoryRecord[];
  title_map: TitleMapItem[];
  included_ids: string[];
  title_map_ids: string[];
  estimated_tokens: number;
  truncated: boolean;
}

export interface RecallParams {
  query: string;
  scope?: string;
  exclude_ids?: string[];
  limit?: number;
}

export interface RecallResponse {
  mode: RetrievalMode;
  results: SearchResultItem[];
  filtered: boolean;
  latency_ms: number;
}

export interface WatchCandidatesParams {
  scope?: string;
  exclude_ids?: string[];
}

export interface WatchCandidatesResponse {
  unsurfaced_count: number;
  total_active: number;
}

export interface HealthResponse {
  status: "ok";
  total_memories: number;
  active_memories: number;
  active_embeddings: number;
  vector_cache_size: number;
  embedding_model: string;
  embedding_enabled: boolean;
  db_path: string;
  uptime_ms: number;
}

export interface StatsResponse {
  db_path: string;
  db_size_bytes: number;
  total_memories: number;
  by_status: Record<string, number>;
  by_kind: Record<string, number>;
  by_scope: Record<string, number>;
  active_embeddings: number;
  embedding_models: Record<string, number>;
  revisions_count: number;
  d2d_calibration?: D2dCalibrationState;
}

export interface ListParams {
  scope?: string;
  kind?: MemoryKind;
  status?: MemoryStatus;
  query?: string;
  limit?: number;
  offset?: number;
}

export interface ListResponse {
  total: number;
  limit: number;
  offset: number;
  items: MemoryRecord[];
}

export interface ListMemoriesPageParams {
  kind?: MemoryKind;
  scope?: string;
  status?: MemoryListStatusFilter;
  pinned?: boolean;
  sort?: MemoryListSort;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ListMemoriesPageResponse {
  memories: MemoryRecord[];
  total: number;
  limit: number;
  offset: number;
  scopes: string[];
  counts_by_kind: Record<MemoryKind, number>;
  counts_by_status: Record<MemoryStatus, number>;
}

export interface ReindexParams {
  force?: boolean;
  fts_only?: boolean;
}

export interface ReindexResponse {
  fts_indexed: number;
  embeddings_updated: number;
  embeddings_skipped: number;
  embeddings_failed: number;
  vector_cache_size: number;
  mode: RetrievalMode;
}

export interface EmbeddingConfig {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
  batchSize: number;
  queryInstruction?: string;
}

export interface RetrievalConfig {
  rrfK: number;
  bm25TopK: number;
  vecTopK: number;
  scopeBoost: number;
  otherRepoBoost: number;
  bm25Weights: readonly [number, number, number, number, number, number];
  defaultSearchLimit: number;
  maxQueryTokens: number;
}

export interface ConflictGuardConfig {
  cosineThreshold: number;
  lexicalOverlapThreshold: number;
  titleOverlapThreshold: number;
  maxSimilar: number;
}

export interface RecallConfig {
  defaultLimit: number;
  consensusMinVec: number;
  strongVecThreshold: number;
  strongBm25Threshold: number;
  titleKeywordMinCoverage: number;
  crossRepoConsensusMinVec: number;
  crossRepoStrongVecThreshold: number;
  crossRepoStrongBm25Threshold: number;
  crossRepoTitleKeywordMinCoverage: number;
  embeddingTimeoutMs: number;
}

export interface BootstrapConfig {
  defaultMaxTokens: number;
  defaultTitleMapLimit: number;
  titleMapReservedTokens: number;
}

export interface ConsolidationConfig {
  staleFactDays: number;
  nearDuplicateCosine: number;
  skillPromoteCosine: number;
  skillAbsorbCosine: number;
  usageFlushIntervalMs: number;
}

export interface D2dCalibrationConfig {
  mode: D2dCalibrationMode;
}

export interface ExplicitD2dOverrides {
  conflictGuardCosine: boolean;
  nearDuplicateCosine: boolean;
  skillPromoteCosine: boolean;
  skillAbsorbCosine: boolean;
}

export interface LiteMemConfig {
  dbPath: string;
  skillAssetsDir: string;
  host: string;
  port: number;
  maxBodyBytes: number;
  embedding: EmbeddingConfig;
  retrieval: RetrievalConfig;
  conflictGuard: ConflictGuardConfig;
  recall: RecallConfig;
  bootstrap: BootstrapConfig;
  consolidation: ConsolidationConfig;
  d2dCalibration: D2dCalibrationConfig;
  explicitOverrides: ExplicitD2dOverrides;
}

export interface PartialLiteMemConfig {
  dbPath?: string;
  skillAssetsDir?: string;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  embedding?: Partial<EmbeddingConfig>;
  retrieval?: Partial<RetrievalConfig>;
  conflictGuard?: Partial<ConflictGuardConfig>;
  recall?: Partial<RecallConfig>;
  bootstrap?: Partial<BootstrapConfig>;
  consolidation?: Partial<ConsolidationConfig>;
  d2dCalibration?: Partial<D2dCalibrationConfig>;
}

// ---------------------------------------------------------------------------
// Unified TOML Configuration System Types
// ---------------------------------------------------------------------------

export type ConfigSource = "cli" | "plugin" | "env" | "file:adapter" | "file" | "default";
export type ConfigAdapterName = "dsh" | "codex";
export type ConfigRestartTarget = "core" | "dsh" | "codex";
export type ConfigRecallMode = "session_gate" | "heuristic" | "off";
export type ConfigSidecarMode = "auto" | "fork" | "parallel_shadow";

export const CONFIG_SOURCES: readonly ConfigSource[] = [
  "cli",
  "plugin",
  "env",
  "file:adapter",
  "file",
  "default",
] as const;

export const CONFIG_ADAPTER_NAMES: readonly ConfigAdapterName[] = ["dsh", "codex"] as const;
export const CONFIG_RESTART_TARGETS: readonly ConfigRestartTarget[] = [
  "core",
  "dsh",
  "codex",
] as const;
export const CONFIG_RECALL_MODES: readonly ConfigRecallMode[] = [
  "session_gate",
  "heuristic",
  "off",
] as const;
export const CONFIG_SIDECAR_MODES: readonly ConfigSidecarMode[] = [
  "auto",
  "fork",
  "parallel_shadow",
] as const;

export interface ConfigFieldSource {
  source: ConfigSource;
  envVar?: string;
}

export interface ConfigValidationIssue {
  path: string;
  message: string;
}

export interface ApiKeyResolution {
  value: string;
  source: ConfigSource;
  envVar?: string;
  configured: boolean;
  masked: string;
}

export interface ServerConfigFileSection {
  host?: string;
  port?: number;
  url?: string;
  max_body_bytes?: number;
}

export interface AdapterServerConfigFileSection {
  url?: string;
}

export interface StorageConfigFileSection {
  db_path?: string;
  skill_assets_dir?: string;
}

export interface EmbeddingConfigFileSection {
  enabled?: boolean;
  base_url?: string;
  model?: string;
  api_key?: string;
  api_key_env?: string;
  timeout_ms?: number;
  batch_size?: number;
  query_instruction?: string;
}

export interface MaskedEmbeddingConfigFileSection {
  enabled?: boolean;
  base_url?: string;
  model?: string;
  api_key_configured?: boolean;
  api_key_masked?: string;
  api_key_env?: string;
  timeout_ms?: number;
  batch_size?: number;
  query_instruction?: string;
}

export interface WorkspaceConfigFileSection {
  read_only_dirs?: string[];
}

export interface RecallHeuristicConfigFileSection {
  consensus_min_vec?: number;
  strong_vec_threshold?: number;
  strong_bm25_threshold?: number;
  title_keyword_min_coverage?: number;
  cross_repo_consensus_min_vec?: number;
  cross_repo_strong_vec_threshold?: number;
  cross_repo_strong_bm25_threshold?: number;
  cross_repo_title_keyword_min_coverage?: number;
  embedding_timeout_ms?: number;
}

export interface RecallConfigFileSection {
  mode?: ConfigRecallMode;
  limit?: number;
  gate_candidate_limit?: number;
  gate_timeout_ms?: number;
  gate_provider?: string;
  gate_model?: string;
  gate_reasoning_effort?: string;
  heuristic?: RecallHeuristicConfigFileSection;
}

export interface AdapterRecallConfigFileSection {
  mode?: ConfigRecallMode;
  limit?: number;
  gate_candidate_limit?: number;
  gate_timeout_ms?: number;
  gate_provider?: string;
  gate_model?: string;
  gate_reasoning_effort?: string;
}

export interface ReminderConfigFileSection {
  enabled?: boolean;
  timeout_ms?: number;
  max_continuations?: number;
}

export interface SidecarConfigFileSection {
  mode?: ConfigSidecarMode;
  parallel_shadow_model_patterns?: string[];
  shadow_provider?: string;
  shadow_model?: string;
  shadow_reasoning_effort?: string;
  shadow_max_context_tokens?: number;
  compaction_trigger_ratio?: number;
  compaction_target_ratio?: number;
}

export interface ConsolidatorConfigFileSection {
  enabled?: boolean;
  state_path?: string;
  write_threshold?: number;
  min_interval_ms?: number;
  weekly_interval_ms?: number;
  max_clusters?: number;
  max_writes?: number;
  max_deletes?: number;
  timeout_ms?: number;
  review_cooldown_ms?: number;
}

export interface SessionSearchConfigFileSection {
  enabled?: boolean;
  sessions_dir?: string;
  db_path?: string;
  default_max_tokens?: number;
  sync_budget_ms?: number;
}

export interface BootstrapConfigFileSection {
  max_tokens?: number;
  title_map_limit?: number;
  title_map_reserved_tokens?: number;
}

export interface AdapterBootstrapConfigFileSection {
  max_tokens?: number;
  title_map_limit?: number;
}

export interface RetrievalConfigFileSection {
  rrf_k?: number;
  bm25_topk?: number;
  vec_topk?: number;
  scope_boost?: number;
  other_repo_boost?: number;
  default_search_limit?: number;
  max_query_tokens?: number;
}

export interface ConflictGuardConfigFileSection {
  cosine_threshold?: number;
  lexical_overlap_threshold?: number;
  title_overlap_threshold?: number;
  max_similar?: number;
}

export interface D2dCalibrationConfigFileSection {
  mode?: D2dCalibrationMode;
}

export interface DoctorConfigFileSection {
  stale_fact_days?: number;
  near_duplicate_cosine?: number;
  skill_promote_cosine?: number;
  skill_absorb_cosine?: number;
  usage_flush_interval_ms?: number;
}

export interface WatcherConfigFileSection {
  step_interval?: number;
  max_rounds?: number;
  max_selected?: number;
  timeout_ms?: number;
}

export interface ExtractorConfigFileSection {
  max_rounds?: number;
  timeout_ms?: number;
  writer_lease_ttl_ms?: number;
  writer_lease_wait_ms?: number;
  throttle_user_turns?: number;
  idle_flush_ms?: number;
}

export interface ClientConfigFileSection {
  http_timeout_ms?: number;
  skip_subagent_sessions?: boolean;
  activity_store_path?: string;
}

export interface AdapterOverrideConfigFileSection {
  server?: AdapterServerConfigFileSection;
  workspace?: WorkspaceConfigFileSection;
  bootstrap?: AdapterBootstrapConfigFileSection;
  recall?: AdapterRecallConfigFileSection;
  reminder?: ReminderConfigFileSection;
  sidecar?: SidecarConfigFileSection;
  watcher?: WatcherConfigFileSection;
  extractor?: ExtractorConfigFileSection;
  consolidator?: ConsolidatorConfigFileSection;
  session_search?: SessionSearchConfigFileSection;
  client?: ClientConfigFileSection;
}

export interface CodexAdapterOverrideConfigFileSection extends AdapterOverrideConfigFileSection {
  idle_exit_ms?: number;
}

export interface AdaptersConfigFileSection {
  dsh?: AdapterOverrideConfigFileSection;
  codex?: CodexAdapterOverrideConfigFileSection;
}

export interface LiteMemConfigFile {
  schema_version?: number;
  server?: ServerConfigFileSection;
  storage?: StorageConfigFileSection;
  embedding?: EmbeddingConfigFileSection;
  workspace?: WorkspaceConfigFileSection;
  recall?: RecallConfigFileSection;
  reminder?: ReminderConfigFileSection;
  sidecar?: SidecarConfigFileSection;
  consolidator?: ConsolidatorConfigFileSection;
  session_search?: SessionSearchConfigFileSection;
  bootstrap?: BootstrapConfigFileSection;
  retrieval?: RetrievalConfigFileSection;
  conflict_guard?: ConflictGuardConfigFileSection;
  d2d_calibration?: D2dCalibrationConfigFileSection;
  doctor?: DoctorConfigFileSection;
  watcher?: WatcherConfigFileSection;
  extractor?: ExtractorConfigFileSection;
  client?: ClientConfigFileSection;
  adapters?: AdaptersConfigFileSection;
}

export interface MaskedLiteMemConfigFile extends Omit<LiteMemConfigFile, "embedding"> {
  embedding?: MaskedEmbeddingConfigFileSection;
}

export interface ConfigFileLoadResult {
  path: string;
  exists: boolean;
  skippedByTestIsolation: boolean;
  etag: string;
  config: LiteMemConfigFile;
  raw: string | null;
}

export interface ConfigFileWriteResult {
  path: string;
  etag: string;
  config: LiteMemConfigFile;
  raw: string;
}

export interface ConfigChangeEffects {
  appliedImmediately: string[];
  restartRequired: ConfigRestartTarget[];
  restartFields: Record<string, ConfigRestartTarget[]>;
  mayTriggerReindex: boolean;
}

export interface ResolveConfigOptions {
  configPath?: string;
  fileConfig?: LiteMemConfigFile;
  allowDefaultInTests?: boolean;
  sourceKind?: "cli" | "plugin";
  execArgv?: readonly string[];
}

export interface ResolvedCoreConfigWithSources {
  config: LiteMemConfig;
  sources: Record<string, ConfigFieldSource>;
  configPath: string;
  fileExists: boolean;
  skippedByTestIsolation: boolean;
  etag: string;
  file: LiteMemConfigFile;
  apiKey: ApiKeyResolution;
}

export interface ResolvedAdapterEffectiveConfig {
  server: {
    url: string;
    max_body_bytes: number;
  };
  storage: {
    skill_assets_dir: string;
  };
  workspace: {
    read_only_dirs: string[];
  };
  bootstrap: {
    max_tokens: number;
    title_map_limit: number;
  };
  recall: {
    mode: ConfigRecallMode;
    limit: number;
    gate_candidate_limit: number;
    gate_timeout_ms: number;
    gate_provider?: string;
    gate_model?: string;
    gate_reasoning_effort?: string;
  };
  reminder: {
    enabled: boolean;
    timeout_ms: number;
    max_continuations: number;
  };
  sidecar: {
    mode: ConfigSidecarMode;
    parallel_shadow_model_patterns: string[];
    shadow_provider?: string;
    shadow_model?: string;
    shadow_reasoning_effort?: string;
    shadow_max_context_tokens?: number;
    compaction_trigger_ratio: number;
    compaction_target_ratio: number;
  };
  watcher: {
    step_interval: number;
    max_rounds: number;
    max_selected: number;
    timeout_ms: number;
  };
  extractor: {
    max_rounds: number;
    timeout_ms: number;
    writer_lease_ttl_ms: number;
    writer_lease_wait_ms: number;
    throttle_user_turns: number;
    idle_flush_ms: number;
  };
  consolidator: {
    enabled: boolean;
    state_path: string | null;
    write_threshold: number;
    min_interval_ms: number;
    weekly_interval_ms: number;
    max_clusters: number;
    max_writes: number;
    max_deletes: number;
    timeout_ms: number;
    review_cooldown_ms: number;
  };
  session_search: {
    enabled: boolean;
    sessions_dir: string;
    db_path: string;
    default_max_tokens: number;
    sync_budget_ms: number;
  };
  client: {
    http_timeout_ms: number;
    skip_subagent_sessions: boolean;
    activity_store_path: string | null;
  };
  idle_exit_ms?: number;
}

export interface AdapterConfigOverrides {
  server?: { url?: string; max_body_bytes?: number };
  storage?: { skill_assets_dir?: string };
  workspace?: { read_only_dirs?: string[] };
  bootstrap?: { max_tokens?: number; title_map_limit?: number };
  recall?: Partial<AdapterRecallConfigFileSection>;
  reminder?: Partial<ReminderConfigFileSection>;
  sidecar?: Partial<SidecarConfigFileSection>;
  watcher?: Partial<WatcherConfigFileSection>;
  extractor?: Partial<ExtractorConfigFileSection>;
  consolidator?: Omit<Partial<ConsolidatorConfigFileSection>, "state_path"> & {
    state_path?: string | null;
  };
  session_search?: Partial<SessionSearchConfigFileSection>;
  client?: Omit<Partial<ClientConfigFileSection>, "activity_store_path"> & {
    activity_store_path?: string | null;
  };
  idle_exit_ms?: number;
}

export interface ResolvedAdapterConfigWithSources {
  adapter: ConfigAdapterName;
  config: ResolvedAdapterEffectiveConfig;
  sources: Record<string, ConfigFieldSource>;
  configPath: string;
  fileExists: boolean;
  skippedByTestIsolation: boolean;
  etag: string;
  file: LiteMemConfigFile;
}

export interface EmbeddingStatusSummary {
  configured_model: string;
  active_embedding_models: Record<string, number>;
  active_memories: number;
  reindex_recommended: boolean;
}

export interface ConfigTestEmbeddingRequest {
  enabled?: boolean;
  base_url?: string;
  model?: string;
  api_key?: string;
  api_key_env?: string;
  use_saved_key?: boolean;
  timeout_ms?: number;
  query_instruction?: string;
}

export interface ConfigTestEmbeddingResponse {
  ok: boolean;
  status: "ready" | "disabled" | "failed";
  model: string;
  dims: number;
  latency_ms: number;
  error?: string;
}

export interface HttpReindexResponse extends ReindexResponse {
  ok: true;
  embedding_status: EmbeddingStatusSummary;
}
