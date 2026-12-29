# Codex CLI 的 Prediction Fork 适配

2026-12-23 · 实验实现，使用官方原版 [Codex CLI 0.180.0](https://github.com/openai/codex/releases/tag/rust-v0.180.0)。参见[安装、权限与卸载](setup.zh-CN.md#codex-cli)。

**安装一次，以后直接运行 `codex`。** 启动 LiteMem 记忆服务后，执行 `npx github:TideDra/LiteMem setup --harness codex`，在官方 `/hooks` 中核对并信任安装的命令，再新开交互会话。无需修改模型配置。Codex 只用临时 Prediction Fork 执行轮初 Session Recall Gate、轮内 Watcher、增量提取和自动整理。Fork 继承父线程的工具和权限，详见[分支权限实验](#分支权限实验)。

| 运行条件 | 可用能力 |
| --- | --- |
| 默认交互式 `codex`，本机共享 App Server 中的父线程已核实 | 启动上下文、轮初 Session Recall Gate（默认，可切 `heuristic` 或 `off`）、主动读取、轮内 Watcher、允许写入时的显式与自动提取、自动整理（含向 Core 回传 D2D 在线校准反馈）。 |
| 无法连接共享服务，或其中没有当前父线程 | 回退到只读能力。已加载的钩子可提供启动上下文和启发式快速召回（`/v1/recall`），MCP 允许主动读取。不会创建 Fork 或写入长期记忆。 |

`codex exec` 是非交互入口。`--no-daemon` 使用内嵌服务，`codex --profile NAME` 和部分启动参数也可能使 TUI 使用内嵌服务。即便另一终端有守护进程，仍需核对当前父线程。LiteMem 安装选项 `--profile PATH` 指定的是安装目录，后续应使用对应的 `CODEX_HOME`。

典型场景是用户要求排查 CI，报错关键词 `SQLITE_BUSY` 到执行工具时才出现。主线程没有主动搜索，Watcher 从失败信息中找出相关经验。同步工具 Hook 在同一轮领取已就绪的结果。轮次结束就丢弃尚未投递的内容，不会为投递额外启动一轮。

## 实测结果

在 Linux、Node.js 26.13.1 上运行官方 Codex CLI 0.180.0，生成并核对该版协议类型。使用独立 `HOME`、`CODEX_HOME`、临时配置和合成会话。下表的协议实验使用回环地址上的模拟 Responses 服务、测试 MCP 和 SQLite `:memory:`。

| 验证项 | 观察结果 | 对设计的影响 |
| --- | --- | --- |
| `codex exec` | 同步 `SessionStart` 和 `UserPromptSubmit` 标记进入第一次请求。成功工具的 `PostToolUse` 标记进入同轮下一次请求。均为 developer 消息。 | 只注入受控的记忆块，明确标记来源和数据边界。不得把原始工具输出直接提升成指令。 |
| 主线程 MCP 调用 | 实测 `_meta.callId` 与 `tool_use_id` 一致。有 `sessionId`、`threadId`，样本中的 `x-codex-turn-metadata` 含 `turn_id`。按官方 Hook 协议，子代理可以共享根 `session_id`，还需结合 `agent_id`，纳入本版子代理回归。 | 按线程和轮次隔离，不能仅靠 session、工作目录或进程 ID 授权。 |
| 失败工具 | 模拟 MCP 返回 `isError:true` 后有 `PreToolUse`，未收到对应 `PostToolUse`。下次 `PreModelRequest` 触发按轮次回查，读到原调用 ID、失败状态和 `SQLITE_BUSY`。 | 一条独立连接不能假设自己能收到主线程所有工具事件。按需补查可弥补部分漏报。 |
| 双终端原型 | 一个终端提供隔离的测试服务，另一个终端直接运行官方 `codex`。启动前控制套接字不存在，首次输入时可以核实父线程。四次主请求里，目标记忆从第三次开始出现。显式更新后数据库新增一条合成记忆。 | 官方 TUI 可以自行启动守护进程。去除人为等待的另一组样本到第四次请求才出现正文。投递时机受工具和旁路速度影响。 |
| 自动提取 | 连续完成五个用户轮后，分支搜索查重并写入一条合成记忆。另一组只完成一轮，退出 TUI 后约 49 秒才收到 `SessionEnd`，该次提取成功。 | 49 秒是单次观测值。线程卸载可能早于分支创建，无法保证退出时已写入。 |
| [真实 CLI 集成测试](../adapters/codex/test/integration.test.ts) | 通过专用网关校验读写角色、候选 ID、主线程来源和分支工具定义。 | 测试使用可控的模型响应验证调用顺序，独立于真实供应商行为。 |
| [时序回归](../adapters/codex/test/runtime.test.ts) | 补录稍后到达的非零退出码，避免重复计步。重现了并行工具、迟到结果、压缩时提取失败、退出和恢复。 | 验证失败重试保留原始增量、已结束的 Watcher 不能写入下一轮。 |

早期双终端实验使用临时原型。正式适配器也在官方交互式 TUI 中验证了直接启动、同轮注入、显式写入和延迟收尾。部分实验让模拟模型等待 Watcher 完成，以确定性地检查投递。生产 Hook 不等待后台模型。

### 真实模型体验

2026-12-23 使用 `gpt-6.3-astra`、独立记忆库和普通 `codex` 命令。首次使用在 TUI 审核了 10 个事件。原实现的四次显式提取均只查重，数据库没有新增记录。分支答复提到任务中断或本身没有写权限。给已登记的提取分支单独发送固定的角色说明后，重新安装并复测。

- 两条项目规则分别首次写入成功，整轮耗时 17.38 秒和 17.25 秒。重开会话，不提供答案或工具名，模型在 2.69 秒内给出正确的发布说明前缀和提交前检查命令。主线程没有调用工具，SQLite 中恰有两条项目记忆。
- 单独使用官方 App Server 和测试 MCP 验证 Watcher。第一次调用报错，第二次调用模拟耗时 4.5 秒的状态检查。后续同步工具钩子带回先前保存的恢复码，模型在同轮答复中正确使用了它。
- 这些是单次体验记录。短任务仍可能错过投递时机，样本不足以推断总体成功率、延迟分布、计费或缓存命中率。

## 运行架构

```mermaid
flowchart LR
    C[官方 codex TUI] <--> A[官方本机共享 App Server]
    A --> H[命令 Hooks]
    A --> M[专用 MCP 网关]
    H <-->|按需启动和本机 IPC| W[LiteMem 工作进程]
    M <-->|核验调用身份| W
    W <-->|独立连接核对线程、回查和创建 Fork| A
    W --> K[LiteMem Core]
    D[DSH 适配器] --> K
    W --> I[会话索引与待办日志]
```

- [命令入口](../adapters/codex/entry.ts)在持久会话的 `SessionStart` 按需启动或复用工作进程。相同配置目录中的会话默认共享该进程。工作进程异常退出时，后续钩子有机会重新拉起它。没有仍在跟踪的父线程和待处理任务时，工作进程空闲退出。官方守护进程的生命周期由 Codex 管理。
- [观察器](../adapters/codex/observer.ts)通过 `thread/loaded/list` 和 `thread/read` 核对持久根线程、来源、存档路径、工作目录和活动状态。在 `UserPromptSubmit` 还要核实当前进行中的轮次 ID。即使内嵌客户端恢复了同一个存档，也不能凭守护进程中仍缓存的旧线程获得写入能力。
- [本机运行时](../adapters/codex/runtime.ts)按线程、轮次、调用 ID 和分支角色隔离任务。工作进程通过独立连接核实父线程，只读取所需状态。TUI 与官方 App Server 直接通信，原有模型访问方式不变。
- [原生分支桥接](../adapters/codex/native.ts)复用 DSH 的 [HTTP 客户端](../adapters/dsh/client.ts)、[渲染](../adapters/dsh/render.ts)、[权限规则](../adapters/dsh/tools.ts)、筛选、提取和整理逻辑。模型循环和工具分发由官方 Codex 驱动。
- **服务边界** `serve` 独立负责存储和检索。Codex 任务在适配器工作进程内调度，后台写入走同一 Core HTTP 实例。[租约管理器](../src/server.ts#L148-L193) 位于 Core 进程内，无租约头的普通客户端仍能写。Core 没有内置鉴权，请只监听本机回环地址。

## 运行行为

### 1. 启动、上下文和权限

| 时机 | Codex 侧处理 |
| --- | --- |
| 启动、恢复、清空、分支、压缩成功 | `SessionStart` 按 `source` 处理。检查当前窗口已有内容，补充 `/v1/bootstrap` 的置顶偏好和标题索引。恢复要重建已展示集合，分支从继承边界开始，历史不重复提取。 |
| 真实用户输入 | `UserPromptSubmit` 按 `recall.mode` 处理：默认 `session_gate` 在接入共享 App Server 时先查 `/v1/search` 候选（空候选零 LLM 调用直接短路），再发起单次只读 `role="recall_gate"` Prediction Fork（`maxRounds=1`、禁止任何工具、静态角色说明、严格 JSON + 候选白名单 + `recall.limit` 上限、即发即忘上报 `/v1/usage-hits`、超时/出错/异常输出 fail-closed 且支持动态 Hook 超时与端到端 `AbortSignal` 取消）；`heuristic` 或无共享套接字时走 Core 零 LLM `/v1/recall`；`off` 跳过轮初召回。排除已展示全文和 Skill 摘要。注入、工具消息、子代理消息不计用户轮。 |
| 读取长 Skill | 快速召回先发摘要，`memory_get` 拉取原文。Watcher 仅排除已有全文的 ID，可将摘要升级为全文。保留事实和经验的时效提醒。 |
| 工具和模型请求 | `PreToolUse` 登记调用，`PostToolUse` 返回可见结果。有未配对的调用或待核实的 Shell 退出状态时，`PreModelRequest` 只通知工作进程在后台按需回查。该钩子不能注入正文，重复查询不得重复计步。 |
| 结束和中断 | 其他 Hook 可能要求继续，因此 `Stop` 只是停止尝试。收到停止信号或线程转为空闲时，用 `thread/turns/list` 核对轮次 ID，确认完成、失败或中断后才按该状态收尾。中断取消 Watcher，保留已提交写入。会话卸载另走 `SessionEnd`。 |

支持上下文的命令 Hook 设置 `additionalContextLimit: 0`，避免 Codex 将长记忆拆成临时文件预览。Bootstrap 使用 Core 的 token 预算。快速召回先给长 Skill 摘要，Watcher 每次最多选择两个完整 Skill。超长正文可能增加上下文开销。

沿用 [本地路径作用域](../adapters/dsh/scope.ts#L219-L268)。Git 使用规范化公共目录，工作树和子目录归一，持久非 Git 目录用真实路径。`/`、用户主目录、系统临时目录及配置的只读目录归 `global`。仅映射到 global 不代表只读。保留 `LITEMEM_READ_ONLY_DIRS` 和 DSH 临时工作区保护。明确的 Codex ephemeral 会话默认不持久化、不建会话索引，身份不明时关闭写入。

| 身份 | 可以执行的操作 |
| --- | --- |
| 普通主线程 | `memory_search`、`memory_get`、可选 `session_search`、`trigger_memory_update`。显式触发返回真实执行结果和 ID，不附正文。 |
| 子代理 | 仅主动读取。无自动生命周期、提取、整理或显式触发。 |
| 只读临时工作区 | 保留自动读和主动读，不启动任何写入或整理任务。 |
| Recall Gate | 严格只读且单次输出（`maxRounds=1`），禁止调用任何工具（含记忆工具与宿主工具），仅通过静态 `UserPromptSubmit` 角色说明返回严格 JSON。 |
| Watcher | 只允许 `memory_search` 和 `memory_get`。 |
| Extractor、Consolidator | 只允许 `memory_search`、`memory_get` 及记忆增改删，另执行各自的租约、版本和保护规则。没有宿主工具、历史检索或递归触发。 |

[现有通用 MCP](../src/mcp.ts) 直接提供增改删。Codex 主线程接专用网关，主线程和分支共享工具定义，按角色限制调用。由 Hook 记录会话、线程、轮次、调用 ID、工具和目录，网关用 Codex 传入的 [MCP 元数据](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/mcp_tool_call.rs#L1570-L1606) 核对一次性显式触发，拒绝缺字段、过期、误配和重复请求。忽略模型自报身份。元数据只用于关联，身份依靠本机受控连接和宿主状态。若主进程可直连裸 HTTP，这些措施仅保障工具边界。需要强隔离时将写接口置于受保护的服务边界内，并同步适配 DSH。

### 2. 轮内 Watcher

```mermaid
sequenceDiagram
    participant C as 原版 Codex
    participant H as 同步命令 Hook
    participant W as LiteMem 工作进程
    participant A as 共享 App Server
    C->>H: PreToolUse 登记工具 A
    H->>W: 记录线程、轮次和调用 ID
    alt 工具正常返回
        C->>H: PostToolUse
        H->>W: 记录工具结果
    else 缺少结果
        C->>H: PreModelRequest
        H->>W: 通知按需回查
        W->>A: thread/items/list
        A-->>W: 当前轮可见工具结果
    end
    par 主模型继续
        C->>C: 推理与执行工具 B
    and 后台检索
        W->>W: 检查尚未展示的候选
        W->>A: 有候选时创建 Prediction Fork
        A-->>W: 分支返回本次查到的 ID
        W->>W: 验证、读取全文、按轮次暂存
    end
    C->>H: 同轮后续 PreToolUse 或 PostToolUse
    H->>W: 只取已就绪且未展示的结果
    W-->>H: 记忆块或空
    H-->>C: 同步 additionalContext
    A-->>W: 线程状态变化
    W->>A: 回查轮次状态，确认结束后取消未完成任务
```

分页历史模式下，观察器通过 `thread/items/list` 查询当前轮最近一页的记录。旧存档模式下用 `thread/turns/list` 读取最近一轮。两条路径都不通过 `thread/resume` 接管用户会话。回查失败或暂时查不到的调用，在本轮下一次采样时最多补查一次。超出最近一页或没有后续采样时，仍可能遗漏结果。

1. 按线程、轮次和调用 ID 合并工具钩子和回查结果。默认每 4 个工具结果或确认失败时触发。同一批已登记的工具都返回后再调度 Watcher。缺少结果时，在下一次采样前发起后台回查，按已确认的结果调度。待重试的旧调用不会阻塞下一批。
2. 调用 `/v1/watch-candidates`。候选为空时不调用旁路模型。复用 [Watcher](../adapters/dsh/read-watcher.ts) 的 `selected_ids` 校验，只允许本次真正检出的活跃记录，默认至多 3 条、最多 2 条完整 Skill。
3. 只有仍处于该轮、该线程、该压缩代且未被替代的结果可由后续同步工具钩子领取。没有结果就返回空，不等待旁路模型。轮结束、换轮、压缩开始或中断时作废。
4. 分支选中记忆不计命中。工具钩子领取正文后由 `/v1/usage-hits` 记录命中，无法证明模型实际阅读过该正文。

**为什么不直接用异步 Hook 回传正文？** [官方 Hook 说明](https://developers.openai.com/codex/hooks/) 和 [上游回归测试](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/tests/suite/hooks.rs#L1938-L2209) 都表明，空闲时才完成的异步输出会等到下一轮。`PreModelRequest` 无法改请求。[thread/inject_items](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/session/inject.rs#L257-L355) 缺少预期轮次条件，空闲时可能写入历史。`turn/steer` 有轮次校验，但[拒绝仅有上下文的输入](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/tests/suite/v2/turn_steer.rs#L499)。都不作为默认投递通道。

### 3. 旁路模型和权限

原版 [`thread/fork`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L630-L643) 支持在同一子线程中调用多次 `turn/start`。在父轮仍运行时，合成实验连续跑了两轮，分别包含三次、两次模型请求，后一轮能看到前一轮答复。实际实现每个任务只用一条新分支，内部允许多步推理和批量工具调用。

**前缀实测。** Prediction Fork 的工具定义、`prompt_cache_key` 与主请求相同。此次共同输入部分只有首条消息的 ID 不同，分支另追加了 `<turn_aborted>` 标记，主线程继续运行。启用预测模式时，创建分支的 `sandbox` 覆盖被拒绝。普通 Fork 可覆盖部分配置，但不能据此推断所有外部工具都被隔离。前缀相似和缓存键一致都不能证明服务端缓存命中。

#### 分支权限实验

在原版 0.180.0 上保持主线程运行，通过 `thread/fork` 创建临时分支，设 `experimentalPredictionMode: true`、`ephemeral: true`、`excludeTurns: true`。原版 App Server 负责分支和工具执行。本地模拟 Responses 服务按固定顺序返回工具调用，测试 MCP 仅记调用并返回标记。模拟的写入没有接触真实记忆库。判断一次调用是否被拒绝，同时检查返回给分支的结果和 MCP 端收到的调用，Shell 按 Codex 明确返回的 Hook 拒绝原因判定。

| 验证项 | 实测结果 |
| --- | --- |
| 身份和顺序 | 分支响应中 `thread.id` 与 `thread.sessionId` 相同，均不同于主线程。`forkedFromId` 指向主线程。先登记身份再发 `turn/start`，首个 `SessionStart(fork)` 即能识别。此样本的 `PreToolUse` 提供 `session_id`、`turn_id`、`tool_use_id`，没有 `thread_id`，也没有可用的存档路径。 |
| Watcher | 顺序请求 6 次。仅 `memory_search` 与 `memory_get` 到达 MCP。无关 MCP、`memory_create`、`trigger_memory_update` 和 `Bash` 均收到明确拒绝。主线程在试验前后均可用相同的无关 MCP 工具。 |
| Extractor | 允许测试 `memory_create`，拒绝无关 MCP。本项只证明可按角色区分，不代表已接入租约和真实写库。 |
| Code Mode | 显式开启 `code_mode`。在 `exec` 内嵌套调用，搜索成功，无关 MCP 与 Shell 被拒。Hook 作用于实际嵌套调用，不能用外层单元的 ID 代替内层调用 ID。 |
| 并发分支 | 通过第二条 Unix socket 连接同时运行 Watcher、Extractor、对照分支。三者请求相同的模拟写工具并故意使用相同调用 ID。仅 Watcher 被 Hook 拦截，另两者到达测试 MCP。对照分支未配置生产网关，故意允许执行用来验证分支区分。 |
| 前缀 | 启用同步 Hook 后，普通模式与 Code Mode 两组实验中各自的父子工具定义和缓存键一致。共同输入的差异仍局限于首条消息 ID。上游也有[剔除消息 ID 后的对照测试](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/tests/suite/v2/thread_fork.rs#L3115-L3178)。 |

**正常运行与故障注入要分开看。** 正常信任且启用的同步 Hook 在 10 个 Watcher 分支中拦截了全部 10 次应拒绝的模拟工具请求。重启 App Server，沿用同一配置，再测 10 个分支，仍为 10/10。样本没有出现随机漏拦，不能据此估算生产故障率。初次未信任、修改 Hook 命令后尚未重新信任、手动禁用各测 1 次，均跳过该 Hook。重新信任后恢复拦截。对应的 [Codex 信任判断](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/hooks/src/engine/discovery.rs#L1127-L1148) 比较 Hook 定义的哈希。

**审批对照。** 为单独观察 Hook，前述模拟 MCP 工具均标记只读且预先批准，包括名为 `memory_create` 的测试函数。未信任时调用到达该模拟函数，仅证明缺少 Hook 拦截。另用 `readOnlyHint:false`、`openWorldHint:true` 的无副作用模拟 `memory_create`，去掉所有工具预批准，保留只读沙箱。未信任时 Codex 发起审批，测试客户端拒绝后 MCP 收到 0 次调用。已信任时 Hook 提前拒绝，MCP 也收到 0 次。没有绕过审批或实际未授权写入的证据。其他审批配置与服务权限仍需分别判断。

下表中的异常退出、超时、无效 JSON 和空输出均为人为构造，用同一无副作用的预批准 `test_read` 测试。超时实验把 Hook 上限设为 1 秒，处理器主动等待 3 秒。“执行”仅表示测试 MCP 收到请求。

| Hook 状态 | 默认策略 | `onFailure: "block"` |
| --- | --- | --- |
| 返回明确的 `permissionDecision: "deny"` | 拦截 | 拦截 |
| 退出码 1、超时、无效 JSON 分别测试 | 均执行 | 均拦截 |
| 退出码 0 且标准输出为空 | 执行 | 执行 |
| 已启用但未获信任 | 未测 | 跳过 Hook，工具执行 |

**权限边界。** [Hook 加载逻辑](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/hooks/src/engine/discovery.rs#L989-L1016) 和 [PreToolUse 结果解析](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/hooks/src/events/pre_tool_use.rs#L228-L322) 解释了上述差异。`onFailure` 仅处理已加载且匹配的同步处理器的运行错误。Codex [没有生成工具 Hook 输入时直接继续](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/tools/registry.rs#L1260-L1268)。[官方工具覆盖表](https://developers.openai.com/codex/hooks/#tool-coverage) 将托管搜索和直接来自 MCP Apps 的调用排除在外，[其他 MCP Hook](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/hook_mcp_executor.rs#L111-L125) 也可自行调用工具。此处为源码和文档核查，未向真实托管工具发送请求。安装全局同步 Hook 并启用失败阻断时，若处理器本身无法启动，匹配的主线程调用也可能被拦截。

**进程生命周期**

- Hook 通过用户专用 Unix socket 联系 Worker。启动时以本机独占文件锁选出同一 `CODEX_HOME` 的唯一实例，进程异常退出会释放锁。后续持久会话的启动、用户输入或工具钩子可以清理失效套接字并重建 Worker。普通 MCP 调用不会重复发送已提交的写操作。
- [Worker 生命周期测试](../adapters/codex/test/worker.test.ts)覆盖三个并发冷启动、会话复用、崩溃重启、失联期间的权限和卸载退出。通信中途断开时，启动上下文和快速召回可直接从 Core 只读获取，写请求不会重放。默认空闲时间沿用一小时，仍有父线程或后台任务时继续运行。LiteMem 不启动、重启或停止官方守护进程。
- 创建 Fork 时只在当前配置目录保存分支标识。Worker 突然退出后，已标记分支的工具请求仍会被阻止。主会话普通工具不依赖 Worker 成功连接。

**执行顺序**

1. [分支客户端](../adapters/codex/model.ts)通过独立连接调用 `thread/fork`。核对返回的父子关系，在每个分支开始前调用一次 `hooks/list`，确认 LiteMem 的同步 `PreToolUse` 已信任且启用。门禁不可用时不启动该分支。
2. 在发送 `turn/start` 前登记分支身份和角色。工具 Hook 按角色和完整工具名判断。网关对分支调用和显式提取再核对线程、轮次与一次性调用 ID，不信任模型自报身份。普通主线程不能直接写库。
3. Fork 不触发递归召回或提取。已登记且仍有效的提取分支通过 `UserPromptSubmit` 获得固定的角色说明，区分父线程快照中的中断标记和当前写入任务。该说明不含对话或工具输出，也不授予工具权限。任务结束后释放分支，拒绝迟到的工具调用。

### 4. 写入、恢复和全局整理

工作进程将已收到的用户消息、可见答复和工具结果脱敏、截断，逐条追加到 `$CODEX_HOME/litemem/state/` 下的待办日志。恢复时只读取完整记录，忽略进程退出时未写完的尾行。成功提取后推进游标，原子替换或删除已处理的日志。请按私人会话数据保护这个目录。

普通 Fork 已继承上下文，只补充增量起点。上下文压缩前或恢复时，工作进程按页传递可能已离开上下文的证据。

| 触发点 | 处理与恢复 |
| --- | --- |
| `trigger_memory_update` | 核实主线程和工作区后，提取截至本次调用的可见增量。先查重再新增、修订、替换或软删除，返回确切的结果摘要。调用取消后不悄悄重试。 |
| 轮末与空闲 | 按真实用户轮去重，默认累计 5 轮，或结束后空闲 1 小时且仍有未处理内容。收到新的活动就取消空闲定时器。 |
| 压缩前后 | `PreCompact` 先冻结已观察到的增量和游标，写入本机受保护的待办日志，后台执行。`PostCompact` 确认成功后换代，`SessionStart(compact)` 重新加载 Bootstrap，二者只处理一次。失败保留未处理增量，后续 Fork 重试。 |
| 退出与崩溃 | TUI 退出时共享服务可能仍保留线程。`SessionEnd` 可能延迟，工作进程尝试发起收尾提取。若父线程先卸载或服务断连，分支可能创建失败。下次恢复同一会话时可重试已落盘的增量，无法恢复未保存的内容。 |

- 沿用 [增量提取器](../adapters/dsh/write-extractor.ts) 的提示词、同一会话串行合并、长消息分片、独占 Writer Lease、心跳与提交前检查。修订和删除带 `expected_updated_at`，冲突按最新内容合并。失租立即停写。仅在确认成功后推进实际覆盖范围，保留已提交修改 ID。崩溃恢复依赖重新查重，未提供跨进程恰好一次提交保证。待办只保存必要的脱敏增量，成功后及时清理。
- 对用户明确、无条件的强约束才置顶。保留经验证的重大单次修复、架构决定和独立操作经验，支持 `replaces` 合并及 Skill 升格。修改已有 Skill 前先读取全文，遵守仓库脚本和全局持久资产路径规则。
- [全局整理](../adapters/dsh/consolidator.ts#L533-L615) 沿用活动触发检查。默认距上次整理满 24 小时且累计至少 20 次成功写入，或距上次体检满 7 天。先 Doctor，无工作则不调模型。自动整理保留置顶保护、删除白名单、先读 Skill、限额和冷却机制，并在每次整理完成后自动将合并/跳过结果回传 Core 的 `POST /v1/calibration/d2d-feedback` 参与在线 D2D 阈值校准。
- [Codex 工作进程](../adapters/codex/worker.ts)在同一配置目录内复用一个整理器，默认按 Core 地址保存在隔离路径 `$CODEX_HOME/litemem/state/<hash>/consolidator.json`（不继承通用 `[consolidator].state_path`，仅响应 `[adapters.codex.consolidator].state_path` 或 `LITEMEM_CONSOLIDATOR_STATE_PATH` 显式覆写）。DSH 有独立的调度状态；两者共用 Core 时可在 `~/.litemem/config.toml` 中设置 `[adapters.codex.consolidator]` `enabled = false`（或 `LITEMEM_AUTO_CONSOLIDATION=false`），避免重复检查。

### 5. 会话检索

[Codex 会话检索](../adapters/codex/history.ts)通过 [App Server](https://developers.openai.com/codex/app-server/) 的 `thread/list` 分页列举活动和已归档线程。使用 ChatGPT 时请求当前账号过滤。优先读取路径可校验的本地 JSONL 存档，缺少存档时通过 `thread/items/list` 分页读取，无需恢复会话。仅从本地文件发现存档时，按 `CODEX_HOME` 隔离本地历史，多账号应使用不同目录。默认搜索排除当前线程和子代理，跳过临时旁路和内部任务。用 `codex:<threadId>` 可按来源回查。

复用 [会话检索](../adapters/dsh/session-search.ts) 的独立 SQLite 缓存、增量同步、双重脱敏、FTS5 与可选语义检索、轮次和可见压缩摘要分块、四种入口和严格 token 预算。保持搜索、按锚点展开、按 ID 阅读、浏览最近会话四种行为。若 Codex 只返回压缩事件或裁剪后的内容，标注不完整。索引控制独立于记忆写入，需明确向量服务可能接收的会话文本。

## 与 DSH 的差异

- **不包含回复前复核（Reminder）**：Reminder（`reminder.*`）仅在 DSH 中提供，Codex 不暂扣或复核主模型草稿回复。
- **旁路模型与 Recall Gate 路由固定复用当前 Codex 会话模型**：Codex 没有启用 Parallel Shadow 或 `thread/sample` 备用路径，`sidecar.mode = "parallel_shadow"`、`sidecar.shadow_*` 以及 `recall.gate_provider` / `recall.gate_model` / `recall.gate_reasoning_effort` 均仅在 DSH 生效。Codex 的 Recall Gate、Watcher、Extractor 与 Consolidator 统一以临时 Prediction Fork 运行在当前父线程模型上（无共享 App Server 时 Recall Gate 自动回退到 Core 零 LLM 启发式 `/v1/recall`）。
- 原版 Hook 没有覆盖所有工具，也没有提供包含完整并行调用列表的批次结束事件。只能等待收到的在途调用配齐。工作进程通过后续同步工具 Hook 投递，错过最后一次机会后不会追加推理。
- 分支需要仍在运行的父线程，且会产生额外的模型请求。超时、进程强制退出或上游协议变化都可能中断后台任务。

## 本地验证

`LITEMEM_TEST_CODEX_BIN` 只用于指定集成测试的官方 CLI 可执行文件。安装官方 CLI 后，在隔离的测试配置中运行集成测试。测试夹具仅为临时配置中自己生成的 Hook 设置测试信任，不会替用户审核真实配置。

```sh
npm ci
npm run typecheck
LITEMEM_TEST_CODEX_BIN="$(command -v codex)" npm test
```

## 核查依据

- 对照 [DSH 执行循环](../adapters/dsh/runtime.ts#L2169-L2395)、[工具权限](../adapters/dsh/tools.ts#L28-L92)、[Fork 执行器](../adapters/dsh/fork-runner.ts) 和 [Core 安全边界](../SECURITY.md)。
- 参考官方 [Hooks](https://developers.openai.com/codex/hooks/)、[Plugins](https://developers.openai.com/codex/plugins/) 和 [App Server](https://developers.openai.com/codex/app-server/) 文档。跟进稳定版更新时重新生成协议并运行上述契约测试。
- 核对上游 [0.180.0 Hook 实现](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/hook_runtime.rs)、[0.180.0 采样循环](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/session/turn.rs#L593-L782)、[隔离线程创建](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L1765-L1799) 和 [模型请求 Hook](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/hooks/src/events/model_request.rs#L110-L145)。
