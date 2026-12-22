# Changelog

## 0.1.0-alpha.1 (unreleased)

First experimental release for DeepSeek Harness.

- The read-only Watcher can surface relevant memories after tool results during a turn. Incremental extraction and automatic consolidation can turn related experiences into reusable skills.
- The local SQLite service combines BM25 with vector search and records revisions for inspection and recovery.
- The DSH plugin shows reads and writes per turn. The optional manager adds memory editing, diagnostics, and restore.
- The Git-based CLI installs the plugins into an existing DSH profile and checks the configured embedding service.

DSH is the only fully supported harness. The local HTTP API requires a trusted environment. Review [security and privacy](SECURITY.md) before using real data.
