# LiteMem 架构设计定稿

> 本地优先的主动记忆系统。当前支持 DeepSeek Harness（DSH）和实验性的[原版 Codex CLI 适配器](docs/codex-cli-plan.zh-CN.md)。
> 设计原则：**后台对人完全透明、单文件 SQLite 零外部容器、服务端纯 CRUD + 混合检索（零对话 LLM）、DSH 支持共享前缀 Fork 和独立 Parallel Shadow，Codex CLI 仅使用临时 Prediction Fork。后台写入由提取器和整理器串行执行。**

---

## 1. 技术栈

- **运行时**：Node.js 26+ 原生 TypeScript（`.ts` 直接运行，零构建，采用 `erasableSyntaxOnly` 现代语法）
- **存储与检索**：Node 原生 `node:sqlite`（WAL + FTS5）+ 内存 `Float32Array` 精确余弦扫描 + RRF (`k=60`)
- **网络与协议**：Node 原生 `node:http`（Streamable HTTP MCP `/mcp` + 轻量 HTTP `/v1/*`）+ stdio MCP 桥接
- **Embedding**：标准 OpenAI `/v1/embeddings`（原生 `fetch`，固定发送 `input: string[]` 兼容 `copilot-api` 等上游）
- **测试与类型检查**：Node 原生 `node:test` + `tsc --noEmit`（Codex 适配器使用 `ws` 与 `smol-toml`）

---

## 2. SQLite 单文件表结构（含 FTS5 虚表共 5 张）

PRAGMA：`journal_mode = WAL`、`synchronous = NORMAL`、`busy_timeout = 5000`、`foreign_keys = ON`、`user_version = 4`。启动时按版本迁移已有数据库，v4 新增 `doctor_cooldowns`。详见 [SQLite 迁移实现](src/db.ts)。

### 2.1 `memories`（唯一真相主表）
- `id TEXT PRIMARY KEY` — 10–12 位短 ID（ULID/nanoid）
- `kind TEXT NOT NULL CHECK (kind IN ('preference', 'experience', 'fact', 'skill'))`
- `scope TEXT NOT NULL DEFAULT 'global'` — 单值：`'global'` 或 `'repo:<canonical-path>'`（本地规范化绝对路径，不依赖 `git remote`）
- `title TEXT NOT NULL` — 一句话主题
- `applies_when TEXT NOT NULL DEFAULT ''` — 触发/适用条件
- `content TEXT NOT NULL` — `preference`/`experience`/`fact` 保持自包含紧凑正文（建议 50–400 字）；`skill` 存储完整多节 Markdown SOP/Runbook（引用外部脚本时必须使用持久化绝对路径：仓库技能置于对应仓库内，跨仓库 `global` 技能助手脚本/模板统一置于 `~/.local/share/litemem/skill-assets/<skill-slug>/`，运行时按 `LITEMEM_SKILL_ASSETS_DIR` → `dirname(LITEMEM_DB_PATH)/skill-assets` → `$XDG_DATA_HOME/litemem/skill-assets` → `~/.local/share/litemem/skill-assets` 动态解析并注入全部工具 Schema 与提取提示词，严禁引用临时 `/tmp` 路径）
- `keywords TEXT NOT NULL DEFAULT ''` — 关键实体/别名/标识符
- `origin TEXT NOT NULL DEFAULT 'agent' CHECK (origin IN ('user', 'agent'))`
- `pinned INTEGER NOT NULL DEFAULT 0`
- `status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deleted'))`
- `superseded_by TEXT REFERENCES memories(id)`
- `content_hash TEXT NOT NULL` — `sha256(title + '\n' + applies_when + '\n' + content)`
- `source_session TEXT NOT NULL DEFAULT ''`
- `created_at INTEGER NOT NULL`、`updated_at INTEGER NOT NULL`、`last_confirmed_at INTEGER NOT NULL`
- `recall_count INTEGER NOT NULL DEFAULT 0`、`last_recalled_at INTEGER NOT NULL DEFAULT 0` — 表内零额外表的按需命中计数与最近召回时间戳；通过内存写后缓冲 Map + `.unref()` 节流事务批量落盘（`recall_count = recall_count + ?, last_recalled_at = MAX(last_recalled_at, ?) WHERE status = 'active'`），**严格绝不修改 `updated_at`**（不破坏乐观锁 CAS 与 Bootstrap 排序）、绝不写 `memory_revisions`、绝不触碰 FTS5 与 `VectorCache`；所有读接口叠加未落盘缓冲计数保持单调一致，并在 `doctor()` 与 `close()` 自动落盘。仅对真实按需读取计次（`/v1/recall` 放行结果、DSH Read Watcher 实际注入经 `POST /v1/usage-hits`、主 Agent `memory_get` 经 `?track_hit=1` 及 MCP `memory_get`），绝不在 `bootstrap`/`search`/默认 `GET /v1/memories/:id` 虚增。

索引：
- `idx_memories_active_lookup ON memories (status, scope, kind, pinned DESC, updated_at DESC)`
- `idx_memories_active_hash ON memories (content_hash) WHERE status = 'active'`

> 状态流转：记忆被标为 `superseded` / `deleted` 时，在**同一事务**内立刻从 `memories_fts`、`memory_embeddings` 和内存向量缓存中删除，并记录 `memory_revisions` 快照。

### 2.2 `memories_fts`（仅存 `active` 行）
- FTS5 虚表：`memory_id UNINDEXED, scope UNINDEXED, kind UNINDEXED, title_tokens, keyword_tokens, body_tokens`，`tokenize = 'unicode61 remove_diacritics 2'`
- 列权重：`bm25(memories_fts, 0, 0, 0, 3.0, 2.5, 1.0)`
- 应用层统一 `tokenizeForFts(text)`：保留完整原词/标识符 + 拆分 `camelCase`/`snake_case`/`kebab-case` 子词 + 连续 CJK 2-gram 双字切分。

### 2.3 `memory_embeddings`（仅存 `active` 行，1:1）
- `memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE`
- `model TEXT NOT NULL`、`dim INTEGER NOT NULL`、`vector BLOB NOT NULL`（预 L2 归一化 `Float32Array`）、`content_hash TEXT NOT NULL`、`updated_at INTEGER NOT NULL`
- 嵌入文本带上下文前缀：`preference`/`experience`/`fact` 为 `[${kind}] [${scope}] ${title}\nWhen: ${applies_when}\n${content}`；`skill` 采用标题聚焦表示（`title + applies_when + keywords + Markdown #/##/### 章节标题 + ~600 字导语`）防长 SOP 稀释语义向量，同时 FTS5 仍索引全文 `content` 保障精确 CLI 参数/错误码 BM25 命中。
- 可选非对称查询指令（`embedding.queryInstruction` / 环境变量 `LITEMEM_EMBEDDING_QUERY_INSTRUCTION`，默认 `""`）：为空时查询原样直传（对 OpenAI 等对称模型零行为变更）；非空时仅在检索查询侧（`search`/`recall` 的向量嵌入输入）经 `formatQueryForEmbedding` 包装为 `Instruct: <inst>\nQuery: <query>`（适配 `Qwen3-Embedding` 等指令感知模型），而 FTS5 BM25 仍使用原始查询，且所有文档侧嵌入（`create`/`update`/`reindex` 及 Conflict Guard 文档-文档相似度校验）严格不加查询指令前缀。
- 启动时全量加载 `active` 向量到内存，按点积进行精确扫描，耗时取决于向量数量和维度。

### 2.4 `memory_revisions`（静默兜底快照表）
- `rev_id INTEGER PRIMARY KEY AUTOINCREMENT`、`memory_id TEXT NOT NULL`、`action IN ('create','update','supersede','delete')`、`prev_snapshot TEXT`（JSON）、`reason TEXT`、`source_session TEXT`、`created_at INTEGER NOT NULL`

### 2.5 `doctor_cooldowns`

按 `fingerprint` 记录已复核的候选项，保存类别、来源、原因、复核时间和到期时间。候选项变化会导致指纹失效，让新信息进入下一次复核。

---

## 3. 服务层接口与 CLI

### 3.1 HTTP 端点（默认 `127.0.0.1:1940`，进程内单写串行队列）
1. **原生 REST CRUD（供 DSH 等内置 Adapter 直调，零 MCP 握手开销）**：
   - `POST /v1/search`（对应 `memory_search`）：支持 `query` 或批量 `queries[]`、`scope`、`kinds?`、`exclude_ids?`、`limit?`、`include_other_scopes?`；FTS5 BM25 Top-30 + 内存精确点积 Top-30 → RRF (`k=60`)，按作用域分级加权（当前 repo `×1.1` > `global ×1.0` > 跨 repo `×0.8`，可通过 `LITEMEM_SCOPE_BOOST` / `LITEMEM_OTHER_REPO_BOOST` 配置）。当 `scope` 为 `repo:*` 且未传 `include_other_scopes` 时，**`preference` 严格隔离在 `global + current_repo`**，而 `experience`/`fact`/`skill` 允许跨 repo 软降权参与检索（显式传 `include_other_scopes: false` 可严格收紧至 `global + current_repo`；`scope="global"` 保持无工作区跨项目语义）；Embedding 不可用时自动降级 `bm25_only`。每条结果显式携带 `content_mode: "full" | "summary"` 与 `truncated: boolean`（`skill` 正文 `> 320` 字时返回紧凑摘要 + `sections[]` + `total_chars` 而不修改库，完整正文经 `GET /v1/memories/:id` / `memory_get` 按需读取）。
   - `POST /v1/memories`（对应 `memory_create`）：先按 `content_hash` 精确幂等去重；内置近重复软拦截（Conflict Guard）——若同 `scope`/`global` 存在高相似活跃记忆且未传 `force: true`，返回 `{ status: "similar_exists", similar: [...] }` 引导改调 `memory_update`。
   - `GET /v1/memories/:id`（对应 `memory_get`）：按 `id` 精确读取单条最新记忆记录（始终返回 100% 完整未截断 `{ memory }`，含 `active`/`superseded`/`deleted` 状态与 `updated_at` 供 `skill` 全文加载及编辑前 CAS 获取；支持可选 `?track_hit=1` 默认 `false`，仅主 Agent `memory_get` 携带以记录真实按需命中，避免 Web UI 编辑/删除检查虚增计数；不存在返回 `404 NOT_FOUND`）。
   - `PATCH /v1/memories/:id`（对应 `memory_update`）：原地更新任意字段；支持可选 `replaces: string[]` 在**同一事务**内将多条重复旧记忆原子标为 `superseded` 并清出索引；支持可选乐观锁 `expected_updated_at`（单调递增时间戳 CAS），发生并发修改时返回 `409 CONFLICT` 及最新 `current` 记录（REST 与 MCP 一致）。
   - `DELETE /v1/memories/:id`（对应 `memory_delete`）：单事务软删除并清出索引，同样支持 `expected_updated_at` 乐观锁 CAS（冲突返回 `409 CONFLICT` + `current`）。
   - `POST /v1/memories/:id/restore`：无损恢复 `deleted`/`superseded` 记忆回 `status = 'active'` 并清空 `superseded_by`，重建 FTS5 + 嵌入向量 + `VectorCache`，写入带 `prev_snapshot` 与 `"restore: ..."` 原因的 `update` 修订（保持既有 `memory_revisions` CHECK 约束不变），遇同作用域活跃 `content_hash` 冲突返回 `409 CONTENT_HASH_CONFLICT`。
   - `POST /v1/usage-hits`：批量上报真实按需命中 `{ ids: string[] }`（单次上限 50 条），走 O(1) 写后缓冲供 DSH Read Watcher 注入回传。
2. **多写者并发控制（Writer Lease + 乐观锁 CAS + 跨进程缓存同步）**：
   - **服务端独占 Writer Lease**：`POST /v1/writer-lease/acquire`（FIFO 排队 + 可选 `ttl_ms`/`wait_ms` + 客户端断连自动取消清理）、`POST /v1/writer-lease/:token/renew`、`DELETE /v1/writer-lease/:token`；请求携带 `X-LiteMem-Writer-Lease` 头时严格做入口与异步嵌入后提交前 Fencing 校验并自动续租（失效即拒 `409 LEASE_EXPIRED`，不携带头的外部客户端仍走 CAS 无锁写入），串行化多会话的完整 `memory_search → 推理 → create/update/delete` 写事务，同时保持所有读路径（`bootstrap`/`recall`/`search`/Read Watcher）100% 非阻塞。
   - **乐观锁 CAS**：外部无锁客户端（如直接调用 MCP/CLI 的写者）与 Lease 写者并发修改同一记忆时，通过 `expected_updated_at` 返回 `409 CONFLICT` 与最新 `current` 快照供合并重试，彻底避免覆盖丢更新。
   - **跨进程 `PRAGMA data_version` 同步**：每次读/写与健康检查前检查 SQLite `PRAGMA data_version`，当其他连接/进程（如独立 `litemem reindex` 或 CLI 进程）提交写入后，自动重载内存 `VectorCache`，消除多进程向量缓存陈旧问题。
3. **`POST /mcp`**（Streamable HTTP MCP，同时提供 `npx github:TideDra/LiteMem mcp-stdio` 桥接）：
   - 供需要直接读写的通用 MCP 客户端接入，薄封装 5 个标准工具（`memory_search`、`memory_get`、`memory_create`、`memory_update`、`memory_delete`，支持 `kind='skill'`、显式 `content_mode` 摘要投影与 `expected_updated_at` CAS 语义）。
4. **`POST /v1/bootstrap`**：
   - 默认预算 `5000` tokens（可通过 `LITEMEM_BOOTSTRAP_MAX_TOKENS` 覆写；`titleMapReservedTokens` 默认 `1000`，动态受限于 `Math.floor(maxTokens * 0.3)`）：**严格仅将 `pinned = true` 的活跃 `preference`（`current_scope + global`）装入正文**（绝不将 `skill` 全文注入 `preferences`），按 `current_repo > global, origin='user' > 'agent', last_confirmed_at DESC, updated_at DESC` 顺序装入（任一偏好超出剩余预算即 `break`，禁止低优先级短条目跨级插队）；`title_map` 按严格优先级装入（全部排除在 `included_ids` 外且零重复）：(a) 溢出的 `pinned = 1` 偏好 → (b) `current_scope + global` 的 `pinned = 1` `skill`（按 `current_repo > global, origin='user' > 'agent', last_confirmed_at DESC, updated_at DESC`）→ (c) 当前作用域非置顶 `skill`、非置顶 `preference` 与 `experience`/`fact`。非 `pinned` `global` 偏好与非 `pinned` `global` `skill` 均绝不占用无关仓库的 Bootstrap 正文或 `title_map`（`scope="global"` 时正常列入全局 `title_map`），交由 `/v1/recall` 与 Read Watcher 按需召回。
5. **`POST /v1/recall`**：
   - 每条用户新消息提交时的快速混合 RAG；不靠硬编码闲聊词表，而是靠**检索质量门槛**（双路共识命中：默认本地/全局向量阈值 `0.44`、单路强向量 `0.64`，对多词查询中仅命中单个通用词/片段或无标题/关键词重叠的弱词法命中进一步收紧双路向量下限至 `0.54` 以防单仓库样板词饱和；以及高权重标题关键词 BM25 命中）自然过滤无信息短消息与无关同仓库噪声，同时排除 `exclude_ids`。当 `scope` 为 `repo:*` 时，`preference` 严格隔离在 `global + current_repo`，`experience`/`fact`/`skill` 允许跨 repo 软降权召回（`×0.8`）并额外施加**更严格的跨 repo 噪声门槛**（更高向量阈值 `0.50`/`0.72` 与更高标题关键词覆盖率 `>=2` 词 & `0.65`，始终保持 `crossRepo >= local` 单调不变量）；对 `kind='skill'` 同样返回显式 `content_mode: "summary" | "full"` 投影（质量门槛仍基于全文评估）。
6. **`POST /v1/watch-candidates`**：
   - 纯 SQLite 零 Embedding、零 LLM 预检端点，按与默认 `search()` 完全一致的作用域可见性规则（`status = 'active'`，`repo:*` 仅含 `global + current_repo` 全部类型及跨 repo `experience`/`fact`/`skill`、严格隔离跨 repo `preference`；`global` 含全作用域）扣除 `exclude_ids` 返回 `{ unsurfaced_count, total_active }`，供 Read Watcher 在 `unsurfaced_count === 0` 时零成本短路跳过。
7. **`GET /v1/doctor`**：纯本地 零 LLM 记忆健康诊断端点（先落盘写后命中缓冲并同步 `VectorCache`），输出 `summary`（含 `pinned_preference_tokens`/`bootstrap_max_tokens` 与命中统计）、`near_duplicate_clusters`（同 `kind` 兼容作用域 Union-Find 余弦 `>= 0.76`，单簇上限 6 条）、`skill_promotion_clusters`（`promote_new` 同作用域 `>=3` 条 `experience` 连通 `>=0.68` 且总长 `>=600` 或总命中 `>=3`；`absorb_into_skill` 活跃 `skill` + `>=2` 条兼容作用域 `experience` `>=0.70`）、`dead_path_candidates`（仅检查 `fact`/`experience`/`skill` 引用本地家目录/`skillAssetsDir` 路径，严格排除 URL、`/tmp/`、`<slug>`/`<project>` 占位符、通配符 `*` 与未挂载远程 `/mnt/*`）、`cold_stale_facts`（严格仅非置顶 `fact` 满足 `>=90` 天未确认且未命中，可通过 `LITEMEM_CONSOLIDATE_STALE_FACT_DAYS` 配置）、`hot_memories`/`cold_memories` Top-10 与 `needs_consolidation` 布尔信号。
8. **`GET /v1/health`**：返回健康状态、记忆数、活跃向量数、当前 embedding 模型。

### 3.2 CLI 命令
- `npx github:TideDra/LiteMem setup [--profile PATH] [--with-manager]` — 安装 DSH 适配器并验证向量服务
- `npx github:TideDra/LiteMem setup --harness codex` — 安装 Codex 的命令钩子和专用 MCP 网关。在官方 `/hooks` 审核后，日常直接运行 `codex`
- `npx github:TideDra/LiteMem serve` — 启动本地 HTTP + MCP 服务
- `npx github:TideDra/LiteMem mcp-stdio` — stdio MCP 模式（供仅支持 stdio 的客户端使用）
- `litemem reindex` — 重建 FTS5 与向量索引
- `litemem stats` / `litemem list` — 查看统计与分页检索调试
- `litemem doctor [--json]` — 输出零 LLM 记忆健康与整理候选诊断报告
- `litemem restore <id> [--reason <text>] [--json]` — 无损恢复被误删或被覆盖的记忆并重建检索索引

---

### 3.3 原版 Codex CLI 的接入边界

[Codex 适配器](docs/codex-cli-plan.zh-CN.md)使用官方交互终端与共享 App Server。受信任的 `SessionStart` 按需拉起或复用独立的 LiteMem 工作进程。同一配置目录的会话默认共享该进程，按父线程、轮次和调用 ID 隔离任务。工作进程异常退出后可由后续钩子重新拉起，空闲时自动退出。`serve` 仍单独负责数据存取和检索。

- 工作进程通过独立连接确认当前父线程已在本机 App Server 加载。无法确认时保留 Bootstrap、快速召回和主动读取。后台模型任务只使用临时 Prediction Fork，沿用父线程模型配置和权限。
- 工具钩子记录调用和结果。`PreModelRequest` 仅在有未完成记录时触发按需回查。Watcher 的结果由同轮后续同步工具钩子投递。轮次结束时丢弃迟到结果。
- 终端关闭和 `SessionEnd` 可能相隔一段时间。若父线程先被卸载，最后一次提取可能失败。保留未处理增量，恢复同一会话时重试。提取器与整理器通过专用 MCP 网关和 Core 写租约限制写入。
- 非交互 `codex exec`、`--no-daemon` 和指定命名配置的会话无法保证有可访问的共享父线程。接入方式、权限限制和实测边界见[安装说明](docs/setup.zh-CN.md#codex-cli)。

## 4. Harness 侧设计（首发 DSH 适配器 `adapters/dsh/`）

### 4.1 统一注册工具（含 `memory_get`）+ 双模旁路（Dual-Mode Sidecar）+ 严格单一写入者拦截
全会话统一注册 6 个 LiteMem 工具（`memory_search`、`memory_get`、`trigger_memory_update`、`memory_create`、`memory_update`、`memory_delete`；另可选只读 `session_search`），并在 DSH 适配器中按模型缓存特性通过 `sidecarMode`（默认 `"auto"`）自动路由两种旁路形态，同时严格执行 3 角色权限隔离：
- **模式 A：共享前缀 Fork（`mode = "fork"`，默认用于 GPT-6 等前缀共享友好模型）**：
  - 主 Agent 与所有 Fork 共享 **100% 字节级一致的 `tools[]`、`systemPrompt`、历史前缀与主 `reasoningEffort`**，零魔改直接命中主会话 KV-Cache。
- **模式 B：持久化追加 Parallel Shadow（`mode = "parallel_shadow"`，默认对匹配 `parallelShadowModelPatterns`（`["gemini"]`）的 Gemini 模型启用）**：
  - 针对 Gemini 系列在 Fork 分支后导致主会话缓存坍塌的特性，为每个 DSH 会话维护一个**独立、严格追加（append-only）的持久化 Shadow Memory Agent**（独立 `sessionId = litemem-shadow-${mainSessionId}`、静态 index-0 系统提示词、固定 5 工具 `memory_search`/`memory_get`/`memory_create`/`memory_update`/`memory_delete`），同时承接 `[WATCH]` 与 `[EXTRACT]` 两类任务，使主会话与 Shadow 双方各自维持高 KV-Cache 命中率。
  - 在 Copilot 提供商（`github-copilot-live` / `github-copilot`）上默认使用 `gemini-4-hydrogen`（默认 `reasoningEffort = "medium"`，可通过 `shadowModel`/`LITEMEM_SHADOW_MODEL`、`shadowReasoningEffort`/`LITEMEM_SHADOW_REASONING_EFFORT` 覆盖）；非 Copilot 提供商默认继承主模型。内置**推理强度能力守卫**：若 `resolveModelInfo` 未声明支持的 `reasoning.efforts` / `reasoningEfforts` 或不包含目标强度，自动省略 `reasoningEffort`；运行期若遭遇 `UNSUPPORTED_REASONING_EFFORT` 且尚未执行任何写工具，干净省略 `reasoningEffort` 重试一次并缓存该模型能力，杜绝非标准/自声明提供商静默零写入。
  - 通过 `formatMainDeltaForShadow` 增量同步主对话完整意图：忠实转发用户消息、可见思考摘要（`[Thinking Summary]`，因加密 `reasoning_opaque` 不可跨上下文迁移）、助手文本/工具调用、带 32KB 安全上限的工具结果及精简记忆注入 ID；绝不泄漏主会话 `replayState`，同时完整保留 Shadow 自身轮次的 `replayState`。
  - 内部串行锁保护 `[WATCH]` 与 `[EXTRACT]`（`[EXTRACT]` 持锁时 `[WATCH]` 无阻塞跳过；`[EXTRACT]` 等待或由 `turn/end` 中止在途 `[WATCH]`），所有轮次在副本上执行，仅在干净 `finishReason === "stop"`（且未失租/未跨压缩代）时原子提交，中止/超时/异常自动零污染回滚；`compaction/end` 成功后重置 Shadow，滞后重试的旧代冻结预压缩任务自动走独立一次性 Shadow 调用，绝不污染新代轨迹；`--session-id` 恢复时首轮完整摄入历史上下文并保持增量提取游标。
  - **动态上下文预算与两级自压缩（Dynamic Budgeting & Two-Tier Self-Compaction）**：
    - 运行期通过 `ctx.llm.resolveModelInfo`（或 `shadowMaxContextTokens` / `LITEMEM_SHADOW_MAX_CONTEXT_TOKENS` 显式覆写）动态推导 `effectiveInputBudget = maxInputTokens ?? max(1, contextWindow - maxOutputTokens)`（零硬编码模型窗口魔法数字），并结合 `consumeStreamTurn` 采集的真实 `usage`（`lastObservedPromptTokens` + 增量估算）监控水位（默认触发水位 `shadowCompactionTriggerRatio = 0.75`，压缩目标 `shadowCompactionTargetRatio = 0.50`）。
    - **水位以下**：100% 保持严格 append-only 前缀不变（零 KV-Cache 破坏）。
    - **一级轻量重植（Tier 1 Lightweight Re-Seed）**：当 Shadow 因历史 `[WATCH]`/`memory_search` JSON 结果膨胀超水位、但主会话干净历史 `[0..ingestedMessageIndex]` + 新增量可装入 `targetBudget` 时，零额外 LLM 成本直接重植干净主历史基座，保留 `ingestedMessageIndex` 并恢复严格追加，绝不触碰 Write Extractor 游标。
    - **二级滚动摘要与确定性兜底（Tier 2 Rolling LLM Summary + Fallback）**：当主会话干净历史本身超出 `targetBudget` 时，保留约 35% `targetBudget` 的近期原文尾部（优先保留未提取游标之后的消息），通过单次无工具调用（`purpose: "litemem-shadow-compaction"`，运行于 `forkLlmContext` 内防 `session/flush` 自死锁，响应 `AbortSignal` 与压缩代隔离）生成滚动摘要；若摘要调用失败/超时（非外部中止），确定性降级为保留最新可装入窗口的主消息尾部，确保 Shadow 永不卡死超限。
    - **被动超限恢复与孤立快照保护**：若上游仍返回上下文超限错误（如 `CONTEXT_WINDOW_EXCEEDED` / `context_length_exceeded` / `prompt is too long`），自动触发自压缩（必要时强制二级）并干净重试一次；过时冻结快照的孤立一次性 Shadow 调用也会按 `targetBudget` 安全裁剪，绝不污染活 Shadow 轨迹或 Write Extractor 游标。
- **3 角色工具门禁（两种模式一致）**：
  - **主 Agent（含子代理与只读临时会话读路径）**：放行 `memory_search` + `memory_get`（只读全量读取，子代理与临时工作区均可用）+ `trigger_memory_update`（子代理/只读临时会话禁写）；拦截 `memory_create`/`memory_update`/`memory_delete`（拒掉并引导调用 `trigger_memory_update`）。
  - **Read Watcher（Fork / Shadow `[WATCH]`）**：放行 `memory_search` + `memory_get`（Shadow 虽固定声明 5 工具以保持前缀不变，但执行层仍硬拦截所有写工具）。
  - **Write Extractor（Fork / Shadow `[EXTRACT]`）**：只放行 `memory_search` + `memory_get`（更新 `skill` 前强制先拉取完整原文防缩水）+ `memory_create`/`memory_update`/`memory_delete`（拒绝 `trigger_memory_update` 及一切宿主开发工具）。

### 4.2 读路径（三层互补 + 分离式去重 + 防漂移）
1. **`session-start` & `compaction` 后**：调用 `/v1/bootstrap` 注入稳定前缀（核心置顶偏好全文 + `title_map` 含 `[skill] (id=...)` 提示调用 `memory_get(id)`）。
2. **每条用户新消息（新 Turn 第 1 步）**：调用 `/v1/recall` 快速混合 RAG；对 `content_mode="summary"` 的长 `skill` 仅渲染紧凑 `<litemem-skill-summary id="...">`（含章节列表、预览与 `memory_get(id)` 提示，绝不在快速 Recall 倾倒多 KB 全文）。活跃消息实时反推**分离的两组 ID**（`compaction` 后自动双清零）：
   - `fullSurfacedIds`：已有全文的 `<litemem-memory id="...">` 与成功的 `memory_get` 工具结果；
   - `hintedSkillIds`：仅以 `<litemem-skill-summary id="...">` 提示过的技能。
   - 快速 `Recall` 排除 `union(fullSurfacedIds, hintedSkillIds)`（绝不重复提示同一摘要）；`Read Watcher` 仅排除 `fullSurfacedIds`（既允许在确认相关性后将摘要升级为全文注入，又能在主 Agent 抢先调 `memory_get(id)` 后自动去重跳过）。
3. **对话中途（每 K 步，默认 `K=4`，或工具失败）**：先执行 纯 SQLite `POST /v1/watch-candidates` 零 LLM 预检（空库或所有可达活跃记忆均已出现在 `fullSurfacedIds` 时直接跳过，0 次 Watcher LLM / `/v1/search` 调用；预检瞬时故障时优雅回退不阻断），仅在存在未浮出候选记忆时异步非阻塞起飞 **Fork / Parallel Shadow Read Watcher**（绑定当前 Turn 的 `AbortController`，Turn 结束/中断自动 `abort()`）：
   - 抑制对“近期已成功使用工具”的基础用法说明，只捞坑/警告/红线或关键 SOP；
   - Watcher **只返回 `{"selected_ids": [...]}`**（白名单校验必须在本次 `memory_search`/`memory_get` 返回集中），选中 `content_mode="summary"` 的 `skill` 时由程序调用 `client.getMemory(id)` 水合完整未截断正文（单次最多注入 2 个全量 `skill`）并以 `<litemem-memory kind="skill" content_mode="full">` 原文渲染（不加陈旧警告，同 `preference`）；
   - 渲染 `experience`/`fact` 时标注人类可读相对龄期（`today` / `yesterday` / `N days ago`），超过 1 天附漂移核实警告（`preference`/`skill` 不加）；
   - 严格按 `turnEpoch` 仅在同 Turn 下一 `pre-step` 消费注入，过时静默丢弃。

#### 回复前复核（DSH Reminder）

DSH 会在 `agent/turn-stopping` 之前广播助手输出并记录会话事件。因此 [Reminder](adapters/dsh/reminder.ts) 在主请求的 `llm/stream` 中暂存输出。它只处理已有 LiteMem 记忆正文、技能摘要或有效记忆工具结果的主会话。子代理、辅助请求和只有标题索引的请求跳过复核。遇到工具调用即按序释放缓存，后续片段继续流式传递。错误、截断、空正文和已有下一步输入的请求按宿主原有逻辑处理。

1. 主模型正常结束时，复用本次请求的历史、模型参数、工具声明和会话标识，追加包含回放信息的助手草稿、固定的审阅指令和触发审阅的插件消息。若宿主确认支持在历史中追加系统指令，则使用系统消息。否则按 pi 的惯例把固定指令放进末尾的 `<system-reminder>` 插件消息，避免改写开头的系统提示。即使 Watcher 使用 Shadow，也从主请求分叉。分支标记为 `litemem-fork-reminder`，不分派本地工具。
2. 收到 `{"decision":"pass","hint":null}` 就按原序发送暂存的片段，包括用量和回放信息。复核超时、失败或无法解析时也原样放行。用户取消、切换轮次、开始压缩或销毁会话会取消在途审阅，防止旧稿或旧建议进入新上下文。
3. 收到 `{"decision":"continue","hint":"…"}` 就通过 `agent.inject` 排入一条 `stage: "reminder"` 的 LiteMem 上下文。主流只提交用量和干净的结束标记，避免原稿通过正文或回放数据进入会话记录。若用户在复核期间插话，优先处理新输入，丢弃过时建议。主智能体在同一轮继续，可以调工具和再次送审。退回次数按用户轮次计算，同轮压缩不重置上限。详见[配置和默认值](docs/setup.zh-CN.md#回复前复核)。

[审阅输出格式](adapters/dsh/reminder-format.ts)使用两个必填字段 `decision` 和 `hint`，禁止额外字段。本地再次检查两者的组合。放行要求 `hint` 为 `null`，退回要求建议非空且长度不超过 1,000 个 UTF-16 代码单元。

Reminder 将 `submit_reply_review` 直接注册为初始统一工具（仅在 `enableReminder` 开启时注册），不依赖增量工具能力、不按提供商/模型名分流，也不耦合 DSH/pi-ai 内部接口：

- **统一初始工具与权限隔离**。与 `memory_create/update/delete` 相同，`submit_reply_review` 从会话开始即存在于 `tools[]` 中，使主请求与 Reminder 分支在所有模型和协议下 100% 共享工具表与前缀缓存。主会话及 Read Watcher / Write Extractor 通过 `tools/pre-execute` 与工具自身 `execute()` 双重硬拦截禁止直接调用，仅 Reminder 分支在单次采样结束后读取其调用参数。
- **托管搜索与决策**。Reminder 沿用宿主的 `toolChoice`。提供商可在同一次生成中先执行托管搜索，再调用 `submit_reply_review` 提交决策。LiteMem 忽略决策前的进度文字，只采纳单个 `submit_reply_review` 调用的参数。出现其他本地工具请求、重复决策或决策后的正文时，审阅无效。LiteMem 不执行本地工具。
- **纯 JSON 兼容**。当请求工具表中未暴露 `submit_reply_review` 或模型直接正常结束且无工具调用时，同样接受纯 JSON 回复。所有决策均需通过本地结构与语义校验。
- [交互式执行轨迹](docs/reminder-trajectory.zh-CN.html)可切换退回、放行、超时、插话与取消示例。

### 4.3 写路径（单一写入者 Fork Write Extractor）
DSH Fork Writer 在可安全追加时向主会话写入统一插件来源的 user 通知 `<litemem-checkpoint id="<8位ID>" />`（附 `form: "notice"` 与 `summary: "Checkpoint <8位ID>"`），在所有适配器上严格保序且始终追加在前缀末尾，避免中途 `system` 消息被折叠或后移。编号只标识位置。开始提取时预留本次编号，成功后才推进游标。Writer 在私有指令中收到已提交的起点，忽略之后失败尝试留下的标记。只读转读写和恢复会话时，既有历史作为基线；只要当前不是 `parallel_shadow` 模式，只读转读写即可立即追加基线标记。工具调用尚未配对时，等下一步再追加标记，指令明确包含紧邻标记之前的工具批次。无法安全追加时仅在本次 Fork 副本标注边界，可能降低该位置之后的前缀缓存命中。压缩前冻结的 Fork 失败后从原起点重试。

所有写入由 **Fork / Parallel Shadow Write Extractor**（增量消息游标 + Single-flight Latest-wins 合并 + 服务端独占 Writer Lease 串行化 + `expected_updated_at` 乐观锁 CAS）统一执行；Fork 与 Parallel Shadow（含滚动压缩摘要）提取提示词保持一致：明确 `pinned` 策略——默认 `false`（普通偏好/经验/事实省略或设为 `false`），**仅当用户表达无条件生效的明确强烈偏好或硬性必遵红线/要求**（如 `"never..."`、`"always..."`、应常驻所有匹配会话 Bootstrap 的硬工作流/安全规则）时才设为 `true`，而带明确领域/场景前提的跨仓库 `global` 偏好（如 GPU 集群、特定评测/工具规则）保持 `pinned: false` 走按需召回；排除易从当前仓库源码读取的常规代码结构、无复用价值的琐碎/例行补丁日志（如机械的 `"Outcome: fixed/edited X in file Y"` 变更流水）、测试/验证未通过的未验证修复与猜测根因、临时进度与密钥；明确允许并捕获**有实质影响的单 PR/Bugfix 成果**（重要架构/契约变更、非显而易见的不变量、硬核根因教训、值得跨会话回忆的已验证行为变更）、**独立可复用的仓库构建/测试/工具链工作流与环境坑**（包管理器、精准测试命令参数、已知既有失败用例，单独提炼为 `experience` 而非埋进 PR 摘要），以及**跨会话/跨项目持久化架构决策、带关键指标与产物/报告路径的已验证实验结论与开发里程碑**：
- 启动 Fork LLM 循环前先通过 `/v1/writer-lease/acquire` 获取全局独占 Writer Lease（运行期通过 `X-LiteMem-Writer-Lease` 头与心跳自动续租，`finally` 必释放；等待期间响应调用方 `AbortSignal` 零写入退出，等待超时保留冻结快照与脏标记待重试）；更新/删除携带 `expected_updated_at`，遇 `409 CONFLICT` 时基于返回的 `current` 合并重试。
- 覆盖 4 个触发入口：
1. **显式触发**：主 Agent 调用 `trigger_memory_update()` → 立即 Fork 查重写入并返回真实执行摘要，同时推进游标（若主 Agent 为跨仓库 `global` `skill` 创建了持久化助手脚本/模板，应先保存至 `~/.local/share/litemem/skill-assets/<skill-slug>/`，仓库专用脚本留在仓库内、严禁依赖 `/tmp`，再调用 `trigger_memory_update()`；Write Extractor 始终严格仅限记忆工具、零文件系统写权限，零 Bootstrap Token 额外开销）；
2. **`TurnEnd` 节流触发**：游标后累计 ≥ 5 轮用户对话（不统计工具调用次数）；
3. **空闲静置触发**：`turn/end` 后空闲 1 小时（`3,600,000 ms`）且游标后有未处理内容；
4. **防漏兜底**：`PreCompact` & `SessionEnd` 绕过节流立即提取。

### 4.4 本地规范路径 Scope 解析与只读临时会话保护
- **规范本地路径 `resolveRepoScope(cwd, options?)`**：
  - 统一使用 `path.resolve` + `realpathSync`（路径不存在时安全回退）并转为 POSIX `/` 分隔符，完全独立于 `git remote`：
  - **通用/临时目录一律返回 `"global"`**：`/`、`~`/`homedir()`、OS `tmpdir()` 及其子路径、以及配置的所有 `readOnlyDirectories`（默认 `[join(DSH_HOME || ~/.dsh, "temp-workspaces")]`），避免临时会话产生孤儿作用域。
  - **Git 仓库（含子目录与 `dsh-git-worktrees` 链接工作树）**：通过 `git rev-parse --git-common-dir` 解析主仓库根目录（公共目录以 `/.git` 结尾时取其父目录；安全兼容 bare 仓库、bare 链接工作树及子模块等回退 `--show-toplevel`），经 `realpathSync` 规范化后返回 `repo:<canonical-main-repo-path>`（如 `repo:/home/example/projects/LiteMem`），主仓库、子目录与全部链接工作树共享同一作用域。
  - **持久化非 Git 目录**（排除上述通用/临时根目录）：返回 `repo:<canonical-abs-path>`（如 `repo:/home/example/projects/my_notes`）。
- **临时会话默认只读（`readOnlyDirectories` / `LITEMEM_READ_ONLY_DIRS`）**：
  - 通过 `isReadOnlyDirectory(cwd, readOnlyDirectories)`（`realpathSync` + 严格路径边界前缀匹配，防止 `/tmp/foo` 误匹配 `/tmp/foobar`）识别临时工作区会话。
  - **完整保留读路径**：`global` 作用域 Bootstrap、每轮 `/v1/recall`、Read Watcher 与 `memory_search` 照常工作。
  - DSH Web 在左上角的会话标题旁用「记忆只读」或「记忆读写」文字标签显示当前会话的 LiteMem 模式。用户可通过 `PATCH /api/local/litemem-memory/session-activity?sessionId=…` 提交 `{"readOnly":false}`，仅开启当前主会话的写入。首次切换时把提取游标定位到当前消息末尾，保留全局作用域。会话实例释放后不保留授权。
  - **只读期间关闭会话写入**：不计数/不调度任何自动写提取（`turn_end_throttle`、`idle_timer`、`pre_compact`、`session_end`）且绝不武装空闲定时器；`tools/pre-execute` 显式拒绝 `trigger_memory_update` 并说明只读临时会话原因；`onTriggerMemoryUpdate` 纵深防御直接返回 `{ status: "skipped", reason: "explicit_tool", ... }`（零 LLM 调用、零写入）；`memory_create`/`memory_update`/`memory_delete` 继续保持硬拦截。

### 4.5 DSH Web UI 每轮记忆读写可见性（`conversation.chat.turnTail` + `conversation.input.dock`，零构建 & 0 KV-Cache 影响）
- **零侵入设计**：严禁向 LLM `messages[]` 注入任何额外消息，且 `trigger_memory_update()` 工具返回值严格只含精简摘要与 ID 列表（绝不序列化 `mutations` 或记忆正文至主会话上下文），100% 保持 0 KV-Cache 影响；前端 `adapters/dsh/client.js` 为零构建纯原生 JS（无生产依赖、无打包步骤），通过 `window.__ModuleLoader__.load({ id: "@local/dsh-litemem-memory", ... })` 仅使用 DSH 官方公共插槽注册并挂载至 `conversation.chat.turnTail`（已结束轮次）与 `conversation.input.dock`（进行中轮次实时胶囊）。
- **轮中实时胶囊与零重复无缝交接（`conversation.input.dock` → `conversation.chat.turnTail`）**：
  - `RunningTurnMemoryDock` 挂载于输入框上方的 `conversation.input.dock` 插槽，仅当 `useChat` 快照中最新轮次严格处于运行中（`turn.status === "open"`、无 `turn/end` 且尚未生成 `turn-tail` 节点）且该轮已产生 `≥ 1` 条读/写活动时渲染带微弱脉冲点的实时胶囊（ZH：`本轮记忆活动（进行中）· 读 N 条 · 写 M 条` / EN：`Memory activity (live) · N read · M written`）；0 读 0 写轮次返回 `null`（零占位干扰）。
  - 复用与 `TurnMemoryTail` 完全一致的快照解析、Host SSE 活动流（`recordTurnReads()` / `recordTurnWrites()` 轮中即时推送，共享按会话引用计数的单条 `EventSource` 连接，绝不重复建连）、相似度百分比 / `BM25` 徽章、`skill` / `memory_get` 徽章与乐观锁 CAS 行内编辑/删除；展开面板高度限定为 `max-height: min(45vh, 360px); overflow-y: auto;` 防止遮挡输入框。
  - 当 `turn/end` 到达（`turn.status === "closed"` 或 `turn-tail` 节点落地）时，`RunningTurnMemoryDock` 在同一提交中立即返回 `null`，无缝交接给 `conversation.chat.turnTail`，保证零重复胶囊且卸载时双插槽注册完整清理。
- **精准读可见性（真实历史，非重放猜测）**：严格校验 `node.kind === "context"` 且 `source.kind === "litemem-memory"`（绝不误解析用户消息中引用的 `<litemem-*>` XML），直接从 `useChat` 快照按 `turn.turn`（兼容 DSH 0.2.3 嵌套 `location.turn.turn`）解析该轮实际注入的 `<litemem-bootstrap>`（含全量偏好与标题图）与 `<litemem-recall source="recall|fork-watcher">`，以及该轮 `memory_search` 工具调用结果，并与 Host 内存活动记录去重互补。
- **精准写可见性（时点准确、带外持久化归因 & SSE 实时失效）**：
  - `SessionWriteExtractor` 从既有 REST 响应（含精确 `revision_id`）带外采集结构化 `mutations`（零额外网络请求），Host 维护有界 LRU 活动表并将精确 `(sessionId, turn, triggerReason, revisionId)` 原子持久化至带外 JSON 文件（重启不丢失归因，独立于记忆数据库），绝不按时间戳或窗口兜底错归因。
  - LiteMem 只读接口 `GET /v1/revisions?source_session=<id>&limit=<n>` 利用后继修订的 `prev_snapshot` 精确还原每条修订在**发生时点**的标题/正文/状态（绝不将后续修改泄漏回历史修订）。
  - 可选注册 Host 路由 `GET /api/local/litemem-memory/session-activity?sessionId=<id>`、SSE 失效流 `GET /api/local/litemem-memory/session-activity/stream?sessionId=<id>` 以及单条记忆管理路由 `GET` / `PATCH` / `DELETE /api/local/litemem-memory/memory`（通过可选 `ctx.inject(["connection"], ...)` / `ctx.connection?.fetch?.register` 守卫，无头模式无影响）；前端按会话引用计数共享单条 `EventSource`（无轮询、无 4.5s 盲窗，无论 1s、45s 或 1 小时 `idle_timer` 写入完成均立即刷新，卸载即断连清理）。用户通过 UI 执行编辑/删除时走无锁 `expected_updated_at` 乐观锁 CAS（保留 `409 CONFLICT` 与最新 `current` 快照）、成功后按需广播 SSE 失效，且绝不触碰 LLM `messages[]`（严格 0 KV-Cache 影响）。
- **极简视觉交互与行内编辑/删除**：0 读 0 写轮次不渲染任何占位；有活动时在助手回复下方统一显示紧凑胶囊 **`记忆活动`** / **`Memory activity`**（如 `记忆活动 · 读 3 条 · 写 1 条 ▸` / `记忆活动 · 读 3 条 ▸` / `记忆活动 · 写 1 条 ▸`，EN：`Memory activity · 3 read · 1 written` / `Memory activity · 3 read` / `Memory activity · 1 written`，支持中/英实时跟随 DSH `locale` 与主题变量）；展开卡片清晰分区展示**本轮读取**与**本轮写入**，读取行右侧仅展示直观检索信号（存在 `vectorScore` 时展示截断至 `0%–100%` 的向量相似度百分比并附中/英 `title` 说明；纯 BM25 降级命中展示 `BM25`；`Bootstrap`/`Read Watcher` 及仅含旧版 RRF `score` 的记录隐藏分数徽章，绝不展示原始 RRF 小数如 `0.03`/`0.02`），每条展开记忆行均提供轻量化**编辑**（先 `GET` 拉取实时记录、拦截已删除/已覆盖记录、行内编辑 `title`/`kind`/`scope`/`applies_when`/`keywords`/`pinned`/`content`、`PATCH` 乐观锁 CAS 与 `409` 一键加载最新版）与**删除**（两步内联确认、绝不使用 `window.confirm`、成功后标灰划掉并显示 `已删除` 且禁用重复操作）。

### 4.6 零 LLM 只读历史会话检索（`session_search` + 独立派生 FTS5 缓存）
- **完全隔离的派生 SQLite FTS5 缓存（独立于记忆数据库）**：
  - 默认落盘于 `~/.cache/litemem/sessions-fts.sqlite`（遵循 `XDG_CACHE_HOME`；可通过 `sessionSearchDbPath` / `LITEMEM_SESSION_SEARCH_DB_PATH` 覆写），只读扫描 `~/.dsh/sessions/`（遵循 `DSH_HOME`；可通过 `sessionsDir` / `LITEMEM_DSH_SESSIONS_DIR` 覆写；可通过 `enableSessionSearch` / `LITEMEM_SESSION_SEARCH_ENABLED` 开关）。
  - WAL + `busy_timeout = 5000` + `synchronous = NORMAL` + FTS5（`unicode61 remove_diacritics 2`），直接复用 LiteMem 的 CJK 2-gram + `camelCase`/`snake_case`/`kebab-case` 统一分词器（`src/tokenizer.ts`），包含 `indexed_sessions`、`session_messages` 与 `session_messages_fts`（`title` 权重 `2.5`、`content` 权重 `1.0`）。
  - **大规模目录安全（500+ `.zstd` / 1GB+）**：流式 `zlib.createZstdDecompress()` 逐行解析 DSH v4 JSONL，按 `(file_path, mtime_ms, size_bytes)` 增量跳过未变更文件（`< 1ms`）、单文件事务更新、自动清理已删文件；默认跳过 `origin === "subagent"` 并写入轻量元数据占位行（避免重复解压，显式 `session_id` 或 `include_subagents: true` 时按需即时索引）；坏损/截断 `.zstd` 优雅跳过待变更重试；按每调用 `syncBudgetMs`（默认 `2500ms`）与 `setImmediate` 协作让出、最新文件与目标 `session_id` 优先、插件挂载后非阻塞后台预热、冷启动部分索引时返回 `index_status: { indexed_sessions, pending_sessions, syncing }`。
- **源头去噪与确定性密钥脱敏**：
  - 剥离 Base64 图片、加密 `thought_signature` / `replayState`、`<litemem-bootstrap>` / `<litemem-recall>` / `<openviking-context>` / `<system-reminder>` / `<ADDITIONAL_METADATA>` 注入块及非人类上下文注入消息（`source.kind !== "user"`）；保留人类文本、助手可见文本、紧凑 `tool/call` 与头尾截断的 `tool/result`（12KB 上限）。
  - 入库前与返回前双重确定性脱敏（Bearer、`sk-...`、`ghp_`/`gho_`/`github_pat_`、`AKIA...`、PEM 私钥块、URL userinfo 密码等），严格先脱敏再插高亮标记确保高亮永不破坏脱敏。
- **单工具 4 形态自动推断与 4 层 Token 预算控制**：
  - 无需 `mode` 参数，自动推断：**Discovery**（提供 `query`，FTS5 BM25 按会话去重、默认排除当前活会话、支持 `workspace`/`role`/`since`/`until`/`limit`/`detail`/`max_tokens`，默认 `auto` 为 Top-1 `full` + 其余 `compact`）、**Scroll**（`session_id` + `around_seq`/`around_message_id`，返回 `±window` 与 `messages_before`/`messages_after`）、**Read**（仅 `session_id`，预算内全文或头尾视图，适合跟进 LiteMem `source_session`）、**Browse**（无 `query`/`session_id`，按时间倒序列出近期会话与单行预览）。
  - 复用 `estimateShadowTextTokens`（`ASCII/4 + non-ASCII*1.5`）执行居中裁剪（长锚点消息围绕命中词对称裁剪并附 `crop_offset`）、严格优先级装包（元数据 + `snippet` → 锚点 → 由近及远 `±1, ±2, ...` 邻域 → 首尾 `bookend_start`/`bookend_end` → 其余 `compact` 会话），始终返回 `estimated_tokens`、`max_tokens`、`truncated` 且严格保证 `estimated_tokens <= max_tokens`。
- **角色门禁与 KV-Cache 零破坏**：主会话（含子代理与只读临时工作区会话）一律放行；`fork_read_watcher`、`fork_write_extractor` 硬拒绝且 `SHADOW_FOUR_TOOL_SCHEMAS` 严格排除 `session_search`，完整保持 Fork 与 Parallel Shadow 双方 KV-Cache 前缀不变性。

### 4.7 后台自治全局记忆整理器（Global Consolidator + 4 道代码级安全护栏）
- **低成本条件触发与状态持久化（`adapters/dsh/consolidator.ts`）**：
  - 持久化轻量状态文件 `consolidator-state.json`（默认 `~/.local/share/litemem/consolidator-state.json`，记录 `lastRunAt`/`lastDoctorAt`/`writesSinceLastRun`/`lastSummary`）；Write Extractor 每次完成成功写入后递增 `writesSinceLastRun`。
  - 在非子代理、非只读会话的空闲/`turn/end`/`session_end` 静默后台评估：当 `(now - lastRunAt >= 24h && writesSinceLastRun >= 20) || (now - lastDoctorAt >= 7d)`（可经 `LITEMEM_AUTO_CONSOLIDATION` 与 `LITEMEM_CONSOLIDATE_*` 环境变量配置）且无在途单飞任务时，先调用零 LLM 的 `GET /v1/doctor`——若 `needs_consolidation === false` 则直接更新 `lastDoctorAt` 返回 `noop_clean`（0 LLM 调用、0 Token）。
- **紧凑簇级 Prompt + 独占 Writer Lease + 统一可回滚归因**：
  - 仅从 `doctor` 报告挑选优先级最高的至多 `consolidateMaxClustersPerRun`（默认 `5`）个簇/候选并水合对应成员（绝不倾倒全库），复用活跃 DSH LLM 路由与 `reasoningEffort` 能力守卫，获取服务端独占 Writer Lease（带心跳续租与 Fencing），仅暴露 5 个记忆工具（零宿主/文件系统/Shell 工具），所有写入强制加盖 `source_session: "litemem-consolidator-YYYY-MM-DD"` 与乐观锁 `expected_updated_at`，任意误合并/误删均可由 `litemem restore <id>` / `POST /v1/memories/:id/restore` 无损回滚。
- **4 道代码级硬安全护栏（在执行器代码中强制拦截，绝不仅靠 Prompt）**：
  1. **删除白名单与受保护类型**：每次 `memory_delete` 前实时 `getMemory(id)` 核验，硬拒绝删除任何 `pinned === true`、`preference`、`skill`、孤立 `experience`（仅允许 `replaces` 合并），以及不在本次 `doctor` 报告 `cold_stale_facts` 或 `dead_path_candidates` 白名单内的任何 `fact`。
  2. **置顶保护（Pinned Preservation）**：每次 `memory_update` 前实时 `getMemory(id)`，硬拒绝将 `pinned: true` 改为 `pinned: false`，并硬拒绝经 `replaces: [...]` 覆盖任何 `pinned === true` 记忆除非保留/更新目标具有 `pinned: true`。
  3. **代码级技能防缩水**：在单次整理运行内追踪通过 `memory_get(id)` 读取过的技能 ID；任何针对既有 `kind === "skill"` 的 `memory_update` 若未在本轮先调用 `memory_get(id)` 一律代码级硬拒绝。
  4. **爆炸半径硬上限**：强制计数 `deletesUsed <= consolidateMaxDeletesPerRun`（默认 `3`）与 `writesUsed <= consolidateMaxWritesPerRun`（默认 `10`），达上限即返回结构化工具错误阻断后续写入，引导整理器安全收尾。

### 4.8 独立全局记忆与技能管理面板插件（`@local/dsh-litemem-manager`，`adapters/dsh-manager/`）
- **严格解耦架构**：与 `@local/dsh-litemem-memory`（`adapters/dsh/`）完全解耦，零交叉导入、零 LLM 工具注册、零会话/Agent/Bootstrap/Recall/Watcher/Extractor/Consolidator 钩子，可独立安装、启停或卸载；仅通过 Host 认证代理路由直连 `litemem.service`（`LITEMEM_URL`，默认 `http://127.0.0.1:1940`）。
- **核心只读列表与单条修订历史接口**：
  - `GET /v1/memories`（`MemoryStore.listMemoriesPage()`）：支持 `kind`/`scope`/`status`（`active|superseded|deleted|all`）/`pinned`（`true|false`）/`sort`（`updated_at|recall_count|last_recalled_at|created_at`）/`q`（参数化 `LOWER(...) LIKE ? ESCAPE '\'` 跨标题/正文/关键词/适用场景匹配）与 `limit`（1..200）/ `offset` 分页；按 `recall_count`/`last_recalled_at` 排序前自动冲刷挂起的使用命中并在返回时叠加实时命中；一次返回 `scopes`、活跃 `counts_by_kind` 与全局 `counts_by_status` 过滤分面。
  - `GET /v1/revisions?memory_id=<id>&limit=<n>`（`MemoryStore.listRevisionsByMemory()`）：在不影响现有 `source_session` 行为的前提下支持按 `memory_id` 倒序返回修订历史及结构化解析的 `prev_snapshot`。
- **Host 认证代理与零构建 Web UI**：
  - Host（`adapters/dsh-manager/index.ts`）在 `/api/local/litemem-manager/*` 下注册 `health`、`doctor`、`memories`（`GET|POST`）、`search`（`POST`）、`memory`（`GET|PATCH|DELETE`）、`memory/restore`（`POST`）、`revisions`（`GET`）7 条路由，每条均前置强制 `ctx.connection.admit(req)`（未通过返回 `401`）、严格 HTTP 方法校验（`405`）与严格 ID/参数/URL 校验（防路径穿越与 SSRF）。
  - Web UI（`adapters/dsh-manager/client.js`，零构建 React 19）按 DSH `0.2.3-alpha.4` 契约挂载至 `sidebar.panellist`（`id: "litemem-manager"`，中/英：`记忆管理` / `Memory`）与根 `main` 键值插槽，提供健康与 Bootstrap 预算栏、**全部记忆**（关键词筛选 + 语义混合检索 `%`/`BM25`、全量 `skill` 实时拉取、一键置顶、新建与 CAS `409` 冲突重载编辑、两步内联删除、变更历史时间线）、**回收站与归档**（`deleted`/`superseded` 一键无损恢复）与**健康体检（Doctor）**（6 类诊断视图与一键跳转查看）。
