/**
 * The /mcp transport layer: GET/DELETE 405 on the stateless endpoint, 403
 * insufficient_scope when the scope is missing, and a prompt/resource list error not dropping the tools.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Hono } from 'hono';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-mcp-'));
process.env.SKILLS_DIR = path.join(dir, 'skills');
process.env.RUNTIME_DIR = path.join(dir, 'runtime');

let app: Hono;
let store: import('../store/sqlite.js').SqliteStore;
const base = 'http://localhost:8787';

afterAll(async () => {
  // Let the writes queued in the background (touchToken, audit) finish before the directory is deleted
  await store.deleteSecret('probe', 'none');
  rmTemp(dir);
});

beforeAll(async () => {
  const { SqliteStore } = await import('../store/sqlite.js');
  const { SkillRegistry } = await import('../skills/registry.js');
  const { SkillRunner } = await import('../skills/runner.js');
  const { manifestSchema } = await import('../skills/manifest.js');
  const { hashSecret } = await import('../crypto.js');
  const { mcpRoutes } = await import('./mcp.js');
  store = new SqliteStore(path.join(dir, 's.db'));
  await store.init();
  const manifest = manifestSchema.parse({ name: 'probe', title: 'Probe', description: 'x', kind: 'builtin', tools: [{ name: 'ping', description: 'replies', readOnly: true }] });
  const registry = new SkillRegistry(store, [{
    manifest,
    handlers: new Map([['ping', async () => ({ ok: true, text: 'pong' })]]),
    // Broken list generation: every /mcp request used to return 500
    prompts: async () => {
      throw new Error('prompt store could not be read');
    },
    resources: async () => {
      throw new Error('resource store could not be read');
    },
  }]);
  await registry.load();
  const now = Date.now();
  for (const [token, scope] of [['full-access', 'mcp skill:probe'], ['other-skill', 'mcp skill:vault']] as const) {
    await store.putToken({
      tokenHash: hashSecret(token), kind: 'access', clientId: 'c1', userId: 'u1', userEmail: 'f@example.com', scope, resource: null,
      family: 'f1', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 3600_000).toISOString(), revokedAt: null, lastUsedAt: null,
    });
  }
  app = mcpRoutes({ store, registry, runner: new SkillRunner(store) });
});

const rpc = (pathname: string, token: string | null, method: string, params: unknown = {}) =>
  app.fetch(new Request(base + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));

async function body(res: Response): Promise<any> {
  const text = await res.text();
  if (res.headers.get('content-type')?.includes('text/event-stream')) {
    const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
    return JSON.parse(data[data.length - 1]!);
  }
  return JSON.parse(text);
}

describe('/mcp transport', () => {
  it('GET and DELETE do not open a hanging SSE stream: 405 + Allow: POST', async () => {
    for (const [method, pathname] of [['GET', '/mcp'], ['DELETE', '/mcp'], ['GET', '/mcp/probe'], ['DELETE', '/mcp/probe']] as const) {
      const res = await app.fetch(new Request(base + pathname, { method, headers: { authorization: 'Bearer full-access', accept: 'text/event-stream' } }));
      expect(res.status, `${method} ${pathname}`).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
    }
  });

  it('401 invalid_token when the token is missing or invalid', async () => {
    const none = await rpc('/mcp', null, 'ping');
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toContain('resource_metadata=');
    const bad = await rpc('/mcp', 'made-up', 'ping');
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('403 insufficient_scope when a valid token does not include the skill scope', async () => {
    const res = await rpc('/mcp/probe', 'other-skill', 'ping');
    expect(res.status).toBe(403);
    const auth = res.headers.get('www-authenticate') ?? '';
    expect(auth).toContain('Bearer ');
    expect(auth).toContain('error="insufficient_scope"');
    expect(auth).toContain('scope="skill:probe"');
    expect((await res.json()).error).toBe('insufficient_scope');
  });

  it('tools keep working even if the prompt/resource list fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const init = await rpc('/mcp', 'full-access', 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
      expect(init.status).toBe(200);
      const list = await body(await rpc('/mcp/probe', 'full-access', 'tools/list'));
      expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(['probe_ping']);
      const call = await body(await rpc('/mcp', 'full-access', 'tools/call', { name: 'probe_ping', arguments: {} }));
      expect(call.result.content[0].text).toBe('pong');
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain("prompt list of 'probe' skipped: prompt store could not be read");
    } finally {
      warn.mockRestore();
    }
  });
});
