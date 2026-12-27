# 安装 LiteMem 适配器

[English](setup.md) · [启动记忆服务](../README.zh-CN.md#启动记忆服务) · [Codex CLI](#codex-cli) · [DSH](#dsh)

## Codex CLI

实验适配器面向 Unix 上的官方 **0.180.0** 交互式 TUI。沿用已有的 Codex 登录和模型配置。安装、审核钩子和日常使用时请保持 `CODEX_HOME` 一致，默认目录为 `~/.codex`。

1. 按[启动记忆服务](../README.zh-CN.md#启动记忆服务)配置 Embedding，保持 `npx github:TideDra/LiteMem serve` 运行。
2. 在另一个终端运行 `npx github:TideDra/LiteMem setup --harness codex`，确认 Embedding 检查结果。自定义服务地址时，请在安装前设置 `LITEMEM_URL`。
3. 打开 `codex`，在首次弹出的 **Review hooks** 或 `/hooks` 中核对 LiteMem 的命令。本版注册 10 个事件，使用相同的 Node 入口。确认来源与安装内容一致后再信任。安装器不会代为信任，升级后若命令变更需重新审核。
4. 在项目目录运行 `codex` 新开会话。以后也照常使用这个命令。

验证写入时，请 Codex 用 `trigger_memory_update` 记住一条长期偏好。**`completed` 表示提取已结束。** 请检查 `createdIds` 或 `updatedIds` 中是否有新增或更新的记录。两者都为空时，这次没有新增或更新，已有规则也可能无需重复写入。在同一个项目里新开会话，用 `memory_search` 核实内容。

### 后台任务何时可用

受信任的 `SessionStart` 钩子按需启动 LiteMem 本机工作进程。同一 Codex 配置目录的会话默认共享该进程。异常退出后，后续会话钩子可重新拉起它。没有仍在跟踪的线程和待处理任务时，工作进程默认空闲一小时后自动退出。可以通过 `LITEMEM_CODEX_IDLE_MS` 调整空闲退出时间，单位为毫秒。官方 App Server 断开或卸载适配器时，工作进程也会退出。请保持记忆服务独立运行。工作进程负责 Codex 会话和模型任务，`serve` 负责存储和检索。

默认交互命令 `codex` 可以使用官方本机 App Server 守护进程。工作进程会核对当前父线程是否已经在该服务中加载。无法确认父线程时，LiteMem 保留启动上下文、快速召回和主动读取。Watcher、`trigger_memory_update`、自动提取和整理都需要已确认的父线程。

- `codex exec` 是非交互模式。`codex --no-daemon` 使用内嵌服务。指定 Codex 命名配置（`codex --profile NAME`）或某些临时启动参数也可能使用内嵌服务。即使另一终端已有守护进程，这些模式也不能保证可用 Fork。
- LiteMem 的 `setup --harness codex --profile PATH` 用于指定安装目录。日常使用时请将 `CODEX_HOME` 设为该目录。Codex 自身的 `--profile NAME` 用于选择命名配置。
- 关闭 TUI 后线程可能仍在运行，Codex 可能稍后才发送 `SessionEnd`，也可能在最后一次提取开始前就卸载父线程。需要确认写入时，请在会话中调用 `trigger_memory_update` 并检查返回结果。
- 如果工作进程在处理启动或输入钩子时断开连接，LiteMem 会尝试直接从 Core 只读获取启动上下文或快速召回结果。写入请求不会自动重发。

### Codex 的配置和数据

- 安装器向 `hooks.json` 添加命令钩子，向 `config.toml` 添加专用的 stdio MCP 服务 `litemem`。运行文件按版本保存到 `$CODEX_HOME/litemem/runtime/`，安装记录存入 `litemem/install.json`，修改前的文件备份到 `litemem/backup-*`。请像保护原配置一样保护这个目录。若同名 `mcp_servers.litemem` 配置发生冲突，请先处理冲突再重试。
- 每个后台任务从仍在运行的父线程创建临时 Prediction Fork。它沿用现有 Codex 登录和模型配置，无需另配旁路 API 密钥。模型供应商可能收到对话和工具上下文。Fork 会额外消耗 token，无法保证命中提示词缓存。
- 缺少工具结果或需要核实 Shell 退出状态时，`PreModelRequest` 只通知工作进程按需回查，无法注入记忆。首次回查未拿到结果时，可在本轮下一次采样时再查一次。后续同步工具钩子可以带回已经选好的记忆。短任务可能先于召回结束，迟到结果会被丢弃，适配器不会追加用户轮次。
- 待提取内容和整理状态存放在 `$CODEX_HOME/litemem/state/`。卸载后也请保护这个目录。Codex 与 DSH 各自记录整理计数。共用同一个 Core 时，可在启动其中一端时设置 `LITEMEM_AUTO_CONSOLIDATION=false`，减少重复检查。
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

DSH 默认开启 **Reminder**。主会话上下文里已有记忆正文、技能摘要或有效的记忆读取结果时，LiteMem 暂存模型输出。遇到工具调用就立即恢复输出。若模型准备直接回复用户，LiteMem 从当前请求分叉，让同一个模型检查已做的工作和待发回复。即使 Watcher 使用 Shadow，Reminder 也从主会话分叉。每份送审草稿都会增加一次模型调用和等待时间。

通过时原样显示回复。若有遗漏，LiteMem 丢弃草稿，只把简短建议作为插件上下文交回主会话。主智能体可以在同一轮继续调用工具，修改后再次送审。审阅超时、出错或返回无效决定时，默认放行原回复。用户取消时丢弃待审回复。

Reminder 优先保留主请求的缓存前缀。DSH 确认能在对话末尾追加工具时，Reminder 可以用 pi 的 `Tool.constrainedSampling` 声明一个私有的 `litemem_decision` 工具，按模型能力优先约束参数为 JSON Schema。LiteMem 只读取这次调用的参数，不注册或执行该工具。

不支持增量工具、能力未知或缺少 DSH 适配接口时，Reminder 直接用提示词要求 JSON。若模型适配器报告原生托管搜索且请求包含 `web_search`，审阅时也会禁用工具并使用纯 JSON。所有决定都要通过本地校验。同一模型在不同版本的 pi 中可能报告不同能力。详见[执行轨迹](reminder-trajectory.zh-CN.html)。

以下变量在启动 DSH 时设置，插件配置项优先。达到退回上限后，本轮后续回复直接放行。

| DSH 环境变量 | 插件配置项 | 默认值 | 用途 |
| --- | --- | --- | --- |
| `LITEMEM_REMINDER_ENABLED` | `enableReminder` | `true` | 设为 `false` 关闭复核，恢复即时流式输出 |
| `LITEMEM_REMINDER_TIMEOUT_MS` | `reminderTimeoutMs` | `25000` | 每次复核最多等待的毫秒数 |
| `LITEMEM_REMINDER_MAX_CONTINUATIONS` | `reminderMaxContinuations` | `2` | 每个用户轮次最多退回几次，设为 `0` 跳过复核 |

### DSH 安装内容

- 默认使用 `$DSH_HOME/profiles/web`，未设置时使用 `~/.dsh/profiles/web`。安装前会检查 `package.json` 中的 `dsh.profile.bundles` 是否为数组。
- 插件和共用的 TypeScript 源码按版本保存在 profile 的 `.litemem/` 目录中。清理 npx 缓存后，插件仍可加载。
- 安装命令会在 `node_modules/@local/` 下创建符号链接，添加相应的 `link:` 依赖，并将缺少的插件名追加到启用列表。主动记忆插件名为 `@local/dsh-litemem-memory`，可选的网页管理器名为 `@local/dsh-litemem-manager`。
- 改写清单前，安装命令会将原文件完整备份到 `.litemem/` 并输出路径。重复安装相同版本时，无需改动的清单会原样保留。遇到已有的手动安装时会提示冲突并保留原配置。

### 服务检查

安装命令先访问 `LITEMEM_URL`（默认 `http://127.0.0.1:1940`）的 `/v1/health`，再以查询模式把测试文本 `LiteMem setup` 发给 `/v1/embed`。这可能产生一次对向量服务的调用。安装命令不会保存服务密钥或写入记忆。Embedding 参数由启动服务的环境提供。若使用自定义服务地址，请向 DSH 和安装命令提供相同的 `LITEMEM_URL`。

添加 `--json` 可查看 `service.status`。插件安装成功时命令退出码为零，即使服务检查仍有警告。

| 状态 | 含义 |
| --- | --- |
| `ready` | 已生成查询向量，报告包含模型名和向量维度。 |
| `unavailable` | 请检查服务是否已启动，以及服务地址是否正确。 |
| `disabled` | 请启用 Embedding 并重启服务。 |
| `embedding_failed` | 请检查服务进程使用的模型、向量服务地址、凭据和超时配置。 |

### 回退 DSH

先停止 DSH。若安装后未修改其他配置，可以直接用备份恢复 `package.json`。若已有其他修改，请只从备份中恢复 `dependencies` 和 `dsh.profile.bundles` 的相关条目。仅移除本次安装在 `node_modules/@local/` 创建的符号链接。若要恢复先前版本，请将链接指向备份清单中原来的 `link:` 路径，然后重启 DSH。只要还有 profile 链接或备份依赖 `.litemem/` 中的旧版本，就应保留这些文件。
