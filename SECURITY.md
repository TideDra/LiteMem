# Security and privacy

LiteMem is experimental. Keep the HTTP service on loopback and restrict access to the user account that owns the database. The API has no built-in authentication. A caller with access can read, change, or delete memories. Repository scopes affect retrieval and do not enforce access control.

The local database contains memory content and revision history. Soft deletion leaves recoverable data. DSH session search can also create a separate local index. Protect the database, index, backups, and profile as private files.

Embedding providers receive memory and query text. DSH can send conversation and tool context to its model provider for recall and extraction. Check the configured endpoints and keys before using sensitive projects.

## Reporting a problem

If GitHub's **Report a vulnerability** option is available under the repository's Security tab, use it to contact maintainers privately. Otherwise, request a private contact channel in a public issue without posting sensitive details. Include an affected version and a minimal synthetic example in the private report. Never attach credentials, databases, unredacted logs, or real conversation archives.
