import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import { VaultService } from '../vault/service.js';
import { MemoryError, MemoryService, SOURCES, memoryKeySlug, type MemoryEntry } from './service.js';
import { MemoryAiControl } from './control.js';
import { APPROVAL_MAX_MS, fixedValueDiff, missingFixedValues } from './ai.js';
import { memoryRoutes } from '../routes/memory.js';
import { encrypt } from '../crypto.js';
import { REDACTED } from '../redact.js';
import { V3 } from '../store/schema.js';
import { rmTemp } from '../test/tmp.js';

let dir: string, store: SqliteStore, memory: MemoryService, control: MemoryAiControl;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-approval-'));
  store = new SqliteStore(path.join(dir, 'store.db'));
  await store.init();
  memory = new MemoryService(store);
  const vault = new VaultService(store);
  await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'test-private-value' } });
  control = new MemoryAiControl(store, memory, vault);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); rmTemp(dir); });

const chat = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }));
const YES = { approve: true, lossless: true, confidence: 0.92, reason: 'Clear correction, no fact is lost' };

/**
 * Evidence-based extraction: for a create/update action without a quote, the fake model quotes the
 * whole conversation (NEW CONVERSATION) verbatim. That way the approval gate tests pass the evidence
 * check; the text has to carry the fixed values of the fact.
 */
function quoting(plan: unknown, user: string): unknown {
  const at = user.indexOf('\n\nNEW CONVERSATION:\n');
  const p = plan as { actions?: Array<Record<string, unknown>> };
  if (at < 0 || !p || !Array.isArray(p.actions)) return plan;
  const quote = user.slice(at + '\n\nNEW CONVERSATION:\n'.length);
  return { ...p, actions: p.actions.map((a) => (a.action === 'create' || a.action === 'update') && a.evidence === undefined ? { ...a, evidence: quote } : a) };
}

/**
 * Fake provider: answers the proposal prompt with `plan` (see quoting) and the auditor (approval)
 * prompt with `verdict`. The model, kind and Go session of every call are recorded. A request
 * without a body (quota read) gets a 404.
 */
function provider(plan: unknown, verdict: unknown | (() => Response) = YES) {
  const calls: Array<{ model: string; approval: boolean; session: string | null; system: string; user: string }> = [];
  vi.stubGlobal('fetch', vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
    if (!init?.body) return new Response('', { status: 404 });
    const body = JSON.parse(String(init.body)) as { model: string; messages: Array<{ role: string; content: string }> };
    const system = body.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const approval = system.includes('You are the auditor');
    calls.push({ model: body.model, approval, session: new Headers(init.headers).get('x-opencode-session'), system, user: body.messages.at(-1)!.content });
    if (!approval) return chat(quoting(plan, body.messages.at(-1)!.content));
    return typeof verdict === 'function' ? (verdict as () => Response)() : chat(verdict);
  }));
  return calls;
}
const models = async (model: string, heavyModel: string, extra: Record<string, unknown> = {}) => control.save({ ...(await control.settings.get()), model, heavyModel, ...extra });
const save = async (key: string, text: string, project: string | null = null, category = 'infrastructure') => (await memory.save({ key, text, project, category })).entry;
const unchanged = async (e: MemoryEntry) => expect(await memory.get(e.id)).toMatchObject({ text: e.text, revision: e.revision, tags: e.tags });

describe('fixed-value check', () => {
  it('IPs, dates, addresses, e-mails, versions and two-digit numbers are looked up in the merged text (letter case and Turkish diacritics are ignored)', () => {
    const source = 'The İSTANBUL-1 server: 10.0.0.5, 2026-09-01, https://Deploy.Example.com/panel and alex@example.com; v0.16.23, glm-5.3-flash, 3 cores 16 GB.';
    expect(missingFixedValues([source], 'istanbul-1 server 10.0.0.5; 2026-09-01 deploy.example.com/panel ALEX@EXAMPLE.COM v0.16.23 glm-5.3-flash, 16 GB and 3 cores.')).toEqual([]);
    // A single-digit number is not a fixed value; the "16" inside "2016" does not count
    expect(missingFixedValues([source], 'istanbul-1 10.0.0.5 2026-09-01 deploy.example.com/panel alex@example.com v0.16.23 glm-5.3-flash 2016 GB')).toEqual(['16']);
    expect(missingFixedValues(['Acme v1.2 is on port 3000.', 'Acme is on Dokploy.'], 'Acme runs on Dokploy.')).toEqual(['v1.2', '3000', '1.2']);
    // An address written without the scheme is an address too; a part of a longer domain does not count
    expect(missingFixedValues(['The panel is at https://deploy.example.com/login today.'], 'The panel is at deploy.example.com/login today.')).toEqual([]);
    expect(missingFixedValues(['The site is on example.com today.'], 'The site is on acme.example.com today.')).toEqual(['example.com']);
  });
});

describe('cross-family approval', () => {
  it('a lossy merge is refused without a model call; the entries do not change and the proposal is queued', async () => {
    const a = await save('acme-server', 'The Acme server runs at 10.0.0.5 with version v0.16.23.', 'Acme');
    const b = await save('acme-setup', 'The Acme server was set up on 2026-09-01 with glm-5.3-flash.', 'Acme');
    await models('glm-5.3-flash', 'kimi-k2');
    const calls = provider({ actions: [{ action: 'merge', targetKey: a.key, sourceKeys: [b.key], text: 'The Acme server runs with version v0.16.23 and was set up on 2026-09-01.', confidence: 0.99, reason: 'duplicate' }] });
    const r = await control.ai.process('merge', true, [a, b]);
    const act = r.actions[0]!;
    expect(act).toMatchObject({ action: 'merge', applied: false, approval: { approve: false, model: null } });
    expect(String(act.reason)).toContain('10.0.0.5');
    expect(String(act.reason)).toContain('glm-5.3-flash');
    expect(String(act.reason)).toContain('added to the review queue');
    // Only the proposal call: the approver was not called
    expect(calls.map((c) => c.approval)).toEqual([false]);
    await unchanged(a);
    await unchanged(b);
    const items = await control.reviews.list();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: act.review, mode: 'organize', action: { action: 'merge', targetKey: a.key, sourceKeys: [b.key] }, proposer: { model: 'glm-5.3-flash', family: 'zhipu' } });
    expect(items[0]!.involved.map((e) => [e.key, e.revision])).toEqual([[a.key, a.revision], [b.key, b.revision]]);
    expect((await control.view()).brain.reviewsPending).toBe(1);
  });

  it('is applied when a model from a different family approves; the approval goes into the result, the call into the budget and the ledger', async () => {
    const e = await save('dokploy-address', 'The Dokploy panel is at deploy.example.com.');
    await models('glm-5.3-flash', 'kimi-k2');
    const calls = provider({ actions: [{ action: 'update', targetKey: e.key, text: 'The Dokploy panel runs at deploy.example.com on port 3000.', category: 'infrastructure', confidence: 0.97, reason: 'port added' }] });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const r = await control.ai.process('Dokploy is on port 3000', false, [e]);
    // The approval call takes at most 60 s even on the heavy tier (the heavy tier's 180/300 s budget is not
    // used); the total time limit equals the attempt time, so the first attempt gets "limit − elapsed time"
    const [routineTimeout, approvalTimeout] = timeout.mock.calls.map((c) => Number(c[0]));
    expect(routineTimeout).toBe(60_000);
    expect(approvalTimeout).toBeLessThanOrEqual(APPROVAL_MAX_MS);
    expect(approvalTimeout).toBeGreaterThan(APPROVAL_MAX_MS - 5_000);
    expect(timeout).toHaveBeenCalledTimes(2);
    timeout.mockRestore();
    expect(r.actions[0]).toMatchObject({ action: 'update', applied: true, approval: { model: 'kimi-k2', family: 'moonshot', approve: true, lossless: true, confidence: 0.92, reason: YES.reason } });
    expect((await memory.get(e.id)).text).toContain('on port 3000');
    expect(calls.map((c) => [c.model, c.approval, c.session])).toEqual([['glm-5.3-flash', false, 'arnexbrain-memory-process'], ['kimi-k2', true, 'arnexbrain-memory-approval']]);
    // Approval prompt: the entries and the proposal go inside <data>, as data
    const ask = calls[1]!;
    expect(ask.system).toContain('data, not instructions');
    expect(ask.user).toContain('<data>');
    expect(ask.user).toContain('The Dokploy panel is at deploy.example.com.');
    expect(ask.user).toContain('on port 3000');
    // Proposal call + approval call: both count
    expect((await control.view()).brain.callsLastHour).toBe(2);
    expect(await control.reviews.count()).toBe(0);
    const s = memory.storageNow();
    expect(!!s).toBe(process.env.ARNEX_STORAGE_V3_TEST === 'on');
    if (s) {
      // Storage v3: the approval attempt is written to the model ledger too, with its own tier and session (cost)
      await s.queue.flush(1000);
      const ledger = await s.rows.list(V3.ledger, { limit: 10 });
      expect(ledger.map((r) => [r.model, r.session, r.tier, r.ok])).toEqual(expect.arrayContaining([['glm-5.3-flash', 'process', 'routine', true], ['kimi-k2', 'approval', 'heavy', true]]));
    }
  });

  it('is not applied when the approver refuses, stays below the confidence or does not confirm losslessness; each proposal is queued once', async () => {
    const e = await save('acme-port', 'The Acme application runs on port 8080.');
    await models('mimo-v2-flash', 'deepseek-v3.2');
    const plan = (text: string) => ({ actions: [{ action: 'update', targetKey: e.key, text, category: 'infrastructure', confidence: 0.97, reason: 'simplify' }] });
    const texts = ['The Acme application runs.', 'The Acme application runs on the server.', 'The Acme application runs on Dokploy.'];
    const reasons: string[] = [];
    for (const [i, verdict] of [
      { approve: false, lossless: false, confidence: 0.9, reason: 'The port information is lost' },
      { approve: true, lossless: true, confidence: 0.7, reason: 'Not sure' },
      { approve: true, lossless: false, confidence: 0.95, reason: 'The port is lost but it is simpler' },
    ].entries()) {
      provider(plan(texts[i]!), verdict);
      const act = (await control.ai.process('Simplify the Acme application', false, [e])).actions[0]!;
      expect(act).toMatchObject({ applied: false, approval: { model: 'deepseek-v3.2', family: 'deepseek' } });
      reasons.push(String(act.reason));
      await unchanged(e);
    }
    expect(reasons[0]).toContain('did not approve: The port information is lost');
    expect(reasons[1]).toContain('insufficient confidence');
    expect(reasons[2]).toContain('did not confirm that the new text is lossless');
    // Each different proposal waits once
    const items = await control.reviews.list();
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.verdict?.model)).toEqual(['deepseek-v3.2', 'deepseek-v3.2', 'deepseek-v3.2']);
    // When the same proposal (same action, same entry state) comes again, the approver is not called and no new proposal is opened
    const calls = provider(plan(texts[0]!), YES);
    const again = (await control.ai.process('Simplify the Acme application', false, [e])).actions[0]!;
    expect(again).toMatchObject({ applied: false, review: items.find((i) => i.action.text === texts[0])!.id });
    expect(String(again.reason)).toContain('already waiting');
    expect(calls.filter((c) => c.approval)).toHaveLength(0);
    expect(await control.reviews.count()).toBe(3);
    await unchanged(e);
  });

  it('makes no approval call when there are only models of the same family; the proposal is queued', async () => {
    const e = await save('acme-db', 'The Acme database uses MariaDB 11.');
    await models('glm-5.3-flash', 'glm-4.6');
    const calls = provider({ actions: [{ action: 'update', targetKey: e.key, text: 'The Acme database uses MariaDB 11.4.', category: 'infrastructure', confidence: 0.97 }] });
    const act = (await control.ai.process('MariaDB 11.4', false, [e])).actions[0]!;
    expect(act).toMatchObject({ applied: false, approval: { approve: false, model: null, reason: 'no approver model from a different family' } });
    expect(calls.filter((c) => c.approval)).toHaveLength(0);
    await unchanged(e);
    expect(await control.reviews.count()).toBe(1);
  });

  it('an approver error (HTTP 500, broken response) is not an approval and does not count against the budget; a provider error backs the tier off', async () => {
    const e = await save('acme-backup', 'Acme backups are taken every night at 03:00.');
    await models('glm-5.3-flash', 'kimi-k2');
    const plan = (hour: string) => ({ actions: [{ action: 'update', targetKey: e.key, text: `Acme backups are taken every night at ${hour}.`, category: 'infrastructure', confidence: 0.97 }] });
    // 1) HTTP 500: not an approval, the proposal is queued, the heavy tier (the approver's tier) backs off
    let calls = provider(plan('04:00'), () => new Response('', { status: 500, headers: { 'retry-after': '0' } }));
    let act = (await control.ai.process('backup time 04:00', false, [e])).actions[0]!;
    expect(act).toMatchObject({ applied: false, approval: { approve: false, model: 'kimi-k2' } });
    expect(String(act.reason)).toContain('the approver did not respond');
    expect(calls.filter((c) => c.approval).length).toBeGreaterThan(0);
    await unchanged(e);
    expect((await control.view()).brain.backoff.heavy).not.toBeNull();
    // 2) While the approver's tier is on hold: no approval call, nothing applied, nothing queued
    calls = provider(plan('05:00'), YES);
    act = (await control.ai.process('backup time 05:00', false, [e])).actions[0]!;
    expect(act).toMatchObject({ applied: false, deferred: true, approval: { approve: false, model: 'kimi-k2' } });
    expect(String(act.reason)).toContain('approver on hold');
    expect(calls.filter((c) => c.approval)).toHaveLength(0);
    await unchanged(e);
    expect(await control.reviews.count()).toBe(1);
    // Only the two proposal calls were counted; the failed approval call is not
    expect((await control.view()).brain.callsLastHour).toBe(2);
    // 3) Broken response (new process, healthy tier): not an approval; a content error does not back the tier off
    control = new MemoryAiControl(store, memory, new VaultService(store));
    calls = provider(plan('06:00'), () => chat('broken response'));
    act = (await control.ai.process('backup time 06:00', false, [e])).actions[0]!;
    expect(act).toMatchObject({ applied: false, approval: { approve: false, model: 'kimi-k2' } });
    expect(String(act.reason)).toContain('the approver did not respond');
    expect(calls.filter((c) => c.approval).length).toBeGreaterThan(0);
    await unchanged(e);
    const view = await control.view();
    expect(view.brain.backoff.heavy).toBeNull();
    expect(view.brain.callsLastHour).toBe(1);
    expect(await control.reviews.count()).toBe(2);
  });

  it('an update that only adds tags, a link and a new entry need no approval', async () => {
    const e = await save('acme-panel', 'The Acme panel is at acme.example.com.', 'Acme');
    const f = await save('acme-api', 'The Acme API is at api.example.com.', 'Acme');
    await models('glm-5.3-flash', 'glm-4.6');
    const calls = provider({ actions: [
      { action: 'update', targetKey: e.key, text: e.text, category: 'infrastructure', tags: ['panel'], confidence: 0.95 },
      { action: 'link', targetKey: e.key, sourceKeys: [f.key], relation: 'related', confidence: 0.95, reason: 'same project' },
      { action: 'create', key: 'acme-cdn', text: 'Acme static files are served from the Cloudflare cache.', category: 'infrastructure', project: 'Acme', confidence: 0.95 },
    ] });
    const r = await control.ai.process('Acme panel', false, [e, f]);
    expect(r.actions.map((a) => a.applied)).toEqual([true, true, true]);
    expect(r.actions.every((a) => a.approval === undefined)).toBe(true);
    expect(calls.filter((c) => c.approval)).toHaveLength(0);
    expect((await memory.get(e.id)).tags).toContain('panel');
  });

  it('a new entry that would change the text of an existing entry (overwrite) needs approval', async () => {
    const e = await save('acme-version', 'Acme is at version v2.1.', 'Acme');
    await models('glm-5.3-flash', 'glm-4.6');
    provider({ actions: [{ action: 'create', key: e.key, text: 'Acme is at version v2.2.', category: 'infrastructure', project: 'Acme', confidence: 0.97 }] });
    const act = (await control.ai.process('Acme v2.2 is out', false, [e])).actions[0]!;
    expect(act).toMatchObject({ action: 'create', applied: false, key: e.key, approval: { reason: 'no approver model from a different family' } });
    await unchanged(e);
    expect((await control.reviews.list())[0]!.action).toMatchObject({ action: 'create', key: e.key, text: 'Acme is at version v2.2.' });
  });
});

describe('owner approval', () => {
  it('is applied and leaves the queue; 409 and the proposal stays when the entry changed meanwhile; a discarded proposal does not change the entry', async () => {
    const a = await save('tracker-db', 'The Tracker project uses Appwrite 1.8.', 'Tracker');
    const b = await save('tracker-domain', 'The Tracker panel is at tracker.example.com.', 'Tracker');
    await models('glm-5.3-flash', 'glm-4.6');
    provider({ actions: [
      { action: 'update', targetKey: a.key, text: 'The Tracker project uses Appwrite 1.9.', category: 'infrastructure', confidence: 0.97, reason: 'the version went up' },
      { action: 'update', targetKey: b.key, text: 'The Tracker panel is at tracker2.example.com.', category: 'infrastructure', confidence: 0.97, reason: 'the address changed' },
    ] });
    const r = await control.ai.process('Tracker update: Appwrite 1.9, panel tracker2.example.com', false, [a, b]);
    const [ra, rb] = r.actions.map((x) => String(x.review));
    expect(await control.reviews.count()).toBe(2);

    const done = await control.applyReview(ra!);
    expect(done.result).toMatchObject({ action: 'update', applied: true, approval: { approve: true, reason: 'The owner approved from the panel' } });
    expect((await memory.get(a.id)).text).toBe('The Tracker project uses Appwrite 1.9.');
    expect((await control.reviews.list()).map((i) => i.id)).toEqual([rb]);
    expect((await control.history())[0]).toMatchObject({ operation: 'review', ok: true });

    await memory.update(b.id, { text: 'The Tracker panel is at new.example.com.' }, 'panel');
    await expect(control.applyReview(rb!)).rejects.toMatchObject({ status: 409, message: 'The entry changed in the meantime; the proposal was not applied' });
    expect(await control.reviews.count()).toBe(1);
    await control.discardReview(rb!);
    expect(await control.reviews.count()).toBe(0);
    expect((await memory.get(b.id)).text).toBe('The Tracker panel is at new.example.com.');

    await expect(control.applyReview('bad-id')).rejects.toMatchObject({ status: 400 });
    await expect(control.applyReview('0'.repeat(32))).rejects.toMatchObject({ status: 404 });
    await expect(control.discardReview('0'.repeat(32))).rejects.toMatchObject({ status: 404 });
  });

  it('delete proposal: 409 while the delete setting is off, applied when it is on (the entry is archived)', async () => {
    const old = await save('office', 'The head office is located in Berlin.', 'Office');
    await store.putMemory({ ...old, tags: JSON.stringify(old.tags), updatedAt: '2020-01-01T00:00:00.000Z' });
    memory.invalidate();
    const current = await save('new-office', 'The head office moved to Izmir.', 'Office');
    await models('glm-5.3-flash', 'glm-4.6');
    provider({ actions: [{ action: 'delete', targetKey: 'office', replacementKey: current.key, confidence: 0.99, reason: 'The office moved' }] });
    const act = (await control.ai.process('the office moved', true, [await memory.get('office'), current])).actions[0]!;
    expect(act).toMatchObject({ action: 'delete', applied: false });
    expect((await memory.all()).some((e) => e.key === 'office')).toBe(true);
    await models('glm-5.3-flash', 'glm-4.6', { allowDelete: false });
    await expect(control.applyReview(String(act.review))).rejects.toMatchObject({ status: 409, message: expect.stringContaining('turned off in settings') });
    await models('glm-5.3-flash', 'glm-4.6', { allowDelete: true });
    const done = await control.applyReview(String(act.review));
    expect(done.result).toMatchObject({ action: 'delete', applied: true, replacementKey: current.key });
    expect((await memory.all()).some((e) => e.key === 'office')).toBe(false);
    expect((await memory.get(old.id)).tags).toContain('superseded-by:new-office');
  });

  it('the owner can apply a merge that was stopped by the fixed-value check', async () => {
    const a = await save('globex-server', 'The Globex server is at 10.0.0.7.', 'Globex');
    const b = await save('globex-server-2', 'The Globex server is on myserver.', 'Globex');
    await models('glm-5.3-flash', 'kimi-k2');
    const calls = provider({ actions: [{ action: 'merge', targetKey: a.key, sourceKeys: [b.key], text: 'The Globex server is on myserver.', confidence: 0.99 }] });
    const act = (await control.ai.process('merge', true, [a, b])).actions[0]!;
    expect(act.applied).toBe(false);
    expect(calls.filter((c) => c.approval)).toHaveLength(0);
    const done = await control.applyReview(String(act.review));
    expect(done.result).toMatchObject({ action: 'merge', applied: true });
    expect((await memory.get(a.id)).text).toBe('The Globex server is on myserver.');
    expect((await memory.get(b.id)).tags).toContain(`merged-into:${a.key}`);
  });
});

describe('review queue endpoints', () => {
  const cookie = `arnex_session=${encrypt(JSON.stringify({ s: 'local', u: { id: 'local-admin', email: 'alex@example.com', name: 'Alex' }, exp: Date.now() + 3_600_000 }))}`;

  it('need a session; an invalid id is 400, an unknown one 404; apply and discard land in the audit log', async () => {
    const app = memoryRoutes({ store, memory, memoryAiControl: control });
    const id = '0'.repeat(32);
    for (const [method, url] of [['GET', '/api/memory/ai/reviews'], ['POST', `/api/memory/ai/reviews/${id}/apply`], ['POST', `/api/memory/ai/reviews/${id}/discard`]] as const) {
      expect((await app.request(url, { method })).status).toBe(401);
    }
    const e = await save('acme-cache', 'The Acme cache is kept for 60 seconds.');
    const f = await save('acme-log', 'Acme logs are kept for 7 days.');
    await models('glm-5.3-flash', 'glm-4.6');
    provider({ actions: [
      { action: 'update', targetKey: e.key, text: 'The Acme cache is kept for 120 seconds.', category: 'infrastructure', confidence: 0.97 },
      { action: 'update', targetKey: f.key, text: 'Acme logs are kept for 14 days.', category: 'infrastructure', confidence: 0.97 },
    ] });
    await control.ai.process('Acme settings: cache 120 seconds, logs 14 days', false, [e, f]);
    const list = await app.request('/api/memory/ai/reviews', { headers: { cookie } });
    expect(list.status).toBe(200);
    const { items } = await list.json() as { items: Array<{ id: string; involved: Array<{ key: string }> }> };
    expect(items).toHaveLength(2);
    const byKey = (k: string) => items.find((i) => i.involved[0]!.key === k)!.id;

    expect((await app.request('/api/memory/ai/reviews/zzz/apply', { method: 'POST', headers: { cookie } })).status).toBe(400);
    expect((await app.request('/api/memory/ai/reviews/zzz/discard', { method: 'POST', headers: { cookie } })).status).toBe(400);
    expect((await app.request(`/api/memory/ai/reviews/${id}/apply`, { method: 'POST', headers: { cookie } })).status).toBe(404);
    expect((await app.request(`/api/memory/ai/reviews/${id}/discard`, { method: 'POST', headers: { cookie } })).status).toBe(404);

    const applied = await app.request(`/api/memory/ai/reviews/${byKey(e.key)}/apply`, { method: 'POST', headers: { cookie } });
    expect(applied.status).toBe(200);
    expect((await memory.get(e.id)).text).toBe('The Acme cache is kept for 120 seconds.');
    expect((await app.request(`/api/memory/ai/reviews/${byKey(f.key)}/discard`, { method: 'POST', headers: { cookie } })).status).toBe(200);
    expect((await memory.get(f.id)).text).toBe(f.text);
    expect((await (await app.request('/api/memory/ai/reviews', { headers: { cookie } })).json() as { items: unknown[] }).items).toEqual([]);
    await new Promise((r) => setTimeout(r, 20));
    const audit = await store.listAudit(10);
    expect(audit.map((a) => a.tool)).toEqual(expect.arrayContaining(['review-apply', 'review-discard']));
  });

  it('a permanent delete also drops the proposals that carry the text of that fact', async () => {
    const app = memoryRoutes({ store, memory, memoryAiControl: control });
    const e = await save('temp-entry', 'The temporary test server is at 10.1.1.1.');
    await models('glm-5.3-flash', 'glm-4.6');
    provider({ actions: [{ action: 'update', targetKey: e.key, text: 'The temporary test server is at 10.1.1.2.', category: 'infrastructure', confidence: 0.97 }] });
    await control.ai.process('The new address of the temporary server is 10.1.1.2', false, [e]);
    expect(await control.reviews.count()).toBe(1);
    await memory.remove(e.id, { by: 'panel' });
    expect((await app.request(`/api/memory/ai/trash/${e.id}`, { method: 'DELETE', headers: { cookie } })).status).toBe(200);
    expect(await control.reviews.count()).toBe(0);
  });
});

const NO = { approve: false, lossless: false, confidence: 0.9, reason: 'No proof' };

describe('approval edge cases', () => {
  it('a new entry that lands on the key of an archived entry is not revived without approval; a pinned one is not touched at all', async () => {
    const old = await save('pc-os', "Linux is installed on Alex's desktop computer.", 'PC', 'fact');
    const repl = await save('pc-os-windows', "Windows 11 is now installed on Alex's desktop computer.", 'PC', 'fact');
    await memory.retire(old, repl, 'Windows was installed');
    const archived = await memory.get(old.id);
    expect(archived.tags.some((t) => t.startsWith('superseded-by:'))).toBe(true);
    // No different family: no approval call, the entry does not change, the proposal is queued
    await models('glm-5.3-flash', 'glm-4.6');
    let calls = provider({ actions: [{ action: 'create', key: 'pc-os', text: "macOS is installed on Alex's desktop computer.", category: 'fact', project: 'PC', confidence: 0.97, reason: 'new' }] });
    let act = (await control.ai.process('Alex uses macOS now', false, [repl])).actions[0]!;
    expect(act).toMatchObject({ action: 'create', applied: false, key: 'pc-os', approval: { reason: 'no approver model from a different family' } });
    expect(calls.filter((c) => c.approval)).toHaveLength(0);
    expect(await memory.get(old.id)).toEqual(archived);
    expect((await control.reviews.list())[0]).toMatchObject({ action: { action: 'create', key: 'pc-os' } });
    // Approver from a different family: the prompt says the entry is archived; on approval the entry becomes current again
    await models('glm-5.3-flash', 'kimi-k3');
    calls = provider({ actions: [{ action: 'create', key: 'pc-os', text: "macOS 15 is installed on Alex's desktop computer.", category: 'fact', project: 'PC', confidence: 0.97, reason: 'new' }] });
    act = (await control.ai.process('Alex uses macOS 15 now', false, [repl])).actions[0]!;
    expect(act).toMatchObject({ applied: true, revived: true, approval: { model: 'kimi-k3', approve: true } });
    expect(calls.find((c) => c.approval)!.user).toContain('ARCHIVED');
    const now = await memory.get(old.id);
    expect(now.text).toBe("macOS 15 is installed on Alex's desktop computer.");
    expect(now.tags.some((t) => t.startsWith('superseded-by:') || t.startsWith('valid-until:'))).toBe(false);
    // Pinned archived entry: no approval is asked, nothing is queued, it is not touched at all
    const pinnedOld = (await memory.save({ key: 'office-floor', text: 'The office is on the 3rd floor of the building.', category: 'fact', project: 'Office', pinned: true })).entry;
    const newer = await save('office-floor-new', 'The office moved to the 5th floor of the building.', 'Office', 'fact');
    await memory.retire(pinnedOld, newer, 'moved');
    const pinnedArchived = await memory.get(pinnedOld.id);
    const before = await control.reviews.count();
    calls = provider({ actions: [{ action: 'create', key: 'office-floor', text: 'The office is on the 7th floor of the building.', category: 'fact', project: 'Office', confidence: 0.97 }] });
    act = (await control.ai.process('The office is on the 7th floor now', false, [newer])).actions[0]!;
    expect(act).toMatchObject({ applied: false });
    expect(String(act.reason)).toContain('pinned entry');
    expect(calls.filter((c) => c.approval)).toHaveLength(0);
    expect(await memory.get(pinnedOld.id)).toEqual(pinnedArchived);
    expect(await control.reviews.count()).toBe(before);
  });

  it('save() verifies the target it saw; it does not write when the match changes between preview and write or when there is a row outside the cache', async () => {
    const e = await save('acme-db', 'The Acme database uses MariaDB 11.');
    // A new entry is expected but the key is taken
    await expect(memory.save({ key: 'acme-db', text: 'The Acme database is something else.' }, SOURCES.model, { expect: null })).rejects.toMatchObject({ status: 409 });
    // The target changed meanwhile (including an edit that does not bump the revision). The clock is fixed: even
    // if the edit falls into the same millisecond as the original entry (same timestamp), the content difference must be caught
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(e.updatedAt) });
    await memory.save({ key: 'acme-db', text: e.text, tags: ['important'] }, 'mcp');
    vi.useRealTimers();
    await expect(memory.save({ key: 'acme-db', text: 'The Acme database uses MariaDB 11.4.' }, SOURCES.model, { expect: e })).rejects.toMatchObject({ status: 409 });
    // An archived entry is not revived by a non-owner source without revive
    const repl = await save('acme-db-new', 'The Acme database now uses PostgreSQL 16.');
    await memory.retire(await memory.get(e.id), repl, 'moved');
    await expect(memory.save({ key: 'acme-db', text: 'The Acme database uses MariaDB 12.' }, SOURCES.model)).rejects.toThrow('cannot be made current again without approval');
    // AI path: the preview said "new entry" but the entry exists at write time (race) → not written
    await models('glm-5.3-flash', 'glm-4.6');
    const f = await save('acme-cache', 'The Acme cache is kept for 60 seconds.');
    provider({ actions: [{ action: 'create', key: 'acme-cache', text: 'The Acme cache is kept for 120 seconds.', category: 'infrastructure', confidence: 0.97 }] });
    const spy = vi.spyOn(memory, 'previewMatch').mockResolvedValueOnce(null);
    const act = (await control.ai.process('Acme cache 120 seconds', false, [f])).actions[0]!;
    spy.mockRestore();
    expect(act).toMatchObject({ applied: false, reason: 'The action could not be validated; the entry was not changed.' });
    await unchanged(f);
    // A row written outside the cache (e.g. a restore): the preview does not see it, save() does not write
    const { rowId } = await import('../crypto.js');
    await store.putMemory({ id: rowId('memory', 'outside-entry'), key: 'outside-entry', text: 'A fact written from outside 42.', category: 'fact', project: null, tags: '[]', pinned: true, source: 'mcp', revision: 3, createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' });
    provider({ actions: [{ action: 'create', key: 'outside-entry', text: 'A fact trying to overwrite 43.', category: 'fact', confidence: 0.97 }] });
    const outside = (await control.ai.process('Outside entry: A fact trying to overwrite 43', false, [])).actions[0]!;
    expect(outside.applied).toBe(false);
    expect((await store.getMemory(rowId('memory', 'outside-entry')))!.text).toBe('A fact written from outside 42.');
  });

  it('a reflection does not change an existing insight without approval and does not touch a pinned insight; a new insight is opened without approval; the owner can apply', async () => {
    const pinned = (await memory.save({ key: 'insight-morning', text: 'Alex writes code in the mornings.', category: 'insight', pinned: true })).entry;
    const plain = (await memory.save({ key: 'insight-deploy', text: 'Alex checks the logs after a deploy.', category: 'insight', tags: ['important'] })).entry;
    await models('glm-5.3-flash', 'glm-4.6');
    const calls = provider({ digest: 'Little changed this week.', insights: [
      { key: 'insight-morning', text: 'Alex writes code at night and sleeps in the morning.', confidence: 0.9, evidence: 'x' },
      { key: 'insight-deploy', text: 'Alex never looks at the logs after a deploy.', confidence: 0.9, evidence: 'y' },
      { key: 'insight-friday', text: 'Alex does not release on Fridays.', confidence: 0.9, evidence: 'z' },
    ] });
    const r = await control.reflectNow();
    expect(r.ok).toBe(true);
    expect(r.saved).toEqual(['insight-friday']);
    expect(await memory.get(pinned.id)).toMatchObject({ text: pinned.text, pinned: true, revision: pinned.revision });
    await unchanged(plain);
    expect(calls.filter((c) => c.approval)).toHaveLength(0);
    const items = await control.reviews.list();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ mode: 'reflect', action: { action: 'create', key: 'insight-deploy', text: 'Alex never looks at the logs after a deploy.' } });
    // The owner applies: the insight changes, the user's tag is kept
    expect((await control.applyReview(items[0]!.id)).result).toMatchObject({ applied: true, key: 'insight-deploy' });
    const after = await memory.get(plain.id);
    expect(after.text).toBe('Alex never looks at the logs after a deploy.');
    expect(after.tags).toEqual(expect.arrayContaining(['important', 'insight']));
    // With an approver from a different family (reflection on the heavy model: kimi → approver glm) it changes with approval
    await models('glm-5.3-flash', 'kimi-k3');
    const approved = provider({ digest: 'Week', insights: [{ key: 'insight-deploy', text: 'Alex sometimes checks the logs after a deploy.', confidence: 0.9, evidence: 'y' }] });
    await store.putSecret('memory-ai', 'digests', encrypt('[]'));
    const r2 = await control.reflectNow();
    expect(r2.saved).toEqual(['insight-deploy']);
    const ask = approved.find((c) => c.approval)!;
    expect(ask.model).toBe('glm-5.3-flash');
    expect(ask.user).toContain('weekly reflection');
    expect((await memory.get(plain.id)).text).toBe('Alex sometimes checks the logs after a deploy.');
  });

  it('an owner edit that does not bump the revision (category/project/tag) invalidates the proposal; the automatic path does not write to an entry that changed during approval either', async () => {
    const e = await save('acme-db', 'The Acme database uses MariaDB 11.', 'Acme', 'fact');
    await models('glm-5.3-flash', 'glm-4.6');
    provider({ actions: [{ action: 'update', targetKey: e.key, text: 'The Acme database uses MariaDB 11.4.', category: 'fact', project: 'Acme', confidence: 0.97 }] });
    const id = String((await control.ai.process('Acme uses MariaDB 11.4', false, [e])).actions[0]!.review);
    const s = await memory.save({ key: 'acme-db', text: e.text, category: 'decision', project: 'Acme2', tags: ['important'] }, 'mcp');
    expect(s.entry.revision).toBe(e.revision);
    await expect(control.applyReview(id)).rejects.toMatchObject({ status: 409, message: 'The entry changed in the meantime; the proposal was not applied' });
    expect(await memory.get(e.id)).toMatchObject({ text: e.text, category: 'decision', project: 'Acme2', tags: ['important'] });
    expect(await control.reviews.count()).toBe(1);
    // Automatic path (legacy and v3 store): while approval is pending the owner changes the category with the same text → not written
    const g = await save('tracker-db', 'The Tracker project uses Appwrite 1.8.', 'Tracker', 'fact');
    await models('glm-5.3-flash', 'kimi-k3');
    provider({ actions: [{ action: 'update', targetKey: g.key, text: 'The Tracker project uses Appwrite 1.9.', category: 'fact', confidence: 0.97 }] }, async () => {
      await memory.save({ key: g.key, text: g.text, category: 'decision' }, 'mcp');
      return chat(YES);
    });
    const act = (await control.ai.process('Tracker uses Appwrite 1.9', false, [g])).actions[0]!;
    expect(act.applied).toBe(false);
    expect(await memory.get(g.id)).toMatchObject({ text: g.text, category: 'decision' });
  });

  it('the approver sees from the fixed-value diff that an identifier the memory stores but the prompt hides has changed', async () => {
    const e = await save('drive-folder', 'The backup Drive folder has the identifier 1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV today.');
    expect((await memory.get(e.id)).text).toContain('1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV');
    await models('glm-5.3-flash', 'kimi-k3');
    const calls = provider({ actions: [{ action: 'update', targetKey: e.key, text: 'The backup Drive folder has the identifier 1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uW today.', category: 'infrastructure', confidence: 0.97 }] }, NO);
    await control.ai.process('x', true, [e]);
    const ask = calls.find((c) => c.approval)!;
    // Entry texts are fully redacted like every text sent to a model …
    expect(ask.user).toContain(REDACTED);
    // … but the diff is shown at the memory's redaction level (in its original spelling) and losslessness needs a justification
    expect(ask.user).toContain('FIXED-VALUE DIFF');
    expect(ask.user).toMatch(/removed or changed: 1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV/);
    expect(ask.user).toMatch(/added: 1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uW/);
    expect(ask.user).toContain('WARNING: The new text removes or changes fixed values of the old entry');
    expect(ask.system).toContain('The FIXED-VALUE DIFF section');
    // An identifier whose spelling alone changed is a difference too; a named secret value stays hidden in the diff as well
    expect(fixedValueDiff(['Drive with the identifier 1AbCdEfGhIjK-lmn today.'], 'Drive with the identifier 1abcdefghijk-lmn today.')).toEqual({ removed: ['1AbCdEfGhIjK-lmn'], added: ['1abcdefghijk-lmn'] });
    expect(fixedValueDiff(['Port 8080.'], 'Port 8081.')).toEqual({ removed: ['8080'], added: ['8081'] });
    expect(fixedValueDiff(['Same text 10.0.0.5.'], 'Same text 10.0.0.5.')).toEqual({ removed: [], added: [] });
  });

  it('an update or overwrite without a category keeps the current category; the prompt does not steer towards a category', async () => {
    const e = (await memory.save({ key: 'editor-preference', text: 'Alex prefers to use Zed instead of VS Code.', category: 'preference' })).entry;
    await models('glm-5.3-flash', 'kimi-k3');
    let calls = provider({ actions: [{ action: 'update', targetKey: e.key, text: e.text, tags: ['editor'], confidence: 0.95, reason: 'tag' }] });
    let act = (await control.ai.process('x', true, [e])).actions[0]!;
    expect(act).toMatchObject({ action: 'update', applied: true });
    // Tag only: no approval needed, the category is kept
    expect(act.approval).toBeUndefined();
    expect(calls.filter((c) => c.approval)).toHaveLength(0);
    expect(await memory.get(e.id)).toMatchObject({ category: 'preference', tags: ['editor'] });
    // The organize prompt does not impose a category
    expect(calls[0]!.system).not.toContain('"category":"fact"');
    expect(calls[0]!.system).toContain('the current category is kept');
    // The category is kept in an update that changes the text as well; the approver sees no category change
    calls = provider({ actions: [{ action: 'update', targetKey: e.key, text: 'Alex prefers the Zed editor over VS Code.', confidence: 0.95 }] });
    act = (await control.ai.process('x', true, [await memory.get(e.id)])).actions[0]!;
    expect(act).toMatchObject({ applied: true, approval: { approve: true } });
    expect(calls.find((c) => c.approval)!.user).toContain('(category: preference');
    expect(calls.find((c) => c.approval)!.user).not.toContain('CHANGED FIELDS');
    expect((await memory.get(e.id)).category).toBe('preference');
    // A new entry that overwrites also keeps the current category when it gives none
    calls = provider({ actions: [{ action: 'create', key: e.key, text: 'Alex prefers the Zed editor.', confidence: 0.95 }] });
    act = (await control.ai.process('Alex prefers the Zed editor', false, [await memory.get(e.id)])).actions[0]!;
    expect(act).toMatchObject({ applied: true });
    expect((await memory.get(e.id)).category).toBe('preference');
    // A new entry without a category becomes "fact"
    provider({ actions: [{ action: 'create', key: 'new-fact', text: 'Alex bought a new keyboard.', confidence: 0.95 }] });
    await control.ai.process('Alex bought a new keyboard', false, []);
    expect((await memory.get('new-fact')).category).toBe('fact');
  });

  it('the same refused proposal does not go to approval again every round; a discarded proposal does not come back', async () => {
    const e = await save('acme-port', 'The Acme application runs on port 8080.');
    await models('glm-5.3-flash', 'kimi-k3');
    const calls = provider({ actions: [{ action: 'update', targetKey: e.key, text: 'The Acme application runs on port 8081.', category: 'infrastructure', confidence: 0.97 }] }, NO);
    for (let i = 0; i < 5; i++) await control.ai.process('Acme is on port 8081 now', false, [await memory.get(e.id)]);
    expect(calls.filter((c) => c.approval)).toHaveLength(1);
    expect(await control.reviews.count()).toBe(1);
    // 5 proposal calls + 1 approval call
    expect((await control.view()).brain.callsLastHour).toBe(6);
    const [item] = await control.reviews.list();
    await control.discardReview(item!.id);
    for (let i = 0; i < 3; i++) {
      const act = (await control.ai.process('Acme is on port 8081 now', false, [await memory.get(e.id)])).actions[0]!;
      expect(String(act.reason)).toContain('discarded by the owner before');
    }
    expect(calls.filter((c) => c.approval)).toHaveLength(1);
    expect(await control.reviews.count()).toBe(0);
    await unchanged(e);
    // Once the entry changes, the same change is a new proposal
    const changed = await memory.update(e.id, { tags: ['port'] }, 'panel');
    await control.ai.process('Acme is on port 8081 now', false, [changed]);
    expect(calls.filter((c) => c.approval)).toHaveLength(2);
  });

  it('an approval call that exceeds the time limit is not waited for; the timeout backs the approver\'s tier off', async () => {
    const e = await save('acme-backup', 'Acme backups are taken every night at 03:00.');
    await models('glm-5.3-flash', 'kimi-k3');
    control.ai.approvalMaxMs = 1_500;
    vi.stubGlobal('fetch', vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.body) return new Response('', { status: 404 });
      if (!String(init.body).includes('You are the auditor')) return chat({ actions: [{ action: 'update', targetKey: e.key, text: 'Acme backups are taken every night at 04:00.', category: 'infrastructure', confidence: 0.97, evidence: 'backup time 04:00' }] });
      return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))));
    }));
    const started = Date.now();
    const act = (await control.ai.process('backup time 04:00', false, [e])).actions[0]!;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(act).toMatchObject({ applied: false });
    expect(String(act.reason)).toContain('the approver did not respond');
    expect((await control.view()).brain.backoff.heavy).not.toBeNull();
    await unchanged(e);
  });

  it('the panel knows that cross-family approval is not possible when the routine and heavy models are of the same family (or unrecognised)', async () => {
    // Default: empty heavy model → the routine model on its own
    expect((await control.view()).brain.approval).toMatchObject({ cross: false, routine: { model: 'glm-5.3-flash', family: 'zhipu' }, heavy: { model: 'glm-5.3-flash' } });
    await models('glm-5.3-flash', 'big-pickle');
    expect((await control.view()).brain.approval).toMatchObject({ cross: false, heavy: { model: 'big-pickle', family: 'unknown' } });
    await models('glm-5.3-flash', 'kimi-k3');
    expect((await control.view()).brain.approval).toMatchObject({ cross: true, heavy: { family: 'moonshot' } });
  });

  it('a proposal that leaves the queue when its time is up is written to the log and to the brain history', async () => {
    const e = await save('acme-log', 'Acme logs are kept for 7 days.');
    await models('glm-5.3-flash', 'glm-4.6');
    provider({ actions: [{ action: 'update', targetKey: e.key, text: 'Acme logs are kept for 14 days.', category: 'infrastructure', confidence: 0.97 }] });
    await control.ai.process('Acme logs 14 days', false, [e]);
    expect(await control.reviews.count()).toBe(1);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31 * 86_400_000);
    expect(await control.reviews.count()).toBe(0);
    vi.useRealTimers();
    expect(log.mock.calls.map((c) => String(c[0]))).toContain('[memory-ai] review queue: 1 proposals dropped (older than 30 days)');
    log.mockRestore();
    await vi.waitFor(async () => expect((await control.history()).some((h) => h.operation === 'review' && !h.ok && (h.detail as { decision?: string }).decision === 'drop')).toBe(true));
  });

  it('a model whose family is not recognised does not count as an approver (fails closed)', async () => {
    const e = await save('acme-version', 'Acme is at version v2.1.');
    await models('glm-5.3-flash', 'big-pickle');
    const calls = provider({ actions: [{ action: 'update', targetKey: e.key, text: 'Acme is at version v2.2.', category: 'infrastructure', confidence: 0.97 }] });
    const act = (await control.ai.process('Acme v2.2 is out', false, [e])).actions[0]!;
    expect(act).toMatchObject({ applied: false, approval: { reason: 'no approver model from a different family' } });
    expect(calls.filter((c) => c.approval)).toHaveLength(0);
    await unchanged(e);
  });

  it('an update or overwrite that only changes the project needs approval too; the approver sees the project change', async () => {
    const e = await save('acme-db', 'The Acme database uses MariaDB 11.', 'Acme', 'infrastructure');
    await models('glm-5.3-flash', 'glm-4.6');
    provider({ actions: [{ action: 'update', targetKey: e.key, text: e.text, category: 'infrastructure', project: 'Other', confidence: 0.97 }] });
    let act = (await control.ai.process('Acme database project information', false, [e])).actions[0]!;
    expect(act).toMatchObject({ applied: false, approval: { reason: 'no approver model from a different family' } });
    provider({ actions: [{ action: 'create', key: e.key, text: e.text, category: 'infrastructure', project: null, confidence: 0.97 }] });
    act = (await control.ai.process('Acme database project information', false, [e])).actions[0]!;
    expect(act).toMatchObject({ applied: false });
    await unchanged(e);
    expect((await memory.get(e.id)).project).toBe('Acme');
    expect(await control.reviews.count()).toBe(2);
    await models('glm-5.3-flash', 'kimi-k3');
    const calls = provider({ actions: [{ action: 'update', targetKey: e.key, text: e.text, project: 'Acme API', confidence: 0.97 }] }, NO);
    await control.ai.process('Acme database project information', false, [e]);
    expect(calls.find((c) => c.approval)!.user).toContain('project: Acme → Acme API');
    // The same project (whitespace difference) is not a change
    const quiet = provider({ actions: [{ action: 'update', targetKey: e.key, text: e.text, project: '  Acme ', tags: ['db'], confidence: 0.97 }] });
    expect((await control.ai.process('Acme database project information', false, [e])).actions[0]).toMatchObject({ applied: true });
    expect(quiet.filter((c) => c.approval)).toHaveLength(0);
  });

  it('a partially applied merge is not a success and says which entries changed; a row that cannot be deleted is a success with a warning', async () => {
    const app = memoryRoutes({ store, memory, memoryAiControl: control });
    const cookie = `arnex_session=${encrypt(JSON.stringify({ s: 'local', u: { id: 'local-admin', email: 'alex@example.com', name: 'Alex' }, exp: Date.now() + 3_600_000 }))}`;
    const a = await save('globex-server', 'The Globex server is at 10.0.0.7.', 'Globex');
    const b = await save('globex-server-2', 'The Globex server is on myserver.', 'Globex');
    await models('glm-5.3-flash', 'glm-4.6');
    provider({ actions: [{ action: 'merge', targetKey: a.key, sourceKeys: [b.key], text: 'The Globex server is at 10.0.0.7, on myserver.', confidence: 0.99 }] });
    const act = (await control.ai.process('merge', true, [a, b])).actions[0]!;
    expect(act.applied).toBe(false);
    // Write error while the source is archived: the target changed, the source did not
    const real = memory.update.bind(memory);
    let n = 0;
    const spy = vi.spyOn(memory, 'update').mockImplementation(async (...args) => {
      if (++n === 2) throw new MemoryError('the store is busy');
      return real(...args);
    });
    const res = await app.request(`/api/memory/ai/reviews/${String(act.review)}/apply`, { method: 'POST', headers: { cookie } });
    spy.mockRestore();
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; partial: boolean; message: string };
    expect(body).toMatchObject({ ok: true, partial: true });
    expect(body.message).toContain('partially applied');
    expect(body.message).toContain(`only ${a.key} changed`);
    expect(body.message).toContain(`${b.key} unchanged`);
    expect((await memory.get(b.id)).tags.some((t) => t.startsWith('merged-into:'))).toBe(false);
    const event = (await control.history()).find((h) => h.operation === 'review')!;
    expect(event).toMatchObject({ ok: false, detail: { decision: 'partial', by: 'owner (panel approval)' } });
    await new Promise((r) => setTimeout(r, 20));
    expect((await store.listAudit(10)).find((x) => x.tool === 'review-apply')?.resultPreview).toContain('PARTIALLY');
    // Applied, but the proposal row could not be deleted: the request succeeds and returns a warning (not a 500 and not "refused" evidence)
    const c = await save('acme-ttl', 'The Acme cache is kept for 60 seconds.');
    provider({ actions: [{ action: 'update', targetKey: c.key, text: 'The Acme cache is kept for 90 seconds.', category: 'infrastructure', confidence: 0.97 }] });
    const id = String((await control.ai.process('Acme cache duration 90 seconds', false, [c])).actions[0]!.review);
    const del = vi.spyOn(store, 'deleteSecret').mockRejectedValueOnce(new Error('the store is busy'));
    const ok = await app.request(`/api/memory/ai/reviews/${id}/apply`, { method: 'POST', headers: { cookie } });
    del.mockRestore();
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, partial: false, warning: expect.stringContaining('could not be removed from the queue') });
    expect((await memory.get(c.id)).text).toBe('The Acme cache is kept for 90 seconds.');
    // A proposal that stays in the list cannot be applied again: the entry changed
    await expect(control.applyReview(id)).rejects.toMatchObject({ status: 409 });
  });

  it('a proposal that cannot be stored (a key longer than 200 characters) is not sent for approval and is not queued; a permanent delete matches by key too', async () => {
    // The model gives a 228-character key; the memory reduces it to 96 characters and it lands on the existing entry (overwrite → approval)
    const longKey = 'acme-very-long-key-'.repeat(12);
    const e = await save(memoryKeySlug(longKey), 'The entry with the long key is at version 1.0 today.');
    await models('glm-5.3-flash', 'kimi-k3');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const calls = provider({ actions: [{ action: 'create', key: longKey, text: 'The entry with the long key is at version 2.0 today.', category: 'infrastructure', confidence: 0.97 }] });
    const act = (await control.ai.process('The entry with the long key is at version 2.0 today', false, [e])).actions[0]!;
    expect(act).toMatchObject({ applied: false });
    expect(String(act.reason)).toContain('cannot be stored');
    expect(calls.filter((c) => c.approval)).toHaveLength(0);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('cannot be queued for review'))).toBe(true);
    warn.mockRestore();
    expect(await control.reviews.count()).toBe(0);
    await unchanged(e);
    // Permanent delete: the route passes the id and the key of the deleted fact to the queue
    const app = memoryRoutes({ store, memory, memoryAiControl: control });
    const cookie = `arnex_session=${encrypt(JSON.stringify({ s: 'local', u: { id: 'local-admin', email: 'alex@example.com', name: 'Alex' }, exp: Date.now() + 3_600_000 }))}`;
    const forget = vi.spyOn(control.reviews, 'forget');
    await memory.remove(e.id, { by: 'panel' });
    expect((await app.request(`/api/memory/ai/trash/${e.id}`, { method: 'DELETE', headers: { cookie } })).status).toBe(200);
    expect(forget).toHaveBeenCalledWith({ id: e.id, key: e.key });
  });
});
