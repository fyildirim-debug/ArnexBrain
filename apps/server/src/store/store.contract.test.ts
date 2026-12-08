import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fakeAppwrite } from '../test/fake-appwrite.js';
import { FileStore } from './file.js';
import { factHash } from './heads.js';
import { RowConflict, W, type StoredRow } from './rows.js';
import { MEMORIES_TABLE, MEMORIES_V3_COLUMNS, V3_TABLES } from './schema.js';
import { schemaLine } from './schema-ensure.js';
import type { MemoryRow, Store } from './types.js';
import { rmTemp } from '../test/tmp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-contract-'));
afterAll(() => rmTemp(dir));

const kinds: Array<[string, () => Promise<Store>]> = [
  ['FileStore', async () => {
    const s = new FileStore(path.join(dir, `s-${Math.random().toString(36).slice(2)}.json`));
    await s.init();
    return s;
  }],
  ['AppwriteStore (fake REST)', async () => fakeAppwrite().store()],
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

describe('fake Appwrite: schema setup edge cases', () => {
  it('an existing column of the wrong type is blocking drift; a small varchar is a warning and the size writes are truncated to is reported', async () => {
    const fake = fakeAppwrite();
    await fake.api.call('POST', '/tablesdb/arnexbrain/tables', { tableId: 'aliases', name: 'x' });
    await fake.api.call('POST', '/tablesdb/arnexbrain/tables/aliases/columns/integer', { key: 'ns', required: false });
    const blocked = await fake.store().rows.ensureSchema(V3_TABLES, EXTRA);
    expect(blocked.ok).toBe(false);
    expect(blocked.drift).toContainEqual(expect.objectContaining({ table: 'aliases', column: 'ns', kind: 'type', blocking: true }));
    expect(schemaLine(blocked)).toContain('[storage] !!! schema v3 setup failed');

    const small = fakeAppwrite();
    await small.api.call('POST', '/tablesdb/arnexbrain/tables', { tableId: 'jobs', name: 'x' });
    await small.api.call('POST', '/tablesdb/arnexbrain/tables/jobs/columns/varchar', { key: 'lastError', size: 100, required: false });
    const warned = await small.store().rows.ensureSchema(V3_TABLES, EXTRA);
    expect(warned.ok).toBe(true);
    expect(warned.drift).toEqual([expect.objectContaining({ table: 'jobs', column: 'lastError', kind: 'size', blocking: false })]);
    expect(warned.sizes).toEqual({ jobs: { lastError: 100 } });
  });

  it('columns are processing first and setup resumes when ready; failed is blocking; 401 keeps v3 off', async () => {
    const fake = fakeAppwrite({ columnDelay: 2 });
    const report = await fake.store().rows.ensureSchema(V3_TABLES, EXTRA);
    expect(report.ok).toBe(true);
    expect(fake.calls.filter((c) => c.method === 'GET' && /tables\/[a-z_]+$/.test(c.path)).length).toBeGreaterThan(14);
    const failing = fakeAppwrite();
    failing.mem.failColumns.add('episodes.body');
    const failed = await failing.store().rows.ensureSchema(V3_TABLES, EXTRA);
    expect(failed.ok).toBe(false);
    expect(failed.drift).toContainEqual(expect.objectContaining({ table: 'episodes', column: 'body', kind: 'failed' }));
    const denied = await fakeAppwrite({ unauthorized: true }).store().rows.ensureSchema(V3_TABLES, EXTRA);
    expect(denied.ok).toBe(false);
    expect(denied.error).toMatch(/^401 /);
    // without a memories table the extra columns cannot be created (the table is never created)
    const noMem = fakeAppwrite();
    delete noMem.mem.specs.memories;
    expect((await noMem.store().rows.ensureSchema(V3_TABLES, EXTRA)).drift).toContainEqual(expect.objectContaining({ table: 'memories', kind: 'missing-table', blocking: true }));
  });

  it('memories write before the schema: a row without v3 fields is written, sending versionId gives an unknown column', async () => {
    const fake = fakeAppwrite();
    const store = fake.store();
    const id = 'b'.repeat(32);
    await store.putMemory(mem(id));
    expect(await store.getMemory(id)).not.toHaveProperty('versionId');
    await expect(store.putMemory(mem(id, { versionId: 'v1' }))).rejects.toThrow('Unknown attribute');
    await store.rows.ensureSchema(V3_TABLES, EXTRA);
    await store.putMemory(mem(id, { versionId: 'v1', contentHash: 'h' }));
    expect(await store.getMemory(id)).toMatchObject({ versionId: 'v1' });
  });

  it('upsertRows and allRows: pages of 100, total=false', async () => {
    const fake = fakeAppwrite();
    await fake.store().rows.ensureSchema(V3_TABLES, EXTRA);
    const rows = Array.from({ length: 230 }, (_, i) => ({ $id: `l${String(i).padStart(4, '0')}`, model: 'm', attempt: i }));
    for (let i = 0; i < rows.length; i += 100) await fake.api.upsertRows('model_ledger', rows.slice(i, i + 100));
    await fake.api.upsertRows('model_ledger', [{ $id: 'l0000', attempt: 999 }]);
    const all = await fake.api.allRows('model_ledger');
    expect(all).toHaveLength(230);
    expect(all.find((r) => r.$id === 'l0000')!.attempt).toBe(999);
    const lists = fake.calls.filter((c) => c.method === 'GET' && c.path.includes('/model_ledger/rows?'));
    expect(lists).toHaveLength(3);
    expect(lists.every((c) => c.path.includes('total=false'))).toBe(true);
  });
});
