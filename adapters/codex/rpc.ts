import { once } from "node:events";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import WebSocket from "ws";
import { LITEMEM_VERSION } from "../../src/mcp.ts";

type Notification = (method: string, params: Record<string, unknown>) => void;

/** A separate, non-interactive client. Never answer requests addressed to the TUI. */
export class CodexRpc {
  readonly #ws: WebSocket;
  readonly #done = Promise.withResolvers<void>();
  readonly closed = this.#done.promise;
  readonly #listeners = new Set<Notification>();
  readonly #pending = new Map<number, PromiseWithResolvers<unknown>>();
  #nextId = 0;
  #serverHome?: string;

  get serverHome(): string | undefined {
    return this.#serverHome;
  }

  private constructor(socket: string) {
    // Keep the path out of the URL parser, including literal spaces, '%' and ':'.
    this.#ws = new WebSocket("ws://localhost/", {
      createConnection: () => createConnection({ path: socket }),
      perMessageDeflate: false,
    });
    this.#ws.on("error", () => this.#ws.terminate());
    this.#ws.on("close", () => {
      this.#listeners.clear();
      for (const request of this.#pending.values()) {
        request.reject(new Error("Codex App Server disconnected"));
      }
      this.#done.resolve();
    });
    this.#ws.on("message", (data) => {
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        this.#ws.terminate();
        return;
      }
      if (typeof message?.method === "string") {
        if (message.id == null) {
          for (const fn of this.#listeners) fn(message.method, message.params ?? {});
        }
        return;
      }
      const request = this.#pending.get(message?.id);
      if (!request) return;
      if (message.error) request.reject(new Error(message.error.message ?? "Codex RPC failed"));
      else request.resolve(message.result);
    });
  }

  static async connect(socket: string, signal?: AbortSignal): Promise<CodexRpc> {
    signal?.throwIfAborted();
    const path = socket.replace(/^unix:\/\//, "");
    if (!isAbsolute(path)) throw new Error("Expected an absolute Codex Unix socket path");
    const client = new CodexRpc(path);
    try {
      await once(client.#ws, "open", { signal });
      const initialized = await client.call(
        "initialize",
        {
          clientInfo: { name: "litemem", version: LITEMEM_VERSION },
          capabilities: { experimentalApi: true },
        },
        signal,
      );
      if (typeof initialized?.codexHome === "string") client.#serverHome = initialized.codexHome;
      client.#ws.send(JSON.stringify({ method: "initialized", params: {} }));
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  onNotification(fn: Notification): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  async call<T = Record<string, unknown>>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.#ws.readyState !== WebSocket.OPEN) throw new Error("Codex App Server disconnected");
    const id = ++this.#nextId;
    const request = Promise.withResolvers<unknown>();
    const abort = () => request.reject(signal?.reason);
    this.#pending.set(id, request);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      this.#ws.send(JSON.stringify({ id, method, params }));
      return (await request.promise) as T;
    } finally {
      this.#pending.delete(id);
      signal?.removeEventListener("abort", abort);
    }
  }

  async close(): Promise<void> {
    this.#ws.terminate();
    await this.closed;
  }
}
