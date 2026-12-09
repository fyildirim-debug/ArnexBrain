import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import { VaultService } from '../vault/service.js';
import { MemoryService } from './service.js';
import { MemoryAiControl } from './control.js';
import { SearchHints, cleanHints, hintVersion } from './hints.js';
import { rmTemp } from '../test/tmp.js';

let dir: string;
let store: SqliteStore;
let memory: MemoryService;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-hints-'));
  store = new SqliteStore(path.join(dir, 'store.db'));
  await store.init();
  memory = new MemoryService(store, { vectorPath: null });
});
afterEach(() => { vi.unstubAllGlobals(); rmTemp(dir); });

const entry = (key: string, text: string, project: string | null = null) => ({ key, text, project });

describe('cleanHints', () => {
  it('short, no duplicates, at most 8; a number that is not in the entry and a secret are dropped', () => {
    const src = 'myserver listens for SSH on port 2222';
    const out = cleanHints(['connecting remotely', 'Connecting Remotely', 'SSH LOGIN', 'ssh login', '- ssh port 2222', 'port 22', 'x', 'a'.repeat(61), 42, 'token sk-abcdefghijklmnopqrstuvwxyz0123456789', 'one', 'two', 'three', 'four', 'five', 'six', 'seven'], src);
    expect(out[0]).toBe('connecting remotely');
    expect(out).toContain('ssh port 2222');
    expect(out).not.toContain('port 22');
    expect(out.some((h) => h.includes('sk-abcdef'))).toBe(false);
    expect(out.length).toBeLessThanOrEqual(8);
    expect(out.filter((h) => h.toLowerCase() === 'connecting remotely')).toHaveLength(1);
    expect(out.filter((h) => h.toLowerCase() === 'ssh login')).toHaveLength(1);
    expect(cleanHints('not a list', src)).toEqual([]);
  });
});

describe('SearchHints', () => {
  it('a hint is ignored once the text changes; missing entries, pruning and writing to disk', async () => {
    const file = path.join(dir, 'hints', 'search-hints.json');
    const h = new SearchHints(file);
    await h.load();
    const a = entry('a', 'The PhotoApp server has no GPU');
    const b = entry('b', 'Alex lives in Izmir');
    h.set(a, ['graphics card', 'graphics processor']);
    expect(h.get(a)).toEqual(['graphics card', 'graphics processor']);
    expect(h.get({ ...a, text: 'A GPU was installed in the PhotoApp server' })).toEqual([]);
    const all = [a, b].map((e) => ({ ...e, id: e.key, category: 'fact', tags: [], pinned: false, source: 't', revision: 1, createdAt: '', updatedAt: '' }));
    expect(h.missing(all, 10).map((e) => e.key)).toEqual(['b']);
    expect(h.missing(all, 10, (e) => e.key === 'b')).toEqual([]);
    // An empty list counts as "processed" too: not asked again unless the text changes
    h.set(b, []);
    expect(h.missing(all, 10)).toEqual([]);
    expect(h.count(all)).toBe(1);
    await h.save();
    const again = new SearchHints(file);
    await again.load();
    expect(again.get(a)).toEqual(['graphics card', 'graphics processor']);
    again.prune(new Set(['b']));
    expect(again.get(a)).toEqual([]);
    expect(hintVersion(a)).not.toBe(hintVersion({ ...a, project: 'PhotoApp' }));
  });
});

describe('retrieval with search hints', () => {
  it('a GPU entry asked for as "graphics card" comes first thanks to its hint', async () => {
    await memory.save({ key: 'photoapp-gpu', text: 'PhotoApp removes backgrounds with rembg on the CPU; the server has no GPU.', category: 'infrastructure' }, 'test');
    await memory.save({ key: 'photoapp-service', text: 'The PhotoApp image editing service runs on Python FastAPI.', category: 'project' }, 'test');
    await memory.save({ key: 'gaming-pc', text: 'The gaming PC at home has an RTX 4070.', category: 'fact' }, 'test');
    const before = (await memory.contextFor('does the photo service have a graphics card', 8000, { semantic: false })).map((e) => e.key);
    expect(before[0]).not.toBe('photoapp-gpu');
    const gpu = (await memory.all()).find((e) => e.key === 'photoapp-gpu')!;
    memory.hints.set(gpu, ['graphics card', 'graphics processor', 'photo service hardware']);
    const after = (await memory.contextFor('does the photo service have a graphics card', 8000, { semantic: false })).map((e) => e.key);
    expect(after[0]).toBe('photoapp-gpu');
    // Once the text changes the old hint no longer has an effect
    await memory.save({ key: 'photoapp-gpu', text: 'A GPU will be added to the PhotoApp server at the end of 2026.', category: 'infrastructure' }, 'test');
    const fresh = (await memory.all()).find((e) => e.key === 'photoapp-gpu')!;
    expect(memory.hints.get(fresh)).toEqual([]);
  });
});

describe('the hints job of the brain', () => {
  const setup = async () => {
    const vault = new VaultService(store);
    await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'test-private-value' } });
    const control = new MemoryAiControl(store, memory, vault);
    await control.save({ ...await control.settings.get(), automatic: true, adaptive: false, model: 'glm-5.3-flash', baseUrl: 'https://example.com/v1' });
    return control;
  };
  const reply = (content: unknown) => vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] })));

  it('writes hints for entries without them in batches of 20; a skipped entry gets an empty list', async () => {
    await memory.save({ key: 'myserver-ssh', text: 'myserver listens for SSH on port 2222 and only allows key-based login.' }, 'test');
    await memory.save({ key: 'alex-location', text: 'Alex lives in Izmir.' }, 'test');
    const control = await setup();
    const batch = await control.nextHintsBatch();
    expect(batch!.map((e) => e.key).sort()).toEqual(['alex-location', 'myserver-ssh']);
    const mock = reply({ items: [{ key: 'myserver-ssh', hints: ['connecting remotely', 'logging in to the server', 'port 22', 'ssh port 2222'] }, { key: 'made-up', hints: ['x y'] }] });
    vi.stubGlobal('fetch', mock);
    const r = await (control as unknown as { runJob: (...a: unknown[]) => Promise<Record<string, unknown>> }).runJob('hints', 'automatic', Date.now(), { nextPending: null, pending: 0 }, 7, 1);
    expect(r).toMatchObject({ job: 'hints', mode: 'ai' });
    const prompt = JSON.parse(String((mock.mock.calls[0] as unknown as [string, RequestInit])[1].body)).messages[0].content as string;
    expect(prompt).toContain('synonyms');
    const all = await memory.all();
    const ssh = all.find((e) => e.key === 'myserver-ssh')!;
    expect(memory.hints.get(ssh)).toEqual(['connecting remotely', 'logging in to the server', 'ssh port 2222']);
    expect(memory.hints.has(all.find((e) => e.key === 'alex-location')!)).toBe(true);
    expect(await control.nextHintsBatch()).toBeNull();
    // Coverage shows up in the intelligence view of the panel
    expect(await control.intelligence()).toMatchObject({ hints: { ready: 1, total: 2 } });
  });

  it('when the model fails the entries are skipped and no hint is written', async () => {
    await memory.save({ key: 'an-entry', text: 'An entry.' }, 'test');
    const control = await setup();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('broken', { status: 400 })));
    const r = await (control as unknown as { runJob: (...a: unknown[]) => Promise<Record<string, unknown>> }).runJob('hints', 'automatic', Date.now(), { nextPending: null, pending: 0 }, 7, 1);
    expect(r).toMatchObject({ job: 'hints', mode: 'fallback' });
    expect(memory.hints.count(await memory.all())).toBe(0);
  });
});
