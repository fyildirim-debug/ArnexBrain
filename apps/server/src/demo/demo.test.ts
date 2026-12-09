/** Demo mode: the seeded panel can be read with the published login, and nothing can be changed */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmTemp } from '../test/tmp.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-demo-'));
process.env.ARNEX_DEMO = 'on';
process.env.ARNEX_MASTER_KEY = 'test-master-key-test-master-key-0123456789';
process.env.PUBLIC_URL = 'http://localhost:9999';
process.env.SKILLS_DIR = path.join(tmp, 'skills');
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.RUNTIME_DIR = path.join(tmp, 'runtime');
delete process.env.ARNEX_LOCAL_ADMIN_EMAIL;
delete process.env.ARNEX_LOCAL_ADMIN_PASSWORD;

const ORIGIN = 'http://localhost:9999';
let app: import('hono').Hono;
let store: import('../store/sqlite.js').SqliteStore;
let seed: () => Promise<Record<string, number>>;
let cookie = '';

const call = (method: string, url: string, body?: unknown) =>
  app.request(url, { method, headers: { origin: ORIGIN, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

beforeAll(async () => {
  const { SqliteStore } = await import('../store/sqlite.js');
  const { createApp } = await import('../app.js');
  const { SkillRegistry } = await import('../skills/registry.js');
  const { SkillRunner } = await import('../skills/runner.js');
  const { VaultService } = await import('../vault/service.js');
  const { vaultSkill } = await import('../vault/skill.js');
  const { MemoryService } = await import('../memory/service.js');
  const { KnowledgeService } = await import('../knowledge/service.js');
  const { knowledgeSkill } = await import('../knowledge/skill.js');
  const { StorageV3, attachStorage } = await import('../storage/v3.js');
  const { seedDemo } = await import('./seed.js');
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  store = new SqliteStore(path.join(tmp, 'data', 'arnex.db'));
  await store.init();
  const storage = attachStorage(store, new StorageV3(store));
  storage.expectBoot();
  await storage.boot({ backupOk: true });
  const vault = new VaultService(store);
  const memory = new MemoryService(store);
  const knowledge = new KnowledgeService(store, memory);
  const registry = new SkillRegistry(store, [vaultSkill(vault), knowledgeSkill(knowledge, memory)]);
  await registry.load();
  seed = () => seedDemo({ store, memory, vault, knowledge, registry });
  app = createApp({ store, registry, runner: new SkillRunner(store), vault, knowledge, memory });
});

afterAll(() => {
  store.close();
  rmTemp(tmp);
});

describe('demo mode', () => {
  it('fills an empty install once', async () => {
    const first = await seed();
    expect(first).toMatchObject({ memories: 43, vault: 10, documents: 5, skills: 1, themes: 5, clients: 3, audit: 12 });
    const again = await seed();
    expect(Object.values(again).every((n) => n === 0)).toBe(true);
  });

  it('publishes its login and lets a visitor in with it', async () => {
    const info = (await (await call('GET', '/api/info')).json()) as { demo?: { email: string; password: string } };
    expect(info.demo).toEqual({ email: 'demo@example.com', password: 'arnexbrain-demo' });
    const res = await call('POST', '/api/auth/login', info.demo);
    expect(res.status).toBe(200);
    cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
    expect(cookie).toContain('=');
  });

  it('shows the seeded data', async () => {
    const memory = (await (await call('GET', '/api/memory')).json()) as { entries: Array<{ key: string; tags: string[] }> };
    expect(memory.entries).toHaveLength(43);
    expect(memory.entries.find((e) => e.key === 'acme-payments')?.tags).toContain('rel:depends_on:acme-shop-overview');
    const vault = (await (await call('GET', '/api/vault')).json()) as { items: Array<{ id: string; title: string }> };
    expect(vault.items).toHaveLength(10);
    const connections = (await (await call('GET', '/api/connections')).json()) as { connections: Array<{ name: string; activeRefresh: number }> };
    expect(connections.connections.map((c) => c.name).sort()).toEqual(['ChatGPT', 'Claude', 'Claude Code']);
    expect(connections.connections.every((c) => c.activeRefresh === 1)).toBe(true);
    const skills = (await (await call('GET', '/api/skills')).json()) as { skills: Array<{ name: string }> };
    expect(skills.skills.map((s) => s.name)).toContain('weather');
    // Revealing a (fictional) record is the one write-like action a visitor may take
    const shown = await call('POST', `/api/vault/${vault.items[0].id}/reveal`);
    expect(shown.status).toBe(200);
  });

  it('refuses every change', async () => {
    const before = (await store.listMemories()).length;
    const vault = (await (await call('GET', '/api/vault')).json()) as { items: Array<{ id: string }> };
    const attempts: Array<[string, string, unknown?]> = [
      ['POST', '/api/memory', { text: 'A visitor was here.' }],
      ['DELETE', `/api/vault/${vault.items[0].id}`],
      ['PUT', '/api/memory/ai', { enabled: true }],
      ['POST', '/api/skills/weather/tools/current/run', { args: { city: 'Istanbul' } }],
      ['POST', '/api/knowledge', { title: 'x', kind: 'note', body: 'x' }],
      ['POST', '/api/image/login'],
      ['POST', '/api/memory/ai/test'],
      ['POST', '/api/admin/storage/mode', { mode: 'off' }],
      ['POST', '/oauth/register', { client_name: 'x', redirect_uris: ['http://127.0.0.1/cb'] }],
      ['GET', '/oauth/authorize?client_id=x'],
      ['POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }],
      ['POST', '/mcp/knowledge', { jsonrpc: '2.0', id: 1, method: 'tools/list' }],
      ['GET', '/api/memory/ai/chatgpt/models?refresh=1'],
    ];
    for (const [method, url, body] of attempts) {
      const res = await call(method, url, body);
      expect(`${method} ${url} ${res.status}`).toBe(`${method} ${url} 403`);
      expect(((await res.json()) as { error: string }).error).toBe('demo');
    }
    expect((await store.listMemories()).length).toBe(before);
    expect((await store.listClients()).length).toBe(3);
  });
});
