/**
 * Read-only demo (ARNEX_DEMO=on): the panel can be browsed with a published login, and nothing can be
 * changed. The login is public, so every request counts as coming from a stranger:
 *  - no write under /api (only logging in, logging out and revealing a Vault record, which is fictional data)
 *  - no MCP endpoint and no OAuth flow: no client can connect, so no tool can be called
 *  - nothing that starts an outbound request or a child process on a visitor's behalf
 */
import type { MiddlewareHandler } from 'hono';

const READ = new Set(['GET', 'HEAD', 'OPTIONS']);
const ALLOWED_WRITES = [/^\/api\/auth\/(login|logout)$/, /^\/api\/vault\/[^/]+\/reveal$/];
/** Reads that would start the Codex CLI or call a model provider */
const BLOCKED_READS = [/^\/api\/memory\/ai\/chatgpt(\/|$)/];

export const DEMO_MESSAGE = 'This is a read-only demo: nothing can be changed here. Install ArnexBrain on your own server to use it.';

export function demoGuard(): MiddlewareHandler {
  return async (c, next) => {
    const path = new URL(c.req.url).pathname.replace(/\/+$/, '') || '/';
    const refuse = () => c.json({ error: 'demo', message: DEMO_MESSAGE }, 403);
    if (path === '/mcp' || path.startsWith('/mcp/') || path.startsWith('/oauth/')) return refuse();
    if (path.startsWith('/api/')) {
      if (READ.has(c.req.method)) return BLOCKED_READS.some((r) => r.test(path)) ? refuse() : next();
      return ALLOWED_WRITES.some((r) => r.test(path)) ? next() : refuse();
    }
    return READ.has(c.req.method) ? next() : refuse();
  };
}
