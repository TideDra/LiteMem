/**
 * Zero-build DSH Web UI plugin for LiteMem (`@local/dsh-litemem-memory`).
 *
 * Mounted into `conversation.chat.turnTail` — a minimalist per-turn memory
 * activity pill matching DSH's native `记忆来源` style with 0 KV-cache impact.
 *
 * - Reads: parsed directly from `useChat` snapshot nodes for `turn.turn`
 *   (exact `<litemem-bootstrap>`, `<litemem-recall source="recall|fork-watcher">`,
 *   and `memory_search` tool results), enriched/backed by Host turn activity.
 * - Writes: fetched from `GET /api/local/litemem-memory/session-activity?sessionId=<id>`
 *   (live per-turn Write Extractor mutations + `/v1/revisions` cold fallback),
 *   plus exact `trigger_memory_update` tool results in the turn.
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
      const STYLE_ELEMENT_ID = "dsh-litemem-memory-styles";
      const ACTIVITY_ENDPOINT = "/api/local/litemem-memory/session-activity";
      const ACTIVITY_STREAM_ENDPOINT = "/api/local/litemem-memory/session-activity/stream";
      const FETCH_COOLDOWN_MS = 400;
      const EXPAND_STALE_MS = 2000;

      const CSS = `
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
`;

      const STRINGS = {
        zh: {
          "pill.readOnly": "记忆来源 {reads} 条回忆",
          "pill.writeOnly": "记忆更新 {writes} 条变更",
          "pill.both": "记忆来源 · 读 {reads} 条 · 写 {writes} 条",
          "card.title": "本轮记忆活动",
          "card.refresh": "刷新记忆状态",
          "card.close": "关闭",
          "section.reads": "本轮读取",
          "section.writes": "本轮写入",
          "source.bootstrap": "Bootstrap",
          "source.bootstrapMap": "Bootstrap · 标题图",
          "source.recall": "Recall",
          "source.fork-watcher": "Read Watcher",
          "source.memory_search": "Search",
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
          "field.id": "ID",
          "field.scope": "作用域",
          "field.appliesWhen": "适用条件",
          "field.query": "检索词",
          "field.reason": "变更说明",
          "field.revision": "修订号",
          "detail.titleMapOnly": "仅注入标题地图索引（完整正文需通过 memory_search 读取）。",
          "detail.noContent": "无正文内容。",
        },
        en: {
          "pill.readOnly": "Memory sources {reads} recalled",
          "pill.writeOnly": "Memory updated {writes} changes",
          "pill.both": "Memory · {reads} read · {writes} written",
          "card.title": "Turn Memory Activity",
          "card.refresh": "Refresh memory activity",
          "card.close": "Close",
          "section.reads": "Reads this turn",
          "section.writes": "Writes this turn",
          "source.bootstrap": "Bootstrap",
          "source.bootstrapMap": "Bootstrap · Map",
          "source.recall": "Recall",
          "source.fork-watcher": "Read Watcher",
          "source.memory_search": "Search",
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
          "field.id": "ID",
          "field.scope": "Scope",
          "field.appliesWhen": "Applies when",
          "field.query": "Query",
          "field.reason": "Reason",
          "field.revision": "Revision",
          "detail.titleMapOnly": "Title map index entry only (call memory_search for full body).",
          "detail.noContent": "No body content.",
        },
      };

      const READ_SOURCE_ORDER = {
        bootstrap: 0,
        recall: 1,
        "fork-watcher": 2,
        memory_search: 3,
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
        if (document.getElementById(STYLE_ELEMENT_ID)) return;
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
        return {
          source,
          id,
          ...(kind ? { kind } : {}),
          ...(scope ? { scope } : {}),
          title,
          ...(appliesWhen ? { appliesWhen } : {}),
          content,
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

      function parseTitleMapLines(body, bootstrapScope) {
        const items = [];
        const lines = body.split(/\r?\n/);
        const bulletRe =
          /^- \[(preference|experience|fact)\]\s+\(([^,)]+)(?:,\s*[^)]*)?\)\s+(.+?)(?:\s+—\s+when:\s+(.+))?$/u;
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
          for (const item of memItems) reads.push(item);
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
                  ...(typeof item.score === "number" && Number.isFinite(item.score)
                    ? { score: item.score }
                    : {}),
                  ...(query ? { query } : {}),
                  isTitleMap: false,
                });
              }
            } catch {
              // Ignore non-JSON memory_search tool output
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
          .map((r) => `${r.source}:${r.id}:${r.isTitleMap ? 1 : 0}:${r.title}`)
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

      function mergeTurnActivity({ turnNumber, chatActivity, hostPayload }) {
        // 1. Merge reads: useChat snapshot is exact primary source; Host reads enrich/backfill
        const readMap = new Map();
        const readOrder = [];

        const upsertRead = (item) => {
          if (!item || !item.id || !item.source) return;
          const key = `${item.source}:${item.id}:${item.isTitleMap ? "map" : "full"}`;
          const existing = readMap.get(key);
          if (!existing) {
            readMap.set(key, { ...item });
            readOrder.push(key);
          } else {
            readMap.set(key, {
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
              ...(typeof existing.score === "number"
                ? {}
                : typeof item.score === "number"
                  ? { score: item.score }
                  : {}),
              ...(existing.query ? {} : item.query ? { query: item.query } : {}),
            });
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

        return { reads, writes };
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
          if (!entry) return { data: null, loading: false, lastFetchedAt: 0, version: 0 };
          return {
            data: entry.data,
            loading: entry.loading,
            lastFetchedAt: entry.lastFetchedAt,
            version: entry.version,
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
          refresh,
          disposeAll,
        };
      }

      const defaultStore = createSessionActivityStore();

      // ---- UI Components --------------------------------------------------

      function ReadEntryRow({ item, open, onToggle }) {
        const sourceKey =
          item.source === "bootstrap" && item.isTitleMap
            ? "source.bootstrapMap"
            : `source.${item.source}`;
        const sourceLabel = formatMessage(sourceKey);
        const kindLabel = item.kind ? formatMessage(`kind.${item.kind}`) : "";
        const shortScope = formatScopeShort(item.scope);
        const preview = !open && item.content ? item.content.trim() : "";

        return h(
          "div",
          { className: `litemem-tail-item${open ? " litemem-tail-item-open" : ""}` },
          h(
            "button",
            { type: "button", className: "litemem-tail-row", onClick: onToggle, "aria-expanded": open },
            h(
              "span",
              { className: "litemem-tail-line" },
              h("span", { className: "litemem-tail-badge litemem-tail-badge-source" }, sourceLabel),
              h("span", { className: "litemem-tail-title", title: item.title }, item.title),
              typeof item.score === "number"
                ? h("span", { className: "litemem-tail-score" }, item.score.toFixed(2))
                : null,
              h("span", { className: "litemem-tail-caret", "aria-hidden": "true" }, open ? "▾" : "▸"),
            ),
            h(
              "span",
              { className: "litemem-tail-meta-tags" },
              kindLabel ? h("span", { className: "litemem-tail-badge" }, kindLabel) : null,
              shortScope
                ? h("span", { className: "litemem-tail-badge", title: item.scope }, shortScope)
                : null,
            ),
            preview ? h("span", { className: "litemem-tail-preview" }, preview) : null,
          ),
          open
            ? h(
                "div",
                { className: "litemem-tail-detail" },
                h(
                  "p",
                  { className: "litemem-tail-kv" },
                  h("strong", null, `${formatMessage("field.id")}: `),
                  item.id,
                  item.scope ? ` · ${formatMessage("field.scope")}: ${item.scope}` : "",
                ),
                item.appliesWhen
                  ? h(
                      "p",
                      { className: "litemem-tail-kv" },
                      h("strong", null, `${formatMessage("field.appliesWhen")}: `),
                      item.appliesWhen,
                    )
                  : null,
                item.query
                  ? h(
                      "p",
                      { className: "litemem-tail-kv" },
                      h("strong", null, `${formatMessage("field.query")}: `),
                      item.query,
                    )
                  : null,
                item.content && item.content.trim().length > 0
                  ? h("pre", null, item.content)
                  : h(
                      "p",
                      { className: "litemem-tail-empty-content" },
                      formatMessage(item.isTitleMap ? "detail.titleMapOnly" : "detail.noContent"),
                    ),
              )
            : null,
        );
      }

      function WriteEntryRow({ item, open, onToggle }) {
        const actionLabel = formatMessage(`action.${item.action}`);
        const triggerLabel = formatMessage(`trigger.${item.triggerReason || "revision"}`);
        const kindLabel = item.kind ? formatMessage(`kind.${item.kind}`) : "";
        const shortScope = formatScopeShort(item.scope);
        const title = item.title && item.title.trim().length > 0 ? item.title : item.id;
        const preview = !open && item.content ? item.content.trim() : "";

        return h(
          "div",
          { className: `litemem-tail-item${open ? " litemem-tail-item-open" : ""}` },
          h(
            "button",
            { type: "button", className: "litemem-tail-row", onClick: onToggle, "aria-expanded": open },
            h(
              "span",
              { className: "litemem-tail-line" },
              h(
                "span",
                { className: `litemem-tail-badge litemem-tail-badge-${item.action}` },
                actionLabel,
              ),
              h("span", { className: "litemem-tail-title", title }, title),
              h("span", { className: "litemem-tail-caret", "aria-hidden": "true" }, open ? "▾" : "▸"),
            ),
            h(
              "span",
              { className: "litemem-tail-meta-tags" },
              h("span", { className: "litemem-tail-badge litemem-tail-badge-source" }, triggerLabel),
              kindLabel ? h("span", { className: "litemem-tail-badge" }, kindLabel) : null,
              shortScope
                ? h("span", { className: "litemem-tail-badge", title: item.scope }, shortScope)
                : null,
            ),
            preview ? h("span", { className: "litemem-tail-preview" }, preview) : null,
          ),
          open
            ? h(
                "div",
                { className: "litemem-tail-detail" },
                h(
                  "p",
                  { className: "litemem-tail-kv" },
                  h("strong", null, `${formatMessage("field.id")}: `),
                  item.id,
                  item.scope ? ` · ${formatMessage("field.scope")}: ${item.scope}` : "",
                  typeof item.revisionId === "number"
                    ? ` · ${formatMessage("field.revision")}: #${item.revisionId}`
                    : "",
                ),
                item.reason
                  ? h(
                      "p",
                      { className: "litemem-tail-kv" },
                      h("strong", null, `${formatMessage("field.reason")}: `),
                      item.reason,
                    )
                  : null,
                item.content && item.content.trim().length > 0
                  ? h("pre", null, item.content)
                  : h("p", { className: "litemem-tail-empty-content" }, formatMessage("detail.noContent")),
              )
            : null,
        );
      }

      function formatPillLabel(readCount, writeCount) {
        if (readCount > 0 && writeCount > 0) {
          return formatMessage("pill.both", { reads: readCount, writes: writeCount });
        }
        if (readCount > 0) {
          return formatMessage("pill.readOnly", { reads: readCount });
        }
        return formatMessage("pill.writeOnly", { writes: writeCount });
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

          const [hostState, setHostState] = React.useState(() => store.getSnapshot(sessionId));
          const [open, setOpen] = React.useState(false);
          const [expandedKey, setExpandedKey] = React.useState(null);

          React.useEffect(() => {
            setOpen(false);
            setExpandedKey(null);
          }, [sessionId, turnNumber]);

          React.useEffect(() => {
            if (!sessionId) return undefined;
            const sync = () => setHostState(store.getSnapshot(sessionId));
            const unsub = store.subscribe(sessionId, sync);
            sync();
            void store.refresh(sessionId);
            return unsub;
          }, [sessionId]);

          React.useEffect(() => {
            if (!sessionId || seq === undefined) return;
            void store.refresh(sessionId);
          }, [sessionId, seq]);

          const handleToggleOpen = React.useCallback(() => {
            setOpen((prev) => {
              const next = !prev;
              if (next && sessionId) {
                const snap = store.getSnapshot(sessionId);
                if (Date.now() - snap.lastFetchedAt > EXPAND_STALE_MS) {
                  void store.refresh(sessionId, { force: true });
                }
              }
              return next;
            });
          }, [sessionId]);

          const handleManualRefresh = React.useCallback(() => {
            if (sessionId) void store.refresh(sessionId, { force: true });
          }, [sessionId]);

          const merged = React.useMemo(
            () =>
              mergeTurnActivity({
                turnNumber,
                chatActivity,
                hostPayload: hostState.data,
              }),
            [turnNumber, chatActivity, hostState.data],
          );

          const readCount = merged.reads.length;
          const writeCount = merged.writes.length;
          if (readCount === 0 && writeCount === 0) {
            return null;
          }

          const pillLabel = formatPillLabel(readCount, writeCount);

          return h(
            "div",
            {
              className: "litemem-tail",
              "data-dsh-plugin": PLUGIN_ID,
              "data-litemem-reads": String(readCount),
              "data-litemem-writes": String(writeCount),
            },
            h(
              "button",
              {
                type: "button",
                className: `litemem-tail-trigger${open ? " litemem-tail-trigger-open" : ""}`,
                "aria-expanded": open,
                onClick: handleToggleOpen,
              },
              h(LiteMemIcon, { size: 12 }),
              h("span", null, pillLabel),
              h("span", { className: "litemem-tail-caret", "aria-hidden": "true" }, open ? "▾" : "▸"),
            ),
            open
              ? h(
                  "div",
                  {
                    className: "litemem-tail-card",
                    role: "region",
                    "aria-label": formatMessage("card.title"),
                  },
                  h(
                    "div",
                    { className: "litemem-tail-head" },
                    h(
                      "span",
                      { className: "litemem-tail-heading" },
                      h(LiteMemIcon, { size: 13 }),
                      h("span", null, formatMessage("card.title")),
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
                          onClick: () => setOpen(false),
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
                          return h(ReadEntryRow, {
                            key,
                            item,
                            open: expandedKey === key,
                            onToggle: () => setExpandedKey((cur) => (cur === key ? null : key)),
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
                          return h(WriteEntryRow, {
                            key,
                            item,
                            open: expandedKey === key,
                            onToggle: () => setExpandedKey((cur) => (cur === key ? null : key)),
                          });
                        }),
                      )
                    : null,
                )
              : null,
          );
        };
      }

      const TurnMemoryTail = createTurnMemoryTailComponent(defaultStore);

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
            ctx.effect(() => teardown, "litemem-memory: turnTail UI");
          }
          return teardown;
        },
        TurnMemoryTail,
        _internals: {
          PLUGIN_ID,
          STYLE_ELEMENT_ID,
          ACTIVITY_ENDPOINT,
          ACTIVITY_STREAM_ENDPOINT,
          nodeTurnNumber,
          isLiteMemContextNode,
          unescapeXml,
          parseXmlAttrs,
          parseLiteMemXmlBlocks,
          extractTurnChatActivity,
          collectLoadedTurns,
          mergeTurnActivity,
          formatScopeShort,
          formatPillLabel,
          createSessionActivityStore,
          createTurnMemoryTailComponent,
        },
      };
    },
  });
})();
