import { expect, it } from 'vitest';
import { MemTables } from './memtables.js';
import { RowStoreError } from './rows.js';
import type { TableSpec } from './schema.js';

const spec: TableSpec = { id: 't', name: 'T', columns: [{ key: 'name', type: 'varchar', size: 8 }, { key: 'n', type: 'integer' }, { key: 'at', type: 'datetime' }, { key: 'ok', type: 'boolean' }, { key: 'body', type: 'text' }], indexes: [] };
const fresh = () => new MemTables({}, { t: structuredClone(spec) });
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return `${(err as RowStoreError).status} ${(err as RowStoreError).type}`;
  }
  return 'ok';
};

it('id is unique case-insensitively; $sequence increases; the clock is monotonic and in Appwrite format', () => {
  const m = fresh();
  const a = m.create('t', 'Abc', { name: 'x' });
  expect(code(() => m.create('t', 'aBC', { name: 'y' }))).toBe('409 row_already_exists');
  const b = m.create('t', 'b', { name: 'y', at: '2026-09-24T10:00:00Z' });
  expect(b.$sequence).toBe(a.$sequence + 1);
  expect(b.$createdAt > a.$createdAt).toBe(true);
  expect(a.$createdAt).toMatch(/\+00:00$/);
  expect(b.at).toBe('2026-09-24T10:00:00.000+00:00');
  expect(m.get('t', 'ABC')!.name).toBe('x');
  expect(code(() => m.create('t', 'x'.repeat(37), {}))).toBe('400 general_argument_invalid');
  expect(code(() => m.create('missing', 'a', {}))).toBe('404 table_not_found');
});

it('$updatedAt advances only when a value changes; CAS 409; missing row 404', () => {
  const m = fresh();
  const r = m.create('t', 'a', { name: 'x', n: 1 });
  const same = m.update('t', 'a', { name: 'x' });
  expect(same.$updatedAt).toBe(r.$updatedAt);
  const changed = m.update('t', 'a', { n: 2 }, r.$updatedAt);
  expect(changed.$updatedAt > r.$updatedAt).toBe(true);
  expect(code(() => m.update('t', 'a', { n: 3 }, r.$updatedAt))).toBe('409 row_update_conflict');
  expect(code(() => m.remove('t', 'a', r.$updatedAt))).toBe('409 row_update_conflict');
  m.remove('t', 'a', changed.$updatedAt);
  expect(m.get('t', 'a')).toBeNull();
  expect(code(() => m.update('t', 'a', { n: 1 }))).toBe('404 row_not_found');
  // upsert: a column that is not sent keeps its old value
  m.upsert('t', 'u', { name: 'a', n: 5 });
  expect(m.upsert('t', 'u', { name: 'b' }).n).toBe(5);
});

it('schema is enforced: unknown column, varchar overflow, wrong type are 400', () => {
  const m = fresh();
  expect(code(() => m.create('t', 'a', { nope: 1 }))).toBe('400 row_invalid_structure');
  expect(code(() => m.create('t', 'a', { name: '123456789' }))).toBe('400 row_invalid_structure');
  expect(code(() => m.create('t', 'a', { n: '1' }))).toBe('400 row_invalid_structure');
  expect(code(() => m.create('t', 'a', { n: 1.5 }))).toBe('400 row_invalid_structure');
  expect(code(() => m.create('t', 'a', { ok: 'true' }))).toBe('400 row_invalid_structure');
  expect(code(() => m.create('t', 'a', { at: 'yesterday' }))).toBe('400 row_invalid_structure');
  expect(code(() => m.create('t', 'a', { body: 'é'.repeat(40_000) }))).toBe('400 row_invalid_structure');
  expect(code(() => m.create('t', 'a', { $updatedAt: 'x' }))).toBe('400 row_invalid_structure');
  expect(code(() => m.list('t', { where: [{ op: 'equal', col: 'nope', values: [1] }], limit: 1 }))).toBe('400 general_query_invalid');
});

it('list: default 25, case-insensitive equality, cursor, select; bulk insert ≤100 and all-or-nothing', () => {
  const m = fresh();
  expect(code(() => m.createMany('t', Array.from({ length: 101 }, (_, i) => ({ $id: `r${i}` }))))).toBe('400 general_argument_invalid');
  m.createMany('t', Array.from({ length: 60 }, (_, i) => ({ $id: `r${String(i).padStart(2, '0')}`, name: i % 2 ? 'Odd' : 'even', n: i })));
  expect(code(() => m.createMany('t', [{ $id: 'fresh' }, { $id: 'R05' }]))).toBe('409 row_already_exists');
  expect(m.get('t', 'fresh')).toBeNull();
  expect(m.list('t', {}).rows).toHaveLength(25);
  expect(m.list('t', { where: [{ op: 'equal', col: 'name', values: ['ODD'] }], limit: 100 }).rows).toHaveLength(30);
  const first = m.list('t', { order: [['n', 'desc']], limit: 10 }).rows;
  expect(first[0]!.n).toBe(59);
  const next = m.list('t', { order: [['n', 'desc']], limit: 10, cursorAfter: first[9]!.$id }).rows;
  expect(next[0]!.n).toBe(49);
  expect(code(() => m.list('t', { limit: 1, cursorAfter: 'missing' }))).toBe('400 general_cursor_not_found');
  const sel = m.list('t', { limit: 1, select: ['n'] }).rows[0]!;
  expect(Object.keys(sel).sort()).toEqual(['$id', 'n']);
  expect(m.list('t', { where: [{ op: 'greaterThanEqual', col: 'n', values: [50] }, { op: 'lessThan', col: 'n', values: [55] }], limit: 100 }).rows.map((r) => r.n)).toEqual([50, 51, 52, 53, 54]);
  expect(m.list('t', { limit: 1 }).total).toBe(60);
  expect(m.list('t', { limit: 1 }, { total: false }).total).toBe(0);
  expect(m.updateWhere('t', { ok: true }, [{ op: 'equal', col: '$id', values: ['r01', 'r02'] }])).toHaveLength(2);
});
