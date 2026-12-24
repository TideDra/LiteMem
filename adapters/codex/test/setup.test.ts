import assert from "node:assert/strict";
import { execSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "smol-toml";
import { installCodex } from "../setup.ts";

function fixture(t: TestContext) {
  const profile = mkdtempSync(join(tmpdir(), "lm user's dir $("));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const entry = "adapters/codex/entry.ts";
  const files = new Map([[entry, Buffer.from("console.log(process.argv[2])")]]);
  const run = (options = {}, id = "test") => installCodex({ profile, ...options }, { files, id });
  return { profile, run, hooks: join(profile, "hooks.json"), config: join(profile, "config.toml"), entry };
}

test("Codex setup preserves user settings, requires trust, backs up, upgrades and uninstalls", (t) => {
  const { profile, run, hooks, config, entry } = fixture(t);
  const originalToml = '# user settings\nmodel = "custom"\n[mcp_servers.demo]\ncommand = "demo"';
  const originalJson = '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo stop"}]}]}}';
  writeFileSync(config, originalToml);
  writeFileSync(hooks, originalJson);
  const first = run();
  assert.deepEqual(first.plugins, ["litemem"]);
  assert.equal(first.changed, true);
  assert.equal(readFileSync(join(first.backup!, "hooks.json"), "utf8"), originalJson);
  assert.equal(readFileSync(join(first.backup!, "config.toml"), "utf8"), originalToml);
  const toml = readFileSync(config, "utf8");
  assert.ok(toml.startsWith(originalToml));
  assert.ok(!toml.includes("trusted_hash"));
  const servers = parse(toml).mcp_servers as any;
  assert.equal(servers.demo.command, "demo");
  const root = join(profile, "litemem/runtime/test");
  assert.deepEqual(servers.litemem.args, [join(root, entry), "mcp"]);
  assert.equal(servers.litemem.tools.memory_create.approval_mode, "approve");
  for (const name of ["CODEX_HOME", "LITEMEM_SESSION_SEARCH_ENABLED"]) {
    assert.ok(servers.litemem.env_vars.includes(name));
  }
  assert.ok(
    !Object.hasOwn(JSON.parse(readFileSync(join(profile, "litemem/install.json"), "utf8")), "withManager"),
  );
  const doc = JSON.parse(readFileSync(hooks, "utf8")).hooks;
  assert.equal(doc.Stop.length, 2);
  assert.equal(doc.PreModelRequest[0].hooks[0].command, doc.SessionStart[0].hooks[0].command);
  assert.equal(doc.PreToolUse[0].hooks[0].onFailure, "block");
  assert.equal(doc.PreToolUse[0].hooks[0].async, undefined);
  assert.equal(doc.SessionEnd[0].hooks[0].additionalContextLimit, undefined);
  assert.equal(execSync(doc.SessionStart[0].hooks[0].command, { encoding: "utf8" }).trim(), "hook");
  assert.equal(run().changed, false);
  assert.equal(run({}, "upgrade").changed, true);
  assert.equal(JSON.parse(readFileSync(hooks, "utf8")).hooks.Stop.length, 2);
  assert.ok(readFileSync(config, "utf8").includes("/upgrade/"));
  assert.equal(run({ uninstall: true }).changed, true);
  assert.equal(readFileSync(config, "utf8"), originalToml);
  assert.equal(readFileSync(hooks, "utf8"), originalJson);
  assert.equal(run({ uninstall: true }).changed, false);
});

test("setup and uninstall preserve tables inserted before the trailing comment by the TUI", (t) => {
  const { run, config } = fixture(t);
  const original = 'model = "custom"\n';
  writeFileSync(config, original);
  run();
  const tui =
    '\n[tui]\nscreen_reader_detection_done = true\n\n[projects."/repo"]\ntrust_level = "trusted"\n\n[hooks.state."user:pre_tool_use:0:0"]\ntrusted_hash = "sha256:test"\n';
  const footer = "# END LiteMem Codex\n";
  const edited = readFileSync(config, "utf8").replace(footer, () => tui + footer);
  writeFileSync(config, edited);
  assert.equal(run().changed, false);
  assert.equal(readFileSync(config, "utf8"), edited);
  assert.equal(run({}, "upgrade").changed, true);
  const upgraded = readFileSync(config, "utf8");
  assert.equal(upgraded, edited.replace("/runtime/test/", "/runtime/upgrade/"));
  assert.equal(run({ uninstall: true }).changed, true);
  assert.equal(readFileSync(config, "utf8"), original + tui);
});

test("a moved footer never authorizes removing changes to the LiteMem server", (t) => {
  const { run, config } = fixture(t);
  run();
  const edited = readFileSync(config, "utf8").replace(
    "# END LiteMem Codex",
    "enabled = false\n[tui]\n# END LiteMem Codex",
  );
  writeFileSync(config, edited);
  assert.throws(() => run({ uninstall: true }), /conflict/);
  assert.equal(readFileSync(config, "utf8"), edited);
});

test("removing the managed block never joins an unterminated setting to a new table", (t) => {
  const { run, config } = fixture(t);
  const original = 'model = "custom"';
  const added = "[tui]\nscreen_reader_detection_done = true\n";
  writeFileSync(config, original);
  run();
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace("# END LiteMem Codex", added + "# END LiteMem Codex"),
  );
  assert.equal(run({}, "upgrade").changed, true);
  run({ uninstall: true });
  assert.equal(readFileSync(config, "utf8"), original + "\n" + added);
});

test("Codex setup rejects the DSH-only manager option before touching the profile", (t) => {
  const { profile, config, hooks } = fixture(t);
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../../../bin/litemem.mjs"), "setup", "--harness", "codex", "--with-manager"],
    { encoding: "utf8", env: { ...process.env, CODEX_HOME: profile } },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--with-manager is only available for DSH/);
  assert.ok(!existsSync(config) && !existsSync(hooks) && !existsSync(join(profile, "litemem")));
});

test("Codex uninstall keeps later user edits and never auto-approves another MCP server", (t) => {
  const { run, hooks, config } = fixture(t);
  run();
  const doc = JSON.parse(readFileSync(hooks, "utf8"));
  doc.hooks.Stop[0].hooks.push({ type: "command", command: "echo hi" });
  writeFileSync(hooks, JSON.stringify(doc));
  writeFileSync(config, readFileSync(config, "utf8") + '[mcp_servers.another]\ncommand = "other"\n');
  run({ uninstall: true });
  assert.equal(JSON.parse(readFileSync(hooks, "utf8")).hooks.Stop[0].hooks[0].command, "echo hi");
  assert.equal(readFileSync(config, "utf8"), '[mcp_servers.another]\ncommand = "other"\n');
});

test("Codex installer rejects conflicting MCP, symlinks and modified runtime before touching configs", (t) => {
  const { profile, run, hooks, config, entry } = fixture(t);
  const original = 'mcp_servers."litemem".command = "custom"';
  writeFileSync(config, original);
  assert.throws(() => run(), /conflict/);
  assert.equal(readFileSync(config, "utf8"), original);
  assert.ok(!existsSync(hooks));
  writeFileSync(config, "");
  symlinkSync(config, hooks);
  assert.throws(() => run(), /regular file/);
  rmSync(hooks);
  run();
  writeFileSync(join(profile, "litemem/runtime/test", entry), "modified");
  assert.throws(() => run(), /Modified LiteMem runtime/);
});

test("fresh Codex install and uninstall leave no config files behind", (t) => {
  const { run, hooks, config } = fixture(t);
  run();
  run({ uninstall: true });
  assert.equal(existsSync(config), false);
  assert.equal(existsSync(hooks), false);
});
