# Changelog

All notable changes to ArnexBrain are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/).

## [0.1.0] - 2026-12-09

The first public release.

### Added

- **Memory.** Short, versioned entries with categories, projects, tags and typed links. Hybrid
  recall (BM25, local embeddings and a time window, fused with reciprocal rank fusion), link
  expansion and a budgeted context. No model is needed to store or recall.
- **Background brain.** Extracts facts from conversations, merges duplicates, links related
  entries, retires what is no longer true, groups entries into themes and writes weekly
  reflections. Every fact is grounded in a verbatim quote; merges, replacements and deletions need
  a second opinion from a model of another family or wait in the review queue.
- **Knowledge base.** Versioned notes, rules and skill guides with hybrid search; imports
  Markdown, HTML, DOCX and PDF. Rule documents are delivered to every client as session
  instructions.
- **Vault.** Passwords, API keys, tokens and TOTP seeds, encrypted with AES-256-GCM.
- **Skills.** HTTP APIs and OpenAPI documents turned into MCP tools from the panel, and script
  skills under `skills/`. Optional image generation, web reading and the `brain_route` tool router.
- **MCP endpoint** behind OAuth 2.1 with dynamic client registration, PKCE (S256), rotating
  refresh tokens and a consent screen that scopes each client to the skills you tick.
- **Panel.** Memory, neuron map, knowledge, vault, APIs, images, connections, audit log and
  settings.
- **Deployment.** One Docker image, an installer that sizes the components to the host
  (`install.sh`), a file store or Appwrite, optional Caddy with automatic HTTPS.
- **Backups.** An encrypted, compressed backup at boot and every 24 hours, and a restore command:
  `install.sh --backups` and `install.sh --restore`. A backup that holds much more than the newest
  two is kept for 30 days, so a server that starts on a lost store cannot push the good backups
  out.

### Security

- A request body size limit on every route, counted as the body arrives.
- Tool arguments are validated strictly: an unknown argument is refused instead of being dropped.
- Links proposed by the model are applied only with a valid confidence value.
- Image requests are validated before any source is imported into the gallery.
- File store writes are durable (fsync of the file and its directory) and coalesced; the model
  ledger keeps 90 days.
- Dependencies are free of known advisories, and CI audits them on every push and weekly.

[0.1.0]: https://github.com/fyildirim-debug/ArnexBrain/releases/tag/v0.1.0
