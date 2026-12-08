import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { rmTemp } from './test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-backup-'));
/** The same tests also run with storage v3 enabled (ARNEX_STORAGE_V3_TEST=on) */
const V3 = process.env.ARNEX_STORAGE_V3_TEST === 'on';
const legacyCounts = (counts: Record<string, number>) => Object.fromEntries(Object.entries(counts).filter(([k]) => !k.startsWith('tables.')));
afterAll(() => rmTemp(dir));
afterEach(() => vi.restoreAllMocks());

async function filled(name: string) {
  const { FileStore } = await import('./store/file.js');
  const { MemoryService } = await import('./memory/service.js');
  const { VaultService } = await import('./vault/service.js');
  const { KnowledgeService } = await import('./knowledge/service.js');
  const store = new FileStore(path.join(dir, `${name}.json`));
  await store.init();
  const memory = new MemoryService(store);
  await memory.save({ key: 'backup-fact', text: 'The Acme app runs on myserver.', project: 'Acme', tags: ['related:other'] });
  await memory.save({ key: 'backup-other', text: 'The Dokploy panel is at deploy.example.com.', pinned: true });
  await new KnowledgeService(store, memory).create({ slug: 'backup-rule', title: 'Backup rule', kind: 'memory', body: 'Take a backup first.' });
  await new VaultService(store).create({ type: 'password', title: 'Backup login', fields: { username: 'jane', password: 'very-secret-password-42' } });
  await store.putSkillDef({ name: 'sample', manifest: { name: 'sample', tools: [] }, enabled: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
  await store.putSecret('memory-ai', 'settings', 'v1.encrypted.value.sample');
  await store.putClient({ clientId: 'client-1', clientSecretHash: null, name: 'Desktop client', redirectUris: ['https://client.example.test/cb'], tokenEndpointAuthMethod: 'none', grantTypes: ['authorization_code'], createdAt: '2026-01-01T00:00:00.000Z', metadata: {} });
  for (let i = 0; i < 3; i++) await store.addAudit({ id: `audit-${i}`, ts: `2026-09-2${i}T00:00:00.000Z`, skill: 'vault', tool: 'create', clientId: 'panel', userId: 'jane', ok: true, ms: 1, argsPreview: '{}', resultPreview: 'ok' });
  return { store, memory };
}

describe('in-app local backup', () => {
  it('writes the whole store to an encrypted, atomic, 0600 file; restores into an empty store without loss', async () => {
    const { writeBackup, readBackup, restoreBackup, listBackups } = await import('./backup.js');
    const { FileStore } = await import('./store/file.js');
    const { store } = await filled('source');
    const out = path.join(dir, 'backups-1');
    const file = await writeBackup(store, out, new Date('2026-09-24T15:04:30Z'));
    expect(file.name).toBe('arnex-20260924-1504.json.gz.enc');
    const full = path.join(out, file.name);
    expect(fs.statSync(full).mode & 0o777).toBe(0o600);
    // No temp file is left; the content is not plain text (the Vault value is already encrypted and the entry text is not visible either)
    expect(fs.readdirSync(out)).toEqual([file.name]);
    const raw = fs.readFileSync(full);
    // v2 stream format: 'axb2\n' header, then the IV and the encrypted gzip stream
    expect(raw.subarray(0, 5).toString('latin1')).toBe('axb2\n');
    for (const plain of ['The Acme app', 'very-secret-password-42', 'Take a backup first', 'client-1']) expect(raw.includes(plain)).toBe(false);
    expect(file.size).toBe(raw.length);
    expect(file.plainBytes).toBeGreaterThan(raw.length / 2);
    expect((await listBackups(out)).map((f) => f.name)).toEqual([file.name]);

    const data = await readBackup(full);
    // With v3 on, tables are counted too (tables.<name>); the old fields stay the same
    expect(V3 ? legacyCounts(data.counts) : data.counts).toEqual({ memories: 2, knowledge: 1, vault: 1, skillDefs: 1, secrets: data.secrets.length, clients: 1, audit: 3 });
    if (V3) expect(data.counts['tables.fact_versions']).toBeGreaterThan(0);
    // On the old path the history blobs are in secrets too; with v3 the history is in a table
    expect(data.secrets.length).toBeGreaterThan(V3 ? 0 : 1);

    const target = new FileStore(path.join(dir, 'target.json'));
    await target.init();
    const report = await restoreBackup(target, data);
    expect(report.memories).toEqual({ restored: 2, skipped: 0 });
    const sortBy = <T>(rows: T[], k: keyof T) => [...rows].sort((a, b) => String(a[k]).localeCompare(String(b[k])));
    expect(sortBy(await target.listMemories(), 'id')).toEqual(sortBy(await store.listMemories(), 'id'));
    expect(await target.listKnowledge()).toEqual(await store.listKnowledge());
    expect(await target.listVaultRows()).toEqual(await store.listVaultRows());
    expect(await target.listSkillDefs()).toEqual(await store.listSkillDefs());
    expect(await target.listClients()).toEqual(await store.listClients());
    expect((await target.listSecrets()).map((s) => [s.skill, s.key, s.value])).toEqual((await store.listSecrets()).map((s) => [s.skill, s.key, s.value]));
    expect((await target.listAudit(10)).map((a) => a.id)).toEqual((await store.listAudit(10)).map((a) => a.id));
    // A restored Vault entry decrypts with the same key
    const { VaultService } = await import('./vault/service.js');
    const [item] = await new VaultService(target).list();
    expect((await new VaultService(target).get(item!.id)).fields.password).toBe('very-secret-password-42');

    // A second restore overwrites and duplicates nothing
    const [mem] = await target.listMemories();
    await target.putMemory({ ...mem!, text: 'Changed after the backup.' });
    const again = await restoreBackup(target, data);
    expect(again.memories).toEqual({ restored: 0, skipped: 2 });
    expect(again.audit).toEqual({ restored: 0, skipped: 3 });
    expect((await target.getMemory(mem!.id))!.text).toBe('Changed after the backup.');
    // If explicitly requested, the version in the backup is written
    await restoreBackup(target, data, { overwrite: true });
    expect((await target.getMemory(mem!.id))!.text).toBe(mem!.text);
    await expect(restoreBackup(target, { ...data, format: 'other' } as never)).rejects.toThrow('not recognized');
    // overwrite does not duplicate audit rows
    expect((await target.listAudit(100)).length).toBe(3);
  });

  it('stream format: an old single-string file is read; a corrupted, truncated or header-altered file is rejected', async () => {
    const { exportStore, encodeBackup, writeBackupFile, readBackup, readBackupPlain, scanBackupFile } = await import('./backup.js');
    const { store, memory } = await filled('stream');
    // An emoji that falls on the 1 MB chunk boundary is not corrupted (the chunk is split over bytes, not in the middle of a character)
    const emoji = 'a' + '😀'.repeat(700_000);
    await memory.save({ key: 'emoji-long', text: emoji.slice(0, 590) });
    const data = await exportStore(store);
    (data.memories[0] as { text: string }).text = emoji;
    const file = path.join(dir, 'stream.enc');
    const written = await writeBackupFile(data, file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(written.size).toBe(fs.statSync(file).size);
    const plain = await readBackupPlain(file);
    expect(plain.length).toBe(written.plainBytes);
    expect(plain.toString('utf8')).toBe(JSON.stringify(data));
    expect(await readBackup(file)).toEqual(JSON.parse(JSON.stringify(data)));

    // Old format (single string, v1.…): the same reader opens it
    const old = path.join(dir, 'old.enc');
    fs.writeFileSync(old, encodeBackup(data));
    expect(await readBackup(old)).toEqual(JSON.parse(JSON.stringify(data)));

    // Corrupt file: a one-byte change in the content, tag, IV or header, and truncation are rejected
    const good = fs.readFileSync(file);
    const broken = path.join(dir, 'broken.enc');
    const flip = (at: number) => { const b = Buffer.from(good); b[at] = b[at]! ^ 0x01; return b; };
    for (const bytes of [flip(Math.floor(good.length / 2)), flip(good.length - 1), flip(8), flip(0), good.subarray(0, good.length - 40), good.subarray(0, 20), Buffer.alloc(0)]) {
      fs.writeFileSync(broken, bytes);
      await expect(readBackup(broken)).rejects.toThrow();
    }
    // The scan also rejects the same files; on an intact file it yields the whole content
    fs.writeFileSync(broken, flip(good.length - 1));
    await expect(scanBackupFile(broken, () => undefined)).rejects.toThrow();
    let seen = 0;
    await scanBackupFile(file, (c) => { seen += c.length; });
    expect(seen).toBe(written.plainBytes);
  });

  it('the backup JSON parser gives the same result as JSON.parse without building a huge string; corrupt JSON is rejected', async () => {
    const { parseBackupJson, BACKUP_FORMAT } = await import('./backup.js');
    const tricky = {
      format: BACKUP_FORMAT, version: 1, createdAt: '2026-01-01T00:00:00.000Z', store: 'file', counts: { memories: 3, 'tables.x': 2 },
      memories: [{ id: 'a', text: 'quote " backslash \\ }{ ][ , : \n newline \u0001 😀 ğüşiöç' }, { id: 'b', nested: { arr: [1, [2, [3, { k: '}' }]]], t: true, n: null, f: -1.5e-3 } }, { id: 'c', text: '' }],
      knowledge: [], vault: [null, 0, false, 'plain string', [], {}], skillDefs: [], secrets: [], clients: [], audit: [],
      tables: { x: [{ $id: '1', body: '{"inner":"json"}' }, { $id: '2' }], empty: [] },
      memoryHeads: { a: { versionId: 'v', contentHash: 'h' } },
      episodeBodies: { included: 1, omitted: 0, bytes: 12, days: 14, budget: 64 },
    };
    for (const text of [JSON.stringify(tricky), JSON.stringify(tricky, null, 2), ` \n${JSON.stringify(tricky)}\n `]) {
      expect(parseBackupJson(Buffer.from(text, 'utf8'))).toEqual(tricky);
    }
    const ok = JSON.stringify(tricky);
    for (const bad of [ok.slice(0, -1), ok.slice(0, 200), ok + '{}', ok.replace('"knowledge":[]', '"knowledge":[,]'), ok.replace('"audit":[]', '"audit":[1 2]'), '[]', '', 'null']) {
      expect(() => parseBackupJson(Buffer.from(bad, 'utf8'))).toThrow();
    }
    expect(() => parseBackupJson(Buffer.from(JSON.stringify({ ...tricky, format: 'other' })))).toThrow('not recognized');
    expect(() => parseBackupJson(Buffer.from(JSON.stringify({ ...tricky, version: 99 })))).toThrow('not recognized');
  });

  it('v3 tables and head pointers go into the backup; they are restored into an empty store as they are, adding only what is missing', async () => {
    const { exportStore, encodeBackup, decodeBackup, restoreBackup } = await import('./backup.js');
    const { FileStore } = await import('./store/file.js');
    const { factHash } = await import('./store/heads.js');
    const { V3_TABLES, MEMORIES_V3_COLUMNS } = await import('./store/schema.js');
    const { store } = await filled('v3-source');
    const extra = [{ table: 'memories', columns: MEMORIES_V3_COLUMNS }];
    await store.rows.ensureSchema(V3_TABLES, extra);
    const [a, b] = await store.listMemories();
    await store.updateMemoryIf({ ...a!, versionId: 'v-a', contentHash: factHash(a!) }, (await store.getMemory(a!.id))!.stamp!);
    // A row whose content changed after the pointer: the head is not linked on restore
    await store.updateMemoryIf({ ...b!, versionId: 'v-b', contentHash: 'old-digest' }, (await store.getMemory(b!.id))!.stamp!);
    for (let i = 0; i < 130; i++) await store.rows.create('model_ledger', `l${String(i).padStart(4, '0')}`, { model: 'glm-5.3-flash', attempt: 0, ok: true });
    await store.rows.create('episodes', 'e1', { kind: 'journal', state: 'new', body: 'g1.x.y.z' });
    const data = await exportStore(store);
    expect(data.counts).toMatchObject({ memories: 2, 'tables.model_ledger': 130 });
    expect(data.counts['tables.episodes']).toBeGreaterThanOrEqual(1);
    const total = Object.values(data.tables!).reduce((n, rows) => n + rows.length, 0);
    expect(data.memories.every((m) => !('versionId' in m) && !('stamp' in m))).toBe(true);
    expect(data.memoryHeads).toEqual({ [a!.id]: { versionId: 'v-a', contentHash: factHash(a!) }, [b!.id]: { versionId: 'v-b', contentHash: 'old-digest' } });
    // An old decoder (same version number) reads the new file
    expect(decodeBackup(encodeBackup(data)).version).toBe(1);

    const target = new FileStore(path.join(dir, 'v3-target.json'));
    await target.init();
    const report = await restoreBackup(target, data);
    expect(report.tables).toEqual({ restored: total, skipped: 0, bodiesMissing: 0 });
    expect(report.heads).toEqual({ restored: 1, skipped: 1 });
    expect((await target.getMemory(a!.id))!.versionId).toBe('v-a');
    expect((await target.getMemory(b!.id))!.versionId ?? null).toBeNull();
    const strip = (rows: Array<Record<string, unknown>>) => rows.map(({ $sequence: _s, $createdAt: _c, $updatedAt: _u, ...r }) => r);
    const ledger = async (s: typeof store) => { const out: Array<Record<string, unknown>> = []; await s.rows.scan('model_ledger', { limit: 100 }, (p) => { out.push(...p); }); return strip(out); };
    expect(await ledger(target)).toEqual(await ledger(store));
    // A second restore duplicates or overwrites no row
    await target.rows.update('episodes', 'e1', { state: 'done' });
    expect((await restoreBackup(target, data)).tables).toEqual({ restored: 0, skipped: total, bodiesMissing: 0 });
    expect((await target.rows.get('episodes', 'e1'))!.state).toBe('done');
  });

  it('audit rows are not duplicated on a repeated restore even in a store that reassigns ids (Appwrite)', async () => {
    const { exportStore, restoreBackup } = await import('./backup.js');
    const { FileStore } = await import('./store/file.js');
    const { store } = await filled('audit-source');
    const data = await exportStore(store);
    const target = new FileStore(path.join(dir, 'audit-target.json'));
    await target.init();
    // Appwrite addAudit assigns the id, giving the row a new id with 'unique()'
    const add = target.addAudit.bind(target);
    target.addAudit = async ({ id: _id, ...rest }) => add(rest);
    expect((await restoreBackup(target, data)).audit).toEqual({ restored: 3, skipped: 0 });
    expect((await restoreBackup(target, data)).audit).toEqual({ restored: 0, skipped: 3 });
    const rows = await target.listAudit(100);
    expect(rows).toHaveLength(3);
    expect(rows.map((a) => a.id)).not.toContain('audit-0');
    expect(rows.map((a) => a.ts)).toEqual((await store.listAudit(100)).map((a) => a.ts));
  });

  it('retention: only the two newest backups remain; only old backup files are deleted', async () => {
    const { retentionPlan, pruneBackups, backupName, RETENTION } = await import('./backup.js');
    const now = Date.parse('2026-09-24T12:00:00Z');
    const names = new Set<string>();
    // Every 45 minutes in the last 24 hours (startup backups) and once a day for 120 days
    for (let i = 0; i < 30; i++) names.add(backupName(new Date(now - i * 45 * 60_000)));
    for (let d = 1; d <= 120; d++) names.add(backupName(new Date(now - d * 86_400_000 - 9 * 3_600_000)));
    const files = [...names].map((name) => ({ name, size: 1, at: `${name.slice(6, 10)}-${name.slice(10, 12)}-${name.slice(12, 14)}T${name.slice(15, 17)}:${name.slice(17, 19)}:00.000Z` }));
    const plan = retentionPlan(files);
    expect(RETENTION.keep).toBe(2);
    expect(plan.keep.length + plan.remove.length).toBe(files.length);
    const byAge = [...files].sort((a, b) => b.at.localeCompare(a.at));
    // The two newest backups are kept, the rest are deleted
    expect(plan.keep).toEqual(byAge.slice(0, 2).map((f) => f.name));
    expect(plan.remove).toHaveLength(files.length - 2);
    // With one or two backups none is deleted
    expect(retentionPlan(files.slice(0, 1)).remove).toEqual([]);
    expect(retentionPlan(byAge.slice(0, 2)).remove).toEqual([]);

    // On disk: the old backups in the plan and a half-written temp file older than an hour are deleted; no other file is touched
    const out = path.join(dir, 'retention');
    fs.mkdirSync(out, { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(out, f.name), 'x');
    for (const other of ['notes.txt', 'arnex-manual.json', 'arnex-20260101-0000.json']) fs.writeFileSync(path.join(out, other), 'do not touch');
    fs.writeFileSync(path.join(out, '.arnex-old.tmp'), 'half-written');
    fs.utimesSync(path.join(out, '.arnex-old.tmp'), new Date(now - 2 * 3_600_000), new Date(now - 2 * 3_600_000));
    fs.writeFileSync(path.join(out, '.arnex-new.tmp'), 'being written');
    fs.utimesSync(path.join(out, '.arnex-new.tmp'), new Date(now - 60_000), new Date(now - 60_000));
    const removed = await pruneBackups(out, now);
    expect(removed.sort()).toEqual([...plan.remove].sort());
    const left = fs.readdirSync(out);
    for (const other of ['notes.txt', 'arnex-manual.json', 'arnex-20260101-0000.json', '.arnex-new.tmp']) expect(left).toContain(other);
    expect(left).not.toContain('.arnex-old.tmp');
    expect(left.filter((n) => n.endsWith('.json.gz.enc')).sort()).toEqual([...plan.keep].sort());
  });

  it('retention keeps the last backup that is much larger than the newest ones (the store shrank), for 30 days', async () => {
    const { retentionPlan, backupName } = await import('./backup.js');
    const now = Date.parse('2026-09-24T12:00:00Z');
    const f = (hoursAgo: number, size: number) => {
      const name = backupName(new Date(now - hoursAgo * 3_600_000));
      return { name, size, at: `${name.slice(6, 10)}-${name.slice(10, 12)}-${name.slice(12, 14)}T${name.slice(15, 17)}:${name.slice(17, 19)}:00.000Z` };
    };
    // The store was lost: the two newest backups are tiny, the older ones hold the data
    const lost = [f(1, 800), f(2, 790), f(26, 90_000), f(50, 88_000), f(74, 87_000)];
    const plan = retentionPlan(lost, now);
    expect(plan.keep).toEqual([lost[0]!.name, lost[1]!.name, lost[2]!.name]);
    expect(plan.guarded).toBe(lost[2]!.name);
    expect(plan.remove).toEqual([lost[3]!.name, lost[4]!.name]);
    // Normal growth or a small change: nothing extra is kept
    const normal = retentionPlan([f(1, 90_000), f(25, 88_000), f(49, 87_000), f(73, 120_000)], now);
    expect(normal.guarded).toBeNull();
    expect(normal.keep).toHaveLength(2);
    // After 30 days the large backup is no longer held back
    expect(retentionPlan([f(1, 800), f(25, 790), f(31 * 24, 90_000)], now).guarded).toBeNull();
  });

  it('retention compares row counts: backups of an emptied store do not push out the last good one, even when the files are of similar size', async () => {
    const { writeBackup, pruneBackups, listBackups, readBackupCounts, readBackup, shrank } = await import('./backup.js');
    const { FileStore } = await import('./store/file.js');
    const { store } = await filled('guard-source');
    const out = path.join(dir, 'backups-guard');
    const t0 = Date.parse('2026-09-20T10:00:00Z');
    const good1 = await writeBackup(store, out, new Date(t0));
    const good2 = await writeBackup(store, out, new Date(t0 + 86_400_000));
    expect(await readBackupCounts(path.join(out, good2.name))).toMatchObject({ memories: 2, vault: 1, knowledge: 1 });
    expect(await readBackupCounts(path.join(out, 'missing.enc'))).toBeNull();
    // The store is lost: every start writes a backup of the empty one
    const empty = new FileStore(path.join(dir, 'guard-empty.json'));
    await empty.init();
    for (let d = 2; d <= 5; d++) {
      await writeBackup(empty, out, new Date(t0 + d * 86_400_000));
      await pruneBackups(out, t0 + d * 86_400_000);
    }
    const left = (await listBackups(out)).map((f) => f.name);
    expect(left).toHaveLength(3);
    expect(left).toContain(good2.name);
    expect(left).not.toContain(good1.name);
    expect((await readBackup(path.join(out, good2.name))).memories).toHaveLength(2);
    // Once the data is back (restore) the newest backups are no smaller and the old one goes as usual
    await writeBackup(store, out, new Date(t0 + 6 * 86_400_000));
    await writeBackup(store, out, new Date(t0 + 7 * 86_400_000));
    await pruneBackups(out, t0 + 7 * 86_400_000);
    expect((await listBackups(out)).map((f) => f.name)).not.toContain(good2.name);
    // An emptied vault or memory counts as a loss even when the total barely moves
    expect(shrank({ size: 10, counts: { memories: 0, knowledge: 9, vault: 3 } }, { size: 10, counts: { memories: 1, knowledge: 9, vault: 3 } })).toBe(true);
    expect(shrank({ size: 10, counts: { memories: 40, knowledge: 9, vault: 3 } }, { size: 10, counts: { memories: 43, knowledge: 9, vault: 3 } })).toBe(false);
  });

  it('a backup taken in the same minute does not replace one that is much larger', async () => {
    const { writeBackup, readBackup } = await import('./backup.js');
    const { FileStore } = await import('./store/file.js');
    const { store } = await filled('same-minute');
    const out = path.join(dir, 'backups-same-minute');
    const at = new Date('2026-09-24T15:04:10Z');
    const good = await writeBackup(store, out, at);
    const empty = new FileStore(path.join(dir, 'same-minute-empty.json'));
    await empty.init();
    await expect(writeBackup(empty, out, new Date('2026-09-24T15:04:50Z'))).rejects.toThrow(/holds much more/);
    expect(fs.readdirSync(out)).toEqual([good.name]);
    expect((await readBackup(path.join(out, good.name))).memories).toHaveLength(2);
    // A backup of similar size in the same minute replaces the earlier one as before
    await expect(writeBackup(store, out, new Date('2026-09-24T15:04:55Z'))).resolves.toMatchObject({ name: good.name });
  });

  it('a failed backup does not stop the server, is logged loudly and shows up in the status; the next success clears the warning', async () => {
    const { BackupService, backupLine } = await import('./backup.js');
    const { store } = await filled('failing');
    const out = path.join(dir, 'backups-2');
    expect(await backupLine(out)).toBe('last local backup: none');
    const broken = new Proxy(store, { get(t, p, recv) {
      if (p === 'listSecrets') return async () => { throw new Error('Appwrite unreachable'); };
      const value = Reflect.get(t, p, recv);
      return typeof value === 'function' ? value.bind(t) : value;
    } });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing = new BackupService(broken, out);
    expect(await failing.run('startup')).toBeNull();
    expect(errors.mock.calls.flat().join(' ')).toContain('LOCAL BACKUP FAILED');
    expect((await failing.status()).lastFailure?.message).toContain('Appwrite unreachable');
    expect(await failing.line()).toContain('WARNING');
    expect(fs.existsSync(out) ? fs.readdirSync(out).filter((n) => !n.startsWith('.')) : []).toEqual([]);

    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const healthy = new BackupService(store, out);
    const file = await healthy.run('daily');
    expect(file?.name).toMatch(/^arnex-\d{8}-\d{4}\.json\.gz\.enc$/);
    const status = await healthy.status();
    expect(status.lastFailure).toBeNull();
    expect(status.ageHours).toBe(0);
    expect(await healthy.line()).toBe('last local backup: 0 hours ago');
    expect(await backupLine(out, Date.now() + 5 * 3_600_000)).toBe('last local backup: 5 hours ago');
    expect(await backupLine(out, Date.now() + 40 * 3_600_000)).toContain('overdue');
  });

  it('the backup list requires a panel session; the age of the latest backup goes into the instructions', async () => {
    const { BackupService } = await import('./backup.js');
    const { memoryRoutes } = await import('./routes/memory.js');
    const { encrypt } = await import('./crypto.js');
    const { KnowledgeService } = await import('./knowledge/service.js');
    const { knowledgeSkill } = await import('./knowledge/skill.js');
    const { store, memory } = await filled('panel');
    const out = path.join(dir, 'backups-3');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const backups = new BackupService(store, out);
    await backups.run('startup');
    const app = memoryRoutes({ store, memory, backups });
    expect((await app.request('/api/backups')).status).toBe(401);
    const cookie = `arnex_session=${encrypt(JSON.stringify({ s: 'local', u: { id: 'local-admin', email: 'admin@example.com', name: 'Admin' }, exp: Date.now() + 60_000 }))}`;
    const res = await app.request('/api/backups', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.json() as { files: Array<{ name: string; size: number }>; ageHours: number };
    expect(body.files).toHaveLength(1);
    expect(body.files[0]!.size).toBeGreaterThan(0);
    expect(body.ageHours).toBe(0);
    expect(JSON.stringify(body)).not.toContain('Acme');
    const skill = knowledgeSkill(new KnowledgeService(store, memory), memory, undefined, undefined, { backupLine: () => backups.line() });
    expect(await skill.instructions!()).toContain('last local backup: 0 hours ago');
    // Hourly status line: a backup is taken once a day, so its age must also be visible in the last hours of the log
    const file = body.files[0]!.name;
    expect(await backups.logStatus()).toBe(`[backup] status: last successful local backup 0 hours ago (${file}, ${Math.round(body.files[0]!.size / 1024)} KB)`);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const empty = new BackupService(store, path.join(dir, 'backups-empty'));
    expect(await empty.logStatus()).toBe('[backup] status: !!! WARNING: no local backup');
    vi.setSystemTime(Date.now() + 40 * 3_600_000);
    expect(await backups.logStatus()).toContain('!!! WARNING: daily backup is overdue · last successful local backup 40 hours ago');
    expect(err).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
