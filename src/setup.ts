import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveConfig } from "./config.ts";
import { resolveClientServerUrl } from "./config-file.ts";
import type { EmbedTextsResult, HealthResponse } from "./types.ts";

const plugins = [
  { name: "@local/dsh-litemem-memory", dir: "dsh" },
  { name: "@local/dsh-litemem-manager", dir: "dsh-manager" },
] as const;

interface SetupOptions {
  profile?: string;
  withManager?: boolean;
}

interface SetupCheck {
  status: "ready" | "unavailable" | "disabled" | "embedding_failed";
  model?: string;
  dims?: number;
}

function directory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) mkdirSync(path, { mode: 0o700 });
  else if (!stat.isDirectory()) throw new Error(`Expected a directory at ${path}`);
  return path;
}

// npx may discard its checkout. Keep the original relative imports between
// adapters and src, outside node_modules so Node can execute their TypeScript.
export function runtimeFiles(codex = false) {
  const root = resolve(import.meta.dirname, "..");
  const files = new Map<string, Buffer>();
  files.set("package.json", readFileSync(join(root, "package.json")));
  const hash = createHash("sha256");
  for (const dir of ["src", "adapters/dsh", codex ? "adapters/codex" : "adapters/dsh-manager"]) {
    for (const name of readdirSync(join(root, dir)).sort()) {
      if (!name.endsWith(".ts") && !["client.js", "icon.svg", "cordis.patch.yml", "package.json"].includes(name)) continue;
      const relative = join(dir, name);
      files.set(relative, readFileSync(join(root, relative)));
    }
  }
  // npm may hoist these outside this package. Materialize the runtime modules
  // with their licenses so installed commands do not depend on the npx cache.
  // Both DSH and Codex runtimes parse ~/.litemem/config.toml via smol-toml;
  // ws is additionally required by the Codex runtime.
  const toml = dirname(dirname(fileURLToPath(import.meta.resolve("smol-toml"))));
  const runtimeModules: Array<readonly [string, string, string]> = [["smol-toml", toml, "dist"]];
  if (codex) {
    const ws = dirname(fileURLToPath(import.meta.resolve("ws")));
    runtimeModules.unshift(["ws", ws, "lib"]);
  }
  for (const [name, dir, sub] of runtimeModules) {
    const code = readdirSync(join(dir, sub))
      .filter(f => /\.c?js$/.test(f))
      .sort()
      .map(f => join(sub, f));
    if (name === "ws") code.push("index.js", "wrapper.mjs");
    for (const file of ["package.json", "LICENSE", ...code]) {
      files.set(join("node_modules", name, file), readFileSync(join(dir, file)));
    }
  }
  for (const [relative, data] of files) {
    hash.update(relative).update("\0").update(data).update("\0");
  }
  return { files, id: hash.digest("hex") };
}

function install(options: SetupOptions) {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  const requested = resolve(options.profile ?? join(home, "profiles", "web"));
  const filename = join(requested, "package.json");
  const stat = lstatSync(filename, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    throw new Error(`Missing DSH profile at ${filename}. Start DSH once or pass --profile <directory>.`);
  }
  const profile = realpathSync(requested);
  const original = readFileSync(filename, "utf8");
  const manifest = JSON.parse(original);
  const bundles = manifest?.dsh?.profile?.bundles;
  if (!Array.isArray(bundles) || !bundles.every(name => typeof name === "string")) {
    throw new Error(`Expected dsh.profile.bundles in ${filename}`);
  }
  if (manifest.dependencies === undefined) manifest.dependencies = {};
  if (!manifest.dependencies || typeof manifest.dependencies !== "object" || Array.isArray(manifest.dependencies)) {
    throw new Error(`Expected a dependencies object in ${filename}`);
  }

  const { files, id } = runtimeFiles();
  const selected = plugins.filter(p => p.dir === "dsh" || options.withManager ||
    (bundles.includes(p.name) && String(manifest.dependencies[p.name]).startsWith("link:./.litemem/")));
  const links: { file: string; target: string; previous?: string }[] = [];
  const before = JSON.stringify(manifest);
  for (const { name, dir } of selected) {
    const file = join(profile, "node_modules", name);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    const previous = entry?.isSymbolicLink() ? resolve(dirname(file), readlinkSync(file)) : undefined;
    const dep = manifest.dependencies[name];
    const managed = typeof dep === "string" &&
      /^link:\.\/\.litemem\/[a-f0-9]{64}\/adapters\/dsh(-manager)?$/.test(dep) && dep.endsWith("/" + dir);
    if ((dep !== undefined && !managed) ||
        (entry && (!managed || !previous || previous !== resolve(profile, dep.slice("link:".length))))) {
      throw new Error(`Existing installation of ${name} in ${profile}. Remove it manually before switching to setup.`);
    }
    const dest = `./.litemem/${id}/adapters/${dir}`;
    const target = resolve(profile, dest);
    manifest.dependencies[name] = `link:${dest}`;
    if (!bundles.includes(name)) bundles.push(name);
    if (previous !== target) links.push({ file, target, previous });
  }

  const updateManifest = before !== JSON.stringify(manifest);
  const base = directory(join(profile, ".litemem"));
  const release = join(base, id);
  const stage = mkdtempSync(join(base, ".install-"));
  let backup: string | undefined;
  const installed: typeof links = [];
  try {
    if (!lstatSync(release, { throwIfNoEntry: false })) {
      const copy = join(stage, "runtime");
      for (const [relative, data] of files) {
        const dest = join(copy, relative);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, data);
      }
      renameSync(copy, release);
    } else {
      directory(release);
      for (const [relative, data] of files) {
        if (!data.equals(readFileSync(join(release, relative)))) {
          throw new Error(`Modified LiteMem runtime at ${release}. Preserve your changes and move it before retrying.`);
        }
      }
    }

    const modules = directory(join(profile, "node_modules"));
    directory(join(modules, "@local"));
    if (readFileSync(filename, "utf8") !== original) throw new Error("DSH profile changed during setup. Retry.");
    if (updateManifest) {
      backup = join(base, `package.json.${Date.now()}.${process.pid}.bak`);
      writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
      writeFileSync(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: stat.mode });
    }
    for (const link of links) {
      if (link.previous) {
        if (resolve(dirname(link.file), readlinkSync(link.file)) !== link.previous) {
          throw new Error("DSH plugin changed during setup. Retry.");
        }
        renameSync(link.file, join(stage, String(installed.length)));
        installed.push(link);
        symlinkSync(link.target, link.file, "junction");
      } else {
        symlinkSync(link.target, link.file, "junction");
        installed.push(link);
      }
    }
    if (updateManifest) renameSync(join(stage, "package.json"), filename);
  } catch (error) {
    while (installed.length) {
      const link = installed.pop()!;
      if (lstatSync(link.file, { throwIfNoEntry: false })?.isSymbolicLink() &&
          readlinkSync(link.file) === link.target) unlinkSync(link.file);
      if (link.previous) renameSync(join(stage, String(installed.length)), link.file);
    }
    throw error;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return { profile, plugins: selected.map(p => p.name), changed: updateManifest || links.length > 0, backup };
}

export async function checkService(url?: string): Promise<SetupCheck> {
  const config = resolveConfig();
  const base =
    url?.trim().replace(/\/+$/, "") || resolveClientServerUrl(process.env);
  const options = () => ({ signal: AbortSignal.timeout(config.embedding.timeoutMs), redirect: "error" as const });
  let model: string | undefined;
  try {
    const health = await fetch(`${base}/v1/health`, options());
    if (!health.ok) return { status: "unavailable" };
    const info = await health.json() as HealthResponse;
    if (info.status !== "ok" || typeof info.embedding_model !== "string") return { status: "unavailable" };
    model = info.embedding_model;
    if (!info.embedding_enabled) return { status: "disabled", model };
    const response = await fetch(`${base}/v1/embed`, {
      ...options(), method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts: ["LiteMem setup"], mode: "query" }),
    });
    if (!response.ok) return { status: "embedding_failed", model };
    const result = await response.json() as EmbedTextsResult;
    if (result.model !== model || !(result.dims > 0) || result.vectors?.[0]?.length !== result.dims) {
      return { status: "embedding_failed", model };
    }
    return { status: "ready", model, dims: result.dims };
  } catch {
    return { status: model ? "embedding_failed" : "unavailable", model };
  }
}

export async function setupDsh(options: SetupOptions) {
  const installed = install(options);
  return { ...installed, service: await checkService() };
}
