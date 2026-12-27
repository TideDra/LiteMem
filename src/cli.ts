#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { runMcpStdio } from "./mcp-stdio.ts";
import { startHttpServer } from "./server.ts";
import { installCodex, CODEX_TRUST_NOTICE } from "../adapters/codex/setup.ts";
import { checkService, runtimeFiles, setupDsh } from "./setup.ts";
import { MemoryStore } from "./store.ts";
import type { MemoryKind, MemoryStatus, PartialLiteMemConfig } from "./types.ts";

const HELP_TEXT = `LiteMem — Minimal local-first personal memory service

Usage:
  litemem <command> [options]

Commands:
  setup       Install the DSH or Codex adapter and check embeddings
  serve       Start local HTTP + Streamable HTTP MCP server (default 127.0.0.1:1940)
  mcp-stdio   Run MCP over stdio (local SQLite or --url HTTP proxy)
  reindex     Rebuild FTS5 and vector embedding indexes for active memories
  stats       Show database statistics
  list        List or search memories with pagination
  doctor      Run zero-LLM memory health & consolidation diagnostics
  restore     Restore a deleted or superseded memory back to active

Common Options:
  --db <path>                SQLite database path (env: LITEMEM_DB_PATH)
  --embedding-url <url>      OpenAI-compatible /v1 base URL (env: LITEMEM_EMBEDDING_URL)
  --embedding-model <model>  Embedding model name (env: LITEMEM_EMBEDDING_MODEL)
  --embedding-key <key>      Embedding API key (env: LITEMEM_EMBEDDING_API_KEY)
  --no-embedding             Disable embedding calls (bm25_only mode)
  -h, --help                 Show this help

Command-Specific Options:
  setup:
    --harness <dsh|codex>    Target harness (default dsh)
    --profile <directory>    DSH profile or CODEX_HOME for the selected harness
    --with-manager           Install the DSH Web memory manager (DSH only)
    --uninstall              Remove LiteMem entries from the Codex configuration
    --json                   Output raw JSON, including service status (env: LITEMEM_URL)

  serve:
    --host <host>            Bind host (default 127.0.0.1, env: LITEMEM_HOST)
    --port <port>            Bind port (default 1940, env: LITEMEM_PORT)

  mcp-stdio:
    --url <http-mcp-url>     Proxy stdio MCP to a running HTTP /mcp endpoint

  reindex:
    --force                  Re-embed all active memories even if hash/model match
    --fts-only               Rebuild only FTS5 index without calling embeddings

  stats:
    --json                   Output raw JSON

  list:
    --scope <scope>          Filter by scope ('global' or 'repo:<canonical>')
    --kind <kind>            Filter by kind ('preference' | 'experience' | 'fact' | 'skill')
    --status <status>        Filter by status ('active' | 'superseded' | 'deleted')
    --query <text>           Hybrid search query instead of chronological listing
    --limit <n>              Page size (default 20)
    --offset <n>             Pagination offset (default 0)
    --json                   Output raw JSON

  doctor:
    --stale-fact-days <n>    Override cold stale fact age threshold in days (default 90)
    --json                   Output raw JSON

  restore <id>:
    --reason <text>          Optional audit reason (stored with "restore:" prefix)
    --json                   Output raw JSON
`;

function buildConfigOverrides(values: Record<string, string | boolean | undefined>): PartialLiteMemConfig {
  const overrides: PartialLiteMemConfig = {};
  if (typeof values.db === "string") overrides.dbPath = values.db;
  if (typeof values.host === "string") overrides.host = values.host;
  if (typeof values.port === "string") {
    const parsed = Number.parseInt(values.port, 10);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error(`Invalid --port value: ${values.port}`);
    }
    overrides.port = parsed;
  }

  const emb: PartialLiteMemConfig["embedding"] = {};
  if (typeof values["embedding-url"] === "string") emb.baseUrl = values["embedding-url"];
  if (typeof values["embedding-model"] === "string") emb.model = values["embedding-model"];
  if (typeof values["embedding-key"] === "string") emb.apiKey = values["embedding-key"];
  if (values["no-embedding"] === true) emb.enabled = false;
  if (Object.keys(emb).length > 0) {
    overrides.embedding = emb;
  }
  return overrides;
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const first = argv[0];
  if (!first || first === "-h" || first === "--help" || first === "help") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const command = first;
  const rest = argv.slice(1);

  const { values, positionals } = parseArgs({
    args: rest,
    strict: true,
    allowPositionals: command === "restore",
    options: {
      profile: { type: "string" },
      harness: { type: "string" },
      uninstall: { type: "boolean" },
      "with-manager": { type: "boolean" },
      db: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      url: { type: "string" },
      "embedding-url": { type: "string" },
      "embedding-model": { type: "string" },
      "embedding-key": { type: "string" },
      "no-embedding": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "fts-only": { type: "boolean", default: false },
      scope: { type: "string" },
      kind: { type: "string" },
      status: { type: "string" },
      query: { type: "string" },
      limit: { type: "string" },
      offset: { type: "string" },
      reason: { type: "string" },
      "stale-fact-days": { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const configOverrides = buildConfigOverrides(values);

  switch (command) {
    case "setup": {
      const target = values.harness ?? "dsh";
      if (target !== "codex" && target !== "dsh") throw new Error("Unknown harness: " + target);
      if (values.uninstall && target !== "codex") throw new Error("--uninstall requires --harness codex");
      if (target === "codex" && values["with-manager"]) throw new Error("--with-manager is only available for DSH");
      const codex = target === "codex"
        ? installCodex({ profile: values.profile, uninstall: values.uninstall }, runtimeFiles(true))
        : undefined;
      const result = codex
        ? { ...codex, serviceUrl: undefined, service: values.uninstall ? {status: "skipped"} as const : await checkService(codex.serviceUrl) }
        : await setupDsh({ profile: values.profile, withManager: values["with-manager"] });
      if (values.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        const { profile, changed, plugins, backup, service } = result;
        console.log(`${target === "codex" ? "Codex" : "DSH"} profile ${profile} (${changed ? "updated" : "unchanged"})`);
        if (values.uninstall) {
          console.log("LiteMem removed from Codex configuration. Restart Codex.");
          return 0;
        }
        console.log(`Plugins: ${plugins.join(", ")}`);
        if (backup) console.log(`Original manifest: ${backup}`);
        if (service.status === "ready") {
          console.log(`Embedding check passed: ${service.model} (${service.dims} dimensions)`);
        } else if (service.status === "unavailable") {
          console.warn("LiteMem is unavailable. Start the service with serve and check LITEMEM_URL.");
        } else {
          console.warn(`Embedding check: ${service.status}. Verify the running service's embedding configuration.`);
        }
        if (target === "codex") {
          console.log(CODEX_TRUST_NOTICE);
          console.log("Start codex normally. Prediction Forks use the shared local Codex App Server.");
        } else if (changed) console.log("Restart DSH to load the plugins.");
      }
      return 0;
    }

    case "serve": {
      const store = new MemoryStore({
        config: configOverrides,
        onWarning: (msg) => process.stderr.write(`[litemem] WARN: ${msg}\n`),
      });
      const started = await startHttpServer(store);
      process.stderr.write(
        `[litemem] listening on ${started.url} (db=${store.config.dbPath}, active=${store.health().active_memories}, vectors=${store.vectorCache.size})\n`,
      );

      await new Promise<void>((resolve) => {
        const shutdown = async (): Promise<void> => {
          process.stderr.write("[litemem] shutting down...\n");
          try {
            await started.close();
          } finally {
            store.close();
            resolve();
          }
        };
        process.once("SIGINT", () => void shutdown());
        process.once("SIGTERM", () => void shutdown());
      });
      return 0;
    }

    case "mcp-stdio": {
      if (typeof values.url === "string" && values.url.trim().length > 0) {
        await runMcpStdio({ proxyUrl: values.url.trim() });
        return 0;
      }
      const store = new MemoryStore({
        config: configOverrides,
        onWarning: (msg) => process.stderr.write(`[litemem] WARN: ${msg}\n`),
      });
      try {
        await runMcpStdio({ store });
      } finally {
        store.close();
      }
      return 0;
    }

    case "reindex": {
      const store = new MemoryStore({
        config: configOverrides,
        onWarning: (msg) => process.stderr.write(`[litemem] WARN: ${msg}\n`),
      });
      try {
        const result = await store.reindex({
          force: values.force,
          fts_only: values["fts-only"],
        });
        if (values.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          process.stdout.write(
            `Reindex complete (${result.mode}):\n` +
              `  FTS5 indexed:        ${result.fts_indexed}\n` +
              `  Embeddings updated:  ${result.embeddings_updated}\n` +
              `  Embeddings skipped:  ${result.embeddings_skipped}\n` +
              `  Embeddings failed:   ${result.embeddings_failed}\n` +
              `  Vector cache size:   ${result.vector_cache_size}\n`,
          );
        }
      } finally {
        store.close();
      }
      return 0;
    }

    case "stats": {
      const store = new MemoryStore({ config: configOverrides });
      try {
        const stats = store.stats();
        if (values.json) {
          process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
        } else {
          const cal = stats.d2d_calibration;
          const calLine = cal
            ? `  D2D calibration:   mode=${cal.mode} source=${cal.source} (${cal.model}/${cal.dim}d) ` +
              `effective={cg=${cal.effective_thresholds.conflict_guard}, nd=${cal.effective_thresholds.near_duplicate}, ` +
              `sp=${cal.effective_thresholds.skill_promote}, sa=${cal.effective_thresholds.skill_absorb}} ` +
              `events=${cal.total_events} refits=${cal.refit_count}\n`
            : "";
          process.stdout.write(
            `LiteMem Stats:\n` +
              `  DB path:           ${stats.db_path}\n` +
              `  DB size:           ${stats.db_size_bytes} bytes\n` +
              `  Total memories:    ${stats.total_memories}\n` +
              `  By status:         ${JSON.stringify(stats.by_status)}\n` +
              `  Active by kind:    ${JSON.stringify(stats.by_kind)}\n` +
              `  Active by scope:   ${JSON.stringify(stats.by_scope)}\n` +
              `  Active embeddings: ${stats.active_embeddings}\n` +
              `  Embedding models:  ${JSON.stringify(stats.embedding_models)}\n` +
              `  Revisions:         ${stats.revisions_count}\n` +
              calLine,
          );
        }
      } finally {
        store.close();
      }
      return 0;
    }

    case "list": {
      const store = new MemoryStore({
        config: configOverrides,
        onWarning: (msg) => process.stderr.write(`[litemem] WARN: ${msg}\n`),
      });
      try {
        const limit = values.limit ? Number.parseInt(values.limit, 10) : 20;
        const offset = values.offset ? Number.parseInt(values.offset, 10) : 0;
        const listRes = await store.list({
          scope: values.scope,
          kind: values.kind as MemoryKind | undefined,
          status: values.status as MemoryStatus | undefined,
          query: values.query,
          limit: Number.isFinite(limit) ? limit : 20,
          offset: Number.isFinite(offset) ? offset : 0,
        });
        if (values.json) {
          process.stdout.write(`${JSON.stringify(listRes, null, 2)}\n`);
        } else {
          process.stdout.write(
            `Showing ${listRes.items.length} of ${listRes.total} memories (offset=${listRes.offset}, limit=${listRes.limit}):\n`,
          );
          for (const item of listRes.items) {
            const pin = item.pinned ? " [pinned]" : "";
            process.stdout.write(
              `  ${item.id}  [${item.kind}] [${item.scope}]${pin} ${item.title}\n`,
            );
          }
        }
      } finally {
        store.close();
      }
      return 0;
    }

    case "doctor": {
      let staleFactDays: number | undefined;
      if (typeof values["stale-fact-days"] === "string") {
        const parsed = Number.parseFloat(values["stale-fact-days"]);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid --stale-fact-days value: ${values["stale-fact-days"]}`);
        }
        staleFactDays = parsed;
      }
      const store = new MemoryStore({
        config: configOverrides,
        onWarning: (msg) => process.stderr.write(`[litemem] WARN: ${msg}\n`),
      });
      try {
        const report = await store.doctor(
          staleFactDays !== undefined ? { stale_fact_days: staleFactDays } : {},
        );
        if (values.json) {
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        } else {
          const s = report.summary;
          const cal = report.d2d_calibration;
          const calLine = cal
            ? `  D2D calibration:          mode=${cal.mode} source=${cal.source} ` +
              `(cg=${cal.effective_thresholds.conflict_guard}, nd=${cal.effective_thresholds.near_duplicate}, ` +
              `sp=${cal.effective_thresholds.skill_promote}, sa=${cal.effective_thresholds.skill_absorb})\n`
            : "";
          process.stdout.write(
            `LiteMem Doctor:\n` +
              `  Active memories:          ${s.total_active} (${JSON.stringify(s.by_kind)})\n` +
              `  Pinned count:             ${s.pinned_count} (pref tokens: ${s.pinned_preference_tokens}/${s.bootstrap_max_tokens})\n` +
              `  Recall hits / never hit:  ${s.total_recall_hits} / ${s.never_recalled_count}\n` +
              `  Near-duplicate clusters:  ${report.near_duplicate_clusters.length}\n` +
              `  Skill promotion clusters: ${report.skill_promotion_clusters.length}\n` +
              `  Dead path candidates:     ${report.dead_path_candidates.length}\n` +
              `  Cold stale facts (>${report.stale_fact_days}d): ${report.cold_stale_facts.length}\n` +
              `  Needs consolidation:      ${report.needs_consolidation ? "yes" : "no"}\n` +
              calLine,
          );
        }
      } finally {
        store.close();
      }
      return 0;
    }

    case "restore": {
      const targetId = positionals[0]?.trim() ?? "";
      if (positionals.length !== 1 || targetId.length === 0) {
        process.stderr.write("Usage: litemem restore <id> [--reason <text>] [--json]\n");
        return 1;
      }
      const store = new MemoryStore({
        config: configOverrides,
        onWarning: (msg) => process.stderr.write(`[litemem] WARN: ${msg}\n`),
      });
      try {
        const result = await store.restore({
          id: targetId,
          reason: typeof values.reason === "string" ? values.reason : undefined,
        });
        if (values.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          process.stdout.write(
            `Restored memory ${result.memory.id} [${result.memory.kind}] [${result.memory.scope}] "${result.memory.title}" (revision=${result.revision_id})\n`,
          );
        }
      } finally {
        store.close();
      }
      return 0;
    }

    default: {
      process.stderr.write(`Unknown command: ${command}\n\n${HELP_TEXT}`);
      return 1;
    }
  }
}

// Run when invoked directly as CLI entrypoint (handles relative paths and symlinks)
function isInvokedDirectly(): boolean {
  const entry = process.argv[1];
  if (typeof entry !== "string" || entry.length === 0) return false;
  try {
    return pathToFileURL(fs.realpathSync(entry)).href === import.meta.url;
  } catch {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  }
}

if (isInvokedDirectly()) {
  runCli()
    .then((code) => {
      if (code !== 0) process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`[litemem] ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
