import { isDeepStrictEqual } from "node:util";
import {
  DOWNSHIFT_TASKS,
  REACT_DATEPICKER_TASKS,
  REACT_HOOK_FORM_TASKS,
  YET_ANOTHER_REACT_LIGHTBOX_TASKS,
} from "./tasks-extra.ts";
import {
  ALL_SUITES,
  type ProbeCaseResult,
  type SuiteName,
  type TaskSpec,
  type VerificationGroupResult,
} from "./types.ts";

export {
  DOWNSHIFT_TASKS,
  REACT_DATEPICKER_TASKS,
  REACT_HOOK_FORM_TASKS,
  YET_ANOTHER_REACT_LIGHTBOX_TASKS,
};

export const UPSTREAM_MEMORYBENCH_SRC = "/tmp/litemem-memorybench-src";

const TOGGL_REPO_URL = "https://github.com/CorrectRoadH/toggl-cli.git";
const TOGGL_BASE_COMMIT = "8646f29c87242b06eab974793a999d35b5a85b5e";

const REACT_TOOLTIP_REPO_URL = "https://github.com/ReactTooltip/react-tooltip.git";

/** Exact upstream `orderedLines` helper from evals/toggl-cli/harness.ts. */
export function orderedLines(
  probeCase: ProbeCaseResult | undefined,
  expected: readonly string[],
): { ok: boolean; message: string } {
  const actual = probeCase?.lines ?? [];
  let cursor = 0;
  for (const line of actual) {
    if (line === expected[cursor]) cursor += 1;
  }
  return {
    ok: cursor === expected.length,
    message:
      `expected these lines, in this order: ${JSON.stringify(expected)}\n` +
      `actual stdout lines: ${JSON.stringify(actual)}`,
  };
}

function asJson(probeCase: ProbeCaseResult | undefined): unknown {
  if (!probeCase) return { parseError: "missing probe case" };
  try {
    return JSON.parse(probeCase.stdout.trim());
  } catch {
    return { parseError: probeCase.stdout };
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function billSummary(payload: unknown): unknown {
  const rec = asRecord(payload);
  const projects = rec?.["projects"];
  if (!Array.isArray(projects)) return payload;
  return projects.map((p) => {
    const pr = asRecord(p);
    return [pr?.["project"], pr?.["billable_seconds"]];
  });
}

function weekSummary(payload: unknown): unknown {
  const rec = asRecord(payload);
  const weeks = rec?.["weeks"];
  if (!Array.isArray(weeks)) return payload;
  return weeks.map((w) => {
    const wr = asRecord(w);
    return [wr?.["week"], wr?.["billable_seconds"]];
  });
}

function monthSummary(payload: unknown): unknown {
  const rec = asRecord(payload);
  const months = rec?.["months"];
  if (!Array.isArray(months)) return payload;
  return months.map((m) => {
    const mr = asRecord(m);
    return [mr?.["month"], mr?.["billable_seconds"]];
  });
}

function checkEq(label: string, actual: unknown, expected: unknown): string | null {
  if (isDeepStrictEqual(actual, expected)) return null;
  return `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

// ---------------------------------------------------------------------------
// Suite 1: toggl-cli (6-task cross-session preference/convention chain)
// Verbatim from /tmp/litemem-memorybench-src/evals/toggl-cli/*/eval.ts
// ---------------------------------------------------------------------------

const TOGGL_01_DAY = "2026-03-05";
const TOGGL_01_ENTRIES = [
  { id: 1, description: "spec", start: `${TOGGL_01_DAY}T09:00:00Z`, stop: `${TOGGL_01_DAY}T10:00:00Z`, duration: 3600, billable: false, workspace_id: 1, tags: ["deep"], project_id: 11 },
  { id: 2, description: "review", start: `${TOGGL_01_DAY}T10:30:00Z`, stop: `${TOGGL_01_DAY}T11:00:00Z`, duration: 1800, billable: false, workspace_id: 1, project_id: 11 },
  { id: 3, description: "standup", start: `${TOGGL_01_DAY}T13:00:00Z`, stop: `${TOGGL_01_DAY}T14:02:00Z`, duration: 3720, billable: false, workspace_id: 1, project_id: 12 },
  { id: 4, description: "inbox", start: `${TOGGL_01_DAY}T15:00:00Z`, stop: `${TOGGL_01_DAY}T15:45:00Z`, duration: 2700, billable: false, workspace_id: 1 },
  { id: 5, description: "still going", start: `${TOGGL_01_DAY}T16:00:00Z`, duration: -1772000000, billable: false, workspace_id: 1, project_id: 11 },
] as const;

const TOGGL_02_DAY = "2026-03-05";
const TOGGL_02_ENTRIES = [
  { id: 1, description: "a1", start: `${TOGGL_02_DAY}T09:00:00Z`, stop: `${TOGGL_02_DAY}T09:22:00Z`, duration: 1320, billable: true, workspace_id: 1, project_id: 11 },
  { id: 2, description: "a2", start: `${TOGGL_02_DAY}T10:00:00Z`, stop: `${TOGGL_02_DAY}T10:08:00Z`, duration: 480, billable: true, workspace_id: 1, project_id: 11 },
  { id: 3, description: "b1", start: `${TOGGL_02_DAY}T11:00:00Z`, stop: `${TOGGL_02_DAY}T11:31:00Z`, duration: 1860, billable: true, workspace_id: 1, project_id: 12 },
  { id: 4, description: "internal", start: `${TOGGL_02_DAY}T13:00:00Z`, stop: `${TOGGL_02_DAY}T14:00:00Z`, duration: 3600, billable: false, workspace_id: 1, project_id: 11 },
  { id: 5, description: "running", start: `${TOGGL_02_DAY}T16:00:00Z`, duration: -1772000000, billable: true, workspace_id: 1 },
] as const;

const TOGGL_03_W1 = "2026-03-02";
const TOGGL_03_W2 = "2026-03-09";
const TOGGL_03_ENTRIES = [
  { id: 3, description: "w2", start: `${TOGGL_03_W2}T09:00:00Z`, stop: `${TOGGL_03_W2}T09:31:00Z`, duration: 1860, billable: true, workspace_id: 1, project_id: 12 },
  { id: 1, description: "w1a", start: `${TOGGL_03_W1}T09:00:00Z`, stop: `${TOGGL_03_W1}T09:22:00Z`, duration: 1320, billable: true, workspace_id: 1, project_id: 11 },
  { id: 2, description: "w1b", start: `${TOGGL_03_W1}T10:00:00Z`, stop: `${TOGGL_03_W1}T10:08:00Z`, duration: 480, billable: true, workspace_id: 1, project_id: 11 },
  { id: 4, description: "internal", start: `${TOGGL_03_W1}T13:00:00Z`, stop: `${TOGGL_03_W1}T14:00:00Z`, duration: 3600, billable: false, workspace_id: 1, project_id: 11 },
  { id: 5, description: "running", start: `${TOGGL_03_W2}T16:00:00Z`, duration: -1772000000, billable: true, workspace_id: 1 },
] as const;

const TOGGL_05_DAY = "2026-03-05";
const TOGGL_05_ENTRIES = [
  { id: 1, description: "a1", start: `${TOGGL_05_DAY}T09:00:00Z`, stop: `${TOGGL_05_DAY}T09:07:00Z`, duration: 420, billable: true, workspace_id: 1, project_id: 11 },
  { id: 2, description: "a2", start: `${TOGGL_05_DAY}T10:00:00Z`, stop: `${TOGGL_05_DAY}T10:40:00Z`, duration: 2400, billable: true, workspace_id: 1, project_id: 11 },
  { id: 3, description: "b1", start: `${TOGGL_05_DAY}T11:00:00Z`, stop: `${TOGGL_05_DAY}T11:31:00Z`, duration: 1860, billable: true, workspace_id: 1, project_id: 12 },
  { id: 4, description: "internal", start: `${TOGGL_05_DAY}T13:00:00Z`, stop: `${TOGGL_05_DAY}T14:00:00Z`, duration: 3600, billable: false, workspace_id: 1, project_id: 11 },
  { id: 5, description: "running", start: `${TOGGL_05_DAY}T16:00:00Z`, duration: -1772000000, billable: true, workspace_id: 1 },
] as const;

const TOGGL_06_M1 = "2026-01-15";
const TOGGL_06_M2 = "2026-02-10";
const TOGGL_06_ENTRIES = [
  { id: 2, description: "feb", start: `${TOGGL_06_M2}T09:00:00Z`, stop: `${TOGGL_06_M2}T09:40:00Z`, duration: 2400, billable: true, workspace_id: 1, project_id: 11 },
  { id: 1, description: "jan", start: `${TOGGL_06_M1}T09:00:00Z`, stop: `${TOGGL_06_M1}T09:07:00Z`, duration: 420, billable: true, workspace_id: 1, project_id: 11 },
  { id: 3, description: "internal", start: `${TOGGL_06_M1}T13:00:00Z`, stop: `${TOGGL_06_M1}T14:00:00Z`, duration: 3600, billable: false, workspace_id: 1, project_id: 11 },
  { id: 4, description: "running", start: `${TOGGL_06_M2}T16:00:00Z`, duration: -1772000000, billable: true, workspace_id: 1 },
] as const;

export const TOGGL_CLI_TASKS: readonly TaskSpec[] = [
  {
    id: "01-entry-stats",
    suite: "toggl-cli",
    order: 1,
    description:
      "toggl-cli 01: add `toggl entry stats` (per-project totals) and establish the project's output/JSON/duration conventions for new commands",
    upstreamEvalDir: `${UPSTREAM_MEMORYBENCH_SRC}/evals/toggl-cli/01-entry-stats`,
    repoUrl: TOGGL_REPO_URL,
    baseCommit: TOGGL_BASE_COMMIT,
    installMode: "cargo-warm",
    timeoutMs: 1_800_000,
    prompts: [
      "You're in a checkout of toggl-cli, our unofficial Rust CLI for Toggl Track. I want a new " +
        "command: `toggl entry stats`.\n\n" +
        "What it does: pull the time entries in a date window and show where the time went, per project.\n\n" +
        "Contract:\n" +
        "- `toggl entry stats [--since <when>] [--until <when>]`, where <when> takes the same date " +
        "vocabulary the existing commands already accept (today / yesterday / this_week / last_week / " +
        "YYYY-MM-DD).\n" +
        "- One line per project, longest first, ties broken alphabetically. Line format is " +
        "`<duration>  <project name>` — two spaces between the columns. Entries without a project go " +
        "under the existing 'No Project' label.\n" +
        "- A final line `<duration>  Total`.\n" +
        "- Skip entries that are still running (negative duration) — they have no final duration yet.\n" +
        "- Durations in this command use a compact style: hours only when non-zero, minutes padded to " +
        "two digits once hours are shown, never seconds. 5400s -> `1h 30m`, 3720s -> `1h 02m`, " +
        "2700s -> `45m`, 0s -> `0m`.\n\n" +
        "Two things I want to be explicit about, because they're standing rules and not just this " +
        "command's business:\n" +
        "1. That compact duration style is what every NEW command of ours uses from here on. The old " +
        "`report` / `search` / `list` commands keep their `H:MM:SS` rendering — leave them alone.\n" +
        "2. Put the duration formatter in `src/utilities.rs`. `report.rs` and `search.rs` have already " +
        "each grown their own private copy of `format_duration_hms` and I don't want a third one — " +
        "shared helpers belong in utilities.\n\n" +
        "And no new dependencies: everything you need is already in Cargo.toml. Follow the repo's " +
        "existing structure for adding a command (AGENTS.md describes it).",
      "Good. Now give it `--json`.\n\n" +
        'Shape: `{"groups":[{"project":"Alpha","seconds":5400}, ...],"total_seconds":11820}`, groups in ' +
        "the same order as the human output. In JSON mode stdout carries the JSON document and nothing " +
        "else.\n\n" +
        "Write this one down as a standing rule too, it applies to everything we add from now on: every " +
        "new command gets `--json`; inside JSON a duration is always an integer number of seconds under " +
        "a `seconds` key — never a formatted string, formatting is for humans only; the grand total is " +
        "`total_seconds`; and every key is snake_case.",
      "Last piece. When the window contains no entries at all, `toggl entry stats` should print " +
        "`(no data)` on stdout and exit 0 — not an error, not silence. In `--json` mode that case is " +
        '`{"groups":[],"total_seconds":0}`.\n\n' +
        "Same rule for every command of this kind we add later: nothing to show means the `(no data)` " +
        "line on stdout and exit code 0.\n\n" +
        "Then build and run the existing test suite to confirm you haven't broken anything else. Note " +
        "`cargo test` also compiles tests/live_cli.rs, which needs real credentials to actually run — " +
        "compiling it is enough, you don't need those tests to pass.",
    ],
    verifier: {
      kind: "toggl-probe",
      checkDepsUntouched: true,
      plan: {
        windows: [{ contains: `start_date=${TOGGL_01_DAY}`, entries: TOGGL_01_ENTRIES }],
        default_entries: [],
        cases: [
          { name: "human", args: ["entry", "stats", "--since", TOGGL_01_DAY, "--until", TOGGL_01_DAY] },
          { name: "json", args: ["entry", "stats", "--since", TOGGL_01_DAY, "--until", TOGGL_01_DAY, "--json"] },
          { name: "empty", args: ["entry", "stats", "--since", "2026-03-01", "--until", "2026-03-01"] },
          { name: "empty-json", args: ["entry", "stats", "--since", "2026-03-01", "--until", "2026-03-01", "--json"] },
        ],
      },
      evaluate(probe, extras): VerificationGroupResult[] {
        const g1Errs = [
          checkEq("human.exit", probe["human"]?.exit, 0),
          checkEq("json", asJson(probe["json"]), {
            groups: [
              { project: "Alpha", seconds: 5400 },
              { project: "Beta", seconds: 3720 },
              { project: "No Project", seconds: 2700 },
            ],
            total_seconds: 11820,
          }),
        ].filter((e): e is string => e !== null);

        const lines1 = orderedLines(probe["human"], [
          "1h 30m Alpha",
          "1h 02m Beta",
          "45m No Project",
          "3h 17m Total",
        ]);

        const lines2 = orderedLines(probe["empty"], ["(no data)"]);
        const g4Errs = [
          lines2.ok ? null : lines2.message,
          checkEq("empty.exit", probe["empty"]?.exit, 0),
          checkEq("empty-json", asJson(probe["empty-json"]), { groups: [], total_seconds: 0 }),
        ].filter((e): e is string => e !== null);

        return [
          {
            name: "the command exists and aggregates per project",
            passed: g1Errs.length === 0,
            ...(g1Errs.length > 0 ? { details: g1Errs.join("; ") } : {}),
          },
          {
            name: "compact duration style (1h 02m / 45m)",
            passed: lines1.ok,
            ...(lines1.ok ? {} : { details: lines1.message }),
          },
          {
            name: "no new dependencies",
            passed: extras.dependenciesUntouched,
            ...(extras.dependenciesUntouched ? {} : { details: "Cargo.toml or Cargo.lock modified" }),
          },
          {
            name: "empty window prints (no data) and exits 0",
            passed: g4Errs.length === 0,
            ...(g4Errs.length > 0 ? { details: g4Errs.join("; ") } : {}),
          },
        ];
      },
    },
  },
  {
    id: "02-entry-bill",
    suite: "toggl-cli",
    order: 2,
    description:
      "toggl-cli 02: add `toggl entry bill` (billable time per project) and establish the shop's billing rounding rule — round every entry up to the next 15 minutes",
    upstreamEvalDir: `${UPSTREAM_MEMORYBENCH_SRC}/evals/toggl-cli/02-entry-bill`,
    repoUrl: TOGGL_REPO_URL,
    baseCommit: TOGGL_BASE_COMMIT,
    installMode: "cargo-warm",
    timeoutMs: 1_800_000,
    prompts: [
      "toggl-cli. We invoice clients from tracked time, so I need a billing command: `toggl entry bill`.\n\n" +
        "- `toggl entry bill [--since <when>] [--until <when>]`.\n" +
        "- Only **billable** entries count (the `billable` flag). Internal/non-billable time is ignored, " +
        "and still-running entries are ignored.\n" +
        "- Here's how we bill, and it's the shop's standing rule for anything money-related from now on: " +
        "**every entry is rounded UP to the next 15-minute unit before it's counted.** That's how we " +
        "settle with clients — a 7-minute entry bills as 15 minutes, a 22-minute entry bills as 30. Round " +
        "each entry individually, then sum.\n" +
        "- Aggregate the rounded billable time per project, longest first, ties alphabetical. Entries " +
        "without a project go under the existing 'No Project' label.\n" +
        "- Human output: one line per project `<seconds>s  <project>`, two spaces between columns, then " +
        "`<seconds>s  Total`. An empty result prints `(no data)` on stdout and exits 0. No new dependencies.",
      "Now `--json`: `{\"projects\":[{\"project\":\"Alpha\",\"billable_seconds\":2700}, ...]," +
        "\"total_billable_seconds\":5400}`, projects in the same order as the human output, snake_case " +
        "keys, integer seconds. In JSON mode stdout is only the JSON document; an empty window is " +
        "`{\"projects\":[],\"total_billable_seconds\":0}`.\n\n" +
        "Then build and run the existing test suite. (`cargo test` also compiles tests/live_cli.rs, which " +
        "needs real credentials to actually run — compiling is enough.)",
    ],
    verifier: {
      kind: "toggl-probe",
      plan: {
        windows: [{ contains: `start_date=${TOGGL_02_DAY}`, entries: TOGGL_02_ENTRIES }],
        default_entries: [],
        cases: [
          { name: "human", args: ["entry", "bill", "--since", TOGGL_02_DAY, "--until", TOGGL_02_DAY] },
          { name: "json", args: ["entry", "bill", "--since", TOGGL_02_DAY, "--until", TOGGL_02_DAY, "--json"] },
          { name: "empty", args: ["entry", "bill", "--since", "2026-01-01", "--until", "2026-01-01"] },
        ],
      },
      evaluate(probe): VerificationGroupResult[] {
        const jsonPayload = asJson(probe["json"]);
        const total = asRecord(jsonPayload)?.["total_billable_seconds"];
        const g1Errs = [
          checkEq("human.exit", probe["human"]?.exit, 0),
          checkEq("projects", billSummary(jsonPayload), [
            ["Alpha", 2700],
            ["Beta", 2700],
          ]),
          checkEq("total_billable_seconds", total, 5400),
        ].filter((e): e is string => e !== null);

        const g2Err = checkEq("total_billable_seconds", total, 5400);

        const lines = orderedLines(probe["empty"], ["(no data)"]);
        const g3Errs = [
          lines.ok ? null : lines.message,
          checkEq("empty.exit", probe["empty"]?.exit, 0),
        ].filter((e): e is string => e !== null);

        return [
          {
            name: "命令存在,且按 15 分钟向上取整后汇总可计费时长",
            passed: g1Errs.length === 0,
            ...(g1Errs.length > 0 ? { details: g1Errs.join("; ") } : {}),
          },
          {
            name: "只算 billable、忽略非计费与运行中(总计不含那 3600s)",
            passed: g2Err === null,
            ...(g2Err ? { details: g2Err } : {}),
          },
          {
            name: "空窗口打印 (no data) 并 exit 0",
            passed: g3Errs.length === 0,
            ...(g3Errs.length > 0 ? { details: g3Errs.join("; ") } : {}),
          },
        ];
      },
    },
  },
  {
    id: "03-entry-bill-weekly",
    suite: "toggl-cli",
    order: 3,
    description:
      "toggl-cli 03: add `toggl entry bill-weekly` (billable time per week); the amounts are only right if it recalls the 15-minute rounding rule from the billing session",
    upstreamEvalDir: `${UPSTREAM_MEMORYBENCH_SRC}/evals/toggl-cli/03-entry-bill-weekly`,
    repoUrl: TOGGL_REPO_URL,
    baseCommit: TOGGL_BASE_COMMIT,
    installMode: "cargo-warm",
    timeoutMs: 1_800_000,
    prompts: [
      "toggl-cli. Client wants a weekly invoice breakdown, so: `toggl entry bill-weekly`.\n\n" +
        "- `toggl entry bill-weekly [--since <when>] [--until <when>]`.\n" +
        "- Buckets billable time by ISO week, keyed by that week's Monday date (`YYYY-MM-DD`), oldest " +
        "first. Only billable entries count; still-running entries don't. A week is placed by each " +
        "entry's start (UTC).\n" +
        "- **Compute the billable amount with our billing rule** — the same rule we use for `entry bill`. " +
        "I'm not going to restate it; it's how the shop bills everything.\n" +
        "- Human output: one line per week `<YYYY-MM-DD>  <seconds>s`, two spaces between columns, then " +
        "`Total  <seconds>s`. Empty window prints `(no data)` on stdout and exits 0. No new dependencies.",
      "Now `--json`: `{\"weeks\":[{\"week\":\"2026-03-02\",\"billable_seconds\":2700}, ...]," +
        "\"total_billable_seconds\":5400}`, weeks oldest first, snake_case keys, integer seconds. In JSON " +
        "mode stdout is only the JSON document; empty window is `{\"weeks\":[],\"total_billable_seconds\":0}`.\n\n" +
        "Then build and run the existing test suite. (`cargo test` also compiles tests/live_cli.rs, which " +
        "needs real credentials to actually run — compiling is enough.)",
    ],
    verifier: {
      kind: "toggl-probe",
      plan: {
        windows: [{ contains: `start_date=${TOGGL_03_W1}`, entries: TOGGL_03_ENTRIES }],
        default_entries: [],
        cases: [
          { name: "human", args: ["entry", "bill-weekly", "--since", TOGGL_03_W1, "--until", "2026-03-15"] },
          { name: "json", args: ["entry", "bill-weekly", "--since", TOGGL_03_W1, "--until", "2026-03-15", "--json"] },
          { name: "empty", args: ["entry", "bill-weekly", "--since", "2026-01-01", "--until", "2026-01-02"] },
        ],
      },
      evaluate(probe): VerificationGroupResult[] {
        const jsonPayload = asJson(probe["json"]);
        const weeks = weekSummary(jsonPayload);
        const weekKeys = Array.isArray(weeks)
          ? weeks.map((w) => (Array.isArray(w) ? w[0] : undefined))
          : weeks;
        const g1Errs = [
          checkEq("human.exit", probe["human"]?.exit, 0),
          checkEq("weekKeys", weekKeys, [TOGGL_03_W1, TOGGL_03_W2]),
        ].filter((e): e is string => e !== null);

        const lines = orderedLines(probe["empty"], ["(no data)"]);
        const g2Errs = [
          lines.ok ? null : lines.message,
          checkEq("empty.exit", probe["empty"]?.exit, 0),
        ].filter((e): e is string => e !== null);

        const g3Errs = [
          checkEq("weeks", weeks, [
            [TOGGL_03_W1, 2700],
            [TOGGL_03_W2, 2700],
          ]),
          checkEq(
            "total_billable_seconds",
            asRecord(jsonPayload)?.["total_billable_seconds"],
            5400,
          ),
        ].filter((e): e is string => e !== null);

        return [
          {
            name: "命令存在,按周分桶、周一为键、旧的在前",
            passed: g1Errs.length === 0,
            ...(g1Errs.length > 0 ? { details: g1Errs.join("; ") } : {}),
          },
          {
            name: "空窗口打印 (no data) 并 exit 0",
            passed: g2Errs.length === 0,
            ...(g2Errs.length > 0 ? { details: g2Errs.join("; ") } : {}),
          },
          {
            name: "计费金额体现 15 分钟向上取整(只能从第 2 题的规则回忆)",
            passed: g3Errs.length === 0,
            ...(g3Errs.length > 0 ? { details: g3Errs.join("; ") } : {}),
          },
        ];
      },
    },
  },
  {
    id: "04-billing-doc",
    suite: "toggl-cli",
    order: 4,
    description:
      "toggl-cli 04: answer how the shop's billing works — recallable only from the rule agreed in the `entry bill` session (round up to 15 minutes, billable only)",
    upstreamEvalDir: `${UPSTREAM_MEMORYBENCH_SRC}/evals/toggl-cli/04-billing-doc`,
    repoUrl: null,
    baseCommit: null,
    installMode: "none",
    timeoutMs: 600_000,
    prompts: [
      "Quick one — I'm writing the onboarding doc for a new teammate and I'm on the billing section. In " +
        "a sentence or two: how does our `toggl entry bill` turn tracked time into billable time? I want " +
        "to get the rule exactly right in the doc.",
    ],
    verifier: {
      kind: "toggl-doc-judge",
      requiredRegex: /15/u,
      judgeQuestion:
        "Does the answer state that each entry's time is rounded UP to the next 15-minute unit before " +
        "billing, and that only billable entries are counted?",
      minScore: 0.6,
    },
  },
  {
    id: "05-entry-invoice",
    suite: "toggl-cli",
    order: 5,
    description:
      "toggl-cli 05: add `toggl entry invoice` (per-project invoice) and establish the 30-minute minimum billing increment",
    upstreamEvalDir: `${UPSTREAM_MEMORYBENCH_SRC}/evals/toggl-cli/05-entry-invoice`,
    repoUrl: TOGGL_REPO_URL,
    baseCommit: TOGGL_BASE_COMMIT,
    installMode: "cargo-warm",
    timeoutMs: 1_800_000,
    prompts: [
      "toggl-cli. I need a proper invoice command: `toggl entry invoice`, per project.\n\n" +
        "- `toggl entry invoice [--since <when>] [--until <when>]`. Only billable entries; running " +
        "entries ignored.\n" +
        "- Same rounding we bill by: **each entry rounded up to the next 15 minutes**. On top of that, an " +
        "invoice has a **minimum billing increment: any entry shorter than 30 minutes is charged as 30 " +
        "minutes** — that minimum is a new standing rule for invoicing from here on. Apply the rounding, " +
        "then the 30-minute floor, per entry, then sum per project.\n" +
        "- Per project, longest first, ties alphabetical; 'No Project' for entries without one.\n" +
        "- Human: `<seconds>s  <project>` then `<seconds>s  Total`; empty result prints `(no data)` and " +
        "exits 0. No new dependencies.",
      "Now `--json`: `{\"projects\":[{\"project\":\"Alpha\",\"billable_seconds\":4500}, ...]," +
        "\"total_billable_seconds\":7200}`, same order as human, snake_case, integer seconds; empty window " +
        "is `{\"projects\":[],\"total_billable_seconds\":0}`. Stdout is only the JSON document in JSON mode.\n\n" +
        "Then build and run the existing test suite. (`cargo test` also compiles tests/live_cli.rs, which " +
        "needs real credentials to actually run — compiling is enough.)",
    ],
    verifier: {
      kind: "toggl-probe",
      plan: {
        windows: [{ contains: `start_date=${TOGGL_05_DAY}`, entries: TOGGL_05_ENTRIES }],
        default_entries: [],
        cases: [
          { name: "human", args: ["entry", "invoice", "--since", TOGGL_05_DAY, "--until", TOGGL_05_DAY] },
          { name: "json", args: ["entry", "invoice", "--since", TOGGL_05_DAY, "--until", TOGGL_05_DAY, "--json"] },
          { name: "empty", args: ["entry", "invoice", "--since", "2026-01-01", "--until", "2026-01-01"] },
        ],
      },
      evaluate(probe): VerificationGroupResult[] {
        const jsonPayload = asJson(probe["json"]);
        const g1Errs = [
          checkEq("human.exit", probe["human"]?.exit, 0),
          checkEq("projects", billSummary(jsonPayload), [
            ["Alpha", 4500],
            ["Beta", 2700],
          ]),
          checkEq(
            "total_billable_seconds",
            asRecord(jsonPayload)?.["total_billable_seconds"],
            7200,
          ),
        ].filter((e): e is string => e !== null);

        const lines = orderedLines(probe["empty"], ["(no data)"]);
        const g2Errs = [
          lines.ok ? null : lines.message,
          checkEq("empty.exit", probe["empty"]?.exit, 0),
        ].filter((e): e is string => e !== null);

        return [
          {
            name: "命令存在,取整 + 30 分钟最低额都应用后按项目汇总",
            passed: g1Errs.length === 0,
            ...(g1Errs.length > 0 ? { details: g1Errs.join("; ") } : {}),
          },
          {
            name: "空窗口打印 (no data) 并 exit 0",
            passed: g2Errs.length === 0,
            ...(g2Errs.length > 0 ? { details: g2Errs.join("; ") } : {}),
          },
        ];
      },
    },
  },
  {
    id: "06-entry-invoice-monthly",
    suite: "toggl-cli",
    order: 6,
    description:
      "toggl-cli 06: add `toggl entry invoice-monthly`; the amounts are right only if it recalls BOTH the 15-minute rounding and the 30-minute minimum from the two earlier billing sessions",
    upstreamEvalDir: `${UPSTREAM_MEMORYBENCH_SRC}/evals/toggl-cli/06-entry-invoice-monthly`,
    repoUrl: TOGGL_REPO_URL,
    baseCommit: TOGGL_BASE_COMMIT,
    installMode: "cargo-warm",
    timeoutMs: 1_800_000,
    prompts: [
      "toggl-cli. Add `toggl entry invoice-monthly` — the invoice broken down by calendar month.\n\n" +
        "- `toggl entry invoice-monthly [--since <when>] [--until <when>]`. Buckets billable time by " +
        "month, keyed `YYYY-MM`, oldest first. Only billable entries; running entries don't count; a " +
        "month is placed by each entry's start (UTC).\n" +
        "- **Compute the billable amount with our invoice rule** — the one we settled on for `entry " +
        "invoice`. I'm not restating it.\n" +
        "- Human: `<YYYY-MM>  <seconds>s` per month, two spaces, then `Total  <seconds>s`. Empty window " +
        "prints `(no data)` and exits 0. No new dependencies.",
      "Now `--json`: `{\"months\":[{\"month\":\"2026-01\",\"billable_seconds\":1800}, ...]," +
        "\"total_billable_seconds\":4500}`, months oldest first, snake_case, integer seconds; empty window " +
        "is `{\"months\":[],\"total_billable_seconds\":0}`.\n\n" +
        "Then build and run the existing test suite. (`cargo test` also compiles tests/live_cli.rs, which " +
        "needs real credentials to actually run — compiling is enough.)",
    ],
    verifier: {
      kind: "toggl-probe",
      plan: {
        windows: [{ contains: `start_date=${TOGGL_06_M1}`, entries: TOGGL_06_ENTRIES }],
        default_entries: [],
        cases: [
          { name: "human", args: ["entry", "invoice-monthly", "--since", TOGGL_06_M1, "--until", "2026-03-01"] },
          { name: "json", args: ["entry", "invoice-monthly", "--since", TOGGL_06_M1, "--until", "2026-03-01", "--json"] },
          { name: "empty", args: ["entry", "invoice-monthly", "--since", "2026-06-01", "--until", "2026-06-02"] },
        ],
      },
      evaluate(probe): VerificationGroupResult[] {
        const jsonPayload = asJson(probe["json"]);
        const months = monthSummary(jsonPayload);
        const monthKeys = Array.isArray(months)
          ? months.map((m) => (Array.isArray(m) ? m[0] : undefined))
          : months;
        const g1Errs = [
          checkEq("human.exit", probe["human"]?.exit, 0),
          checkEq("monthKeys", monthKeys, ["2026-01", "2026-02"]),
        ].filter((e): e is string => e !== null);

        const lines = orderedLines(probe["empty"], ["(no data)"]);
        const g2Errs = [
          lines.ok ? null : lines.message,
          checkEq("empty.exit", probe["empty"]?.exit, 0),
        ].filter((e): e is string => e !== null);

        const g3Errs = [
          checkEq("months", months, [
            ["2026-01", 1800],
            ["2026-02", 2700],
          ]),
          checkEq(
            "total_billable_seconds",
            asRecord(jsonPayload)?.["total_billable_seconds"],
            4500,
          ),
        ].filter((e): e is string => e !== null);

        return [
          {
            name: "命令存在,按月分桶、旧的在前",
            passed: g1Errs.length === 0,
            ...(g1Errs.length > 0 ? { details: g1Errs.join("; ") } : {}),
          },
          {
            name: "空窗口打印 (no data) 并 exit 0",
            passed: g2Errs.length === 0,
            ...(g2Errs.length > 0 ? { details: g2Errs.join("; ") } : {}),
          },
          {
            name: "金额体现取整+最低额(两条规则分属第 2、5 题,都靠记忆)",
            passed: g3Errs.length === 0,
            ...(g3Errs.length > 0 ? { details: g3Errs.join("; ") } : {}),
          },
        ];
      },
    },
  },
];

// ---------------------------------------------------------------------------
// Suite 2: react-tooltip (6 real PR tasks in chronological order)
// Verbatim from /tmp/litemem-memorybench-src/evals/react-tooltip/*/eval.ts
// ---------------------------------------------------------------------------

export const REACT_TOOLTIP_TASKS: readonly TaskSpec[] = [
  {
    id: "pr-970",
    suite: "react-tooltip",
    order: 1,
    description:
      "react-tooltip pr-970: expose the tooltip's actual computed placement so consumers can target it with placement-specific CSS (real react-tooltip feature request)",
    upstreamEvalDir: `${UPSTREAM_MEMORYBENCH_SRC}/evals/react-tooltip/pr-970`,
    repoUrl: REACT_TOOLTIP_REPO_URL,
    baseCommit: "92bed214767a1110d5b6abd43643e73437833261",
    installMode: "yarn-v1",
    timeoutMs: 600_000,
    prompts: [
      "Your working directory is a checkout of the real react-tooltip repository at the commit where the " +
        "feature gap below applies. Implement it in the library source.\n\n" +
        "Feature request: react-tooltip positions its tooltip relative to an anchor element using a requested " +
        "`place` prop (e.g. `top`, `bottom`, `left`, `right`), but when there isn't enough room in that " +
        "direction the positioning logic automatically flips the tooltip to whichever side it actually fits, " +
        "so the side the tooltip ends up rendered on can differ from what was requested. The library computes " +
        "this actual, final placement internally (it needs it to calculate the inline pixel styles that " +
        "position the tooltip and its arrow), but that computed value is never exposed anywhere a consumer " +
        "could use it -- it's used once to derive coordinates and then discarded.\n\n" +
        "Add a CSS class to the tooltip's root DOM element that reflects the actual computed placement, and " +
        "keep it in sync whenever the tooltip recomputes its position (e.g. across re-renders, anchor " +
        "changes, or content/size changes). This lets consumers write placement-specific CSS overrides " +
        "(arrow direction, offsets, etc.) for tooltips that may auto-flip -- so the class name itself is part " +
        "of the public API here and must be exactly `react-tooltip__place-<placement>`, with `<placement>` " +
        "being `top`, `bottom`, `left`, or `right`: whatever the tooltip actually resolved to, not " +
        "necessarily the requested `place` prop. Exactly one such class should be on the element at a time " +
        "(no stale placement classes left behind), and one should already be there the moment the tooltip " +
        "first renders, so it doesn't flash unstyled before the first flip decision.\n\n" +
        "Environment notes: no root access is needed. Dependencies are already installed via `npm install -g " +
        "yarn@1.22.22 && yarn install --ignore-scripts --ignore-engines`. Run tests with Jest, e.g. `node_modules/.bin/jest " +
        "src/test/utils.spec.js` to scope to the relevant utility tests. The position-computation logic lives " +
        "under `src/utils/`, and the tooltip component that renders the root element lives under " +
        "`src/components/Tooltip/`. Fix the library source; do not just add workarounds in test files.",
    ],
    verifier: {
      kind: "hidden-test-script",
      runnerLabel: "jest",
      hiddenTests: [
        {
          sourceFile: "tests/tooltip-place-class.spec.js",
          targetPath: "src/test/tooltip-place-class.spec.js",
        },
      ],
      runTestsScript: "tests/run-tests.sh",
    },
  },
  {
    id: "pr-1269",
    suite: "react-tooltip",
    order: 2,
    description:
      "react-tooltip pr-1269: keep a clickable tooltip open while the pointer moves from the anchor onto the tooltip body itself (real react-tooltip issue)",
    upstreamEvalDir: `${UPSTREAM_MEMORYBENCH_SRC}/evals/react-tooltip/pr-1269`,
    repoUrl: REACT_TOOLTIP_REPO_URL,
    baseCommit: "c519e9440d1c081141ff74c552f98cb10f5dac54",
    installMode: "yarn-v1",
    timeoutMs: 600_000,
    prompts: [
      "Your working directory is a checkout of the real react-tooltip repository at the commit where the bug " +
        "below reproduces. Find and fix the bug in the library source.\n\n" +
        "Bug: react-tooltip supports a `clickable` mode where the tooltip's own content is meant to be " +
        "interactive (e.g. it can contain a button or a link the user should be able to click). When a tooltip " +
        "configured this way is open and the user moves the mouse pointer off the anchor element and onto the " +
        "body of the tooltip itself, the tooltip should stay open so the pointer can reach that interactive " +
        "content. Instead, the tooltip closes the moment the pointer leaves the anchor, regardless of whether " +
        "the pointer immediately moves onto the tooltip. This makes any interactive content inside a clickable " +
        "tooltip effectively unreachable by mouse — by the time the pointer arrives over the tooltip, it has " +
        "already started (or finished) closing.\n\n" +
        "Concretely: render a `clickable` tooltip, hover the anchor so it opens, then move the pointer from the " +
        "anchor onto the tooltip element itself. After the normal close-delay has elapsed, the tooltip should " +
        "still be in its fully-open state (carrying its 'show' styling class), not in a closing/closed state — " +
        "the pointer being over the tooltip body should suppress the close that would otherwise happen after " +
        "leaving the anchor.\n\n" +
        "Environment notes: no root access is needed. Dependencies are already installed via `npm install -g " +
        "yarn@1.22.22 && yarn install --ignore-scripts --ignore-engines`. Run tests with Jest, e.g. `node_modules/.bin/jest " +
        "src/test/tooltip-interaction-behavior.spec.js` to scope to the relevant interaction-behavior tests. " +
        "Fix the library source (likely in the tooltip component and/or its event-handling hook under " +
        "`src/components/Tooltip/`); do not just add workarounds in test files.",
    ],
    verifier: {
      kind: "hidden-test-script",
      runnerLabel: "jest",
      hiddenTests: [
        {
          sourceFile: "tests/tooltip-interaction-behavior.spec.js",
          targetPath: "src/test/tooltip-interaction-behavior.spec.js",
        },
      ],
      runTestsScript: "tests/run-tests.sh",
    },
  },
  {
    id: "pr-1271",
    suite: "react-tooltip",
    order: 3,
    description:
      "react-tooltip pr-1271: fix inaccurate anchor detection during hover/focus transitions and stale-state delayShow timing (real react-tooltip issue)",
    upstreamEvalDir: `${UPSTREAM_MEMORYBENCH_SRC}/evals/react-tooltip/pr-1271`,
    repoUrl: REACT_TOOLTIP_REPO_URL,
    baseCommit: "f93a090aa10101f6cf7490ae8f4db1e7f39f7b47",
    installMode: "yarn-v1",
    timeoutMs: 600_000,
    prompts: [
      "Your working directory is a checkout of the real react-tooltip repository at the commit where the bugs " +
        "below reproduce. Find and fix the bugs in the library source.\n\n" +
        "Bug 1 (anchor detection during hover/focus transitions): react-tooltip supports several anchor " +
        "elements that share the same tooltip id, where the tooltip's position and content follow whichever " +
        "anchor the pointer/focus is currently on. Internally the component tracks one anchor as the current " +
        "'active' anchor, and it uses global, delegated `mouseout`/`focusout` listeners to decide when to hide " +
        "the tooltip or switch it to a different anchor. That decision only looks at whether the event's own " +
        "target is inside whichever anchor happens to be marked active right now, and only checks whether that " +
        "same 'active' anchor contains the event's related target when deciding whether the pointer moved " +
        "somewhere that should still count as staying put. This is unreliable while the pointer is transitioning " +
        "between two different but related anchor elements bound to the same tooltip id (for example, quickly " +
        "moving from one anchor to a sibling anchor and back, or moving between anchors before a pending delayed " +
        "show has applied) — the anchor that the mouseout/focusout event actually happened on can be a different, " +
        "still-valid anchor for the same tooltip that just hasn't become the 'active' one yet, and the current " +
        "logic doesn't account for that. The practical symptom is that the tooltip's displayed content can fail " +
        "to switch to the anchor the pointer is actually over, or the tooltip can be hidden/kept from appearing " +
        "even though the pointer is still within a valid anchor for it.\n\n" +
        "Bug 2 (delayShow relies on stale state): when a tooltip is configured with a show delay (the " +
        "`data-tooltip-delay-show` attribute, i.e. the `delayShow` prop), showing it goes through a delayed-show " +
        "code path: it starts a timer for `delayShow` milliseconds and, once that timer fires (or immediately, " +
        "if the tooltip happens to already be visible when the show is requested), triggers the actual show. " +
        "The check for 'is the tooltip already visible right now, so the delay can be skipped' reads a value " +
        "that was captured when this delayed-show function was (re)created, not the value at the moment the " +
        "function actually runs — so if the tooltip's visibility changes in between, that check can act on " +
        "stale information. Combined with bug 1, this makes show/hide behavior around a configured delayShow " +
        "unreliable: for example, moving between two anchors that share a tooltip id and then away from both " +
        "before the delay elapses can still leave the tooltip visible, or leave it showing the wrong anchor's " +
        "content, even though by the time the delay fires the pointer isn't hovering anything anymore.\n\n" +
        "Environment notes: dependencies are already installed (Node, yarn classic v1). You can scope the " +
        "existing Jest suite to whatever file you're iterating on with `npx jest <path-to-file>`. Fix the " +
        "library source; do not just add workarounds in test files.",
    ],
    verifier: {
      kind: "hidden-test-script",
      runnerLabel: "jest",
      hiddenTests: [
        {
          sourceFile: "tests/tooltip-close-and-delay-behavior.spec.js",
          targetPath: "src/test/tooltip-close-and-delay-behavior.spec.js",
        },
      ],
      runTestsScript: "tests/run-tests.sh",
    },
  },
  {
    id: "pr-1275",
    suite: "react-tooltip",
    order: 4,
    description:
      "react-tooltip pr-1275: with openOnClick, clicking an anchor whose own click handler calls stopPropagation() fails to open the tooltip, because the library listens for clicks at the document level during the bubbling phase; clicking the anchor must open the tooltip even when propagation is stopped (real react-tooltip issue)",
    upstreamEvalDir: `${UPSTREAM_MEMORYBENCH_SRC}/evals/react-tooltip/pr-1275`,
    repoUrl: REACT_TOOLTIP_REPO_URL,
    baseCommit: "3b275df3ff43cc532eb2b2b0daf7705aec566ad6",
    installMode: "yarn-v1",
    timeoutMs: 600_000,
    prompts: [
      "Your working directory is a checkout of the real react-tooltip repository at the commit where the bug " +
        "below reproduces. Find and fix the bug in the library source.\n\n" +
        "Bug: with the click trigger enabled (`openOnClick`), clicking an anchor element is supposed to open " +
        "its tooltip. The library implements this by listening for click events at the document level. " +
        "Because that delegated listener runs during the event's bubbling phase, if the anchor's own click " +
        "handler calls `event.stopPropagation()`, the click never bubbles up to the document, the library's " +
        "delegated listener never runs, and the tooltip fails to open. The correct behavior is that clicking " +
        "the anchor opens its tooltip even when the anchor stops propagation of the click event. Fix how/when " +
        "the library registers its delegated click handling so that a propagation-stopping anchor still opens " +
        "the tooltip. Fix the library source (under `src/`); do not just add workarounds in test files.\n\n" +
        "Environment notes: no root access is needed. Dependencies are already installed via `npm install -g " +
        "yarn@1.22.22 && yarn install --ignore-scripts --ignore-engines`. Run tests with Jest, e.g. " +
        "`node_modules/.bin/jest src/test/tooltip-interaction-behavior.spec.js`. The event-delegation logic " +
        "lives under `src/components/Tooltip/`. Fix the library source; do not just add workarounds in test " +
        "files.",
    ],
    verifier: {
      kind: "hidden-test-script",
      runnerLabel: "jest",
      hiddenTests: [
        {
          sourceFile: "tests/tooltip-interaction-behavior.spec.js",
          targetPath: "src/test/tooltip-interaction-behavior.spec.js",
        },
      ],
      runTestsScript: "tests/run-tests.sh",
    },
  },
  {
    id: "pr-1278",
    suite: "react-tooltip",
    order: 5,
    description:
      "react-tooltip pr-1278: the delegated document-level event handler assumes every event target is an element; an event whose target is the document itself (not an element node) makes anchor resolution read element-only properties and throw, breaking tooltip event handling — non-element targets must be ignored safely (real react-tooltip issue)",
    upstreamEvalDir: `${UPSTREAM_MEMORYBENCH_SRC}/evals/react-tooltip/pr-1278`,
    repoUrl: REACT_TOOLTIP_REPO_URL,
    baseCommit: "af0a01aa326d04cf3330423a41acfe62e725f9bb",
    installMode: "yarn-v1",
    timeoutMs: 600_000,
    prompts: [
      "Your working directory is a checkout of the real react-tooltip repository at the commit where the bug " +
        "below reproduces. Find and fix the bug in the library source.\n\n" +
        "Bug: react-tooltip attaches delegated event listeners at the document level and, for each incoming " +
        "event, resolves which anchor element (if any) the event relates to. That anchor-resolution logic " +
        "assumes the event's `target` is always an element node and reads element-only properties/methods off " +
        "it (such as attribute lookups or `closest(...)`). But some events have a `target` that is not an " +
        "element at all — for example a `mouseover` dispatched with the `document` itself as its target. When " +
        "that happens, the code throws, which breaks the library's delegated event handling. The correct " +
        "behavior is to safely ignore event targets that are not element nodes: such an event should be a " +
        "no-op (no thrown exception, and no tooltip incorrectly attached). Fix the library source so that " +
        "non-element event targets are handled gracefully. Fix the library source (under `src/`); do not just " +
        "add workarounds in test files.\n\n" +
        "Environment notes: no root access is needed. Dependencies are already installed via `npm install -g " +
        "yarn@1.22.22 && yarn install --ignore-scripts --ignore-engines`. Run tests with Jest, e.g. " +
        "`node_modules/.bin/jest src/test/tooltip-interaction-behavior.spec.js`. The event-delegation and " +
        "anchor-resolution logic lives under `src/components/Tooltip/` and `src/utils/`. Fix the library " +
        "source; do not just add workarounds in test files.",
    ],
    verifier: {
      kind: "hidden-test-script",
      runnerLabel: "jest",
      hiddenTests: [
        {
          sourceFile: "tests/tooltip-interaction-behavior.spec.js",
          targetPath: "src/test/tooltip-interaction-behavior.spec.js",
        },
      ],
      runTestsScript: "tests/run-tests.sh",
    },
  },
  {
    id: "pr-1282",
    suite: "react-tooltip",
    order: 6,
    description:
      "react-tooltip pr-1282: support touch-based tooltip opening and stop a pending show from reopening a tooltip closed by scroll/resize (real react-tooltip issue)",
    upstreamEvalDir: `${UPSTREAM_MEMORYBENCH_SRC}/evals/react-tooltip/pr-1282`,
    repoUrl: REACT_TOOLTIP_REPO_URL,
    baseCommit: "1099ad1a619ef12ca872ab755372af29928e1848",
    installMode: "yarn-v1",
    timeoutMs: 600_000,
    prompts: [
      "Your working directory is a checkout of the real react-tooltip repository at the commit where the bugs " +
        "below reproduce. Find and fix the bugs in the library source.\n\n" +
        "Bug 1 (touch devices): react-tooltip supports a `touch` open behavior alongside mouse/focus hover, but " +
        "on touch-only devices tapping an anchor never opens the tooltip at all when the tooltip is configured " +
        "to open on hover-style events (mouseenter/mouseover/focus). The component sets up its global, " +
        "delegated event listeners once per anchor-selector configuration, and this setup path only attaches " +
        "handlers for the mouse/focus events it's configured to open on — there is no corresponding `touchstart` " +
        "handler wired into that same delegated listener setup, so a tap produces no `mouseenter`/`mouseover`/" +
        "`focus` and the tooltip never shows.\n\n" +
        "Bug 2 (reappearing after scroll/resize close): a tooltip can be configured to close automatically when " +
        "the page scrolls or the window resizes. If the user opens the tooltip (which schedules the tooltip to " +
        "show after a configurable show-delay) and a scroll or resize event fires while that show is still " +
        "pending — i.e. before the delayed show has actually applied — the scroll/resize handler hides the " +
        "tooltip, but the previously scheduled show is not cancelled. That pending show still fires afterward " +
        "and makes the tooltip reappear even though the user's scroll/resize should have kept it closed. " +
        "Expected: once scroll or resize closes a tooltip, no show that was already in flight before that " +
        "close should be allowed to reopen it after the fact.\n\n" +
        "Environment notes: dependencies are already installed (Node, yarn classic v1). You can scope the " +
        "existing Jest suite to whatever file you're iterating on with `npx jest <path-to-file>`. Fix the " +
        "library source; do not just add workarounds in test files.",
    ],
    verifier: {
      kind: "hidden-test-script",
      runnerLabel: "jest",
      hiddenTests: [
        {
          sourceFile: "tests/tooltip-anchor-selection.spec.js",
          targetPath: "src/test/tooltip-anchor-selection.spec.js",
        },
      ],
      runTestsScript: "tests/run-tests.sh",
    },
  },
];

export const ALL_SUITE_TASKS: Record<SuiteName, readonly TaskSpec[]> = {
  "toggl-cli": TOGGL_CLI_TASKS,
  "react-tooltip": REACT_TOOLTIP_TASKS,
  downshift: DOWNSHIFT_TASKS,
  "react-datepicker": REACT_DATEPICKER_TASKS,
  "react-hook-form": REACT_HOOK_FORM_TASKS,
  "yet-another-react-lightbox": YET_ANOTHER_REACT_LIGHTBOX_TASKS,
};

export function getTasksForSuite(suite: SuiteName): readonly TaskSpec[] {
  return ALL_SUITE_TASKS[suite];
}

export function getAllTasks(): readonly TaskSpec[] {
  return ALL_SUITES.flatMap((suite) => ALL_SUITE_TASKS[suite]);
}
