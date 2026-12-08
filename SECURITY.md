# Security

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private reporting instead: the repository's
**Security** tab → **Report a vulnerability**. Include what you found, how to reproduce it and
which version or commit you tested. You will get an answer as soon as the report has been read,
and credit in the fix unless you prefer otherwise.

## What ArnexBrain protects

- **Secrets at rest.** Vault items, skill credentials and brain settings are encrypted with
  AES-256-GCM using keys derived from `ARNEX_MASTER_KEY`. Backups are encrypted the same way.
- **Access.** The MCP endpoint and the panel API require authentication: OAuth 2.1 with PKCE and
  dynamic client registration for MCP clients, a session cookie for the panel. Access and refresh
  tokens are stored as hashes. Each client only sees the skills approved on the consent screen.
- **Leaks into memory.** Text is passed through a redactor before it is stored, logged or sent to
  a model, so passwords and keys that appear in a conversation do not end up in memory.
- **Outbound requests.** The web and image skills resolve the target first and refuse private,
  loopback and link-local addresses, also after redirects.
- **Scripts.** Script skills run in a child process with a timeout, an output limit and only the
  secrets they declare.
- **Abuse.** Login, token and API endpoints are rate limited per client address.

## What you are responsible for

- Keep `ARNEX_MASTER_KEY` secret and backed up. Anyone who has it and the data volume can read
  everything.
- Serve the instance over HTTPS when it is reachable from the internet.
- With the Appwrite store, set `ARNEX_ALLOWED_EMAILS`; otherwise every account of the Appwrite
  project can sign in.
- A connected AI client can use every tool of the skills you approved for it, including
  `vault_reveal` if you allowed the vault. Approve the vault only for clients you trust.
