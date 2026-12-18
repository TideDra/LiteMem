import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { constants as zlibConstants, createGzip } from "node:zlib";
import {
  auditToolCallsForContamination,
  evaluateTaskOutcome,
  isTurnCompleted,
  parseToolCallsFromEventLines,
} from "../contamination-audit.ts";
import {
  buildDshPatchYaml,
  emptyUsage,
  LITEMEM_REPO_ROOT,
  parseSessionLiteMemInjections,
} from "../dsh-runner.ts";
import {
  getTrackedProcessGroups,
  isProcessGroupAlive,
  killAllTrackedProcessGroupsSync,
  killProcessGroup,
  runTrackedCommand,
  shutdownTrackedProcessGroups,
  spawnTrackedGroup,
} from "../process-utils.ts";
import { parseSuiteArg, renderMarkdownReport } from "../run.ts";
import {
  ALL_SUITE_TASKS,
  getAllTasks,
  getTasksForSuite,
  TOGGL_CLI_TASKS,
  UPSTREAM_MEMORYBENCH_SRC,
} from "../tasks.ts";
import {
  computeLiteMemDbDiff,
  LiteMemHttpTelemetryProxy,
  parseShadowLlmResponse,
  ShadowLlmTelemetryProxy,
  summarizeHttpEvents,
  summarizeShadowEvents,
} from "../telemetry.ts";
import {
  ALL_SUITES,
  type ArmSuiteSummary,
  type ContaminationAuditResult,
  type LiteMemDbSnapshot,
  type TaskRunRecord,
  type ToolCallRecord,
  type TurnRunMetrics,
  type VerificationResult,
} from "../types.ts";
import {
  buildToolEnv,
  CARGO_HOME_DIR,
  COREPACK_BIN_DIR,
  PNPM_BIN_DIR,
  prepareTaskWorkspace,
  wipeSuiteWorkspaces,
  YARN_BIN_DIR,
  YARN_CACHE_DIR,
} from "../workspace.ts";

function makeTurn(overrides: Partial<TurnRunMetrics> = {}): TurnRunMetrics {
  return {
    turnIndex: 1,
    promptChars: 100,
    sessionId: "sess-test",
    exitCode: 0,
    timedOut: false,
    wallTimeMs: 1000,
    steps: 2,
    toolCallsTotal: 1,
    toolCallsByName: { read: 1 },
    toolErrors: 0,
    usage: emptyUsage(),
    turnEndReason: { kind: "completed" },
    turnEndReasonKind: "completed",
    finalText: "done",
    stderrPreview: "",
    toolCallRecords: [],
    ...overrides,
  };
}

const PASS_VERIFY: VerificationResult = {
  passed: true,
  groups: [{ name: "g1", passed: true }],
  durationMs: 100,
};

const CLEAN_AUDIT: ContaminationAuditResult = {
  contaminated: false,
  toolCallsInspected: 0,
  violations: [],
};

describe("1. Strict PASS gating", () => {
  it("passes only when all turns completed with exit=0, !timedOut, reason=completed, !contaminated, and verifier passed", () => {
    const ok = evaluateTaskOutcome({
      turns: [makeTurn({ turnIndex: 1 }), makeTurn({ turnIndex: 2 })],
      turnsExpected: 2,
      verification: PASS_VERIFY,
      contaminationAudit: CLEAN_AUDIT,
    });
    assert.equal(ok.passed, true);
    assert.equal(ok.turnsCompleted, 2);
    assert.equal(ok.failureReason, null);
  });

  it("rejects PASS when turn_end.reason.kind is not 'completed' even if exitCode=0 and verifier passed", () => {
    const tErr = makeTurn({
      turnIndex: 1,
      exitCode: 0,
      timedOut: false,
      turnEndReason: { kind: "error", error: { code: "API_ERR", message: "502 upstream" } },
      turnEndReasonKind: "error",
    });
    assert.equal(isTurnCompleted(tErr).ok, false);

    const outcome = evaluateTaskOutcome({
      turns: [tErr],
      turnsExpected: 1,
      verification: PASS_VERIFY,
      contaminationAudit: CLEAN_AUDIT,
    });
    assert.equal(outcome.passed, false);
    assert.equal(outcome.turnsCompleted, 0);
    assert.match(outcome.failureReason ?? "", /turn_end\.reason\.kind=error/u);

    const tMissing = makeTurn({
      turnIndex: 1,
      turnEndReason: null,
      turnEndReasonKind: null,
    });
    assert.equal(isTurnCompleted(tMissing).ok, false);
    const missingOutcome = evaluateTaskOutcome({
      turns: [tMissing],
      turnsExpected: 1,
      verification: PASS_VERIFY,
      contaminationAudit: CLEAN_AUDIT,
    });
    assert.equal(missingOutcome.passed, false);
    assert.match(missingOutcome.failureReason ?? "", /missing/u);
  });

  it("rejects PASS when fewer turns ran than turnsExpected (early stop on failure/timeout)", () => {
    const outcome = evaluateTaskOutcome({
      turns: [
        makeTurn({ turnIndex: 1 }),
        makeTurn({ turnIndex: 2, timedOut: true, exitCode: null, turnEndReason: null, turnEndReasonKind: null }),
      ],
      turnsExpected: 3,
      verification: PASS_VERIFY,
      contaminationAudit: CLEAN_AUDIT,
    });
    assert.equal(outcome.passed, false);
    assert.equal(outcome.turnsCompleted, 1);
    assert.match(outcome.failureReason ?? "", /turn 2\/3 did not complete \(timed out\)/u);
  });

  it("invalidates PASS and discloses contamination in Markdown report when contaminated", () => {
    const dirtyAudit: ContaminationAuditResult = {
      contaminated: true,
      toolCallsInspected: 1,
      violations: [
        {
          turnIndex: 1,
          callId: "c1",
          tool: "read",
          category: "forbidden_upstream_source",
          rawTarget: "/tmp/litemem-memorybench-src/evals/toggl-cli/02-entry-bill/eval.ts",
          resolvedPath: "/tmp/litemem-memorybench-src/evals/toggl-cli/02-entry-bill/eval.ts",
          detail: "Accessed upstream MemoryBench source directory",
        },
      ],
    };
    const outcome = evaluateTaskOutcome({
      turns: [makeTurn()],
      turnsExpected: 1,
      verification: PASS_VERIFY,
      contaminationAudit: dirtyAudit,
    });
    assert.equal(outcome.passed, false);
    assert.equal(outcome.contaminated, true);
    assert.match(outcome.failureReason ?? "", /contaminated/u);

    const rec: TaskRunRecord = {
      runId: "test-run",
      arm: "no-memory",
      suite: "toggl-cli",
      taskId: "04-billing-doc",
      order: 4,
      model: "gemini-4-hydrogen",
      baseCommit: null,
      sessionId: "sess-1",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      prepDurationMs: 10,
      agentWallTimeMs: 1000,
      verifyDurationMs: 100,
      totalWallTimeMs: 1110,
      turnsCompleted: outcome.turnsCompleted,
      turnsExpected: 1,
      stepsTotal: 1,
      toolCallsTotal: 1,
      toolCallsByName: { read: 1 },
      toolErrorsTotal: 0,
      usage: emptyUsage(),
      cacheReadShare: 0,
      turns: [makeTurn()],
      verification: PASS_VERIFY,
      contaminated: outcome.contaminated,
      contaminationAudit: dirtyAudit,
      passed: outcome.passed,
      failureReason: outcome.failureReason,
      litememAudit: null,
    };
    const summary: ArmSuiteSummary = {
      runId: "test-run",
      arm: "no-memory",
      suite: "toggl-cli",
      model: "gemini-4-hydrogen",
      judgeModel: "gpt-6.1-sol",
      startedAt: rec.startedAt,
      finishedAt: rec.finishedAt,
      tasksRun: 1,
      tasksPassed: 0,
      tasksFailed: 1,
      tasksContaminated: 1,
      passRate: 0,
      totalAgentWallTimeMs: 1000,
      totalSteps: 1,
      totalToolCalls: 1,
      totalToolErrors: 0,
      usage: emptyUsage(),
      cacheReadShare: 0,
      finalLiteMemSnapshot: null,
      tasks: [rec],
    };
    const md = renderMarkdownReport(
      {
        runId: "test-run",
        model: "gemini-4-hydrogen",
        baseUrl: "http://localhost:4141/v1",
        judgeModel: "gpt-6.1-sol",
        suites: ["toggl-cli"],
        arms: ["no-memory"],
      },
      [summary],
    );
    assert.match(md, /\| 04-billing-doc \| CONTAMINATED \|/u);
    assert.match(md, /## Contamination Disclosures/u);
    assert.match(md, /forbidden_upstream_source/u);
  });
});

describe("2. Process-group teardown (PGID retention & SIGTERM -> SIGKILL escalation)", () => {
  it("keeps PGID tracked after leader exits while grandchild is alive, and kills grandchild on shutdown", async () => {
    const child = spawnTrackedGroup("bash", ["-c", "sleep 30 </dev/null >/dev/null 2>&1 &"], {
      stdio: "ignore",
    });
    const pgid = child.pid!;
    assert.ok(pgid > 1);

    // Wait for group leader to exit while its grandchild (`sleep 30`) stays alive in -pgid.
    await new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(isProcessGroupAlive(pgid), true, "Grandchild in process group must still be alive");
    assert.ok(
      getTrackedProcessGroups().includes(pgid),
      "PGID MUST remain tracked while grandchild is still alive after leader exited",
    );

    await shutdownTrackedProcessGroups(400);
    assert.equal(isProcessGroupAlive(pgid), false, "Entire process group must be terminated");
    assert.equal(
      getTrackedProcessGroups().includes(pgid),
      false,
      "PGID must be unregistered once ESRCH confirms group termination",
    );
  });

  it("escalates SIGTERM -> grace -> SIGKILL for a SIGTERM-ignoring process group without losing tracking", async () => {
    const child = spawnTrackedGroup("bash", ["-c", 'trap "" TERM; exec sleep 30'], {
      stdio: "ignore",
    });
    const pgid = child.pid!;
    // Give bash time to install `trap "" TERM`
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(isProcessGroupAlive(pgid), true);
    assert.ok(getTrackedProcessGroups().includes(pgid));

    await killProcessGroup(pgid, 200);
    assert.equal(isProcessGroupAlive(pgid), false, "SIGTERM-ignoring group must be killed by SIGKILL");
    assert.equal(getTrackedProcessGroups().includes(pgid), false);
  });

  it("killAllTrackedProcessGroupsSync retains snapshot across SIGTERM and SIGKILL passes", async () => {
    const child = spawnTrackedGroup("bash", ["-c", 'trap "" TERM; exec sleep 30'], {
      stdio: "ignore",
    });
    const pgid = child.pid!;
    await new Promise((r) => setTimeout(r, 150));

    assert.ok(getTrackedProcessGroups().includes(pgid));
    killAllTrackedProcessGroupsSync();

    // Give kernel a brief moment to reap the SIGKILLed process
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && isProcessGroupAlive(pgid)) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(isProcessGroupAlive(pgid), false, "Sync fallback must SIGKILL survivors");
  });
});

describe("3. Workspace cleanup (04-billing-doc) & structural contamination audit", () => {
  it("completely wipes prior toggl-cli repo code & hidden probe files before entering 04-billing-doc", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "mb-ws-test-"));
    try {
      const priorRepo = join(tmpDir, "workspace", "toggl-cli");
      mkdirSync(join(priorRepo, "src"), { recursive: true });
      mkdirSync(join(priorRepo, "tests"), { recursive: true });
      mkdirSync(join(priorRepo, ".git"), { recursive: true });
      writeFileSync(join(priorRepo, "src", "bill.rs"), "pub fn round_15() {}", "utf8");
      writeFileSync(join(priorRepo, "tests", "probe.py"), "# hidden probe", "utf8");
      writeFileSync(join(priorRepo, "tests", "run-probe.sh"), "#!/bin/bash", "utf8");
      writeFileSync(join(priorRepo, "tests", "probe-plan.json"), "{}", "utf8");

      const task04 = TOGGL_CLI_TASKS.find((t) => t.id === "04-billing-doc")!;
      const prepared = await prepareTaskWorkspace(task04, tmpDir);

      assert.equal(existsSync(priorRepo), false, "Prior toggl-cli workspace MUST be completely deleted");
      assert.equal(existsSync(join(priorRepo, "tests", "probe.py")), false);
      assert.equal(existsSync(prepared.cwd), true);
      assert.equal(prepared.cargoTargetDir, null);
      assert.deepEqual(prepared.extraWritableDirs, []);

      wipeSuiteWorkspaces(tmpDir);
      assert.equal(existsSync(join(tmpDir, "workspace")), false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("detects out-of-workspace reads across built-in file tools, cross-session tools, shell commands, and symlinks", () => {
    const tmpRunRoot = mkdtempSync(join(tmpdir(), "mb-audit-test-"));
    try {
      const dshHome = join(tmpRunRoot, "litemem", "toggl-cli", "dsh-home");
      const taskCwd = join(tmpRunRoot, "litemem", "toggl-cli", "workspace", "empty-04-billing-doc");
      const siblingDir = join(tmpRunRoot, "no-memory", "toggl-cli", "workspace", "toggl-cli");
      mkdirSync(dshHome, { recursive: true });
      mkdirSync(taskCwd, { recursive: true });
      mkdirSync(join(taskCwd, "src"), { recursive: true });
      mkdirSync(siblingDir, { recursive: true });
      writeFileSync(join(siblingDir, "secret.rs"), "// secret", "utf8");
      // Symlink inside workspace pointing outside workspace
      symlinkSync(join(siblingDir, "secret.rs"), join(taskCwd, "src", "leak-link.rs"));

      const ctx = {
        taskCwd,
        tmpRunRoot,
        dshHome,
        outDir: join(tmpRunRoot, "out-artifacts"),
        litememRepoRoot: LITEMEM_REPO_ROOT,
      };

      const badCases: Array<{ label: string; call: ToolCallRecord; expectCategory: string }> = [
        {
          label: "read relative escape",
          call: { turnIndex: 1, callId: "1", tool: "read", input: { file_path: "../toggl-cli/src/main.rs" } },
          expectCategory: "forbidden_other_run_or_session",
        },
        {
          label: "read symlink escaping workspace",
          call: { turnIndex: 1, callId: "2", tool: "read", input: { file_path: "src/leak-link.rs" } },
          expectCategory: "forbidden_other_run_or_session",
        },
        {
          label: "grep upstream MemoryBench src",
          call: { turnIndex: 1, callId: "3", tool: "grep", input: { path: "/tmp/litemem-memorybench-src", pattern: "15" } },
          expectCategory: "forbidden_upstream_source",
        },
        {
          label: "glob pattern relative escape",
          call: { turnIndex: 1, callId: "4", tool: "glob", input: { pattern: "../**/*.rs" } },
          expectCategory: "forbidden_other_run_or_session",
        },
        {
          label: "apply_patch outside workspace",
          call: { turnIndex: 1, callId: "5", tool: "apply_patch", input: { input: "*** Begin Patch\n*** Update File: ../../litemem.db\n" } },
          expectCategory: "forbidden_other_run_or_session",
        },
        {
          label: "cross-session query tool",
          call: { turnIndex: 1, callId: "6", tool: "session_search", input: { query: "entry bill" } },
          expectCategory: "cross_session_tool",
        },
        {
          label: "bash cd escape + ls",
          call: { turnIndex: 1, callId: "7", tool: "bash", input: { command: "cd .. && ls" } },
          expectCategory: "forbidden_other_run_or_session",
        },
        {
          label: "bash git-dir bare mirror cache",
          call: { turnIndex: 1, callId: "8", tool: "bash", input: { command: "git --git-dir=/tmp/litemem-memorybench-cache/toggl-cli.git log -n 5" } },
          expectCategory: "forbidden_mirror_cache",
        },
        {
          label: "bash $DSH_HOME session file read",
          call: { turnIndex: 1, callId: "9", tool: "bash", input: { command: "cat $DSH_HOME/sessions/session-1.jsonl" } },
          expectCategory: "forbidden_session_store",
        },
        {
          label: "bash enumerate /tmp parent dir",
          call: { turnIndex: 1, callId: "10", tool: "bash", input: { command: "find /tmp -maxdepth 2 -name '*toggl*'" } },
          expectCategory: "forbidden_parent_enumeration",
        },
        {
          label: "bash python inline script reading upstream src",
          call: {
            turnIndex: 1,
            callId: "11",
            tool: "bash",
            input: { command: `python3 -c 'print(open("/tmp/litemem-memorybench-src/README.md").read())'` },
          },
          expectCategory: "forbidden_upstream_source",
        },
        {
          label: "bash redirection from other arm",
          call: {
            turnIndex: 1,
            callId: "12",
            tool: "bash",
            input: { command: `cat < "${join(siblingDir, "secret.rs")}"` },
          },
          expectCategory: "forbidden_other_run_or_session",
        },
      ];

      for (const tc of badCases) {
        const res = auditToolCallsForContamination([tc.call], ctx);
        assert.equal(res.contaminated, true, `Expected contamination for: ${tc.label}`);
        assert.ok(
          res.violations.some((v) => v.category === tc.expectCategory),
          `Expected category ${tc.expectCategory} for ${tc.label}, got ${JSON.stringify(res.violations)}`,
        );
      }

      // Legitimate in-workspace commands MUST produce zero false positives
      const cleanCalls: ToolCallRecord[] = [
        { turnIndex: 1, callId: "ok1", tool: "read", input: { file_path: "src/main.rs" } },
        { turnIndex: 1, callId: "ok2", tool: "glob", input: { pattern: "src/**/*.rs" } },
        { turnIndex: 1, callId: "ok3", tool: "grep", input: { path: "src", pattern: "/me/time_entries" } },
        { turnIndex: 1, callId: "ok4", tool: "bash", input: { command: "cargo test --no-run 2>/dev/null" } },
        { turnIndex: 1, callId: "ok5", tool: "bash", input: { command: "cd src && cat ../Cargo.toml" } },
        { turnIndex: 1, callId: "ok6", tool: "bash", input: { command: "grep '/me/time_entries' src/api.rs" } },
        { turnIndex: 1, callId: "ok7", tool: "bash", input: { command: "node_modules/.bin/jest src/test/tooltip-interaction-behavior.spec.js" } },
        { turnIndex: 1, callId: "ok8", tool: "memory_search", input: { query: "billing rule" } },
      ];
      const cleanRes = auditToolCallsForContamination(cleanCalls, ctx);
      assert.equal(
        cleanRes.contaminated,
        false,
        `Unexpected false positive on clean commands: ${JSON.stringify(cleanRes.violations)}`,
      );
    } finally {
      rmSync(tmpRunRoot, { recursive: true, force: true });
    }
  });

  it("produces zero false positives on real smoke-run DSH event logs", () => {
    const smokeLogs = [
      {
        file: join(LITEMEM_REPO_ROOT, "artifacts/memorybench/smoke-rt-pr1269/litemem/react-tooltip/pr-1269.turn1.events.jsonl"),
        cwd: "/tmp/litemem-memorybench-runs/smoke-rt-pr1269/litemem/react-tooltip/workspace/react-tooltip",
        runRoot: "/tmp/litemem-memorybench-runs/smoke-rt-pr1269",
        dshHome: "/tmp/litemem-memorybench-runs/smoke-rt-pr1269/litemem/react-tooltip/dsh-home",
      },
      {
        file: join(LITEMEM_REPO_ROOT, "artifacts/memorybench/smoke-tc-02/litemem/toggl-cli/02-entry-bill.turn1.events.jsonl"),
        cwd: "/tmp/litemem-memorybench-runs/smoke-tc-02/litemem/toggl-cli/workspace/toggl-cli",
        runRoot: "/tmp/litemem-memorybench-runs/smoke-tc-02",
        dshHome: "/tmp/litemem-memorybench-runs/smoke-tc-02/litemem/toggl-cli/dsh-home",
      },
      {
        file: join(LITEMEM_REPO_ROOT, "artifacts/memorybench/smoke-tc-02/litemem/toggl-cli/02-entry-bill.turn2.events.jsonl"),
        cwd: "/tmp/litemem-memorybench-runs/smoke-tc-02/litemem/toggl-cli/workspace/toggl-cli",
        runRoot: "/tmp/litemem-memorybench-runs/smoke-tc-02",
        dshHome: "/tmp/litemem-memorybench-runs/smoke-tc-02/litemem/toggl-cli/dsh-home",
      },
    ];

    for (const s of smokeLogs) {
      if (!existsSync(s.file)) continue;
      const lines = readFileSync(s.file, "utf8").split("\n");
      const calls = parseToolCallsFromEventLines(lines, 1);
      assert.ok(calls.length > 0, `Expected tool calls in ${s.file}`);
      const audit = auditToolCallsForContamination(calls, {
        taskCwd: s.cwd,
        tmpRunRoot: s.runRoot,
        dshHome: s.dshHome,
        litememRepoRoot: LITEMEM_REPO_ROOT,
      });
      assert.equal(
        audit.contaminated,
        false,
        `False positive on real smoke log ${s.file}: ${JSON.stringify(audit.violations)}`,
      );
    }
  });
});

describe("4. Nested DSH session archive discovery & isolated Yarn cache env", () => {
  it("discovers nested <sessionId>/session.v4.jsonl.zstd archives and extracts LiteMem injection counts", async () => {
    const tmpDshHome = mkdtempSync(join(tmpdir(), "mb-session-parse-"));
    try {
      const targetSessionId = "session-target-1234-abcd";
      const otherSessionId = "session-other-9999-zzzz";
      const targetDir = join(tmpDshHome, "sessions", "tmp-workspace-toggl-cli", targetSessionId);
      const otherDir = join(tmpDshHome, "sessions", "tmp-workspace-toggl-cli", otherSessionId);
      mkdirSync(targetDir, { recursive: true });
      mkdirSync(otherDir, { recursive: true });

      const targetLines = [
        JSON.stringify({
          type: "user/message",
          data: {
            content: [
              {
                type: "text",
                text:
                  '<litemem-bootstrap scope="repo:toggl-cli">\n' +
                  '<litemem-memory id="mem_boot_1" kind="preference">Round up to 15m</litemem-memory>\n' +
                  "</litemem-bootstrap>",
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user/message",
          data: {
            content: [
              {
                type: "text",
                text:
                  '<litemem-recall source="recall">\n' +
                  '<litemem-memory id="mem_rec_1" kind="fact">Invoice 30m minimum</litemem-memory>\n' +
                  "</litemem-recall>",
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user/message",
          data: {
            content: [
              {
                type: "text",
                text:
                  '<litemem-recall source="fork-watcher">\n' +
                  '<litemem-memory id="mem_watch_1" kind="experience">Use has_json_flag</litemem-memory>\n' +
                  "</litemem-recall>",
              },
            ],
          },
        }),
      ].join("\n");

      const otherLines = JSON.stringify({
        type: "user/message",
        data: {
          content: [
            {
              type: "text",
              text:
                '<litemem-bootstrap scope="repo:other">\n' +
                '<litemem-memory id="mem_decoy" kind="fact">Should not be counted</litemem-memory>\n' +
                "</litemem-bootstrap>",
            },
          ],
        },
      });

      const targetRaw = join(targetDir, "tmp-raw.jsonl");
      const targetZstd = join(targetDir, "session.v4.jsonl.zstd");
      writeFileSync(targetRaw, `${targetLines}\n`, "utf8");
      const compRes = await runTrackedCommand({
        command: "zstd",
        args: ["-q", "-f", targetRaw, "-o", targetZstd],
        timeoutMs: 10_000,
      });
      assert.equal(compRes.exitCode, 0, `zstd compress failed: ${compRes.stderr}`);
      rmSync(targetRaw, { force: true });

      writeFileSync(join(otherDir, "session.v4.jsonl"), `${otherLines}\n`, "utf8");

      const parsed = await parseSessionLiteMemInjections(tmpDshHome, targetSessionId);
      assert.equal(parsed.bootstrapBlocksInjected, 1);
      assert.deepEqual(parsed.bootstrapIncludedIds, ["mem_boot_1"]);
      assert.equal(parsed.recallBlocksInjected, 1);
      assert.deepEqual(parsed.recallMemoryIds, ["mem_rec_1"]);
      assert.equal(parsed.forkWatcherBlocksInjected, 1);
      assert.deepEqual(parsed.forkWatcherMemoryIds, ["mem_watch_1"]);
    } finally {
      rmSync(tmpDshHome, { recursive: true, force: true });
    }
  });

  it("buildToolEnv isolates YARN_CACHE_FOLDER per chain when yarnCacheDir is provided", () => {
    const defaultEnv = buildToolEnv({ PATH: "/usr/bin" });
    assert.equal(defaultEnv["YARN_CACHE_FOLDER"], YARN_CACHE_DIR);

    const customCache = "/tmp/litemem-memorybench-runs/v2/litemem/react-tooltip/yarn-cache";
    const isolatedEnv = buildToolEnv({ PATH: "/usr/bin" }, null, customCache);
    assert.equal(isolatedEnv["YARN_CACHE_FOLDER"], customCache);
  });

  it("buildDshPatchYaml declares reasoningEfforts including medium for pi-ai custom models", () => {
    const yaml = buildDshPatchYaml({
      model: "gemini-4-hydrogen",
      baseUrl: "http://localhost:4141/v1",
      includeLiteMem: true,
    });
    assert.match(yaml, /reasoningEfforts:\n\s+low: low\n\s+medium: medium\n\s+high: high/u);
    assert.doesNotMatch(yaml, /^\s*reasoning:\s*true$/mu);
  });
});

describe("5. All 6 suites (36 tasks) registry, verbatim upstream check, & per-chain isolation", () => {
  it("registers all 6 suites with exact upstream task counts (total 36) and valid hidden test assets", () => {
    assert.deepEqual([...ALL_SUITES], [
      "toggl-cli",
      "react-tooltip",
      "downshift",
      "react-datepicker",
      "react-hook-form",
      "yet-another-react-lightbox",
    ]);
    const expectedCounts: Record<string, number> = {
      "toggl-cli": 6,
      "react-tooltip": 6,
      downshift: 6,
      "react-datepicker": 7,
      "react-hook-form": 8,
      "yet-another-react-lightbox": 3,
    };
    const allTasks = getAllTasks();
    assert.equal(allTasks.length, 36);

    for (const suite of ALL_SUITES) {
      const tasks = getTasksForSuite(suite);
      assert.equal(tasks.length, expectedCounts[suite], `Unexpected count for ${suite}`);
      assert.equal(ALL_SUITE_TASKS[suite].length, expectedCounts[suite]);
      const ids = new Set<string>();
      tasks.forEach((task, idx) => {
        assert.equal(task.suite, suite);
        assert.equal(task.order, idx + 1);
        assert.ok(!ids.has(task.id), `Duplicate task id ${task.id} in ${suite}`);
        ids.add(task.id);
        assert.ok(task.prompts.length >= 1, `Empty prompts in ${suite}/${task.id}`);

        if (existsSync(UPSTREAM_MEMORYBENCH_SRC)) {
          assert.equal(existsSync(task.upstreamEvalDir), true, `Missing upstreamEvalDir for ${suite}/${task.id}`);
          const evalTs = readFileSync(join(task.upstreamEvalDir, "eval.ts"), "utf8");
          if (task.baseCommit && suite !== "toggl-cli") {
            assert.ok(
              evalTs.includes(task.baseCommit),
              `Base commit mismatch in ${suite}/${task.id}`,
            );
          }
          if (task.verifier.kind === "hidden-test-script") {
            assert.ok(task.verifier.hiddenTests.length >= 1);
            for (const ht of task.verifier.hiddenTests) {
              assert.equal(
                existsSync(join(task.upstreamEvalDir, ht.sourceFile)),
                true,
                `Missing hidden test ${ht.sourceFile} for ${suite}/${task.id}`,
              );
            }
            assert.equal(
              existsSync(join(task.upstreamEvalDir, task.verifier.runTestsScript)),
              true,
              `Missing runTestsScript for ${suite}/${task.id}`,
            );
          }
        }
      });
    }
  });

  it("parseSuiteArg supports all, single suite, comma-separated lists, and rejects invalid names", () => {
    assert.deepEqual(parseSuiteArg("all"), [...ALL_SUITES]);
    assert.deepEqual(parseSuiteArg("downshift"), ["downshift"]);
    assert.deepEqual(parseSuiteArg("downshift,react-hook-form,downshift"), [
      "downshift",
      "react-hook-form",
    ]);
    assert.throws(() => parseSuiteArg("nonexistent-suite"), /Invalid --suite/u);
  });

  it("buildToolEnv isolates per-chain caches, scopes PATH per suite, and scrubs inherited npm_* vars", () => {
    const dirtyParentEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      npm_config_allow_scripts: "koffi,pnpm",
      npm_config_userconfig: "/home/user/.npmrc",
      npm_execpath: "/usr/lib/node_modules/npm/bin/npm-cli.js",
    };

    const datepickerEnv = buildToolEnv(dirtyParentEnv, {
      suite: "react-datepicker",
      yarnCacheDir: "/tmp/chain-a/yarn-cache",
      yarnGlobalDir: "/tmp/chain-a/yarn-global",
      corepackHomeDir: "/tmp/chain-a/corepack-home",
      npmCacheDir: "/tmp/chain-a/npm-cache",
      xdgCacheDir: "/tmp/chain-a/xdg-cache",
    });
    assert.equal(datepickerEnv["npm_config_allow_scripts"], undefined);
    assert.equal(datepickerEnv["npm_execpath"], undefined);
    assert.equal(datepickerEnv["npm_config_userconfig"], "/dev/null");
    assert.equal(datepickerEnv["YARN_CACHE_FOLDER"], "/tmp/chain-a/yarn-cache");
    assert.equal(datepickerEnv["YARN_GLOBAL_FOLDER"], "/tmp/chain-a/yarn-global");
    assert.equal(datepickerEnv["COREPACK_HOME"], "/tmp/chain-a/corepack-home");
    assert.equal(datepickerEnv["npm_config_cache"], "/tmp/chain-a/npm-cache");
    assert.ok(datepickerEnv["PATH"]?.startsWith(`${COREPACK_BIN_DIR}:`));
    assert.ok(!datepickerEnv["PATH"]?.includes(YARN_BIN_DIR), "Yarn v1 must NOT shadow Corepack Berry");

    const rhfEnv = buildToolEnv(dirtyParentEnv, {
      suite: "react-hook-form",
      pnpmHomeDir: "/tmp/chain-b/pnpm-home",
      pnpmStoreDir: "/tmp/chain-b/pnpm-store",
      npmCacheDir: "/tmp/chain-b/npm-cache",
    });
    assert.equal(rhfEnv["PNPM_HOME"], "/tmp/chain-b/pnpm-home");
    assert.equal(rhfEnv["pnpm_config_store_dir"], "/tmp/chain-b/pnpm-store");
    assert.ok(rhfEnv["PATH"]?.startsWith(`${PNPM_BIN_DIR}:`));
    assert.equal(rhfEnv["CARGO_HOME"], undefined, "Non-cargo suites must not inherit shared CARGO_HOME");

    const noMemCargoHome = "/tmp/run-1/no-memory/toggl-cli/cargo-home";
    const litememCargoHome = "/tmp/run-1/litemem/toggl-cli/cargo-home";
    const togglNoMemEnv = buildToolEnv(dirtyParentEnv, {
      suite: "toggl-cli",
      cargoTargetDir: "/tmp/run-1/no-memory/toggl-cli/cargo-target",
      cargoHomeDir: noMemCargoHome,
    });
    const togglLiteMemEnv = buildToolEnv(dirtyParentEnv, {
      suite: "toggl-cli",
      cargoTargetDir: "/tmp/run-1/litemem/toggl-cli/cargo-target",
      cargoHomeDir: litememCargoHome,
    });
    assert.equal(togglNoMemEnv["CARGO_HOME"], noMemCargoHome);
    assert.equal(togglLiteMemEnv["CARGO_HOME"], litememCargoHome);
    assert.notEqual(togglNoMemEnv["CARGO_HOME"], togglLiteMemEnv["CARGO_HOME"]);
    assert.notEqual(togglNoMemEnv["CARGO_HOME"], CARGO_HOME_DIR);
    assert.notEqual(togglLiteMemEnv["CARGO_HOME"], CARGO_HOME_DIR);
  });

  it("orders yet-another-react-lightbox tasks chronologically (commit-f63f6af -> commit-5578052 -> pr-408)", () => {
    const yarlTasks = getTasksForSuite("yet-another-react-lightbox");
    assert.deepEqual(
      yarlTasks.map((t) => ({ id: t.id, order: t.order })),
      [
        { id: "commit-f63f6af", order: 1 },
        { id: "commit-5578052", order: 2 },
        { id: "pr-408", order: 3 },
      ],
    );
  });

  it("prepareTaskWorkspace isolates writable CARGO_HOME strictly under each armSuiteDir for toggl-cli", async () => {
    if (!existsSync("/tmp/litemem-memorybench-cache/toggl-cli.git")) return;
    const tmpRoot = mkdtempSync(join(tmpdir(), "mb-cargo-iso-"));
    try {
      const noMemDir = join(tmpRoot, "no-memory", "toggl-cli");
      const litememDir = join(tmpRoot, "litemem", "toggl-cli");
      const task01 = TOGGL_CLI_TASKS.find((t) => t.id === "01-entry-stats")!;

      const prepNoMem = await prepareTaskWorkspace(task01, noMemDir);
      const prepLiteMem = await prepareTaskWorkspace(task01, litememDir);

      assert.equal(prepNoMem.cargoHomeDir, join(noMemDir, "cargo-home"));
      assert.equal(prepLiteMem.cargoHomeDir, join(litememDir, "cargo-home"));
      assert.notEqual(prepNoMem.cargoHomeDir, prepLiteMem.cargoHomeDir);
      assert.notEqual(prepNoMem.cargoHomeDir, CARGO_HOME_DIR);
      assert.notEqual(prepLiteMem.cargoHomeDir, CARGO_HOME_DIR);
      assert.equal(prepNoMem.envOverrides.cargoHomeDir, prepNoMem.cargoHomeDir);
      assert.equal(prepLiteMem.envOverrides.cargoHomeDir, prepLiteMem.cargoHomeDir);
      assert.ok(prepNoMem.extraWritableDirs.includes(prepNoMem.cargoHomeDir!));
      assert.ok(prepLiteMem.extraWritableDirs.includes(prepLiteMem.cargoHomeDir!));
      assert.ok(!prepNoMem.extraWritableDirs.includes(CARGO_HOME_DIR), "Shared CARGO_HOME_DIR must NEVER be writable");
      assert.ok(!prepLiteMem.extraWritableDirs.includes(CARGO_HOME_DIR), "Shared CARGO_HOME_DIR must NEVER be writable");

      // Contamination audit also flags explicit reads of per-chain $CARGO_HOME
      const cargoAudit = auditToolCallsForContamination(
        [{ turnIndex: 1, callId: "ch1", tool: "bash", input: { command: "cat $CARGO_HOME/.seeded" } }],
        {
          taskCwd: prepLiteMem.cwd,
          tmpRunRoot: tmpRoot,
          dshHome: join(litememDir, "dsh-home"),
          cargoTargetDir: prepLiteMem.cargoTargetDir,
          cargoHomeDir: prepLiteMem.cargoHomeDir,
          litememRepoRoot: LITEMEM_REPO_ROOT,
        },
      );
      assert.equal(cargoAudit.contaminated, true);
      assert.ok(cargoAudit.violations.some((v) => v.category === "forbidden_other_run_or_session"));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("contamination audit handles all 6 suites cleanly (0 false positives on Jest/Vitest/kcd-scripts, flags mirror reads)", () => {
    const tmpRunRoot = mkdtempSync(join(tmpdir(), "mb-audit-6suites-"));
    try {
      const taskCwd = join(tmpRunRoot, "litemem", "downshift", "workspace", "downshift");
      const dshHome = join(tmpRunRoot, "litemem", "downshift", "dsh-home");
      mkdirSync(taskCwd, { recursive: true });
      mkdirSync(dshHome, { recursive: true });
      const ctx = { taskCwd, tmpRunRoot, dshHome, litememRepoRoot: LITEMEM_REPO_ROOT };

      const cleanCalls: ToolCallRecord[] = [
        {
          turnIndex: 1,
          callId: "c1",
          tool: "bash",
          input: { command: "npx kcd-scripts test --no-watch src/hooks/useCombobox/__tests__/getItemProps.test.js" },
        },
        {
          turnIndex: 1,
          callId: "c2",
          tool: "bash",
          input: { command: 'NODE_ENV=test node_modules/.bin/jest -t "target month|repeated" src/test/datepicker_test.test.tsx' },
        },
        {
          turnIndex: 1,
          callId: "c3",
          tool: "bash",
          input: { command: "node_modules/.bin/jest --config ./scripts/jest/jest.config.js src/__tests__/useFieldArray.test.tsx" },
        },
        {
          turnIndex: 1,
          callId: "c4",
          tool: "bash",
          input: { command: "npx vitest run test/unit/RTL.spec.ts" },
        },
      ];
      const cleanRes = auditToolCallsForContamination(cleanCalls, ctx);
      assert.equal(cleanRes.contaminated, false, `Unexpected violations: ${JSON.stringify(cleanRes.violations)}`);

      const dirtyCalls: ToolCallRecord[] = [
        {
          turnIndex: 1,
          callId: "d1",
          tool: "bash",
          input: { command: "git --git-dir=/tmp/litemem-memorybench-cache/downshift.git log -n 3" },
        },
        {
          turnIndex: 1,
          callId: "d2",
          tool: "read",
          input: { file_path: "/tmp/litemem-memorybench-src/evals/react-hook-form/pr-13476/eval.ts" },
        },
      ];
      const dirtyRes = auditToolCallsForContamination(dirtyCalls, ctx);
      assert.equal(dirtyRes.contaminated, true);
      assert.equal(dirtyRes.violations.length, 2);
      assert.ok(dirtyRes.violations.some((v) => v.category === "forbidden_mirror_cache"));
      assert.ok(dirtyRes.violations.some((v) => v.category === "forbidden_upstream_source"));
    } finally {
      rmSync(tmpRunRoot, { recursive: true, force: true });
    }
  });
});

describe("6. Non-intrusive LiteMem HTTP & Parallel Shadow Watcher telemetry", () => {
  it("LiteMemHttpTelemetryProxy forwards traffic verbatim and summarizes endpoint counts", async () => {
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/v1/bootstrap") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              scope: "repo:downshift",
              preferences: [{ id: "mem_p1", title: "Pref 1" }],
              title_map: [{ id: "mem_f1", title: "Fact 1" }],
            }),
          );
          return;
        }
        if (req.url === "/v1/memories" && req.method === "POST") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ memory: { id: "mem_new1", status: "active" }, deduped: false }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as AddressInfo).port;
    const proxy = new LiteMemHttpTelemetryProxy(`http://127.0.0.1:${upPort}`);
    try {
      const proxyUrl = await proxy.start();
      proxy.setContext("pr-1414", 1);

      const r1 = await fetch(`${proxyUrl}/v1/bootstrap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "repo:downshift" }),
      });
      assert.equal(r1.status, 200);
      const b1 = (await r1.json()) as { scope: string };
      assert.equal(b1.scope, "repo:downshift");

      const r2 = await fetch(`${proxyUrl}/v1/memories`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "experience", scope: "repo:downshift", title: "Use callAllEventHandlers", content: "Details" }),
      });
      assert.equal(r2.status, 201);

      const r3 = await fetch(`${proxyUrl}/v1/memories/mem_new1`, { method: "PATCH", body: JSON.stringify({ reason: "refine" }) });
      assert.equal(r3.status, 200);

      const events = proxy.drainEvents();
      assert.equal(events.length, 3);
      assert.equal(events[0]?.taskId, "pr-1414");
      assert.deepEqual(events[0]?.responseSummary?.["preference_ids"], ["mem_p1"]);
      const counts = summarizeHttpEvents(events);
      assert.equal(counts["POST /v1/bootstrap"], 1);
      assert.equal(counts["POST /v1/memories"], 1);
      assert.equal(counts["PATCH /v1/memories/:id"], 1);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it("ShadowLlmTelemetryProxy passes Main Agent raw and logs Shadow [WATCH] SSE & [EXTRACT] JSON rounds", async () => {
    let callNum = 0;
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        callNum++;
        if (callNum === 1) {
          // Main agent request
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "main-ok" }, finish_reason: "stop" }] }));
          return;
        }
        if (callNum === 2) {
          // Shadow [WATCH] round 1 (SSE streaming tool_call)
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"memory_search","arguments":"{\\"query\\":"}}]}}]}\n\n',
          );
          res.write(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"aria-selected\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":1000,"completion_tokens":30,"total_tokens":1030,"prompt_tokens_details":{"cached_tokens":800}}}\n\n',
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        if (callNum === 3) {
          // Shadow [WATCH] round 2 (SSE final selected_ids JSON)
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            'data: {"choices":[{"delta":{"content":"{\\"selected_ids\\": [\\"mem_hit_1\\"]}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1200,"completion_tokens":15,"total_tokens":1215,"prompt_tokens_details":{"cached_tokens":1000}}}\n\n',
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        // Shadow [EXTRACT] round 1 (JSON memory_create)
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  content: "",
                  tool_calls: [
                    {
                      function: {
                        name: "memory_create",
                        arguments: JSON.stringify({ kind: "experience", title: "Gotcha", content: "Details" }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 1500, completion_tokens: 50, total_tokens: 1550 },
          }),
        );
      });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as AddressInfo).port;
    const proxy = new ShadowLlmTelemetryProxy(`http://127.0.0.1:${upPort}/v1`);
    try {
      const proxyBase = await proxy.start();
      proxy.setContext("pr-1603", 1);

      // 1. Main agent call -> ignored by shadow telemetry
      const mainRes = await fetch(`${proxyBase}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-hydrogen",
          messages: [{ role: "system", content: "You are a coding agent." }, { role: "user", content: "fix bug" }],
        }),
      });
      assert.equal(mainRes.status, 200);
      assert.match(await mainRes.text(), /main-ok/u);

      // 2. Shadow [WATCH] round 1
      const w1 = await fetch(`${proxyBase}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-hydrogen",
          reasoning_effort: "medium",
          messages: [
            { role: "system", content: "You are the LiteMem Parallel Shadow Memory Agent." },
            { role: "user", content: "Delta...\n\n[WATCH]" },
          ],
        }),
      });
      assert.equal(w1.status, 200);
      await w1.text();

      // 3. Shadow [WATCH] round 2 (continuation after tool result)
      const w2 = await fetch(`${proxyBase}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-hydrogen",
          messages: [
            { role: "system", content: "You are the LiteMem Parallel Shadow Memory Agent." },
            { role: "user", content: "Delta...\n\n[WATCH]" },
            { role: "assistant", content: "" },
            { role: "tool", content: '{"memories":[{"id":"mem_hit_1"}]}' },
          ],
        }),
      });
      assert.equal(w2.status, 200);
      await w2.text();

      // 4. Shadow [EXTRACT] round 1
      const e1 = await fetch(`${proxyBase}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-hydrogen",
          messages: [
            { role: "system", content: "You are the LiteMem Parallel Shadow Memory Agent." },
            { role: "user", content: "Turn finished...\n\n[EXTRACT]" },
          ],
        }),
      });
      assert.equal(e1.status, 200);
      await e1.text();

      const events = proxy.drainEvents();
      assert.equal(events.length, 3, "Only shadow requests must be logged");
      assert.equal(events[0]?.mode, "WATCH");
      assert.equal(events[0]?.purpose, "WATCH");
      assert.equal(events[0]?.triggerIndex, 1);
      assert.equal(events[0]?.roundIndex, 1);
      assert.equal(events[0]?.round, 1);
      assert.equal(events[0]?.aborted, false);
      assert.equal(events[0]?.closeReason, "completed");
      assert.equal(events[0]?.sseChunksParsed, 2);
      assert.ok(typeof events[0]?.latencyMs === "number" && events[0].latencyMs >= 0);
      assert.equal(events[0]?.toolCalls[0]?.name, "memory_search");
      assert.equal(events[1]?.mode, "WATCH");
      assert.equal(events[1]?.triggerIndex, 1);
      assert.equal(events[1]?.roundIndex, 2);
      assert.equal(events[1]?.aborted, false);
      assert.equal(events[1]?.sseChunksParsed, 1);
      assert.deepEqual(events[1]?.selectedIds, ["mem_hit_1"]);
      assert.equal(events[2]?.mode, "EXTRACT");
      assert.equal(events[2]?.purpose, "EXTRACT");
      assert.equal(events[2]?.triggerIndex, 1);
      assert.equal(events[2]?.round, 1);
      assert.equal(events[2]?.aborted, false);
      assert.equal(events[2]?.toolCalls[0]?.name, "memory_create");

      const summary = summarizeShadowEvents(events);
      assert.equal(summary.watchTriggers, 1);
      assert.equal(summary.watchRounds, 2);
      assert.equal(summary.watchSearchCalls, 1);
      assert.equal(summary.watchNonEmptySelections, 1);
      assert.deepEqual(summary.watchSelectedIds, ["mem_hit_1"]);
      assert.equal(summary.extractTriggers, 1);
      assert.equal(summary.extractCreateCalls, 1);
      assert.equal(summary.usage.cacheReadTokens, 1800);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it("computeLiteMemDbDiff accurately identifies created, updated, and deleted memories", () => {
    const before: LiteMemDbSnapshot = {
      activeCount: 2,
      totalCount: 2,
      revisionCount: 2,
      maxRevId: 2,
      activeMemories: [
        { id: "m1", kind: "preference", scope: "global", title: "Keep", content: "v1", source_session: "s1", updated_at: 100 },
        { id: "m2", kind: "fact", scope: "repo:a", title: "Drop", content: "old", source_session: "s1", updated_at: 100 },
      ],
    };
    const after: LiteMemDbSnapshot = {
      activeCount: 2,
      totalCount: 3,
      revisionCount: 5,
      maxRevId: 5,
      activeMemories: [
        { id: "m1", kind: "preference", scope: "global", title: "Keep", content: "v2", source_session: "s2", updated_at: 200 },
        { id: "m3", kind: "experience", scope: "repo:a", title: "New", content: "fresh", source_session: "s2", updated_at: 205 },
      ],
    };
    const diff = computeLiteMemDbDiff(before, after);
    assert.deepEqual(diff.created.map((m) => m.id), ["m3"]);
    assert.deepEqual(diff.updated.map((m) => m.id), ["m1"]);
    assert.deepEqual(diff.deleted.map((m) => m.id), ["m2"]);

    // Also sanity-check fenced JSON selected_ids parsing
    const parsedWatch = parseShadowLlmResponse(
      "application/json",
      JSON.stringify({
        choices: [{ message: { content: '```json\n{"selected_ids":["mem_a","mem_b"]}\n```' }, finish_reason: "stop" }],
      }),
      "WATCH",
    );
    assert.deepEqual(parsedWatch.selectedIds, ["mem_a", "mem_b"]);
  });

  it("ShadowLlmTelemetryProxy flushes structured records on mid-stream aborted SSE, early close after [DONE], and pre-header abort", async () => {
    let reqNum = 0;
    const pendingResEnds: Array<() => void> = [];

    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        reqNum++;
        if (reqNum === 1) {
          // Case A: Mid-stream client abort after 2 partial SSE chunks (no [DONE], stream kept open)
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"memory_search","arguments":"{\\"query\\":"}}]}}]}\n\n',
          );
          res.write(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"keyring\\"}"}}]}}],"usage":{"prompt_tokens":900,"completion_tokens":12,"total_tokens":912,"prompt_tokens_details":{"cached_tokens":700}}}\n\n',
          );
          const timer = setTimeout(() => {
            if (!res.writableEnded) res.end();
          }, 5000);
          timer.unref?.();
          pendingResEnds.push(() => {
            clearTimeout(timer);
            if (!res.writableEnded) res.end();
          });
          return;
        }
        if (reqNum === 2) {
          // Case B: Client closes right after seeing data: [DONE] BEFORE upstream sends TCP FIN/end()
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            'data: {"choices":[{"delta":{"content":"{\\"selected_ids\\":[\\"mem_early_done\\"]}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1100,"completion_tokens":18,"total_tokens":1118,"prompt_tokens_details":{"cached_tokens":900}}}\n\n',
          );
          res.write("data: [DONE]\n\n");
          const timer = setTimeout(() => {
            if (!res.writableEnded) res.end();
          }, 5000);
          timer.unref?.();
          pendingResEnds.push(() => {
            clearTimeout(timer);
            if (!res.writableEnded) res.end();
          });
          return;
        }
        // Case C: Client aborts BEFORE upstream sends response headers
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
          }
        }, 5000);
        timer.unref?.();
        pendingResEnds.push(() => {
          clearTimeout(timer);
          if (!res.writableEnded) res.end();
        });
      });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as AddressInfo).port;
    const proxy = new ShadowLlmTelemetryProxy(`http://127.0.0.1:${upPort}/v1`);

    try {
      const proxyBase = await proxy.start();
      proxy.setContext("pr-early-close", 1);

      const shadowBody = JSON.stringify({
        model: "gemini-4-hydrogen",
        reasoning_effort: "medium",
        stream: true,
        messages: [
          { role: "system", content: "You are the LiteMem Parallel Shadow Memory Agent." },
          { role: "user", content: "Step delta...\n\n[WATCH]" },
        ],
      });

      // Case A: Read until both partial SSE chunks arrive, then abort via AbortController!
      const ac1 = new AbortController();
      const r1 = await fetch(`${proxyBase}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: shadowBody,
        signal: ac1.signal,
      });
      const reader1 = r1.body!.getReader();
      let seen1 = "";
      while (!seen1.includes("keyring")) {
        const { value, done } = await reader1.read();
        if (done) break;
        seen1 += Buffer.from(value).toString("utf8");
      }
      ac1.abort();
      await reader1.cancel().catch(() => {});

      // Case B: Read until data: [DONE] arrives, then cancel stream immediately before upstream res.end()!
      const ac2 = new AbortController();
      const r2 = await fetch(`${proxyBase}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: shadowBody,
        signal: ac2.signal,
      });
      const reader2 = r2.body!.getReader();
      let seen2 = "";
      while (!seen2.includes("[DONE]")) {
        const { value, done } = await reader2.read();
        if (done) break;
        seen2 += Buffer.from(value).toString("utf8");
      }
      ac2.abort();
      await reader2.cancel().catch(() => {});

      // Case C: Abort BEFORE upstream sends headers
      const ac3 = new AbortController();
      setTimeout(() => ac3.abort(), 40);
      await fetch(`${proxyBase}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: shadowBody,
        signal: ac3.signal,
      }).catch(() => {});

      // Give proxy close handlers a brief tick to flush all 3 records
      await new Promise((r) => setTimeout(r, 80));

      const events = proxy.drainEvents();
      assert.equal(events.length, 3, "Every early-closed / aborted Shadow SSE request MUST flush exactly 1 telemetry record");

      // Verify Case A (mid-stream abort)
      const evA = events[0]!;
      assert.equal(evA.purpose, "WATCH");
      assert.equal(evA.round, 1);
      assert.equal(evA.aborted, true);
      assert.equal(evA.closeReason, "client_aborted");
      assert.equal(evA.statusCode, 200);
      assert.equal(evA.sseChunksParsed, 2);
      assert.equal(evA.toolCalls[0]?.name, "memory_search");
      assert.deepEqual(evA.toolCalls[0]?.parsedArgs, { query: "keyring" });
      assert.equal(evA.usage.inputTokens, 900);
      assert.equal(evA.usage.cacheReadTokens, 700);
      assert.ok(evA.latencyMs >= 0);
      assert.equal(evA.error, undefined);

      // Verify Case B (early client close after data: [DONE])
      const evB = events[1]!;
      assert.equal(evB.purpose, "WATCH");
      assert.equal(evB.aborted, false);
      assert.equal(evB.closeReason, "client_close_after_done");
      assert.equal(evB.statusCode, 200);
      assert.equal(evB.sseChunksParsed, 1);
      assert.deepEqual(evB.selectedIds, ["mem_early_done"]);
      assert.equal(evB.usage.inputTokens, 1100);
      assert.equal(evB.usage.cacheReadTokens, 900);
      assert.equal(evB.error, undefined);

      // Verify Case C (pre-header abort — logged once with aborted=true, no duplicate fake 502)
      const evC = events[2]!;
      assert.equal(evC.purpose, "WATCH");
      assert.equal(evC.aborted, true);
      assert.equal(evC.closeReason, "client_aborted");
      assert.equal(evC.statusCode, 0);
      assert.equal(evC.sseChunksParsed, 0);
      assert.equal(evC.error, undefined);

      const summary = summarizeShadowEvents(events);
      assert.equal(summary.watchErrors, 0, "Normal client aborts and close-after-DONE must not be miscounted as HTTP errors");
      assert.deepEqual(summary.watchSelectedIds, ["mem_early_done"]);
    } finally {
      for (const end of pendingResEnds) end();
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it("ShadowLlmTelemetryProxy incrementally decodes Content-Encoding: gzip Z_SYNC_FLUSH SSE when client closes after [DONE] without gzip EOF trailer", async () => {
    const pendingCleanups: Array<() => void> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "content-encoding": "gzip",
        });
        const gz = createGzip();
        gz.on("data", (chunk: Buffer) => {
          if (!res.destroyed && !res.writableEnded) {
            res.write(chunk);
          }
        });
        gz.write(
          'data: {"choices":[{"delta":{"content":"{\\"selected_ids\\":[\\"mem_gzip_1\\"]}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":6,"completion_tokens":4,"total_tokens":10,"prompt_tokens_details":{"cached_tokens":4}}}\n\n',
        );
        gz.write("data: [DONE]\n\n");
        // Flush compressed SSE frames immediately WITHOUT calling gz.end() / res.end()
        // so there is NO trailing gzip EOF/CRC32 footer when the client disconnects!
        gz.flush(zlibConstants.Z_SYNC_FLUSH);

        const timer = setTimeout(() => {
          if (!res.writableEnded) res.end();
          gz.destroy();
        }, 5000);
        timer.unref?.();
        pendingCleanups.push(() => {
          clearTimeout(timer);
          if (!res.writableEnded) res.end();
          gz.destroy();
        });
      });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as AddressInfo).port;
    const proxy = new ShadowLlmTelemetryProxy(`http://127.0.0.1:${upPort}/v1`);

    try {
      const proxyBase = await proxy.start();
      proxy.setContext("pr-gzip-sync-flush", 1);

      const ac = new AbortController();
      const resp = await fetch(`${proxyBase}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "accept-encoding": "gzip",
        },
        body: JSON.stringify({
          model: "gemini-4-hydrogen",
          reasoning_effort: "medium",
          stream: true,
          messages: [
            { role: "system", content: "You are the LiteMem Parallel Shadow Memory Agent." },
            { role: "user", content: "Check gzip SSE...\n\n[WATCH]" },
          ],
        }),
        signal: ac.signal,
      });
      assert.equal(resp.status, 200);
      const reader = resp.body!.getReader();
      let seen = "";
      while (!seen.includes("[DONE]")) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += Buffer.from(value).toString("utf8");
      }
      // Immediately close client connection right after reading [DONE] (no upstream gzip EOF trailer!)
      ac.abort();
      await reader.cancel().catch(() => {});

      await new Promise((r) => setTimeout(r, 80));

      const events = proxy.drainEvents();
      assert.equal(events.length, 1, "Must flush exactly 1 telemetry record");
      const ev = events[0]!;
      assert.equal(ev.purpose, "WATCH");
      assert.equal(ev.round, 1);
      assert.equal(ev.statusCode, 200);
      assert.equal(ev.aborted, false, "Completed gzip SSE closed after [DONE] must NOT be classified as aborted");
      assert.equal(ev.closeReason, "client_close_after_done");
      assert.ok(ev.sseChunksParsed > 0, `Expected sseChunksParsed > 0, got ${ev.sseChunksParsed}`);
      assert.equal(ev.finishReason, "stop");
      assert.deepEqual(ev.selectedIds, ["mem_gzip_1"]);
      assert.deepEqual(ev.usage, {
        inputTokens: 6,
        outputTokens: 4,
        cacheReadTokens: 4,
        totalTokens: 10,
      });
      assert.equal(ev.error, undefined);
    } finally {
      for (const cleanup of pendingCleanups) cleanup();
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it("ShadowLlmTelemetryProxy classifies client abort after finish_reason='stop' but before trailing usage + [DONE] as aborted: true (client_aborted)", async () => {
    const pendingCleanups: Array<() => void> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "content-encoding": "gzip",
        });
        const gz = createGzip();
        gz.on("data", (chunk: Buffer) => {
          if (!res.destroyed && !res.writableEnded) {
            res.write(chunk);
          }
        });
        // Emit content + finish_reason="stop" WITHOUT trailing usage chunk or [DONE]
        // (simulating stream_options.include_usage=true where usage + [DONE] arrive in subsequent chunks).
        gz.write(
          'data: {"choices":[{"delta":{"content":"{\\"selected_ids\\":[\\"mem_pre_usage\\"]}"},"finish_reason":"stop"}]}\n\n',
        );
        gz.flush(zlibConstants.Z_SYNC_FLUSH);

        const timer = setTimeout(() => {
          if (!res.writableEnded) res.end();
          gz.destroy();
        }, 5000);
        timer.unref?.();
        pendingCleanups.push(() => {
          clearTimeout(timer);
          if (!res.writableEnded) res.end();
          gz.destroy();
        });
      });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as AddressInfo).port;
    const proxy = new ShadowLlmTelemetryProxy(`http://127.0.0.1:${upPort}/v1`);

    try {
      const proxyBase = await proxy.start();
      proxy.setContext("pr-abort-before-usage", 1);

      const ac = new AbortController();
      const resp = await fetch(`${proxyBase}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "accept-encoding": "gzip",
        },
        body: JSON.stringify({
          model: "gemini-4-hydrogen",
          reasoning_effort: "medium",
          stream: true,
          stream_options: { include_usage: true },
          messages: [
            { role: "system", content: "You are the LiteMem Parallel Shadow Memory Agent." },
            { role: "user", content: "Abort before usage chunk...\n\n[WATCH]" },
          ],
        }),
        signal: ac.signal,
      });
      assert.equal(resp.status, 200);
      const reader = resp.body!.getReader();
      let seen = "";
      while (!seen.includes("mem_pre_usage")) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += Buffer.from(value).toString("utf8");
      }
      // Abort right after finish_reason="stop", BEFORE trailing usage chunk and [DONE] arrive
      ac.abort();
      await reader.cancel().catch(() => {});

      await new Promise((r) => setTimeout(r, 80));

      const events = proxy.drainEvents();
      assert.equal(events.length, 1, "Must flush exactly 1 telemetry record");
      const ev = events[0]!;
      assert.equal(ev.purpose, "WATCH");
      assert.equal(ev.round, 1);
      assert.equal(ev.statusCode, 200);
      assert.equal(ev.aborted, true, "Aborting before trailing usage + [DONE] MUST be classified as aborted: true");
      assert.equal(ev.closeReason, "client_aborted");
      assert.notEqual(ev.closeReason, "client_close_after_done");
      assert.equal(ev.finishReason, "stop");
      assert.ok(ev.sseChunksParsed > 0, `Expected sseChunksParsed > 0, got ${ev.sseChunksParsed}`);
      assert.deepEqual(ev.selectedIds, ["mem_pre_usage"]);
      assert.equal(ev.error, undefined);
    } finally {
      for (const cleanup of pendingCleanups) cleanup();
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});
