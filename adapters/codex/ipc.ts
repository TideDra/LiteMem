import { once } from "node:events";
import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveConfig } from "../../src/config.ts";
import { privateDirectory, workerPath } from "./wire.ts";
import { row, type CodexRuntime } from "./runtime.ts";
import type { CodexObserver } from "./observer.ts";

// The OS releases the exclusive file lock even after SIGKILL. Acquire it
// before removing a stale socket so two simultaneous hooks cannot replace
// each other's listener. No conversation data is stored in this file.
export function claimWorker() {
  const socket = workerPath();
  const dir = dirname(socket);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!privateDirectory(dir)) {
    throw new Error("LiteMem worker requires a private user directory");
  }
  const lock = new DatabaseSync(join(dir, "worker.lock"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const old = lstatSync(socket, { throwIfNoEntry: false });
    if (old) {
      if (!old.isSocket() || old.uid !== process.getuid!()) throw new Error("Unexpected worker socket path");
      unlinkSync(socket);
    }
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5) return undefined; // SQLITE_BUSY
    throw error;
  }
}

export async function listen(runtime: CodexRuntime, observer: CodexObserver, touch: () => void) {
  const { maxBodyBytes } = resolveConfig();
  let inflight = 0;
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.end(JSON.stringify({ pid: process.pid }));
      return;
    }
    if (req.method !== "POST" || (req.url !== "/hook" && req.url !== "/tool")) {
      res.writeHead(404).end();
      return;
    }
    inflight++;
    touch();
    const controller = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > maxBodyBytes) throw new Error("LiteMem IPC request exceeds body limit");
        chunks.push(chunk);
      }
      const body = row(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const result =
        req.url === "/hook"
          ? await observer.hook(body, controller.signal)
          : await runtime.tool(
              row(body.params),
              controller.signal,
              typeof body.cwd === "string" ? body.cwd : undefined,
            );
      res.end(JSON.stringify({ result }));
    } catch (e) {
      res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
    } finally {
      inflight--;
      touch();
    }
  });
  server.listen(workerPath());
  await once(server, "listening");
  return {
    get busy() {
      return inflight > 0;
    },
    async close() {
      const stopped = once(server, "close");
      server.close();
      server.closeAllConnections();
      await stopped;
    },
  };
}
