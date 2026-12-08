import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { FileStore } from './file.js';
import { rmTemp } from '../test/tmp.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-filestore-'));
afterAll(() => rmTemp(dir));

const fresh = async () => {
  const file = path.join(dir, `s-${Math.random().toString(36).slice(2)}.json`);
  const store = new FileStore(file);
  await store.init();
  return { file, store };
};

const vaultRow = (id: string) => ({ id, title: id, type: 'note', project: '', tags: '', fields: '{}', favorite: false, trashedAt: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }) as never;

describe('FileStore persistence', () => {
  it('writes compact JSON that a new instance reads back', async () => {
    const { file, store } = await fresh();
    await store.putVaultRow(vaultRow('a'));
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).not.toContain('\n  ');
    const again = new FileStore(file);
    await again.init();
    expect((await again.getVaultRow('a'))?.id).toBe('a');
  });

  it('still reads a store written with indentation', async () => {
    const { file } = await fresh();
    fs.writeFileSync(file, JSON.stringify({ vault: [vaultRow('old')] }, null, 2));
    const store = new FileStore(file);
    await store.init();
    expect((await store.getVaultRow('old'))?.id).toBe('old');
  });

  it('a burst of writes is serialised far fewer times than it is called, and nothing is lost', async () => {
    const { file, store } = await fresh();
    const spy = vi.spyOn(JSON, 'stringify');
    await Promise.all(Array.from({ length: 50 }, (_, i) => store.putVaultRow(vaultRow(`r${i}`))));
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    expect(calls).toBeLessThan(10);
    const again = new FileStore(file);
    await again.init();
    expect(await again.listVaultRows()).toHaveLength(50);
  });

  it('leaves no temporary file behind', async () => {
    const { file, store } = await fresh();
    await store.putVaultRow(vaultRow('a'));
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith(path.basename(file)) && f.endsWith('.tmp'))).toEqual([]);
  });

  it('a failed write reaches the waiting caller and the next write succeeds', async () => {
    const { file, store } = await fresh();
    const real = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    await expect(store.putVaultRow(vaultRow('a'))).rejects.toThrow('disk full');
    spy.mockImplementation(real);
    await store.putVaultRow(vaultRow('b'));
    spy.mockRestore();
    const again = new FileStore(file);
    await again.init();
    expect((await again.listVaultRows()).map((r) => r.id).sort()).toEqual(['a', 'b']);
  });
});
