import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  type WriteStream,
} from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { extractTurnEndReasonKind } from "./contamination-audit.ts";
import { killProcessGroup, runTrackedCommand, spawnTrackedGroup } from "./process-utils.ts";
import {
  computeLiteMemDbDiff,
  LiteMemHttpTelemetryProxy,
  ShadowLlmTelemetryProxy,
  summarizeHttpEvents,
  summarizeShadowEvents,
} from "./telemetry.ts";
import type {
  ArmName,
  LiteMemDbSnapshot,
  LiteMemInjectionEvent,
  LiteMemTaskAudit,
  TokenUsageTotals,
  ToolCallRecord,
  TurnRunMetrics,
} from "./types.ts";
import { buildToolEnv, type ToolEnvOverrides } from "./workspace.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export const LITEMEM_REPO_ROOT = resolve(__dirname, "..", "..");
export const LITEMEM_CLI_PATH = join(LITEMEM_REPO_ROOT, "src", "cli.ts");
export const LITEMEM_DSH_ADAPTER_DIR = join(LITEMEM_REPO_ROOT, "adapters", "dsh");

export function emptyUsage(): TokenUsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    stepsWithUsage: 0,
  };
}

export function addUsageTotals(target: TokenUsageTotals, src: Partial<TokenUsageTotals>): void {
  target.inputTokens += src.inputTokens ?? 0;
  target.outputTokens += src.outputTokens ?? 0;
  target.totalTokens += src.totalTokens ?? 0;
  target.cacheReadTokens += src.cacheReadTokens ?? 0;
  target.cacheWriteTokens += src.cacheWriteTokens ?? 0;
  target.reasoningTokens += src.reasoningTokens ?? 0;
  target.stepsWithUsage += src.stepsWithUsage ?? 0;
}

export function computeCacheReadShare(usage: TokenUsageTotals): number {
  const denom = usage.inputTokens + usage.cacheReadTokens;
  if (denom <= 0) return 0;
  return Math.round((usage.cacheReadTokens / denom) * 10000) / 10000;
}

async function allocateFreeLocalPort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate ephemeral TCP port")));
        return;
      }
      const port = addr.port;
      srv.close(() => resolvePort(port));
    });
  });
}

export function buildDshPatchYaml(params: {
  model: string;
  baseUrl: string;
  includeLiteMem: boolean;
}): string {
  const lines: string[] = [
    "- id: credentials",
    "  disabled: false",
    "- id: llm-pi-ai",
    "  config:",
    "    providers:",
    "      github-copilot-live:",
    "        displayName: github-copilot-live",
    "        api: openai-completions",
    `        baseURL: ${params.baseUrl}`,
    "        apiKeyEnv: COPILOT_LOCAL_API_KEY",
    "        cacheRetention: short",
    "        defaultContextWindow: 1000000",
    "        defaultMaxTokens: 64000",
    "        models:",
    `          - id: ${params.model}`,
    `            name: ${params.model}`,
    "            contextWindow: 1000000",
    "            maxTokens: 64000",
    "            reasoningEfforts:",
    "              low: low",
    "              medium: medium",
    "              high: high",
    "- id: agent-default-model",
    "  config:",
    "    provider: github-copilot-live",
    `    model: ${params.model}`,
  ];

  if (params.includeLiteMem) {
    lines.push(
      "- insert:",
      "    - id: litemem-memory-runtime",
      "      name: '@local/dsh-litemem-memory'",
    );
  }

  return `${lines.join("\n")}\n`;
}

export function snapshotLiteMemDb(dbPath: string): LiteMemDbSnapshot {
  if (!existsSync(dbPath)) {
    return {
      activeCount: 0,
      totalCount: 0,
      revisionCount: 0,
      maxRevId: 0,
      activeMemories: [],
    };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const totalRow = db.prepare("SELECT COUNT(*) AS c FROM memories").get() as { c: number };
    const activeRows = db
      .prepare(
        `SELECT id, kind, scope, title, content, source_session, updated_at
         FROM memories
         WHERE status = 'active'
         ORDER BY updated_at DESC`,
      )
      .all() as unknown as Array<{
      id: string;
      kind: string;
      scope: string;
      title: string;
      content: string;
      source_session: string;
      updated_at: number;
    }>;
    const revRow = db
      .prepare("SELECT COUNT(*) AS c, COALESCE(MAX(rev_id), 0) AS m FROM memory_revisions")
      .get() as { c: number; m: number };

    return {
      activeCount: activeRows.length,
      totalCount: Number(totalRow.c),
      revisionCount: Number(revRow.c),
      maxRevId: Number(revRow.m),
      activeMemories: activeRows.map((r) => ({
        id: r.id,
        kind: r.kind,
        scope: r.scope,
        title: r.title,
        content: r.content,
        source_session: r.source_session,
        updated_at: Number(r.updated_at),
      })),
    };
  } finally {
    db.close();
  }
}

export function queryRevisionsAfter(
  dbPath: string,
  prevMaxRevId: number,
): LiteMemTaskAudit["revisionsDelta"] {
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT rev_id, memory_id, action, reason, source_session
         FROM memory_revisions
         WHERE rev_id > ?
         ORDER BY rev_id ASC`,
      )
      .all(prevMaxRevId) as unknown as Array<{
      rev_id: number;
      memory_id: string;
      action: string;
      reason: string | null;
      source_session: string | null;
    }>;
    return rows.map((r) => ({
      rev_id: Number(r.rev_id),
      memory_id: r.memory_id,
      action: r.action,
      reason: r.reason ?? null,
      source_session: r.source_session ?? null,
    }));
  } finally {
    db.close();
  }
}

/**
 * Inspect persisted DSH session JSONL logs under `$DSH_HOME/sessions/` to extract exact
 * LiteMem bootstrap, recall, and fork-watcher injections observed during `sessionId`.
 */
export async function parseSessionLiteMemInjections(
  dshHome: string,
  sessionId: string,
): Promise<{
  bootstrapBlocksInjected: number;
  bootstrapIncludedIds: string[];
  bootstrapTitleMapCount: number;
  recallBlocksInjected: number;
  recallMemoryIds: string[];
  forkWatcherBlocksInjected: number;
  forkWatcherMemoryIds: string[];
  injectionEvents: LiteMemInjectionEvent[];
}> {
  const sessionsDir = join(dshHome, "sessions");
  const bootstrapIds = new Set<string>();
  const recallIds = new Set<string>();
  const forkWatcherIds = new Set<string>();
  const injectionEvents: LiteMemInjectionEvent[] = [];
  let bootstrapBlocksInjected = 0;
  let bootstrapTitleMapCount = 0;
  let recallBlocksInjected = 0;
  let forkWatcherBlocksInjected = 0;

  if (!sessionId || !existsSync(sessionsDir)) {
    return {
      bootstrapBlocksInjected,
      bootstrapIncludedIds: [],
      bootstrapTitleMapCount,
      recallBlocksInjected,
      recallMemoryIds: [],
      forkWatcherBlocksInjected,
      forkWatcherMemoryIds: [],
      injectionEvents,
    };
  }

  const candidateFiles: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (full.includes(sessionId)) {
        candidateFiles.push(full);
      }
    }
  };
  walk(sessionsDir);

  for (const filePath of candidateFiles) {
    let rawText = "";
    if (filePath.endsWith(".zst") || filePath.endsWith(".zstd")) {
      const dec = await runTrackedCommand({
        command: "zstd",
        args: ["-dc", filePath],
        timeoutMs: 15_000,
      });
      if (dec.exitCode === 0) rawText = dec.stdout;
    } else if (filePath.endsWith(".jsonl") || filePath.endsWith(".json")) {
      try {
        rawText = readFileSync(filePath, "utf8");
      } catch {
        continue;
      }
    }

    if (!rawText) continue;
    for (const line of rawText.split("\n")) {
      if (!line.includes("litemem-")) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed["type"] !== "user/message") continue;
      const data = parsed["data"] as Record<string, unknown> | undefined;
      const content = data?.["content"];
      if (!Array.isArray(content)) continue;
      const text = content
        .map((b) =>
          b && typeof b === "object" && (b as Record<string, unknown>)["type"] === "text"
            ? String((b as Record<string, unknown>)["text"] ?? "")
            : "",
        )
        .join("\n");

      for (const bootMatch of text.matchAll(/<litemem-bootstrap\b[^>]*>([\s\S]*?)<\/litemem-bootstrap>/gu)) {
        bootstrapBlocksInjected++;
        const fullBlock = bootMatch[0] ?? "";
        const blockBody = bootMatch[1] ?? "";
        const blockIds: string[] = [];
        for (const m of blockBody.matchAll(/<litemem-memory\b[^>]*\bid="([^"]+)"/gu)) {
          if (m[1]) {
            bootstrapIds.add(m[1]);
            blockIds.push(m[1]);
          }
        }
        const titleBullets = blockBody.match(/^\s*-\s+\[[^\]]+\]/gmu)?.length ?? 0;
        bootstrapTitleMapCount += titleBullets;
        injectionEvents.push({
          source: "bootstrap",
          memoryIds: blockIds,
          titleMapCount: titleBullets,
          chars: fullBlock.length,
          preview: fullBlock.slice(0, 500),
        });
      }

      for (const recMatch of text.matchAll(
        /<litemem-recall\b[^>]*\bsource="([^"]+)"[^>]*>([\s\S]*?)<\/litemem-recall>/gu,
      )) {
        const fullBlock = recMatch[0] ?? "";
        const source = recMatch[1] ?? "recall";
        const blockBody = recMatch[2] ?? "";
        const blockIds: string[] = [];
        for (const m of blockBody.matchAll(/<litemem-memory\b[^>]*\bid="([^"]+)"/gu)) {
          if (m[1]) blockIds.push(m[1]);
        }
        if (source === "fork-watcher") {
          forkWatcherBlocksInjected++;
          for (const id of blockIds) forkWatcherIds.add(id);
        } else {
          recallBlocksInjected++;
          for (const id of blockIds) recallIds.add(id);
        }
        injectionEvents.push({
          source,
          memoryIds: blockIds,
          chars: fullBlock.length,
          preview: fullBlock.slice(0, 500),
        });
      }
    }
  }

  return {
    bootstrapBlocksInjected,
    bootstrapIncludedIds: [...bootstrapIds],
    bootstrapTitleMapCount,
    recallBlocksInjected,
    recallMemoryIds: [...recallIds],
    forkWatcherBlocksInjected,
    forkWatcherMemoryIds: [...forkWatcherIds],
    injectionEvents,
  };
}

export interface ArmEnvironmentOptions {
  readonly arm: ArmName;
  readonly armSuiteDir: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey: string;
}

/**
 * Isolated per-(arm, suite) runtime environment:
 * - Dedicated `$DSH_HOME` under `/tmp` (never touches `~/.dsh/profiles/web/`).
 * - For `litemem` arm: dedicated `litemem serve` on an ephemeral localhost port
 *   backed by a brand-new empty SQLite database for the chain, observed through
 *   non-intrusive local transparent HTTP & Parallel Shadow LLM telemetry proxies.
 */
export class IsolatedArmEnvironment {
  readonly arm: ArmName;
  readonly armSuiteDir: string;
  readonly dshHome: string;
  readonly patchPath: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey: string;

  readonly litememDbPath: string | null;
  readonly litememLogPath: string | null;
  litememDirectUrl: string | null = null;
  litememUrl: string | null = null;
  dshBaseUrl: string;
  private litememPid: number | null = null;
  private litememLogStream: WriteStream | null = null;
  private httpProxy: LiteMemHttpTelemetryProxy | null = null;
  private llmProxy: ShadowLlmTelemetryProxy | null = null;

  constructor(opts: ArmEnvironmentOptions) {
    this.arm = opts.arm;
    this.armSuiteDir = opts.armSuiteDir;
    this.dshHome = join(opts.armSuiteDir, "dsh-home");
    this.patchPath = join(opts.armSuiteDir, "dsh-profile.patch.yml");
    this.model = opts.model;
    this.baseUrl = opts.baseUrl;
    this.dshBaseUrl = opts.baseUrl;
    this.apiKey = opts.apiKey;

    if (opts.arm === "litemem") {
      this.litememDbPath = join(opts.armSuiteDir, "litemem.db");
      this.litememLogPath = join(opts.armSuiteDir, "litemem.log");
    } else {
      this.litememDbPath = null;
      this.litememLogPath = null;
    }
  }

  async init(): Promise<void> {
    mkdirSync(this.armSuiteDir, { recursive: true });
    mkdirSync(this.dshHome, { recursive: true });

    // Initialize isolated headless profile under $DSH_HOME
    const initRes = await runTrackedCommand({
      command: "dsh",
      args: ["headless", "--dump-default-config"],
      env: { ...buildToolEnv(process.env), DSH_HOME: this.dshHome },
      timeoutMs: 30_000,
    });
    if (initRes.exitCode !== 0) {
      throw new Error(`Failed to initialize isolated DSH headless profile: ${initRes.stderr.slice(-500)}`);
    }

    if (this.arm === "litemem") {
      // Symlink local @local/dsh-litemem-memory into the isolated headless profile
      const scopeDir = join(this.dshHome, "profiles", "headless", "node_modules", "@local");
      mkdirSync(scopeDir, { recursive: true });
      const linkPath = join(scopeDir, "dsh-litemem-memory");
      if (!existsSync(linkPath)) {
        symlinkSync(LITEMEM_DSH_ADAPTER_DIR, linkPath);
      }

      // Start fresh empty-DB litemem serve on a random free localhost port
      const port = await allocateFreeLocalPort();
      this.litememDirectUrl = `http://127.0.0.1:${port}`;
      this.litememLogStream = createWriteStream(this.litememLogPath!, { flags: "a" });

      const child = spawnTrackedGroup(process.execPath, [LITEMEM_CLI_PATH, "serve"], {
        env: {
          ...process.env,
          LITEMEM_HOST: "127.0.0.1",
          LITEMEM_PORT: String(port),
          LITEMEM_DB_PATH: this.litememDbPath!,
          LITEMEM_EMBEDDING_ENABLED: "true",
          LITEMEM_EMBEDDING_URL: this.baseUrl,
          LITEMEM_EMBEDDING_MODEL: "text-embedding-3-small",
          LITEMEM_EMBEDDING_API_KEY: this.apiKey,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.litememPid = child.pid ?? null;

      child.stdout?.pipe(this.litememLogStream, { end: false });
      child.stderr?.pipe(this.litememLogStream, { end: false });

      // Wait for /v1/health to confirm empty-DB startup
      const deadline = Date.now() + 15_000;
      let healthy = false;
      let healthData: { active_memories?: number } | null = null;
      while (Date.now() < deadline) {
        try {
          const resp = await fetch(`${this.litememDirectUrl}/v1/health`, {
            signal: AbortSignal.timeout(1000),
          });
          if (resp.ok) {
            healthData = (await resp.json()) as { active_memories?: number };
            healthy = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!healthy) {
        await this.close();
        throw new Error(`litemem serve failed to become healthy on ${this.litememDirectUrl}`);
      }
      if ((healthData?.active_memories ?? 0) !== 0) {
        await this.close();
        throw new Error(
          `Expected empty LiteMem DB at chain start, got active_memories=${healthData?.active_memories}`,
        );
      }

      // Start transparent non-intrusive telemetry proxies for LiteMem HTTP & Parallel Shadow LLM
      this.httpProxy = new LiteMemHttpTelemetryProxy(this.litememDirectUrl);
      this.litememUrl = await this.httpProxy.start();

      this.llmProxy = new ShadowLlmTelemetryProxy(this.baseUrl);
      this.dshBaseUrl = await this.llmProxy.start();
    }

    writeFileSync(
      this.patchPath,
      buildDshPatchYaml({
        model: this.model,
        baseUrl: this.dshBaseUrl,
        includeLiteMem: this.arm === "litemem",
      }),
      "utf8",
    );
  }

  readLiteMemLogLength(): number {
    if (!this.litememLogPath || !existsSync(this.litememLogPath)) return 0;
    try {
      return readFileSync(this.litememLogPath, "utf8").length;
    } catch {
      return 0;
    }
  }

  readLiteMemLogSlice(fromOffset: number): string {
    if (!this.litememLogPath || !existsSync(this.litememLogPath)) return "";
    try {
      return readFileSync(this.litememLogPath, "utf8").slice(fromOffset).trim();
    } catch {
      return "";
    }
  }

  copyLiteMemServerLog(destPath: string): void {
    if (!this.litememLogPath || !existsSync(this.litememLogPath)) return;
    try {
      mkdirSync(dirname(destPath), { recursive: true });
      copyFileSync(this.litememLogPath, destPath);
    } catch {
      // ignore non-fatal artifact copy error
    }
  }

  async runTurn(params: {
    taskId?: string;
    turnIndex: number;
    prompt: string;
    cwd: string;
    sessionId?: string;
    cargoTargetDir: string | null;
    cargoHomeDir?: string | null;
    yarnCacheDir?: string | null;
    envOverrides?: ToolEnvOverrides;
    extraWritableDirs: readonly string[];
    timeoutMs: number;
    rawEventsLogPath: string;
    stderrLogPath?: string;
  }): Promise<TurnRunMetrics> {
    const taskTag = params.taskId ?? "";
    this.httpProxy?.setContext(taskTag, params.turnIndex);
    this.llmProxy?.setContext(taskTag, params.turnIndex);

    const args: string[] = [
      "--profile",
      "headless",
      "--patch",
      this.patchPath,
      "--json",
      "--permission-mode",
      "workspace-write",
      "--approval-policy",
      "never",
    ];
    for (const dir of params.extraWritableDirs) {
      args.push("--add-dir", dir);
    }
    if (params.sessionId) {
      args.push("--session-id", params.sessionId);
    }
    args.push("-");

    const toolEnv = params.envOverrides
      ? buildToolEnv(process.env, params.envOverrides)
      : buildToolEnv(process.env, {
          cargoTargetDir: params.cargoTargetDir,
          cargoHomeDir: params.cargoHomeDir ?? null,
          yarnCacheDir: params.yarnCacheDir ?? null,
        });

    const env: NodeJS.ProcessEnv = {
      ...toolEnv,
      DSH_HOME: this.dshHome,
      COPILOT_LOCAL_API_KEY: this.apiKey,
      DSH_TELEMETRY_DISABLED: "1",
      ...(this.litememUrl ? { LITEMEM_URL: this.litememUrl } : {}),
    };

    let observedSessionId = params.sessionId ?? "";
    let steps = 0;
    let toolCallsTotal = 0;
    const toolCallsByName: Record<string, number> = {};
    const toolCallRecords: ToolCallRecord[] = [];
    let toolErrors = 0;
    const usage = emptyUsage();
    let turnEndReason: unknown = null;
    let sawTurnEnd = false;
    let finalText = "";
    const rawLines: string[] = [];

    const cmdRes = await runTrackedCommand({
      command: "dsh",
      args,
      cwd: params.cwd,
      env,
      stdinText: params.prompt,
      timeoutMs: params.timeoutMs,
      onStdoutLine: (line) => {
        if (!line.trim()) return;
        rawLines.push(line);
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = ev["type"];
        if (type === "session" && typeof ev["sessionId"] === "string") {
          observedSessionId = ev["sessionId"];
        } else if (type === "status") {
          const phase = ev["phase"];
          if (phase === "step_end") {
            steps++;
            const u = ev["usage"] as Record<string, unknown> | undefined;
            if (u && typeof u === "object") {
              usage.stepsWithUsage++;
              usage.inputTokens += typeof u["inputTokens"] === "number" ? u["inputTokens"] : 0;
              usage.outputTokens += typeof u["outputTokens"] === "number" ? u["outputTokens"] : 0;
              usage.totalTokens += typeof u["totalTokens"] === "number" ? u["totalTokens"] : 0;
              usage.cacheReadTokens +=
                typeof u["cacheReadTokens"] === "number" ? u["cacheReadTokens"] : 0;
              usage.cacheWriteTokens +=
                typeof u["cacheWriteTokens"] === "number" ? u["cacheWriteTokens"] : 0;
              usage.reasoningTokens +=
                typeof u["reasoningTokens"] === "number" ? u["reasoningTokens"] : 0;
            }
          } else if (phase === "turn_end") {
            sawTurnEnd = true;
            turnEndReason = ev["reason"] ?? null;
          }
        } else if (type === "tool_call") {
          toolCallsTotal++;
          const toolName = typeof ev["tool"] === "string" ? ev["tool"] : "unknown";
          toolCallsByName[toolName] = (toolCallsByName[toolName] ?? 0) + 1;
          toolCallRecords.push({
            turnIndex: params.turnIndex,
            callId: typeof ev["callId"] === "string" ? ev["callId"] : "",
            tool: toolName,
            input: ev["input"],
          });
        } else if (type === "tool_result") {
          if (ev["status"] === "error" || ev["error"] !== undefined) {
            toolErrors++;
          }
        } else if (type === "final") {
          if (typeof ev["sessionId"] === "string" && ev["sessionId"]) {
            observedSessionId = ev["sessionId"];
          }
          if (typeof ev["text"] === "string") {
            finalText = ev["text"];
          }
          if (!sawTurnEnd && ev["reason"] !== undefined) {
            turnEndReason = ev["reason"];
          }
        }
      },
    });

    mkdirSync(dirname(params.rawEventsLogPath), { recursive: true });
    writeFileSync(params.rawEventsLogPath, `${rawLines.join("\n")}\n`, "utf8");
    if (params.stderrLogPath && cmdRes.stderr.trim().length > 0) {
      mkdirSync(dirname(params.stderrLogPath), { recursive: true });
      writeFileSync(params.stderrLogPath, cmdRes.stderr, "utf8");
    }

    const turnEndReasonKind = extractTurnEndReasonKind(turnEndReason);

    return {
      turnIndex: params.turnIndex,
      promptChars: params.prompt.length,
      sessionId: observedSessionId,
      exitCode: cmdRes.exitCode,
      timedOut: cmdRes.timedOut,
      wallTimeMs: cmdRes.durationMs,
      steps,
      toolCallsTotal,
      toolCallsByName,
      toolErrors,
      usage,
      turnEndReason,
      turnEndReasonKind,
      finalText,
      stderrPreview: cmdRes.stderr.trim().slice(-1500),
      toolCallRecords,
    };
  }

  async buildTaskLiteMemAudit(params: {
    taskId?: string;
    armSuiteOutDir?: string;
    sessionId: string;
    beforeSnapshot: LiteMemDbSnapshot;
    beforeLogOffset: number;
    toolCallsByName: Record<string, number>;
  }): Promise<LiteMemTaskAudit | null> {
    if (this.arm !== "litemem" || !this.litememDbPath) return null;
    const afterSnapshot = snapshotLiteMemDb(this.litememDbPath);
    const revisionsDelta = queryRevisionsAfter(this.litememDbPath, params.beforeSnapshot.maxRevId);
    const injections = await parseSessionLiteMemInjections(this.dshHome, params.sessionId);
    const serverLogDelta = this.readLiteMemLogSlice(params.beforeLogOffset);
    const dbDiff = computeLiteMemDbDiff(params.beforeSnapshot, afterSnapshot);
    const httpEvents = this.httpProxy?.drainEvents() ?? [];
    const shadowEvents = this.llmProxy?.drainEvents() ?? [];
    const httpApiCounts = summarizeHttpEvents(httpEvents);
    const shadowSummary = summarizeShadowEvents(shadowEvents);

    let artifactFiles: LiteMemTaskAudit["artifactFiles"] | undefined;
    if (params.armSuiteOutDir && params.taskId) {
      mkdirSync(params.armSuiteOutDir, { recursive: true });
      const httpFile = `${params.taskId}.litemem-http.jsonl`;
      const shadowFile = `${params.taskId}.shadow-watcher.jsonl`;
      const dbDiffFile = `${params.taskId}.db-diff.json`;

      writeFileSync(
        join(params.armSuiteOutDir, httpFile),
        httpEvents.map((e) => JSON.stringify(e)).join("\n") + (httpEvents.length > 0 ? "\n" : ""),
        "utf8",
      );
      writeFileSync(
        join(params.armSuiteOutDir, shadowFile),
        shadowEvents.map((e) => JSON.stringify(e)).join("\n") + (shadowEvents.length > 0 ? "\n" : ""),
        "utf8",
      );
      writeFileSync(
        join(params.armSuiteOutDir, dbDiffFile),
        `${JSON.stringify(
          {
            taskId: params.taskId,
            sessionId: params.sessionId,
            activeMemoriesBefore: params.beforeSnapshot.activeCount,
            activeMemoriesAfter: afterSnapshot.activeCount,
            revisionsDelta,
            dbDiff,
            afterActiveMemories: afterSnapshot.activeMemories,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      artifactFiles = {
        httpLog: httpFile,
        shadowLog: shadowFile,
        dbDiff: dbDiffFile,
      };
    }

    return {
      bootstrapBlocksInjected: injections.bootstrapBlocksInjected,
      bootstrapIncludedIds: injections.bootstrapIncludedIds,
      bootstrapTitleMapCount: injections.bootstrapTitleMapCount,
      recallBlocksInjected: injections.recallBlocksInjected,
      recallMemoryIds: injections.recallMemoryIds,
      forkWatcherBlocksInjected: injections.forkWatcherBlocksInjected,
      forkWatcherMemoryIds: injections.forkWatcherMemoryIds,
      injectionEvents: injections.injectionEvents,
      mainMemorySearchCalls: params.toolCallsByName["memory_search"] ?? 0,
      mainTriggerMemoryUpdateCalls: params.toolCallsByName["trigger_memory_update"] ?? 0,
      revisionsDelta,
      activeMemoriesBefore: params.beforeSnapshot.activeCount,
      activeMemoriesAfter: afterSnapshot.activeCount,
      dbDiff,
      httpApiCounts,
      shadowSummary,
      serverLogDelta,
      ...(artifactFiles ? { artifactFiles } : {}),
    };
  }

  async close(): Promise<void> {
    if (this.llmProxy) {
      await this.llmProxy.close().catch(() => undefined);
      this.llmProxy = null;
    }
    if (this.httpProxy) {
      await this.httpProxy.close().catch(() => undefined);
      this.httpProxy = null;
    }
    if (this.litememPid !== null) {
      const pid = this.litememPid;
      this.litememPid = null;
      await killProcessGroup(pid, 2500);
    }
    if (this.litememLogStream) {
      this.litememLogStream.end();
      this.litememLogStream = null;
    }
  }
}
