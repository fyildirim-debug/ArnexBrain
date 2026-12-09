import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import { VaultService } from '../vault/service.js';
import { KnowledgeService } from '../knowledge/service.js';
import { knowledgeSkill } from '../knowledge/skill.js';
import { MemoryService } from './service.js';
import { MemoryAiControl } from './control.js';
import { checkCompact } from './ai.js';
import { isClosure, isPassive, mentions, passiveInfo, withPassive, withoutPassive } from './passive.js';
import { rmTemp } from '../test/tmp.js';

let dir: string;
let store: SqliteStore;
let memory: MemoryService;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-retire-'));
  store = new SqliteStore(path.join(dir, 'store.db'));
  await store.init();
  memory = new MemoryService(store, { vectorPath: null });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); rmTemp(dir); });

const reply = (content: unknown) => vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] })));
const runJob = (control: MemoryAiControl, kind: string) => (control as unknown as { runJob: (...a: unknown[]) => Promise<Record<string, unknown> | null> }).runJob(kind, 'automatic', Date.now(), { nextPending: null, pending: 0 }, 7, 1);
const setup = async () => {
  const vault = new VaultService(store);
  await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'test-private-value' } });
  const control = new MemoryAiControl(store, memory, vault);
  await control.save({ ...await control.settings.get(), automatic: true, adaptive: false, model: 'glm-5.3-flash', baseUrl: 'https://example.com/v1' });
  return control;
};

describe('retire helpers', () => {
  it('recognizes closure text, finds the system name in suffixed form too, writes and removes the tags', () => {
    expect(isClosure({ text: 'Tracker was shut down on 25 September 2026; the Grafana panel is used now.' })).toBe(true);
    expect(isClosure({ text: 'Services removed without a trace: LiteLLM and api-gateway.' })).toBe(true);
    expect(isClosure({ text: 'Tracker runs at tracker.example.com.' })).toBe(false);
    // An "X instead of Y" preference sentence is not a closure; a sentence that says one thing replaced another is
    expect(isClosure({ text: 'Alex explains context with a screenshot instead of long text.' })).toBe(false);
    expect(isClosure({ text: 'File transfer works over scp instead of FTP.' })).toBe(false);
    expect(isClosure({ text: 'Globex left the project; it was replaced by a free local tool finder.' })).toBe(true);
    expect(isClosure({ text: 'This decision replaces the earlier front-layer decision.' })).toBe(true);
    expect(isClosure({ text: 'Google Workspace and FastMail are no longer used.' })).toBe(true);
    expect(isClosure({ text: 'The old VPS was decommissioned and everything was migrated to myserver.' })).toBe(true);
    const e = { key: 'tracker-setup', project: 'Tracker', text: "Tracker's Docker image listens on port 8080." };
    expect(mentions('Tracker', e)).toBe(true);
    expect(mentions('tracker', { ...e, project: null })).toBe(true);
    expect(mentions('LiteLLM', e)).toBe(false);
    // A one-letter name matches nothing
    expect(mentions('A', { key: 'x', project: null, text: 'System A was set up' })).toBe(false);
    // A generic single word does not count as a system name
    expect(mentions('server', { key: 'x', project: null, text: 'The main server was shut down' })).toBe(false);
    expect(mentions('System A', { key: 'x', project: null, text: 'System A was set up' })).toBe(true);
    const tags = withPassive(['infrastructure', 'retired:2026-01-01'], '2026-03-01', 'a-closed');
    expect(tags).toEqual(['infrastructure', 'retired:2026-03-01', 'retired-reason:a-closed']);
    expect(passiveInfo({ tags })).toEqual({ since: '2026-03-01', cause: 'a-closed' });
    expect(withoutPassive(tags)).toEqual(['infrastructure']);
  });

  it('tolerates Turkish closure words and case suffixes', () => {
    expect(isClosure({ text: 'Tracker 25 Eylül 2026\'da kapatıldı, yerine Grafana paneli kullanılıyor.' })).toBe(true);
    expect(isClosure({ text: 'Kalıntısız silinen servisler: LiteLLM ve api-gateway.' })).toBe(true);
    expect(isClosure({ text: 'Tracker tracker.example.com adresinde çalışır.' })).toBe(false);
    // "X yerine Y" (X instead of Y) is a preference, not a closure; with a transition verb next to it, it is a closure
    expect(isClosure({ text: 'Alex bağlamı uzun yazı yerine ekran görüntüsüyle anlatır.' })).toBe(false);
    expect(isClosure({ text: 'Dosya aktarımı FTP yerine scp ile çalışıyor.' })).toBe(false);
    expect(isClosure({ text: 'Globex projeden çıktı; yerine ücretsiz yerel araç bulucu geldi.' })).toBe(true);
    expect(isClosure({ text: 'Bu karar önceki ön katman kararının yerine geçer.' })).toBe(true);
    expect(isClosure({ text: 'Google Workspace ve FastMail artık kullanılmıyor.' })).toBe(true);
    const e = { key: 'tracker-setup', project: 'Tracker', text: "Tracker'ın Docker imajı 8080 portunu dinler." };
    expect(mentions('Tracker', e)).toBe(true);
    expect(mentions('tracker', { ...e, project: null })).toBe(true);
    expect(mentions('sunucu', { key: 'x', project: null, text: 'Ana sunucu kapatıldı' })).toBe(false);
    expect(mentions('A sistemi', { key: 'x', project: null, text: 'A sistemine PDF dışa aktarma eklendi' })).toBe(true);
  });

  it('requires compaction to shorten, stay within the limit and carry no value that is not in the original entry', () => {
    const original = 'System A was extended on 1 February 2026: a /v2/report endpoint and a nightly 03:00 backup were added to the API running on port 8443 on myserver, with the settings in /etc/a/config.yml.';
    expect(checkCompact(original, 'System A was extended on 1 February 2026 with a report endpoint and a nightly backup.')).toMatchObject({ ok: true });
    expect(checkCompact(original, 'System A was extended on 5 February 2026.')).toMatchObject({ ok: false, reason: 'number that is not in the original entry: 5' });
    expect(checkCompact(original, original)).toMatchObject({ ok: false, reason: 'the text did not get short enough' });
    expect(checkCompact(original, 'short')).toMatchObject({ ok: false });
  });
});

describe('retired entries in search', () => {
  it('are found, but behind the current entry and with the RETIRED mark; no penalty for a question about the past; they stay out of the instructions', async () => {
    await memory.save({ key: 'backup-a', text: 'Server backups are taken every night with tool A and a report arrives.', category: 'infrastructure' }, 'test');
    await memory.save({ key: 'backup-b', text: 'Server backups are taken every night with tool B.', category: 'infrastructure' }, 'test');
    const before = (await memory.contextFor('which tool takes the server backups every night report', 8000, { semantic: false })).map((e) => e.key);
    expect(before[0]).toBe('backup-a');
    const a = await memory.get('backup-a');
    await memory.update(a.id, { tags: withPassive(a.tags, '2026-03-01', 'backup-b') }, 'test');
    const after = (await memory.contextFor('which tool takes the server backups every night report', 8000, { semantic: false })).map((e) => e.key);
    expect(after).toEqual(['backup-b', 'backup-a']);
    // No ranking penalty for a question about the past
    const old = (await memory.contextFor('which tool used to take the server backups every night report', 8000, { semantic: false })).map((e) => e.key);
    expect(old[0]).toBe('backup-a');
    const bundle = await memory.contextBundle('which tool takes the server backups every night report', 8000, { track: false });
    expect(bundle.compiledText).toMatch(/\[backup-a\] \(RETIRED — history of a system no longer in use since 2026-03-01, reason: backup-b;/);
    expect(bundle.compiledText).not.toMatch(/\[backup-b\] \(RETIRED/);
    const instructions = await memory.instructionsText();
    expect(instructions).toContain('[backup-b]');
    expect(instructions).not.toContain('[backup-a]');
    expect(instructions).toContain('1 retired entr');
    expect((await memory.list({ passive: true })).map((e) => e.key)).toEqual(['backup-a']);
    expect((await memory.list({ passive: false })).map((e) => e.key)).toEqual(['backup-b']);
  });
});

describe('retire sweep of the brain', () => {
  it('retires the entries of the system named in the closure entry; an entry that does not name it and one that mentions the replacement are left alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T09:00:00Z'));
    await memory.save({ key: 'system-a-setup', text: 'System A was set up on myserver and produces the reports.', category: 'infrastructure', project: 'Reporting' }, 'test');
    vi.setSystemTime(new Date('2026-02-01T09:00:00Z'));
    await memory.save({ key: 'system-a-development', text: 'PDF export was added to System A in February 2026.', category: 'project', project: 'Reporting' }, 'test');
    await memory.save({ key: 'reporting-server', text: 'Reporting jobs run on myserver.', category: 'infrastructure', project: 'Reporting' }, 'test');
    await memory.save({ key: 'gh-system-a', text: 'system-a (public repository): System A source code; Node.js + Express.', category: 'project', project: 'Reporting', tags: ['github', 'repo'] }, 'test');
    vi.setSystemTime(new Date('2026-03-01T09:00:00Z'));
    await memory.save({ key: 'system-b', text: 'System B does the reporting that System A did before.', category: 'project', project: 'Reporting' }, 'test');
    await memory.save({ key: 'a-closed', text: 'System A was shut down on 1 March 2026; System B is used in its place.', category: 'decision', project: 'Reporting' }, 'test');
    vi.useRealTimers();
    const control = await setup();
    const next = await control.nextPassiveSweep();
    expect(next!.closure.key).toBe('a-closed');
    expect(next!.candidates.map((e) => e.key)).not.toContain('a-closed');
    // A repository entry describes the code: the brain does not make it a candidate even when the deployment is shut down
    expect(next!.candidates.map((e) => e.key)).not.toContain('gh-system-a');
    const mock = reply({ closed: true, systems: [{ name: 'System A', replacedBy: 'System B', keys: ['system-a-setup', 'system-a-development', 'reporting-server', 'system-b', 'made-up'], confidence: 0.95, reason: 'A was shut down' }] });
    vi.stubGlobal('fetch', mock);
    const r = await runJob(control, 'retire');
    expect(r).toMatchObject({ job: 'retire', mode: 'ai' });
    const byKey = new Map((await memory.all()).map((e) => [e.key, e]));
    expect(passiveInfo(byKey.get('system-a-setup')!)).toEqual({ since: '2026-03-01', cause: 'a-closed' });
    expect(isPassive(byKey.get('system-a-development')!)).toBe(true);
    // An entry that does not name the system and one that mentions the new system (B) are not retired; the closure entry itself stays active too
    expect(isPassive(byKey.get('reporting-server')!)).toBe(false);
    expect(isPassive(byKey.get('system-b')!)).toBe(false);
    expect(isPassive(byKey.get('a-closed')!)).toBe(false);
    // A swept closure entry is not asked about again while it is unchanged
    expect(await control.nextPassiveSweep()).toBeNull();
    expect(mock).toHaveBeenCalledTimes(1);
    expect(await control.intelligence()).toMatchObject({ passive: { total: 2, compacted: 0 } });
  });

  it('sets no mark for a low-confidence system name or one that is not in the closure entry', async () => {
    await memory.save({ key: 'old-service', text: 'The old service was removed.', category: 'fact' }, 'test');
    await memory.save({ key: 'old-service-port', text: 'The old service ran on port 9000 and kept the logs.', category: 'infrastructure' }, 'test');
    const control = await setup();
    // The closure entry has to be the newer one for the key order
    const c = await memory.get('old-service');
    await memory.update(c.id, { text: 'The old service was removed; nothing took its place.' }, 'test');
    vi.stubGlobal('fetch', reply({ closed: true, systems: [{ name: 'Other System', keys: ['old-service-port'], confidence: 0.99 }, { name: 'Old service', keys: ['old-service-port'], confidence: 0.5 }] }));
    await runJob(control, 'retire');
    expect(isPassive(await memory.get('old-service-port'))).toBe(false);
  });
});

describe('compaction job of the brain', () => {
  it('reduces a retired entry to a short history once the wait is over; rejects one that carries a new value; the original text stays in the history', async () => {
    const longA = 'System A was extended on 1 February 2026: a /v2/report endpoint and a nightly 03:00 backup were added to the API running on port 8443 on myserver, and the settings were kept in /etc/a/config.yml.';
    const longB = 'Service C ran as 3 replicas with Docker Compose; it was published behind Traefik under the domain c.example.com, its logs were collected with Loki, and there was a Grafana dashboard too.';
    await memory.save({ key: 'a-development', text: longA, category: 'project' }, 'test');
    await memory.save({ key: 'service-c', text: longB, category: 'infrastructure' }, 'test');
    for (const key of ['a-development', 'service-c']) { const e = await memory.get(key); await memory.update(e.id, { tags: withPassive(e.tags, '2026-03-01') }, 'test'); }
    const control = await setup();
    // Not compacted right after being retired (so a wrong mark can be undone)
    expect(await control.nextCompactBatch()).toBeNull();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 4 * 86_400_000);
    expect((await control.nextCompactBatch())!.map((e) => e.key).sort()).toEqual(['a-development', 'service-c']);
    vi.stubGlobal('fetch', reply({ items: [{ key: 'a-development', text: 'System A was extended on 1 February 2026 with a report endpoint and a nightly backup.' }, { key: 'service-c', text: 'Service C was published at c.example.com with 5 replicas.' }] }));
    const r = await runJob(control, 'compact');
    vi.useRealTimers();
    expect(r).toMatchObject({ job: 'compact', mode: 'ai' });
    const a = await memory.get('a-development');
    expect(a.text).toBe('System A was extended on 1 February 2026 with a report endpoint and a nightly backup.');
    expect(a.tags.some((t) => t.startsWith('compacted:'))).toBe(true);
    expect(isPassive(a)).toBe(true);
    expect((await memory.history(a.id)).some((h) => h.entry.text === longA)).toBe(true);
    // "5 replicas" is not in the original entry: rejected, the text does not change
    expect((await memory.get('service-c')).text).toBe(longB);
    expect(await control.intelligence()).toMatchObject({ passive: { total: 2, compacted: 1 } });
  });
});

describe('knowledge_memory_retire tool', () => {
  it('previews, writes the closure entry and retires, does not take a pinned entry from the project, undoes', async () => {
    await memory.save({ key: 'a-setup', text: 'System A was set up on myserver.', project: 'System A' }, 'test');
    await memory.save({ key: 'a-rule', text: 'System A sends a report every night.', project: 'System A', pinned: true }, 'test');
    await memory.save({ key: 'b-setup', text: 'System B was set up.', project: 'System B' }, 'test');
    const skill = knowledgeSkill(new KnowledgeService(store, memory), memory);
    const call = async (input: Record<string, unknown>) => { const r = await skill.handlers.get('memory_retire')!(input, { clientId: 'test' }); let data: Record<string, unknown> = {}; try { data = JSON.parse(r.text) as Record<string, unknown>; } catch { data = { message: r.text }; } return { ok: r.ok, data }; };
    const preview = await call({ project: 'system a', preview: true });
    expect(preview.data.preview).toBe(true);
    expect((preview.data.willRetire as Array<{ key: string }>).map((e) => e.key)).toEqual(['a-setup']);
    expect(preview.data.skipped).toEqual([{ key: 'a-rule', reason: 'pinned entry; pass it explicitly via ids if needed' }]);
    expect(isPassive(await memory.get('a-setup'))).toBe(false);
    const done = await call({ project: 'System A', reason: 'System A was shut down on 1 March 2026; System B is used in its place.', since: '2026-03-01' });
    expect(done.ok).toBe(true);
    expect(done.data.retired).toEqual(['a-setup']);
    const cause = String(done.data.cause);
    expect((await memory.get(cause)).text).toContain('shut down');
    expect(passiveInfo(await memory.get('a-setup'))).toEqual({ since: '2026-03-01', cause });
    expect(isPassive(await memory.get('b-setup'))).toBe(false);
    expect((await call({ ids: ['a-setup'] })).ok).toBe(false);
    const back = await call({ ids: ['a-setup'], undo: true });
    expect(back.data.activated).toEqual(['a-setup']);
    expect(isPassive(await memory.get('a-setup'))).toBe(false);
    expect((await call({})).ok).toBe(false);
  });
});
