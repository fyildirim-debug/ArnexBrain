import { describe, expect, it } from 'vitest';
import type { AppwriteRest, Query } from '../appwrite/rest.js';
import { AppwriteStore } from './appwrite.js';

/** Fake API that mimics Appwrite: a page holds at most 100 rows, continue with cursorAfter */
function fakeApi(total: number) {
  const rows = Array.from({ length: total }, (_, i) => ({ $id: `r${String(i).padStart(5, '0')}`, ts: new Date(Date.UTC(2026, 0, 1) + (total - i) * 1000).toISOString(), skill: 's', tool: 't', clientId: 'c', userId: 'u', ok: true, ms: 1, argsPreview: '{}', resultPreview: '' }));
  const calls: Query[][] = [];
  const api = {
    async listRows(_table: string, queries: Query[]) {
      calls.push(queries);
      const limit = Math.min(Number(queries.find((q) => q.method === 'limit')?.values?.[0] ?? 25), 100);
      const after = queries.find((q) => q.method === 'cursorAfter')?.values?.[0];
      const start = after ? rows.findIndex((r) => r.$id === after) + 1 : 0;
      return { total, rows: rows.slice(start, start + limit) };
    },
  };
  return { api: api as unknown as AppwriteRest, calls };
}

describe('AppwriteStore.listAudit', () => {
  it('gets past the 100-row page limit with a cursor and returns the requested number of rows', async () => {
    const { api, calls } = fakeApi(2350);
    const store = new AppwriteStore(api);
    const rows = await store.listAudit(2000);
    expect(rows).toHaveLength(2000);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2000);
    expect(rows[0]!.id).toBe('r00000');
    expect(rows[1999]!.id).toBe('r01999');
    expect(calls).toHaveLength(20);
    expect(calls[1]!.some((q) => q.method === 'cursorAfter' && q.values?.[0] === 'r00099')).toBe(true);
  });

  it('ends early if the table is shorter than requested; a single request for a small limit', async () => {
    const small = fakeApi(130);
    expect(await new AppwriteStore(small.api).listAudit(4000)).toHaveLength(130);
    expect(small.calls).toHaveLength(2);
    const one = fakeApi(500);
    expect(await new AppwriteStore(one.api).listAudit(50)).toHaveLength(50);
    expect(one.calls).toHaveLength(1);
  });
});
