# Security and privacy

LiteMem is experimental. Keep the HTTP service on loopback and restrict access to the user account that owns the database. The API has no built-in authentication. A caller with access can read, change, or delete memories. Repository scopes affect retrieval and do not enforce access control.

The local database contains memory content and revision history. Soft deletion leaves recoverable data. DSH session search can also create a separate local index. Protect the database, index, backups, and profile as private files.

Embedding providers receive memory and query text. DSH can send conversation and tool context to its model provider for recall and extraction. When enabled, Reminder review also sends that context and the unsent draft to the main model provider. LiteMem does not dispatch local tools for the reviewer. When hosted search is enabled, the provider can execute searches during review and send queries to external services. Review suggestions can appear in the session's plugin context. Check the configured endpoints and keys before using sensitive projects.

## Codex CLI

The experimental Codex adapter starts a local worker on demand. Sessions in the same Codex home can share this worker. It connects to the official local App Server, checks the active parent and runs Prediction Forks under that parent’s permissions. Without a verified parent it falls back to read access. The LiteMem tool gateway checks roles, and a trusted synchronous hook blocks unrelated local tools on registered forks. Hooks are not a sandbox and cannot control every provider-hosted action. Do not attach an unrestricted writer alongside the adapter. The installation enables automatic approval for its dedicated MCP tools. Review your profile and [setup instructions](docs/setup.md#codex-cli) before enabling it.

Keep access to the local IPC sockets, profile backups, pending conversation data and derived history index private. A worker can outlive an interactive terminal while Codex still has the thread loaded. Redaction is best-effort. Model and embedding providers can receive conversation data. Separate Codex profiles for separate accounts.

## Reporting a problem

If GitHub's **Report a vulnerability** option is available under the repository's Security tab, use it to contact maintainers privately. Otherwise, request a private contact channel in a public issue without posting sensitive details. Include an affected version and a minimal synthetic example in the private report. Never attach credentials, databases, unredacted logs, or real conversation archives.
