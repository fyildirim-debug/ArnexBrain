import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import { encrypt } from '../crypto.js';
import { memoryRoutes } from './memory.js';
import { StorageV3, attachStorage } from '../storage/v3.js';
import { MemoryService } from '../memory/service.js';
import { unpackJson, W } from '../store/rows.js';
import { rmTemp } from '../test/tmp.js';

/** Chat export import route: session, v3 queue, spreading over time, zip, skipping duplicates */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-import-chats-'));
const savedEnv = process.env.ARNEX_STORAGE_V3_TEST;
beforeAll(() => { delete process.env.ARNEX_STORAGE_V3_TEST; });
afterAll(() => {
  if (savedEnv !== undefined) process.env.ARNEX_STORAGE_V3_TEST = savedEnv;
  // If the folder is emptied while the store does its last background write, ENOTEMPTY occurs: retry
  rmTemp(dir);
});

const cookie = `arnex_session=${encrypt(JSON.stringify({ s: 'local', u: { id: 'local-admin', email: 'alex@example.com', name: 'Alex' }, exp: Date.now() + 3_600_000 }))}`;
const post = (body: unknown, auth = true) => ({ method: 'POST', headers: { ...(auth ? { cookie } : {}), 'content-type': 'application/json' }, body: JSON.stringify(body) });
const exportJson = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => ({
  uuid: `c-${i}`, name: `Chat ${i}`, created_at: new Date(Date.now() - i * 3_600_000).toISOString(),
  chat_messages: [{ sender: 'human', text: `Alex's server number ${i} is on examplehost; it is deployed with Dokploy and backed up every night.` }, { sender: 'assistant', text: 'OK.' }],
})));

it('conversations.json and zip are queued spread over time; the same chat is not taken twice', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const store = new SqliteStore(path.join(dir, 's.db'));
  await store.init();
  const storage = attachStorage(store, new StorageV3(store, { quiet: true }));
  await storage.boot({ backupOk: true });
  const memory = new MemoryService(store, { vectorPath: null });
  const app = memoryRoutes({ store, memory });
  const data = Buffer.from(exportJson(3)).toString('base64');

  expect((await app.request('/api/memory/import-chats', post({ filename: 'conversations.json', data }, false))).status).toBe(401);
  expect((await app.request('/api/memory/import-chats', post({ filename: 'x.json', data: Buffer.from('{broken').toString('base64') }))).status).toBe(400);

  const before = Date.now();
  const r = await (await app.request('/api/memory/import-chats', post({ filename: 'conversations.json', data }))).json() as Record<string, unknown>;
  expect(r).toMatchObject({ source: 'claude', conversations: 3, queuedConversations: 3, queuedChunks: 3, skippedDuplicate: 0 });
  const s = (await memory.storage())!;
  const rows = await s.episodes.list([W.eq('kind', 'ingest'), W.eq('state', 'new')], { limit: 10 });
  expect(rows).toHaveLength(3);
  // Every item is queued at a future time (the first after 11 min, the rest 24 min apart)
  const starts = rows.map((row) => Date.parse(String(row.stateAt))).sort((a, b) => a - b);
  expect(starts[0]! - before).toBeGreaterThanOrEqual(11 * 60_000 - 1000);
  expect(starts[1]! - starts[0]!).toBe(24 * 60_000);
  expect(unpackJson<Record<string, unknown>>(rows[0]!.meta, {})).toMatchObject({ source: 'chat-export', exportSource: 'claude', tool: 'memory_process' });

  // Zip: conversations.json is in a subfolder; earlier ones are skipped, the new chat is added
  const zip = new JSZip();
  zip.file('export/conversations.json', exportJson(4));
  const zipped = await zip.generateAsync({ type: 'nodebuffer' });
  const again = await (await app.request('/api/memory/import-chats', post({ filename: 'claude-export.zip', data: zipped.toString('base64') }))).json() as Record<string, unknown>;
  expect(again).toMatchObject({ conversations: 4, queuedConversations: 1, skippedDuplicate: 3, monthlyUsed: 3 });
  const empty = new JSZip();
  empty.file('other.json', '[]');
  expect((await app.request('/api/memory/import-chats', post({ filename: 'x.zip', data: (await empty.generateAsync({ type: 'nodebuffer' })).toString('base64') }))).status).toBe(400);
});
