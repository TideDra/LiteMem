import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { CodexRpc } from "./rpc.ts";
import { CodexRuntime, row, type Row } from "./runtime.ts";
import { codexHome } from "./wire.ts";

interface Parent {
  id: string;
  path: string;
  paginated: boolean;
  turn?: Turn;
}

interface Turn {
  id: string;
  // A rejected tool may never produce an item. Allow one more sampling
  // boundary to recover a temporary failure without stalling the whole turn.
  pending: Map<string, "new" | "retry">;
  reading?: boolean;
  queued?: Set<string>;
  seen: Set<string>;
}

const terminal = new Set(["completed", "failed", "interrupted"]);
const sources = new Set(["cli", "vscode", "appServer"]);
const shellTools = new Set(["Bash", "exec_command", "shell", "shell_command", "write_stdin"]);
const text = (value: unknown) => (typeof value === "string" ? value : "");

/**
 * Observe the default local App Server without joining the TUI's conversation.
 * A thread/resume would subscribe this client to approvals, including pending ones.
 */
export class CodexObserver {
  readonly #socket: string;
  readonly #runtime: CodexRuntime;
  readonly #parents = new Map<string, Parent>();
  readonly #stop = new AbortController();
  readonly #lost = Promise.withResolvers<void>();
  readonly disconnected = this.#lost.promise;
  #rpc?: CodexRpc;
  #connecting?: Promise<void>;
  #jobs = 0;

  constructor(socket: string, runtime: CodexRuntime) {
    this.#socket = socket;
    this.#runtime = runtime;
  }

  get busy(): boolean {
    return !!(this.#parents.size || this.#jobs);
  }

  #deadline(caller?: AbortSignal) {
    const signals: AbortSignal[] = [
      this.#stop.signal,
      AbortSignal.timeout(this.#runtime.config.httpTimeoutMs),
    ];
    if (caller) signals.push(caller);
    return AbortSignal.any(signals);
  }

  async connect(): Promise<void> {
    this.#stop.signal.throwIfAborted();
    this.#connecting ??= CodexRpc.connect(this.#socket, this.#deadline()).then(async (rpc) => {
      try {
        if (
          !rpc.serverHome ||
          !isAbsolute(rpc.serverHome) ||
          (await realpath(rpc.serverHome)) !== (await realpath(codexHome()))
        ) {
          throw new Error("Codex App Server profile does not match CODEX_HOME");
        }
        this.#stop.signal.throwIfAborted();
      } catch (error) {
        await rpc.close();
        throw error;
      }
      this.#rpc = rpc;
      rpc.onNotification((method, params) => {
        const parent = this.#parents.get(text(params.threadId));
        if (!parent) return;
        const status = method === "thread/status/changed" ? row(params.status).type : undefined;
        if (method === "thread/closed" || status === "notLoaded") this.#end(parent);
        else if ((status === "idle" || status === "systemError") && parent.turn) {
          this.#background(this.#finish(parent, parent.turn));
        }
      });
      void rpc.closed.then(() => {
        if (!this.#stop.signal.aborted) {
          this.#stop.abort();
          this.#parents.clear();
          this.#lost.resolve();
        }
      });
    });
    await this.#connecting;
  }

  async close(): Promise<void> {
    this.#stop.abort();
    this.#parents.clear();
    await this.#connecting?.catch(() => {});
    await this.#rpc?.close();
  }

  #background(work: Promise<void>) {
    this.#jobs++;
    void work
      .catch(() => {
        // Another tool, idle transition or the session journal can still supply
        // missing evidence. A failed read must not end the user's active turn.
      })
      .finally(() => this.#jobs--);
  }

  #end(parent: Parent) {
    if (this.#parents.get(parent.id) !== parent) return;
    this.#parents.delete(parent.id);
    this.#background(this.#runtime.endSession(parent.id));
  }

  async #latest(id: string, full: boolean, signal: AbortSignal) {
    const { data } = await this.#rpc!.call<{ data: Row[] }>(
      "thread/turns/list",
      {
        threadId: id,
        limit: 1,
        sortDirection: "desc",
        itemsView: full ? "full" : "notLoaded",
      },
      signal,
    );
    return row(data[0]);
  }

  async #identify(d: Row, id: string, caller?: AbortSignal): Promise<Parent | undefined> {
    if (!d.transcript_path || !d.cwd || (d.thread_id && d.thread_id !== id)) return;
    const signal = this.#deadline(caller);
    await this.connect();
    const rpc = this.#rpc!;
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (;;) {
      const page: { data: string[]; nextCursor?: string | null } = await rpc.call(
        "thread/loaded/list",
        { cursor },
        signal,
      );
      if (page.data.includes(id)) break;
      if (!page.nextCursor || seen.has(page.nextCursor)) return;
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    // An embedded client can resume the same on-disk thread while a daemon
    // still caches it. Match the currently running turn before admitting writes.
    const { thread } = await rpc.call<{ thread: Row }>(
      "thread/read",
      {
        threadId: id,
        includeTurns: false,
      },
      signal,
    );
    if (
      thread.id !== id ||
      thread.sessionId !== id ||
      thread.ephemeral !== false ||
      thread.parentThreadId ||
      !sources.has(text(thread.source)) ||
      (thread.threadSource && thread.threadSource !== "user") ||
      thread.path !== d.transcript_path ||
      thread.cwd !== d.cwd ||
      row(thread.status).type !== "active"
    )
      return;
    if (d.hook_event_name !== "SessionStart") {
      const latest = await this.#latest(id, false, signal);
      if (!d.turn_id || latest.id !== d.turn_id || latest.status !== "inProgress") return;
    }
    return { id, path: text(d.transcript_path), paginated: thread.historyMode === "paginated" };
  }

  #current(parent: Parent, turn: Turn) {
    return this.#parents.get(parent.id) === parent && parent.turn === turn;
  }

  async #recent(parent: Parent, turn: Turn, signal: AbortSignal) {
    // Read a single recent page. Codex caps the page, even for a large parallel batch.
    const { data } = await this.#rpc!.call<{ data: Row[] }>(
      "thread/items/list",
      {
        threadId: parent.id,
        turnId: turn.id,
        sortDirection: "desc",
      },
      signal,
    );
    return data
      .filter((e) => e.turnId === turn.id)
      .reverse()
      .map((e) => row(e.item));
  }

  #record(parent: Parent, turn: Turn, items: Row[], wanted?: ReadonlySet<string>) {
    if (!this.#current(parent, turn)) return;
    for (const item of items) {
      const id = text(item.id);
      if (!id || item.status === "inProgress" || turn.seen.has(id) || (wanted && !wanted.has(id))) continue;
      turn.seen.add(id);
      turn.pending.delete(id);
      this.#runtime.notify("item/completed", { threadId: parent.id, turnId: turn.id, item });
    }
  }

  #settleBatch(parent: Parent, turn: Turn) {
    // Prior batches can still be retried, but must not hold back later results.
    if (this.#current(parent, turn) && !turn.pending.values().some((state) => state === "new")) {
      this.#runtime.toolsSettled(parent.id, turn.id);
    }
  }

  async #tools(parent: Parent, turn: Turn, wanted = new Set(turn.pending.keys())) {
    if (turn.reading) {
      // Capture this sampling boundary. Later pre-hooks belong to a new batch.
      turn.queued = wanted;
      return;
    }
    for (const id of wanted) if (!turn.pending.has(id)) wanted.delete(id);
    if (!wanted.size) return;
    turn.reading = true;
    try {
      const signal = this.#deadline();
      if (parent.paginated) {
        this.#record(parent, turn, await this.#recent(parent, turn, signal), wanted);
      } else {
        const latest = await this.#latest(parent.id, true, signal);
        if (latest.id === turn.id && Array.isArray(latest.items))
          this.#record(parent, turn, latest.items, wanted);
      }
    } finally {
      turn.reading = false;
      if (this.#current(parent, turn)) {
        // A post hook may have completed the call while this read was in flight.
        for (const id of wanted) {
          if (turn.pending.get(id) === "new") turn.pending.set(id, "retry");
          else turn.pending.delete(id);
        }
        const queued = turn.queued;
        turn.queued = undefined;
        this.#settleBatch(parent, turn);
        if (queued) this.#background(this.#tools(parent, turn, queued));
      }
    }
  }

  async #finish(parent: Parent, turn: Turn) {
    const signal = this.#deadline();
    const latest = await this.#latest(parent.id, !parent.paginated, signal);
    if (!this.#current(parent, turn) || latest.id !== turn.id || !terminal.has(text(latest.status))) return;
    const items = parent.paginated
      ? await this.#recent(parent, turn, signal).catch(() => [])
      : Array.isArray(latest.items)
        ? latest.items
        : [];
    if (!this.#current(parent, turn)) return;
    this.#record(parent, turn, items);
    parent.turn = undefined;
    this.#runtime.notify("turn/completed", { threadId: parent.id, turn: latest });
  }

  async #readOnly(d: Row, signal?: AbortSignal) {
    if (signal?.aborted || !["SessionStart", "UserPromptSubmit", "PreToolUse"].includes(text(d.hook_event_name))) {
      return {};
    }
    const isolated = new CodexRuntime(undefined, this.#runtime.config);
    try {
      return await isolated.hook(d, signal);
    } finally {
      await isolated.close();
    }
  }

  async hook(d: Row, signal?: AbortSignal): Promise<unknown> {
    const id = text(d.session_id);
    const event = text(d.hook_event_name);
    if (!id || signal?.aborted) return {};
    if (this.#runtime.isBranch(id) || d.agent_id) return this.#runtime.hook(d, signal);
    let parent = this.#parents.get(id);
    const recovering =
      (event === "PreToolUse" || event === "PostToolUse") &&
      !parent?.turn &&
      !!d.turn_id &&
      !!d.transcript_path;
    if (event === "SessionStart" || event === "UserPromptSubmit" || recovering) {
      const confirmed = await this.#identify(d, id, signal).catch(() => undefined);
      if (!confirmed || this.#stop.signal.aborted) return this.#readOnly(d, signal);
      // Several calls can arrive together on a restarted worker.
      parent = this.#parents.get(id);
      if (recovering && parent?.turn && parent.turn.id !== d.turn_id) return this.#readOnly(d, signal);
      if (!parent || parent.path !== confirmed.path || !this.#runtime.hasSession(id)) {
        parent = confirmed;
        this.#parents.set(id, parent);
      }
      if (event !== "SessionStart" && parent.turn?.id !== d.turn_id) {
        parent.turn = { id: text(d.turn_id), pending: new Map(), seen: new Set() };
      }
      if (!recovering) return this.#runtime.hook(d, signal);
      // Restore the session's journal and cursor without replaying any user text.
      if (!this.#runtime.hasSession(id)) {
        await this.#runtime.hook(
          { ...d, hook_event_name: "UserPromptSubmit", source: "resume", prompt: "" },
          signal,
        );
      } else {
        this.#runtime.notify("turn/started", { threadId: id, turn: { id: d.turn_id } });
      }
    }
    if (!parent || (d.transcript_path && parent.path !== d.transcript_path)) return this.#readOnly(d, signal);
    if (event === "SessionEnd") {
      this.#end(parent);
      return {};
    }
    const turn = parent.turn;
    if (!turn || turn.id !== d.turn_id || (d.thread_id && d.thread_id !== id)) return this.#readOnly(d, signal);
    const call = text(d.tool_use_id);
    const name = text(d.tool_name);
    if (event === "PreToolUse" && call && !name.startsWith("mcp__litemem__")) {
      if (!turn.seen.has(call) && !turn.pending.has(call)) turn.pending.set(call, "new");
    } else if (event === "PostToolUse" && call && !shellTools.has(name)) {
      turn.pending.delete(call);
      turn.seen.add(call);
    } else if (event === "PreModelRequest" && turn.pending.size && (!d.kind || d.kind === "sampling")) {
      this.#background(this.#tools(parent, turn));
    } else if (event === "Stop") {
      // Stop is an attempt. A later hook can veto it. Only a terminal history
      // record for this exact turn can settle the runtime.
      this.#background(this.#finish(parent, turn));
    } else if (event === "Interrupt") {
      parent.turn = undefined;
    } else if (event === "PreCompact") {
      parent.turn = { id: turn.id, seen: turn.seen, pending: new Map() };
    }
    const result = await this.#runtime.hook(d, signal);
    if (event === "PostToolUse") this.#settleBatch(parent, turn);
    return result;
  }
}
