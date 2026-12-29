# Install a LiteMem adapter

[简体中文](setup.zh-CN.md) · [Start the memory service](../README.md#start-the-memory-service) · [Agent-assisted install](#let-your-agent-install-litemem-for-you) · [Unified Config](#unified-config-configtoml) · [Codex CLI](#codex-cli) · [DSH](#dsh)

## Let your agent install LiteMem for you

If you already use an AI agent with shell access (such as DSH or Codex CLI), paste the prompt below and let it handle environment checks, `~/.litemem/config.toml` setup, service startup, and adapter installation:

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

## Unified Config (`config.toml`)

LiteMem uses a single persistent TOML config file shared across Core, DSH, and Codex CLI. By default it lives at `~/.litemem/config.toml` (mode `0600`; override with `LITEMEM_CONFIG_PATH`). The file uses **sparse storage**: only fields you explicitly set are persisted, while omitted fields automatically inherit the latest built-in defaults.

### Essential settings (what most users actually need)

LiteMem exposes 50+ settings for advanced tuning, but almost all of them ship with sensible defaults (and core similarity thresholds self-calibrate online). **For everyday use, you only need to care about the items below:**

| Priority | Setting | When to change it | Default / Recommendation |
| --- | --- | --- | --- |
| **Required** | `embedding.*` (`base_url`, `model`, `api_key` / `api_key_env`, `query_instruction`) | **First-time setup** for hybrid vector search; or set `embedding.enabled = false` for BM25-only mode | Run `litemem config init` to configure interactively; use `api_key = ""` for local unauthenticated servers such as Ollama |
| **Optional** | `reminder.enabled` | You want an extra pre-reply check against recalled memories (DSH-only; adds one model call and brief buffering) | `false`; set to `true` to enable (DSH-only) |
| **Optional** | `recall.mode` (and optional `recall.gate_model`) | You want lower per-turn recall latency or fewer LLM calls (`gate_provider`/`gate_model`/`gate_reasoning_effort` apply to DSH only) | `"session_gate"`; switch to `"heuristic"` (zero-LLM) or assign a faster model in DSH |
| **Optional** | `workspace.read_only_dirs` | You want additional scratch/experiment folders to start read-only by default | `["~/.dsh/temp-workspaces"]` |
| **Optional** | `adapters.codex.consolidator.enabled` | You run **both DSH and Codex against the same Core** and want to avoid duplicate consolidation | `true`; set to `false` on one adapter |
| **Optional** | `server.port` / `storage.db_path` | Port `1940` is already in use or you want the SQLite DB at a custom location | `1940` / `~/.litemem/litemem.db` |

> [!TIP]
> **Leave the remaining 50+ advanced parameters alone unless you are deliberately tuning internals** (retrieval RRF/TopK, D2D calibration, Watcher/Extractor cadence and timeouts, Consolidator guardrails and cooldowns).

Precedence from highest to lowest: **CLI flags / explicit plugin input > `LITEMEM_*` env vars > `[adapters.dsh]` / `[adapters.codex]` per-adapter overrides > common sections in `config.toml` > defaults**. All existing `LITEMEM_*` environment variables remain 100% backward compatible.

### CLI config commands

```sh
# Interactive setup wizard (also supports --non-interactive --preset ollama|openai|bm25)
npx github:TideDra/LiteMem config init

# Inspect effective values and per-field provenance (API keys are always masked)
npx github:TideDra/LiteMem config show

# Get, set, unset (restore default), validate, print path, or edit in $EDITOR
npx github:TideDra/LiteMem config get embedding.model
npx github:TideDra/LiteMem config set reminder.enabled true
npx github:TideDra/LiteMem config set adapters.codex.consolidator.enabled false
npx github:TideDra/LiteMem config unset recall.gate_model
npx github:TideDra/LiteMem config validate
npx github:TideDra/LiteMem config path
npx github:TideDra/LiteMem config edit
```

### Example `~/.litemem/config.toml`

```toml
schema_version = 1

[embedding]
enabled = true
base_url = "http://127.0.0.1:11434/v1"
model = "qwen3-embedding:0.6b"
api_key = ""
query_instruction = "Given a web search query, retrieve relevant passages that answer the query"

# Optional: enable pre-reply review in DSH (default: false)
[reminder]
enabled = true
max_continuations = 2

# Optional per-adapter overrides
[adapters.codex]
idle_exit_ms = 3600000

[adapters.codex.consolidator]
enabled = false
```

- For credentials, prefer `embedding.api_key_env = "OPENAI_API_KEY"` to reference an environment variable dynamically, or set `embedding.api_key` directly (`0600` file permissions; always masked in CLI and HTTP responses). For unauthenticated local endpoints such as Ollama, set `api_key = ""` so an inherited `OPENAI_API_KEY` is never sent.
- When `--with-manager` is installed in DSH, you can also edit `config.toml` visually in the **Settings** tab of the Web Manager, test embedding connectivity, trigger a one-click vector reindex after switching models, and see immediately which fields hot-reload in Core versus require restarting Core, DSH, or Codex.

## Codex CLI

The experimental integration targets the official **0.180.0** interactive TUI on Unix. Use your existing Codex login and model configuration. Use the same `CODEX_HOME` for setup, hook review and daily use. It defaults to `~/.codex`.

1. [Configure embeddings](../README.md#start-the-memory-service) and keep `npx github:TideDra/LiteMem serve` running.
2. In another terminal run `npx github:TideDra/LiteMem setup --harness codex`. Check the embedding result. For a custom service, set `LITEMEM_URL` before setup.
3. Open `codex`. Choose **Review hooks** if prompted or run `/hooks`. This version registers ten events with the same Node command. Verify the command against your installation before trusting it. Setup cannot grant trust. Review changed commands again after an upgrade.
4. Start a fresh session by running `codex` in your project. Continue to use this command for everyday work.

To check the write path, ask Codex to remember a durable preference with `trigger_memory_update`. **`completed` means the extraction finished.** Inspect `createdIds` and `updatedIds` to see which records changed. If both are empty, the extractor created or updated nothing. It may have found an existing rule. In a fresh session in the same project, ask Codex to verify the content with `memory_search`.

### When background tasks run

A trusted `SessionStart` hook starts a local LiteMem worker on demand. Sessions in the same Codex home normally share it. After an unexpected exit, a subsequent session hook can restart the worker. Once no watched threads or tasks remain, it exits after an hour of inactivity by default. Set `LITEMEM_CODEX_IDLE_MS` to adjust this delay in milliseconds. The worker also exits when the App Server disconnects or the adapter is uninstalled. Keep the memory service running independently. The worker manages Codex sessions and model calls, while `serve` provides storage and retrieval.

The default interactive `codex` command can use the official local App Server daemon. The worker checks that the daemon has the current parent thread loaded. When the parent is verified, `UserPromptSubmit` defaults to a read-only single-shot **Session Recall Gate** Prediction Fork (zero tools allowed, strict JSON + candidate whitelist, fail-closed; configurable via `recall.mode = "heuristic"` or `"off"`). If the worker cannot verify that parent, LiteMem automatically retains Bootstrap, zero-LLM heuristic recall (`/v1/recall`), and explicit reads. The Session Recall Gate, Watcher, `trigger_memory_update`, automatic extraction, and consolidation require a verified parent. Pre-reply **Reminder** remains DSH-only and is not run on Codex.

- `codex exec` is non-interactive. `codex --no-daemon` uses an embedded server. A named Codex profile (`codex --profile NAME`) or launch-specific overrides may also select an embedded server. Do not count on Forks in these modes, even if another terminal has a running daemon.
- LiteMem’s `setup --harness codex --profile PATH` chooses a Codex home directory for installation. Set `CODEX_HOME` to that directory when using Codex. The CLI’s own `--profile NAME` selects named configuration.
- Closing the TUI can leave the thread loaded. Codex may send `SessionEnd` later, and the thread may unload before final extraction starts. Use `trigger_memory_update` during the conversation and check its result when a write needs confirmation.
- If the worker disconnects during startup or prompt submission, LiteMem tries to read Bootstrap or Fast Recall directly from Core. It does not replay write requests.

### What changes in Codex

- Setup adds command hooks to `hooks.json` and a dedicated stdio MCP server named `litemem` to `config.toml`. It stages a versioned runtime under `$CODEX_HOME/litemem/runtime/`, tracks the installation in `litemem/install.json` and backs up changed files under `litemem/backup-*`. Protect this directory as you would the original configuration. Resolve a conflicting `mcp_servers.litemem` entry before retrying.
- Each background task creates a temporary Prediction Fork of a live parent thread (including `session_gate` prompt filtering, Watcher, incremental extraction, and consolidation). This uses your existing Codex login and model configuration. No separate sidecar API key is needed. The provider can receive conversation and tool context. Forks consume additional tokens and prompt cache hits are not guaranteed. Codex does not use Parallel Shadow and ignores DSH-only `recall.gate_provider` / `recall.gate_model` / `recall.gate_reasoning_effort` and `reminder.*` settings.
- If a tool result is missing or a shell exit status needs checking, `PreModelRequest` signals the worker to look it up. The worker can retry a missing result once at the next sampling request in the same turn. Only a later synchronous tool hook can deliver the Watcher’s findings. A short turn may end before delivery. LiteMem discards late results without requesting another turn.
- Pending extraction data and consolidation status default to the isolated directory `$CODEX_HOME/litemem/state/` (common `[consolidator].state_path` is ignored; only explicit `[adapters.codex.consolidator].state_path` or `LITEMEM_CONSOLIDATOR_STATE_PATH` overrides it, and `""` disables persistence). Protect that directory even after uninstall. The Codex and DSH adapters keep their own consolidation counters, and Codex's `GlobalConsolidator` also reports merge/skip outcomes to Core's `/v1/calibration/d2d-feedback` endpoint for online D2D threshold calibration. If both use the same Core, disable consolidation on one side via `[adapters.codex.consolidator] enabled = false` in `~/.litemem/config.toml` (or `LITEMEM_AUTO_CONSOLIDATION=false`). You can also tune the worker idle exit delay via `[adapters.codex] idle_exit_ms` or `LITEMEM_CODEX_IDLE_MS`. Codex always runs in `fork` sidecar mode.
- The installer's MCP `env_vars` allowlist forwards `CODEX_HOME`, `DSH_HOME`, `LITEMEM_CONFIG_PATH`, `LITEMEM_URL`, `LITEMEM_HOST`, `LITEMEM_PORT`, `LITEMEM_READ_ONLY_DIRS`, `LITEMEM_SESSION_SEARCH_ENABLED`, `LITEMEM_SKILL_ASSETS_DIR`, `XDG_CACHE_HOME`, and `XDG_DATA_HOME` automatically.
- When resuming, LiteMem looks for previously delivered memories after the latest compaction. An unreadable, ambiguous or oversized transcript can lead to repeated recall. The lookup reads at most the configured `LITEMEM_MAX_BODY_BYTES` budget.
- `session_search` reads local history and builds a separate SQLite cache under `$XDG_CACHE_HOME/litemem/codex/` (default `~/.cache/litemem/codex/`). When connected to the local daemon, the adapter uses the App Server’s thread list and requests current-account filtering for ChatGPT. Local file discovery without a socket is scoped to `CODEX_HOME`. Keep separate homes for separate accounts in that mode. History IDs look like `codex:<threadId>`. Embeddings may send redacted history excerpts to the configured endpoint. Redaction cannot identify every secret.

### Tool permissions and failure behavior

Forks inherit the parent’s permissions. Setup configures automatic approval for the LiteMem MCP tools. The gateway checks the caller's role on execution. The main thread may request extraction, the Watcher may only search and read, and authorized extractor and consolidator tasks perform mutations under a writer lease. Do not also attach the unrestricted [core MCP server](core.md#access-the-core-over-mcp) to this profile.

Review your existing shell, network and MCP permissions first. LiteMem uses `PreToolUse` to deny unrelated tools to background tasks. These hooks provide no additional sandbox isolation. An untrusted hook may be skipped and an empty successful response can allow a call. Conversely, `onFailure: "block"` can block a matching main-thread command when a hook crashes, times out or emits invalid JSON. If regular tools stop working, check `/hooks`, the installed runtime and Node.js path. Reinstall or uninstall the integration before resuming work.

### Uninstall from Codex

Close the interactive sessions using this installation and use the same Codex home as setup.

```sh
npx github:TideDra/LiteMem setup --harness codex --uninstall
```

This removes LiteMem's managed hooks and MCP configuration. Restart Codex. The memory database, history cache, runtime files and backups remain on disk.

## DSH

Start DSH once to initialize its profile. Follow the quickstart to launch LiteMem with your embedding settings. In another terminal, install the proactive memory adapter into the DSH Web profile.

```sh
npx github:TideDra/LiteMem setup
```

Restart DSH to load the new bundle. The `--with-manager` option is exclusive to DSH and adds the web manager. To select a different profile, pass the directory containing its `package.json`.

```sh
npx github:TideDra/LiteMem setup --profile "$HOME/.dsh/profiles/web" --with-manager
```

### Session memory mode

The badge beside the session title on the left of the DSH Web header shows **Memory · Read-only** or **Memory · Read/write**. Click the badge for details. Sessions under `$DSH_HOME/temp-workspaces` (normally `~/.dsh/temp-workspaces`) start with memory reads enabled and automatic extraction and `trigger_memory_update` disabled.

Click **Enable writes for this session** to start extraction at the current message boundary. Temporary workspaces retain global scope. The choice survives page refreshes while the session is active. Once DSH releases the session or restarts, directory defaults apply again. This setting governs session extraction. Manual edits and deletions remain available.

### Review before sending

DSH leaves **Reminder** off by default. Enable it with `reminder.enabled = true` in `~/.litemem/config.toml` (or `LITEMEM_REMINDER_ENABLED=true`) if you want an extra pre-reply check. When enabled and the main conversation contains a memory, skill summary or successful memory read, LiteMem buffers the model's output. Streaming resumes as soon as a tool call begins. For a final reply, LiteMem forks the current request and asks the same model to check the work and the draft against those memories. Reminder uses the main conversation even when the Watcher uses Shadow. Each review adds one model call and delays display.

An approved reply appears unchanged. If the reviewer identifies a gap, LiteMem discards the draft and adds a short suggestion to the main conversation as plugin context. The agent can run more tools in the same turn and submit a revised reply for review. A timeout, error or invalid decision releases the original reply. Cancelling the turn discards the pending reply.

Reminder registers `submit_reply_review` as an initial tool when enabled, so the main request and the review fork share the exact same tool list and prompt prefix across all providers and models without relying on incremental tool support. Direct calls from the main agent or other forks are hard-denied; LiteMem only reads the tool arguments returned by the private review fork.

Reminder respects the host’s tool settings. If the provider enables hosted search, the reviewer can search and then submit its decision in the same generation. Search queries may reach external services. LiteMem does not execute local tool requests from the reviewer.

If the tool is absent from the request or the model replies with plain text instead of calling the tool, Reminder also accepts a plain JSON decision. LiteMem validates all decisions locally.

Set these variables when starting DSH. Plugin settings take precedence. Once the continuation limit is reached, further replies in that turn go through without review.

| DSH environment variable | Plugin setting | Default | Effect |
| --- | --- | --- | --- |
| `LITEMEM_REMINDER_ENABLED` | `enableReminder` | `false` | Set to `true` to enable pre-reply review (buffers final reply before streaming) |
| `LITEMEM_REMINDER_TIMEOUT_MS` | `reminderTimeoutMs` | `25000` | Maximum wait in milliseconds per review |
| `LITEMEM_REMINDER_MAX_CONTINUATIONS` | `reminderMaxContinuations` | `2` | Maximum corrections per user turn. Set to `0` to skip review |

### What changes in DSH

- The default profile is `$DSH_HOME/profiles/web`, falling back to `~/.dsh/profiles/web`. Setup checks that `package.json` contains an array at `dsh.profile.bundles`.
- Setup copies the plugins and their shared TypeScript sources into a versioned directory under the profile's `.litemem/`. The plugins continue to load after the npx cache is cleared.
- It links the selected plugins into `node_modules/@local/`, adds matching `link:` dependencies and appends missing bundle names. The adapter is `@local/dsh-litemem-memory`. The optional manager is `@local/dsh-litemem-manager`.
- Before editing the manifest, setup saves its exact contents to a private backup under `.litemem/` and prints the path. Repeating setup with the same files keeps the manifest intact. An existing manual installation is left untouched and reported as a conflict.

### Web Manager Settings tab

When `@local/dsh-litemem-manager` is installed via `--with-manager`, the manager panel includes a **Settings** tab:

- **Standard settings**: Embedding service (with **Test Connection** and a one-click **Rebuild Vector Index Now** banner when the embedding model changes), Recall Gate, Reminder, Sidecar, read-only workspace directory list editor, Session Search, Consolidator, Server & Storage, and collapsible **Per-Adapter Overrides (DSH / Codex)**.
- **Advanced tuning (collapsed by default)**: Bootstrap budgets, RRF/BM25/vector weights, Conflict Guard & D2D calibration mode, heuristic Recall thresholds, Watcher/Extractor cadence and timeouts, Consolidator guardrails & cooldowns, and Client timeouts.
- **Provenance & secret safety**: Fields overridden by environment variables display an explicit env badge; customized fields provide a per-field **Reset** action (`unset`) to keep `config.toml` sparse; saved direct API keys are always masked (leaving the input blank preserves the existing key, and an explicit clear button removes it); after saving, the UI clearly reports Core hot-reloaded fields and any processes (Core / DSH / Codex) that need a restart.

### Service check

Setup checks `LITEMEM_URL` first, then falls back to `server.url` (or `server.host` + `server.port`) from `~/.litemem/config.toml` (default `http://127.0.0.1:1940`). It requests `/v1/health`, then sends the synthetic text `LiteMem setup` to `/v1/embed` in query mode. This can incur a provider request. Setup never stores provider credentials or writes a memory. When using a custom service address, configure `server.url` in `config.toml` or provide the same `LITEMEM_URL` to DSH and setup.

Pass `--json` to inspect `service.status`. The command exits successfully if the plugin installation succeeded, even when the service needs attention.

| Status | Meaning |
| --- | --- |
| `ready` | The service generated a query vector. The report includes the model and vector dimension. |
| `unavailable` | Check that the service is running at the configured address. |
| `disabled` | Restart the service with embeddings enabled. |
| `embedding_failed` | Check the service's model, provider URL, credentials and timeout. |

### Roll back DSH

Stop DSH before editing the profile. If you have made no other edits since setup, restore the backup as `package.json`. Otherwise merge just the affected entries from the backup into `dependencies` and `dsh.profile.bundles`. Remove only the symlinks created by setup under `node_modules/@local/`. When reverting to an earlier installation, point those links at the previous `link:` paths from the backup. Restart DSH. Keep older copies under `.litemem/` while any profile link or backup still depends on them.
