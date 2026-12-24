import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runtimeFiles } from "../src/setup.ts";

const root = resolve(import.meta.dirname, "..");
const dist = join(root, "dist");
const name = process.platform === "win32" ? "litemem.exe" : "litemem";
mkdirSync(dist, { recursive: true });
const stage = mkdtempSync(join(dist, ".sea-"));
try {
  const main = join(stage, "main.mjs");
  const output = join(stage, name);
  const config = join(stage, "sea.json");
  // Include the same plugin and shared source tree that setup installs.
  const assets = {};
  for (const [file, data] of [...runtimeFiles().files, ...runtimeFiles(true).files]) {
    const dest = join(stage, "assets", file);
    mkdirSync(resolve(dest, ".."), { recursive: true });
    writeFileSync(dest, data);
    assets[file.replaceAll("\\", "/")] = dest;
  }
  writeFileSync(main, `import { runCli } from "./src/cli.ts";
try {
  process.exitCode = await runCli();
} catch (error) {
  console.error("[litemem] ERROR:", error.message);
  process.exitCode = 1;
}
`);
  writeFileSync(config, JSON.stringify({
    main, output, mainFormat: "module", useVfs: true, assets,
    disableExperimentalSEAWarning: true,
  }));
  execFileSync(process.execPath, ["--build-sea", config], { cwd: root, stdio: "inherit" });
  const stats = execFileSync(output, ["stats", "--db", ":memory:", "--json"], {
    cwd: stage, env: { ...process.env, PATH: "" }, encoding: "utf8",
  });
  JSON.parse(stats);
  renameSync(output, join(dist, name));
  console.log(`Built dist/${name} for ${process.platform}-${process.arch}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
