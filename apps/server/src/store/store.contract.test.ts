import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { factHash } from './heads.js';
import { RowConflict, W, type StoredRow } from './rows.js';
import { MEMORIES_TABLE, MEMORIES_V3_COLUMNS, V3_TABLES } from './schema.js';
import { schemaLine } from './schema-line.js';
import { SqliteStore } from './sqlite.js';
import type { MemoryRow, Store } from './types.js';
import { rmTemp } from '../test/tmp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-contract-'));
afterAll(() => rmTemp(dir));

const open = async (file: string): Promise<SqliteStore> => {
  const s = new SqliteStore(file);
  await s.init();
  return s;
};
const kinds: Array<[string, () => Promise<Store>]> = [
  ['in memory', () => open(':memory:')],
  ['database file', () => open(path.join(dir, `s-${Math.random().toString(36).slice(2)}.db`))],
];
const EXTRA = [{ table: MEMORIES_TABLE, columns: MEMORIES_V3_COLUMNS }];
const now = '2026-09-24T10:00:00.000Z';
const mem = (id: string, extra: Partial<MemoryRow> = {}): MemoryRow => ({ id, key: `k-${id.slice(0, 6)}`, text: 'Fact.', category: 'fact', project: null, tags: '[]', pinned: false, source: 'mcp', revision: 1, createdAt: now, updatedAt: now, ...extra });

describe.each(kinds)('store contract: %s', (_name, make) => {
  it('schema setup creates everything the first time and does nothing the second time', async () => {
    const store = await make();
    const first = await store.rows.ensureSchema(V3_TABLES, EXTRA);
    expect(first.ok).toBe(true);
    const columns = V3_TABLES.reduce((n, t) => n + t.columns.length, 0);
    const indexes = V3_TABLES.reduce((n, t) => n + t.indexes.length, 0);
    expect(first).toMatchObject({ tables: { created: 7, existing: 0 }, columns: { created: columns, existing: 0 }, indexes: { created: indexes, existing: 0 }, memories: 2, drift: [] });
    expect(schemaLine(first)).toMatch(/^\[storage\] schema v3 ready \(\d+\.\d s\): tables \+7\/=0 · columns \+\d+\/=0 · indexes \+\d+\/=0 · memories \+2 · drift 0$/);
    const second = await store.rows.ensureSchema(V3_TABLES, EXTRA);
    expect(second).toMatchObject({ ok: true, tables: { created: 0, existing: 7 }, columns: { created: 0, existing: columns }, indexes: { created: 0, existing: indexes }, memories: 0 });
  });

  it('memories: create-only, CAS update/delete; a write without versionId keeps the head', async () => {
    const store = await make();
    await store.rows.ensureSchema(V3_TABLES, EXTRA);
    const id = 'a'.repeat(32);
    await store.createMemory(mem(id, { versionId: 'v1', contentHash: 'h1' }));
    await expect(store.createMemory(mem(id))).rejects.toBeInstanceOf(RowConflict);
    const read = (await store.getMemory(id))!;
    expect(read).toMatchObject({ versionId: 'v1', contentHash: 'h1' });
    expect(typeof read.stamp).toBe('string');
    await store.updateMemoryIf({ ...read, text: 'New.', revision: 2, versionId: 'v2', contentHash: 'h2' }, read.stamp!);
    // A second write with the old stamp is rejected
    await expect(store.updateMemoryIf({ ...read, text: 'Overwrite.' }, read.stamp!)).rejects.toMatchObject({ kind: 'modified' });
    const after = (await store.getMemory(id))!;
    expect(after).toMatchObject({ text: 'New.', versionId: 'v2' });
    // Old code path (putMemory, no versionId): the head pointer stays, the content changes
    const { versionId: _v, contentHash: _h, stamp: _s, ...plain } = after;
    await store.putMemory({ ...plain, text: 'Old code wrote this.' });
    expect(await store.getMemory(id)).toMatchObject({ text: 'Old code wrote this.', versionId: 'v2', contentHash: 'h2' });
    expect((await store.listMemories())[0]).toMatchObject({ versionId: 'v2' });
    await expect(store.deleteMemoryIf(id, after.stamp!)).rejects.toMatchObject({ kind: 'modified' });
    expect(await store.deleteMemoryIf(id, (await store.getMemory(id))!.stamp!)).toBe(true);
    expect(await store.deleteMemoryIf(id, now)).toBe(false);
    await expect(store.updateMemoryIf(mem(id), now)).rejects.toMatchObject({ kind: 'missing' });
    // The content digest does not depend on the date format
    expect(factHash(mem(id, { updatedAt: '2026-09-24T10:00:00.000+00:00' }))).toBe(factHash(mem(id)));
  });

  it('row store: CAS, bulk insert conflict, bulk update and paged scan', async () => {
    const store = await make();
    await store.rows.ensureSchema(V3_TABLES, EXTRA);
    const r = await store.rows.create('jobs', 'lock-brain', { kind: 'lock', state: 'leased', nonce: 'a' });
    await expect(store.rows.create('jobs', 'lock-brain', { kind: 'lock' })).rejects.toMatchObject({ kind: 'exists' });
    const u = await store.rows.update('jobs', 'lock-brain', { nonce: 'b' }, r.$updatedAt);
    await expect(store.rows.update('jobs', 'lock-brain', { nonce: 'c' }, r.$updatedAt)).rejects.toMatchObject({ kind: 'modified' });
    await expect(store.rows.update('jobs', 'missing', { nonce: 'c' })).rejects.toMatchObject({ kind: 'missing' });
    expect((await store.rows.get('jobs', 'lock-brain', ['nonce']))!.nonce).toBe('b');
    await expect(store.rows.remove('jobs', 'lock-brain', r.$updatedAt)).rejects.toMatchObject({ kind: 'modified' });
    expect(await store.rows.remove('jobs', 'lock-brain', u.$updatedAt)).toBe(true);
    expect(await store.rows.remove('jobs', 'lock-brain')).toBe(false);
    const rows = Array.from({ length: 250 }, (_, i) => ({ $id: `r${String(i).padStart(4, '0')}`, kind: 'test', state: i % 3 ? 'queued' : 'dead', attempts: i }));
    for (let i = 0; i < rows.length; i += 100) await store.rows.createMany('jobs', rows.slice(i, i + 100));
    await expect(store.rows.createMany('jobs', [{ $id: 'new-1', kind: 'x' }, { $id: 'r0005', kind: 'x' }])).rejects.toBeInstanceOf(RowConflict);
    expect(await store.rows.get('jobs', 'new-1')).toBeNull();
    expect(await store.rows.count('jobs', [W.eq('state', 'dead')])).toBe(84);
    expect(await store.rows.updateMany('jobs', ['r0000', 'r0003'], { state: 'queued' })).toBe(2);
    expect(await store.rows.count('jobs', [W.eq('state', 'dead')])).toBe(82);
    const seen: StoredRow[] = [];
    let pages = 0;
    await store.rows.scan('jobs', { limit: 100, select: ['attempts'] }, (page) => { pages++; seen.push(...page); });
    expect(pages).toBe(3);
    expect(seen.map((x) => x.attempts)).toEqual(rows.map((x) => x.attempts));
    expect(seen[0]).not.toHaveProperty('state');
    const page = await store.rows.list('jobs', { where: [W.eq('state', 'queued')], order: [['attempts', 'desc']], limit: 5 });
    expect(page.map((x) => x.attempts)).toEqual([248, 247, 245, 244, 242]);
    await expect(store.rows.create('jobs', 'Upper', {})).rejects.toThrow('Invalid row id');
  });
});

describe('row store: queries', () => {
  const setup = async () => {
    const store = await open(':memory:');
    await store.rows.ensureSchema(V3_TABLES, EXTRA);
    const at = (h: number) => `2026-09-24T${String(h).padStart(2, '0')}:00:00.000Z`;
    await store.rows.createMany('jobs', [
      { $id: 'j1', kind: 'Brain', state: 'queued', priority: 2, nextRunAt: at(3) },
      { $id: 'j2', kind: 'brain', state: 'queued', priority: 1, nextRunAt: at(1) },
      { $id: 'j3', kind: 'index', state: 'done', priority: 1, nextRunAt: null },
      { $id: 'j4', kind: 'index', state: null, priority: null, nextRunAt: at(2) },
      { $id: 'j5', kind: 'mail', state: 'dead', priority: 3, nextRunAt: at(2) },
    ]);
    return { store, at };
  };
  const ids = (rows: StoredRow[]) => rows.map((r) => r.$id);

  it('text compares without case; equal skips NULL, notEqual keeps it; dates compare as instants', async () => {
    const { store, at } = await setup();
    expect(ids(await store.rows.list('jobs', { where: [W.eq('kind', 'BRAIN')], limit: 10 }))).toEqual(['j1', 'j2']);
    expect(ids(await store.rows.list('jobs', { where: [W.eq('state', 'queued', 'dead')], limit: 10 }))).toEqual(['j1', 'j2', 'j5']);
    expect(ids(await store.rows.list('jobs', { where: [W.eq('state', null)], limit: 10 }))).toEqual([]);
    expect(ids(await store.rows.list('jobs', { where: [W.ne('state', 'queued')], limit: 10 }))).toEqual(['j3', 'j4', 'j5']);
    expect(ids(await store.rows.list('jobs', { where: [W.isNull('state')], limit: 10 }))).toEqual(['j4']);
    expect(ids(await store.rows.list('jobs', { where: [W.notNull('nextRunAt'), W.gte('priority', 2)], limit: 10 }))).toEqual(['j1', 'j5']);
    // the same instant written with another offset
    expect(ids(await store.rows.list('jobs', { where: [W.lte('nextRunAt', '2026-09-24T04:00:00+02:00')], limit: 10 }))).toEqual(['j2', 'j4', 'j5']);
    expect((await store.rows.get('jobs', 'j2'))!.nextRunAt).toBe(at(1).replace('Z', '+00:00'));
    expect(await store.rows.count('jobs', [W.gt('priority', 1)])).toBe(2);
    await expect(store.rows.list('jobs', { where: [W.eq('nope', 1)], limit: 1 })).rejects.toMatchObject({ status: 400, type: 'general_query_invalid' });
  });

  it('order puts NULL first ascending and last descending, and a cursor continues inside ties', async () => {
    const { store } = await setup();
    expect(ids(await store.rows.list('jobs', { order: [['priority', 'asc']], limit: 10 }))).toEqual(['j4', 'j2', 'j3', 'j1', 'j5']);
    expect(ids(await store.rows.list('jobs', { order: [['priority', 'desc']], limit: 10 }))).toEqual(['j5', 'j1', 'j3', 'j2', 'j4']);
    expect(ids(await store.rows.list('jobs', { order: [['priority', 'asc']], limit: 10, cursorAfter: 'j2' }))).toEqual(['j3', 'j1', 'j5']);
    expect(ids(await store.rows.list('jobs', { order: [['priority', 'asc']], limit: 10, cursorAfter: 'j4' }))).toEqual(['j2', 'j3', 'j1', 'j5']);
    expect(ids(await store.rows.list('jobs', { order: [['priority', 'desc']], limit: 10, cursorAfter: 'j3' }))).toEqual(['j2', 'j4']);
    expect(ids(await store.rows.list('jobs', { order: [['nextRunAt', 'asc'], ['priority', 'desc']], limit: 10, cursorAfter: 'j5' }))).toEqual(['j4', 'j1']);
    await expect(store.rows.list('jobs', { limit: 5, cursorAfter: 'gone' })).rejects.toMatchObject({ status: 400, type: 'general_cursor_not_found' });
  });

  it('a row is checked against its table: unknown column, long varchar and wrong type are refused', async () => {
    const { store } = await setup();
    await expect(store.rows.create('jobs', 'x1', { nope: 1 })).rejects.toThrow('Unknown attribute');
    await expect(store.rows.create('jobs', 'x1', { nonce: 'x'.repeat(17) })).rejects.toThrow('no longer than 16 chars');
    await expect(store.rows.create('jobs', 'x1', { attempts: '1' })).rejects.toThrow('valid integer');
    await expect(store.rows.create('jobs', 'x1', { nextRunAt: 'soon' })).rejects.toThrow('valid date');
    await expect(store.rows.create('nope', 'x1', {})).rejects.toMatchObject({ status: 404 });
    expect(await store.rows.get('nope', 'x1')).toBeNull();
    expect(await store.rows.get('jobs', 'x1')).toBeNull();
    await store.rows.create('aliases', 'a1', { ns: 'key', alias: 'old', active: true });
    expect(await store.rows.get('aliases', 'a1')).toMatchObject({ active: true, kind: null });
  });

  it('$updatedAt moves only when a value changes', async () => {
    const { store } = await setup();
    const a = (await store.rows.get('jobs', 'j1'))!;
    const same = await store.rows.update('jobs', 'j1', { kind: 'Brain', priority: 2 });
    expect(same.$updatedAt).toBe(a.$updatedAt);
    const moved = await store.rows.upsert('jobs', 'j1', { priority: 9 });
    expect(Date.parse(moved.$updatedAt)).toBeGreaterThan(Date.parse(a.$updatedAt));
    expect(moved.$sequence).toBe(a.$sequence);
  });
});

describe('database file', () => {
  it('everything written is there after the file is opened again, and the schema is not set up twice', async () => {
    const file = path.join(dir, 'reopen.db');
    const first = await open(file);
    await first.rows.ensureSchema(V3_TABLES, EXTRA);
    await first.createMemory(mem('c'.repeat(32), { versionId: 'v1', contentHash: 'h1', pinned: true }));
    await first.rows.create('jobs', 'keep', { kind: 'k', attempts: 3 });
    await first.putSecret('web', 'token', 'enc');
    await first.putClient({ clientId: 'c1', clientSecretHash: null, name: 'App', redirectUris: ['https://app.example.com/cb'], tokenEndpointAuthMethod: 'none', grantTypes: ['authorization_code'], createdAt: now, metadata: { client_uri: 'https://app.example.com' } });
    const stamp = (await first.rows.get('jobs', 'keep'))!.$updatedAt;
    first.close();

    const second = await open(file);
    expect(await second.getMemory('c'.repeat(32))).toMatchObject({ pinned: true, versionId: 'v1', contentHash: 'h1' });
    expect(await second.rows.get('jobs', 'keep')).toMatchObject({ attempts: 3, $updatedAt: stamp });
    expect((await second.getSecret('web', 'token'))!.value).toBe('enc');
    expect(await second.getClient('c1')).toMatchObject({ redirectUris: ['https://app.example.com/cb'], metadata: { client_uri: 'https://app.example.com' } });
    const again = await second.rows.ensureSchema(V3_TABLES, EXTRA);
    expect(again).toMatchObject({ ok: true, tables: { created: 0, existing: 7 }, memories: 0 });
    // a write after the restart gets a later stamp than anything written before it
    const later = await second.rows.update('jobs', 'keep', { attempts: 4 });
    expect(Date.parse(later.$updatedAt)).toBeGreaterThan(Date.parse(stamp));
    second.close();
  });

  it('a column whose type differs from the spec is reported and blocks the setup', async () => {
    const store = await open(':memory:');
    await store.rows.ensureSchema([{ id: 'aliases', name: 'x', columns: [{ key: 'ns', type: 'integer' }], indexes: [] }]);
    const report = await store.rows.ensureSchema(V3_TABLES, EXTRA);
    expect(report.ok).toBe(false);
    expect(report.drift).toContainEqual(expect.objectContaining({ table: 'aliases', column: 'ns', kind: 'type', blocking: true }));
    expect(schemaLine(report)).toContain('[storage] !!! schema v3 setup failed');
  });
});

describe('fixed tables', () => {
  it('tokens: consumed once, revoked by family and client, expired ones purged', async () => {
    const store = await open(':memory:');
    const token = (hash: string, extra: Partial<Parameters<Store['putToken']>[0]> = {}) => ({ tokenHash: hash, kind: 'refresh' as const, clientId: 'c1', userId: 'u', userEmail: 'admin@example.com', scope: 'memory', resource: null, family: 'f1', createdAt: now, expiresAt: '2999-01-01T00:00:00.000Z', revokedAt: null, lastUsedAt: null, ...extra });
    await store.putToken(token('t1'));
    await store.putToken(token('t2', { family: 'f2' }));
    await store.putToken(token('t3', { clientId: 'c2', family: 'f3' }));
    await store.putToken(token('old', { family: 'f9', expiresAt: '2020-01-01T00:00:00+00:00' }));
    const [a, b] = await Promise.all([store.consumeToken('t1'), store.consumeToken('t1')]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect((await store.getToken('t1'))!.revokedAt).not.toBeNull();
    await store.revokeFamily('f2');
    await store.revokeClientTokens('c2');
    await store.setTokenScope('t2', 'memory vault');
    expect((await store.listTokens()).map((t) => [t.tokenHash, !!t.revokedAt, t.scope])).toEqual([['t1', true, 'memory'], ['t2', true, 'memory vault'], ['t3', true, 'memory'], ['old', false, 'memory']]);
    await store.putCode({ codeHash: 'k', clientId: 'c1', userId: 'u', userEmail: 'admin@example.com', redirectUri: 'https://app.example.com/cb', codeChallenge: 'x', codeChallengeMethod: 'S256', scope: 'memory', resource: null, expiresAt: '2999-01-01T00:00:00.000Z' });
    expect(await store.purgeExpired()).toBe(1);
    expect(await store.takeCode('k')).toMatchObject({ clientId: 'c1', resource: null });
    expect(await store.takeCode('k')).toBeNull();
  });

  it('documents, vault, skills, secrets and audit keep their fields and their order', async () => {
    const store = await open(':memory:');
    const doc = { slug: 'rules', title: 'Rules', kind: 'memory' as const, description: 'd', body: '# Rules', files: '[]', tags: '["a"]', project: null, enabled: true, toInstructions: true, toFile: false, version: 2, checksum: 'c', source: 'a-very-long-source-name', createdAt: now, updatedAt: now };
    await store.putKnowledge(doc);
    await store.putKnowledge({ ...doc, slug: 'notes', enabled: false });
    await store.putKnowledge({ ...doc, version: 3 });
    expect((await store.listKnowledge()).map((d) => [d.slug, d.version, d.enabled])).toEqual([['rules', 3, true], ['notes', 2, false]]);
    expect((await store.getKnowledge('rules'))!.source).toBe('a-very-long-sour');
    const item = { id: 'v1', type: 'login', title: 'Mail', tags: '[]', project: 'acme', category: null, url: 'https://mail.example.com', favorite: true, expiresAt: null, createdAt: now, updatedAt: now, lastRevealedAt: null, secret: 'enc' };
    await store.putVaultRow(item);
    await store.markVaultRevealed('v1', now);
    expect(await store.getVaultRow('v1')).toEqual({ ...item, lastRevealedAt: now });
    await store.putSkillDef({ name: 'weather', manifest: { name: 'weather', tools: [{ name: 'now' }] }, enabled: true, createdAt: now, updatedAt: now });
    expect((await store.getSkillDef('weather'))!.manifest).toEqual({ name: 'weather', tools: [{ name: 'now' }] });
    await store.putSecret('weather', 'key', 'one');
    await store.putSecret('weather', 'key', 'two');
    await store.putSecret('mail', 'key', 'three');
    expect((await store.listSecrets('weather')).map((s) => s.value)).toEqual(['two']);
    expect(await store.listSecrets()).toHaveLength(2);
    await expect(store.putSecret('weather', 'big', 'x'.repeat(16385))).rejects.toThrow('secrets.value exceeds');
    for (let i = 0; i < 2005; i++) await store.addAudit({ ts: now, skill: 's', tool: `t${i}`, clientId: 'c', userId: 'u', ok: i % 2 === 0, ms: i, argsPreview: '', resultPreview: '' });
    const audit = await store.listAudit(3000);
    expect(audit).toHaveLength(2000);
    expect(audit[0]).toMatchObject({ tool: 't2004', ok: true, ms: 2004 });
    expect(audit.at(-1)!.tool).toBe('t5');
    await store.deleteKnowledge('rules');
    await store.deleteVaultRow('v1');
    await store.deleteSkillDef('weather');
    await store.deleteSecret('mail', 'key');
    expect([await store.getKnowledge('rules'), await store.getVaultRow('v1'), await store.getSkillDef('weather'), await store.getSecret('mail', 'key')]).toEqual([null, null, null, null]);
  });
});
