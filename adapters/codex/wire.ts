import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Row } from "./runtime.ts";

export function codexHome() {
  const dir = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

export function daemonPath() {
  return join(codexHome(), "app-server-control", "app-server-control.sock");
}

// Darwin sockaddr_un.sun_path has 104 bytes including NUL. Codex may put
// its own socket behind a symlink, so connect to the resolved socket target.
export function workerPath() {
  const profile = codexHome();
  const path = join(profile, "litemem", "run", "worker.sock");
  if (Buffer.byteLength(path) < 104) return path;
  const hash = createHash("sha256").update(profile).digest("hex");
  return join("/tmp", "lm-" + process.getuid?.() + "-" + hash, "worker.sock");
}

export function privateDirectory(dir: string) {
  const stat = lstatSync(dir);
  return stat.isDirectory() && stat.uid === process.getuid!() && !(stat.mode & 0o077);
}

// A temporary fork can outlive a crashed worker. Its id is recorded before
// turn/start so a hook can recognize that case without blocking user sessions.
export function branchMarker(id: string) {
  return join(codexHome(), "litemem", "forks", createHash("sha256").update(id).digest("hex"));
}

export function daemonSocket(): string | undefined {
  if (process.platform === "win32") return;
  try {
    const path = realpathSync(daemonPath());
    const file = statSync(path);
    if (file.isSocket() && file.uid === process.getuid!()) return path;
  } catch {
    /* Embedded and offline clients have no local daemon. */
  }
}

export const HOOK_TIMEOUT_MS = 5000;

export function unavailable(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

export function invoke(method: "hook" | "tool", body: Row, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socketPath = workerPath();
    if (!privateDirectory(dirname(socketPath))) throw new Error("LiteMem IPC directory must be private");
    const stat = lstatSync(socketPath);
    if (!stat.isSocket() || stat.uid !== process.getuid!()) throw new Error("Invalid LiteMem IPC socket");
    const req = request({ socketPath, path: "/" + method, method: "POST", signal, agent: false }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (s) => {
        data += s;
      });
      res.on("error", reject);
      res.on("end", () => {
        try {
          const message = JSON.parse(data);
          if (message.error) reject(new Error(message.error));
          else resolve(message.result);
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify(method === "tool" ? { params: body, cwd: process.cwd() } : body));
  });
}

// Only persistent parent hooks can start a worker. Never replay a request that
// could have reached it, in particular a write or an explicit extraction.
export async function wakeWorker(body: Row, signal: AbortSignal) {
  signal.throwIfAborted();
  const home = codexHome();
  const child = spawn(process.execPath, [join(import.meta.dirname, "worker.ts")], {
    cwd: home,
    detached: true,
    stdio: "ignore",
    // The worker lives across workspaces. Do not retain unrelated credentials
    // or project-specific environment variables from the initiating hook.
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) =>
            (name.startsWith("LITEMEM_") && !name.endsWith("_API_KEY")) ||
            name.startsWith("XDG_") ||
            ["PATH", "HOME", "LANG", "DSH_HOME", "TMPDIR", "TMP", "TEMP"].includes(name),
        ),
      ),
      CODEX_HOME: home,
    },
  });
  let failed: Error | undefined;
  child.once("error", (e) => {
    failed = e;
  });
  child.unref();
  // A concurrent SessionStart may win the election. Wait for whichever
  // worker acquired the profile lock, even if our own candidate exited.
  for (let pause = 10; ; pause = Math.min(100, pause * 2)) {
    await delay(pause, undefined, { signal });
    if (failed) throw failed;
    if (child.exitCode || child.signalCode) throw new Error("Codex worker startup failed");
    try {
      return await invoke("hook", body, signal);
    } catch (e) {
      if (!unavailable(e)) throw e;
    }
  }
}
