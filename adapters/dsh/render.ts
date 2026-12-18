import { randomUUID } from "node:crypto";
import {
  LITEMEM_MESSAGE_SOURCE_KIND,
  type BootstrapResponse,
  type DshContentBlock,
  type DshMessage,
  type MemoryRecord,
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
    sections.push("## Workspace Memory Title Map (call memory_search for details)");
    for (const item of bootstrap.title_map) {
      const age = formatRelativeAge(item.updated_at, nowMs);
      const sessionPart =
        typeof item.source_session === "string" && item.source_session.trim().length > 0
          ? `, source_session=${item.source_session.trim()}`
          : "";
      const whenSuffix = item.applies_when.trim() ? ` — when: ${item.applies_when.trim()}` : "";
      sections.push(`- [${item.kind}] (${item.id}, ${age.label}${sessionPart}) ${item.title}${whenSuffix}`);
    }
  }

  sections.push("</litemem-bootstrap>");
  return sections.join("\n");
}

/**
 * Render a list of verbatim memories from `/v1/recall` or Fork Read Watcher.
 */
export function renderRecallBlock(
  memories: readonly MemoryRecord[],
  source: "recall" | "fork-watcher",
  nowMs: number = Date.now(),
): string | null {
  if (memories.length === 0) return null;
  const header =
    source === "fork-watcher"
      ? `<litemem-recall source="fork-watcher">`
      : `<litemem-recall source="recall">`;
  const body = memories.map((m) => renderMemoryVerbatim(m, nowMs)).join("\n");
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

/**
 * Derive `already_surfaced` memory IDs LIVE from the current active `messages[]`
 * purely via rendered `<litemem-memory id="...">` tags (DESIGN.md §4.2).
 * Because compaction removes shadowed messages from `messages[]`, surfaced IDs
 * reset automatically after compaction with zero stale side tables, and plain
 * title_map bullets in `<litemem-bootstrap>` are never marked as surfaced.
 */
export function extractAlreadySurfacedIds(messages: readonly DshMessage[]): string[] {
  const seen = new Set<string>();
  for (const msg of messages) {
    const text = messageText(msg);
    if (!text) continue;

    MEMORY_ID_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MEMORY_ID_RE.exec(text)) !== null) {
      const id = (m[1] ?? "").trim();
      if (id.length > 0) seen.add(id);
    }
  }
  return [...seen];
}
