import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';

let vault: import('./service.js').VaultService;
let store: import('../store/sqlite.js').SqliteStore;
let skill: import('../skills/registry.js').BuiltinSkill;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-vault-'));

beforeAll(async () => {
  const { SqliteStore } = await import('../store/sqlite.js');
  const { VaultService } = await import('./service.js');
  const { vaultSkill } = await import('./skill.js');
  store = new SqliteStore(path.join(dir, 's.db'));
  await store.init();
  vault = new VaultService(store);
  skill = vaultSkill(vault);
});
afterAll(() => rmTemp(dir));

const call = async (tool: string, input: Record<string, unknown>) => {
  const r = await skill.handlers.get(tool)!(input, {});
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(r.text) as Record<string, unknown>;
  } catch {
    data = { message: r.text };
  }
  return { ok: r.ok, data };
};

describe('vault', () => {
  let id = '';
  it('creates a record and masks secret fields', async () => {
    const r = await call('create', { type: 'password', title: 'Dokploy admin', fields: { username: 'alex', password: 'very-secret', site: 'https://deploy.example.com', totp: 'JBSWY3DPEHPK3PXP' }, tags: ['Server', 'server'] });
    expect(r.ok).toBe(true);
    id = String(r.data.id);
    const s = await call('search', { query: 'dokploy' });
    const item = (s.data.items as Record<string, unknown>[])[0]!;
    expect(item.id).toBe(id);
    expect(item.tags).toEqual(['server']);
    const fields = item.fields as Record<string, string>;
    expect(fields.username).toBe('alex');
    expect(fields.password).toBe('••••••••');
    expect(fields.totp).toBe('••••••••');
  });
  it('reveal returns the real value and the TOTP code', async () => {
    const masked = await call('get', { id });
    expect((masked.data.fields as Record<string, string>).password).toBe('••••••••');
    const r = await call('reveal', { id });
    const f = r.data.fields as Record<string, string>;
    expect(f.password).toBe('very-secret');
    expect(f.totp_code).toMatch(/^\d{6} \(\d+ s\)$/);
    expect((await vault.get(id)).lastRevealedAt).not.toBeNull();
  });
  it('validates required fields and the type', async () => {
    expect((await call('create', { type: 'password', title: 'x', fields: { username: 'u' } })).ok).toBe(false);
    expect((await call('create', { type: 'nope', title: 'x', fields: {} })).ok).toBe(false);
  });
  it('updates, filters and deletes', async () => {
    await call('update', { id, fields: { password: 'new', totp: '' }, favorite: true, tags: ['ops'] });
    const r = await call('reveal', { id });
    const f = r.data.fields as Record<string, string>;
    expect(f.password).toBe('new');
    expect(f.totp).toBeUndefined();
    expect((await call('search', { type: 'api_key' })).data.total).toBe(0);
    expect((await call('search', { favorite: true })).data.total).toBe(1);
    const del = await call('delete', { id });
    expect(del.data.trashed).toBe(true);
    // A deleted record does not show up in search but no data is lost; it can be restored
    expect((await call('search', { favorite: true })).data.total).toBe(0);
    expect((await vault.list({ trashed: true })).map((x) => x.id)).toContain(id);
    await expect(vault.update(id, { title: 'x' })).rejects.toThrow('in the trash');
    await vault.restore(id);
    expect((await call('search', { favorite: true })).data.total).toBe(1);
    await expect(vault.purge(id)).rejects.toThrow('to the trash');
    await vault.remove(id);
    await vault.purge(id);
    expect((await call('get', { id })).ok).toBe(false);
  });
  it('never rewrites a record that cannot be decrypted', async () => {
    const item = await vault.create({ type: 'password', title: 'Broken', fields: { username: 'u', password: 'p' } });
    const row = (await store.getVaultRow(item.id))!;
    const broken = { ...row, secret: 'v1.AAAA.BBBB.CCCC' };
    await store.putVaultRow(broken);
    await expect(vault.reveal(item.id)).rejects.toThrow('could not be decrypted');
    await expect(vault.update(item.id, { title: 'new' })).rejects.toThrow('could not be decrypted');
    await expect(vault.credential(item.id)).rejects.toThrow('could not be decrypted');
    expect((await store.getVaultRow(item.id))!.secret).toBe('v1.AAAA.BBBB.CCCC');
    // Moving to the trash only changes the tag and does not touch the encrypted body
    await vault.remove(item.id);
    expect((await store.getVaultRow(item.id))!.secret).toBe('v1.AAAA.BBBB.CCCC');
  });
  it('rejects dangerous URL schemes and applies otpauth parameters', async () => {
    await expect(vault.create({ type: 'password', title: 'x', url: 'javascript:alert(1)', fields: { username: 'u', password: 'p' } })).rejects.toThrow('URL scheme');
    const { totp } = await import('./totp.js');
    const code = totp('otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=8&period=60&algorithm=SHA256', 0);
    expect(code?.code).toMatch(/^\d{8}$/);
    expect(code?.remaining).toBe(60);
  });
  it('filters by project and category', async () => {
    await call('create', { type: 'api_key', title: 'Acme Appwrite key', project: ' Acme ', category: 'infrastructure', fields: { service: 'Appwrite', key: 'k1' } });
    await call('create', { type: 'password', title: 'Acme admin', project: 'acme', category: 'infrastructure', fields: { username: 'a', password: 'b' } });
    await call('create', { type: 'token', title: 'Other', project: 'Globex', fields: { service: 'x', token: 't' } });
    expect((await call('search', { project: 'acme' })).data.total).toBe(2);
    expect((await call('search', { query: 'acme' })).data.total).toBe(2);
    expect((await call('search', { category: 'infrastructure' })).data.total).toBe(2);
    const f = (await call('projects', {})).data as { projects: { name: string; count: number }[] };
    expect(f.projects.map((p) => p.name)).toContain('Acme');
  });
  it('types returns all types', async () => {
    const r = await skill.handlers.get('types')!({}, {});
    expect((JSON.parse(r.text) as unknown[]).length).toBeGreaterThan(20);
  });
  it('does not allow deleting linked vault records and protects the link tag', async () => {
    const linked = await vault.create({ type: 'note', title: 'Linked endpoint', fields: { content: 'https://example.com' }, tags: ['immutable-link', 'vault-link:root'] });
    await expect(vault.remove(linked.id)).rejects.toThrow('cannot be deleted');
    await expect(vault.update(linked.id, { tags: ['immutable-link'] })).rejects.toThrow('link tag');
    await expect(vault.update(linked.id, { notes: 'The address can be changed' })).resolves.toBeDefined();
  });
});
