import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatSkillAssetsPlaceholder } from "../../src/config.ts";
import {
  DEFAULT_DOCTOR_COOLDOWN_TTL_MS,
  MAX_DOCTOR_COOLDOWN_TTL_MS,
} from "../../src/types.ts";
import { LiteMemClientError, type LiteMemClient } from "./client.ts";
import { runSidecarLlmLoop, type ForkToolOutcome, type SidecarLoopResult } from "./fork-runner.ts";
import { createAdapterUserMessage } from "./render.ts";
import {
  isUnsupportedReasoningEffortError,
  resolveSupportedReasoningEffort,
} from "./shadow-session.ts";
import { buildShadowToolSchemas } from "./tools.ts";
import {
  DEFAULT_CONSOLIDATOR_HISTORY_LIMIT,
  type ConsolidatorLlmRoute,
  type ConsolidatorRunSummary,
  type ConsolidatorState,
  type ConsolidatorTrigger,
  type CreateParams,
  type CreateResponse,
  type D2dCalibrationFeedbackEvent,
  type D2dCalibrationTask,
  type DeleteParams,
  type DeleteResponse,
  type DoctorColdStaleFact,
  type DoctorCooldownCategory,
  type DoctorDeadPathCandidate,
  type DoctorNearDuplicateCluster,
  type DoctorReport,
  type DoctorSkillPromotionCluster,
  type DshLlmLike,
  type DshMessage,
  type DshResolvedModelInfo,
  type MemoryRecord,
  type RecordDoctorCooldownInput,
  type SearchParams,
  type UpdateParams,
  type UpdateResponse,
} from "./types.ts";

export { DEFAULT_CONSOLIDATOR_HISTORY_LIMIT };

export const DEFAULT_CONSOLIDATE_MIN_INTERVAL_MS = 24 * 3_600_000;
export const DEFAULT_CONSOLIDATE_WEEKLY_INTERVAL_MS = 7 * 24 * 3_600_000;
export const DEFAULT_CONSOLIDATE_WRITE_THRESHOLD = 20;
export const DEFAULT_CONSOLIDATE_MAX_CLUSTERS_PER_RUN = 5;
export const DEFAULT_CONSOLIDATE_MAX_DELETES_PER_RUN = 3;
export const DEFAULT_CONSOLIDATE_MAX_WRITES_PER_RUN = 10;
export const DEFAULT_CONSOLIDATE_MAX_ROUNDS = 6;
export const DEFAULT_CONSOLIDATE_TIMEOUT_MS = 180_000;
export const MAX_CONSOLIDATE_TIMEOUT_MS = 600_000;
export const DEFAULT_CONSOLIDATE_REVIEW_COOLDOWN_MS = DEFAULT_DOCTOR_COOLDOWN_TTL_MS;
export const MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS = MAX_DOCTOR_COOLDOWN_TTL_MS;
export const CONSOLIDATOR_PURPOSE = "litemem-consolidator";

const MODEL_INFO_TIMEOUT_MS = 2_000;
const MAX_SNIPPET_CHARS = 500;
let stateWriteSeq = 0;

const CONSOLIDATOR_ALLOWED_TOOLS = new Set<string>([
  "memory_search",
  "memory_get",
  "memory_create",
  "memory_update",
  "memory_delete",
]);

export function resolveDefaultConsolidatorStatePath(
  inputPath: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (inputPath !== undefined) {
    if (inputPath === null) return null;
    const trimmed = inputPath.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const envPath = env["LITEMEM_CONSOLIDATOR_STATE_PATH"];
  if (envPath !== undefined) {
    const trimmed = envPath.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Boolean(env["NODE_TEST_CONTEXT"]) || process.execArgv.includes("--test")) {
    return null;
  }
  const xdgDataHome = env["XDG_DATA_HOME"]?.trim();
  const dataRoot =
    xdgDataHome && xdgDataHome.length > 0
      ? xdgDataHome
      : path.join(os.homedir(), ".local", "share");
  return path.join(dataRoot, "litemem", "consolidator-state.json");
}

export function formatConsolidatorSessionId(nowMs: number): string {
  const date = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `litemem-consolidator-${y}-${m}-${d}`;
}

export type ConsolidationWorkItem =
  | { readonly category: "near_duplicate"; readonly cluster: DoctorNearDuplicateCluster }
  | { readonly category: "skill_promotion"; readonly cluster: DoctorSkillPromotionCluster }
  | { readonly category: "dead_path"; readonly candidate: DoctorDeadPathCandidate }
  | { readonly category: "cold_stale_fact"; readonly fact: DoctorColdStaleFact };

function getWorkItemCooldownTarget(item: ConsolidationWorkItem): {
  fingerprint: string;
  category: DoctorCooldownCategory;
  memberIds: string[];
} {
  switch (item.category) {
    case "near_duplicate": {
      const fullIds =
        Array.isArray(item.cluster.all_member_ids) && item.cluster.all_member_ids.length > 0
          ? item.cluster.all_member_ids
          : item.cluster.members.map((m) => m.id);
      return {
        fingerprint: item.cluster.fingerprint,
        category: "near_duplicate",
        memberIds: Array.from(new Set([...fullIds, ...item.cluster.members.map((m) => m.id)])),
      };
    }
    case "skill_promotion":
      return {
        fingerprint: item.cluster.fingerprint,
        category: "skill_promotion",
        memberIds: [
          ...(item.cluster.target_skill ? [item.cluster.target_skill.id] : []),
          ...item.cluster.members.map((m) => m.id),
        ],
      };
    case "dead_path":
      return {
        fingerprint: item.candidate.fingerprint,
        category: "dead_path",
        memberIds: [item.candidate.memory.id],
      };
    case "cold_stale_fact":
      return {
        fingerprint: item.fact.fingerprint,
        category: "cold_stale_fact",
        memberIds: [item.fact.memory.id],
      };
  }
}

function extractClusterCosine(cluster: {
  min_cosine?: number;
  avg_cosine?: number;
  max_similarity: number;
}): number | null {
  for (const raw of [cluster.min_cosine, cluster.avg_cosine, cluster.max_similarity]) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= -1 && raw <= 1) {
      return raw;
    }
  }
  return null;
}

/**
 * Build D2D calibration feedback events from resolved consolidator work items:
 * - `near_duplicate` -> task `"near_duplicate"`
 * - `skill_promotion` (`promote_new` -> `"skill_promote"`, `absorb_into_skill` -> `"skill_absorb"`)
 * - Positive (`label: 1`) when any cluster member was actually mutated/merged/promoted/absorbed.
 * - Negative (`label: 0`) when the cluster was explicitly dismissed into `doctor_cooldowns`.
 * - Uses cluster `min_cosine` (falling back to `avg_cosine`, then `max_similarity`) and
 *   deterministic `pair_key = cluster.fingerprint`.
 */
export function buildConsolidatorD2dFeedbackEvents(
  workItems: readonly ConsolidationWorkItem[],
  mutatedIds: ReadonlySet<string>,
  cooledFingerprints: ReadonlySet<string>,
): D2dCalibrationFeedbackEvent[] {
  const events: D2dCalibrationFeedbackEvent[] = [];
  const seenKeys = new Set<string>();

  for (const item of workItems) {
    if (item.category !== "near_duplicate" && item.category !== "skill_promotion") {
      continue;
    }

    const task: D2dCalibrationTask =
      item.category === "near_duplicate"
        ? "near_duplicate"
        : item.cluster.type === "absorb_into_skill"
          ? "skill_absorb"
          : "skill_promote";

    const cluster = item.cluster as {
      fingerprint: string;
      min_cosine?: number;
      avg_cosine?: number;
      max_similarity: number;
    };
    const fingerprint =
      typeof cluster.fingerprint === "string" ? cluster.fingerprint.trim() : "";
    if (!fingerprint || seenKeys.has(fingerprint)) continue;

    const cosine = extractClusterCosine(cluster);
    if (cosine === null) continue;

    const { memberIds } = getWorkItemCooldownTarget(item);
    const wasMutated = memberIds.some((mid) => mutatedIds.has(mid));
    const wasCooled = cooledFingerprints.has(fingerprint);

    if (wasMutated) {
      seenKeys.add(fingerprint);
      events.push({
        task,
        cosine,
        label: 1,
        source: "consolidator",
        pair_key: fingerprint,
      });
    } else if (wasCooled) {
      seenKeys.add(fingerprint);
      events.push({
        task,
        cosine,
        label: 0,
        source: "consolidator",
        pair_key: fingerprint,
      });
    }
  }

  return events;
}

/**
 * Select at most `maxClustersPerRun` prioritized work items from a DoctorReport
 * (never dumping the full database). Ensures diverse category coverage by taking up to 1
 * top item from each non-empty category first, then filling remaining slots by priority.
 */
export function selectConsolidationWorkItems(
  report: DoctorReport,
  maxClustersPerRun: number,
): ConsolidationWorkItem[] {
  const limit = Math.max(1, Math.floor(maxClustersPerRun));
  const queues: ConsolidationWorkItem[][] = [
    report.near_duplicate_clusters.map((cluster) => ({
      category: "near_duplicate" as const,
      cluster,
    })),
    report.skill_promotion_clusters.map((cluster) => ({
      category: "skill_promotion" as const,
      cluster,
    })),
    report.dead_path_candidates.map((candidate) => ({
      category: "dead_path" as const,
      candidate,
    })),
    report.cold_stale_facts.map((fact) => ({
      category: "cold_stale_fact" as const,
      fact,
    })),
  ];

  const selected: ConsolidationWorkItem[] = [];

  // Pass 1: pick the top item from each non-empty category so no category is starved.
  for (const queue of queues) {
    if (selected.length >= limit) break;
    const item = queue.shift();
    if (item) selected.push(item);
  }

  // Pass 2: fill remaining budget in strict priority order.
  for (const queue of queues) {
    while (selected.length < limit && queue.length > 0) {
      const item = queue.shift();
      if (item) selected.push(item);
    }
  }

  return selected;
}

export function buildConsolidatorSystemPrompt(skillAssetsDir?: string): string {
  const assetsPlaceholder = formatSkillAssetsPlaceholder(skillAssetsDir);
  return [
    "You are the LiteMem Autonomous Background Global Consolidator.",
    "You operate strictly on the prioritized candidate clusters provided in the user prompt using ONLY the 5 memory tools (`memory_search`, `memory_get`, `memory_create`, `memory_update`, `memory_delete`). You have NO host, filesystem, or shell tools.",
    "",
    "## Hard Safety Rules (also enforced at code level)",
    "1. **Protected Memories & Delete Allowlist**: NEVER delete any `pinned` memory, ANY `preference`, ANY `skill`, or ANY orphan `experience` (consolidate experiences only via `memory_update(..., replaces: [...])`). Only `fact` memories explicitly listed in the current doctor report's `cold_stale_facts` or `dead_path_candidates` may be deleted via `memory_delete`.",
    "2. **Pinned Preservation**: NEVER unpin a `pinned: true` memory (`pinned: false` is forbidden on pinned records). NEVER supersede a `pinned: true` memory via `replaces: [...]` unless the surviving/updated memory has `pinned: true`.",
    "3. **Skill Anti-Shrinkage**: Before calling `memory_update` on ANY existing `kind='skill'` memory, you MUST call `memory_get(id)` in THIS run first to inspect its 100% full untruncated content. Apply additive/surgical edits only; NEVER drop still-valid commands, flags, parameter tables, or script paths.",
    `4. **Skill Format & Durable Paths**: When promoting recurring experiences into a new \`kind='skill'\` SOP, produce structured \`#\`/\`##\` markdown sections with exact commands, verification steps, and durable absolute paths (repo path for repo skills or \`${assetsPlaceholder}\` for global helpers; never \`/tmp\`).`,
    "5. **Optimistic CAS & Lossless Consolidation**: Always pass `expected_updated_at` from the provided record / `memory_get` / `memory_search`. Use `memory_update(..., replaces: [...])` to merge near-duplicates atomically while preserving every still-valid non-conflicting detail.",
    "6. **Conservative Discipline & Blast Radius**: Only merge genuinely redundant/overlapping memories or prune clearly stale/dead-path facts. If a cluster looks genuinely distinct or uncertain, leave it untouched. Respect the per-run write and delete caps; if a guardrail rejects a call, adapt cleanly or wrap up.",
    "7. When finished, return a concise plain-text summary (1–3 sentences) of what was consolidated or skipped.",
  ].join("\n");
}

function truncateSnippet(text: string, maxChars: number = MAX_SNIPPET_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).trimEnd()}... [truncated from ${trimmed.length} chars; call memory_get(id) for full text]`;
}

function formatBriefMemberLine(
  id: string,
  liveMap: ReadonlyMap<string, MemoryRecord>,
  fallback: {
    kind: string;
    scope: string;
    title: string;
    pinned: boolean;
    recall_count: number;
    updated_at: number;
  },
): string {
  const mem = liveMap.get(id);
  const kind = mem?.kind ?? fallback.kind;
  const scope = mem?.scope ?? fallback.scope;
  const title = mem?.title ?? fallback.title;
  const pinned = mem?.pinned ?? fallback.pinned;
  const recalls = mem?.recall_count ?? fallback.recall_count;
  const updatedAt = mem?.updated_at ?? fallback.updated_at;
  const header = `  - id=${id} | kind=${kind} | scope=${scope} | pinned=${pinned} | recalls=${recalls} | updated_at=${updatedAt} | title="${title}"`;
  if (!mem) return header;
  if (mem.kind === "skill") {
    return `${header}\n    [skill body omitted — MUST call memory_get("${id}") before any memory_update]`;
  }
  const whenPart = mem.applies_when ? `\n    applies_when: ${mem.applies_when}` : "";
  return `${header}${whenPart}\n    content: ${truncateSnippet(mem.content)}`;
}

export function buildConsolidatorClusterPrompt(params: {
  report: DoctorReport;
  workItems: readonly ConsolidationWorkItem[];
  liveMemories: ReadonlyMap<string, MemoryRecord>;
  maxWritesPerRun: number;
  maxDeletesPerRun: number;
  maxRounds: number;
}): string {
  const { report, workItems, liveMemories, maxWritesPerRun, maxDeletesPerRun, maxRounds } = params;
  const s = report.summary;
  const lines: string[] = [
    "[LiteMem Global Consolidation Run]",
    `DB health summary: active=${s.total_active} (${JSON.stringify(s.by_kind)}), pinned=${s.pinned_count}, pinned_pref_tokens=${s.pinned_preference_tokens}/${s.bootstrap_max_tokens}, total_recall_hits=${s.total_recall_hits}, never_recalled=${s.never_recalled_count}.`,
    `Per-run hard limits: max_writes=${maxWritesPerRun}, max_deletes=${maxDeletesPerRun}, max_rounds=${maxRounds} (final round must stop without calling tools).`,
    `Prioritized work items (${workItems.length}):`,
    "",
  ];

  workItems.forEach((item, idx) => {
    const n = idx + 1;
    switch (item.category) {
      case "near_duplicate": {
        const c = item.cluster;
        lines.push(
          `${n}. [NEAR_DUPLICATE] kind=${c.kind} scopes=${c.scopes.join(",")} max_similarity=${c.max_similarity} (${c.members.length} members)`,
          "   Action: If genuinely redundant, merge into the strongest surviving record via `memory_update(id, ..., replaces: [...], expected_updated_at)`. Preserve all still-valid details and pinned status. If genuinely distinct, skip.",
        );
        for (const m of c.members) {
          lines.push(formatBriefMemberLine(m.id, liveMemories, m));
        }
        lines.push("");
        break;
      }

      case "skill_promotion": {
        const c = item.cluster;
        if (c.type === "absorb_into_skill" && c.target_skill) {
          lines.push(
            `${n}. [SKILL_ABSORB] scope=${c.scope} max_similarity=${c.max_similarity} (${c.members.length} experiences -> existing skill ${c.target_skill.id})`,
            `   Action: Call \`memory_get("${c.target_skill.id}")\` FIRST, then absorb genuinely complementary steps/gotchas into the existing skill via \`memory_update(id="${c.target_skill.id}", ..., replaces: [...], expected_updated_at)\`.`,
            "   Target skill:",
            formatBriefMemberLine(c.target_skill.id, liveMemories, c.target_skill),
            "   Candidate experiences:",
          );
        } else {
          lines.push(
            `${n}. [SKILL_PROMOTE_NEW] scope=${c.scope} max_similarity=${c.max_similarity} total_chars=${c.total_content_chars} total_recalls=${c.total_recall_count} (${c.members.length} experiences)`,
            "   Action: If these experiences form a cohesive reusable multi-step workflow, promote the strongest entry to `kind=\"skill\"` with structured `#`/`##` sections via `memory_update(id, kind=\"skill\", ..., replaces: [...], expected_updated_at)`.",
            "   Candidate experiences:",
          );
        }
        for (const m of c.members) {
          lines.push(formatBriefMemberLine(m.id, liveMemories, m));
        }
        lines.push("");
        break;
      }

      case "dead_path": {
        const d = item.candidate;
        const canDelete = d.memory.kind === "fact" && !d.memory.pinned;
        lines.push(
          `${n}. [DEAD_PATH] id=${d.memory.id} kind=${d.memory.kind} missing_paths=${JSON.stringify(d.missing_paths)}`,
          canDelete
            ? "   Action: Verify whether this unpinned fact is obsolete due to missing local paths; either update it or delete via `memory_delete(id, reason, expected_updated_at)`."
            : "   Action: Do NOT delete (protected kind/pinned). If helpful, update the note to mark missing path(s) deprecated (for skills, call `memory_get(id)` first), or skip.",
          formatBriefMemberLine(d.memory.id, liveMemories, d.memory),
          "",
        );
        break;
      }

      case "cold_stale_fact": {
        const f = item.fact;
        lines.push(
          `${n}. [COLD_STALE_FACT] id=${f.memory.id} age_days=${f.age_days} (allowlisted for memory_delete if clearly obsolete)`,
          "   Action: Only delete via `memory_delete(id, reason, expected_updated_at)` if this unpinned fact looks clearly transient/obsolete; if still evergreen/useful, leave it active.",
          formatBriefMemberLine(f.memory.id, liveMemories, f.memory),
          "",
        );
        break;
      }
    }
  });

  return lines.join("\n").trim();
}

const VALID_RUN_STATUSES = new Set<string>(["completed", "noop_clean", "skipped", "error"]);
const VALID_RUN_TRIGGERS = new Set<string>(["auto_threshold", "auto_weekly", "manual"]);

function toStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string");
}

function toNonNegativeInt(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
}

function cloneRunSummary(entry: ConsolidatorRunSummary): ConsolidatorRunSummary {
  return {
    ...entry,
    createdIds: [...entry.createdIds],
    updatedIds: [...entry.updatedIds],
    supersededIds: [...entry.supersededIds],
    deletedIds: [...entry.deletedIds],
  };
}

function sanitizeRunSummary(raw: unknown): ConsolidatorRunSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj["status"] !== "string" || !VALID_RUN_STATUSES.has(obj["status"])) return null;
  if (typeof obj["trigger"] !== "string" || !VALID_RUN_TRIGGERS.has(obj["trigger"])) return null;
  if (typeof obj["sourceSession"] !== "string" || obj["sourceSession"].length === 0) return null;
  if (typeof obj["startedAt"] !== "number" || !Number.isFinite(obj["startedAt"])) return null;
  if (typeof obj["finishedAt"] !== "number" || !Number.isFinite(obj["finishedAt"])) return null;
  if (typeof obj["summary"] !== "string") return null;

  return {
    status: obj["status"] as ConsolidatorRunSummary["status"],
    trigger: obj["trigger"] as ConsolidatorTrigger,
    sourceSession: obj["sourceSession"],
    startedAt: obj["startedAt"],
    finishedAt: obj["finishedAt"],
    clustersPresented: toNonNegativeInt(obj["clustersPresented"]),
    createdIds: toStringArray(obj["createdIds"]),
    updatedIds: toStringArray(obj["updatedIds"]),
    supersededIds: toStringArray(obj["supersededIds"]),
    deletedIds: toStringArray(obj["deletedIds"]),
    writesUsed: toNonNegativeInt(obj["writesUsed"]),
    deletesUsed: toNonNegativeInt(obj["deletesUsed"]),
    guardrailRejections: toNonNegativeInt(obj["guardrailRejections"]),
    toolCallsExecuted: toNonNegativeInt(obj["toolCallsExecuted"]),
    ...(typeof obj["cooledCount"] === "number" &&
    Number.isFinite(obj["cooledCount"]) &&
    obj["cooledCount"] >= 0
      ? { cooledCount: Math.floor(obj["cooledCount"]) }
      : {}),
    summary: obj["summary"],
    ...(typeof obj["error"] === "string" ? { error: obj["error"] } : {}),
  };
}

function defaultState(): ConsolidatorState {
  return {
    version: 1,
    lastRunAt: 0,
    lastDoctorAt: 0,
    writesSinceLastRun: 0,
    lastSummary: null,
    history: [],
  };
}

function readStateFile(filePath: string): ConsolidatorState | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ConsolidatorState>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const lastSummary = sanitizeRunSummary(parsed.lastSummary);
    const history: ConsolidatorRunSummary[] = Array.isArray(parsed.history)
      ? parsed.history
          .map((entry) => sanitizeRunSummary(entry))
          .filter((entry): entry is ConsolidatorRunSummary => entry !== null)
          .slice(0, DEFAULT_CONSOLIDATOR_HISTORY_LIMIT)
      : lastSummary
        ? [cloneRunSummary(lastSummary)]
        : [];
    return {
      version: 1,
      lastRunAt:
        typeof parsed.lastRunAt === "number" && Number.isFinite(parsed.lastRunAt) && parsed.lastRunAt >= 0
          ? parsed.lastRunAt
          : 0,
      lastDoctorAt:
        typeof parsed.lastDoctorAt === "number" &&
        Number.isFinite(parsed.lastDoctorAt) &&
        parsed.lastDoctorAt >= 0
          ? parsed.lastDoctorAt
          : 0,
      writesSinceLastRun:
        typeof parsed.writesSinceLastRun === "number" &&
        Number.isFinite(parsed.writesSinceLastRun) &&
        parsed.writesSinceLastRun >= 0
          ? Math.floor(parsed.writesSinceLastRun)
          : 0,
      lastSummary,
      history,
    };
  } catch {
    return null;
  }
}

function writeStateFile(filePath: string, state: ConsolidatorState): void {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${++stateWriteSeq}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Best-effort persistence: unwritable filesystems must never break runtime.
  }
}

async function resolveModelInfoBestEffort(
  llm: DshLlmLike,
  provider: string,
  model: string,
  signal?: AbortSignal,
): Promise<DshResolvedModelInfo | undefined> {
  const resolver =
    typeof llm.resolveModelInfo === "function"
      ? (s?: AbortSignal) => llm.resolveModelInfo!(provider, model, s)
      : typeof llm.getModelLimits === "function"
        ? (s?: AbortSignal) => Promise.resolve(llm.getModelLimits!(provider, model, s))
        : null;
  if (!resolver) return undefined;

  const ctrl = new AbortController();
  const onAbort = (): void => ctrl.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) return undefined;
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(new Error("Model info lookup timed out")), MODEL_INFO_TIMEOUT_MS);
  timer.unref?.();

  try {
    return await resolver(ctrl.signal);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export interface GlobalConsolidatorOptions {
  client: LiteMemClient;
  statePath: string | null;
  skillAssetsDir?: string;
  enableAutoConsolidation: boolean;
  minIntervalMs: number;
  weeklyIntervalMs: number;
  writeThreshold: number;
  maxClustersPerRun: number;
  maxDeletesPerRun: number;
  maxWritesPerRun: number;
  maxRounds?: number;
  timeoutMs?: number;
  reviewCooldownMs?: number;
  writerLeaseTtlMs?: number;
  writerLeaseWaitMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

export interface RunConsolidationOptions {
  llm?: DshLlmLike;
  route?: ConsolidatorLlmRoute;
  trigger?: ConsolidatorTrigger;
  signal?: AbortSignal;
}

/**
 * Autonomous Background Global Consolidator with strict code-level safety guardrails:
 * 1. Zero-LLM doctor pre-check (`GET /v1/doctor`) -> `noop_clean` (0 LLM calls) when clean.
 * 2. Dedicated memory-tools-only executor (`memory_search`, `memory_get`, `memory_create`,
 *    `memory_update`, `memory_delete` — ZERO host/fs/shell tools) under exclusive Writer Lease
 *    with heartbeat & fencing, stamped `source_session: "litemem-consolidator-YYYY-MM-DD"`,
 *    and CAS `expected_updated_at`.
 * 3. Four code-level hard safety guardrails enforced before every mutation:
 *    - Hard delete allowlist & protected types (pinned / preference / skill / orphan experience / non-allowlisted fact)
 *    - Pinned preservation (no unpinning; no superseding pinned into unpinned)
 *    - Skill anti-shrinkage (`memory_get(id)` required in-run before `memory_update` on any existing skill)
 *    - Blast-radius caps (`maxDeletesPerRun` & `maxWritesPerRun`)
 */
export class GlobalConsolidator {
  private readonly opts: GlobalConsolidatorOptions;
  private state: ConsolidatorState;
  private inFlight: Promise<ConsolidatorRunSummary> | null = null;
  private activeController: AbortController | null = null;
  private activeStartedAt: number | null = null;

  constructor(opts: GlobalConsolidatorOptions) {
    this.opts = opts;
    this.state = (opts.statePath ? readStateFile(opts.statePath) : null) ?? defaultState();
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private persistState(): void {
    if (this.opts.statePath) {
      writeStateFile(this.opts.statePath, this.state);
    }
  }

  private recordRunSummary(result: ConsolidatorRunSummary): void {
    const stored = cloneRunSummary(result);
    this.state.lastSummary = stored;
    const prev = Array.isArray(this.state.history) ? this.state.history : [];
    this.state.history = [cloneRunSummary(stored), ...prev].slice(
      0,
      DEFAULT_CONSOLIDATOR_HISTORY_LIMIT,
    );
    this.persistState();
  }

  getState(): ConsolidatorState {
    const history = Array.isArray(this.state.history)
      ? this.state.history.map((entry) => cloneRunSummary(entry))
      : this.state.lastSummary
        ? [cloneRunSummary(this.state.lastSummary)]
        : [];
    return {
      ...this.state,
      lastSummary: this.state.lastSummary ? cloneRunSummary(this.state.lastSummary) : null,
      history,
    };
  }

  isRunning(): boolean {
    return this.inFlight !== null;
  }

  getActiveStartedAt(): number | null {
    return this.activeStartedAt;
  }

  /** Record successful write mutations from Write Extractor and persist state. */
  recordWrites(count: number): void {
    if (!Number.isFinite(count) || count <= 0) return;
    this.state.writesSinceLastRun += Math.floor(count);
    this.persistState();
  }

  /**
   * Evaluate whether automatic background consolidation should trigger now:
   * `(now - lastRunAt >= minIntervalMs && writesSinceLastRun >= writeThreshold)
   *  || (now - lastDoctorAt >= weeklyIntervalMs)`.
   */
  shouldAutoTrigger(nowMs: number = this.now()): "auto_threshold" | "auto_weekly" | null {
    if (!this.opts.enableAutoConsolidation) return null;
    if (this.inFlight !== null) return null;
    if (
      nowMs - this.state.lastRunAt >= this.opts.minIntervalMs &&
      this.state.writesSinceLastRun >= this.opts.writeThreshold
    ) {
      return "auto_threshold";
    }
    if (nowMs - this.state.lastDoctorAt >= this.opts.weeklyIntervalMs) {
      return "auto_weekly";
    }
    return null;
  }

  /** Abort any in-flight background consolidation run (used during adapter teardown). */
  abortActive(reason: string = "Consolidator disposed"): void {
    if (this.activeController && !this.activeController.signal.aborted) {
      this.activeController.abort(new Error(reason));
    }
  }

  async waitForIdle(): Promise<void> {
    if (this.inFlight) {
      await this.inFlight.catch(() => undefined);
    }
  }

  /**
   * Run global consolidation under single-flight protection.
   * If a consolidation run is already in-flight, returns immediately with `status: "skipped"`.
   */
  run(options: RunConsolidationOptions): Promise<ConsolidatorRunSummary> {
    const trigger: ConsolidatorTrigger = options.trigger ?? "manual";
    const startedAt = this.now();
    const sourceSession = formatConsolidatorSessionId(startedAt);

    if (this.inFlight !== null) {
      return Promise.resolve({
        status: "skipped",
        trigger,
        sourceSession,
        startedAt,
        finishedAt: this.now(),
        clustersPresented: 0,
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        writesUsed: 0,
        deletesUsed: 0,
        guardrailRejections: 0,
        toolCallsExecuted: 0,
        summary: "Consolidation already in progress (single-flight skipped).",
      });
    }

    const controller = new AbortController();
    this.activeController = controller;
    this.activeStartedAt = startedAt;
    const onExternalAbort = (): void => {
      if (!controller.signal.aborted) {
        controller.abort(options.signal?.reason ?? new Error("Consolidation aborted"));
      }
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onExternalAbort();
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const task = this.executeSingleFlight(options, trigger, sourceSession, startedAt, controller).finally(
      () => {
        options.signal?.removeEventListener("abort", onExternalAbort);
        if (this.inFlight === task) {
          this.inFlight = null;
          this.activeStartedAt = null;
        }
        if (this.activeController === controller) {
          this.activeController = null;
        }
      },
    );

    this.inFlight = task;
    return task;
  }

  private async executeSingleFlight(
    options: RunConsolidationOptions,
    trigger: ConsolidatorTrigger,
    sourceSession: string,
    startedAt: number,
    controller: AbortController,
  ): Promise<ConsolidatorRunSummary> {
    if (controller.signal.aborted) {
      return {
        status: "skipped",
        trigger,
        sourceSession,
        startedAt,
        finishedAt: this.now(),
        clustersPresented: 0,
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        writesUsed: 0,
        deletesUsed: 0,
        guardrailRejections: 0,
        toolCallsExecuted: 0,
        summary: "Consolidation cancelled before start.",
      };
    }

    // Step 1: Zero-LLM GET /v1/doctor pre-check
    let report: DoctorReport;
    try {
      report = await this.opts.client.getDoctor({}, controller.signal);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const result: ConsolidatorRunSummary = {
        status: "error",
        trigger,
        sourceSession,
        startedAt,
        finishedAt: this.now(),
        clustersPresented: 0,
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        writesUsed: 0,
        deletesUsed: 0,
        guardrailRejections: 0,
        toolCallsExecuted: 0,
        summary: `Doctor pre-check failed: ${msg}`,
        error: msg,
      };
      this.state.lastDoctorAt = result.finishedAt;
      this.recordRunSummary(result);
      return result;
    }

    if (!report.needs_consolidation) {
      const finishedAt = this.now();
      const result: ConsolidatorRunSummary = {
        status: "noop_clean",
        trigger,
        sourceSession,
        startedAt,
        finishedAt,
        clustersPresented: 0,
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        writesUsed: 0,
        deletesUsed: 0,
        guardrailRejections: 0,
        toolCallsExecuted: 0,
        summary: "Doctor report is clean (needs_consolidation=false); skipped with 0 LLM calls.",
      };
      this.state.lastDoctorAt = finishedAt;
      if (trigger === "auto_threshold" || this.state.writesSinceLastRun >= this.opts.writeThreshold) {
        this.state.lastRunAt = finishedAt;
        this.state.writesSinceLastRun = 0;
      }
      this.recordRunSummary(result);
      return result;
    }

    const workItems = selectConsolidationWorkItems(report, this.opts.maxClustersPerRun);
    if (workItems.length === 0) {
      const finishedAt = this.now();
      const result: ConsolidatorRunSummary = {
        status: "noop_clean",
        trigger,
        sourceSession,
        startedAt,
        finishedAt,
        clustersPresented: 0,
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        writesUsed: 0,
        deletesUsed: 0,
        guardrailRejections: 0,
        toolCallsExecuted: 0,
        summary: "No actionable consolidation work items selected; skipped with 0 LLM calls.",
      };
      this.state.lastDoctorAt = finishedAt;
      this.recordRunSummary(result);
      return result;
    }

    if (!options.llm || !options.route?.provider || !options.route?.model) {
      const finishedAt = this.now();
      const result: ConsolidatorRunSummary = {
        status: "skipped",
        trigger,
        sourceSession,
        startedAt,
        finishedAt,
        clustersPresented: workItems.length,
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        writesUsed: 0,
        deletesUsed: 0,
        guardrailRejections: 0,
        toolCallsExecuted: 0,
        summary: "Active DSH LLM route unavailable for consolidation run.",
      };
      this.recordRunSummary(result);
      return result;
    }

    // Build Hard Delete Allowlist strictly from current doctor report:
    // ONLY unpinned kind='fact' IDs from cold_stale_facts OR dead_path_candidates.
    const deleteAllowlist = new Set<string>();
    for (const stale of report.cold_stale_facts) {
      if (stale.memory.kind === "fact" && !stale.memory.pinned) {
        deleteAllowlist.add(stale.memory.id);
      }
    }
    for (const dead of report.dead_path_candidates) {
      if (dead.memory.kind === "fact" && !dead.memory.pinned) {
        deleteAllowlist.add(dead.memory.id);
      }
    }

    // Acquire exclusive Writer Lease with heartbeat & fencing
    const leaseTtlMs = this.opts.writerLeaseTtlMs ?? 60_000;
    const leaseWaitMs = this.opts.writerLeaseWaitMs ?? 30_000;
    let leaseToken: string;
    try {
      const lease = await this.opts.client.acquireWriterLease(
        {
          owner: `dsh:consolidator:${sourceSession}`,
          ttl_ms: leaseTtlMs,
          wait_ms: leaseWaitMs,
        },
        controller.signal,
      );
      leaseToken = lease.token;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const finishedAt = this.now();
      const result: ConsolidatorRunSummary = {
        status: "error",
        trigger,
        sourceSession,
        startedAt,
        finishedAt,
        clustersPresented: workItems.length,
        createdIds: [],
        updatedIds: [],
        supersededIds: [],
        deletedIds: [],
        writesUsed: 0,
        deletesUsed: 0,
        guardrailRejections: 0,
        toolCallsExecuted: 0,
        summary: `Failed to acquire writer lease for consolidation: ${msg}`,
        error: msg,
      };
      this.state.lastDoctorAt = finishedAt;
      this.recordRunSummary(result);
      return result;
    }

    let renewTimer: ReturnType<typeof setInterval> | null = null;
    let leaseLostReason: string | null = null;
    const markLeaseLost = (detail: string): void => {
      if (leaseLostReason === null) {
        leaseLostReason = detail;
      }
      if (!controller.signal.aborted) {
        controller.abort(new Error(`LEASE_EXPIRED: ${detail}`));
      }
    };

    const createdIds: string[] = [];
    const updatedIds: string[] = [];
    const supersededIds: string[] = [];
    const deletedIds: string[] = [];
    const fetchedSkillIds = new Set<string>();
    const excludedFromCooldownIds = new Set<string>();
    let writesUsed = 0;
    let deletesUsed = 0;
    let guardrailRejections = 0;
    let toolCallsExecuted = 0;

    try {
      const renewIntervalMs = Math.max(10, Math.floor(leaseTtlMs / 3));
      renewTimer = setInterval(() => {
        if (controller.signal.aborted) return;
        void this.opts.client
          .renewWriterLease(leaseToken, leaseTtlMs, controller.signal)
          .catch((err) => {
            if (controller.signal.aborted) return;
            if (
              err instanceof LiteMemClientError &&
              (err.code === "LEASE_NOT_FOUND" ||
                err.code === "LEASE_EXPIRED" ||
                err.statusCode === 404 ||
                err.statusCode === 409)
            ) {
              markLeaseLost(err.message);
            }
          });
      }, renewIntervalMs);
      renewTimer.unref?.();

      // Hydrate ONLY the member records belonging to the selected clusters (never the whole DB!)
      // Do NOT pass trackHit: true so consolidator reads never inflate recall_count.
      const memberIdsToHydrate = new Set<string>();
      for (const item of workItems) {
        switch (item.category) {
          case "near_duplicate":
            for (const m of item.cluster.members) memberIdsToHydrate.add(m.id);
            break;
          case "skill_promotion":
            if (item.cluster.target_skill) memberIdsToHydrate.add(item.cluster.target_skill.id);
            for (const m of item.cluster.members) memberIdsToHydrate.add(m.id);
            break;
          case "dead_path":
            memberIdsToHydrate.add(item.candidate.memory.id);
            break;
          case "cold_stale_fact":
            memberIdsToHydrate.add(item.fact.memory.id);
            break;
        }
      }

      const liveMemories = new Map<string, MemoryRecord>();
      for (const mid of memberIdsToHydrate) {
        if (controller.signal.aborted) break;
        try {
          const res = await this.opts.client.getMemory(mid, {
            signal: controller.signal,
            leaseToken,
          });
          if (res?.memory && res.memory.status === "active") {
            liveMemories.set(mid, res.memory);
          }
        } catch {
          // Record may have changed concurrently; proceed with doctor brief.
        }
      }

      const maxRounds = this.opts.maxRounds ?? DEFAULT_CONSOLIDATE_MAX_ROUNDS;
      const timeoutMs =
        typeof this.opts.timeoutMs === "number" &&
        Number.isFinite(this.opts.timeoutMs) &&
        this.opts.timeoutMs >= 1
          ? Math.min(MAX_CONSOLIDATE_TIMEOUT_MS, Math.floor(this.opts.timeoutMs))
          : DEFAULT_CONSOLIDATE_TIMEOUT_MS;
      const maxWritesPerRun = Math.max(1, Math.floor(this.opts.maxWritesPerRun));
      const maxDeletesPerRun = Math.max(0, Math.floor(this.opts.maxDeletesPerRun));

      const sysMsg: DshMessage = {
        role: "system",
        content: [{ type: "text", text: buildConsolidatorSystemPrompt(this.opts.skillAssetsDir) }],
      };
      const userPrompt = buildConsolidatorClusterPrompt({
        report,
        workItems,
        liveMemories,
        maxWritesPerRun,
        maxDeletesPerRun,
        maxRounds,
      });
      const userMsg = createAdapterUserMessage(userPrompt, "instructions", {
        stage: "consolidator",
      });
      const tools = buildShadowToolSchemas(this.opts.skillAssetsDir);

      // Guard reasoningEffort via model metadata capability lookup
      const modelInfo = await resolveModelInfoBestEffort(
        options.llm,
        options.route.provider,
        options.route.model,
        controller.signal,
      );
      const guardedEffort = resolveSupportedReasoningEffort(
        options.route.reasoningEffort,
        modelInfo,
      );

      // Serialize guardrail-checked write mutations for defense-in-depth against any concurrent calls
      let writeChain: Promise<void> = Promise.resolve();
      const withWriteLock = <T>(fn: () => Promise<T>): Promise<T> => {
        const next = writeChain.then(fn, fn);
        writeChain = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      };

      const markExcludedFromCooldown = (ids?: readonly string[]): void => {
        if (!ids) return;
        for (const rawId of ids) {
          if (typeof rawId === "string" && rawId.trim().length > 0) {
            excludedFromCooldownIds.add(rawId.trim());
          }
        }
      };

      const rejectGuardrail = (
        code: string,
        message: string,
        rejectedIds?: readonly string[],
      ): ForkToolOutcome => {
        guardrailRejections++;
        markExcludedFromCooldown(rejectedIds);
        return {
          ok: false,
          output: {
            error: code,
            guardrail: true,
            message,
          },
        };
      };

      const executeTool = async (
        toolName: string,
        rawArgs: unknown,
        _callId: string,
        signal: AbortSignal,
      ): Promise<ForkToolOutcome> => {
        toolCallsExecuted++;

        // Hard tool allowlist: ONLY the 5 memory tools (ZERO host/fs/shell tools)
        if (!CONSOLIDATOR_ALLOWED_TOOLS.has(toolName)) {
          return rejectGuardrail(
            "FORBIDDEN",
            `Consolidator policy: tool "${toolName}" is forbidden. Only memory_search, memory_get, memory_create, memory_update, and memory_delete are allowed.`,
          );
        }

        const obj =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? ({ ...(rawArgs as Record<string, unknown>) })
            : {};
        const reqOpts = { signal, leaseToken };

        const mapClientError = (err: unknown, targetIds?: readonly string[]): ForkToolOutcome => {
          // Any failed write/lookup targeting specific member IDs excludes those IDs from auto-cooldown.
          markExcludedFromCooldown(targetIds);
          if (err instanceof LiteMemClientError) {
            if (err.code === "LEASE_EXPIRED" || err.code === "LEASE_NOT_FOUND") {
              markLeaseLost(err.message);
            }
            if (err.code === "PINNED_PROTECTED") {
              guardrailRejections++;
            }
            return {
              ok: false,
              output: {
                error: err.code,
                ...(err.code === "PINNED_PROTECTED" ? { guardrail: true } : {}),
                message: err.message,
                ...(err.details ?? {}),
              },
            };
          }
          return {
            ok: false,
            output: {
              error: "TOOL_ERROR",
              message: err instanceof Error ? err.message : String(err),
            },
          };
        };

        if (toolName === "memory_search") {
          try {
            const searchParams: SearchParams = {
              ...(obj as unknown as SearchParams),
              ...(typeof obj["scope"] === "string" && obj["scope"].trim().length > 0
                ? { scope: obj["scope"].trim() }
                : { include_other_scopes: true }),
            };
            const value = await this.opts.client.search(searchParams, reqOpts);
            return { ok: true, output: value };
          } catch (err) {
            return mapClientError(err);
          }
        }

        if (toolName === "memory_get") {
          const id = typeof obj["id"] === "string" ? obj["id"].trim() : "";
          if (id.length === 0) {
            return {
              ok: false,
              output: { error: "INVALID_FIELD", message: 'Field "id" must be a non-empty string' },
            };
          }
          try {
            // Consolidator memory_get does NOT pass trackHit: true (never inflates recall_count)
            const res = await this.opts.client.getMemory(id, reqOpts);
            if (!res?.memory) {
              return { ok: true, output: { found: false, memory: null } };
            }
            if (res.memory.status !== "active") {
              return {
                ok: true,
                output: {
                  found: false,
                  status: res.memory.status,
                  ...(res.memory.superseded_by ? { superseded_by: res.memory.superseded_by } : {}),
                  memory: null,
                },
              };
            }
            if (res.memory.kind === "skill") {
              fetchedSkillIds.add(res.memory.id);
            }
            return { ok: true, output: { found: true, memory: res.memory } };
          } catch (err) {
            if (
              err instanceof LiteMemClientError &&
              (err.code === "NOT_FOUND" || err.statusCode === 404)
            ) {
              return { ok: true, output: { found: false, memory: null } };
            }
            return mapClientError(err);
          }
        }

        // All mutating tools execute sequentially through code-level safety guardrails
        return withWriteLock(async (): Promise<ForkToolOutcome> => {
          if (toolName === "memory_create") {
            // Guardrail 4: Blast radius write cap
            if (writesUsed >= maxWritesPerRun) {
              return rejectGuardrail(
                "GUARDRAIL_WRITE_CAP_EXCEEDED",
                `Per-run write cap reached (${writesUsed}/${maxWritesPerRun}). Stop issuing write tools and summarize completed consolidations.`,
              );
            }
            if (obj["pinned"] !== undefined && typeof obj["pinned"] !== "boolean") {
              return rejectGuardrail(
                "INVALID_FIELD",
                `Field "pinned" must be a boolean (received ${obj["pinned"] === null ? "null" : typeof obj["pinned"]}).`,
              );
            }
            try {
              const createParams: CreateParams = {
                ...(obj as unknown as CreateParams),
                scope:
                  typeof obj["scope"] === "string" && obj["scope"].trim().length > 0
                    ? obj["scope"].trim()
                    : "global",
                source_session: sourceSession,
              };
              const value: CreateResponse = await this.opts.client.create(createParams, reqOpts);
              if (value.status === "created" && value.memory?.id) {
                writesUsed++;
                createdIds.push(value.memory.id);
              }
              return { ok: true, output: value };
            } catch (err) {
              return mapClientError(err);
            }
          }

          if (toolName === "memory_update") {
            const id = typeof obj["id"] === "string" ? obj["id"].trim() : "";
            const rawReplaces = Array.isArray(obj["replaces"])
              ? obj["replaces"]
                  .filter((r): r is string => typeof r === "string")
                  .map((r) => r.trim())
                  .filter((r) => r.length > 0 && r !== id)
              : [];
            const affectedIds = [...(id.length > 0 ? [id] : []), ...rawReplaces];

            // Guardrail 4: Blast radius write cap
            if (writesUsed >= maxWritesPerRun) {
              return rejectGuardrail(
                "GUARDRAIL_WRITE_CAP_EXCEEDED",
                `Per-run write cap reached (${writesUsed}/${maxWritesPerRun}). Stop issuing write tools and summarize completed consolidations.`,
                affectedIds,
              );
            }

            if (id.length === 0) {
              markExcludedFromCooldown(affectedIds);
              return {
                ok: false,
                output: { error: "INVALID_FIELD", message: 'Field "id" must be a non-empty string' },
              };
            }
            if (obj["pinned"] !== undefined && typeof obj["pinned"] !== "boolean") {
              return rejectGuardrail(
                "INVALID_FIELD",
                `Field "pinned" must be a boolean (received ${obj["pinned"] === null ? "null" : typeof obj["pinned"]}).`,
                affectedIds,
              );
            }

            // Live-fetch target record before allowing ANY update
            let liveTarget: MemoryRecord;
            try {
              const fetched = await this.opts.client.getMemory(id, reqOpts);
              liveTarget = fetched.memory;
            } catch (err) {
              return mapClientError(err, affectedIds);
            }
            if (liveTarget.status !== "active") {
              markExcludedFromCooldown(affectedIds);
              return {
                ok: false,
                output: {
                  error: "NOT_ACTIVE",
                  message: `Memory "${id}" is not active (status="${liveTarget.status}")`,
                  current: liveTarget,
                },
              };
            }

            // Guardrail 2a: Pinned preservation on target (NEVER unpin pinned: true -> false)
            if (liveTarget.pinned === true && obj["pinned"] === false) {
              return rejectGuardrail(
                "GUARDRAIL_UNPIN_FORBIDDEN",
                `Cannot unpin memory "${id}" (pinned: true -> false). Consolidator must preserve pinned status.`,
                affectedIds,
              );
            }

            // Guardrail 3: Code-level skill anti-shrinkage — must have called memory_get(id) in this run
            if (liveTarget.kind === "skill" && !fetchedSkillIds.has(liveTarget.id)) {
              return rejectGuardrail(
                "GUARDRAIL_SKILL_GET_REQUIRED",
                `Must call memory_get("${id}") in this consolidation run before calling memory_update on existing skill "${id}" to prevent content shrinkage.`,
                affectedIds,
              );
            }

            // Guardrail 2b: Pinned preservation across replaces[] — cannot supersede pinned: true
            // unless the surviving/updated memory has pinned: true!
            const survivingPinned =
              typeof obj["pinned"] === "boolean" ? obj["pinned"] : liveTarget.pinned;

            for (const replaceId of new Set(rawReplaces)) {
              let liveReplace: MemoryRecord;
              try {
                const fetchedRep = await this.opts.client.getMemory(replaceId, reqOpts);
                liveReplace = fetchedRep.memory;
              } catch (err) {
                return mapClientError(err, affectedIds);
              }
              if (liveReplace.status === "active" && liveReplace.pinned === true && !survivingPinned) {
                return rejectGuardrail(
                  "GUARDRAIL_SUPERSEDE_PINNED_FORBIDDEN",
                  `Cannot supersede pinned memory "${replaceId}" into unpinned memory "${id}". Set pinned: true on "${id}" to preserve pinned status.`,
                  affectedIds,
                );
              }
            }

            // Enforce CAS expected_updated_at & stamp source_session
            const expectedUpdatedAt =
              typeof obj["expected_updated_at"] === "number" &&
              Number.isFinite(obj["expected_updated_at"])
                ? obj["expected_updated_at"]
                : liveTarget.updated_at;

            try {
              const updateParams: UpdateParams = {
                ...(obj as unknown as UpdateParams),
                id,
                source_session: sourceSession,
                expected_updated_at: expectedUpdatedAt,
                preserve_pinned: true,
              };
              const value: UpdateResponse = await this.opts.client.update(updateParams, {
                ...reqOpts,
                consolidator: true,
              });
              if (value.status === "updated" && value.memory?.id) {
                writesUsed++;
                updatedIds.push(value.memory.id);
                if (Array.isArray(value.superseded_ids)) {
                  supersededIds.push(...value.superseded_ids);
                }
              } else {
                markExcludedFromCooldown(affectedIds);
              }
              return { ok: true, output: value };
            } catch (err) {
              return mapClientError(err, affectedIds);
            }
          }

          if (toolName === "memory_delete") {
            const id = typeof obj["id"] === "string" ? obj["id"].trim() : "";
            const affectedIds = id.length > 0 ? [id] : [];

            // Guardrail 4: Blast radius delete + write caps
            if (deletesUsed >= maxDeletesPerRun) {
              return rejectGuardrail(
                "GUARDRAIL_DELETE_CAP_EXCEEDED",
                `Per-run delete cap reached (${deletesUsed}/${maxDeletesPerRun}). Stop deleting and summarize completed consolidations.`,
                affectedIds,
              );
            }
            if (writesUsed >= maxWritesPerRun) {
              return rejectGuardrail(
                "GUARDRAIL_WRITE_CAP_EXCEEDED",
                `Per-run write cap reached (${writesUsed}/${maxWritesPerRun}). Stop issuing write tools and summarize completed consolidations.`,
                affectedIds,
              );
            }

            if (id.length === 0) {
              return {
                ok: false,
                output: { error: "INVALID_FIELD", message: 'Field "id" must be a non-empty string' },
              };
            }
            if (obj["pinned"] !== undefined && typeof obj["pinned"] !== "boolean") {
              return rejectGuardrail(
                "INVALID_FIELD",
                `Field "pinned" must be a boolean (received ${obj["pinned"] === null ? "null" : typeof obj["pinned"]}).`,
                affectedIds,
              );
            }

            // Guardrail 1: Hard Delete Allowlist & Protected Types via live getMemory(id)
            let liveTarget: MemoryRecord;
            try {
              const fetched = await this.opts.client.getMemory(id, reqOpts);
              liveTarget = fetched.memory;
            } catch (err) {
              return mapClientError(err, affectedIds);
            }
            if (liveTarget.status !== "active") {
              markExcludedFromCooldown(affectedIds);
              return {
                ok: false,
                output: {
                  error: "NOT_ACTIVE",
                  message: `Memory "${id}" is already ${liveTarget.status}`,
                  current: liveTarget,
                },
              };
            }
            if (liveTarget.pinned === true) {
              return rejectGuardrail(
                "GUARDRAIL_PINNED_PROTECTED",
                `Cannot delete pinned memory "${id}". Pinned memories are strictly protected from deletion.`,
                affectedIds,
              );
            }
            if (liveTarget.kind === "preference") {
              return rejectGuardrail(
                "GUARDRAIL_PROTECTED_KIND",
                `Cannot delete preference memory "${id}". Preferences may only be updated/merged, never deleted by consolidator.`,
                affectedIds,
              );
            }
            if (liveTarget.kind === "skill") {
              return rejectGuardrail(
                "GUARDRAIL_PROTECTED_KIND",
                `Cannot delete skill memory "${id}". Skills may only be updated/merged, never deleted by consolidator.`,
                affectedIds,
              );
            }
            if (liveTarget.kind === "experience") {
              return rejectGuardrail(
                "GUARDRAIL_PROTECTED_KIND",
                `Cannot delete orphan experience memory "${id}". Experiences may only be consolidated via memory_update(..., replaces: [...]).`,
                affectedIds,
              );
            }
            if (liveTarget.kind !== "fact" || !deleteAllowlist.has(liveTarget.id)) {
              return rejectGuardrail(
                "GUARDRAIL_DELETE_NOT_ALLOWLISTED",
                `Cannot delete fact "${id}": not present in current doctor cold_stale_facts or dead_path_candidates allowlist.`,
                affectedIds,
              );
            }

            const expectedUpdatedAt =
              typeof obj["expected_updated_at"] === "number" &&
              Number.isFinite(obj["expected_updated_at"])
                ? obj["expected_updated_at"]
                : liveTarget.updated_at;

            try {
              const deleteParams: DeleteParams = {
                id,
                ...(typeof obj["reason"] === "string" && obj["reason"].trim().length > 0
                  ? { reason: obj["reason"].trim() }
                  : { reason: "Consolidated stale/dead-path fact" }),
                source_session: sourceSession,
                expected_updated_at: expectedUpdatedAt,
                preserve_pinned: true,
              };
              const value: DeleteResponse = await this.opts.client.delete(deleteParams, {
                ...reqOpts,
                consolidator: true,
              });
              if (value.status === "deleted" && value.id) {
                deletesUsed++;
                writesUsed++;
                deletedIds.push(value.id);
              } else {
                markExcludedFromCooldown(affectedIds);
              }
              return { ok: true, output: value };
            } catch (err) {
              return mapClientError(err, affectedIds);
            }
          }

          return rejectGuardrail("FORBIDDEN", `Unsupported tool "${toolName}".`);
        });
      };

      const runLoop = (effort: string | undefined): Promise<SidecarLoopResult> =>
        runSidecarLlmLoop({
          llm: options.llm!,
          provider: options.route!.provider,
          model: options.route!.model,
          ...(effort !== undefined ? { reasoningEffort: effort } : {}),
          ...(options.route!.temperature !== undefined
            ? { temperature: options.route!.temperature }
            : {}),
          ...(options.route!.maxTokens !== undefined ? { maxTokens: options.route!.maxTokens } : {}),
          tools,
          sessionId: sourceSession,
          baseMessages: [sysMsg],
          enforcePairedPrefix: false,
          userMessage: userMsg,
          purpose: CONSOLIDATOR_PURPOSE,
          budgetLabel: "LiteMem Consolidator Budget",
          maxRounds,
          timeoutMs,
          signal: controller.signal,
          executeTool,
        });

      let loopResult = await runLoop(guardedEffort);

      // Reactive capability fallback: retry ONCE without reasoningEffort if rejected before any write occurred
      if (
        !loopResult.completed &&
        guardedEffort !== undefined &&
        writesUsed === 0 &&
        deletesUsed === 0 &&
        !controller.signal.aborted &&
        isUnsupportedReasoningEffortError(loopResult.finishCode, loopResult.error)
      ) {
        this.opts.log?.(
          `consolidator retrying without reasoningEffort after UNSUPPORTED_REASONING_EFFORT`,
        );
        loopResult = await runLoop(undefined);
      }

      const finishedAt = this.now();
      const succeeded = loopResult.completed && leaseLostReason === null;

      // Best-effort automatic review cooldown recording ONLY when ALL safety invariants hold:
      // clean completion, natural stop (not maxRounds), not write/delete budget-capped, cooldown enabled,
      // and only for presented work items with zero mutated or guardrail-rejected member IDs.
      const reviewCooldownMs =
        typeof this.opts.reviewCooldownMs === "number" &&
        Number.isFinite(this.opts.reviewCooldownMs) &&
        this.opts.reviewCooldownMs >= 0
          ? Math.min(MAX_CONSOLIDATE_REVIEW_COOLDOWN_MS, Math.floor(this.opts.reviewCooldownMs))
          : DEFAULT_CONSOLIDATE_REVIEW_COOLDOWN_MS;

      const mutatedIds = new Set<string>([
        ...createdIds,
        ...updatedIds,
        ...supersededIds,
        ...deletedIds,
      ]);
      const cooledFingerprints = new Set<string>();
      let cooledCount = 0;
      if (
        succeeded &&
        loopResult.finishReason === "stop" &&
        writesUsed < maxWritesPerRun &&
        deletesUsed < maxDeletesPerRun &&
        reviewCooldownMs > 0
      ) {
        const cooldownBatch: RecordDoctorCooldownInput[] = [];
        for (const item of workItems) {
          const { fingerprint, category, memberIds } = getWorkItemCooldownTarget(item);
          if (typeof fingerprint !== "string" || fingerprint.trim().length === 0) continue;
          const wasTouched = memberIds.some(
            (mid) => mutatedIds.has(mid) || excludedFromCooldownIds.has(mid),
          );
          if (!wasTouched) {
            cooldownBatch.push({
              fingerprint,
              category,
              source: "consolidator",
              reason: "Reviewed and skipped by autonomous consolidator",
              ttl_ms: reviewCooldownMs,
            });
          }
        }
        if (cooldownBatch.length > 0) {
          try {
            const coolRes = await this.opts.client.recordDoctorCooldowns(cooldownBatch, {
              signal: controller.signal,
              leaseToken,
            });
            cooledCount = Number(coolRes?.recorded ?? 0);
            if (Array.isArray(coolRes?.items) && coolRes.items.length > 0) {
              for (const rec of coolRes.items) {
                if (typeof rec?.fingerprint === "string" && rec.fingerprint.trim().length > 0) {
                  cooledFingerprints.add(rec.fingerprint.trim());
                }
              }
            } else if (cooledCount > 0) {
              for (const cooledItem of cooldownBatch) {
                cooledFingerprints.add(cooledItem.fingerprint);
              }
            }
          } catch (err) {
            this.opts.log?.(
              `consolidator best-effort cooldown recording failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }

      if (leaseLostReason === null) {
        const d2dEvents = buildConsolidatorD2dFeedbackEvents(
          workItems,
          mutatedIds,
          cooledFingerprints,
        );
        if (d2dEvents.length > 0) {
          void this.opts.client
            .reportD2dFeedback(d2dEvents, controller.signal)
            .catch((err) => {
              this.opts.log?.(
                `consolidator best-effort d2d-feedback reporting failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
        }
      }

      const summaryText = succeeded
        ? loopResult.finalText.trim() ||
          `Consolidated ${workItems.length} cluster(s): created=${createdIds.length}, updated=${updatedIds.length}, superseded=${supersededIds.length}, deleted=${deletedIds.length}.`
        : leaseLostReason !== null
          ? `Consolidation aborted after writer lease loss: ${leaseLostReason}`
          : `Consolidation ended with status=${loopResult.finishReason}: ${loopResult.error ?? "incomplete"}`;

      const result: ConsolidatorRunSummary = {
        status: succeeded ? "completed" : "error",
        trigger,
        sourceSession,
        startedAt,
        finishedAt,
        clustersPresented: workItems.length,
        createdIds,
        updatedIds,
        supersededIds,
        deletedIds,
        writesUsed,
        deletesUsed,
        guardrailRejections,
        toolCallsExecuted,
        cooledCount,
        summary: summaryText,
        ...(!succeeded ? { error: leaseLostReason ?? loopResult.error ?? loopResult.finishReason } : {}),
      };

      this.state.lastDoctorAt = finishedAt;
      if (succeeded || writesUsed > 0) {
        this.state.lastRunAt = finishedAt;
        this.state.writesSinceLastRun = 0;
      }
      this.recordRunSummary(result);
      return result;
    } finally {
      if (renewTimer !== null) {
        clearInterval(renewTimer);
        renewTimer = null;
      }
      await this.opts.client.releaseWriterLease(leaseToken).catch(() => undefined);
    }
  }
}
