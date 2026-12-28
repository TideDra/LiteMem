#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { installCodex, CODEX_TRUST_NOTICE } from "../adapters/codex/setup.ts";
import { buildEffectiveConfigSnapshot } from "./config.ts";
import {
  computeChangeEffects,
  ConfigParseError,
  ConfigValidationError,
  getConfigFieldDescriptor,
  getConfigValueByPath,
  loadConfigFile,
  maskConfigFile,
  maskSecret,
  parseConfigValueForPath,
  patchConfigFile,
  readActualConfigFile,
  resolveClientServerUrl,
  resolveConfigPath,
  resolveEffectiveAdapterConfig,
  resolveEmbeddingApiKey,
  validateConfigFileObject,
} from "./config-file.ts";
import { formatQueryForEmbedding, OpenAIEmbeddingClient } from "./embedding.ts";
import { runMcpStdio } from "./mcp-stdio.ts";
import { startHttpServer } from "./server.ts";
import { checkService, runtimeFiles, setupDsh } from "./setup.ts";
import { MemoryStore } from "./store.ts";
import type {
  ConfigFieldSource,
  ConfigRestartTarget,
  EmbeddingConfigFileSection,
  MemoryKind,
  MemoryStatus,
  PartialLiteMemConfig,
} from "./types.ts";

const HELP_TEXT = `LiteMem — Minimal local-first personal memory service

Usage:
  litemem <command> [options]

Commands:
  config      Manage unified ~/.litemem/config.toml (init|show|get|set|unset|validate|path|edit)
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

  config <subcommand>:
    init                     Interactive or --non-interactive config wizard (--preset ollama|openai|bm25)
    show                     Show effective or --file config with source provenance (secrets masked)
    get <dot.path>           Get a single effective value and its source
    set <dot.path> <value>   Validate and atomically save a config value
    unset <dot.path>         Remove an override from config.toml (revert to default)
    validate                 Validate config.toml TOML syntax and schema
    path                     Print the active config.toml path
    edit                     Open config.toml in $VISUAL/$EDITOR and validate on exit
`;

const CONFIG_HELP_TEXT = `LiteMem Config — Manage ~/.litemem/config.toml

Usage:
  litemem config <subcommand> [options]

Subcommands:
  init       Initialize or update config.toml via wizard or flags
             Options: --non-interactive, --preset <ollama|openai|bm25>,
                      --embedding-url <url>, --embedding-model <model>,
                      --embedding-key <key>, --embedding-key-env <ENV_VAR>,
                      --no-embedding, --skip-test, --json
  show       Display configuration (secrets always masked)
             Options: --effective, --file, --json
  get <path> Print the effective value and source for a dot-path
             Options: --json
  set <path> <value>
             Set and validate a config field atomically
             Options: --json
  unset <path>
             Remove a custom override from config.toml
             Options: --json
  validate   Validate config.toml syntax and schema
             Options: --json
  path       Print the resolved config.toml path
             Options: --json
  edit       Open config.toml in $VISUAL / $EDITOR and validate on exit
`;

function formatSourceLabel(src: ConfigFieldSource | undefined): string {
  if (!src) return "default";
  if (src.envVar) return `${src.source} (${src.envVar})`;
  return src.source;
}

function buildNestedPatchForDotPath(dotPath: string, value: unknown): Record<string, unknown> {
  const parts = dotPath.split(".");
  const root: Record<string, unknown> = {};
  let cursor = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const next: Record<string, unknown> = {};
    cursor[parts[i]!] = next;
    cursor = next;
  }
  cursor[parts[parts.length - 1]!] = value;
  return root;
}

function formatRestartHint(
  appliedImmediately: readonly string[],
  restartRequired: readonly ConfigRestartTarget[],
  mayTriggerReindex: boolean,
): string[] {
  const lines: string[] = [];
  if (appliedImmediately.length > 0) {
    lines.push(
      `Core hot-reloadable: ${appliedImmediately.join(", ")} (takes effect immediately via /v1/config, or on next CLI/Core start).`,
    );
  }
  if (restartRequired.length > 0) {
    lines.push(`Restart required for: ${restartRequired.join(", ")}.`);
  }
  if (mayTriggerReindex) {
    lines.push("Tip: Run `litemem reindex` if active memories were embedded with a different model.");
  }
  return lines;
}

function splitEditorCommand(raw: string): { command: string; args: string[] } {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) tokens.push(current);
  const [command = "vi", ...args] = tokens;
  return { command, args };
}

function flattenForShow(
  obj: Record<string, unknown>,
  prefix: string,
  out: Array<{ path: string; value: unknown }>,
): void {
  for (const key of Object.keys(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    const val = obj[key];
    if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      flattenForShow(val as Record<string, unknown>, full, out);
    } else {
      out.push({ path: full, value: val });
    }
  }
}

async function probeEmbeddingForInit(
  embeddingPatch: EmbeddingConfigFileSection,
): Promise<{
  status: "ready" | "disabled" | "failed" | "skipped";
  model?: string;
  dims?: number;
  latency_ms?: number;
  error?: string;
}> {
  if (embeddingPatch.enabled === false) {
    return { status: "disabled" };
  }
  const baseUrl = (embeddingPatch.base_url ?? "http://localhost:4141/v1").replace(/\/+$/, "");
  const model = embeddingPatch.model ?? "text-embedding-3-small";
  const timeoutMs = embeddingPatch.timeout_ms ?? 5000;
  const queryInstruction = (embeddingPatch.query_instruction ?? "").trim();
  const apiKey = resolveEmbeddingApiKey({
    env: process.env,
    fileEmbedding: embeddingPatch,
  }).value;

  const client = new OpenAIEmbeddingClient({
    enabled: true,
    baseUrl,
    model,
    apiKey,
    timeoutMs,
    batchSize: 1,
    queryInstruction,
  });
  const startedAt = Date.now();
  try {
    const probe = formatQueryForEmbedding("LiteMem config init", queryInstruction);
    const vectors = await client.embed([probe], { timeoutMs });
    const latencyMs = Date.now() - startedAt;
    const dims = vectors[0]?.length ?? 0;
    if (vectors.length !== 1 || dims <= 0) {
      return {
        status: "failed",
        model,
        latency_ms: latencyMs,
        error: "Embedding provider returned an empty vector",
      };
    }
    return { status: "ready", model, dims, latency_ms: latencyMs };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const sanitized = apiKey ? rawMsg.split(apiKey).join("[REDACTED]") : rawMsg;
    return {
      status: "failed",
      model,
      latency_ms: Date.now() - startedAt,
      error: sanitized,
    };
  }
}

async function runConfigCli(args: string[]): Promise<number> {
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    process.stdout.write(CONFIG_HELP_TEXT);
    return 0;
  }
  const rest = args.slice(1);

  switch (sub) {
    case "path": {
      const { values } = parseArgs({
        args: rest,
        strict: true,
        options: {
          json: { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
      if (values.help) {
        process.stdout.write(CONFIG_HELP_TEXT);
        return 0;
      }
      const resolved = resolveConfigPath({ env: process.env });
      if (values.json) {
        process.stdout.write(`${JSON.stringify({ path: resolved.path })}\n`);
      } else {
        process.stdout.write(`${resolved.path}\n`);
      }
      return 0;
    }

    case "validate": {
      const { values } = parseArgs({
        args: rest,
        strict: true,
        options: {
          json: { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
      if (values.help) {
        process.stdout.write(CONFIG_HELP_TEXT);
        return 0;
      }
      const targetPath = resolveConfigPath({ env: process.env }).path;
      try {
        const loaded = readActualConfigFile({ env: process.env });
        if (values.json) {
          process.stdout.write(
            `${JSON.stringify(
              {
                ok: true,
                valid: true,
                exists: loaded.exists,
                config_path: loaded.path,
                etag: loaded.etag,
              },
              null,
              2,
            )}\n`,
          );
        } else if (loaded.exists) {
          process.stdout.write(`Valid configuration: ${loaded.path} (${loaded.etag})\n`);
        } else {
          process.stdout.write(`No config file at ${loaded.path} (using built-in defaults).\n`);
        }
        return 0;
      } catch (err) {
        if (err instanceof ConfigValidationError) {
          if (values.json) {
            process.stdout.write(
              `${JSON.stringify(
                {
                  ok: false,
                  valid: false,
                  config_path: targetPath,
                  error: err.code,
                  message: err.message,
                  issues: err.issues,
                },
                null,
                2,
              )}\n`,
            );
          } else {
            process.stderr.write(`Invalid configuration (${targetPath}):\n`);
            for (const issue of err.issues) {
              process.stderr.write(`  - ${issue.path}: ${issue.message}\n`);
            }
          }
          return 1;
        }
        if (err instanceof ConfigParseError) {
          if (values.json) {
            process.stdout.write(
              `${JSON.stringify(
                {
                  ok: false,
                  valid: false,
                  config_path: targetPath,
                  error: err.code,
                  message: err.message,
                  ...(err.line !== undefined ? { line: err.line } : {}),
                  ...(err.column !== undefined ? { column: err.column } : {}),
                },
                null,
                2,
              )}\n`,
            );
          } else {
            process.stderr.write(`${err.message}\n`);
          }
          return 1;
        }
        throw err;
      }
    }

    case "show": {
      const { values } = parseArgs({
        args: rest,
        strict: true,
        options: {
          effective: { type: "boolean", default: false },
          file: { type: "boolean", default: false },
          json: { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
      if (values.help) {
        process.stdout.write(CONFIG_HELP_TEXT);
        return 0;
      }

      const actual = readActualConfigFile({ env: process.env });
      const snapshot = buildEffectiveConfigSnapshot({}, process.env, {
        allowDefaultInTests: true,
        fileConfig: actual.config,
      });
      snapshot.exists = actual.exists;
      snapshot.etag = actual.etag;

      if (values.file && !values.effective) {
        const filePayload = {
          config_path: actual.path,
          exists: actual.exists,
          etag: actual.etag,
          file: maskConfigFile(actual.config),
        };
        if (values.json) {
          process.stdout.write(`${JSON.stringify(filePayload, null, 2)}\n`);
        } else {
          process.stdout.write(`Config file: ${actual.path} (${actual.exists ? actual.etag : "not created"})\n`);
          const entries: Array<{ path: string; value: unknown }> = [];
          flattenForShow(filePayload.file as Record<string, unknown>, "", entries);
          if (entries.length === 0) {
            process.stdout.write("  (empty — all fields inherit defaults)\n");
          } else {
            for (const entry of entries) {
              process.stdout.write(`  ${entry.path} = ${JSON.stringify(entry.value)}\n`);
            }
          }
        }
        return 0;
      }

      if (values.json) {
        process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Config file: ${snapshot.config_path} (${snapshot.exists ? snapshot.etag : "not created"})\n`,
        );
        process.stdout.write("\n[Core Effective]\n");
        const coreEntries: Array<{ path: string; value: unknown }> = [];
        flattenForShow(snapshot.effective.core as unknown as Record<string, unknown>, "", coreEntries);
        for (const entry of coreEntries) {
          if (entry.path === "embedding.api_key_source") continue;
          const sourceKey =
            entry.path === "embedding.api_key_masked" ||
            entry.path === "embedding.api_key_configured"
              ? "embedding.api_key"
              : entry.path;
          const src = snapshot.sources[sourceKey];
          process.stdout.write(
            `  ${entry.path} = ${JSON.stringify(entry.value)}  [${formatSourceLabel(src)}]\n`,
          );
        }

        const dshResolved = resolveEffectiveAdapterConfig("dsh", {
          env: process.env,
          allowDefaultInTests: true,
          fileConfig: actual.config,
        });
        process.stdout.write("\n[DSH Adapter Effective]\n");
        const dshEntries: Array<{ path: string; value: unknown }> = [];
        flattenForShow(dshResolved.config as unknown as Record<string, unknown>, "", dshEntries);
        for (const entry of dshEntries) {
          process.stdout.write(
            `  ${entry.path} = ${JSON.stringify(entry.value)}  [${formatSourceLabel(dshResolved.sources[entry.path])}]\n`,
          );
        }

        const codexResolved = resolveEffectiveAdapterConfig("codex", {
          env: process.env,
          allowDefaultInTests: true,
          fileConfig: actual.config,
        });
        process.stdout.write("\n[Codex Adapter Effective]\n");
        const codexEntries: Array<{ path: string; value: unknown }> = [];
        flattenForShow(codexResolved.config as unknown as Record<string, unknown>, "", codexEntries);
        for (const entry of codexEntries) {
          const srcKey =
            entry.path === "idle_exit_ms" ? "adapters.codex.idle_exit_ms" : entry.path;
          process.stdout.write(
            `  ${entry.path} = ${JSON.stringify(entry.value)}  [${formatSourceLabel(codexResolved.sources[srcKey])}]\n`,
          );
        }
      }
      return 0;
    }

    case "get": {
      const { values, positionals } = parseArgs({
        args: rest,
        strict: true,
        allowPositionals: true,
        options: {
          json: { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
      if (values.help) {
        process.stdout.write(CONFIG_HELP_TEXT);
        return 0;
      }
      const dotPath = positionals[0]?.trim() ?? "";
      if (positionals.length !== 1 || dotPath.length === 0) {
        process.stderr.write("Usage: litemem config get <dot.path> [--json]\n");
        return 1;
      }
      const desc = getConfigFieldDescriptor(dotPath);
      if (!desc) {
        process.stderr.write(`Unknown configuration key: ${dotPath}\n`);
        return 1;
      }

      const actual = readActualConfigFile({ env: process.env });
      const snapshot = buildEffectiveConfigSnapshot({}, process.env, {
        allowDefaultInTests: true,
        fileConfig: actual.config,
      });

      let value: unknown;
      let source: ConfigFieldSource = { source: "default" };
      if (dotPath === "schema_version") {
        value = actual.config.schema_version ?? 1;
        source =
          actual.config.schema_version !== undefined ? { source: "file" } : { source: "default" };
      } else if (dotPath === "embedding.api_key") {
        value = snapshot.effective.core.embedding.api_key_masked;
        source = snapshot.effective.core.embedding.api_key_source;
      } else if (dotPath === "adapters.codex.idle_exit_ms") {
        const codexResolved = resolveEffectiveAdapterConfig("codex", {
          env: process.env,
          allowDefaultInTests: true,
          fileConfig: actual.config,
        });
        value = codexResolved.config.idle_exit_ms;
        source = codexResolved.sources["adapters.codex.idle_exit_ms"] ?? { source: "default" };
      } else if (dotPath.startsWith("adapters.dsh.")) {
        const subPath = dotPath.slice("adapters.dsh.".length);
        const dshResolved = resolveEffectiveAdapterConfig("dsh", {
          env: process.env,
          allowDefaultInTests: true,
          fileConfig: actual.config,
        });
        value = getConfigValueByPath(dshResolved.config, subPath);
        source = dshResolved.sources[subPath] ?? { source: "default" };
      } else if (dotPath.startsWith("adapters.codex.")) {
        const subPath = dotPath.slice("adapters.codex.".length);
        const codexResolved = resolveEffectiveAdapterConfig("codex", {
          env: process.env,
          allowDefaultInTests: true,
          fileConfig: actual.config,
        });
        value = getConfigValueByPath(codexResolved.config, subPath);
        source = codexResolved.sources[subPath] ?? { source: "default" };
      } else {
        const coreVal = getConfigValueByPath(snapshot.effective.core, dotPath);
        if (coreVal !== undefined || snapshot.sources[dotPath] !== undefined) {
          value =
            coreVal !== undefined
              ? coreVal
              : getConfigValueByPath(snapshot.effective.adapters.dsh, dotPath);
          source = snapshot.sources[dotPath] ?? { source: "default" };
        }
      }

      if (values.json) {
        const payload: Record<string, unknown> = {
          path: dotPath,
          value: value ?? null,
          source: source.source,
        };
        if (source.envVar) payload["envVar"] = source.envVar;
        if (dotPath === "embedding.api_key") {
          payload["configured"] = snapshot.effective.core.embedding.api_key_configured;
        }
        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        const rendered =
          dotPath === "embedding.api_key"
            ? snapshot.effective.core.embedding.api_key_configured
              ? snapshot.effective.core.embedding.api_key_masked
              : "(not configured)"
            : value === undefined
              ? "(unset)"
              : typeof value === "string"
                ? value
                : JSON.stringify(value);
        process.stdout.write(`${rendered}  (source: ${formatSourceLabel(source)})\n`);
      }
      return 0;
    }

    case "set": {
      let jsonMode = false;
      const positionals: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]!;
        if (arg === "--json") {
          jsonMode = true;
        } else if (arg === "-h" || arg === "--help") {
          process.stdout.write(CONFIG_HELP_TEXT);
          return 0;
        } else if (arg === "--") {
          positionals.push(...rest.slice(i + 1));
          break;
        } else {
          positionals.push(arg);
        }
      }

      if (positionals.length !== 2) {
        process.stderr.write("Usage: litemem config set <dot.path> <value> [--json]\n");
        return 1;
      }
      const dotPath = positionals[0]!.trim();
      const rawValue = positionals[1]!;
      const parsedValue = parseConfigValueForPath(dotPath, rawValue);
      const patch = buildNestedPatchForDotPath(dotPath, parsedValue);
      const written = patchConfigFile({ patch, env: process.env });
      const effects = computeChangeEffects([dotPath]);
      const displayValue =
        dotPath === "embedding.api_key" ? maskSecret(String(parsedValue)) : parsedValue;

      if (jsonMode) {
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: true,
              config_path: written.path,
              etag: written.etag,
              path: dotPath,
              value: displayValue,
              applied_immediately: effects.appliedImmediately,
              restart_required: effects.restartRequired,
              restart_fields: effects.restartFields,
              may_trigger_reindex: effects.mayTriggerReindex,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        process.stdout.write(
          `Saved ${dotPath} = ${JSON.stringify(displayValue)} in ${written.path}\n`,
        );
        for (const line of formatRestartHint(
          effects.appliedImmediately,
          effects.restartRequired,
          effects.mayTriggerReindex,
        )) {
          process.stdout.write(`  ${line}\n`);
        }
      }
      return 0;
    }

    case "unset": {
      const { values, positionals } = parseArgs({
        args: rest,
        strict: true,
        allowPositionals: true,
        options: {
          json: { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
      if (values.help) {
        process.stdout.write(CONFIG_HELP_TEXT);
        return 0;
      }
      const dotPath = positionals[0]?.trim() ?? "";
      if (positionals.length !== 1 || dotPath.length === 0) {
        process.stderr.write("Usage: litemem config unset <dot.path> [--json]\n");
        return 1;
      }
      if (!getConfigFieldDescriptor(dotPath)) {
        process.stderr.write(`Unknown configuration key: ${dotPath}\n`);
        return 1;
      }
      const written = patchConfigFile({ unset: [dotPath], env: process.env });
      const changed = written.changedPaths.length > 0;
      if (values.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: true,
              config_path: written.path,
              etag: written.etag,
              path: dotPath,
              changed,
              applied_immediately: written.effects.appliedImmediately,
              restart_required: written.effects.restartRequired,
              restart_fields: written.effects.restartFields,
            },
            null,
            2,
          )}\n`,
        );
      } else if (changed) {
        process.stdout.write(`Removed ${dotPath} from ${written.path} (reverted to default).\n`);
        for (const line of formatRestartHint(
          written.effects.appliedImmediately,
          written.effects.restartRequired,
          written.effects.mayTriggerReindex,
        )) {
          process.stdout.write(`  ${line}\n`);
        }
      } else {
        process.stdout.write(`${dotPath} was not set in ${written.path}.\n`);
      }
      return 0;
    }

    case "init": {
      const { values } = parseArgs({
        args: rest,
        strict: true,
        options: {
          "non-interactive": { type: "boolean", default: false },
          preset: { type: "string" },
          "embedding-url": { type: "string" },
          "embedding-model": { type: "string" },
          "embedding-key": { type: "string" },
          "embedding-key-env": { type: "string" },
          "no-embedding": { type: "boolean", default: false },
          "skip-test": { type: "boolean", default: false },
          json: { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
      if (values.help) {
        process.stdout.write(CONFIG_HELP_TEXT);
        return 0;
      }

      const embeddingPatch: EmbeddingConfigFileSection = {};
      const unsetPaths: string[] = [];

      const applyPreset = (presetName: string): void => {
        if (presetName === "ollama") {
          embeddingPatch.enabled = true;
          embeddingPatch.base_url = "http://localhost:11434/v1";
          embeddingPatch.model = "qwen3-embedding:0.6b";
          embeddingPatch.api_key = "";
          unsetPaths.push("embedding.api_key_env");
        } else if (presetName === "openai") {
          embeddingPatch.enabled = true;
          embeddingPatch.base_url = "https://api.openai.com/v1";
          embeddingPatch.model = "text-embedding-3-small";
          embeddingPatch.api_key_env = "OPENAI_API_KEY";
          unsetPaths.push("embedding.api_key");
        } else if (presetName === "bm25") {
          embeddingPatch.enabled = false;
        } else {
          throw new Error(`Unknown preset "${presetName}". Expected one of: ollama, openai, bm25`);
        }
      };

      if (values["non-interactive"]) {
        const preset =
          typeof values.preset === "string"
            ? values.preset.trim().toLowerCase()
            : !values["no-embedding"] && !values["embedding-url"] && !values["embedding-model"]
              ? "ollama"
              : undefined;
        if (preset) applyPreset(preset);
        if (values["no-embedding"]) embeddingPatch.enabled = false;
        if (typeof values["embedding-url"] === "string") {
          embeddingPatch.base_url = values["embedding-url"];
          if (embeddingPatch.enabled === undefined) embeddingPatch.enabled = true;
        }
        if (typeof values["embedding-model"] === "string") {
          embeddingPatch.model = values["embedding-model"];
          if (embeddingPatch.enabled === undefined) embeddingPatch.enabled = true;
        }
        if (typeof values["embedding-key-env"] === "string") {
          embeddingPatch.api_key_env = values["embedding-key-env"];
          const idx = unsetPaths.indexOf("embedding.api_key_env");
          if (idx >= 0) unsetPaths.splice(idx, 1);
        }
        if (typeof values["embedding-key"] === "string") {
          embeddingPatch.api_key = values["embedding-key"];
          const idx = unsetPaths.indexOf("embedding.api_key");
          if (idx >= 0) unsetPaths.splice(idx, 1);
        }
      } else {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        try {
          const modeAns = (
            await rl.question("Embedding preset [ollama / openai / bm25] (default: ollama): ")
          )
            .trim()
            .toLowerCase();
          const chosenPreset = modeAns || values.preset?.trim().toLowerCase() || "ollama";
          applyPreset(chosenPreset);

          if (embeddingPatch.enabled !== false) {
            const urlAns = (
              await rl.question(`Embedding Base URL (default: ${embeddingPatch.base_url}): `)
            ).trim();
            if (urlAns) embeddingPatch.base_url = urlAns;

            const modelAns = (
              await rl.question(`Embedding Model (default: ${embeddingPatch.model}): `)
            ).trim();
            if (modelAns) embeddingPatch.model = modelAns;

            const keyEnvAns = (
              await rl.question(
                `API key env var name (e.g. OPENAI_API_KEY, blank for none/direct, default: ${embeddingPatch.api_key_env ?? "none"}): `,
              )
            ).trim();
            if (keyEnvAns) {
              embeddingPatch.api_key_env = keyEnvAns;
              delete embeddingPatch.api_key;
              const idx = unsetPaths.indexOf("embedding.api_key_env");
              if (idx >= 0) unsetPaths.splice(idx, 1);
              if (!unsetPaths.includes("embedding.api_key")) unsetPaths.push("embedding.api_key");
            } else if (!embeddingPatch.api_key_env) {
              const directKey = (
                await rl.question("Direct API key (leave blank for local Ollama / none): ")
              ).trim();
              if (directKey) {
                embeddingPatch.api_key = directKey;
                const idx = unsetPaths.indexOf("embedding.api_key");
                if (idx >= 0) unsetPaths.splice(idx, 1);
              }
            }
          }
        } finally {
          rl.close();
        }
      }

      // Validate candidate patch strictly before probing any network endpoint.
      validateConfigFileObject({
        schema_version: 1,
        embedding: embeddingPatch,
      });

      const embeddingTest = values["skip-test"]
        ? { status: "skipped" as const }
        : await probeEmbeddingForInit(embeddingPatch);

      const written = patchConfigFile({
        patch: {
          schema_version: 1,
          embedding: embeddingPatch,
        },
        unset: unsetPaths.length > 0 ? unsetPaths : undefined,
        env: process.env,
        ensureSchemaVersion: true,
      });

      if (values.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: true,
              config_path: written.path,
              etag: written.etag,
              file: maskConfigFile(written.config),
              embedding_test: embeddingTest,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        process.stdout.write(`Saved LiteMem configuration to ${written.path}\n`);
        if (embeddingTest.status === "ready") {
          process.stdout.write(
            `Embedding test passed: ${embeddingTest.model} (${embeddingTest.dims} dims, ${embeddingTest.latency_ms}ms)\n`,
          );
        } else if (embeddingTest.status === "disabled") {
          process.stdout.write("Embedding disabled (bm25_only mode).\n");
        } else if (embeddingTest.status === "failed") {
          process.stderr.write(
            `Warning: Embedding test failed (${embeddingTest.model}): ${embeddingTest.error}\n`,
          );
        }
      }
      return 0;
    }

    case "edit": {
      const targetPath = resolveConfigPath({ env: process.env }).path;
      const parentDir = path.dirname(targetPath);
      fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      if (!fs.existsSync(targetPath)) {
        fs.writeFileSync(targetPath, "schema_version = 1\n", { mode: 0o600, encoding: "utf8" });
      }
      const editorRaw =
        process.env["VISUAL"]?.trim() ||
        process.env["EDITOR"]?.trim() ||
        (process.platform === "win32" ? "notepad" : "vi");
      const { command: editorCmd, args: editorArgs } = splitEditorCommand(editorRaw);
      const res = spawnSync(editorCmd, [...editorArgs, targetPath], { stdio: "inherit" });
      if (res.error) {
        process.stderr.write(`Failed to launch editor "${editorRaw}": ${res.error.message}\n`);
        return 1;
      }
      if (res.status !== 0) {
        process.stderr.write(`Editor exited with status ${res.status}\n`);
        return res.status ?? 1;
      }
      try {
        const loaded = readActualConfigFile({ env: process.env });
        process.stdout.write(`Configuration valid: ${loaded.path} (${loaded.etag})\n`);
        return 0;
      } catch (err) {
        if (err instanceof ConfigValidationError) {
          process.stderr.write(`Configuration validation failed (${targetPath}):\n`);
          for (const issue of err.issues) {
            process.stderr.write(`  - ${issue.path}: ${issue.message}\n`);
          }
          return 1;
        }
        if (err instanceof ConfigParseError) {
          process.stderr.write(`${err.message}\n`);
          return 1;
        }
        throw err;
      }
    }

    default: {
      process.stderr.write(`Unknown config subcommand: ${sub}\n\n${CONFIG_HELP_TEXT}`);
      return 1;
    }
  }
}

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

  if (command === "config") {
    return await runConfigCli(rest);
  }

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
      let codexCheckUrl = codex?.serviceUrl;
      if (codex && !values.uninstall && !process.env.LITEMEM_URL?.trim()) {
        const loadedCfg = loadConfigFile({ env: process.env });
        const hasConfigServer =
          Boolean(loadedCfg.config.adapters?.codex?.server?.url) ||
          Boolean(loadedCfg.config.server?.url) ||
          loadedCfg.config.server?.host !== undefined ||
          loadedCfg.config.server?.port !== undefined;
        if (hasConfigServer) {
          codexCheckUrl = resolveClientServerUrl(process.env, { adapter: "codex" });
        }
      }
      const result = codex
        ? { ...codex, serviceUrl: undefined, service: values.uninstall ? {status: "skipped"} as const : await checkService(codexCheckUrl) }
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
