# LiteMem 统一配置系统设计方案

> 状态：设计定稿（Phase 1）  
> 目标范围：Core 服务端与 CLI、DSH 适配器（`@local/dsh-litemem-memory`）、DSH Web 管理器（`@local/dsh-litemem-manager`）、Codex CLI 适配器（`adapters/codex`）

## 0. 快速导读：你真正需要关心的配置

本文档包含完整 50+ 字段的 Schema 与工程契约，但**90% 的日常用户只需关心以下核心配置，其余项全部保留默认值即可**（核心余弦阈值已支持在线 D2D 自动校准）：

| 级别 | 配置项 | 使用场景 | 默认值 / 建议 |
| --- | --- | --- | --- |
| **必配** | `embedding.*`（`base_url`、`model`、`api_key` / `api_key_env`、`query_instruction`） | 首次启用混合检索（不想用向量则设 `embedding.enabled = false`） | 运行 `litemem config init` 一键引导；本地免认证（如 Ollama）设 `api_key = ""` |
| **按需** | `reminder.enabled` | 希望开启回复前复核、对照记忆防遗漏（仅 DSH） | `false`（设为 `true` 开启） |
| **按需** | `recall.mode` / `recall.gate_model` | 希望降低轮初召回延迟或指定轻量模型（`gate_model` 仅 DSH） | `"session_gate"`（可改 `"heuristic"` 或在 DSH 配更快模型） |
| **按需** | `workspace.read_only_dirs` | 增加或修改默认记忆只读目录 | `["~/.dsh/temp-workspaces"]` |
| **按需** | `adapters.codex.consolidator.enabled` | DSH 与 Codex 共用同一 Core 时，关闭其中一端自动整理 | `true`（建议一端设为 `false`） |
| **按需** | `server.port` / `storage.db_path` | 1940 端口冲突或需要自定义 SQLite 路径 | `1940` / `~/.litemem/litemem.db` |

---

## 1. 背景与目标

当前 LiteMem 有 50+ 个 `LITEMEM_*` 环境变量分散在 Core、DSH 适配器、Web 管理器和 Codex 适配器中，且另有十余个适配器高级参数尚未暴露环境变量。用户每次运行 `serve`、`reindex`、`doctor` 或启动 DSH / Codex 时都需要分别管理进程环境变量，容易配错进程、难以排查当前生效值，也缺少可视化与引导式配置入口。

### Phase 1 设计目标
1. **单一持久化真源**：默认位于 `~/.litemem/config.toml`（文件权限 `0600`，可用 `LITEMEM_CONFIG_PATH` 覆盖），采用 TOML 格式（复用现有 `smol-toml` 依赖，零新增运行时依赖）。
2. **稀疏存储（Sparse Config）**：配置文件仅保存用户显式设置的字段，未写字段自动继承代码最新默认值，避免升级版本时旧配置锁死默认优化。
3. **单文件 + 可选分端覆写**：通用配置写在顶层节中，DSH 与 Codex 的差异化需求通过 `[adapters.dsh]` / `[adapters.codex]` 分端覆写节表达（例如 DSH 开启自动整理、Codex 关闭自动整理）。
4. **100% 向后兼容 + 完整来源溯源**：所有既有 `LITEMEM_*` 环境变量与 CLI 参数继续生效，解析结果记录每个字段的来源（`cli` / `plugin` / `env` / `file:adapter` / `file` / `default`）及覆盖环境变量名。
5. **双入口易用性**：
   - CLI：`litemem config init | show | get | set | unset | validate | path | edit`，并与 `litemem setup` 联动。
   - DSH Web 管理器：新增「设置」Tab（常用/高级分组、来源覆盖徽章、一键测试 Embedding、更换模型后一键 Reindex、清晰的生效范围提示）。
6. **Core 安全热更新 + 明确重启提示**：通过 `/v1/config` 修改配置时，Core 内存中的可变配置即时生效，同时明确返回 `appliedImmediately`、`restartRequired`（`core` / `dsh` / `codex`）与 `reindexRequired`。

### Phase 1 明确非目标
- **不做跨进程 `fs.watch` 自动文件监听热重载**（用户确认 Phase 1 不包含文件监听热重载）。Core 进程内通过 `PATCH /v1/config` 即时刷新可变项；DSH / Codex 适配器在启动时加载 `config.toml`，Web UI 与 CLI 在保存涉及适配器项或不可热更项时明确提示需要重启对应进程。
- **不绑定特定模型或提供商**：`provider` / `model` / `reasoning_effort` 字段均为自由字符串，Schema 不写死供应商枚举。
- **不破坏管理器与记忆插件的解耦边界**：`@local/dsh-litemem-manager` 继续保持零导入 `adapters/dsh/`，仅通过 Core HTTP API 读写配置。

---

## 2. 配置文件路径、隔离与优先级

### 2.1 路径解析
1. 显式传入的 `configPath` 参数（程序化调用 / 测试）
2. 环境变量 `LITEMEM_CONFIG_PATH`（非空字符串）
3. 默认：`~/.litemem/config.toml`（`path.join(os.homedir(), ".litemem", "config.toml")`）

### 2.2 测试环境隔离
当 `process.env.NODE_TEST_CONTEXT` 为真或 `process.execArgv.includes("--test")` 时：
- 若未显式传入 `configPath` 且未设置 `LITEMEM_CONFIG_PATH`，**跳过读取宿主 `~/.litemem/config.toml`**，防止开发者本机配置污染自动化测试。

### 2.3 五层优先级（高 → 低）

| 优先级 | 来源标签 | 说明 |
| --- | --- | --- |
| 1（最高） | `cli` / `plugin` | CLI 参数（`--db`、`--host`、`--port`、`--embedding-*` 等）或 DSH `apply(ctx, input)` 显式入参 |
| 2 | `env` | 对应 `LITEMEM_*`（及回退 `OPENAI_API_KEY`）环境变量 |
| 3 | `file:adapter` | `config.toml` 中的 `[adapters.dsh.*]` 或 `[adapters.codex.*]` 分端覆写节（仅对应适配器生效） |
| 4 | `file` | `config.toml` 中的通用配置节 |
| 5（最低） | `default` | 代码内置默认值 |

**D2D 校准 `explicitOverrides` 语义保持一致**：当用户通过 `cli`、`env` 或 `file` 显式设置了 `conflict_guard.cosine_threshold`、`doctor.near_duplicate_cosine`、`doctor.skill_promote_cosine` 或 `doctor.skill_absorb_cosine` 时，对应的 `explicitOverrides.*` 标记为 `true`，锁定该阈值不被 D2D 自动校准覆盖；`unset` 或删除该字段后自动恢复由 D2D 校准。

---

## 3. TOML Schema 与完整字段映射

顶层可选字段 `schema_version = 1`。支持路径中的前导 `~/` 自动展开为 `os.homedir()`。未知字段（拼写错误）在校验阶段报错，防止静默失效。

### 3.1 标准功能配置节（完整列表）

| TOML 路径 | 类型 / 约束 | 默认值 | 对应环境变量 | 生效范围 / 变更行为 |
| --- | --- | --- | --- | --- |
| `server.host` | string | `"127.0.0.1"` | `LITEMEM_HOST` | 需重启 Core |
| `server.port` | int `0..65535` | `1940` | `LITEMEM_PORT` | 需重启 Core |
| `server.url` | http(s) URL（可选） | 由 `server.host` + `server.port` 推导（默认 `http://127.0.0.1:1940`） | `LITEMEM_URL` | 客户端连接地址；需重启 DSH / Codex |
| `server.max_body_bytes` | int `>= 1024` | `2097152` | `LITEMEM_MAX_BODY_BYTES` | Core 热生效（Codex 重启生效） |
| `storage.db_path` | string | `"~/.litemem/litemem.db"` | `LITEMEM_DB_PATH` | 需重启 Core |
| `storage.skill_assets_dir` | string（可选） | 动态推导（见 `resolveDefaultSkillAssetsDir`） | `LITEMEM_SKILL_ASSETS_DIR` | Core 热生效；DSH/Codex 需重启 |
| `embedding.enabled` | boolean | `true` | `LITEMEM_EMBEDDING_ENABLED` | Core 热生效 |
| `embedding.base_url` | http(s) URL | `"http://localhost:4141/v1"` | `LITEMEM_EMBEDDING_URL` | Core 热生效 |
| `embedding.model` | string | `"text-embedding-3-small"` | `LITEMEM_EMBEDDING_MODEL` | Core 热生效；若已有不同模型向量则提示 `reindexRequired` |
| `embedding.api_key` | string（敏感） | `""` | `LITEMEM_EMBEDDING_API_KEY` | Core 热生效；读取时永远掩码 |
| `embedding.api_key_env` | string（环境变量名） | `""` | — | Core 热生效；非空时按 `env[api_key_env]` 动态读取密钥，优先于 `api_key` |
| `embedding.timeout_ms` | int `>= 100` | `5000` | `LITEMEM_EMBEDDING_TIMEOUT_MS` | Core 热生效 |
| `embedding.batch_size` | int `>= 1` | `32` | `LITEMEM_EMBEDDING_BATCH_SIZE` | Core 热生效 |
| `embedding.query_instruction` | string | `""` | `LITEMEM_EMBEDDING_QUERY_INSTRUCTION` | Core 热生效 |
| `workspace.read_only_dirs` | `string[]` | `["~/.dsh/temp-workspaces"]`（遵循 `DSH_HOME`） | `LITEMEM_READ_ONLY_DIRS` | 需重启 DSH / Codex |
| `recall.mode` | `"session_gate" \| "heuristic" \| "off"` | `"session_gate"` | `LITEMEM_RECALL_MODE` | 需重启 DSH / Codex（Codex 无共享 App Server 时自动回退 `heuristic`） |
| `recall.limit` | int `>= 1` | `5` | — | 需重启 DSH / Codex |
| `recall.gate_candidate_limit` | int `>= 1` | `10` | `LITEMEM_RECALL_GATE_CANDIDATE_LIMIT` | 需重启 DSH / Codex |
| `recall.gate_timeout_ms` | int `>= 100` | `15000` | `LITEMEM_RECALL_GATE_TIMEOUT_MS` | 需重启 DSH / Codex |
| `recall.gate_provider` | string（可选） | — | `LITEMEM_RECALL_GATE_PROVIDER` | 需重启 DSH（仅 DSH；Codex 固定复用父会话模型） |
| `recall.gate_model` | string（可选） | — | `LITEMEM_RECALL_GATE_MODEL` | 需重启 DSH（仅 DSH；Codex 固定复用父会话模型） |
| `recall.gate_reasoning_effort` | string（可选） | — | `LITEMEM_RECALL_GATE_REASONING_EFFORT` | 需重启 DSH（仅 DSH；Codex 固定复用父会话模型） |
| `reminder.enabled` | boolean | `false` | `LITEMEM_REMINDER_ENABLED` | 需重启 DSH（仅 DSH） |
| `reminder.timeout_ms` | int `>= 100` | `25000` | `LITEMEM_REMINDER_TIMEOUT_MS` | 需重启 DSH（仅 DSH） |
| `reminder.max_continuations` | int `>= 0` | `2` | `LITEMEM_REMINDER_MAX_CONTINUATIONS` | 需重启 DSH（仅 DSH） |
| `sidecar.mode` | `"auto" \| "fork" \| "parallel_shadow"` | `"auto"` | `LITEMEM_SIDECAR_MODE` | 需重启 DSH（Codex 固定为 `fork`） |
| `sidecar.parallel_shadow_model_patterns` | `string[]` | `["gemini"]` | — | 需重启 DSH |
| `sidecar.shadow_provider` | string（可选） | — | `LITEMEM_SHADOW_PROVIDER` | 需重启 DSH |
| `sidecar.shadow_model` | string（可选） | — | `LITEMEM_SHADOW_MODEL` | 需重启 DSH |
| `sidecar.shadow_reasoning_effort` | string（可选） | — | `LITEMEM_SHADOW_REASONING_EFFORT` | 需重启 DSH |
| `sidecar.shadow_max_context_tokens` | int `>= 1`（可选） | 动态推导 | `LITEMEM_SHADOW_MAX_CONTEXT_TOKENS` | 需重启 DSH |
| `sidecar.compaction_trigger_ratio` | number `(0, 1)` | `0.75` | `LITEMEM_SHADOW_COMPACTION_TRIGGER_RATIO` | 需重启 DSH |
| `sidecar.compaction_target_ratio` | number `(0, 1)` | `0.5` | `LITEMEM_SHADOW_COMPACTION_TARGET_RATIO` | 需重启 DSH |
| `consolidator.enabled` | boolean | `true` | `LITEMEM_AUTO_CONSOLIDATION` | 需重启 DSH / Codex |
| `consolidator.state_path` | string（可选） | DSH：`~/.local/share/litemem/consolidator-state.json`；Codex：`$CODEX_HOME/litemem/state/<hash>/consolidator.json` | `LITEMEM_CONSOLIDATOR_STATE_PATH` | 需重启 DSH / Codex（Codex 忽略通用 `consolidator.state_path`，仅响应 `[adapters.codex.consolidator].state_path` 或环境变量覆写；设 `""` 禁用持久化） |
| `consolidator.write_threshold` | int `>= 1` | `20` | `LITEMEM_CONSOLIDATE_WRITE_THRESHOLD` | 需重启 DSH / Codex |
| `consolidator.min_interval_ms` | int `>= 0` | `86400000` | `LITEMEM_CONSOLIDATE_MIN_INTERVAL_MS` | 需重启 DSH / Codex |
| `consolidator.weekly_interval_ms` | int `>= 0` | `604800000` | `LITEMEM_CONSOLIDATE_WEEKLY_INTERVAL_MS` | 需重启 DSH / Codex |
| `consolidator.max_clusters` | int `>= 1` | `5` | `LITEMEM_CONSOLIDATE_MAX_CLUSTERS` | 需重启 DSH / Codex |
| `consolidator.max_writes` | int `>= 1` | `10` | `LITEMEM_CONSOLIDATE_MAX_WRITES` | 需重启 DSH / Codex |
| `consolidator.max_deletes` | int `>= 0` | `3` | `LITEMEM_CONSOLIDATE_MAX_DELETES` | 需重启 DSH / Codex |
| `consolidator.timeout_ms` | int `1..600000` | `180000` | `LITEMEM_CONSOLIDATE_TIMEOUT_MS` | 需重启 DSH / Codex |
| `consolidator.review_cooldown_ms` | int `0..31536000000` | `2592000000` (30d) | `LITEMEM_CONSOLIDATE_REVIEW_COOLDOWN_MS` | 需重启 DSH / Codex |
| `session_search.enabled` | boolean | `true` | `LITEMEM_SESSION_SEARCH_ENABLED` | 需重启 DSH / Codex |
| `session_search.sessions_dir` | string（可选） | `~/.dsh/sessions` | `LITEMEM_DSH_SESSIONS_DIR` | 需重启 DSH |
| `session_search.db_path` | string（可选） | `~/.cache/litemem/sessions-fts.sqlite` | `LITEMEM_SESSION_SEARCH_DB_PATH` | 需重启 DSH |
| `session_search.default_max_tokens` | int `>= 256` | `3500` | — | 需重启 DSH / Codex |
| `session_search.sync_budget_ms` | int `>= 0` | `2500` | — | 需重启 DSH / Codex |

### 3.2 高级调优节（Advanced，全部可选）

- `[bootstrap]`：`max_tokens`（`5000`）、`title_map_limit`（Core `20` / DSH `18`）、`title_map_reserved_tokens`（`1000`）
- `[retrieval]`：`rrf_k`（`60`）、`bm25_topk`（`30`）、`vec_topk`（`30`）、`scope_boost`（`1.1`）、`other_repo_boost`（`0.8`）、`default_search_limit`（`10`）、`max_query_tokens`（`64`）
- `[conflict_guard]`：`cosine_threshold`（`0.84`）、`lexical_overlap_threshold`（`0.62`）、`title_overlap_threshold`（`0.8`）、`max_similar`（`3`）
- `[d2d_calibration]`：`mode`（`"auto" | "off"`，默认 `"auto"`）
- `[recall.heuristic]`：`consensus_min_vec`（`0.44`）、`strong_vec_threshold`（`0.64`）、`strong_bm25_threshold`（`4.0`）、`title_keyword_min_coverage`（`0.5`）、`cross_repo_consensus_min_vec`（`0.5`）、`cross_repo_strong_vec_threshold`（`0.72`）、`cross_repo_strong_bm25_threshold`（`6.0`）、`cross_repo_title_keyword_min_coverage`（`0.65`）、`embedding_timeout_ms`（`1200`）
- `[doctor]`：`stale_fact_days`（`90`）、`near_duplicate_cosine`（`0.76`）、`skill_promote_cosine`（`0.68`）、`skill_absorb_cosine`（`0.7`）、`usage_flush_interval_ms`（`5000`）
- `[watcher]`：`step_interval`（`4`）、`max_rounds`（`3`）、`max_selected`（`3`）、`timeout_ms`（`25000`）
- `[extractor]`：`max_rounds`（`5`）、`timeout_ms`（`45000`）、`writer_lease_ttl_ms`（`60000`）、`writer_lease_wait_ms`（`30000`）、`throttle_user_turns`（`5`）、`idle_flush_ms`（`3600000`）
- `[client]`：`http_timeout_ms`（`5000`）、`skip_subagent_sessions`（`true`，仅 DSH，Codex 固定跳过子代理）、`activity_store_path`（可选，仅 DSH）

### 3.3 分端覆写节（`[adapters.dsh]` / `[adapters.codex]`）
- `[adapters.dsh]` 可覆写上述任意客户端/适配器节（`server.url`、`workspace`、`bootstrap`、`recall`、`reminder`、`sidecar`、`watcher`、`extractor`、`consolidator`、`session_search`、`client`）。
- `[adapters.codex]` 除可覆写上述适配器节（不含仅 DSH 生效的 `reminder`、`sidecar` 路由、`recall.gate_provider`/`gate_model`/`gate_reasoning_effort` 与 `client.skip_subagent_sessions`/`activity_store_path`）外，额外支持 `idle_exit_ms`（对应 `LITEMEM_CODEX_IDLE_MS`，默认沿用 `extractor.idle_flush_ms` 即 `3600000`），且 `[adapters.codex.consolidator].state_path` 可显式覆写 Codex 默认隔离状态文件路径。

---

## 4. 密钥保护、原子写入与并发安全

1. **文件权限**：创建或重写 `config.toml` 时，父目录权限 `0o700`、文件权限 `0o600`。
2. **密钥解析顺序**（`embedding.api_key`）：
   - `CLI --embedding-key` → `env.LITEMEM_EMBEDDING_API_KEY` → `file.embedding.api_key_env` 指向的环境变量 → `file.embedding.api_key` → `env.OPENAI_API_KEY` → `""`。
   - 注意：当用户显式设置 `LITEMEM_EMBEDDING_API_KEY=""`（空串）或配置中明确设 `embedding.api_key_env = ""` 且 `embedding.api_key = ""` 时，需小心保留“显式置空不回退 `OPENAI_API_KEY`”的语义（避免把 `OPENAI_API_KEY` 误发给本机 Ollama）。
3. **脱敏输出**：
   - `GET /v1/config`、`PATCH /v1/config` 响应及 `litemem config show` 永远不回显明文 `api_key`，只返回 `api_key_configured: boolean`、`api_key_masked: string`（如 `sk-****abcd` 或 `****`）和 `api_key_source`。
   - `PATCH /v1/config` 更新其他字段时，若请求中未传 `embedding.api_key` 则保留原密钥；显式传 `""` 或 `null` 时清除已保存的直填密钥。
4. **原子写入 + 乐观锁**：
   - 写入采用同目录随机临时文件（`mode: 0o600`）+ `renameSync` 原子替换。
   - `GET /v1/config` 返回 `etag`（基于文件内容的 SHA-256 哈希，文件不存在时为 `"empty"`）；`PATCH /v1/config` 支持 `expected_etag`，不匹配时返回 `409 CONFIG_CONFLICT`。

---

## 5. Core HTTP API 与内存热刷新

在 `/home/gongrui/projects/LiteMem/src/server.ts` 新增以下端点（保持本地回环部署模型）：

### 5.1 `GET /v1/config`
返回：
```json
{
  "ok": true,
  "config_path": "/home/user/.litemem/config.toml",
  "exists": true,
  "etag": "sha256:...",
  "file": { "...": "稀疏持久化内容（api_key 已脱敏）" },
  "effective": {
    "core": { "...": "Core 当前生效配置（api_key 已脱敏）" },
    "adapters": {
      "dsh": { "...": "按文件+默认+当前进程已知信息预览的 DSH 配置" },
      "codex": { "...": "按文件+默认预览的 Codex 配置" }
    }
  },
  "sources": {
    "embedding.base_url": { "source": "file" },
    "reminder.enabled": { "source": "env", "envVar": "LITEMEM_REMINDER_ENABLED" }
  },
  "embedding_status": {
    "configured_model": "qwen3-embedding:0.6b",
    "active_embedding_models": { "qwen3-embedding:0.6b": 120 },
    "active_memories": 120,
    "reindex_recommended": false
  }
}
```

### 5.2 `PATCH /v1/config`
请求体：
```json
{
  "expected_etag": "sha256:...",
  "patch": {
    "embedding": { "model": "qwen3-embedding:4b" },
    "reminder": { "enabled": false }
  },
  "unset": ["recall.gate_model"]
}
```
- `patch` 做深度合并；字段值为 `null` 或列入 `unset` 表示从 `config.toml` 删除该覆盖（恢复默认）。
- 全量校验通过后原子写入 `config.toml`，并调用 `store.reloadMutableConfig()` 刷新 Core 内存中的可热更配置（重建 `OpenAIEmbeddingClient`、刷新 `retrieval`/`conflictGuard`/`recall`/`bootstrap`/`consolidation`/`d2dCalibration`）。
- 响应返回：
  - `etag`、`file`、`effective`、`sources`
  - `applied_immediately: string[]`（Core 已即时生效的字段路径）
  - `restart_required: ("core" | "dsh" | "codex")[]`
  - `restart_fields: Record<string, ("core" | "dsh" | "codex")[]>`
  - `reindex_required: boolean`（当生效 `embedding.model` 与库内现有向量模型不一致或向量缺失时为 `true`）

### 5.3 `POST /v1/config/test-embedding`
允许在保存前或保存后传入候选 `{ base_url, model, api_key?, api_key_env?, timeout_ms?, query_instruction? }`（未传 `api_key` 且传 `use_saved_key: true` 时使用当前已解析密钥），向目标 Embedding 服务发送一条测试查询，返回 `{ ok, status: "ready" | "disabled" | "failed", model, dims, latency_ms, error? }`。
- 安全边界：仅允许 `http:` / `https:` URL，不带明文密钥回显。

### 5.4 `POST /v1/reindex`
支持 `{ force?: boolean, fts_only?: boolean }`，调用 `store.reindex()`。服务端维护单飞锁（并发调用返回 `409 REINDEX_IN_PROGRESS`），方便 Web 设置页在更换 Embedding 模型后一键重建索引。

---

## 6. CLI `litemem config` 与 `setup` 联动

在 `/home/gongrui/projects/LiteMem/src/cli.ts` 新增 `config` 子命令：
- `litemem config init`：交互式向导（支持 `--non-interactive` 搭配 `--preset ollama|openai|bm25` 等参数方便脚本化）。引导选择模式、填写 Embedding URL/模型/API Key（或 `api_key_env`）、自动调用 Embedding 连通性测试并落盘 `~/.litemem/config.toml`。
- `litemem config show [--effective] [--file] [--json]`：查看配置与来源（`default` / `file` / `env` / `cli`），自动脱敏密钥。
- `litemem config get <dot.path> [--json]`：读取单项生效值及来源。
- `litemem config set <dot.path> <value>`：按 Schema 自动解析 boolean / number / string[] / string，校验后原子写入，并打印是否需要重启 Core/DSH/Codex。
- `litemem config unset <dot.path>`：移除文件中的自定义覆盖，恢复默认。
- `litemem config validate [--json]`：校验当前 `config.toml` 语法与 Schema。
- `litemem config path`：输出当前生效的配置文件路径。
- `litemem config edit`：用 `$VISUAL` / `$EDITOR` 打开 `config.toml`，退出后自动执行 `validate` 提示结果。

`setup` 联动：
- `litemem setup`（DSH 与 Codex）读取 `config.toml` 的 `server.url`（或 `server.host` + `server.port`）作为默认服务检查地址。
- Codex `setup.ts` 的 `env_vars` 白名单透传 `CODEX_HOME`、`DSH_HOME`、`LITEMEM_CONFIG_PATH`、`LITEMEM_URL`、`LITEMEM_HOST`、`LITEMEM_PORT`、`LITEMEM_READ_ONLY_DIRS`、`LITEMEM_SESSION_SEARCH_ENABLED`、`LITEMEM_SKILL_ASSETS_DIR`、`XDG_CACHE_HOME` 与 `XDG_DATA_HOME`，保证自定义配置、端口与缓存路径自动透传到 Codex stdio MCP 进程。
- **关键打包修复**：`/home/gongrui/projects/LiteMem/src/setup.ts` 的 `runtimeFiles()` 需将 `smol-toml` 的物化（materialize 到 `.litemem/<id>/node_modules/smol-toml`）扩展至 **DSH 和 Codex 共同生效**，确保 DSH 隔离安装的 `.litemem/<id>/` 也能直接解析 `config.toml` 而无需宿主额外安装 `smol-toml`。

---

## 7. DSH Web 管理器「设置」Tab 设计

在 `/home/gongrui/projects/LiteMem/adapters/dsh-manager/index.ts` 新增严格白名单校验代理路由：
- `GET / PATCH /api/local/litemem-manager/config` → Core `/v1/config`
- `POST /api/local/litemem-manager/config/test-embedding` → Core `/v1/config/test-embedding`
- `POST /api/local/litemem-manager/reindex` → Core `/v1/reindex`

在 `/home/gongrui/projects/LiteMem/adapters/dsh-manager/client.js` 新增第 5 个 Tab **「设置」**（中英双语，与现有样式系统一致）：
1. **顶部状态条**：显示配置文件路径、是否有未保存修改、以及「放弃修改」「保存设置」按钮；若 `embedding_status.reindex_recommended` 为真，展示醒目提示条与「立即重建向量索引」按钮。
2. **常用设置分区（默认展开）**：
   - **Embedding 向量服务**：开关、Base URL、Model、密钥模式（引用环境变量 `api_key_env` / 直接填写 `api_key`）、Query Instruction、超时、批大小，以及「测试连接」按钮（展示维度与延迟）。
   - **轮初召回（Recall Gate）**：模式切换（`session_gate` / `heuristic` / `off`）、候选数、超时、可选 Provider/Model/Reasoning Effort。
   - **回复前复核（Reminder）**：启用开关、每轮最多打回次数、超时。
   - **旁路模式（Sidecar）**：模式（`auto` / `fork` / `parallel_shadow`）、Shadow Provider/Model/Reasoning Effort、自压缩触发/目标水位。
   - **工作区与历史检索**：默认只读目录列表（增删行）、`session_search` 开关。
   - **后台自动整理（Consolidator）**：启用开关、触发写入阈值、最小/每周间隔。
   - **服务与存储**：Host、Port、Client URL、数据库路径、Skill 脚本目录（明确标注“需重启 Core”徽章）。
   - **分端覆写（DSH / Codex）**：可折叠的子卡片，方便在单文件内为 Codex 单独关闭自动整理或调整空闲退出时间。
3. **高级调优分区（默认折叠）**：Bootstrap 预算、RRF/BM25/向量权重、Conflict Guard 与 D2D 校准开关、启发式 Recall 阈值、Watcher/Extractor 步频与超时、Consolidator 护栏与冷却时间。
4. **字段级体验细节**：
   - 每个被环境变量覆盖的字段带清晰徽章（如 `环境变量 LITEMEM_REMINDER_ENABLED 优先`），同时仍允许编辑配置文件本身。
   - 非默认字段提供单个「恢复默认」小按钮（发 `unset` 保持稀疏配置）。
   - 保存后展示明确反馈：哪些已在 Core 即时生效、哪些需重启 Core / DSH / Codex、以及是否建议执行 Reindex。

---

## 8. 验收标准

1. `npm run typecheck` 与全量 `npm test` 全部通过。
2. 无 `config.toml` 时所有既有行为与测试 100% 不变；设置 `LITEMEM_*` 环境变量时严格覆盖 `config.toml`。
3. 完整覆盖单元测试：
   - TOML 解析、校验、稀疏序列化、原子写、`0600` 权限、`etag` 并发冲突、密钥掩码与不覆写、分端覆写（`[adapters.dsh]` / `[adapters.codex]`）、测试隔离；
   - Core HTTP `/v1/config`、`/v1/config/test-embedding`、`/v1/reindex`（含热刷新与单飞锁）；
   - CLI `config init/show/get/set/unset/validate/path`；
   - DSH 与 Codex 适配器读取 `config.toml` 与分端覆写，以及 `setup.ts` 为 DSH 正确物化 `smol-toml`；
   - DSH Manager 代理路由鉴权/字段白名单校验与 UI 渲染契约测试。
