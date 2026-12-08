# ArnexBrain

A self-hosted second brain for AI assistants. ArnexBrain gives Claude, ChatGPT and any other
[MCP](https://modelcontextprotocol.io) client a long-term memory, a knowledge base, an encrypted
vault and a set of tools, all behind one OAuth 2.1 protected endpoint that you run on your own
server.

Your assistant stops starting every conversation from zero: it asks the brain what it already
knows, and tells the brain what it learned.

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

Everything is one Docker image. Data lives in a Docker volume (a JSON store) or in an
[Appwrite](https://appwrite.io) project if you already run one.

## Install on a server

One command on a fresh Linux VPS (Debian, Ubuntu and similar):

```bash
curl -fsSL https://raw.githubusercontent.com/fyildirim-debug/ArnexBrain/main/install.sh | sudo bash
```

The installer measures the machine, recommends what fits, and asks before it changes anything:

- **Semantic search**: `full` (bge-m3, about 1.5 GB RAM), `small` (e5-small, about 400 MB) or `off`.
  On a small server it recommends the small model or keyword search only.
- **Image generation**, **web reading**, **tool router**, **API editor**: each one on or off.
- **Storage**: local file store or Appwrite.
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
system. `--update` pulls and rebuilds, `--status` shows health, `--help` lists every option.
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

## Connect an assistant

1. Open the panel at your address and sign in.
2. In your AI client add a custom connector (remote MCP server) with the URL `https://your-domain/mcp`.
3. The client registers itself and sends you to the consent screen; choose which skills it may use.

Remote clients such as claude.ai require HTTPS. Clients on the same machine can use
`http://localhost:8787/mcp`.

For Claude Code, the `knowledge_install` tool writes an instruction block and the rule documents
into the project so every session starts with them.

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

## Add your own skill

**From the panel.** Skills → New API: give a base URL, how to authenticate (the secret stays in
the vault) and the operations, or paste an OpenAPI document.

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

## Configuration

`.env` is the only configuration file. The installer writes it; [`.env.example`](.env.example)
documents every setting. The ones that matter most:

| Variable | Meaning |
|---|---|
| `PUBLIC_URL` | Public root URL (OAuth issuer) |
| `ARNEX_MASTER_KEY` | 32+ random characters; encrypts the vault |
| `ARNEX_STORE` | `file` or `appwrite` |
| `ARNEX_LOCAL_ADMIN_EMAIL`, `ARNEX_LOCAL_ADMIN_PASSWORD` | Panel login for the file store |
| `ARNEX_SEMANTIC`, `ARNEX_EMBED_MODEL` | Semantic search on/off and `bge-m3` or `e5-small` |
| `ARNEX_DISABLED_SKILLS` | Built-in skills to leave out: `image`, `web`, `router` |
| `ARNEX_API_EDITOR` | Panel editor for custom API skills, `on` or `off` |
| `ARNEX_OWN_DOMAINS` | Your domains, for live verification of entries that mention them |

## Backups

The server writes an encrypted, compressed backup of the whole store at boot and every 24 hours
and keeps the two newest under the data volume; the panel shows their state. Back up the data
volume and your master key together: one is useless without the other.

## Languages

The code base, the panel and the tool descriptions are in English. Memory content can be in any
language; search has dedicated handling for English and Turkish (diacritic folding, suffixes,
date expressions), and the multilingual embedding models cover the rest.

## Development

```bash
corepack enable && pnpm install
cp .env.example .env    # ARNEX_STORE=file, set an admin login; PUBLIC_URL=http://localhost:8787
pnpm dev                # server on :8787, panel on :5173
pnpm typecheck && pnpm test
pnpm --filter @arnexbrain/server memory:eval    # retrieval quality against eval/memory-cases.json
pnpm --filter @arnexbrain/server route:eval     # tool router quality
```

`apps/server` is a Hono server in TypeScript, `apps/web` is the React panel. See
[CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Report vulnerabilities privately, see [SECURITY.md](SECURITY.md). In short: every MCP and API
request is authenticated, tokens are stored hashed, secrets are encrypted at rest and redacted
before any text reaches a model or the memory, and outbound fetches refuse private addresses.

## License

[AGPL-3.0](LICENSE). If you run a modified version as a network service, you must offer its
source to the users of that service.
