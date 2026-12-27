<p align="center">
  <img src="docs/litemem.svg" width="100%" alt="LiteMem — Simple, General, Precise">
</p>

<p align="center"><strong>Proactive memory for AI agents. The agent works. LiteMem watches, recalls, and learns.</strong></p>

<p align="center">
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="#proactive-memory">Watcher</a> ·
  <a href="#dsh-quickstart">DSH quickstart</a> ·
  <a href="#codex-cli-quickstart">Codex CLI quickstart</a> ·
  <a href="#how-recall-works">Retrieval</a> ·
  <a href="docs/benchmark.md">Benchmark</a> ·
  <a href="DESIGN.md">Architecture (中文)</a>
</p>

<p align="center">
  <a href="https://github.com/TideDra/LiteMem/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/TideDra/LiteMem/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-405777"></a>
  <img alt="Node.js 26+" src="https://img.shields.io/badge/Node.js-26%2B-267866">
</p>

> [!NOTE]
> **LiteMem is experimental.** APIs, configuration, and memory management behavior may change between versions. Back up your memory database before upgrading.

**Proactive memory needs access to the agent loop.** [DeepSeek Harness (DSH)](adapters/dsh/) integrates directly with that loop. The experimental [Codex CLI adapter](adapters/codex/) uses the official TUI, hooks and Prediction Forks on Unix. Both can share a LiteMem service.

## Proactive memory

**The clue that unlocks a memory often arrives halfway through a task.** LiteMem runs a read-only Watcher alongside the agent. It follows tool results as the work unfolds and can bring a past lesson into the current turn, even when nobody asked it to search.

You ask why CI is flaky. Halfway through the run, a test fails with `SQLITE_BUSY`. The Watcher brings back the fix from an earlier session.

![The Watcher recalls a fix after a tool reports SQLITE_BUSY](docs/images/watcher.gif)

*Scripted demo using the DSH plugin components and synthetic data. [View a still frame](docs/images/turn.png).*

The original request never mentioned SQLite. The tool failure gave the Watcher a reason to look again.

The [DSH adapter](adapters/dsh/runtime.ts) waits for the tool batch to finish, then lets the Watcher evaluate the new evidence in the background. Before a later model call in the same turn, the adapter can add the selected memory to context. It can also trigger incremental extraction before context compaction and when a session ends.

| | How the sidecar helps |
| --- | --- |
| **Simple** | The agent keeps working while the Watcher searches in the background. You can skip the “remember this” and “look that up” prompts. |
| **General** | The Watcher works from conversation and tool results across tasks. It can surface a personal preference, a project fact, a hard-won lesson, or a complete skill. |
| **Precise** | The Watcher considers the immediate next step, skips material already shown, and can stay silent. Late results from a previous turn are discarded. |

### How a fix becomes a skill

![How the DSH agent loop works with the Watcher and local memory](docs/images/architecture.svg)

| Stage | What LiteMem does |
| --- | --- |
| **Start with context** | Bootstrap loads pinned preferences and a compact title index. Fast Recall checks each new user message for relevant memories. |
| **Watch the work** | A tool error or a configurable step interval triggers the [Read Watcher](adapters/dsh/read-watcher.ts). A SQLite pre-check skips the model call when there are no unseen candidates. Selected memories can enter a later step of the same turn. |
| **Review before sending (DSH)** | [Reminder](adapters/dsh/reminder.ts) checks the work and the pending reply against memories already in context. It releases the original reply or asks the agent to finish the work in the same turn. Each review adds a model call and a delay. You can [turn it off](docs/setup.md#review-before-sending). |
| **Learn incrementally** | The [Write Extractor](adapters/dsh/write-extractor.ts) tracks new conversation since its last checkpoint. It looks for verified fixes and corrections, then creates or revises records under a writer lease. |
| **Consolidate automatically** | The [Global Consolidator](adapters/dsh/consolidator.ts) checks elapsed time and write volume during session activity, then runs diagnostics when due. It can merge duplicates, retire stale facts, and protect pinned memories during cleanup. |
| **Promote and refine skills** | Recurring experiences can become a structured skill with commands and verification steps. New findings can extend an existing skill. Search previews long skills, and the Watcher can fetch the full procedure when needed. |

In the CI example, the first memory might be a single warning about shared files. Later fixes could turn it into a reusable **parallel test setup** skill covering worker IDs, database creation, teardown, and a check for isolation.

## Start the memory service

Both quickstarts use Node.js 26+, npm, Git, and a local Ollama instance with `qwen3-embedding:0.6b`. Start the service once and leave it running.

BM25 matches identifiers like `SQLITE_BUSY`. Embeddings can connect “workers competing for the same data” with “give each test worker its own database.” LiteMem combines both rankings.

The empty key keeps LiteMem from forwarding an inherited `OPENAI_API_KEY` to the local service.

```sh
ollama pull qwen3-embedding:0.6b
export LITEMEM_EMBEDDING_URL=http://127.0.0.1:11434/v1
export LITEMEM_EMBEDDING_MODEL=qwen3-embedding:0.6b
export LITEMEM_EMBEDDING_API_KEY=''
export LITEMEM_EMBEDDING_QUERY_INSTRUCTION='Given a web search query, retrieve relevant passages that answer the query'
npx github:TideDra/LiteMem serve
```

> [!IMPORTANT]
> Keep the service on loopback. The HTTP API has no built-in authentication. Anyone with access can read and change memories. Scopes guide retrieval and provide no access control. The embedding service can receive memories, queries and redacted history excerpts.

## Codex CLI quickstart

Use the official Codex CLI **0.180.0** on Unix with a working model configuration. [Start the memory service](#start-the-memory-service), then install the adapter in a second terminal.

```sh
npx github:TideDra/LiteMem setup --harness codex
```

Open `codex`, review the LiteMem commands in `/hooks` and trust them if they match your installation. Start a new session in your project. **The everyday command stays the same.**

```sh
codex
```

On a normal interactive session, the `SessionStart` hook starts or reuses a local LiteMem worker. The worker connects to Codex’s shared App Server and uses temporary Prediction Forks for the Watcher, extraction and automatic consolidation. Your model configuration stays unchanged. Forks inherit the parent’s permissions and consume additional tokens.

If the shared App Server cannot confirm the active thread, LiteMem falls back to startup context, prompt recall and explicit reads. A short turn may end before the Watcher can deliver a memory. See [supported sessions, tool restrictions and uninstall instructions](docs/setup.md#codex-cli).

## DSH quickstart

Configure a chat model in DSH and start DSH Web once to create its profile. [Start the memory service](#start-the-memory-service) and install the adapter and web manager in another terminal.

```sh
npx github:TideDra/LiteMem setup --with-manager
```

Setup backs up the profile before editing it and sends a test query to the running service. Look for `Embedding check passed` and the vector dimension, then restart DSH. If you use another embedding service, adjust the model, URL, key, and query instruction. See [custom profiles, checks, and rollback](docs/setup.md).

**Inspect memory activity in DSH Web**

Tell the agent a lasting preference, such as “When fixing a bug, add a regression test,” and ask it to remember. Once you see the write in the turn’s memory activity, open a new session in the same project and work on a related issue. Expand memory activity to see what was recalled.

<details>
<summary>View turn activity and skill revision history (synthetic data)</summary>

![Memory reads and writes in a DSH turn](docs/images/turn.png)
![Memory and Skill Manager in DSH](docs/images/manager.png)

</details>

The sidecar uses model calls through DSH and may send conversation and tool context to its configured provider.

## How recall works

**Ranking.** SQLite FTS5 ranks keyword matches with BM25. With embeddings enabled, LiteMem also scans cached vectors for cosine similarity. Reciprocal rank fusion combines the two rankings. If the embedding endpoint is unavailable, keyword search still works. The core needs no chat model.

**Project boundaries.** Use `global` for shared defaults and `repo:<canonical-absolute-path>` for project knowledge. By default, repo searches exclude other projects' preferences. Facts, experiences, and skills can travel across projects, with stricter checks for automatic recall. Set `include_other_scopes: false` on a repo **search** to restrict it to that project and global memory.

<details>
<summary><strong>Index existing memories</strong></summary>

If existing memories lack vectors or you changed embedding models, stop the server and run the commands below with the same environment and database path. The default database is `~/.litemem/litemem.db`. Override it with `LITEMEM_DB_PATH`. See [configuration](src/config.ts).

```sh
npx github:TideDra/LiteMem reindex
npx github:TideDra/LiteMem serve
```

</details>

## Inspect and recover

Use the same database path as your server. Replace `MEMORY_ID` with an ID from the listing.

```sh
npx github:TideDra/LiteMem doctor
npx github:TideDra/LiteMem list --status deleted
npx github:TideDra/LiteMem restore MEMORY_ID --reason "Removed by mistake"
```

Deletion is soft. You can also restore superseded records. With the server running, inspect one record's history at `GET /v1/revisions?memory_id=MEMORY_ID`.

## Evaluation

In one 36-task MemoryBench comparison, DSH passed **35 tasks with LiteMem** and **32 without memory**. All three extra passes came from one billing suite. Summed agent time rose by 10.1%, and sidecar token accounting was incomplete. [See the historical results, per-task data, and limitations](docs/benchmark.md).

## Development

For a new harness adapter, see the [DSH runtime hooks](adapters/dsh/runtime.ts), [Codex event handling](adapters/codex/runtime.ts) and [core API guide](docs/core.md). Registering MCP tools alone cannot observe the agent loop or inject memories between reasoning steps.

```sh
npm ci
npm run typecheck
npm test
```

Explore the [retrieval logic](src/store.ts), [HTTP routes](src/server.ts), and [core tests](test/), or read the [design notes in Chinese](DESIGN.md).

[Contributing](CONTRIBUTING.md) · [Security and privacy](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
