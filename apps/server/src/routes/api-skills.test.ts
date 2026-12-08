/**
 * Validation when adding/editing a skill from the panel: no '_' in the skill name, the full tool name
 * cannot clash with another skill's or with brain_route; old records with '_' in the name stay editable.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { rmTemp } from '../test/tmp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-api-'));
process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';
process.env.ARNEX_STORE = 'file';
process.env.ARNEX_LOCAL_ADMIN_EMAIL = 'admin@example.com';
process.env.ARNEX_LOCAL_ADMIN_PASSWORD = 'pw-secret';
process.env.SKILLS_DIR = path.join(dir, 'skills');
process.env.RUNTIME_DIR = path.join(dir, 'runtime');
process.env.DATA_DIR = path.join(dir, 'data');

let app: Hono;
let store: import('../store/file.js').FileStore;
let cookie = '';
const base = 'http://localhost:8787';

const http = (name: string, tools: string[]) => ({
  name,
  title: name,
  description: 'test',
  kind: 'http',
  http: { baseUrl: 'https://api.example.com' },
  tools: tools.map((t) => ({ name: t, description: t, request: { method: 'GET', path: '/' }, readOnly: true })),
});

const call = (method: string, pathname: string, body?: unknown) =>
  app.fetch(new Request(base + pathname, { method, headers: { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) }));

beforeAll(async () => {
  const { FileStore } = await import('../store/file.js');
  const { SkillRegistry } = await import('../skills/registry.js');
  const { SkillRunner } = await import('../skills/runner.js');
  const { manifestSchema } = await import('../skills/manifest.js');
  const { apiRoutes } = await import('./api.js');
  store = new FileStore(path.join(dir, 's.json'));
  await store.init();
  const now = new Date().toISOString();
  // A record added from the panel with '_' before the rule existed
  await store.putSkillDef({ name: 'old_api', manifest: http('old_api', ['read']), enabled: true, createdAt: now, updatedAt: now });
  const old = manifestSchema.parse({ name: 'old', title: 'Old', description: 'x', kind: 'builtin', tools: [{ name: 'api_list', description: 'x', readOnly: true }] });
  const registry = new SkillRegistry(store, [{ manifest: old, handlers: new Map([['api_list', async () => ({ ok: true, text: '' })]]) }]);
  await registry.load();
  app = apiRoutes({ store, registry, runner: new SkillRunner(store) }) as unknown as Hono;
  const login = await call('POST', '/api/auth/login', { email: 'admin@example.com', password: 'pw-secret' });
  expect(login.status).toBe(200);
  cookie = login.headers.get('set-cookie')!.split(';')[0]!;
});

afterAll(async () => {
  await store.deleteSecret('none', 'none');
  rmTemp(dir);
});

describe('panel skill validation', () => {
  it("'_' in a new skill name is rejected", async () => {
    const res = await call('POST', '/api/skills', { manifest: http('new_api', ['list']) });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("cannot contain '_'");
    const v = await (await call('POST', '/api/skills/validate', { manifest: http('new_api', ['list']) })).json();
    expect(v.ok).toBe(false);
    expect(v.issues.join(' ')).toContain("cannot contain '_'");
  });

  it('a full name that clashes with brain_route is rejected', async () => {
    const res = await call('POST', '/api/skills', { manifest: http('brain', ['route']) });
    expect(res.status).toBe(409);
    expect((await res.json()).message).toContain('brain_route (ArnexBrain)');
  });

  it('a valid name is saved', async () => {
    const res = await call('POST', '/api/skills', { manifest: http('newapi', ['list']) });
    expect(res.status).toBe(201);
  });

  it("an old record with '_' in its name is editable; an edit cannot create a clash", async () => {
    const ok = await call('PUT', '/api/skills/old_api', { manifest: http('old_api', ['read', 'write']) });
    expect(ok.status).toBe(200);
    const v = await (await call('POST', '/api/skills/validate', { manifest: http('old_api', ['read']) })).json();
    expect(v.issues).toEqual([]);
    // old_api + list = old + api_list
    const clash = await call('PUT', '/api/skills/old_api', { manifest: http('old_api', ['list']) });
    expect(clash.status).toBe(409);
    expect((await clash.json()).message).toContain('old_api_list (old)');
    const row = await store.getSkillDef('old_api');
    expect((row!.manifest as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual(['read', 'write']);
  });
});

describe('adding a skill to a connection', () => {
  it('adds the new skill to the scope of active tokens; unknown skills and the * scope are left unchanged', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const tok = (tokenHash: string, kind: 'access' | 'refresh', scope: string, clientId = 'cl-1', revokedAt: string | null = null) =>
      store.putToken({ tokenHash, kind, clientId, userId: 'u', userEmail: 'admin@example.com', scope, resource: null, family: 'f', createdAt: new Date().toISOString(), expiresAt: future, revokedAt, lastUsedAt: null });
    await tok('h-access', 'access', 'mcp skill:old_api');
    await tok('h-refresh', 'refresh', 'mcp skill:old_api');
    await tok('h-revoked', 'refresh', 'mcp skill:old_api', 'cl-1', new Date().toISOString());
    await tok('h-star', 'access', 'mcp *');
    await tok('h-other', 'access', 'mcp skill:old_api', 'cl-2');

    const bad = await call('POST', '/api/connections/cl-1/skills', { add: ['missing'] });
    expect(bad.status).toBe(400);
    const res = await call('POST', '/api/connections/cl-1/skills', { add: ['old'] });
    expect(res.status).toBe(200);
    expect((await store.getToken('h-access'))!.scope).toBe('mcp skill:old_api skill:old');
    expect((await store.getToken('h-refresh'))!.scope).toBe('mcp skill:old_api skill:old');
    expect((await store.getToken('h-revoked'))!.scope).toBe('mcp skill:old_api');
    expect((await store.getToken('h-star'))!.scope).toBe('mcp *');
    expect((await store.getToken('h-other'))!.scope).toBe('mcp skill:old_api');
    const conns = await (await call('GET', '/api/connections')).json();
    expect(conns.connections).toEqual([]);
    expect((await call('POST', '/api/connections/cl-missing/skills', { add: ['old'] })).status).toBe(404);
  });
});
