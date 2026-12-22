#!/usr/bin/env node
import { loadSource } from "./load-source.mjs";

try {
  const { runCli } = await loadSource("cli.ts");
  process.exitCode = await runCli();
} catch (error) {
  console.error("[litemem] ERROR:", error.message);
  process.exitCode = 1;
}
