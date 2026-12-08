import { afterEach, expect, it, vi } from 'vitest';
import { AppwriteRest } from './rest.js';

afterEach(() => vi.unstubAllGlobals());

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

it('getRow: missing (404) and invalid id (400) return null; other errors are thrown', async () => {
  const api = new AppwriteRest('https://backend.example.test/v1', 'project', 'key');
  vi.stubGlobal('fetch', vi.fn(async () => json(404, { type: 'row_not_found', message: 'Row with the requested ID could not be found.' })));
  expect(await api.getRow('memories', 'a'.repeat(32))).toBeNull();
  // If a long key is mistaken for a row id, Appwrite returns 400: such a row cannot exist
  vi.stubGlobal('fetch', vi.fn(async () => json(400, { type: 'general_argument_invalid', message: 'Invalid `rowId` param: Parameter must contain at most 36 chars.' })));
  expect(await api.getRow('memories', 'acme-app-production-environment-server-address')).toBeNull();
  vi.stubGlobal('fetch', vi.fn(async () => json(400, { type: 'row_invalid_structure', message: 'Invalid document structure' })));
  await expect(api.getRow('memories', 'x')).rejects.toThrow('Invalid document structure');
  vi.stubGlobal('fetch', vi.fn(async () => json(500, { type: 'general_server_error', message: 'Server error' })));
  await expect(api.getRow('memories', 'x')).rejects.toThrow('Server error');
});

it('CAS header, total=false, bulk insert limit and rejection of bulk update without a filter', async () => {
  const sent: Array<{ url: string; init: RequestInit }> = [];
  const api = new AppwriteRest('https://backend.example.test/v1', 'project', 'key', (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return json(200, { total: 0, rows: [], $id: 'x', $createdAt: '', $updatedAt: '' });
  }) as unknown as typeof fetch, 'data');
  await api.updateRow('jobs', 'lock-brain', { nonce: 'a' }, { ifUnmodifiedSince: '2026-09-24T10:00:00.000+00:00' });
  expect((sent[0]!.init.headers as Record<string, string>)['X-Appwrite-Timestamp']).toBe('2026-09-24T10:00:00.000+00:00');
  expect(sent[0]!.url).toBe('https://backend.example.test/v1/tablesdb/data/tables/jobs/rows/lock-brain');
  await api.deleteRow('jobs', 'lock-brain', { ifUnmodifiedSince: '2026-09-24T10:00:01.000+00:00' });
  expect(sent[1]!.init.method).toBe('DELETE');
  expect((sent[1]!.init.headers as Record<string, string>)['X-Appwrite-Timestamp']).toBe('2026-09-24T10:00:01.000+00:00');
  await api.updateRow('jobs', 'x', { a: 1 });
  expect((sent[2]!.init.headers as Record<string, string>)['X-Appwrite-Timestamp']).toBeUndefined();
  await api.allRows('memories');
  expect(sent[3]!.url).toContain('total=false');
  await api.listRows('memories', []);
  expect(sent[4]!.url).not.toContain('total=false');
  await expect(api.createRows('episodes', Array.from({ length: 101 }, (_, i) => ({ $id: `r${i}` })))).rejects.toThrow('100');
  await expect(api.upsertRows('episodes', Array.from({ length: 101 }, (_, i) => ({ $id: `r${i}` })))).rejects.toThrow('100');
  await expect(api.updateRows('episodes', { state: 'done' }, [])).rejects.toThrow('without a filter');
  await expect(api.updateRows('episodes', { state: 'done' }, [{ method: 'limit', values: [5] }])).rejects.toThrow('without a filter');
  expect(sent).toHaveLength(5);
});

it('text that looks like an operator (top-level "method" key) is sent marked via PUT/PATCH/POST and comes back unchanged on read', async () => {
  const { operatorLike, OPERATOR_MARK } = await import('./rest.js');
  const { fakeAppwrite } = await import('../test/fake-appwrite.js');
  expect(operatorLike('{"method":"increment","values":[1]}')).toBe(true);
  expect(operatorLike('  {"method":"stringConcat","values":["x"]} ')).toBe(true);
  expect(operatorLike('{"v":1,"d":{"method":"x"}}')).toBe(false);
  expect(operatorLike('[{"method":"x"}]')).toBe(false);
  expect(operatorLike('plain text {"method":1}')).toBe(false);
  const fake = fakeAppwrite();
  const store = fake.store();
  const now = '2026-09-24T10:00:00.000Z';
  const evil = '{"method":"stringConcat","values":[" EK"]}';
  const row = { id: 'a'.repeat(32), key: 'operator', text: evil, category: 'fact', project: null, tags: '[]', pinned: false, source: 'mcp', revision: 1, createdAt: now, updatedAt: now };
  await store.putMemory(row);
  await store.putMemory({ ...row, revision: 2 });
  expect((await store.getMemory(row.id))!.text).toBe(evil);
  // The raw row carries the mark; no top-level JSON object went out in the body
  expect(fake.mem.get('memories', row.id)!.text).toBe(OPERATOR_MARK + evil);
  const puts = fake.calls.filter((c) => c.method === 'PUT');
  expect(puts.every((c) => !(c.body as { data: { text: string } }).data.text.startsWith('{'))).toBe(true);
  // A real text that starts with the mark also comes back unchanged
  await store.putMemory({ ...row, text: OPERATOR_MARK + 'x', revision: 3 });
  expect((await store.getMemory(row.id))!.text).toBe(OPERATOR_MARK + 'x');
  // skill_defs.manifest and oauth_clients.metadata are protected the same way
  await store.putSkillDef({ name: 'k', manifest: { method: 'toggle', values: [] }, enabled: true, createdAt: now, updatedAt: now });
  expect((await store.getSkillDef('k'))!.manifest).toEqual({ method: 'toggle', values: [] });
  await store.putClient({ clientId: 'c1', clientSecretHash: null, name: 'C', redirectUris: [], tokenEndpointAuthMethod: 'none', grantTypes: [], createdAt: now, metadata: { method: 'increment', values: [1] } });
  expect((await store.getClient('c1'))!.metadata).toEqual({ method: 'increment', values: [1] });
  // An unguarded write is applied as an operator by the fake server (without the guard the data would be corrupted)
  const raw = await fake.fetch('https://aw.test/v1/tablesdb/arnexbrain/tables/memories/rows/' + row.id, { method: 'PATCH', headers: {}, body: JSON.stringify({ data: { text: evil } }) });
  expect(raw.status).toBe(200);
  expect(fake.mem.get('memories', row.id)!.text).toBe(OPERATOR_MARK + OPERATOR_MARK + 'x EK');
});
