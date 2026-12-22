# Contributing to LiteMem

Start with a small, reproducible case. A useful memory bug report describes what the agent knew at the start, which tool result changed the task, and what should have appeared on a later step. Use synthetic data throughout.

## Local checks

Use Node.js 26+, npm, and Git.

```sh
npm ci
npm run typecheck
npm test
```

The default suite uses isolated fixtures. It covers the core, DSH adapter, web manager, and evaluation runner. The full MemoryBench experiment runs separately.

`npm run test:integration` opts into local DSH checks. It requires a compatible DSH installation (tested with 0.2.3-alpha.4) and reads local DSH session archives. Run it only against sessions you are comfortable using for tests. Keep the output private.

## Where to make a change

- Start with [the agent loop](adapters/dsh/runtime.ts) for timing, context injection, or cancellation. Add a regression case under [adapter tests](adapters/dsh/test/).
- For ranking and memory writes, start with [the store](src/store.ts) and [core tests](test/). Exercise both keyword-only and hybrid search when changing retrieval.
- The [manager](adapters/dsh-manager/) is an optional plugin. Keep it usable independently of the agent loop.

Open a focused pull request with the behavior change, tests run, and any compatibility or migration notes. Use a temporary database and profile for manual tests. Leave real session archives, memory databases, configuration files, identifiers, and provider credentials out of the diff.
