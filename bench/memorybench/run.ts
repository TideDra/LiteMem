#!/usr/bin/env node
/**
 * Isolated local DSH runner for all 6 NiceEval/MemoryBench suites (36 tasks):
 *   - toggl-cli (6)
 *   - react-tooltip (6)
 *   - downshift (6)
 *   - react-datepicker (7)
 *   - react-hook-form (8)
 *   - yet-another-react-lightbox (3)
 *
 * - Runs completely locally without cloud E2B.
 * - Strictly isolated `$DSH_HOME` and package-manager caches under `/tmp` (never touches
 *   `~/.dsh/profiles/web/` or live OpenViking).
 * - Fixed target model: `gemini-4-hydrogen` via `http://localhost:4141/v1` (`github-copilot-live`).
 * - Exact upstream verbatim prompts, exact base commits (future history/tags/reflog stripped),
 *   and exact executable verifiers.
 * - Fair A/B arms: `no-memory` vs `litemem` (fresh empty SQLite DB per chain on an ephemeral port,
 *   observed through non-intrusive transparent HTTP & Parallel Shadow Watcher telemetry proxies).
 * - Strict process-group teardown on normal exit, timeout, or signal.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditToolCallsForContamination,
  evaluateTaskOutcome,
  isTurnCompleted,
} from "./contamination-audit.ts";
import {
  addUsageTotals,
  computeCacheReadShare,
  emptyUsage,
  IsolatedArmEnvironment,
  LITEMEM_REPO_ROOT,
  snapshotLiteMemDb,
} from "./dsh-runner.ts";
import { installProcessCleanupHandlers } from "./process-utils.ts";
import { getTasksForSuite } from "./tasks.ts";
import {
  ALL_SUITES,
  type ArmName,
  type ArmSuiteSummary,
  type SuiteName,
  type TaskRunRecord,
  type TaskSpec,
  type ToolCallRecord,
  type TurnRunMetrics,
} from "./types.ts";
import { resolveLocalApiKey, verifyTask } from "./verifiers.ts";
import {
  captureGitDiffStat,
  ensureLocalCaches,
  prepareTaskWorkspace,
  wipeSuiteWorkspaces,
} from "./workspace.ts";

interface CliOptions {
  suites: SuiteName[];
  arms: ArmName[];
  taskFilter: Set<string> | null;
  model: string;
  judgeModel: string;
  baseUrl: string;
  outDir: string;
  runId: string;
  timeoutOverrideMs: number | null;
  keepTmp: boolean;
  preflight: boolean;
}

const VALID_SUITE_SET = new Set<string>(ALL_SUITES);

export function parseSuiteArg(suiteArg: string): SuiteName[] {
  const trimmed = suiteArg.trim();
  if (trimmed === "all") {
    return [...ALL_SUITES];
  }
  const parts = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) {
    throw new Error(`Invalid --suite: ${suiteArg}`);
  }
  const out: SuiteName[] = [];
  for (const p of parts) {
    if (!VALID_SUITE_SET.has(p)) {
      throw new Error(`Invalid --suite: ${p} (valid: all, ${ALL_SUITES.join(", ")})`);
    }
    if (!out.includes(p as SuiteName)) {
      out.push(p as SuiteName);
    }
  }
  return out;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let suiteArg = "all";
  let armArg = "both";
  let tasksArg: string | null = null;
  let model = "gemini-4-hydrogen";
  let judgeModel = process.env["MEMORYBENCH_JUDGE_MODEL"] ?? "gpt-6.1-sol";
  let baseUrl = process.env["MEMORYBENCH_BASE_URL"] ?? "http://localhost:4141/v1";
  let outDir: string | null = null;
  let runId = `mb-${new Date().toISOString().replace(/[:.]/gu, "-").slice(0, 19)}`;
  let timeoutOverrideMs: number | null = null;
  let keepTmp = false;
  let preflight = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = (): string => {
      const val = argv[++i];
      if (!val) throw new Error(`Missing value for ${arg}`);
      return val;
    };
    switch (arg) {
      case "--suite":
        suiteArg = next();
        break;
      case "--arm":
        armArg = next();
        break;
      case "--tasks":
        tasksArg = next();
        break;
      case "--model":
        model = next();
        break;
      case "--judge-model":
        judgeModel = next();
        break;
      case "--base-url":
        baseUrl = next();
        break;
      case "--out":
        outDir = resolve(next());
        break;
      case "--run-id":
        runId = next();
        break;
      case "--timeout-ms": {
        const n = Number.parseInt(next(), 10);
        if (!Number.isFinite(n) || n <= 0) throw new Error("Invalid --timeout-ms");
        timeoutOverrideMs = n;
        break;
      }
      case "--keep-tmp":
        keepTmp = true;
        break;
      case "--preflight":
        preflight = true;
        break;
      case "-h":
      case "--help":
        console.log(
          [
            "Usage: node bench/memorybench/run.ts [options]",
            "",
            "Options:",
            `  --suite <all|${ALL_SUITES.join("|")}|comma-list>  Suite(s) to run (default: all)`,
            "  --arm <no-memory|litemem|both>          Comparison arm(s) (default: both)",
            "  --tasks <id1,id2,...>                   Optional comma-separated task ID filter",
            "  --model <model>                         Tested model (default: gemini-4-hydrogen)",
            "  --judge-model <model>                   Judge model for 04-billing-doc (default: gpt-6.1-sol)",
            "  --base-url <url>                        OpenAI-compatible base URL (default: http://localhost:4141/v1)",
            "  --out <dir>                             Output artifact directory",
            "  --run-id <id>                           Run identifier",
            "  --timeout-ms <ms>                       Override per-turn timeout",
            "  --preflight                             Non-LLM smoke check: clone + install + verify base commit is RED",
            "  --keep-tmp                              Keep /tmp runtime directories after completion",
          ].join("\n"),
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const suites = parseSuiteArg(suiteArg);

  const arms: ArmName[] =
    armArg === "both"
      ? ["no-memory", "litemem"]
      : armArg === "no-memory" || armArg === "litemem"
        ? [armArg]
        : (() => {
            throw new Error(`Invalid --arm: ${armArg}`);
          })();

  const taskFilter = tasksArg
    ? new Set(
        tasksArg
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
      )
    : null;

  const resolvedOutDir =
    outDir ?? join(LITEMEM_REPO_ROOT, "artifacts", "memorybench", runId);

  return {
    suites,
    arms,
    taskFilter,
    model,
    judgeModel,
    baseUrl,
    outDir: resolvedOutDir,
    runId,
    timeoutOverrideMs,
    keepTmp,
    preflight,
  };
}

function logLine(msg: string): void {
  const ts = new Date().toISOString().slice(11, 19);
  process.stderr.write(`[${ts}] ${msg}\n`);
}

function formatMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

async function runPreflight(params: {
  opts: CliOptions;
  tmpRunRoot: string;
}): Promise<void> {
  const { opts, tmpRunRoot } = params;
  logLine(`=== Running non-LLM preflight for suites=[${opts.suites.join(",")}] ===`);
  await ensureLocalCaches(opts.suites);

  const results: Array<{
    suite: SuiteName;
    taskId: string;
    prepDurationMs: number;
    verifyDurationMs: number;
    basePassed: boolean;
    error?: string;
  }> = [];

  for (const suite of opts.suites) {
    const allTasks = getTasksForSuite(suite);
    const selectedTasks = opts.taskFilter
      ? allTasks.filter((t) => opts.taskFilter!.has(t.id) || opts.taskFilter!.has(`${suite}/${t.id}`))
      : [allTasks[0]!];

    const preflightDir = join(tmpRunRoot, "preflight", suite);
    mkdirSync(preflightDir, { recursive: true });

    for (const task of selectedTasks) {
      logLine(`[preflight][${suite}/${task.id}] Preparing workspace (installMode=${task.installMode})...`);
      try {
        const prepared = await prepareTaskWorkspace(task, preflightDir);
        logLine(
          `[preflight][${suite}/${task.id}] Workspace ready in ${formatMs(prepared.prepDurationMs)}; running hidden verifier on unmodified base commit...`,
        );
        const verification = await verifyTask({
          task,
          cwd: prepared.cwd,
          cargoTargetDir: prepared.cargoTargetDir,
          envOverrides: prepared.envOverrides,
          finalReply: "",
          judgeModel: opts.judgeModel,
          baseUrl: opts.baseUrl,
          apiKey: "",
        });
        results.push({
          suite,
          taskId: task.id,
          prepDurationMs: prepared.prepDurationMs,
          verifyDurationMs: verification.durationMs,
          basePassed: verification.passed,
          ...(verification.error ? { error: verification.error } : {}),
        });
        const statusLabel = verification.passed ? "UNEXPECTED_PASS_ON_BASE" : "CLEAN_RED_ON_BASE";
        logLine(
          `[preflight][${suite}/${task.id}] ${statusLabel} ` +
            `(prep=${formatMs(prepared.prepDurationMs)}, verify=${formatMs(verification.durationMs)})`,
        );
        const tail = (verification.stderr || verification.stdout || "").trim().slice(-300);
        if (tail) {
          logLine(`    verifier tail: ${tail.replace(/\s+/gu, " ").slice(0, 260)}`);
        }
      } finally {
        wipeSuiteWorkspaces(preflightDir);
      }
    }
  }

  const unexpectedPasses = results.filter((r) => r.basePassed);
  logLine(
    `=== Preflight summary: ${results.length} checked, ${results.length - unexpectedPasses.length} clean RED on base, ${unexpectedPasses.length} unexpected PASS ===`,
  );
  if (unexpectedPasses.length > 0) {
    throw new Error(
      `Preflight failed: base commit unexpectedly passed on ${unexpectedPasses.map((r) => `${r.suite}/${r.taskId}`).join(", ")}`,
    );
  }
}

async function runArmSuite(params: {
  opts: CliOptions;
  arm: ArmName;
  suite: SuiteName;
  tasks: readonly TaskSpec[];
  apiKey: string;
  tmpRunRoot: string;
}): Promise<ArmSuiteSummary> {
  const { opts, arm, suite, tasks, apiKey, tmpRunRoot } = params;
  const startedAt = new Date().toISOString();
  const armSuiteTmpDir = join(tmpRunRoot, arm, suite);
  const armSuiteOutDir = join(opts.outDir, arm, suite);
  mkdirSync(armSuiteOutDir, { recursive: true });

  const env = new IsolatedArmEnvironment({
    arm,
    armSuiteDir: armSuiteTmpDir,
    model: opts.model,
    baseUrl: opts.baseUrl,
    apiKey,
  });

  logLine(`=== Starting arm=${arm} suite=${suite} (${tasks.length} tasks) ===`);
  await env.init();
  if (env.litememUrl) {
    logLine(
      `  LiteMem daemon at ${env.litememDirectUrl} (telemetry proxy=${env.litememUrl}, llmProxy=${env.dshBaseUrl}, db=${env.litememDbPath})`,
    );
  }

  const taskRecords: TaskRunRecord[] = [];
  const totalUsage = emptyUsage();
  let totalAgentWallTimeMs = 0;
  let totalSteps = 0;
  let totalToolCalls = 0;
  let totalToolErrors = 0;

  try {
    for (const task of tasks) {
      const taskStartedAt = new Date().toISOString();
      const taskStartMs = Date.now();
      logLine(`[${arm}][${suite}/${task.id}] Preparing workspace...`);

      const beforeSnapshot = env.litememDbPath
        ? snapshotLiteMemDb(env.litememDbPath)
        : {
            activeCount: 0,
            totalCount: 0,
            revisionCount: 0,
            maxRevId: 0,
            activeMemories: [],
          };
      const beforeLogOffset = env.readLiteMemLogLength();

      const prepared = await prepareTaskWorkspace(task, armSuiteTmpDir);
      logLine(
        `[${arm}][${suite}/${task.id}] Workspace ready in ${formatMs(prepared.prepDurationMs)} (cwd=${prepared.cwd})`,
      );

      const turns: TurnRunMetrics[] = [];
      const allToolCalls: ToolCallRecord[] = [];
      let sessionId = "";
      let agentWallTimeMs = 0;
      const taskUsage = emptyUsage();
      const taskToolCallsByName: Record<string, number> = {};
      let taskSteps = 0;
      let taskToolCalls = 0;
      let taskToolErrors = 0;
      let lastFinalText = "";

      const perTurnTimeoutMs = opts.timeoutOverrideMs ?? task.timeoutMs;

      try {
        for (let ti = 0; ti < task.prompts.length; ti++) {
          const prompt = task.prompts[ti]!;
          logLine(
            `[${arm}][${suite}/${task.id}] Turn ${ti + 1}/${task.prompts.length}${sessionId ? ` (resume ${sessionId})` : " (new session)"}...`,
          );

          const turnMetrics = await env.runTurn({
            taskId: task.id,
            turnIndex: ti + 1,
            prompt,
            cwd: prepared.cwd,
            sessionId: sessionId || undefined,
            cargoTargetDir: prepared.cargoTargetDir,
            cargoHomeDir: prepared.cargoHomeDir,
            yarnCacheDir: prepared.yarnCacheDir,
            envOverrides: prepared.envOverrides,
            extraWritableDirs: prepared.extraWritableDirs,
            timeoutMs: perTurnTimeoutMs,
            rawEventsLogPath: join(armSuiteOutDir, `${task.id}.turn${ti + 1}.events.jsonl`),
            stderrLogPath: join(armSuiteOutDir, `${task.id}.turn${ti + 1}.stderr.log`),
          });

          turns.push(turnMetrics);
          allToolCalls.push(...turnMetrics.toolCallRecords);
          if (turnMetrics.sessionId) sessionId = turnMetrics.sessionId;
          if (turnMetrics.finalText) lastFinalText = turnMetrics.finalText;

          agentWallTimeMs += turnMetrics.wallTimeMs;
          taskSteps += turnMetrics.steps;
          taskToolCalls += turnMetrics.toolCallsTotal;
          taskToolErrors += turnMetrics.toolErrors;
          addUsageTotals(taskUsage, turnMetrics.usage);
          for (const [k, v] of Object.entries(turnMetrics.toolCallsByName)) {
            taskToolCallsByName[k] = (taskToolCallsByName[k] ?? 0) + v;
          }

          const turnCheck = isTurnCompleted(turnMetrics);
          logLine(
            `[${arm}][${suite}/${task.id}] Turn ${ti + 1} finished: exit=${turnMetrics.exitCode} ` +
              `reason=${turnMetrics.turnEndReasonKind ?? "missing"} timedOut=${turnMetrics.timedOut} ` +
              `wall=${formatMs(turnMetrics.wallTimeMs)} steps=${turnMetrics.steps} ` +
              `tools=${turnMetrics.toolCallsTotal} errs=${turnMetrics.toolErrors} ` +
              `in=${turnMetrics.usage.inputTokens} cacheRead=${turnMetrics.usage.cacheReadTokens} out=${turnMetrics.usage.outputTokens}`,
          );

          // Strict upstream `.stopOnFailure()` semantics: stop remaining turns on ANY
          // non-zero exit, timeout, or non-completed turn_end reason.
          if (!turnCheck.ok) {
            logLine(
              `[${arm}][${suite}/${task.id}] Stopping remaining turns due to turn ${ti + 1} failure (${turnCheck.reason})`,
            );
            break;
          }
        }

        const contaminationAudit = auditToolCallsForContamination(allToolCalls, {
          taskCwd: prepared.cwd,
          tmpRunRoot,
          dshHome: env.dshHome,
          outDir: opts.outDir,
          litememRepoRoot: LITEMEM_REPO_ROOT,
          cargoTargetDir: prepared.cargoTargetDir,
          cargoHomeDir: prepared.cargoHomeDir,
        });

        const gitDiffStat = await captureGitDiffStat(prepared.cwd);
        logLine(`[${arm}][${suite}/${task.id}] Running executable verifier...`);
        const verification = await verifyTask({
          task,
          cwd: prepared.cwd,
          cargoTargetDir: prepared.cargoTargetDir,
          envOverrides: prepared.envOverrides,
          finalReply: lastFinalText,
          judgeModel: opts.judgeModel,
          baseUrl: opts.baseUrl,
          apiKey,
        });

        const outcome = evaluateTaskOutcome({
          turns,
          turnsExpected: task.prompts.length,
          verification,
          contaminationAudit,
        });

        const litememAudit = await env.buildTaskLiteMemAudit({
          taskId: task.id,
          armSuiteOutDir,
          sessionId,
          beforeSnapshot,
          beforeLogOffset,
          toolCallsByName: taskToolCallsByName,
        });

        const record: TaskRunRecord = {
          runId: opts.runId,
          arm,
          suite,
          taskId: task.id,
          order: task.order,
          model: opts.model,
          baseCommit: task.baseCommit,
          sessionId,
          startedAt: taskStartedAt,
          finishedAt: new Date().toISOString(),
          prepDurationMs: prepared.prepDurationMs,
          agentWallTimeMs,
          verifyDurationMs: verification.durationMs,
          totalWallTimeMs: Date.now() - taskStartMs,
          turnsCompleted: outcome.turnsCompleted,
          turnsExpected: task.prompts.length,
          stepsTotal: taskSteps,
          toolCallsTotal: taskToolCalls,
          toolCallsByName: taskToolCallsByName,
          toolErrorsTotal: taskToolErrors,
          usage: taskUsage,
          cacheReadShare: computeCacheReadShare(taskUsage),
          turns,
          verification,
          contaminated: outcome.contaminated,
          contaminationAudit,
          passed: outcome.passed,
          failureReason: outcome.failureReason,
          litememAudit,
          ...(gitDiffStat ? { gitDiffStat } : {}),
        };

        taskRecords.push(record);
        totalAgentWallTimeMs += agentWallTimeMs;
        totalSteps += taskSteps;
        totalToolCalls += taskToolCalls;
        totalToolErrors += taskToolErrors;
        addUsageTotals(totalUsage, taskUsage);

        writeFileSync(
          join(armSuiteOutDir, `${task.id}.result.json`),
          `${JSON.stringify(record, null, 2)}\n`,
          "utf8",
        );

        const verdictLabel = record.contaminated
          ? "CONTAMINATED"
          : record.passed
            ? "PASS"
            : "FAIL";
        const memNote = litememAudit
          ? ` | mem: active ${litememAudit.activeMemoriesBefore}->${litememAudit.activeMemoriesAfter}, ` +
            `boot=${litememAudit.bootstrapBlocksInjected}, recall=${litememAudit.recallBlocksInjected}, ` +
            `watcher=${litememAudit.forkWatcherBlocksInjected} ` +
            `(W:${litememAudit.shadowSummary.watchTriggers}t/${litememAudit.shadowSummary.watchRounds}r/${litememAudit.shadowSummary.watchSelectedIds.length}sel ` +
            `E:${litememAudit.shadowSummary.extractTriggers}t/+${litememAudit.shadowSummary.extractCreateCalls}/~${litememAudit.shadowSummary.extractUpdateCalls}/-${litememAudit.shadowSummary.extractDeleteCalls}), ` +
            `revs=+${litememAudit.revisionsDelta.length}`
          : "";
        logLine(
          `[${arm}][${suite}/${task.id}] VERDICT: ${verdictLabel} ` +
            `(turns=${record.turnsCompleted}/${record.turnsExpected}, ` +
            `groups=${verification.groups.filter((g) => g.passed).length}/${verification.groups.length}, ` +
            `agent=${formatMs(agentWallTimeMs)}, cacheRead=${formatPct(record.cacheReadShare)})${memNote}`,
        );
        if (record.failureReason) {
          logLine(`    REASON: ${record.failureReason}`);
        }
        if (record.contaminated) {
          for (const v of contaminationAudit.violations) {
            logLine(`    CONTAMINATION [${v.category}] turn=${v.turnIndex} tool=${v.tool}: ${v.detail}`);
          }
        }
        if (!verification.passed) {
          for (const g of verification.groups) {
            if (!g.passed) {
              logLine(`    FAIL group "${g.name}": ${g.details ?? "failed"}`);
            }
          }
        }
      } finally {
        // Always wipe previous task's implementation code and hidden probe/test files
        // immediately after verification completes so nothing leaks to subsequent tasks.
        wipeSuiteWorkspaces(armSuiteTmpDir);
      }
    }

    const finalLiteMemSnapshot = env.litememDbPath
      ? snapshotLiteMemDb(env.litememDbPath)
      : null;

    if (finalLiteMemSnapshot) {
      writeFileSync(
        join(armSuiteOutDir, "litemem-final-db.json"),
        `${JSON.stringify(finalLiteMemSnapshot, null, 2)}\n`,
        "utf8",
      );
      env.copyLiteMemServerLog(join(armSuiteOutDir, "litemem-server.log"));
    }

    const tasksPassed = taskRecords.filter((r) => r.passed).length;
    const tasksContaminated = taskRecords.filter((r) => r.contaminated).length;
    const tasksFailed = taskRecords.length - tasksPassed;
    const summary: ArmSuiteSummary = {
      runId: opts.runId,
      arm,
      suite,
      model: opts.model,
      judgeModel: opts.judgeModel,
      startedAt,
      finishedAt: new Date().toISOString(),
      tasksRun: taskRecords.length,
      tasksPassed,
      tasksFailed,
      tasksContaminated,
      passRate: taskRecords.length > 0 ? tasksPassed / taskRecords.length : 0,
      totalAgentWallTimeMs,
      totalSteps,
      totalToolCalls,
      totalToolErrors,
      usage: totalUsage,
      cacheReadShare: computeCacheReadShare(totalUsage),
      finalLiteMemSnapshot,
      tasks: taskRecords,
    };

    writeFileSync(
      join(armSuiteOutDir, "summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      "utf8",
    );
    return summary;
  } finally {
    await env.close();
  }
}

function escapeMdCell(text: string): string {
  return text.replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");
}

export function renderMarkdownReport(
  opts: Pick<CliOptions, "runId" | "model" | "baseUrl" | "judgeModel" | "suites" | "arms">,
  summaries: readonly ArmSuiteSummary[],
): string {
  const lines: string[] = [
    `# MemoryBench Local DSH Evaluation Report (${opts.runId})`,
    "",
    `- **Model**: \`${opts.model}\` via \`${opts.baseUrl}\` (\`github-copilot-live\`)`,
    `- **Judge Model** (\`04-billing-doc\`): \`${opts.judgeModel}\``,
    `- **Suites**: ${opts.suites.join(", ")}`,
    `- **Arms**: ${opts.arms.join(", ")}`,
    "",
    "## Summary Matrix",
    "",
    "| Suite | Arm | Pass Rate | Contaminated | Agent Time | Steps | Tool Calls | Tool Errors | Input Tokens | Cache Read | Cache Share | Output Tokens | Final Active Memories |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];

  for (const s of summaries) {
    lines.push(
      `| ${s.suite} | ${s.arm} | ${s.tasksPassed}/${s.tasksRun} (${formatPct(s.passRate)}) | ${s.tasksContaminated} | ${formatMs(s.totalAgentWallTimeMs)} | ${s.totalSteps} | ${s.totalToolCalls} | ${s.totalToolErrors} | ${s.usage.inputTokens} | ${s.usage.cacheReadTokens} | ${formatPct(s.cacheReadShare)} | ${s.usage.outputTokens} | ${s.finalLiteMemSnapshot ? s.finalLiteMemSnapshot.activeCount : "-"} |`,
    );
  }

  for (const s of summaries) {
    lines.push("", `## ${s.suite} — ${s.arm}`, "");
    lines.push(
      "| Task | Result | Turns | Agent Time | Steps | Tools | Errors | Input | Cache Read | Cache Share | Output | LiteMem (boot/recall/watch/shadow/revs) | Failure / Contamination Reason |",
      "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|",
    );
    for (const t of s.tasks) {
      const verdict = t.contaminated ? "CONTAMINATED" : t.passed ? "PASS" : "FAIL";
      const lm = t.litememAudit
        ? `b=${t.litememAudit.bootstrapBlocksInjected} r=${t.litememAudit.recallBlocksInjected} w=${t.litememAudit.forkWatcherBlocksInjected} ` +
          `W=${t.litememAudit.shadowSummary.watchTriggers}t/${t.litememAudit.shadowSummary.watchSelectedIds.length}sel ` +
          `E=${t.litememAudit.shadowSummary.extractTriggers}t/+${t.litememAudit.shadowSummary.extractCreateCalls}/~${t.litememAudit.shadowSummary.extractUpdateCalls}/-${t.litememAudit.shadowSummary.extractDeleteCalls} ` +
          `rev=+${t.litememAudit.revisionsDelta.length} (${t.litememAudit.activeMemoriesBefore}->${t.litememAudit.activeMemoriesAfter})`
        : "-";
      const reasonCell = t.failureReason ? escapeMdCell(t.failureReason) : "-";
      lines.push(
        `| ${t.taskId} | ${verdict} | ${t.turnsCompleted}/${t.turnsExpected} | ${formatMs(t.agentWallTimeMs)} | ${t.stepsTotal} | ${t.toolCallsTotal} | ${t.toolErrorsTotal} | ${t.usage.inputTokens} | ${t.usage.cacheReadTokens} | ${formatPct(t.cacheReadShare)} | ${t.usage.outputTokens} | ${lm} | ${reasonCell} |`,
      );
    }
  }

  const contaminatedRecords = summaries.flatMap((s) =>
    s.tasks.filter((t) => t.contaminated).map((t) => ({ suite: s.suite, arm: s.arm, task: t })),
  );
  if (contaminatedRecords.length > 0) {
    lines.push("", "## Contamination Disclosures", "");
    for (const { suite, arm, task } of contaminatedRecords) {
      lines.push(`- **${suite} / ${arm} / ${task.taskId}** (invalidated):`);
      for (const v of task.contaminationAudit.violations) {
        lines.push(
          `  - turn ${v.turnIndex}, tool \`${v.tool}\`, category \`${v.category}\`, target \`${v.rawTarget}\`: ${v.detail}`,
        );
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
  installProcessCleanupHandlers();
  const opts = parseCliArgs(process.argv.slice(2));

  const tmpRunRoot = join("/tmp", "litemem-memorybench-runs", opts.runId);
  mkdirSync(tmpRunRoot, { recursive: true });

  if (opts.preflight) {
    try {
      await runPreflight({ opts, tmpRunRoot });
    } finally {
      if (!opts.keepTmp) {
        rmSync(tmpRunRoot, { recursive: true, force: true });
      }
    }
    return;
  }

  const apiKey = resolveLocalApiKey();
  mkdirSync(opts.outDir, { recursive: true });

  logLine(
    `MemoryBench local DSH runner starting: runId=${opts.runId} model=${opts.model} suites=[${opts.suites.join(",")}] arms=[${opts.arms.join(",")}]`,
  );
  await ensureLocalCaches(opts.suites);

  const allSummaries: ArmSuiteSummary[] = [];

  try {
    for (const suite of opts.suites) {
      const allTasks = getTasksForSuite(suite);
      const selectedTasks = opts.taskFilter
        ? allTasks.filter((t) => opts.taskFilter!.has(t.id) || opts.taskFilter!.has(`${suite}/${t.id}`))
        : allTasks;

      if (selectedTasks.length === 0) {
        logLine(`No tasks matched filter in suite=${suite}; skipping.`);
        continue;
      }

      for (const arm of opts.arms) {
        const summary = await runArmSuite({
          opts,
          arm,
          suite,
          tasks: selectedTasks,
          apiKey,
          tmpRunRoot,
        });
        allSummaries.push(summary);
      }
    }

    const reportMd = renderMarkdownReport(opts, allSummaries);
    writeFileSync(join(opts.outDir, "report.md"), reportMd, "utf8");
    writeFileSync(
      join(opts.outDir, "all-summaries.json"),
      `${JSON.stringify(allSummaries, null, 2)}\n`,
      "utf8",
    );
    logLine(`Report written to ${join(opts.outDir, "report.md")}`);
    process.stdout.write(reportMd);
  } finally {
    if (!opts.keepTmp) {
      rmSync(tmpRunRoot, { recursive: true, force: true });
    }
  }
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isMainModule) {
  main().catch((err) => {
    process.stderr.write(
      `[memorybench] fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
