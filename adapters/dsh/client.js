/**
 * Zero-build DSH Web UI plugin for LiteMem (`@local/dsh-litemem-memory`).
 *
 * Mounted into:
 * - `conversation.chat.turnTail` — completed-turn memory activity pill
 *   ("记忆活动" / "Memory activity") with inline Edit/Delete CRUD and 0 KV-cache impact.
 * - `conversation.input.dock` — live mid-turn memory activity capsule
 *   ("本轮记忆活动（进行中）" / "Memory activity (live)") streaming real-time
 *   reads/writes while the latest turn is open, handing off seamlessly to
 *   `conversation.chat.turnTail` on turn close with zero duplicates.
 *
 * - Reads: parsed directly from `useChat` snapshot nodes for `turn.turn`
 *   (exact `<litemem-bootstrap>`, `<litemem-recall source="recall|fork-watcher">`,
 *   `memory_search`, and `memory_get` tool results), enriched/backed by Host turn activity.
 * - Writes: fetched from `GET /api/local/litemem-memory/session-activity?sessionId=<id>`
 *   (live per-turn Write Extractor mutations + `/v1/revisions` cold fallback)
 *   invalidated in real time via a ref-counted per-session SSE stream.
 * - Inline CRUD: `GET` / `PATCH` / `DELETE /api/local/litemem-memory/memory`
 *   with optimistic `expected_updated_at` CAS and 0 LLM conversation mutation.
 */
(function registerLiteMemWebClient() {
  if (
    typeof window === "undefined" ||
    !window.__ModuleLoader__ ||
    typeof window.__ModuleLoader__.load !== "function"
  ) {
    return;
  }

  window.__ModuleLoader__.load({
    id: "@local/dsh-litemem-memory",
    factory(require) {
      const React = require("react");
      const h = React.createElement;

      const PLUGIN_ID = "litemem-memory-turn-tail";
      const DOCK_PLUGIN_ID = "litemem-memory-running-dock";
      const STYLE_ELEMENT_ID = "dsh-litemem-memory-styles";
      const ACTIVITY_ENDPOINT = "/api/local/litemem-memory/session-activity";
      const ACTIVITY_STREAM_ENDPOINT = "/api/local/litemem-memory/session-activity/stream";
      const MEMORY_ITEM_ENDPOINT = "/api/local/litemem-memory/memory";
      const FETCH_COOLDOWN_MS = 400;
      const EXPAND_STALE_MS = 2000;
      const SAVED_NOTICE_MS = 2500;

      const CSS = `
.litemem-session-mode { display: flex; flex: none; }
.litemem-mode-trigger {
  --mode-accent: var(--dsw-alias-state-success-primary, #15956a);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid color-mix(in srgb, var(--mode-accent) 32%, transparent);
  border-radius: 14px;
  background: color-mix(in srgb, var(--mode-accent) 10%, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}
.litemem-mode-trigger[data-read-only="true"] { --mode-accent: #d48a13; }
.litemem-mode-trigger::before {
  content: "";
  width: 7px;
  height: 7px;
  background: var(--mode-accent);
  border-radius: 50%;
}
.litemem-mode-trigger:is(:hover, :focus-visible), .litemem-session-mode:has(:popover-open) .litemem-mode-trigger {
  background: color-mix(in srgb, var(--mode-accent) 19%, transparent);
}
@media (max-width: 480px) {
  .litemem-mode-trigger { padding: 0 6px; gap: 4px; }
}
.litemem-mode-panel {
  position: fixed;
  inset: 48px auto auto 16px;
  top: calc(anchor(bottom, 42px) + 6px);
  left: clamp(12px, anchor(left, 16px), max(12px, 100vw - 264px));
  box-sizing: border-box;
  width: min(252px, 100vw - 24px);
  max-height: calc(100dvh - 72px);
  margin: 0;
  padding: 14px;
  border: 1px solid var(--dsw-alias-border-l1, #8883);
  border-radius: 14px;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-specific-menu, Canvas);
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  box-shadow: var(--dsw-elevation-prominent, 0 6px 24px #0002);
  font-size: 13px;
  line-height: 1.5;
}
.litemem-mode-panel p { margin: 6px 0 0; color: var(--dsw-alias-label-secondary, inherit); }
.litemem-mode-panel button {
  width: 100%;
  margin-top: 12px;
  padding: 6px;
  font: inherit;
  color: inherit;
  border: 0;
  border-radius: 8px;
  background: var(--dsw-alias-interactive-bg-hover, #8882);
  cursor: pointer;
}
.litemem-mode-panel button:hover { background: color-mix(in srgb, currentColor 14%, transparent); }
.litemem-mode-panel button:disabled { opacity: .6; cursor: wait; }

/* ---- LiteMem per-turn memory activity (conversation.chat.turnTail) ------ */
.litemem-tail {
  display: block;
  margin: 2px 0 4px;
  font-size: 12px;
  line-height: 18px;
}
.litemem-tail-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 1px 8px;
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary, #8b949e);
  background: transparent;
  border: 0;
  border-radius: 999px;
  cursor: pointer;
  font-variant-numeric: tabular-nums;
}
.litemem-tail-trigger svg {
  flex: none;
  width: 12px;
  height: 12px;
}
.litemem-tail-trigger:hover,
.litemem-tail-trigger-open {
  color: var(--dsw-alias-label-secondary, #57606a);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
}
.litemem-tail-caret {
  color: var(--dsw-alias-label-caption, #9ca3af);
}
.litemem-tail-card {
  box-sizing: border-box;
  width: 100%;
  max-width: 620px;
  margin-top: 6px;
  padding: 12px;
  max-height: min(70vh, 720px);
  overflow: auto;
  color: var(--dsw-alias-label-secondary, #57606a);
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  border-radius: var(--dsw-radius-lg, 12px);
  text-align: left;
}
.litemem-tail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 4px;
}
.litemem-tail-heading {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--dsw-alias-label-primary, #1f2328);
  font-weight: 500;
  font-size: 13px;
}
.litemem-tail-head-actions {
  display: inline-flex;
  gap: 2px;
}
.litemem-tail-icon-btn {
  width: 24px;
  height: 24px;
  padding: 0;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  color: var(--dsw-alias-label-secondary, #57606a);
  background: transparent;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
}
.litemem-tail-icon-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
}
.litemem-tail-icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.litemem-tail-section {
  margin-top: 6px;
}
.litemem-tail-section + .litemem-tail-section {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.2));
}
.litemem-tail-section-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 2px 2px 4px;
  color: var(--dsw-alias-label-primary, #1f2328);
  font-weight: 600;
  font-size: 12px;
}
.litemem-tail-section-count {
  color: var(--dsw-alias-label-tertiary, #8b949e);
  font-weight: 400;
  font-variant-numeric: tabular-nums;
}
.litemem-tail-item {
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  border-radius: var(--dsw-radius-md, 8px);
  overflow: hidden;
  margin-bottom: 4px;
}
.litemem-tail-item-open {
  border-color: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.4));
}
.litemem-tail-row {
  box-sizing: border-box;
  display: block;
  width: 100%;
  padding: 5px 8px;
  font: inherit;
  text-align: left;
  color: inherit;
  background: transparent;
  border: 0;
  cursor: pointer;
}
.litemem-tail-row:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
}
.litemem-tail-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.litemem-tail-title {
  flex: 1;
  min-width: 0;
  color: var(--dsw-alias-label-primary, #1f2328);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.litemem-tail-score {
  flex: none;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #8b949e);
  font-variant-numeric: tabular-nums;
}
.litemem-tail-meta-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 3px;
}
.litemem-tail-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  font-size: 10px;
  line-height: 15px;
  border-radius: var(--dsw-radius-sm, 5px);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  color: var(--dsw-alias-label-tertiary, #8b949e);
  white-space: nowrap;
}
.litemem-tail-badge-source {
  color: var(--dsw-alias-label-secondary, #57606a);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08));
}
.litemem-tail-badge-create {
  color: var(--dsw-alias-state-success-primary, #3fb950);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 40%, transparent);
}
.litemem-tail-badge-update {
  color: var(--dsw-alias-state-warn-primary, #d29922);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 40%, transparent);
}
.litemem-tail-badge-supersede {
  color: var(--dsw-alias-state-business-primary, #58a6ff);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 40%, transparent);
}
.litemem-tail-badge-delete {
  color: var(--dsw-alias-state-error-primary, #f85149);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f85149) 40%, transparent);
}
.litemem-tail-preview {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  margin-top: 2px;
  color: var(--dsw-alias-label-tertiary, #8b949e);
  font-size: 11px;
  line-height: 1.45;
}
.litemem-tail-detail {
  padding: 0 8px 8px;
}
.litemem-tail-kv {
  margin: 0 0 4px;
  color: var(--dsw-alias-label-tertiary, #8b949e);
  font-size: 11px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.litemem-tail-kv strong {
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.litemem-tail-detail pre {
  margin: 4px 0 0;
  max-height: 260px;
  overflow: auto;
  padding: 6px 8px;
  background: var(--dsw-alias-markdown-code-block, rgba(127, 127, 127, 0.08));
  border-radius: var(--dsw-radius-sm, 6px);
  font: inherit;
  font-size: 11px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, #57606a);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.litemem-tail-empty-content {
  margin: 4px 0 0;
  color: var(--dsw-alias-label-caption, #9ca3af);
  font-size: 11px;
}
.litemem-tail-item-deleted {
  opacity: 0.68;
}
.litemem-tail-item-deleted .litemem-tail-title {
  text-decoration: line-through;
  color: var(--dsw-alias-label-tertiary, #8b949e);
}
.litemem-tail-badge-pinned {
  color: var(--dsw-alias-state-warn-primary, #d29922);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 40%, transparent);
}
.litemem-tail-badge-deleted {
  color: var(--dsw-alias-state-error-primary, #f85149);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f85149) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f85149) 8%, transparent);
}
.litemem-tail-badge-superseded {
  color: var(--dsw-alias-state-business-primary, #58a6ff);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 45%, transparent);
}
.litemem-tail-badge-reminder-reviewing {
  color: var(--dsw-alias-state-business-primary, #58a6ff);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 10%, transparent);
}
.litemem-tail-badge-reminder-passed {
  color: var(--dsw-alias-state-success-primary, #2da44e);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #2da44e) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #2da44e) 10%, transparent);
}
.litemem-tail-badge-reminder-continued {
  color: var(--dsw-alias-state-warn-primary, #d29922);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 10%, transparent);
}
.litemem-tail-badge-reminder-fallback {
  color: var(--dsw-alias-label-secondary, #57606a);
  border-color: var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
}
.litemem-tail-detail-bar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}
.litemem-tail-detail-meta {
  flex: 1;
  min-width: 0;
}
.litemem-tail-row-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.litemem-tail-action-btn {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, #57606a);
  background: transparent;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.28));
  border-radius: var(--dsw-radius-sm, 6px);
  cursor: pointer;
}
.litemem-tail-action-btn:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary, #1f2328);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
  border-color: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.45));
}
.litemem-tail-action-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.litemem-tail-action-btn-primary {
  color: var(--dsw-alias-state-business-primary, #58a6ff);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 50%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 10%, transparent);
}
.litemem-tail-action-btn-primary:hover:not(:disabled) {
  color: var(--dsw-alias-state-business-primary, #58a6ff);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 18%, transparent);
}
.litemem-tail-action-btn-danger {
  color: var(--dsw-alias-state-error-primary, #f85149);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f85149) 40%, transparent);
}
.litemem-tail-action-btn-danger:hover:not(:disabled) {
  color: var(--dsw-alias-state-error-primary, #f85149);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f85149) 12%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f85149) 55%, transparent);
}
.litemem-tail-saved-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  font-size: 10px;
  line-height: 15px;
  border-radius: var(--dsw-radius-sm, 5px);
  color: var(--dsw-alias-state-success-primary, #3fb950);
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 10%, transparent);
}
.litemem-tail-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  margin: 6px 0;
  padding: 6px 8px;
  font-size: 11px;
  line-height: 1.45;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  background: var(--dsw-alias-markdown-code-block, rgba(127, 127, 127, 0.08));
  color: var(--dsw-alias-label-secondary, #57606a);
}
.litemem-tail-banner-warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 10%, transparent);
  color: var(--dsw-alias-label-primary, #1f2328);
}
.litemem-tail-banner-error {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f85149) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f85149) 10%, transparent);
  color: var(--dsw-alias-state-error-primary, #f85149);
}
.litemem-tail-banner-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.litemem-tail-editor {
  margin-top: 6px;
  padding: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.35));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-markdown-code-block, rgba(127, 127, 127, 0.05));
}
.litemem-tail-editor-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  margin-top: 6px;
}
.litemem-tail-field {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 6px;
}
.litemem-tail-field:first-child,
.litemem-tail-editor-grid .litemem-tail-field {
  margin-top: 0;
}
.litemem-tail-field-label {
  font-size: 10px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary, #8b949e);
}
.litemem-tail-input,
.litemem-tail-select,
.litemem-tail-textarea {
  box-sizing: border-box;
  width: 100%;
  padding: 4px 6px;
  font: inherit;
  font-size: 11px;
  line-height: 1.45;
  color: var(--dsw-alias-label-primary, #1f2328);
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.38));
  border-radius: var(--dsw-radius-sm, 5px);
}
.litemem-tail-textarea {
  min-height: 76px;
  resize: vertical;
  white-space: pre-wrap;
}
.litemem-tail-editor-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
}
.litemem-tail-checkbox-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #57606a);
  cursor: pointer;
}
/* ---- LiteMem live mid-turn dock (conversation.input.dock) ---------------- */
.litemem-dock {
  box-sizing: border-box;
  flex: none;
  margin: 0 auto;
  width: calc(
    100% -
    var(--dsh-composer-side-clearance, 0px) * 2 -
    var(--dsh-composer-dock-inset, 0px) * 4
  );
  max-width: calc(
    var(--dsh-composer-card-max-width, 760px) -
    var(--dsh-composer-dock-inset, 0px) * 4
  );
  font-size: 12px;
  line-height: 18px;
}
.litemem-dock-trigger {
  padding: 2px 9px;
  color: var(--dsw-alias-label-secondary, #57606a);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.08)));
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
}
.litemem-dock-trigger:hover,
.litemem-dock-trigger.litemem-tail-trigger-open {
  color: var(--dsw-alias-label-primary, #1f2328);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.14));
  border-color: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.4));
}
.litemem-dock-pulse {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary, #58a6ff);
  animation: litemem-live-pulse 1.6s ease-in-out infinite;
}
@keyframes litemem-live-pulse {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.35;
    transform: scale(0.82);
  }
}
@media (prefers-reduced-motion: reduce) {
  .litemem-dock-pulse {
    animation: none;
  }
}
.litemem-dock-card {
  max-width: 100%;
  max-height: min(45vh, 360px);
  overflow-y: auto;
  overflow-x: hidden;
  box-shadow: var(--dsw-elevation-panel, 0 4px 16px rgba(0, 0, 0, 0.08));
}
`;

      const STRINGS = {
        zh: {
          badgeReadOnly: "记忆只读",
          badgeWritable: "记忆读写",
          modeReadOnly: "LiteMem · 只读",
          modeWritable: "LiteMem · 读写",
          enableWrites: "仅本会话切换为读写",
          enablingWrites: "正在切换…",
          modeFailed: "切换失败，请重试",
          modeHint: "当前只读取记忆。开启后，将从此刻起自动提取并保存到全局记忆。",
          modeEnabled: "本会话可以读取记忆，也可以自动提取和保存新记忆。",
          "pill.readOnly": "记忆活动 · 读 {reads} 条",
          "pill.base": "记忆活动",
          "pill.live.base": "本轮记忆活动（进行中）",
          "pill.writeOnly": "记忆活动 · 写 {writes} 条",
          "pill.both": "记忆活动 · 读 {reads} 条 · 写 {writes} 条",
          "pill.live.readOnly": "本轮记忆活动（进行中）· 读 {reads} 条",
          "pill.live.writeOnly": "本轮记忆活动（进行中）· 写 {writes} 条",
          "pill.live.both": "本轮记忆活动（进行中）· 读 {reads} 条 · 写 {writes} 条",
          "card.title": "本轮记忆活动",
          "card.liveTitle": "本轮记忆活动（进行中）",
          "card.refresh": "刷新记忆状态",
          "card.close": "关闭",
          "section.reads": "本轮读取",
          "section.writes": "本轮写入",
          "section.reminders": "回复前复核",
          "reminder.reviewing": "复核中",
          "reminder.passed": "已通过",
          "reminder.continued": "已退回",
          "reminder.fallback": "已跳过",
          "reminder.title.reviewing": "正在对照上下文记忆复核草稿…",
          "reminder.title.passed": "复核通过，已放行回复",
          "reminder.title.continued": "草稿已退回，等待主代理继续处理",
          "reminder.title.fallback": "复核不可用，已放行原回复",
          "reminder.pill.reviewing": "复核中…",
          "reminder.pill.passed": "复核通过",
          "reminder.pill.continued": "复核退回 {count} 次",
          "reminder.pill.fallback": "复核跳过",
          "source.bootstrap": "Bootstrap",
          "source.bootstrapMap": "Bootstrap · 标题图",
          "source.recall": "Recall",
          "source.fork-watcher": "Read Watcher",
          "source.memory_search": "Search",
          "source.memory_get": "读取",
          "score.vectorHybrid": "向量相似度 {pct}%（BM25 + 向量）",
          "score.vectorOnly": "向量相似度 {pct}%",
          "score.bm25Only": "关键词匹配 (BM25)",
          "action.create": "新增",
          "action.update": "更新",
          "action.supersede": "覆盖",
          "action.delete": "删除",
          "trigger.explicit_tool": "显式更新",
          "trigger.turn_end_throttle": "轮末提取",
          "trigger.idle_timer": "空闲提取",
          "trigger.pre_compact": "压缩前提取",
          "trigger.session_end": "会话结束",
          "trigger.revision": "历史变更",
          "kind.preference": "偏好",
          "kind.experience": "经验",
          "kind.fact": "事实",
          "kind.skill": "技能",
          "field.id": "ID",
          "field.scope": "作用域",
          "field.appliesWhen": "适用条件",
          "field.query": "检索词",
          "field.reason": "变更说明",
          "field.revision": "修订号",
          "detail.titleMapOnly": "仅注入标题地图索引（技能可通过 memory_get 读取完整正文，其他可通过 memory_search 读取）。",
          "detail.noContent": "无正文内容。",
          "badge.pinned": "置顶",
          "badge.summaryOnly": "摘要",
          "badge.deleted": "已删除",
          "badge.superseded": "已覆盖",
          "crud.edit": "编辑",
          "crud.delete": "删除",
          "crud.save": "保存",
          "crud.saving": "保存中…",
          "crud.cancel": "取消",
          "crud.confirmDelete": "确认删除",
          "crud.deleting": "删除中…",
          "crud.deletePrompt": "确认删除这条记忆？删除后会移出检索。",
          "crud.deleteAnyway": "仍要删除",
          "crud.reloadLatest": "加载最新版本",
          "crud.retry": "重试",
          "crud.dismiss": "关闭",
          "crud.loading": "正在加载最新记忆…",
          "crud.saved": "已保存",
          "crud.field.title": "标题",
          "crud.field.kind": "类型",
          "crud.field.scope": "作用域",
          "crud.field.appliesWhen": "适用条件",
          "crud.field.keywords": "关键词",
          "crud.field.pinned": "置顶此记忆",
          "crud.field.content": "正文",
          "crud.validationRequired": "标题、作用域和正文不能为空。",
          "crud.conflictEdit": "该记忆已被并发修改（版本冲突），请加载最新版本后再保存。",
          "crud.conflictDelete": "该记忆已被并发修改（版本冲突），请确认最新版本后再删除。",
          "crud.deadDeleted": "该记忆已删除，无法继续编辑或删除。",
          "crud.deadSuperseded": "该记忆已被覆盖，无法继续编辑或删除。",
          "crud.deadSupersededBy": "该记忆已被 {id} 覆盖，无法继续编辑或删除。",
          "crud.missingVersion": "无法获取有效版本号（updated_at），已阻止删除以防并发覆盖。",
          "crud.loadError": "加载最新记忆失败。",
          "crud.saveError": "保存记忆失败。",
          "crud.deleteError": "删除记忆失败。",
          "crud.notFound": "未找到该记忆。",
        },
        en: {
          badgeReadOnly: "Memory · Read-only",
          badgeWritable: "Memory · Read/write",
          modeReadOnly: "LiteMem · Read-only",
          modeWritable: "LiteMem · Read/write",
          enableWrites: "Enable writes for this session",
          enablingWrites: "Enabling…",
          modeFailed: "Could not enable writes. Please retry.",
          modeHint: "This session only reads memories. Enable writes to save new memories globally from now on.",
          modeEnabled: "This session can read memories and automatically save new ones.",
          "pill.readOnly": "Memory activity · {reads} read",
          "pill.base": "Memory activity",
          "pill.live.base": "Memory activity (live)",
          "pill.writeOnly": "Memory activity · {writes} written",
          "pill.both": "Memory activity · {reads} read · {writes} written",
          "pill.live.readOnly": "Memory activity (live) · {reads} read",
          "pill.live.writeOnly": "Memory activity (live) · {writes} written",
          "pill.live.both": "Memory activity (live) · {reads} read · {writes} written",
          "card.title": "Turn Memory Activity",
          "card.liveTitle": "Turn Memory Activity (live)",
          "card.refresh": "Refresh memory activity",
          "card.close": "Close",
          "section.reads": "Reads this turn",
          "section.writes": "Writes this turn",
          "section.reminders": "Pre-reply reviews",
          "reminder.reviewing": "Reviewing",
          "reminder.passed": "Passed",
          "reminder.continued": "Revised",
          "reminder.fallback": "Skipped",
          "reminder.title.reviewing": "Reviewing draft against active memories…",
          "reminder.title.passed": "Approved and released reply",
          "reminder.title.continued": "Draft withheld for revision",
          "reminder.title.fallback": "Review unavailable; released original reply",
          "reminder.pill.reviewing": "Reviewing…",
          "reminder.pill.passed": "Reviewed",
          "reminder.pill.continued": "{count} revised",
          "reminder.pill.fallback": "Review skipped",
          "source.bootstrap": "Bootstrap",
          "source.bootstrapMap": "Bootstrap · Map",
          "source.recall": "Recall",
          "source.fork-watcher": "Read Watcher",
          "source.memory_search": "Search",
          "source.memory_get": "Get",
          "score.vectorHybrid": "Vector similarity {pct}% (BM25 + Vector)",
          "score.vectorOnly": "Vector similarity {pct}%",
          "score.bm25Only": "Keyword match (BM25)",
          "action.create": "Created",
          "action.update": "Updated",
          "action.supersede": "Superseded",
          "action.delete": "Deleted",
          "trigger.explicit_tool": "Explicit",
          "trigger.turn_end_throttle": "Turn-end",
          "trigger.idle_timer": "Idle",
          "trigger.pre_compact": "Pre-compact",
          "trigger.session_end": "Session-end",
          "trigger.revision": "Revision",
          "kind.preference": "preference",
          "kind.experience": "experience",
          "kind.fact": "fact",
          "kind.skill": "Skill",
          "field.id": "ID",
          "field.scope": "Scope",
          "field.appliesWhen": "Applies when",
          "field.query": "Query",
          "field.reason": "Reason",
          "field.revision": "Revision",
          "detail.titleMapOnly": "Title map index entry only (call memory_get for skills or memory_search for full body).",
          "detail.noContent": "No body content.",
          "badge.pinned": "Pinned",
          "badge.summaryOnly": "Summary",
          "badge.deleted": "Deleted",
          "badge.superseded": "Superseded",
          "crud.edit": "Edit",
          "crud.delete": "Delete",
          "crud.save": "Save",
          "crud.saving": "Saving…",
          "crud.cancel": "Cancel",
          "crud.confirmDelete": "Confirm delete",
          "crud.deleting": "Deleting…",
          "crud.deletePrompt": "Delete this memory? It will be removed from retrieval.",
          "crud.deleteAnyway": "Delete anyway",
          "crud.reloadLatest": "Reload latest",
          "crud.retry": "Retry",
          "crud.dismiss": "Dismiss",
          "crud.loading": "Loading latest memory…",
          "crud.saved": "Saved",
          "crud.field.title": "Title",
          "crud.field.kind": "Kind",
          "crud.field.scope": "Scope",
          "crud.field.appliesWhen": "Applies when",
          "crud.field.keywords": "Keywords",
          "crud.field.pinned": "Pin this memory",
          "crud.field.content": "Content",
          "crud.validationRequired": "Title, scope, and content are required.",
          "crud.conflictEdit": "This memory was modified concurrently (version conflict). Reload the latest version before saving.",
          "crud.conflictDelete": "This memory was modified concurrently (version conflict). Review the latest version before deleting.",
          "crud.deadDeleted": "This memory has been deleted and can no longer be edited or deleted.",
          "crud.deadSuperseded": "This memory has been superseded and can no longer be edited or deleted.",
          "crud.deadSupersededBy": "This memory has been superseded by {id} and can no longer be edited or deleted.",
          "crud.missingVersion": "Missing valid memory version (updated_at); deletion is disabled to prevent blind overwrites.",
          "crud.loadError": "Failed to load latest memory.",
          "crud.saveError": "Failed to save memory.",
          "crud.deleteError": "Failed to delete memory.",
          "crud.notFound": "Memory not found.",
        },
      };

      const READ_SOURCE_ORDER = {
        bootstrap: 0,
        recall: 1,
        "fork-watcher": 2,
        memory_search: 3,
        memory_get: 4,
      };

      let attachedLocaleService = null;
      const localeListeners = new Set();

      function resolveLocaleId() {
        try {
          const active = attachedLocaleService?.getSnapshot?.()?.active;
          if (typeof active === "string" && active.length > 0) {
            return active.toLowerCase().startsWith("zh") ? "zh" : "en";
          }
        } catch {
          // Fall back to browser language
        }
        if (typeof navigator !== "undefined" && typeof navigator.language === "string") {
          return navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
        }
        return "en";
      }

      function formatMessage(key, vars) {
        const lang = resolveLocaleId();
        const dict = STRINGS[lang] || STRINGS.en;
        let out = dict[key] ?? STRINGS.en[key] ?? key;
        if (vars && typeof vars === "object") {
          for (const k of Object.keys(vars)) {
            out = out.replaceAll(`{${k}}`, String(vars[k]));
          }
        }
        return out;
      }

      function useLocaleId() {
        const [lang, setLang] = React.useState(resolveLocaleId);
        React.useEffect(() => {
          const sync = () => setLang(resolveLocaleId());
          sync();
          localeListeners.add(sync);
          return () => {
            localeListeners.delete(sync);
          };
        }, []);
        return lang;
      }

      function installStyles() {
        if (typeof document === "undefined" || !document.head) return;
        const existing = document.getElementById(STYLE_ELEMENT_ID);
        if (existing) {
          if (existing.textContent !== CSS) existing.textContent = CSS;
          return;
        }
        const style = document.createElement("style");
        style.id = STYLE_ELEMENT_ID;
        style.textContent = CSS;
        document.head.append(style);
      }

      function LiteMemIcon({ size = 12 }) {
        return h(
          "svg",
          {
            width: size,
            height: size,
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            strokeWidth: 1.75,
            strokeLinecap: "round",
            strokeLinejoin: "round",
            "aria-hidden": "true",
          },
          h("path", { d: "M12 3L3.5 7.5L12 12L20.5 7.5L12 3Z" }),
          h("path", { d: "M3.5 12L12 16.5L20.5 12" }),
          h("path", { d: "M3.5 16.5L12 21L20.5 16.5" }),
        );
      }

      // ---- XML & Chat Snapshot Parsing ------------------------------------

      function unescapeXml(value) {
        if (typeof value !== "string") return "";
        return value
          .replaceAll("&quot;", '"')
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .replaceAll("&amp;", "&");
      }

      function parseXmlAttrs(rawAttrs) {
        const attrs = {};
        if (typeof rawAttrs !== "string" || rawAttrs.length === 0) return attrs;
        const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/gu;
        let m;
        while ((m = attrRe.exec(rawAttrs)) !== null) {
          attrs[m[1]] = unescapeXml(m[2]);
        }
        return attrs;
      }

      function parseMemoryElement(rawAttrs, innerText, source, fallbackScope) {
        const attrs = parseXmlAttrs(rawAttrs);
        const id = (attrs.id || "").trim();
        if (!id) return null;
        const kind = attrs.kind ? attrs.kind.trim() : undefined;
        const scope = (attrs.scope || fallbackScope || "").trim() || undefined;
        const rawLines = String(innerText || "")
          .replace(/^\r?\n/, "")
          .replace(/\r?\n$/, "")
          .split(/\r?\n/);

        let idx = 0;
        let title = id;
        let appliesWhen;
        if (idx < rawLines.length && rawLines[idx].startsWith("Title: ")) {
          title = rawLines[idx].slice("Title: ".length).trim() || id;
          idx++;
        }
        if (idx < rawLines.length && rawLines[idx].startsWith("Applies when: ")) {
          appliesWhen = rawLines[idx].slice("Applies when: ".length).trim();
          idx++;
        }
        const content = rawLines.slice(idx).join("\n").trim();
        const contentMode = attrs.content_mode === "summary" ? "summary" : "full";
        return {
          source,
          id,
          ...(kind ? { kind } : {}),
          ...(scope ? { scope } : {}),
          title,
          ...(appliesWhen ? { appliesWhen } : {}),
          content,
          contentMode,
          isTitleMap: false,
        };
      }

      function parseMemoryTagsFromBlock(body, source, fallbackScope) {
        const items = [];
        const memRe = /<litemem-memory\b([^>]*)>([\s\S]*?)<\/litemem-memory>/gu;
        let m;
        while ((m = memRe.exec(body)) !== null) {
          const parsed = parseMemoryElement(m[1], m[2], source, fallbackScope);
          if (parsed) items.push(parsed);
        }
        return items;
      }

      function parseSkillSummaryElement(rawAttrs, innerText, source, fallbackScope) {
        const attrs = parseXmlAttrs(rawAttrs);
        const id = (attrs.id || "").trim();
        if (!id) return null;
        const kind = (attrs.kind || "skill").trim();
        const scope = (attrs.scope || fallbackScope || "").trim() || undefined;
        const totalCharsNum = attrs.total_chars ? Number(attrs.total_chars) : NaN;
        const rawLines = String(innerText || "")
          .replace(/^\r?\n/, "")
          .replace(/\r?\n$/, "")
          .split(/\r?\n/);

        let idx = 0;
        let title = id;
        let appliesWhen;
        let sections;
        if (idx < rawLines.length && rawLines[idx].startsWith("Title: ")) {
          title = rawLines[idx].slice("Title: ".length).trim() || id;
          idx++;
        }
        if (idx < rawLines.length && rawLines[idx].startsWith("Applies when: ")) {
          appliesWhen = rawLines[idx].slice("Applies when: ".length).trim();
          idx++;
        }
        if (idx < rawLines.length && rawLines[idx].startsWith("Sections: ")) {
          sections = rawLines[idx]
            .slice("Sections: ".length)
            .split("|")
            .map((s) => s.trim())
            .filter(Boolean);
          idx++;
        }
        const content = rawLines.slice(idx).join("\n").trim();
        return {
          source,
          id,
          kind,
          ...(scope ? { scope } : {}),
          title,
          ...(appliesWhen ? { appliesWhen } : {}),
          content,
          contentMode: "summary",
          ...(Number.isFinite(totalCharsNum) ? { totalChars: totalCharsNum } : {}),
          ...(sections && sections.length > 0 ? { sections } : {}),
          isTitleMap: false,
        };
      }

      function parseSkillSummaryTagsFromBlock(body, source, fallbackScope) {
        const items = [];
        const sumRe = /<litemem-skill-summary\b([^>]*)>([\s\S]*?)<\/litemem-skill-summary>/gu;
        let m;
        while ((m = sumRe.exec(body)) !== null) {
          const parsed = parseSkillSummaryElement(m[1], m[2], source, fallbackScope);
          if (parsed) items.push(parsed);
        }
        return items;
      }

      function parseTitleMapLines(body, bootstrapScope) {
        const items = [];
        const lines = body.split(/\r?\n/);
        const bulletRe =
          /^- \[(preference|experience|fact|skill)\]\s+\((?:id=)?([^,)]+)(?:,\s*[^)]*)?\)\s+(.+?)(?:\s+—\s+when:\s+(.+))?$/u;
        for (const rawLine of lines) {
          const line = rawLine.trim();
          const m = bulletRe.exec(line);
          if (!m) continue;
          const kind = m[1];
          const id = m[2].trim();
          const title = m[3].trim();
          const appliesWhen = m[4] ? m[4].trim() : undefined;
          if (!id) continue;
          items.push({
            source: "bootstrap",
            id,
            kind,
            ...(bootstrapScope ? { scope: bootstrapScope } : {}),
            title: title || id,
            ...(appliesWhen ? { appliesWhen } : {}),
            content: "",
            isTitleMap: true,
          });
        }
        return items;
      }

      function parseLiteMemXmlBlocks(text) {
        if (typeof text !== "string" || text.length === 0) return [];
        const reads = [];

        const bootstrapRe = /<litemem-bootstrap\b([^>]*)>([\s\S]*?)<\/litemem-bootstrap>/gu;
        let bm;
        while ((bm = bootstrapRe.exec(text)) !== null) {
          const attrs = parseXmlAttrs(bm[1]);
          const scope = attrs.scope || undefined;
          const body = bm[2] || "";
          const fullItems = parseMemoryTagsFromBlock(body, "bootstrap", scope);
          const mapItems = parseTitleMapLines(body, scope);
          for (const item of fullItems) reads.push(item);
          for (const item of mapItems) reads.push(item);
        }

        const recallRe = /<litemem-recall\b([^>]*)>([\s\S]*?)<\/litemem-recall>/gu;
        let rm;
        while ((rm = recallRe.exec(text)) !== null) {
          const attrs = parseXmlAttrs(rm[1]);
          const source = attrs.source === "fork-watcher" ? "fork-watcher" : "recall";
          const body = rm[2] || "";
          const memItems = parseMemoryTagsFromBlock(body, source, undefined);
          const skillSummaryItems = parseSkillSummaryTagsFromBlock(body, source, undefined);
          for (const item of memItems) reads.push(item);
          for (const item of skillSummaryItems) reads.push(item);
        }

        return reads;
      }

      function textOfContentBlocks(blocks) {
        if (!Array.isArray(blocks)) return "";
        const parts = [];
        for (const block of blocks) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "text" && typeof block.text === "string") {
            parts.push(block.text);
          }
        }
        return parts.join("\n");
      }

      function extractQueryFromToolBlock(block) {
        if (!block || typeof block !== "object") return undefined;
        let parsedArgs = null;
        const raw =
          typeof block.call?.argsRaw === "string"
            ? block.call.argsRaw
            : typeof block.argsRaw === "string"
              ? block.argsRaw
              : null;
        if (raw) {
          try {
            const candidate = JSON.parse(raw);
            if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
              parsedArgs = candidate;
            }
          } catch {
            // Ignore malformed args JSON
          }
        }
        if (!parsedArgs && block.args && typeof block.args === "object") {
          if (typeof block.args.get === "function") {
            const q = block.args.get("query");
            if (typeof q === "string" && q.trim()) return q.trim();
            const qs = block.args.get("queries");
            if (Array.isArray(qs)) {
              const joined = qs
                .filter((x) => typeof x === "string" && x.trim())
                .map((x) => x.trim())
                .join(" · ");
              if (joined) return joined;
            }
          } else {
            parsedArgs = block.args;
          }
        }
        if (parsedArgs) {
          if (typeof parsedArgs.query === "string" && parsedArgs.query.trim()) {
            return parsedArgs.query.trim();
          }
          if (Array.isArray(parsedArgs.queries)) {
            const joined = parsedArgs.queries
              .filter((x) => typeof x === "string" && x.trim())
              .map((x) => x.trim())
              .join(" · ");
            if (joined) return joined;
          }
        }
        return undefined;
      }

      function normalizeChannels(raw) {
        if (!Array.isArray(raw)) return undefined;
        let hasBm25 = false;
        let hasVector = false;
        for (const ch of raw) {
          if (ch === "bm25") hasBm25 = true;
          else if (ch === "vector") hasVector = true;
        }
        const out = [];
        if (hasBm25) out.push("bm25");
        if (hasVector) out.push("vector");
        return out.length > 0 ? out : undefined;
      }

      function extractVectorScore(item) {
        if (!item || typeof item !== "object") return undefined;
        if (typeof item.vectorScore === "number" && Number.isFinite(item.vectorScore)) {
          return item.vectorScore;
        }
        if (typeof item.vector_score === "number" && Number.isFinite(item.vector_score)) {
          return item.vector_score;
        }
        return undefined;
      }

      function inspectToolCallBlock(block, out) {
        if (!block || typeof block !== "object") return;
        const toolName =
          (typeof block.name === "string" && block.name) ||
          (typeof block.call?.name === "string" && block.call.name) ||
          "";

        if (block.kind === "tool-result" && !block.isError) {
          const text = textOfContentBlocks(block.content).trim();
          if (toolName === "memory_search" && text.length > 0) {
            try {
              const parsed = JSON.parse(text);
              const results = Array.isArray(parsed?.results) ? parsed.results : [];
              const query = extractQueryFromToolBlock(block);
              for (const item of results) {
                const mem = item && typeof item === "object" ? item.memory : null;
                if (!mem || typeof mem.id !== "string" || !mem.id.trim()) continue;
                const vectorScore = extractVectorScore(item);
                let channels = normalizeChannels(item.channels);
                if (channels === undefined && item.channels === undefined) {
                  const inferred = [];
                  if (typeof item.bm25_score === "number" && Number.isFinite(item.bm25_score)) {
                    inferred.push("bm25");
                  }
                  if (vectorScore !== undefined) {
                    inferred.push("vector");
                  }
                  if (inferred.length > 0) channels = inferred;
                }
                out.reads.push({
                  source: "memory_search",
                  id: mem.id.trim(),
                  ...(typeof mem.kind === "string" ? { kind: mem.kind } : {}),
                  ...(typeof mem.scope === "string" ? { scope: mem.scope } : {}),
                  title: typeof mem.title === "string" && mem.title.trim() ? mem.title.trim() : mem.id.trim(),
                  ...(typeof mem.applies_when === "string" && mem.applies_when.trim()
                    ? { appliesWhen: mem.applies_when.trim() }
                    : {}),
                  content: typeof mem.content === "string" ? mem.content : "",
                  ...(item.content_mode === "summary" || item.content_mode === "full"
                    ? { contentMode: item.content_mode }
                    : {}),
                  ...(typeof item.total_chars === "number" && Number.isFinite(item.total_chars)
                    ? { totalChars: item.total_chars }
                    : {}),
                  ...(Array.isArray(item.sections) && item.sections.length > 0
                    ? { sections: item.sections.filter((s) => typeof s === "string") }
                    : {}),
                  ...(typeof item.score === "number" && Number.isFinite(item.score)
                    ? { score: item.score }
                    : {}),
                  ...(vectorScore !== undefined ? { vectorScore } : {}),
                  ...(channels !== undefined ? { channels } : {}),
                  ...(query ? { query } : {}),
                  isTitleMap: false,
                });
              }
            } catch {
              // Ignore non-JSON memory_search tool output
            }
          } else if (toolName === "memory_get" && text.length > 0) {
            try {
              const parsed = JSON.parse(text);
              const mem =
                parsed && typeof parsed === "object" && parsed.found !== false
                  ? parsed.memory
                  : null;
              if (mem && typeof mem === "object" && typeof mem.id === "string" && mem.id.trim()) {
                out.reads.push({
                  source: "memory_get",
                  id: mem.id.trim(),
                  ...(typeof mem.kind === "string" ? { kind: mem.kind } : {}),
                  ...(typeof mem.scope === "string" ? { scope: mem.scope } : {}),
                  title:
                    typeof mem.title === "string" && mem.title.trim()
                      ? mem.title.trim()
                      : mem.id.trim(),
                  ...(typeof mem.applies_when === "string" && mem.applies_when.trim()
                    ? { appliesWhen: mem.applies_when.trim() }
                    : {}),
                  content: typeof mem.content === "string" ? mem.content : "",
                  contentMode: "full",
                  isTitleMap: false,
                });
              }
            } catch {
              // Ignore non-JSON memory_get tool output
            }
          }
        }

        if (Array.isArray(block.subCalls)) {
          for (const sub of block.subCalls) {
            inspectToolCallBlock(sub, out);
          }
        }
      }

      /**
       * Extract numeric turn ID from DSH 0.2.3 ConversationLocation:
       * real DSH nodes carry `{ kind: 'turn' | 'step', turn: { turn: number, ... } }`.
       */
      function nodeTurnNumber(node) {
        const loc = node?.location;
        if (!loc || typeof loc !== "object") return undefined;
        if (
          (loc.kind === "turn" || loc.kind === "step") &&
          loc.turn &&
          typeof loc.turn === "object" &&
          typeof loc.turn.turn === "number"
        ) {
          return loc.turn.turn;
        }
        if (loc.turn && typeof loc.turn === "object" && typeof loc.turn.turn === "number") {
          return loc.turn.turn;
        }
        if (typeof loc.turn === "number") {
          return loc.turn;
        }
        return undefined;
      }

      /**
       * Strict guard: only parse injected LiteMem XML blocks from genuine context nodes
       * produced by LiteMem (`node.kind === "context"` AND `source.kind === "litemem-memory"`).
       * Never parse user-quoted XML or third-party context nodes.
       */
      function isLiteMemContextNode(node) {
        if (!node || typeof node !== "object") return false;
        if (node.kind !== "context") return false;
        const data = node.data;
        if (!data || typeof data !== "object") return false;
        return (
          data.source !== null &&
          typeof data.source === "object" &&
          data.source.kind === "litemem-memory"
        );
      }

      function collectTurnNodes(snapshot, turnNumber) {
        if (!snapshot || !snapshot.nodes || typeof snapshot.nodes.get !== "function") {
          return [];
        }
        const turnKeys =
          snapshot.locations && typeof snapshot.locations.getTurn === "function"
            ? snapshot.locations.getTurn(turnNumber) || []
            : [];
        const nodes = [];
        const seenKeys = new Set();

        // Include immediately preceding pre-turn LiteMem context nodes (e.g. idle-injected
        // bootstrap from agent/created or post-compaction right before this turn starts).
        if (Array.isArray(snapshot.order) && turnKeys.length > 0) {
          const firstIdx = snapshot.order.indexOf(turnKeys[0]);
          if (firstIdx > 0) {
            const leading = [];
            for (let i = firstIdx - 1; i >= 0; i--) {
              const key = snapshot.order[i];
              const prev = snapshot.nodes.get(key);
              if (!prev) break;
              const prevTurn = nodeTurnNumber(prev);
              if (typeof prevTurn === "number" && prevTurn > 0 && prevTurn !== turnNumber) {
                break;
              }
              if (
                prev.kind === "user" ||
                prev.kind === "assistant" ||
                prev.kind === "assistant-step" ||
                prev.kind === "turn-tail" ||
                prev.kind === "compaction"
              ) {
                break;
              }
              if (isLiteMemContextNode(prev)) {
                leading.unshift({ key, node: prev });
              }
            }
            for (const entry of leading) {
              if (!seenKeys.has(entry.key)) {
                seenKeys.add(entry.key);
                nodes.push(entry.node);
              }
            }
          }
        }

        for (const key of turnKeys) {
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          const node = snapshot.nodes.get(key);
          if (node) nodes.push(node);
        }

        return nodes;
      }

      const EMPTY_CHAT_ACTIVITY = Object.freeze({
        reads: Object.freeze([]),
        writes: Object.freeze([]),
        signature: "",
      });

      function extractTurnChatActivity(snapshot, turnNumber) {
        if (!snapshot || typeof turnNumber !== "number") {
          return EMPTY_CHAT_ACTIVITY;
        }
        const nodes = collectTurnNodes(snapshot, turnNumber);
        if (nodes.length === 0) return EMPTY_CHAT_ACTIVITY;

        const out = {
          reads: [],
          writes: [],
        };

        for (const node of nodes) {
          const data = node.data;
          if (!data || typeof data !== "object") continue;

          if (isLiteMemContextNode(node)) {
            const text = textOfContentBlocks(data.content);
            const parsed = parseLiteMemXmlBlocks(text);
            const ts = typeof data.time === "number" ? data.time : 0;
            for (const item of parsed) {
              out.reads.push({ ...item, timestamp: ts });
            }
          } else if (node.kind === "tool-call" && data.root) {
            inspectToolCallBlock(data.root, out);
          }
        }

        const signature = out.reads
          .map(
            (r) =>
              `${r.source}:${r.id}:${r.isTitleMap ? 1 : 0}:${r.contentMode || ""}:${r.title}:${typeof r.vectorScore === "number" ? r.vectorScore : ""}:${Array.isArray(r.channels) ? r.channels.join(",") : ""}`,
          )
          .join("|");
        return {
          reads: out.reads,
          writes: out.writes,
          signature,
        };
      }

      function collectLoadedTurns(snapshot) {
        const turnSet = new Set();

        const turnOrder = snapshot?.timeline?.turnOrder;
        if (Array.isArray(turnOrder)) {
          for (const t of turnOrder) {
            if (typeof t === "number" && t > 0) turnSet.add(t);
          }
        }

        const timings = snapshot?.legacy?.turnTimings;
        if (timings && typeof timings.keys === "function") {
          for (const t of timings.keys()) {
            if (typeof t === "number" && t > 0) turnSet.add(t);
          }
        }

        if (Array.isArray(snapshot?.order) && snapshot?.nodes?.get) {
          for (const key of snapshot.order) {
            const t = nodeTurnNumber(snapshot.nodes.get(key));
            if (typeof t === "number" && t > 0) turnSet.add(t);
          }
        }

        const turns = [...turnSet].sort((a, b) => a - b);
        const latestTurn = turns.length > 0 ? turns[turns.length - 1] : 0;
        return { turns, latestTurn, signature: turns.join(",") };
      }

      /**
       * Strictly identify the currently running open latest turn for `conversation.input.dock`.
       * Returns a positive turn number ONLY when the latest turn has `status === "open"`,
       * has no `end` event, is not in `legacy.turnEnds`, and has no `turn-tail` node/data yet.
       * Any closed/unknown turn or materialized `turn-tail` immediately returns `null` so
       * `conversation.chat.turnTail` owns the pill with zero duplicates.
       */
      function resolveActiveOpenTurn(snapshot) {
        if (!snapshot || typeof snapshot !== "object") return null;

        let latestTurn = 0;
        const turnOrder = snapshot.timeline?.turnOrder;
        if (Array.isArray(turnOrder)) {
          for (let i = turnOrder.length - 1; i >= 0; i--) {
            const candidate = turnOrder[i];
            if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
              latestTurn = candidate;
              break;
            }
          }
        }
        if (latestTurn <= 0) {
          latestTurn = collectLoadedTurns(snapshot).latestTurn;
        }
        if (latestTurn <= 0) return null;

        if (
          snapshot.legacy?.turnEnds &&
          typeof snapshot.legacy.turnEnds.has === "function" &&
          snapshot.legacy.turnEnds.has(latestTurn)
        ) {
          return null;
        }

        let turnLoc =
          snapshot.timeline?.turns && typeof snapshot.timeline.turns.get === "function"
            ? snapshot.timeline.turns.get(latestTurn)
            : undefined;

        const rawTurnKeys =
          snapshot.locations && typeof snapshot.locations.getTurn === "function"
            ? snapshot.locations.getTurn(latestTurn) || []
            : [];
        const nodesStore = snapshot.nodes;
        const canGetNode = Boolean(nodesStore && typeof nodesStore.get === "function");

        const inspectKey = (key) => {
          const node = canGetNode ? nodesStore.get(key) : null;
          if (!node || typeof node !== "object") return false;
          const nt = nodeTurnNumber(node);
          const dataTurn = typeof node.data?.turn === "number" ? node.data.turn : undefined;
          const matchesTurn = nt === latestTurn || (nt === undefined && dataTurn === latestTurn);
          if (!matchesTurn) return false;
          if (node.kind === "turn-tail") return true;
          if (
            node.location &&
            typeof node.location === "object" &&
            node.location.turn &&
            typeof node.location.turn === "object"
          ) {
            if (node.location.turn.status && node.location.turn.status !== "open") {
              return true;
            }
            if (!turnLoc) {
              turnLoc = node.location.turn;
            }
          }
          return false;
        };

        if (rawTurnKeys.length > 0) {
          for (const key of rawTurnKeys) {
            if (inspectKey(key)) return null;
          }
        } else if (Array.isArray(snapshot.order) && canGetNode) {
          for (const key of snapshot.order) {
            if (inspectKey(key)) return null;
          }
        }

        if (!turnLoc || typeof turnLoc !== "object") return null;
        if (turnLoc.status !== "open") return null;
        if (turnLoc.end !== undefined) return null;
        if (
          turnLoc.data &&
          typeof turnLoc.data.get === "function" &&
          turnLoc.data.get("turn-tail") !== undefined
        ) {
          return null;
        }

        return latestTurn;
      }

      function mergeReadItem(existing, item) {
        const incomingVectorScore = extractVectorScore(item);
        const incomingChannels = normalizeChannels(item?.channels);
        if (!existing) {
          const normalized = { ...item };
          if (incomingVectorScore !== undefined) {
            normalized.vectorScore = incomingVectorScore;
          } else {
            delete normalized.vectorScore;
          }
          if (incomingChannels !== undefined) {
            normalized.channels = incomingChannels;
          } else {
            delete normalized.channels;
          }
          return normalized;
        }
        const existingVectorScore = extractVectorScore(existing);
        const mergedVectorScore =
          existingVectorScore !== undefined ? existingVectorScore : incomingVectorScore;
        const mergedChannels = normalizeChannels([
          ...(Array.isArray(existing.channels) ? existing.channels : []),
          ...(incomingChannels || []),
        ]);
        const merged = {
          ...existing,
          ...(existing.kind ? {} : item.kind ? { kind: item.kind } : {}),
          ...(existing.scope ? {} : item.scope ? { scope: item.scope } : {}),
          ...(existing.title && existing.title !== existing.id
            ? {}
            : item.title
              ? { title: item.title }
              : {}),
          ...(existing.appliesWhen ? {} : item.appliesWhen ? { appliesWhen: item.appliesWhen } : {}),
          ...(existing.content ? {} : item.content ? { content: item.content } : {}),
          ...(existing.contentMode
            ? {}
            : item.contentMode
              ? { contentMode: item.contentMode }
              : {}),
          ...(typeof existing.totalChars === "number"
            ? {}
            : typeof item.totalChars === "number"
              ? { totalChars: item.totalChars }
              : {}),
          ...(Array.isArray(existing.sections) && existing.sections.length > 0
            ? {}
            : Array.isArray(item.sections) && item.sections.length > 0
              ? { sections: item.sections }
              : {}),
          ...(typeof existing.score === "number" && Number.isFinite(existing.score)
            ? {}
            : typeof item.score === "number" && Number.isFinite(item.score)
              ? { score: item.score }
              : {}),
          ...(existing.query ? {} : item.query ? { query: item.query } : {}),
        };
        if (mergedVectorScore !== undefined) {
          merged.vectorScore = mergedVectorScore;
        } else {
          delete merged.vectorScore;
        }
        if (mergedChannels !== undefined) {
          merged.channels = mergedChannels;
        } else {
          delete merged.channels;
        }
        return merged;
      }

      function mergeTurnActivity({ turnNumber, chatActivity, hostPayload }) {
        // 1. Merge reads: useChat snapshot is exact primary source; Host reads enrich/backfill
        const readMap = new Map();
        const readOrder = [];

        const upsertRead = (item) => {
          if (!item || !item.id || !item.source) return;
          const key = `${item.source}:${item.id}:${item.isTitleMap ? "map" : "full"}`;
          const existing = readMap.get(key);
          if (!existing) {
            readMap.set(key, mergeReadItem(null, item));
            readOrder.push(key);
          } else {
            readMap.set(key, mergeReadItem(existing, item));
          }
        };

        for (const r of chatActivity?.reads || []) upsertRead(r);
        const hostTurn = Array.isArray(hostPayload?.turns)
          ? hostPayload.turns.find((t) => t && t.turn === turnNumber)
          : null;
        for (const r of hostTurn?.reads || []) upsertRead(r);

        const reads = readOrder
          .map((k) => readMap.get(k))
          .filter(Boolean)
          .sort((a, b) => {
            const oa = READ_SOURCE_ORDER[a.source] ?? 99;
            const ob = READ_SOURCE_ORDER[b.source] ?? 99;
            if (oa !== ob) return oa - ob;
            if (Boolean(a.isTitleMap) !== Boolean(b.isTitleMap)) {
              return a.isTitleMap ? 1 : -1;
            }
            return 0;
          });

        // 2. Writes: strictly from exact Host per-turn attribution (live + persisted out-of-band),
        // deduplicated strictly by exact `revisionId`. Any unattributed revision without an exact
        // turn + revisionId link remains unassigned and is NEVER merged into any turn!
        const writes = [];
        const writeIndexByRevisionId = new Map();

        const mergeWriteRecord = (existing, incoming) => ({
          ...existing,
          triggerReason:
            existing.triggerReason && existing.triggerReason !== "revision"
              ? existing.triggerReason
              : incoming.triggerReason || existing.triggerReason,
          ...(existing.revisionId !== undefined
            ? {}
            : incoming.revisionId !== undefined
              ? { revisionId: incoming.revisionId }
              : {}),
          ...(existing.kind ? {} : incoming.kind ? { kind: incoming.kind } : {}),
          ...(existing.scope ? {} : incoming.scope ? { scope: incoming.scope } : {}),
          ...(existing.title ? {} : incoming.title ? { title: incoming.title } : {}),
          ...(existing.content ? {} : incoming.content ? { content: incoming.content } : {}),
          ...(existing.reason ? {} : incoming.reason ? { reason: incoming.reason } : {}),
          timestamp: existing.timestamp || incoming.timestamp || 0,
        });

        for (const item of hostTurn?.writes || []) {
          if (!item || !item.id || !item.action) continue;
          if (typeof item.revisionId === "number") {
            const existingIdx = writeIndexByRevisionId.get(item.revisionId);
            if (existingIdx !== undefined) {
              writes[existingIdx] = mergeWriteRecord(writes[existingIdx], item);
            } else {
              writeIndexByRevisionId.set(item.revisionId, writes.length);
              writes.push({ ...item });
            }
          } else {
            writes.push({ ...item });
          }
        }

        // 3. Pre-reply Reminder reviews (out-of-band Host attribution only)
        const reminders = [];
        const reminderIndexById = new Map();
        for (const item of hostTurn?.reminders || []) {
          if (!item || !item.id || !item.status) continue;
          const existingIdx = reminderIndexById.get(item.id);
          if (existingIdx !== undefined) {
            reminders[existingIdx] = { ...item };
          } else {
            reminderIndexById.set(item.id, reminders.length);
            reminders.push({ ...item });
          }
        }

        return { reads, writes, reminders };
      }

      function formatScopeShort(scope) {
        if (typeof scope !== "string" || !scope.trim()) return "";
        const s = scope.trim();
        if (s === "global") return "global";
        if (s.startsWith("repo:")) {
          const rest = s.slice("repo:".length).replace(/\/+$/u, "");
          const slash = rest.lastIndexOf("/");
          return slash >= 0 ? `repo:${rest.slice(slash + 1)}` : s;
        }
        return s;
      }

      // ---- Shared Per-Session Abort-Safe + SSE-Invalidated Activity Store -

      const EMPTY_MEMORY_OVERRIDES = new Map();

      function createSessionActivityStore(options = {}) {
        const fetchImpl =
          options.fetchImpl || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
        const eventSourceImpl =
          options.eventSourceImpl !== undefined
            ? options.eventSourceImpl
            : typeof EventSource === "function"
              ? EventSource
              : null;
        const entries = new Map();

        function ensureEntry(sessionId) {
          let entry = entries.get(sessionId);
          if (!entry) {
            entry = {
              sessionId,
              data: null,
              loading: false,
              lastFetchedAt: 0,
              controller: null,
              inFlightPromise: null,
              eventSource: null,
              sseCleanup: null,
              subscribers: new Set(),
              memoryOverrides: new Map(),
              version: 0,
            };
            entries.set(sessionId, entry);
          }
          return entry;
        }

        function notify(entry) {
          entry.version += 1;
          for (const listener of [...entry.subscribers]) {
            try {
              listener();
            } catch {
              // Ignore subscriber errors
            }
          }
        }

        function setMemoryOverride(sessionId, memoryPatch) {
          if (!sessionId || !memoryPatch || typeof memoryPatch.id !== "string" || !memoryPatch.id) {
            return;
          }
          const entry = entries.get(sessionId);
          if (!entry) return;
          const prev = entry.memoryOverrides.get(memoryPatch.id) || {};
          const nextOverrides = new Map(entry.memoryOverrides);
          nextOverrides.set(memoryPatch.id, { ...prev, ...memoryPatch });
          entry.memoryOverrides = nextOverrides;
          notify(entry);
        }

        function closeEventSource(entry) {
          if (entry.sseCleanup) {
            const fn = entry.sseCleanup;
            entry.sseCleanup = null;
            try {
              fn();
            } catch {
              // Ignore SSE cleanup errors
            }
          }
          entry.eventSource = null;
        }

        function openEventSource(entry) {
          if (!eventSourceImpl || entry.eventSource || !entry.sessionId) return;
          const url = `${ACTIVITY_STREAM_ENDPOINT}?sessionId=${encodeURIComponent(entry.sessionId)}`;
          try {
            const es = new eventSourceImpl(url);
            const onActivity = () => {
              if (entry.subscribers.size === 0) return;
              void refresh(entry.sessionId, { force: true });
            };
            const onReady = () => {
              if (entry.subscribers.size === 0) return;
              // Refresh on BOTH the initial "ready" (closes the race between initial GET
              // and SSE subscription attaching on the Host) and any reconnect "ready".
              void refresh(entry.sessionId, { force: true });
            };
            if (typeof es.addEventListener === "function") {
              es.addEventListener("activity", onActivity);
              es.addEventListener("ready", onReady);
            } else {
              es.onmessage = onActivity;
            }
            entry.eventSource = es;
            entry.sseCleanup = () => {
              if (typeof es.removeEventListener === "function") {
                es.removeEventListener("activity", onActivity);
                es.removeEventListener("ready", onReady);
              } else if (es.onmessage === onActivity) {
                es.onmessage = null;
              }
              if (typeof es.close === "function") {
                es.close();
              }
            };
          } catch {
            // Graceful fallback when EventSource is unavailable or blocked.
          }
        }

        function abortEntry(entry) {
          closeEventSource(entry);
          if (entry.controller) {
            try {
              entry.controller.abort();
            } catch {
              // Ignore abort errors
            }
            entry.controller = null;
          }
          entry.inFlightPromise = null;
          entry.loading = false;
        }

        async function refresh(sessionId, opts = {}) {
          if (!sessionId || !fetchImpl) return null;
          const entry = ensureEntry(sessionId);
          const now = Date.now();
          if (!opts.force && entry.inFlightPromise) {
            return entry.inFlightPromise;
          }
          if (!opts.force && entry.lastFetchedAt > 0 && now - entry.lastFetchedAt < FETCH_COOLDOWN_MS) {
            return entry.data;
          }

          if (entry.controller) {
            try {
              entry.controller.abort();
            } catch {
              // Ignore
            }
          }
          const controller = new AbortController();
          entry.controller = controller;
          entry.loading = true;
          notify(entry);

          const url = `${ACTIVITY_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`;
          const run = (async () => {
            try {
              const res = await fetchImpl(url, {
                method: "GET",
                credentials: "same-origin",
                headers: { accept: "application/json" },
                signal: controller.signal,
              });
              if (controller.signal.aborted || entry.controller !== controller) return entry.data;
              const payload = await res.json().catch(() => null);
              if (controller.signal.aborted || entry.controller !== controller) return entry.data;
              if (res.ok && payload && payload.ok === true) {
                entry.data = payload;
                entry.lastFetchedAt = Date.now();
              }
              return entry.data;
            } catch {
              // Non-blocking: host route may be unavailable in older/headless hosts
              return entry.data;
            } finally {
              if (entry.controller === controller) {
                entry.controller = null;
                entry.inFlightPromise = null;
                entry.loading = false;
                notify(entry);
              }
            }
          })();

          entry.inFlightPromise = run;
          return run;
        }

        async function enableWrites(sessionId) {
          const entry = entries.get(sessionId);
          if (!fetchImpl || !entry || entry.data?.readOnly !== true) return false;
          try {
            const res = await fetchImpl(`${ACTIVITY_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`, {
              method: "PATCH",
              credentials: "same-origin",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ readOnly: false }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok || data.sessionId !== sessionId || data.readOnly !== false) return false;
            if (entries.get(sessionId) === entry) {
              entry.data = { ...entry.data, readOnly: false };
              notify(entry);
              void refresh(sessionId, { force: true });
            }
            return true;
          } catch {
            return false;
          }
        }

        async function getMemory(id, signal, sessionId) {
          if (!fetchImpl) {
            return { ok: false, status: 0, error: "UNAVAILABLE", message: formatMessage("crud.loadError") };
          }
          const url = `${MEMORY_ITEM_ENDPOINT}?id=${encodeURIComponent(id)}`;
          try {
            const res = await fetchImpl(url, {
              method: "GET",
              credentials: "same-origin",
              headers: { accept: "application/json" },
              signal,
            });
            const payload = await res.json().catch(() => null);
            if (signal?.aborted) {
              return { ok: false, status: 0, aborted: true, error: "ABORTED", message: "" };
            }
            if (res.ok && payload && payload.ok === true && payload.memory) {
              if (sessionId && payload.memory.status && payload.memory.status !== "active") {
                setMemoryOverride(sessionId, payload.memory);
              }
              return { ok: true, status: res.status, memory: payload.memory };
            }
            return {
              ok: false,
              status: res.status,
              error: payload?.error || "HTTP_ERROR",
              message:
                res.status === 404
                  ? formatMessage("crud.notFound")
                  : payload?.message || formatMessage("crud.loadError"),
              current: payload?.current || null,
            };
          } catch (err) {
            if (signal?.aborted) {
              return { ok: false, status: 0, aborted: true, error: "ABORTED", message: "" };
            }
            return {
              ok: false,
              status: 0,
              error: "NETWORK_ERROR",
              message: err instanceof Error && err.message ? err.message : formatMessage("crud.loadError"),
            };
          }
        }

        async function patchMemory(body, signal, sessionId) {
          if (!fetchImpl) {
            return { ok: false, status: 0, error: "UNAVAILABLE", message: formatMessage("crud.saveError") };
          }
          const payloadToSend = {
            ...body,
            ...(sessionId ? { sessionId } : {}),
          };
          try {
            const res = await fetchImpl(MEMORY_ITEM_ENDPOINT, {
              method: "PATCH",
              credentials: "same-origin",
              headers: {
                accept: "application/json",
                "content-type": "application/json",
              },
              body: JSON.stringify(payloadToSend),
              signal,
            });
            const payload = await res.json().catch(() => null);
            if (signal?.aborted) {
              return { ok: false, status: 0, aborted: true, error: "ABORTED", message: "" };
            }
            if (res.ok && payload && payload.ok === true && payload.memory) {
              if (sessionId) {
                setMemoryOverride(sessionId, payload.memory);
              }
              return {
                ok: true,
                status: res.status,
                memory: payload.memory,
                revision_id: payload.revision_id,
              };
            }
            if (res.status === 409 && payload?.current && sessionId && payload.current.status !== "active") {
              setMemoryOverride(sessionId, payload.current);
            }
            return {
              ok: false,
              status: res.status,
              error: payload?.error || "HTTP_ERROR",
              message:
                res.status === 404
                  ? formatMessage("crud.notFound")
                  : payload?.message || formatMessage("crud.saveError"),
              current: payload?.current || null,
            };
          } catch (err) {
            if (signal?.aborted) {
              return { ok: false, status: 0, aborted: true, error: "ABORTED", message: "" };
            }
            return {
              ok: false,
              status: 0,
              error: "NETWORK_ERROR",
              message: err instanceof Error && err.message ? err.message : formatMessage("crud.saveError"),
            };
          }
        }

        async function deleteMemory(body, signal, sessionId) {
          if (!fetchImpl) {
            return { ok: false, status: 0, error: "UNAVAILABLE", message: formatMessage("crud.deleteError") };
          }
          const payloadToSend = {
            ...body,
            ...(sessionId ? { sessionId } : {}),
          };
          try {
            const res = await fetchImpl(MEMORY_ITEM_ENDPOINT, {
              method: "DELETE",
              credentials: "same-origin",
              headers: {
                accept: "application/json",
                "content-type": "application/json",
              },
              body: JSON.stringify(payloadToSend),
              signal,
            });
            const payload = await res.json().catch(() => null);
            if (signal?.aborted) {
              return { ok: false, status: 0, aborted: true, error: "ABORTED", message: "" };
            }
            if (res.ok && payload && payload.ok === true) {
              if (sessionId) {
                setMemoryOverride(sessionId, { id: payload.id || body.id, status: "deleted" });
              }
              return {
                ok: true,
                status: res.status,
                id: payload.id || body.id,
                revision_id: payload.revision_id,
              };
            }
            if (res.status === 409 && payload?.current && sessionId) {
              setMemoryOverride(sessionId, payload.current);
            }
            return {
              ok: false,
              status: res.status,
              error: payload?.error || "HTTP_ERROR",
              message:
                res.status === 404
                  ? formatMessage("crud.notFound")
                  : payload?.message || formatMessage("crud.deleteError"),
              current: payload?.current || null,
            };
          } catch (err) {
            if (signal?.aborted) {
              return { ok: false, status: 0, aborted: true, error: "ABORTED", message: "" };
            }
            return {
              ok: false,
              status: 0,
              error: "NETWORK_ERROR",
              message: err instanceof Error && err.message ? err.message : formatMessage("crud.deleteError"),
            };
          }
        }

        function subscribe(sessionId, listener) {
          const entry = ensureEntry(sessionId);
          const wasEmpty = entry.subscribers.size === 0;
          entry.subscribers.add(listener);
          if (wasEmpty) {
            openEventSource(entry);
          }
          return () => {
            entry.subscribers.delete(listener);
            if (entry.subscribers.size === 0) {
              abortEntry(entry);
              entries.delete(sessionId);
            }
          };
        }

        function getSnapshot(sessionId) {
          const entry = entries.get(sessionId);
          if (!entry) {
            return {
              data: null,
              loading: false,
              lastFetchedAt: 0,
              version: 0,
              memoryOverrides: EMPTY_MEMORY_OVERRIDES,
            };
          }
          return {
            data: entry.data,
            loading: entry.loading,
            lastFetchedAt: entry.lastFetchedAt,
            version: entry.version,
            memoryOverrides: entry.memoryOverrides,
          };
        }

        function disposeAll() {
          for (const entry of entries.values()) {
            abortEntry(entry);
            entry.subscribers.clear();
          }
          entries.clear();
        }

        return {
          subscribe,
          getSnapshot,
          enableWrites,
          refresh,
          getMemory,
          patchMemory,
          deleteMemory,
          setMemoryOverride,
          disposeAll,
        };
      }

      const defaultStore = createSessionActivityStore();

      // ---- UI Components --------------------------------------------------

      function resolveDisplayedItem(item, override) {
        if (!override) {
          return {
            ...item,
            liveStatus: "active",
            pinned: Boolean(item.pinned),
            supersededBy: null,
          };
        }
        const nextAppliesWhen =
          typeof override.applies_when === "string" ? override.applies_when : item.appliesWhen;
        const nextContent = typeof override.content === "string" ? override.content : item.content;
        return {
          ...item,
          ...(typeof override.title === "string" && override.title.trim().length > 0
            ? { title: override.title }
            : {}),
          ...(typeof override.kind === "string" && override.kind ? { kind: override.kind } : {}),
          ...(typeof override.scope === "string" && override.scope ? { scope: override.scope } : {}),
          ...(nextAppliesWhen !== undefined ? { appliesWhen: nextAppliesWhen } : {}),
          ...(nextContent !== undefined ? { content: nextContent } : {}),
          ...(typeof override.keywords === "string" ? { keywords: override.keywords } : {}),
          pinned: typeof override.pinned === "boolean" ? override.pinned : Boolean(item.pinned),
          liveStatus: override.status || "active",
          supersededBy: override.superseded_by || null,
          updatedAt: typeof override.updated_at === "number" ? override.updated_at : item.updatedAt,
        };
      }

      function renderRowActionButtons({ item, isDead, crudState, justSaved, crudHandlers }) {
        const busy =
          crudState &&
          (crudState.mode === "loading_edit" ||
            crudState.mode === "deleting" ||
            Boolean(crudState.loading) ||
            Boolean(crudState.saving));
        const disableActions = isDead || Boolean(busy);

        return h(
          "span",
          { className: "litemem-tail-row-actions" },
          justSaved
            ? h("span", { className: "litemem-tail-saved-badge", "data-litemem-saved": "true" }, formatMessage("crud.saved"))
            : null,
          h(
            "button",
            {
              type: "button",
              className: "litemem-tail-action-btn",
              "data-litemem-action": "edit",
              "data-memory-id": item.id,
              disabled: disableActions,
              onClick: () => crudHandlers.onStartEdit(),
            },
            formatMessage("crud.edit"),
          ),
          h(
            "button",
            {
              type: "button",
              className: "litemem-tail-action-btn litemem-tail-action-btn-danger",
              "data-litemem-action": "delete",
              "data-memory-id": item.id,
              disabled: disableActions,
              onClick: () => crudHandlers.onStartDelete(),
            },
            formatMessage("crud.delete"),
          ),
        );
      }

      function renderCrudPanel({ crudState, crudHandlers }) {
        if (!crudState) return null;

        if (crudState.mode === "loading_edit") {
          return h(
            "div",
            { className: "litemem-tail-banner", "data-litemem-crud": "loading" },
            h("span", null, formatMessage("crud.loading")),
            h(
              "span",
              { className: "litemem-tail-banner-actions" },
              h(
                "button",
                {
                  type: "button",
                  className: "litemem-tail-action-btn",
                  "data-litemem-action": "cancel",
                  onClick: () => crudHandlers.onCancel(),
                },
                formatMessage("crud.cancel"),
              ),
            ),
          );
        }

        if (crudState.mode === "error") {
          return h(
            "div",
            { className: "litemem-tail-banner litemem-tail-banner-error", "data-litemem-crud": "error" },
            h("span", null, crudState.error || formatMessage("crud.loadError")),
            h(
              "span",
              { className: "litemem-tail-banner-actions" },
              h(
                "button",
                {
                  type: "button",
                  className: "litemem-tail-action-btn",
                  "data-litemem-action": "retry-edit",
                  onClick: () => crudHandlers.onStartEdit(),
                },
                formatMessage("crud.retry"),
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "litemem-tail-action-btn",
                  "data-litemem-action": "cancel",
                  onClick: () => crudHandlers.onCancel(),
                },
                formatMessage("crud.cancel"),
              ),
            ),
          );
        }

        if (crudState.mode === "dead_record") {
          const rec = crudState.deadRecord;
          let notice;
          if (rec && rec.status === "superseded") {
            notice = rec.superseded_by
              ? formatMessage("crud.deadSupersededBy", { id: rec.superseded_by })
              : formatMessage("crud.deadSuperseded");
          } else {
            notice = formatMessage("crud.deadDeleted");
          }
          return h(
            "div",
            { className: "litemem-tail-banner litemem-tail-banner-warn", "data-litemem-crud": "dead" },
            h("span", null, notice),
            h(
              "span",
              { className: "litemem-tail-banner-actions" },
              h(
                "button",
                {
                  type: "button",
                  className: "litemem-tail-action-btn",
                  "data-litemem-action": "dismiss",
                  onClick: () => crudHandlers.onCancel(),
                },
                formatMessage("crud.dismiss"),
              ),
            ),
          );
        }

        if (crudState.mode === "confirm_delete" || crudState.mode === "deleting") {
          const loading = Boolean(crudState.loading);
          const deleting = crudState.mode === "deleting" || Boolean(crudState.saving);
          const isConflict = Boolean(crudState.isConflict);
          const hasValidCas =
            typeof crudState.expectedUpdatedAt === "number" &&
            Number.isFinite(crudState.expectedUpdatedAt);
          const conflictCurrent = crudState.conflictCurrent;
          const bannerMessage = loading
            ? formatMessage("crud.loading")
            : crudState.error
              ? crudState.error
              : formatMessage("crud.deletePrompt");
          const canRetryLoad = !loading && !deleting && !hasValidCas && !isConflict;

          return h(
            "div",
            {
              className: `litemem-tail-banner ${isConflict || (!loading && crudState.error) ? "litemem-tail-banner-error" : "litemem-tail-banner-warn"}`,
              "data-litemem-crud": "confirm-delete",
              "data-litemem-conflict": isConflict ? "true" : "false",
            },
            h(
              "span",
              null,
              bannerMessage,
              isConflict && conflictCurrent && conflictCurrent.title
                ? ` (${conflictCurrent.title})`
                : "",
            ),
            h(
              "span",
              { className: "litemem-tail-banner-actions" },
              canRetryLoad
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "litemem-tail-action-btn",
                      "data-litemem-action": "retry-delete-load",
                      onClick: () => crudHandlers.onStartDelete(),
                    },
                    formatMessage("crud.retry"),
                  )
                : null,
              isConflict && !hasValidCas
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "litemem-tail-action-btn",
                      "data-litemem-action": "reload-latest",
                      disabled: deleting,
                      onClick: () => crudHandlers.onStartDelete(),
                    },
                    formatMessage("crud.reloadLatest"),
                  )
                : null,
              h(
                "button",
                {
                  type: "button",
                  className: "litemem-tail-action-btn",
                  "data-litemem-action": "cancel-delete",
                  disabled: deleting,
                  onClick: () => crudHandlers.onCancel(),
                },
                formatMessage("crud.cancel"),
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "litemem-tail-action-btn litemem-tail-action-btn-danger",
                  "data-litemem-action": "confirm-delete",
                  disabled: loading || deleting || !hasValidCas,
                  onClick: () => crudHandlers.onConfirmDelete(),
                },
                deleting
                  ? formatMessage("crud.deleting")
                  : formatMessage(isConflict ? "crud.deleteAnyway" : "crud.confirmDelete"),
              ),
            ),
          );
        }

        if (crudState.mode === "editing" && crudState.form) {
          const form = crudState.form;
          const saving = Boolean(crudState.saving);
          return h(
            "div",
            { className: "litemem-tail-editor", "data-litemem-crud": "editor" },
            crudState.error
              ? h(
                  "div",
                  {
                    className: "litemem-tail-banner litemem-tail-banner-error",
                    "data-litemem-conflict": crudState.isConflict ? "true" : "false",
                  },
                  h("span", null, crudState.error),
                  crudState.isConflict
                    ? h(
                        "span",
                        { className: "litemem-tail-banner-actions" },
                        h(
                          "button",
                          {
                            type: "button",
                            className: "litemem-tail-action-btn",
                            "data-litemem-action": "reload-latest",
                            disabled: saving,
                            onClick: () => crudHandlers.onReloadLatest(),
                          },
                          formatMessage("crud.reloadLatest"),
                        ),
                      )
                    : null,
                )
              : null,
            h(
              "label",
              { className: "litemem-tail-field" },
              h("span", { className: "litemem-tail-field-label" }, formatMessage("crud.field.title")),
              h("input", {
                type: "text",
                className: "litemem-tail-input",
                name: "title",
                value: form.title,
                disabled: saving,
                onChange: (e) => crudHandlers.onFieldChange("title", e.target.value),
              }),
            ),
            h(
              "div",
              { className: "litemem-tail-editor-grid" },
              h(
                "label",
                { className: "litemem-tail-field" },
                h("span", { className: "litemem-tail-field-label" }, formatMessage("crud.field.kind")),
                h(
                  "select",
                  {
                    className: "litemem-tail-select",
                    name: "kind",
                    value: form.kind,
                    disabled: saving,
                    onChange: (e) => crudHandlers.onFieldChange("kind", e.target.value),
                  },
                  h("option", { value: "preference" }, formatMessage("kind.preference")),
                  h("option", { value: "experience" }, formatMessage("kind.experience")),
                  h("option", { value: "fact" }, formatMessage("kind.fact")),
                  h("option", { value: "skill" }, formatMessage("kind.skill")),
                ),
              ),
              h(
                "label",
                { className: "litemem-tail-field" },
                h("span", { className: "litemem-tail-field-label" }, formatMessage("crud.field.scope")),
                h("input", {
                  type: "text",
                  className: "litemem-tail-input",
                  name: "scope",
                  value: form.scope,
                  disabled: saving,
                  onChange: (e) => crudHandlers.onFieldChange("scope", e.target.value),
                }),
              ),
            ),
            h(
              "div",
              { className: "litemem-tail-editor-grid" },
              h(
                "label",
                { className: "litemem-tail-field" },
                h("span", { className: "litemem-tail-field-label" }, formatMessage("crud.field.appliesWhen")),
                h("input", {
                  type: "text",
                  className: "litemem-tail-input",
                  name: "applies_when",
                  value: form.applies_when,
                  disabled: saving,
                  onChange: (e) => crudHandlers.onFieldChange("applies_when", e.target.value),
                }),
              ),
              h(
                "label",
                { className: "litemem-tail-field" },
                h("span", { className: "litemem-tail-field-label" }, formatMessage("crud.field.keywords")),
                h("input", {
                  type: "text",
                  className: "litemem-tail-input",
                  name: "keywords",
                  value: form.keywords,
                  disabled: saving,
                  onChange: (e) => crudHandlers.onFieldChange("keywords", e.target.value),
                }),
              ),
            ),
            h(
              "label",
              { className: "litemem-tail-field" },
              h("span", { className: "litemem-tail-field-label" }, formatMessage("crud.field.content")),
              h("textarea", {
                className: "litemem-tail-textarea",
                name: "content",
                rows: 4,
                value: form.content,
                disabled: saving,
                onChange: (e) => crudHandlers.onFieldChange("content", e.target.value),
              }),
            ),
            h(
              "div",
              { className: "litemem-tail-editor-foot" },
              h(
                "label",
                { className: "litemem-tail-checkbox-label" },
                h("input", {
                  type: "checkbox",
                  name: "pinned",
                  checked: Boolean(form.pinned),
                  disabled: saving,
                  onChange: (e) => crudHandlers.onFieldChange("pinned", Boolean(e.target.checked)),
                }),
                h("span", null, formatMessage("crud.field.pinned")),
              ),
              h(
                "span",
                { className: "litemem-tail-row-actions" },
                h(
                  "button",
                  {
                    type: "button",
                    className: "litemem-tail-action-btn",
                    "data-litemem-action": "cancel-edit",
                    disabled: saving,
                    onClick: () => crudHandlers.onCancel(),
                  },
                  formatMessage("crud.cancel"),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "litemem-tail-action-btn litemem-tail-action-btn-primary",
                    "data-litemem-action": "save-edit",
                    disabled: saving,
                    onClick: () => crudHandlers.onSaveEdit(),
                  },
                  formatMessage(saving ? "crud.saving" : "crud.save"),
                ),
              ),
            ),
          );
        }

        return null;
      }

      function resolveReadScoreIndicator(display) {
        if (!display || typeof display !== "object") return null;
        if (typeof display.vectorScore === "number" && Number.isFinite(display.vectorScore)) {
          const pct = Math.round(Math.max(0, Math.min(1, display.vectorScore)) * 100);
          const hasBm25 = Array.isArray(display.channels) && display.channels.includes("bm25");
          return {
            text: `${pct}%`,
            title: formatMessage(hasBm25 ? "score.vectorHybrid" : "score.vectorOnly", { pct }),
          };
        }
        if (Array.isArray(display.channels) && display.channels.includes("bm25")) {
          return {
            text: "BM25",
            title: formatMessage("score.bm25Only"),
          };
        }
        return null;
      }

      function ReadEntryRow({ item, override, open, onToggle, crudState, justSaved, crudHandlers }) {
        const display = resolveDisplayedItem(item, override);
        const isDeleted = display.liveStatus === "deleted";
        const isSuperseded = display.liveStatus === "superseded";
        const isDead = isDeleted || isSuperseded;
        const sourceKey =
          display.source === "bootstrap" && display.isTitleMap
            ? "source.bootstrapMap"
            : `source.${display.source}`;
        const sourceLabel = formatMessage(sourceKey);
        const kindLabel = display.kind ? formatMessage(`kind.${display.kind}`) : "";
        const shortScope = formatScopeShort(display.scope);
        const preview = !open && display.content ? display.content.trim() : "";
        const scoreIndicator = resolveReadScoreIndicator(display);

        return h(
          "div",
          {
            className: `litemem-tail-item${open ? " litemem-tail-item-open" : ""}${isDeleted ? " litemem-tail-item-deleted" : ""}`,
            "data-memory-id": display.id,
            "data-memory-status": display.liveStatus,
          },
          h(
            "button",
            { type: "button", className: "litemem-tail-row", onClick: onToggle, "aria-expanded": open },
            h(
              "span",
              { className: "litemem-tail-line" },
              h("span", { className: "litemem-tail-badge litemem-tail-badge-source" }, sourceLabel),
              h("span", { className: "litemem-tail-title", title: display.title }, display.title),
              scoreIndicator
                ? h("span", { className: "litemem-tail-score", title: scoreIndicator.title }, scoreIndicator.text)
                : null,
              h("span", { className: "litemem-tail-caret", "aria-hidden": "true" }, open ? "▾" : "▸"),
            ),
            h(
              "span",
              { className: "litemem-tail-meta-tags" },
              isDeleted
                ? h("span", { className: "litemem-tail-badge litemem-tail-badge-deleted" }, formatMessage("badge.deleted"))
                : null,
              isSuperseded
                ? h("span", { className: "litemem-tail-badge litemem-tail-badge-superseded" }, formatMessage("badge.superseded"))
                : null,
              display.pinned && !isDead
                ? h("span", { className: "litemem-tail-badge litemem-tail-badge-pinned" }, formatMessage("badge.pinned"))
                : null,
              kindLabel ? h("span", { className: "litemem-tail-badge" }, kindLabel) : null,
              display.contentMode === "summary"
                ? h("span", { className: "litemem-tail-badge" }, formatMessage("badge.summaryOnly"))
                : null,
              shortScope
                ? h("span", { className: "litemem-tail-badge", title: display.scope }, shortScope)
                : null,
            ),
            preview ? h("span", { className: "litemem-tail-preview" }, preview) : null,
          ),
          open
            ? h(
                "div",
                { className: "litemem-tail-detail" },
                h(
                  "div",
                  { className: "litemem-tail-detail-bar" },
                  h(
                    "div",
                    { className: "litemem-tail-detail-meta" },
                    h(
                      "p",
                      { className: "litemem-tail-kv" },
                      h("strong", null, `${formatMessage("field.id")}: `),
                      display.id,
                      display.scope ? ` · ${formatMessage("field.scope")}: ${display.scope}` : "",
                    ),
                    display.appliesWhen
                      ? h(
                          "p",
                          { className: "litemem-tail-kv" },
                          h("strong", null, `${formatMessage("field.appliesWhen")}: `),
                          display.appliesWhen,
                        )
                      : null,
                    display.query
                      ? h(
                          "p",
                          { className: "litemem-tail-kv" },
                          h("strong", null, `${formatMessage("field.query")}: `),
                          display.query,
                        )
                      : null,
                  ),
                  renderRowActionButtons({ item: display, isDead, crudState, justSaved, crudHandlers }),
                ),
                renderCrudPanel({ crudState, crudHandlers }),
                crudState?.mode === "editing"
                  ? null
                  : display.content && display.content.trim().length > 0
                    ? h("pre", null, display.content)
                    : h(
                        "p",
                        { className: "litemem-tail-empty-content" },
                        formatMessage(display.isTitleMap ? "detail.titleMapOnly" : "detail.noContent"),
                      ),
              )
            : null,
        );
      }

      function WriteEntryRow({ item, override, open, onToggle, crudState, justSaved, crudHandlers }) {
        const display = resolveDisplayedItem(item, override);
        const isDeleted = display.liveStatus === "deleted";
        const isSuperseded = display.liveStatus === "superseded";
        const isDead = isDeleted || isSuperseded;
        const actionLabel = formatMessage(`action.${display.action}`);
        const triggerLabel = formatMessage(`trigger.${display.triggerReason || "revision"}`);
        const kindLabel = display.kind ? formatMessage(`kind.${display.kind}`) : "";
        const shortScope = formatScopeShort(display.scope);
        const title = display.title && display.title.trim().length > 0 ? display.title : display.id;
        const preview = !open && display.content ? display.content.trim() : "";

        return h(
          "div",
          {
            className: `litemem-tail-item${open ? " litemem-tail-item-open" : ""}${isDeleted ? " litemem-tail-item-deleted" : ""}`,
            "data-memory-id": display.id,
            "data-memory-status": display.liveStatus,
          },
          h(
            "button",
            { type: "button", className: "litemem-tail-row", onClick: onToggle, "aria-expanded": open },
            h(
              "span",
              { className: "litemem-tail-line" },
              h(
                "span",
                { className: `litemem-tail-badge litemem-tail-badge-${display.action}` },
                actionLabel,
              ),
              h("span", { className: "litemem-tail-title", title }, title),
              h("span", { className: "litemem-tail-caret", "aria-hidden": "true" }, open ? "▾" : "▸"),
            ),
            h(
              "span",
              { className: "litemem-tail-meta-tags" },
              isDeleted
                ? h("span", { className: "litemem-tail-badge litemem-tail-badge-deleted" }, formatMessage("badge.deleted"))
                : null,
              isSuperseded
                ? h("span", { className: "litemem-tail-badge litemem-tail-badge-superseded" }, formatMessage("badge.superseded"))
                : null,
              display.pinned && !isDead
                ? h("span", { className: "litemem-tail-badge litemem-tail-badge-pinned" }, formatMessage("badge.pinned"))
                : null,
              h("span", { className: "litemem-tail-badge litemem-tail-badge-source" }, triggerLabel),
              kindLabel ? h("span", { className: "litemem-tail-badge" }, kindLabel) : null,
              display.contentMode === "summary"
                ? h("span", { className: "litemem-tail-badge" }, formatMessage("badge.summaryOnly"))
                : null,
              shortScope
                ? h("span", { className: "litemem-tail-badge", title: display.scope }, shortScope)
                : null,
            ),
            preview ? h("span", { className: "litemem-tail-preview" }, preview) : null,
          ),
          open
            ? h(
                "div",
                { className: "litemem-tail-detail" },
                h(
                  "div",
                  { className: "litemem-tail-detail-bar" },
                  h(
                    "div",
                    { className: "litemem-tail-detail-meta" },
                    h(
                      "p",
                      { className: "litemem-tail-kv" },
                      h("strong", null, `${formatMessage("field.id")}: `),
                      display.id,
                      display.scope ? ` · ${formatMessage("field.scope")}: ${display.scope}` : "",
                      typeof display.revisionId === "number"
                        ? ` · ${formatMessage("field.revision")}: #${display.revisionId}`
                        : "",
                    ),
                    display.appliesWhen
                      ? h(
                          "p",
                          { className: "litemem-tail-kv" },
                          h("strong", null, `${formatMessage("field.appliesWhen")}: `),
                          display.appliesWhen,
                        )
                      : null,
                    display.reason
                      ? h(
                          "p",
                          { className: "litemem-tail-kv" },
                          h("strong", null, `${formatMessage("field.reason")}: `),
                          display.reason,
                        )
                      : null,
                  ),
                  renderRowActionButtons({ item: display, isDead, crudState, justSaved, crudHandlers }),
                ),
                renderCrudPanel({ crudState, crudHandlers }),
                crudState?.mode === "editing"
                  ? null
                  : display.content && display.content.trim().length > 0
                    ? h("pre", null, display.content)
                    : h("p", { className: "litemem-tail-empty-content" }, formatMessage("detail.noContent")),
              )
            : null,
        );
      }

      function ReminderEntryRow({ item, open, onToggle }) {
        const status = item.status || "fallback";
        const badgeLabel = formatMessage(`reminder.${status}`);
        const detailText =
          status === "continued"
            ? item.hint || ""
            : status === "fallback"
              ? item.detail || ""
              : "";
        const title =
          detailText.trim().length > 0
            ? detailText.replace(/\s+/gu, " ").trim()
            : formatMessage(`reminder.title.${status}`);
        const expandable = detailText.trim().length > 0;
        return h(
          "div",
          {
            className: "litemem-tail-item",
            "data-reminder-id": item.id,
            "data-reminder-status": status,
          },
          h(
            "button",
            {
              type: "button",
              className: "litemem-tail-row",
              onClick: expandable ? onToggle : undefined,
              "aria-expanded": expandable ? open : undefined,
            },
            h(
              "span",
              { className: "litemem-tail-line" },
              h(
                "span",
                { className: `litemem-tail-badge litemem-tail-badge-reminder-${status}` },
                badgeLabel,
              ),
              h("span", { className: "litemem-tail-title", title }, title),
              expandable
                ? h("span", { className: "litemem-tail-caret", "aria-hidden": "true" }, open ? "▾" : "▸")
                : null,
            ),
          ),
          expandable && open
            ? h("div", { className: "litemem-tail-detail" }, h("pre", null, detailText))
            : null,
        );
      }

      function formatReminderPillSuffix(reminders) {
        if (!Array.isArray(reminders) || reminders.length === 0) return "";
        if (reminders.some((r) => r.status === "reviewing")) {
          return formatMessage("reminder.pill.reviewing");
        }
        const continuedCount = reminders.filter((r) => r.status === "continued").length;
        if (continuedCount > 0) {
          return formatMessage("reminder.pill.continued", { count: continuedCount });
        }
        if (reminders.some((r) => r.status === "passed")) {
          return formatMessage("reminder.pill.passed");
        }
        return formatMessage("reminder.pill.fallback");
      }

      function formatPillLabel(readCount, writeCount, reminders, live) {
        const prefix = live ? "pill.live" : "pill";
        let base;
        if (readCount > 0 && writeCount > 0) {
          base = formatMessage(`${prefix}.both`, { reads: readCount, writes: writeCount });
        } else if (readCount > 0) {
          base = formatMessage(`${prefix}.readOnly`, { reads: readCount });
        } else if (writeCount > 0) {
          base = formatMessage(`${prefix}.writeOnly`, { writes: writeCount });
        } else {
          base = formatMessage(`${prefix}.base`);
        }
        const reminderSuffix = formatReminderPillSuffix(reminders);
        return reminderSuffix ? `${base} · ${reminderSuffix}` : base;
      }

      const EMPTY_DOCK_CHAT_STATE = Object.freeze({
        activeTurnNumber: null,
        hasLoadedTurns: false,
        chatActivity: EMPTY_CHAT_ACTIVITY,
      });

      const EMPTY_MERGED_ACTIVITY = Object.freeze({
        reads: Object.freeze([]),
        writes: Object.freeze([]),
        reminders: Object.freeze([]),
      });

      function buildEditFormFromRecord(memory) {
        return {
          title: typeof memory?.title === "string" ? memory.title : "",
          kind:
            memory?.kind === "preference" ||
            memory?.kind === "experience" ||
            memory?.kind === "fact" ||
            memory?.kind === "skill"
              ? memory.kind
              : "fact",
          scope: typeof memory?.scope === "string" && memory.scope ? memory.scope : "global",
          applies_when: typeof memory?.applies_when === "string" ? memory.applies_when : "",
          keywords: typeof memory?.keywords === "string" ? memory.keywords : "",
          pinned: Boolean(memory?.pinned),
          content: typeof memory?.content === "string" ? memory.content : "",
        };
      }

      function useTurnMemoryActivityView({
        store,
        sessionId,
        turnNumber,
        active,
        keepSubscribed,
        chatActivity,
        refreshTrigger,
        live,
      }) {
        const [hostState, setHostState] = React.useState(() => store.getSnapshot(sessionId));
        const [open, setOpen] = React.useState(false);
        const [expandedKey, setExpandedKey] = React.useState(null);
        const [rowCrudState, setRowCrudState] = React.useState(null);
        const [savedNotice, setSavedNotice] = React.useState(null);
        const crudAbortRef = React.useRef(null);
        const savedTimerRef = React.useRef(null);
        const rowCrudRef = React.useRef(null);
        rowCrudRef.current = rowCrudState;

        const abortCrud = React.useCallback(() => {
          if (crudAbortRef.current) {
            try {
              crudAbortRef.current.abort();
            } catch {
              // Ignore abort errors
            }
            crudAbortRef.current = null;
          }
        }, []);

        const clearSavedTimer = React.useCallback(() => {
          if (savedTimerRef.current !== null) {
            clearTimeout(savedTimerRef.current);
            savedTimerRef.current = null;
          }
        }, []);

        React.useEffect(() => {
          abortCrud();
          clearSavedTimer();
          setOpen(false);
          setExpandedKey(null);
          setRowCrudState(null);
          setSavedNotice(null);
          setHostState(store.getSnapshot(sessionId));
        }, [sessionId, turnNumber, active, abortCrud, clearSavedTimer]);

        React.useEffect(() => {
          return () => {
            abortCrud();
            clearSavedTimer();
          };
        }, [abortCrud, clearSavedTimer]);

        React.useEffect(() => {
          if (!sessionId || !keepSubscribed) return undefined;
          const sync = () => setHostState(store.getSnapshot(sessionId));
          const unsub = store.subscribe(sessionId, sync);
          sync();
          void store.refresh(sessionId);
          return unsub;
        }, [sessionId, keepSubscribed]);

        React.useEffect(() => {
          if (!sessionId || !active || refreshTrigger === undefined || refreshTrigger === "") return;
          void store.refresh(sessionId);
        }, [sessionId, active, refreshTrigger]);

        const handleToggleOpen = React.useCallback(() => {
          setOpen((prev) => {
            const next = !prev;
            if (!next) {
              abortCrud();
              setRowCrudState(null);
            } else if (sessionId) {
              const snap = store.getSnapshot(sessionId);
              if (Date.now() - snap.lastFetchedAt > EXPAND_STALE_MS) {
                void store.refresh(sessionId, { force: true });
              }
            }
            return next;
          });
        }, [sessionId, abortCrud]);

        const handleCloseCard = React.useCallback(() => {
          abortCrud();
          setRowCrudState(null);
          setOpen(false);
        }, [abortCrud]);

        const handleToggleRow = React.useCallback(
          (key) => {
            abortCrud();
            setRowCrudState(null);
            setExpandedKey((cur) => (cur === key ? null : key));
          },
          [abortCrud],
        );

        const handleManualRefresh = React.useCallback(() => {
          if (sessionId) void store.refresh(sessionId, { force: true });
        }, [sessionId]);

        const startEditRow = React.useCallback(
          (key, memoryId) => {
            abortCrud();
            const controller = new AbortController();
            crudAbortRef.current = controller;
            setRowCrudState({
              key,
              id: memoryId,
              mode: "loading_edit",
              saving: false,
              error: null,
              isConflict: false,
              conflictCurrent: null,
              deadRecord: null,
              expectedUpdatedAt: undefined,
              form: null,
            });

            void store.getMemory(memoryId, controller.signal, sessionId).then((res) => {
              if (crudAbortRef.current !== controller || controller.signal.aborted) return;
              crudAbortRef.current = null;
              if (!res.ok) {
                if (res.aborted) return;
                setRowCrudState({
                  key,
                  id: memoryId,
                  mode: "error",
                  saving: false,
                  error: res.message || formatMessage("crud.loadError"),
                  isConflict: false,
                  conflictCurrent: null,
                  deadRecord: null,
                  expectedUpdatedAt: undefined,
                  form: null,
                });
                return;
              }
              const mem = res.memory;
              if (mem.status !== "active") {
                setRowCrudState({
                  key,
                  id: memoryId,
                  mode: "dead_record",
                  saving: false,
                  error: null,
                  isConflict: false,
                  conflictCurrent: null,
                  deadRecord: mem,
                  expectedUpdatedAt: mem.updated_at,
                  form: null,
                });
                return;
              }
              setRowCrudState({
                key,
                id: memoryId,
                mode: "editing",
                saving: false,
                error: null,
                isConflict: false,
                conflictCurrent: null,
                deadRecord: null,
                expectedUpdatedAt: mem.updated_at,
                form: buildEditFormFromRecord(mem),
              });
            });
          },
          [sessionId, abortCrud],
        );

        const startDeleteRow = React.useCallback(
          (key, memoryId) => {
            abortCrud();
            const controller = new AbortController();
            crudAbortRef.current = controller;
            setRowCrudState({
              key,
              id: memoryId,
              mode: "confirm_delete",
              loading: true,
              saving: false,
              error: null,
              isConflict: false,
              conflictCurrent: null,
              deadRecord: null,
              expectedUpdatedAt: undefined,
              form: null,
            });

            void store.getMemory(memoryId, controller.signal, sessionId).then((res) => {
              if (crudAbortRef.current !== controller || controller.signal.aborted) return;
              crudAbortRef.current = null;
              if (!res.ok) {
                if (res.aborted) return;
                setRowCrudState({
                  key,
                  id: memoryId,
                  mode: "confirm_delete",
                  loading: false,
                  saving: false,
                  error: res.message || formatMessage("crud.loadError"),
                  isConflict: false,
                  conflictCurrent: null,
                  deadRecord: null,
                  expectedUpdatedAt: undefined,
                  form: null,
                });
                return;
              }
              const mem = res.memory;
              if (mem.status !== "active") {
                if (sessionId) {
                  store.setMemoryOverride(sessionId, mem);
                }
                setRowCrudState({
                  key,
                  id: memoryId,
                  mode: "dead_record",
                  loading: false,
                  saving: false,
                  error: null,
                  isConflict: false,
                  conflictCurrent: null,
                  deadRecord: mem,
                  expectedUpdatedAt: mem.updated_at,
                  form: null,
                });
                return;
              }
              if (typeof mem.updated_at !== "number" || !Number.isFinite(mem.updated_at)) {
                setRowCrudState({
                  key,
                  id: memoryId,
                  mode: "confirm_delete",
                  loading: false,
                  saving: false,
                  error: formatMessage("crud.missingVersion"),
                  isConflict: false,
                  conflictCurrent: null,
                  deadRecord: null,
                  expectedUpdatedAt: undefined,
                  form: null,
                });
                return;
              }
              if (sessionId) {
                store.setMemoryOverride(sessionId, mem);
              }
              setRowCrudState({
                key,
                id: memoryId,
                mode: "confirm_delete",
                loading: false,
                saving: false,
                error: null,
                isConflict: false,
                conflictCurrent: null,
                deadRecord: null,
                expectedUpdatedAt: mem.updated_at,
                form: null,
              });
            });
          },
          [sessionId, abortCrud],
        );

        const cancelCrud = React.useCallback(() => {
          abortCrud();
          setRowCrudState(null);
        }, [abortCrud]);

        const handleFieldChange = React.useCallback((field, value) => {
          setRowCrudState((prev) => {
            if (!prev || prev.mode !== "editing" || !prev.form) return prev;
            return {
              ...prev,
              form: {
                ...prev.form,
                [field]: value,
              },
            };
          });
        }, []);

        const handleSaveEdit = React.useCallback(() => {
          const cur = rowCrudRef.current;
          if (!cur || cur.mode !== "editing" || !cur.form || cur.saving) return;
          const trimmedTitle = cur.form.title.trim();
          const trimmedScope = cur.form.scope.trim();
          const trimmedContent = cur.form.content.trim();
          if (!trimmedTitle || !trimmedScope || !trimmedContent) {
            setRowCrudState((prev) =>
              prev ? { ...prev, error: formatMessage("crud.validationRequired"), isConflict: false } : prev,
            );
            return;
          }

          abortCrud();
          const controller = new AbortController();
          crudAbortRef.current = controller;
          setRowCrudState((prev) =>
            prev ? { ...prev, saving: true, error: null, isConflict: false, conflictCurrent: null } : prev,
          );

          const body = {
            id: cur.id,
            title: trimmedTitle,
            kind: cur.form.kind,
            scope: trimmedScope,
            applies_when: cur.form.applies_when.trim(),
            keywords: cur.form.keywords.trim(),
            pinned: Boolean(cur.form.pinned),
            content: trimmedContent,
            ...(typeof cur.expectedUpdatedAt === "number"
              ? { expected_updated_at: cur.expectedUpdatedAt }
              : {}),
          };

          void store.patchMemory(body, controller.signal, sessionId).then((res) => {
            if (crudAbortRef.current !== controller || controller.signal.aborted) return;
            crudAbortRef.current = null;
            if (res.ok && res.memory) {
              setRowCrudState(null);
              setSavedNotice({ key: cur.key, id: cur.id });
              clearSavedTimer();
              savedTimerRef.current = setTimeout(() => {
                savedTimerRef.current = null;
                setSavedNotice(null);
              }, SAVED_NOTICE_MS);
              if (typeof savedTimerRef.current?.unref === "function") {
                savedTimerRef.current.unref();
              }
              return;
            }
            if (res.aborted) return;
            if (res.status === 409) {
              if (res.current && res.current.status !== "active") {
                setRowCrudState({
                  key: cur.key,
                  id: cur.id,
                  mode: "dead_record",
                  saving: false,
                  error: null,
                  isConflict: true,
                  conflictCurrent: res.current,
                  deadRecord: res.current,
                  expectedUpdatedAt: res.current.updated_at,
                  form: null,
                });
                return;
              }
              setRowCrudState((prev) =>
                prev
                  ? {
                      ...prev,
                      saving: false,
                      error: formatMessage("crud.conflictEdit"),
                      isConflict: true,
                      conflictCurrent: res.current || null,
                    }
                  : prev,
              );
              return;
            }
            setRowCrudState((prev) =>
              prev
                ? {
                    ...prev,
                    saving: false,
                    error: res.message || formatMessage("crud.saveError"),
                    isConflict: false,
                  }
                : prev,
            );
          });
        }, [sessionId, abortCrud, clearSavedTimer]);

        const handleReloadLatest = React.useCallback(() => {
          const cur = rowCrudRef.current;
          if (!cur) return;
          if (cur.conflictCurrent && cur.conflictCurrent.status === "active") {
            if (sessionId) {
              store.setMemoryOverride(sessionId, cur.conflictCurrent);
            }
            setRowCrudState({
              key: cur.key,
              id: cur.id,
              mode: "editing",
              saving: false,
              error: null,
              isConflict: false,
              conflictCurrent: null,
              deadRecord: null,
              expectedUpdatedAt: cur.conflictCurrent.updated_at,
              form: buildEditFormFromRecord(cur.conflictCurrent),
            });
            return;
          }
          startEditRow(cur.key, cur.id);
        }, [sessionId, startEditRow]);

        const handleConfirmDelete = React.useCallback(() => {
          const cur = rowCrudRef.current;
          if (
            !cur ||
            (cur.mode !== "confirm_delete" && cur.mode !== "deleting") ||
            cur.loading ||
            cur.saving ||
            typeof cur.expectedUpdatedAt !== "number" ||
            !Number.isFinite(cur.expectedUpdatedAt)
          ) {
            return;
          }
          abortCrud();
          const controller = new AbortController();
          crudAbortRef.current = controller;
          setRowCrudState((prev) =>
            prev ? { ...prev, mode: "deleting", loading: false, saving: true, error: null } : prev,
          );

          const body = {
            id: cur.id,
            expected_updated_at: cur.expectedUpdatedAt,
          };

          void store.deleteMemory(body, controller.signal, sessionId).then((res) => {
            if (crudAbortRef.current !== controller || controller.signal.aborted) return;
            crudAbortRef.current = null;
            if (res.ok) {
              setRowCrudState(null);
              return;
            }
            if (res.aborted) return;
            if (res.status === 409) {
              if (res.current?.status === "deleted") {
                setRowCrudState(null);
                return;
              }
              if (res.current?.status === "superseded") {
                setRowCrudState({
                  key: cur.key,
                  id: cur.id,
                  mode: "dead_record",
                  loading: false,
                  saving: false,
                  error: null,
                  isConflict: true,
                  conflictCurrent: res.current,
                  deadRecord: res.current,
                  expectedUpdatedAt: res.current.updated_at,
                  form: null,
                });
                return;
              }
              const nextCas =
                typeof res.current?.updated_at === "number" &&
                Number.isFinite(res.current.updated_at)
                  ? res.current.updated_at
                  : undefined;
              setRowCrudState((prev) =>
                prev
                  ? {
                      ...prev,
                      mode: "confirm_delete",
                      loading: false,
                      saving: false,
                      error: formatMessage("crud.conflictDelete"),
                      isConflict: true,
                      conflictCurrent: res.current || null,
                      expectedUpdatedAt: nextCas,
                    }
                  : prev,
              );
              return;
            }
            setRowCrudState((prev) =>
              prev
                ? {
                    ...prev,
                    mode: "confirm_delete",
                    loading: false,
                    saving: false,
                    error: res.message || formatMessage("crud.deleteError"),
                    isConflict: false,
                  }
                : prev,
            );
          });
        }, [sessionId, abortCrud]);

        const merged = React.useMemo(
          () =>
            active && turnNumber > 0
              ? mergeTurnActivity({
                  turnNumber,
                  chatActivity,
                  hostPayload: hostState.data,
                })
              : EMPTY_MERGED_ACTIVITY,
          [active, turnNumber, chatActivity, hostState.data],
        );

        if (!active) {
          return null;
        }

        const readCount = merged.reads.length;
        const writeCount = merged.writes.length;
        const reminderCount = merged.reminders ? merged.reminders.length : 0;
        if (readCount === 0 && writeCount === 0 && reminderCount === 0) {
          return null;
        }

        const pillLabel = formatPillLabel(readCount, writeCount, merged.reminders, live);
        const cardTitle = formatMessage(live ? "card.liveTitle" : "card.title");
        const memoryOverrides = hostState.memoryOverrides || EMPTY_MEMORY_OVERRIDES;

        const makeRowCrudHandlers = (key, memoryId) => ({
          onStartEdit: () => startEditRow(key, memoryId),
          onStartDelete: () => startDeleteRow(key, memoryId),
          onCancel: cancelCrud,
          onFieldChange: handleFieldChange,
          onSaveEdit: handleSaveEdit,
          onReloadLatest: handleReloadLatest,
          onConfirmDelete: handleConfirmDelete,
        });

        return h(
          "div",
          {
            className: live ? "litemem-dock" : "litemem-tail",
            "data-dsh-plugin": live ? DOCK_PLUGIN_ID : PLUGIN_ID,
            "data-litemem-reads": String(readCount),
            "data-litemem-writes": String(writeCount),
            "data-litemem-reminders": String(reminderCount),
            ...(live
              ? {
                  "data-litemem-live": "true",
                  "data-litemem-turn": String(turnNumber),
                }
              : {}),
          },
          h(
            "button",
            {
              type: "button",
              className: `litemem-tail-trigger${live ? " litemem-dock-trigger" : ""}${open ? " litemem-tail-trigger-open" : ""}`,
              "aria-expanded": open,
              onClick: handleToggleOpen,
            },
            live ? h("span", { className: "litemem-dock-pulse", "aria-hidden": "true" }) : null,
            h(LiteMemIcon, { size: 12 }),
            h("span", null, pillLabel),
            h("span", { className: "litemem-tail-caret", "aria-hidden": "true" }, open ? "▾" : "▸"),
          ),
          open
            ? h(
                "div",
                {
                  className: `litemem-tail-card${live ? " litemem-dock-card" : ""}`,
                  role: "region",
                  "aria-label": cardTitle,
                },
                h(
                  "div",
                  { className: "litemem-tail-head" },
                  h(
                    "span",
                    { className: "litemem-tail-heading" },
                    live ? h("span", { className: "litemem-dock-pulse", "aria-hidden": "true" }) : null,
                    h(LiteMemIcon, { size: 13 }),
                    h("span", null, cardTitle),
                  ),
                  h(
                    "span",
                    { className: "litemem-tail-head-actions" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "litemem-tail-icon-btn",
                        title: formatMessage("card.refresh"),
                        onClick: handleManualRefresh,
                        disabled: hostState.loading,
                      },
                      "↻",
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "litemem-tail-icon-btn",
                        title: formatMessage("card.close"),
                        onClick: handleCloseCard,
                      },
                      "✕",
                    ),
                  ),
                ),
                readCount > 0
                  ? h(
                      "section",
                      { className: "litemem-tail-section", "data-section": "reads" },
                      h(
                        "div",
                        { className: "litemem-tail-section-head" },
                        h("span", null, formatMessage("section.reads")),
                        h("span", { className: "litemem-tail-section-count" }, String(readCount)),
                      ),
                      merged.reads.map((item, idx) => {
                        const key = `r:${item.source}:${item.id}:${item.isTitleMap ? "m" : "f"}:${idx}`;
                        const override = memoryOverrides.get(item.id) || null;
                        return h(ReadEntryRow, {
                          key,
                          item,
                          override,
                          open: expandedKey === key,
                          onToggle: () => handleToggleRow(key),
                          crudState: rowCrudState && rowCrudState.key === key ? rowCrudState : null,
                          justSaved: Boolean(savedNotice && savedNotice.key === key),
                          crudHandlers: makeRowCrudHandlers(key, item.id),
                        });
                      }),
                    )
                  : null,
                writeCount > 0
                  ? h(
                      "section",
                      { className: "litemem-tail-section", "data-section": "writes" },
                      h(
                        "div",
                        { className: "litemem-tail-section-head" },
                        h("span", null, formatMessage("section.writes")),
                        h("span", { className: "litemem-tail-section-count" }, String(writeCount)),
                      ),
                      merged.writes.map((item, idx) => {
                        const key = `w:${item.action}:${item.id}:${item.revisionId ?? idx}`;
                        const override = memoryOverrides.get(item.id) || null;
                        return h(WriteEntryRow, {
                          key,
                          item,
                          override,
                          open: expandedKey === key,
                          onToggle: () => handleToggleRow(key),
                          crudState: rowCrudState && rowCrudState.key === key ? rowCrudState : null,
                          justSaved: Boolean(savedNotice && savedNotice.key === key),
                          crudHandlers: makeRowCrudHandlers(key, item.id),
                        });
                      }),
                    )
                  : null,
                reminderCount > 0
                  ? h(
                      "section",
                      { className: "litemem-tail-section", "data-section": "reminders" },
                      h(
                        "div",
                        { className: "litemem-tail-section-head" },
                        h("span", null, formatMessage("section.reminders")),
                        h("span", { className: "litemem-tail-section-count" }, String(reminderCount)),
                      ),
                      merged.reminders.map((item, idx) => {
                        const key = `rem:${item.id}:${idx}`;
                        return h(ReminderEntryRow, {
                          key,
                          item,
                          open: expandedKey === key,
                          onToggle: () => handleToggleRow(key),
                        });
                      }),
                    )
                  : null,
              )
            : null,
        );
      }

      function createTurnMemoryTailComponent(store) {
        return function TurnMemoryTail(props) {
          const { sessionId, turn, seq, useChat } = props;
          const turnNumber = typeof turn?.turn === "number" ? turn.turn : 0;
          useLocaleId();

          // Referentially-stable useChat selector (safe under React useSyncExternalStore)
          const chatCacheRef = React.useRef({ sig: "", value: EMPTY_CHAT_ACTIVITY });
          const chatActivity =
            typeof useChat === "function"
              ? useChat((snapshot) => {
                  const extracted = extractTurnChatActivity(snapshot, turnNumber);
                  if (extracted.signature === chatCacheRef.current.sig) {
                    return chatCacheRef.current.value;
                  }
                  chatCacheRef.current = { sig: extracted.signature, value: extracted };
                  return extracted;
                })
              : EMPTY_CHAT_ACTIVITY;

          return useTurnMemoryActivityView({
            store,
            sessionId,
            turnNumber,
            active: turnNumber > 0,
            keepSubscribed: Boolean(sessionId),
            chatActivity,
            refreshTrigger: seq,
            live: false,
          });
        };
      }

      function createRunningTurnMemoryDockComponent(store) {
        return function RunningTurnMemoryDock(props) {
          const { sessionId, useChat } = props;
          useLocaleId();

          // Referentially-stable useChat selector (safe under React useSyncExternalStore)
          const dockChatCacheRef = React.useRef({ sig: "", value: EMPTY_DOCK_CHAT_STATE });
          const dockChatState =
            typeof useChat === "function"
              ? useChat((snapshot) => {
                  const activeTurnNumber = resolveActiveOpenTurn(snapshot);
                  const hasLoadedTurns = collectLoadedTurns(snapshot).turns.length > 0;
                  const chatActivity =
                    activeTurnNumber !== null
                      ? extractTurnChatActivity(snapshot, activeTurnNumber)
                      : EMPTY_CHAT_ACTIVITY;
                  const sig = `${activeTurnNumber ?? ""}|${hasLoadedTurns ? 1 : 0}|${chatActivity.signature}`;
                  if (sig === dockChatCacheRef.current.sig) {
                    return dockChatCacheRef.current.value;
                  }
                  const nextValue = { activeTurnNumber, hasLoadedTurns, chatActivity };
                  dockChatCacheRef.current = { sig, value: nextValue };
                  return nextValue;
                })
              : EMPTY_DOCK_CHAT_STATE;

          const activeTurnNumber = dockChatState.activeTurnNumber;
          const active = activeTurnNumber !== null && activeTurnNumber > 0;

          return useTurnMemoryActivityView({
            store,
            sessionId,
            turnNumber: active ? activeTurnNumber : 0,
            active,
            keepSubscribed: Boolean(sessionId) && (active || dockChatState.hasLoadedTurns),
            chatActivity: dockChatState.chatActivity,
            refreshTrigger: active
              ? `${activeTurnNumber}:${dockChatState.chatActivity.signature}`
              : "",
            live: true,
          });
        };
      }

      function SessionMemoryMode({ sessionId, store = defaultStore }) {
        useLocaleId();
        const [data, setData] = React.useState(null);
        const panelId = React.useId();
        const anchor = "--litemem-" + panelId.replace(/[^a-z0-9_-]/gi, "");
        const [status, setStatus] = React.useState("idle");
        React.useEffect(() => {
          if (!sessionId) return;
          const sync = () => setData(store.getSnapshot(sessionId).data);
          const unsubscribe = store.subscribe(sessionId, sync);
          sync();
          void store.refresh(sessionId);
          return unsubscribe;
        }, [sessionId, store]);
        if (!sessionId || data?.sessionId !== sessionId || typeof data.readOnly !== "boolean") return null;
        const pending = status === "pending";
        const label = formatMessage(data.readOnly ? "modeReadOnly" : "modeWritable");
        return h("div", { className: "litemem-session-mode" },
          h("button", {
            type: "button", className: "litemem-mode-trigger", title: label,
            "aria-label": label, popoverTarget: panelId, style: { anchorName: anchor },
            "data-read-only": String(data.readOnly),
          }, formatMessage(data.readOnly ? "badgeReadOnly" : "badgeWritable")),
          h("div", { id: panelId, popover: "auto", className: "litemem-mode-panel", style: { positionAnchor: anchor } },
            h("strong", { role: "status" }, label),
            h("p", null, formatMessage(data.readOnly ? "modeHint" : "modeEnabled")),
            data.readOnly && h("button", {
              type: "button", disabled: pending,
              onClick: async () => {
                setStatus("pending");
                setStatus(await store.enableWrites(sessionId) ? "idle" : "failed");
              },
            }, formatMessage(pending ? "enablingWrites" : "enableWrites")),
            data.readOnly && status === "failed" && h("p", { role: "alert" }, formatMessage("modeFailed")),
          ),
        );
      }

      const TurnMemoryTail = createTurnMemoryTailComponent(defaultStore);
      const RunningTurnMemoryDock = createRunningTurnMemoryDockComponent(defaultStore);

      return {
        inject: ["slots"],
        apply(ctx) {
          const disposers = [];

          // Optional live locale attachment (never blocks mount if locale service is absent)
          if (typeof ctx.inject === "function") {
            try {
              const localeFork = ctx.inject(["locale"], (scope) => {
                const service = scope?.get ? scope.get("locale") : scope?.locale;
                if (!service) return undefined;
                attachedLocaleService = service;
                const emit = () => {
                  for (const fn of [...localeListeners]) {
                    try {
                      fn();
                    } catch {
                      // Ignore
                    }
                  }
                };
                emit();
                const unsub =
                  typeof service.subscribe === "function" ? service.subscribe(emit) : null;
                return () => {
                  if (typeof unsub === "function") unsub();
                  if (attachedLocaleService === service) attachedLocaleService = null;
                };
              });
              disposers.push(() => localeFork?.dispose?.());
            } catch {
              // Ignore optional locale injection errors
            }
          }

          try {
            installStyles();
          } catch {
            // Non-fatal in non-DOM test environments
          }

          const slots = ctx.slots || (typeof ctx.get === "function" ? ctx.get("slots") : null);
          if (slots && typeof slots.inject === "function" && typeof slots.register === "function") {
            try {
              const disposeTail = slots.inject("conversation.chat.turnTail", () =>
                slots.register(
                  {
                    name: "conversation.chat.turnTail",
                    id: PLUGIN_ID,
                    order: 15,
                    inject: (sessionId) => ({ sessionId }),
                  },
                  TurnMemoryTail,
                ),
              );
              if (typeof disposeTail === "function") {
                disposers.push(disposeTail);
              }
            } catch (err) {
              if (ctx.logger && typeof ctx.logger.warn === "function") {
                ctx.logger.warn(`[litemem-memory] turnTail slot mount failed: ${err}`);
              }
            }

            try {
              const disposeDock = slots.inject("conversation.input.dock", () =>
                slots.register(
                  {
                    name: "conversation.input.dock",
                    id: DOCK_PLUGIN_ID,
                    order: 15,
                    inject: (sessionId) => ({ sessionId }),
                  },
                  RunningTurnMemoryDock,
                ),
              );
              if (typeof disposeDock === "function") {
                disposers.push(disposeDock);
              }
            } catch (err) {
              if (ctx.logger && typeof ctx.logger.warn === "function") {
                ctx.logger.warn(`[litemem-memory] input.dock slot mount failed: ${err}`);
              }
            }

            const disposeMode = slots.inject("conversation.session.header.actions", () =>
              slots.register({
                name: "conversation.session.header.actions",
                id: "litemem-session-mode",
                order: -5,
                inject: (sessionId) => ({ sessionId }),
              }, ({ sessionId }) => h(SessionMemoryMode, { key: sessionId, sessionId })),
            );
            if (typeof disposeMode === "function") disposers.push(disposeMode);
          }

          let tornDown = false;
          const teardown = () => {
            if (tornDown) return;
            tornDown = true;
            defaultStore.disposeAll();
            while (disposers.length > 0) {
              const fn = disposers.pop();
              try {
                fn?.();
              } catch {
                // Ignore teardown errors
              }
            }
          };

          if (typeof ctx.effect === "function") {
            ctx.effect(() => teardown, "litemem-memory: turnTail & input.dock UI");
          }
          return teardown;
        },
        TurnMemoryTail,
        RunningTurnMemoryDock,
        _internals: {
          PLUGIN_ID,
          DOCK_PLUGIN_ID,
          STYLE_ELEMENT_ID,
          ACTIVITY_ENDPOINT,
          ACTIVITY_STREAM_ENDPOINT,
          MEMORY_ITEM_ENDPOINT,
          nodeTurnNumber,
          isLiteMemContextNode,
          unescapeXml,
          parseXmlAttrs,
          parseLiteMemXmlBlocks,
          extractTurnChatActivity,
          collectLoadedTurns,
          resolveActiveOpenTurn,
          mergeReadItem,
          mergeTurnActivity,
          resolveReadScoreIndicator,
          formatScopeShort,
          formatPillLabel,
          SessionMemoryMode,
          createSessionActivityStore,
          createTurnMemoryTailComponent,
          createRunningTurnMemoryDockComponent,
        },
      };
    },
  });
})();
