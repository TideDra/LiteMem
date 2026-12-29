<p align="center">
  <img src="docs/litemem.svg" width="100%" alt="LiteMem — Simple, General, Precise">
</p>

<h3 align="center">Your final Agent Memory System.</h3>

<p align="center">
  <strong>装上 LiteMem，你可以默认 Agent 记住了你们以往的所有对话、要求、偏好、经验与知识。</strong><br>
  以 <strong>Proactive Dense Memory Recall（主动密集记忆召回）</strong> 为核心，运行在极简本地混合检索之上。
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="#为什么稀疏召回已经不够用了">为什么需要密集召回</a> ·
  <a href="#底层极简召回聪明">极简核心</a> ·
  <a href="#main-agent-fork-与-parallel-shadow">Fork 与 Shadow</a> ·
  <a href="#完整的-agentic-memory-闭环">完整闭环</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="DESIGN.md">架构设计</a>
</p>

<p align="center">
  <a href="https://github.com/TideDra/LiteMem/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/TideDra/LiteMem/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-405777"></a>
  <img alt="Node.js 26+" src="https://img.shields.io/badge/Node.js-26%2B-267866">
  <img alt="单文件 SQLite" src="https://img.shields.io/badge/storage-单文件%20SQLite-1d4e68">
</p>

> [!NOTE]
> **LiteMem 目前处于实验阶段。** 接口、配置与记忆管理行为可能随版本调整，升级前建议备份记忆数据库。

---

## 为什么稀疏召回已经不够用了

传统 Agent 记忆方案本质上都是 **Sparse Memory Recall（稀疏记忆召回）**：只在用户发出提问的那一刻做一次 RAG，把 Top-K 塞进上下文，然后听天由命。

这套机制只适合单轮问答机器人，**在当今的长程自主 Agent 面前已经撞到了天花板。**

今天的 Agent 动辄在一轮任务内自主执行**数十甚至数百次工具调用**。真正能唤醒某条关键记忆的线索——比如测试跑到一半突然冒出的 `SQLITE_BUSY`、某个冷门编译参数坑、一条早已约定的发布规范、上个月踩过的依赖怪癖——几乎不会出现在用户的第一句话里，而是出现在**第 47 步**。到那时，传统 RAG 早就用完了唯一一次盲查机会，全程保持沉默。这种稀疏召回机制的上限太低，已经无法满足当今长程自主 Agent 的需求。

**LiteMem 用 Proactive Dense Memory Recall（主动密集记忆召回）重塑了这一切。**

一个常驻的**旁路 Memory Agent** 全程伴随主 Agent 的执行循环，持续观察不断展开的工具输出、报错和状态变化，在关键线索出现时主动检索记忆，并把最精准的相关回忆**提前注入到同一轮的下一步推理中**——你无需反复叮嘱“记住这条”或“查查上次怎么修的”。

![传统稀疏召回 vs. LiteMem 主动密集记忆召回](docs/images/sparse-vs-dense.zh-CN.svg)

| | 传统 RAG（Sparse Memory Recall） | LiteMem（Proactive Dense Memory Recall） |
| --- | --- | --- |
| **召回时机** | 仅在用户提问瞬间触发一次（第 0 步） | 贯穿整轮任务：启动加载、轮初门控、轮内工具步主动观察、回复前复核 |
| **触发线索** | 仅依赖首句提问字面 | 实时工具输出、报错堆栈、修改文件与逐步展开的子任务 |
| **智能放在哪里** | 用复杂检索管线（图谱、多阶段重排）去赌一次盲查的运气 | 底层极简混合检索，把精准率与召回率寄托于**旁路主动密集召回** |
| **长程任务上限** | 极低 —— 几十上百步工具调用全程失明 | 极高 —— 随时捕获途中线索，交付前还能核对约束是否漏做 |
| **Token 成本控制** | 首轮堆塞大量噪声 Top-K | **Main Agent Fork** 与 **Parallel Shadow** 充分复用 KV-Cache，无匹配时保持静默 |
| **职能完整度** | 存储 + 一次性检索 | 密集召回、回复前复核、历史会话检索、增量学习、自动整理、Skill 自我演化 |

### 看一次真实的轮内主动召回

用户只问了一句“帮我看看 CI 为什么偶尔会挂”，全程没人提过 SQLite。测试跑到一半报出 `SQLITE_BUSY`，旁路 Memory Agent 立刻捕获线索，从历史会话找回并行测试隔离方案，直接送入**同一轮**后续推理：

![旁路 Watcher 在工具报错后召回并行测试经验](docs/images/watcher.gif)

*演示基于真实 DSH 插件组件与模拟数据。[查看静态截图](docs/images/turn.png)*

---

## 底层极简，召回聪明

许多记忆项目把大量工程复杂度砸在底层检索算法上——独立向量数据库、知识图谱、实体抽取消歧、重型重排链路——却依然只在第 0 步盲查一次。

LiteMem 反其道而行之：

- **底层刻意保持极简**：单个本地 SQLite 文件（`node:sqlite` + FTS5 BM25 + 内存预归一化 `Float32Array` 精确余弦扫描 + RRF `k=60` 融合）。零 Docker、零云端绑定、核心服务端不调用任何对话模型。
- **把精准率与召回率寄托于 Proactive Dense Memory Recall**：不指望靠一次盲查碰运气，而是让真正理解当前现场的旁路 Memory Agent 随任务推进高频主动查库、按需取回完整 Skill、没有用处时坚决闭嘴。

| | 这套设计带来了什么 |
| --- | --- |
| **Simple · 简单** | 单文件 SQLite、简单混合检索、零人工维护成本。主 Agent 专心干活，LiteMem 在旁路观察、召回、记录与整理。 |
| **General · 通用** | 不需要为特定任务写死召回规则。同一套机制自然覆盖个人偏好、项目事实、排障经验、过往会话与多步 Skill。 |
| **Precise · 精准** | 每次召回都结合实时工具轨迹，注入前先过精准筛选、自动跳过已展示内容、丢弃过期轮次结果，并在回复前核对是否遗漏关键要求。 |

---

## Main Agent Fork 与 Parallel Shadow

高频运行旁路 Memory Agent 听上去很费 Token——除非从第一天起就围绕 **KV-Cache 经济学**来设计它的形态。LiteMem 设计了两种旁路形态，在不绑定任何特定提供商或模型的前提下把 Token 开销压到最低：

| 旁路形态 | 工作方式 | 如何控制 Token 开销 |
| --- | --- | --- |
| **Main Agent Fork** | 直接从主 Agent 当前请求分叉，保持**字节级一致的前缀**（`systemPrompt`、统一 `tools[]`、历史上下文与推理强度）。 | 直接复用主会话已预热的 KV-Cache，无需每次观察或提取都从头重算上万 Token。 |
| **Parallel Shadow** | 为每个会话维护一个独立、严格**仅追加（append-only）的持久化 Shadow Memory Agent**，持续接收主会话进展与工具结果的精简增量。 | 面向分支容易击穿主会话缓存的模型，Parallel Shadow 既保护主会话的高缓存命中，又让 Shadow 自身维持独立热缓存。 |

在 [DeepSeek Harness（DSH）](adapters/dsh/) 中，`sidecarMode: "auto"` 会根据模型缓存特性自动路由；在实验性的 [Codex CLI 适配器](adapters/codex/) 中，后台任务通过 Codex 本地共享 App Server 以临时 **Prediction Fork** 运行。

---

## 完整的 Agentic Memory 闭环

LiteMem 致力于成为 **your final Agent Memory System**，在一套连贯闭环内涵盖 agentic memory 所应具备的绝大部分职能：

![DSH 执行循环、旁路观察与本地记忆的协作](docs/images/architecture.svg)

1. **启动加载与轮初 Recall Gate**
   会话启动时加载置顶偏好与精简标题索引；每次用户发来新消息，先对混合检索候选做相关性门控（DSH 与接入共享 App Server 的 Codex 均默认启用同步单次 LLM **Session Recall Gate**，并支持快速启发式召回与关闭模式；Codex 在无共享 App Server 时自动回退启发式召回），避免表面关键词巧合污染上下文。
2. **轮内主动观察（Read Watcher）**
   在工具报错或达到步数间隔时自动唤醒，先用零 LLM 的 SQLite 预检（`POST /v1/watch-candidates`）在无未展示候选时零成本短路；选中记忆直接注入**本轮后续推理步骤**。
3. **回复前复核（Reminder · DSH，按需开启）**
   开启后，当主会话已注入记忆时，[Reminder](adapters/dsh/reminder.ts) 会在回复展示给用户前短暂暂扣草稿，从最新主请求分叉，对照记忆逐项核查已做工作与草稿内容。通过则原样无痕放行；有遗漏则给出简短建议，让主 Agent 在同一轮补做并重新作答。（默认关闭，可按需在 [DSH 设置](docs/setup.zh-CN.md#回复前复核)中开启。）
4. **全量过往对话检索（`session_search`）**
   即便某条细节当初没有提炼成独立记忆卡片，内置的本地会话混合检索（BM25 + 语义向量）也能随时回查和翻阅历史会话记录，真正做到“过往对话皆可回忆”。
5. **增量学习（Write Extractor）**
   按 Checkpoint 持续追踪上次边界之后的新对话，沉淀经验证的根因、解法、长期偏好与用户纠正；写入全程受服务端独占 **Writer Lease**、**乐观锁 CAS** 与相似度 **Conflict Guard** 保护。
6. **自动整理与 Skill 自我演化（Global Consolidator）**
   定期运行零 LLM 的 `doctor` 体检，结合**在线自适应校准（D2D）阈值**自动合并近重复记忆、清理长期冷失效事实（严格保护置顶记忆），并把反复出现的经验**自动升格为带命令与验证步骤的结构化 Skill**，持续吸收新发现。长 Skill 在检索时先返回精简摘要，旁路或主 Agent 需要时再用 `memory_get` 拉取全文。
7. **完全透明、可审计、可恢复**
   全量软删除与修订快照、一行命令无损 `restore`、DSH Web 标题栏常驻的**记忆只读 / 记忆读写**单会话切换（临时工作区默认只读，避免污染长期记忆），以及内置 **Web 记忆与技能管理器**。

### Harness 支持情况

**主动密集记忆召回必须深入 Agent 的执行循环。** 仅仅注册 MCP 工具只能提供被动工具，无法观察轮内工具结果，也无法在推理步骤之间主动注入记忆。

| 核心能力 | [DeepSeek Harness（DSH）](adapters/dsh/) *（一等原生支持）* | [Codex CLI](adapters/codex/) *（实验性，Unix）* | Core HTTP / MCP |
| --- | :---: | :---: | :---: |
| 启动上下文 + 轮初召回 | Session Recall Gate（含独立路由覆盖）+ Bootstrap | Session Recall Gate（单次 Prediction Fork，无 App Server 时回退启发式）+ Bootstrap | API / 工具 |
| 轮内主动 Read Watcher | Fork + Parallel Shadow（`auto`） | Prediction Fork | — |
| 回复前复核（Reminder） | 原生内置（`enableReminder`，仅 DSH） | —（仅 DSH） | — |
| 增量学习 & 自动整理（含 D2D 反馈） | 原生内置 | Prediction Fork | API / 工具 |
| 历史对话 `session_search` | BM25 + 语义混合检索 | 本地线程缓存 | — |
| Web 管理器 & 会话只读切换 | 原生内置（`--with-manager`） | — | CLI（`doctor` / `list` / `restore`） |

DSH 与 Codex CLI 可以共用同一个本地 LiteMem 服务。

---

## 快速开始

需要 **Node.js 26+**、`npm`、`git` 以及一个 OpenAI 兼容的 Embedding 接口。

### 让你的智能体帮你安装（推荐，最省事）

直接把下面这段提示词复制发给你正在使用的 AI Agent（如 DSH、Codex CLI 等），让它代你完成环境检查、配置、启动与接入：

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

> 也可以按下面步骤手动安装。下面手动示例使用本机 **Ollama** + `qwen3-embedding:0.6b`，开箱即启用 BM25 + 向量混合检索。

### 启动记忆服务

启动一次服务并保持运行。BM25 擅长精确命中 `SQLITE_BUSY` 这类标识符，Embedding 则能把“多个进程争用同一份数据”与“每个测试进程使用独立数据库”联系起来，LiteMem 通过倒数排名融合（RRF）合并两路结果。

推荐使用统一配置文件 `~/.litemem/config.toml`（无需每次在各个终端重复 `export` 环境变量；原有 `LITEMEM_*` 环境变量继续优先生效）：

```sh
ollama pull qwen3-embedding:0.6b
npx github:TideDra/LiteMem config init --non-interactive --preset ollama
npx github:TideDra/LiteMem config set embedding.query_instruction 'Given a web search query, retrieve relevant passages that answer the query'
npx github:TideDra/LiteMem serve
```

也可以运行 `npx github:TideDra/LiteMem config init` 进入交互式配置向导，或安装 `--with-manager` 后在 DSH Web 管理器 **「设置」Tab** 可视化修改配置、测试 Embedding 连接并在换模型后一键重建向量索引。详见[统一配置与 CLI `config` 命令说明](docs/setup.zh-CN.md#统一配置-configtoml)。

*本机免认证服务（如 Ollama）使用 `api_key = ""`（或 `LITEMEM_EMBEDDING_API_KEY=''`），避免把环境中继承的 `OPENAI_API_KEY` 发给本机。*

> [!IMPORTANT]
> 请保持服务仅监听本机回环地址（`127.0.0.1`）。HTTP API 未内置身份验证，任何能访问端口的进程都可读写记忆。作用域仅用于控制检索范围，不提供权限隔离。Embedding 服务会收到记忆文本、查询词及脱敏后的会话片段。

### 接入你的 Agent Harness

#### 方式 A — DeepSeek Harness（DSH）*（推荐，完整原生体验）*

在 DSH 中配置好对话模型并启动一次 DSH Web 以初始化配置目录。保持记忆服务运行，在另一个终端安装主动记忆插件与 Web 管理器：

```sh
npx github:TideDra/LiteMem setup --with-manager
```

安装程序会在修改配置前自动备份，并向运行中的服务发一条测试查询。确认输出中出现 `Embedding check passed` 和向量维度后重启 DSH。详见[自定义配置、Reminder 开关与回退说明](docs/setup.zh-CN.md#dsh)。

**在 DSH Web 中体验：** 告诉 Agent 一条长期要求（例如“修复 bug 后务必补充一条回归测试”）并请它记住。看到本轮记忆活动出现写入后，在同一仓库新开会话处理相关问题——展开记忆活动，即可看到 LiteMem 如何自动召回并在回复前核对落实。

<details>
<summary><strong>查看 DSH 轮内记忆活动与 Web 技能管理器（模拟数据）</strong></summary>

![DSH 每轮记忆活动](docs/images/turn.png)
![DSH 记忆与技能管理器](docs/images/manager.png)

</details>

#### 方式 B — Codex CLI *（实验性，Unix）*

适配 Unix 上官方原版 **Codex CLI 0.180.0** 交互终端，直接沿用你现有的登录态与模型配置。保持记忆服务运行，在另一个终端安装适配器：

```sh
npx github:TideDra/LiteMem setup --harness codex
```

打开 `codex`，在 `/hooks` 中核对并信任本次安装的 LiteMem 命令，然后在项目目录新开会话——**日常使用命令完全不变：**

```sh
codex
```

在接入 Codex 本地共享 App Server 的常规交互会话中，`SessionStart` 钩子会自动拉起或复用本机 LiteMem 工作进程，通过临时 **Prediction Fork** 运行轮初 Session Recall Gate、轮内 Watcher、增量提取和自动整理（含向 Core 上报 D2D 在线校准反馈）。若无法确认共享父线程，LiteMem 会平滑回退到 Bootstrap、零 LLM 启发式召回与主动读取。回复前复核（Reminder）与 Parallel Shadow 仅在 DSH 中提供。详见[适用会话、钩子权限与卸载说明](docs/setup.zh-CN.md#codex-cli)。

---

## 检索、作用域与恢复

**简单可靠的混合排序。** SQLite FTS5 用 BM25 对精确词项排序（保留完整标识符，同时拆分 `camelCase`、`snake_case`、`kebab-case` 与中文 2-gram）。开启 Embedding 后，LiteMem 在内存中对预归一化 `Float32Array` 向量做精确余弦扫描，并用 RRF（`k=60`）融合两路排名。即使 Embedding 服务暂时不可用，关键词检索仍可无缝继续工作。

**清晰的项目边界。** 通用偏好存放在 `global`，项目知识存放在 `repo:<规范化绝对路径>`（Git worktree 自动与主仓库共享作用域）。按项目检索时严格隔离其他项目的 `preference`，而 `experience`、`fact` 与 `skill` 可在更严格的相关性门槛下跨项目复用（检索时传入 `include_other_scopes: false` 可严格收紧到当前项目与全局）。

<details>
<summary><strong>更换 Embedding 模型后重建向量索引</strong></summary>

在 DSH Web 管理器 **「设置」Tab** 更换模型并保存后，可直接点击顶部提示条的 **「立即重建向量索引」**（无需停服）。也可通过 CLI 执行（自动读取 `~/.litemem/config.toml` 或 `LITEMEM_*` 环境变量）：

```sh
npx github:TideDra/LiteMem reindex
npx github:TideDra/LiteMem serve
```

</details>

**诊断、审计与无损恢复。** 所有删除均为软删除，被取代的旧记忆同样保留完整快照，服务运行时可通过 `GET /v1/revisions?memory_id=MEMORY_ID` 追踪单条记忆的完整修订史：

```sh
npx github:TideDra/LiteMem doctor
npx github:TideDra/LiteMem list --status deleted
npx github:TideDra/LiteMem restore MEMORY_ID --reason "误删恢复"
```

---

## 本地开发

为新的 Agent Harness 开发适配器时，可参考 [DSH 执行钩子](adapters/dsh/runtime.ts)、[Codex 事件处理](adapters/codex/runtime.ts)以及[核心 HTTP / MCP 接口指南](docs/core.zh-CN.md)。

```sh
npm ci
npm run typecheck
npm test
```

深入阅读[完整架构设计](DESIGN.md)，或直接浏览[混合检索实现](src/store.ts)、[HTTP 路由](src/server.ts)和[核心测试](test/)。

[贡献指南](CONTRIBUTING.md) · [安全与隐私](SECURITY.md) · [更新记录](CHANGELOG.md) · [MIT 许可证](LICENSE)
