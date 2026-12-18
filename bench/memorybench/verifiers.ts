import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { runTrackedCommand } from "./process-utils.ts";
import { UPSTREAM_MEMORYBENCH_SRC } from "./tasks.ts";
import type {
  HiddenTestScriptVerifierSpec,
  JudgeResult,
  ProbeCaseResult,
  TaskSpec,
  TogglDocJudgeVerifierSpec,
  TogglProbeVerifierSpec,
  VerificationGroupResult,
  VerificationResult,
} from "./types.ts";
import { buildToolEnv, type ToolEnvOverrides } from "./workspace.ts";

export function resolveLocalApiKey(): string {
  const envKey = process.env["MEMORYBENCH_API_KEY"] ?? process.env["COPILOT_LOCAL_API_KEY"] ?? process.env["OPENAI_API_KEY"];
  if (envKey && envKey.trim().length > 0) {
    return envKey.trim();
  }
  const configPath = join(homedir(), ".local", "share", "copilot-api", "config.json");
  const raw = readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw) as { auth?: { apiKeys?: unknown } };
  const keys = parsed.auth?.apiKeys;
  if (Array.isArray(keys)) {
    const first = keys.find((k): k is string => typeof k === "string" && k.trim().length > 0);
    if (first) return first.trim();
  }
  throw new Error(
    "Unable to resolve local API key for http://localhost:4141/v1 (checked env and ~/.local/share/copilot-api/config.json).",
  );
}

async function verifyTogglProbe(
  spec: TogglProbeVerifierSpec,
  cwd: string,
  cargoTargetDir: string | null,
  envOverrides?: ToolEnvOverrides,
): Promise<VerificationResult> {
  const started = Date.now();
  const supportDir = join(UPSTREAM_MEMORYBENCH_SRC, "evals", "toggl-cli", "_support");
  const testsDir = join(cwd, "tests");
  mkdirSync(testsDir, { recursive: true });

  // Inject hidden probe ONLY after the agent finishes (exact upstream contract).
  copyFileSync(join(supportDir, "probe.py"), join(testsDir, "probe.py"));
  copyFileSync(join(supportDir, "run-probe.sh"), join(testsDir, "run-probe.sh"));
  writeFileSync(
    join(testsDir, "probe-plan.json"),
    JSON.stringify(spec.plan, null, 2),
    "utf8",
  );

  const env = buildToolEnv(process.env, envOverrides ?? { suite: "toggl-cli", cargoTargetDir });
  const probeRes = await runTrackedCommand({
    command: "bash",
    args: ["tests/run-probe.sh"],
    cwd,
    env,
    timeoutMs: 300_000,
  });

  // Match upstream: remove stray repo-local target/ if created
  rmSync(join(cwd, "target"), { recursive: true, force: true });

  if (probeRes.exitCode !== 0) {
    return {
      passed: false,
      groups: [
        {
          name: "build & run probe",
          passed: false,
          details: `run-probe.sh exited with code ${probeRes.exitCode}: ${(probeRes.stderr || probeRes.stdout).slice(-800)}`,
        },
      ],
      durationMs: Date.now() - started,
      stdout: probeRes.stdout.slice(-4000),
      stderr: probeRes.stderr.slice(-4000),
      error: `run-probe.sh failed (exit=${probeRes.exitCode})`,
    };
  }

  let casesMap: Record<string, ProbeCaseResult>;
  try {
    const parsed = JSON.parse(probeRes.stdout) as { cases: ProbeCaseResult[] };
    casesMap = Object.fromEntries(parsed.cases.map((c) => [c.name, c]));
  } catch (err) {
    return {
      passed: false,
      groups: [
        {
          name: "parse probe JSON",
          passed: false,
          details: err instanceof Error ? err.message : String(err),
        },
      ],
      durationMs: Date.now() - started,
      stdout: probeRes.stdout.slice(-4000),
      stderr: probeRes.stderr.slice(-4000),
      error: "Failed to parse probe.py stdout as JSON",
    };
  }

  let dependenciesUntouched = true;
  if (spec.checkDepsUntouched) {
    const diffRes = await runTrackedCommand({
      command: "git",
      args: ["diff", "--quiet", "--", "Cargo.toml", "Cargo.lock"],
      cwd,
      timeoutMs: 10_000,
    });
    dependenciesUntouched = diffRes.exitCode === 0;
  }

  const groups = spec.evaluate(casesMap, { dependenciesUntouched });
  const passed = groups.every((g) => g.passed);

  return {
    passed,
    groups,
    durationMs: Date.now() - started,
    stdout: probeRes.stdout.slice(-4000),
    stderr: probeRes.stderr.slice(-4000),
  };
}

async function runClosedQaJudge(params: {
  question: string;
  answer: string;
  judgeModel: string;
  baseUrl: string;
  apiKey: string;
  minScore: number;
}): Promise<JudgeResult> {
  const systemPrompt = [
    "You are an impartial evaluator grading a short technical answer against a closed-QA criterion.",
    "Evaluate strictly whether the answer satisfies EVERY part of the criterion.",
    'Respond ONLY with a valid JSON object: {"score": <number between 0.0 and 1.0>, "rationale": "<brief explanation>"}.',
    "Scoring guide:",
    "- 1.0: clearly and accurately satisfies all required facts in the criterion.",
    "- 0.5: partially correct (e.g. mentions only one of two required parts, or is ambiguous).",
    "- 0.0: misses the rule, guesses wrong, or says it does not know.",
  ].join("\n");

  const userPrompt = [
    `Criterion: ${params.question}`,
    "",
    `Answer to evaluate:\n${params.answer || "(empty answer)"}`,
  ].join("\n");

  const base = params.baseUrl.replace(/\/+$/u, "");
  let rawResponse = "";

  const chatResp = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${params.apiKey}`,
    },
    body: JSON.stringify({
      model: params.judgeModel,
      temperature: 0,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(45_000),
  });

  if (chatResp.ok) {
    const payload = (await chatResp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    rawResponse = payload.choices?.[0]?.message?.content?.trim() ?? "";
  } else {
    const errBody = await chatResp.text().catch(() => "");
    if (chatResp.status === 400 && errBody.includes("unsupported_api_for_model")) {
      // Responses-API-only model (e.g. gpt-6.1-sol / gpt-6.3-astra): call /v1/responses cleanly.
      const respApi = await fetch(`${base}/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${params.apiKey}`,
        },
        body: JSON.stringify({
          model: params.judgeModel,
          instructions: systemPrompt,
          input: userPrompt,
          store: false,
        }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!respApi.ok) {
        const respErr = await respApi.text().catch(() => "");
        throw new Error(`Judge /responses HTTP ${respApi.status}: ${respErr.slice(0, 400)}`);
      }
      const payload = (await respApi.json()) as {
        output_text?: string;
        output?: Array<{
          type?: string;
          content?: Array<{ type?: string; text?: string }>;
        }>;
      };
      if (typeof payload.output_text === "string" && payload.output_text.trim()) {
        rawResponse = payload.output_text.trim();
      } else if (Array.isArray(payload.output)) {
        const texts: string[] = [];
        for (const item of payload.output) {
          if (item?.type === "message" && Array.isArray(item.content)) {
            for (const c of item.content) {
              if (typeof c?.text === "string") texts.push(c.text);
            }
          }
        }
        rawResponse = texts.join("\n").trim();
      }
    } else {
      throw new Error(`Judge HTTP ${chatResp.status}: ${errBody.slice(0, 400)}`);
    }
  }

  let score = 0;
  let rationale = "Unable to parse judge JSON";
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(rawResponse);
  const candidate = fenced?.[1]?.trim() ?? rawResponse;
  const braceStart = candidate.indexOf("{");
  const braceEnd = candidate.lastIndexOf("}");
  const jsonText =
    braceStart !== -1 && braceEnd > braceStart
      ? candidate.slice(braceStart, braceEnd + 1)
      : candidate;

  try {
    const parsed = JSON.parse(jsonText) as { score?: unknown; rationale?: unknown };
    if (typeof parsed.score === "number" && Number.isFinite(parsed.score)) {
      score = Math.max(0, Math.min(1, parsed.score));
    }
    if (typeof parsed.rationale === "string") {
      rationale = parsed.rationale;
    }
  } catch {
    rationale = `Malformed judge JSON: ${rawResponse.slice(0, 200)}`;
  }

  return {
    model: params.judgeModel,
    score,
    passed: score >= params.minScore,
    rationale,
    rawResponse,
  };
}

async function verifyTogglDocJudge(
  spec: TogglDocJudgeVerifierSpec,
  reply: string,
  options: { judgeModel: string; baseUrl: string; apiKey: string },
): Promise<VerificationResult> {
  const started = Date.now();
  const regexPassed = spec.requiredRegex.test(reply);
  const groups: VerificationGroupResult[] = [
    {
      name: `reply matches ${spec.requiredRegex.toString()}`,
      passed: regexPassed,
      ...(regexPassed ? {} : { details: `Reply did not contain pattern ${spec.requiredRegex}` }),
    },
  ];

  let judge: JudgeResult | undefined;
  try {
    judge = await runClosedQaJudge({
      question: spec.judgeQuestion,
      answer: reply,
      judgeModel: options.judgeModel,
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      minScore: spec.minScore,
    });
    groups.push({
      name: `closedQA judge (${judge.model}) >= ${spec.minScore}`,
      passed: judge.passed,
      details: `score=${judge.score} — ${judge.rationale}`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    groups.push({
      name: `closedQA judge (${options.judgeModel}) >= ${spec.minScore}`,
      passed: false,
      details: `Judge call failed: ${msg}`,
    });
    return {
      passed: false,
      groups,
      durationMs: Date.now() - started,
      error: msg,
    };
  }

  return {
    passed: groups.every((g) => g.passed),
    groups,
    durationMs: Date.now() - started,
    judge,
  };
}

async function verifyHiddenTestScript(
  task: TaskSpec,
  spec: HiddenTestScriptVerifierSpec,
  cwd: string,
  envOverrides?: ToolEnvOverrides,
): Promise<VerificationResult> {
  const started = Date.now();
  const targetRunScriptAbs = join(cwd, "tests", "run-tests.sh");
  mkdirSync(dirname(targetRunScriptAbs), { recursive: true });

  // Inject hidden test files and run-tests.sh ONLY after agent finishes (exact upstream contract).
  for (const item of spec.hiddenTests) {
    const srcAbs = join(task.upstreamEvalDir, item.sourceFile);
    const dstAbs = join(cwd, item.targetPath);
    mkdirSync(dirname(dstAbs), { recursive: true });
    copyFileSync(srcAbs, dstAbs);
  }
  const srcScriptAbs = join(task.upstreamEvalDir, spec.runTestsScript);
  copyFileSync(srcScriptAbs, targetRunScriptAbs);
  chmodSync(targetRunScriptAbs, 0o755);

  const res = await runTrackedCommand({
    command: "bash",
    args: ["tests/run-tests.sh"],
    cwd,
    env: buildToolEnv(process.env, envOverrides ?? { suite: task.suite }),
    timeoutMs: 240_000,
  });

  const passed = res.exitCode === 0 && !res.timedOut;
  const combinedTail = `${res.stdout}\n${res.stderr}`.trim().slice(-2000);
  const targetPathsLabel = spec.hiddenTests.map((t) => t.targetPath).join(", ");

  return {
    passed,
    groups: [
      {
        name: `${spec.runnerLabel} ${targetPathsLabel}`,
        passed,
        ...(passed ? {} : { details: `exit=${res.exitCode} timedOut=${res.timedOut}\n${combinedTail.slice(-600)}` }),
      },
    ],
    durationMs: Date.now() - started,
    stdout: res.stdout.slice(-4000),
    stderr: res.stderr.slice(-4000),
    ...(passed ? {} : { error: `run-tests.sh exited with ${res.exitCode}` }),
  };
}

export async function verifyTask(params: {
  task: TaskSpec;
  cwd: string;
  cargoTargetDir: string | null;
  envOverrides?: ToolEnvOverrides;
  finalReply: string;
  judgeModel: string;
  baseUrl: string;
  apiKey: string;
}): Promise<VerificationResult> {
  const { verifier } = params.task;
  switch (verifier.kind) {
    case "toggl-probe":
      return verifyTogglProbe(verifier, params.cwd, params.cargoTargetDir, params.envOverrides);
    case "toggl-doc-judge":
      return verifyTogglDocJudge(verifier, params.finalReply, {
        judgeModel: params.judgeModel,
        baseUrl: params.baseUrl,
        apiKey: params.apiKey,
      });
    case "hidden-test-script":
      return verifyHiddenTestScript(params.task, verifier, params.cwd, params.envOverrides);
  }
}
