import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { evaluateToolAccess } from "../dsh/tools.ts";
import { CodexRpc } from "./rpc.ts";

export interface ModelTask {
  role: "watch" | "extract" | "consolidate" | "recall_gate";
  sessionId: string;
  cwd: string;
  model?: string;
  socket?: string;
  system: string;
  prompt: string;
  signal: AbortSignal;
  execute: (name: string, args: unknown, callId: string) => Promise<unknown>;
  maxRounds: number;
}

interface BranchRegistry {
  register(id: string, task: ModelTask): void;
  unregister(id: string): void;
}

interface Fork {
  thread: { id: string; sessionId: string; forkedFromId: string; ephemeral: boolean };
}

interface Item {
  type: string;
  text?: string;
  phase?: string;
}

interface Turn {
  id: string;
  status: string;
  items?: Item[];
  error?: { message: string } | null;
}

function answer(item?: Item): string | undefined {
  if (item?.type === "agentMessage" && (!item.phase || item.phase === "final_answer")) {
    return item.text;
  }
}

// Cleanup is independent of the model deadline, including when the caller cancels.
const CLEANUP_TIMEOUT_MS = 2_000;

// The loaded fork includes its own effective environment and trust state.
async function requireToolGate(rpc: CodexRpc, threadId: string, signal: AbortSignal) {
  type Entry = { hooks: Record<string, unknown>[] };
  const { data } = await rpc.call<{ data: Entry[] }>("hooks/list", { threadId }, signal);
  const profile = await realpath(process.env.CODEX_HOME || join(homedir(), ".codex"));
  const manifest = join(profile, "litemem", "install.json");
  const { command } = JSON.parse(await readFile(manifest, { encoding: "utf8", signal }));
  const id =
    typeof command === "string"
      ? command.match(/\/([a-zA-Z0-9_-]+)\/adapters\/codex\/entry\.ts' hook$/)?.[1]
      : undefined;
  const entry = id && join(profile, "litemem", "runtime", id, "adapters", "codex", "entry.ts");
  if (
    !entry ||
    !command.endsWith(" '" + entry.replaceAll("'", "'\\''") + "' hook") ||
    !data.some((group) =>
      group.hooks.some(
        (h) =>
          h.eventName === "preToolUse" &&
          h.enabled === true &&
          h.trustStatus === "trusted" &&
          h.handlerType === "command" &&
          h.async === false &&
          h.matcher === null &&
          h.source === "user" &&
          h.sourcePath === join(profile, "hooks.json") &&
          h.command === command,
      ),
    )
  ) {
    throw new Error(
      "Prediction Fork disabled. Enable and trust the LiteMem PreToolUse hook in Codex /hooks.",
    );
  }
}

// Cancelling an RPC locally does not cancel its server-side effects. After
// dispatch, keep a bounded window to learn the ID needed by turn/interrupt.
async function startTurn(rpc: CodexRpc, threadId: string, task: ModelTask, signal: AbortSignal) {
  signal.throwIfAborted();
  const ack = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const cancel = () => {
    timer = setTimeout(() => ack.abort(signal.reason), CLEANUP_TIMEOUT_MS);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await rpc.call<{ turn: Turn }>(
      "turn/start",
      {
        threadId,
        input: [{ type: "text", text: [task.system, task.prompt].join("\n\n") }],
      },
      ack.signal,
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

/** One ephemeral Prediction Fork per task. Its native tool loop belongs to Codex. */
export class CodexModel {
  readonly #registry: BranchRegistry;
  readonly #shutdown = new AbortController();
  readonly #active = new Set<Promise<string>>();

  constructor(registry: BranchRegistry) {
    this.#registry = registry;
  }

  async run(task: ModelTask): Promise<string> {
    if (!task.socket || !task.sessionId) {
      throw new Error("Codex Prediction Fork requires a live parent and its App Server socket");
    }
    if (!Number.isSafeInteger(task.maxRounds) || task.maxRounds < 1) {
      throw new Error("Invalid Codex fork round budget");
    }
    const run = this.#fork(task, task.socket);
    this.#active.add(run);
    try {
      return await run;
    } finally {
      this.#active.delete(run);
    }
  }

  async close(): Promise<void> {
    this.#shutdown.abort();
    await Promise.allSettled(this.#active);
  }

  async #fork(task: ModelTask, socket: string): Promise<string> {
    const stop = new AbortController();
    const signal = AbortSignal.any([task.signal, this.#shutdown.signal, stop.signal]);
    const rpc = await CodexRpc.connect(socket, signal);
    let branch: string | undefined;
    let registered = false;
    let turnId: string | undefined;
    let finished = false;
    try {
      const { thread } = await rpc.call<Fork>(
        "thread/fork",
        {
          threadId: task.sessionId,
          experimentalPredictionMode: true,
          ephemeral: true,
          excludeTurns: true,
          threadSource: "litemem",
          config: { thread_unload_delay_secs: 0 },
        },
        signal,
      );
      if (
        !thread?.id ||
        thread.id === task.sessionId ||
        thread.sessionId !== thread.id ||
        thread.forkedFromId !== task.sessionId ||
        thread.ephemeral !== true
      ) {
        throw new Error("Unexpected Codex Prediction Fork identity");
      }
      branch = thread.id;
      await requireToolGate(rpc, branch, signal);
      const result = Promise.withResolvers<Turn>();
      let completedRounds = 0;
      let lastTotal = 0;
      const calls = new Set<string>();
      let finalText: string | undefined;
      const exhausted = () => stop.abort(new Error("Codex fork exceeded its model round budget"));
      // Install listeners and the server-side tool gate before turn/start. The first
      // SessionStart and tool requests may precede the turn/start response.
      rpc.onNotification((method, params) => {
        if (params.threadId !== branch) return;
        if (method === "thread/closed" && !finished) {
          stop.abort(new Error("Codex Prediction Fork closed during execution"));
          return;
        }
        const turn = params.turn as Turn | undefined;
        if (method === "turn/started") turnId ??= turn?.id;
        if (turnId && (turn?.id ?? params.turnId) !== turnId) return;
        if (method === "thread/tokenUsage/updated") {
          // Codex 0.180 emits usage after drain_in_flight: all tools produced by
          // one sample, parallel or sequential, precede its usage checkpoint.
          const tokens = (params.tokenUsage as { total?: { totalTokens?: number } })?.total?.totalTokens;
          if (typeof tokens === "number" && tokens > lastTotal) {
            lastTotal = tokens;
            if (++completedRounds > task.maxRounds) exhausted();
          }
        } else if (
          method === "hook/started" &&
          (params.run as { eventName?: string })?.eventName === "preToolUse" &&
          completedRounds + 1 >= task.maxRounds
        ) {
          // Even a rejected host tool would otherwise cause another sampling request.
          exhausted();
        } else if (method === "item/completed") {
          finalText = answer(params.item as Item) ?? finalText;
        } else if (method === "turn/completed" && turn) {
          finished = true;
          result.resolve(turn);
        }
      });
      void rpc.closed.then(() => stop.abort(new Error("Codex Prediction Fork disconnected")));
      signal.throwIfAborted();
      this.#registry.register(branch, {
        ...task,
        signal,
        execute: async (name, args, callId) => {
          signal.throwIfAborted();
          if (finished || !callId || calls.has(callId)) throw new Error("Invalid or repeated fork tool call");
          if (task.role === "recall_gate") {
            exhausted();
            throw new Error("LiteMem Recall Gate is strictly read-only and single-shot; no tools are permitted.");
          }
          const role = task.role === "watch" ? "fork_read_watcher" : "fork_write_extractor";
          const access = evaluateToolAccess(role, name);
          if (!access.allowed) throw new Error(access.reason);
          calls.add(callId);
          // The final sample must answer. Recheck here before any side effect.
          if (completedRounds + 1 >= task.maxRounds) exhausted();
          signal.throwIfAborted();
          return task.execute(name, args, callId);
        },
      });
      registered = true;
      const { turn } = await startTurn(rpc, branch, task, signal);
      if (!turn?.id || (turnId && turn.id !== turnId)) throw new Error("Unexpected Codex fork turn");
      turnId = turn.id;
      signal.throwIfAborted();
      signal.addEventListener("abort", () => result.reject(signal.reason), { once: true });
      const done = await result.promise;
      signal.throwIfAborted();
      if (done.id !== turnId || done.status !== "completed") {
        throw new Error(done.error?.message ?? "Codex fork did not complete");
      }
      const text = done.items?.map(answer).findLast(Boolean) ?? finalText;
      if (!text?.trim()) throw new Error("Codex fork returned no final message");
      return text;
    } finally {
      stop.abort();
      if (branch) {
        if (turnId && !finished) {
          await rpc
            .call("turn/interrupt", { threadId: branch, turnId }, AbortSignal.timeout(CLEANUP_TIMEOUT_MS))
            .catch(() => {});
        }
        await rpc
          .call("thread/unsubscribe", { threadId: branch }, AbortSignal.timeout(CLEANUP_TIMEOUT_MS))
          .catch(() => {});
      }
      await rpc.close();
      if (branch && registered) this.#registry.unregister(branch);
    }
  }
}
