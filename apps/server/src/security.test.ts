/**
 * Security and data protection: secret scrubbing, audit masking, the local tool
 * finder working offline and read-only, trash bins, registration/session limits.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { rmTemp } from './test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-sec-'));
// The config module is read on first import: parallel runs must not copy into the shared repo runtime directory
process.env.SKILLS_DIR = path.join(dir, 'skills');
process.env.RUNTIME_DIR = path.join(dir, 'runtime');
afterAll(() => rmTemp(dir));
afterEach(() => vi.unstubAllGlobals());

describe('secret scrubbing', () => {
  it('catches JSON, env, token and URL forms; leaves an ordinary sentence alone', async () => {
    const { redactSecrets } = await import('./redact.js');
    for (const raw of [
      '{"password":"hunter2hunter"}',
      'DEPLOY_API_KEY=abc123def456',
      'password: Secret!2024',
      'ghp_abcdefghijklmnopqrstuvwxyz123456',
      'github_pat_11ABCDEFG0123456789_abcdefghij',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'https://user:pass@example.com/x',
      'AKIAABCDEFGHIJKLMNOP',
    ]) expect(redactSecrets(raw).redacted, raw).toBe(true);
    for (const raw of ['The Acme project uses Appwrite.', 'The token lifetime is 1 hour.', 'The password was changed and saved to the Vault.']) {
      expect(redactSecrets(raw).redacted, raw).toBe(false);
    }
  });

  it('catches a Turkish secret word; leaves an ordinary Turkish sentence alone', async () => {
    const { redactSecrets } = await import('./redact.js');
    expect(redactSecrets('şifre: Gizli!2024').redacted).toBe(true);
    for (const raw of ['Acme projesi Appwrite kullanır.', 'Token süresi 1 saat.', "Parolası değişti ve Kasa'ya kaydedildi."]) {
      expect(redactSecrets(raw).redacted, raw).toBe(false);
    }
  });

  it('writes no field value to the Vault audit preview', async () => {
    const { auditPreview } = await import('./redact.js');
    const p = auditPreview('vault', 'create', { type: 'password', title: 'X', fields: { password: 'very-secret-value' }, notes: 'note' }, '{"fields":{"password":"very-secret-value"}}');
    expect(JSON.stringify(p)).not.toContain('very-secret-value');
    expect(p.argsPreview).toContain('fieldKeys');
  });
});

describe('MCP: direct calls and routing', () => {
  let client: Client;
  let store: import('./store/sqlite.js').SqliteStore;

  beforeAll(async () => {
    const { SqliteStore } = await import('./store/sqlite.js');
    const { VaultService } = await import('./vault/service.js');
    const { vaultSkill } = await import('./vault/skill.js');
    const { SkillRegistry } = await import('./skills/registry.js');
    const { SkillRunner } = await import('./skills/runner.js');
    const { buildMcpServer } = await import('./skills/mcp.js');
    process.env.SKILLS_DIR = path.join(dir, 'skills');
    store = new SqliteStore(path.join(dir, 'mcp.db'));
    await store.init();
    const vault = new VaultService(store);
    const registry = new SkillRegistry(store, [vaultSkill(vault)]);
    await registry.load();
    const server = await buildMcpServer(registry.list(), { store, runner: new SkillRunner(store), vault });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    client = new Client({ name: 'test', version: '0' });
    await client.connect(ct);
  });

  it('a direct Vault call reaches no outside service and the audit log shows no value', async () => {
    const mock = vi.fn();
    vi.stubGlobal('fetch', mock);
    const r = await client.callTool({ name: 'vault_create', arguments: { type: 'password', title: 'Trial', fields: { username: 'u', password: 'P@ssw0rd-very-secret' } } });
    expect(r.isError).toBeFalsy();
    expect(mock).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const audit = await store.listAudit(10);
    expect(audit[0]?.tool).toBe('create');
    expect(JSON.stringify(audit)).not.toContain('P@ssw0rd-very-secret');
  });

  it('brain_route calls no paid service on a clear request and does not run a destructive tool', async () => {
    const mock = vi.fn();
    vi.stubGlobal('fetch', mock);
    const listed = await client.callTool({ name: 'brain_route', arguments: { request: 'list the projects with vault_projects' } });
    expect(JSON.parse((listed.content as Array<{ text: string }>)[0]!.text).routedBy).toBe('local');
    const del = await client.callTool({ name: 'brain_route', arguments: { request: 'delete the record with vault_delete', arguments: { id: 'x' } } });
    expect(del.isError).toBe(true);
    expect(JSON.parse((del.content as Array<{ text: string }>)[0]!.text).error).toContain('A destructive tool');
    const reveal = await client.callTool({ name: 'brain_route', arguments: { request: 'show it with vault_reveal', arguments: { id: 'x' } } });
    expect(JSON.parse((reveal.content as Array<{ text: string }>)[0]!.text).error).toContain('Revealing a secret value');
    expect(mock).not.toHaveBeenCalled();
  });

  it('on an ambiguous request it reaches no outside service, suggests candidates and runs nothing', async () => {
    const mock = vi.fn();
    vi.stubGlobal('fetch', mock);
    const r = await client.callTool({ name: 'brain_route', arguments: { request: 'show me something password: Secret!2024', arguments: { password: 'argument-secret' } } });
    expect(mock).not.toHaveBeenCalled();
    expect(r.isError).toBe(true);
    const body = JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as { routedBy: string; candidates: Array<{ name: string }> };
    expect(body.routedBy).toBe('local');
    expect(body.candidates.length).toBeGreaterThan(0);
    expect(body.candidates.length).toBeLessThanOrEqual(5);
  });

  it('does not run a clearly matched but mutating tool through routing', async () => {
    const r = await client.callTool({ name: 'brain_route', arguments: { request: 'open a record with vault_create', arguments: { type: 'note', title: 'x' } } });
    expect(r.isError).toBe(true);
    expect(JSON.parse((r.content as Array<{ text: string }>)[0]!.text).error).toContain('A mutating tool');
  });
});

describe('trash bins', () => {
  it('a deleted knowledge document goes to the trash; deleting a memory entry deletes no document', async () => {
    const { SqliteStore } = await import('./store/sqlite.js');
    const { MemoryService } = await import('./memory/service.js');
    const { KnowledgeService } = await import('./knowledge/service.js');
    const store = new SqliteStore(path.join(dir, 'trash.db'));
    await store.init();
    const memory = new MemoryService(store);
    const knowledge = new KnowledgeService(store, memory);
    await knowledge.create({ slug: 'general-preferences', title: 'General', kind: 'memory', body: 'Write in English.', tags: ['preference', 'rule', 'memory:preference'] });
    await memory.save({ key: 'preference', text: 'Alex likes short answers.' });
    await memory.remove('preference');
    const pruned = await knowledge.pruneMemoryLinks(['preference']);
    expect(pruned.deleted).toEqual([]);
    const doc = await knowledge.get('general-preferences');
    expect(doc.tags).toEqual(['preference', 'rule']);
    expect((await memory.deleted())[0]?.entry.key).toBe('preference');

    await knowledge.remove('general-preferences');
    expect((await knowledge.all()).map((d) => d.slug)).not.toContain('general-preferences');
    expect(await knowledge.instructionsText()).toBe('');
    await expect(knowledge.create({ slug: 'general-preferences', title: 'x', kind: 'note', body: 'y' })).rejects.toThrow('in the trash');
    await knowledge.restore('general-preferences');
    expect((await knowledge.get('general-preferences')).body).toBe('Write in English.');
  });

  it('a long history stays within the column limit and does not break the entry', async () => {
    const { SqliteStore } = await import('./store/sqlite.js');
    const { MemoryService } = await import('./memory/service.js');
    const store = new SqliteStore(path.join(dir, 'history.db'));
    await store.init();
    const memory = new MemoryService(store);
    const long = (i: number) => `Long entry ${i} ` + 'detailed description text '.repeat(22);
    for (let i = 0; i < 40; i++) await memory.save({ key: 'long', text: long(i).slice(0, 590) });
    expect((await memory.get('long')).text).toContain('Long entry 39');
    const history = await memory.history('long');
    expect(history.length).toBeGreaterThan(1);
    if (process.env.ARNEX_STORAGE_V3_TEST === 'on') {
      // v3: history is version rows without a limit; no blob is written
      expect(history).toHaveLength(40);
      expect(history.at(-1)!.entry.text).toContain('Long entry 39');
      expect(await store.getSecret('memory-history', (await memory.get('long')).id)).toBeNull();
    } else expect((await store.getSecret('memory-history', (await memory.get('long')).id))!.value.length).toBeLessThanOrEqual(16384);
  });

  it('similar facts of different projects do not overwrite each other; a secret is not written to memory', async () => {
    const { SqliteStore } = await import('./store/sqlite.js');
    const { MemoryService } = await import('./memory/service.js');
    const store = new SqliteStore(path.join(dir, 'dedupe.db'));
    await store.init();
    const memory = new MemoryService(store);
    await memory.save({ text: 'The Acme project uses Appwrite.', project: 'Acme' });
    await memory.save({ text: 'The Globex project uses Appwrite.', project: 'Globex' });
    expect((await memory.all()).length).toBe(2);
    await expect(memory.save({ text: 'The deploy key is DEPLOY_API_KEY=abc123def456' })).rejects.toThrow('Vault');
  });
});

describe('runner', () => {
  it('rejects values that look like options and absolute paths', async () => {
    const { expandArgs, buildRequest } = await import('./skills/runner.js');
    expect(() => expandArgs(['dns', { param: 'name' }], { name: '--apply' })).toThrow('option');
    expect(expandArgs([{ flag: '--ttl', param: 'ttl' }], { ttl: -1 })).toEqual(['--ttl', '-1']);
    expect(() => buildRequest({ baseUrl: 'https://api.example.com', headers: {}, query: {} }, { method: 'GET', path: 'https://evil.example/x', query: [], body: [], headers: {} } as never, {}, {})).toThrow('absolute URL');
  });
});

describe('second brain', () => {
  const modelReply = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));

  async function setup(name: string) {
    const { SqliteStore } = await import('./store/sqlite.js');
    const { MemoryService } = await import('./memory/service.js');
    const { VaultService } = await import('./vault/service.js');
    const { KnowledgeService } = await import('./knowledge/service.js');
    const { MemoryAiControl } = await import('./memory/control.js');
    const { encrypt } = await import('./crypto.js');
    const store = new SqliteStore(path.join(dir, `${name}.db`));
    await store.init();
    const memory = new MemoryService(store);
    const vault = new VaultService(store);
    await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'go-key' } });
    const knowledge = new KnowledgeService(store, memory);
    const control = new MemoryAiControl(store, memory, vault);
    control.attachKnowledge(knowledge);
    return { store, memory, vault, knowledge, control, encrypt };
  }

  it('moves a useless entry unused for a long time to the trash and keeps the valuable one', async () => {
    const { store, memory, control, encrypt } = await setup('stale');
    // As if usage tracking had started in 2020: neither entry has been used for a very long time
    await store.putSecret('memory-usage', 'meta', encrypt(JSON.stringify({ since: '2020-01-01T00:00:00.000Z' })));
    for (const [key, text] of [['temp-plan', "Last week's meeting will be held on Tuesday at three o'clock."], ['identity', 'Alex is a developer based in Lisbon.']]) {
      const e = (await memory.save({ key, text })).entry;
      await store.putMemory({ ...e, tags: '[]', updatedAt: '2020-01-01T00:00:00.000Z' });
    }
    memory.invalidate();
    // Moving to the trash needs approval from a different family: the heavy model is from another family (kimi) and the auditor approves
    await control.save({ ...(await control.settings.get()), heavyModel: 'kimi-k2' });
    const approvals: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => {
      const prompt = String(init.body);
      if (prompt.includes('You are the auditor')) {
        approvals.push(JSON.parse(prompt).model);
        return modelReply({ approve: true, lossless: true, confidence: 0.93, reason: 'Temporary meeting note' });
      }
      return modelReply(prompt.includes('temp-plan') ? { decision: 'retire', confidence: 0.96, reason: 'Meeting whose date has passed' } : { decision: 'keep', confidence: 0.9, reason: 'Identity information' });
    }));
    const first = await control.reviewStale();
    const second = await control.reviewStale();
    expect([first?.key, second?.key].sort()).toEqual(['identity', 'temp-plan']);
    expect((await memory.all()).map((e) => e.key)).toEqual(['identity']);
    const trash = await memory.deleted();
    expect(trash[0]).toMatchObject({ by: 'ai-stale' });
    expect(trash[0]?.reason).toContain('unused for');
    // Approval was requested once, from a family (kimi) other than the proposer's (glm)
    expect(approvals).toEqual(['kimi-k2']);
    // The kept entry is not reviewed again until the next waiting period is over
    expect(await control.reviewStale()).toBeNull();
    await control.restore(trash[0]!.entry.id);
    expect((await memory.all()).length).toBe(2);
  });

  it('unused entry: without the auditor\'s approval or without a different family the entry is kept and nothing is queued', async () => {
    const { store, memory, control, encrypt } = await setup('stale-veto');
    await store.putSecret('memory-usage', 'meta', encrypt(JSON.stringify({ since: '2020-01-01T00:00:00.000Z' })));
    for (const key of ['old-a', 'old-b']) {
      const e = (await memory.save({ key, text: `${key} is a temporary note.` })).entry;
      await store.putMemory({ ...e, tags: '[]', updatedAt: '2020-01-01T00:00:00.000Z' });
    }
    memory.invalidate();
    // 1) No different family (routine and heavy are the same model): no approval call is made, the entry is kept
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => {
      const prompt = String(init.body);
      calls.push(prompt.includes('You are the auditor') ? 'approval' : 'decision');
      return prompt.includes('You are the auditor') ? modelReply({ approve: false, lossless: false, confidence: 0.9, reason: 'May still be valid' }) : modelReply({ decision: 'retire', confidence: 0.97, reason: 'Temporary note' });
    }));
    const first = await control.reviewStale();
    expect(first).toMatchObject({ decision: 'keep', applied: false });
    expect(first?.reason).toContain('no approver model from a different family');
    expect(calls).toEqual(['decision']);
    // 2) The auditor (kimi) refuses: the entry is kept and is not proposed again soon
    await control.save({ ...(await control.settings.get()), heavyModel: 'kimi-k2' });
    const second = await control.reviewStale();
    expect(second).toMatchObject({ decision: 'keep', applied: false, approval: { approve: false, family: 'moonshot' } });
    expect(calls).toEqual(['decision', 'decision', 'approval']);
    expect((await memory.all()).map((e) => e.key).sort()).toEqual(['old-a', 'old-b']);
    expect(await memory.deleted()).toEqual([]);
    expect(await control.reviewStale()).toBeNull();
    expect(await control.reviews.count()).toBe(0);
  });

  it('does not call the model while unused-entry cleanup is off', async () => {
    const { store, memory, control, encrypt } = await setup('stale-off');
    await store.putSecret('memory-usage', 'meta', encrypt(JSON.stringify({ since: '2020-01-01T00:00:00.000Z' })));
    const e = (await memory.save({ key: 'old', text: 'An old fact entry.' })).entry;
    await store.putMemory({ ...e, tags: '[]', updatedAt: '2020-01-01T00:00:00.000Z' });
    memory.invalidate();
    await control.save({ ...(await control.settings.get()), staleDelete: false });
    const mock = vi.fn();
    vi.stubGlobal('fetch', mock);
    expect(await control.reviewStale()).toBeNull();
    expect(mock).not.toHaveBeenCalled();
  });

  it('links memory to a Vault item and a document; only the title goes into a question', async () => {
    const { memory, vault, knowledge, control } = await setup('links');
    const item = await vault.create({ type: 'password', title: 'Dokploy admin login', project: 'Dokploy', fields: { username: 'alex', password: 'dokploy-pass-99' } });
    await knowledge.create({ slug: 'dokploy-notes', title: 'Dokploy notes', kind: 'note', project: 'Dokploy', description: 'Dokploy server administration', body: 'Dokploy is at deploy.example.com.' });
    await memory.save({ key: 'dokploy-panel', text: 'The Dokploy admin panel runs at deploy.example.com.', project: 'Dokploy' });
    const links = await control.linkCandidates(await memory.get('dokploy-panel'));
    expect(links.vault.map((v) => v.id)).toContain(item.id);
    expect(JSON.stringify(links)).not.toContain('dokploy-pass-99');
    vi.stubGlobal('fetch', vi.fn(async () => modelReply({ actions: [
      { action: 'link_vault', targetKey: 'dokploy-panel', vaultIds: [item.id, 'made-up-id'], confidence: 0.95, reason: 'Login of the same panel' },
      { action: 'link_doc', targetKey: 'dokploy-panel', docSlugs: ['dokploy-notes'], confidence: 0.95, reason: 'Same topic' },
    ] })));
    const result = await control.organize();
    expect(result.actions.map((a) => a.applied)).toEqual([true, true]);
    const entry = await memory.get('dokploy-panel');
    expect(entry.tags).toContain(`vault:${item.id}`);
    expect(entry.tags).not.toContain('vault:made-up-id');
    expect(entry.tags).toContain('doc:dokploy-notes');
    expect((await knowledge.get('dokploy-notes')).tags).toContain('memory:dokploy-panel');

    const mock = vi.fn(async () => modelReply({ answer: 'Vault: Dokploy admin login', memoryKeys: ['dokploy-panel'] }));
    vi.stubGlobal('fetch', mock);
    await control.ai.answer('How do I sign in to the Dokploy panel?');
    const sent = JSON.stringify(mock.mock.calls);
    expect(sent).toContain('Dokploy admin login');
    expect(sent).not.toContain('dokploy-pass-99');
  });
});

describe('panel and OAuth limits', () => {
  it('large DCR metadata does not break registration, a cross-origin request is rejected, login attempts are limited', async () => {
    process.env.PUBLIC_URL = 'http://localhost:9999';
    process.env.DATA_DIR = path.join(dir, 'panel-data');
    process.env.ARNEX_LOCAL_ADMIN_EMAIL = 'admin@example.com';
    process.env.ARNEX_LOCAL_ADMIN_PASSWORD = 'pw-secret';
    const { SqliteStore } = await import('./store/sqlite.js');
    const { registerClient } = await import('./oauth/service.js');
    const store = new SqliteStore(path.join(dir, 'dcr.db'));
    await store.init();
    const { client } = await registerClient(store, { redirect_uris: ['https://claude.ai/cb'], client_name: 'x', huge: 'a'.repeat(10_000) });
    expect(client.metadata).toEqual({});
    await expect(registerClient(store, { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://example.com/${i}`) })).rejects.toThrow('10');

    const { createApp } = await import('./app.js');
    const { SkillRegistry } = await import('./skills/registry.js');
    const { SkillRunner } = await import('./skills/runner.js');
    const { VaultService } = await import('./vault/service.js');
    const { MemoryService } = await import('./memory/service.js');
    const { KnowledgeService } = await import('./knowledge/service.js');
    const memory = new MemoryService(store);
    const registry = new SkillRegistry(store, []);
    await registry.load();
    const app = createApp({ store, registry, runner: new SkillRunner(store), vault: new VaultService(store), memory, knowledge: new KnowledgeService(store, memory) });
    const cross = await app.fetch(new Request('http://localhost:9999/api/vault', { method: 'POST', headers: { origin: 'https://evil.example.com', 'content-type': 'application/json' }, body: '{}' }));
    expect(cross.status).toBe(403);
    const login = (password: string) => app.fetch(new Request('http://localhost:9999/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.9' }, body: JSON.stringify({ email: 'admin@example.com', password }) }));
    for (let i = 0; i < 10; i++) expect((await login('wrong')).status).toBe(401);
    expect((await login('wrong')).status).toBe(429);
  });
});

describe('continuous brain scheduler', () => {
  const reply = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));

  async function setup(name: string) {
    const { SqliteStore } = await import('./store/sqlite.js');
    const { MemoryService } = await import('./memory/service.js');
    const { VaultService } = await import('./vault/service.js');
    const { MemoryAiControl } = await import('./memory/control.js');
    const { encrypt } = await import('./crypto.js');
    const store = new SqliteStore(path.join(dir, `${name}.db`));
    await store.init();
    const memory = new MemoryService(store);
    const vault = new VaultService(store);
    await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'go-key' } });
    const control = new MemoryAiControl(store, memory, vault);
    await control.save({ ...(await control.settings.get()), automatic: true, intervalMinutes: 1, adaptive: false });
    const due = () => store.putSecret('memory-ai', 'last-run', encrypt('1'));
    return { store, memory, control, due };
  }

  it('processes only new or changed entries and does not call the model when there is no work', async () => {
    const { memory, control, due } = await setup('queue');
    await memory.save({ key: 'one', text: 'This is the first durable fact entry.' });
    await memory.save({ key: 'two', text: 'The second durable fact entry is this one here.' });
    const mock = vi.fn(async () => reply({ actions: [] }));
    vi.stubGlobal('fetch', mock);
    vi.spyOn(control, 'nextEvalBatch').mockResolvedValue(null);
    vi.spyOn(control, 'nextHintsBatch').mockResolvedValue(null);
    for (let i = 0; i < 4; i++) { await due(); await control.tick(); }
    expect(mock).toHaveBeenCalledTimes(2);
    expect((await control.view()).brain.pending).toBe(0);
    // A changed entry goes back into the queue
    await memory.update('one', { text: 'The first durable fact was updated.' });
    await due(); await control.tick();
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it('backs off after a 429 and stays within the hourly budget', async () => {
    const { memory, control, due } = await setup('backoff');
    for (let i = 0; i < 5; i++) await memory.save({ key: `k${i}`, text: `Entry for distinct fact number ${i} ${'x'.repeat(i)}.` });
    const limited = vi.fn(async () => new Response('', { status: 429, headers: { 'retry-after': '0' } }));
    vi.stubGlobal('fetch', limited);
    await due(); await control.tick();
    await due(); await control.tick();
    // A 429 is retried once within the same call; then the tier backs off and the second round calls no model
    expect(limited).toHaveBeenCalledTimes(2);
    expect((await control.view()).brain.backoffUntil).not.toBeNull();

    const { memory: m2, control: c2, due: d2 } = await setup('budget');
    for (let i = 0; i < 5; i++) await m2.save({ key: `b${i}`, text: `Budget test fact ${i} ${'y'.repeat(i)}.` });
    await c2.save({ ...(await c2.settings.get()), maxCallsPerHour: 2 });
    vi.spyOn(c2, 'nextHintsBatch').mockResolvedValue(null);
    const ok = vi.fn(async () => reply({ actions: [] }));
    vi.stubGlobal('fetch', ok);
    for (let i = 0; i < 5; i++) { await d2(); await c2.tick(); }
    expect(ok).toHaveBeenCalledTimes(2);
    expect((await c2.view()).brain.callsLastHour).toBe(2);
  });

  it('switches the old 60-minute interval to continuous mode once and leaves a later choice alone', async () => {
    const { control } = await setup('continuous');
    await control.save({ ...(await control.settings.get()), intervalMinutes: 60 });
    await control.activateContinuousOnce();
    expect((await control.settings.get()).intervalMinutes).toBe(3);
    await control.save({ ...(await control.settings.get()), intervalMinutes: 60 });
    await control.activateContinuousOnce();
    expect((await control.settings.get()).intervalMinutes).toBe(60);
  });
});

describe('pace adapted to the quota', () => {
  const HOUR = 3_600_000, DAY = 86_400_000;

  it('reads both response formats and recognises a full window', async () => {
    const { parseQuota } = await import('./memory/quota.js');
    const now = Date.parse('2026-09-23T12:00:00Z');
    const a = parseQuota({ usage: { rolling: { status: 'ok', percent: 12, resetsAt: '2026-09-23T14:00:00Z' }, weekly: { status: 'rate_limited', percent: 50, resetsAt: '2026-09-27T00:00:00Z' }, monthly: { status: 'ok', percent: 4, resetsAt: '2026-10-13T22:00:00Z' } } }, now)!;
    expect(a.map((w) => w.name)).toEqual(['rolling', 'weekly', 'monthly']);
    expect(a[0]).toMatchObject({ percent: 12, blocked: false });
    expect(a[1]!.blocked).toBe(true);
    const b = parseQuota({ rolling5h: { usageDollars: 2.4, limitDollars: 12, resetInSec: 7200 }, monthly: { usagePercent: '25', resetInSec: 86400 } }, now)!;
    expect(b[0]).toMatchObject({ name: 'rolling', percent: 20, resetsAt: '2026-09-23T14:00:00.000Z' });
    expect(b[1]).toMatchObject({ name: 'monthly', percent: 25 });
    expect(parseQuota({ choices: [] })).toBeNull();
    expect(parseQuota('none')).toBeNull();
  });

  it('takes the hourly rate from what is left of the monthly budget; slows down when more is spent, waits once the target is reached', async () => {
    const { planPace, updateMeter } = await import('./memory/quota.js');
    const now = Date.parse('2026-09-23T12:00:00Z');
    const at = (ms: number) => new Date(now + ms).toISOString();
    const q = (monthly: number, weekly = 0, days = 20) => ({ source: 'api' as const, at: at(0), windows: [
      { name: 'rolling' as const, percent: 0, resetsAt: at(39 * 60_000), lengthMs: 5 * HOUR, blocked: false },
      { name: 'weekly' as const, percent: weekly, resetsAt: at(4.5 * DAY), lengthMs: 7 * DAY, blocked: false },
      { name: 'monthly' as const, percent: monthly, resetsAt: at(days * DAY), lengthMs: 30 * DAY, blocked: false },
    ] });
    // The state on screen: monthly 4%, 20 days left. Allowance = (80% - 4%) * $60 / 480 hours ≈ $0.095/hour.
    // The budget maths is measured without the ceiling (max 240); the default ceiling is 60 calls per hour (below)
    const idle = planPace(q(4), 80, 0.002, now, 2, 240);
    expect(idle.limiting).toBe('monthly');
    expect(idle.usdPerHour).toBeCloseTo(0.76 * 60 / 480, 4);
    expect(idle.rate).toBeCloseTo(47.5, 0);
    // With more spent over the same number of days the rate drops; close to the end of the month what is left is spent faster
    expect(planPace(q(60), 80, 0.002, now, 2, 240).rate).toBeLessThan(idle.rate);
    expect(planPace(q(40, 0, 2), 80, 0.002, now, 2, 240).rate).toBeGreaterThan(idle.rate);
    // Ceiling: even with plenty of budget (a call on a flash model costs ~$0.0006) the brain stays within 60 calls
    // per hour; a rate below the ceiling is left as it is. The reason names the cost source (ledger / measured / default)
    const cheap = planPace(q(4), 80, 0.0006, now, 2, undefined, 'ledger');
    expect(cheap.rate).toBe(60);
    expect(cheap.reason).toContain('(ledger)');
    expect(planPace(q(4), 80, 0.002, now).rate).toBeCloseTo(47.5, 0);
    expect(planPace(q(4), 80, 0.002, now).reason).toContain('(measured)');
    expect(planPace(q(4), 80, null, now).reason).toContain('(default)');
    expect(planPace(q(4), 40, 0.01, now).rate).toBeLessThan(60);
    // Spending over 30 days does not exceed the monthly share (as long as the rate does not hit the 240 ceiling)
    expect(idle.rate * 0.002 * 24 * 20).toBeLessThanOrEqual(0.76 * 60 + 1e-9);
    // A window that reached the target: stop until it resets
    const full = planPace(q(81), 80, 0.002, now);
    expect(full.rate).toBe(0);
    expect(full.pauseUntil).toBe(now + 20 * DAY);
    // Cost measurement: weekly 2% = $0.60 over 30 calls → $0.02/call
    let m = updateMeter({ anchor: null, usdPerCall: null, samples: 0 }, q(4, 10), 100, now);
    m = updateMeter(m, q(4, 11), 110, now);
    expect(m.usdPerCall).toBeNull();
    m = updateMeter(m, q(5, 12), 130, now);
    expect(m.usdPerCall).toBeCloseTo(0.02, 5);
    // When the week resets the measurement starts over; the old value is kept
    m = updateMeter(m, q(5, 0), 140, now);
    expect(m.anchor!.weekly).toBe(0);
    expect(m.usdPerCall).toBeCloseTo(0.02, 5);
  });

  async function setup(name: string) {
    const { SqliteStore } = await import('./store/sqlite.js');
    const { MemoryService } = await import('./memory/service.js');
    const { VaultService } = await import('./vault/service.js');
    const { MemoryAiControl } = await import('./memory/control.js');
    const { encrypt } = await import('./crypto.js');
    const store = new SqliteStore(path.join(dir, `${name}.db`));
    await store.init();
    const memory = new MemoryService(store);
    const vault = new VaultService(store);
    await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'go-key' } });
    const control = new MemoryAiControl(store, memory, vault);
    await control.save({ ...(await control.settings.get()), automatic: true, intervalMinutes: 60, maxCallsPerHour: 1 });
    const due = () => store.putSecret('memory-ai', 'last-run', encrypt('1'));
    return { store, memory, control, due };
  }

  it('speeds up past the fixed limit once the quota can be read; calls the quota endpoint only with its own key', async () => {
    const { memory, control, due } = await setup('adaptive');
    for (let i = 0; i < 6; i++) await memory.save({ key: `a${i}`, text: `Adaptive pace fact ${i} ${'z'.repeat(i)}.` });
    const soon = (ms: number) => new Date(Date.now() + ms).toISOString();
    const usageCalls: Array<{ url: string; auth: string | null }> = [];
    const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/usage')) {
        usageCalls.push({ url, auth: new Headers(init?.headers).get('authorization') });
        return new Response(JSON.stringify({ usage: { rolling: { status: 'ok', percent: 0, resetsAt: soon(HOUR) }, weekly: { status: 'ok', percent: 0, resetsAt: soon(4 * DAY) }, monthly: { status: 'ok', percent: 4, resetsAt: soon(20 * DAY) } } }));
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ actions: [] }) } }] }));
    });
    vi.stubGlobal('fetch', mock);
    await control.refreshPace(true);
    const view = await control.view();
    expect(view.brain.pace).toMatchObject({ source: 'api' });
    expect(view.brain.pace!.rate).toBeGreaterThan(1);
    expect(view.brain.pace!.reason).toContain('Monthly');
    expect(view.brain.pace!.intervalSec).toBeLessThan(3600);
    expect(view.brain.quota!.find((q) => q.name === 'monthly')!.percent).toBe(4);
    expect(usageCalls[0]).toEqual({ url: 'https://opencode.ai/zen/go/v1/usage', auth: 'Bearer go-key' });
    // Although the fixed limit is 1 call per hour, several rounds are processed while the quota is free
    for (let i = 0; i < 3; i++) { await due(); await control.tick(); }
    const chat = mock.mock.calls.filter(([u]) => !String(u).endsWith('/usage')).length;
    expect(chat).toBeGreaterThan(1);
    // The quota endpoint is read every 10 minutes, not in every round
    expect(usageCalls.length).toBe(1);
  });

  it('reaches the planned hourly rate in one-minute rounds; the ceiling of 60 calls per hour holds', async () => {
    const { memory, control } = await setup('paced-hour');
    for (let i = 0; i < 90; i++) await memory.save({ key: `h${i}`, text: `Topic${i}a data${i}b area${i}c durable fact.` });
    const chat = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/usage')
      // Weekly 0%, 4 days left → 80% * $30 / 96 hours = $0.25/hour / $0.004 = 62.5 calls per hour (monthly
      // 4% / 3 days is looser); the ceiling is 60 per hour
      ? new Response(JSON.stringify({ usage: { weekly: { status: 'ok', percent: 0, resetsAt: new Date(Date.now() + 4 * DAY).toISOString() }, monthly: { status: 'ok', percent: 4, resetsAt: new Date(Date.now() + 3 * DAY).toISOString() } } }))
      : new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ actions: [] }) } }] })));
    vi.stubGlobal('fetch', chat);
    // This test measures the pace maths; eval question, search hint and reflection jobs must stay out of the count
    vi.spyOn(control, 'nextEvalBatch').mockResolvedValue(null);
    vi.spyOn(control, 'nextHintsBatch').mockResolvedValue(null);
    vi.spyOn(control, 'reflectDue').mockResolvedValue(false);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // A moment after the real clock: the "last run" written by saving the settings always stays in the past
      const start = Date.now() + 86_400_000;
      vi.setSystemTime(start);
      await control.save({ ...(await control.settings.get()), targetUsage: 80 });
      await control.refreshPace(true);
      expect((await control.view()).brain.pace!.perHour).toBe(60);
      for (let minute = 0; minute < 60; minute++) {
        vi.setSystemTime(start + minute * 60_000);
        await control.tick();
      }
    } finally {
      vi.useRealTimers();
    }
    const calls = chat.mock.calls.filter(([u]) => !String(u).endsWith('/usage')).length;
    // Once every 60 s: the hourly plan is met (the first minute coincides with the "last run" of saving the settings),
    // the ceiling holds
    expect(calls).toBeGreaterThanOrEqual(55);
    expect(calls).toBeLessThanOrEqual(60);
  });

  it('waits until the reset when a window is full; uses a cautious estimated pace when the quota cannot be read', async () => {
    const { memory, control, due } = await setup('paused');
    await memory.save({ key: 'p1', text: 'A durable fact for the pause test.' });
    const resets = new Date(Date.now() + 3 * HOUR).toISOString();
    const full = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/usage')
      ? new Response(JSON.stringify({ usage: { rolling: { status: 'rate_limited', percent: 100, resetsAt: resets } } }))
      : new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ actions: [] }) } }] })));
    vi.stubGlobal('fetch', full);
    await due(); await control.tick();
    expect(full.mock.calls.filter(([u]) => !String(u).endsWith('/usage'))).toHaveLength(0);
    expect(Date.parse((await control.view()).brain.backoffUntil!)).toBe(Date.parse(resets));

    // When the quota cannot be read the automatic mode does not fall back to the fixed limits (1 per hour): a cautious estimated pace
    const { control: c2 } = await setup('noquota');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
    await c2.refreshPace(true);
    const v = await c2.view();
    // Default background share 40%: the estimated pace is 4.2 calls per hour
    expect(v.brain.pace).toMatchObject({ source: 'estimate', perHour: 4.2 });
    expect(v.brain.pace!.reason).toContain('HTTP 404');
    expect(v.brain.quota).toBeNull();
  });

  it('in automatic mode the 120-minute interval in settings is not waited for, also after a restart', async () => {
    const { store, memory, control } = await setup('auto-120');
    const { MemoryAiControl } = await import('./memory/control.js');
    const { VaultService } = await import('./vault/service.js');
    const { encrypt } = await import('./crypto.js');
    await control.save({ ...(await control.settings.get()), intervalMinutes: 120 });
    await memory.save({ key: 'auto1', text: 'The first durable fact for the automatic pace.' });
    await memory.save({ key: 'auto2', text: 'A second, separate entry for the automatic pace is here.' });
    const mock = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/usage')
      ? new Response('', { status: 404 })
      : new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ actions: [] }) } }] })));
    vi.stubGlobal('fetch', mock);
    const chatCalls = () => mock.mock.calls.filter(([u]) => !String(u).endsWith('/usage')).length;
    // The last run was 20 minutes ago; fixed mode would wait 120 minutes (the estimated pace is ~14 min)
    await store.putSecret('memory-ai', 'last-run', encrypt(String(Date.now() - 20 * 60_000)));
    const restarted = new MemoryAiControl(store, memory, new VaultService(store));
    await restarted.tick();
    expect(chatCalls()).toBe(1);
    // With automatic pacing off the fixed interval applies in the same situation
    await store.putSecret('memory-ai', 'last-run', encrypt(String(Date.now() - 20 * 60_000)));
    await restarted.save({ ...(await restarted.settings.get()), adaptive: false });
    await restarted.tick();
    expect(chatCalls()).toBe(1);
  });

  it('applies the budget plan once: old default 80% → 40%, 20 → 15; a hand-picked value is kept', async () => {
    const { control } = await setup('budget-once');
    await control.save({ ...(await control.settings.get()), targetUsage: 80, maxCallsPerHour: 20 });
    await control.activateBudgetOnce();
    expect(await control.settings.get()).toMatchObject({ targetUsage: 40, maxCallsPerHour: 15 });
    // A later choice is kept (the marker is set once)
    await control.save({ ...(await control.settings.get()), targetUsage: 70 });
    await control.activateBudgetOnce();
    expect((await control.settings.get()).targetUsage).toBe(70);
    // If the owner had already picked something other than the default, it is left alone
    const { control: c2 } = await setup('budget-custom');
    await c2.save({ ...(await c2.settings.get()), targetUsage: 60, maxCallsPerHour: 1 });
    await c2.activateBudgetOnce();
    expect(await c2.settings.get()).toMatchObject({ targetUsage: 60, maxCallsPerHour: 1 });
  });

  it('turns on automatic pacing and continuous work once and leaves a later choice alone', async () => {
    const { control } = await setup('adaptive-once');
    await control.save({ ...(await control.settings.get()), adaptive: false, automatic: false });
    await control.activateAdaptiveOnce();
    expect(await control.settings.get()).toMatchObject({ adaptive: true, automatic: true, intervalMinutes: 60 });
    await control.save({ ...(await control.settings.get()), adaptive: false });
    await control.activateAdaptiveOnce();
    expect((await control.settings.get()).adaptive).toBe(false);
  });

  it('the bridge job links two clusters and rejects a suggestion inside one cluster', async () => {
    const { memory, control } = await setup('bridge');
    const e = async (key: string, text: string) => (await memory.save({ key, text })).entry;
    const a1 = await e('deploy-flow', 'Dokploy deploys the apps automatically when a change is merged into the main branch.');
    const a2 = await e('deploy-log', 'The Dokploy logs are checked after a deploy.');
    const b1 = await e('memory-model', 'The memory vectors are baked into the image with the e5 model.');
    const b2 = await e('memory-disk', 'The vector cache is kept on the persistent runtime volume.');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ relation: 'The memory model gets into the image through the deploy flow.', links: [{ a: 'deploy-flow', b: 'memory-model', reason: 'The model is baked into the image during a deploy', confidence: 0.95 }, { a: 'deploy-flow', b: 'deploy-log', reason: 'same cluster', confidence: 0.99 }] }) } }] }))));
    const r = await control.bridgeClusters({ a: { cluster: { members: [a1, a2] }, theme: { name: 'Deploy' } }, b: { cluster: { members: [b1, b2] }, theme: null }, key: 'deploy-flow|memory-model' });
    expect(r.ok).toBe(true);
    expect(r.relation).toContain('into the image');
    expect(r.links).toHaveLength(1);
    expect((await memory.get('deploy-flow')).tags).toContain('related:memory-model');
    expect((await memory.get('deploy-flow')).tags).not.toContain('related:deploy-log');
  });
});

describe('theme summaries and fair rotation', () => {
  const themeReply = { name: 'Server infrastructure', summary: 'The entries describe how the same server publishes its apps.', links: [], conflicts: [] };
  const route = (organize: (body: string) => unknown) => vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = String(init?.body ?? '');
    const content = body.includes('common meaning') ? JSON.stringify(themeReply) : organize(body);
    return new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }));
  });

  async function setup(name: string) {
    const { SqliteStore } = await import('./store/sqlite.js');
    const { MemoryService } = await import('./memory/service.js');
    const { VaultService } = await import('./vault/service.js');
    const { MemoryAiControl } = await import('./memory/control.js');
    const store = new SqliteStore(path.join(dir, `${name}.db`));
    await store.init();
    const memory = new MemoryService(store);
    const vault = new VaultService(store);
    await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'go-key' } });
    const control = new MemoryAiControl(store, memory, vault);
    await control.save({ ...(await control.settings.get()), automatic: true, intervalMinutes: 120, adaptive: false });
    const e = async (key: string, text: string) => (await memory.save({ key, text })).entry;
    return { store, memory, control, e };
  }

  it('themes are summarised in rotation even while the new-entry queue is not empty', async () => {
    const { memory, control, e } = await setup('rotation');
    const a = await e('srv-ip', 'The address of the main server myserver has not changed.');
    const b = await e('srv-dokploy', 'Apps are published with Dokploy on myserver.');
    const c = await e('srv-disk', 'The myserver disk is one terabyte.');
    for (let i = 0; i < 4; i++) await e(`new${i}`, `Topic${i}q apart${i}w durable fact entry.`);
    vi.spyOn(memory, 'clusters').mockResolvedValue([{ cluster: { index: 0, members: [a, b, c], centroid: [1], anchor: a }, theme: null, overlap: 0 }]);
    vi.stubGlobal('fetch', route(() => ({ actions: [] })));
    const first = await control.work(true);
    const second = await control.work(true);
    expect(first.job).toBe('changed');
    expect(second.job).toBe('theme');
    expect((await control.view()).brain.pending).toBeGreaterThan(0);
    expect((await memory.themes())[0]?.name).toBe('Server infrastructure');
  });

  it('an ungrounded theme summary is not written: the old summary stays, the cluster is skipped, the model does not back off, the call counts against the budget', async () => {
    const { memory, control, e } = await setup('theme-grounding');
    const a = await e('srv-ip', 'The main server myserver is set to the address 10.0.0.5.');
    const b = await e('srv-dokploy', 'Apps are published with Dokploy on myserver.');
    const c = await e('srv-disk', 'The myserver disk is one terabyte.');
    vi.spyOn(memory, 'clusters').mockResolvedValue([{ cluster: { index: 0, members: [a, b, c], centroid: [1], anchor: a }, theme: null, overlap: 0 }]);
    // The model makes up a port and an IP that are not in the entries
    const fake = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ name: 'Server infrastructure', summary: 'myserver is at 10.0.0.9 and apps are published on port 8443.', links: [], conflicts: [] }) } }] })));
    vi.stubGlobal('fetch', fake);
    const before = (await control.view()).brain.callsLastHour ?? 0;
    const r = await control.summarizeCluster({ cluster: { members: [a, b, c], anchor: a }, theme: null });
    expect(r).toMatchObject({ ok: false, ungrounded: true });
    expect(String(r.note)).toContain('ungrounded summary');
    expect(String(r.note)).toMatch(/10\.0\.0\.9|8443/);
    expect(await memory.themes()).toEqual([]);
    // An ungrounded summary is a model call too: it goes into the hourly counter
    expect((await control.view()).brain.callsLastHour).toBe(before + 1);
    // A content problem: the heavy tier does not back off
    expect((await control.view()).brain.backoffUntil).toBeNull();
    // A grounded summary (the values are in the entries) is written
    fake.mockImplementation(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ name: 'Server infrastructure', summary: 'myserver is at 10.0.0.5; apps are published with Dokploy.', links: [], conflicts: [] }) } }] })));
    expect(await control.summarizeCluster({ cluster: { members: [a, b, c], anchor: a }, theme: null })).toMatchObject({ ok: true });
    expect((await memory.themes())[0]?.summary).toContain('10.0.0.5');
  });

  it('a stale theme summary stays out of the context and is picked to be summarised again', async () => {
    const { memory, control, e } = await setup('theme-stale');
    const a = await e('srv-ip', 'The main server myserver is set to the address 10.0.0.5.');
    const b = await e('srv-dokploy', 'Apps are published with Dokploy on myserver.');
    const c = await e('srv-disk', 'The myserver disk is one terabyte.');
    await memory.saveTheme({ id: 't-stale', name: 'Server infrastructure', summary: 'myserver is at 10.0.0.5; apps are published with Dokploy.', members: [a.key, b.key, c.key], conflicts: [], updatedAt: new Date().toISOString() });
    expect((await memory.contextBundle('myserver address', 8000, { track: false })).compiledText).toContain('THEMES');
    // The entry changed: the summary still states the old IP and must stay out of the context
    await memory.save({ key: 'srv-ip', text: 'The main server myserver is set to the address 10.0.0.7.' });
    const ctx = await memory.contextBundle('myserver address', 8000, { track: false });
    expect(ctx.compiledText).not.toContain('10.0.0.5');
    expect(ctx.compiledText).not.toContain('THEMES');
    const fresh = await memory.all();
    const [a2, b2, c2] = ['srv-ip', 'srv-dokploy', 'srv-disk'].map((k) => fresh.find((x) => x.key === k)!);
    vi.spyOn(memory, 'clusters').mockResolvedValue([{ cluster: { index: 0, members: [a2, b2, c2], centroid: [1], anchor: a2 }, theme: (await memory.themes())[0]!, overlap: 1 }]);
    expect((await control.nextTheme(30))?.theme?.id).toBe('t-stale');
  });

  it('an area summary gets no unattributed sentence and no ungrounded value', async () => {
    const { MemoryAiService, summaryGrounding } = await import('./memory/ai.js');
    const themes = [{ name: 'Server infrastructure', summary: 'myserver is at 10.0.0.5; apps are published with Dokploy.' }, { name: 'Mail', summary: 'The Stalwart mail server runs at mail.example.org.' }];
    expect(summaryGrounding('The infrastructure consists of myserver and the Stalwart mail server.', themes.map((t) => `${t.name}. ${t.summary}`), { sentences: true }).ok).toBe(true);
    expect(summaryGrounding('The infrastructure consists of myserver and the Stalwart mail server. The team plans to move to a Kubernetes cluster soon.', themes.map((t) => `${t.name}. ${t.summary}`), { sentences: true })).toMatchObject({ ok: false });
    expect(summaryGrounding('myserver is at 10.0.0.9.', themes.map((t) => t.summary))).toMatchObject({ ok: false, missing: ['10.0.0.9'] });
    // A summary gathers in its own words: a hyphenated word and a number range match their parts in the source
    const mails = ['The invoices were sorted out of the e-mails and cross checked.', 'The payment was made between 22 September and 25 September.'];
    expect(summaryGrounding('Invoices are sorted out of the e-mail inbox and cross-checked; payments were made on 22-25 September.', mails).ok).toBe(true);
    // An identifier with digits, an unknown hyphenated name and a range that is not in the source stay strict
    expect(summaryGrounding('The tests run in the e2e-netns network.', mails)).toMatchObject({ ok: false, missing: ['e2e-netns'] });
    expect(summaryGrounding('Releases are rolled out with kubernetes-helm.', mails)).toMatchObject({ ok: false });
    expect(summaryGrounding('Payments were made on 22-28 September.', mails)).toMatchObject({ ok: false });
    // The model gathers versions into a range, a wildcard or a short form: grounded when the source has a counterpart
    const releases = ['[orgapp-v0-0-9-release] OrgApp v0.0.9 was released; apps with 0.0.5 installed are updated.', '[officeapp-mobile-version-0-2-0-beta-1] The mobile version was released.', 'TvApp versions 1.0.10 and 1.0.11 were announced on brain.example.com.', 'Xtream to M3U converter; checked with lint_skin.py; settings in config.usage.json; versions beta1 and beta5.'];
    for (const ok of ['OrgApp releases 0.0.5-0.0.9 are out.', 'OrgApp versions v0.0.5-v0.0.9.', 'Mobile 0.2.0-beta.1 was released.', 'The TvApp 1.0.x series (1.0) on example.com.', 'The xtream-to-m3u tool is checked with lint_skin, the config.usage setting, beta1-beta5.']) {
      expect(summaryGrounding(ok, releases), ok).toEqual({ ok: true });
    }
    // A range end, a version and a subdomain without a counterpart, and "x-beta.y", which counts as one version, stay strict
    for (const [bad, value] of [['OrgApp releases 0.0.4-0.0.9.', '0.0.4-0.0.9'], ['TvApp 1.0.12 is out.', '1.0.12'], ['The TvApp 2.x series.', '2.x'], ['Served from acme.example.com.', 'acme.example.com'], ['Mobile 0.3.0-beta.1 was released.', '0.3.0-beta.1']] as const) {
      expect(summaryGrounding(bad, releases), bad).toMatchObject({ ok: false, missing: expect.arrayContaining([value]) });
    }
    // Short hash, number with an attached unit, part of a name and month range: grounded when the source has a counterpart
    const mixed = ['[mediaplugin-1-2-1-release] Released on 2026-10-12 (sha256 187902fa6b0e7dba50c57c1d6edea22007bdbc9ca20b3bdb446ab96ef9f449b6), digest in SHA256SUMS.txt.', 'Timings in ms on the box: category step main 1071, beta5 1309.', '[signup-queue] 2026-11-03 migration 2026-10-27_1500_signup_queue_order.sql is pending.'];
    for (const ok of ['The release digest was verified with 187902fa, and there is a SHA256SUMS file.', 'The category step takes 1071ms, previously 1309ms.', 'Migration 2026-10-27_1500 is pending.', 'The release and the migration happened in October-November.']) {
      expect(summaryGrounding(ok, mixed), ok).toEqual({ ok: true });
    }
    for (const [bad, value] of [['The digest was verified with 640f6b05.', '640f6b05'], ['The category step takes 1072ms.', '1072ms'], ['Migration 2026-10-27_1300 is pending.', '2026-10-27_1300'], ['It was done in December-January.', 'december-january']] as const) {
      expect(summaryGrounding(bad, mixed), bad).toMatchObject({ ok: false, missing: expect.arrayContaining([value]) });
    }
    void MemoryAiService;
  });

  it('grounds a Turkish summary: long suffixes, a suffix attached to a version, month names and diacritic folding', async () => {
    const { summaryGrounding } = await import('./memory/ai.js');
    const mails = ['Faturalar e-postalarından ayıklandı.', 'Ödeme 22 Eylül ile 25 Eylül arasında yapıldı.'];
    expect(summaryGrounding('Faturalar e-posta kutusundan ayıklanır; ödemeler 22-25 Eylül arasında.', mails).ok).toBe(true);
    expect(summaryGrounding('Ödemeler 22-28 Eylül arasında.', mails)).toMatchObject({ ok: false });
    const releases = ['TvApp 1.0.10 ve 1.0.11 sürümleri brain.example.com üzerinden duyuruldu.'];
    expect(summaryGrounding('Son sürüm 1.0.11dir.', releases)).toEqual({ ok: true });
    expect(summaryGrounding('Son sürüm 1.0.12dir.', releases)).toMatchObject({ ok: false, missing: expect.arrayContaining(['1.0.12dir']) });
    const mixed = ['[mediaplugin-1-2-1-yayin] 2026-10-12 yayınlandı.', '[kuyruk-sira] 2026-11-03 migration 2026-10-27_1500_kuyruk_sira.sql bekliyor.'];
    expect(summaryGrounding('Ekim-Kasım döneminde yayın ve migration yapıldı.', mixed)).toEqual({ ok: true });
    expect(summaryGrounding('Aralık-Ocak döneminde yapıldı.', mixed)).toMatchObject({ ok: false, missing: expect.arrayContaining(['aralik-ocak']) });
  });

  it('an entry that causes a content error is skipped and the brain keeps going; after a provider error the wait is 5 minutes, not 120', async () => {
    const { control, e } = await setup('skip');
    // The queue takes the newest entry first: the clock is pinned so that the two entries do not land on the same millisecond
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      await e('old-entry', 'An old but trouble-free durable fact.');
      vi.setSystemTime(Date.now() + 60_000);
      await e('bad-entry', 'A durable fact the model answers with a broken reply.');
    } finally {
      vi.useRealTimers();
    }
    const seen: string[] = [];
    vi.stubGlobal('fetch', route((body) => {
      const focus = /Focus entry: ([\w-]+)/.exec(body)?.[1] ?? '';
      seen.push(focus);
      return focus === 'bad-entry' ? 'broken reply' : { actions: [] };
    }));
    const failed = await control.work(true);
    expect(failed.mode).not.toBe('ai');
    expect((await control.view()).brain.backoffUntil).toBeNull();
    const next = await control.work(true);
    expect(next.mode).toBe('ai');
    expect(seen.at(-1)).toBe('old-entry');

    // Provider error: the 120-minute interval in settings does not lengthen the wait
    const { control: c2, e: e2 } = await setup('provider');
    await e2('p-entry', 'A durable fact for the provider error test.');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    await c2.work(true);
    const until = Date.parse((await c2.view()).brain.backoffUntil!);
    expect(until - Date.now()).toBeGreaterThan(4 * 60_000);
    expect(until - Date.now()).toBeLessThanOrEqual(5 * 60_000);
  });

  it('summarises a cluster from the map right away; rejects an unknown cluster and a single-entry cluster', async () => {
    const { memory, control, e } = await setup('manual-theme');
    const a = await e('m-ip', 'The address of the main server myserver.');
    const b = await e('m-dokploy', 'Apps are published with Dokploy on myserver.');
    const solo = await e('m-solo', 'A fact that stands on its own.');
    vi.spyOn(memory, 'clusters').mockResolvedValue([
      { cluster: { index: 0, members: [a, b], centroid: [1], anchor: a }, theme: null, overlap: 0 },
      { cluster: { index: 1, members: [solo], centroid: [1], anchor: solo }, theme: null, overlap: 0 },
    ]);
    vi.stubGlobal('fetch', route(() => ({ actions: [] })));
    // Finds the cluster through a member even if the anchor has changed
    const r = await control.summarizeNow('m-dokploy');
    expect(r.name).toBe('Server infrastructure');
    expect((await memory.themes()).map((t) => t.name)).toContain('Server infrastructure');
    await expect(control.summarizeNow('no-such-key')).rejects.toMatchObject({ status: 404 });
    await expect(control.summarizeNow('m-solo')).rejects.toMatchObject({ status: 400 });
    expect((await control.history()).some((h) => h.operation === 'theme' && h.ok)).toBe(true);
  });
});

describe('neuron map and themes', () => {
  const vec = (seed: number) => {
    const v = Array.from({ length: 16 }, (_, i) => Math.sin(seed * 13.7 + i * (seed % 3 + 1)) + (i === seed % 16 ? 3 : 0));
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  };
  const entry = (key: string, text: string, tags: string[] = []) => ({ id: key, key, text, category: 'fact', project: null, tags, pinned: false, source: 'mcp', revision: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01' });

  it('builds the galaxy from semantic clusters, links and Vault/document stars', async () => {
    const { buildGalaxy } = await import('./memory/galaxy.js');
    const entries = Array.from({ length: 30 }, (_, i) => entry(`k${i}`, `Fact ${i} ${i % 3 === 0 ? 'server dokploy' : 'design panel'}`, i === 1 ? ['related:k2', 'vault:v1', 'doc:guide'] : []));
    const vectors = new Map(entries.map((e, i) => [e.key, vec(i % 5)]));
    const g = buildGalaxy({ entries, vectors, themes: [{ id: 't1', name: 'Server work', summary: 'Publishing with Dokploy.', members: entries.filter((_, i) => i % 5 === 0).map((e) => e.key), conflicts: [], updatedAt: '2026-01-01' }], usage: () => ({ lastUsedAt: null, uses: 2 }), vault: [{ id: 'v1', title: 'Dokploy login', type: 'password', project: null }], docs: [{ slug: 'guide', title: 'Guide', kind: 'skill', project: null }] });
    expect(g.semantic).toBe(true);
    expect(g.clusters.length).toBeGreaterThan(1);
    expect(g.clusters.some((c) => c.name === 'Server work' && c.summary)).toBe(true);
    expect(g.nodes.some((n) => n.kind === 'vault' && n.label === 'Dokploy login')).toBe(true);
    expect(g.edges.some((e) => e.kind === 'related')).toBe(true);
    expect(g.edges.some((e) => e.kind === 'doc')).toBe(true);
    for (const n of g.nodes) { expect(Math.abs(n.x)).toBeLessThanOrEqual(1); expect(Math.abs(n.y)).toBeLessThanOrEqual(1); }
    // The same data produces the same map
    const again = buildGalaxy({ entries, vectors, themes: [], usage: () => ({ lastUsedAt: null, uses: 0 }), vault: [], docs: [] });
    expect(again.nodes.find((n) => n.key === 'k7')!.x).toBeCloseTo(buildGalaxy({ entries, vectors, themes: [], usage: () => ({ lastUsedAt: null, uses: 0 }), vault: [], docs: [] }).nodes.find((n) => n.key === 'k7')!.x);
  });

  it('summarises a cluster, links the clear relations inside it and puts the theme into the question context', async () => {
    const { SqliteStore } = await import('./store/sqlite.js');
    const { MemoryService } = await import('./memory/service.js');
    const { VaultService } = await import('./vault/service.js');
    const { MemoryAiControl } = await import('./memory/control.js');
    const store = new SqliteStore(path.join(dir, 'themes.db'));
    await store.init();
    const memory = new MemoryService(store);
    const vault = new VaultService(store);
    await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'go-key' } });
    const control = new MemoryAiControl(store, memory, vault);
    const a = (await memory.save({ key: 'server-ip', text: 'The IP address of the main server myserver is 203.0.113.10.' })).entry;
    const b = (await memory.save({ key: 'server-dokploy', text: 'All apps are published with the Dokploy instance on myserver.' })).entry;
    const c = (await memory.save({ key: 'server-disk', text: 'myserver has a disk of about 1 TB.' })).entry;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ name: 'myserver infrastructure', summary: 'All of myserver’s apps run with Dokploy; its IP is 203.0.113.10.', links: [{ a: 'server-ip', b: 'server-dokploy', reason: 'Same server', confidence: 0.95 }, { a: 'server-ip', b: 'made-up', confidence: 1 }], conflicts: [] }) } }] }))));
    const r = await control.summarizeCluster({ cluster: { members: [a, b, c], anchor: a }, theme: null });
    expect(r.ok).toBe(true);
    expect((await memory.get('server-ip')).tags).toContain('related:server-dokploy');
    expect((await memory.themes())[0]?.name).toBe('myserver infrastructure');
    const bundle = await memory.contextBundle('myserver disk');
    expect(bundle.compiledText).toContain('THEMES');
    expect(bundle.compiledText).toContain('myserver infrastructure');
  });
});

describe('automatic activity journal', () => {
  it('journals mutating operations and errors, not reads or memory tools', async () => {
    const { journalable, formatJournal } = await import('./memory/journal.js');
    expect(journalable('deploy', 'run', false, true)).toBe(true);
    expect(journalable('dns', 'lookup', true, true)).toBe(false);
    expect(journalable('dns', 'lookup', true, false)).toBe(true);
    expect(journalable('knowledge', 'memory_process', false, true)).toBe(false);
    expect(journalable('vault', 'reveal', false, true)).toBe(false);
    expect(journalable('vault', 'create', false, true)).toBe(true);
    expect(formatJournal([{ at: '2026-09-23T10:00:00.000Z', skill: 'deploy', tool: 'run', ok: false, args: '{"service":"acme"}', result: 'HTTP 400', client: 'Claude' }])).toContain('deploy_run ERROR');
  });

  it('writes an MCP call to the journal; the brain processes the journal into memory and puts it back when there is no model', async () => {
    const { SqliteStore } = await import('./store/sqlite.js');
    const { MemoryService } = await import('./memory/service.js');
    const { VaultService } = await import('./vault/service.js');
    const { vaultSkill } = await import('./vault/skill.js');
    const { MemoryAiControl } = await import('./memory/control.js');
    const { SkillRegistry } = await import('./skills/registry.js');
    const { SkillRunner } = await import('./skills/runner.js');
    const { buildMcpServer } = await import('./skills/mcp.js');
    const store = new SqliteStore(path.join(dir, 'journal.db'));
    await store.init();
    const memory = new MemoryService(store);
    const vault = new VaultService(store);
    await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'go-key' } });
    const control = new MemoryAiControl(store, memory, vault);
    const registry = new SkillRegistry(store, [vaultSkill(vault)]);
    await registry.load();
    const server = await buildMcpServer(registry.list(), { store, runner: new SkillRunner(store), journal: (e) => void control.journal.add(e) });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(ct);
    await client.callTool({ name: 'vault_create', arguments: { type: 'password', title: 'Acme admin', fields: { username: 'u', password: 'Secret-Pass-123' } } });
    await client.callTool({ name: 'vault_search', arguments: { query: 'acme' } });
    await client.callTool({ name: 'vault_update', arguments: { id: 'missing-id', title: 'x' } });
    // Adding to the journal finishes in the background: wait for the condition instead of a fixed time
    await vi.waitFor(async () => expect((await control.journal.stats()).pending).toBe(2));
    await control.journal.save();
    expect(JSON.stringify(await store.listSecrets('memory-journal'))).not.toContain('Secret-Pass-123');

    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    expect((await control.work(false)).job).toBe('journal');
    expect((await control.journal.stats()).pending).toBe(2);

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ actions: [
      // The quote must be related to the fact (a shared word): "vault_create OK" alone is not enough; an array of two quotes
      { action: 'create', key: 'acme-admin-in-vault', text: 'The Acme admin login is kept in the Vault under the title "Acme admin".', category: 'infrastructure', project: 'Acme', evidence: ['vault_create OK', '"title":"Acme admin"'], confidence: 0.95, reason: 'activity journal' },
      // Evidence-based extraction: a tool name that is not in the journal (vault_search) is not in the quote → not written
      { action: 'create', key: 'vault-update-id', text: 'Before updating a Vault item, get the real id with vault_search.', category: 'tool', evidence: 'vault_update ERROR', confidence: 0.9, reason: 'error→fix' },
    ] }) } }] }))));
    await control.save({ ...(await control.settings.get()), confidence: 0.85 });
    const r = await control.work(false);
    expect(r.job).toBe('journal');
    expect((await control.journal.stats()).pending).toBe(0);
    expect(r).toMatchObject({ ungrounded: 1 });
    expect(String((r.actions as Array<Record<string, unknown>>).find((a) => a.ungrounded)?.reason)).toContain('ungrounded fact: vault_search');
    expect((await memory.all()).map((e) => e.key).sort()).toEqual(['acme-admin-in-vault']);
  });
});
