import type { LiteMemClient } from "./client.ts";
import { runForkLlmLoop, type ForkLoopResult } from "./fork-runner.ts";
import type { ParallelShadowSession } from "./shadow-session.ts";
import { executeLiteMemForkTool } from "./tools.ts";
import type {
  DshLlmLike,
  DshMessage,
  ForkRequestSnapshot,
  MemoryRecord,
  ReadWatcherResult,
  ResolvedSidecarRoute,
  SearchResponse,
} from "./types.ts";

export interface ReadWatcherParams {
  llm: DshLlmLike;
  client: LiteMemClient;
  snapshot: ForkRequestSnapshot;
  prefixMessages: readonly DshMessage[];
  scope: string;
  sessionId: string;
  turnEpoch: number;
  alreadySurfacedIds: readonly string[];
  recentSuccessfulTools: readonly string[];
  failedTool?: { name: string; errorSummary: string };
  maxRounds: number;
  maxSelected: number;
  timeoutMs: number;
  signal: AbortSignal;
  /** Optional Dual-Mode Sidecar route (defaults to `"fork"` for backward compatibility). */
  sidecarRoute?: ResolvedSidecarRoute;
  /** Persistent per-session Parallel Shadow agent used when `sidecarRoute.mode === "parallel_shadow"`. */
  shadowSession?: ParallelShadowSession;
  /** Optional expected compaction generation for Shadow mode guard. */
  expectedGeneration?: number;
  /** Optional read-only Write Extractor cursor hint for Shadow Tier 2 tail retention. */
  unextractedCursorIndex?: number;
}

/**
 * Build the concise Fork Read Watcher instruction appended at the tail of the
 * shared KV-cache prefix (DESIGN.md §4.2).
 */
export function buildReadWatcherPrompt(params: {
  scope: string;
  alreadySurfacedIds: readonly string[];
  recentSuccessfulTools: readonly string[];
  failedTool?: { name: string; errorSummary: string };
  maxSelected: number;
  maxRounds?: number;
}): string {
  const lines: string[] = [
    "[LiteMem Fork Read Watcher — Read-Only Background Check]",
    `Current scope: ${params.scope}`,
    "You are a read-only forked memory watcher sharing the main conversation prefix.",
    "Goal: decide whether any NOT-YET-SURFACED personal memory (pitfall, redline, constraint, or project fact) is genuinely critical for the agent's immediate next step.",
    "Rules:",
    "- You may ONLY call `memory_search` (0–2 calls). All write tools and host tools are blocked.",
    "- Do NOT paraphrase or rewrite memory content.",
  ];

  if (typeof params.maxRounds === "number" && params.maxRounds > 0) {
    lines.push(
      `- Round budget: ${params.maxRounds} rounds total (your final round must return the JSON answer with no tool calls). Batch queries in \`memory_search(queries: [...])\` to finish within budget.`,
    );
  }

  if (params.recentSuccessfulTools.length > 0) {
    lines.push(
      `- Recent tools that ALREADY SUCCEEDED in this turn: ${params.recentSuccessfulTools.join(", ")}. ` +
        `SUPPRESS basic usage instructions or routine how-to docs for these tools; ONLY select critical pitfalls, warnings, or hard redlines!`,
    );
  }

  if (params.failedTool) {
    lines.push(
      `- Trigger: tool '${params.failedTool.name}' just FAILED (${params.failedTool.errorSummary.slice(0, 240)}). ` +
        `Search specifically for known pitfalls, environment quirks, or workarounds for this failure.`,
    );
  }

  if (params.alreadySurfacedIds.length > 0) {
    lines.push(
      `- Already surfaced IDs (exclude these): ${params.alreadySurfacedIds.join(", ")}`,
    );
  }

  lines.push(
    `- Return ONLY strict JSON: {"selected_ids": ["id1", ...]} with at most ${params.maxSelected} IDs (or {"selected_ids": []} if nothing new is needed).`,
    "- Every ID in `selected_ids` MUST come verbatim from a `memory_search` response in this fork.",
  );

  return lines.join("\n");
}

/**
 * Parse `{"selected_ids": [...]}` strictly from the Fork Read Watcher's final output.
 * Handles raw JSON, markdown-fenced JSON, or JSON embedded inside brief wrapper text.
 */
export function parseSelectedIdsJson(rawText: string): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  const candidates: string[] = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  if (fenced?.[1]) {
    candidates.unshift(fenced[1].trim());
  }
  const braceStart = trimmed.indexOf("{");
  const braceEnd = trimmed.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) {
    candidates.push(trimmed.slice(braceStart, braceEnd + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const ids = (parsed as Record<string, unknown>)["selected_ids"];
      if (!Array.isArray(ids)) continue;
      const clean: string[] = [];
      const seen = new Set<string>();
      for (const item of ids) {
        if (typeof item !== "string") continue;
        const id = item.trim();
        if (id && !seen.has(id)) {
          seen.add(id);
          clean.push(id);
        }
      }
      return clean;
    } catch {
      // Try next candidate.
    }
  }
  return [];
}

/**
 * Build the concise `[WATCH]` instruction appended after the Main delta block
 * in Parallel Shadow mode (detailed role rules live in the static Shadow system prompt).
 */
export function buildShadowWatchInstruction(params: {
  scope: string;
  alreadySurfacedIds: readonly string[];
  recentSuccessfulTools: readonly string[];
  failedTool?: { name: string; errorSummary: string };
  maxSelected: number;
  maxRounds?: number;
}): string {
  const lines: string[] = [
    "[WATCH]",
    `Current scope: ${params.scope}`,
  ];

  if (typeof params.maxRounds === "number" && params.maxRounds > 0) {
    lines.push(
      `- Round budget: ${params.maxRounds} rounds total (final round returns JSON with no tool calls). Batch queries in \`memory_search(queries: [...])\`.`,
    );
  }

  if (params.recentSuccessfulTools.length > 0) {
    lines.push(
      `- Recent tools that ALREADY SUCCEEDED in this turn: ${params.recentSuccessfulTools.join(", ")}. ` +
        `SUPPRESS basic usage instructions or routine how-to docs for these tools; ONLY select critical pitfalls, warnings, or hard redlines!`,
    );
  }

  if (params.failedTool) {
    lines.push(
      `- Trigger: tool '${params.failedTool.name}' just FAILED (${params.failedTool.errorSummary.slice(0, 240)}). ` +
        `Search specifically for known pitfalls, environment quirks, or workarounds for this failure.`,
    );
  }

  if (params.alreadySurfacedIds.length > 0) {
    lines.push(
      `- Already surfaced IDs (exclude these): ${params.alreadySurfacedIds.join(", ")}`,
    );
  }

  lines.push(
    `- Return ONLY strict JSON: {"selected_ids": ["id1", ...]} with at most ${params.maxSelected} IDs (or {"selected_ids": []} if nothing new is needed). Every ID MUST come verbatim from a \`memory_search\` response in this [WATCH] turn.`,
  );

  return lines.join("\n");
}

/**
 * Run one non-blocking Read Watcher pass (shared-prefix Fork OR persistent Parallel Shadow)
 * bound to the active Turn's AbortSignal.
 * Only IDs actually returned by `memory_search` during THIS pass survive whitelist validation;
 * the adapter renders those original `MemoryRecord` objects verbatim (DESIGN.md §4.2).
 */
export async function runForkReadWatcher(
  params: ReadWatcherParams,
): Promise<ReadWatcherResult | null> {
  const surfacedSet = new Set(params.alreadySurfacedIds);
  const returnedBySearch = new Map<string, MemoryRecord>();

  const executeTool = async (
    toolName: string,
    args: unknown,
    _callId: string,
    signal: AbortSignal,
  ) => {
    const res = await executeLiteMemForkTool({
      role: "fork_read_watcher",
      toolName,
      args,
      client: params.client,
      defaultScope: params.scope,
      sessionId: params.sessionId,
      defaultExcludeIds: params.alreadySurfacedIds,
      signal,
    });
    if (!res.ok) {
      return { ok: false, output: { error: "TOOL_DENIED", message: res.error } };
    }
    if (toolName === "memory_search" && res.value && typeof res.value === "object") {
      const sr = res.value as SearchResponse;
      if (Array.isArray(sr.results)) {
        for (const item of sr.results) {
          if (item?.memory?.id) {
            returnedBySearch.set(item.memory.id, item.memory);
          }
        }
      }
    }
    return { ok: true, output: res.value };
  };

  let loopResult: ForkLoopResult;

  if (params.sidecarRoute?.mode === "parallel_shadow" && params.shadowSession) {
    const instruction = buildShadowWatchInstruction({
      scope: params.scope,
      alreadySurfacedIds: params.alreadySurfacedIds,
      recentSuccessfulTools: params.recentSuccessfulTools,
      failedTool: params.failedTool,
      maxSelected: params.maxSelected,
      maxRounds: params.maxRounds,
    });
    const shadowResult = await params.shadowSession.runWatchTurn({
      llm: params.llm,
      route: params.sidecarRoute,
      mainMessages: params.prefixMessages,
      expectedGeneration: params.expectedGeneration,
      unextractedCursorIndex: params.unextractedCursorIndex,
      instruction,
      maxRounds: params.maxRounds,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      executeTool,
    });
    if (shadowResult.skipped) {
      return null;
    }
    loopResult = shadowResult;
  } else {
    const prompt = buildReadWatcherPrompt({
      scope: params.scope,
      alreadySurfacedIds: params.alreadySurfacedIds,
      recentSuccessfulTools: params.recentSuccessfulTools,
      failedTool: params.failedTool,
      maxSelected: params.maxSelected,
      maxRounds: params.maxRounds,
    });

    loopResult = await runForkLlmLoop({
      llm: params.llm,
      snapshot: params.snapshot,
      prefixMessages: params.prefixMessages,
      forkPrompt: prompt,
      purpose: "litemem-fork-read-watcher",
      maxRounds: params.maxRounds,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
      executeTool,
    });
  }

  if (loopResult.aborted || params.signal.aborted || !loopResult.completed) {
    return null;
  }

  const rawIds = parseSelectedIdsJson(loopResult.finalText);
  const selectedIds: string[] = [];
  const rejectedIds: string[] = [];
  const memories: MemoryRecord[] = [];

  for (const id of rawIds) {
    if (selectedIds.length >= params.maxSelected) break;
    const record = returnedBySearch.get(id);
    if (!record || surfacedSet.has(id)) {
      rejectedIds.push(id);
      continue;
    }
    selectedIds.push(id);
    memories.push(record);
  }

  return {
    turnEpoch: params.turnEpoch,
    selectedIds,
    rejectedIds,
    memories,
    toolCallsExecuted: loopResult.toolCallsExecuted,
  };
}
