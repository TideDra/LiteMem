# LiteMem core API guide

[Back to the DSH quickstart](../README.md#dsh-quickstart)

## Try the core locally

**To try the local core on its own**, follow the example below. It demonstrates storage and recall over HTTP. The Watcher, extraction, and automatic consolidation run in the adapter.

Use Node.js 26+, npm, and Git with port 1940 free. The SQLite core has zero runtime npm dependencies. Use the local Ollama model from the quickstart. This demo uses a fresh temporary directory.

```sh
export LITEMEM_EMBEDDING_URL=http://127.0.0.1:11434/v1
export LITEMEM_EMBEDDING_MODEL=qwen3-embedding:0.6b
export LITEMEM_EMBEDDING_API_KEY=''
export LITEMEM_EMBEDDING_QUERY_INSTRUCTION='Given a web search query, retrieve relevant passages that answer the query'
npx github:TideDra/LiteMem serve --db "$(mktemp -d)/demo.db"
```

In a second terminal, **save the fix**. The scope below is an example project identifier.

```sh
curl -fsS http://127.0.0.1:1940/v1/memories \
  -H 'Content-Type: application/json' \
  -d '{
    "kind": "experience",
    "scope": "repo:/work/shop",
    "title": "SQLITE_BUSY in parallel CI tests",
    "content": "Give each test worker its own SQLite file. Increasing the busy timeout only hid the race."
  }'
```

**Recall it** with just the error and a few clues.

```sh
curl -fsS http://127.0.0.1:1940/v1/recall \
  -H 'Content-Type: application/json' \
  -d '{"scope":"repo:/work/shop","query":"SQLITE_BUSY parallel tests"}'
```

Check for `mode: "hybrid"` and both `vector` and `bm25` in `results[0].channels`. This confirms both retrieval paths matched the fix. If you see `bm25_only`, check the embedding service and index.

Stop the demo with **Ctrl+C**. For everyday use, run `npx github:TideDra/LiteMem serve` to keep memories in `~/.litemem/litemem.db`. Set `LITEMEM_DB_PATH` to choose another file.

## Access the core over MCP

Other clients can read and write local memories through MCP, HTTP, or the [TypeScript API](../src/index.ts). Connecting over MCP alone does not activate the DSH Watcher, background extraction, or automatic consolidation.

| Client | Connection |
| --- | --- |
| MCP over Streamable HTTP | Point the client at the running server's `http://127.0.0.1:1940/mcp`. |
| MCP over stdio | Launch `npx --yes github:TideDra/LiteMem mcp-stdio` for direct local storage. |
| stdio client sharing a running server | Launch `npx --yes github:TideDra/LiteMem mcp-stdio --url http://127.0.0.1:1940/mcp`. |

The [MCP tools](../src/mcp.ts) are `memory_search`, `memory_get`, `memory_create`, `memory_update`, and `memory_delete`. The client decides when to call them. To try the demo from a connected agent, keep the demo server running and use HTTP or the stdio proxy.

> Search memory in scope `repo:/work/shop` for `SQLITE_BUSY`. What fixed our CI failures last time?

## How recall works

| When | Endpoint | What comes back |
| --- | --- | --- |
| A session starts | `POST /v1/bootstrap` | Pinned preferences and a compact title index within a token budget. |
| A new message arrives | `POST /v1/recall` | Candidates that pass relevance checks. An empty result is valid. |
| An agent searches explicitly | `POST /v1/search` | Ranked matches with retrieval channels and scores. Long skills include a preview and section headings. |
| The agent needs the full procedure | `GET /v1/memories/:id` | The complete record, also available through `memory_get`. |
