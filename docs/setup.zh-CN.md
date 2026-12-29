# 安装 LiteMem 适配器

[English](setup.md) · [启动记忆服务](../README.zh-CN.md#启动记忆服务) · [让智能体代为安装](#让你的智能体帮你安装) · [统一配置](#统一配置-configtoml) · [Codex CLI](#codex-cli) · [DSH](#dsh)

## 让你的智能体帮你安装

如果你正在使用带终端工具的 AI Agent（例如 DSH 或 Codex CLI），可以直接把下面这段提示词发给它，让它完成检查、配置与安装：

```text
请帮我按 https://github.com/TideDra/LiteMem 的方式安装并配置 LiteMem：
1. 先检查本机环境：Node.js 是否为 26+、npm 与 git 是否可用、127.0.0.1:1940 端口是否空闲，以及本机是否已安装 Ollama 或已有可用的 OpenAI 兼容 Embedding 服务。
2. 开始安装前，先简短向我确认两件事：
   - 我要使用的 Embedding 方案（默认推荐本机 Ollama + qwen3-embedding:0.6b，或提供我的 OpenAI 兼容 /v1 地址、模型名与密钥环境变量名，确保启用 BM25 + 向量混合检索）；
   - 我要接入的 Harness（DSH + Web 管理器、Codex CLI，或两者都要）。
3. 使用 `npx github:TideDra/LiteMem config init` / `config set` 写入 `~/.litemem/config.toml`：
   - 若使用本机免认证服务（如 Ollama），请将 `embedding.api_key` 显式设为空字符串 `""`，使用 `qwen3-embedding` 时一并配置 `embedding.query_instruction`；
   - 若使用云端 API，优先使用 `embedding.api_key_env` 引用环境变量，不要在对话或日志中打印明文密钥；
   - 服务仅绑定 `127.0.0.1`。
4. 启动 `npx github:TideDra/LiteMem serve`（如需配置开机常驻服务请先征得我同意），并验证 `/v1/health` 与 `/v1/embed` 正常就绪。
5. 安装对应适配器并确认输出 `Embedding check passed` 与向量维度：
   - DSH：`npx github:TideDra/LiteMem setup --with-manager`
   - Codex CLI：`npx github:TideDra/LiteMem setup --harness codex`（若同时安装了 DSH 与 Codex，顺手执行 `npx github:TideDra/LiteMem config set adapters.codex.consolidator.enabled false` 避免两端重复整理）
6. 完成后向我汇报：服务状态、Embedding 模型与维度、配置备份路径，以及我需要手动完成的最后一步（重启 DSH，或在 Codex `/hooks` 中亲自核对并信任钩子，切勿代我修改信任状态）。
```

## 统一配置 (`config.toml`)

LiteMem 使用单一 TOML 配置文件持久化 Core 与各适配器的配置，默认路径为 `~/.litemem/config.toml`（文件权限 `0600`，可通过 `LITEMEM_CONFIG_PATH` 覆盖）。配置采用**稀疏存储**，只记录你显式修改过的字段，未写字段自动继承最新默认值。

### 你真正需要关心的配置（90% 用户只看这里）

LiteMem 共有 50+ 项可调参数，但绝大多数都有合理默认值（且核心相似度阈值支持在线自动校准），**日常使用只需要关心下面这几项**：

| 级别 | 配置项 | 什么时候需要改 | 默认值 / 建议 |
| --- | --- | --- | --- |
| **必配** | `embedding.*`（`base_url`、`model`、`api_key` / `api_key_env`、`query_instruction`） | **首次启动**配置向量检索；不想用 Embedding 时设 `embedding.enabled = false` 走纯 BM25 | 运行 `litemem config init` 交互式一键配好；本地免认证服务（如 Ollama）设 `api_key = ""` |
| **按需** | `reminder.enabled` | 希望在回复发送前对照已召回记忆做一次防遗漏复核时（仅 DSH；会增加一次模型调用与短暂等待） | 默认 `false`；设为 `true` 开启（仅 DSH） |
| **按需** | `recall.mode`（及可选 `recall.gate_model`） | 想降低每轮首步召回延迟或减少 LLM 调用时（`gate_provider`/`gate_model`/`gate_reasoning_effort` 仅 DSH 生效） | 默认 `"session_gate"`；可改 `"heuristic"`（零 LLM）或在 DSH 指定更快模型 |
| **按需** | `workspace.read_only_dirs` | 想把某些实验/草稿目录设为默认记忆只读，避免污染长期记忆时 | 默认 `["~/.dsh/temp-workspaces"]` |
| **按需** | `adapters.codex.consolidator.enabled` | **同时使用 DSH 和 Codex 共用同一个 Core**，避免两端重复跑自动整理时 | 默认 `true`；建议在其中一端设为 `false` |
| **按需** | `server.port` / `storage.db_path` | 仅当 1940 端口冲突，或想把数据库存放到其他目录时 | 默认 `1940` / `~/.litemem/litemem.db` |

> [!TIP]
> **其余 50+ 项（检索 RRF/TopK、D2D 校准、Watcher/Extractor 步频与超时、Consolidator 护栏与冷却时间等）正常使用完全无需修改。** 需要深度调优时再查阅[完整配置参考](config-system.zh-CN.md)。

优先级从高到低依次为：**CLI 参数 / 插件显式入参 > `LITEMEM_*` 环境变量 > `[adapters.dsh]` / `[adapters.codex]` 分端覆写 > 通用配置节 > 默认值**。所有既有 `LITEMEM_*` 环境变量保持 100% 向后兼容。

### CLI 配置管理

```sh
# 交互式初始化（支持 --non-interactive --preset ollama|openai|bm25）
npx github:TideDra/LiteMem config init

# 查看生效配置与字段来源（自动脱敏密钥）
npx github:TideDra/LiteMem config show

# 读写单项配置 / 恢复默认 / 校验 / 打开编辑器
npx github:TideDra/LiteMem config get embedding.model
npx github:TideDra/LiteMem config set reminder.enabled true
npx github:TideDra/LiteMem config set adapters.codex.consolidator.enabled false
npx github:TideDra/LiteMem config unset recall.gate_model
npx github:TideDra/LiteMem config validate
npx github:TideDra/LiteMem config path
npx github:TideDra/LiteMem config edit
```

### 示例 `~/.litemem/config.toml`

```toml
schema_version = 1

[embedding]
enabled = true
base_url = "http://127.0.0.1:11434/v1"
model = "qwen3-embedding:0.6b"
api_key = ""
query_instruction = "Given a web search query, retrieve relevant passages that answer the query"

# 可选：开启 DSH 回复前复核（默认关闭）
[reminder]
enabled = true
max_continuations = 2

# 可选：为 DSH 与 Codex 单独覆写配置
[adapters.codex]
idle_exit_ms = 3600000

[adapters.codex.consolidator]
enabled = false
```

- 密钥推荐使用 `embedding.api_key_env = "OPENAI_API_KEY"` 引用环境变量，或直填 `embedding.api_key`（`0600` 权限，API 与 CLI 输出均自动脱敏）。本机免认证服务（如 Ollama）可设置 `api_key = ""`，避免回退发送宿主的 `OPENAI_API_KEY`。
- 安装 `--with-manager` 后，可直接在 DSH Web 侧边栏「记忆管理」的 **「设置」Tab** 可视化修改配置、测试 Embedding 连通性、更换模型后一键重建向量索引，并查看每个字段的环境变量覆盖状态以及是否即时热生效或需要重启 Core / DSH / Codex。

## Codex CLI

实验适配器面向 Unix 上的官方 **0.180.0** 交互式 TUI。沿用已有的 Codex 登录和模型配置。安装、审核钩子和日常使用时请保持 `CODEX_HOME` 一致，默认目录为 `~/.codex`。

1. 按[启动记忆服务](../README.zh-CN.md#启动记忆服务)配置 Embedding，保持 `npx github:TideDra/LiteMem serve` 运行。
2. 在另一个终端运行 `npx github:TideDra/LiteMem setup --harness codex`，确认 Embedding 检查结果。自定义服务地址时，请在安装前设置 `LITEMEM_URL`。
3. 打开 `codex`，在首次弹出的 **Review hooks** 或 `/hooks` 中核对 LiteMem 的命令。本版注册 10 个事件，使用相同的 Node 入口。确认来源与安装内容一致后再信任。安装器不会代为信任，升级后若命令变更需重新审核。
4. 在项目目录运行 `codex` 新开会话。以后也照常使用这个命令。

验证写入时，请 Codex 用 `trigger_memory_update` 记住一条长期偏好。**`completed` 表示提取已结束。** 请检查 `createdIds` 或 `updatedIds` 中是否有新增或更新的记录。两者都为空时，这次没有新增或更新，已有规则也可能无需重复写入。在同一个项目里新开会话，用 `memory_search` 核实内容。

### 后台任务何时可用

受信任的 `SessionStart` 钩子按需启动 LiteMem 本机工作进程。同一 Codex 配置目录的会话默认共享该进程。异常退出后，后续会话钩子可重新拉起它。没有仍在跟踪的线程和待处理任务时，工作进程默认空闲一小时后自动退出。可以通过 `LITEMEM_CODEX_IDLE_MS` 调整空闲退出时间，单位为毫秒。官方 App Server 断开或卸载适配器时，工作进程也会退出。请保持记忆服务独立运行。工作进程负责 Codex 会话和模型任务，`serve` 负责存储和检索。

默认交互命令 `codex` 可以使用官方本机 App Server 守护进程。工作进程会核对当前父线程是否已经在该服务中加载。接入已核实的父线程后，轮初 `UserPromptSubmit` 默认通过单次只读 **Session Recall Gate** Prediction Fork（0 工具、严格 JSON + 候选白名单、fail-closed）筛选相关记忆（也可在 `config.toml` 中设为 `recall.mode = "heuristic"` 或 `"off"`）；无法确认父线程时，LiteMem 自动保留启动上下文、零 LLM 启发式召回（`/v1/recall`）和主动读取。Session Recall Gate、Watcher、`trigger_memory_update`、自动提取和整理都需要已确认的父线程。回复前复核（Reminder）仅在 DSH 中提供，不在 Codex 中运行。

- `codex exec` 是非交互模式。`codex --no-daemon` 使用内嵌服务。指定 Codex 命名配置（`codex --profile NAME`）或某些临时启动参数也可能使用内嵌服务。即使另一终端已有守护进程，这些模式也不能保证可用 Fork。
- LiteMem 的 `setup --harness codex --profile PATH` 用于指定安装目录。日常使用时请将 `CODEX_HOME` 设为该目录。Codex 自身的 `--profile NAME` 用于选择命名配置。
- 关闭 TUI 后线程可能仍在运行，Codex 可能稍后才发送 `SessionEnd`，也可能在最后一次提取开始前就卸载父线程。需要确认写入时，请在会话中调用 `trigger_memory_update` 并检查返回结果。
- 如果工作进程在处理启动或输入钩子时断开连接，LiteMem 会尝试直接从 Core 只读获取启动上下文或快速召回结果。写入请求不会自动重发。

### Codex 的配置和数据

- 安装器向 `hooks.json` 添加命令钩子，向 `config.toml` 添加专用的 stdio MCP 服务 `litemem`。运行文件按版本保存到 `$CODEX_HOME/litemem/runtime/`，安装记录存入 `litemem/install.json`，修改前的文件备份到 `litemem/backup-*`。请像保护原配置一样保护这个目录。若同名 `mcp_servers.litemem` 配置发生冲突，请先处理冲突再重试。
- 每个后台任务从仍在运行的父线程创建临时 Prediction Fork（包括 `session_gate` 轮初筛选、Watcher、增量提取与自动整理）。它沿用现有 Codex 登录和模型配置，无需另配旁路 API 密钥。模型供应商可能收到对话和工具上下文。Fork 会额外消耗 token，无法保证命中提示词缓存。Codex 不使用 Parallel Shadow，也忽略仅 DSH 生效的 `recall.gate_provider` / `recall.gate_model` / `recall.gate_reasoning_effort` 与 `reminder.*`。
- 缺少工具结果或需要核实 Shell 退出状态时，`PreModelRequest` 只通知工作进程按需回查，无法注入记忆。首次回查未拿到结果时，可在本轮下一次采样时再查一次。后续同步工具钩子可以带回已经选好的记忆。短任务可能先于召回结束，迟到结果会被丢弃，适配器不会追加用户轮次。
- 待提取内容和整理状态默认存放在隔离目录 `$CODEX_HOME/litemem/state/`（不继承通用 `[consolidator].state_path`，仅响应 `[adapters.codex.consolidator].state_path` 或 `LITEMEM_CONSOLIDATOR_STATE_PATH` 显式覆写；设 `""` 可禁用持久化）。卸载后也请保护这个目录。Codex 与 DSH 各自记录整理计数，且 Codex 的 `GlobalConsolidator` 同样会将合并/跳过结果上报 Core `/v1/calibration/d2d-feedback` 参与在线 D2D 阈值校准。共用同一个 Core 时，可在 `~/.litemem/config.toml` 中设置 `[adapters.codex.consolidator]` `enabled = false`（或在启动时设置 `LITEMEM_AUTO_CONSOLIDATION=false`），减少重复检查。自定义空闲退出时间可在 `[adapters.codex]` 中设置 `idle_exit_ms` 或通过 `LITEMEM_CODEX_IDLE_MS` 覆盖。Codex 适配器固定使用 `fork` 旁路模式。
- 安装器写入的 `env_vars` 白名单会自动透传 `CODEX_HOME`、`DSH_HOME`、`LITEMEM_CONFIG_PATH`、`LITEMEM_URL`、`LITEMEM_HOST`、`LITEMEM_PORT`、`LITEMEM_READ_ONLY_DIRS`、`LITEMEM_SESSION_SEARCH_ENABLED`、`LITEMEM_SKILL_ASSETS_DIR`、`XDG_CACHE_HOME` 与 `XDG_DATA_HOME`，自定义配置、服务地址与缓存目录无需额外修改 Codex 配置。
- 恢复会话时，LiteMem 会检查最近一次压缩后已经送达的记忆。读取上限沿用 `LITEMEM_MAX_BODY_BYTES`。存档不可读、内容不明确或超过上限时，可能重复召回。
- `session_search` 读取本地历史，建立独立的 SQLite 缓存，位于 `$XDG_CACHE_HOME/litemem/codex/`，默认是 `~/.cache/litemem/codex/`。连接本机守护进程后，通过 App Server 列举线程，并在使用 ChatGPT 时要求仅返回当前账号的历史。没有套接字时，本地文件发现仅按 `CODEX_HOME` 隔离，多账号请分开设置目录。历史 ID 形如 `codex:<threadId>`。向量服务可能收到脱敏后的会话片段，脱敏规则无法识别所有敏感信息。

### 工具权限与故障影响

Fork 继承父线程权限。安装器为 LiteMem MCP 工具配置自动批准，网关在执行时核验调用者角色。主线程可请求提取，Watcher 只能搜索和读取，获授权的提取器和整理器持有写租约后才能修改记忆。请勿在同一配置中再挂载可直接写入的[核心 MCP 服务](core.zh-CN.md#通过-mcp-访问核心)。

启用前，请检查现有 Shell、网络和 MCP 权限。LiteMem 通过 `PreToolUse` 拒绝旁路任务调用无关工具。钩子不提供独立沙箱。未信任的钩子可能被跳过，成功退出但输出为空时也可能放行。另一方面，`onFailure: "block"` 也匹配主线程的工具。钩子崩溃、超时或返回无效 JSON 时，常规命令也可能被阻止。遇到这类情况，请检查 `/hooks`、已安装的运行文件和 Node.js 路径，重新安装或卸载适配器后再继续。

### 从 Codex 卸载

关闭使用该安装的交互会话，使用与安装时相同的 `CODEX_HOME` 运行以下命令。

```sh
npx github:TideDra/LiteMem setup --harness codex --uninstall
```

命令会移除 LiteMem 管理的钩子和 MCP 配置。重启 Codex 后生效。记忆数据库、会话索引、运行文件和备份仍会保留。

## DSH

先启动一次 DSH，生成 profile。按快速开始配置 Embedding 并启动 LiteMem。打开另一个终端，将主动记忆插件安装到 DSH Web profile。

```sh
npx github:TideDra/LiteMem setup
```

重启 DSH 后插件生效。`--with-manager` 仅适用于 DSH，用于安装网页管理器。若要选择其他 profile，请指定其 `package.json` 所在目录。

```sh
npx github:TideDra/LiteMem setup --profile "$HOME/.dsh/profiles/web" --with-manager
```

### 会话记忆模式

DSH Web 在左上角的会话标题旁常驻显示 **记忆只读** 或 **记忆读写**，点击标签可查看详情。默认情况下，`$DSH_HOME/temp-workspaces`（通常是 `~/.dsh/temp-workspaces`）下的临时会话可以读取记忆，但不会自动提取记忆，也不能调用 `trigger_memory_update`。

点击 **仅本会话切换为读写** 后，LiteMem 从当前消息位置开始提取记忆，临时工作区仍使用全局范围。刷新网页保留当前运行会话的选择。会话实例释放或 DSH 重启后，重新按目录规则判断。此设置只控制会话提取，不限制用户手动编辑或删除记忆。

### 回复前复核

DSH 默认关闭 **Reminder**；可在 `~/.litemem/config.toml` 中设置 `reminder.enabled = true`（或环境变量 `LITEMEM_REMINDER_ENABLED=true`）按需开启。开启后，当主会话上下文里已有记忆正文、技能摘要或有效的记忆读取结果时，LiteMem 暂存模型输出。遇到工具调用就立即恢复输出。若模型准备直接回复用户，LiteMem 从当前请求分叉，让同一个模型检查已做的工作和待发回复。即使 Watcher 使用 Shadow，Reminder 也从主会话分叉。每份送审草稿都会增加一次模型调用和等待时间。

通过时原样显示回复。若有遗漏，LiteMem 丢弃草稿，只把简短建议作为插件上下文交回主会话。主智能体可以在同一轮继续调用工具，修改后再次送审。审阅超时、出错或返回无效决定时，默认放行原回复。用户取消时丢弃待审回复。

开启 Reminder 时，LiteMem 直接将 `submit_reply_review` 注册为初始工具，使主请求与审阅分支在所有提供商和模型上共享完全一致的工具表与缓存前缀，无需依赖增量工具能力。主智能体与其他分支禁止直接调用该工具（硬拦截拒绝），LiteMem 仅在审阅分支结束时读取其调用参数。

Reminder 沿用宿主的工具设置。若提供商启用了托管搜索，模型可以在同一次审阅中先搜索，再提交决策。搜索词可能发往外部服务。LiteMem 不执行审阅分支发出的本地工具请求。

若请求未包含该工具或模型直接返回纯文本，Reminder 同样接受纯 JSON 决策。所有决定都要通过本地校验。详见[执行轨迹](reminder-trajectory.zh-CN.html)。

以下变量在启动 DSH 时设置，插件配置项优先。达到退回上限后，本轮后续回复直接放行。

| DSH 环境变量 | 插件配置项 | 默认值 | 用途 |
| --- | --- | --- | --- |
| `LITEMEM_REMINDER_ENABLED` | `enableReminder` | `false` | 设为 `true` 开启回复前复核（发送最终回复前暂扣草稿检查） |
| `LITEMEM_REMINDER_TIMEOUT_MS` | `reminderTimeoutMs` | `25000` | 每次复核最多等待的毫秒数 |
| `LITEMEM_REMINDER_MAX_CONTINUATIONS` | `reminderMaxContinuations` | `2` | 每个用户轮次最多退回几次，设为 `0` 跳过复核 |

### DSH 安装内容

- 默认使用 `$DSH_HOME/profiles/web`，未设置时使用 `~/.dsh/profiles/web`。安装前会检查 `package.json` 中的 `dsh.profile.bundles` 是否为数组。
- 插件和共用的 TypeScript 源码按版本保存在 profile 的 `.litemem/` 目录中。清理 npx 缓存后，插件仍可加载。
- 安装命令会在 `node_modules/@local/` 下创建符号链接，添加相应的 `link:` 依赖，并将缺少的插件名追加到启用列表。主动记忆插件名为 `@local/dsh-litemem-memory`，可选的网页管理器名为 `@local/dsh-litemem-manager`。
- 改写清单前，安装命令会将原文件完整备份到 `.litemem/` 并输出路径。重复安装相同版本时，无需改动的清单会原样保留。遇到已有的手动安装时会提示冲突并保留原配置。

### Web 管理器「设置」Tab

使用 `--with-manager` 安装 `@local/dsh-litemem-manager` 后，记忆管理面板内置第 5 个 **「设置」** Tab：

- **常用设置分区**：集中管理 Embedding 服务（含「测试连接」与换模型后「立即重建向量索引」）、Recall Gate、Reminder、Sidecar、默认只读目录增删、Session Search、Consolidator、服务与存储，以及可折叠的 **DSH / Codex 分端覆写**。
- **高级调优分区（默认折叠）**：提供 Bootstrap 预算、RRF / BM25 / 向量权重、Conflict Guard 与 D2D 校准、启发式 Recall 阈值、Watcher / Extractor 步频与超时、Consolidator 护栏与冷却时间等调优项。
- **安全与溯源**：被环境变量覆盖的字段会显示覆盖徽章；每个非默认字段均支持单项「恢复默认」以保持稀疏配置；直填 API Key 永远脱敏展示（留空保存不覆盖原密钥，也可显式清除）；保存后明确列出 Core 即时热生效字段与需要重启的进程（Core / DSH / Codex）。

### 服务检查

安装命令优先读取 `LITEMEM_URL`，未设置时自动读取 `~/.litemem/config.toml` 中的 `server.url`（或由 `server.host` + `server.port` 推导，默认 `http://127.0.0.1:1940`）。先访问 `/v1/health`，再以查询模式把测试文本 `LiteMem setup` 发给 `/v1/embed`。这可能产生一次对向量服务的调用。安装命令不会保存服务密钥或写入记忆。若使用自定义服务地址，在 `config.toml` 中设置 `server.url` 或向两端提供相同的 `LITEMEM_URL` 即可。

添加 `--json` 可查看 `service.status`。插件安装成功时命令退出码为零，即使服务检查仍有警告。

| 状态 | 含义 |
| --- | --- |
| `ready` | 已生成查询向量，报告包含模型名和向量维度。 |
| `unavailable` | 请检查服务是否已启动，以及服务地址是否正确。 |
| `disabled` | 请启用 Embedding 并重启服务。 |
| `embedding_failed` | 请检查服务进程使用的模型、向量服务地址、凭据和超时配置。 |

### 回退 DSH

先停止 DSH。若安装后未修改其他配置，可以直接用备份恢复 `package.json`。若已有其他修改，请只从备份中恢复 `dependencies` 和 `dsh.profile.bundles` 的相关条目。仅移除本次安装在 `node_modules/@local/` 创建的符号链接。若要恢复先前版本，请将链接指向备份清单中原来的 `link:` 路径，然后重启 DSH。只要还有 profile 链接或备份依赖 `.litemem/` 中的旧版本，就应保留这些文件。
