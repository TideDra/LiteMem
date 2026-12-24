# LiteMem 核心接口开发指南

[启动记忆服务](../README.zh-CN.md#启动记忆服务) · [DSH](setup.zh-CN.md#dsh) · [Codex CLI](setup.zh-CN.md#codex-cli)

## 本地核心示例

**单独体验本地核心**可以直接运行下方示例，通过 HTTP 验证存储和召回。Watcher、增量提取与自动整理由适配器运行。

准备好 Node.js 26+、npm 和 Git，确保 1940 端口空闲。请先准备快速开始中的本地 Ollama 模型。示例使用独立的临时数据库。

```sh
export LITEMEM_EMBEDDING_URL=http://127.0.0.1:11434/v1
export LITEMEM_EMBEDDING_MODEL=qwen3-embedding:0.6b
export LITEMEM_EMBEDDING_API_KEY=''
export LITEMEM_EMBEDDING_QUERY_INSTRUCTION='Given a web search query, retrieve relevant passages that answer the query'
npx github:TideDra/LiteMem serve --db "$(mktemp -d)/demo.db"
```

打开第二个终端，**记下这次的解法**。`repo:/work/shop` 是示例项目的标识。

```sh
curl -fsS http://127.0.0.1:1940/v1/memories \
  -H 'Content-Type: application/json' \
  -d '{
    "kind": "experience",
    "scope": "repo:/work/shop",
    "title": "并行测试报错 SQLITE_BUSY",
    "content": "给每个测试进程分配独立的 SQLite 文件。调大等待超时只会掩盖竞争问题。"
  }'
```

**用报错和几个关键词找回它。**

```sh
curl -fsS http://127.0.0.1:1940/v1/recall \
  -H 'Content-Type: application/json' \
  -d '{"scope":"repo:/work/shop","query":"SQLITE_BUSY 并行测试"}'
```

检查 `mode` 是否为 `hybrid`，以及 `results[0].channels` 是否包含 `vector` 和 `bm25`。这表明向量和关键词检索都命中了这条经验。若只有 `bm25_only`，请检查向量服务和索引。

按 **Ctrl+C** 停止演示。日常使用时，运行 `npx github:TideDra/LiteMem serve` 即可把记忆保存在 `~/.litemem/litemem.db`。也可以用 `LITEMEM_DB_PATH` 指定其他路径。

## 通过 MCP 访问核心

其他客户端可以通过 MCP、HTTP 或 [TypeScript API](../src/index.ts) 读写本地记忆。单独连接 MCP 不会启用旁路 Watcher、后台提取或自动整理。

| 客户端 | 接入方式 |
| --- | --- |
| 支持 Streamable HTTP 的 MCP 客户端 | 连接已启动服务的 `http://127.0.0.1:1940/mcp`。 |
| 通过 stdio 直接使用本地数据库 | 启动 `npx --yes github:TideDra/LiteMem mcp-stdio`。 |
| 通过 stdio 共享已启动的服务 | 启动 `npx --yes github:TideDra/LiteMem mcp-stdio --url http://127.0.0.1:1940/mcp`。 |

客户端决定何时调用这五个 [MCP 工具](../src/mcp.ts) —— `memory_search`、`memory_get`、`memory_create`、`memory_update`、`memory_delete`。想让智能体试试刚才的示例，可以保持演示服务运行，通过 HTTP 或 stdio 代理接入，然后问它：

> 请在 `repo:/work/shop` 里搜索 `SQLITE_BUSY`。上次 CI 报这个错，我们是怎么修好的？

## Codex CLI 如何访问核心

按 [Codex 安装指南](setup.zh-CN.md#codex-cli)注册专用 MCP 网关。上面的通用 MCP 接口允许直接增改删，会绕过适配器的角色检查，请勿同时将其挂载到 Codex 配置中。

Codex 主线程可使用 `memory_search`、`memory_get` 和 `session_search`。本机工作进程在 Codex 共享 App Server 上确认可写父线程后，主线程还可以用 `trigger_memory_update` 请提取器审核新增内容。适配器在接受写入前核对调用线程、轮次和工具调用 ID。Watcher 只能搜索和读取记忆。提取器和整理器通过同一个 HTTP 服务申请核心的写租约。`SessionStart` 钩子按需启动或复用工作进程，由它管理临时 Prediction Fork。`serve` 独立运行。无法确认父线程时，适配器只保留读取能力。

`session_search` 使用独立的 Codex 本地会话索引，与 DSH 索引和核心记忆库分开。传 `query` 可以搜索历史，传 `session_id`（形如 `codex:<threadId>`）可以读取会话，再加 `around_seq` 可展开命中位置附近的消息。查询和 ID 都不传时会浏览最近会话。

## 召回原理

| 时机 | 接口 | 返回内容 |
| --- | --- | --- |
| 新会话开始 | `POST /v1/bootstrap` | 在 token 预算内提供置顶偏好和精简的标题索引。 |
| 收到新消息 | `POST /v1/recall` | 只返回通过相关性检查的候选记忆，允许为空。 |
| 智能体主动搜索 | `POST /v1/search` | 按相关性排序，附带检索渠道和分数。长技能先展示摘要和章节标题。 |
| 需要完整操作步骤 | `GET /v1/memories/:id` | 读取完整记录，也可以调用 `memory_get`。 |
