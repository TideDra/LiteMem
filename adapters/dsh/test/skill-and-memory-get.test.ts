import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { startHttpServer, type StartedServer } from "../../../src/server.ts";
import { MemoryStore } from "../../../src/store.ts";
import {
  buildReadWatcherPrompt,
  buildShadowExtractInstruction,
  buildWriteExtractorPrompt,
  createAdapterAssistantMessage,
  createAdapterToolResultMessage,
  createAdapterUserMessage,
  evaluateToolAccess,
  executeLiteMemForkTool,
  extractAlreadySurfacedIds,
  extractSkillHintIds,
  extractSurfacedMemoryIds,
  LiteMemClient,
  LiteMemDshAdapter,
  MAX_WATCHER_FULL_SKILLS,
  messageText,
  MS_PER_DAY,
  renderBootstrapBlock,
  renderMemoryVerbatim,
  renderRecallBlock,
  runForkReadWatcher,
  SHADOW_FOUR_TOOL_SCHEMAS,
  SHADOW_SYSTEM_PROMPT,
  UNIFIED_FIVE_TOOL_SCHEMAS,
  type DshAgentLike,
  type DshContextLike,
  type DshGenerateOptions,
  type DshLlmLike,
  type DshMessage,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshPreToolDecision,
  type DshSessionEvent,
  type DshSessionLike,
  type DshStreamChunk,
  type DshToolDefinition,
  type DshToolExecution,
  type DshToolSchema,
} from "../index.ts";

class SkillTestSession implements DshSessionLike {
  readonly id: string;
  readonly header: { cwd: string; origin?: string };
  seq = 0;
  private messages: DshMessage[] = [];

  constructor(id: string, cwd: string, origin?: string) {
    this.id = id;
    this.header = { cwd, ...(origin ? { origin } : {}) };
  }

  deriveMessages(): readonly DshMessage[] {
    return this.messages;
  }

  push(msg: DshMessage): void {
    this.messages = [...this.messages, msg];
    this.seq++;
  }

  replaceMessages(msgs: DshMessage[]): void {
    this.messages = [...msgs];
    this.seq++;
  }
}

class SkillTestHost {
  readonly registeredTools = new Map<string, DshToolDefinition>();
  private readonly listeners = new Map<string, Array<(...args: any[]) => any>>();
  llmHandler: (options: DshGenerateOptions) => AsyncIterable<DshStreamChunk> = async function* () {
    yield { type: "text-delta", index: 0, text: '{"selected_ids":[]}' };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  readonly llmCalls: DshGenerateOptions[] = [];

  readonly llm: DshLlmLike = {
    stream: (options: DshGenerateOptions) => {
      this.llmCalls.push(options);
      return this.llmHandler(options);
    },
  };

  readonly ctx: DshContextLike = {
    tools: {
      register: (tool: DshToolDefinition) => {
        this.registeredTools.set(tool.name, tool);
        return () => {
          this.registeredTools.delete(tool.name);
        };
      },
      getAll: () => [...this.registeredTools.values()],
    },
    llm: this.llm,
    on: (event: string, listener: (...args: any[]) => any, opts?: { prepend?: boolean }) => {
      const list = this.listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(listener);
      else list.push(listener);
      this.listeners.set(event, list);
      return () => {
        const cur = this.listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
  };

  async runPreExecute(exec: DshToolExecution): Promise<DshPreToolDecision> {
    const chain = this.listeners.get("tools/pre-execute") ?? [];
    let idx = 0;
    const next = async (): Promise<DshPreToolDecision> => {
      const fn = chain[idx++];
      if (!fn) return { kind: "allow" };
      return fn(exec, next);
    };
    return next();
  }

  async runPreStep(payload: DshPreStepPayload): Promise<DshPreStepDecision> {
    const chain = this.listeners.get("agent/pre-step") ?? [];
    let idx = 0;
    const next = async (): Promise<DshPreStepDecision> => {
      const fn = chain[idx++];
      if (!fn) return { kind: "enter", messages: payload.messages };
      return fn(payload, next);
    };
    return next();
  }

  emitSessionEvent(session: DshSessionLike, event: DshSessionEvent): void {
    for (const fn of this.listeners.get("session/event") ?? []) {
      fn(session, event);
    }
  }
}

function makeAgent(host: SkillTestHost, session: SkillTestSession): DshAgentLike {
  return {
    id: `agent-${session.id}`,
    status: "running",
    session,
    ctx: host.ctx,
    options: { provider: "github-copilot-live", model: "gpt-6.3-astra", reasoningEffort: "high" },
    model: {
      current: () => ({
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      }),
    },
    inject(msg: DshMessage) {
      session.push(msg);
    },
  };
}

function makeHuman(id: string, text: string): DshMessage {
  return {
    id,
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "user" },
  };
}

describe("Stage 2: kind='skill', memory_get, Read Watcher hydration, separated dedup, and prompts", () => {
  let tmpDir: string;
  let store: MemoryStore;
  let srv: StartedServer;
  let client: LiteMemClient;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-stage2-skill-"));
    store = new MemoryStore({
      config: { dbPath: path.join(tmpDir, "litemem.db"), embedding: { enabled: false } },
    });
    srv = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    client = new LiteMemClient({ baseUrl: srv.url, timeoutMs: 5_000 });
  });

  after(async () => {
    await srv.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1. Registers global read-only memory_get across Main, Subagent, Temp Workspace, Read Watcher, and Write Extractor", async () => {
    const longSop = [
      "# Kubernetes Canary Cutover SOP",
      "Standard operating procedure for shifting production traffic safely.",
      "",
      "## Step 1: Verify Metrics",
      "Check Prometheus p99 latency < 80ms and error rate < 0.1% for 10 minutes before promoting canary weights.",
      "",
      "## Step 2: Shift Weight",
      "Run `kubectl argo rollouts promote api-gateway --namespace prod` and monitor rollout status until healthy.",
    ].join("\n");
    assert.ok(longSop.length > 320);

    const created = await store.create({
      kind: "skill",
      scope: "global",
      pinned: true,
      origin: "user",
      title: "Kubernetes Canary Cutover SOP",
      applies_when: "promoting kubernetes canary rollouts",
      keywords: "kubernetes canary argo rollouts cutover",
      content: longSop,
      force: true,
    });
    const skillId = created.memory!.id;

    // Role matrix: memory_get allowed across all 3 roles
    assert.equal(evaluateToolAccess("main", "memory_get").allowed, true);
    assert.equal(evaluateToolAccess("fork_read_watcher", "memory_get").allowed, true);
    assert.equal(evaluateToolAccess("fork_write_extractor", "memory_get").allowed, true);

    // Unified & Shadow schemas both include memory_get and "skill" in kind enums
    assert.ok(UNIFIED_FIVE_TOOL_SCHEMAS.some((t) => t.name === "memory_get"));
    assert.ok(SHADOW_FOUR_TOOL_SCHEMAS.some((t) => t.name === "memory_get"));
    for (const toolName of ["memory_create", "memory_update"] as const) {
      const schema = UNIFIED_FIVE_TOOL_SCHEMAS.find((t) => t.name === toolName)!;
      const kindEnum = (schema.parameters["properties"] as Record<string, { enum?: string[] }>)["kind"]
        ?.enum;
      assert.deepEqual(kindEnum, ["preference", "experience", "fact", "skill"]);
    }

    const readOnlyDir = path.join(tmpDir, "temp-workspaces");
    fs.mkdirSync(path.join(readOnlyDir, "scratch-1"), { recursive: true });

    const host = new SkillTestHost();
    const adapter = new LiteMemDshAdapter(
      host.ctx,
      {
        baseUrl: srv.url,
        readOnlyDirectories: [readOnlyDir],
        idleFlushMs: 0,
      },
      client,
    );
    adapter.mount();

    try {
      const getTool = host.registeredTools.get("memory_get")!;
      assert.ok(getTool, "memory_get tool must be registered");

      // Main session
      const mainSess = new SkillTestSession("sess-main-get", tmpDir);
      const mainAgent = makeAgent(host, mainSess);
      assert.equal(
        (await host.runPreExecute({ name: "memory_get", arguments: { id: skillId }, agent: mainAgent }))
          .kind,
        "allow",
      );
      const mainRes = (await getTool.execute({ id: skillId }, { agent: mainAgent })) as {
        found: boolean;
        memory: { id: string; content: string };
      };
      assert.equal(mainRes.found, true);
      assert.equal(mainRes.memory.content, longSop);

      // Missing ID returns { found: false, memory: null }
      const missingRes = (await getTool.execute({ id: "missing_id_xyz" }, { agent: mainAgent })) as {
        found: boolean;
        memory: unknown;
      };
      assert.equal(missingRes.found, false);
      assert.equal(missingRes.memory, null);

      // Subagent session: allowed to call memory_get (read-only), denied trigger_memory_update
      const subSess = new SkillTestSession("sess-sub-get", tmpDir, "subagent");
      const subAgent = makeAgent(host, subSess);
      assert.equal(
        (await host.runPreExecute({ name: "memory_get", arguments: { id: skillId }, agent: subAgent }))
          .kind,
        "allow",
      );
      const subRes = (await getTool.execute({ id: skillId }, { agent: subAgent })) as {
        found: boolean;
        memory: { content: string };
      };
      assert.equal(subRes.found, true);
      assert.equal(subRes.memory.content, longSop);

      // Temp workspace (read-only session): allowed to call memory_get, denied trigger_memory_update
      const roSess = new SkillTestSession("sess-ro-get", path.join(readOnlyDir, "scratch-1"));
      const roAgent = makeAgent(host, roSess);
      assert.equal(
        (await host.runPreExecute({ name: "memory_get", arguments: { id: skillId }, agent: roAgent }))
          .kind,
        "allow",
      );
      const roRes = (await getTool.execute({ id: skillId }, { agent: roAgent })) as {
        found: boolean;
        memory: { content: string };
      };
      assert.equal(roRes.found, true);
      assert.equal(roRes.memory.content, longSop);

      // Fork Read Watcher & Fork Write Extractor execution via executeLiteMemForkTool
      for (const role of ["fork_read_watcher", "fork_write_extractor"] as const) {
        const forkGet = await executeLiteMemForkTool({
          role,
          toolName: "memory_get",
          args: { id: skillId },
          client,
          defaultScope: "global",
          sessionId: "sess-fork-get",
        });
        assert.equal(forkGet.ok, true);
        if (forkGet.ok) {
          const val = forkGet.value as { found: boolean; memory: { content: string } };
          assert.equal(val.found, true);
          assert.equal(val.memory.content, longSop);
        }
      }
    } finally {
      await adapter.dispose();
    }
  });

  it("2. Renders [skill] (id=...) in bootstrap, <litemem-skill-summary> in Fast Recall, and full untruncated <litemem-memory kind='skill'> (no staleness warning) in Read Watcher with max 2 full skills cap", async () => {
    const makeLongSop = (tag: string) =>
      [
        `# ${tag} Runbook`,
        `Complete operator runbook for ${tag} procedure with exact commands and safety checks.`,
        "",
        "## Prechecks",
        `Validate ${tag} cluster health, quorum state, replication lag, active lease holders, disk headroom, and backup checksums before mutating any state on primary or replica nodes.`,
        "Confirm zero in-flight schema migrations and notify the on-call channel before starting the maintenance window.",
        "",
        "## Execution",
        `Run \`ops-cli apply --target=${tag} --verify-strict --timeout=300s\` and verify exit code 0 across every shard.`,
      ].join("\n");

    const sk1 = await store.create({
      kind: "skill",
      scope: "repo:/work/ops",
      pinned: true,
      origin: "user",
      title: "Shard Rebalance Runbook",
      applies_when: "rebalancing ops shards",
      keywords: "ops shard rebalance runbook quorum",
      content: makeLongSop("shard-rebalance"),
      force: true,
    });
    const sk2 = await store.create({
      kind: "skill",
      scope: "repo:/work/ops",
      pinned: false,
      origin: "user",
      title: "Snapshot Restore Runbook",
      applies_when: "restoring ops snapshots",
      keywords: "ops snapshot restore runbook quorum",
      content: makeLongSop("snapshot-restore"),
      force: true,
    });
    const sk3 = await store.create({
      kind: "skill",
      scope: "repo:/work/ops",
      pinned: false,
      origin: "user",
      title: "Key Rotation Runbook",
      applies_when: "rotating ops keys",
      keywords: "ops key rotation runbook quorum",
      content: makeLongSop("key-rotation"),
      force: true,
    });
    const exp1 = await store.create({
      kind: "experience",
      scope: "repo:/work/ops",
      title: "Ops shard quorum port gotcha",
      applies_when: "running ops quorum commands",
      keywords: "ops shard quorum port runbook",
      content: "Pass --quorum-port=9091 explicitly when running ops-cli from jump hosts.",
      force: true,
    });

    // 2a. Bootstrap title_map renders `[skill] (id=...)` and documents memory_get(id)
    const boot = store.bootstrap({ scope: "repo:/work/ops" });
    const bootXml = renderBootstrapBlock(boot, Date.now())!;
    assert.ok(bootXml.includes("memory_get(id)"));
    assert.ok(bootXml.includes(`- [skill] (id=${sk1.memory!.id}`));
    assert.ok(!bootXml.includes(sk1.memory!.content), "Bootstrap must NEVER inject skill full body");

    // 2b. renderMemoryVerbatim on skill NEVER adds staleness warning even when 10 days old
    const tenDaysLater = Date.now() + 10 * MS_PER_DAY;
    const skillFullXml = renderMemoryVerbatim(sk1.memory!, tenDaysLater);
    assert.ok(skillFullXml.includes(`<litemem-memory id="${sk1.memory!.id}" kind="skill"`));
    assert.ok(skillFullXml.includes('content_mode="full"'));
    assert.ok(skillFullXml.includes(sk1.memory!.content));
    assert.ok(!skillFullXml.includes("Staleness notice"), "Skill must NEVER receive staleness warning");

    // 2c. Fast Recall renders <litemem-skill-summary> (NOT full body)
    const searchRes = await store.search({
      query: "ops shard rebalance runbook",
      scope: "repo:/work/ops",
      kinds: ["skill"],
    });
    const recallXml = renderRecallBlock(searchRes.results, "recall", Date.now())!;
    assert.ok(recallXml.includes(`<litemem-skill-summary id="${sk1.memory!.id}"`));
    assert.ok(recallXml.includes(`Call memory_get("${sk1.memory!.id}") to load full skill instructions.`));
    assert.ok(!recallXml.includes("--verify-strict"), "Fast recall must NOT dump full skill tail");

    // 2d. Read Watcher selects 3 summary skills + 1 normal experience -> hydrates full bodies,
    // caps full skills at MAX_WATCHER_FULL_SKILLS (2), AND still includes the normal small experience!
    assert.equal(MAX_WATCHER_FULL_SKILLS, 2);
    let round = 0;
    const watcherLlm: DshLlmLike = {
      async *stream() {
        round++;
        if (round === 1) {
          yield {
            type: "tool-call-delta",
            index: 0,
            id: "w-tc-1",
            name: "memory_search",
            argumentsDelta: JSON.stringify({ query: "ops runbook quorum", limit: 10 }),
          };
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "w-tc-1",
              name: "memory_search",
              arguments: JSON.stringify({ query: "ops runbook quorum", limit: 10 }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield {
          type: "text-delta",
          index: 0,
          text: JSON.stringify({
            selected_ids: [
              sk1.memory!.id,
              sk2.memory!.id,
              sk3.memory!.id,
              exp1.memory!.id,
            ],
          }),
        };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const watcherRes = await runForkReadWatcher({
      llm: watcherLlm,
      client,
      snapshot: {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        tools: [...UNIFIED_FIVE_TOOL_SCHEMAS] as DshToolSchema[],
        sessionId: "sess-watcher-cap",
      },
      prefixMessages: [makeHuman("u1", "Run ops rebalance and restore")],
      scope: "repo:/work/ops",
      sessionId: "sess-watcher-cap",
      turnEpoch: 1,
      alreadySurfacedIds: [],
      recentSuccessfulTools: [],
      maxRounds: 3,
      maxSelected: 4,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });

    assert.ok(watcherRes, "Read Watcher must return hydrated result");
    assert.deepEqual(watcherRes.selectedIds, [sk1.memory!.id, sk2.memory!.id, exp1.memory!.id]);
    assert.deepEqual(watcherRes.rejectedIds, [sk3.memory!.id]);
    assert.equal(
      watcherRes.memories[0]!.content,
      sk1.memory!.content,
      "Read Watcher must hydrate 100% full untruncated skill body via client.getMemory(id)",
    );
    assert.equal(watcherRes.memories[1]!.content, sk2.memory!.content);
    assert.equal(watcherRes.memories[2]!.id, exp1.memory!.id);
  });

  it("3. Separates fullSurfacedIds vs hintedSkillIds: Recall avoids repeat hints, Watcher upgrades hinted skill to full, Main memory_get race prevents Watcher duplicate, and compaction resets both", async () => {
    const longSop = [
      "# Vault Unseal Procedure",
      "Emergency procedure for unsealing HashiCorp Vault nodes after a host reboot.",
      "",
      "## Step 1: Check Seal Status",
      "Run `vault status -address=https://127.0.0.1:8200` and confirm Seal Threshold = 3.",
      "",
      "## Step 2: Apply Unseal Shares",
      "Run `vault operator unseal <share>` three times with distinct custodian shares and verify Sealed = false.",
    ].join("\n");

    const vaultSkill = await store.create({
      kind: "skill",
      scope: "repo:/work/vault",
      title: "Vault Unseal Procedure",
      applies_when: "unsealing vault nodes after reboot",
      keywords: "vault unseal hashicorp custodian reboot",
      content: longSop,
      force: true,
    });
    const skId = vaultSkill.memory!.id;

    // 3a. Unit check of extractSurfacedMemoryIds separation
    const recallSummaryMsg = createAdapterUserMessage(
      renderRecallBlock(
        (await store.search({ query: "vault unseal hashicorp", scope: "repo:/work/vault" })).results,
        "recall",
      )!,
      "recall",
      { stage: "recall" },
    );
    const afterHint = extractSurfacedMemoryIds([recallSummaryMsg]);
    assert.deepEqual(afterHint.fullSurfacedIds, []);
    assert.deepEqual(afterHint.hintedSkillIds, [skId]);
    assert.deepEqual(extractAlreadySurfacedIds([recallSummaryMsg]), []);
    assert.deepEqual(extractSkillHintIds([recallSummaryMsg]), [skId]);

    // When Main Agent calls memory_get(skId), skId enters fullSurfacedIds!
    const assistantCall = createAdapterAssistantMessage(
      [{ type: "tool-call", id: "mg-1", name: "memory_get", arguments: JSON.stringify({ id: skId }) }],
      "github-copilot-live",
      "gpt-6.3-astra",
    );
    const toolRes = createAdapterToolResultMessage(
      "mg-1",
      JSON.stringify({ found: true, memory: vaultSkill.memory }),
      false,
    );
    const afterGet = extractSurfacedMemoryIds([recallSummaryMsg, assistantCall, toolRes]);
    assert.deepEqual(afterGet.fullSurfacedIds, [skId]);
    assert.deepEqual(afterGet.hintedSkillIds, [skId]);

    // 3b. End-to-end runtime test:
    // Turn 1 Step 1: Fast Recall injects <litemem-skill-summary id="skId">.
    // Turn 2 Step 1: Same prompt -> Fast Recall excludes hintedSkillIds so summary is NOT repeated!
    // Mid-turn: Read Watcher launches with ONLY fullSurfacedIds (does NOT exclude skId!) -> hydrates full skId.
    // Case A (no memory_get): Next pre-step injects full <litemem-memory id="skId" kind="skill" content_mode="full">!
    const host = new SkillTestHost();
    let watcherRound = 0;
    host.llmHandler = async function* (opts) {
      if (opts.purpose === "litemem-recall-gate") {
        yield {
          type: "text-delta",
          index: 0,
          text: JSON.stringify({ selected_ids: [skId] }),
        };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (opts.purpose === "litemem-fork-read-watcher") {
        watcherRound++;
        if (watcherRound % 2 === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: `rw-${watcherRound}`,
              name: "memory_search",
              arguments: JSON.stringify({ query: "vault unseal hashicorp" }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield {
          type: "text-delta",
          index: 0,
          text: JSON.stringify({ selected_ids: [skId] }),
        };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      yield { type: "text-delta", index: 0, text: "ok" };
      yield { type: "finish", reason: { kind: "stop" } };
    };

    const adapter = new LiteMemDshAdapter(
      host.ctx,
      {
        baseUrl: srv.url,
        readWatcherStepInterval: 1,
        idleFlushMs: 0,
        writeThrottleUserTurns: 99,
      },
      client,
    );
    adapter.mount();

    try {
      const sess = new SkillTestSession("sess-sep-dedup", "/work/vault");
      const agent = makeAgent(host, sess);

      // Seed main snapshot for Fork Read Watcher
      const allTools: DshToolSchema[] = host.ctx.tools!.getAll!().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      for await (const _ of host.llm.stream({
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
        messages: [makeHuman("u0", "init")],
        tools: allTools,
        sessionId: sess.id,
      })) {
        // consume
      }

      // Turn 1 Step 1: Fast Recall injects <litemem-skill-summary>
      const u1 = makeHuman("u1", "How do I run vault unseal hashicorp after reboot?");
      const step1 = await host.runPreStep({
        agent,
        messages: [u1],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(step1.kind, "enter");
      assert.equal(step1.messages.length, 2);
      assert.ok(messageText(step1.messages[1]!).includes(`<litemem-skill-summary id="${skId}"`));
      for (const m of step1.messages) sess.push(m);

      // Turn 1 Step 2 (another human prompt asking same thing): Fast Recall MUST NOT repeat skill summary hint!
      const u1b = makeHuman("u1b", "Remind me about vault unseal hashicorp");
      const step1b = await host.runPreStep({
        agent,
        messages: [u1b],
        turn: 1,
        step: 2,
        signal: new AbortController().signal,
      });
      assert.equal(step1b.kind, "enter");
      assert.equal(
        step1b.messages.length,
        1,
        "Fast Recall must NOT repeat an already-hinted skill summary",
      );

      // Trigger Read Watcher via tool/result -> Watcher sees skId is NOT in fullSurfacedIds, hydrates full body!
      host.emitSessionEvent(sess, {
        type: "tool/result",
        seq: 10,
        data: { callId: "t-bash-1", name: "bash" },
      });
      await new Promise((r) => setTimeout(r, 80));

      // Next pre-step consumes pendingWatcherInjection -> injects FULL <litemem-memory kind="skill" content_mode="full">!
      const step2 = await host.runPreStep({
        agent,
        messages: [],
        turn: 1,
        step: 3,
        signal: new AbortController().signal,
      });
      assert.equal(step2.kind, "enter");
      assert.equal(step2.messages.length, 1);
      const watcherText = messageText(step2.messages[0]!);
      assert.ok(watcherText.includes(`<litemem-memory id="${skId}" kind="skill"`));
      assert.ok(watcherText.includes('content_mode="full"'));
      assert.ok(watcherText.includes(longSop));

      // 3c. Race condition test (Turn 2 after compaction resets BOTH fullSurfacedIds & hintedSkillIds):
      sess.replaceMessages([makeHuman("u-post-compact", "Fresh post-compaction context")]);
      assert.deepEqual(extractSurfacedMemoryIds(sess.deriveMessages()), {
        fullSurfacedIds: [],
        hintedSkillIds: [],
      });

      const u2 = makeHuman("u2", "Unseal vault hashicorp custodian");
      const t2s1 = await host.runPreStep({
        agent,
        messages: [u2],
        turn: 2,
        step: 1,
        signal: new AbortController().signal,
      });
      assert.equal(t2s1.kind, "enter");
      assert.equal(t2s1.messages.length, 2, "Compaction reset allows Fast Recall summary hint again");
      for (const m of t2s1.messages) sess.push(m);

      // Trigger Read Watcher -> prepares pendingWatcherInjection with full skId
      host.emitSessionEvent(sess, {
        type: "tool/result",
        seq: 20,
        data: { callId: "t-bash-2", name: "bash" },
      });
      await new Promise((r) => setTimeout(r, 80));

      // BEFORE next pre-step consumes pendingWatcherInjection, Main Agent calls memory_get(skId)!
      sess.push(assistantCall);
      sess.push(toolRes);

      // Next pre-step sees skId in fullSurfacedIds (from memory_get tool result) -> SKIPS Watcher injection!
      const t2s2 = await host.runPreStep({
        agent,
        messages: [],
        turn: 2,
        step: 2,
        signal: new AbortController().signal,
      });
      assert.equal(t2s2.kind, "enter");
      assert.equal(
        t2s2.messages.length,
        0,
        "Watcher pending injection MUST be skipped when Main Agent already called memory_get(id)",
      );
    } finally {
      await adapter.dispose();
    }
  });

  it("4. Documents kind='skill', anti-shrinkage memory_get(id) rule, pinned skill rules, and experience->skill promotion in Fork and Parallel Shadow prompts", () => {
    const forkPrompt = buildWriteExtractorPrompt({
      scope: "repo:/work/demo",
      reason: "explicit_tool",
      cursorFromMessageIndex: 0,
      totalMessages: 6,
      maxRounds: 5,
    });
    const shadowExtractInstr = buildShadowExtractInstruction({
      scope: "repo:/work/demo",
      reason: "explicit_tool",
      cursorFromMessageIndex: 0,
      totalMessages: 6,
      maxRounds: 5,
    });
    const readWatcherPrompt = buildReadWatcherPrompt({
      scope: "repo:/work/demo",
      alreadySurfacedIds: [],
      recentSuccessfulTools: [],
      maxSelected: 3,
      maxRounds: 3,
    });

    for (const [label, prompt] of [
      ["Fork buildWriteExtractorPrompt", forkPrompt],
      ["Parallel Shadow SHADOW_SYSTEM_PROMPT", SHADOW_SYSTEM_PROMPT],
    ] as const) {
      assert.match(prompt, /`skill`:/u, `${label} must document kind='skill'`);
      assert.match(prompt, /ANTI-SHRINKAGE/i, `${label} must include hard anti-shrinkage rule`);
      assert.match(
        prompt,
        /memory_get\(id\)/u,
        `${label} must mandate calling memory_get(id) before updating an existing skill`,
      );
      assert.match(
        prompt,
        /kind: "skill", replaces: \[\.\.\.\]/u,
        `${label} must document promoting/consolidating recurring experiences into a skill via replaces`,
      );
      assert.match(
        prompt,
        /1-line bootstrap title/i,
        `${label} must document pinned skill title-only bootstrap rule`,
      );
    }

    assert.match(shadowExtractInstr, /memory_get\(id\)/u);
    assert.match(readWatcherPrompt, /memory_get/u);
  });

  it("5. Blocker 1 regression: drops deleted and superseded skills during Read Watcher hydration & memory_get (never injecting stale content or falling back to summary)", async () => {
    const makeSop = (tag: string) =>
      [
        `# ${tag} Procedure`,
        `Detailed operational runbook for ${tag} covering preflight validation, execution, and verification.`,
        "",
        "## Preflight",
        `Inspect ${tag} node status, checkpoint WAL files, and confirm zero active write locks before proceeding.`,
        "",
        "## Execution",
        `Run \`cluster-ops --target=${tag} --strict-verify --retries=3\` and confirm exit code 0.`,
      ].join("\n");

    const delSkill = await store.create({
      kind: "skill",
      scope: "repo:/work/stale-watch",
      title: "Deleted Deploy SOP",
      applies_when: "running stale-watch deploy",
      keywords: "stale_watch_race deleted_sop deploy",
      content: makeSop("deleted-deploy-sop"),
      force: true,
    });
    const supOldSkill = await store.create({
      kind: "skill",
      scope: "repo:/work/stale-watch",
      title: "Superseded Deploy SOP",
      applies_when: "running stale-watch deploy",
      keywords: "stale_watch_race superseded_sop deploy",
      content: makeSop("superseded-deploy-sop"),
      force: true,
    });
    const activeReplacement = await store.create({
      kind: "skill",
      scope: "repo:/work/stale-watch",
      title: "Active Replacement SOP",
      applies_when: "running stale-watch deploy",
      keywords: "stale_watch_race active_replacement deploy",
      content: makeSop("active-replacement-sop"),
      force: true,
    });

    const delId = delSkill.memory!.id;
    const supOldId = supOldSkill.memory!.id;
    const activeId = activeReplacement.memory!.id;

    // Reproduce exact race:
    // Round 1: Watcher calls memory_search -> sees delId, supOldId, and activeId as summary hits!
    // Between Round 1 and Round 2: delId is deleted, and supOldId is superseded by activeId!
    // Round 2: Watcher calls memory_get(delId) (testing direct watcher memory_get eviction!) AND then
    // Round 3: Watcher returns selected_ids: [delId, supOldId, activeId] ->
    //   delId MUST be dropped (not injected, no fallback to Round-1 summary),
    //   supOldId MUST be dropped during hydration (status === "superseded", no fallback to Round-1 summary),
    //   ONLY activeId survives with 100% full untruncated content!
    let round = 0;
    const raceLlm: DshLlmLike = {
      async *stream() {
        round++;
        if (round === 1) {
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "race-tc-1",
              name: "memory_search",
              arguments: JSON.stringify({ query: "stale_watch_race deploy", limit: 10 }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        if (round === 2) {
          // Mutate DB AFTER Round-1 search returned summaries, BEFORE Round-2 memory_get & hydration!
          await store.delete({ id: delId, reason: "concurrently deleted" });
          await store.update({
            id: activeId,
            replaces: [supOldId],
            reason: "superseding old sop",
          });

          // Watcher directly calls memory_get on delId (which is now deleted!)
          yield {
            type: "block-end",
            index: 0,
            block: {
              type: "tool-call",
              id: "race-tc-2",
              name: "memory_get",
              arguments: JSON.stringify({ id: delId }),
            },
          };
          yield { type: "finish", reason: { kind: "tool-calls" } };
          return;
        }
        yield {
          type: "text-delta",
          index: 0,
          text: JSON.stringify({ selected_ids: [delId, supOldId, activeId] }),
        };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };

    const watcherRes = await runForkReadWatcher({
      llm: raceLlm,
      client,
      snapshot: {
        provider: "github-copilot-live",
        model: "gpt-6.3-astra",
        tools: [...UNIFIED_FIVE_TOOL_SCHEMAS] as DshToolSchema[],
        sessionId: "sess-stale-watch",
      },
      prefixMessages: [makeHuman("u-stale", "Run stale_watch_race deploy")],
      scope: "repo:/work/stale-watch",
      sessionId: "sess-stale-watch",
      turnEpoch: 1,
      alreadySurfacedIds: [],
      recentSuccessfulTools: [],
      maxRounds: 4,
      maxSelected: 3,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });

    assert.ok(watcherRes);
    assert.deepEqual(
      watcherRes.selectedIds,
      [activeId],
      "Read Watcher MUST drop both deleted and superseded skills and keep only active replacement",
    );
    assert.deepEqual(watcherRes.rejectedIds, [delId, supOldId]);
    assert.equal(watcherRes.memories.length, 1);
    assert.equal(watcherRes.memories[0]!.id, activeId);
    assert.equal(watcherRes.memories[0]!.status, "active");
    assert.equal(watcherRes.memories[0]!.content, activeReplacement.memory!.content);

    // Also verify Main Agent memory_get returns { found: false, status, memory: null } for deleted/superseded
    // and extractSurfacedMemoryIds NEVER treats non-active memory_get payloads as active full-surfaced memories!
    const host = new SkillTestHost();
    const adapter = new LiteMemDshAdapter(host.ctx, { baseUrl: srv.url, idleFlushMs: 0 }, client);
    adapter.mount();
    try {
      const getTool = host.registeredTools.get("memory_get")!;
      const sess = new SkillTestSession("sess-main-nonactive", "/work/stale-watch");
      const agent = makeAgent(host, sess);

      const gotDel = (await getTool.execute({ id: delId }, { agent })) as {
        found: boolean;
        status?: string;
        memory: unknown;
      };
      assert.equal(gotDel.found, false);
      assert.equal(gotDel.status, "deleted");
      assert.equal(gotDel.memory, null);

      const gotSup = (await getTool.execute({ id: supOldId }, { agent })) as {
        found: boolean;
        status?: string;
        superseded_by?: string;
        memory: unknown;
      };
      assert.equal(gotSup.found, false);
      assert.equal(gotSup.status, "superseded");
      assert.equal(gotSup.superseded_by, activeId);
      assert.equal(gotSup.memory, null);

      // Even if a raw deleted memory object appeared in a tool result message, extractSurfacedMemoryIds ignores it
      const syntheticDeletedToolMsg = createAdapterToolResultMessage(
        "mg-del",
        JSON.stringify({
          found: true,
          memory: { ...delSkill.memory!, status: "deleted" },
        }),
        false,
      );
      assert.deepEqual(extractSurfacedMemoryIds([syntheticDeletedToolMsg]).fullSurfacedIds, []);
    } finally {
      await adapter.dispose();
    }
  });
});
