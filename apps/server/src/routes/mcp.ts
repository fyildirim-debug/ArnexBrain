import { Hono } from 'hono';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { config } from '../config.js';
import { grantedSkills, scopeSet, skillScope, validateBearer } from '../oauth/service.js';
import { buildMcpServer } from '../skills/mcp.js';
import type { Skill, SkillRegistry } from '../skills/registry.js';
import type { SkillRunner } from '../skills/runner.js';
import type { Store } from '../store/types.js';
import type { VaultService } from '../vault/service.js';
import type { MemoryAiControl } from '../memory/control.js';
import type { JournalEvent } from '../memory/journal.js';
import type { Embedder } from '../routing/candidates.js';

export interface McpDeps {
  store: Store;
  registry: SkillRegistry;
  runner: SkillRunner;
  vault?: VaultService;
  memoryAiControl?: MemoryAiControl;
  /** brain_route semantic ranking (the memory's local embedding model) */
  embed?: Embedder;
}

// Header values must be Latin-1; the full description stays in the JSON body
const headerText = (s: string) => s.replace(/"/g, "'").replace(/[^\x20-\x7e]/g, '?');
const resourceMeta = (resourcePath: string) => `${config.publicUrl}/.well-known/oauth-protected-resource${resourcePath}`;

function unauthorized(resourcePath: string, description?: string): Response {
  const parts = [`Bearer resource_metadata="${resourceMeta(resourcePath)}"`];
  if (description) parts.push(`error="invalid_token"`, `error_description="${headerText(description)}"`);
  return new Response(JSON.stringify({ error: 'unauthorized', error_description: description ?? 'A bearer token is required' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': parts.join(', ') },
  });
}

/** The token is valid but its scope is not enough: RFC 6750 §3.1 → 403 insufficient_scope (needs extra consent, not a new login) */
function insufficientScope(resourcePath: string, scope: string, description: string): Response {
  const parts = [`Bearer resource_metadata="${resourceMeta(resourcePath)}"`, `error="insufficient_scope"`, `scope="${headerText(scope)}"`, `error_description="${headerText(description)}"`];
  return new Response(JSON.stringify({ error: 'insufficient_scope', error_description: description, scope }), {
    status: 403,
    headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': parts.join(', ') },
  });
}

/**
 * The endpoint is stateless: there is no SSE stream from server to client (GET) and no session deletion (DELETE).
 * Opening SSE on GET would leave the connection hanging forever; the MCP specification allows 405.
 */
function methodNotAllowed(): Response {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'This MCP endpoint is stateless; only POST is accepted' }, id: null }),
    { status: 405, headers: { 'Content-Type': 'application/json', Allow: 'POST' } },
  );
}

/**
 * /mcp           → the tools of all approved skills (a single connector)
 * /mcp/<skill>   → only that skill
 * Stateless Streamable HTTP: every request builds its own McpServer + transport.
 */
export function mcpRoutes(deps: McpDeps): Hono {
  const app = new Hono();

  const handle = async (req: Request, resourcePath: string, pick: (granted: Skill[]) => Skill[] | Response): Promise<Response> => {
    const header = req.headers.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return unauthorized(resourcePath);
    const info = await validateBearer(deps.store, token);
    if (!info) return unauthorized(resourcePath, 'Token is invalid or expired');
    // RFC 8707: if the token is bound to a resource it is valid only under that resource
    if (info.token.resource) {
      const bound = info.token.resource.replace(/\/+$/, '');
      const want = `${config.publicUrl}${resourcePath}`;
      if (!(want === bound || want.startsWith(`${bound}/`) || bound === `${config.publicUrl}/mcp`)) {
        return unauthorized(resourcePath, 'The token was not issued for this resource');
      }
    }
    const granted = grantedSkills(info.token.scope, deps.registry.list());
    const picked = pick(granted);
    if (picked instanceof Response) return picked;

    const authInfo: AuthInfo = {
      token,
      clientId: info.token.clientId,
      scopes: [...scopeSet(info.token.scope)],
      expiresAt: Math.floor(Date.parse(info.token.expiresAt) / 1000),
      resource: info.token.resource ? new URL(info.token.resource) : undefined,
      extra: { userId: info.token.userId, userEmail: info.token.userEmail, clientName: info.client?.name ?? '' },
    };
    const journal = deps.memoryAiControl ? (e: JournalEvent) => void deps.memoryAiControl!.journal.add(e).catch(() => undefined) : undefined;
    const server = await buildMcpServer(picked, { store: deps.store, runner: deps.runner, vault: deps.vault, journal, embed: deps.embed }, authInfo);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    return transport.handleRequest(req, { authInfo });
  };

  app.post('/mcp', (c) => handle(c.req.raw, '/mcp', (granted) => granted));
  app.all('/mcp', () => methodNotAllowed());

  app.post('/mcp/:skill', (c) => {
    const name = c.req.param('skill');
    const skill = deps.registry.get(name);
    if (!skill) return c.json({ error: 'not_found', error_description: `No such skill: ${name}` }, 404);
    return handle(c.req.raw, `/mcp/${name}`, (granted) =>
      granted.some((s) => s.manifest.name === name) ? [skill] : insufficientScope(`/mcp/${name}`, skillScope(name), `The token does not include the '${skillScope(name)}' scope`),
    );
  });
  app.all('/mcp/:skill', () => methodNotAllowed());

  return app;
}
