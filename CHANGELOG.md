# Changelog

All notable changes to ArnexBrain are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/).

## [0.2.0] - 2026-12-09

### Changed

- **Storage is one SQLite database.** Everything lives in `DATA_DIR/arnex.db`, written through
  Node's built-in SQLite with a write-ahead log and full synchronous commits. There is no database
  server to run and nothing to install next to ArnexBrain.
- **Upgrading from 0.1 with the file store needs no action.** On the first start the existing
  `store.json` is imported in a single transaction and renamed to `store.json.imported`; a failed
  import leaves it untouched and the server does not start on a half-filled database.
- Node.js 22.13 or newer is required when running outside Docker.

### Removed

- **Appwrite storage.** `ARNEX_STORE`, the `APPWRITE_*` settings and the installer's storage
  question are gone. An install that kept its data in Appwrite refuses to start on an empty
  database: remove those lines from `.env`, update, and restore the newest backup with
  `install.sh --restore`. Backups are taken on every start and every night, so one already exists.

### Added

- **Demo mode** (`ARNEX_DEMO=on`). A public, read-only showcase: the login is shown on the login
  page, the panel is filled with fictional sample data, and every change is refused. The MCP
  endpoint, the OAuth flow, model providers and the background brain are off, so a visitor cannot
  connect a client, call a tool or make the server reach out.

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

[0.2.0]: https://github.com/fyildirim-debug/ArnexBrain/releases/tag/v0.2.0
[0.1.0]: https://github.com/fyildirim-debug/ArnexBrain/releases/tag/v0.1.0
