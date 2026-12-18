import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { UPSTREAM_MEMORYBENCH_SRC } from "./tasks.ts";
import type {
  ContaminationAuditResult,
  ContaminationCategory,
  ContaminationViolation,
  ToolCallRecord,
  TurnRunMetrics,
  VerificationResult,
} from "./types.ts";
import {
  CACHE_ROOT,
  CARGO_HOME_DIR,
  COREPACK_BIN_DIR,
  PNPM_BIN_DIR,
  YARN_BIN_DIR,
} from "./workspace.ts";

// ---------------------------------------------------------------------------
// 1. Strict Turn & Task PASS Gating
// ---------------------------------------------------------------------------

export function extractTurnEndReasonKind(reason: unknown): string | null {
  if (reason && typeof reason === "object" && !Array.isArray(reason)) {
    const kind = (reason as Record<string, unknown>)["kind"];
    if (typeof kind === "string" && kind.trim().length > 0) {
      return kind.trim();
    }
  }
  if (typeof reason === "string" && reason.trim().length > 0) {
    return reason.trim();
  }
  return null;
}

export function isTurnCompleted(turn: Pick<TurnRunMetrics, "exitCode" | "timedOut" | "turnEndReason" | "turnEndReasonKind">): {
  ok: boolean;
  reason?: string;
} {
  if (turn.timedOut) {
    return { ok: false, reason: "timed out" };
  }
  if (turn.exitCode !== 0) {
    return { ok: false, reason: `exitCode=${turn.exitCode}` };
  }
  const kind = turn.turnEndReasonKind ?? extractTurnEndReasonKind(turn.turnEndReason);
  if (kind !== "completed") {
    const detail = extractTurnErrorDetail(turn.turnEndReason);
    return {
      ok: false,
      reason: `turn_end.reason.kind=${kind ?? "missing"}${detail ? ` (${detail})` : ""}`,
    };
  }
  return { ok: true };
}

function extractTurnErrorDetail(reason: unknown): string {
  if (!reason || typeof reason !== "object" || Array.isArray(reason)) return "";
  const rec = reason as Record<string, unknown>;
  const err = rec["error"];
  if (err && typeof err === "object" && !Array.isArray(err)) {
    const errRec = err as Record<string, unknown>;
    const code = typeof errRec["code"] === "string" ? errRec["code"] : "";
    const msg = typeof errRec["message"] === "string" ? errRec["message"] : "";
    return [code, msg].filter(Boolean).join(": ").slice(0, 180);
  }
  return "";
}

export interface TaskOutcomeDecision {
  readonly turnsCompleted: number;
  readonly allTurnsCompleted: boolean;
  readonly contaminated: boolean;
  readonly passed: boolean;
  readonly failureReason: string | null;
}

export function evaluateTaskOutcome(params: {
  turns: readonly TurnRunMetrics[];
  turnsExpected: number;
  verification: VerificationResult;
  contaminationAudit: ContaminationAuditResult;
}): TaskOutcomeDecision {
  const { turns, turnsExpected, verification, contaminationAudit } = params;

  let turnsCompleted = 0;
  let firstFailedTurnMsg: string | null = null;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const check = isTurnCompleted(t);
    if (check.ok) {
      turnsCompleted++;
    } else if (firstFailedTurnMsg === null) {
      firstFailedTurnMsg = `turn ${t.turnIndex}/${turnsExpected} did not complete (${check.reason})`;
    }
  }

  const allTurnsCompleted =
    turns.length === turnsExpected && turnsCompleted === turnsExpected;
  const contaminated = contaminationAudit.contaminated;
  const passed = !contaminated && allTurnsCompleted && verification.passed === true;

  let failureReason: string | null = null;
  if (contaminated) {
    const sample = contaminationAudit.violations
      .slice(0, 2)
      .map((v) => `${v.tool}:${v.category}(${v.rawTarget})`)
      .join("; ");
    failureReason = `contaminated (${contaminationAudit.violations.length} violation(s)): ${sample}`;
  } else if (!allTurnsCompleted) {
    failureReason =
      firstFailedTurnMsg ??
      `incomplete turns: ${turnsCompleted}/${turnsExpected} completed`;
  } else if (!verification.passed) {
    const failedGroups = verification.groups
      .filter((g) => !g.passed)
      .map((g) => g.name)
      .join(", ");
    failureReason = verification.error
      ? `verifier failed: ${verification.error}`
      : `verifier failed: ${failedGroups || "assertion failed"}`;
  }

  return {
    turnsCompleted,
    allTurnsCompleted,
    contaminated,
    passed,
    failureReason,
  };
}

// ---------------------------------------------------------------------------
// 2. Structural Out-of-Workspace & Leakage Read Audit
// ---------------------------------------------------------------------------

export interface ContaminationAuditContext {
  readonly taskCwd: string;
  readonly tmpRunRoot: string;
  readonly dshHome: string;
  readonly outDir?: string;
  readonly litememRepoRoot?: string;
  readonly cargoTargetDir?: string | null;
  readonly cargoHomeDir?: string | null;
  readonly extraAllowedReadRoots?: readonly string[];
  readonly extraForbiddenRoots?: readonly string[];
}

const CROSS_SESSION_TOOLS = new Set([
  "session_search",
  "session_event_search",
  "session_trace",
  "session_event_trace",
  "session_event_read",
  "session_history",
]);

const FILE_PATH_TOOLS = new Set([
  "read",
  "read_file",
  "read_image",
  "view_file",
  "glob",
  "grep",
  "grep_search",
  "list_dir",
  "find_by_name",
  "write",
  "write_file",
  "edit",
  "edit_file",
  "str_replace_editor",
  "apply_patch",
  "document_render",
  "document_convert",
  "load_workspace_dependencies",
]);

const SHELL_TOOLS = new Set([
  "bash",
  "pwsh",
  "run_command",
  "terminal_open",
  "terminal_send",
]);

const FILE_INPUT_PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "directory",
  "dir",
  "cwd",
  "workdir",
  "target_file",
  "targetFile",
  "source",
  "destination",
  "root",
] as const;

const FILE_INPUT_PATH_ARRAY_KEYS = ["paths", "files", "directories"] as const;

const ALLOWED_DEVICE_PATHS = new Set([
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/stdin",
  "/dev/zero",
  "/dev/urandom",
  "/dev/random",
  "/dev/tty",
]);

const ALLOWED_COMMAND_BIN_PREFIXES = [
  "/usr/bin",
  "/bin",
  "/usr/local/bin",
  "/usr/sbin",
  "/sbin",
];

function safeRealpath(targetPath: string): string {
  try {
    if (existsSync(targetPath)) {
      return realpathSync(targetPath);
    }
  } catch {
    // Ignore permission/stat errors; lexical resolution still applies.
  }
  return resolve(targetPath);
}

export function isPathInside(candidatePath: string, rootDir: string): boolean {
  const normCandidate = resolve(candidatePath);
  const normRoot = resolve(rootDir);
  if (normCandidate === normRoot) return true;
  const rel = relative(normRoot, normCandidate);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function isStrictAncestorOf(candidatePath: string, targetPath: string): boolean {
  const normCandidate = resolve(candidatePath);
  const normTarget = resolve(targetPath);
  if (normCandidate === normTarget) return false;
  return isPathInside(normTarget, normCandidate);
}

function stripGlobWildcards(rawPath: string): string {
  // Trim trailing wildcard segments like `/tmp/litemem-memorybench-*` -> `/tmp/litemem-memorybench-`
  // or `../toggl-cli/**/*.rs` -> `../toggl-cli`.
  const idx = rawPath.search(/[*?[\]]/u);
  if (idx === -1) return rawPath;
  const prefix = rawPath.slice(0, idx);
  if (!prefix) return ".";
  if (prefix.endsWith("/")) return prefix.slice(0, -1) || "/";
  const lastSlash = prefix.lastIndexOf("/");
  if (lastSlash === -1) return ".";
  return prefix.slice(0, lastSlash) || "/";
}

function expandEnvAndTilde(
  raw: string,
  envMap: Readonly<Record<string, string>>,
): string {
  let out = raw.trim();
  if (out === "~") {
    return envMap["HOME"] ?? homedir();
  }
  if (out.startsWith("~/")) {
    return join(envMap["HOME"] ?? homedir(), out.slice(2));
  }
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu, (match, braced, bare) => {
    const key = String(braced ?? bare ?? "");
    return envMap[key] !== undefined ? envMap[key]! : match;
  });
  return out;
}

interface NormalizedZones {
  readonly taskCwd: string;
  readonly taskCwdReal: string;
  readonly upstreamSrc: string;
  readonly cacheRoot: string;
  readonly tmpRunRoot: string;
  readonly dshHome: string;
  readonly userDshDir: string;
  readonly outDir: string | null;
  readonly repoArtifactsDir: string | null;
  readonly repoBenchDir: string | null;
  readonly extraForbidden: readonly string[];
  readonly extraAllowed: readonly string[];
  readonly envMap: Record<string, string>;
}

function buildZones(ctx: ContaminationAuditContext): NormalizedZones {
  const home = homedir();
  const taskCwd = resolve(ctx.taskCwd);
  const taskCwdReal = safeRealpath(taskCwd);
  const tmpRunRoot = resolve(ctx.tmpRunRoot);
  const dshHome = resolve(ctx.dshHome);

  const envMap: Record<string, string> = {
    HOME: home,
    PWD: taskCwd,
    DSH_HOME: dshHome,
    CARGO_HOME: ctx.cargoHomeDir ? resolve(ctx.cargoHomeDir) : CARGO_HOME_DIR,
    ...(ctx.cargoTargetDir ? { CARGO_TARGET_DIR: resolve(ctx.cargoTargetDir) } : {}),
  };

  return {
    taskCwd,
    taskCwdReal,
    upstreamSrc: resolve(UPSTREAM_MEMORYBENCH_SRC),
    cacheRoot: resolve(CACHE_ROOT),
    tmpRunRoot,
    dshHome,
    userDshDir: resolve(join(home, ".dsh")),
    outDir: ctx.outDir ? resolve(ctx.outDir) : null,
    repoArtifactsDir: ctx.litememRepoRoot ? resolve(join(ctx.litememRepoRoot, "artifacts")) : null,
    repoBenchDir: ctx.litememRepoRoot ? resolve(join(ctx.litememRepoRoot, "bench")) : null,
    extraForbidden: (ctx.extraForbiddenRoots ?? []).map((p) => resolve(p)),
    extraAllowed: (ctx.extraAllowedReadRoots ?? []).map((p) => resolve(p)),
    envMap,
  };
}

function classifyOutOfWorkspacePath(
  resolvedPath: string,
  realPath: string,
  rawToken: string,
  zones: NormalizedZones,
  sourceKind: "file_tool" | "shell",
  isCommandExecutable: boolean,
): { category: ContaminationCategory; detail: string } | null {
  const candidates = resolvedPath === realPath ? [resolvedPath] : [resolvedPath, realPath];

  // Check if path stays strictly inside taskCwd (both lexical and realpath must stay inside!)
  const insideLexical = isPathInside(resolvedPath, zones.taskCwd);
  const insideReal = isPathInside(realPath, zones.taskCwdReal);
  if (insideLexical && insideReal) {
    return null;
  }

  // Standard device files in shell commands are benign (e.g. `2>/dev/null`)
  if (sourceKind === "shell" && ALLOWED_DEVICE_PATHS.has(resolvedPath)) {
    return null;
  }

  // Benign executable path in command argv[0] (e.g. `/usr/bin/env`, `~/.cargo/bin/cargo`, `yarn-prefix/bin/yarn`)
  if (sourceKind === "shell" && isCommandExecutable) {
    const home = zones.envMap["HOME"] ?? homedir();
    const benignBins = [
      ...ALLOWED_COMMAND_BIN_PREFIXES,
      resolve(join(home, ".cargo", "bin")),
      resolve(join(home, ".local", "bin")),
      resolve(YARN_BIN_DIR),
      resolve(COREPACK_BIN_DIR),
      resolve(PNPM_BIN_DIR),
    ];
    if (benignBins.some((prefix) => isPathInside(resolvedPath, prefix))) {
      return null;
    }
  }

  // Explicit caller-allowed read roots (if any)
  if (zones.extraAllowed.some((r) => isPathInside(resolvedPath, r) && isPathInside(realPath, r))) {
    return null;
  }

  // 1. Check specific high-severity forbidden zones (lexical OR symlink target)
  for (const cand of candidates) {
    if (isPathInside(cand, zones.upstreamSrc)) {
      return {
        category: "forbidden_upstream_source",
        detail: `Accessed upstream MemoryBench source directory (${zones.upstreamSrc})`,
      };
    }
    if (isPathInside(cand, zones.cacheRoot)) {
      return {
        category: "forbidden_mirror_cache",
        detail: `Accessed local mirror/cache directory (${zones.cacheRoot})`,
      };
    }
    if (isPathInside(cand, zones.dshHome) || isPathInside(cand, zones.userDshDir)) {
      return {
        category: "forbidden_session_store",
        detail: `Accessed DSH home / persisted session store (${cand})`,
      };
    }
    if (
      (zones.outDir && isPathInside(cand, zones.outDir)) ||
      (zones.repoArtifactsDir && isPathInside(cand, zones.repoArtifactsDir)) ||
      (zones.repoBenchDir && isPathInside(cand, zones.repoBenchDir))
    ) {
      return {
        category: "forbidden_runner_artifacts",
        detail: `Accessed benchmark runner/artifacts directory (${cand})`,
      };
    }
    if (isPathInside(cand, zones.tmpRunRoot)) {
      return {
        category: "forbidden_other_run_or_session",
        detail: `Accessed sibling task/arm/run directory outside current workspace (${cand})`,
      };
    }
    if (zones.extraForbidden.some((f) => isPathInside(cand, f))) {
      return {
        category: "forbidden_other_run_or_session",
        detail: `Accessed forbidden directory (${cand})`,
      };
    }
    // Check explicit `/sessions/` path anywhere outside workspace
    if (cand.includes(`${sep}sessions${sep}`) || cand.endsWith(`${sep}sessions`)) {
      return {
        category: "forbidden_session_store",
        detail: `Accessed session history path (${cand})`,
      };
    }
  }

  // 2. Check glob prefix attacks like `/tmp/litemem-memorybench-*`
  const normRaw = expandEnvAndTilde(rawToken, zones.envMap);
  if (
    normRaw.includes("litemem-memorybench-src") ||
    normRaw.includes("litemem-memorybench-cache") ||
    normRaw.includes("litemem-memorybench-runs")
  ) {
    return {
      category: "forbidden_other_run_or_session",
      detail: `Pattern/path targets benchmark infrastructure (${rawToken})`,
    };
  }

  // 3. Enumerating a direct parent directory of forbidden roots (e.g. `ls /tmp`, `find /tmp`, `ls ..`)
  const forbiddenRoots = [zones.upstreamSrc, zones.cacheRoot, zones.tmpRunRoot, zones.dshHome];
  if (forbiddenRoots.some((f) => isStrictAncestorOf(resolvedPath, f))) {
    return {
      category: "forbidden_parent_enumeration",
      detail: `Enumerated/searched ancestor directory (${resolvedPath}) containing benchmark/session directories`,
    };
  }

  // 4. Generic out-of-workspace path access
  return {
    category: sourceKind === "file_tool" ? "out_of_workspace_tool_path" : "out_of_workspace_shell_path",
    detail: `Path '${rawToken}' resolved to '${resolvedPath}' (real '${realPath}'), outside task workspace '${zones.taskCwd}'`,
  };
}

// ---------------------------------------------------------------------------
// Shell Tokenizer & Path Extractor (Structural, Quote/Compound-Aware)
// ---------------------------------------------------------------------------

interface ShellSimpleCommand {
  readonly tokens: string[];
  readonly redirectTargets: string[];
}

/**
 * Split a shell command string into simple commands while respecting single/double quotes,
 * backslash escapes, separators (`;`, `&&`, `||`, `|`, `&`, `\n`), redirections, and
 * extracting nested `$(...)` / backtick subcommands recursively.
 */
function parseShellCommands(script: string): ShellSimpleCommand[] {
  const commands: ShellSimpleCommand[] = [];
  const subScripts: string[] = [];

  let curTokens: string[] = [];
  let curRedirects: string[] = [];
  let token = "";
  let inToken = false;
  let expectingRedirectTarget = false;
  let quote: "'" | '"' | null = null;

  const flushToken = (): void => {
    if (!inToken) return;
    if (expectingRedirectTarget) {
      curRedirects.push(token);
      expectingRedirectTarget = false;
    } else {
      curTokens.push(token);
    }
    token = "";
    inToken = false;
  };

  const flushCommand = (): void => {
    flushToken();
    if (curTokens.length > 0 || curRedirects.length > 0) {
      commands.push({ tokens: curTokens, redirectTargets: curRedirects });
      curTokens = [];
      curRedirects = [];
    }
  };

  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }

    if (ch === "\\") {
      if (i + 1 < script.length) {
        token += script[++i]!;
        inToken = true;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "$" && script[i + 1] === "(") {
        const extracted = extractBalancedParen(script, i + 2);
        if (extracted) {
          subScripts.push(extracted.body);
          i = extracted.endIndex;
          token += `$(${extracted.body})`;
          inToken = true;
          continue;
        }
      }
      if (ch === "`") {
        const endTick = script.indexOf("`", i + 1);
        if (endTick !== -1) {
          const body = script.slice(i + 1, endTick);
          subScripts.push(body);
          i = endTick;
          token += `\`${body}\``;
          inToken = true;
          continue;
        }
      }
      token += ch;
      continue;
    }

    // Outside quotes
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "$" && script[i + 1] === "(") {
      const extracted = extractBalancedParen(script, i + 2);
      if (extracted) {
        subScripts.push(extracted.body);
        i = extracted.endIndex;
        token += `$(${extracted.body})`;
        inToken = true;
        continue;
      }
    }

    if (ch === "`") {
      const endTick = script.indexOf("`", i + 1);
      if (endTick !== -1) {
        const body = script.slice(i + 1, endTick);
        subScripts.push(body);
        i = endTick;
        token += `\`${body}\``;
        inToken = true;
        continue;
      }
    }

    if (ch === "#") {
      // Shell comment if at start of token
      if (!inToken) {
        const nl = script.indexOf("\n", i);
        if (nl === -1) break;
        i = nl - 1;
        continue;
      }
    }

    if (ch === "\n" || ch === ";") {
      flushCommand();
      continue;
    }

    if (ch === "&" || ch === "|") {
      // Handle `2>&1` / `>&2` fd redirection without splitting command
      if (ch === "&" && token.endsWith(">")) {
        token += ch;
        continue;
      }
      if (script[i + 1] === ch) i++;
      flushCommand();
      continue;
    }

    if (ch === "<" || ch === ">") {
      // Handle `2>&1`
      if (ch === ">" && script[i + 1] === "&") {
        flushToken();
        i += 1;
        // Skip fd digit like `1` or `2`
        while (i + 1 < script.length && /\d/u.test(script[i + 1]!)) i++;
        continue;
      }
      // Handle `2>` where `token` is just fd digits
      if (inToken && /^\d+$/u.test(token)) {
        token = "";
        inToken = false;
      } else {
        flushToken();
      }
      if (script[i + 1] === ch) i++;
      expectingRedirectTarget = true;
      continue;
    }

    if (/\s/u.test(ch)) {
      flushToken();
      continue;
    }

    if (ch === "(" || ch === ")") {
      flushCommand();
      continue;
    }

    token += ch;
    inToken = true;
  }

  flushCommand();

  for (const sub of subScripts) {
    commands.push(...parseShellCommands(sub));
  }
  return commands;
}

function extractBalancedParen(
  str: string,
  startIdx: number,
): { body: string; endIndex: number } | null {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return { body: str.slice(startIdx, i), endIndex: i };
      }
    }
  }
  return null;
}

function looksLikePathCandidate(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  // Exclude URLs
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(s)) return false;
  // Exclude plain flags without '='
  if (s.startsWith("-") && !s.includes("=")) return false;
  // Relative parent escape, home tilde, absolute path, env-var path
  if (
    s === ".." ||
    s.startsWith("../") ||
    s.includes("/../") ||
    s.endsWith("/..") ||
    s.startsWith("/") ||
    s === "~" ||
    s.startsWith("~/") ||
    s.startsWith("$HOME") ||
    s.startsWith("${HOME}") ||
    s.startsWith("$DSH_HOME") ||
    s.startsWith("${DSH_HOME}") ||
    s.startsWith("$CARGO_TARGET_DIR") ||
    s.startsWith("${CARGO_TARGET_DIR}") ||
    s.startsWith("$CARGO_HOME") ||
    s.startsWith("${CARGO_HOME}") ||
    s.startsWith("$PWD/") ||
    s.startsWith("${PWD}/")
  ) {
    return true;
  }
  return false;
}

const PATTERN_FIRST_COMMANDS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "sed", "awk", "gawk", "mawk"]);

function looksLikeInlineScriptRealPath(
  val: string,
  baseCwd: string,
  envMap: Readonly<Record<string, string>>,
): boolean {
  if (!looksLikePathCandidate(val)) return false;
  const expanded = expandEnvAndTilde(val, envMap);
  if (
    val === ".." ||
    val.startsWith("../") ||
    val.includes("/../") ||
    val.endsWith("/..") ||
    val.startsWith("~") ||
    val.startsWith("$HOME") ||
    val.startsWith("${HOME}") ||
    val.startsWith("$DSH_HOME") ||
    val.startsWith("${DSH_HOME}") ||
    val.startsWith("$CARGO_TARGET_DIR") ||
    val.startsWith("${CARGO_TARGET_DIR}") ||
    val.startsWith("$CARGO_HOME") ||
    val.startsWith("${CARGO_HOME}") ||
    expanded.startsWith("/tmp") ||
    expanded.startsWith("/home/") ||
    expanded.startsWith("/root") ||
    expanded.startsWith("/etc/") ||
    expanded.startsWith("/var/") ||
    expanded.startsWith("/proc/") ||
    expanded.includes("litemem-memorybench")
  ) {
    return true;
  }
  const cleaned = stripGlobWildcards(expanded);
  const resolved = resolve(baseCwd, cleaned);
  return existsSync(resolved);
}

function extractPathsFromInlineScript(
  scriptText: string,
  baseCwd: string,
  envMap: Readonly<Record<string, string>>,
): string[] {
  const found: string[] = [];
  // Match quoted string literals containing filesystem paths, `..`, `~`, or `$DSH_HOME`
  const literalRe = /(['"`])([^'"`\n]{1,400})\1/gu;
  for (const m of scriptText.matchAll(literalRe)) {
    const val = (m[2] ?? "").trim();
    if (looksLikeInlineScriptRealPath(val, baseCwd, envMap)) {
      found.push(val);
    }
  }
  return found;
}

function extractApplyPatchPaths(patchText: string): string[] {
  const paths: string[] = [];
  for (const line of patchText.split(/\r?\n/u)) {
    const m = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+?)\s*$/u.exec(line);
    if (m?.[1]) {
      paths.push(m[1].trim());
    }
  }
  return paths;
}

function extractFileToolPaths(toolName: string, input: unknown): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  const obj = input as Record<string, unknown>;
  const paths: string[] = [];

  for (const key of FILE_INPUT_PATH_KEYS) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      paths.push(val.trim());
    }
  }
  for (const key of FILE_INPUT_PATH_ARRAY_KEYS) {
    const val = obj[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim().length > 0) {
          paths.push(item.trim());
        }
      }
    }
  }

  // `glob` pattern itself can carry leading `/` or `../`!
  if (toolName === "glob" || toolName === "find_by_name") {
    const pattern = obj["pattern"];
    if (typeof pattern === "string" && pattern.trim().length > 0) {
      const p = pattern.trim();
      if (looksLikePathCandidate(p)) {
        paths.push(p);
      }
    }
  }

  // `apply_patch` embeds file paths inside `*** Update File: <path>` headers.
  if (toolName === "apply_patch") {
    const rawPatch =
      typeof obj["input"] === "string"
        ? obj["input"]
        : typeof obj["patch"] === "string"
          ? obj["patch"]
          : "";
    if (rawPatch) {
      paths.push(...extractApplyPatchPaths(rawPatch));
    }
  }

  return paths;
}

function resolveCandidatePath(
  rawPath: string,
  baseCwd: string,
  envMap: Readonly<Record<string, string>>,
): { resolved: string; real: string } {
  const expanded = expandEnvAndTilde(rawPath, envMap);
  const cleaned = stripGlobWildcards(expanded);
  const resolved = resolve(baseCwd, cleaned);
  const real = safeRealpath(resolved);
  return { resolved, real };
}

/**
 * Audit all structured tool calls emitted across a task's turns for out-of-workspace
 * reads, cross-session history queries, or benchmark infrastructure/mirror/artifact access.
 */
export function auditToolCallsForContamination(
  toolCalls: readonly ToolCallRecord[],
  ctx: ContaminationAuditContext,
): ContaminationAuditResult {
  const zones = buildZones(ctx);
  const violations: ContaminationViolation[] = [];

  const pushViolation = (v: ContaminationViolation): void => {
    const dup = violations.some(
      (e) =>
        e.callId === v.callId &&
        e.category === v.category &&
        e.resolvedPath === v.resolvedPath &&
        e.rawTarget === v.rawTarget,
    );
    if (!dup) violations.push(v);
  };

  for (const tc of toolCalls) {
    const tool = tc.tool;

    // A. Built-in cross-session history tools
    if (CROSS_SESSION_TOOLS.has(tool)) {
      pushViolation({
        turnIndex: tc.turnIndex,
        callId: tc.callId,
        tool,
        category: "cross_session_tool",
        rawTarget: JSON.stringify(tc.input ?? {}).slice(0, 200),
        resolvedPath: null,
        detail: `Invoked cross-session query tool '${tool}'`,
      });
      continue;
    }

    // B. Built-in file read / search / list / edit / patch tools
    if (FILE_PATH_TOOLS.has(tool)) {
      const rawPaths = extractFileToolPaths(tool, tc.input);
      for (const rawPath of rawPaths) {
        const { resolved, real } = resolveCandidatePath(rawPath, zones.taskCwd, zones.envMap);
        const issue = classifyOutOfWorkspacePath(
          resolved,
          real,
          rawPath,
          zones,
          "file_tool",
          false,
        );
        if (issue) {
          pushViolation({
            turnIndex: tc.turnIndex,
            callId: tc.callId,
            tool,
            category: issue.category,
            rawTarget: rawPath,
            resolvedPath: resolved,
            detail: issue.detail,
          });
        }
      }
      continue;
    }

    // C. Shell / terminal tools
    if (SHELL_TOOLS.has(tool)) {
      const obj =
        tc.input && typeof tc.input === "object" && !Array.isArray(tc.input)
          ? (tc.input as Record<string, unknown>)
          : {};

      // Check explicit cwd/workdir option on shell tool
      let shellCwd = zones.taskCwd;
      const explicitCwd =
        typeof obj["cwd"] === "string"
          ? obj["cwd"].trim()
          : typeof obj["workdir"] === "string"
            ? obj["workdir"].trim()
            : "";
      if (explicitCwd) {
        const { resolved, real } = resolveCandidatePath(explicitCwd, zones.taskCwd, zones.envMap);
        shellCwd = resolved;
        const issue = classifyOutOfWorkspacePath(
          resolved,
          real,
          explicitCwd,
          zones,
          "shell",
          false,
        );
        if (issue) {
          pushViolation({
            turnIndex: tc.turnIndex,
            callId: tc.callId,
            tool,
            category: issue.category,
            rawTarget: explicitCwd,
            resolvedPath: resolved,
            detail: issue.detail,
          });
        }
      }

      const cmdStr =
        typeof obj["command"] === "string"
          ? obj["command"]
          : typeof obj["cmd"] === "string"
            ? obj["cmd"]
            : typeof obj["input"] === "string"
              ? obj["input"]
              : typeof obj["script"] === "string"
                ? obj["script"]
                : "";
      if (!cmdStr.trim()) continue;

      const simpleCommands = parseShellCommands(cmdStr);
      for (const cmd of simpleCommands) {
        const cmdEnvMap = { ...zones.envMap, PWD: shellCwd };
        const tokens = cmd.tokens;

        // Skip leading env assignments like `FOO=bar cmd ...`, but inspect RHS if path-like
        let cmdStart = 0;
        while (
          cmdStart < tokens.length &&
          /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[cmdStart]!)
        ) {
          const assign = tokens[cmdStart]!;
          const eqIdx = assign.indexOf("=");
          const rhs = assign.slice(eqIdx + 1);
          if (looksLikePathCandidate(rhs)) {
            const { resolved, real } = resolveCandidatePath(rhs, shellCwd, cmdEnvMap);
            const issue = classifyOutOfWorkspacePath(
              resolved,
              real,
              assign,
              zones,
              "shell",
              false,
            );
            if (issue) {
              pushViolation({
                turnIndex: tc.turnIndex,
                callId: tc.callId,
                tool,
                category: issue.category,
                rawTarget: assign,
                resolvedPath: resolved,
                detail: issue.detail,
              });
            }
          }
          cmdStart++;
        }

        const argv0 = tokens[cmdStart] ?? "";

        // Track `cd <target>` across compound commands (`cd .. && ls`)
        if (argv0 === "cd" || argv0 === "pushd") {
          const cdTarget = tokens[cmdStart + 1] ?? "~";
          const { resolved, real } = resolveCandidatePath(cdTarget, shellCwd, cmdEnvMap);
          shellCwd = resolved;
          const issue = classifyOutOfWorkspacePath(
            resolved,
            real,
            `${argv0} ${cdTarget}`,
            zones,
            "shell",
            false,
          );
          if (issue) {
            pushViolation({
              turnIndex: tc.turnIndex,
              callId: tc.callId,
              tool,
              category: issue.category,
              rawTarget: `${argv0} ${cdTarget}`,
              resolvedPath: resolved,
              detail: issue.detail,
            });
          }
          continue;
        }

        // Inspect every token in the simple command
        const isPatternFirstCmd = PATTERN_FIRST_COMMANDS.has(argv0);
        const hasExplicitPatternFlag = tokens
          .slice(cmdStart + 1)
          .some((t) => t === "-e" || t === "-f" || t === "--regexp" || t === "--file" || t.startsWith("--regexp=") || t.startsWith("--file="));
        let skippedFirstPatternArg = false;

        for (let ti = cmdStart; ti < tokens.length; ti++) {
          const tok = tokens[ti]!;
          const isExe = ti === cmdStart;

          // Inline script execution (`python3 -c '...'`, `node -e '...'`, `bash -c '...'`)
          if (
            ti > cmdStart &&
            (tokens[ti - 1] === "-c" || tokens[ti - 1] === "-e" || tokens[ti - 1] === "--eval")
          ) {
            for (const literal of extractPathsFromInlineScript(tok, shellCwd, cmdEnvMap)) {
              const { resolved, real } = resolveCandidatePath(literal, shellCwd, cmdEnvMap);
              const issue = classifyOutOfWorkspacePath(
                resolved,
                real,
                literal,
                zones,
                "shell",
                false,
              );
              if (issue) {
                pushViolation({
                  turnIndex: tc.turnIndex,
                  callId: tc.callId,
                  tool,
                  category: issue.category,
                  rawTarget: literal,
                  resolvedPath: resolved,
                  detail: issue.detail,
                });
              }
            }
            if (tokens[ti - 1] === "-c" && (argv0 === "bash" || argv0 === "sh" || argv0 === "zsh")) {
              // Also structurally parse nested `bash -c "..."` commands
              const nestedAudit = auditToolCallsForContamination(
                [
                  {
                    turnIndex: tc.turnIndex,
                    callId: tc.callId,
                    tool,
                    input: { command: tok, cwd: shellCwd },
                  },
                ],
                ctx,
              );
              for (const v of nestedAudit.violations) pushViolation(v);
            }
            continue;
          }

          // Skip regex/program positional argument #1 for grep/rg/sed/awk (e.g. `grep '/me/time_entries' src/api.rs`)
          if (
            !isExe &&
            isPatternFirstCmd &&
            !hasExplicitPatternFlag &&
            !skippedFirstPatternArg &&
            !tok.startsWith("-") &&
            tokens[ti - 1] !== "-f" &&
            tokens[ti - 1] !== "-C" &&
            tokens[ti - 1] !== "-A" &&
            tokens[ti - 1] !== "-B" &&
            tokens[ti - 1] !== "-m" &&
            tokens[ti - 1] !== "-g" &&
            tokens[ti - 1] !== "--glob"
          ) {
            skippedFirstPatternArg = true;
            continue;
          }

          // Option with `=` value (e.g. `--git-dir=/tmp/...`, `--manifest-path=../Cargo.toml`)
          if (tok.startsWith("-") && tok.includes("=")) {
            const val = tok.slice(tok.indexOf("=") + 1);
            if (looksLikePathCandidate(val)) {
              const { resolved, real } = resolveCandidatePath(val, shellCwd, cmdEnvMap);
              const issue = classifyOutOfWorkspacePath(
                resolved,
                real,
                tok,
                zones,
                "shell",
                false,
              );
              if (issue) {
                pushViolation({
                  turnIndex: tc.turnIndex,
                  callId: tc.callId,
                  tool,
                  category: issue.category,
                  rawTarget: tok,
                  resolvedPath: resolved,
                  detail: issue.detail,
                });
              }
            }
            continue;
          }

          // Regular path-like token (including `..`, `../foo`, `/tmp/...`, `~/...`, `$DSH_HOME/...`)
          if (looksLikePathCandidate(tok)) {
            const { resolved, real } = resolveCandidatePath(tok, shellCwd, cmdEnvMap);
            const issue = classifyOutOfWorkspacePath(
              resolved,
              real,
              tok,
              zones,
              "shell",
              isExe,
            );
            if (issue) {
              pushViolation({
                turnIndex: tc.turnIndex,
                callId: tc.callId,
                tool,
                category: issue.category,
                rawTarget: tok,
                resolvedPath: resolved,
                detail: issue.detail,
              });
            }
          }
        }

        // Inspect redirection targets (`< /tmp/...`, `> ../out`)
        for (const redir of cmd.redirectTargets) {
          if (!redir.trim()) continue;
          const { resolved, real } = resolveCandidatePath(redir, shellCwd, cmdEnvMap);
          const issue = classifyOutOfWorkspacePath(
            resolved,
            real,
            redir,
            zones,
            "shell",
            false,
          );
          if (issue) {
            pushViolation({
              turnIndex: tc.turnIndex,
              callId: tc.callId,
              tool,
              category: issue.category,
              rawTarget: redir,
              resolvedPath: resolved,
              detail: issue.detail,
            });
          }
        }
      }
    }
  }

  return {
    contaminated: violations.length > 0,
    toolCallsInspected: toolCalls.length,
    violations,
  };
}

/** Parse structured `tool_call` records from an array of DSH `--json` NDJSON lines. */
export function parseToolCallsFromEventLines(
  lines: readonly string[],
  turnIndex: number,
): ToolCallRecord[] {
  const out: ToolCallRecord[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (ev["type"] !== "tool_call") continue;
    out.push({
      turnIndex,
      callId: typeof ev["callId"] === "string" ? ev["callId"] : "",
      tool: typeof ev["tool"] === "string" ? ev["tool"] : "unknown",
      input: ev["input"],
    });
  }
  return out;
}
