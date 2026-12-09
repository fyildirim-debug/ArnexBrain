<p align="center">
  <img src="docs/images/hero.jpg" alt="ArnexBrain: a self-hosted second brain for AI assistants" width="100%" />
</p>

<p align="center">
  <a href="#install-on-a-server"><b>Install</b></a> ·
  <a href="#connect-an-assistant"><b>Connect</b></a> ·
  <a href="#a-tour-of-the-panel"><b>Panel tour</b></a> ·
  <a href="#how-memory-works"><b>How memory works</b></a> ·
  <a href="#tools"><b>Tools</b></a> ·
  <a href="#add-your-own-skill"><b>Your own skills</b></a> ·
  <a href="#configuration"><b>Configuration</b></a> ·
  <a href="#security"><b>Security</b></a>
</p>

<p align="center">
  <a href="https://github.com/fyildirim-debug/ArnexBrain/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/fyildirim-debug/ArnexBrain/ci.yml?branch=main&style=flat-square&labelColor=0a0a0b&label=CI" /></a>
  <a href="https://github.com/fyildirim-debug/ArnexBrain/releases"><img alt="Release" src="https://img.shields.io/github/v/release/fyildirim-debug/ArnexBrain?style=flat-square&labelColor=0a0a0b&color=f2f0ec" /></a>
  <img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-0a0a0b?style=flat-square&labelColor=0a0a0b&color=ff5a4e" />
  <img alt="MCP" src="https://img.shields.io/badge/protocol-MCP-0a0a0b?style=flat-square&labelColor=0a0a0b&color=f2f0ec" />
  <img alt="OAuth 2.1" src="https://img.shields.io/badge/auth-OAuth%202.1%20%2B%20PKCE-0a0a0b?style=flat-square&labelColor=0a0a0b&color=f2f0ec" />
  <img alt="Node 22" src="https://img.shields.io/badge/node-%3E%3D22-0a0a0b?style=flat-square&labelColor=0a0a0b&color=f2f0ec" />
  <img alt="Docker" src="https://img.shields.io/badge/deploy-one%20Docker%20image-0a0a0b?style=flat-square&labelColor=0a0a0b&color=f2f0ec" />
</p>

# ArnexBrain

A self-hosted second brain for AI assistants. ArnexBrain gives Claude, ChatGPT and any other
[MCP](https://modelcontextprotocol.io) client a long-term memory, a knowledge base, an encrypted
vault and a set of tools, all behind one OAuth 2.1 protected endpoint that you run on your own
server.

Your assistant stops starting every conversation from zero: it asks the brain what it already
knows, and tells the brain what it learned.

- **One memory for every client.** What you told Claude on your phone on Monday is there when
  Claude Code opens your project on Thursday, and when ChatGPT plans your week on Friday.
- **Your server, your data.** Everything is kept in one SQLite database on a Docker volume; there
  is no database server to run. Embeddings are computed locally. Nothing is sent anywhere you did
  not configure.
- **Careful by design.** Facts are only written when they can be quoted from what you said,
  destructive changes need a second opinion, every version is kept, and secrets never end up in
  memory or chat.
- **No model needed to remember or recall.** Storing and searching are plain code. A model is only
  used for the optional background work, and you pick which one.

<p align="center">
  <a href="docs/media/arnexbrain-promo.mp4?raw=true"><img src="docs/media/arnexbrain-promo.gif" alt="A one-minute tour of ArnexBrain: memory search, the neuron map, the vault and the one-command install" width="100%" /></a>
  <br />
  <sub>A 16-second preview. <a href="docs/media/arnexbrain-promo.mp4?raw=true">Download the full one-minute tour with sound (MP4, 6 MB)</a></sub>
</p>

---

## In practice

<p align="center">
  <img src="docs/images/conversation.png" alt="An assistant checks the brain before answering a deploy question" width="100%" />
</p>

You ask whether you can ship on a Friday afternoon. Before answering, the assistant calls
`knowledge_memory_ask`. In a few milliseconds and without any model call, the brain returns the
three entries that matter (your deploy policy, your working hours, the insight that most incidents
followed Friday deploys) together with the theme they belong to. The assistant then reads the
deploy checklist document and answers with your own rule, quoting where it came from.

When something new comes up in a conversation ("we moved the database to the new server"), the
assistant hands that passage to `knowledge_memory_process`. The background brain turns it into
short, grounded entries, merges them with what is already known, links them and keeps the old
version.

---

## What you get

| | |
|---|---|
| **Memory** | Facts, preferences, decisions and project state, kept as short entries. A background "brain" extracts them from conversations, merges duplicates, links related entries, retires what is no longer true and writes weekly reflections. |
| **Knowledge base** | Versioned documents (notes, rules, skills) with hybrid keyword and semantic search. Rule documents are delivered to every connected client as session instructions. Imports Markdown, HTML, DOCX and PDF. |
| **Vault** | Passwords, API keys, tokens and TOTP seeds, encrypted with AES-256-GCM. Assistants can use a secret without it ever being written into memory or chat. |
| **Image generation** | Generate, edit, remove backgrounds and keep a gallery, using your own ChatGPT subscription through the Codex CLI. Optional. |
| **Web reading** | Fetch a public page as clean text, with SSRF protection. Optional. |
| **Your own tools** | Turn any HTTP API (or an OpenAPI document) into MCP tools from the panel, or drop a script skill into `skills/`. |
| **Tool router** | `brain_route` picks the right tools for a request, so clients do not have to load every tool description. Optional. |
| **Panel** | A web UI for everything above: browse and edit memory, a neuron map of how entries connect, the review queue, usage, backups, connected clients and an audit log. |

Everything is one Docker image. Data lives in a SQLite database on a Docker volume: nothing else
has to be installed or run next to it.

---

## Architecture

<p align="center">
  <img src="docs/images/architecture.png" alt="Clients talk MCP to the ArnexBrain server, which owns the store, embeddings and the brain model" width="100%" />
</p>

- **One address.** Every client connects to `https://your-domain/mcp` (all skills) or
  `https://your-domain/mcp/<skill>` (one skill). The panel lives on the same origin.
- **OAuth 2.1 in front of everything.** Clients register themselves (Dynamic Client
  Registration), you approve them on a consent screen, and they get short-lived access tokens
  with rotating refresh tokens. PKCE with S256 is mandatory.
- **Skills are scopes.** On the consent screen you tick which skills a client may use. A client
  that was given `knowledge` and `web` cannot see or call `vault_*`.
- **The server does the work.** API keys, vault secrets and model credentials stay on the
  server. Clients send arguments and get results back; every call lands in the audit log.
- **Guard rails on every request.** Rate limits on sign-in, OAuth and panel API routes, a body
  size limit per route, strict tool argument validation (unknown arguments are refused), a content security
  policy on the panel and redaction of secrets before text reaches a model or the memory.

---

## A tour of the panel

The panel is where you see and steer everything the assistants do. All screenshots below come
from a demo install filled with a fictional freelance developer's notes.

### Overview

<p align="center"><img src="docs/images/screenshots/overview.png" alt="Overview page with the connector address and setup commands" width="100%" /></p>

The connector address, how many skills and tools are live, which clients are connected and
whether any skill is missing a setting. Copy-paste commands for Claude Code and the Codex CLI,
and the steps for claude.ai.

### Memory

<table>
  <tr>
    <td width="50%"><img src="docs/images/screenshots/memory.png" alt="Memory list grouped by category with search" /></td>
    <td width="50%"><img src="docs/images/screenshots/memory-entry.png" alt="Editing a memory entry: category, fact, key, project, links" /></td>
  </tr>
  <tr>
    <td>Every entry the assistants and the brain wrote, searchable and filterable by category and project. Entries the brain is unsure about wait in a review queue.</td>
    <td>An entry is one sentence that stands on its own, with a stable key, a category, a project, tags and typed links. Every edit creates a new version; pinned entries come first in the instructions every session receives.</td>
  </tr>
</table>

Categories are `person`, `preference`, `project`, `infrastructure`, `decision`, `tool`, `fact`
and `insight`. Removed entries go to a trash and can be restored; their text is only deleted when
you choose "Delete permanently".

### Neuron map

<table>
  <tr>
    <td width="50%"><img src="docs/images/screenshots/brain.jpg" alt="Neuron map: memory entries as stars, links as lines" /></td>
    <td width="50%"><img src="docs/images/screenshots/brain-theme.jpg" alt="A constellation selected, with its summary and member entries" /></td>
  </tr>
  <tr>
    <td>Every entry is a star, coloured by category; vault records and documents appear as pulsars and rings. Lines are links: approved, semantic, same project, shared concept.</td>
    <td>The brain groups related entries into themes ("constellations") and writes a short summary for each. Click one to read the summary and jump to its entries.</td>
  </tr>
</table>

### Knowledge

<table>
  <tr>
    <td width="50%"><img src="docs/images/screenshots/knowledge.png" alt="Knowledge base list of notes, rules and skills" /></td>
    <td width="50%"><img src="docs/images/screenshots/knowledge-doc.png" alt="A deploy checklist document with its targets" /></td>
  </tr>
  <tr>
    <td>Longer documents: notes, rules and skill guides. Import Markdown, HTML, DOCX or PDF; documents are chunked and searched with the same hybrid search as memory.</td>
    <td>Each document is versioned and exposed in several ways at once: as an MCP prompt (<code>/mcp__&lt;server&gt;__deploy-checklist</code>), as a resource, and through <code>knowledge_read</code>.</td>
  </tr>
</table>

### Vault

<table>
  <tr>
    <td width="50%"><img src="docs/images/screenshots/vault.png" alt="Vault list with project and type filters" /></td>
    <td width="50%"><img src="docs/images/screenshots/vault-entry.png" alt="A vault record with masked password and TOTP" /></td>
  </tr>
  <tr>
    <td>Passwords, API keys, tokens, OAuth clients, SSH keys, database and server access, licences, Wi-Fi and more, grouped by project. Encrypted with AES-256-GCM under your master key.</td>
    <td>Values stay masked until you reveal them; TOTP seeds produce live codes. Every reveal by a client is written to the audit log. The memory only ever refers to a secret by its title.</td>
  </tr>
</table>

### APIs and skills

<table>
  <tr>
    <td width="50%"><img src="docs/images/screenshots/skills.png" alt="List of installed skills and their tool counts" /></td>
    <td width="50%"><img src="docs/images/screenshots/api-editor.png" alt="New API editor with OpenAPI import" /></td>
  </tr>
  <tr>
    <td>Each skill is a typed tool set with its own secrets: the built-in ones, script skills from <code>skills/</code> and HTTP APIs defined in the panel. A skill with a missing setting can still be granted, but its tools return a clear error.</td>
    <td>Turn a REST API into tools without writing code: base URL, authentication (the secret lives in the vault) and operations, or import an OpenAPI document and let the editor derive tools, parameters and the auth header.</td>
  </tr>
</table>

<p align="center"><img src="docs/images/screenshots/skill-weather.png" alt="A weather API skill defined in the panel" width="80%" /></p>

### Connections and audit log

<table>
  <tr>
    <td width="50%"><img src="docs/images/screenshots/connections.png" alt="Connected OAuth clients with their scopes" /></td>
    <td width="50%"><img src="docs/images/screenshots/audit.png" alt="Audit log of tool calls" /></td>
  </tr>
  <tr>
    <td>Every client that registered, what it may use and when it was last seen. Revoke a client and its tokens stop working immediately.</td>
    <td>Every tool call: which client, which tool, how long it took, the arguments (with secrets redacted) and whether it succeeded.</td>
  </tr>
</table>

### Consent screen and settings

<table>
  <tr>
    <td width="42%"><img src="docs/images/screenshots/consent.png" alt="OAuth consent screen where skills are chosen" /></td>
    <td width="58%" valign="top">
      <img src="docs/images/screenshots/settings.png" alt="Settings: the second brain model provider" />
      <p>When a client connects for the first time it lands on the consent screen: it shows exactly where the access code goes, which account is signing in and which skills the client will be able to call. Sensitive skills (memory and vault) are unticked by default and marked as such.</p>
      <p>Settings is where you choose the brain's model provider, its budgets, the background scan, history retention and storage, and where you see the state of backups.</p>
    </td>
  </tr>
</table>

---

## How memory works

<p align="center">
  <img src="docs/images/memory-flow.png" alt="Remember: redact, queue, plan, ground, approve, commit. Recall: analyse, search, fuse, expand, budget, answer." width="100%" />
</p>

### Remember

1. **Redact.** Passwords, tokens and keys are stripped out of the text before anything is stored
   or sent to a model.
2. **Queue.** The text becomes an episode with a lease. If the server restarts or the model is
   unavailable, the work is picked up again later; you never have to resend it.
3. **Plan.** The brain model sees the text together with the entries most related to it, and
   proposes operations: create, update, merge, link or retire.
4. **Ground.** Every proposed fact must come with a verbatim quote from the input, and every
   number, address, date and version in the fact has to appear in that quote. Anything else is
   dropped as ungrounded.
5. **Approve.** Merges, replacements and deletions need a second opinion from a model of a
   different family. Without one they wait in the review queue for you.
6. **Commit.** A versioned write with compare-and-set, so two writers never silently overwrite
   each other. Links and aliases are updated and the history is kept.

Facts you already know for sure (a name, an IP address, a version, a decision) can be passed in
`facts[]` and are written directly, without a model call. Direct edits through
`knowledge_memory_save` and `knowledge_memory_update` skip the model as well.

### Recall

1. **Analyse.** The question is normalised: diacritic folding, English and Turkish suffixes and
   date phrases such as "last week" or "yesterday", in your time zone.
2. **Search.** Three arms run side by side: BM25 keyword search, local embeddings
   (bge-m3 or multilingual-e5-small, ONNX) and a time window.
3. **Fuse.** Weighted reciprocal rank fusion merges the arms; a quality factor rewards entries
   that were used and verified.
4. **Expand.** Typed links (depends on, part of, …) and a short walk over the graph bring in
   entries the question did not mention by name.
5. **Budget.** At most 16 entries and 8000 characters, with theme summaries and open conflicts
   so the assistant knows what is uncertain.
6. **Answer.** The compiled context comes back with entry keys, categories, projects and dates.
   No model is called unless you ask for `mode: "ai"`.

### The background brain

Besides processing what clients send, the brain walks the memory on a schedule:

- merges duplicates and links entries that are related in meaning;
- links memory entries to the vault records and documents they talk about;
- groups entries into themes and areas and keeps their summaries fresh;
- writes weekly reflections (`insight` entries) from what happened;
- verifies entries that mention your own domains against the live system;
- moves entries that have gone unused for a long time to the trash.

All of it is bounded by hourly and daily call limits and a share of the provider's quota, and it
waits while the host is short on memory.

---

## Install on a server

One command on a fresh Linux VPS (Debian, Ubuntu and similar):

```bash
curl -fsSL https://raw.githubusercontent.com/fyildirim-debug/ArnexBrain/main/install.sh | sudo bash
```

The installer measures the machine, recommends what fits, and asks before it changes anything:

- **Semantic search**: `full` (bge-m3, about 1.5 GB RAM), `small` (e5-small, about 400 MB) or `off`.
  On a small server it recommends the small model or keyword search only.
- **Image generation**, **web reading**, **tool router**, **API editor**: each one on or off.
- **Address**: with a domain it adds Caddy and a Let's Encrypt certificate; without one it serves
  plain HTTP on a port.
- **Swap**: offers a 2 GB swap file when memory is tight, because the image build needs about 2 GB.

It then installs Docker if needed, writes `.env`, builds and starts the stack, and prints the panel
address and login.

Unattended:

```bash
sudo ./install.sh --yes --domain brain.example.com --email you@example.com \
  --semantic auto --images off
```

`./install.sh --dry-run` prints the plan and the `.env` it would write without touching the
system. `--update` pulls and rebuilds, `--status` shows health, `--backups` and `--restore` handle
[backups](#backups), `--help` lists every option.
Running the installer again keeps your master key and data.

### Sizing

| Server | What fits |
|---|---|
| 1 GB RAM | Memory, knowledge, vault with keyword search. Needs swap to build. |
| 2 GB RAM | The above plus semantic search with the small model, and image generation. |
| 4 GB RAM and up | Everything, with the full embedding model. |

Allow 5 GB of free disk for the build, 8 GB with every component.

### Manual install

```bash
git clone https://github.com/fyildirim-debug/ArnexBrain.git && cd ArnexBrain
cp .env.example .env          # set PUBLIC_URL, ARNEX_MASTER_KEY and the admin login
docker compose up -d --build  # add --profile tls for Caddy and HTTPS
```

`ARNEX_MASTER_KEY` encrypts the vault and signs tokens. Keep a copy somewhere safe: without it
the stored secrets cannot be read.

---

## Connect an assistant

1. Open the panel at your address and sign in.
2. In your AI client add a custom connector (remote MCP server) with the URL `https://your-domain/mcp`.
3. The client registers itself and sends you to the consent screen; choose which skills it may use.

Remote clients such as claude.ai require HTTPS. Clients on the same machine can use
`http://localhost:8787/mcp`.

| Client | How |
|---|---|
| **Claude** (web, desktop, mobile) | Settings → Connectors → Add custom connector → paste the address. |
| **ChatGPT** | Settings → Connectors → add a custom connector with the address. |
| **Claude Code** | `claude mcp add --transport http arnexbrain https://your-domain/mcp` |
| **Codex CLI** | `codex mcp add arnexbrain --url https://your-domain/mcp` |
| **One skill only** | Use `https://your-domain/mcp/<skill>`, for example `/mcp/knowledge`. |

For Claude Code, the `knowledge_install` tool writes an instruction block and the rule documents
into the project so every session starts with them.

---

## Give the brain a model

Storing and searching memory needs no model. The background work (extracting facts from text,
organizing, reflecting) does. Pick one in the panel under Settings → Second brain:

- **An OpenAI-compatible API** over HTTPS: paste the key (it is stored in the Vault), set the base
  URL and the model name. The default base URL is OpenCode Go; any chat-completions endpoint works.
- **Your ChatGPT subscription**: sign in once on the Images page with a device code; the brain then
  runs through the Codex CLI with no API bill. Needs the image component.

The brain is careful with what it is given:

- A fact is only written when the model can quote the passage of the input that states it, and
  every number, address, date and version in the fact appears in that quote.
- Destructive proposals (merge, replace, delete) need a second opinion from a model of a
  different family. Without one they wait in a review queue for you.
- When a system is shut down its entries are retired, not deleted: the history stays, clearly
  marked as no longer current.
- Hourly and daily call limits, and a share of the provider quota, keep background work from
  eating your allowance.

---

## Tools

Tool names are `<skill>_<operation>`.

| Skill | Tools |
|---|---|
| `knowledge` | `memory_ask`, `memory_process`, `memory_context`, `memory_save`, `memory_update`, `memory_delete`, `memory_retire`, `memory_list`, `search`, `read`, `update`, `delete`, `rule_add`, `install`, `verify` |
| `vault` | `search`, `get`, `reveal`, `create`, `update`, `delete`, `types`, `projects` |
| `image` | `generate`, `edit`, `revise`, `remove_background`, `import`, `show`, `presets`, `preset`, `undo`, `job`, `status`, `list`, `pin`, `delete` |
| `web` | `read` |
| `brain` | `route` |

Two calls carry most of the value: `knowledge_memory_ask` before answering from personal or
project context, and `knowledge_memory_process` whenever something worth remembering comes up.

### The memory tools at a glance

| Tool | What it does | Model? |
|---|---|---|
| `knowledge_memory_ask` | Answers a question with the relevant entries and their links. `mode: "ai"` adds a model summary. | No (optional) |
| `knowledge_memory_context` | A budgeted block of context for a larger task. | No |
| `knowledge_memory_process` | Hands a passage to the brain to extract, merge and link. Known facts go in `facts[]`. | Yes, queued |
| `knowledge_memory_save` / `_update` | Write or change one entry directly. | No |
| `knowledge_memory_retire` | Marks the entries of a system that was shut down as history (preview first). | No |
| `knowledge_memory_delete` | Moves an entry to the trash. | No |
| `knowledge_memory_list` | Pages through entries, 50 at a time. | No |
| `knowledge_rule_add` | Adds a standing rule ("always answer in Turkish") that every client receives. | No |

Every tool has a strict input schema: an argument the tool does not know is refused with a
clear error instead of being silently dropped, so a client that misspells a parameter finds out
immediately.

---

## Add your own skill

**From the panel.** APIs → Add API: give a base URL, how to authenticate (the secret stays in
the vault) and the operations, or paste the URL of an OpenAPI document. For large specs, a path
prefix limits the import to the operations you need (at most 80 tools).

**As a script.** A folder under `skills/` with a `skill.json` manifest and a script. The
manifest maps typed tool parameters to command-line arguments; see [`skills/example`](skills/example)
for a complete one (a small notes store in Python):

```json
{
  "name": "example",
  "entry": "scripts/notes.py",
  "tools": [
    {
      "name": "search",
      "description": "Finds notes whose text contains the query.",
      "params": {
        "query": { "type": "string", "description": "Text to look for", "required": true },
        "limit": { "type": "integer", "description": "Maximum number of results", "required": false }
      },
      "args": ["search", { "flag": "--limit", "param": "limit" }, "--", { "param": "query" }],
      "readOnly": true
    }
  ]
}
```

Scripts run in a child process with a timeout, an output limit and only the secrets the skill
declares.

---

## Configuration

`.env` is the only configuration file. The installer writes it; [`.env.example`](.env.example)
documents every setting.

| Variable | Meaning |
|---|---|
| `PUBLIC_URL` | Public root URL (OAuth issuer) |
| `ARNEX_MASTER_KEY` | 32+ random characters; encrypts the vault |
| `ARNEX_LOCAL_ADMIN_EMAIL`, `ARNEX_LOCAL_ADMIN_PASSWORD` | Panel login |
| `DATA_DIR` | Folder of the database (`arnex.db`) and the backups; a volume in Docker |
| `ARNEX_SEMANTIC`, `ARNEX_EMBED_MODEL` | Semantic search on/off and `bge-m3` or `e5-small` |
| `ARNEX_DISABLED_SKILLS` | Built-in skills to leave out: `image`, `web`, `router` |
| `ARNEX_API_EDITOR` | Panel editor for custom API skills, `on` or `off` |
| `ARNEX_OWNER_NAME` | How the brain refers to you in the entries it writes |
| `ARNEX_UTC_OFFSET` | Your time zone in hours from UTC, for "yesterday" and "last week" |
| `ARNEX_OWN_DOMAINS` | Your domains, for live verification of entries that mention them |
| `ARNEX_BUILD_EMBED_MODELS`, `ARNEX_BUILD_CODEX` | What is baked into the image at build time |
| `ARNEX_HEAP_MB`, `ARNEX_GUARD_MIN_MEM_MB` | Node heap limit, and the free memory below which heavy background work waits |
| `ARNEX_DOMAIN`, `ARNEX_BIND`, `ARNEX_HOST_PORT` | Reverse proxy domain and the host address and port |
| `TOOL_TIMEOUT_MS`, `TOOL_OUTPUT_LIMIT` | Per-call timeout and output cap for tools |
| `ACCESS_TOKEN_TTL`, `REFRESH_TOKEN_TTL` | Token lifetimes in seconds (default one hour and 30 days) |
| `ARNEX_MAX_CLIENTS` | Upper bound of live OAuth clients |
| `ARNEX_DEMO` | `on` turns the install into a read-only demo, see below |

### Demo mode

`ARNEX_DEMO=on` makes an install a public showcase. Use it on a separate, empty install: never on
one that holds your own data.

- The login is published: the login page shows it and fills it in. Without
  `ARNEX_LOCAL_ADMIN_EMAIL` and `ARNEX_LOCAL_ADMIN_PASSWORD` it is `demo@example.com` /
  `arnexbrain-demo`.
- An empty install is filled with fictional sample data on the first start: memory entries with
  links and themes, vault records with placeholder secrets, documents, an API skill and a few
  connected clients.
- Every page can be opened and nothing can be changed: writes are answered with `403`.
- The MCP endpoint and the OAuth flow are off, model providers are not called and the background
  brain does not run.

---

## Backups

The server writes an encrypted, compressed backup of the whole store at boot and every 24 hours
and keeps the two newest under the data volume; the panel shows their state. Back up the data
volume and your master key together: one is useless without the other.

If the store is ever lost or emptied, the server starts on an empty one and its new backups would
push the good ones out. It notices: a backup that holds much more than the newest two is kept for
30 days, and the log says which one.

### Restore

```bash
./install.sh --backups            # list the backups
./install.sh --restore            # restore the newest (or the last full one after a loss)
./install.sh --restore arnex-20261208-1737.json.gz.enc
```

`--restore` shows what the backup holds, asks, stops the server, adds the rows that are missing
and starts the server again. Rows that already exist are left alone; `--overwrite` writes the
backup's version over them. A backup opens only with the `ARNEX_MASTER_KEY` it was written with.

Without the installer, the same command runs in a one-off container (stop the server first: it
keeps what it has read in memory and would go on serving that):

```bash
docker compose stop arnexbrain
docker compose run --rm --no-deps arnexbrain node apps/server/dist/cli/restore.js --check
docker compose run --rm --no-deps arnexbrain node apps/server/dist/cli/restore.js --yes
docker compose up -d
```

## Languages

The code base, the panel and the tool descriptions are in English. Memory content can be in any
language; search has dedicated handling for English and Turkish (diacritic folding, suffixes,
date expressions), and the multilingual embedding models cover the rest.

---

## Development

```bash
corepack enable && pnpm install
cp .env.example .env    # set an admin login; PUBLIC_URL=http://localhost:8787
pnpm dev                # server on :8787, panel on :5173
pnpm typecheck && pnpm test
pnpm --filter @arnexbrain/server memory:eval    # retrieval quality against eval/memory-cases.json
pnpm --filter @arnexbrain/server route:eval     # tool router quality
```

`apps/server` is a Hono server in TypeScript, `apps/web` is the React panel. See
[CONTRIBUTING.md](CONTRIBUTING.md).

The figures in this README are HTML pages under [`docs/images/src`](docs/images/src); after
editing one, run `node docs/images/src/render.mjs` (needs Playwright with Chromium) to render
the images again.

## Security

Report vulnerabilities privately, see [SECURITY.md](SECURITY.md). In short:

- every MCP and API request is authenticated, and tokens are stored hashed;
- OAuth 2.1 with PKCE S256, exact redirect URI matching (any port on loopback, as RFC 8252
  allows) and rotating refresh tokens;
- secrets are encrypted at rest with AES-256-GCM and redacted before any text reaches a model or
  the memory;
- rate limits on sign-in, OAuth and the panel API, and a request body limit on every route;
- outbound fetches refuse private and internal addresses;
- every tool call is recorded in the audit log.

## Changelog

See [CHANGELOG.md](CHANGELOG.md) and the [releases](https://github.com/fyildirim-debug/ArnexBrain/releases).

A release is cut from `main`: raise `version` in `package.json`, add its section to `CHANGELOG.md` and
push. Once CI passes, the commit is tagged and published with that section as the release notes.

## License

[AGPL-3.0](LICENSE). If you run a modified version as a network service, you must offer its
source to the users of that service.
