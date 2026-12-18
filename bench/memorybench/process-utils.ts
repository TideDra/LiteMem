import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

/**
 * Global registry of active detached child process groups so SIGINT/SIGTERM/exit
 * can reliably clean up every spawned subprocess tree with zero orphans or zombies.
 *
 * Invariant: a PGID stays in `activeProcessGroups` until `process.kill(-pgid, 0)`
 * confirms `ESRCH` (the entire process group has terminated, not merely its leader).
 */
const activeProcessGroups = new Set<number>();
let cleanupInstalled = false;
let signalShutdownPromise: Promise<void> | null = null;

function sendGroupSignal(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ESRCH") return false;
    try {
      process.kill(pgid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM") return true;
    return false;
  }
}

/** Snapshot currently tracked PGIDs (for diagnostics & unit tests). */
export function getTrackedProcessGroups(): readonly number[] {
  return [...activeProcessGroups];
}

function pruneDeadGroups(candidates: Iterable<number>): number[] {
  const stillAlive: number[] = [];
  for (const pgid of candidates) {
    if (isProcessGroupAlive(pgid)) {
      stillAlive.push(pgid);
    } else {
      activeProcessGroups.delete(pgid);
    }
  }
  return stillAlive;
}

/**
 * Terminate a single detached process group cleanly:
 * 1) Send `SIGTERM` to `-pid` while keeping `pid` tracked in `activeProcessGroups`.
 * 2) Poll `isProcessGroupAlive(pid)` up to `graceMs`.
 * 3) If still alive, send `SIGKILL` to `-pid` and poll briefly for `ESRCH`.
 * 4) Remove `pid` from `activeProcessGroups` ONLY once `ESRCH` confirms the whole group is gone.
 */
export async function killProcessGroup(
  pid: number | undefined,
  graceMs: number = 2500,
): Promise<void> {
  if (!pid || !Number.isInteger(pid) || pid <= 1) return;

  if (!isProcessGroupAlive(pid)) {
    activeProcessGroups.delete(pid);
    return;
  }

  // Keep pid tracked until the whole process group is confirmed dead.
  activeProcessGroups.add(pid);

  if (!sendGroupSignal(pid, "SIGTERM")) {
    if (!isProcessGroupAlive(pid)) {
      activeProcessGroups.delete(pid);
    }
    return;
  }

  const deadline = Date.now() + Math.max(50, graceMs);
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pid)) {
      activeProcessGroups.delete(pid);
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  if (isProcessGroupAlive(pid)) {
    sendGroupSignal(pid, "SIGKILL");
    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline) {
      if (!isProcessGroupAlive(pid)) {
        activeProcessGroups.delete(pid);
        return;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  if (!isProcessGroupAlive(pid)) {
    activeProcessGroups.delete(pid);
  }
}

/**
 * Async teardown of every tracked process group:
 * snapshot -> SIGTERM -> wait up to `graceMs` (kept ref'd so process cannot exit early)
 * -> SIGKILL any still-alive PGIDs -> wait briefly for ESRCH -> prune dead PGIDs.
 */
export async function shutdownTrackedProcessGroups(graceMs: number = 1500): Promise<void> {
  const initialSnapshot = new Set<number>(activeProcessGroups);
  if (initialSnapshot.size === 0) return;

  for (const pgid of initialSnapshot) {
    if (isProcessGroupAlive(pgid)) {
      sendGroupSignal(pgid, "SIGTERM");
    } else {
      activeProcessGroups.delete(pgid);
    }
  }

  const deadline = Date.now() + Math.max(50, graceMs);
  while (Date.now() < deadline) {
    for (const pgid of activeProcessGroups) initialSnapshot.add(pgid);
    const alive = pruneDeadGroups(initialSnapshot);
    if (alive.length === 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }

  // Escalate to SIGKILL for every process group that survived the grace period.
  for (const pgid of activeProcessGroups) initialSnapshot.add(pgid);
  const survivors = pruneDeadGroups(initialSnapshot);
  for (const pgid of survivors) {
    sendGroupSignal(pgid, "SIGKILL");
  }

  if (survivors.length > 0) {
    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline) {
      const remaining = pruneDeadGroups(survivors);
      if (remaining.length === 0) return;
      await new Promise((r) => setTimeout(r, 40));
    }
    pruneDeadGroups(survivors);
  }
}

/**
 * Synchronous last-resort teardown for Node's `process.on("exit")` hook.
 * Keeps a snapshot across the SIGTERM and SIGKILL passes so `SIGKILL` is actually
 * delivered to any process group still alive at process exit.
 */
export function killAllTrackedProcessGroupsSync(): void {
  const snapshot = [...activeProcessGroups];
  if (snapshot.length === 0) return;

  for (const pgid of snapshot) {
    if (isProcessGroupAlive(pgid)) {
      sendGroupSignal(pgid, "SIGTERM");
    } else {
      activeProcessGroups.delete(pgid);
    }
  }

  // Re-check the SAME snapshot and immediately SIGKILL any still-alive groups.
  for (const pgid of snapshot) {
    if (isProcessGroupAlive(pgid)) {
      sendGroupSignal(pgid, "SIGKILL");
    }
    if (!isProcessGroupAlive(pgid)) {
      activeProcessGroups.delete(pgid);
    }
  }
}

export function installProcessCleanupHandlers(): void {
  if (cleanupInstalled) return;
  cleanupInstalled = true;

  const onSignal = (signal: NodeJS.Signals): void => {
    const exitCode = signal === "SIGINT" ? 130 : 143;
    if (signalShutdownPromise !== null) {
      // Second signal escalates immediately to SIGKILL for all remaining groups.
      for (const pgid of [...activeProcessGroups]) {
        if (isProcessGroupAlive(pgid)) {
          sendGroupSignal(pgid, "SIGKILL");
        }
        if (!isProcessGroupAlive(pgid)) {
          activeProcessGroups.delete(pgid);
        }
      }
      process.exit(exitCode);
    }

    // Keep event loop alive (do NOT unref) until grace period + SIGKILL finishes!
    const keepAlive = setInterval(() => {}, 250);
    signalShutdownPromise = shutdownTrackedProcessGroups(1500)
      .catch(() => {
        killAllTrackedProcessGroupsSync();
      })
      .finally(() => {
        clearInterval(keepAlive);
        process.exit(exitCode);
      });
  };

  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("exit", () => {
    killAllTrackedProcessGroupsSync();
  });
}

export function spawnTrackedGroup(
  command: string,
  args: readonly string[],
  options: Omit<SpawnOptions, "detached"> = {},
): ChildProcess {
  installProcessCleanupHandlers();
  const child = spawn(command, [...args], {
    ...options,
    detached: true,
  });
  const pgid = child.pid;
  if (pgid && pgid > 1) {
    activeProcessGroups.add(pgid);
    // Only unregister when the ENTIRE process group has exited (`ESRCH`),
    // NOT merely when the group leader exits while grandchildren may still be alive!
    child.once("exit", () => {
      if (!isProcessGroupAlive(pgid)) {
        activeProcessGroups.delete(pgid);
      }
    });
    child.once("error", () => {
      if (!isProcessGroupAlive(pgid)) {
        activeProcessGroups.delete(pgid);
      }
    });
  }
  return child;
}

export interface RunCommandResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

/**
 * Run a command in its own process group, optionally feeding stdin, with a strict
 * timeout and guaranteed process-group teardown on timeout or completion.
 */
export async function runTrackedCommand(params: {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdinText?: string;
  timeoutMs: number;
  onStdoutLine?: (line: string) => void;
  onStderrChunk?: (chunk: string) => void;
}): Promise<RunCommandResult> {
  const started = Date.now();
  const child = spawnTrackedGroup(params.command, params.args, {
    cwd: params.cwd,
    env: params.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  let stdoutLineBuf = "";
  let timedOut = false;

  if (child.stdout) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutChunks.push(chunk);
      if (params.onStdoutLine) {
        stdoutLineBuf += chunk;
        let idx = stdoutLineBuf.indexOf("\n");
        while (idx !== -1) {
          const line = stdoutLineBuf.slice(0, idx).replace(/\r$/u, "");
          stdoutLineBuf = stdoutLineBuf.slice(idx + 1);
          params.onStdoutLine(line);
          idx = stdoutLineBuf.indexOf("\n");
        }
      }
    });
  }

  if (child.stderr) {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrChunks.push(chunk);
      params.onStderrChunk?.(chunk);
    });
  }

  if (child.stdin) {
    if (params.stdinText !== undefined) {
      child.stdin.write(params.stdinText, "utf8");
    }
    child.stdin.end();
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutState: { killPromise: Promise<void> | null } = { killPromise: null };
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    },
  );

  if (params.timeoutMs > 0 && Number.isFinite(params.timeoutMs)) {
    timer = setTimeout(() => {
      timedOut = true;
      timeoutState.killPromise = killProcessGroup(child.pid, 2000);
    }, params.timeoutMs);
    timer.unref();
  }

  try {
    const { code, signal } = await exitPromise;
    if (timeoutState.killPromise !== null) {
      await timeoutState.killPromise;
    }
    if (params.onStdoutLine && stdoutLineBuf.length > 0) {
      params.onStdoutLine(stdoutLineBuf.replace(/\r$/u, ""));
      stdoutLineBuf = "";
    }
    // Guarantee no grandchildren survived in the process group after main process exited.
    if (child.pid && isProcessGroupAlive(child.pid)) {
      await killProcessGroup(child.pid, 1000);
    } else if (child.pid) {
      activeProcessGroups.delete(child.pid);
    }
    return {
      exitCode: code,
      signal,
      timedOut,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
      durationMs: Date.now() - started,
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (timeoutState.killPromise !== null) {
      await timeoutState.killPromise.catch(() => undefined);
    }
    if (child.pid && isProcessGroupAlive(child.pid)) {
      await killProcessGroup(child.pid, 1000);
    } else if (child.pid) {
      activeProcessGroups.delete(child.pid);
    }
  }
}
