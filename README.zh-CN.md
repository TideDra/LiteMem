<p align="center">
  <img src="docs/litemem.svg" width="100%" alt="LiteMem — Simple, General, Precise">
</p>

<p align="center"><strong>为 AI 智能体提供主动记忆。智能体专注眼前的任务，LiteMem 在旁路观察、召回和学习。</strong></p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="#主动记忆">Watcher</a> ·
  <a href="#dsh-快速开始">DSH 快速开始</a> ·
  <a href="#codex-cli-快速开始">Codex CLI 快速开始</a> ·
  <a href="#召回原理">召回原理</a> ·
  <a href="docs/benchmark.md">评测</a> ·
  <a href="DESIGN.md">架构设计</a>
</p>

<p align="center">
  <a href="https://github.com/TideDra/LiteMem/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/TideDra/LiteMem/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-405777"></a>
  <img alt="Node.js 26+" src="https://img.shields.io/badge/Node.js-26%2B-267866">
</p>

> [!NOTE]
> **LiteMem 目前处于实验阶段。** 接口、配置和记忆管理行为可能随版本调整。升级前建议备份记忆数据库。

**主动记忆需要接入智能体的执行循环。** [DeepSeek Harness（DSH）](adapters/dsh/) 提供原生接入。[Codex CLI 实验适配器](adapters/codex/) 在 Unix 上通过官方 TUI、Hooks 和 Prediction Fork 接入。两者可以共用同一个 LiteMem 服务。

## 主动记忆

**有些记忆，要等任务做到一半才知道用得上。** LiteMem 让只读的 Watcher 在主智能体旁路运行，跟随工具执行结果判断下一步需要什么。即使用户和智能体都没发起搜索，它也能在同一轮对话中主动送回相关经验。

用户只说“帮我看看 CI 为什么偶尔会挂”。测试跑到一半报出 `SQLITE_BUSY`，Watcher 找回了上次排障的经验。

![旁路 Watcher 在工具报错后召回并行测试经验](docs/images/watcher.gif)

*演示使用真实的 DSH 插件组件和模拟数据。[查看静态截图](docs/images/turn.png)*

最初的问题里没有 SQLite。直到工具报错，Watcher 才有了找回这条经验的关键线索。

这一步依赖 [DSH 的执行钩子](adapters/dsh/runtime.ts)。适配器等同一批工具全部返回后，再让 Watcher 在后台判断哪些经验能帮上忙。本轮还有后续步骤时，适配器可以在模型再次推理前把选中的记忆送入上下文。上下文压缩前和会话结束时，适配器还能触发增量提取。

| | 旁路机制带来了什么 |
| --- | --- |
| **Simple · 简单** | 主智能体继续工作，Watcher 在后台检索。用户省去了反复提醒“记住这条”和“查查上次怎么做”的步骤。 |
| **General · 通用** | Watcher 从对话和工具结果中获取线索，无需为每种任务单独编写召回规则。同一套机制能送回个人偏好、项目事实、排障经验或完整的 Skill。 |
| **Precise · 精准** | Watcher 围绕眼前的下一步筛选记忆，跳过已展示的内容。没有合适的记忆就保持安静，上一轮迟到的结果也会被丢弃。 |

### 一次排障如何演化成 Skill

![DSH 执行循环、旁路观察与本地记忆的协作](docs/images/architecture.svg)

| 阶段 | LiteMem 做了什么 |
| --- | --- |
| **启动与快速召回** | 会话启动时加载置顶偏好和精简的标题索引。用户每次发来新消息，Fast Recall 都会先查找相关记忆。 |
| **旁路观察** | 工具报错或达到设定的执行步数时，触发[只读 Watcher](adapters/dsh/read-watcher.ts)。SQLite 预检发现没有尚未展示的候选时，直接跳过模型调用。选中的记忆可在本轮后续步骤中送达。 |
| **回复前复核（DSH）** | [Reminder](adapters/dsh/reminder.ts) 在展示前对照已注入的记忆检查工作和草稿。通过就原样发出，有遗漏则让主智能体在同一轮补做并重新回答。复核会增加一次模型调用和等待时间，可在 [DSH 设置](docs/setup.zh-CN.md#回复前复核)中关闭。 |
| **增量维护** | [Write Extractor](adapters/dsh/write-extractor.ts) 从上次处理的位置继续，提取新对话中验证过的解法和纠正意见。写入前获取独占租约，按需新增或修订已有记录。 |
| **自动整理** | [Global Consolidator](adapters/dsh/consolidator.ts) 在会话活动中检查时间间隔和累计写入量。满足条件后先做体检，再按需合并重复记录、清理失效事实，全程保护置顶记忆。 |
| **Skill 升格与自我进化** | 反复出现的经验可以升格为包含命令和验证步骤的 Skill。后续发现的细节可以补入原有流程。搜索时先展示长 Skill 的摘要，Watcher 判断需要时再取回全文。 |

回到 CI 的例子，最初的记忆可能只有一句“别让测试进程共用数据库”。随着更多修复得到验证，它可以逐步演化成一份**并行测试环境搭建指南**，写清如何分配进程标识、创建独立数据库、清理临时文件，以及验证进程之间确实互不干扰。

## 启动记忆服务

两种接入方式都需要 Node.js 26+、npm 和 Git。示例使用本机运行的 Ollama 和 `qwen3-embedding:0.6b`。启动一次服务后保持运行。

BM25 能精确匹配 `SQLITE_BUSY`，Embedding 则能把“多个进程争用同一份数据”与“每个测试进程使用独立数据库”联系起来。LiteMem 会合并两路结果。

空密钥用于本地免认证服务，避免把环境中的 `OPENAI_API_KEY` 发给它。

```sh
ollama pull qwen3-embedding:0.6b
export LITEMEM_EMBEDDING_URL=http://127.0.0.1:11434/v1
export LITEMEM_EMBEDDING_MODEL=qwen3-embedding:0.6b
export LITEMEM_EMBEDDING_API_KEY=''
export LITEMEM_EMBEDDING_QUERY_INSTRUCTION='Given a web search query, retrieve relevant passages that answer the query'
npx github:TideDra/LiteMem serve
```

> [!IMPORTANT]
> 建议只监听本机回环地址。HTTP API 未内置身份验证，能访问服务的人都可以读写记忆。作用域用于控制检索范围，不提供访问权限隔离。Embedding 服务可能收到记忆文本、查询和脱敏后的会话片段。

## Codex CLI 快速开始

在 Unix 上使用已配置好模型的官方 Codex CLI **0.180.0**。[启动记忆服务](#启动记忆服务)后，在第二个终端安装适配器。

```sh
npx github:TideDra/LiteMem setup --harness codex
```

打开 `codex`，在 `/hooks` 中核对并信任本次安装的 LiteMem 命令。然后在项目目录新开会话。**以后照常运行原来的命令。**

```sh
codex
```

普通交互会话的 `SessionStart` 钩子会按需启动或复用本机 LiteMem 工作进程。它连接 Codex 的共享 App Server，通过临时 Prediction Fork 运行 Watcher、增量提取和自动整理。无需修改模型配置。Fork 继承父线程权限，会额外消耗 token。

若无法通过共享 App Server 确认当前线程，LiteMem 回退到启动上下文、用户消息快速召回和主动读取。短任务可能在 Watcher 送达记忆前结束。详见[适用会话、工具限制和卸载说明](docs/setup.zh-CN.md#codex-cli)。

## DSH 快速开始

配置 DSH 对话模型并启动一次 DSH Web，让它创建默认配置。[启动记忆服务](#启动记忆服务)后，在另一个终端安装主动记忆和网页管理插件。

```sh
npx github:TideDra/LiteMem setup --with-manager
```

安装程序会备份原配置，并向正在运行的服务发送一条测试查询。确认输出中有 `Embedding check passed` 和模型维度，再重启 DSH。若使用其他向量服务，请按模型要求调整地址、密钥和查询指令。详见[自定义配置、检查与回退](docs/setup.zh-CN.md)。

**在 DSH Web 中查看记忆活动**

在项目会话中告诉智能体一条长期偏好，例如“修复 bug 后请补一条回归测试”，并请它记住。确认本轮出现写入记录后，在同一项目新开会话，继续处理一个相关问题。展开记忆活动查看召回了哪些记录。

<details>
<summary>查看记忆活动和 Skill 修订历史（模拟数据）</summary>

![DSH 每轮记忆活动](docs/images/turn.png)
![DSH 记忆与技能管理器](docs/images/manager.png)

</details>

旁路任务通过 DSH 调用模型，可能将对话和工具上下文发送给所配置的模型服务。

## 召回原理

**如何排序？** SQLite FTS5 用 BM25 对关键词匹配结果排序。开启向量检索后，LiteMem 还会扫描内存中的向量，按余弦相似度排序，再用倒数排名融合（RRF）合并两份结果。向量服务不可用时仍能检索关键词。核心服务无需对话模型。

**哪些经验能跨项目复用？** 共同偏好放在 `global`，项目知识放在 `repo:<规范化绝对路径>`。按项目搜索时，默认排除其他项目的偏好。事实、经验和技能可以跨项目复用，自动召回时会接受更严格的相关性检查。若只想搜索当前项目和全局记忆，在项目搜索请求中设置 `include_other_scopes: false`。

<details>
<summary><strong>为已有记忆补建向量索引</strong></summary>

如果已有记忆缺少向量，或更换了 Embedding 模型，先停止服务，再沿用上面的环境变量和原数据库路径执行以下命令。默认数据库为 `~/.litemem/litemem.db`，可通过 `LITEMEM_DB_PATH` 指定。详见[配置源码](src/config.ts)。

```sh
npx github:TideDra/LiteMem reindex
npx github:TideDra/LiteMem serve
```

</details>

## 检查与恢复

使用与服务端相同的数据库路径。将 `MEMORY_ID` 替换为列表中的实际 ID。

```sh
npx github:TideDra/LiteMem doctor
npx github:TideDra/LiteMem list --status deleted
npx github:TideDra/LiteMem restore MEMORY_ID --reason "误删恢复"
```

LiteMem 采用软删除，已被新记录取代的记忆也可以恢复。服务运行时，可通过 `GET /v1/revisions?memory_id=MEMORY_ID` 查看单条记忆的修订历史。

## 评测

在一次包含 36 项任务的 MemoryBench 对照实验中，使用 LiteMem 的 DSH 通过了 **35 项**，未启用记忆时通过了 **32 项**。新增通过的 3 项都来自同一套账单任务。累计任务耗时增加了 10.1%，旁路 Token 记录不完整。[查看历史评测、逐项数据和局限性](docs/benchmark.md)。

## 本地开发

开发新 Harness 适配器时，可参考 [DSH 执行钩子](adapters/dsh/runtime.ts)、[Codex 事件处理](adapters/codex/runtime.ts)和[核心接口指南](docs/core.zh-CN.md)。仅注册 MCP 工具无法观察智能体执行过程，也无法在推理步骤之间主动注入记忆。

```sh
npm ci
npm run typecheck
npm test
```

从[架构设计](DESIGN.md)了解整体思路，或直接阅读[检索实现](src/store.ts)、[HTTP 路由](src/server.ts)和[核心测试](test/)。

[贡献指南](CONTRIBUTING.md) · [安全与隐私](SECURITY.md) · [更新记录](CHANGELOG.md) · [MIT 许可证](LICENSE)
