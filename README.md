<p align="center">
  <img src="docs/litemem.svg" width="100%" alt="LiteMem — Simple, General, Precise">
</p>

<h3 align="center">Your final Agent Memory System.</h3>

<p align="center">
  <strong>Install LiteMem, and assume your agent remembers everything</strong> — every past conversation, requirement, preference, hard-won lesson, and piece of knowledge.<br>
  Powered by <strong>Proactive Dense Memory Recall</strong> over a dead-simple local hybrid search core.
</p>

<p align="center">
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="#why-sparse-memory-recall-is-not-enough">Why Dense Recall</a> ·
  <a href="#simple-retrieval-smart-recall">Simple Core</a> ·
  <a href="#main-agent-fork--parallel-shadow">Fork &amp; Shadow</a> ·
  <a href="#the-full-agentic-memory-lifecycle">Full Lifecycle</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="DESIGN.md">Architecture (中文)</a>
</p>

<p align="center">
  <a href="https://github.com/TideDra/LiteMem/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/TideDra/LiteMem/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-405777"></a>
  <img alt="Node.js 26+" src="https://img.shields.io/badge/Node.js-26%2B-267866">
  <img alt="Local-First SQLite" src="https://img.shields.io/badge/storage-single--file%20SQLite-1d4e68">
</p>

> [!NOTE]
> **LiteMem is experimental.** APIs, configuration, and memory behavior may change between versions. Back up your memory database before upgrading.

---

## Why Sparse Memory Recall Is Not Enough

Traditional agent memory is built on **Sparse Memory Recall**: run one RAG lookup when the user sends a prompt, stuff the top-k chunks into context, and hope for the best.

That worked for single-turn chatbots. **It breaks down on modern autonomous agents.**

Today's agents routinely run **dozens to hundreds of autonomous tool calls** inside a single turn. The clue that actually unlocks a crucial memory — a flaky `SQLITE_BUSY` test error, a build flag pitfall, a forgotten release rule, a library quirk you solved last month — almost never appears in the user's opening sentence. It surfaces at **step 47**. By then, Sparse Memory Recall has already fired its one blind shot and gone silent. Its recall ceiling is fundamentally too low for long-horizon autonomy.

**LiteMem replaces Sparse Recall with Proactive Dense Memory Recall.**

A dedicated **sidecar memory agent** rides alongside your main agent through the entire execution loop. It continuously observes tool outputs, errors, and state transitions, proactively searches memory as new evidence arrives, and injects the exact recollection the main agent needs *before the next reasoning step* — without you ever saying *"remember this"* or *"check how we fixed this last time."*

![Sparse Memory Recall vs. Proactive Dense Memory Recall](docs/images/sparse-vs-dense.svg)

| | Traditional RAG (Sparse Recall) | LiteMem (Proactive Dense Recall) |
| --- | --- | --- |
| **When memory wakes up** | Once, at the user's prompt (Step 0) | Continuously across the entire turn: startup, prompt gate, mid-turn tool steps, and pre-reply check |
| **What triggers recall** | Only words in the initial prompt | Live tool outputs, stack traces, errors, edited files, and unfolding sub-tasks |
| **Where intelligence lives** | Heavy retrieval pipelines (graphs, multi-stage rerankers) guessing from 1 blind query | **Proactive Dense Memory Recall** by a context-aware sidecar agent over a simple hybrid index |
| **Long-horizon ceiling** | Low — blind after Step 0 across 100+ tool calls | High — catches mid-flight clues and verifies constraints before replying |
| **Token economics** | Re-stuffs noisy top-k chunks upfront | **Main Agent Fork** or **Parallel Shadow** keeps KV-cache reuse high and stays silent when nothing helps |
| **Lifecycle coverage** | Store + one-shot query | Recall, pre-reply review, transcript search, incremental learning, self-consolidation, and Skill evolution |

### See Dense Recall catch a clue at mid-turn

You only ask *"Why is CI flaky?"* — nobody mentions SQLite. Halfway through the run, a test fails with `SQLITE_BUSY`. LiteMem's sidecar immediately spots the clue, pulls the fix from an earlier session, and injects it into the **same turn**:

![The Watcher recalls a fix after a tool reports SQLITE_BUSY](docs/images/watcher.gif)

*Scripted demo using the DSH plugin components and synthetic data. [View a still frame](docs/images/turn.png).*

---

## Simple Retrieval, Smart Recall

Most memory systems bet everything on complex retrieval plumbing — external vector databases, knowledge graphs, ontology extractors, and heavy rerankers — while still firing that machinery only once at Step 0.

LiteMem bets the opposite way:

- **Dead-simple retrieval core:** A single local SQLite file (`node:sqlite` + FTS5 BM25 + pre-L2-normalized in-memory `Float32Array` cosine scan fused via RRF `k=60`). Zero Docker containers, zero external services beyond an OpenAI-compatible embedding endpoint, and zero chat LLMs inside the core server.
- **Precision & recall from Proactive Dense Memory Recall:** Instead of trying to make one blind query magical, LiteMem lets a context-aware sidecar memory agent watch what the main agent is actually doing, issue targeted queries when real evidence appears, fetch full multi-step Skills only when needed, and stay completely silent when no memory applies.

| | What this architecture delivers |
| --- | --- |
| **Simple** | One SQLite file, simple hybrid search, zero manual memory hygiene. The agent works; LiteMem watches, recalls, and learns in the background. |
| **General** | No brittle domain-specific recall rules. The same loop surfaces personal preferences, project facts, verified fixes, past conversations, and multi-step Skills across any codebase. |
| **Precise** | Every recall step sees the live trajectory, filters out noise before injection, skips already-shown memories, drops stale results from previous turns, and checks the final draft against recalled rules. |

---

## Main Agent Fork & Parallel Shadow

Running a memory agent frequently sounds expensive — unless you design it around **KV-cache economics** from day one. LiteMem supports two sidecar execution forms so dense recall stays fast and cost-controlled across models and providers without locking you into any single vendor:

| Sidecar Form | How It Works | Why It Controls Token Overhead |
| --- | --- | --- |
| **Main Agent Fork** | Forks directly from the main agent's live request using a **byte-identical prefix** (`systemPrompt`, unified `tools[]`, conversation history, and reasoning effort). | Reuses the main agent's already-warm KV-cache instead of re-prefilling tens of thousands of tokens on every watch or extract call. |
| **Parallel Shadow** | Maintains an independent, strictly **append-only Shadow Memory Agent** per session that receives compact deltas of main-agent progress and tool outcomes. | For models where branching a live thread degrades main-session cache reuse, Parallel Shadow protects the main agent's KV-cache while building its own warm cache independently. |

In [DeepSeek Harness (DSH)](adapters/dsh/), `sidecarMode: "auto"` routes automatically based on cache behavior. In the experimental [Codex CLI adapter](adapters/codex/), background tasks run as temporary **Prediction Forks** over Codex's shared local App Server.

---

## The Full Agentic Memory Lifecycle

LiteMem is built to cover **almost every responsibility an agentic memory system should own** — from instant recall to self-evolving procedural knowledge:

![How the DSH agent loop works with the Watcher and local memory](docs/images/architecture.svg)

1. **Startup Bootstrap & Session Recall Gate**
   Loads pinned preferences and a compact title map when a session begins. On every user prompt, hybrid candidates are screened (via the synchronous single-shot LLM **Session Recall Gate** in both DSH and live App Server Codex sessions, or fast heuristic recall when configured or when Codex runs without a shared App Server) so surface keyword coincidences never pollute your context.
2. **Mid-Turn Read Watcher (Proactive Dense Recall)**
   Triggers on tool errors or configurable step intervals throughout long autonomous loops. A zero-LLM SQLite pre-check (`POST /v1/watch-candidates`) short-circuits immediately when there are no unseen candidates. Relevant memories enter a later step of the **same turn**.
3. **Pre-Reply Reminder *(DSH, opt-in)***
   When enabled and memories are active in the conversation, [Reminder](adapters/dsh/reminder.ts) buffers the final reply before displaying it, forks the latest request, and verifies both the agent's actions and draft against recalled rules. Clean replies pass through unchanged; missed constraints send a short nudge so the agent finishes the work in the same turn. *(Off by default; can be [enabled in DSH settings](docs/setup.md#review-before-sending).)*
4. **Full Past-Conversation Search (`session_search`)**
   Not every detail from an earlier chat gets distilled into a memory card. Built-in hybrid BM25 + semantic transcript search lets the agent search and scroll past local sessions on demand — so nothing you discussed before is truly lost.
5. **Incremental Learning (Write Extractor)**
   Checkpointed background extraction tracks only new conversation since the last boundary, captures verified root causes, durable preferences, and user corrections, and writes safely under serialized **Writer Leases**, **optimistic-lock CAS**, and **Conflict Guard** similarity checks.
6. **Automatic Consolidation & Skill Evolution (Global Consolidator)**
   Periodically runs zero-LLM `doctor` diagnostics paired with **online-calibrated similarity thresholds** to merge near-duplicates, retire cold stale facts (while strictly protecting pinned memories), and **promote recurring experiences into structured Skills** with commands and verification checklists. Long skills appear as compact summaries in search and expand on demand via `memory_get`.
7. **Transparent Control, Auditability & Recovery**
   Soft deletion with full revision snapshots, one-command lossless `restore`, per-session **Read-only / Read-write** toggling in DSH Web (temporary workspaces default to read-only so throwaway runs never pollute long-term memory), and a built-in **Web Memory & Skill Manager**.

### Harness Support

**Proactive Dense Memory Recall requires hooking into the agent's execution loop.** Registering MCP tools alone only gives the model passive tools — it cannot watch mid-turn tool results or inject memories between reasoning steps.

| Capability | [DeepSeek Harness (DSH)](adapters/dsh/) *(Native)* | [Codex CLI](adapters/codex/) *(Experimental, Unix)* | Core HTTP / MCP |
| --- | :---: | :---: | :---: |
| Bootstrap + prompt recall | Session Recall Gate (with custom route overrides) + Bootstrap | Session Recall Gate (single-shot Prediction Fork; heuristic fallback without App Server) + Bootstrap | API / tools |
| Mid-turn Proactive Read Watcher | Fork + Parallel Shadow (`auto`) | Prediction Forks | — |
| Pre-reply Reminder | Built-in (`enableReminder`, DSH-only) | — *(DSH-only)* | — |
| Incremental Write Extractor & Auto-Consolidator (with D2D feedback) | Built-in | Prediction Forks | API / tools |
| Past-conversation `session_search` | Hybrid BM25 + semantic | Local thread cache | — |
| Web Memory & Skill Manager + Read-only toggle | Built-in (`--with-manager`) | — | CLI (`doctor`, `list`, `restore`) |

Both DSH and Codex CLI can share the same local LiteMem service.

---

## Quickstart

Requires **Node.js 26+**, `npm`, `git`, and an OpenAI-compatible embedding endpoint.

### Let your agent install it for you *(Recommended)*

Copy and paste the prompt below to your AI agent (such as DSH or Codex CLI) to have it check your environment, configure `~/.litemem/config.toml`, start the service, and install the adapter:

```text
Please install and configure LiteMem from https://github.com/TideDra/LiteMem:
1. Check my local environment first: Node.js 26+, npm, git, whether 127.0.0.1:1940 is free, and whether local Ollama or an OpenAI-compatible embedding endpoint is already available.
2. Before making changes, briefly confirm two things with me:
   - Which embedding setup to use (default recommendation: local Ollama with qwen3-embedding:0.6b, or my own OpenAI-compatible /v1 URL, model name, and API key env var so hybrid BM25 + vector retrieval is enabled);
   - Which harness to connect (DSH with Web Manager, Codex CLI, or both).
3. Configure `~/.litemem/config.toml` using `npx github:TideDra/LiteMem config init` / `config set`:
   - For unauthenticated local servers such as Ollama, explicitly set `embedding.api_key` to `""`, and set `embedding.query_instruction` when using `qwen3-embedding`;
   - For hosted APIs, prefer `embedding.api_key_env` referencing an environment variable and never print plaintext keys in chat or logs;
   - Keep the service bound strictly to `127.0.0.1`.
4. Start `npx github:TideDra/LiteMem serve` (ask my permission before installing any background daemon/service unit) and verify `/v1/health` and `/v1/embed` are healthy.
5. Install the selected adapter and confirm `Embedding check passed` with the vector dimensions:
   - DSH: `npx github:TideDra/LiteMem setup --with-manager`
   - Codex CLI: `npx github:TideDra/LiteMem setup --harness codex` (if installing both DSH and Codex against the same Core, also run `npx github:TideDra/LiteMem config set adapters.codex.consolidator.enabled false` to avoid duplicate consolidation)
6. Report back with the service status, embedding model and dimensions, backup file paths, and the final manual step I need to take (restart DSH, or review and trust the hooks myself in Codex `/hooks` — do not bypass or edit hook trust on my behalf).
```

> Prefer installing step by step? The manual quickstart below uses local **Ollama** with `qwen3-embedding:0.6b` so hybrid retrieval (BM25 + dense vectors) works out of the box.

### Start the memory service

Start the service once and leave it running. BM25 matches exact identifiers like `SQLITE_BUSY`; embeddings connect *"workers competing for the same data"* with *"give each test worker its own database."* LiteMem fuses both with Reciprocal Rank Fusion (RRF).

LiteMem persists configuration in `~/.litemem/config.toml` so Core, DSH, and Codex share one source of truth (all existing `LITEMEM_*` environment variables continue to work and take precedence):

```sh
ollama pull qwen3-embedding:0.6b
npx github:TideDra/LiteMem config init --non-interactive --preset ollama
npx github:TideDra/LiteMem config set embedding.query_instruction 'Given a web search query, retrieve relevant passages that answer the query'
npx github:TideDra/LiteMem serve
```

You can also run `npx github:TideDra/LiteMem config init` for the interactive wizard, or edit settings visually in the DSH Web Manager **Settings** tab (including connection tests and one-click vector reindexing). See the [Unified Config & CLI `config` guide](docs/setup.md#unified-config-configtoml).

*For unauthenticated local servers like Ollama, `api_key = ""` (or `LITEMEM_EMBEDDING_API_KEY=''`) prevents forwarding an inherited `OPENAI_API_KEY`.*

> [!IMPORTANT]
> Keep the service bound to loopback (`127.0.0.1`). The HTTP API has no built-in authentication — anyone who can reach the port can read and modify memories. Scopes guide retrieval and do not enforce access control. The embedding endpoint receives memory text, search queries, and redacted history excerpts.

### Connect your agent harness

#### Option A — DeepSeek Harness (DSH) *(First-Class Native Integration)*

Configure a chat model in DSH and start DSH Web once to initialize its profile. With the memory service running, install the proactive memory adapter and Web Manager in a second terminal:

```sh
npx github:TideDra/LiteMem setup --with-manager
```

Setup backs up your DSH profile before editing it and runs a live embedding check against the running service. Confirm `Embedding check passed` and the vector dimension, then restart DSH. See [custom profiles, Reminder settings, and rollback](docs/setup.md#dsh).

**Try it in DSH Web:** Tell your agent a lasting rule (for example, *"When fixing a bug, always add a regression test"*) and ask it to remember. Once you see the write in the turn's memory activity, open a fresh session in the same repository and work on a related bug — expand memory activity to watch LiteMem recall and enforce it automatically.

<details>
<summary><strong>View DSH turn memory activity &amp; Web Skill Manager (synthetic data)</strong></summary>

![Memory reads and writes in a DSH turn](docs/images/turn.png)
![Memory and Skill Manager in DSH](docs/images/manager.png)

</details>

#### Option B — Codex CLI *(Experimental, Unix)*

Targets the official **Codex CLI 0.180.0** interactive TUI on Unix with your existing login and model configuration. With the memory service running, install the adapter in a second terminal:

```sh
npx github:TideDra/LiteMem setup --harness codex
```

Open `codex`, review the LiteMem commands in `/hooks`, and trust them if they match your installation. Then start a fresh session in your project — **your daily command stays unchanged:**

```sh
codex
```

On interactive sessions backed by Codex's shared local App Server, `SessionStart` launches or reuses a local LiteMem worker that runs the Session Recall Gate, Watcher, incremental extractor, and consolidator (including online D2D calibration feedback to Core) via temporary **Prediction Forks**. If the shared App Server cannot verify the active thread, LiteMem gracefully falls back to Bootstrap, zero-LLM heuristic recall, and explicit reads. Pre-reply **Reminder** and Parallel Shadow remain DSH-only. See [supported sessions, hook permissions, and uninstall](docs/setup.md#codex-cli).

---

## Retrieval, Scopes & Recovery

**Simple hybrid ranking.** SQLite FTS5 ranks tokenized identifiers (preserving exact symbols while splitting `camelCase`, `snake_case`, `kebab-case`, and CJK 2-grams) with BM25. With embeddings enabled, LiteMem scans pre-normalized in-memory `Float32Array` vectors for exact cosine similarity and fuses both rankings via RRF (`k=60`). If the embedding endpoint goes offline, keyword search continues working seamlessly.

**Project boundaries.** Shared defaults live in `global`; repository knowledge lives in `repo:<canonical-absolute-path>` (git worktrees share their main repository's scope automatically). Repo queries strictly isolate other repositories' `preference` records while allowing `experience`, `fact`, and `skill` memories to transfer across projects under stricter relevance checks (pass `include_other_scopes: false` on a repo search to stay strictly within `global` + current repo).

<details>
<summary><strong>Reindex vectors after changing embedding models</strong></summary>

When switching models in the DSH Web Manager **Settings** tab, click **Rebuild Vector Index Now** in the top banner to reindex live without restarting Core. You can also run `reindex` from the CLI (which reads `~/.litemem/config.toml` and `LITEMEM_*` env vars):

```sh
npx github:TideDra/LiteMem reindex
npx github:TideDra/LiteMem serve
```

</details>

**Inspect, diagnose, and recover.** Deletion is always soft, superseded memories keep full snapshots, and every edit is auditable (`GET /v1/revisions?memory_id=MEMORY_ID` while the server is running):

```sh
npx github:TideDra/LiteMem doctor
npx github:TideDra/LiteMem list --status deleted
npx github:TideDra/LiteMem restore MEMORY_ID --reason "Removed by mistake"
```

---

## Development

Building an adapter for another agent harness? Start with the [DSH runtime hooks](adapters/dsh/runtime.ts), [Codex event handling](adapters/codex/runtime.ts), and the [Core HTTP & MCP API guide](docs/core.md).

```sh
npm ci
npm run typecheck
npm test
```

Explore [hybrid retrieval](src/store.ts), [HTTP routes](src/server.ts), [core tests](test/), or the full [architecture design notes (中文)](DESIGN.md).

[Contributing](CONTRIBUTING.md) · [Security & Privacy](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
