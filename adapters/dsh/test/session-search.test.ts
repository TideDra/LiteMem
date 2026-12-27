import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import zlib from "node:zlib";
import {
  buildCompactionSemanticChunks,
  buildHighlightedSnippet,
  buildTurnSemanticChunks,
  cropMessageAroundMatch,
  denoiseSessionText,
  estimateShadowTextTokens,
  evaluateToolAccess,
  executeLiteMemForkTool,
  isLiteMemToolName,
  LiteMemClient,
  LiteMemClientError,
  LiteMemDshAdapter,
  MAX_COMPACTION_CHUNKS_PER_EVENT,
  MAX_COMPACTION_CHUNKS_PER_SESSION,
  MAX_SEMANTIC_CHUNK_CHARS,
  MIN_SEMANTIC_SIMILARITY,
  redactSecrets,
  resolveAdapterConfig,
  resolveDefaultSessionSearchDbPath,
  resolveDefaultSessionsDir,
  SESSION_SEARCH_SCHEMA_VERSION,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEARCH_TOOL_SCHEMA,
  SessionSearchIndex,
  SHADOW_FOUR_TOOL_SCHEMAS,
  type DshAgentLike,
  type DshContextLike,
  type DshMessage,
  type DshPreToolDecision,
  type DshSessionLike,
  type DshToolDefinition,
  type DshToolExecution,
  type SessionSearchBrowseResponse,
  type SessionSearchDiscoveryResponse,
  type SessionSearchEmbedder,
  type SessionSearchReadResponse,
  type SessionSearchScrollResponse,
} from "../index.ts";

interface FixtureEvent {
  type: string;
  [key: string]: unknown;
}

function writeZstdSessionArchive(
  sessionsRoot: string,
  workspaceSlug: string,
  sessionId: string,
  events: readonly FixtureEvent[],
  mtimeMs?: number,
): string {
  const dir = path.join(sessionsRoot, workspaceSlug, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, "session.v4.jsonl.zstd");
  const jsonl = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
  const compressed = zlib.zstdCompressSync(Buffer.from(jsonl, "utf8"));
  fs.writeFileSync(filePath, compressed);
  if (mtimeMs !== undefined) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(filePath, sec, sec);
  }
  return filePath;
}

function makeSimpleSessionEvents(opts: {
  id: string;
  cwd: string;
  title?: string;
  origin?: string;
  createdAt: number;
  messages: Array<
    | { kind: "user"; text: string; time?: number; sourceKind?: string; turn?: number }
    | {
        kind: "assistant";
        text: string;
        time?: number;
        turn?: number;
        reasoning?: string;
        replayState?: unknown;
      }
    | { kind: "tool_call"; callId: string; name: string; args: string; time?: number; turn?: number }
    | {
        kind: "tool_result";
        callId: string;
        name?: string;
        text: string;
        isError?: boolean;
        time?: number;
        turn?: number;
      }
  >;
}): FixtureEvent[] {
  const events: FixtureEvent[] = [
    {
      type: "session",
      version: 4,
      id: opts.id,
      createdAt: opts.createdAt,
      cwd: opts.cwd,
      ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
      agentPreset: "agy",
    },
  ];
  let seq = 1;
  if (opts.title) {
    events.push({
      type: "session/title",
      seq: seq++,
      time: opts.createdAt + 10,
      data: { title: opts.title },
    });
  }
  let turn = 1;
  for (let i = 0; i < opts.messages.length; i++) {
    const m = opts.messages[i]!;
    const t = m.time ?? opts.createdAt + (i + 1) * 1000;
    const msgTurn = m.turn ?? turn;
    if (m.kind === "user") {
      events.push({ type: "turn/start", seq: seq++, time: t - 5, data: { turn: msgTurn } });
      events.push({
        type: "user/message",
        seq: seq++,
        time: t,
        data: {
          id: `u-${i}`,
          role: "user",
          source: { kind: m.sourceKind ?? "user" },
          content: [{ type: "text", text: m.text }],
        },
      });
      turn = msgTurn + 1;
    } else if (m.kind === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.reasoning) {
        blocks.push({
          type: "reasoning",
          text: m.reasoning,
          thought_signature: "ENCRYPTED_SIG_BLOB_999999",
        });
      }
      blocks.push({ type: "text", text: m.text });
      events.push({
        type: "assistant/message",
        seq: seq++,
        time: t,
        data: {
          turn: msgTurn,
          step: 1,
          ...(m.replayState !== undefined ? { replayState: m.replayState } : {}),
          message: {
            role: "assistant",
            content: blocks,
          },
        },
      });
    } else if (m.kind === "tool_call") {
      events.push({
        type: "tool/call",
        seq: seq++,
        time: t,
        data: {
          turn: msgTurn,
          step: 1,
          callId: m.callId,
          name: m.name,
          arguments: m.args,
        },
      });
    } else if (m.kind === "tool_result") {
      events.push({
        type: "tool/result",
        seq: seq++,
        time: t,
        data: {
          turn: msgTurn,
          step: 1,
          ...(m.name ? { name: m.name } : {}),
          message: {
            role: "tool",
            toolCallId: m.callId,
            source: { kind: "tool", callId: m.callId },
            isError: Boolean(m.isError),
            content: [{ type: "text", text: m.text }],
          },
        },
      });
    }
  }
  return events;
}

class MinimalDshHost {
  readonly registeredTools = new Map<string, DshToolDefinition>();
  readonly listeners = new Map<string, Array<(...args: any[]) => any>>();

  get ctx(): DshContextLike {
    const self = this;
    return {
      tools: {
        register(tool: DshToolDefinition) {
          self.registeredTools.set(tool.name, tool);
          return () => {
            self.registeredTools.delete(tool.name);
          };
        },
        getAll() {
          return [...self.registeredTools.values()];
        },
      },
      on(event: string, listener: (...args: any[]) => any, opts?: { prepend?: boolean }) {
        const list = self.listeners.get(event) ?? [];
        if (opts?.prepend) list.unshift(listener);
        else list.push(listener);
        self.listeners.set(event, list);
        return () => {
          const cur = self.listeners.get(event);
          if (!cur) return;
          const idx = cur.indexOf(listener);
          if (idx !== -1) cur.splice(idx, 1);
        };
      },
    };
  }

  async runPreExecute(exec: DshToolExecution): Promise<DshPreToolDecision> {
    const list = this.listeners.get("tools/pre-execute") ?? [];
    let idx = 0;
    const next = async (): Promise<DshPreToolDecision> => {
      if (idx >= list.length) return { kind: "allow" };
      const fn = list[idx++]!;
      return fn(exec, next);
    };
    return next();
  }
}

describe("DSH session_search isolated FTS5 tool", () => {
  let tmpRoot: string;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "litemem-session-search-"));
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("1. Incremental sync: indexes new, skips unchanged, re-indexes updated, prunes deleted, tolerates corrupt .zstd, and skips subagents until explicit read", async () => {
    const sessionsDir = path.join(tmpRoot, "t1-sessions");
    const dbPath = path.join(tmpRoot, "t1-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const tBase = Date.UTC(2026, 11, 15, 10, 0, 0);
    const mainFile1 = writeZstdSessionArchive(
      sessionsDir,
      "--proj-alpha--",
      "session-alpha-1",
      makeSimpleSessionEvents({
        id: "session-alpha-1",
        cwd: "/work/alpha",
        title: "Alpha Initial Migration",
        createdAt: tBase,
        messages: [
          { kind: "user", text: "Let us configure sqliteWalCheckpoint in alpha" },
          { kind: "assistant", text: "Configured WAL checkpoint successfully." },
        ],
      }),
      tBase + 10_000,
    );

    const mainFile2 = writeZstdSessionArchive(
      sessionsDir,
      "--proj-beta--",
      "session-beta-2",
      makeSimpleSessionEvents({
        id: "session-beta-2",
        cwd: "/work/beta",
        title: "Beta Cleanup",
        createdAt: tBase + 20_000,
        messages: [{ kind: "user", text: "Temporary beta note obsoletedToken123" }],
      }),
      tBase + 30_000,
    );

    // Subagent archive: skipped on default scan, indexed on-demand by session_id or include_subagents
    writeZstdSessionArchive(
      sessionsDir,
      "--proj-alpha--",
      "sub-child-99",
      makeSimpleSessionEvents({
        id: "sub-child-99",
        cwd: "/work/alpha",
        origin: "subagent",
        title: "Subagent Deep Audit",
        createdAt: tBase + 40_000,
        messages: [
          { kind: "user", text: "Audit subagentUniqueMarkerXYZ in depth" },
          { kind: "assistant", text: "Found subagentUniqueMarkerXYZ in module Z." },
        ],
      }),
      tBase + 50_000,
    );

    // Corrupted / truncated .zstd archive
    const corruptDir = path.join(sessionsDir, "--proj-corrupt--", "session-corrupt-1");
    fs.mkdirSync(corruptDir, { recursive: true });
    const corruptFile = path.join(corruptDir, "session.v4.jsonl.zstd");
    fs.writeFileSync(corruptFile, Buffer.from("NOT_A_VALID_ZSTD_FRAME_123456", "utf8"));

    const index = new SessionSearchIndex({ sessionsDir, dbPath, syncBudgetMs: 5000 });
    try {
      const status1 = await index.syncStep();
      assert.equal(status1.indexed_sessions, 2, "Only the 2 valid main sessions should be content-indexed");
      assert.equal(status1.pending_sessions, 0);
      assert.equal(status1.syncing, false);

      // Verify SQLite WAL mode, user_version, lightweight subagent metadata row, and corrupt sentinel
      const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const jm = inspectDb.prepare("PRAGMA journal_mode;").get() as { journal_mode: string };
        assert.equal(jm.journal_mode.toLowerCase(), "wal");
        const uv = inspectDb.prepare("PRAGMA user_version;").get() as { user_version: number };
        assert.equal(uv.user_version, SESSION_SEARCH_SCHEMA_VERSION);

        const subRow = inspectDb
          .prepare("SELECT origin, content_indexed, message_count FROM indexed_sessions WHERE session_id = ?")
          .get("sub-child-99") as { origin: string; content_indexed: number; message_count: number };
        assert.equal(subRow.origin, "subagent");
        assert.equal(subRow.content_indexed, 0, "Subagent must have lightweight metadata row without message indexing");
        assert.equal(subRow.message_count, 0);

        const msgIdsBefore = (
          inspectDb
            .prepare("SELECT id FROM session_messages WHERE session_id = 'session-alpha-1' ORDER BY seq")
            .all() as Array<{ id: number }>
        ).map((r) => r.id);
        assert.equal(msgIdsBefore.length, 2);

        // Second sync on unchanged directory must skip all files without re-inserting rows!
        const status2 = await index.syncStep();
        assert.equal(status2.indexed_sessions, 2);
        const msgIdsAfter = (
          inspectDb
            .prepare("SELECT id FROM session_messages WHERE session_id = 'session-alpha-1' ORDER BY seq")
            .all() as Array<{ id: number }>
        ).map((r) => r.id);
        assert.deepEqual(msgIdsAfter, msgIdsBefore, "Unchanged archive must not be re-indexed");
      } finally {
        inspectDb.close();
      }

      // Default discovery must NOT surface skipped subagent
      const subSearchDefault = (await index.execute({
        query: "subagentUniqueMarkerXYZ",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(subSearchDefault.results.length, 0);

      // Explicit Read on subagent session_id indexes it on-demand!
      const subRead = (await index.execute({
        session_id: "sub-child-99",
      })) as SessionSearchReadResponse;
      assert.equal(subRead.shape, "read");
      assert.equal(subRead.found, true);
      assert.equal(subRead.messages.length, 2);
      assert.match(subRead.messages[0]!.content, /subagentUniqueMarkerXYZ/);

      // Update mainFile1 with new content & mtime -> re-indexed cleanly
      writeZstdSessionArchive(
        sessionsDir,
        "--proj-alpha--",
        "session-alpha-1",
        makeSimpleSessionEvents({
          id: "session-alpha-1",
          cwd: "/work/alpha",
          title: "Alpha Updated Migration",
          createdAt: tBase,
          messages: [
            { kind: "user", text: "Let us configure sqliteWalCheckpoint in alpha" },
            { kind: "assistant", text: "Added brandNewUpdatedToken777 after review." },
          ],
        }),
        tBase + 90_000,
      );
      assert.ok(fs.existsSync(mainFile1));

      // Delete mainFile2 -> pruned from DB & FTS
      fs.unlinkSync(mainFile2);

      // Replace corrupted archive with valid archive (new mtime/size) -> auto-recovers!
      writeZstdSessionArchive(
        sessionsDir,
        "--proj-corrupt--",
        "session-corrupt-1",
        makeSimpleSessionEvents({
          id: "session-corrupt-1",
          cwd: "/work/recovered",
          title: "Recovered Session",
          createdAt: tBase + 100_000,
          messages: [{ kind: "user", text: "Archive recoveredCorruptToken888 cleanly" }],
        }),
        tBase + 120_000,
      );
      assert.ok(fs.existsSync(corruptFile));

      const updatedSearch = (await index.execute({
        query: "brandNewUpdatedToken777",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(updatedSearch.results.length, 1);
      assert.equal(updatedSearch.results[0]!.session_id, "session-alpha-1");
      assert.equal(updatedSearch.results[0]!.title, "Alpha Updated Migration");

      const deletedSearch = (await index.execute({
        query: "obsoletedToken123",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(deletedSearch.results.length, 0, "Deleted archive must be pruned from FTS");

      const recoveredSearch = (await index.execute({
        query: "recoveredCorruptToken888",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(recoveredSearch.results.length, 1);
      assert.equal(recoveredSearch.results[0]!.session_id, "session-corrupt-1");
    } finally {
      await index.dispose();
    }
  });

  it("2. Source denoising & deterministic secret redaction (pre-index, post-query, and highlight-safe)", async () => {
    const sessionsDir = path.join(tmpRoot, "t2-sessions");
    const dbPath = path.join(tmpRoot, "t2-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const bearerSecret = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890xyz";
    const openaiSecret = "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
    const ghClassicSecret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const ghPatSecret = "github_pat_11ABCDEFG_0123456789abcdefghijkl";
    const awsSecret = "AKIAIOSFODNN7EXAMPLE";
    const pemSecret =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7\n-----END RSA PRIVATE KEY-----";
    const urlSecret = "postgres://admin:SuperSecretPass99@db.example.com:5432/prod";
    const fakeBase64 = `data:image/png;base64,${"A".repeat(120)}`;

    // Build a raw DSH v4 archive containing every noise pattern + every secret pattern + 30KB tool output
    const t0 = Date.UTC(2026, 11, 16, 12, 0, 0);
    const hugeToolHead = `TOOL_HEAD_MARKER_111 ${"x".repeat(14_000)}`;
    const hugeToolTail = `${"y".repeat(14_000)} TOOL_TAIL_MARKER_999`;
    const events: FixtureEvent[] = [
      {
        type: "session",
        version: 4,
        id: "session-denoise-1",
        createdAt: t0,
        cwd: "/work/security",
      },
      {
        type: "session/title",
        seq: 1,
        time: t0 + 5,
        data: { title: `Deploy with ${ghClassicSecret}` },
      },
      // Non-human injected user/message (must be dropped completely)
      {
        type: "user/message",
        seq: 2,
        time: t0 + 10,
        data: {
          role: "user",
          source: { kind: "litemem-memory" },
          content: [{ type: "text", text: "INJECTED_NON_HUMAN_NOISE_MARKER" }],
        },
      },
      {
        type: "user/message",
        seq: 3,
        time: t0 + 20,
        data: {
          role: "user",
          source: { kind: "plugin:openviking-memory" },
          content: [{ type: "text", text: "OPENVIKING_NON_HUMAN_NOISE" }],
        },
      },
      // Human user message with injected XML tags, base64 image block, inline data URL, and secrets
      {
        type: "user/message",
        seq: 4,
        time: t0 + 30,
        data: {
          role: "user",
          source: { kind: "user" },
          content: [
            { type: "image", data: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" },
            {
              type: "text",
              text: [
                "<litemem-bootstrap>BOOTSTRAP_XML_NOISE</litemem-bootstrap>",
                "<litemem-recall>RECALL_XML_NOISE</litemem-recall>",
                "<openviking-context>OV_XML_NOISE</openviking-context>",
                "<system-reminder>SYSREM_XML_NOISE</system-reminder>",
                "<ADDITIONAL_METADATA>ADDMETA_XML_NOISE</ADDITIONAL_METADATA>",
                `Please check deployCredentialsAudit with Authorization: Bearer ${bearerSecret}`,
                `Keys: ${openaiSecret} ${ghClassicSecret} ${ghPatSecret} ${awsSecret}`,
                `DB: ${urlSecret}`,
                `PEM:\n${pemSecret}`,
                `Screenshot: ${fakeBase64}`,
              ].join("\n"),
            },
          ],
        },
      },
      // Assistant message with encrypted reasoning + thought_signature + replayState
      {
        type: "assistant/message",
        seq: 5,
        time: t0 + 40,
        data: {
          turn: 1,
          replayState: { encrypted: "REPLAY_STATE_SECRET_BLOB" },
          message: {
            role: "assistant",
            content: [
              {
                type: "reasoning",
                text: "INTERNAL_CHAIN_OF_THOUGHT_NOISE",
                thought_signature: "THOUGHT_SIG_OPAQUE_NOISE",
              },
              { type: "text", text: "Visible assistant reply about deployCredentialsAudit." },
            ],
          },
        },
      },
      // Tool call + huge 28KB tool result
      {
        type: "tool/call",
        seq: 6,
        time: t0 + 50,
        data: {
          turn: 1,
          callId: "c-huge",
          name: "run_command",
          arguments: JSON.stringify({ cmd: `curl -H "Authorization: Bearer ${bearerSecret}"` }),
        },
      },
      {
        type: "tool/result",
        seq: 7,
        time: t0 + 60,
        data: {
          turn: 1,
          message: {
            role: "tool",
            toolCallId: "c-huge",
            source: { kind: "tool", callId: "c-huge" },
            content: [{ type: "text", text: `${hugeToolHead}\n${hugeToolTail}` }],
          },
        },
      },
    ];

    writeZstdSessionArchive(sessionsDir, "--work-sec--", "session-denoise-1", events, t0 + 100);

    // Direct unit check on denoise + redact + highlight-safe snippet
    assert.equal(denoiseSessionText("<system-reminder>hi</system-reminder>keep"), "keep");
    const highlightProbe = buildHighlightedSnippet(
      `prefix ghp token ${ghClassicSecret} and AKIA ${awsSecret} suffix`,
      "ghp AKIA",
      220,
    );
    assert.doesNotMatch(highlightProbe, /1234567890abcdefghijklmnopqrstuvwxyz/);
    assert.doesNotMatch(highlightProbe, /AKIAIOSFODNN7EXAMPLE/);
    assert.match(highlightProbe, /\[REDACTED_GITHUB_TOKEN\]/);
    assert.match(highlightProbe, /\[REDACTED_AWS_KEY\]/);
    assert.doesNotMatch(highlightProbe, /\*\*ghp\*\*_/);

    const index = new SessionSearchIndex({ sessionsDir, dbPath });
    try {
      const readRes = (await index.execute({
        session_id: "session-denoise-1",
        max_tokens: 12000,
      })) as SessionSearchReadResponse;
      assert.equal(readRes.found, true);
      // 4 messages kept: human user, visible assistant, tool/call, tool/result (2 non-human dropped)
      assert.equal(readRes.messages.length, 4);

      const allText = JSON.stringify(readRes);
      // Zero noise strings present
      for (const noise of [
        "INJECTED_NON_HUMAN_NOISE_MARKER",
        "OPENVIKING_NON_HUMAN_NOISE",
        "BOOTSTRAP_XML_NOISE",
        "RECALL_XML_NOISE",
        "OV_XML_NOISE",
        "SYSREM_XML_NOISE",
        "ADDMETA_XML_NOISE",
        "INTERNAL_CHAIN_OF_THOUGHT_NOISE",
        "THOUGHT_SIG_OPAQUE_NOISE",
        "REPLAY_STATE_SECRET_BLOB",
        "BBBBBBBBBBBBBBBBBBBBBBBB",
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      ]) {
        assert.ok(!allText.includes(noise), `Noise must be stripped: ${noise}`);
      }

      // Zero raw secrets anywhere in response OR raw SQLite DB!
      const rawSecrets = [
        bearerSecret,
        openaiSecret,
        ghClassicSecret,
        ghPatSecret,
        awsSecret,
        "MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn",
        "SuperSecretPass99",
      ];
      for (const secret of rawSecrets) {
        assert.ok(!allText.includes(secret), `Secret leaked in tool output: ${secret.slice(0, 12)}`);
      }
      assert.match(readRes.session!.title, /\[REDACTED_GITHUB_TOKEN\]/);

      // Check SQLite DB itself has zero raw secrets
      const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const storedMsgs = inspectDb
          .prepare("SELECT content, raw_length FROM session_messages ORDER BY seq")
          .all() as Array<{ content: string; raw_length: number }>;
        const dbDump = storedMsgs.map((r) => r.content).join("\n");
        for (const secret of rawSecrets) {
          assert.ok(!dbDump.includes(secret), `Secret leaked in SQLite DB: ${secret.slice(0, 12)}`);
        }
        // Verify huge tool/result was capped <= 12KB preserving BOTH head and tail!
        const toolResultRow = storedMsgs[3]!;
        assert.ok(toolResultRow.content.length <= 12_000, "Tool result must be capped <= 12KB");
        assert.ok(toolResultRow.raw_length > 25_000, "raw_length must record full pre-cap length");
        assert.match(toolResultRow.content, /TOOL_HEAD_MARKER_111/);
        assert.match(toolResultRow.content, /TOOL_TAIL_MARKER_999/);
      } finally {
        inspectDb.close();
      }
    } finally {
      await index.dispose();
    }
  });

  it("3. All 4 calling shapes: Discovery (CJK + camelCase + filters + current-session exclusion + adaptive detail), Scroll, Read, Browse", async () => {
    const sessionsDir = path.join(tmpRoot, "t3-sessions");
    const dbPath = path.join(tmpRoot, "t3-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const day1 = Date.UTC(2026, 11, 10, 8, 0, 0);
    const day2 = Date.UTC(2026, 11, 15, 14, 0, 0);
    const day3 = Date.UTC(2026, 11, 18, 9, 0, 0);

    // Session A (12 messages, rich CJK + camelCase + snake_case + kebab-case)
    const sessionAMsgs: Parameters<typeof makeSimpleSessionEvents>[0]["messages"] = [];
    for (let i = 0; i < 12; i++) {
      if (i === 5) {
        sessionAMsgs.push({
          kind: "assistant",
          text: "我们实现了混合召回引擎 estimateShadowTextTokens 与 writer_lease_ttl，兼容 react-datepicker 边界场景。",
          time: day2 + i * 1000,
        });
      } else if (i % 2 === 0) {
        sessionAMsgs.push({
          kind: "user",
          text: `User message number ${i} discussing general architecture.`,
          time: day2 + i * 1000,
        });
      } else {
        sessionAMsgs.push({
          kind: "assistant",
          text: `Assistant message number ${i} confirming step ${i}.`,
          time: day2 + i * 1000,
        });
      }
    }
    writeZstdSessionArchive(
      sessionsDir,
      "--litemem--",
      "session-litemem-a",
      makeSimpleSessionEvents({
        id: "session-litemem-a",
        cwd: "/home/dev/projects/LiteMem",
        title: "混合召回与令牌估算设计",
        createdAt: day2,
        messages: sessionAMsgs,
      }),
      day2 + 50_000,
    );

    // Session B (older, different workspace, also mentions 混合召回)
    writeZstdSessionArchive(
      sessionsDir,
      "--other--",
      "session-other-b",
      makeSimpleSessionEvents({
        id: "session-other-b",
        cwd: "/home/dev/projects/OtherRepo",
        title: "OtherRepo Recall Notes",
        createdAt: day1,
        messages: [
          { kind: "user", text: "讨论 混合召回 在 OtherRepo 的早期原型" },
          {
            kind: "tool_call",
            callId: "tc-1",
            name: "grep_search",
            args: '{"pattern":"hybridRecallPipeline"}',
          },
          {
            kind: "tool_result",
            callId: "tc-1",
            text: "Found hybridRecallPipeline in src/search.ts",
          },
        ],
      }),
      day1 + 50_000,
    );

    // Session C (newest — simulated caller's current live session)
    writeZstdSessionArchive(
      sessionsDir,
      "--litemem--",
      "session-live-c",
      makeSimpleSessionEvents({
        id: "session-live-c",
        cwd: "/home/dev/projects/LiteMem",
        title: "Current Live Session",
        createdAt: day3,
        messages: [{ kind: "user", text: "正在测试 混合召回 estimateShadowTextTokens 当前会话" }],
      }),
      day3 + 50_000,
    );

    const index = new SessionSearchIndex({ sessionsDir, dbPath });
    try {
      // Shape 1: Discovery — CJK + excludes currentSessionId by default + adaptive detail (rank 0 full, rank 1 compact)
      const disc = (await index.execute(
        { query: "混合召回", limit: 3, window: 2 },
        { currentSessionId: "session-live-c" },
      )) as SessionSearchDiscoveryResponse;
      assert.equal(disc.shape, "discovery");
      assert.equal(disc.results.length, 2, "Current live session must be excluded by default");
      assert.ok(
        !disc.results.some((r) => r.session_id === "session-live-c"),
        "session-live-c must be excluded",
      );
      assert.equal(disc.results[0]!.detail, "full");
      assert.equal(disc.results[1]!.detail, "compact");
      assert.match(disc.results[0]!.snippet, /\*\*混合召回\*\*/);
      assert.ok(disc.results[0]!.anchor, "Top-1 full item must include anchor");
      assert.ok(
        (disc.results[0]!.neighbors?.length ?? 0) > 0,
        "Top-1 full item must include neighbors",
      );
      assert.ok(
        (disc.results[0]!.bookend_start?.length ?? 0) > 0,
        "Top-1 full item must include bookend_start",
      );
      assert.ok(
        (disc.results[0]!.bookend_end?.length ?? 0) > 0,
        "Top-1 full item must include bookend_end",
      );
      assert.equal(disc.results[1]!.neighbors, undefined, "Compact item must not include neighbors");
      assert.ok(disc.results[1]!.anchor, "Compact item must include anchor");

      // Discovery with include_current: true finds live session
      const discWithCur = (await index.execute(
        { query: "混合召回", include_current: true, limit: 5 },
        { currentSessionId: "session-live-c" },
      )) as SessionSearchDiscoveryResponse;
      assert.equal(discWithCur.results.length, 3);

      // Discovery with camelCase / snake_case / kebab-case subword queries
      const camelHit = (await index.execute({
        query: "ShadowTextTokens",
        include_current: true,
      })) as SessionSearchDiscoveryResponse;
      assert.ok(camelHit.results.some((r) => r.session_id === "session-litemem-a"));

      const kebabHit = (await index.execute({
        query: "datepicker",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(kebabHit.results.length, 1);
      assert.equal(kebabHit.results[0]!.session_id, "session-litemem-a");

      // Discovery filters: workspace, role, since/until (YYYY-MM-DD)
      const wsFiltered = (await index.execute({
        query: "混合召回",
        workspace: "OtherRepo",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(wsFiltered.results.length, 1);
      assert.equal(wsFiltered.results[0]!.session_id, "session-other-b");

      const roleFiltered = (await index.execute({
        query: "hybridRecallPipeline",
        role: "tool",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(roleFiltered.results.length, 1);
      assert.equal(roleFiltered.results[0]!.anchor?.role, "tool");

      const dateFiltered = (await index.execute({
        query: "混合召回",
        since: "2026-12-14",
        until: "2026-12-16",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(dateFiltered.results.length, 1);
      assert.equal(dateFiltered.results[0]!.session_id, "session-litemem-a");

      // Shape 2: Scroll (forward & backward with messages_before / messages_after)
      const scrollMid = (await index.execute({
        session_id: "session-litemem-a",
        around_seq: 5,
        window: 2,
      })) as SessionSearchScrollResponse;
      assert.equal(scrollMid.shape, "scroll");
      assert.equal(scrollMid.found, true);
      assert.deepEqual(
        scrollMid.messages.map((m) => m.seq),
        [3, 4, 5, 6, 7],
      );
      assert.equal(scrollMid.messages_before, 3);
      assert.equal(scrollMid.messages_after, 4);

      // Scroll backward via around_message_id
      const anchorMsgId = scrollMid.messages[0]!.id;
      const scrollBack = (await index.execute({
        session_id: "session-litemem-a",
        around_message_id: anchorMsgId,
        window: 3,
      })) as SessionSearchScrollResponse;
      assert.equal(scrollBack.anchor_seq, 3);
      assert.equal(scrollBack.messages[0]!.seq, 0);
      assert.equal(scrollBack.messages_before, 0);
      assert.equal(scrollBack.messages_after, 5);

      // Shape 3: Read by session_id (e.g., following LiteMem source_session)
      const readFull = (await index.execute({
        session_id: "session-other-b",
      })) as SessionSearchReadResponse;
      assert.equal(readFull.shape, "read");
      assert.equal(readFull.found, true);
      assert.equal(readFull.messages.length, 3);
      assert.equal(readFull.omitted_messages, 0);
      assert.equal(readFull.truncated, false);

      // Read with tight budget returns head+tail view with omitted_messages > 0
      const readTight = (await index.execute({
        session_id: "session-litemem-a",
        max_tokens: 260,
      })) as SessionSearchReadResponse;
      assert.equal(readTight.shape, "read");
      assert.equal(readTight.truncated, true);
      assert.ok(readTight.omitted_messages > 0);
      assert.ok(readTight.estimated_tokens <= 260);
      assert.ok(estimateShadowTextTokens(JSON.stringify(readTight)) <= 260);
      // Head (seq 0) and tail (seq 11) should both be represented when budget allows >= 2 messages
      if (readTight.messages.length >= 2) {
        assert.equal(readTight.messages[0]!.seq, 0);
        assert.equal(readTight.messages[readTight.messages.length - 1]!.seq, 11);
      }

      // Shape 4: Browse recent sessions chronologically (newest first)
      const browse = (await index.execute(
        { limit: 10 },
        { currentSessionId: "session-live-c" },
      )) as SessionSearchBrowseResponse;
      assert.equal(browse.shape, "browse");
      assert.deepEqual(
        browse.sessions.map((s) => s.session_id),
        ["session-litemem-a", "session-other-b"],
      );
      assert.ok(browse.sessions[0]!.preview && browse.sessions[0]!.preview.length > 0);
      assert.ok(!browse.sessions[0]!.preview!.includes("\n"), "Preview must be single-line");
    } finally {
      await index.dispose();
    }
  });

  it("4. 4-layer token budgeting: 20KB anchor centered cropping at byte 15,000, strict estimated_tokens <= max_tokens, outward ±1 before ±2", async () => {
    const sessionsDir = path.join(tmpRoot, "t4-sessions");
    const dbPath = path.join(tmpRoot, "t4-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const t0 = Date.UTC(2026, 11, 17, 10, 0, 0);
    const prefix15k = "lorem ipsum dolor sit amet ".repeat(560).slice(0, 15_000);
    const targetNeedle = "UNIQUE_QUANTUM_FLUX_NEEDLE_15K";
    const suffix5k = " consectetur adipiscing elit ".repeat(180).slice(0, 5_000);
    const huge20kMessage = `${prefix15k} ${targetNeedle} ${suffix5k}`;
    assert.ok(huge20kMessage.length >= 20_000);

    // Direct centered-crop unit check
    const directCrop = cropMessageAroundMatch(huge20kMessage, targetNeedle, 120);
    assert.equal(directCrop.cropped, true);
    assert.ok((directCrop.crop_offset ?? 0) > 10_000, "Crop must be centered near byte 15,000");
    assert.ok(directCrop.content.includes(targetNeedle), "Cropped anchor must contain matched term");
    assert.ok(directCrop.content.startsWith("..."), "Centered crop must have leading ellipsis");
    assert.ok(directCrop.content.endsWith("..."), "Centered crop must have trailing ellipsis");
    assert.ok(estimateShadowTextTokens(directCrop.content) <= 120);

    // Build a 15-message session where seq=7 is the 20KB anchor and neighbors are ~150 tokens each
    const msgs: Parameters<typeof makeSimpleSessionEvents>[0]["messages"] = [];
    for (let i = 0; i < 15; i++) {
      if (i === 7) {
        msgs.push({ kind: "assistant", text: huge20kMessage, time: t0 + i * 1000 });
      } else {
        msgs.push({
          kind: i % 2 === 0 ? "user" : "assistant",
          text: `Neighbor_SEQ_${i} ${"context detail words ".repeat(22)}`,
          time: t0 + i * 1000,
        });
      }
    }

    writeZstdSessionArchive(
      sessionsDir,
      "--proj-budget--",
      "session-budget-1",
      makeSimpleSessionEvents({
        id: "session-budget-1",
        cwd: "/work/budget",
        title: "Long Anchor Budget Test",
        createdAt: t0,
        messages: msgs,
      }),
      t0 + 20_000,
    );

    const index = new SessionSearchIndex({ sessionsDir, dbPath });
    try {
      // Discovery with tight budgets (200, 350, 900) must STRICTLY satisfy estimated_tokens <= max_tokens
      for (const budget of [200, 350, 900]) {
        const res = (await index.execute({
          query: targetNeedle,
          window: 4,
          max_tokens: budget,
        })) as SessionSearchDiscoveryResponse;
        const actualTokens = estimateShadowTextTokens(JSON.stringify(res));
        assert.ok(
          res.estimated_tokens <= budget,
          `estimated_tokens (${res.estimated_tokens}) must be <= max_tokens (${budget})`,
        );
        assert.ok(
          actualTokens <= budget,
          `actual JSON tokens (${actualTokens}) must be <= max_tokens (${budget})`,
        );
        assert.equal(res.truncated, true, `Budget ${budget} on 20KB session must mark truncated=true`);
      }

      // Verify centered anchor cropping + outward neighbor priority (±1 strictly before ±2)
      const midRes = (await index.execute({
        query: targetNeedle,
        window: 4,
        max_tokens: 1350,
      })) as SessionSearchDiscoveryResponse;
      assert.equal(midRes.results.length, 1);
      const top = midRes.results[0]!;
      assert.ok(top.anchor, "Anchor must be included");
      assert.equal(top.anchor.cropped, true);
      assert.ok((top.anchor.crop_offset ?? 0) > 10_000, "Anchor must crop near byte 15,000");
      assert.ok(top.anchor.content.includes(targetNeedle), "Anchor must retain the matched term");

      const neighborSeqs = (top.neighbors ?? []).map((n) => n.seq);
      assert.ok(neighborSeqs.length >= 2, `Expected at least ±1 neighbors, got ${neighborSeqs}`);
      // Outward invariant: whenever ±2 (5 or 9) is present, both ±1 (6 and 8) MUST already be present!
      assert.ok(neighborSeqs.includes(6), "Neighbor -1 (seq 6) must be packed first");
      assert.ok(neighborSeqs.includes(8), "Neighbor +1 (seq 8) must be packed first");
      if (neighborSeqs.includes(5) || neighborSeqs.includes(9)) {
        assert.ok(neighborSeqs.includes(6) && neighborSeqs.includes(8));
      }
      if (neighborSeqs.includes(4) || neighborSeqs.includes(10)) {
        assert.ok(neighborSeqs.includes(5) && neighborSeqs.includes(9));
      }
    } finally {
      await index.dispose();
    }
  });

  it("5. Cold-start partial sync budget returns index_status and prioritizes newest & target session_id", async () => {
    const sessionsDir = path.join(tmpRoot, "t5-sessions");
    const dbPath = path.join(tmpRoot, "t5-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const base = Date.UTC(2026, 11, 1, 0, 0, 0);
    for (let i = 0; i < 6; i++) {
      writeZstdSessionArchive(
        sessionsDir,
        "--proj-cold--",
        `session-cold-${i}`,
        makeSimpleSessionEvents({
          id: `session-cold-${i}`,
          cwd: "/work/cold",
          title: `Cold Session ${i}`,
          createdAt: base + i * 10_000,
          messages: [{ kind: "user", text: `Cold start probe tokenCold${i}` }],
        }),
        base + i * 10_000,
      );
    }

    // With syncBudgetMs = 0, discovery skips batch indexing (pending_sessions > 0, syncing = true),
    // while explicit Read on oldest session-cold-0 prioritizes and indexes ONLY that target immediately!
    const index = new SessionSearchIndex({ sessionsDir, dbPath, syncBudgetMs: 0 });
    try {
      const partialBrowse = (await index.execute({})) as SessionSearchBrowseResponse;
      assert.equal(partialBrowse.index_status.pending_sessions, 6);
      assert.equal(partialBrowse.index_status.syncing, true);

      const targetRead = (await index.execute({
        session_id: "session-cold-0",
      })) as SessionSearchReadResponse;
      assert.equal(targetRead.found, true, "Targeted Read must immediately index requested session_id");
      assert.match(targetRead.messages[0]!.content, /tokenCold0/);
    } finally {
      await index.dispose();
    }
  });

  it("6. Config env overrides, 3-role gating (main/subagent/readonly allowed; fork/shadow denied), and clean adapter dispose()", async () => {
    const sessionsDir = path.join(tmpRoot, "t6-sessions");
    const dbPath = path.join(tmpRoot, "t6-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const t0 = Date.UTC(2026, 11, 18, 10, 0, 0);
    writeZstdSessionArchive(
      sessionsDir,
      "--proj-gate--",
      "session-past-1",
      makeSimpleSessionEvents({
        id: "session-past-1",
        cwd: "/work/gate",
        title: "Past Gate Session",
        createdAt: t0,
        messages: [{ kind: "user", text: "Role gating verified tokenGateABC" }],
      }),
      t0 + 5000,
    );

    // Env override checks
    const envCfg = resolveAdapterConfig(
      {},
      {
        LITEMEM_SESSION_SEARCH_ENABLED: "false",
        LITEMEM_DSH_SESSIONS_DIR: "/custom/sessions",
        LITEMEM_SESSION_SEARCH_DB_PATH: "/custom/cache/fts.sqlite",
      },
    );
    assert.equal(envCfg.enableSessionSearch, false);
    assert.equal(envCfg.sessionsDir, "/custom/sessions");
    assert.equal(envCfg.sessionSearchDbPath, "/custom/cache/fts.sqlite");
    assert.equal(
      resolveDefaultSessionSearchDbPath({ XDG_CACHE_HOME: "/tmp/xdg" }),
      path.join("/tmp/xdg", "litemem", "sessions-fts.sqlite"),
    );
    assert.equal(
      resolveDefaultSessionsDir({ DSH_HOME: "/tmp/dsh" }),
      path.join("/tmp/dsh", "sessions"),
    );

    // Tool schema & Shadow invariance checks
    assert.equal(SESSION_SEARCH_TOOL_NAME, "session_search");
    assert.equal(SESSION_SEARCH_TOOL_SCHEMA.name, "session_search");
    assert.equal(isLiteMemToolName("session_search"), true);
    assert.equal(SHADOW_FOUR_TOOL_SCHEMAS.length, 5, "SHADOW_FOUR_TOOL_SCHEMAS must stay strictly 5 LiteMem tools (incl. memory_get, excl. session_search/trigger_memory_update)");
    assert.ok(
      !SHADOW_FOUR_TOOL_SCHEMAS.some((t) => t.name === "session_search"),
      "Parallel Shadow must never include session_search",
    );

    // Role gating matrix
    assert.equal(evaluateToolAccess("main", "session_search").allowed, true);
    assert.equal(evaluateToolAccess("fork_read_watcher", "session_search").allowed, false);
    assert.equal(evaluateToolAccess("fork_write_extractor", "session_search").allowed, false);

    const dummyClient = new LiteMemClient({ baseUrl: "http://127.0.0.1:1" });
    for (const role of ["fork_read_watcher", "fork_write_extractor"] as const) {
      const denied = await executeLiteMemForkTool({
        role,
        toolName: "session_search",
        args: { query: "test" },
        client: dummyClient,
        defaultScope: "global",
        sessionId: "s-fork",
      });
      assert.equal(denied.ok, false);
      assert.equal(denied.errorCode, "FORBIDDEN");
    }

    // Adapter registration with enableSessionSearch: false omits session_search
    const disabledHost = new MinimalDshHost();
    const disabledAdapter = new LiteMemDshAdapter(disabledHost.ctx, {
      enableSessionSearch: false,
    });
    disabledAdapter.mount();
    try {
      assert.equal(disabledHost.registeredTools.has("session_search"), false);
      assert.equal(disabledHost.registeredTools.size, 7);
    } finally {
      await disabledAdapter.dispose();
    }

    // Adapter registration with enableSessionSearch: true allows main, subagent, AND read-only temp session
    const host = new MinimalDshHost();
    const readOnlyDir = path.join(tmpRoot, "temp-workspaces");
    fs.mkdirSync(readOnlyDir, { recursive: true });
    const adapter = new LiteMemDshAdapter(host.ctx, {
      enableSessionSearch: true,
      sessionsDir,
      sessionSearchDbPath: dbPath,
      readOnlyDirectories: [readOnlyDir],
    });
    adapter.mount();
    try {
      const tool = host.registeredTools.get("session_search");
      assert.ok(tool, "session_search must be registered");
      assert.equal(tool.environment, "independent");
      assert.equal(tool.timeoutMs, 15_000);
      assert.equal(tool.isConcurrencySafe?.({}), true);

      const makeAgent = (id: string, cwd: string, origin?: string): DshAgentLike => {
        const session: DshSessionLike = {
          id,
          header: { cwd, ...(origin ? { origin } : {}) },
          deriveMessages: (): readonly DshMessage[] => [],
        };
        return { session, inject: () => undefined };
      };

      const mainAgent = makeAgent("live-main", "/work/gate", "interactive");
      const subAgent = makeAgent("live-sub", "/work/gate", "subagent");
      const roAgent = makeAgent("live-ro", path.join(readOnlyDir, "tmp-1"), "interactive");

      for (const ag of [mainAgent, subAgent, roAgent]) {
        const decision = await host.runPreExecute({
          name: "session_search",
          arguments: { query: "tokenGateABC" },
          agent: ag,
        });
        assert.equal(decision.kind, "allow", `session_search must be allowed for ${ag.session.id}`);

        const result = (await tool.execute(
          { query: "tokenGateABC" },
          { agent: ag },
        )) as SessionSearchDiscoveryResponse;
        assert.equal(result.shape, "discovery");
        assert.equal(result.results.length, 1);
        assert.equal(result.results[0]!.session_id, "session-past-1");
      }
    } finally {
      await adapter.dispose();
    }
    assert.equal(host.registeredTools.size, 0);
    assert.equal(adapter.getSessionSearchIndex(), null, "dispose() must release SessionSearchIndex");
  });

  it("7. Read-only smoke test on a small subset of real ~/.dsh/sessions/ using an isolated temp DB (never touches ~/.cache/litemem)", {
    skip: process.env.LITEMEM_TEST_REAL_DSH !== "1" && "Opt in with npm run test:integration",
  }, async (t) => {
    const realSessionsDir = resolveDefaultSessionsDir();
    if (!fs.existsSync(realSessionsDir)) {
      return t.skip("No local DSH sessions directory");
    }

    // Collect up to 3 small real .zstd files (< 512 KB) read-only and symlink into a temp dir.
    const realSmallFiles: string[] = [];
    const stack = [realSessionsDir];
    while (stack.length > 0 && realSmallFiles.length < 3) {
      const cur = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const p = path.join(cur, e.name);
        if (e.isDirectory()) {
          stack.push(p);
        } else if (e.isFile() && e.name.endsWith(".zstd")) {
          try {
            const st = fs.statSync(p);
            if (st.size > 0 && st.size < 512 * 1024) {
              realSmallFiles.push(p);
              if (realSmallFiles.length >= 3) break;
            }
          } catch {
            // ignore
          }
        }
      }
    }

    if (realSmallFiles.length === 0) {
      return t.skip("No small DSH session archives available");
    }

    const smokeSessionsDir = path.join(tmpRoot, "t7-real-subset");
    const smokeDbPath = path.join(tmpRoot, "t7-cache", "smoke.sqlite");
    fs.mkdirSync(smokeSessionsDir, { recursive: true });
    for (let i = 0; i < realSmallFiles.length; i++) {
      const src = realSmallFiles[i]!;
      const sessionDirName = path.basename(path.dirname(src));
      const destDir = path.join(smokeSessionsDir, `subset-${i}`, sessionDirName);
      fs.mkdirSync(destDir, { recursive: true });
      fs.copyFileSync(src, path.join(destDir, "session.v4.jsonl.zstd"));
    }

    const index = new SessionSearchIndex({
      sessionsDir: smokeSessionsDir,
      dbPath: smokeDbPath,
      syncBudgetMs: 5000,
    });
    try {
      const browse = (await index.execute({
        include_subagents: true,
        limit: 10,
      })) as SessionSearchBrowseResponse;
      assert.equal(browse.shape, "browse");
      assert.equal(browse.index_status.pending_sessions, 0);
      assert.ok(browse.estimated_tokens <= browse.max_tokens);
      // Confirm redaction holds on every returned session
      const rawJson = JSON.stringify(browse);
      assert.equal(redactSecrets(rawJson), rawJson, "Real session output must contain zero unredacted secrets");
    } finally {
      await index.dispose();
    }
  });

  it("8. Regression (Blocker 1): redacts & bounds echoed query/session_id and strictly enforces envelope estimated_tokens <= max_tokens", async () => {
    const sessionsDir = path.join(tmpRoot, "t8-sessions");
    const dbPath = path.join(tmpRoot, "t8-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const t0 = Date.UTC(2026, 11, 18, 12, 0, 0);
    writeZstdSessionArchive(
      sessionsDir,
      "--proj-b1--",
      "session-b1-1",
      makeSimpleSessionEvents({
        id: "session-b1-1",
        cwd: "/work/b1",
        title: "Blocker 1 Query Echo Test",
        createdAt: t0,
        messages: [{ kind: "user", text: "Testing alpha beta gamma search results" }],
      }),
      t0 + 1000,
    );

    const index = new SessionSearchIndex({ sessionsDir, dbPath });
    try {
      const hugeQuery = "a ".repeat(8000);
      for (const budget of [200, 500, 1500, 3500]) {
        const res = (await index.execute({
          query: hugeQuery,
          max_tokens: budget,
        })) as SessionSearchDiscoveryResponse;
        const actual = estimateShadowTextTokens(JSON.stringify(res));
        assert.ok(res.query.length <= 120, `Echoed query must be bounded (got ${res.query.length})`);
        assert.ok(res.query.endsWith("..."), "Bounded echoed query must end with ellipsis");
        assert.equal(res.truncated, true, `Huge query must mark truncated=true at budget ${budget}`);
        assert.ok(
          res.estimated_tokens <= budget,
          `estimated_tokens (${res.estimated_tokens}) must be <= max_tokens (${budget})`,
        );
        assert.ok(
          actual <= budget,
          `actual serialized tokens (${actual}) must be <= max_tokens (${budget})`,
        );
      }

      // Secret-bearing query must never echo raw secret in JSON output (even with no FTS hits)
      const secretKey = "sk-proj-SECRETTOKENVALUE9876543210ABCDEF";
      const secretRes = (await index.execute({
        query: `find ${secretKey} in logs`,
        max_tokens: 200,
      })) as SessionSearchDiscoveryResponse;
      const secretJson = JSON.stringify(secretRes);
      assert.ok(!secretJson.includes(secretKey), "Secret in query must never be echoed raw");
      assert.match(secretRes.query, /\[REDACTED_SECRET\]/);
      assert.ok(secretRes.estimated_tokens <= 200);
      assert.ok(estimateShadowTextTokens(secretJson) <= 200);

      // Punctuation-only huge query (hits !ftsQuery early-return path) must also be bounded!
      const punctQuery = "!!! ".repeat(4000);
      const punctRes = (await index.execute({
        query: punctQuery,
        max_tokens: 200,
      })) as SessionSearchDiscoveryResponse;
      assert.ok(punctRes.query.length <= 120);
      assert.equal(punctRes.truncated, true);
      assert.ok(punctRes.estimated_tokens <= 200);
      assert.ok(estimateShadowTextTokens(JSON.stringify(punctRes)) <= 200);

      // Huge / secret-bearing unknown session_id on Scroll & Read must stay bounded & redacted
      const hugeSid = `sk-proj-SECRET9999999999999999999999-${"z".repeat(4000)}`;
      const scrollMiss = (await index.execute({
        session_id: hugeSid,
        around_seq: 0,
        max_tokens: 200,
      })) as SessionSearchScrollResponse;
      assert.ok(!JSON.stringify(scrollMiss).includes("SECRET9999999999999999999999"));
      assert.ok(scrollMiss.estimated_tokens <= 200);
      assert.ok(estimateShadowTextTokens(JSON.stringify(scrollMiss)) <= 200);

      const readMiss = (await index.execute({
        session_id: hugeSid,
        max_tokens: 200,
      })) as SessionSearchReadResponse;
      assert.ok(!JSON.stringify(readMiss).includes("SECRET9999999999999999999999"));
      assert.ok(readMiss.estimated_tokens <= 200);
      assert.ok(estimateShadowTextTokens(JSON.stringify(readMiss)) <= 200);
    } finally {
      await index.dispose();
    }
  });

  it("9. Regression (Blocker 2): tight max_tokens=200 on 20KB anchor ALWAYS packs shrunk anchor first in Discovery, Scroll, and Read", async () => {
    const sessionsDir = path.join(tmpRoot, "t9-sessions");
    const dbPath = path.join(tmpRoot, "t9-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const t0 = Date.UTC(2026, 11, 18, 13, 0, 0);
    const prefix15k = "background telemetry padding ".repeat(540).slice(0, 15_000);
    const needle = "ANCHOR_FIRST_MARKER_15K";
    const suffix5k = " trailing diagnostics notes ".repeat(185).slice(0, 5_000);
    const huge20k = `${prefix15k} ${needle} ${suffix5k}`;

    const msgs: Parameters<typeof makeSimpleSessionEvents>[0]["messages"] = [];
    for (let i = 0; i < 15; i++) {
      if (i === 7) {
        msgs.push({ kind: "assistant", text: huge20k, time: t0 + i * 1000 });
      } else {
        // Deliberately tiny neighbors so a buggy packer would be tempted to skip the 20KB anchor
        // and pack tiny seq=6/8 neighbors instead!
        msgs.push({ kind: i % 2 === 0 ? "user" : "assistant", text: `hi ${i}`, time: t0 + i * 1000 });
      }
    }

    const sessionId = "session-00000000-0000-4000-8000-000000000001";
    writeZstdSessionArchive(
      sessionsDir,
      "--home-example-projects-litemem--",
      sessionId,
      makeSimpleSessionEvents({
        id: sessionId,
        cwd: "/home/example/projects/LiteMem",
        title: "超长中文会话标题用于验证极紧预算下锚点消息优先收缩与打包行为测试",
        createdAt: t0,
        messages: msgs,
      }),
      t0 + 30_000,
    );

    const index = new SessionSearchIndex({ sessionsDir, dbPath });
    try {
      // Discovery at max_tokens = 200 MUST pack the shrunk centered anchor (and never neighbors without anchor)
      const disc = (await index.execute({
        query: needle,
        window: 4,
        max_tokens: 200,
      })) as SessionSearchDiscoveryResponse;
      assert.equal(disc.results.length, 1);
      const top = disc.results[0]!;
      assert.ok(top.anchor, "Discovery at max_tokens=200 MUST pack shrunk anchor");
      assert.equal(top.anchor.seq, 7);
      assert.equal(top.anchor.cropped, true);
      assert.ok((top.anchor.crop_offset ?? 0) > 10_000, "Shrunk anchor must stay centered near byte 15,000");
      assert.ok(top.anchor.content.includes(needle), "Shrunk anchor must preserve matched keyword");
      assert.equal(disc.truncated, true);
      assert.ok(disc.estimated_tokens <= 200);
      assert.ok(estimateShadowTextTokens(JSON.stringify(disc)) <= 200);

      // Scroll at max_tokens = 200 on the 20KB anchor MUST return non-empty messages containing seq=7
      const scroll = (await index.execute({
        session_id: sessionId,
        around_seq: 7,
        window: 5,
        max_tokens: 200,
      })) as SessionSearchScrollResponse;
      assert.equal(scroll.found, true);
      assert.ok(scroll.messages.length >= 1, "Scroll at max_tokens=200 must never return empty messages[]");
      const anchorInScroll = scroll.messages.find((m) => m.seq === 7);
      assert.ok(anchorInScroll, "Scroll at max_tokens=200 must include the anchor message (seq=7)");
      assert.equal(anchorInScroll.cropped, true);
      assert.equal(scroll.truncated, true);
      assert.ok(scroll.estimated_tokens <= 200);
      assert.ok(estimateShadowTextTokens(JSON.stringify(scroll)) <= 200);

      // Read at max_tokens = 200 MUST also return non-empty messages
      const read = (await index.execute({
        session_id: sessionId,
        max_tokens: 200,
      })) as SessionSearchReadResponse;
      assert.equal(read.found, true);
      assert.ok(read.messages.length >= 1, "Read at max_tokens=200 must never return empty messages[]");
      assert.equal(read.truncated, true);
      assert.ok(read.estimated_tokens <= 200);
      assert.ok(estimateShadowTextTokens(JSON.stringify(read)) <= 200);
    } finally {
      await index.dispose();
    }
  });

  it("10. Regression (Blocker 3): workspace filter runs in SQL BEFORE LIMIT in both Browse and Discovery (with LIKE escaping)", async () => {
    const sessionsDir = path.join(tmpRoot, "t10-sessions");
    const dbPath = path.join(tmpRoot, "t10-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const base = Date.UTC(2026, 10, 1, 0, 0, 0);

    // Oldest session (#0 of 60): target workspace with literal '_' and '%' chars
    writeZstdSessionArchive(
      sessionsDir,
      "--target-ws--",
      "session-oldest-target",
      makeSimpleSessionEvents({
        id: "session-oldest-target",
        cwd: "/work/target_special%repo",
        title: "Oldest Target Workspace Session",
        createdAt: base,
        messages: [
          {
            kind: "user",
            text: "Checking sharedCrossWorkspaceToken in the oldest target workspace",
          },
        ],
      }),
      base + 1000,
    );

    // 59 newer sessions in another workspace, each with multiple hits for the same token
    for (let i = 1; i <= 59; i++) {
      const ts = base + i * 60_000;
      writeZstdSessionArchive(
        sessionsDir,
        "--noise-ws--",
        `session-noise-${String(i).padStart(3, "0")}`,
        makeSimpleSessionEvents({
          id: `session-noise-${String(i).padStart(3, "0")}`,
          cwd: "/work/other-noise-repo",
          title: `Noise Session ${i} sharedCrossWorkspaceToken`,
          createdAt: ts,
          messages: [
            { kind: "user", text: `sharedCrossWorkspaceToken batch ${i} line 1` },
            { kind: "assistant", text: `sharedCrossWorkspaceToken batch ${i} line 2` },
            { kind: "user", text: `sharedCrossWorkspaceToken batch ${i} line 3` },
          ],
        }),
        ts + 1000,
      );
    }

    const index = new SessionSearchIndex({ sessionsDir, dbPath, syncBudgetMs: 10_000 });
    try {
      // Browse with limit=5 must STILL find the #60 oldest session when filtered by workspace
      const browseHit = (await index.execute({
        workspace: "target_special%repo",
        limit: 5,
      })) as SessionSearchBrowseResponse;
      assert.equal(browseHit.shape, "browse");
      assert.equal(browseHit.sessions.length, 1);
      assert.equal(browseHit.sessions[0]!.session_id, "session-oldest-target");

      // LIKE metacharacters '_' and '%' must be escaped (not wildcards!)
      const browseWildcardMiss = (await index.execute({
        workspace: "targetXspecial",
        limit: 5,
      })) as SessionSearchBrowseResponse;
      assert.equal(browseWildcardMiss.sessions.length, 0);

      const browsePercentWildcardMiss = (await index.execute({
        workspace: "other%repo",
        limit: 5,
      })) as SessionSearchBrowseResponse;
      assert.equal(
        browsePercentWildcardMiss.sessions.length,
        0,
        "Literal '%' in workspace filter must not act as SQL LIKE wildcard",
      );

      // Discovery with limit=3 must STILL find the #60 oldest session even though 59 newer
      // sessions (177+ messages) match the exact same query!
      const discHit = (await index.execute({
        query: "sharedCrossWorkspaceToken",
        workspace: "target_special%repo",
        limit: 3,
      })) as SessionSearchDiscoveryResponse;
      assert.equal(discHit.shape, "discovery");
      assert.equal(discHit.results.length, 1);
      assert.equal(discHit.results[0]!.session_id, "session-oldest-target");
    } finally {
      await index.dispose();
    }
  });

  it("11. Regression (t4 Scroll/Read post-pack counter overflow): 301-message Scroll(around_seq=150) and Read(readmanyy) strictly hold estimated_tokens <= max_tokens", async () => {
    const sessionsDir = path.join(tmpRoot, "t11-sessions");
    const dbPath = path.join(tmpRoot, "t11-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const base = Date.UTC(2026, 11, 19, 0, 0, 0);
    const body20k = "a".repeat(20_000);

    // Case A: 301 user messages, 20KB at seq 150, rest 'x' (Scroll around_seq: 150)
    const scrollMsgs: Parameters<typeof makeSimpleSessionEvents>[0]["messages"] = [];
    for (let i = 0; i < 301; i++) {
      scrollMsgs.push({
        kind: "user",
        text: i === 150 ? body20k : "x",
        time: base + i * 1000,
      });
    }
    writeZstdSessionArchive(
      sessionsDir,
      "--proj-t11--",
      "scrollmany",
      makeSimpleSessionEvents({
        id: "scrollmany",
        cwd: "/work/t11",
        title: "Scroll 301 Counter Overflow Repro",
        createdAt: base,
        messages: scrollMsgs,
      }),
      base + 400_000,
    );

    // Case B: 301 user messages, 20KB at seq 0, rest 'x' (Read session_id: 'readmanyy')
    const readMsgs: Parameters<typeof makeSimpleSessionEvents>[0]["messages"] = [];
    for (let i = 0; i < 301; i++) {
      readMsgs.push({
        kind: "user",
        text: i === 0 ? body20k : "x",
        time: base + i * 1000,
      });
    }
    writeZstdSessionArchive(
      sessionsDir,
      "--proj-t11--",
      "readmanyy",
      makeSimpleSessionEvents({
        id: "readmanyy",
        cwd: "/work/t11",
        title: "Read 301 Counter Overflow Repro",
        createdAt: base,
        messages: readMsgs,
      }),
      base + 401_000,
    );

    const index = new SessionSearchIndex({ sessionsDir, dbPath, syncBudgetMs: 10_000 });
    try {
      for (const budget of [200, 201, 202, 203, 204, 500, 501, 502, 503]) {
        const scrollRes = (await index.execute({
          session_id: "scrollmany",
          around_seq: 150,
          max_tokens: budget,
        })) as SessionSearchScrollResponse;
        const scrollActual = estimateShadowTextTokens(JSON.stringify(scrollRes));
        assert.equal(scrollRes.found, true);
        assert.ok(
          scrollRes.messages.some((m) => m.seq === 150),
          `Scroll at max_tokens=${budget} must preserve anchor seq 150`,
        );
        assert.equal(scrollRes.messages_before, scrollRes.messages[0]!.seq);
        assert.equal(
          scrollRes.messages_after,
          301 - 1 - scrollRes.messages[scrollRes.messages.length - 1]!.seq,
        );
        assert.ok(
          scrollRes.estimated_tokens <= budget,
          `Scroll estimated_tokens (${scrollRes.estimated_tokens}) must be <= max_tokens (${budget})`,
        );
        assert.ok(
          scrollActual <= budget,
          `Scroll serialized JSON tokens (${scrollActual}) must be <= max_tokens (${budget})`,
        );

        const readRes = (await index.execute({
          session_id: "readmanyy",
          max_tokens: budget,
        })) as SessionSearchReadResponse;
        const readActual = estimateShadowTextTokens(JSON.stringify(readRes));
        assert.equal(readRes.found, true);
        assert.ok(
          readRes.messages.some((m) => m.seq === 0),
          `Read at max_tokens=${budget} must preserve anchor seq 0`,
        );
        assert.equal(readRes.omitted_messages, 301 - readRes.messages.length);
        assert.ok(
          readRes.estimated_tokens <= budget,
          `Read estimated_tokens (${readRes.estimated_tokens}) must be <= max_tokens (${budget})`,
        );
        assert.ok(
          readActual <= budget,
          `Read serialized JSON tokens (${readActual}) must be <= max_tokens (${budget})`,
        );
      }
    } finally {
      await index.dispose();
    }
  });

  // -------------------------------------------------------------------------
  // v2 Hybrid Semantic Search Tests (Turn + Compaction Chunks, Backfill, RRF)
  // -------------------------------------------------------------------------

  /**
   * Helper: deterministic topic-axis mock embedder (8-dim L2-normalized vectors).
   * Assigns semantic topic axes based on rules so paraphrased queries with ZERO
   * BM25 lexical overlap can still align cleanly (or stay orthogonal for unrelated queries).
   */
  function makeTopicEmbedder(
    rules: Array<{ match: RegExp; axis: number; weight?: number }>,
    opts: {
      model?: string;
      dims?: number;
      onCall?: (texts: string[], mode: "document" | "query", signal?: AbortSignal) => void;
    } = {},
  ): SessionSearchEmbedder & { calls: Array<{ texts: string[]; mode: "document" | "query" }> } {
    const model = opts.model ?? "qwen3-embedding:0.6b";
    const dims = opts.dims ?? 8;
    const calls: Array<{ texts: string[]; mode: "document" | "query" }> = [];
    return {
      calls,
      async embed(texts, mode, options) {
        calls.push({ texts: [...texts], mode });
        opts.onCall?.(texts, mode, options?.signal);
        const vectors = texts.map((t) => {
          const vec = new Float32Array(dims);
          let hit = false;
          for (const rule of rules) {
            if (rule.match.test(t)) {
              vec[rule.axis % dims] = (vec[rule.axis % dims] ?? 0) + (rule.weight ?? 1);
              hit = true;
            }
          }
          if (!hit) {
            // Put unmatched text on the last axis so it stays orthogonal to topic axes 0..dims-2
            vec[dims - 1] = 1;
          }
          let sumSq = 0;
          for (let i = 0; i < dims; i++) sumSq += vec[i]! * vec[i]!;
          const norm = Math.sqrt(sumSq) || 1;
          for (let i = 0; i < dims; i++) vec[i] = vec[i]! / norm;
          return vec;
        });
        return { model, dims, vectors };
      },
    };
  }

  it("12. v1 -> v2 additive migration preserves existing messages & FTS5, backfills turn chunks, and incrementally extracts compaction summaries", async () => {
    const sessionsDir = path.join(tmpRoot, "t12-sessions");
    const dbPath = path.join(tmpRoot, "t12-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    const t0 = Date.UTC(2026, 11, 20, 9, 0, 0);
    // Write a real archive on disk that includes a compaction/summary event
    const archiveEvents: FixtureEvent[] = [
      { type: "session", version: 4, id: "v1-main-sess", createdAt: t0, cwd: "/work/v1" },
      { type: "session/title", seq: 1, time: t0 + 10, data: { title: "Legacy V1 Session" } },
      { type: "turn/start", seq: 2, time: t0 + 20, data: { turn: 1 } },
      {
        type: "user/message",
        seq: 3,
        time: t0 + 30,
        data: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Fix legacyV1Keyword in cache" }] },
      },
      {
        type: "assistant/message",
        seq: 4,
        time: t0 + 40,
        data: {
          turn: 1,
          message: { role: "assistant", content: [{ type: "text", text: "Patched legacyV1Keyword cleanly." }] },
        },
      },
      {
        type: "compaction/summary",
        seq: 5,
        time: t0 + 50,
        data: {
          turn: 1,
          summary: [
            {
              type: "text",
              text: "<CONTEXT_SUMMARY>\n## Decisions\nPreserved legacy V1 cache rows without re-decompressing archives.\n</CONTEXT_SUMMARY>",
            },
          ],
        },
      },
    ];
    const archivePath = writeZstdSessionArchive(
      sessionsDir,
      "--work-v1--",
      "v1-main-sess",
      archiveEvents,
      t0 + 1000,
    );
    const st = fs.statSync(archivePath);

    // Manually create a genuine v1 SQLite database (no compaction_indexed, no semantic tables, user_version=1)
    const v1Db = new DatabaseSync(dbPath);
    try {
      v1Db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE indexed_sessions (
          session_id TEXT PRIMARY KEY,
          file_path TEXT NOT NULL UNIQUE,
          mtime_ms INTEGER NOT NULL,
          size_bytes INTEGER NOT NULL,
          cwd TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL DEFAULT '',
          origin TEXT NOT NULL DEFAULT '',
          agent_preset TEXT NOT NULL DEFAULT '',
          started_at INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0,
          message_count INTEGER NOT NULL DEFAULT 0,
          preview TEXT NOT NULL DEFAULT '',
          content_indexed INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE session_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES indexed_sessions(session_id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          turn INTEGER NOT NULL DEFAULT 0,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
          tool_name TEXT NOT NULL DEFAULT '',
          timestamp INTEGER NOT NULL DEFAULT 0,
          content TEXT NOT NULL,
          raw_length INTEGER NOT NULL DEFAULT 0,
          UNIQUE(session_id, seq)
        );
        CREATE VIRTUAL TABLE session_messages_fts USING fts5(
          message_id UNINDEXED,
          session_id UNINDEXED,
          title,
          content,
          tokenize = 'unicode61 remove_diacritics 2'
        );
        PRAGMA user_version = 1;
      `);

      v1Db
        .prepare(
          `INSERT INTO indexed_sessions
           (session_id, file_path, mtime_ms, size_bytes, cwd, title, origin, agent_preset, started_at, updated_at, message_count, preview, content_indexed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        )
        .run(
          "v1-main-sess",
          archivePath,
          Math.floor(st.mtimeMs),
          st.size,
          "/work/v1",
          "Legacy V1 Session",
          "interactive",
          "agy",
          t0,
          t0 + 50,
          3,
          "Fix legacyV1Keyword in cache",
        );

      // Insert 3 messages with known IDs (including a tool message that must NOT enter turn chunks!)
      v1Db
        .prepare(
          `INSERT INTO session_messages (id, session_id, seq, turn, role, tool_name, timestamp, content, raw_length)
           VALUES (101, 'v1-main-sess', 0, 1, 'user', '', ?, 'Fix legacyV1Keyword in cache', 28)`,
        )
        .run(t0 + 30);
      v1Db
        .prepare(
          `INSERT INTO session_messages (id, session_id, seq, turn, role, tool_name, timestamp, content, raw_length)
           VALUES (102, 'v1-main-sess', 1, 1, 'tool', 'bash', ?, '[result bash] TOOL_ONLY_NOISE_999', 33)`,
        )
        .run(t0 + 35);
      v1Db
        .prepare(
          `INSERT INTO session_messages (id, session_id, seq, turn, role, tool_name, timestamp, content, raw_length)
           VALUES (103, 'v1-main-sess', 2, 1, 'assistant', '', ?, 'Patched legacyV1Keyword cleanly.', 32)`,
        )
        .run(t0 + 40);
      v1Db
        .prepare(
          `INSERT INTO session_messages_fts (message_id, session_id, title, content)
           VALUES (101, 'v1-main-sess', 'legacy v1 session', 'fix legacyv1keyword in cache')`,
        )
        .run();

      // Also insert a v1 subagent session (must NOT be turn-backfilled on migration)
      const subPath = path.join(sessionsDir, "--work-v1--", "v1-sub-1", "session.v4.jsonl.zstd");
      writeZstdSessionArchive(
        sessionsDir,
        "--work-v1--",
        "v1-sub-1",
        makeSimpleSessionEvents({
          id: "v1-sub-1",
          cwd: "/work/v1",
          origin: "subagent",
          title: "V1 Subagent",
          createdAt: t0,
          messages: [{ kind: "user", text: "Subagent message" }],
        }),
        t0 + 500,
      );
      const subSt = fs.statSync(subPath);
      v1Db
        .prepare(
          `INSERT INTO indexed_sessions
           (session_id, file_path, mtime_ms, size_bytes, cwd, title, origin, agent_preset, started_at, updated_at, message_count, preview, content_indexed)
           VALUES ('v1-sub-1', ?, ?, ?, '/work/v1', 'V1 Subagent', 'subagent', 'agy', ?, ?, 1, 'Subagent message', 1)`,
        )
        .run(subPath, Math.floor(subSt.mtimeMs), subSt.size, t0, t0 + 10);
      v1Db
        .prepare(
          `INSERT INTO session_messages (id, session_id, seq, turn, role, tool_name, timestamp, content, raw_length)
           VALUES (201, 'v1-sub-1', 0, 1, 'user', '', ?, 'Subagent message', 16)`,
        )
        .run(t0 + 10);
    } finally {
      v1Db.close();
    }

    // Open with v2 SessionSearchIndex: Read triggers ensureDb() migration BEFORE full directory compaction sync
    const index = new SessionSearchIndex({ sessionsDir, dbPath, syncBudgetMs: 5000 });
    try {
      const readRes = (await index.execute({ session_id: "v1-main-sess" })) as SessionSearchReadResponse;
      assert.equal(readRes.found, true);
      assert.deepEqual(
        readRes.messages.map((m) => m.id),
        [101, 102, 103],
        "v1 -> v2 migration must preserve exact existing session_messages rows",
      );

      // Inspect DB immediately after migration (before full syncStep)
      const inspectAfterMig = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const uv = inspectAfterMig.prepare("PRAGMA user_version;").get() as { user_version: number };
        assert.equal(uv.user_version, 2);

        const sessRow = inspectAfterMig
          .prepare("SELECT compaction_indexed FROM indexed_sessions WHERE session_id = 'v1-main-sess'")
          .get() as { compaction_indexed: number };
        assert.equal(sessRow.compaction_indexed, 0, "Migrated v1 session must start with compaction_indexed=0");

        const turnChunks = inspectAfterMig
          .prepare(
            "SELECT chunk_kind, chunk_index, anchor_seq, roles_mask, content FROM session_semantic_chunks WHERE session_id = 'v1-main-sess'",
          )
          .all() as Array<{
          chunk_kind: string;
          chunk_index: number;
          anchor_seq: number;
          roles_mask: number;
          content: string;
        }>;
        assert.equal(turnChunks.length, 1, "v1 -> v2 migration must backfill turn chunks from session_messages");
        assert.equal(turnChunks[0]!.chunk_kind, "turn");
        assert.equal(turnChunks[0]!.anchor_seq, 0);
        assert.equal(turnChunks[0]!.roles_mask, 3);
        assert.match(turnChunks[0]!.content, /legacyV1Keyword/);
        assert.ok(
          !turnChunks[0]!.content.includes("TOOL_ONLY_NOISE_999"),
          "Migrated turn chunk must skip tool messages",
        );

        const subChunks = inspectAfterMig
          .prepare("SELECT COUNT(*) AS cnt FROM session_semantic_chunks WHERE session_id = 'v1-sub-1'")
          .get() as { cnt: number };
        assert.equal(subChunks.cnt, 0, "v1 -> v2 migration must skip subagent sessions");
      } finally {
        inspectAfterMig.close();
      }

      // Now run normal budgeted syncStep(): extracts compaction/summary incrementally without wiping v1 message IDs!
      const syncStatus = await index.syncStep({ budgetMs: 5000 });
      assert.equal(syncStatus.pending_sessions, 0);

      const inspectAfterSync = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const msgIds = (
          inspectAfterSync
            .prepare("SELECT id FROM session_messages WHERE session_id = 'v1-main-sess' ORDER BY seq")
            .all() as Array<{ id: number }>
        ).map((r) => r.id);
        assert.deepEqual(
          msgIds,
          [101, 102, 103],
          "Incremental compaction extraction must NOT wipe or re-insert existing session_messages",
        );

        const sessRow = inspectAfterSync
          .prepare("SELECT compaction_indexed FROM indexed_sessions WHERE session_id = 'v1-main-sess'")
          .get() as { compaction_indexed: number };
        assert.equal(sessRow.compaction_indexed, 1, "compaction_indexed must flip to 1 after sync");

        const compChunks = inspectAfterSync
          .prepare(
            "SELECT chunk_kind, content FROM session_semantic_chunks WHERE session_id = 'v1-main-sess' AND chunk_kind = 'compaction'",
          )
          .all() as Array<{ chunk_kind: string; content: string }>;
        assert.equal(compChunks.length, 1);
        assert.match(compChunks[0]!.content, /Preserved legacy V1 cache rows/);
      } finally {
        inspectAfterSync.close();
      }
    } finally {
      await index.dispose();
    }
  });

  it("13. Turn chunk builder skips tool messages, caps <= 1400 chars, redacts secrets before storage/embedding, and preserves unchanged embeddings on live turn append", async () => {
    const sessionsDir = path.join(tmpRoot, "t13-sessions");
    const dbPath = path.join(tmpRoot, "t13-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const secretApiKey = "sk-proj-TURNSECRETKEYVALUE1234567890ABCD";
    const secretGhToken = "ghp_abcdefghij1234567890klmnopqrstuvwx";
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);

    // Direct unit check on buildTurnSemanticChunks
    const hugeUser = `User question with ${secretApiKey} ${"alpha beta gamma ".repeat(200)}`;
    const hugeAssistant = `Assistant answer with ${secretGhToken} ${"delta epsilon zeta ".repeat(200)}`;
    const directChunks = buildTurnSemanticChunks("Secret Title " + secretGhToken, [
      { seq: 0, turn: 1, role: "user", timestamp: t0, content: hugeUser },
      { seq: 1, turn: 1, role: "tool", timestamp: t0 + 1, content: "TOOL_OUTPUT_FORBIDDEN_MARKER" },
      { seq: 2, turn: 1, role: "assistant", timestamp: t0 + 2, content: "Early interim note" },
      { seq: 3, turn: 1, role: "assistant", timestamp: t0 + 3, content: hugeAssistant },
    ]);
    assert.equal(directChunks.length, 1);
    assert.ok(
      directChunks[0]!.content.length <= MAX_SEMANTIC_CHUNK_CHARS,
      `Turn chunk must be <= ${MAX_SEMANTIC_CHUNK_CHARS} chars (got ${directChunks[0]!.content.length})`,
    );
    assert.ok(!directChunks[0]!.content.includes("TOOL_OUTPUT_FORBIDDEN_MARKER"));
    assert.ok(!directChunks[0]!.content.includes(secretApiKey));
    assert.ok(!directChunks[0]!.content.includes(secretGhToken));
    assert.match(directChunks[0]!.content, /\[REDACTED_SECRET\]/);
    assert.match(directChunks[0]!.content, /\[REDACTED_GITHUB_TOKEN\]/);
    assert.match(directChunks[0]!.content, /Assistant answer with/);
    assert.equal(directChunks[0]!.anchorSeq, 0);
    assert.equal(directChunks[0]!.rolesMask, 3);

    // Integration test: live session with Turn 1 & Turn 2 -> embed -> append Turn 3 -> only Turn 3 re-embedded!
    const makeLiveEvents = (includeTurn3: boolean): FixtureEvent[] => {
      const msgs: Parameters<typeof makeSimpleSessionEvents>[0]["messages"] = [
        { kind: "user", turn: 1, text: `Turn 1 question with ${secretApiKey}` },
        { kind: "tool_call", turn: 1, callId: "tc-live-1", name: "bash", args: '{"cmd":"ls TOOL_ARG_SKIP_ME"}' },
        { kind: "tool_result", turn: 1, callId: "tc-live-1", text: "TOOL_RESULT_SKIP_ME_999" },
        { kind: "assistant", turn: 1, text: "Turn 1 final conclusion about caching." },
        { kind: "user", turn: 2, text: "Turn 2 question about connection pools." },
        { kind: "assistant", turn: 2, text: "Turn 2 conclusion about idle timeout." },
      ];
      if (includeTurn3) {
        msgs.push(
          { kind: "user", turn: 3, text: "Turn 3 brand new question about telemetry." },
          { kind: "assistant", turn: 3, text: "Turn 3 conclusion about metrics export." },
        );
      }
      return makeSimpleSessionEvents({
        id: "session-live-append",
        cwd: "/work/live",
        title: "Live Session Append",
        createdAt: t0,
        messages: msgs,
      });
    };

    writeZstdSessionArchive(sessionsDir, "--work-live--", "session-live-append", makeLiveEvents(false), t0 + 10_000);

    const embedder = makeTopicEmbedder([{ match: /Turn \d/, axis: 0 }]);
    const index = new SessionSearchIndex({
      sessionsDir,
      dbPath,
      embedder,
      embeddingBatchSize: 8,
      embeddingBackfillThrottleMs: 0,
    });
    try {
      await index.syncStep();
      const res1 = await index.embedPendingChunks();
      assert.equal(res1.embedded, 2, "Initial session must embed exactly 2 turn chunks");
      assert.equal(res1.remaining, 0);

      // Verify zero raw secrets and zero tool text were ever passed to embedder or stored in DB
      const sentTexts1 = embedder.calls.flatMap((c) => c.texts).join("\n");
      assert.ok(!sentTexts1.includes(secretApiKey), "Secret must be redacted BEFORE embedding");
      assert.ok(!sentTexts1.includes("TOOL_RESULT_SKIP_ME_999"), "Tool output must never be embedded");
      assert.ok(!sentTexts1.includes("TOOL_ARG_SKIP_ME"), "Tool call args must never be embedded");

      const inspectBefore = new DatabaseSync(dbPath, { readOnly: true });
      let beforeEmbRows: Array<{ chunk_id: number; chunk_index: number; updated_at: number }>;
      try {
        beforeEmbRows = inspectBefore
          .prepare(
            `SELECT e.chunk_id, c.chunk_index, e.updated_at
             FROM session_chunk_embeddings e
             JOIN session_semantic_chunks c ON c.id = e.chunk_id
             WHERE c.session_id = 'session-live-append'
             ORDER BY c.chunk_index ASC`,
          )
          .all() as Array<{ chunk_id: number; chunk_index: number; updated_at: number }>;
        assert.equal(beforeEmbRows.length, 2);
      } finally {
        inspectBefore.close();
      }

      // Append Turn 3 to the live archive (new mtime + size)
      writeZstdSessionArchive(sessionsDir, "--work-live--", "session-live-append", makeLiveEvents(true), t0 + 90_000);
      await index.syncStep();

      // Verify Turn 1 & Turn 2 embeddings survived re-index intact!
      const inspectMid = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const midEmbRows = inspectMid
          .prepare(
            `SELECT e.chunk_id, c.chunk_index, e.updated_at
             FROM session_chunk_embeddings e
             JOIN session_semantic_chunks c ON c.id = e.chunk_id
             WHERE c.session_id = 'session-live-append'
             ORDER BY c.chunk_index ASC`,
          )
          .all() as Array<{ chunk_id: number; chunk_index: number; updated_at: number }>;
        assert.deepEqual(
          midEmbRows,
          beforeEmbRows,
          "Unchanged Turn 1 & Turn 2 chunk IDs and embeddings must be preserved across re-index",
        );
      } finally {
        inspectMid.close();
      }

      const callsBeforeTurn3 = embedder.calls.length;
      const res2 = await index.embedPendingChunks();
      assert.equal(res2.embedded, 1, "Only the newly appended Turn 3 chunk should be embedded");
      assert.equal(embedder.calls.length, callsBeforeTurn3 + 1);
      assert.equal(embedder.calls[callsBeforeTurn3]!.texts.length, 1);
      assert.match(embedder.calls[callsBeforeTurn3]!.texts[0]!, /Turn 3 brand new question/);
    } finally {
      await index.dispose();
    }
  });

  it("14. Compaction summary parsing & heading/paragraph chunking (<= 1400 chars, heading prepend, redaction, anchor_seq, and caps)", async () => {
    const sessionsDir = path.join(tmpRoot, "t14-sessions");
    const dbPath = path.join(tmpRoot, "t14-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const secretKey = "sk-ant-COMPACTIONSECRET9876543210ABCDEF";
    const t0 = Date.UTC(2026, 11, 20, 11, 0, 0);

    const paraA = `Paragraph A detailing architecture decision with ${secretKey}. ${"design rationale detail ".repeat(34)}`;
    const paraB = `Paragraph B explaining rollback invariant. ${"migration safety detail ".repeat(34)}`;
    const paraC = `Paragraph C summarizing verification checklist. ${"integration test detail ".repeat(34)}`;
    assert.ok(paraA.length > 750 && paraB.length > 750 && paraC.length > 750);

    const summaryText = [
      "<CONTEXT_SUMMARY>",
      "This session is being continued from a previous conversation that ran out of context.",
      "The conversation is summarized below:",
      "",
      "## Architecture Decisions",
      paraA,
      "",
      paraB,
      "",
      paraC,
      "",
      "## Next Steps",
      "Deploy canary to staging cluster and observe p99 latency.",
      "</CONTEXT_SUMMARY>",
    ].join("\n");

    const events: FixtureEvent[] = [
      { type: "session", version: 4, id: "session-compact-parse", createdAt: t0, cwd: "/work/compact" },
      { type: "session/title", seq: 1, time: t0 + 10, data: { title: "Long Compaction Session" } },
      { type: "turn/start", seq: 2, time: t0 + 20, data: { turn: 1 } },
      {
        type: "user/message",
        seq: 3,
        time: t0 + 30,
        data: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Message zero" }] },
      },
      {
        type: "assistant/message",
        seq: 4,
        time: t0 + 40,
        data: { turn: 1, message: { role: "assistant", content: [{ type: "text", text: "Message one" }] } },
      },
      {
        type: "user/message",
        seq: 5,
        time: t0 + 50,
        data: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Message two right before compaction" }] },
      },
      // Compaction occurs right after messages[0..2] -> anchor_seq must be 2!
      {
        type: "compaction/summary",
        seq: 6,
        time: t0 + 60,
        data: {
          turn: 2,
          summary: [{ type: "text", text: summaryText }],
        },
      },
      {
        type: "assistant/message",
        seq: 7,
        time: t0 + 70,
        data: { turn: 2, message: { role: "assistant", content: [{ type: "text", text: "Message three after compaction" }] } },
      },
    ];

    writeZstdSessionArchive(sessionsDir, "--work-compact--", "session-compact-parse", events, t0 + 5000);

    const index = new SessionSearchIndex({ sessionsDir, dbPath });
    try {
      await index.syncStep();
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const compRows = db
          .prepare(
            `SELECT chunk_index, anchor_seq, turn, timestamp, roles_mask, content
             FROM session_semantic_chunks
             WHERE session_id = 'session-compact-parse' AND chunk_kind = 'compaction'
             ORDER BY chunk_index ASC`,
          )
          .all() as Array<{
          chunk_index: number;
          anchor_seq: number;
          turn: number;
          timestamp: number;
          roles_mask: number;
          content: string;
        }>;

        assert.ok(compRows.length >= 3, `Expected oversized summary to split into >= 3 chunks, got ${compRows.length}`);
        for (const r of compRows) {
          assert.ok(r.content.length <= MAX_SEMANTIC_CHUNK_CHARS, `Chunk exceeds 1400 chars: ${r.content.length}`);
          assert.equal(r.anchor_seq, 2, "Compaction anchor_seq must point to message boundary right before compaction");
          assert.equal(r.roles_mask, 0, "Compaction chunk must have roles_mask = 0");
          assert.ok(!r.content.includes("<CONTEXT_SUMMARY>"), "Wrapper tag must be stripped");
          assert.ok(!r.content.includes("</CONTEXT_SUMMARY>"), "Closing wrapper tag must be stripped");
          assert.ok(!r.content.includes("being continued from a previous conversation"), "Boilerplate header must be stripped");
          assert.ok(!r.content.includes(secretKey), "Secret must be redacted in compaction chunk");
        }
        // Every split chunk of the Architecture Decisions section must start with its active heading!
        const archChunks = compRows.filter((r) => r.content.includes("Paragraph "));
        assert.ok(archChunks.length >= 2, "Architecture Decisions section must span multiple chunks");
        for (const ac of archChunks) {
          assert.ok(
            ac.content.startsWith("## Architecture Decisions\n"),
            `Continuation chunk must prepend active heading, got: ${ac.content.slice(0, 60)}`,
          );
        }
      } finally {
        db.close();
      }
    } finally {
      await index.dispose();
    }

    // Verify per-event (24) and per-session (64) chunk caps directly
    const hugeEventBody = Array.from({ length: 40 }, (_, i) => `## Section ${i}\n${"word ".repeat(220)}`).join("\n\n");
    const singleEventChunks = buildCompactionSemanticChunks([
      { anchorSeq: 5, turn: 1, timestamp: t0, summaryText: hugeEventBody },
    ]);
    assert.equal(singleEventChunks.length, MAX_COMPACTION_CHUNKS_PER_EVENT);

    const multiEventChunks = buildCompactionSemanticChunks([
      { anchorSeq: 5, turn: 1, timestamp: t0, summaryText: hugeEventBody },
      { anchorSeq: 15, turn: 2, timestamp: t0 + 1000, summaryText: hugeEventBody },
      { anchorSeq: 25, turn: 3, timestamp: t0 + 2000, summaryText: hugeEventBody },
    ]);
    assert.equal(multiEventChunks.length, MAX_COMPACTION_CHUNKS_PER_SESSION);
  });

  it("15. Pure semantic Discovery (zero BM25 overlap via turn & compaction chunks), Hybrid RRF fusion boost, and similarity floor", async () => {
    const sessionsDir = path.join(tmpRoot, "t15-sessions");
    const dbPath = path.join(tmpRoot, "t15-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const t0 = Date.UTC(2026, 11, 20, 12, 0, 0);

    // Session A: Pure turn semantic match (ZERO lexical overlap with paraphrased query "cluster workload memory limit crash")
    writeZstdSessionArchive(
      sessionsDir,
      "--proj-k8s--",
      "sess-turn-semantic",
      makeSimpleSessionEvents({
        id: "sess-turn-semantic",
        cwd: "/work/infra",
        title: "Container Exit 137 Investigation",
        createdAt: t0,
        messages: [
          { kind: "user", turn: 1, text: "Our worker pods died with cgroups OOMKill status 137." },
          { kind: "assistant", turn: 1, text: "Raised RSS ceiling and tuned Go GOMEMLIMIT to prevent eviction." },
        ],
      }),
      t0 + 1000,
    );

    // Session B: Pure compaction semantic match (concept exists ONLY inside compaction/summary, NOT in session_messages!)
    writeZstdSessionArchive(
      sessionsDir,
      "--proj-pg--",
      "sess-compaction-semantic",
      [
        { type: "session", version: 4, id: "sess-compaction-semantic", createdAt: t0 + 2000, cwd: "/work/db" },
        { type: "session/title", seq: 1, time: t0 + 2010, data: { title: "Maintenance Window" } },
        { type: "turn/start", seq: 2, time: t0 + 2020, data: { turn: 1 } },
        {
          type: "user/message",
          seq: 3,
          time: t0 + 2030,
          data: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Start routine nightly check." }] },
        },
        {
          type: "assistant/message",
          seq: 4,
          time: t0 + 2040,
          data: { turn: 1, message: { role: "assistant", content: [{ type: "text", text: "Routine check completed." }] } },
        },
        {
          type: "compaction/summary",
          seq: 5,
          time: t0 + 2050,
          data: {
            turn: 1,
            summary: [
              {
                type: "text",
                text: "## Storage Cleanup\nExecuted autovacuum freeze to reclaim dead tuple bloat on ledger tables.",
              },
            ],
          },
        },
      ],
      t0 + 3000,
    );

    // Sessions for Hybrid RRF boost test (query: "circuit breaker retry"):
    // - sess-bm25-only: strong literal BM25 match (rank 1 BM25), orthogonal vector
    writeZstdSessionArchive(
      sessionsDir,
      "--proj-rrf--",
      "sess-bm25-only",
      makeSimpleSessionEvents({
        id: "sess-bm25-only",
        cwd: "/work/rrf",
        title: "circuit breaker retry circuit breaker retry",
        createdAt: t0 + 4000,
        messages: [
          { kind: "user", turn: 1, text: "circuit breaker retry circuit breaker retry notes unrelated_axis_marker" },
          { kind: "assistant", turn: 1, text: "circuit breaker retry documented." },
        ],
      }),
      t0 + 4500,
    );

    // - sess-both-channels: hits BOTH BM25 (rank 2 BM25) AND Vector (rank 1 Vector) -> MUST rank #1 under RRF!
    writeZstdSessionArchive(
      sessionsDir,
      "--proj-rrf--",
      "sess-both-channels",
      makeSimpleSessionEvents({
        id: "sess-both-channels",
        cwd: "/work/rrf",
        title: "Resilience Policy",
        createdAt: t0 + 5000,
        messages: [
          { kind: "user", turn: 1, text: "Configure retry backoff for upstream resilience_topic_strong." },
          { kind: "assistant", turn: 1, text: "Added exponential jitter and half-open probe for resilience_topic_strong." },
        ],
      }),
      t0 + 5500,
    );

    // - sess-vec-only: hits Vector only (rank 2 Vector, 0 BM25)
    writeZstdSessionArchive(
      sessionsDir,
      "--proj-rrf--",
      "sess-vec-only",
      makeSimpleSessionEvents({
        id: "sess-vec-only",
        cwd: "/work/rrf",
        title: "Upstream Guardrails",
        createdAt: t0 + 6000,
        messages: [
          { kind: "user", turn: 1, text: "Prevent cascading outage when downstream fails resilience_topic_medium." },
          { kind: "assistant", turn: 1, text: "Added shed-load bulkhead resilience_topic_medium." },
        ],
      }),
      t0 + 6500,
    );

    const embedder = makeTopicEmbedder([
      // Axis 0: Kubernetes OOMKill semantic topic (paraphrased query has 0 shared words!)
      { match: /OOMKill|GOMEMLIMIT|cluster workload memory limit crash/i, axis: 0, weight: 1 },
      // Axis 1: Postgres vacuum compaction semantic topic (paraphrased query has 0 shared words!)
      { match: /autovacuum|dead tuple bloat|database disk space reclamation/i, axis: 1, weight: 1 },
      // Axis 2: Resilience / circuit breaker topic
      { match: /resilience_topic_strong|circuit breaker retry/i, axis: 2, weight: 1 },
      { match: /resilience_topic_medium/i, axis: 2, weight: 0.85 },
      { match: /resilience_topic_medium/i, axis: 3, weight: 0.52 },
      // Axis 4: Unrelated query (low similarity ~0.25 with axis 0, strictly below MIN_SEMANTIC_SIMILARITY = 0.42)
      { match: /sourdough bread baking temperature/i, axis: 4, weight: 0.968 },
      { match: /sourdough bread baking temperature/i, axis: 0, weight: 0.25 },
      // Axis 5: Keep sess-bm25-only orthogonal to axis 2
      { match: /unrelated_axis_marker/i, axis: 5, weight: 10 },
    ]);

    const index = new SessionSearchIndex({
      sessionsDir,
      dbPath,
      embedder,
      embeddingBatchSize: 4,
      embeddingBackfillThrottleMs: 0,
    });
    try {
      const syncStatus = await index.syncStep();
      assert.ok((syncStatus.pending_embeddings ?? 0) >= 6);
      const backfilled = await index.embedPendingChunks();
      assert.equal(backfilled.remaining, 0);
      assert.ok(backfilled.embedded >= 6);

      // 1. Pure semantic hit via Turn chunk (0 BM25 overlap!)
      const turnSemantic = (await index.execute({
        query: "cluster workload memory limit crash",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(turnSemantic.search_mode, "hybrid");
      assert.equal(turnSemantic.results.length, 1);
      assert.equal(turnSemantic.results[0]!.session_id, "sess-turn-semantic");
      assert.deepEqual(turnSemantic.results[0]!.match_channels, ["vector"]);
      assert.equal(turnSemantic.results[0]!.anchor_seq, 0);
      assert.ok(turnSemantic.results[0]!.anchor, "Vector-only hit must resolve nearest anchor message");
      assert.match(turnSemantic.results[0]!.snippet, /OOMKill|GOMEMLIMIT/);

      // 2. Pure semantic hit via Compaction Summary chunk (0 BM25 overlap!)
      const compSemantic = (await index.execute({
        query: "database disk space reclamation",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(compSemantic.search_mode, "hybrid");
      assert.equal(compSemantic.results.length, 1);
      assert.equal(compSemantic.results[0]!.session_id, "sess-compaction-semantic");
      assert.deepEqual(compSemantic.results[0]!.match_channels, ["vector"]);
      assert.equal(compSemantic.results[0]!.anchor_seq, 1, "Compaction anchor must resolve to boundary message seq=1");
      assert.ok(compSemantic.results[0]!.anchor);
      assert.match(
        compSemantic.results[0]!.snippet,
        /autovacuum|dead tuple bloat/,
        "Vector-only compaction hit must fall back to matched redacted compaction chunk for snippet",
      );

      // 3. Hybrid RRF fusion boosts session hitting BOTH BM25 + Vector above single-channel hits!
      const rrfRes = (await index.execute({
        query: "circuit breaker retry",
        limit: 5,
      })) as SessionSearchDiscoveryResponse;
      assert.equal(rrfRes.search_mode, "hybrid");
      assert.equal(rrfRes.results.length, 3);
      assert.equal(
        rrfRes.results[0]!.session_id,
        "sess-both-channels",
        "Session hitting both BM25 + Vector must rank #1 via RRF",
      );
      assert.deepEqual(rrfRes.results[0]!.match_channels, ["bm25", "vector"]);
      assert.ok(rrfRes.results[0]!.score > rrfRes.results[1]!.score);

      // 4. Similarity floor rejects unrelated queries (sim ~ 0.25 < MIN_SEMANTIC_SIMILARITY = 0.42)
      assert.equal(MIN_SEMANTIC_SIMILARITY, 0.42);
      const unrelated = (await index.execute({
        query: "sourdough bread baking temperature",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(unrelated.search_mode, "hybrid");
      assert.equal(unrelated.results.length, 0, "Queries below similarity floor must return zero hits");
    } finally {
      await index.dispose();
    }
  });

  it("16. Strict filter parity across Vector & BM25 (role=tool/user/assistant, workspace, since/until, include_current, include_subagents) and pure-SQLite Scroll/Read/Browse", async () => {
    const sessionsDir = path.join(tmpRoot, "t16-sessions");
    const dbPath = path.join(tmpRoot, "t16-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const d1 = Date.UTC(2026, 11, 10, 12, 0, 0);
    const d2 = Date.UTC(2026, 11, 15, 12, 0, 0);
    const d3 = Date.UTC(2026, 11, 20, 12, 0, 0);

    // Session 1 (d1, ws=/work/alpha, user-only turn + tool message)
    writeZstdSessionArchive(
      sessionsDir,
      "--alpha--",
      "sess-user-only",
      makeSimpleSessionEvents({
        id: "sess-user-only",
        cwd: "/work/alpha",
        title: "Alpha User Only",
        createdAt: d1,
        messages: [
          { kind: "user", turn: 1, time: d1 + 1000, text: "TopicAlphaUserOnly semantic_parity_topic" },
          { kind: "tool_call", turn: 1, time: d1 + 2000, callId: "tc-p", name: "grep", args: '{"q":"toolOnlyLiteralXYZ"}' },
          { kind: "tool_result", turn: 1, time: d1 + 3000, callId: "tc-p", text: "Found toolOnlyLiteralXYZ in file.ts" },
        ],
      }),
      d1 + 5000,
    );

    // Session 2 (d2, ws=/work/beta, assistant-only turn)
    writeZstdSessionArchive(
      sessionsDir,
      "--beta--",
      "sess-asst-only",
      makeSimpleSessionEvents({
        id: "sess-asst-only",
        cwd: "/work/beta",
        title: "Beta Asst Only",
        createdAt: d2,
        messages: [
          { kind: "assistant", turn: 1, time: d2 + 1000, text: "TopicBetaAsstOnly semantic_parity_topic" },
        ],
      }),
      d2 + 5000,
    );

    // Session 3 (d2, ws=/work/alpha, compaction-only match — turn messages do NOT match semantic_parity_topic)
    writeZstdSessionArchive(
      sessionsDir,
      "--alpha--",
      "sess-compaction-only",
      [
        { type: "session", version: 4, id: "sess-compaction-only", createdAt: d2, cwd: "/work/alpha" },
        { type: "session/title", seq: 1, time: d2 + 10, data: { title: "Alpha Compaction Only" } },
        { type: "turn/start", seq: 2, time: d2 + 20, data: { turn: 1 } },
        {
          type: "user/message",
          seq: 3,
          time: d2 + 30,
          data: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Plain hello message." }] },
        },
        {
          type: "assistant/message",
          seq: 4,
          time: d2 + 40,
          data: { turn: 1, message: { role: "assistant", content: [{ type: "text", text: "Plain reply message." }] } },
        },
        {
          type: "compaction/summary",
          seq: 5,
          time: d2 + 50,
          data: {
            turn: 1,
            summary: [{ type: "text", text: "## Summary\nCompaction carries semantic_parity_topic exclusively." }],
          },
        },
      ],
      d2 + 6000,
    );

    // Session 4 (d3, ws=/work/alpha, live current session)
    writeZstdSessionArchive(
      sessionsDir,
      "--alpha--",
      "sess-current-live",
      makeSimpleSessionEvents({
        id: "sess-current-live",
        cwd: "/work/alpha",
        title: "Current Live",
        createdAt: d3,
        messages: [{ kind: "user", turn: 1, time: d3 + 1000, text: "Live semantic_parity_topic" }],
      }),
      d3 + 5000,
    );

    // Session 5 (d3, ws=/work/alpha, subagent session)
    writeZstdSessionArchive(
      sessionsDir,
      "--alpha--",
      "sess-subagent-vec",
      makeSimpleSessionEvents({
        id: "sess-subagent-vec",
        cwd: "/work/alpha",
        origin: "subagent",
        title: "Subagent Semantic",
        createdAt: d3,
        messages: [{ kind: "user", turn: 1, time: d3 + 1000, text: "Subagent semantic_parity_topic" }],
      }),
      d3 + 6000,
    );

    const embedder = makeTopicEmbedder([
      { match: /semantic_parity_topic|paraphrased_parity_probe/i, axis: 0, weight: 1 },
    ]);

    const index = new SessionSearchIndex({
      sessionsDir,
      dbPath,
      embedder,
      embeddingBatchSize: 16,
      embeddingBackfillThrottleMs: 0,
    });
    try {
      await index.syncStep({ includeSubagents: true });
      await index.embedPendingChunks();

      // 1. role: "tool" MUST skip vector channel completely (0 query embed calls!)
      const callsBeforeTool = embedder.calls.length;
      const toolSearch = (await index.execute({
        query: "paraphrased_parity_probe",
        role: "tool",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(toolSearch.search_mode, "bm25", "role='tool' must bypass vector channel");
      assert.equal(toolSearch.results.length, 0, "role='tool' must never return turn/compaction chunks");
      assert.equal(embedder.calls.length, callsBeforeTool, "role='tool' must make zero embed calls");

      const toolLiteral = (await index.execute({
        query: "toolOnlyLiteralXYZ",
        role: "tool",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(toolLiteral.search_mode, "bm25");
      assert.equal(toolLiteral.results.length, 1);
      assert.equal(toolLiteral.results[0]!.anchor?.role, "tool");

      // 2. role: "user" skips compaction chunks & assistant-only turns!
      const userSearch = (await index.execute(
        { query: "paraphrased_parity_probe", role: "user", limit: 8 },
        { currentSessionId: "sess-current-live" },
      )) as SessionSearchDiscoveryResponse;
      assert.equal(userSearch.search_mode, "hybrid");
      assert.deepEqual(
        userSearch.results.map((r) => r.session_id),
        ["sess-user-only"],
        "role='user' must match only user turns (skipping compaction, assistant-only, current, subagent)",
      );
      assert.equal(userSearch.results[0]!.anchor?.role, "user");

      // 3. role: "assistant" skips compaction chunks & user-only turns!
      const asstSearch = (await index.execute(
        { query: "paraphrased_parity_probe", role: "assistant", limit: 8 },
        { currentSessionId: "sess-current-live" },
      )) as SessionSearchDiscoveryResponse;
      assert.equal(asstSearch.search_mode, "hybrid");
      assert.deepEqual(
        asstSearch.results.map((r) => r.session_id),
        ["sess-asst-only"],
        "role='assistant' must match only assistant turns",
      );
      assert.equal(asstSearch.results[0]!.anchor?.role, "assistant");

      // 4. Omitted role includes BOTH turn and compaction chunks, while respecting current & subagent exclusion
      const defaultAll = (await index.execute(
        { query: "paraphrased_parity_probe", limit: 8 },
        { currentSessionId: "sess-current-live" },
      )) as SessionSearchDiscoveryResponse;
      const defaultIds = defaultAll.results.map((r) => r.session_id).sort();
      assert.deepEqual(defaultIds, ["sess-asst-only", "sess-compaction-only", "sess-user-only"]);

      // 5. workspace filter parity on vector hits
      const betaOnly = (await index.execute(
        { query: "paraphrased_parity_probe", workspace: "BETA", limit: 8 },
        { currentSessionId: "sess-current-live" },
      )) as SessionSearchDiscoveryResponse;
      assert.deepEqual(betaOnly.results.map((r) => r.session_id), ["sess-asst-only"]);

      // 6. since / until filter parity on vector hits
      const d1Only = (await index.execute(
        { query: "paraphrased_parity_probe", since: "2026-12-09", until: "2026-12-11", limit: 8 },
        { currentSessionId: "sess-current-live" },
      )) as SessionSearchDiscoveryResponse;
      assert.deepEqual(d1Only.results.map((r) => r.session_id), ["sess-user-only"]);

      // 7. include_current: true and include_subagents: true
      const withCurAndSub = (await index.execute(
        { query: "paraphrased_parity_probe", include_current: true, include_subagents: true, limit: 8 },
        { currentSessionId: "sess-current-live" },
      )) as SessionSearchDiscoveryResponse;
      const allIds = withCurAndSub.results.map((r) => r.session_id).sort();
      assert.deepEqual(allIds, [
        "sess-asst-only",
        "sess-compaction-only",
        "sess-current-live",
        "sess-subagent-vec",
        "sess-user-only",
      ]);

      // 8. Scroll, Read, Browse MUST remain 100% pure SQLite (zero embed calls!)
      const callsBeforeNonDiscovery = embedder.calls.length;
      await index.execute({ session_id: "sess-user-only", around_seq: 0, window: 2 });
      await index.execute({ session_id: "sess-user-only" });
      await index.execute({ limit: 10 });
      assert.equal(
        embedder.calls.length,
        callsBeforeNonDiscovery,
        "Scroll, Read, and Browse must make zero embedding calls",
      );
    } finally {
      await index.dispose();
    }
  });

  it("17. Graceful automatic fallback to search_mode='bm25' on embedder throw, null, timeout, or model mismatch", async () => {
    const sessionsDir = path.join(tmpRoot, "t17-sessions");
    const dbPath = path.join(tmpRoot, "t17-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const t0 = Date.UTC(2026, 11, 20, 14, 0, 0);
    writeZstdSessionArchive(
      sessionsDir,
      "--fallback--",
      "sess-fallback-1",
      makeSimpleSessionEvents({
        id: "sess-fallback-1",
        cwd: "/work/fallback",
        title: "Fallback Test",
        createdAt: t0,
        messages: [
          { kind: "user", turn: 1, text: "Investigate gracefulFallbackMarker42 in worker." },
          { kind: "assistant", turn: 1, text: "Verified gracefulFallbackMarker42 recovery." },
        ],
      }),
      t0 + 1000,
    );

    let behavior: "ok" | "throw" | "null" | "hang" | "wrong_model" = "ok";
    const flakyEmbedder: SessionSearchEmbedder = {
      async embed(texts, mode) {
        if (mode === "query") {
          if (behavior === "throw") throw new Error("Simulated Ollama 502 error");
          if (behavior === "null") return null;
          if (behavior === "hang") {
            return new Promise((resolve) => {
              const t = setTimeout(() => resolve(null), 5_000);
              t.unref?.();
            });
          }
          if (behavior === "wrong_model") {
            return { model: "other-embedding-model", dims: 4, vectors: [new Float32Array([1, 0, 0, 0])] };
          }
        }
        return {
          model: "qwen3-embedding:0.6b",
          dims: 4,
          vectors: texts.map(() => new Float32Array([1, 0, 0, 0])),
        };
      },
    };

    const index = new SessionSearchIndex({
      sessionsDir,
      dbPath,
      embedder: flakyEmbedder,
      queryEmbeddingTimeoutMs: 80,
      embeddingBackfillThrottleMs: 0,
    });
    try {
      await index.syncStep();
      await index.embedPendingChunks();

      for (const mode of ["throw", "null", "hang", "wrong_model"] as const) {
        behavior = mode;
        const start = Date.now();
        const res = (await index.execute({
          query: "gracefulFallbackMarker42",
        })) as SessionSearchDiscoveryResponse;
        const elapsed = Date.now() - start;
        assert.equal(res.search_mode, "bm25", `Expected bm25 fallback on ${mode}`);
        assert.equal(res.results.length, 1, `BM25 result must still be returned on ${mode}`);
        assert.equal(res.results[0]!.session_id, "sess-fallback-1");
        assert.deepEqual(res.results[0]!.match_channels, ["bm25"]);
        if (mode === "hang") {
          assert.ok(elapsed < 1000, `Query embedding timeout must fire promptly (elapsed ${elapsed}ms)`);
        }
      }
    } finally {
      await index.dispose();
    }
  });

  it("18. Strict estimated_tokens <= max_tokens on hybrid & vector-only results even at tight max_tokens=200", async () => {
    const sessionsDir = path.join(tmpRoot, "t18-sessions");
    const dbPath = path.join(tmpRoot, "t18-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const t0 = Date.UTC(2026, 11, 20, 15, 0, 0);
    const hugeAnchorBody = `${"semantic context payload ".repeat(400)} VECTOR_BUDGET_ANCHOR_BODY ${"trailing detail ".repeat(400)}`;
    writeZstdSessionArchive(
      sessionsDir,
      "--tight-hybrid--",
      "sess-tight-hybrid-9c9c3e32-678a-41b2",
      makeSimpleSessionEvents({
        id: "sess-tight-hybrid-9c9c3e32-678a-41b2",
        cwd: "/home/developer/very/long/workspace/path/for/hybrid-budget-testing",
        title: "超长混合向量搜索预算压测会话标题用于验证两百令牌极限场景",
        createdAt: t0,
        messages: [
          { kind: "user", turn: 1, text: hugeAnchorBody },
          { kind: "assistant", turn: 1, text: "Concluded vector budget stress test cleanly." },
        ],
      }),
      t0 + 1000,
    );

    const embedder = makeTopicEmbedder([
      { match: /VECTOR_BUDGET_ANCHOR_BODY|paraphrased_tight_budget_query/i, axis: 0, weight: 1 },
    ]);

    const index = new SessionSearchIndex({
      sessionsDir,
      dbPath,
      embedder,
      embeddingBackfillThrottleMs: 0,
    });
    try {
      await index.syncStep();
      await index.embedPendingChunks();

      for (const query of ["paraphrased_tight_budget_query", "VECTOR_BUDGET_ANCHOR_BODY"]) {
        for (const budget of [200, 350]) {
          const res = (await index.execute({
            query,
            max_tokens: budget,
          })) as SessionSearchDiscoveryResponse;
          const actualTokens = estimateShadowTextTokens(JSON.stringify(res));
          assert.equal(res.search_mode, "hybrid");
          assert.equal(res.results.length, 1);
          assert.ok(res.results[0]!.anchor, `Hybrid/vector query at max_tokens=${budget} must pack shrunk anchor`);
          assert.ok(
            res.estimated_tokens <= budget,
            `estimated_tokens (${res.estimated_tokens}) must be <= ${budget}`,
          );
          assert.ok(
            actualTokens <= budget,
            `actual serialized tokens (${actualTokens}) must be <= ${budget}`,
          );
        }
      }
    } finally {
      await index.dispose();
    }
  });

  it("19. Background throttled backfill cancels cleanly on dispose() and runtime adapter wires LiteMemClient.embed() with safe fallback", async () => {
    const sessionsDir = path.join(tmpRoot, "t19-sessions");
    const dbPath = path.join(tmpRoot, "t19-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const t0 = Date.UTC(2026, 11, 20, 16, 0, 0);
    const bgTokens = ["zephyralpha", "cobaltbravo", "velvetcharlie", "quartzdelta"];
    for (let i = 0; i < 4; i++) {
      writeZstdSessionArchive(
        sessionsDir,
        "--bg-cancel--",
        `sess-bg-${i}`,
        makeSimpleSessionEvents({
          id: `sess-bg-${i}`,
          cwd: "/work/bg",
          title: `BG Session ${i}`,
          createdAt: t0 + i * 1000,
          messages: [{ kind: "user", turn: 1, text: `Background backfill content item ${i} ${bgTokens[i]}` }],
        }),
        t0 + i * 2000,
      );
    }

    let firstBatchStartedResolve!: () => void;
    const firstBatchStarted = new Promise<void>((r) => {
      firstBatchStartedResolve = r;
    });
    let embedSignalAborted = false;

    const slowCancellableEmbedder: SessionSearchEmbedder = {
      async embed(_texts, _mode, options) {
        firstBatchStartedResolve();
        return new Promise((resolve) => {
          if (options?.signal?.aborted) {
            embedSignalAborted = true;
            resolve(null);
            return;
          }
          const onAbort = (): void => {
            embedSignalAborted = true;
            clearTimeout(timer);
            resolve(null);
          };
          const timer = setTimeout(() => {
            options?.signal?.removeEventListener("abort", onAbort);
            resolve(null);
          }, 10_000);
          timer.unref?.();
          options?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };

    const bgIndex = new SessionSearchIndex({
      sessionsDir,
      dbPath,
      embedder: slowCancellableEmbedder,
      embeddingBatchSize: 2,
      embeddingBackfillThrottleMs: 250,
      enableBackgroundEmbeddingBackfill: true,
    });
    await bgIndex.syncStep();
    await firstBatchStarted;

    const disposeStart = Date.now();
    await bgIndex.dispose();
    const disposeElapsed = Date.now() - disposeStart;
    assert.equal(embedSignalAborted, true, "dispose() must abort in-flight background embedding backfill");
    assert.ok(disposeElapsed < 1000, `dispose() must unwind promptly (took ${disposeElapsed}ms)`);

    // Verify LiteMemDshAdapter runtime wiring calls client.embed() and safely degrades on LiteMemClientError
    const host = new MinimalDshHost();
    let clientEmbedCalls = 0;
    let shouldFailEmbed = false;
    const mockClient = {
      async embed(params: { texts: string[]; mode?: string }) {
        clientEmbedCalls++;
        if (shouldFailEmbed) {
          throw new LiteMemClientError("Embedding disabled", "EMBEDDING_DISABLED", 503);
        }
        return {
          model: "qwen3-embedding:0.6b",
          dims: 4,
          vectors: params.texts.map((t) =>
            /zephyralpha|conceptualzeroprobe/i.test(t)
              ? new Float32Array([1, 0, 0, 0])
              : new Float32Array([0, 1, 0, 0]),
          ),
        };
      },
    } as unknown as LiteMemClient;

    const adapterDbPath = path.join(tmpRoot, "t19-cache", "adapter-sessions.sqlite");
    const adapter = new LiteMemDshAdapter(
      host.ctx,
      {
        enableSessionSearch: true,
        sessionsDir,
        sessionSearchDbPath: adapterDbPath,
      },
      mockClient,
    );
    adapter.mount();
    try {
      const idx = adapter.getSessionSearchIndex();
      assert.ok(idx, "Adapter must mount SessionSearchIndex");
      await idx.syncStep();
      const embRes = await idx.embedPendingChunks();
      assert.equal(embRes.embedded, 4);
      assert.ok(clientEmbedCalls >= 1);

      const tool = host.registeredTools.get("session_search")!;
      const hybridViaTool = (await tool.execute(
        { query: "conceptualzeroprobe" },
        {},
      )) as SessionSearchDiscoveryResponse;
      assert.equal(hybridViaTool.search_mode, "hybrid");
      assert.equal(hybridViaTool.results.length, 1);
      assert.equal(hybridViaTool.results[0]!.session_id, "sess-bg-0");
      assert.equal(hybridViaTool.index_status.embedded_chunks, 4);
      assert.equal(hybridViaTool.index_status.pending_embeddings, 0);

      // Simulate litemem.service returning 503 EMBEDDING_DISABLED -> graceful BM25 fallback, never throws!
      shouldFailEmbed = true;
      const bm25ViaTool = (await tool.execute(
        { query: "zephyralpha" },
        {},
      )) as SessionSearchDiscoveryResponse;
      assert.equal(bm25ViaTool.search_mode, "bm25");
      assert.equal(bm25ViaTool.results.length, 1);
      assert.equal(bm25ViaTool.results[0]!.session_id, "sess-bg-0");
    } finally {
      await adapter.dispose();
    }
  });

  it("20. Regression (Auditor Blocker 1): concurrent re-index during in-flight embedPendingChunks() never commits stale vector onto mutated chunk", async () => {
    const sessionsDir = path.join(tmpRoot, "t20-sessions");
    const dbPath = path.join(tmpRoot, "t20-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const t0 = Date.UTC(2026, 11, 21, 9, 0, 0);
    writeZstdSessionArchive(
      sessionsDir,
      "--race--",
      "sess-embed-race",
      makeSimpleSessionEvents({
        id: "sess-embed-race",
        cwd: "/work/race",
        title: "Race Test",
        createdAt: t0,
        messages: [
          { kind: "user", turn: 1, text: "alphaTopicContent initial payload" },
          { kind: "assistant", turn: 1, text: "alphaTopicContent reply" },
        ],
      }),
      t0 + 1000,
    );

    let releaseFirstEmbed!: () => void;
    const firstEmbedGate = new Promise<void>((resolve) => {
      releaseFirstEmbed = resolve;
    });
    let firstEmbedStartedResolve!: () => void;
    const firstEmbedStarted = new Promise<void>((resolve) => {
      firstEmbedStartedResolve = resolve;
    });

    let docCallCount = 0;
    const raceEmbedder: SessionSearchEmbedder = {
      async embed(texts, mode) {
        if (mode === "document") {
          docCallCount++;
          if (docCallCount === 1) {
            firstEmbedStartedResolve();
            await firstEmbedGate;
            // Return distinct alpha vector [1, 0, 0, 0]
            return {
              model: "qwen3-embedding:0.6b",
              dims: 4,
              vectors: texts.map(() => new Float32Array([1, 0, 0, 0])),
            };
          }
          // Return distinct beta vector [0, 1, 0, 0]
          return {
            model: "qwen3-embedding:0.6b",
            dims: 4,
            vectors: texts.map(() => new Float32Array([0, 1, 0, 0])),
          };
        }
        // Query mode
        return {
          model: "qwen3-embedding:0.6b",
          dims: 4,
          vectors: texts.map((q) =>
            /probealpha/i.test(q) ? new Float32Array([1, 0, 0, 0]) : new Float32Array([0, 1, 0, 0]),
          ),
        };
      },
    };

    const index = new SessionSearchIndex({
      sessionsDir,
      dbPath,
      embedder: raceEmbedder,
      embeddingBatchSize: 4,
      embeddingBackfillThrottleMs: 0,
    });
    try {
      await index.syncStep();

      // Start embedding "alpha" (bounded to 1 batch so we can inspect post-race state)
      const pendingEmbedPromise = index.embedPendingChunks({ maxBatches: 1 });
      await firstEmbedStarted;

      // Concurrently mutate archive from "alpha" -> "beta" and re-index while embedder is still in flight!
      writeZstdSessionArchive(
        sessionsDir,
        "--race--",
        "sess-embed-race",
        makeSimpleSessionEvents({
          id: "sess-embed-race",
          cwd: "/work/race",
          title: "Race Test",
          createdAt: t0,
          messages: [
            { kind: "user", turn: 1, text: "betaTopicContent completely updated payload" },
            { kind: "assistant", turn: 1, text: "betaTopicContent updated reply" },
          ],
        }),
        t0 + 50_000,
      );
      await index.syncStep();

      // Release the delayed "alpha" embedding response
      releaseFirstEmbed();
      const firstResult = await pendingEmbedPromise;

      // Stale "alpha" vector MUST NOT be committed onto "beta", and "beta" MUST remain pending!
      assert.equal(firstResult.embedded, 0, "Stale vector for mutated chunk must be skipped");
      assert.equal(firstResult.remaining, 1, "Mutated beta chunk must remain pending");

      const inspectAfterRace = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const embCount = inspectAfterRace
          .prepare("SELECT COUNT(*) AS cnt FROM session_chunk_embeddings")
          .get() as { cnt: number };
        assert.equal(embCount.cnt, 0, "Zero stale embeddings may be committed onto mutated chunk");
      } finally {
        inspectAfterRace.close();
      }

      // Next pass embeds "beta" cleanly with beta's vector [0, 1, 0, 0]!
      const secondResult = await index.embedPendingChunks();
      assert.equal(secondResult.embedded, 1);
      assert.equal(secondResult.remaining, 0);

      const alphaProbe = (await index.execute({
        query: "probealpha",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(alphaProbe.search_mode, "hybrid");
      assert.equal(alphaProbe.results.length, 0, "Stale alpha vector must NOT match mutated beta session");

      const betaProbe = (await index.execute({
        query: "probebeta",
      })) as SessionSearchDiscoveryResponse;
      assert.equal(betaProbe.search_mode, "hybrid");
      assert.equal(betaProbe.results.length, 1, "Fresh beta vector must match mutated beta session");
      assert.equal(betaProbe.results[0]!.session_id, "sess-embed-race");
      assert.match(betaProbe.results[0]!.anchor?.content ?? "", /betaTopicContent/);
    } finally {
      await index.dispose();
    }
  });

  it("21. Regression (Auditor Blocker 2): role + since/until respects exact message timestamps within the same turn (user@t+1s, assistant@t+30s)", async () => {
    const sessionsDir = path.join(tmpRoot, "t21-sessions");
    const dbPath = path.join(tmpRoot, "t21-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const t0 = Date.UTC(2026, 11, 21, 10, 0, 0);
    const tUser = t0 + 1_000;
    const tBoundary = t0 + 5_000;
    const tAssistant = t0 + 30_000;

    writeZstdSessionArchive(
      sessionsDir,
      "--turn-bounds--",
      "sess-same-turn-bounds",
      makeSimpleSessionEvents({
        id: "sess-same-turn-bounds",
        cwd: "/work/bounds",
        title: "Same-Turn Timestamp Bounds",
        createdAt: t0,
        messages: [
          { kind: "user", turn: 1, time: tUser, text: "Ask about distributed consensus lockstep." },
          {
            kind: "assistant",
            turn: 1,
            time: tAssistant,
            text: "Explained Raft quorum replication timing in detail.",
          },
        ],
      }),
      t0 + 40_000,
    );

    const embedder = makeTopicEmbedder([
      { match: /distributed consensus|Raft quorum|paraphrasedconsensusprobe/i, axis: 0, weight: 1 },
    ]);

    const index = new SessionSearchIndex({
      sessionsDir,
      dbPath,
      embedder,
      embeddingBackfillThrottleMs: 0,
    });
    try {
      await index.syncStep();
      await index.embedPendingChunks();

      // Case 1: role="assistant" + until=t+5s -> MUST return 0 hits (assistant is at t+30s > t+5s!)
      const asstBeforeBoundary = (await index.execute({
        query: "paraphrasedconsensusprobe",
        role: "assistant",
        until: tBoundary,
      })) as SessionSearchDiscoveryResponse;
      assert.equal(asstBeforeBoundary.search_mode, "hybrid");
      assert.equal(
        asstBeforeBoundary.results.length,
        0,
        "role='assistant' with until=t+5s must EXCLUDE turn whose assistant message is at t+30s",
      );

      // Case 2: role="assistant" + since=t+5s -> MUST return the turn anchored at the t+30s assistant message!
      const asstAfterBoundary = (await index.execute({
        query: "paraphrasedconsensusprobe",
        role: "assistant",
        since: tBoundary,
      })) as SessionSearchDiscoveryResponse;
      assert.equal(asstAfterBoundary.search_mode, "hybrid");
      assert.equal(
        asstAfterBoundary.results.length,
        1,
        "role='assistant' with since=t+5s must INCLUDE turn whose assistant message is at t+30s",
      );
      assert.equal(asstAfterBoundary.results[0]!.session_id, "sess-same-turn-bounds");
      assert.equal(asstAfterBoundary.results[0]!.anchor?.role, "assistant");
      assert.equal(asstAfterBoundary.results[0]!.anchor?.timestamp, tAssistant);
      assert.equal(asstAfterBoundary.results[0]!.anchor_seq, 1);

      // Case 3: role="user" + until=t+5s -> MUST include the t+1s user message; role="user" + since=t+5s -> 0 hits
      const userBeforeBoundary = (await index.execute({
        query: "paraphrasedconsensusprobe",
        role: "user",
        until: tBoundary,
      })) as SessionSearchDiscoveryResponse;
      assert.equal(userBeforeBoundary.results.length, 1);
      assert.equal(userBeforeBoundary.results[0]!.anchor?.role, "user");
      assert.equal(userBeforeBoundary.results[0]!.anchor?.timestamp, tUser);

      const userAfterBoundary = (await index.execute({
        query: "paraphrasedconsensusprobe",
        role: "user",
        since: tBoundary,
      })) as SessionSearchDiscoveryResponse;
      assert.equal(userAfterBoundary.results.length, 0);
    } finally {
      await index.dispose();
    }
  });

  it("22. Regression (Auditor Blocker 3): control-char & JSON-escaping queries/session_ids strictly hold estimated_tokens <= 200 (BM25, Hybrid, Scroll, Read)", async () => {
    const sessionsDir = path.join(tmpRoot, "t22-sessions");
    const dbPath = path.join(tmpRoot, "t22-cache", "sessions-fts.sqlite");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const t0 = Date.UTC(2026, 11, 21, 11, 0, 0);
    writeZstdSessionArchive(
      sessionsDir,
      "--ctrl-budget--",
      "sess-ctrl-budget",
      makeSimpleSessionEvents({
        id: "sess-ctrl-budget",
        cwd: "/work/ctrl",
        title: "Control Budget Test",
        createdAt: t0,
        messages: [{ kind: "user", turn: 1, text: "Normal session content for control budget probe." }],
      }),
      t0 + 1000,
    );

    const ctrlQuery = `x${"\x01".repeat(120)}`;
    const quoteEscapeQuery = `x${'\\"'.repeat(80)}`;
    const ctrlSessionId = `s${"\x01".repeat(120)}`;

    // 1. Pure BM25 index (no embedder)
    const bm25Index = new SessionSearchIndex({ sessionsDir, dbPath });
    try {
      for (const q of [ctrlQuery, quoteEscapeQuery]) {
        const res = (await bm25Index.execute({
          query: q,
          max_tokens: 200,
        })) as SessionSearchDiscoveryResponse;
        const actual = estimateShadowTextTokens(JSON.stringify(res));
        assert.equal(res.search_mode, "bm25");
        assert.ok(
          res.estimated_tokens <= 200,
          `BM25 estimated_tokens (${res.estimated_tokens}) must be <= 200`,
        );
        assert.ok(actual <= 200, `BM25 actual JSON tokens (${actual}) must be <= 200`);
        assert.ok(!res.query.includes("\x01"), "Control characters must be sanitized from echoed query");
      }

      // Also verify Scroll & Read with control-char unknown session_id at max_tokens=200
      const scrollRes = (await bm25Index.execute({
        session_id: ctrlSessionId,
        around_seq: 0,
        max_tokens: 200,
      })) as SessionSearchScrollResponse;
      assert.ok(scrollRes.estimated_tokens <= 200);
      assert.ok(estimateShadowTextTokens(JSON.stringify(scrollRes)) <= 200);

      const readRes = (await bm25Index.execute({
        session_id: ctrlSessionId,
        max_tokens: 200,
      })) as SessionSearchReadResponse;
      assert.ok(readRes.estimated_tokens <= 200);
      assert.ok(estimateShadowTextTokens(JSON.stringify(readRes)) <= 200);
    } finally {
      await bm25Index.dispose();
    }

    // 2. Hybrid index (with embedder + cached embeddings)
    const hybridDbPath = path.join(tmpRoot, "t22-cache", "sessions-hybrid.sqlite");
    const embedder = makeTopicEmbedder([{ match: /./, axis: 0, weight: 1 }]);
    const hybridIndex = new SessionSearchIndex({
      sessionsDir,
      dbPath: hybridDbPath,
      embedder,
      embeddingBackfillThrottleMs: 0,
    });
    try {
      await hybridIndex.syncStep();
      await hybridIndex.embedPendingChunks();

      for (const q of [ctrlQuery, quoteEscapeQuery]) {
        const res = (await hybridIndex.execute({
          query: q,
          max_tokens: 200,
        })) as SessionSearchDiscoveryResponse;
        const actual = estimateShadowTextTokens(JSON.stringify(res));
        assert.equal(res.search_mode, "hybrid");
        assert.ok(
          res.estimated_tokens <= 200,
          `Hybrid estimated_tokens (${res.estimated_tokens}) must be <= 200`,
        );
        assert.ok(actual <= 200, `Hybrid actual JSON tokens (${actual}) must be <= 200`);
        assert.ok(!res.query.includes("\x01"), "Control characters must be sanitized from echoed query");
      }
    } finally {
      await hybridIndex.dispose();
    }
  });
});
