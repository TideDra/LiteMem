import type { DatabaseSync } from "node:sqlite";
import {
  D2D_CALIBRATION_TASKS,
  type D2dCalibrationFeedbackSource,
  type D2dCalibrationMode,
  type D2dCalibrationState,
  type D2dCalibrationStateSource,
  type D2dCalibrationTask,
  type D2dCorpusBaseline,
  type D2dTaskStats,
  type D2dThresholds,
  type ExplicitD2dOverrides,
  type LiteMemConfig,
} from "./types.ts";
import { dotProduct } from "./vector-cache.ts";

export const DEFAULT_D2D_THRESHOLDS: Readonly<D2dThresholds> = {
  conflict_guard: 0.84,
  near_duplicate: 0.76,
  skill_promote: 0.68,
  skill_absorb: 0.7,
};

export const MONOTONE_D2D_TASK_ORDER: readonly D2dCalibrationTask[] = [
  "skill_promote",
  "skill_absorb",
  "near_duplicate",
  "conflict_guard",
] as const;

export const MIN_D2D_THRESHOLD = 0.2;
export const MAX_D2D_THRESHOLD = 0.985;
export const MIN_CORPUS_BASELINE_VECTORS = 15;
export const EXACT_CORPUS_BASELINE_MAX_VECTORS = 30;
export const MAX_CORPUS_BASELINE_PAIRS = 400;
export const MAX_D2D_EVENTS_PER_MODEL_DIM = 1000;
export const D2D_DECAY_HALF_LIFE_MS = 30 * 86_400_000;
export const D2D_SHRINKAGE_KAPPA = 6.0;
export const MAX_D2D_STEP_PER_REFIT = 0.06;

const DECAY_LAMBDA = Math.LN2 / D2D_DECAY_HALF_LIFE_MS;
const REF_CORPUS_P50 = 0.25;
const PRIOR_SLOPE = 16.0;
const MIN_LOGISTIC_SLOPE = 4.0;
const MAX_LOGISTIC_SLOPE = 60.0;
const MAP_LAMBDA_SLOPE = 0.02;
const MAP_LAMBDA_INTERCEPT = 0.25;
const MIN_COMMIT_DELTA = 1e-4;
const MIN_VALIDATION_IMPROVEMENT = 1e-7;

/**
 * Cost-sensitive target posterior P(y=1 | x) per D2D task:
 * p* = C_FP / (C_FP + C_FN). Higher p* penalizes false positives more strongly.
 */
export const D2D_TASK_TARGET_POSTERIOR: Readonly<Record<D2dCalibrationTask, number>> = {
  skill_promote: 0.5,
  skill_absorb: 0.55,
  near_duplicate: 0.6,
  conflict_guard: 0.55,
};

export interface StoredD2dEvent {
  id?: number;
  task: D2dCalibrationTask;
  cosine: number;
  label: 0 | 1;
  weight: number;
  source: D2dCalibrationFeedbackSource;
  pair_key: string | null;
  created_at: number;
}

export interface NormalizedD2dFeedbackEvent {
  task: D2dCalibrationTask;
  cosine: number;
  label: 0 | 1;
  weight: number;
  source: D2dCalibrationFeedbackSource;
  pair_key: string | null;
}

interface WeightedBinarySample {
  x: number;
  y: 0 | 1;
  w: number;
}

export interface TaskFitResult {
  eventCount: number;
  effectivePos: number;
  effectiveNeg: number;
  nEff: number;
  fittedThreshold: number;
  shrunkThreshold: number;
  slope: number;
  weightedSamples: WeightedBinarySample[];
}

export interface PersistedD2dStateRow {
  model: string;
  dim: number;
  thresholds: D2dThresholds;
  corpus_baseline: D2dCorpusBaseline | null;
  tasks: Record<D2dCalibrationTask, D2dTaskStats>;
  source: D2dCalibrationStateSource;
  total_events: number;
  refit_count: number;
  updated_at: number;
}

export interface FitD2dCalibrationInput {
  model: string;
  dim: number;
  events: readonly StoredD2dEvent[];
  corpusBaseline: D2dCorpusBaseline | null;
  previousState: PersistedD2dStateRow | null;
  defaults?: D2dThresholds;
  configured: D2dThresholds;
  explicitOverrides: ExplicitD2dOverrides;
  mode: D2dCalibrationMode;
  now?: number;
}

export interface FitD2dCalibrationResult {
  committed: boolean;
  baselineChanged: boolean;
  state: D2dCalibrationState;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function sigmoid(z: number): number {
  if (z >= 0) {
    const ez = Math.exp(-z);
    return 1 / (1 + ez);
  }
  const ez = Math.exp(z);
  return ez / (1 + ez);
}

function softplus(z: number): number {
  if (z > 0) {
    return z + Math.log1p(Math.exp(-z));
  }
  return Math.log1p(Math.exp(z));
}

function linearQuantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const pos = clamp(q, 0, 1) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  const frac = pos - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

/**
 * Harmonic-mean balanced effective sample size:
 * N_eff = (2 * W_pos * W_neg) / (W_pos + W_neg).
 * Strictly 0 whenever either class has zero effective weight (one-sided labels),
 * guaranteeing immunity to threshold collapse under skewed or one-sided streams.
 */
export function computeHarmonicNeff(wPos: number, wNeg: number): number {
  if (!Number.isFinite(wPos) || !Number.isFinite(wNeg) || wPos <= 0 || wNeg <= 0) {
    return 0;
  }
  return (2 * wPos * wNeg) / (wPos + wNeg);
}

/**
 * Extract the configured D2D thresholds from a resolved LiteMemConfig.
 */
export function extractConfiguredD2dThresholds(config: LiteMemConfig): D2dThresholds {
  return {
    conflict_guard: config.conflictGuard.cosineThreshold,
    near_duplicate: config.consolidation.nearDuplicateCosine,
    skill_promote: config.consolidation.skillPromoteCosine,
    skill_absorb: config.consolidation.skillAbsorbCosine,
  };
}

/**
 * Overlay explicit user overrides (env vars or programmatic overrides) and calibration mode
 * onto calibrated thresholds. Explicit overrides ALWAYS take precedence.
 */
export function applyExplicitD2dOverrides(
  calibrated: D2dThresholds,
  configured: D2dThresholds,
  explicitOverrides: ExplicitD2dOverrides,
  mode: D2dCalibrationMode,
): { effective: D2dThresholds; overriddenTasks: D2dCalibrationTask[] } {
  const overriddenTasks: D2dCalibrationTask[] = [];
  if (explicitOverrides.conflictGuardCosine) overriddenTasks.push("conflict_guard");
  if (explicitOverrides.nearDuplicateCosine) overriddenTasks.push("near_duplicate");
  if (explicitOverrides.skillPromoteCosine) overriddenTasks.push("skill_promote");
  if (explicitOverrides.skillAbsorbCosine) overriddenTasks.push("skill_absorb");

  if (mode === "off") {
    return {
      effective: {
        conflict_guard: configured.conflict_guard,
        near_duplicate: configured.near_duplicate,
        skill_promote: configured.skill_promote,
        skill_absorb: configured.skill_absorb,
      },
      overriddenTasks,
    };
  }

  return {
    effective: {
      conflict_guard: explicitOverrides.conflictGuardCosine
        ? configured.conflict_guard
        : calibrated.conflict_guard,
      near_duplicate: explicitOverrides.nearDuplicateCosine
        ? configured.near_duplicate
        : calibrated.near_duplicate,
      skill_promote: explicitOverrides.skillPromoteCosine
        ? configured.skill_promote
        : calibrated.skill_promote,
      skill_absorb: explicitOverrides.skillAbsorbCosine
        ? configured.skill_absorb
        : calibrated.skill_absorb,
    },
    overriddenTasks,
  };
}

/**
 * Weighted Pool Adjacent Violators Algorithm (PAVA) enforcing strict non-decreasing
 * monotonicity across:
 *   MIN_D2D_THRESHOLD <= skill_promote <= skill_absorb <= near_duplicate <= conflict_guard <= MAX_D2D_THRESHOLD (< 0.99)
 */
export function projectMonotoneThresholds(
  thresholds: D2dThresholds,
  weights?: Partial<Record<D2dCalibrationTask, number>>,
): D2dThresholds {
  const blocks: Array<{ sumWV: number; sumW: number; count: number }> = [];

  for (const task of MONOTONE_D2D_TASK_ORDER) {
    const rawVal = clamp(thresholds[task], MIN_D2D_THRESHOLD, MAX_D2D_THRESHOLD);
    const rawW = weights?.[task];
    const w = typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0 ? rawW : 1.0;
    blocks.push({ sumWV: w * rawVal, sumW: w, count: 1 });

    while (blocks.length >= 2) {
      const last = blocks[blocks.length - 1]!;
      const prev = blocks[blocks.length - 2]!;
      if (prev.sumWV / prev.sumW > last.sumWV / last.sumW) {
        prev.sumWV += last.sumWV;
        prev.sumW += last.sumW;
        prev.count += last.count;
        blocks.pop();
      } else {
        break;
      }
    }
  }

  const projected: number[] = [];
  for (const b of blocks) {
    const val = round4(clamp(b.sumWV / b.sumW, MIN_D2D_THRESHOLD, MAX_D2D_THRESHOLD));
    for (let i = 0; i < b.count; i++) {
      projected.push(val);
    }
  }

  return {
    skill_promote: projected[0]!,
    skill_absorb: projected[1]!,
    near_duplicate: projected[2]!,
    conflict_guard: projected[3]!,
  };
}

/**
 * Deterministic unsupervised corpus D2D cosine quantile estimation.
 * - Requires at least MIN_CORPUS_BASELINE_VECTORS (15) active vectors for `(model, dim)`.
 * - Computes all exact pairs when N <= 30 (105..435 pairs).
 * - Samples up to MAX_CORPUS_BASELINE_PAIRS (400) deterministic stratified pairs when N > 30.
 */
export function computeCorpusD2dBaseline(
  entries: readonly { memoryId: string; vector: Float32Array }[],
  now: number = Date.now(),
): D2dCorpusBaseline | null {
  const n = entries.length;
  if (n < MIN_CORPUS_BASELINE_VECTORS) {
    return null;
  }

  const sortedEntries = [...entries].sort((a, b) => a.memoryId.localeCompare(b.memoryId));
  const dim = sortedEntries[0]!.vector.length;
  if (dim <= 0) return null;

  const cosines: number[] = [];

  if (n <= EXACT_CORPUS_BASELINE_MAX_VECTORS) {
    for (let i = 0; i < n; i++) {
      const va = sortedEntries[i]!.vector;
      for (let j = i + 1; j < n; j++) {
        const vb = sortedEntries[j]!.vector;
        if (va.length !== dim || vb.length !== dim) continue;
        cosines.push(clamp(dotProduct(va, vb, dim), -1, 1));
      }
    }
  } else {
    const targetPairs = Math.min(MAX_CORPUS_BASELINE_PAIRS, Math.floor((n * (n - 1)) / 2));
    // Deterministic Mulberry32 PRNG seeded solely by corpus size N
    let state = (0x9e3779b9 ^ n) >>> 0;
    const nextUint32 = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (t ^ (t >>> 14)) >>> 0;
    };

    const seenPairs = new Set<number>();
    const maxAttempts = targetPairs * 12;
    for (let attempt = 0; attempt < maxAttempts && seenPairs.size < targetPairs; attempt++) {
      // Stratified index `i` spans the entire sorted corpus uniformly
      const stratum = attempt < targetPairs ? attempt : nextUint32() % targetPairs;
      const i = Math.floor((stratum * n) / targetPairs);
      let j = nextUint32() % (n - 1);
      if (j >= i) j += 1;

      const lo = i < j ? i : j;
      const hi = i < j ? j : i;
      const pairCode = lo * n + hi;
      if (seenPairs.has(pairCode)) continue;
      seenPairs.add(pairCode);

      const va = sortedEntries[lo]!.vector;
      const vb = sortedEntries[hi]!.vector;
      if (va.length !== dim || vb.length !== dim) continue;
      cosines.push(clamp(dotProduct(va, vb, dim), -1, 1));
    }
  }

  if (cosines.length === 0) {
    return null;
  }

  cosines.sort((a, b) => a - b);

  return {
    vector_count: n,
    pair_count: cosines.length,
    p50: round4(linearQuantile(cosines, 0.5)),
    p75: round4(linearQuantile(cosines, 0.75)),
    p90: round4(linearQuantile(cosines, 0.9)),
    p95: round4(linearQuantile(cosines, 0.95)),
    p98: round4(linearQuantile(cosines, 0.98)),
    p99: round4(linearQuantile(cosines, 0.99)),
    computed_at: Math.floor(now),
  };
}

/**
 * Derive model-agnostic warm-start prior thresholds from unsupervised corpus D2D quantiles.
 * Under anisotropic mean-shift geometry `cos_aniso = mu + (1 - mu) * cos_iso`, the headroom
 * `(1 - threshold)` scales proportionally to `(1 - p50)`. Pairing this with a robust
 * `(p50, p75)`-bounded bulk high-quantile floor (`p95_bulk`/`p98_bulk`) guarantees cold-start
 * protection against Union-Find collapse on high-baseline or wide-noise embedding models while
 * remaining immune to real unconsolidated duplicate clusters (<= 25% of pairs) on normal models.
 */
export function computeWarmBaselineThresholds(
  defaults: D2dThresholds,
  baseline: D2dCorpusBaseline | null,
): D2dThresholds {
  if (!baseline) {
    return projectMonotoneThresholds(defaults);
  }

  const p50 = clamp(baseline.p50, -1, MAX_D2D_THRESHOLD);
  const p90 = clamp(baseline.p90, p50, MAX_D2D_THRESHOLD);
  const p75 =
    typeof baseline.p75 === "number" && Number.isFinite(baseline.p75)
      ? clamp(baseline.p75, p50, MAX_D2D_THRESHOLD)
      : clamp(p50 + 0.5 * (p90 - p50), p50, MAX_D2D_THRESHOLD);
  const p95 = clamp(baseline.p95, p75, MAX_D2D_THRESHOLD);
  const p98 = clamp(baseline.p98, p95, MAX_D2D_THRESHOLD);

  const compressionRatio =
    p50 > REF_CORPUS_P50 ? Math.max(0, (1 - p50) / (1 - REF_CORPUS_P50)) : 1.0;

  const affineMap = (defVal: number): number => 1 - (1 - defVal) * compressionRatio;

  // Robust bulk upper-tail estimate (Normal Q95/Q75 = 2.44, Q98/Q75 = 3.05):
  // caps high-quantile floors at the continuous bulk envelope so genuine unconsolidated
  // duplicate clusters in a normal isotropic corpus cannot falsely inflate warm priors.
  const upperIqr = Math.max(0, p75 - p50);
  const p95Bulk = Math.min(p95, p50 + 2.44 * upperIqr);
  const p98Bulk = Math.min(p98, p50 + 3.05 * upperIqr);

  const tailFloors: D2dThresholds = {
    skill_promote: p95Bulk + 0.12 * Math.max(0, 1 - p95Bulk),
    skill_absorb: p95Bulk + 0.18 * Math.max(0, 1 - p95Bulk),
    near_duplicate: p98Bulk + 0.18 * Math.max(0, 1 - p98Bulk),
    conflict_guard: p98Bulk + 0.35 * Math.max(0, 1 - p98Bulk),
  };

  const raw: D2dThresholds = {
    skill_promote: Math.max(
      defaults.skill_promote,
      affineMap(defaults.skill_promote),
      tailFloors.skill_promote,
    ),
    skill_absorb: Math.max(
      defaults.skill_absorb,
      affineMap(defaults.skill_absorb),
      tailFloors.skill_absorb,
    ),
    near_duplicate: Math.max(
      defaults.near_duplicate,
      affineMap(defaults.near_duplicate),
      tailFloors.near_duplicate,
    ),
    conflict_guard: Math.max(
      defaults.conflict_guard,
      affineMap(defaults.conflict_guard),
      tailFloors.conflict_guard,
    ),
  };

  return projectMonotoneThresholds(raw);
}

/**
 * Check whether an existing corpus baseline should be recomputed given current active vector count.
 */
export function shouldRecomputeCorpusBaseline(
  existing: D2dCorpusBaseline | null,
  currentVectorCount: number,
): boolean {
  if (currentVectorCount < MIN_CORPUS_BASELINE_VECTORS) {
    return false;
  }
  if (!existing) {
    return true;
  }
  const delta = Math.abs(currentVectorCount - existing.vector_count);
  const refreshStride = Math.max(5, Math.floor(existing.vector_count * 0.2));
  return delta >= refreshStride;
}

/**
 * Time-decayed, cost-sensitive 1D logistic MAP optimizer using damped 2D Newton-Raphson.
 * Strictly convex objective J(a, b) with quadratic MAP prior centered at (a0, -a0 * tau0)
 * and positive slope constraint a in [MIN_LOGISTIC_SLOPE, MAX_LOGISTIC_SLOPE], followed by
 * harmonic-mean N_eff Bayesian shrinkage toward `priorThreshold`.
 */
export function fitTaskLogisticMap(
  events: readonly StoredD2dEvent[],
  priorThreshold: number,
  targetPosterior: number,
  now: number,
): TaskFitResult {
  const safePrior = clamp(priorThreshold, MIN_D2D_THRESHOLD, MAX_D2D_THRESHOLD);
  const pStar = clamp(targetPosterior, 0.1, 0.9);

  if (events.length === 0) {
    return {
      eventCount: 0,
      effectivePos: 0,
      effectiveNeg: 0,
      nEff: 0,
      fittedThreshold: round4(safePrior),
      shrunkThreshold: round4(safePrior),
      slope: PRIOR_SLOPE,
      weightedSamples: [],
    };
  }

  let wPos = 0;
  let wNeg = 0;
  const decayed: Array<{ x: number; y: 0 | 1; w: number }> = [];

  for (const ev of events) {
    const ageMs = Math.max(0, now - ev.created_at);
    const decay = Math.exp(-DECAY_LAMBDA * ageMs);
    const w = ev.weight * decay;
    if (!Number.isFinite(w) || w <= 0) continue;
    const x = clamp(ev.cosine, -1, 1);
    decayed.push({ x, y: ev.label, w });
    if (ev.label === 1) wPos += w;
    else wNeg += w;
  }

  const nEff = computeHarmonicNeff(wPos, wNeg);
  if (nEff <= 1e-6) {
    return {
      eventCount: events.length,
      effectivePos: round4(wPos),
      effectiveNeg: round4(wNeg),
      nEff: 0,
      fittedThreshold: round4(safePrior),
      shrunkThreshold: round4(safePrior),
      slope: PRIOR_SLOPE,
      weightedSamples: [],
    };
  }

  // Cost-sensitive, class-balanced effective weights summing to N_eff:
  // sum(w_pos) = N_eff * (1 - p*), sum(w_neg) = N_eff * p*
  // => Bayes decision boundary q(x) = 0.5 occurs exactly at P(y=1 | x) = p*.
  const posScale = (nEff * (1 - pStar)) / wPos;
  const negScale = (nEff * pStar) / wNeg;
  const weightedSamples: WeightedBinarySample[] = decayed.map((item) => ({
    x: item.x,
    y: item.y,
    w: item.w * (item.y === 1 ? posScale : negScale),
  }));

  const evalObj = (a: number, b: number): number => {
    let loss = 0;
    for (let i = 0; i < weightedSamples.length; i++) {
      const s = weightedSamples[i]!;
      const z = a * s.x + b;
      loss += s.w * (softplus(z) - s.y * z);
    }
    const ra = a - PRIOR_SLOPE;
    const rb = b + a * safePrior;
    return loss + 0.5 * MAP_LAMBDA_SLOPE * ra * ra + 0.5 * MAP_LAMBDA_INTERCEPT * rb * rb;
  };

  let a = PRIOR_SLOPE;
  let b = -PRIOR_SLOPE * safePrior;
  let curObj = evalObj(a, b);

  for (let iter = 0; iter < 40; iter++) {
    let ga = 0;
    let gb = 0;
    let haa = 0;
    let hab = 0;
    let hbb = 0;

    for (let i = 0; i < weightedSamples.length; i++) {
      const s = weightedSamples[i]!;
      const z = a * s.x + b;
      const q = sigmoid(z);
      const diff = q - s.y;
      const varQ = Math.max(1e-12, q * (1 - q));
      ga += s.w * diff * s.x;
      gb += s.w * diff;
      haa += s.w * varQ * s.x * s.x;
      hab += s.w * varQ * s.x;
      hbb += s.w * varQ;
    }

    const ra = a - PRIOR_SLOPE;
    const rb = b + a * safePrior;
    ga += MAP_LAMBDA_SLOPE * ra + MAP_LAMBDA_INTERCEPT * rb * safePrior;
    gb += MAP_LAMBDA_INTERCEPT * rb;
    haa += MAP_LAMBDA_SLOPE + MAP_LAMBDA_INTERCEPT * safePrior * safePrior;
    hab += MAP_LAMBDA_INTERCEPT * safePrior;
    hbb += MAP_LAMBDA_INTERCEPT;

    if (Math.hypot(ga, gb) < 1e-8) {
      break;
    }

    const det = haa * hbb - hab * hab;
    if (!Number.isFinite(det) || det <= 1e-14) {
      break;
    }

    let da = -(hbb * ga - hab * gb) / det;
    let db = -(-hab * ga + haa * gb) / det;

    // Limit extreme single-step parameter jumps for numerical stability
    const stepNorm = Math.hypot(da, db);
    if (stepNorm > 20) {
      const scale = 20 / stepNorm;
      da *= scale;
      db *= scale;
    }

    let accepted = false;
    let step = 1.0;
    for (let ls = 0; ls < 16; ls++) {
      const aCand = clamp(a + step * da, MIN_LOGISTIC_SLOPE, MAX_LOGISTIC_SLOPE);
      const bCand = b + step * db;
      const nextObj = evalObj(aCand, bCand);
      if (Number.isFinite(nextObj) && nextObj < curObj - 1e-12) {
        a = aCand;
        b = bCand;
        curObj = nextObj;
        accepted = true;
        break;
      }
      step *= 0.5;
    }

    if (!accepted) {
      break;
    }
  }

  // If slope hit a box bound, polish intercept `b` via 1D Newton so dJ/db = 0 at fixed `a`.
  if (a === MIN_LOGISTIC_SLOPE || a === MAX_LOGISTIC_SLOPE) {
    for (let iter = 0; iter < 15; iter++) {
      let gb = MAP_LAMBDA_INTERCEPT * (b + a * safePrior);
      let hbb = MAP_LAMBDA_INTERCEPT;
      for (let i = 0; i < weightedSamples.length; i++) {
        const s = weightedSamples[i]!;
        const q = sigmoid(a * s.x + b);
        gb += s.w * (q - s.y);
        hbb += s.w * Math.max(1e-12, q * (1 - q));
      }
      if (Math.abs(gb) < 1e-8 || hbb <= 1e-12) break;
      const db = -gb / hbb;
      let step = 1.0;
      let improved = false;
      for (let ls = 0; ls < 12; ls++) {
        const bCand = b + step * db;
        const nextObj = evalObj(a, bCand);
        if (Number.isFinite(nextObj) && nextObj < curObj - 1e-12) {
          b = bCand;
          curObj = nextObj;
          improved = true;
          break;
        }
        step *= 0.5;
      }
      if (!improved) break;
    }
  }

  const rawTau = -b / a;
  const fittedThreshold = clamp(rawTau, MIN_D2D_THRESHOLD, MAX_D2D_THRESHOLD);
  const alpha = nEff / (nEff + D2D_SHRINKAGE_KAPPA);
  const shrunkThreshold = clamp(
    safePrior + alpha * (fittedThreshold - safePrior),
    MIN_D2D_THRESHOLD,
    MAX_D2D_THRESHOLD,
  );

  return {
    eventCount: events.length,
    effectivePos: round4(wPos),
    effectiveNeg: round4(wNeg),
    nEff: round4(nEff),
    fittedThreshold: round4(fittedThreshold),
    shrunkThreshold: round4(shrunkThreshold),
    slope: round4(a),
    weightedSamples,
  };
}

/**
 * Evaluate the regularized cost-sensitive validation loss across all tasks with balanced evidence.
 * Used as a commit guard before accepting parameter updates.
 */
function evaluateValidationObjective(
  thresholds: D2dThresholds,
  priors: D2dThresholds,
  fits: Record<D2dCalibrationTask, TaskFitResult>,
): number {
  let totalLoss = 0;
  for (const task of D2D_CALIBRATION_TASKS) {
    const fit = fits[task];
    if (fit.nEff <= 0 || fit.weightedSamples.length === 0) continue;
    const tau = thresholds[task];
    const slope = fit.slope;
    let taskLoss = 0;
    for (let i = 0; i < fit.weightedSamples.length; i++) {
      const s = fit.weightedSamples[i]!;
      const z = slope * (s.x - tau);
      taskLoss += s.w * (softplus(z) - s.y * z);
    }
    // Prior regularization aligned with N_eff shrinkage toward prior threshold
    const diffPrior = tau - priors[task];
    const priorWeight = D2D_SHRINKAGE_KAPPA * 0.25 * slope * slope;
    totalLoss += taskLoss + 0.5 * priorWeight * diffPrior * diffPrior;
  }
  return totalLoss;
}

function areThresholdsValidAndMonotone(t: D2dThresholds): boolean {
  const vals = MONOTONE_D2D_TASK_ORDER.map((task) => t[task]);
  for (const v of vals) {
    if (typeof v !== "number" || !Number.isFinite(v)) return false;
    if (v < MIN_D2D_THRESHOLD - 1e-9 || v > MAX_D2D_THRESHOLD + 1e-9 || v >= 1.0) return false;
  }
  for (let i = 1; i < vals.length; i++) {
    if (vals[i]! < vals[i - 1]! - 1e-9) return false;
  }
  return true;
}

function maxThresholdDiff(a: D2dThresholds, b: D2dThresholds): number {
  let maxDiff = 0;
  for (const task of D2D_CALIBRATION_TASKS) {
    const d = Math.abs(a[task] - b[task]);
    if (d > maxDiff) maxDiff = d;
  }
  return maxDiff;
}

function buildTaskStatsMap(
  fits: Record<D2dCalibrationTask, TaskFitResult>,
  priors: D2dThresholds,
  calibrated: D2dThresholds,
  effective: D2dThresholds,
  overriddenSet: ReadonlySet<D2dCalibrationTask>,
): Record<D2dCalibrationTask, D2dTaskStats> {
  const out = {} as Record<D2dCalibrationTask, D2dTaskStats>;
  for (const task of D2D_CALIBRATION_TASKS) {
    const fit = fits[task];
    out[task] = {
      event_count: fit.eventCount,
      effective_pos: fit.effectivePos,
      effective_neg: fit.effectiveNeg,
      n_eff: fit.nEff,
      fitted_threshold: fit.fittedThreshold,
      prior_threshold: round4(priors[task]),
      calibrated_threshold: round4(calibrated[task]),
      applied_threshold: round4(effective[task]),
      overridden: overriddenSet.has(task),
    };
  }
  return out;
}

/**
 * Build a clean disabled or default D2dCalibrationState without DB mutation.
 */
export function buildDefaultD2dState(params: {
  model: string;
  dim: number;
  mode: D2dCalibrationMode;
  configured: D2dThresholds;
  explicitOverrides: ExplicitD2dOverrides;
  corpusBaseline?: D2dCorpusBaseline | null;
  now?: number;
}): D2dCalibrationState {
  const now = Math.floor(params.now ?? Date.now());
  const baseline = params.mode === "off" ? null : (params.corpusBaseline ?? null);
  const priors = computeWarmBaselineThresholds(DEFAULT_D2D_THRESHOLDS, baseline);
  const calibrated = params.mode === "off" ? { ...DEFAULT_D2D_THRESHOLDS } : priors;
  const { effective, overriddenTasks } = applyExplicitD2dOverrides(
    calibrated,
    params.configured,
    params.explicitOverrides,
    params.mode,
  );
  const overriddenSet = new Set<D2dCalibrationTask>(overriddenTasks);

  const emptyFits = {} as Record<D2dCalibrationTask, TaskFitResult>;
  for (const task of D2D_CALIBRATION_TASKS) {
    emptyFits[task] = {
      eventCount: 0,
      effectivePos: 0,
      effectiveNeg: 0,
      nEff: 0,
      fittedThreshold: priors[task],
      shrunkThreshold: priors[task],
      slope: PRIOR_SLOPE,
      weightedSamples: [],
    };
  }

  const source: D2dCalibrationStateSource =
    params.mode === "off"
      ? "disabled"
      : baseline !== null
        ? "corpus_baseline"
        : "default";

  return {
    mode: params.mode,
    model: params.model,
    dim: params.dim,
    source,
    thresholds: calibrated,
    effective_thresholds: effective,
    overridden_tasks: overriddenTasks,
    corpus_baseline: baseline,
    tasks: buildTaskStatsMap(emptyFits, priors, calibrated, effective, overriddenSet),
    total_events: 0,
    refit_count: 0,
    updated_at: now,
  };
}

/**
 * Hydrate a persisted SQLite state row with the live store's `mode`, `configured`,
 * and `explicitOverrides` so process-local config overrides ALWAYS take precedence.
 */
export function hydratePersistedD2dState(
  persisted: PersistedD2dStateRow,
  mode: D2dCalibrationMode,
  configured: D2dThresholds,
  explicitOverrides: ExplicitD2dOverrides,
): D2dCalibrationState {
  const { effective, overriddenTasks } = applyExplicitD2dOverrides(
    persisted.thresholds,
    configured,
    explicitOverrides,
    mode,
  );
  const overriddenSet = new Set<D2dCalibrationTask>(overriddenTasks);

  const tasks = {} as Record<D2dCalibrationTask, D2dTaskStats>;
  for (const task of D2D_CALIBRATION_TASKS) {
    const prev = persisted.tasks[task];
    tasks[task] = {
      event_count: prev?.event_count ?? 0,
      effective_pos: prev?.effective_pos ?? 0,
      effective_neg: prev?.effective_neg ?? 0,
      n_eff: prev?.n_eff ?? 0,
      fitted_threshold: prev?.fitted_threshold ?? persisted.thresholds[task],
      prior_threshold: prev?.prior_threshold ?? persisted.thresholds[task],
      calibrated_threshold: round4(persisted.thresholds[task]),
      applied_threshold: round4(effective[task]),
      overridden: overriddenSet.has(task),
    };
  }

  return {
    mode,
    model: persisted.model,
    dim: persisted.dim,
    source: mode === "off" ? "disabled" : persisted.source,
    thresholds: persisted.thresholds,
    effective_thresholds: effective,
    overridden_tasks: overriddenTasks,
    corpus_baseline: persisted.corpus_baseline,
    tasks,
    total_events: persisted.total_events,
    refit_count: persisted.refit_count,
    updated_at: persisted.updated_at,
  };
}

/**
 * Full online D2D calibration step for a given `(model, dim)`:
 * 1. Computes unsupervised corpus warm-start priors from `corpusBaseline` (or defaults).
 * 2. Runs time-decayed cost-sensitive logistic MAP + harmonic-mean N_eff shrinkage per task.
 * 3. Applies step-size trust region (`MAX_D2D_STEP_PER_REFIT`) relative to previous thresholds.
 * 4. Projects onto the strictly monotone cone via weighted PAVA (`< 0.99`).
 * 5. Verifies validation objective improvement before committing online parameter updates.
 */
export function fitD2dCalibration(input: FitD2dCalibrationInput): FitD2dCalibrationResult {
  const now = Math.floor(input.now ?? Date.now());
  const defaults = input.defaults ?? DEFAULT_D2D_THRESHOLDS;

  if (input.mode === "off") {
    return {
      committed: false,
      baselineChanged: false,
      state: buildDefaultD2dState({
        model: input.model,
        dim: input.dim,
        mode: "off",
        configured: input.configured,
        explicitOverrides: input.explicitOverrides,
        corpusBaseline: null,
        now,
      }),
    };
  }

  const priors = computeWarmBaselineThresholds(defaults, input.corpusBaseline);
  const eventsByTask: Record<D2dCalibrationTask, StoredD2dEvent[]> = {
    conflict_guard: [],
    near_duplicate: [],
    skill_promote: [],
    skill_absorb: [],
  };
  for (const ev of input.events) {
    eventsByTask[ev.task].push(ev);
  }

  const fits = {} as Record<D2dCalibrationTask, TaskFitResult>;
  const pavaWeights: Partial<Record<D2dCalibrationTask, number>> = {};
  let hasAnyBalancedEvidence = false;

  for (const task of D2D_CALIBRATION_TASKS) {
    const fit = fitTaskLogisticMap(
      eventsByTask[task],
      priors[task],
      D2D_TASK_TARGET_POSTERIOR[task],
      now,
    );
    fits[task] = fit;
    pavaWeights[task] = 1.0 + fit.nEff;
    if (fit.nEff > 0) {
      hasAnyBalancedEvidence = true;
    }
  }

  const prevState = input.previousState;
  const prevRefitCount = prevState?.refit_count ?? 0;
  const hadOnlineCalibration = prevRefitCount > 0 && prevState?.source === "online_calibrated";

  // Anchor for trust-region step:
  // - If we already have a committed online state, step from `prevState.thresholds`.
  // - Otherwise (cold start or corpus baseline only), anchor directly at the warm-start `priors`
  //   so anisotropic cold-start corpora immediately get full warm-baseline protection.
  const anchorThresholds: D2dThresholds = hadOnlineCalibration
    ? projectMonotoneThresholds(prevState!.thresholds)
    : priors;

  const baselineChanged =
    input.corpusBaseline !== null &&
    (prevState?.corpus_baseline === null ||
      prevState?.corpus_baseline === undefined ||
      prevState.corpus_baseline.vector_count !== input.corpusBaseline.vector_count ||
      prevState.corpus_baseline.p95 !== input.corpusBaseline.p95 ||
      prevState.corpus_baseline.p98 !== input.corpusBaseline.p98);

  let finalThresholds = anchorThresholds;
  let committed = false;
  let refitCount = prevRefitCount;
  let source: D2dCalibrationStateSource = hadOnlineCalibration
    ? "online_calibrated"
    : input.corpusBaseline !== null
      ? "corpus_baseline"
      : "default";

  if (hasAnyBalancedEvidence) {
    // 1. Apply trust-region clipping around anchorThresholds
    const stepped: D2dThresholds = {
      skill_promote:
        anchorThresholds.skill_promote +
        clamp(
          fits.skill_promote.shrunkThreshold - anchorThresholds.skill_promote,
          -MAX_D2D_STEP_PER_REFIT,
          MAX_D2D_STEP_PER_REFIT,
        ),
      skill_absorb:
        anchorThresholds.skill_absorb +
        clamp(
          fits.skill_absorb.shrunkThreshold - anchorThresholds.skill_absorb,
          -MAX_D2D_STEP_PER_REFIT,
          MAX_D2D_STEP_PER_REFIT,
        ),
      near_duplicate:
        anchorThresholds.near_duplicate +
        clamp(
          fits.near_duplicate.shrunkThreshold - anchorThresholds.near_duplicate,
          -MAX_D2D_STEP_PER_REFIT,
          MAX_D2D_STEP_PER_REFIT,
        ),
      conflict_guard:
        anchorThresholds.conflict_guard +
        clamp(
          fits.conflict_guard.shrunkThreshold - anchorThresholds.conflict_guard,
          -MAX_D2D_STEP_PER_REFIT,
          MAX_D2D_STEP_PER_REFIT,
        ),
    };

    // 2. Enforce strict monotonicity via weighted PAVA (preserves trust-region bounds)
    const candidate = projectMonotoneThresholds(stepped, pavaWeights);

    // 3. Validation check: verify bounds, monotonicity, meaningful change, and strict objective improvement
    if (
      areThresholdsValidAndMonotone(candidate) &&
      maxThresholdDiff(candidate, anchorThresholds) >= MIN_COMMIT_DELTA
    ) {
      const prevLoss = evaluateValidationObjective(anchorThresholds, priors, fits);
      const candLoss = evaluateValidationObjective(candidate, priors, fits);
      if (
        Number.isFinite(candLoss) &&
        Number.isFinite(prevLoss) &&
        candLoss < prevLoss - MIN_VALIDATION_IMPROVEMENT
      ) {
        finalThresholds = candidate;
        committed = true;
        refitCount = prevRefitCount + 1;
        source = "online_calibrated";
      }
    }
  }

  const { effective, overriddenTasks } = applyExplicitD2dOverrides(
    finalThresholds,
    input.configured,
    input.explicitOverrides,
    input.mode,
  );
  const overriddenSet = new Set<D2dCalibrationTask>(overriddenTasks);

  const state: D2dCalibrationState = {
    mode: input.mode,
    model: input.model,
    dim: input.dim,
    source,
    thresholds: finalThresholds,
    effective_thresholds: effective,
    overridden_tasks: overriddenTasks,
    corpus_baseline: input.corpusBaseline,
    tasks: buildTaskStatsMap(fits, priors, finalThresholds, effective, overriddenSet),
    total_events: input.events.length,
    refit_count: refitCount,
    updated_at: now,
  };

  return {
    committed,
    baselineChanged,
    state,
  };
}

// ============================================================================
// SQLite persistence helpers (keyed strictly by (model, dim), zero raw memory text)
// ============================================================================

export function loadPersistedD2dState(
  db: DatabaseSync,
  model: string,
  dim: number,
): PersistedD2dStateRow | null {
  const row = db
    .prepare(
      `SELECT model, dim, thresholds_json, corpus_baseline_json, tasks_json,
              source, total_events, refit_count, updated_at
       FROM d2d_calibration_state
       WHERE model = ? AND dim = ?`,
    )
    .get(model, dim) as
    | {
        model: string;
        dim: number;
        thresholds_json: string;
        corpus_baseline_json: string | null;
        tasks_json: string;
        source: string;
        total_events: number;
        refit_count: number;
        updated_at: number;
      }
    | undefined;

  if (!row) return null;

  try {
    const thresholds = JSON.parse(row.thresholds_json) as D2dThresholds;
    const corpusBaseline = row.corpus_baseline_json
      ? (JSON.parse(row.corpus_baseline_json) as D2dCorpusBaseline)
      : null;
    const tasks = JSON.parse(row.tasks_json) as Record<D2dCalibrationTask, D2dTaskStats>;
    if (!areThresholdsValidAndMonotone(thresholds)) {
      return null;
    }
    return {
      model: row.model,
      dim: Number(row.dim),
      thresholds,
      corpus_baseline: corpusBaseline,
      tasks,
      source: row.source as D2dCalibrationStateSource,
      total_events: Number(row.total_events),
      refit_count: Number(row.refit_count),
      updated_at: Number(row.updated_at),
    };
  } catch {
    return null;
  }
}

export function savePersistedD2dState(db: DatabaseSync, state: D2dCalibrationState): void {
  db.prepare(
    `INSERT INTO d2d_calibration_state (
       model, dim, thresholds_json, corpus_baseline_json, tasks_json,
       source, total_events, refit_count, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(model, dim) DO UPDATE SET
       thresholds_json = excluded.thresholds_json,
       corpus_baseline_json = excluded.corpus_baseline_json,
       tasks_json = excluded.tasks_json,
       source = excluded.source,
       total_events = excluded.total_events,
       refit_count = excluded.refit_count,
       updated_at = excluded.updated_at`,
  ).run(
    state.model,
    state.dim,
    JSON.stringify(state.thresholds),
    state.corpus_baseline ? JSON.stringify(state.corpus_baseline) : null,
    JSON.stringify(state.tasks),
    state.source,
    state.total_events,
    state.refit_count,
    state.updated_at,
  );
}

export function loadD2dEvents(
  db: DatabaseSync,
  model: string,
  dim: number,
  limit: number = MAX_D2D_EVENTS_PER_MODEL_DIM,
): StoredD2dEvent[] {
  const rows = db
    .prepare(
      `SELECT id, task, cosine, label, weight, source, pair_key, created_at
       FROM d2d_calibration_events
       WHERE model = ? AND dim = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
    .all(model, dim, limit) as unknown as Array<{
    id: number;
    task: string;
    cosine: number;
    label: number;
    weight: number;
    source: string;
    pair_key: string | null;
    created_at: number;
  }>;

  return rows.map((r) => ({
    id: Number(r.id),
    task: r.task as D2dCalibrationTask,
    cosine: Number(r.cosine),
    label: r.label === 1 ? 1 : 0,
    weight: Number(r.weight),
    source: r.source as D2dCalibrationFeedbackSource,
    pair_key: r.pair_key ?? null,
    created_at: Number(r.created_at),
  }));
}

export function insertD2dEventsAndPrune(
  db: DatabaseSync,
  model: string,
  dim: number,
  events: readonly NormalizedD2dFeedbackEvent[],
  now: number,
  maxWindow: number = MAX_D2D_EVENTS_PER_MODEL_DIM,
): number {
  if (events.length === 0) return 0;
  const insertStmt = db.prepare(
    `INSERT INTO d2d_calibration_events (
       model, dim, task, cosine, label, weight, source, pair_key, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const ev of events) {
    insertStmt.run(
      model,
      dim,
      ev.task,
      ev.cosine,
      ev.label,
      ev.weight,
      ev.source,
      ev.pair_key,
      now,
    );
  }

  // Sliding window pruning: keep only the latest `maxWindow` events for `(model, dim)`
  db.prepare(
    `DELETE FROM d2d_calibration_events
     WHERE model = ? AND dim = ? AND id NOT IN (
       SELECT id FROM d2d_calibration_events
       WHERE model = ? AND dim = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?
     )`,
  ).run(model, dim, model, dim, maxWindow);

  return events.length;
}

export function findLatestCalibratedDimForModel(db: DatabaseSync, model: string): number | null {
  const stateRow = db
    .prepare(
      `SELECT dim FROM d2d_calibration_state
       WHERE model = ?
       ORDER BY updated_at DESC, dim DESC
       LIMIT 1`,
    )
    .get(model) as { dim?: number } | undefined;
  if (stateRow && typeof stateRow.dim === "number" && Number.isFinite(stateRow.dim)) {
    return Number(stateRow.dim);
  }

  const embRow = db
    .prepare(
      `SELECT dim, COUNT(*) AS c FROM memory_embeddings
       WHERE model = ?
       GROUP BY dim
       ORDER BY c DESC, dim DESC
       LIMIT 1`,
    )
    .get(model) as { dim?: number } | undefined;
  if (embRow && typeof embRow.dim === "number" && Number.isFinite(embRow.dim)) {
    return Number(embRow.dim);
  }

  const evRow = db
    .prepare(
      `SELECT dim FROM d2d_calibration_events
       WHERE model = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
    )
    .get(model) as { dim?: number } | undefined;
  if (evRow && typeof evRow.dim === "number" && Number.isFinite(evRow.dim)) {
    return Number(evRow.dim);
  }

  return null;
}
