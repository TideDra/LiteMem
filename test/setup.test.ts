import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { startHttpServer } from "../src/server.ts";
import { MemoryStore } from "../src/store.ts";

const run = promisify(execFile);
const cli = join(import.meta.dirname, "../bin/litemem.mjs");
const memory = "@local/dsh-litemem-memory";
const manager = "@local/dsh-litemem-manager";

function isolated(t: TestContext, serviceUrl = "http://127.0.0.1:0") {
  const home = fs.mkdtempSync(join(tmpdir(), "litemem-setup-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const profile = join(home, "profiles/web");
  const manifest = join(profile, "package.json");
  const original = JSON.stringify({
    dependencies: { example: "1.0.0" },
    dsh: { profile: { bundles: ["example"], other: true } },
    custom: "keep",
  });
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(manifest, original);
  const env = { ...process.env, HOME: home, DSH_HOME: home, LITEMEM_URL: serviceUrl };
  async function setup(...args: string[]) {
    const { stdout } = await run(process.execPath, [cli, "setup", "--json", ...args], { cwd: home, env });
    return JSON.parse(stdout);
  }
  return { home, profile, manifest, original, setup };
}

describe("DSH setup", () => {
  it("installs durable bundles, keeps a byte-for-byte backup and safely repeats or repairs the install", async t => {
    const { home, profile, manifest, original, setup } = isolated(t);
    const first = await setup();
    assert.equal(first.changed, true);
    assert.equal(first.service.status, "unavailable");
    assert.deepEqual(first.plugins, [memory]);
    assert.equal(fs.readFileSync(first.backup, "utf8"), original);
    const second = await setup("--with-manager");
    assert.equal(second.changed, true);
    const updated = fs.readFileSync(manifest, "utf8");
    const pkg = JSON.parse(updated);
    assert.equal(pkg.custom, "keep");
    assert.equal(pkg.dsh.profile.other, true);
    assert.equal(pkg.dependencies.example, "1.0.0");
    assert.deepEqual(pkg.dsh.profile.bundles, ["example", memory, manager]);
    for (const name of [memory, manager]) {
      const link = join(profile, "node_modules", name);
      assert.equal(fs.realpathSync(link), fs.realpathSync(join(profile, pkg.dependencies[name].slice("link:".length))));
      assert.ok(fs.realpathSync(link).startsWith(fs.realpathSync(home)));
      assert.ok(fs.existsSync(join(link, "cordis.patch.yml")));
      assert.ok(fs.existsSync(join(link, "client.js")));
    }
    const third = await setup("--profile", profile);
    assert.equal(third.changed, false);
    assert.equal(third.backup, undefined);
    assert.equal(fs.readFileSync(manifest, "utf8"), updated);
    fs.unlinkSync(join(profile, "node_modules", memory));
    const repair = await setup();
    assert.equal(repair.changed, true);
    assert.equal(repair.backup, undefined);
    const result = await run(process.execPath, ["--input-type=module", "-e",
      `import {name} from "${memory}"; import {name as web} from "${manager}"; console.log(name, web);`,
    ], { cwd: profile });
    assert.equal(result.stdout.trim(), "litemem-memory litemem-manager");
  });

  it("refuses missing, non-DSH and conflicting profiles without replacing their files", async t => {
    const { home, profile, manifest, original, setup } = isolated(t);
    await assert.rejects(setup("--profile", join(home, "missing")), /Missing DSH profile/);
    fs.writeFileSync(manifest, "{}");
    await assert.rejects(setup(), /dsh.profile.bundles/);
    assert.equal(fs.readFileSync(manifest, "utf8"), "{}");
    fs.writeFileSync(manifest, original);
    const foreign = join(profile, "node_modules", manager);
    fs.mkdirSync(foreign, { recursive: true });
    fs.writeFileSync(join(foreign, "marker"), "unchanged");
    await assert.rejects(setup("--with-manager"), /Existing installation/);
    assert.equal(fs.readFileSync(join(foreign, "marker"), "utf8"), "unchanged");
    assert.equal(fs.readFileSync(manifest, "utf8"), original);
    assert.equal(fs.existsSync(join(profile, "node_modules", memory)), false);
  });

  it("checks a real query embedding through the server and reports failures without writing memories", async t => {
    let fail = false;
    const seen: string[] = [];
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { queryInstruction: "Find a fix" } },
      embeddingProvider: {
        enabled: true, model: "test-model",
        async embed(texts) {
          if (fail) throw new Error("simulated failure");
          seen.push(...texts);
          return [new Float32Array([1, 0])];
        },
      },
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    t.after(async () => { await server.close(); store.close(); });
    const { setup } = isolated(t, server.url);
    const ready = await setup();
    assert.deepEqual(ready.service, { status: "ready", model: "test-model", dims: 2 });
    assert.deepEqual(seen, ["Instruct: Find a fix\nQuery: LiteMem setup"]);
    fail = true;
    const degraded = await setup();
    assert.equal(degraded.service.status, "embedding_failed");
    assert.equal(degraded.changed, false);
    assert.equal(store.health().total_memories, 0);
  });

  it("materializes smol-toml in isolated DSH runtime so installed memory and manager plugins load config.toml standalone", async (t) => {
    const store = new MemoryStore({
      config: { dbPath: ":memory:", embedding: { enabled: false } },
    });
    const server = await startHttpServer(store, { host: "127.0.0.1", port: 0 });
    t.after(async () => {
      await server.close();
      store.close();
    });

    const { home, profile, manifest } = isolated(t);
    const configPath = join(home, "custom-litemem.toml");
    fs.writeFileSync(
      configPath,
      [
        "schema_version = 1",
        "[server]",
        `url = ${JSON.stringify(server.url)}`,
        "[recall]",
        'mode = "heuristic"',
        "limit = 7",
        "[consolidator]",
        "enabled = false",
        "write_threshold = 13",
        "[adapters.dsh.watcher]",
        "step_interval = 6",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    // Run `litemem setup --with-manager` WITHOUT LITEMEM_URL so checkService reads server.url from config.toml
    const envNoUrl: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      DSH_HOME: home,
      LITEMEM_CONFIG_PATH: configPath,
    };
    delete envNoUrl["LITEMEM_URL"];
    delete envNoUrl["LITEMEM_HOST"];
    delete envNoUrl["LITEMEM_PORT"];

    const { stdout } = await run(
      process.execPath,
      [cli, "setup", "--with-manager", "--json"],
      { cwd: home, env: envNoUrl },
    );
    const installed = JSON.parse(stdout);
    assert.equal(installed.changed, true);
    assert.equal(installed.service.status, "disabled");

    // Verify smol-toml is materialized inside the isolated .litemem/<id>/node_modules/smol-toml
    const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
    const memRel = pkg.dependencies[memory].slice("link:".length);
    const releaseRoot = join(profile, memRel, "..", "..");
    assert.ok(fs.existsSync(join(releaseRoot, "node_modules", "smol-toml", "package.json")));
    assert.ok(fs.existsSync(join(releaseRoot, "node_modules", "smol-toml", "LICENSE")));

    // Execute an isolated Node process from the DSH profile (outside repo node_modules)
    // and verify both installed plugins parse config.toml cleanly via materialized smol-toml.
    const isolatedEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      DSH_HOME: home,
      LITEMEM_CONFIG_PATH: configPath,
    };
    const probe = await run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `import { resolveAdapterConfig } from "${memory}";`,
          `import { resolveManagerConfig, readConsolidatorStateResponse } from "${manager}";`,
          `const dsh = resolveAdapterConfig();`,
          `const mgr = resolveManagerConfig();`,
          `const cons = await readConsolidatorStateResponse(null);`,
          `console.log(JSON.stringify({`,
          `  dshUrl: dsh.baseUrl,`,
          `  dshRecallMode: dsh.recallMode,`,
          `  dshRecallLimit: dsh.recallLimit,`,
          `  dshWatcherStep: dsh.readWatcherStepInterval,`,
          `  mgrUrl: mgr.baseUrl,`,
          `  consEnabled: cons.auto_enabled,`,
          `  consThreshold: cons.write_threshold,`,
          `}));`,
        ].join("\n"),
      ],
      { cwd: profile, env: isolatedEnv },
    );
    assert.deepEqual(JSON.parse(probe.stdout), {
      dshUrl: server.url,
      dshRecallMode: "heuristic",
      dshRecallLimit: 7,
      dshWatcherStep: 6,
      mgrUrl: server.url,
      consEnabled: false,
      consThreshold: 13,
    });
  });
});
