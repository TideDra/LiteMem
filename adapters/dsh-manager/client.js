/**
 * Zero-build DSH Web UI plugin for the standalone global LiteMem Memory & Skill Manager
 * (`@local/dsh-litemem-manager`).
 *
 * Strictly decoupled from `@local/dsh-litemem-memory` (`adapters/dsh/`):
 * - Mounted into DSH 0.2.3-alpha.4's `sidebar.panellist` (`id: "litemem-manager"`)
 *   and root `main` keyed slot (`key: "litemem-manager"`).
 * - Talks exclusively to Host proxy routes under `/api/local/litemem-manager/*`.
 */
(function registerLiteMemManagerWebClient() {
  if (
    typeof window === "undefined" ||
    !window.__ModuleLoader__ ||
    typeof window.__ModuleLoader__.load !== "function"
  ) {
    return;
  }

  window.__ModuleLoader__.load({
    id: "@local/dsh-litemem-manager",
    factory(require) {
      const React = require("react");
      const h = React.createElement;

      const PANEL_ID = "litemem-manager";
      const STYLE_ELEMENT_ID = "dsh-litemem-manager-styles";
      const PAGE_SIZE = 30;

      const ENDPOINTS = {
        health: "/api/local/litemem-manager/health",
        doctor: "/api/local/litemem-manager/doctor",
        memories: "/api/local/litemem-manager/memories",
        search: "/api/local/litemem-manager/search",
        memory: "/api/local/litemem-manager/memory",
        restore: "/api/local/litemem-manager/memory/restore",
        revisions: "/api/local/litemem-manager/revisions",
      };

      const KINDS = ["preference", "experience", "fact", "skill"];

      const DICT = {
        zh: {
          sidebarLabel: "记忆管理",
          pageTitle: "记忆与技能管理",
          pageSubtitle: "LiteMem 全局持久记忆库",
          refresh: "刷新",
          newMemory: "+ 新建记忆",
          modeHybrid: "Hybrid 混合检索",
          modeBm25: "BM25 仅词法",
          activeMemoriesCount: (n) => `${n} 条活跃`,
          bootstrapBudget: (used, max) => `置顶偏好预算 ${used} / ${max} tokens`,
          tabActive: "全部记忆",
          tabTrash: "回收站与归档",
          tabDoctor: "健康体检",
          searchModeKeyword: "关键词筛选",
          searchModeSemantic: "语义混合检索",
          searchPlaceholderKeyword: "筛选标题、正文、关键词、适用场景…",
          searchPlaceholderSemantic: "输入自然语言或概念进行语义混合检索…",
          searchBtn: "检索",
          clearSearch: "清空",
          kindAll: "全部",
          kindPreference: "偏好",
          kindExperience: "经验",
          kindFact: "事实",
          kindSkill: "技能",
          scopeAll: "全部作用域",
          scopeGlobal: "全局 (global)",
          pinnedOnly: "仅看置顶",
          sortUpdatedAt: "最近更新",
          sortRecallCount: "召回热度",
          sortLastRecalledAt: "最近召回",
          sortCreatedAt: "创建时间",
          statusActive: "活跃",
          statusDeleted: "已删除",
          statusSuperseded: "已被替代",
          pinnedBadge: "置顶",
          recallHits: (n) => `召回 ${n} 次`,
          neverRecalled: "未召回",
          prevPage: "上一页",
          nextPage: "下一页",
          pageSummary: (page, totalPages, total) => `第 ${page} / ${totalPages} 页 · 共 ${total} 条`,
          semanticCount: (n, mode) => `语义检索命中 ${n} 条（${mode === "hybrid" ? "Hybrid" : "BM25"}）`,
          loading: "加载中…",
          emptyActive: "当前筛选条件下没有匹配的活跃记忆。",
          emptySemantic: "没有找到相关记忆，可尝试换个表达或放宽筛选条件。",
          emptyTrash: "回收站与归档中没有匹配记录。",
          selectPrompt: "从左侧选择一条记忆查看详情，或点击「+ 新建记忆」。",
          detailLoadingFull: "正在拉取完整内容…",
          detailLoadingTruncated: "正在拉取完整正文，加载完成前暂不可编辑…",
          detailLoadError: "无法拉取完整内容，已禁用编辑以防止覆盖截断正文。",
          retryLoadFullBtn: "重试加载完整内容",
          editBlockedTruncated: "当前仅显示摘要预览，等待完整内容加载后方可编辑。",
          pinAction: "置顶",
          unpinAction: "取消置顶",
          editAction: "编辑",
          deleteAction: "删除",
          confirmDeletePrompt: "确认软删除这条记忆？（可随时在回收站无损恢复）",
          confirmDeleteBtn: "确认删除",
          cancelBtn: "取消",
          restoreAction: "恢复为活跃",
          restoring: "恢复中…",
          saveBtn: "保存更改",
          saving: "保存中…",
          createBtn: "创建记忆",
          creating: "创建中…",
          forceCreateBtn: "仍要创建",
          createHeading: "新建记忆 / 技能",
          editHeading: "编辑记忆",
          fieldKind: "类型",
          fieldScope: "作用域 (scope)",
          fieldTitle: "标题",
          fieldAppliesWhen: "适用场景 (applies_when)",
          fieldKeywords: "关键词 (keywords)",
          fieldContent: "正文内容",
          fieldPinned: "置顶（偏好将优先注入 Bootstrap；技能将置顶于目录）",
          fieldReason: "变更原因（可选，写入审计历史）",
          originLabel: "来源",
          originUser: "用户",
          originAgent: "Agent",
          sessionLabel: "来源会话",
          createdAtLabel: "创建时间",
          updatedAtLabel: "更新时间",
          lastRecalledLabel: "最近召回",
          supersededByLabel: "已被新记忆替代",
          jumpToMemory: "查看",
          conflictBannerTitle: "检测到并发修改冲突 (409 CONFLICT)",
          conflictBannerHint: "该记忆在你打开后已被其他会话或后台写入更新。请重新加载最新版本后再提交。",
          reloadLatestBtn: "重新加载最新版本",
          similarBannerTitle: "发现相似记忆",
          similarBannerHint: "为避免重复记忆，请先确认是否应编辑已有条目，或点击「仍要创建」强制新建。",
          duplicateNotice: "存在内容完全一致的活跃记忆，已为你定位到该条目。",
          hashConflictHint: "存在内容完全一致的活跃记忆，无法直接恢复：",
          revisionsHeading: "变更历史",
          revisionsEmpty: "暂无变更记录。",
          revisionsShowSnapshot: "查看变更前快照",
          revisionsHideSnapshot: "收起快照",
          revActionCreate: "创建",
          revActionUpdate: "更新",
          revActionSupersede: "被替代",
          revActionDelete: "删除",
          doctorNeedsConsolidation: "建议整理",
          doctorHealthy: "状态健康",
          doctorTotalActive: "活跃记忆总数",
          doctorPinnedCount: "置顶条目",
          doctorTotalHits: "累计召回次数",
          doctorNeverRecalled: "从未被召回",
          doctorNearDups: "近重复簇",
          doctorSkillPromote: "Skill 升格 / 吸收候选",
          doctorDeadPaths: "失效本机路径",
          doctorColdStale: "90 天冷事实",
          doctorHotMemories: "热门记忆榜",
          doctorColdMemories: "冷门记忆榜",
          doctorNone: "暂无异常项。",
          doctorPromoteNew: "建议升格为新 Skill",
          doctorAbsorbSkill: "建议吸收至已有 Skill",
          doctorSimilarity: (pct) => `最高相似度 ${pct}%`,
          doctorMissingPaths: "缺失路径",
          doctorAgeDays: (d) => `${d} 天未更新`,
          noticeSaved: "已保存更改。",
          noticeCreated: "已创建新记忆。",
          noticeDeleted: "已移入回收站（可无损恢复）。",
          noticeRestored: "已恢复为活跃记忆。",
          noticePinned: "已置顶。",
          noticeUnpinned: "已取消置顶。",
          serviceOffline: "LiteMem 服务暂不可用，请检查 litemem.service 是否正在运行。",
          validationTitleContent: "标题和正文内容不能为空。",
          bm25Badge: "BM25",
          semanticScoreBadge: (pct) => `${pct}%`,
        },
        en: {
          sidebarLabel: "Memory",
          pageTitle: "Memory & Skill Manager",
          pageSubtitle: "LiteMem Global Persistent Memory Store",
          refresh: "Refresh",
          newMemory: "+ New Memory",
          modeHybrid: "Hybrid",
          modeBm25: "BM25 Only",
          activeMemoriesCount: (n) => `${n} active`,
          bootstrapBudget: (used, max) => `Pinned Bootstrap ${used} / ${max} tokens`,
          tabActive: "Memories",
          tabTrash: "Trash & Archive",
          tabDoctor: "Doctor",
          searchModeKeyword: "Keyword Filter",
          searchModeSemantic: "Semantic Hybrid",
          searchPlaceholderKeyword: "Filter title, content, keywords, applies_when…",
          searchPlaceholderSemantic: "Search semantically with natural language…",
          searchBtn: "Search",
          clearSearch: "Clear",
          kindAll: "All",
          kindPreference: "Preference",
          kindExperience: "Experience",
          kindFact: "Fact",
          kindSkill: "Skill",
          scopeAll: "All scopes",
          scopeGlobal: "Global (global)",
          pinnedOnly: "Pinned only",
          sortUpdatedAt: "Recently updated",
          sortRecallCount: "Most recalled",
          sortLastRecalledAt: "Recently recalled",
          sortCreatedAt: "Newest created",
          statusActive: "Active",
          statusDeleted: "Deleted",
          statusSuperseded: "Superseded",
          pinnedBadge: "Pinned",
          recallHits: (n) => `${n} hits`,
          neverRecalled: "0 hits",
          prevPage: "Previous",
          nextPage: "Next",
          pageSummary: (page, totalPages, total) => `Page ${page} / ${totalPages} · ${total} total`,
          semanticCount: (n, mode) => `${n} results (${mode === "hybrid" ? "Hybrid" : "BM25"})`,
          loading: "Loading…",
          emptyActive: "No active memories match the current filters.",
          emptySemantic: "No matching memories found. Try rephrasing or widening filters.",
          emptyTrash: "No deleted or superseded memories match.",
          selectPrompt: "Select a memory on the left to inspect or click “+ New Memory”.",
          detailLoadingFull: "Loading full content…",
          detailLoadingTruncated: "Loading full content; editing is disabled until full content loads…",
          detailLoadError: "Failed to load full content. Editing is disabled to prevent overwriting with a truncated preview.",
          retryLoadFullBtn: "Retry loading full content",
          editBlockedTruncated: "Showing truncated summary preview; full content must load before editing.",
          pinAction: "Pin",
          unpinAction: "Unpin",
          editAction: "Edit",
          deleteAction: "Delete",
          confirmDeletePrompt: "Soft-delete this memory? (Losslessly restorable from Trash)",
          confirmDeleteBtn: "Confirm Delete",
          cancelBtn: "Cancel",
          restoreAction: "Restore",
          restoring: "Restoring…",
          saveBtn: "Save Changes",
          saving: "Saving…",
          createBtn: "Create Memory",
          creating: "Creating…",
          forceCreateBtn: "Create Anyway",
          createHeading: "New Memory / Skill",
          editHeading: "Edit Memory",
          fieldKind: "Kind",
          fieldScope: "Scope",
          fieldTitle: "Title",
          fieldAppliesWhen: "Applies when",
          fieldKeywords: "Keywords",
          fieldContent: "Content",
          fieldPinned: "Pinned (prioritized in Bootstrap preferences / Skill title map)",
          fieldReason: "Reason (optional, recorded in revision history)",
          originLabel: "Origin",
          originUser: "User",
          originAgent: "Agent",
          sessionLabel: "Source session",
          createdAtLabel: "Created",
          updatedAtLabel: "Updated",
          lastRecalledLabel: "Last recalled",
          supersededByLabel: "Superseded by",
          jumpToMemory: "Inspect",
          conflictBannerTitle: "Concurrent modification conflict (409 CONFLICT)",
          conflictBannerHint: "This memory changed since you opened it. Reload the latest version before saving.",
          reloadLatestBtn: "Reload Latest",
          similarBannerTitle: "Similar memories already exist",
          similarBannerHint: "Consider updating an existing memory instead, or click “Create Anyway” to force create.",
          duplicateNotice: "An identical active memory already exists. Showing that record.",
          hashConflictHint: "Cannot restore because an active memory with identical content exists:",
          revisionsHeading: "Revision History",
          revisionsEmpty: "No revisions recorded.",
          revisionsShowSnapshot: "Show previous snapshot",
          revisionsHideSnapshot: "Hide snapshot",
          revActionCreate: "Create",
          revActionUpdate: "Update",
          revActionSupersede: "Superseded",
          revActionDelete: "Delete",
          doctorNeedsConsolidation: "Needs Consolidation",
          doctorHealthy: "Healthy",
          doctorTotalActive: "Active Memories",
          doctorPinnedCount: "Pinned",
          doctorTotalHits: "Total Recall Hits",
          doctorNeverRecalled: "Never Recalled",
          doctorNearDups: "Near-Duplicate Clusters",
          doctorSkillPromote: "Skill Promotion / Absorption",
          doctorDeadPaths: "Dead Local Paths",
          doctorColdStale: "Cold Stale Facts (90d+)",
          doctorHotMemories: "Hot Memories",
          doctorColdMemories: "Cold Memories",
          doctorNone: "Nothing flagged.",
          doctorPromoteNew: "Promote to new Skill",
          doctorAbsorbSkill: "Absorb into existing Skill",
          doctorSimilarity: (pct) => `Max similarity ${pct}%`,
          doctorMissingPaths: "Missing paths",
          doctorAgeDays: (d) => `${d}d stale`,
          noticeSaved: "Changes saved.",
          noticeCreated: "Memory created.",
          noticeDeleted: "Moved to Trash (restorable anytime).",
          noticeRestored: "Restored to active memories.",
          noticePinned: "Memory pinned.",
          noticeUnpinned: "Memory unpinned.",
          serviceOffline: "LiteMem service is unreachable. Check that litemem.service is running.",
          validationTitleContent: "Title and content are required.",
          bm25Badge: "BM25",
          semanticScoreBadge: (pct) => `${pct}%`,
        },
      };

      let attachedLocaleService = null;
      const localeListeners = new Set();

      function readLocaleCode() {
        try {
          if (attachedLocaleService) {
            if (typeof attachedLocaleService.getSnapshot === "function") {
              const snap = attachedLocaleService.getSnapshot();
              if (typeof snap === "string" && snap.trim()) return snap.trim();
              if (snap && typeof snap.active === "string" && snap.active.trim()) {
                return snap.active.trim();
              }
              if (snap && typeof snap.locale === "string" && snap.locale.trim()) {
                return snap.locale.trim();
              }
            }
            if (typeof attachedLocaleService.getLocale === "function") {
              const loc = attachedLocaleService.getLocale();
              if (typeof loc === "string" && loc.trim()) return loc.trim();
            }
            if (typeof attachedLocaleService.active === "string" && attachedLocaleService.active.trim()) {
              return attachedLocaleService.active.trim();
            }
            if (typeof attachedLocaleService.current === "string" && attachedLocaleService.current.trim()) {
              return attachedLocaleService.current.trim();
            }
            if (typeof attachedLocaleService.locale === "string" && attachedLocaleService.locale.trim()) {
              return attachedLocaleService.locale.trim();
            }
          }
        } catch {
          // Ignore locale service read errors
        }
        if (typeof navigator !== "undefined" && typeof navigator.language === "string") {
          return navigator.language;
        }
        return "zh-CN";
      }

      function resolveLang() {
        return readLocaleCode().toLowerCase().startsWith("zh") ? "zh" : "en";
      }

      function getMessages(lang) {
        return DICT[lang === "en" ? "en" : "zh"];
      }

      function useLang() {
        const [lang, setLang] = React.useState(resolveLang);
        React.useEffect(() => {
          const sync = () => setLang(resolveLang());
          localeListeners.add(sync);
          sync();
          return () => {
            localeListeners.delete(sync);
          };
        }, []);
        return lang;
      }

      /**
       * Format an intuitive search score badge for semantic hybrid search results.
       * Displays vector similarity percentage (e.g. "87%") or "BM25" — NEVER raw RRF
       * scores such as "0.03" or "0.016".
       */
      function formatSearchScoreBadge(item, msg) {
        if (!item || typeof item !== "object") return msg.bm25Badge;
        if (typeof item.vector_score === "number" && Number.isFinite(item.vector_score)) {
          const clamped = Math.max(0, Math.min(1, item.vector_score));
          return msg.semanticScoreBadge(Math.round(clamped * 100));
        }
        return msg.bm25Badge;
      }

      function formatScopeShort(scope, msg) {
        if (!scope || scope === "global") return msg ? msg.scopeGlobal : "global";
        if (scope.startsWith("repo:")) {
          const raw = scope.slice(5).replace(/\/+$/u, "");
          const parts = raw.split("/").filter(Boolean);
          const tail = parts.length > 0 ? parts[parts.length - 1] : raw;
          return `repo:${tail}`;
        }
        return scope;
      }

      function formatTimestamp(ms, lang) {
        if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—";
        try {
          const d = new Date(ms);
          return d.toLocaleString(lang === "zh" ? "zh-CN" : "en-US", {
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          });
        } catch {
          return String(ms);
        }
      }

      function formatKindLabel(kind, msg) {
        switch (kind) {
          case "preference":
            return msg.kindPreference;
          case "experience":
            return msg.kindExperience;
          case "fact":
            return msg.kindFact;
          case "skill":
            return msg.kindSkill;
          default:
            return String(kind || "");
        }
      }

      function formatRevAction(action, msg) {
        switch (action) {
          case "create":
            return msg.revActionCreate;
          case "update":
            return msg.revActionUpdate;
          case "supersede":
            return msg.revActionSupersede;
          case "delete":
            return msg.revActionDelete;
          default:
            return String(action || "");
        }
      }

      const CSS = `
.lmm-page {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  overflow: hidden;
  color: var(--dsw-alias-label-primary, #1f2328);
  background: var(--dsw-alias-bg-base, transparent);
  font-size: 13px;
  line-height: 1.5;
}
.lmm-header {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 18px clamp(16px, 3vw, 32px) 12px max(var(--dsh-frame-leading-clearance, 0px), clamp(16px, 3vw, 32px));
  border-bottom: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.22));
  background: var(--dsw-alias-bg-layer-1, rgba(255, 255, 255, 0.7));
}
.lmm-header-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.lmm-title-group {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}
.lmm-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.lmm-subtitle {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
.lmm-header-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.lmm-health-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.lmm-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 16px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.26));
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08));
  color: var(--dsw-alias-label-secondary, #57606a);
  font-variant-numeric: tabular-nums;
}
.lmm-pill-ok {
  border-color: rgba(34, 197, 94, 0.45);
  color: #15803d;
  background: rgba(34, 197, 94, 0.1);
}
.lmm-pill-warn {
  border-color: rgba(245, 158, 11, 0.5);
  color: #b45309;
  background: rgba(245, 158, 11, 0.12);
}
.lmm-pill-danger {
  border-color: rgba(239, 68, 68, 0.5);
  color: #b91c1c;
  background: rgba(239, 68, 68, 0.12);
}
.lmm-budget {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.lmm-budget-track {
  width: 88px;
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  overflow: hidden;
}
.lmm-budget-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary, #3b82f6);
}
.lmm-budget-fill-warn { background: #f59e0b; }
.lmm-budget-fill-danger { background: #ef4444; }
.lmm-nav-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.lmm-nav-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #57606a);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.lmm-nav-tab:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.1));
}
.lmm-nav-tab-active {
  color: var(--dsw-alias-label-primary, #1f2328);
  background: var(--dsw-alias-interactive-bg-active, rgba(127, 127, 127, 0.15));
  border-color: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.32));
}
.lmm-dot-warn {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #f59e0b;
  display: inline-block;
}
.lmm-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 5px 11px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.34));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, #1f2328);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.lmm-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
}
.lmm-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.lmm-btn-primary {
  background: var(--dsw-alias-brand-primary, #2563eb);
  border-color: var(--dsw-alias-brand-primary, #2563eb);
  color: #ffffff;
}
.lmm-btn-primary:hover:not(:disabled) {
  filter: brightness(1.06);
  background: var(--dsw-alias-brand-primary, #2563eb);
}
.lmm-btn-danger {
  border-color: rgba(239, 68, 68, 0.45);
  color: #dc2626;
}
.lmm-btn-danger:hover:not(:disabled) {
  background: rgba(239, 68, 68, 0.1);
}
.lmm-btn-active {
  border-color: var(--dsw-alias-brand-primary, #2563eb);
  background: rgba(37, 99, 235, 0.12);
  color: var(--dsw-alias-brand-primary, #2563eb);
}
.lmm-banner {
  margin: 10px clamp(16px, 3vw, 32px) 0;
  padding: 8px 12px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3));
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.lmm-banner-ok {
  border-color: rgba(34, 197, 94, 0.45);
  background: rgba(34, 197, 94, 0.1);
}
.lmm-banner-error {
  border-color: rgba(239, 68, 68, 0.5);
  background: rgba(239, 68, 68, 0.1);
  color: #b91c1c;
}
.lmm-banner-warn {
  border-color: rgba(245, 158, 11, 0.5);
  background: rgba(245, 158, 11, 0.12);
}
.lmm-toolbar {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px clamp(16px, 3vw, 32px);
  border-bottom: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.2));
}
.lmm-search-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.lmm-mode-group {
  display: inline-flex;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.34));
  border-radius: var(--dsw-radius-md, 8px);
  overflow: hidden;
}
.lmm-mode-btn {
  padding: 5px 10px;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #57606a);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.lmm-mode-btn-active {
  background: var(--dsw-alias-interactive-bg-active, rgba(127, 127, 127, 0.18));
  color: var(--dsw-alias-label-primary, #1f2328);
  font-weight: 500;
}
.lmm-input, .lmm-select, .lmm-textarea {
  box-sizing: border-box;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.34));
  background: var(--dsw-alias-bg-layer-1, rgba(255, 255, 255, 0.8));
  color: var(--dsw-alias-label-primary, #1f2328);
  font: inherit;
  font-size: 13px;
}
.lmm-search-input {
  flex: 1;
  min-width: 200px;
}
.lmm-textarea {
  width: 100%;
  min-height: 180px;
  resize: vertical;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.55;
}
.lmm-filter-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.lmm-kind-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.lmm-kind-tab {
  padding: 3px 9px;
  border-radius: 999px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #57606a);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  font-variant-numeric: tabular-nums;
}
.lmm-kind-tab-active {
  border-color: var(--dsw-alias-brand-primary, #2563eb);
  background: rgba(37, 99, 235, 0.12);
  color: var(--dsw-alias-label-primary, #1f2328);
  font-weight: 500;
}
.lmm-filter-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.lmm-workspace {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(280px, 420px) minmax(0, 1fr);
  overflow: hidden;
}
@media (max-width: 820px) {
  .lmm-workspace {
    grid-template-columns: 1fr;
    overflow-y: auto;
  }
}
.lmm-list-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.2));
  overflow: hidden;
}
.lmm-list-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.lmm-card {
  box-sizing: border-box;
  width: 100%;
  text-align: left;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: inherit;
  font: inherit;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.lmm-card:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08));
}
.lmm-card-selected {
  border-color: var(--dsw-alias-brand-primary, #2563eb);
  background: rgba(37, 99, 235, 0.08);
}
.lmm-card-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.lmm-card-title {
  font-weight: 600;
  font-size: 13px;
  color: var(--dsw-alias-label-primary, #1f2328);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lmm-card-snippet {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #57606a);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.lmm-badges {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.lmm-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  height: 18px;
  border-radius: var(--dsw-radius-sm, 5px);
  font-size: 10px;
  font-weight: 500;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  color: var(--dsw-alias-label-secondary, #57606a);
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08));
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.lmm-badge-pin {
  border-color: rgba(245, 158, 11, 0.5);
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
}
.lmm-badge-kind-preference { border-color: rgba(168, 85, 247, 0.4); color: #7e22ce; background: rgba(168, 85, 247, 0.1); }
.lmm-badge-kind-experience { border-color: rgba(59, 130, 246, 0.4); color: #1d4ed8; background: rgba(59, 130, 246, 0.1); }
.lmm-badge-kind-fact { border-color: rgba(16, 185, 129, 0.4); color: #047857; background: rgba(16, 185, 129, 0.1); }
.lmm-badge-kind-skill { border-color: rgba(236, 72, 153, 0.4); color: #be185d; background: rgba(236, 72, 153, 0.1); }
.lmm-badge-score {
  border-color: rgba(37, 99, 235, 0.4);
  color: #2563eb;
  background: rgba(37, 99, 235, 0.1);
}
.lmm-pagination {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.2));
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #57606a);
  font-variant-numeric: tabular-nums;
}
.lmm-detail-pane {
  min-height: 0;
  overflow-y: auto;
  padding: 16px clamp(16px, 3vw, 28px) 36px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.lmm-detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.lmm-detail-title {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.lmm-detail-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.lmm-meta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.22));
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.05));
  font-size: 12px;
}
.lmm-meta-label {
  color: var(--dsw-alias-label-tertiary, #6e7781);
  font-size: 11px;
}
.lmm-meta-value {
  color: var(--dsw-alias-label-primary, #1f2328);
  word-break: break-word;
}
.lmm-content-box {
  margin: 0;
  padding: 12px 14px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.04));
  white-space: pre-wrap;
  word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.6;
}
.lmm-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.lmm-form-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
}
.lmm-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.lmm-field label {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.lmm-checkbox-row {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  cursor: pointer;
}
.lmm-delete-confirm {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid rgba(239, 68, 68, 0.45);
  background: rgba(239, 68, 68, 0.08);
  font-size: 12px;
}
.lmm-revisions {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.22));
}
.lmm-section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.lmm-rev-item {
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.22));
  background: var(--dsw-alias-bg-layer-1, transparent);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}
.lmm-rev-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.lmm-snapshot-pre {
  margin: 4px 0 0;
  padding: 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08));
  white-space: pre-wrap;
  word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
}
.lmm-doctor-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px clamp(16px, 3vw, 32px) 36px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.lmm-stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 10px;
}
.lmm-stat-card {
  padding: 12px 14px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.04));
}
.lmm-stat-num {
  font-size: 20px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.lmm-doctor-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.lmm-doctor-card {
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  background: var(--dsw-alias-bg-layer-1, transparent);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.lmm-doctor-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.lmm-empty {
  padding: 24px 12px;
  text-align: center;
  color: var(--dsw-alias-label-tertiary, #6e7781);
  font-size: 13px;
}
`;

      function installStyles() {
        if (typeof document === "undefined" || !document.head) return;
        let el = document.getElementById(STYLE_ELEMENT_ID);
        if (!el) {
          el = document.createElement("style");
          el.id = STYLE_ELEMENT_ID;
          el.textContent = CSS;
          document.head.append(el);
        }
      }

      function removeStyles() {
        if (typeof document === "undefined") return;
        const el = document.getElementById(STYLE_ELEMENT_ID);
        if (el && typeof el.remove === "function") {
          el.remove();
        }
      }

      async function apiFetch(url, options) {
        const res = await fetch(url, {
          credentials: "same-origin",
          ...(options || {}),
          headers: {
            accept: "application/json",
            ...(options && options.body ? { "content-type": "application/json" } : {}),
            ...((options && options.headers) || {}),
          },
        });
        let data = null;
        try {
          data = await res.json();
        } catch {
          data = null;
        }
        return { ok: res.ok, status: res.status, data };
      }

      function MemoryManagerPanelIcon(props) {
        const size = props && typeof props.size === "number" ? props.size : 18;
        const isActive = Boolean(props && props.active);
        return h(
          "svg",
          {
            width: size,
            height: size,
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            strokeWidth: isActive ? "2" : "1.75",
            strokeLinecap: "round",
            strokeLinejoin: "round",
            "data-active": isActive ? "true" : "false",
            "aria-hidden": "true",
          },
          h("rect", { x: "3.5", y: "4", width: "17", height: "16", rx: "2.5" }),
          h("path", { d: "M8.5 4v16" }),
          h("path", { d: "M12 9h5" }),
          h("path", { d: "M12 13h5" }),
          h("path", { d: "M12 17h3" }),
        );
      }

      function makeEmptyForm(defaultScope) {
        return {
          kind: "experience",
          scope: defaultScope || "global",
          title: "",
          applies_when: "",
          keywords: "",
          content: "",
          pinned: false,
          reason: "",
        };
      }

      function formFromMemory(mem) {
        return {
          kind: mem.kind || "experience",
          scope: mem.scope || "global",
          title: mem.title || "",
          applies_when: mem.applies_when || "",
          keywords: mem.keywords || "",
          content: mem.content || "",
          pinned: Boolean(mem.pinned),
          reason: "",
        };
      }

      function MemoryManagerPage() {
        const lang = useLang();
        const msg = getMessages(lang);

        // Top-level view: "active" | "trash" | "doctor"
        const [view, setView] = React.useState("active");
        const [trashStatus, setTrashStatus] = React.useState("deleted");

        // Health & Doctor state
        const [health, setHealth] = React.useState(null);
        const [doctor, setDoctor] = React.useState(null);
        const [doctorLoading, setDoctorLoading] = React.useState(false);

        // Filter / Search / Pagination state
        const [searchMode, setSearchMode] = React.useState("keyword"); // "keyword" | "semantic"
        const [searchInput, setSearchInput] = React.useState("");
        const [appliedQuery, setAppliedQuery] = React.useState("");
        const [kindFilter, setKindFilter] = React.useState("");
        const [scopeFilter, setScopeFilter] = React.useState("");
        const [pinnedOnly, setPinnedOnly] = React.useState(false);
        const [sortBy, setSortBy] = React.useState("updated_at");
        const [offset, setOffset] = React.useState(0);

        // List & Facets state
        const [memories, setMemories] = React.useState([]);
        const [total, setTotal] = React.useState(0);
        const [scopes, setScopes] = React.useState(["global"]);
        const [countsByKind, setCountsByKind] = React.useState({
          preference: 0,
          experience: 0,
          fact: 0,
          skill: 0,
        });
        const [countsByStatus, setCountsByStatus] = React.useState({
          active: 0,
          superseded: 0,
          deleted: 0,
        });
        const [semanticResults, setSemanticResults] = React.useState([]);
        const [semanticMode, setSemanticMode] = React.useState("hybrid");
        const [listLoading, setListLoading] = React.useState(false);

        // Selected item, live detail, hydration guard, CRUD, revisions
        const [selectedId, setSelectedId] = React.useState(null);
        const [detail, setDetail] = React.useState(null);
        const [detailLoading, setDetailLoading] = React.useState(false);
        const [fullHydrationState, setFullHydrationState] = React.useState("idle"); // "idle" | "loading" | "ready" | "error"
        const [detailIsTruncatedPreview, setDetailIsTruncatedPreview] = React.useState(false);
        const [detailHydrationError, setDetailHydrationError] = React.useState(null);
        const [revisions, setRevisions] = React.useState([]);
        const [expandedRevs, setExpandedRevs] = React.useState({});

        const [panelMode, setPanelMode] = React.useState("view"); // "view" | "create" | "edit"
        const [form, setForm] = React.useState(() => makeEmptyForm("global"));
        const [submitting, setSubmitting] = React.useState(false);
        const [confirmDeleteId, setConfirmDeleteId] = React.useState(null);
        const [conflictRecord, setConflictRecord] = React.useState(null);
        const [similarCandidates, setSimilarCandidates] = React.useState(null);
        const [restoreConflictMem, setRestoreConflictMem] = React.useState(null);

        const [notice, setNotice] = React.useState(null);
        const [errorMsg, setErrorMsg] = React.useState(null);

        const listReqSeqRef = React.useRef(0);
        const detailReqSeqRef = React.useRef(0);
        const revReqSeqRef = React.useRef(0);

        const loadHealthAndDoctor = React.useCallback(async () => {
          setDoctorLoading(true);
          try {
            const [hRes, dRes] = await Promise.all([
              apiFetch(ENDPOINTS.health),
              apiFetch(ENDPOINTS.doctor),
            ]);
            if (hRes.ok && hRes.data) {
              setHealth(hRes.data);
            } else {
              setErrorMsg((hRes.data && hRes.data.message) || msg.serviceOffline);
            }
            if (dRes.ok && dRes.data) {
              setDoctor(dRes.data);
            }
          } catch {
            setErrorMsg(msg.serviceOffline);
          } finally {
            setDoctorLoading(false);
          }
        }, [msg.serviceOffline]);

        const loadRevisions = React.useCallback(async (memoryId) => {
          if (!memoryId) {
            setRevisions([]);
            return;
          }
          const seq = ++revReqSeqRef.current;
          try {
            const res = await apiFetch(
              `${ENDPOINTS.revisions}?memoryId=${encodeURIComponent(memoryId)}&limit=50`,
            );
            if (seq !== revReqSeqRef.current) return;
            if (res.ok && res.data && Array.isArray(res.data.items)) {
              setRevisions(res.data.items);
            } else {
              setRevisions([]);
            }
          } catch {
            if (seq === revReqSeqRef.current) setRevisions([]);
          }
        }, []);

        const loadLiveDetail = React.useCallback(
          async (memoryId, fallbackRecord, options) => {
            if (!memoryId) {
              setDetail(null);
              setDetailLoading(false);
              setFullHydrationState("idle");
              setDetailIsTruncatedPreview(false);
              setDetailHydrationError(null);
              setRevisions([]);
              return null;
            }
            const isSummaryPreview = Boolean(options && options.isSummary);
            const seq = ++detailReqSeqRef.current;
            setDetail(fallbackRecord || null);
            setDetailLoading(true);
            setFullHydrationState("loading");
            setDetailIsTruncatedPreview(isSummaryPreview);
            setDetailHydrationError(null);
            setConflictRecord(null);
            setRestoreConflictMem(null);
            setConfirmDeleteId(null);
            setExpandedRevs({});
            void loadRevisions(memoryId);
            try {
              const res = await apiFetch(
                `${ENDPOINTS.memory}?id=${encodeURIComponent(memoryId)}`,
              );
              if (seq !== detailReqSeqRef.current) return null;
              if (res.ok && res.data && res.data.memory) {
                setDetail(res.data.memory);
                setDetailIsTruncatedPreview(false);
                setFullHydrationState("ready");
                setDetailHydrationError(null);
                return res.data.memory;
              }
              const errText = (res.data && res.data.message) || msg.detailLoadError;
              setFullHydrationState("error");
              setDetailHydrationError(errText);
              if (!fallbackRecord) {
                setErrorMsg(errText);
              }
              return null;
            } catch {
              if (seq === detailReqSeqRef.current) {
                setFullHydrationState("error");
                setDetailHydrationError(msg.detailLoadError);
                if (!fallbackRecord) {
                  setErrorMsg(msg.serviceOffline);
                }
              }
              return null;
            } finally {
              if (seq === detailReqSeqRef.current) setDetailLoading(false);
            }
          },
          [loadRevisions, msg.detailLoadError, msg.serviceOffline],
        );

        const loadList = React.useCallback(async () => {
          if (view === "doctor") return;
          const seq = ++listReqSeqRef.current;
          setListLoading(true);
          setErrorMsg(null);

          try {
            if (view === "active" && searchMode === "semantic" && appliedQuery.trim().length > 0) {
              const payload = {
                query: appliedQuery.trim(),
                limit: 30,
                include_other_scopes: !scopeFilter,
              };
              if (scopeFilter) payload.scope = scopeFilter;
              if (kindFilter) payload.kinds = [kindFilter];
              const res = await apiFetch(ENDPOINTS.search, {
                method: "POST",
                body: JSON.stringify(payload),
              });
              if (seq !== listReqSeqRef.current) return;
              if (res.ok && res.data && Array.isArray(res.data.results)) {
                const filtered = pinnedOnly
                  ? res.data.results.filter((r) => r.memory && r.memory.pinned)
                  : res.data.results;
                setSemanticResults(filtered);
                setSemanticMode(res.data.mode || "hybrid");
              } else {
                setSemanticResults([]);
                setErrorMsg((res.data && res.data.message) || msg.serviceOffline);
              }
              return;
            }

            const qs = new URLSearchParams();
            qs.set("status", view === "trash" ? trashStatus : "active");
            if (kindFilter) qs.set("kind", kindFilter);
            if (scopeFilter) qs.set("scope", scopeFilter);
            if (view === "active" && pinnedOnly) qs.set("pinned", "true");
            if (sortBy) qs.set("sort", sortBy);
            if (appliedQuery.trim().length > 0) qs.set("q", appliedQuery.trim());
            qs.set("limit", String(PAGE_SIZE));
            qs.set("offset", String(offset));

            const res = await apiFetch(`${ENDPOINTS.memories}?${qs.toString()}`);
            if (seq !== listReqSeqRef.current) return;
            if (res.ok && res.data) {
              setMemories(Array.isArray(res.data.memories) ? res.data.memories : []);
              setTotal(typeof res.data.total === "number" ? res.data.total : 0);
              if (Array.isArray(res.data.scopes) && res.data.scopes.length > 0) {
                setScopes(res.data.scopes);
              }
              if (res.data.counts_by_kind) setCountsByKind(res.data.counts_by_kind);
              if (res.data.counts_by_status) setCountsByStatus(res.data.counts_by_status);
              setSemanticResults([]);
            } else {
              setErrorMsg((res.data && res.data.message) || msg.serviceOffline);
            }
          } catch {
            if (seq === listReqSeqRef.current) setErrorMsg(msg.serviceOffline);
          } finally {
            if (seq === listReqSeqRef.current) setListLoading(false);
          }
        }, [
          view,
          trashStatus,
          searchMode,
          appliedQuery,
          kindFilter,
          scopeFilter,
          pinnedOnly,
          sortBy,
          offset,
          msg.serviceOffline,
        ]);

        React.useEffect(() => {
          void loadHealthAndDoctor();
        }, [loadHealthAndDoctor]);

        React.useEffect(() => {
          void loadList();
        }, [loadList]);

        const handleRefreshAll = React.useCallback(() => {
          setNotice(null);
          setErrorMsg(null);
          void loadHealthAndDoctor();
          void loadList();
          if (selectedId && panelMode === "view") {
            void loadLiveDetail(selectedId);
          }
        }, [loadHealthAndDoctor, loadList, loadLiveDetail, selectedId, panelMode]);

        const openMemoryById = React.useCallback(
          (id, fallbackRecord, targetView, options) => {
            if (targetView) setView(targetView);
            setSelectedId(id);
            setPanelMode("view");
            setSimilarCandidates(null);
            setNotice(null);
            setErrorMsg(null);
            void loadLiveDetail(id, fallbackRecord, options);
          },
          [loadLiveDetail],
        );

        const openCreateForm = React.useCallback(() => {
          setView("active");
          setPanelMode("create");
          setForm(makeEmptyForm(scopeFilter || "global"));
          setConflictRecord(null);
          setSimilarCandidates(null);
          setConfirmDeleteId(null);
          setNotice(null);
          setErrorMsg(null);
        }, [scopeFilter]);

        const openEditForm = React.useCallback(async () => {
          if (
            !detail ||
            detail.status !== "active" ||
            detailIsTruncatedPreview ||
            fullHydrationState !== "ready" ||
            detailLoading ||
            submitting
          ) {
            return;
          }
          const targetId = detail.id;
          const seq = ++detailReqSeqRef.current;
          setDetailLoading(true);
          setFullHydrationState("loading");
          setDetailHydrationError(null);
          setConflictRecord(null);
          setSimilarCandidates(null);
          setConfirmDeleteId(null);
          setNotice(null);
          setErrorMsg(null);
          try {
            const res = await apiFetch(
              `${ENDPOINTS.memory}?id=${encodeURIComponent(targetId)}`,
            );
            if (seq !== detailReqSeqRef.current) return;
            if (res.ok && res.data && res.data.memory) {
              const liveMem = res.data.memory;
              setDetail(liveMem);
              setDetailIsTruncatedPreview(false);
              setFullHydrationState("ready");
              if (liveMem.status !== "active") {
                setPanelMode("view");
                return;
              }
              setForm(formFromMemory(liveMem));
              setPanelMode("edit");
              return;
            }
            const errText = (res.data && res.data.message) || msg.detailLoadError;
            setFullHydrationState("error");
            setDetailHydrationError(errText);
            setErrorMsg(errText);
          } catch {
            if (seq === detailReqSeqRef.current) {
              setFullHydrationState("error");
              setDetailHydrationError(msg.detailLoadError);
              setErrorMsg(msg.serviceOffline);
            }
          } finally {
            if (seq === detailReqSeqRef.current) setDetailLoading(false);
          }
        }, [
          detail,
          detailIsTruncatedPreview,
          fullHydrationState,
          detailLoading,
          submitting,
          msg.detailLoadError,
          msg.serviceOffline,
        ]);

        const handleTogglePin = React.useCallback(async () => {
          if (!detail || submitting) return;
          setSubmitting(true);
          setErrorMsg(null);
          setNotice(null);
          setConflictRecord(null);
          try {
            const nextPinned = !detail.pinned;
            const res = await apiFetch(
              `${ENDPOINTS.memory}?id=${encodeURIComponent(detail.id)}`,
              {
                method: "PATCH",
                body: JSON.stringify({
                  pinned: nextPinned,
                  expected_updated_at: detail.updated_at,
                  reason: nextPinned ? "pinned via Memory Manager" : "unpinned via Memory Manager",
                }),
              },
            );
            if (res.ok && res.data && res.data.memory) {
              setDetail(res.data.memory);
              setDetailIsTruncatedPreview(false);
              setFullHydrationState("ready");
              setDetailHydrationError(null);
              setNotice(nextPinned ? msg.noticePinned : msg.noticeUnpinned);
              void loadList();
              void loadHealthAndDoctor();
              void loadRevisions(detail.id);
            } else if (res.status === 409 && res.data && res.data.current) {
              setConflictRecord(res.data.current);
            } else {
              setErrorMsg((res.data && res.data.message) || msg.serviceOffline);
            }
          } catch {
            setErrorMsg(msg.serviceOffline);
          } finally {
            setSubmitting(false);
          }
        }, [detail, submitting, msg, loadList, loadHealthAndDoctor, loadRevisions]);

        const handleSubmitCreate = React.useCallback(
          async (force) => {
            if (submitting) return;
            if (!form.title.trim() || !form.content.trim()) {
              setErrorMsg(msg.validationTitleContent);
              return;
            }
            setSubmitting(true);
            setErrorMsg(null);
            setNotice(null);
            setSimilarCandidates(null);
            try {
              const payload = {
                kind: form.kind,
                scope: form.scope.trim() || "global",
                title: form.title.trim(),
                applies_when: form.applies_when.trim(),
                keywords: form.keywords.trim(),
                content: form.content.trim(),
                origin: "user",
                pinned: Boolean(form.pinned),
                ...(form.reason.trim() ? { reason: form.reason.trim() } : {}),
                ...(force ? { force: true } : {}),
              };
              const res = await apiFetch(ENDPOINTS.memories, {
                method: "POST",
                body: JSON.stringify(payload),
              });
              if (res.ok && res.data) {
                if (res.data.status === "similar_exists") {
                  setSimilarCandidates(Array.isArray(res.data.similar) ? res.data.similar : []);
                  return;
                }
                if (res.data.status === "duplicate" && res.data.memory) {
                  setNotice(msg.duplicateNotice);
                  openMemoryById(res.data.memory.id, res.data.memory, "active");
                  return;
                }
                if (res.data.memory) {
                  setNotice(msg.noticeCreated);
                  setSelectedId(res.data.memory.id);
                  setDetail(res.data.memory);
                  setDetailIsTruncatedPreview(false);
                  setFullHydrationState("ready");
                  setDetailHydrationError(null);
                  setPanelMode("view");
                  void loadRevisions(res.data.memory.id);
                  void loadList();
                  void loadHealthAndDoctor();
                }
              } else {
                setErrorMsg((res.data && res.data.message) || msg.serviceOffline);
              }
            } catch {
              setErrorMsg(msg.serviceOffline);
            } finally {
              setSubmitting(false);
            }
          },
          [
            submitting,
            form,
            msg,
            openMemoryById,
            loadRevisions,
            loadList,
            loadHealthAndDoctor,
          ],
        );

        const handleSubmitEdit = React.useCallback(async () => {
          if (
            !detail ||
            submitting ||
            detailIsTruncatedPreview ||
            fullHydrationState !== "ready"
          ) {
            return;
          }
          if (!form.title.trim() || !form.content.trim()) {
            setErrorMsg(msg.validationTitleContent);
            return;
          }
          setSubmitting(true);
          setErrorMsg(null);
          setNotice(null);
          setConflictRecord(null);
          try {
            const payload = {
              kind: form.kind,
              scope: form.scope.trim() || "global",
              title: form.title.trim(),
              applies_when: form.applies_when.trim(),
              keywords: form.keywords.trim(),
              content: form.content.trim(),
              pinned: Boolean(form.pinned),
              expected_updated_at: detail.updated_at,
              ...(form.reason.trim() ? { reason: form.reason.trim() } : {}),
            };
            const res = await apiFetch(
              `${ENDPOINTS.memory}?id=${encodeURIComponent(detail.id)}`,
              {
                method: "PATCH",
                body: JSON.stringify(payload),
              },
            );
            if (res.ok && res.data && res.data.memory) {
              setDetail(res.data.memory);
              setDetailIsTruncatedPreview(false);
              setFullHydrationState("ready");
              setDetailHydrationError(null);
              setPanelMode("view");
              setNotice(msg.noticeSaved);
              void loadRevisions(detail.id);
              void loadList();
              void loadHealthAndDoctor();
            } else if (res.status === 409 && res.data && res.data.current) {
              setConflictRecord(res.data.current);
            } else {
              setErrorMsg((res.data && res.data.message) || msg.serviceOffline);
            }
          } catch {
            setErrorMsg(msg.serviceOffline);
          } finally {
            setSubmitting(false);
          }
        }, [
          detail,
          submitting,
          detailIsTruncatedPreview,
          fullHydrationState,
          form,
          msg,
          loadRevisions,
          loadList,
          loadHealthAndDoctor,
        ]);

        const handleConfirmDelete = React.useCallback(async () => {
          if (!detail || submitting) return;
          setSubmitting(true);
          setErrorMsg(null);
          setNotice(null);
          setConflictRecord(null);
          try {
            const res = await apiFetch(
              `${ENDPOINTS.memory}?id=${encodeURIComponent(detail.id)}`,
              {
                method: "DELETE",
                body: JSON.stringify({
                  expected_updated_at: detail.updated_at,
                  reason: "deleted via Memory Manager",
                }),
              },
            );
            if (res.ok) {
              setConfirmDeleteId(null);
              setSelectedId(null);
              setDetail(null);
              setFullHydrationState("idle");
              setDetailIsTruncatedPreview(false);
              setDetailHydrationError(null);
              setRevisions([]);
              setPanelMode("view");
              setNotice(msg.noticeDeleted);
              void loadList();
              void loadHealthAndDoctor();
            } else if (res.status === 409 && res.data && res.data.current) {
              setConfirmDeleteId(null);
              setConflictRecord(res.data.current);
            } else {
              setErrorMsg((res.data && res.data.message) || msg.serviceOffline);
            }
          } catch {
            setErrorMsg(msg.serviceOffline);
          } finally {
            setSubmitting(false);
          }
        }, [detail, submitting, msg, loadList, loadHealthAndDoctor]);

        const handleRestore = React.useCallback(async () => {
          if (!detail || submitting) return;
          setSubmitting(true);
          setErrorMsg(null);
          setNotice(null);
          setConflictRecord(null);
          setRestoreConflictMem(null);
          try {
            const res = await apiFetch(
              `${ENDPOINTS.restore}?id=${encodeURIComponent(detail.id)}`,
              {
                method: "POST",
                body: JSON.stringify({
                  expected_updated_at: detail.updated_at,
                  reason: "restored via Memory Manager",
                }),
              },
            );
            if (res.ok && res.data && res.data.memory) {
              setDetail(res.data.memory);
              setDetailIsTruncatedPreview(false);
              setFullHydrationState("ready");
              setDetailHydrationError(null);
              setNotice(msg.noticeRestored);
              void loadRevisions(detail.id);
              void loadList();
              void loadHealthAndDoctor();
            } else if (res.status === 409 && res.data && res.data.conflicting_memory) {
              setRestoreConflictMem(res.data.conflicting_memory);
            } else if (res.status === 409 && res.data && res.data.current) {
              setConflictRecord(res.data.current);
            } else {
              setErrorMsg((res.data && res.data.message) || msg.serviceOffline);
            }
          } catch {
            setErrorMsg(msg.serviceOffline);
          } finally {
            setSubmitting(false);
          }
        }, [detail, submitting, msg, loadRevisions, loadList, loadHealthAndDoctor]);

        const handleReloadConflict = React.useCallback(() => {
          if (!conflictRecord) return;
          setDetail(conflictRecord);
          setDetailIsTruncatedPreview(false);
          setFullHydrationState("ready");
          setDetailHydrationError(null);
          if (panelMode === "edit") {
            setForm(formFromMemory(conflictRecord));
          }
          setConflictRecord(null);
          void loadRevisions(conflictRecord.id);
        }, [conflictRecord, panelMode, loadRevisions]);

        // Computed header values
        const isHybrid = Boolean(
          health && health.embedding_enabled && Number(health.active_embeddings || 0) > 0,
        );
        const bootstrapUsed = doctor && doctor.summary ? Number(doctor.summary.pinned_preference_tokens || 0) : 0;
        const bootstrapMax = doctor && doctor.summary ? Number(doctor.summary.bootstrap_max_tokens || 5000) : 5000;
        const budgetRatio = bootstrapMax > 0 ? bootstrapUsed / bootstrapMax : 0;
        const budgetPct = Math.min(100, Math.round(budgetRatio * 100));
        const budgetFillClass =
          budgetRatio > 1
            ? "lmm-budget-fill lmm-budget-fill-danger"
            : budgetRatio > 0.8
              ? "lmm-budget-fill lmm-budget-fill-warn"
              : "lmm-budget-fill";
        const trashTotal =
          Number(countsByStatus.deleted || 0) + Number(countsByStatus.superseded || 0);
        const isSemanticActive =
          view === "active" && searchMode === "semantic" && appliedQuery.trim().length > 0;
        const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
        const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

        // Render helpers
        const renderHeader = () =>
          h(
            "header",
            { className: "lmm-header" },
            h(
              "div",
              { className: "lmm-header-top" },
              h(
                "div",
                { className: "lmm-title-group" },
                h("h1", { className: "lmm-title" }, msg.pageTitle),
                h("span", { className: "lmm-subtitle" }, msg.pageSubtitle),
              ),
              h(
                "div",
                { className: "lmm-header-actions" },
                h(
                  "button",
                  {
                    type: "button",
                    className: "lmm-btn",
                    "data-testid": "lmm-refresh-btn",
                    onClick: handleRefreshAll,
                  },
                  msg.refresh,
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "lmm-btn lmm-btn-primary",
                    "data-testid": "lmm-new-btn",
                    onClick: openCreateForm,
                  },
                  msg.newMemory,
                ),
              ),
            ),
            h(
              "div",
              { className: "lmm-health-bar", "data-testid": "lmm-health-bar" },
              health
                ? h(
                    "span",
                    { className: `lmm-pill ${isHybrid ? "lmm-pill-ok" : "lmm-pill-warn"}` },
                    isHybrid ? msg.modeHybrid : msg.modeBm25,
                  )
                : null,
              health && health.embedding_model
                ? h("span", { className: "lmm-pill" }, health.embedding_model)
                : null,
              health
                ? h(
                    "span",
                    { className: "lmm-pill" },
                    msg.activeMemoriesCount(health.active_memories),
                  )
                : null,
              doctor && doctor.summary
                ? h(
                    "div",
                    { className: "lmm-budget", "data-testid": "lmm-bootstrap-budget" },
                    h("span", null, msg.bootstrapBudget(bootstrapUsed, bootstrapMax)),
                    h(
                      "div",
                      { className: "lmm-budget-track" },
                      h("div", {
                        className: budgetFillClass,
                        style: { width: `${budgetPct}%` },
                      }),
                    ),
                  )
                : null,
            ),
            h(
              "nav",
              { className: "lmm-nav-tabs", role: "tablist" },
              h(
                "button",
                {
                  type: "button",
                  role: "tab",
                  "aria-selected": view === "active",
                  "data-testid": "lmm-tab-active",
                  className: `lmm-nav-tab ${view === "active" ? "lmm-nav-tab-active" : ""}`,
                  onClick: () => {
                    setView("active");
                    setOffset(0);
                    setSearchInput("");
                    setAppliedQuery("");
                    setKindFilter("");
                    setScopeFilter("");
                    setPanelMode("view");
                  },
                },
                msg.tabActive,
                h("span", { className: "lmm-badge" }, String(countsByStatus.active || 0)),
              ),
              h(
                "button",
                {
                  type: "button",
                  role: "tab",
                  "aria-selected": view === "trash",
                  "data-testid": "lmm-tab-trash",
                  className: `lmm-nav-tab ${view === "trash" ? "lmm-nav-tab-active" : ""}`,
                  onClick: () => {
                    setView("trash");
                    setOffset(0);
                    setSearchInput("");
                    setAppliedQuery("");
                    setKindFilter("");
                    setScopeFilter("");
                    setPanelMode("view");
                    setSelectedId(null);
                    setDetail(null);
                  },
                },
                msg.tabTrash,
                h("span", { className: "lmm-badge" }, String(trashTotal)),
              ),
              h(
                "button",
                {
                  type: "button",
                  role: "tab",
                  "aria-selected": view === "doctor",
                  "data-testid": "lmm-tab-doctor",
                  className: `lmm-nav-tab ${view === "doctor" ? "lmm-nav-tab-active" : ""}`,
                  onClick: () => {
                    setView("doctor");
                    void loadHealthAndDoctor();
                  },
                },
                msg.tabDoctor,
                doctor && doctor.needs_consolidation
                  ? h("span", { className: "lmm-dot-warn", "aria-hidden": "true" })
                  : null,
              ),
            ),
          );

        const renderToolbar = () =>
          h(
            "div",
            { className: "lmm-toolbar" },
            h(
              "form",
              {
                className: "lmm-search-row",
                onSubmit: (e) => {
                  e.preventDefault();
                  setOffset(0);
                  setAppliedQuery(searchInput);
                },
              },
              view === "active"
                ? h(
                    "div",
                    { className: "lmm-mode-group" },
                    h(
                      "button",
                      {
                        type: "button",
                        "data-testid": "lmm-mode-keyword",
                        className: `lmm-mode-btn ${searchMode === "keyword" ? "lmm-mode-btn-active" : ""}`,
                        onClick: () => {
                          setSearchMode("keyword");
                          setOffset(0);
                        },
                      },
                      msg.searchModeKeyword,
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        "data-testid": "lmm-mode-semantic",
                        className: `lmm-mode-btn ${searchMode === "semantic" ? "lmm-mode-btn-active" : ""}`,
                        onClick: () => {
                          setSearchMode("semantic");
                          setOffset(0);
                        },
                      },
                      msg.searchModeSemantic,
                    ),
                  )
                : h(
                    "div",
                    { className: "lmm-mode-group" },
                    h(
                      "button",
                      {
                        type: "button",
                        "data-testid": "lmm-trash-deleted",
                        className: `lmm-mode-btn ${trashStatus === "deleted" ? "lmm-mode-btn-active" : ""}`,
                        onClick: () => {
                          setTrashStatus("deleted");
                          setOffset(0);
                          setSelectedId(null);
                          setDetail(null);
                        },
                      },
                      `${msg.statusDeleted} (${countsByStatus.deleted || 0})`,
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        "data-testid": "lmm-trash-superseded",
                        className: `lmm-mode-btn ${trashStatus === "superseded" ? "lmm-mode-btn-active" : ""}`,
                        onClick: () => {
                          setTrashStatus("superseded");
                          setOffset(0);
                          setSelectedId(null);
                          setDetail(null);
                        },
                      },
                      `${msg.statusSuperseded} (${countsByStatus.superseded || 0})`,
                    ),
                  ),
              h("input", {
                type: "search",
                className: "lmm-input lmm-search-input",
                "data-testid": "lmm-search-input",
                value: searchInput,
                placeholder:
                  view === "active" && searchMode === "semantic"
                    ? msg.searchPlaceholderSemantic
                    : msg.searchPlaceholderKeyword,
                onChange: (e) => {
                  const val = e.target.value;
                  setSearchInput(val);
                  if (val === "") {
                    setOffset(0);
                    setAppliedQuery("");
                  }
                },
              }),
              h(
                "button",
                { type: "submit", className: "lmm-btn", "data-testid": "lmm-search-submit" },
                msg.searchBtn,
              ),
              appliedQuery
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "lmm-btn",
                      onClick: () => {
                        setSearchInput("");
                        setAppliedQuery("");
                        setOffset(0);
                      },
                    },
                    msg.clearSearch,
                  )
                : null,
            ),
            h(
              "div",
              { className: "lmm-filter-row" },
              h(
                "div",
                { className: "lmm-kind-tabs" },
                h(
                  "button",
                  {
                    type: "button",
                    "data-testid": "lmm-kind-all",
                    className: `lmm-kind-tab ${kindFilter === "" ? "lmm-kind-tab-active" : ""}`,
                    onClick: () => {
                      setKindFilter("");
                      setOffset(0);
                    },
                  },
                  view === "active"
                    ? `${msg.kindAll} (${countsByStatus.active || 0})`
                    : msg.kindAll,
                ),
                ...KINDS.map((k) =>
                  h(
                    "button",
                    {
                      key: k,
                      type: "button",
                      "data-testid": `lmm-kind-${k}`,
                      className: `lmm-kind-tab ${kindFilter === k ? "lmm-kind-tab-active" : ""}`,
                      onClick: () => {
                        setKindFilter(k);
                        setOffset(0);
                      },
                    },
                    view === "active"
                      ? `${formatKindLabel(k, msg)} (${countsByKind[k] || 0})`
                      : formatKindLabel(k, msg),
                  ),
                ),
              ),
              h(
                "div",
                { className: "lmm-filter-controls" },
                h(
                  "select",
                  {
                    className: "lmm-select",
                    "data-testid": "lmm-scope-select",
                    value: scopeFilter,
                    onChange: (e) => {
                      setScopeFilter(e.target.value);
                      setOffset(0);
                    },
                  },
                  h("option", { value: "" }, msg.scopeAll),
                  ...scopes.map((sc) =>
                    h("option", { key: sc, value: sc, title: sc }, formatScopeShort(sc, msg)),
                  ),
                ),
                view === "active"
                  ? h(
                      "button",
                      {
                        type: "button",
                        "data-testid": "lmm-pinned-toggle",
                        className: `lmm-btn ${pinnedOnly ? "lmm-btn-active" : ""}`,
                        onClick: () => {
                          setPinnedOnly((p) => !p);
                          setOffset(0);
                        },
                      },
                      msg.pinnedOnly,
                    )
                  : null,
                !isSemanticActive
                  ? h(
                      "select",
                      {
                        className: "lmm-select",
                        "data-testid": "lmm-sort-select",
                        value: sortBy,
                        onChange: (e) => {
                          setSortBy(e.target.value);
                          setOffset(0);
                        },
                      },
                      h("option", { value: "updated_at" }, msg.sortUpdatedAt),
                      h("option", { value: "recall_count" }, msg.sortRecallCount),
                      h("option", { value: "last_recalled_at" }, msg.sortLastRecalledAt),
                      h("option", { value: "created_at" }, msg.sortCreatedAt),
                    )
                  : null,
              ),
            ),
          );

        const renderMemoryCard = (mem, searchItem) => {
          const isSummaryItem = Boolean(
            searchItem && (searchItem.content_mode === "summary" || searchItem.truncated === true),
          );
          return h(
            "button",
            {
              key: mem.id,
              type: "button",
              "data-testid": `lmm-card-${mem.id}`,
              className: `lmm-card ${selectedId === mem.id && panelMode !== "create" ? "lmm-card-selected" : ""}`,
              onClick: () => openMemoryById(mem.id, mem, undefined, { isSummary: isSummaryItem }),
            },
            h(
              "div",
              { className: "lmm-card-title-row" },
              h("span", { className: "lmm-card-title" }, mem.title),
              searchItem
                ? h(
                    "span",
                    {
                      className: "lmm-badge lmm-badge-score",
                      "data-testid": `lmm-score-${mem.id}`,
                    },
                    formatSearchScoreBadge(searchItem, msg),
                  )
                : null,
            ),
            h(
              "div",
              { className: "lmm-badges" },
              mem.pinned
                ? h("span", { className: "lmm-badge lmm-badge-pin" }, msg.pinnedBadge)
                : null,
              h(
                "span",
                { className: `lmm-badge lmm-badge-kind-${mem.kind}` },
                formatKindLabel(mem.kind, msg),
              ),
              h("span", { className: "lmm-badge", title: mem.scope }, formatScopeShort(mem.scope, msg)),
              h(
                "span",
                { className: "lmm-badge" },
                mem.recall_count > 0 ? msg.recallHits(mem.recall_count) : msg.neverRecalled,
              ),
            ),
            h("div", { className: "lmm-card-snippet" }, mem.applies_when || mem.content),
          );
        };

        const renderForm = (isCreate) =>
          h(
            "div",
            { className: "lmm-form", "data-testid": isCreate ? "lmm-create-form" : "lmm-edit-form" },
            h("h2", { className: "lmm-detail-title" }, isCreate ? msg.createHeading : msg.editHeading),
            conflictRecord
              ? h(
                  "div",
                  { className: "lmm-banner lmm-banner-warn", "data-testid": "lmm-conflict-banner" },
                  h(
                    "div",
                    null,
                    h("strong", null, msg.conflictBannerTitle),
                    h("div", null, msg.conflictBannerHint),
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "lmm-btn",
                      "data-testid": "lmm-reload-latest-btn",
                      onClick: handleReloadConflict,
                    },
                    msg.reloadLatestBtn,
                  ),
                )
              : null,
            similarCandidates && similarCandidates.length > 0
              ? h(
                  "div",
                  { className: "lmm-doctor-card", "data-testid": "lmm-similar-banner" },
                  h("strong", null, msg.similarBannerTitle),
                  h("div", null, msg.similarBannerHint),
                  ...similarCandidates.map((cand) =>
                    h(
                      "div",
                      { key: cand.memory.id, className: "lmm-doctor-row" },
                      h(
                        "span",
                        null,
                        `${cand.memory.title} (${Math.round(Math.max(0, Math.min(1, cand.similarity || 0)) * 100)}%)`,
                      ),
                      h(
                        "button",
                        {
                          type: "button",
                          className: "lmm-btn",
                          onClick: () => openMemoryById(cand.memory.id, cand.memory),
                        },
                        msg.jumpToMemory,
                      ),
                    ),
                  ),
                  h(
                    "div",
                    { className: "lmm-detail-actions" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "lmm-btn lmm-btn-primary",
                        "data-testid": "lmm-force-create-btn",
                        disabled: submitting,
                        onClick: () => void handleSubmitCreate(true),
                      },
                      msg.forceCreateBtn,
                    ),
                  ),
                )
              : null,
            h(
              "div",
              { className: "lmm-form-row" },
              h(
                "div",
                { className: "lmm-field" },
                h("label", null, msg.fieldKind),
                h(
                  "select",
                  {
                    className: "lmm-select",
                    "data-testid": "lmm-form-kind",
                    value: form.kind,
                    onChange: (e) => setForm((f) => ({ ...f, kind: e.target.value })),
                  },
                  ...KINDS.map((k) => h("option", { key: k, value: k }, formatKindLabel(k, msg))),
                ),
              ),
              h(
                "div",
                { className: "lmm-field" },
                h("label", null, msg.fieldScope),
                h("input", {
                  type: "text",
                  className: "lmm-input",
                  "data-testid": "lmm-form-scope",
                  value: form.scope,
                  onChange: (e) => setForm((f) => ({ ...f, scope: e.target.value })),
                }),
              ),
            ),
            h(
              "div",
              { className: "lmm-field" },
              h("label", null, msg.fieldTitle),
              h("input", {
                type: "text",
                className: "lmm-input",
                "data-testid": "lmm-form-title",
                value: form.title,
                onChange: (e) => setForm((f) => ({ ...f, title: e.target.value })),
              }),
            ),
            h(
              "div",
              { className: "lmm-form-row" },
              h(
                "div",
                { className: "lmm-field" },
                h("label", null, msg.fieldAppliesWhen),
                h("input", {
                  type: "text",
                  className: "lmm-input",
                  "data-testid": "lmm-form-applies",
                  value: form.applies_when,
                  onChange: (e) => setForm((f) => ({ ...f, applies_when: e.target.value })),
                }),
              ),
              h(
                "div",
                { className: "lmm-field" },
                h("label", null, msg.fieldKeywords),
                h("input", {
                  type: "text",
                  className: "lmm-input",
                  "data-testid": "lmm-form-keywords",
                  value: form.keywords,
                  onChange: (e) => setForm((f) => ({ ...f, keywords: e.target.value })),
                }),
              ),
            ),
            h(
              "div",
              { className: "lmm-field" },
              h("label", null, msg.fieldContent),
              h("textarea", {
                className: "lmm-textarea",
                "data-testid": "lmm-form-content",
                value: form.content,
                onChange: (e) => setForm((f) => ({ ...f, content: e.target.value })),
              }),
            ),
            h(
              "label",
              { className: "lmm-checkbox-row" },
              h("input", {
                type: "checkbox",
                "data-testid": "lmm-form-pinned",
                checked: Boolean(form.pinned),
                onChange: (e) => setForm((f) => ({ ...f, pinned: Boolean(e.target.checked) })),
              }),
              h("span", null, msg.fieldPinned),
            ),
            h(
              "div",
              { className: "lmm-field" },
              h("label", null, msg.fieldReason),
              h("input", {
                type: "text",
                className: "lmm-input",
                "data-testid": "lmm-form-reason",
                value: form.reason,
                onChange: (e) => setForm((f) => ({ ...f, reason: e.target.value })),
              }),
            ),
            h(
              "div",
              { className: "lmm-detail-actions" },
              h(
                "button",
                {
                  type: "button",
                  className: "lmm-btn lmm-btn-primary",
                  "data-testid": isCreate ? "lmm-create-submit" : "lmm-edit-submit",
                  disabled: submitting,
                  onClick: () =>
                    isCreate ? void handleSubmitCreate(false) : void handleSubmitEdit(),
                },
                submitting
                  ? isCreate
                    ? msg.creating
                    : msg.saving
                  : isCreate
                    ? msg.createBtn
                    : msg.saveBtn,
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "lmm-btn",
                  onClick: () => {
                    setPanelMode("view");
                    setConflictRecord(null);
                    setSimilarCandidates(null);
                  },
                },
                msg.cancelBtn,
              ),
            ),
          );

        const renderRevisions = () =>
          h(
            "section",
            { className: "lmm-revisions", "data-testid": "lmm-revisions-section" },
            h("h3", { className: "lmm-section-title" }, msg.revisionsHeading),
            revisions.length === 0
              ? h("div", { className: "lmm-subtitle" }, msg.revisionsEmpty)
              : revisions.map((rev) => {
                  const isOpen = Boolean(expandedRevs[rev.rev_id]);
                  return h(
                    "div",
                    {
                      key: rev.rev_id,
                      className: "lmm-rev-item",
                      "data-testid": `lmm-rev-${rev.rev_id}`,
                    },
                    h(
                      "div",
                      { className: "lmm-rev-head" },
                      h(
                        "div",
                        { className: "lmm-badges" },
                        h("span", { className: "lmm-badge" }, `#${rev.rev_id}`),
                        h("span", { className: "lmm-badge" }, formatRevAction(rev.action, msg)),
                        rev.source_session
                          ? h("span", { className: "lmm-badge" }, rev.source_session)
                          : null,
                      ),
                      h(
                        "span",
                        { className: "lmm-subtitle" },
                        formatTimestamp(rev.created_at, lang),
                      ),
                    ),
                    rev.reason ? h("div", null, rev.reason) : null,
                    rev.prev_snapshot
                      ? h(
                          "div",
                          null,
                          h(
                            "button",
                            {
                              type: "button",
                              className: "lmm-btn",
                              onClick: () =>
                                setExpandedRevs((prev) => ({
                                  ...prev,
                                  [rev.rev_id]: !prev[rev.rev_id],
                                })),
                            },
                            isOpen ? msg.revisionsHideSnapshot : msg.revisionsShowSnapshot,
                          ),
                          isOpen
                            ? h(
                                "pre",
                                { className: "lmm-snapshot-pre" },
                                JSON.stringify(
                                  {
                                    title: rev.prev_snapshot.title,
                                    status: rev.prev_snapshot.status,
                                    pinned: rev.prev_snapshot.pinned,
                                    scope: rev.prev_snapshot.scope,
                                    content: rev.prev_snapshot.content,
                                  },
                                  null,
                                  2,
                                ),
                              )
                            : null,
                        )
                      : null,
                  );
                }),
          );

        const renderDetailPane = () => {
          if (panelMode === "create") return renderForm(true);
          if (panelMode === "edit" && detail) return renderForm(false);
          if (!detail) {
            return h("div", { className: "lmm-empty" }, detailLoading ? msg.loading : msg.selectPrompt);
          }

          const isActiveMem = detail.status === "active";
          const canEditDetail = Boolean(
            isActiveMem &&
              !detailIsTruncatedPreview &&
              fullHydrationState === "ready" &&
              !detailLoading &&
              !submitting,
          );
          return h(
            React.Fragment,
            null,
            h(
              "div",
              { className: "lmm-detail-head" },
              h(
                "div",
                null,
                h("h2", { className: "lmm-detail-title", "data-testid": "lmm-detail-title" }, detail.title),
                h(
                  "div",
                  { className: "lmm-badges", style: { marginTop: "6px" } },
                  detail.pinned
                    ? h("span", { className: "lmm-badge lmm-badge-pin" }, msg.pinnedBadge)
                    : null,
                  h(
                    "span",
                    { className: `lmm-badge lmm-badge-kind-${detail.kind}` },
                    formatKindLabel(detail.kind, msg),
                  ),
                  h("span", { className: "lmm-badge", title: detail.scope }, detail.scope),
                  h(
                    "span",
                    { className: "lmm-badge" },
                    detail.status === "active"
                      ? msg.statusActive
                      : detail.status === "deleted"
                        ? msg.statusDeleted
                        : msg.statusSuperseded,
                  ),
                  h("span", { className: "lmm-badge" }, msg.recallHits(detail.recall_count || 0)),
                ),
              ),
              h(
                "div",
                { className: "lmm-detail-actions" },
                isActiveMem
                  ? h(
                      "button",
                      {
                        type: "button",
                        className: `lmm-btn ${detail.pinned ? "lmm-btn-active" : ""}`,
                        "data-testid": "lmm-pin-btn",
                        disabled: submitting,
                        onClick: () => void handleTogglePin(),
                      },
                      detail.pinned ? msg.unpinAction : msg.pinAction,
                    )
                  : null,
                isActiveMem
                  ? h(
                      "button",
                      {
                        type: "button",
                        className: "lmm-btn",
                        "data-testid": "lmm-edit-btn",
                        disabled: !canEditDetail,
                        title: detailIsTruncatedPreview ? msg.editBlockedTruncated : undefined,
                        onClick: () => void openEditForm(),
                      },
                      msg.editAction,
                    )
                  : null,
                isActiveMem
                  ? h(
                      "button",
                      {
                        type: "button",
                        className: "lmm-btn lmm-btn-danger",
                        "data-testid": "lmm-delete-btn",
                        disabled: submitting,
                        onClick: () => setConfirmDeleteId(detail.id),
                      },
                      msg.deleteAction,
                    )
                  : h(
                      "button",
                      {
                        type: "button",
                        className: "lmm-btn lmm-btn-primary",
                        "data-testid": "lmm-restore-btn",
                        disabled: submitting,
                        onClick: () => void handleRestore(),
                      },
                      submitting ? msg.restoring : msg.restoreAction,
                    ),
              ),
            ),
            detailLoading
              ? h(
                  "div",
                  {
                    className: "lmm-banner lmm-banner-warn",
                    "data-testid": "lmm-hydration-loading",
                  },
                  h(
                    "span",
                    null,
                    detailIsTruncatedPreview ? msg.detailLoadingTruncated : msg.detailLoadingFull,
                  ),
                )
              : null,
            fullHydrationState === "error"
              ? h(
                  "div",
                  {
                    className: "lmm-banner lmm-banner-error",
                    "data-testid": "lmm-hydration-error",
                  },
                  h("span", null, detailHydrationError || msg.detailLoadError),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "lmm-btn",
                      "data-testid": "lmm-retry-full-btn",
                      onClick: () =>
                        void loadLiveDetail(detail.id, detail, {
                          isSummary: detailIsTruncatedPreview,
                        }),
                    },
                    msg.retryLoadFullBtn,
                  ),
                )
              : null,
            conflictRecord
              ? h(
                  "div",
                  { className: "lmm-banner lmm-banner-warn", "data-testid": "lmm-conflict-banner" },
                  h(
                    "div",
                    null,
                    h("strong", null, msg.conflictBannerTitle),
                    h("div", null, msg.conflictBannerHint),
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "lmm-btn",
                      "data-testid": "lmm-reload-latest-btn",
                      onClick: handleReloadConflict,
                    },
                    msg.reloadLatestBtn,
                  ),
                )
              : null,
            restoreConflictMem
              ? h(
                  "div",
                  { className: "lmm-banner lmm-banner-warn" },
                  h("span", null, `${msg.hashConflictHint} ${restoreConflictMem.title}`),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "lmm-btn",
                      onClick: () => openMemoryById(restoreConflictMem.id, restoreConflictMem, "active"),
                    },
                    msg.jumpToMemory,
                  ),
                )
              : null,
            confirmDeleteId === detail.id
              ? h(
                  "div",
                  { className: "lmm-delete-confirm", "data-testid": "lmm-delete-confirm" },
                  h("span", null, msg.confirmDeletePrompt),
                  h(
                    "div",
                    { className: "lmm-detail-actions" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "lmm-btn lmm-btn-danger",
                        "data-testid": "lmm-confirm-delete-btn",
                        disabled: submitting,
                        onClick: () => void handleConfirmDelete(),
                      },
                      msg.confirmDeleteBtn,
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "lmm-btn",
                        "data-testid": "lmm-cancel-delete-btn",
                        onClick: () => setConfirmDeleteId(null),
                      },
                      msg.cancelBtn,
                    ),
                  ),
                )
              : null,
            detail.superseded_by
              ? h(
                  "div",
                  { className: "lmm-banner lmm-banner-warn" },
                  h("span", null, `${msg.supersededByLabel}: ${detail.superseded_by}`),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "lmm-btn",
                      onClick: () => openMemoryById(detail.superseded_by, null, "active"),
                    },
                    msg.jumpToMemory,
                  ),
                )
              : null,
            h(
              "div",
              { className: "lmm-meta-grid" },
              detail.applies_when
                ? h(
                    "div",
                    null,
                    h("div", { className: "lmm-meta-label" }, msg.fieldAppliesWhen),
                    h("div", { className: "lmm-meta-value" }, detail.applies_when),
                  )
                : null,
              detail.keywords
                ? h(
                    "div",
                    null,
                    h("div", { className: "lmm-meta-label" }, msg.fieldKeywords),
                    h("div", { className: "lmm-meta-value" }, detail.keywords),
                  )
                : null,
              h(
                "div",
                null,
                h("div", { className: "lmm-meta-label" }, msg.originLabel),
                h(
                  "div",
                  { className: "lmm-meta-value" },
                  detail.origin === "user" ? msg.originUser : msg.originAgent,
                ),
              ),
              detail.source_session
                ? h(
                    "div",
                    null,
                    h("div", { className: "lmm-meta-label" }, msg.sessionLabel),
                    h("div", { className: "lmm-meta-value" }, detail.source_session),
                  )
                : null,
              h(
                "div",
                null,
                h("div", { className: "lmm-meta-label" }, msg.updatedAtLabel),
                h("div", { className: "lmm-meta-value" }, formatTimestamp(detail.updated_at, lang)),
              ),
              h(
                "div",
                null,
                h("div", { className: "lmm-meta-label" }, msg.createdAtLabel),
                h("div", { className: "lmm-meta-value" }, formatTimestamp(detail.created_at, lang)),
              ),
              h(
                "div",
                null,
                h("div", { className: "lmm-meta-label" }, msg.lastRecalledLabel),
                h(
                  "div",
                  { className: "lmm-meta-value" },
                  detail.last_recalled_at > 0
                    ? formatTimestamp(detail.last_recalled_at, lang)
                    : msg.neverRecalled,
                ),
              ),
            ),
            h("pre", { className: "lmm-content-box", "data-testid": "lmm-detail-content" }, detail.content),
            renderRevisions(),
          );
        };

        const renderDoctorMemberRow = (brief, extraText) =>
          h(
            "div",
            { key: brief.id, className: "lmm-doctor-row" },
            h(
              "div",
              { className: "lmm-badges" },
              h("span", { className: `lmm-badge lmm-badge-kind-${brief.kind}` }, formatKindLabel(brief.kind, msg)),
              h("strong", null, brief.title),
              h("span", { className: "lmm-badge" }, formatScopeShort(brief.scope, msg)),
              h("span", { className: "lmm-badge" }, msg.recallHits(brief.recall_count || 0)),
              extraText ? h("span", { className: "lmm-subtitle" }, extraText) : null,
            ),
            h(
              "button",
              {
                type: "button",
                className: "lmm-btn",
                "data-testid": `lmm-doctor-jump-${brief.id}`,
                onClick: () => openMemoryById(brief.id, null, "active"),
              },
              msg.jumpToMemory,
            ),
          );

        const renderDoctorView = () => {
          if (doctorLoading && !doctor) {
            return h("div", { className: "lmm-empty" }, msg.loading);
          }
          if (!doctor) {
            return h("div", { className: "lmm-empty" }, msg.serviceOffline);
          }
          const summary = doctor.summary || {};
          return h(
            "div",
            { className: "lmm-doctor-scroll", "data-testid": "lmm-doctor-view" },
            h(
              "div",
              { className: "lmm-doctor-row" },
              h(
                "span",
                {
                  className: `lmm-pill ${doctor.needs_consolidation ? "lmm-pill-warn" : "lmm-pill-ok"}`,
                },
                doctor.needs_consolidation ? msg.doctorNeedsConsolidation : msg.doctorHealthy,
              ),
              h(
                "span",
                { className: "lmm-subtitle" },
                msg.bootstrapBudget(
                  Number(summary.pinned_preference_tokens || 0),
                  Number(summary.bootstrap_max_tokens || 5000),
                ),
              ),
            ),
            h(
              "div",
              { className: "lmm-stat-grid" },
              h(
                "div",
                { className: "lmm-stat-card" },
                h("div", { className: "lmm-meta-label" }, msg.doctorTotalActive),
                h("div", { className: "lmm-stat-num" }, String(summary.total_active || 0)),
              ),
              h(
                "div",
                { className: "lmm-stat-card" },
                h("div", { className: "lmm-meta-label" }, msg.doctorPinnedCount),
                h("div", { className: "lmm-stat-num" }, String(summary.pinned_count || 0)),
              ),
              h(
                "div",
                { className: "lmm-stat-card" },
                h("div", { className: "lmm-meta-label" }, msg.doctorTotalHits),
                h("div", { className: "lmm-stat-num" }, String(summary.total_recall_hits || 0)),
              ),
              h(
                "div",
                { className: "lmm-stat-card" },
                h("div", { className: "lmm-meta-label" }, msg.doctorNeverRecalled),
                h("div", { className: "lmm-stat-num" }, String(summary.never_recalled_count || 0)),
              ),
            ),
            // 1. Near-duplicate clusters
            h(
              "section",
              { className: "lmm-doctor-section" },
              h("h3", { className: "lmm-section-title" }, `${msg.doctorNearDups} (${(doctor.near_duplicate_clusters || []).length})`),
              (doctor.near_duplicate_clusters || []).length === 0
                ? h("div", { className: "lmm-subtitle" }, msg.doctorNone)
                : doctor.near_duplicate_clusters.map((cluster, idx) =>
                    h(
                      "div",
                      { key: `dup-${idx}`, className: "lmm-doctor-card" },
                      h(
                        "div",
                        { className: "lmm-badges" },
                        h("span", { className: `lmm-badge lmm-badge-kind-${cluster.kind}` }, formatKindLabel(cluster.kind, msg)),
                        h("span", { className: "lmm-badge" }, msg.doctorSimilarity(Math.round((cluster.max_similarity || 0) * 100))),
                      ),
                      ...(cluster.members || []).map((m) => renderDoctorMemberRow(m)),
                    ),
                  ),
            ),
            // 2. Skill promotion / absorption clusters
            h(
              "section",
              { className: "lmm-doctor-section" },
              h("h3", { className: "lmm-section-title" }, `${msg.doctorSkillPromote} (${(doctor.skill_promotion_clusters || []).length})`),
              (doctor.skill_promotion_clusters || []).length === 0
                ? h("div", { className: "lmm-subtitle" }, msg.doctorNone)
                : doctor.skill_promotion_clusters.map((cluster, idx) =>
                    h(
                      "div",
                      { key: `sk-${idx}`, className: "lmm-doctor-card" },
                      h(
                        "div",
                        { className: "lmm-badges" },
                        h(
                          "span",
                          { className: "lmm-badge lmm-badge-kind-skill" },
                          cluster.type === "absorb_into_skill" ? msg.doctorAbsorbSkill : msg.doctorPromoteNew,
                        ),
                        h("span", { className: "lmm-badge" }, formatScopeShort(cluster.scope, msg)),
                        h("span", { className: "lmm-badge" }, msg.recallHits(cluster.total_recall_count || 0)),
                      ),
                      cluster.target_skill ? renderDoctorMemberRow(cluster.target_skill) : null,
                      ...(cluster.members || []).map((m) => renderDoctorMemberRow(m)),
                    ),
                  ),
            ),
            // 3. Dead paths
            h(
              "section",
              { className: "lmm-doctor-section" },
              h("h3", { className: "lmm-section-title" }, `${msg.doctorDeadPaths} (${(doctor.dead_path_candidates || []).length})`),
              (doctor.dead_path_candidates || []).length === 0
                ? h("div", { className: "lmm-subtitle" }, msg.doctorNone)
                : doctor.dead_path_candidates.map((item, idx) =>
                    h(
                      "div",
                      { key: `dp-${idx}`, className: "lmm-doctor-card" },
                      renderDoctorMemberRow(item.memory),
                      h(
                        "div",
                        { className: "lmm-subtitle" },
                        `${msg.doctorMissingPaths}: ${(item.missing_paths || []).join(", ")}`,
                      ),
                    ),
                  ),
            ),
            // 4. Cold stale facts
            h(
              "section",
              { className: "lmm-doctor-section" },
              h("h3", { className: "lmm-section-title" }, `${msg.doctorColdStale} (${(doctor.cold_stale_facts || []).length})`),
              (doctor.cold_stale_facts || []).length === 0
                ? h("div", { className: "lmm-subtitle" }, msg.doctorNone)
                : doctor.cold_stale_facts.map((item, idx) =>
                    h(
                      "div",
                      { key: `cs-${idx}`, className: "lmm-doctor-card" },
                      renderDoctorMemberRow(item.memory, msg.doctorAgeDays(item.age_days || 0)),
                    ),
                  ),
            ),
            // 5. Hot memories
            h(
              "section",
              { className: "lmm-doctor-section" },
              h("h3", { className: "lmm-section-title" }, `${msg.doctorHotMemories} (${(doctor.hot_memories || []).length})`),
              (doctor.hot_memories || []).length === 0
                ? h("div", { className: "lmm-subtitle" }, msg.doctorNone)
                : h(
                    "div",
                    { className: "lmm-doctor-card" },
                    ...doctor.hot_memories.map((m) => renderDoctorMemberRow(m)),
                  ),
            ),
            // 6. Cold memories
            h(
              "section",
              { className: "lmm-doctor-section" },
              h("h3", { className: "lmm-section-title" }, `${msg.doctorColdMemories} (${(doctor.cold_memories || []).length})`),
              (doctor.cold_memories || []).length === 0
                ? h("div", { className: "lmm-subtitle" }, msg.doctorNone)
                : h(
                    "div",
                    { className: "lmm-doctor-card" },
                    ...doctor.cold_memories.map((m) => renderDoctorMemberRow(m)),
                  ),
            ),
          );
        };

        return h(
          "div",
          { className: "lmm-page", "data-testid": "lmm-page" },
          renderHeader(),
          notice
            ? h(
                "div",
                { className: "lmm-banner lmm-banner-ok", "data-testid": "lmm-notice" },
                h("span", null, notice),
                h("button", { type: "button", className: "lmm-btn", onClick: () => setNotice(null) }, "×"),
              )
            : null,
          errorMsg
            ? h(
                "div",
                { className: "lmm-banner lmm-banner-error", "data-testid": "lmm-error" },
                h("span", null, errorMsg),
                h("button", { type: "button", className: "lmm-btn", onClick: () => setErrorMsg(null) }, "×"),
              )
            : null,
          view === "doctor"
            ? renderDoctorView()
            : h(
                React.Fragment,
                null,
                renderToolbar(),
                h(
                  "div",
                  { className: "lmm-workspace" },
                  h(
                    "div",
                    { className: "lmm-list-pane" },
                    h(
                      "div",
                      { className: "lmm-list-scroll", "data-testid": "lmm-list" },
                      listLoading
                        ? h("div", { className: "lmm-empty" }, msg.loading)
                        : isSemanticActive
                          ? semanticResults.length === 0
                            ? h("div", { className: "lmm-empty" }, msg.emptySemantic)
                            : semanticResults.map((item) => renderMemoryCard(item.memory, item))
                          : memories.length === 0
                            ? h(
                                "div",
                                { className: "lmm-empty" },
                                view === "trash" ? msg.emptyTrash : msg.emptyActive,
                              )
                            : memories.map((mem) => renderMemoryCard(mem, null)),
                    ),
                    h(
                      "div",
                      { className: "lmm-pagination" },
                      isSemanticActive
                        ? h("span", null, msg.semanticCount(semanticResults.length, semanticMode))
                        : h(
                            React.Fragment,
                            null,
                            h("span", null, msg.pageSummary(currentPage, totalPages, total)),
                            h(
                              "div",
                              { className: "lmm-detail-actions" },
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "lmm-btn",
                                  disabled: offset <= 0 || listLoading,
                                  onClick: () => setOffset((o) => Math.max(0, o - PAGE_SIZE)),
                                },
                                msg.prevPage,
                              ),
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "lmm-btn",
                                  disabled: offset + PAGE_SIZE >= total || listLoading,
                                  onClick: () => setOffset((o) => o + PAGE_SIZE),
                                },
                                msg.nextPage,
                              ),
                            ),
                          ),
                    ),
                  ),
                  h("div", { className: "lmm-detail-pane", "data-testid": "lmm-detail-pane" }, renderDetailPane()),
                ),
              ),
        );
      }

      return {
        inject: ["slots"],
        apply(ctx) {
          const disposers = [];

          const attachLocaleService = (service) => {
            if (!service) return undefined;
            attachedLocaleService = service;
            const emit = () => {
              for (const fn of [...localeListeners]) {
                try {
                  fn();
                } catch {
                  // Ignore listener errors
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
          };

          if (typeof ctx.inject === "function") {
            try {
              const localeFork = ctx.inject(["locale"], (scope) => {
                const service = scope && (scope.locale || (scope.get && scope.get("locale")));
                return attachLocaleService(service);
              });
              disposers.push(() => {
                if (typeof localeFork === "function") localeFork();
                else if (localeFork && typeof localeFork.dispose === "function") {
                  localeFork.dispose();
                }
              });
            } catch {
              // Optional locale service
            }
          } else {
            const directLocale = ctx.locale || (typeof ctx.get === "function" ? ctx.get("locale") : null);
            const unsubLocale = attachLocaleService(directLocale);
            if (typeof unsubLocale === "function") disposers.push(unsubLocale);
          }

          try {
            installStyles();
          } catch {
            // Non-fatal in non-DOM test environments
          }

          const slots = ctx.slots || (typeof ctx.get === "function" ? ctx.get("slots") : null);
          if (slots && typeof slots.inject === "function" && typeof slots.register === "function") {
            try {
              const disposeMain = slots.inject("main", () =>
                slots.register(
                  {
                    name: "main",
                    key: PANEL_ID,
                  },
                  MemoryManagerPage,
                ),
              );
              if (typeof disposeMain === "function") disposers.push(disposeMain);
            } catch (err) {
              if (ctx.logger && typeof ctx.logger.warn === "function") {
                ctx.logger.warn(`[litemem-manager] main slot mount failed: ${err}`);
              }
            }

            try {
              const disposeSidebar = slots.inject("sidebar.panellist", () =>
                slots.register(
                  {
                    name: "sidebar.panellist",
                    id: PANEL_ID,
                    order: 10,
                    label: () => getMessages(resolveLang()).sidebarLabel,
                  },
                  MemoryManagerPanelIcon,
                ),
              );
              if (typeof disposeSidebar === "function") disposers.push(disposeSidebar);
            } catch (err) {
              if (ctx.logger && typeof ctx.logger.warn === "function") {
                ctx.logger.warn(`[litemem-manager] sidebar.panellist slot mount failed: ${err}`);
              }
            }
          }

          let tornDown = false;
          const teardown = () => {
            if (tornDown) return;
            tornDown = true;
            while (disposers.length > 0) {
              const fn = disposers.pop();
              try {
                if (typeof fn === "function") fn();
              } catch {
                // Ignore teardown errors
              }
            }
            try {
              removeStyles();
            } catch {
              // Ignore style cleanup errors
            }
          };

          if (typeof ctx.effect === "function") {
            ctx.effect(() => teardown, "litemem-manager: sidebar & main panel UI");
          }
          return teardown;
        },
        PANEL_ID,
        MemoryManagerPage,
        MemoryManagerPanelIcon,
        _internals: {
          PANEL_ID,
          STYLE_ELEMENT_ID,
          ENDPOINTS,
          DICT,
          resolveLang,
          getMessages,
          formatSearchScoreBadge,
          formatScopeShort,
          formatTimestamp,
          formatKindLabel,
          formatRevAction,
        },
      };
    },
  });
})();
