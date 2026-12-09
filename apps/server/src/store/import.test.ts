import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DATABASE_FILE, LEGACY_FILE, openStore } from './index.js';
import { V3_TABLES } from './schema.js';
import type { LegacyStore } from './sqlite.js';
import { rmTemp } from '../test/tmp.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-import-'));
afterAll(() => rmTemp(root));

const now = '2026-09-24T10:00:00.000Z';
const stamp = '2026-09-24T10:00:00.000+00:00';

/** A store.json as version 0.1 wrote it */
const legacy = (): LegacyStore => ({
  memories: [
    { id: 'a'.repeat(32), key: 'server-ip', text: 'The server is at 203.0.113.7.', category: 'infra', project: null, tags: '["net"]', pinned: true, source: 'mcp', revision: 3, createdAt: now, updatedAt: now },
    { id: 'b'.repeat(32), key: 'editor', text: 'Alex writes in Helix.', category: 'preference', project: 'tracker', tags: '[]', pinned: false, source: 'panel', revision: 1, createdAt: now, updatedAt: now },
  ],
  memoryHeads: { ['a'.repeat(32)]: { versionId: 'v-1', contentHash: 'h-1' } },
  knowledge: [{ slug: 'rules', title: 'Rules', kind: 'memory', description: '', body: '# Rules', files: '[]', tags: '[]', project: null, enabled: true, toInstructions: true, toFile: false, version: 4, checksum: 'c', source: 'seed', createdAt: now, updatedAt: now }],
  vault: [{ id: 'v1', type: 'login', title: 'Mail', tags: '[]', project: null, category: null, url: null, favorite: false, expiresAt: null, createdAt: now, updatedAt: now, lastRevealedAt: null, secret: 'enc:vault' }],
  skillDefs: [{ name: 'weather', manifest: { name: 'weather' }, enabled: false, createdAt: now, updatedAt: now }],
  secrets: [{ skill: 'storage', key: 'settings', value: 'enc:settings', updatedAt: '2026-01-02T03:04:05.000Z' }],
  clients: [{ clientId: 'c1', clientSecretHash: null, name: 'Claude', redirectUris: ['https://app.example.com/cb'], tokenEndpointAuthMethod: 'none', grantTypes: ['authorization_code', 'refresh_token'], createdAt: now, metadata: {} }],
  codes: [],
  tokens: [{ tokenHash: 't1', kind: 'refresh', clientId: 'c1', userId: 'local-admin', userEmail: 'admin@example.com', scope: 'mcp', resource: null, family: 'f', createdAt: now, expiresAt: '2999-01-01T00:00:00.000Z', revokedAt: null, lastUsedAt: null }],
  audit: [
    { id: 'newest', ts: now, skill: 'memory', tool: 'memory_save', clientId: 'c1', userId: 'u', ok: true, ms: 12, argsPreview: '{}', resultPreview: 'ok' },
    { id: 'oldest', ts: now, skill: 'memory', tool: 'memory_search', clientId: 'c1', userId: 'u', ok: false, ms: 3, argsPreview: '{}', resultPreview: 'no' },
  ],
  schema: {
    ...Object.fromEntries(V3_TABLES.map((t) => [t.id, t])),
    memories: { id: 'memories', name: 'Persistent memory (facts)', columns: [{ key: 'key', type: 'varchar', size: 96 }, { key: 'versionId', type: 'varchar', size: 36 }, { key: 'contentHash', type: 'varchar', size: 64 }], indexes: [] },
  },
  tables: {
    jobs: [
      { $id: 'schema-v3', $sequence: 1, $createdAt: stamp, $updatedAt: stamp, kind: 'schema', state: 'done', attempts: null, payload: '{"v":1,"d":null}' },
      { $id: 'migrate-v3', $sequence: 4, $createdAt: stamp, $updatedAt: '2026-09-25T10:00:00.000+00:00', kind: 'migrate', state: 'done', attempts: 2, payload: null },
    ],
    aliases: [{ $id: 'al1', $sequence: 1, $createdAt: stamp, $updatedAt: stamp, ns: 'key', alias: 'old-key', targetId: 'a'.repeat(32), kind: 'rename', active: true, origin: 'v3', createdAt: stamp, updatedAt: stamp }],
  },
});

const folder = (name: string, data?: unknown): string => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  if (data !== undefined) fs.writeFileSync(path.join(dir, LEGACY_FILE), typeof data === 'string' ? data : JSON.stringify(data));
  return dir;
};

describe('store.json of version 0.1', () => {
  it('is moved into the database once: every row, with ids, order, sequences and stamps; the file is kept under another name', async () => {
    const dir = folder('move', legacy());
    const logs: string[] = [];
    const store = await openStore(dir, (l) => logs.push(l));
    expect(logs).toEqual([expect.stringContaining('store.json imported into arnex.db: 13 rows (2 memories, 1 documents, 1 vault records)')]);
    expect(fs.existsSync(path.join(dir, LEGACY_FILE))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(dir, `${LEGACY_FILE}.imported`), 'utf8'))).toEqual(JSON.parse(JSON.stringify(legacy())));

    const memories = await store.listMemories();
    expect(memories.map((m) => m.key)).toEqual(['server-ip', 'editor']);
    expect(memories[0]).toMatchObject({ pinned: true, revision: 3, versionId: 'v-1', contentHash: 'h-1' });
    expect(memories[1]).not.toHaveProperty('versionId');
    expect(await store.getKnowledge('rules')).toEqual(legacy().knowledge![0]);
    expect(await store.getVaultRow('v1')).toEqual(legacy().vault![0]);
    expect(await store.getSkillDef('weather')).toMatchObject({ enabled: false, manifest: { name: 'weather' } });
    expect(await store.getSecret('storage', 'settings')).toEqual(legacy().secrets![0]);
    expect(await store.listClients()).toEqual(legacy().clients);
    expect(await store.listTokens()).toEqual(legacy().tokens);
    expect((await store.listAudit(10)).map((a) => a.id)).toEqual(['newest', 'oldest']);

    expect(await store.rows.get('jobs', 'migrate-v3')).toMatchObject({ $sequence: 4, $updatedAt: '2026-09-25T10:00:00.000+00:00', attempts: 2, payload: null });
    expect(await store.rows.get('aliases', 'al1')).toMatchObject({ active: true, alias: 'old-key' });
    // the tables are already set up, and the next row continues after the highest sequence that was imported
    expect(await store.rows.ensureSchema(V3_TABLES, [{ table: 'memories', columns: [{ key: 'versionId', type: 'varchar', size: 36 }, { key: 'contentHash', type: 'varchar', size: 64 }] }])).toMatchObject({ ok: true, tables: { created: 0, existing: 7 }, memories: 0 });
    const next = await store.rows.create('jobs', 'after', { kind: 'x' });
    expect(next.$sequence).toBe(5);
    expect(Date.parse(next.$updatedAt)).toBeGreaterThan(Date.parse('2026-09-25T10:00:00.000Z'));
    store.close();

    // second start: nothing to import, the data is still there
    const again = await openStore(dir, (l) => logs.push(l));
    expect(logs).toHaveLength(1);
    expect(await again.listMemories()).toHaveLength(2);
    again.close();
  });

  it('a file that cannot be imported stops the start and changes nothing', async () => {
    const dir = folder('broken', '{"memories": [');
    await expect(openStore(dir, () => undefined)).rejects.toThrow('could not be imported');
    expect(fs.readFileSync(path.join(dir, LEGACY_FILE), 'utf8')).toBe('{"memories": [');

    // a row that breaks half way: the transaction is rolled back, so the next start tries the whole file again
    const half = legacy();
    half.tables!.jobs!.push({ ...half.tables!.jobs![0]! });
    const dir2 = folder('half', half);
    await expect(openStore(dir2, () => undefined)).rejects.toThrow('could not be imported');
    fs.writeFileSync(path.join(dir2, LEGACY_FILE), JSON.stringify(legacy()));
    const store = await openStore(dir2, () => undefined);
    expect(await store.listMemories()).toHaveLength(2);
    expect(await store.rows.count('jobs', [])).toBe(2);
    store.close();
  });

  it('is left alone when the database already holds data', async () => {
    const dir = folder('late');
    const first = await openStore(dir, () => undefined);
    await first.putSecret('web', 'key', 'enc');
    first.close();
    fs.writeFileSync(path.join(dir, LEGACY_FILE), JSON.stringify(legacy()));
    const logs: string[] = [];
    const store = await openStore(dir, (l) => logs.push(l));
    expect(logs[0]).toContain('it is not imported');
    expect(await store.listMemories()).toEqual([]);
    expect(fs.existsSync(path.join(dir, LEGACY_FILE))).toBe(true);
    expect(fs.existsSync(path.join(dir, DATABASE_FILE))).toBe(true);
    store.close();
  });
});
