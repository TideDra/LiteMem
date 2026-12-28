import { readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { claimWorker, listen } from "./ipc.ts";
import { CodexObserver } from "./observer.ts";
import { CodexRuntime } from "./runtime.ts";
import { codexHome, daemonSocket } from "./wire.ts";

async function main() {
  process.umask(0o077);
  const daemon = daemonSocket();
  if (!daemon) throw new Error("No shared Codex App Server");
  const lock = claimWorker();
  if (!lock) return;
  const runtime = new CodexRuntime(daemon);
  const observer = new CodexObserver(daemon, runtime);
  const stop = Promise.withResolvers<void>();
  const candidateIdleMs = runtime.config.idleExitMs ?? runtime.config.idleFlushMs;
  const idleMs =
    Number.isSafeInteger(candidateIdleMs) && candidateIdleMs > 0 && candidateIdleMs <= 2147483647
      ? candidateIdleMs
      : 3_600_000;
  let timer: NodeJS.Timeout | undefined;
  let server: Awaited<ReturnType<typeof listen>> | undefined;
  let changes: ReturnType<typeof watch> | undefined;
  function touch() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (server?.busy || observer.busy || runtime.busy) touch();
      else stop.resolve();
    }, idleMs);
  }
  process.once("SIGTERM", stop.resolve);
  process.once("SIGINT", stop.resolve);
  try {
    await observer.connect();
    // Reinstall and uninstall atomically replace/remove the manifest. Never
    // keep an obsolete worker serving a newer installation's hooks.
    const dir = join(codexHome(), "litemem");
    const manifest = join(dir, "install.json");
    const initial = readFileSync(manifest, "utf8");
    changes = watch(dir, (_event, file) => {
      if (file && file !== "install.json") return;
      try {
        if (readFileSync(manifest, "utf8") !== initial) stop.resolve();
      } catch {
        stop.resolve();
      }
    });
    changes.on("error", () => stop.resolve());
    server = await listen(runtime, observer, touch);
    touch();
    await Promise.race([observer.disconnected, stop.promise]);
  } finally {
    changes?.close();
    // Keep the permission gate reachable while interrupting in-flight forks.
    try {
      await observer.close();
      await runtime.close();
    } finally {
      await server?.close();
      clearTimeout(timer);
      lock.close();
    }
  }
}

// Hooks and MCP communicate over the private socket only. stdin/stdout/stderr
// are detached from the original hook; startup errors are observed by its caller.
await main().catch(() => {
  process.exitCode = 1;
});
