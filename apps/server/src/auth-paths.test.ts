/**
 * No panel API route answers without a session, however the path is spelled.
 * Routers have had bugs where a trailing slash or a doubled slash reached the handler while the
 * middleware in front of it was skipped; this walks every registered route instead of a fixed list,
 * so a route added later is covered without touching the test.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { rmTemp } from './test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-paths-'));
process.env.SKILLS_DIR = path.join(dir, 'skills');
process.env.RUNTIME_DIR = path.join(dir, 'runtime');
process.env.DATA_DIR = path.join(dir, 'data');
process.env.PUBLIC_URL = 'http://localhost:9999';
process.env.ARNEX_LOCAL_ADMIN_EMAIL = 'admin@example.com';
process.env.ARNEX_LOCAL_ADMIN_PASSWORD = 'pw-secret';
afterAll(() => rmTemp(dir));

/** Routes that are meant to answer without a session. */
const PUBLIC = new Set(['GET /api/info', 'POST /api/auth/login', 'POST /api/auth/logout']);

it('every panel API route refuses a request without a session, in every spelling of its path', async () => {
  const { SqliteStore } = await import('./store/sqlite.js');
  const { createApp } = await import('./app.js');
  const { SkillRegistry } = await import('./skills/registry.js');
  const { SkillRunner } = await import('./skills/runner.js');
  const { VaultService } = await import('./vault/service.js');
  const { MemoryService } = await import('./memory/service.js');
  const { KnowledgeService } = await import('./knowledge/service.js');
  const store = new SqliteStore(path.join(dir, 'paths.db'));
  await store.init();
  const memory = new MemoryService(store);
  const registry = new SkillRegistry(store, []);
  await registry.load();
  const app = createApp({ store, registry, runner: new SkillRunner(store), vault: new VaultService(store), memory, knowledge: new KnowledgeService(store, memory) });

  const routes = new Map<string, { method: string; path: string }>();
  for (const r of app.routes) {
    if (r.method === 'ALL' || r.path.includes('*') || !r.path.startsWith('/api/')) continue;
    routes.set(`${r.method} ${r.path}`, { method: r.method, path: r.path.replace(/:[^/]+/g, 'x') });
  }
  for (const key of PUBLIC) expect(routes.has(key), `${key} is no longer registered: update PUBLIC`).toBe(true);
  // A guard against the walk silently finding nothing (a renamed prefix, a changed routes list)
  expect(routes.size).toBeGreaterThan(40);

  const ask = (method: string, url: string): Promise<Response> =>
    app.fetch(new Request(`http://localhost:9999${url}`, {
      method,
      headers: { origin: 'http://localhost:9999', 'content-type': 'application/json' },
      body: ['GET', 'HEAD'].includes(method) ? undefined : '{}',
    }));

  const leaks: string[] = [];
  for (const [key, { method, path: p }] of routes) {
    if (PUBLIC.has(key)) continue;
    // The route itself must name the reason; a 404 here would mean the walk built a wrong URL
    for (const exact of [p, `${p}?x=1`]) {
      const res = await ask(method, exact);
      if (res.status !== 401) leaks.push(`${method} ${exact} → ${res.status}`);
    }
    for (const variant of [`${p}/`, `${p}//`, `/${p}`, p.replace('/api/', '/api//'), p.toUpperCase(), `${p}%2f`, `${p}/.`, `${p};x`, `${p}%00`]) {
      const res = await ask(method, variant);
      // A spelling that matches no route may fall through to the panel's HTML shell; it must never
      // be answered by the handler
      const shell = res.status === 200 && (res.headers.get('content-type') ?? '').includes('text/html');
      if (![400, 401, 404].includes(res.status) && !shell) leaks.push(`${method} ${variant} → ${res.status} ${res.headers.get('content-type')}`);
    }
  }
  expect(leaks).toEqual([]);
});
