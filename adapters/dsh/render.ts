import { randomUUID } from "node:crypto";
import {
  LITEMEM_MESSAGE_SOURCE_KIND,
  type BootstrapResponse,
  type DshContentBlock,
  type DshMessage,
  type MemoryRecord,
  type SearchResultItem,
} from "./types.ts";

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

/**
 * Construct an immutable DSH-compatible user message carrying LiteMem context.
 * Matches `@deepseek-ai/dsh-llm` `createUserMessage` runtime contract without
 * requiring a hard runtime dependency on DSH internal packages.
 */
export function createAdapterUserMessage(
  text: string,
  form: "instructions" | "recall" | "notice" = "recall",
  extraSource: Record<string, unknown> = {},
): DshMessage {
  const source: Record<string, unknown> = {
    kind: LITEMEM_MESSAGE_SOURCE_KIND,
    plugin: "@litemem/dsh-adapter",
    form,
    ...extraSource,
  };
  return deepFreeze(
    structuredClone({
      id: randomUUID(),
      role: "user" as const,
      content: [{ type: "text" as const, text }],
      source,
    }),
  );
}

/** Pure position marker for DSH Fork Write Extractor incremental windows. */
export function writerBoundary(): DshMessage {
  const id = randomUUID();
  const shortId = id.slice(0, 8);
  return deepFreeze({
    id,
    role: "user" as const,
    source: {
      kind: LITEMEM_MESSAGE_SOURCE_KIND,
      plugin: "@litemem/dsh-adapter",
      form: "notice",
      stage: "checkpoint",
      summary: `Checkpoint ${shortId}`,
    },
    content: [{ type: "text" as const, text: `<litemem-checkpoint id="${shortId}" />` }],
  });
}

export function writerBoundaryId(message: DshMessage | undefined): string | undefined {
  if (!message?.id || message.role !== "user") return;
  if (message.source?.kind !== LITEMEM_MESSAGE_SOURCE_KIND || message.source.stage !== "checkpoint") return;
  const shortId = message.id.slice(0, 8);
  return messageText(message) === `<litemem-checkpoint id="${shortId}" />` ? shortId : undefined;
}

/** Construct an immutable DSH-compatible assistant message for private Fork loops. */
export function createAdapterAssistantMessage(
  content: readonly DshContentBlock[],
  provider: string,
  model: string,
  replayState?: unknown,
): DshMessage {
  const source: Record<string, unknown> = {
    kind: "model",
    provider,
    model,
    ...(replayState !== undefined ? { replayState } : {}),
  };
  return deepFreeze(
    structuredClone({
      id: randomUUID(),
      role: "assistant" as const,
      content: [...content],
      source,
    }),
  );
}

/** Construct an immutable DSH-compatible tool result message for private Fork loops. */
export function createAdapterToolResultMessage(
  callId: string,
  text: string,
  isError: boolean,
): DshMessage {
  return deepFreeze(
    structuredClone({
      id: randomUUID(),
      role: "tool" as const,
      toolCallId: callId,
      callId,
      isError,
      content: [{ type: "text" as const, text }],
      source: {
        kind: "tool",
        callId,
      },
    }),
  );
}

/**
 * Compute human-readable relative age (`today` / `yesterday` / `N days ago`)
 * and whether the memory exceeds the 1-day staleness threshold (> 24h).
 */
export function formatRelativeAge(
  timestampMs: number,
  nowMs: number = Date.now(),
): { label: string; ageDays: number; olderThanOneDay: boolean } {
  const safeTs = Number.isFinite(timestampMs) && timestampMs > 0 ? timestampMs : nowMs;
  const deltaMs = Math.max(0, nowMs - safeTs);
  const ageDays = Math.floor(deltaMs / MS_PER_DAY);
  const olderThanOneDay = deltaMs > MS_PER_DAY;
  if (ageDays <= 0) {
    return { label: "today", ageDays: 0, olderThanOneDay: false };
  }
  if (ageDays === 1) {
    return { label: "yesterday", ageDays: 1, olderThanOneDay };
  }
  return { label: `${ageDays} days ago`, ageDays, olderThanOneDay: true };
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Render a single MemoryRecord verbatim per DESIGN.md §4.2:
 * - Always outputs exact stored title, applies_when, and content (never paraphrased).
 * - Exposes `source_session` when present so the model can trace memory provenance.
 * - For `experience` and `fact`: annotates human-readable relative age (`today` /
 *   `yesterday` / `N days ago`) and appends a drift verification warning when
 *   last confirmed > 1 day ago.
 * - For `preference`: never adds a staleness warning.
 */
export function renderMemoryVerbatim(
  memory: MemoryRecord,
  nowMs: number = Date.now(),
): string {
  const confirmedAt = memory.last_confirmed_at || memory.updated_at || memory.created_at;
  const sourceSession = memory.source_session.trim();
  const sessionAttr =
    sourceSession.length > 0 ? ` source_session="${escapeXmlAttr(sourceSession)}"` : "";
  const lines: string[] = [];

  if (memory.kind === "preference") {
    lines.push(
      `<litemem-memory id="${escapeXmlAttr(memory.id)}" kind="preference" scope="${escapeXmlAttr(memory.scope)}"${sessionAttr}>`,
    );
    lines.push(`Title: ${memory.title}`);
    if (memory.applies_when.trim().length > 0) {
      lines.push(`Applies when: ${memory.applies_when}`);
    }
    lines.push(memory.content);
    lines.push("</litemem-memory>");
    return lines.join("\n");
  }

  if (memory.kind === "skill") {
    lines.push(
      `<litemem-memory id="${escapeXmlAttr(memory.id)}" kind="skill" scope="${escapeXmlAttr(memory.scope)}" content_mode="full"${sessionAttr}>`,
    );
    lines.push(`Title: ${memory.title}`);
    if (memory.applies_when.trim().length > 0) {
      lines.push(`Applies when: ${memory.applies_when}`);
    }
    lines.push(memory.content);
    lines.push("</litemem-memory>");
    return lines.join("\n");
  }

  const age = formatRelativeAge(confirmedAt, nowMs);
  lines.push(
    `<litemem-memory id="${escapeXmlAttr(memory.id)}" kind="${escapeXmlAttr(memory.kind)}" scope="${escapeXmlAttr(memory.scope)}" age="${age.label}"${sessionAttr}>`,
  );
  lines.push(`Title: ${memory.title}`);
  if (memory.applies_when.trim().length > 0) {
    lines.push(`Applies when: ${memory.applies_when}`);
  }
  lines.push(memory.content);
  if (age.olderThanOneDay) {
    lines.push(
      `[Staleness notice: last confirmed ${age.label}; verify against current files, commands, or runtime state before relying on it.]`,
    );
  }
  lines.push("</litemem-memory>");
  return lines.join("\n");
}

const MAX_RENDERED_SKILL_SECTIONS = 20;
const MAX_RENDERED_SECTION_HEADING_CHARS = 120;
const MAX_RENDERED_TOTAL_SECTIONS_CHARS = 600;
const MAX_RENDERED_SKILL_PREVIEW_CHARS = 320;

function boundSingleText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 3) return trimmed.slice(0, Math.max(0, maxChars));
  const budget = maxChars - 3;
  const slice = trimmed.slice(0, budget);
  const minCut = Math.floor(budget * 0.75);
  const cut = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  const end = cut >= minCut ? cut : budget;
  return `${trimmed.slice(0, end).trimEnd()}...`;
}

function boundSummarySections(sections: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let totalChars = 0;
  for (const raw of sections) {
    if (typeof raw !== "string") continue;
    const bounded = boundSingleText(raw, MAX_RENDERED_SECTION_HEADING_CHARS);
    if (bounded.length === 0 || seen.has(bounded)) continue;
    if (totalChars + bounded.length > MAX_RENDERED_TOTAL_SECTIONS_CHARS) break;
    seen.add(bounded);
    out.push(bounded);
    totalChars += bounded.length;
    if (out.length >= MAX_RENDERED_SKILL_SECTIONS) break;
  }
  return out;
}

/**
 * Render a compact summary card for a long `kind="skill"` hit during fast `/v1/recall`.
 * Uses `<litemem-skill-summary>` (NOT `<litemem-memory>`) so Read Watcher can still
 * hydrate and inject the full body if needed, while fast Recall never repeats the hint.
 * Defensively bounds section headings (`<= 120` chars each, `<= 600` chars total) and
 * preview text (`<= 320` chars) so multi-KB headings/bodies can never leak into fast Recall.
 */
export function renderSkillSummary(item: SearchResultItem): string {
  const memory = item.memory;
  const sourceSession = memory.source_session.trim();
  const sessionAttr =
    sourceSession.length > 0 ? ` source_session="${escapeXmlAttr(sourceSession)}"` : "";
  const charsAttr =
    typeof item.total_chars === "number" && Number.isFinite(item.total_chars)
      ? ` total_chars="${Math.floor(item.total_chars)}"`
      : "";
  const lines: string[] = [
    `<litemem-skill-summary id="${escapeXmlAttr(memory.id)}" kind="skill" scope="${escapeXmlAttr(memory.scope)}" content_mode="summary"${charsAttr}${sessionAttr}>`,
    `Title: ${memory.title}`,
  ];
  if (memory.applies_when.trim().length > 0) {
    lines.push(`Applies when: ${memory.applies_when}`);
  }
  if (Array.isArray(item.sections) && item.sections.length > 0) {
    const boundedSections = boundSummarySections(item.sections);
    if (boundedSections.length > 0) {
      lines.push(`Sections: ${boundedSections.join(" | ")}`);
    }
  }
  const boundedPreview = boundSingleText(memory.content, MAX_RENDERED_SKILL_PREVIEW_CHARS);
  if (boundedPreview.length > 0) {
    lines.push(boundedPreview);
  }
  lines.push(`Call memory_get("${memory.id}") to load full skill instructions.`);
  lines.push("</litemem-skill-summary>");
  return lines.join("\n");
}

/**
 * Render `/v1/bootstrap` payload into a deterministic `<litemem-bootstrap>` block.
 * Each fully rendered preference carries its own `<litemem-memory id="...">` tag;
 * one-line `title_map` entries are rendered as plain bullets (not `<litemem-memory>`
 * tags) so recall or Fork Read Watcher can still surface their full bodies when relevant.
 */
export function renderBootstrapBlock(
  bootstrap: BootstrapResponse,
  nowMs: number = Date.now(),
): string | null {
  if (bootstrap.preferences.length === 0 && bootstrap.title_map.length === 0) {
    return null;
  }

  const sections: string[] = [
    `<litemem-bootstrap scope="${escapeXmlAttr(bootstrap.scope)}">`,
  ];

  if (bootstrap.preferences.length > 0) {
    sections.push("## Active Preferences");
    for (const pref of bootstrap.preferences) {
      sections.push(renderMemoryVerbatim(pref, nowMs));
    }
  }

  if (bootstrap.title_map.length > 0) {
    sections.push(
      "## Workspace Memory Title Map (call memory_get(id) for skills or memory_search for details)",
    );
    for (const item of bootstrap.title_map) {
      const age = formatRelativeAge(item.updated_at, nowMs);
      const sessionPart =
        typeof item.source_session === "string" && item.source_session.trim().length > 0
          ? `, source_session=${item.source_session.trim()}`
          : "";
      const whenSuffix = item.applies_when.trim() ? ` — when: ${item.applies_when.trim()}` : "";
      const idToken = item.kind === "skill" ? `id=${item.id}` : item.id;
      sections.push(`- [${item.kind}] (${idToken}, ${age.label}${sessionPart}) ${item.title}${whenSuffix}`);
    }
  }

  sections.push("</litemem-bootstrap>");
  return sections.join("\n");
}

function isSearchResultItem(item: MemoryRecord | SearchResultItem): item is SearchResultItem {
  return (
    typeof item === "object" &&
    item !== null &&
    "memory" in item &&
    typeof (item as SearchResultItem).memory === "object" &&
    (item as SearchResultItem).memory !== null
  );
}

/**
 * Render a list of memories (or projected SearchResultItems) from `/v1/recall` or Fork Read Watcher.
 * - Fast `recall`: renders `kind="skill"` with `content_mode="summary"` as compact `<litemem-skill-summary>`
 *   (never dumping multi-KB skill bodies in fast recall).
 * - `fork-watcher`: always renders full `<litemem-memory ...>` verbatim (with hydrated full skill bodies).
 */
export function renderRecallBlock(
  items: readonly (MemoryRecord | SearchResultItem)[],
  source: "recall" | "fork-watcher",
  nowMs: number = Date.now(),
): string | null {
  if (items.length === 0) return null;
  const header =
    source === "fork-watcher"
      ? `<litemem-recall source="fork-watcher">`
      : `<litemem-recall source="recall">`;
  const body = items
    .map((entry) => {
      if (isSearchResultItem(entry)) {
        if (
          source === "recall" &&
          entry.memory.kind === "skill" &&
          entry.content_mode === "summary"
        ) {
          return renderSkillSummary(entry);
        }
        return renderMemoryVerbatim(entry.memory, nowMs);
      }
      return renderMemoryVerbatim(entry, nowMs);
    })
    .join("\n");
  return `${header}\n${body}\n</litemem-recall>`;
}

/** Extract plain text concatenated across all text blocks in a DSH message. */
export function messageText(message: DshMessage): string {
  if (!Array.isArray(message.content)) return "";
  const parts: string[] = [];
  for (const block of message.content) {
    if (block && block.type === "text" && typeof block["text"] === "string") {
      parts.push(block["text"]);
    }
  }
  return parts.join("\n");
}

/**
 * Check whether a user message represents a genuine human prompt (not a synthetic
 * LiteMem or other plugin-injected context message).
 */
export function isHumanUserMessage(message: DshMessage): boolean {
  if (message.role !== "user") return false;
  const kind = message.source?.["kind"];
  if (kind === undefined) return true;
  return kind === "user";
}

/** Extract the combined human prompt text from a pre-step message batch. */
export function extractHumanPromptText(messages: readonly DshMessage[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    if (!isHumanUserMessage(msg)) continue;
    const text = messageText(msg).trim();
    if (text.length > 0) parts.push(text);
  }
  return parts.join("\n\n").trim();
}

const MEMORY_ID_RE = /<litemem-memory\b[^>]*\bid="([^"]+)"/gu;
const SKILL_SUMMARY_ID_RE = /<litemem-skill-summary\b[^>]*\bid="([^"]+)"/gu;

function extractMemoryGetResultId(
  msg: DshMessage,
  knownMemoryGetCallIds: ReadonlySet<string>,
): string | null {
  if (msg.role !== "tool" || msg.isError) return null;
  const callId =
    (typeof msg.toolCallId === "string" && msg.toolCallId.trim()) ||
    (typeof msg.callId === "string" && msg.callId.trim()) ||
    (typeof msg.source?.["callId"] === "string" && (msg.source["callId"] as string).trim()) ||
    "";
  const explicitSourceName =
    (typeof msg.source?.["name"] === "string" && msg.source["name"]) ||
    (typeof msg.source?.["toolName"] === "string" && msg.source["toolName"]) ||
    "";
  const matchedByCall =
    (callId.length > 0 && knownMemoryGetCallIds.has(callId)) ||
    explicitSourceName === "memory_get";

  const rawText = messageText(msg).trim();
  if (!rawText || rawText[0] !== "{") return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const mem = rec["memory"];
  if (!mem || typeof mem !== "object" || Array.isArray(mem)) return null;
  const memObj = mem as Record<string, unknown>;
  if (typeof memObj["id"] !== "string" || typeof memObj["content"] !== "string") return null;
  if (typeof memObj["status"] === "string" && memObj["status"] !== "active") return null;
  const id = memObj["id"].trim();
  if (id.length === 0) return null;

  if (matchedByCall) {
    return rec["found"] === false ? null : id;
  }
  // Fallback when tool message is inspected in isolation without preceding assistant tool-call:
  // require exact `memory_get` output shape (`found: true`, no `status`/`results`).
  if (rec["found"] === true && !("status" in rec) && !("results" in rec)) {
    return id;
  }
  return null;
}

/**
 * Derive separated surfaced ID sets LIVE from active `messages[]`:
 * - `fullSurfacedIds`: IDs whose FULL body is already present (`<litemem-memory id="...">` from
 *   Bootstrap/Recall/Watcher OR successful `memory_get` tool result).
 * - `hintedSkillIds`: IDs hinted only as `<litemem-skill-summary id="...">` in fast Recall.
 * Compaction automatically resets both sets because both derive live from active messages.
 */
export function extractSurfacedMemoryIds(messages: readonly DshMessage[]): {
  fullSurfacedIds: string[];
  hintedSkillIds: string[];
} {
  const fullSeen = new Set<string>();
  const hintSeen = new Set<string>();
  const memoryGetCallIds = new Set<string>();

  for (const msg of messages) {
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== "object") continue;
        if (
          (block.type === "tool-call" || block.type === "tool_use") &&
          block["name"] === "memory_get" &&
          typeof block["id"] === "string" &&
          block["id"].trim().length > 0
        ) {
          memoryGetCallIds.add(block["id"].trim());
        }
      }
    }
  }

  for (const msg of messages) {
    if (msg.role === "tool") {
      const gotId = extractMemoryGetResultId(msg, memoryGetCallIds);
      if (gotId) fullSeen.add(gotId);
      continue;
    }

    const text = messageText(msg);
    if (!text) continue;

    MEMORY_ID_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MEMORY_ID_RE.exec(text)) !== null) {
      const id = (m[1] ?? "").trim();
      if (id.length > 0) fullSeen.add(id);
    }

    SKILL_SUMMARY_ID_RE.lastIndex = 0;
    let sm: RegExpExecArray | null;
    while ((sm = SKILL_SUMMARY_ID_RE.exec(text)) !== null) {
      const id = (sm[1] ?? "").trim();
      if (id.length > 0) hintSeen.add(id);
    }
  }

  return {
    fullSurfacedIds: [...fullSeen],
    hintedSkillIds: [...hintSeen],
  };
}

/**
 * Derive `already_surfaced` FULL-BODY memory IDs LIVE from the current active `messages[]`
 * via `<litemem-memory id="...">` tags and successful `memory_get` tool results (DESIGN.md §4.2).
 * Does NOT include `<litemem-skill-summary>` hints or `title_map` bullets so Read Watcher can
 * still hydrate and inject the full skill body when confirmed relevant.
 */
export function extractAlreadySurfacedIds(messages: readonly DshMessage[]): string[] {
  return extractSurfacedMemoryIds(messages).fullSurfacedIds;
}

/**
 * Derive skill IDs already hinted via `<litemem-skill-summary id="...">` in active `messages[]`.
 * Fast Recall excludes `union(fullSurfacedIds, hintedSkillIds)` so summary hints never repeat.
 */
export function extractSkillHintIds(messages: readonly DshMessage[]): string[] {
  return extractSurfacedMemoryIds(messages).hintedSkillIds;
}
