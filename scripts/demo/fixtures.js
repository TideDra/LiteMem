// These local replies simulate DSH session events and Web Manager endpoints.
const scope = "repo:/work/shop";
const now = Date.UTC(2026, 3, 12, 14, 0);
Date.now = () => now;
const memories = [
  ["skill", "Isolate SQLite test workers", "Set up parallel tests without database locks.", [
    "1. Give each worker a unique database path.",
    "    const db = join(tmpDir, workerId + '.sqlite')",
    "",
    "2. Run migrations once for each new file.",
    "3. Close the connection before removing the file.",
    "",
    "Verify with two or more parallel workers. Confirm the paths differ and rerun the suite.",
  ].join("\n")],
  ["experience", "SQLITE_BUSY in parallel CI tests", "Investigate intermittent database locks.",
    "Give each test worker its own SQLite file. Increasing the busy timeout only hid the race."],
  ["preference", "Include a regression test", "Fix a reported bug.", "Write a failing test first, then verify the fix."],
  ["fact", "Checkout fixtures", "Run integration tests.", "The checkout suite seeds one order per worker."],
  ["experience", "Clean up after a failed run", "Retry the checkout suite.", "Remove orphaned fixtures before retrying."],
].map(([kind, title, applies_when, content], i) => ({
  id: "demo0" + (i + 1), kind, scope: i === 2 ? "global" : scope, title, applies_when, content,
  status: "active", origin: i === 2 ? "user" : "agent", pinned: i === 2,
  created_at: now - 86400000, updated_at: now - i * 3600000, recall_count: i,
  last_recalled_at: i ? now - i * 3600000 : null, source_session: "demo",
}));
const [skill, fix] = memories;
const replies = {
  health: { embedding_enabled: true, active_embeddings: memories.length,
    embedding_model: "qwen3-embedding:0.6b", active_memories: memories.length },
  doctor: { summary: { pinned_preference_tokens: 24, bootstrap_max_tokens: 5000 } },
  consolidator: {},
  memories: { memories, total: memories.length, scopes: ["global", scope],
    counts_by_kind: { preference: 1, experience: 2, skill: 1, fact: 1 },
    counts_by_status: { active: memories.length, superseded: 0, deleted: 0 } },
  memory: { memory: skill },
  revisions: { items: [{ rev_id: 2, action: "update", memory_id: skill.id, created_at: now,
    source_session: "demo", reason: "Added a cleanup step after verifying the fix." }] },
  "session-activity": { ok: true, turns: [{ turn: 1, writes: [
    { ...skill, timestamp: now, revisionId: 2, action: "update", triggerReason: "turn_end_throttle" },
  ] }] },
};
window.fetch = async (url) => {
  const endpoint = new URL(url, "https://fixture.invalid").pathname.split("/").pop();
  if (!Object.hasOwn(replies, endpoint)) throw new Error("Unexpected request");
  return Response.json(replies[endpoint]);
};
window.EventSource = undefined;

const React = load("client.react.js");
modules.set("react", { exports: React });
const { createRoot } = load("client.react-dom-client.js");
const turn = load("@local/dsh-litemem-memory");
const manager = load("@local/dsh-litemem-manager");
turn.apply({});
manager.apply({});

function chatSnapshot(live) {
  const content = `<litemem-recall source="fork-watcher">
<litemem-memory id="${fix.id}" kind="${fix.kind}" scope="${scope}">
Title: ${fix.title}
Applies when: ${fix.applies_when}
${fix.content}
</litemem-memory>
</litemem-recall>`;
  const location = { turn: 1, status: live ? "open" : "closed" };
  return {
    order: ["recall"], locations: { getTurn: () => ["recall"] },
    timeline: { turnOrder: [1], turns: new Map([[1, location]]) },
    nodes: new Map([["recall", {
      kind: "context", location: { kind: "step", turn: location },
      data: { time: now, source: { kind: "litemem-memory" }, content: [{ type: "text", text: content }] },
    }]]),
  };
}

const story = [
  ["A fresh session", "The user asks about flaky tests. The agent starts with a test run."],
  ["A new clue", "The tool error gives the Watcher a reason to search for past fixes."],
  ["A past fix", "The Watcher brings a relevant fix into the current turn while the agent works."],
  ["A better skill", "The Write Extractor saves a verified cleanup step for the next run."],
];
const panel = createRoot(document.querySelector("#activity"));
window.step = (index) => {
  const [title, description] = story[index];
  document.querySelector("#label").textContent = "0" + (index + 1) + "   /   PROACTIVE MEMORY";
  document.querySelector("#title").textContent = title;
  document.querySelector("#explain").textContent = description;
  document.querySelectorAll("#progress span").forEach((el, i) => el.classList.toggle("done", i <= index));
  document.querySelector("#answer").textContent = index === 3
    ? "I gave each worker a separate file and closed it before cleanup. The parallel tests now pass." : "";
  const live = index === 2;
  if (index >= 2) panel.render(React.createElement(live ? turn.RunningTurnMemoryDock : turn.TurnMemoryTail, {
    useChat: fn => fn(chatSnapshot(live)), sessionId: live ? "" : "demo", turn: { turn: 1 }, seq: 1,
  }));
};
window.showManager = () => {
  document.getElementById("stage").remove();
  createRoot(document.getElementById("manager")).render(React.createElement(manager.MemoryManagerPage));
};
window.step(0);
