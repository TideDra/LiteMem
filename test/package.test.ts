import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as source from "../src/index.ts";

test("installed entry exports match the TypeScript API and the release version", async () => {
  const api = await import("litemem");
  assert.deepEqual(Object.keys(api).sort(), Object.keys(source).sort());
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(api.LITEMEM_VERSION, pkg.version);
});
