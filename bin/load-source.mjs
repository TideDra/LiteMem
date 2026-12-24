import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

// npx installs Git packages under node_modules, where Node skips native TS loading.
const adapters = new URL("../adapters/", import.meta.url).href;
const src = new URL("../src/", import.meta.url).href;
export async function loadSource(entry) {
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if ((!url.startsWith(src) && !url.startsWith(adapters)) || !url.endsWith(".ts")) return nextLoad(url, context);
      const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"));
      return { format: "module", source, shortCircuit: true };
    },
  });
  try {
    return await import(new URL(entry, src).href);
  } finally {
    hooks.deregister();
  }
}
