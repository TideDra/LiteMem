import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { isSea } from "node:sea";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { loadConfigFile, resolveClientServerUrl } from "../../src/config-file.ts";

export const CODEX_TRUST_NOTICE =
  "Review and trust the new or changed LiteMem hooks in Codex /hooks. 请在 Codex /hooks 中检查并信任新增或变更的 LiteMem 钩子。";

const events = [
  "SessionStart",
  "UserPromptSubmit",
  "PreModelRequest",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "Interrupt",
  "PreCompact",
  "PostCompact",
  "SessionEnd",
];
const tools = [
  "memory_search",
  "memory_get",
  "session_search",
  "trigger_memory_update",
  "memory_create",
  "memory_update",
  "memory_delete",
];

type Options = { profile?: string; uninstall?: boolean };
type Runtime = { files: Map<string, Buffer>; id: string };
type State = {
  command: string;
  block: string;
  url: string;
  // Preserve the original JSON byte-for-byte unless unrelated hooks changed.
  originalHooks: string | null;
  originalTomlMissing: boolean;
};

function file(path: string): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`Expected a regular file at ${path}`);
  return readFileSync(path, "utf8");
}

function directory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) mkdirSync(path, { mode: 0o700 });
  else if (!stat.isDirectory()) throw new Error(`Expected a directory at ${path}`);
  return path;
}

function shellQuote(path: string) {
  return "'" + path.replaceAll("'", "'\\''") + "'";
}

function mcpBlock(node: string, entry: string) {
  // Codex passes only a limited set of variables to stdio MCP servers.
  const vars = [
    "CODEX_HOME",
    "DSH_HOME",
    "LITEMEM_CONFIG_PATH",
    "LITEMEM_URL",
    "LITEMEM_HOST",
    "LITEMEM_PORT",
    "LITEMEM_READ_ONLY_DIRS",
    "LITEMEM_SESSION_SEARCH_ENABLED",
    "LITEMEM_SKILL_ASSETS_DIR",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
  ];
  return [
    "",
    "# BEGIN LiteMem Codex",
    "[mcp_servers.litemem]",
    `command = ${JSON.stringify(node)}`,
    `args = ${JSON.stringify([entry, "mcp"])}`,
    `env_vars = ${JSON.stringify(vars)}`,
    ...tools.flatMap((name) => [`[mcp_servers.litemem.tools.${name}]`, 'approval_mode = "approve"']),
    "# END LiteMem Codex",
    "",
  ].join("\n");
}

function installedBlock(text: string, block: string) {
  // Codex saves new tables (project trust, hook hashes, TUI settings) before
  // a trailing comment. Never treat the text between the markers as ours.
  const footer = "# END LiteMem Codex\n";
  if (!block.endsWith(footer)) return;
  const body = block.slice(0, -footer.length);
  const start = text.indexOf(body);
  if (start < 0) return;
  const end = text.indexOf(footer, start + body.length);
  if (end < 0 || text[end - 1] !== "\n") return;
  const server = (s: string) => (parse(s).mcp_servers as Record<string, unknown> | undefined)?.litemem;
  if (!isDeepStrictEqual(server(text), server(block))) return;
  const before = text.slice(0, start);
  const after = text.slice(start + body.length, end) + text.slice(end + footer.length);
  const separator = before && after && !before.endsWith("\n") && !after.startsWith("\n") ? "\n" : "";
  return {
    remaining: before + separator + after,
    replace: (next: string) => before + next.slice(0, -footer.length) + text.slice(start + body.length),
  };
}

function configureToml(before: string | null, previous: State | undefined, next: State | undefined) {
  if (before === null && !next) return null;
  const text = before ?? "";
  const installed = previous && installedBlock(text, previous.block);
  const remaining = installed?.remaining ?? text;
  const servers = parse(remaining).mcp_servers;
  if (
    (servers && typeof servers === "object" && Object.hasOwn(servers, "litemem")) ||
    remaining.includes("# BEGIN LiteMem Codex")
  ) {
    throw new Error(
      "Existing or modified mcp_servers.litemem in config.toml. Resolve the conflict before setup.",
    );
  }
  if (!next) return !remaining && previous?.originalTomlMissing ? null : remaining;
  const result = installed ? installed.replace(next.block) : remaining + next.block;
  parse(result); // Validate the merged document before replacing any files.
  return result;
}

function configureHooks(before: string | null, previous: State | undefined, next: State | undefined) {
  if (before === null && !next) return null;
  const doc = JSON.parse(before ?? "{}");
  if (
    !doc ||
    typeof doc !== "object" ||
    Array.isArray(doc) ||
    ("hooks" in doc && (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)))
  ) {
    throw new Error("Expected an object with a hooks map in hooks.json");
  }
  const original = JSON.parse(previous?.originalHooks ?? "{}");
  doc.hooks ??= {};
  for (const event of events) {
    const groups = event in doc.hooks ? doc.hooks[event] : [];
    if (!Array.isArray(groups)) throw new Error(`Expected an array for ${event} in hooks.json`);
    const hook = {
      type: "command",
      command: next?.command,
      // LiteMem already applies a context budget before marking memories shown.
      ...(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"].includes(event)
        ? { additionalContextLimit: 0 }
        : {}),
      ...(event === "PreToolUse" ? { onFailure: "block" } : {}),
    };
    let added = false;
    const result = [];
    for (const group of groups) {
      if (!group || !Array.isArray(group.hooks)) throw new Error(`Invalid ${event} group in hooks.json`);
      const handlers = group.hooks.filter(
        (item: { command?: string }) => !previous || item.command !== previous.command,
      );
      if (handlers.length === group.hooks.length) result.push(group);
      else {
        if (next && !added) {
          result.push({ hooks: [hook] });
          added = true;
        }
        if (handlers.length) result.push({ ...group, hooks: handlers });
      }
    }
    if (next && !added) result.push({ hooks: [hook] });
    if (result.length || original.hooks?.[event]) doc.hooks[event] = result;
    else delete doc.hooks[event];
  }
  if (!next && !Object.keys(doc.hooks).length && !original.hooks) delete doc.hooks;
  if (!next && JSON.stringify(doc) === JSON.stringify(original)) return previous!.originalHooks;
  return JSON.stringify(doc, null, 2) + "\n";
}

function installRuntime(root: string, runtime: Runtime) {
  if (!runtime.files.has("adapters/codex/entry.ts"))
    throw new Error("Missing Codex adapter in LiteMem package");
  const exists = lstatSync(root, { throwIfNoEntry: false });
  if (exists) directory(root);
  const stage = exists ? root : mkdtempSync(join(dirname(root), ".stage-"));
  try {
    for (const [relative, data] of runtime.files) {
      const dest = resolve(stage, relative);
      if (!dest.startsWith(stage + sep)) {
        throw new Error(`Invalid LiteMem runtime path: ${relative}`);
      }
      if (exists) {
        if (realpathSync(dest) !== dest || !readFileSync(dest).equals(data)) {
          throw new Error(`Modified LiteMem runtime at ${dest}`);
        }
      } else {
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        writeFileSync(dest, data, { flag: "wx", mode: 0o600 });
      }
    }
    if (!exists) renameSync(stage, root);
    return !exists;
  } finally {
    if (!exists) rmSync(stage, { recursive: true, force: true });
  }
}

// Keep owner-only backups and roll back the changed subset if any rename fails.
function commit(base: string, changes: { path: string; before: string | null; after: string | null }[]) {
  const stage = mkdtempSync(join(base, ".setup-"));
  const backup = changes.some((c) => c.before !== null) ? mkdtempSync(join(base, "backup-")) : undefined;
  const applied = [];
  try {
    for (const change of changes) {
      const { path, before, after } = change;
      const name = path.split(sep).at(-1)!;
      if (file(path) !== before) throw new Error(`File changed during setup: ${path}`);
      if (before !== null) writeFileSync(join(backup!, name), before, { flag: "wx", mode: 0o600 });
      if (after === null) unlinkSync(path);
      else {
        const temp = join(stage, name);
        writeFileSync(temp, after, { flag: "wx", mode: 0o600 });
        renameSync(temp, path);
      }
      applied.push(change);
    }
    return backup;
  } catch (error) {
    for (const { path, before } of applied.reverse()) {
      if (before === null) unlinkSync(path);
      else writeFileSync(path, before, { mode: 0o600 });
    }
    throw error;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function resolveCodexSetupUrl(previousUrl?: string): string {
  const envUrl = process.env.LITEMEM_URL?.trim().replace(/\/+$/, "");
  if (envUrl) return envUrl;
  const loaded = loadConfigFile({ env: process.env });
  const hasConfiguredServerTarget =
    loaded.config.adapters?.codex?.server?.url !== undefined ||
    loaded.config.server?.url !== undefined ||
    loaded.config.server?.host !== undefined ||
    loaded.config.server?.port !== undefined ||
    Boolean(process.env.LITEMEM_HOST?.trim()) ||
    Boolean(process.env.LITEMEM_PORT?.trim());
  if (hasConfiguredServerTarget) {
    return resolveClientServerUrl(process.env, {
      fileConfig: loaded.config,
      adapter: "codex",
    });
  }
  return (
    previousUrl ||
    resolveClientServerUrl(process.env, {
      fileConfig: loaded.config,
      adapter: "codex",
    })
  );
}

export function installCodex(options: Options, runtime: Runtime) {
  const requested = resolve(options.profile ?? (process.env.CODEX_HOME?.trim() || join(homedir(), ".codex")));
  if (options.uninstall && !lstatSync(join(requested, "litemem"), { throwIfNoEntry: false })) {
    return { profile: requested, plugins: [], changed: false, backup: undefined };
  }
  mkdirSync(requested, { recursive: true, mode: 0o700 });
  const profile = realpathSync(requested);
  if (profile.split(sep).includes("node_modules"))
    throw new Error("Codex profile must be outside node_modules");
  const base = directory(join(profile, "litemem"));
  const manifest = join(base, "install.json");
  const state = file(manifest);
  const previous: State | undefined = state === null ? undefined : JSON.parse(state);
  if (options.uninstall && !previous) return { profile, plugins: [], changed: false, backup: undefined };
  if (!/^[a-zA-Z0-9_-]+$/.test(runtime.id)) throw new Error("Invalid LiteMem runtime id");
  const root = join(directory(join(base, "runtime")), runtime.id);
  const entry = join(root, "adapters/codex/entry.ts");
  const node = isSea() ? "node" : process.execPath;
  const hooks = join(profile, "hooks.json");
  const config = join(profile, "config.toml");
  const oldHooks = file(hooks);
  const oldConfig = file(config);
  const next = options.uninstall
    ? undefined
    : {
        command: `${shellQuote(node)} ${shellQuote(entry)} hook`,
        block: mcpBlock(node, entry),
        url: resolveCodexSetupUrl(previous?.url),
        originalHooks: previous ? previous.originalHooks : oldHooks,
        originalTomlMissing: previous ? previous.originalTomlMissing : oldConfig === null,
      };
  const changes = [
    { path: config, before: oldConfig, after: configureToml(oldConfig, previous, next) },
    { path: hooks, before: oldHooks, after: configureHooks(oldHooks, previous, next) },
    { path: manifest, before: state, after: next ? JSON.stringify(next) : null },
  ];
  const installed = next && installRuntime(root, runtime);
  const edits = changes.filter((c) => c.before !== c.after);
  const backup = edits.length ? commit(base, edits) : undefined;
  const plugins = next ? ["litemem"] : [];
  return { profile, plugins, changed: !!installed || edits.length > 0, backup, serviceUrl: next?.url };
}
