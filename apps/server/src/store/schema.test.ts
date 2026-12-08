import { expect, it } from 'vitest';
import { MEMORIES_LEGACY, MEMORIES_V3_COLUMNS, V3_TABLES, estimateWidth, indexLength } from './schema.js';
import { assertId } from './rows.js';

it('v3 tables follow the width, index and column rules', () => {
  expect(V3_TABLES.map((t) => t.id)).toEqual(['episodes', 'fact_versions', 'aliases', 'edges', 'summaries', 'jobs', 'model_ledger']);
  for (const t of V3_TABLES) {
    expect(estimateWidth(t), t.id).toBeLessThan(20_000);
    expect(t.columns.length).toBeLessThan(100);
    expect(new Set(t.columns.map((c) => c.key)).size).toBe(t.columns.length);
    for (const c of t.columns) {
      expect(c.key.length).toBeLessThanOrEqual(36);
      if (c.type === 'varchar') expect(c.size, `${t.id}.${c.key}`).toBeGreaterThan(0);
    }
    for (const i of t.indexes) {
      expect(indexLength(t, i), `${t.id}.${i.key}`).toBeLessThanOrEqual(768);
      for (const col of i.columns) expect(t.columns.some((c) => c.key === col), `${t.id}.${i.key}.${col}`).toBe(true);
    }
    assertId(t.id.replace('_', '-'));
  }
  // memories: ~22.9 KB + two columns; upper limit 65,535 bytes
  const memories = { columns: [...MEMORIES_LEGACY.columns, ...MEMORIES_V3_COLUMNS] };
  expect(estimateWidth(memories)).toBeLessThan(65_535);
  expect(estimateWidth(memories) - estimateWidth(MEMORIES_LEGACY)).toBe(36 * 4 + 1 + 64 * 4 + 1);
  // Example: varchar ≤255 size×4+1, >255 size×4+2, others 20
  expect(estimateWidth({ columns: [{ key: 'a', type: 'varchar', size: 255 }, { key: 'b', type: 'varchar', size: 256 }, { key: 'c', type: 'text' }] })).toBe(1067 + 1021 + 1026 + 20);
});
