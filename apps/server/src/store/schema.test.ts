import { expect, it } from 'vitest';
import { V3_TABLES, varcharSize } from './schema.js';
import { assertId } from './rows.js';

it('v3 tables: unique column names, sized varchars, indexes over columns that exist', () => {
  expect(V3_TABLES.map((t) => t.id)).toEqual(['episodes', 'fact_versions', 'aliases', 'edges', 'summaries', 'jobs', 'model_ledger']);
  for (const t of V3_TABLES) {
    expect(new Set(t.columns.map((c) => c.key)).size).toBe(t.columns.length);
    for (const c of t.columns) {
      expect(c.key).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
      if (c.type === 'varchar') expect(c.size, `${t.id}.${c.key}`).toBeGreaterThan(0);
    }
    expect(new Set(t.indexes.map((i) => i.key)).size).toBe(t.indexes.length);
    for (const i of t.indexes) for (const col of i.columns) expect(t.columns.some((c) => c.key === col), `${t.id}.${i.key}.${col}`).toBe(true);
    assertId(t.id.replace('_', '-'));
  }
  expect(varcharSize('jobs', 'lastError')).toBe(1000);
  expect(varcharSize('jobs', 'payload')).toBeNull();
  expect(varcharSize('nope', 'x')).toBeNull();
});
