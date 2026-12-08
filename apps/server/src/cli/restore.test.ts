import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-restore-cli-'));
afterAll(() => rmTemp(dir));

async function setup(name: string, base = Date.parse('2026-09-23T10:00:00Z')) {
  const { FileStore } = await import('../store/file.js');
  const { MemoryService } = await import('../memory/service.js');
  const { VaultService } = await import('../vault/service.js');
  const { writeBackup } = await import('../backup.js');
  const source = new FileStore(path.join(dir, `${name}-source.json`));
  await source.init();
  await new MemoryService(source).save({ key: 'cli-fact', text: 'The Acme app runs on myserver.', project: 'Acme' });
  await new VaultService(source).create({ type: 'password', title: 'Cli login', fields: { username: 'jane', password: 'very-secret-password-42' } });
  const backups = path.join(dir, `${name}-backups`);
  const older = await writeBackup(source, backups, new Date(base));
  await new MemoryService(source).save({ key: 'cli-later', text: 'Deploys go out on Mondays.' });
  const newer = await writeBackup(source, backups, new Date(base + 86_400_000));
  const targetFile = path.join(dir, `${name}-target.json`);
  const lines: string[] = [];
  let opened = 0;
  const deps = {
    dir: backups,
    storeKind: 'file' as const,
    out: (line: string) => void lines.push(line),
    confirm: async () => true,
    serverRunning: async () => false,
    openStore: async () => {
      opened++;
      const s = new FileStore(targetFile);
      await s.init();
      return s;
    },
  };
  const target = async () => {
    const s = new FileStore(targetFile);
    await s.init();
    return s;
  };
  return { deps, lines, older, newer, backups, target, opened: () => opened };
}

describe('restore command', () => {
  it('--list shows the backups newest first and does not open the store', async () => {
    const { restoreCli } = await import('./restore.js');
    const t = await setup('list');
    expect(await restoreCli(['--list'], t.deps)).toBe(0);
    const text = t.lines.join('\n');
    expect(text.indexOf(t.newer.name)).toBeGreaterThanOrEqual(0);
    expect(text.indexOf(t.newer.name)).toBeLessThan(text.indexOf(t.older.name));
    expect(t.opened()).toBe(0);
  });

  it('--check reads a backup and reports its content without writing anything', async () => {
    const { restoreCli } = await import('./restore.js');
    const t = await setup('check');
    expect(await restoreCli(['--check'], t.deps)).toBe(0);
    expect(t.lines.join('\n')).toContain(t.newer.name);
    expect(t.lines.join('\n')).toMatch(/memories\s+2/);
    expect(t.opened()).toBe(0);
    expect((await (await t.target()).listMemories()).length).toBe(0);
  });

  it('restores the newest backup into an empty store; a second run adds nothing', async () => {
    const { restoreCli } = await import('./restore.js');
    const t = await setup('latest');
    expect(await restoreCli(['--yes'], t.deps)).toBe(0);
    const store = await t.target();
    expect((await store.listMemories()).map((m) => m.key).sort()).toEqual(['cli-fact', 'cli-later']);
    expect(await store.listVaultRows()).toHaveLength(1);
    t.lines.length = 0;
    expect(await restoreCli(['--yes'], t.deps)).toBe(0);
    expect(t.lines.join('\n')).toMatch(/memories\s+0\s+2/);
  });

  it('--file picks a named backup', async () => {
    const { restoreCli } = await import('./restore.js');
    const t = await setup('named');
    expect(await restoreCli(['--yes', '--file', t.older.name], t.deps)).toBe(0);
    expect((await (await t.target()).listMemories()).map((m) => m.key)).toEqual(['cli-fact']);
  });

  it('after the store was lost, the default is the last backup that still holds the data', async () => {
    const { restoreCli } = await import('./restore.js');
    const { writeBackup } = await import('../backup.js');
    const { FileStore } = await import('../store/file.js');
    // Recent dates: a fuller backup is held back for 30 days
    const base = Date.now() - 5 * 86_400_000;
    const t = await setup('lost', base);
    const empty = new FileStore(path.join(dir, 'lost-empty.json'));
    await empty.init();
    await writeBackup(empty, t.backups, new Date(base + 2 * 86_400_000));
    await writeBackup(empty, t.backups, new Date(base + 3 * 86_400_000));
    expect(await restoreCli(['--yes'], t.deps)).toBe(0);
    expect(t.lines.join('\n')).toContain(`Using ${t.newer.name}`);
    expect((await (await t.target()).listMemories()).map((m) => m.key).sort()).toEqual(['cli-fact', 'cli-later']);
  });

  it('does nothing when the question is answered with no', async () => {
    const { restoreCli } = await import('./restore.js');
    const t = await setup('declined');
    expect(await restoreCli([], { ...t.deps, confirm: async () => false })).toBe(1);
    expect(t.opened()).toBe(0);
  });

  it('refuses while the server is running on a file store, unless forced', async () => {
    const { restoreCli } = await import('./restore.js');
    const t = await setup('running');
    expect(await restoreCli(['--yes'], { ...t.deps, serverRunning: async () => true })).toBe(2);
    expect(t.opened()).toBe(0);
    expect(t.lines.join('\n')).toMatch(/stop/i);
    expect(await restoreCli(['--yes', '--force'], { ...t.deps, serverRunning: async () => true })).toBe(0);
  });

  it('a missing or unreadable backup is an error with a clear message', async () => {
    const { restoreCli } = await import('./restore.js');
    const t = await setup('broken');
    expect(await restoreCli(['--yes', '--file', 'arnex-20200101-0000.json.gz.enc'], t.deps)).toBe(1);
    expect(t.lines.join('\n')).toMatch(/not found/i);
    fs.writeFileSync(path.join(t.backups, 'arnex-20270101-0000.json.gz.enc'), 'axb2\nnot a real backup at all, just bytes');
    t.lines.length = 0;
    expect(await restoreCli(['--check'], t.deps)).toBe(1);
    expect(t.lines.join('\n')).toMatch(/ARNEX_MASTER_KEY/);
    expect(await restoreCli(['--bogus'], t.deps)).toBe(1);
  });
});
