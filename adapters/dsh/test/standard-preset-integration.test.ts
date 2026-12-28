import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { startHttpServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import * as liteMem from "../index.ts";
import {
  LITEMEM_TOOL_NAMES,
  type DshAgentLike,
  type DshContextLike,
  type DshGenerateOptions,
  type DshMessage,
  type DshSessionEvent,
  type DshSessionLike,
  type DshStreamChunk,
  type DshToolDefinition,
} from "../types.ts";

function hostLoader() {
  const modules = process.env.DSH_NODE_MODULES;
  const roots = [
    process.env.DSH_INSTALL_DIR,
    modules,
    modules && join(modules, "@deepseek-ai/dsh"),
    process.cwd(),
  ];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const bin = join(dir, "dsh");
    if (existsSync(bin)) roots.push(dirname(realpathSafe(bin)));
  }
  roots.push(
    join(homedir(), ".local/lib/node_modules/@deepseek-ai/dsh"),
    join(homedir(), ".dsh/profiles/web"),
  );
  for (const root of roots) {
    if (!root || !existsSync(join(root, "package.json"))) continue;
    const host = createRequire(resolve(root, "package.json"));
    try {
      const fromLoop = createRequire(host.resolve("@deepseek-ai/dsh-agent-loop"));
      return {
        resolve: (spec: string) => fromLoop.resolve(spec),
        load: (name: string) => import(pathToFileURL(fromLoop.resolve(name)).href),
      };
    } catch {
      // Try the next host installation.
    }
  }
  throw new Error("Set DSH_NODE_MODULES to the node_modules directory containing @deepseek-ai/dsh-agent-loop");
}

function realpathSafe(p: string): string {
  try {
    return execFileSync("readlink", ["-f", p], { encoding: "utf8" }).trim() || p;
  } catch {
    return p;
  }
}

function textReply(text: string): DshStreamChunk[] {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    { type: "text-delta", index: 0, text },
    { type: "block-end", index: 0, block: { type: "text", text } },
    { type: "usage", usage: { inputTokens: 120, outputTokens: 25 } },
    { type: "finish", reason: { kind: "stop" }, replayState: { original: text } },
  ];
}

function toolCallsReply(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
): DshStreamChunk[] {
  const chunks: DshStreamChunk[] = [];
  calls.forEach((c, index) => {
    const serialized = JSON.stringify(c.args);
    chunks.push({ type: "block-start", index, blockType: "tool-call" });
    chunks.push({
      type: "tool-call-delta",
      index,
      id: c.id,
      name: c.name,
      argumentsDelta: serialized,
    });
    chunks.push({
      type: "block-end",
      index,
      block: { type: "tool-call", id: c.id, name: c.name, arguments: serialized },
    });
  });
  chunks.push({ type: "usage", usage: { inputTokens: 140, outputTokens: 30 } });
  chunks.push({ type: "finish", reason: { kind: "tool-calls" } });
  return chunks;
}

const realDshIntegration = {
  skip: process.env.LITEMEM_TEST_REAL_DSH !== "1" && "Opt in with LITEMEM_TEST_REAL_DSH=1",
  timeout: 30_000,
};

describe("DSH standard preset compatibility", () => {
  it("resolveForkSnapshot fallback forwards agent scope to ctx.tools.getAll(agent)", async (t: TestContext) => {
    const store = new MemoryStore({ config: { dbPath: ":memory:", embedding: { enabled: false } } });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    t.after(async () => {
      await server.close();
      store.close();
    });

    const hostOnlyTools: DshToolDefinition[] = [];
    const presetScopedTool: DshToolDefinition = {
      name: "bash",
      description: "Run bash command (standard preset scoped tool)",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      output: {
        schema: { type: "string" },
        render: (value: unknown) => [{ type: "text", text: String(value) }],
      },
      execute: async () => "ok",
    };

    const capturedScopes: unknown[] = [];
    const forkRequests: DshGenerateOptions[] = [];
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();

    const ctx: DshContextLike = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
        return () => {
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      tools: {
        register(tool: DshToolDefinition) {
          hostOnlyTools.push(tool);
          return () => {
            const idx = hostOnlyTools.indexOf(tool);
            if (idx >= 0) hostOnlyTools.splice(idx, 1);
          };
        },
        getAll(scope?: unknown) {
          capturedScopes.push(scope);
          return scope !== undefined ? [...hostOnlyTools, presetScopedTool] : [...hostOnlyTools];
        },
      },
      llm: {
        async *stream(options: DshGenerateOptions) {
          forkRequests.push(options);
          yield* textReply("Done.");
        },
      },
    };

    const adapter = liteMem.apply(ctx, {
      baseUrl: server.url,
      readOnlyDirectories: [],
      enableReminder: false,
      enableSessionSearch: false,
      enableAutoConsolidation: false,
      activityStorePath: null,
    });
    t.after(async () => {
      await adapter.dispose();
    });

    const messages: DshMessage[] = [
      { id: "u1", role: "user", content: [{ type: "text", text: "Remember standard preset invariant." }], source: { kind: "user" } },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "Noted." }], source: { kind: "model" } },
    ];
    const session: DshSessionLike = {
      id: "scoped-fallback-session",
      seq: 2,
      header: { id: "scoped-fallback-session", cwd: tmpdir() },
      deriveMessages: () => messages,
      append: (_type, data) => {
        if (data && typeof data === "object" && "role" in data) {
          messages.push(data as DshMessage);
        }
      },
    };
    const agent: DshAgentLike = {
      id: session.id,
      status: "idle",
      session,
      options: { provider: "mock", model: "std-model" },
      inject: () => {},
    };

    // Simulate agent/created then agent/disposed WITHOUT a prior llm/stream so
    // resolveForkSnapshot must fall back to projectToolSchemas(this.ctx, st.agent).
    for (const fn of listeners.get("agent/created") ?? []) {
      await fn({ agent, source: "create" });
    }
    for (const fn of listeners.get("session/event") ?? []) {
      await fn(session, { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "completed" } } });
    }
    // Trigger write extractor directly via trigger_memory_update tool execute
    const triggerTool = hostOnlyTools.find((tool) => tool.name === "trigger_memory_update");
    assert.ok(triggerTool, "trigger_memory_update tool must be registered");
    await triggerTool.execute({}, { agent });

    for (const fn of listeners.get("agent/disposed") ?? []) {
      await fn({ agent });
    }

    assert.ok(
      capturedScopes.includes(agent),
      "ctx.tools.getAll must receive the agent scope when resolving fallback fork tool schemas",
    );
    const writerReq = forkRequests.find((r) => r.purpose === "litemem-fork-write-extractor");
    assert.ok(writerReq, "Write Extractor fork request should run on dispose flush");
    const toolNames = (writerReq.tools ?? []).map((tool) => tool.name);
    const expectedOrdered = [...hostOnlyTools.map((tool) => tool.name), "bash"].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    assert.deepEqual(
      toolNames,
      expectedOrdered,
      `Fallback fork snapshot must match DSH code-unit tool order including preset-scoped tools (got: ${toolNames.join(", ")})`,
    );
  });

  it("SessionSearchIndex tracks agent-preset/selected events (e.g. switched to standard)", async (t: TestContext) => {
    const tempRoot = mkdtempSync(join(tmpdir(), "litemem-std-ss-"));
    t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

    const sessionsDir = join(tempRoot, "sessions");
    const sessDir = join(sessionsDir, "workspace-a", "session-switched-std");
    mkdirSync(sessDir, { recursive: true });

    const now = Date.now();
    const lines = [
      JSON.stringify({
        type: "session",
        version: 4,
        id: "session-switched-std",
        createdAt: now - 5000,
        cwd: "/tmp/work-a",
        agentPreset: "codex",
      }),
      JSON.stringify({
        type: "agent-preset/selected",
        seq: 0,
        time: now - 4000,
        data: { agentPreset: "standard" },
      }),
      JSON.stringify({
        type: "turn/start",
        seq: 1,
        time: now - 3000,
        data: { turn: 1 },
      }),
      JSON.stringify({
        type: "user/message",
        seq: 2,
        time: now - 2500,
        data: {
          id: "u1",
          role: "user",
          source: { kind: "user" },
          content: [{ type: "text", text: "Verify standard preset session search indexing." }],
        },
      }),
      JSON.stringify({
        type: "assistant/message",
        seq: 3,
        time: now - 2000,
        data: {
          id: "a1",
          role: "assistant",
          source: { kind: "model" },
          content: [{ type: "text", text: "Indexed cleanly under standard preset." }],
        },
      }),
    ].join("\n") + "\n";

    writeFileSync(join(sessDir, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(lines, "utf8")));

    const idx = new liteMem.SessionSearchIndex({
      sessionsDir,
      dbPath: join(tempRoot, "ss.sqlite"),
    });
    t.after(async () => {
      await idx.dispose();
    });

    const browse = await idx.execute({ limit: 10 });
    assert.equal(browse.shape, "browse");
    const entry = browse.sessions.find((s) => s.session_id === "session-switched-std");
    assert.ok(entry, "Switched session must be indexed");
    assert.equal(entry.agent_preset, "standard", "agent-preset/selected must update indexed agent_preset to 'standard'");
  });

  it("Real DSH 0.4.0-rc.1 standard preset full end-to-end LiteMem verification", realDshIntegration, async (t: TestContext) => {
    const dsh = hostLoader();
    const { Context } = await dsh.load("@deepseek-ai/cordis");
    const LoaderMod = await dsh.load("@deepseek-ai/cordis-plugin-loader");
    const IncludeMod = await dsh.load("@deepseek-ai/cordis-plugin-include");
    const GroupMod = await dsh.load("@deepseek-ai/cordis-plugin-group");
    const { LlmAdapter, createUserMessage } = await dsh.load("@deepseek-ai/dsh-llm");
    const { installModelSelection } = await dsh.load("@deepseek-ai/dsh-agent");

    const tempRoot = mkdtempSync(join(tmpdir(), "litemem-std-e2e-"));
    const workDir = join(tempRoot, "repo");
    const roDir = join(tempRoot, "readonly");
    const sessionsRoot = join(tempRoot, "sessions");
    const storagesRoot = join(tempRoot, "storages");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(roDir, { recursive: true });
    mkdirSync(sessionsRoot, { recursive: true });
    mkdirSync(storagesRoot, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: workDir });
    writeFileSync(join(workDir, "hello.txt"), "Standard preset workspace content 42\n", "utf8");

    const store = new MemoryStore({ config: { dbPath: ":memory:", embedding: { enabled: false } } });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    const ctx = new Context();

    t.after(async () => {
      await ctx.fiber.dispose();
      await server.close();
      store.close();
      rmSync(tempRoot, { recursive: true, force: true });
    });

    await ctx.plugin(LoaderMod.default ?? LoaderMod);
    ctx.loader.builtins.group = GroupMod.default ?? GroupMod;

    const hostPlugins: Array<[string, Record<string, unknown>?]> = [
      ["@deepseek-ai/cordis-plugin-timer"],
      ["@deepseek-ai/dsh-llm"],
      ["@deepseek-ai/dsh-session-persistence-jsonl", { root: sessionsRoot }],
      ["@deepseek-ai/dsh-session-data-persisted"],
      ["@deepseek-ai/dsh-session-store"],
      ["@deepseek-ai/dsh-session-projection"],
      ["@deepseek-ai/dsh-storage"],
      ["@deepseek-ai/dsh-storage-json", { root: storagesRoot }],
      ["@deepseek-ai/dsh-storage-domain", { backend: "json" }],
      ["@deepseek-ai/dsh-working-directory"],
      ["@deepseek-ai/dsh-working-directory-context"],
      ["@deepseek-ai/dsh-system-prompt", { personaPrefix: "" }],
      ["@deepseek-ai/dsh-tools"],
      ["@deepseek-ai/dsh-tool-registry-native"],
      ["@deepseek-ai/dsh-agent"],
      ["@deepseek-ai/dsh-agent-loop"],
      ["@deepseek-ai/dsh-agent-default-model", { provider: "mock", model: "std-model" }],
      ["@deepseek-ai/dsh-jobs-local"],
      ["@deepseek-ai/dsh-subprocess-local"],
      ["@deepseek-ai/dsh-sandbox-local"],
      ["@deepseek-ai/dsh-sandbox-policy", { mode: "danger-full-access", workspaceRoot: workDir }],
      ["@deepseek-ai/dsh-bash-sandbox", { timeoutMs: 30000 }],
      ["@deepseek-ai/dsh-user-approval", { policy: "never" }],
      ["@deepseek-ai/dsh-shell-env"],
      ["@deepseek-ai/dsh-fs-sandbox"],
      ["@deepseek-ai/dsh-skill"],
      ["@deepseek-ai/dsh-upstream-skills"],
      ["@deepseek-ai/dsh-commands"],
      ["@deepseek-ai/dsh-goal"],
      ["@deepseek-ai/dsh-goal-round-driver"],
      ["@deepseek-ai/dsh-token-meter"],
      ["@deepseek-ai/dsh-subagent"],
      ["@deepseek-ai/dsh-subagent-spawn-in-process", { providerName: "spawn" }],
      ["@deepseek-ai/dsh-subagent-fork-in-process", { providerName: "fork" }],
      ["@deepseek-ai/dsh-agent-team", { maxTasks: 32 }],
      ["@deepseek-ai/dsh-tool-agent-team"],
      ["@deepseek-ai/dsh-user-questions"],
      ["@deepseek-ai/dsh-web", { fetchProvider: "http" }],
      ["@deepseek-ai/dsh-web-fetch-http"],
      ["@deepseek-ai/dsh-schedule"],
      ["@deepseek-ai/dsh-cordis-host-runner"],
      ["@deepseek-ai/dsh-office-kit", { outputDirectory: join(tempRoot, "office") }],
      ["@deepseek-ai/dsh-agent-preset-registry", { default: "standard", selectedDefault: "standard" }],
    ];
    for (const [pkg, cfg] of hostPlugins) {
      const mod = await dsh.load(pkg);
      await ctx.plugin(mod.default ?? mod, cfg);
    }

    // Mount the REAL standard.patch.yml from @deepseek-ai/dsh-web-app!
    const webAppPkgPath = dsh.resolve("@deepseek-ai/dsh-web-app/package.json");
    const stdPatchPath = join(dirname(webAppPkgPath), "presets/standard.patch.yml");
    const parsedPatches = IncludeMod.parseEntryYaml(readFileSync(stdPatchPath, "utf8"));
    const stdRow = parsedPatches[0].insert[0];
    const AgentPresetMod = await dsh.load("@deepseek-ai/dsh-agent-preset");
    const presetCtx = ctx.extend({ baseUrl: pathToFileURL(stdPatchPath).href });
    await presetCtx.plugin(AgentPresetMod.default ?? AgentPresetMod, stdRow.config);

    // Capture LiteMem's registered HTTP fetch routes via a DSH connection service stub
    const fetchRoutes = new Map<string, { fetch(request: Request): Promise<Response> | Response }>();
    ctx.provide("connection", {
      fetch: {
        register(route: { path: string; fetch(request: Request): Promise<Response> | Response }) {
          fetchRoutes.set(route.path, route);
          return () => {
            fetchRoutes.delete(route.path);
          };
        },
      },
    });

    liteMem.apply(ctx, {
      baseUrl: server.url,
      readOnlyDirectories: [roDir],
      recallMode: "session_gate",
      readWatcherStepInterval: 1,
      enableReminder: true,
      reminderMaxContinuations: 2,
      writeThrottleUserTurns: 100,
      enableSessionSearch: true,
      sessionsDir: sessionsRoot,
      sessionSearchDbPath: join(tempRoot, "session-search.sqlite"),
      enableAutoConsolidation: false,
      activityStorePath: null,
    });

    // 1. Verify preset health & zero leaked services
    const roster: Array<{ id: string; broken?: string }> = await ctx.agentPresets.list();
    const stdEntry = roster.find((p) => p.id === "standard");
    assert.ok(stdEntry, "standard preset must be registered");
    assert.equal(stdEntry.broken, undefined, `standard preset must mount cleanly: ${stdEntry.broken}`);
    const inspections: Array<{ id: string; leakedServices: string[] }> = ctx.agentPresets.inspectCompositions();
    const stdInsp = inspections.find((i) => i.id === "standard");
    assert.ok(stdInsp && stdInsp.leakedServices.length === 0, "standard preset must have zero leaked services");

    // Seed LiteMem store
    const repoScope = liteMem.resolveRepoScope(workDir);
    const pref = (await store.create({
      kind: "preference",
      scope: "global",
      title: "Always verify build before done",
      content: "Run verification check and cite exact workspace file paths before finishing.",
      pinned: true,
      origin: "user",
    })).memory!;
    const fact = (await store.create({
      kind: "fact",
      scope: repoScope,
      title: "Standard preset release flag",
      content: "The release flag in this workspace is RELEASE_FLAG_STD_99.",
      keywords: "release flag standard preset workspace",
      origin: "agent",
    })).memory!;
    const fact2 = (await store.create({
      kind: "experience",
      scope: repoScope,
      title: "Subagent delegation verification pattern",
      content: "When delegating a subagent under standard preset, verify read-only isolation.",
      keywords: "delegate subagent release flag isolation standard preset",
      origin: "agent",
    })).memory!;
    const skillBody =
      "# Deployment SOP\n\n## Step 1\nVerify hello.txt exists.\n\n## Step 2\n" +
      "Detailed SOP instructions. ".repeat(60);
    const skill = (await store.create({
      kind: "skill",
      scope: repoScope,
      title: "Workspace deployment SOP",
      applies_when: "Deploying or checking workspace release files",
      content: skillBody,
      keywords: "deploy deployment release hello.txt sop",
      origin: "agent",
    })).memory!;

    const requests: DshGenerateOptions[] = [];
    const frames: Array<{ sessionId: string; chunk?: DshStreamChunk }> = [];
    let mainStepCount = 0;
    let reminderCount = 0;
    let recallGateCount = 0;
    let watcherCount = 0;
    let writerCount = 0;
    let compactionCount = 0;
    const subagentSteps = new Map<string, number>();

    class ScriptedLlm extends LlmAdapter {
      async *stream(options: DshGenerateOptions) {
        requests.push(options);
        const purpose = options.purpose;

        if (purpose === "litemem-recall-gate") {
          recallGateCount++;
          const lastMsg = options.messages.at(-1);
          const lastText = lastMsg ? liteMem.messageText(lastMsg) : "";
          if (lastText.includes(fact.id)) {
            yield* textReply(JSON.stringify({ selected_ids: [fact.id] }));
          } else if (lastText.includes(fact2.id)) {
            yield* textReply(JSON.stringify({ selected_ids: [fact2.id] }));
          } else {
            yield* textReply(JSON.stringify({ selected_ids: [] }));
          }
          return;
        }

        if (purpose === "litemem-fork-read-watcher") {
          watcherCount++;
          yield* textReply(JSON.stringify({ selected_ids: [skill.id] }));
          return;
        }

        if (purpose === "litemem-fork-reminder") {
          reminderCount++;
          if (reminderCount === 1) {
            yield* toolCallsReply([
              {
                id: "rev_1",
                name: "submit_reply_review",
                args: { decision: "continue", hint: "Cite hello.txt content and RELEASE_FLAG_STD_99." },
              },
            ]);
          } else {
            yield* toolCallsReply([
              {
                id: `rev_${reminderCount}`,
                name: "submit_reply_review",
                args: { decision: "pass", hint: null },
              },
            ]);
          }
          return;
        }

        if (purpose === "litemem-fork-write-extractor") {
          writerCount++;
          if (writerCount === 1) {
            yield* toolCallsReply([
              {
                id: "we_create_1",
                name: "memory_create",
                args: {
                  kind: "fact",
                  scope: repoScope,
                  title: "Extracted under standard preset",
                  content: "Verified hello.txt contains Standard preset workspace content 42 under standard preset.",
                  keywords: "standard preset hello.txt verified",
                  origin: "agent",
                },
              },
            ]);
          } else {
            yield* textReply("Extraction complete.");
          }
          return;
        }

        if (purpose === "compaction") {
          compactionCount++;
          yield* textReply("Summary: Checked hello.txt (content 42) and RELEASE_FLAG_STD_99 under standard preset.");
          return;
        }

        if (purpose?.startsWith("litemem-shadow")) {
          if (purpose.includes("recall")) {
            yield* textReply(JSON.stringify({ selected_ids: [fact.id] }));
          } else if (purpose.includes("watch")) {
            yield* textReply(JSON.stringify({ selected_ids: [] }));
          } else {
            yield* textReply("Shadow done.");
          }
          return;
        }

        // Subagents (both `subagent` spawn and `subagent_fork` fork)
        if (
          options.sessionId &&
          options.sessionId !== "std-main" &&
          options.sessionId !== "std-shadow" &&
          options.sessionId !== "std-ro"
        ) {
          const step = (subagentSteps.get(options.sessionId) ?? 0) + 1;
          subagentSteps.set(options.sessionId, step);
          if (step === 1) {
            yield* toolCallsReply([
              { id: `sub_s_${options.sessionId}`, name: "memory_search", args: { query: "RELEASE_FLAG_STD_99" } },
              { id: `sub_t_${options.sessionId}`, name: "trigger_memory_update", args: {} },
            ]);
          } else {
            yield* textReply("Subagent finished read-only check.");
          }
          return;
        }

        if (options.sessionId === "std-main") {
          mainStepCount++;
          if (mainStepCount === 1) {
            yield* toolCallsReply([
              { id: "tc_read", name: "read", args: { file_path: join(workDir, "hello.txt") } },
              { id: "tc_ms", name: "memory_search", args: { query: "deployment SOP" } },
              { id: "tc_deny_create", name: "memory_create", args: { kind: "fact", title: "illegal", content: "illegal" } },
              { id: "tc_deny_rev", name: "submit_reply_review", args: { decision: "pass", hint: null } },
            ]);
          } else if (mainStepCount === 2) {
            yield* textReply("UNREVIEWED-STD-DRAFT");
          } else if (mainStepCount === 3) {
            yield* toolCallsReply([
              { id: "tc_mg", name: "memory_get", args: { id: skill.id } },
              { id: "tc_trig", name: "trigger_memory_update", args: {} },
            ]);
          } else if (mainStepCount === 4) {
            yield* textReply("Verified hello.txt (Standard preset workspace content 42) and RELEASE_FLAG_STD_99.");
          } else if (mainStepCount === 5) {
            // Delegate BOTH spawn (`subagent`) and fork (`subagent_fork`) under standard preset!
            yield* toolCallsReply([
              {
                id: "tc_sub_spawn",
                name: "subagent",
                args: {
                  description: "Spawned memory check",
                  prompt: "Search memory for RELEASE_FLAG_STD_99 and try trigger_memory_update",
                },
              },
              {
                id: "tc_sub_fork",
                name: "subagent_fork",
                args: {
                  description: "Forked memory check",
                  prompt: "Search memory for RELEASE_FLAG_STD_99 and try trigger_memory_update",
                },
              },
            ]);
          } else {
            yield* textReply("Standard preset turn complete.");
          }
          return;
        }

        if (options.sessionId === "std-shadow") {
          yield* textReply("Shadow preset reply ok.");
          return;
        }

        if (options.sessionId === "std-ro") {
          const roStep = requests.filter((r) => r.sessionId === "std-ro" && !r.purpose).length;
          if (roStep === 1 || roStep === 3) {
            yield* toolCallsReply([{ id: `ro_trig_${roStep}`, name: "trigger_memory_update", args: {} }]);
          } else {
            yield* textReply(`RO turn done (${roStep})`);
          }
          return;
        }

        yield* textReply("Fallback reply");
      }
    }

    ctx.llm.registerAdapter(["mock"], new ScriptedLlm());
    ctx.on("agent/assistant-stream", ({ agent, frame }: { agent: { id: string }; frame: { chunk?: DshStreamChunk } }) => {
      frames.push({ sessionId: agent.id, chunk: frame.chunk });
    });

    // 2. Create Main Agent composed with REAL `standard` preset
    const { agent, dispose } = await ctx.agents.create({
      sessionId: "std-main",
      agentOptions: { provider: "mock", model: "std-model" },
      meta: { cwd: workDir, agentPreset: "standard" },
      setup: async (agentCtx: unknown) => {
        installModelSelection(agentCtx);
        await ctx.agentPresets.mount(agentCtx, "standard");
      },
    });

    const hostToolNames: string[] = ctx.tools.getAll().map((tool: { name: string }) => tool.name);
    const stdAgentToolNames: string[] = ctx.tools.getAll(agent).map((tool: { name: string }) => tool.name);
    assert.ok(stdAgentToolNames.length > hostToolNames.length, "standard preset must add scoped tools beyond host tools");
    for (const toolName of [...LITEMEM_TOOL_NAMES, "bash", "read", "write", "edit", "todo_write", "subagent", "subagent_fork", "skill", "web_search"]) {
      assert.ok(stdAgentToolNames.includes(toolName), `Expected ${toolName} in standard preset agent tools`);
    }

    // 3. Turn 1: Bootstrap + Recall Gate + dsh-time-context + Single-Writer + native `read` + Reminder + Write Extractor
    agent.followup(
      createUserMessage({
        source: { kind: "user" },
        content: [{ type: "text", text: "Check the standard preset release flag and deployment SOP in this repo." }],
      }),
    );
    await agent.whenIdle();

    const t1MainReqs = requests.filter((r) => r.sessionId === "std-main" && !r.purpose);
    assert.equal(t1MainReqs.length, 4, `Expected 4 main steps in Turn 1, got ${t1MainReqs.length}`);
    const t1ToolNames = (t1MainReqs[0]!.tools ?? []).map((tool) => tool.name);
    const expectedDshOrder = [...stdAgentToolNames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(
      t1ToolNames,
      expectedDshOrder,
      "LLM request must carry standard preset + LiteMem tools in exact DSH code-unit order",
    );

    const req1Text = t1MainReqs[0]!.messages.map((m) => liteMem.messageText(m)).join("\n");
    assert.ok(req1Text.includes("<litemem-bootstrap"), "Bootstrap missing on Turn 1");
    assert.ok(req1Text.includes(pref.content), "Pinned preference missing");
    assert.ok(req1Text.includes('<litemem-recall source="recall">'), "Turn-1 Recall Gate injection missing");
    assert.ok(req1Text.includes(fact.content), "Recalled fact missing");
    assert.ok(req1Text.includes("Time sampled while preparing turn 1"), "dsh-time-context should run in standard preset");
    assert.equal(recallGateCount, 1, "dsh-time-context must not trigger extra Recall Gate calls");

    const t1Events: DshSessionEvent[] = agent.session.snapshotEvents();
    const byCallId = new Map<string, { text: string; isError: boolean }>();
    for (const ev of t1Events) {
      if (ev.type !== "tool/result") continue;
      const msg = ev.data?.["message"] as DshMessage | undefined;
      const cid = msg?.callId ?? msg?.toolCallId ?? (ev.data?.["callId"] as string | undefined);
      if (cid && msg) {
        byCallId.set(cid, { text: liteMem.messageText(msg), isError: Boolean(msg.isError) });
      }
    }
    assert.ok(byCallId.get("tc_read")?.text.includes("Standard preset workspace content 42"));
    assert.equal(byCallId.get("tc_read")?.isError, false);
    assert.ok(byCallId.get("tc_ms")?.text.includes(skill.id));
    assert.equal(byCallId.get("tc_deny_create")?.isError, true, "memory_create must be denied in Main Agent");
    assert.equal(byCallId.get("tc_deny_rev")?.isError, true, "submit_reply_review must be denied in Main Agent");
    assert.ok(byCallId.get("tc_mg")?.text.includes("Detailed SOP instructions"));
    assert.equal(byCallId.get("tc_trig")?.isError, false);

    // Reminder prefix parity & draft withholding
    const reminderReqs = requests.filter((r) => r.purpose === "litemem-fork-reminder");
    assert.equal(reminderReqs.length, 2);
    assert.deepEqual(reminderReqs[0]!.messages.slice(0, t1MainReqs[1]!.messages.length), t1MainReqs[1]!.messages);
    assert.deepEqual((reminderReqs[0]!.tools ?? []).map((tool) => tool.name), t1ToolNames);
    assert.ok(!JSON.stringify(frames.filter((f) => f.sessionId === "std-main")).includes("UNREVIEWED-STD-DRAFT"));
    assert.ok(!JSON.stringify(agent.session.deriveMessages()).includes("UNREVIEWED-STD-DRAFT"));
    assert.ok(watcherCount >= 1, "Read Watcher should run during multi-step Turn 1");

    // Wait for async Write Extractor triggered by trigger_memory_update
    const weDeadline = Date.now() + 3000;
    let extractedFound = false;
    while (Date.now() < weDeadline) {
      const items = (await store.list({ scope: repoScope })).items;
      if (items.some((m) => m.title === "Extracted under standard preset")) {
        extractedFound = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(extractedFound, "Write Extractor must persist extracted memory under standard preset");
    assert.ok(
      agent.session.deriveMessages().some((m: DshMessage) => liteMem.messageText(m).includes("<litemem-checkpoint id=")),
      "Write Extractor pure numbered checkpoint must commit",
    );

    // 4. Turn 2: Fork-branch Recall Gate + BOTH `subagent` (spawn) and `subagent_fork` (fork) read-only isolation
    agent.followup(
      createUserMessage({
        source: { kind: "user" },
        content: [{ type: "text", text: "Now delegate a subagent to check the release flag." }],
      }),
    );
    await agent.whenIdle();
    const subDeadline = Date.now() + 5000;
    while (
      (subagentSteps.size < 2 || [...subagentSteps.values()].some((steps) => steps < 2)) &&
      Date.now() < subDeadline
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }
    await agent.whenIdle();

    const recallReqs = requests.filter((r) => r.purpose === "litemem-recall-gate");
    assert.equal(recallReqs.length, 2, "Turn 2 Recall Gate should run for unsurfaced experience");
    assert.equal((recallReqs[1]!.tools ?? []).length, t1ToolNames.length, "Turn 2 Recall Gate must fork with all standard tools");
    assert.equal(subagentSteps.size, 2, "Both subagent (spawn) and subagent_fork must execute");
    for (const sid of subagentSteps.keys()) {
      assert.equal(
        requests.filter((r) => r.sessionId === sid && r.purpose === "litemem-fork-reminder").length,
        0,
        `Subagent ${sid} must not run Reminder`,
      );
      assert.equal(
        requests.filter((r) => r.sessionId === sid && r.purpose === "litemem-recall-gate").length,
        0,
        `Subagent ${sid} must not run Recall Gate`,
      );
      const subReqs = requests.filter((r) => r.sessionId === sid && !r.purpose);
      assert.equal(subReqs.length, 2);
      const toolMsgs = subReqs[1]!.messages.filter((m) => m.role === "tool");
      const searchRes = toolMsgs.find((m) => (m.callId ?? m.toolCallId) === `sub_s_${sid}`);
      const trigRes = toolMsgs.find((m) => (m.callId ?? m.toolCallId) === `sub_t_${sid}`);
      assert.ok(searchRes && !searchRes.isError && liteMem.messageText(searchRes).includes("RELEASE_FLAG_STD_99"));
      assert.ok(trigRes && trigRes.isError && liteMem.messageText(trigRes).includes("Subagent sessions do not trigger"));
    }

    // 5. Isolated `standard` preset Compaction (`isolate: { compaction: true }`)
    const compactionSvc = ctx.agentPresets.serviceFor(agent, "compaction");
    assert.ok(compactionSvc, "standard preset isolated compaction service must resolve");
    const remindersBeforeCompact = requests.filter((r) => r.purpose === "litemem-fork-reminder").length;
    const compactResult = await compactionSvc.compactNow(agent, new AbortController().signal);
    assert.ok(compactResult && compactResult.shadowedSeqs.length > 0, "Compaction must summarize history");
    assert.equal(compactionCount, 1);
    assert.equal(
      requests.filter((r) => r.purpose === "litemem-fork-reminder").length,
      remindersBeforeCompact,
      "Compaction summarizer must never trigger Reminder",
    );

    agent.followup(
      createUserMessage({
        source: { kind: "user" },
        content: [{ type: "text", text: "Confirm post-compaction state." }],
      }),
    );
    await agent.whenIdle();
    const postCompactMain = requests.filter((r) => r.sessionId === "std-main" && !r.purpose).at(-1)!;
    assert.ok(
      postCompactMain.messages.some((m) => liteMem.messageText(m).includes("<litemem-bootstrap")),
      "Post-compaction re-bootstrap must inject under standard preset",
    );

    // 6. Parallel Shadow mode (Gemini route) under `standard` preset
    const shadowHandle = await ctx.agents.create({
      sessionId: "std-shadow",
      agentOptions: { provider: "mock", model: "gemini-4-neon" },
      meta: { cwd: workDir, agentPreset: "standard" },
      setup: async (agentCtx: unknown) => {
        installModelSelection(agentCtx);
        await ctx.agentPresets.mount(agentCtx, "standard");
      },
    });
    shadowHandle.agent.followup(
      createUserMessage({
        source: { kind: "user" },
        content: [{ type: "text", text: "Check release flag on Gemini under standard preset." }],
      }),
    );
    await shadowHandle.agent.whenIdle();
    const shadowMainReq = requests.find((r) => r.sessionId === "std-shadow" && !r.purpose)!;
    assert.ok(shadowMainReq.messages.some((m) => liteMem.messageText(m).includes("<litemem-bootstrap")));
    assert.ok(shadowMainReq.messages.some((m) => liteMem.messageText(m).includes(fact.content)));
    await shadowHandle.dispose();

    // 7. Read-Only workspace + live PATCH RO->RW toggle under `standard` preset
    const roHandle = await ctx.agents.create({
      sessionId: "std-ro",
      agentOptions: { provider: "mock", model: "std-model" },
      meta: { cwd: roDir, agentPreset: "standard" },
      setup: async (agentCtx: unknown) => {
        installModelSelection(agentCtx);
        await ctx.agentPresets.mount(agentCtx, "standard");
      },
    });
    roHandle.agent.followup(
      createUserMessage({
        source: { kind: "user" },
        content: [{ type: "text", text: "Try saving in readonly workspace." }],
      }),
    );
    await roHandle.agent.whenIdle();
    const roEv1 = roHandle.agent.session.snapshotEvents().find(
      (e: DshSessionEvent) =>
        e.type === "tool/result" &&
        ((e.data?.["message"] as DshMessage | undefined)?.callId ??
          (e.data?.["message"] as DshMessage | undefined)?.toolCallId ??
          e.data?.["callId"]) === "ro_trig_1",
    );
    assert.equal((roEv1?.data?.["message"] as DshMessage | undefined)?.isError, true);

    const activityRoute = fetchRoutes.get(liteMem.LITEMEM_SESSION_ACTIVITY_PATH);
    assert.ok(activityRoute, "LiteMem must register session-activity fetch route");
    const patchRes = await activityRoute.fetch(
      new Request("http://localhost/api/litemem/session-activity?sessionId=std-ro", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ readOnly: false }),
      }),
    );
    assert.equal(patchRes.status, 200);
    const toggled = (await patchRes.json()) as { ok: boolean; readOnly: boolean };
    assert.equal(toggled.ok, true);
    assert.equal(toggled.readOnly, false);

    roHandle.agent.followup(
      createUserMessage({
        source: { kind: "user" },
        content: [{ type: "text", text: "Try saving again after switching to RW." }],
      }),
    );
    await roHandle.agent.whenIdle();
    const roEv2 = roHandle.agent.session.snapshotEvents().find(
      (e: DshSessionEvent) =>
        e.type === "tool/result" &&
        ((e.data?.["message"] as DshMessage | undefined)?.callId ??
          (e.data?.["message"] as DshMessage | undefined)?.toolCallId ??
          e.data?.["callId"]) === "ro_trig_3",
    );
    assert.equal((roEv2?.data?.["message"] as DshMessage | undefined)?.isError, false);
    await roHandle.dispose();

    await dispose();

    // 8. session_search indexing persisted `standard` preset sessions
    const searchIndex = new liteMem.SessionSearchIndex({
      sessionsDir: sessionsRoot,
      dbPath: join(tempRoot, "session-search-verify.sqlite"),
    });
    t.after(async () => {
      await searchIndex.dispose();
    });
    const browseRes = await searchIndex.execute({ limit: 10 });
    assert.equal(browseRes.shape, "browse");
    const stdMainEntry = browseRes.sessions.find((s) => s.session_id === "std-main");
    assert.ok(stdMainEntry, "session_search must index persisted standard preset session");
    assert.equal(stdMainEntry.agent_preset, "standard");
  });
});
