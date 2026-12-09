import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import type { Store } from '../store/types.js';
import { VaultService } from '../vault/service.js';
import { MemoryService } from './service.js';
import { MemoryAiService, canonicalForGrounding, fixedValueDiff, fixedValues, groundFact, missingFixedValues, normalizeQuote } from './ai.js';
import { MemoryAiControl } from './control.js';
import { PROCESS_CACHE_LIMIT, PROCESS_CACHE_TTL_MS, ProcessCache, inputHash, summarize } from './process-cache.js';
import { rmTemp } from '../test/tmp.js';

/**
 * Evidence-based extraction. In process and in the activity journal every create/update must carry a
 * verbatim quote from the text the model saw; the fixed values of the fact must be in the quote (for an
 * update also in today's text of the entry). Organize is not affected. When the same text arrives again
 * within 7 days the model is not called.
 */
let dir: string, store: SqliteStore, memory: MemoryService, vault: VaultService;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-grounding-'));
  store = new SqliteStore(path.join(dir, 'store.db'));
  await store.init();
  memory = new MemoryService(store);
  vault = new VaultService(store);
  await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'test-private-value' } });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); rmTemp(dir); });

const chat = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }));
const settings = async () => ({ enabled: true, automatic: true, intervalMinutes: 60, confidence: 0.72, allowDelete: true, autoLink: true, vaultId: '', baseUrl: 'https://opencode.ai/zen/go/v1', model: 'glm-5.3-flash', heavyModel: 'kimi-k2' });

/** Fake provider: answers the proposal prompt with `plan` and the auditor prompt with `verdict` (approval by default); the prompt of every call is recorded */
function provider(plan: unknown, verdict: unknown = { approve: true, lossless: true, confidence: 0.95, reason: 'Clear proof' }) {
  const calls: Array<{ approval: boolean; system: string; user: string }> = [];
  const fetcher = (async (_u: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
    const system = body.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const approval = system.includes('You are the auditor');
    calls.push({ approval, system, user: body.messages.at(-1)!.content });
    return chat(approval ? verdict : plan);
  }) as typeof fetch;
  return { calls, fetcher };
}
const ai = (fetcher: typeof fetch) => new MemoryAiService(memory, vault, fetcher, settings as never);

const INPUT = 'Yesterday Alex moved the Acme project to port 8081; the server now runs at 10.0.0.5.';

describe('evidence quote', () => {
  it('normalisation: NFC, Turkish folding, typographic quotes, whitespace and surrounding punctuation', () => {
    const source = normalizeQuote('İSTANBUL sunucusu “Acme”   8081\nportunda çalışır.', false);
    expect(source.includes(normalizeQuote('"istanbul SUNUCUSU “Acme” 8081 portunda"'))).toBe(true);
    expect(normalizeQuote('  «Acme on port 8081.»  ')).toBe('acme on port 8081');
    // A letter written in decomposed form (NFD) counts as the same
    expect(normalizeQuote('çalışır'.normalize('NFD'))).toBe(normalizeQuote('çalışır'));
  });

  it('groundFact: a short, missing or absent quote and a fixed value that is not in the quote are ungrounded', () => {
    const source = normalizeQuote(INPUT, false);
    expect(groundFact('Acme runs on port 8081.', 'moved the Acme project to port 8081', source)).toMatchObject({ ok: true, quote: 'moved the Acme project to port 8081' });
    expect(groundFact('Acme runs on port 8081.', undefined, source)).toMatchObject({ ok: false, reason: 'no evidence quote' });
    // A quote shorter than 12 characters does not count (12 characters do)
    expect(groundFact('Acme runs on port 8081.', 'port 8081', source)).toMatchObject({ ok: false, reason: expect.stringContaining('too short') });
    expect(groundFact('Acme runs on port 8081.', 'to port 8081', source)).toMatchObject({ ok: true });
    expect(groundFact('Acme runs on port 8081.', 'Acme runs on port 8081', source)).toMatchObject({ ok: false, reason: 'the evidence quote is not in the text' });
    expect(groundFact('Acme is on port 8082, on the 10.0.0.9 server.', 'moved the Acme project to port 8081', source)).toMatchObject({ ok: false, missing: ['8082', '10.0.0.9'] });
    // For an update the values in today's text of the entry are grounds too
    expect(groundFact('Acme is on the 10.0.0.7 server, on port 8081.', 'moved the Acme project to port 8081', source, 'Acme is on the 10.0.0.7 server.')).toMatchObject({ ok: true });
  });
});

describe('process: evidence-based extraction', () => {
  it('writes a new fact whose quote is in the text and whose fixed values are in the quote; the quote goes into the result', async () => {
    const { fetcher, calls } = provider({ actions: [{ action: 'create', key: 'acme-port', text: 'Acme runs on port 8081, on the 10.0.0.5 server.', category: 'infrastructure', evidence: 'moved the Acme project to port 8081; the server now runs at 10.0.0.5', confidence: 0.95 }] });
    const r = await ai(fetcher).process(INPUT);
    expect(r).toMatchObject({ mode: 'ai', ungrounded: 0 });
    expect(r.actions[0]).toMatchObject({ action: 'create', applied: true, key: 'acme-port', evidence: 'moved the Acme project to port 8081; the server now runs at 10.0.0.5' });
    expect((await memory.get('acme-port')).text).toContain('8081');
    // The prompt makes the quote mandatory
    expect(calls[0]!.system).toContain('must include evidence');
    expect(calls[0]!.system).toContain('"evidence"');
  });

  it('does not write a fact with a made-up number and IP that are not in the quote; the reason names the missing values and it is counted', async () => {
    const { fetcher, calls } = provider({ actions: [
      { action: 'create', key: 'acme-port', text: 'Acme runs on port 8082, on the 10.0.0.9 server.', category: 'infrastructure', evidence: 'moved the Acme project to port 8081; the server now runs at 10.0.0.5', confidence: 0.95 },
      { action: 'create', key: 'acme-move', text: 'Alex moved the Acme project to a new port.', category: 'fact', evidence: 'Yesterday Alex moved the Acme project to port 8081', confidence: 0.95 },
    ] });
    const r = await ai(fetcher).process(INPUT);
    expect(r.ungrounded).toBe(1);
    expect(r.actions[0]).toMatchObject({ action: 'create', applied: false, ungrounded: true, missing: ['8082', '10.0.0.9'] });
    expect(String(r.actions[0]!.reason)).toMatch(/^ungrounded fact: 8082, 10\.0\.0\.9 not in the evidence quote; the fact was not written\.$/);
    await expect(memory.get('acme-port')).rejects.toThrow();
    // The grounded one is written in the same round
    expect(r.actions[1]).toMatchObject({ applied: true, key: 'acme-move' });
    expect(calls.filter((c) => c.approval)).toHaveLength(0);
  });

  it('does not write when the quote is not in the text, is absent, or is shorter than 12 characters', async () => {
    const { fetcher } = provider({ actions: [
      { action: 'create', key: 'a-fact', text: 'Acme runs on port 8081.', evidence: 'Acme runs on port 8081', confidence: 0.95 },
      { action: 'create', key: 'b-fact', text: 'The Acme server was moved.', confidence: 0.95 },
      { action: 'create', key: 'c-fact', text: 'The Acme server was moved.', evidence: 'moved', confidence: 0.95 },
    ] });
    const r = await ai(fetcher).process(INPUT);
    expect(r.actions.map((a) => [a.applied, a.ungrounded])).toEqual([[false, true], [false, true], [false, true]]);
    expect(String(r.actions[0]!.reason)).toContain('the evidence quote is not in the text');
    expect(String(r.actions[1]!.reason)).toContain('no evidence quote');
    expect(String(r.actions[2]!.reason)).toContain('too short');
    expect(r.ungrounded).toBe(3);
    expect(await memory.all()).toEqual([]);
  });

  it('an update may use the fixed values in today\'s text of the entry; a newly made-up value goes neither to approval nor to the queue', async () => {
    const e = (await memory.save({ key: 'acme-server', text: 'The Acme server runs at 10.0.0.5.', category: 'infrastructure' })).entry;
    let p = provider({ actions: [{ action: 'update', targetKey: e.key, text: 'The Acme server runs at 10.0.0.5 on port 8081.', evidence: 'moved the Acme project to port 8081', confidence: 0.97 }] });
    const ok = await ai(p.fetcher).process(INPUT, false, [e]);
    expect(ok.actions[0]).toMatchObject({ action: 'update', applied: true, evidence: 'moved the Acme project to port 8081', approval: { approve: true } });
    const now = await memory.get(e.id);
    expect(now.text).toBe('The Acme server runs at 10.0.0.5 on port 8081.');
    // 10.0.0.6 is in neither the quote nor the entry: the approver is not called, the entry does not change
    p = provider({ actions: [{ action: 'update', targetKey: e.key, text: 'The Acme server runs at 10.0.0.6 on port 8081.', evidence: 'moved the Acme project to port 8081', confidence: 0.97 }] });
    const service = ai(p.fetcher);
    const reviews = { known: vi.fn(async () => null), add: vi.fn() };
    service.reviews = reviews as never;
    const bad = await service.process(INPUT, false, [now]);
    expect(bad.actions[0]).toMatchObject({ action: 'update', applied: false, ungrounded: true, key: e.key, missing: ['10.0.0.6'] });
    expect(String(bad.actions[0]!.reason)).toContain('not in the evidence quote or the current entry');
    expect(p.calls.filter((c) => c.approval)).toHaveLength(0);
    expect(reviews.known).not.toHaveBeenCalled();
    expect(reviews.add).not.toHaveBeenCalled();
    expect(await memory.get(e.id)).toMatchObject({ text: now.text, revision: now.revision });
    // A new entry that lands on an existing one is grounded in today's text of that entry too
    p = provider({ actions: [{ action: 'create', key: e.key, text: 'The Acme server runs at 10.0.0.5, on port 8081.', evidence: 'the server now runs at 10.0.0.5', confidence: 0.97 }] });
    const over = await ai(p.fetcher).process(INPUT, false, [now]);
    expect(over.actions[0]).toMatchObject({ applied: true, key: e.key });
  });

  it('organize does not ask for evidence; its prompt is unchanged', async () => {
    const e = (await memory.save({ key: 'acme-version', text: 'Acme is at version v2.1.', category: 'infrastructure' })).entry;
    const { fetcher, calls } = provider({ actions: [{ action: 'update', targetKey: e.key, text: 'The Acme application is at version v2.1.', confidence: 0.97, reason: 'wording' }] });
    const r = await ai(fetcher).process(`Focus entry: ${e.key}.`, true, [e]);
    expect(r.actions[0]).toMatchObject({ action: 'update', applied: true });
    expect(r.ungrounded).toBeUndefined();
    expect(r.actions[0]!.evidence).toBeUndefined();
    expect(calls[0]!.system).not.toContain('evidence');
  });

  it('the activity journal (new entries only) asks for a quote too: a value that is not in the journal is not written', async () => {
    const journal = 'ArnexBrain tool activity journal.\n\n- 2026-09-24 10:00 dokploy_deploy OK · client: <data>test</data>\n  args: <data>{"app":"acme","port":8081}</data>\n  result: <data>deploy done</data>\n';
    const { fetcher, calls } = provider({ actions: [
      { action: 'create', key: 'acme-deploy', text: 'Acme was deployed with Dokploy on port 8081.', category: 'fact', evidence: '{"app":"acme","port":8081}', confidence: 0.95 },
      { action: 'create', key: 'acme-replicas', text: 'Acme runs with 3 replicas on port 9090.', category: 'fact', evidence: 'dokploy_deploy OK', confidence: 0.95 },
    ] });
    const r = await ai(fetcher).process(journal, false, undefined, undefined, { createOnly: true, session: 'journal' });
    expect(r.actions.map((a) => a.applied)).toEqual([true, false]);
    expect(r.actions[1]).toMatchObject({ ungrounded: true, missing: ['9090'] });
    expect(r.ungrounded).toBe(1);
    expect(calls[0]!.system).toContain('only create');
    expect(calls[0]!.system).toContain('must include evidence');
    await expect(memory.get('acme-replicas')).rejects.toThrow();
  });

  it('shows the entries the client wrote in the same call in the prompt, with their keys and texts', async () => {
    const { fetcher, calls } = provider({ actions: [] });
    await ai(fetcher).process(INPUT, false, undefined, undefined, { clientFacts: [{ key: 'acme-port', text: 'Acme runs on port 8081.' }] });
    expect(calls[0]!.user).toContain('ENTRIES THE CLIENT WROTE DIRECTLY IN THIS CALL');
    expect(calls[0]!.user).toContain('- [acme-port] Acme runs on port 8081.');
  });
});

describe('process cache', () => {
  it('does not call the model when the same text arrives again within 7 days; the earlier summary comes back with cached', async () => {
    const { fetcher, calls } = provider({ actions: [{ action: 'create', key: 'acme-port', text: 'Acme runs on port 8081.', category: 'infrastructure', evidence: 'moved the Acme project to port 8081', confidence: 0.95 }] });
    const service = ai(fetcher);
    service.cache = new ProcessCache(store);
    const first = await service.process(INPUT);
    expect(first.actions[0]!.applied).toBe(true);
    // A whitespace difference counts as the same text
    const second = await service.process(`  ${INPUT.replace(' ', '   ')}\n`);
    expect(calls).toHaveLength(1);
    expect(second).toMatchObject({ mode: 'ai', cached: true, actions: [], previous: { mode: 'process', applied: 1, ungrounded: 0, actions: [{ action: 'create', key: 'acme-port', applied: true }] } });
    expect(second.note).toContain('the model was not called again');
    // The summary carries no fact text; the row key is the keyed hash of the text
    const rows = await store.listSecrets('memory-ai-ingest-cache');
    expect(rows.map((x) => x.key)).toEqual([inputHash(INPUT)]);
    expect(JSON.stringify(rows)).not.toContain('8081');
    // Another text and a call with an explicit context do not look at the cache
    await service.process(`${INPUT} No further information.`);
    await service.process(INPUT, false, []);
    expect(calls).toHaveLength(3);
    // After 7 days it is processed again
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + PROCESS_CACHE_TTL_MS + 60_000);
    await service.process(INPUT);
    expect(calls).toHaveLength(4);
  });

  it('is not cached when the model could not process it (fallback); a result served from the cache does not count against the budget', async () => {
    const control = new MemoryAiControl(store, memory, vault);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503, headers: { 'retry-after': '0' } })));
    expect((await control.ai.process(INPUT)).mode).toBe('fallback');
    const plan = vi.fn(async (_u: unknown, init?: RequestInit) => (init?.body ? chat({ actions: [] }) : new Response('', { status: 404 })));
    vi.stubGlobal('fetch', plan);
    expect(await control.ai.process(INPUT)).toMatchObject({ mode: 'ai', actions: [] });
    expect(await control.ai.process(INPUT)).toMatchObject({ mode: 'ai', cached: true });
    expect(plan.mock.calls.filter(([, init]) => init?.body)).toHaveLength(1);
    expect((await control.view()).brain.callsLastHour).toBe(1);
  });

  it('is bounded: the newest 300 inputs stay, expired ones are deleted on write', async () => {
    // Fast in-memory store (secret row endpoints only)
    const rows = new Map<string, { skill: string; key: string; value: string; updatedAt: string }>();
    let clock = Date.now();
    const mem = {
      getSecret: async (skill: string, key: string) => rows.get(`${skill}/${key}`) ?? null,
      putSecret: async (skill: string, key: string, value: string) => { rows.set(`${skill}/${key}`, { skill, key, value, updatedAt: new Date(clock++).toISOString() }); },
      listSecrets: async (skill?: string) => [...rows.values()].filter((r) => !skill || r.skill === skill),
      deleteSecret: async (skill: string, key: string) => { rows.delete(`${skill}/${key}`); },
    } as unknown as Store;
    const cache = new ProcessCache(mem);
    const hashes = Array.from({ length: PROCESS_CACHE_LIMIT + 5 }, (_, i) => inputHash(`text ${i}`));
    for (const h of hashes) await cache.put(h, summarize({ model: 'glm-5.3-flash', actions: [] }, 'process'));
    expect(rows.size).toBe(PROCESS_CACHE_LIMIT);
    expect(await cache.get(hashes[0]!)).toBeNull();
    expect(await cache.get(hashes.at(-1)!)).toMatchObject({ model: 'glm-5.3-flash', applied: 0 });
    // Expired ones are deleted on the next write
    clock += PROCESS_CACHE_TTL_MS + 1000;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(clock);
    await cache.put(inputHash('new text'), summarize({ model: null, actions: [] }, 'journal'));
    expect(rows.size).toBe(1);
  });
});


describe('fixed values: a hyphenated name with letters is strict, an attached suffix is tolerated only by the evidence check', () => {
  it('hyphenated names with letters are fixed values: merge loss and the approver diff see them', () => {
    expect([...fixedValues('e-mail and the it-grant module, acme-api')]).toEqual(['e-mail', 'it-grant', 'acme-api']);
    expect(missingFixedValues(['Acme runs on Dokploy as the acme-api application.'], 'Acme runs on Dokploy.')).toEqual(['acme-api']);
    expect(fixedValueDiff(['Acme runs with docker-compose.'], 'Acme runs with podman-compose.')).toEqual({ removed: ['docker-compose'], added: ['podman-compose'] });
    expect(fixedValueDiff(['The Tracker panel is the tracker-web application.'], 'The Tracker panel is the tracker-api application.')).toEqual({ removed: ['tracker-web'], added: ['tracker-api'] });
    // The merge check is strict: an attached suffix counts as a difference too (the approver decides)
    expect(missingFixedValues(['Alex uses Stalwart for e-mail.'], 'Alex uses Stalwart for e-mails.')).toEqual(['e-mail']);
    expect(missingFixedValues(['Alex e-posta için Stalwart kullanır.'], 'Alex e-postası için Stalwart kullanır.')).toEqual(['e-posta']);
  });

  it('tolerates Turkish case suffixes attached to a hyphenated name in the evidence (both directions); the name itself stays strict', () => {
    const src = normalizeQuote("Alex'ın e-postası için Stalwart v0.16.23 kuruldu. Acme Dokploy üzerinde acme-api adıyla çalışıyor. Model kimi-kx adıyla seçildi.", false);
    expect(groundFact("Alex'ın e-posta sistemi Stalwart v0.16.23 ile çalışıyor.", "Alex'ın e-postası için Stalwart v0.16.23 kuruldu", src).ok).toBe(true);
    expect(groundFact('Alex acme-apisini Dokploy üzerinde çalıştırır.', 'Acme Dokploy üzerinde acme-api adıyla çalışıyor', src).ok).toBe(true);
    expect(groundFact('Acme Dokploy üzerinde acme-web adıyla çalışır.', 'Acme Dokploy üzerinde acme-api adıyla çalışıyor', src)).toMatchObject({ ok: false, missing: ['acme-web'] });
    // "x" is not a Turkish suffix; a version is strict
    expect(groundFact('Model kimi-k adıyla seçildi.', 'Model kimi-kx adıyla seçildi', src)).toMatchObject({ ok: false, missing: ['kimi-k'] });
    expect(groundFact('Stalwart v0.16.2 kuruldu.', "Alex'ın e-postası için Stalwart v0.16.23 kuruldu", src).ok).toBe(false);
  });

  it('tolerates the English plural s and the possessive on a hyphenated name in the evidence (both directions); the name itself stays strict', () => {
    const src = normalizeQuote("Stalwart v0.16.23 was installed for Alex's e-mails. Acme runs on Dokploy under the name acme-api. The model was selected under the name kimi-kx.", false);
    expect(groundFact("Alex's e-mail system runs on Stalwart v0.16.23.", "Stalwart v0.16.23 was installed for Alex's e-mails", src).ok).toBe(true);
    expect(groundFact('Alex runs two acme-apis on Dokploy.', 'Acme runs on Dokploy under the name acme-api', src).ok).toBe(true);
    expect(groundFact("acme-api's host is Dokploy.", 'Acme runs on Dokploy under the name acme-api', src).ok).toBe(true);
    expect(groundFact('Acme runs on Dokploy under the name acme-web.', 'Acme runs on Dokploy under the name acme-api', src)).toMatchObject({ ok: false, missing: ['acme-web'] });
    // "x" is not a suffix; a version is strict
    expect(groundFact('The model was selected under the name kimi-k.', 'The model was selected under the name kimi-kx', src)).toMatchObject({ ok: false, missing: ['kimi-k'] });
    expect(groundFact('Stalwart v0.16.2 was installed.', "Stalwart v0.16.23 was installed for Alex's e-mails", src).ok).toBe(false);
  });

  it('a value with a dot or an underscore cannot take an attached suffix: a prefix match is not accepted (evidence and merge)', () => {
    const pairs: Array<[string, string, string]> = [
      ['The panel is live at example.co today.', 'The panel is live at example.com today', 'example.co'],
      ['The portfolio is live at example.de today.', 'The portfolio is live at example.dev today', 'example.de'],
      ['The application uses the acme_prod database.', 'The application uses the acme_production database', 'acme_prod'],
      ['The application reads the DATABASE_URL variable.', 'The application reads the DATABASE_URLS variable', 'database_url'],
    ];
    for (const [fact, quote, value] of pairs) {
      expect(groundFact(fact, quote, normalizeQuote(quote, false))).toMatchObject({ ok: false, missing: [value] });
      expect(missingFixedValues([fact], quote)).toEqual([value]);
    }
    // A suffix after an apostrophe counts, an attached one does not; numbers and IPs are strict
    expect(missingFixedValues(['Address mail.example.org'], "Adres mail.example.org'dan")).toEqual([]);
    expect(missingFixedValues(['Address mail.example.org'], "mail.example.org's address")).toEqual([]);
    expect(missingFixedValues(['Address mail.example.org'], 'Adres mail.example.orgdan')).toEqual(['mail.example.org']);
    expect(missingFixedValues(['IP 10.0.0.9'], 'IP 10.0.0.90')).toEqual(['10.0.0.9']);
    expect(missingFixedValues(['209 channels'], '2090 channels')).toEqual(['209']);
  });
});

describe('evidence check: different spellings of one value (canonical comparison in the evidence check only)', () => {
  // [name, input, fact, quote]: a faithful rewrite is accepted
  const faithful: Array<[string, string, string, string | string[]]> = [
    ['English date → ISO', 'The Acme launch will take place on 24 September 2026.', 'The Acme launch will take place on 2026-09-24.', 'The Acme launch will take place on 24 September 2026'],
    ['ISO → English date', 'The Acme launch will take place on 2026-09-24.', 'The Acme launch will take place on September 24, 2026.', 'The Acme launch will take place on 2026-09-24'],
    ['month-first date → ISO', 'The contract ends on September 24, 2026.', 'The contract ends on 2026-09-24.', 'The contract ends on September 24, 2026'],
    ['abbreviated month with an ordinal', 'The contract ends on Sep 24th, 2026.', 'The contract ends on 24 September 2026.', 'The contract ends on Sep 24th, 2026'],
    ['dotted date → English date', 'The contract ends on 24.09.2026.', 'The contract ends on 24 September 2026.', 'The contract ends on 24.09.2026'],
    ['English date → dotted date', 'The contract ends on 24 September 2026.', 'The contract ends on 24.09.2026.', 'The contract ends on 24 September 2026'],
    ['slashed date', 'The contract ends on 24/09/2026.', 'The contract ends on 2026-09-24.', 'The contract ends on 24/09/2026'],
    ['Turkish date → ISO', 'Acme lansmanı 24 Eylül 2026 tarihinde yapılacak.', 'Acme lansmanı 2026-09-24 tarihinde yapılacak.', 'Acme lansmanı 24 Eylül 2026 tarihinde yapılacak'],
    ['ISO → Turkish date', 'Acme lansmanı 2026-09-24 tarihinde yapılacak.', 'Acme lansmanı 24 Eylül 2026 tarihinde yapılacak.', 'Acme lansmanı 2026-09-24 tarihinde yapılacak'],
    ['dotted date → Turkish date', 'Sözleşme 24.09.2026 tarihinde bitiyor.', 'Sözleşme 24 Eylül 2026 tarihinde bitiyor.', 'Sözleşme 24.09.2026 tarihinde bitiyor'],
    ['Turkish year with a suffix', "Lansman 24 Eylül 2026'da yapılacak.", 'Lansman 2026-09-24 tarihinde yapılacak.', "Lansman 24 Eylül 2026'da yapılacak"],
    ['thousands separator → plain', 'The monthly limit was set to 10,000 requests.', 'The monthly limit is 10000 requests.', 'The monthly limit was set to 10,000 requests'],
    ['plain → thousands separator', 'The monthly limit was set to 10000 requests.', 'The monthly limit is 10,000 requests.', 'The monthly limit was set to 10000 requests'],
    ['dotted thousands separator', 'The monthly limit was set to 10.000 requests.', 'The monthly limit is 10000 requests.', 'The monthly limit was set to 10.000 requests'],
    ['money with a thousands separator', 'The server rent is 1,250 USD a month.', 'The server rent is 1250 USD a month.', 'The server rent is 1,250 USD a month'],
    ['decimal comma', 'The average response time dropped to 1,5 seconds.', 'The average response time is 1.5 seconds.', 'The average response time dropped to 1,5 seconds'],
    ['time with a colon → dot', 'The backup runs every night at 04:00 sharp.', 'The backup runs every night at 04.00 sharp.', 'The backup runs every night at 04:00 sharp'],
    ['single-digit hour', 'The backup runs every night at 4:00 sharp.', 'The backup runs every night at 04:00 sharp.', 'The backup runs every night at 4:00 sharp'],
    ['Turkish time with a suffix', "Yedekleme her gece 04:00'te çalışıyor.", 'Yedekleme her gece 04.00’te çalışır.', "Yedekleme her gece 04:00'te çalışıyor"],
    ['time 23.30', 'The cron job runs at 23:30 daily.', 'The cron job runs every day at 23.30 sharp.', 'The cron job runs at 23:30 daily'],
    ['version v prefix added', 'Acme was upgraded to version 2.6 today.', 'Acme is at version v2.6 now.', 'Acme was upgraded to version 2.6 today'],
    ['version v prefix dropped', 'Acme was upgraded to version v2.6 today.', 'Acme is at version 2.6 now.', 'Acme was upgraded to version v2.6 today'],
    ['attached unit → spaced', 'The server has 16GB of RAM.', 'The server has 16 GB of RAM.', 'The server has 16GB of RAM'],
    ['spaced unit → attached', 'The server has 16 GB of RAM.', 'The server has 16GB of RAM.', 'The server has 16 GB of RAM'],
    ['phone spacing', 'The support line is 0 212 555 44 33.', 'The support line is 02125554433.', 'The support line is 0 212 555 44 33'],
    ['year range with a long dash', 'The contract is valid in the 2025–2026 season.', 'The contract is valid in the 2025-2026 season.', 'The contract is valid in the 2025–2026 season'],
    ['quote with a long dash', 'Acme — the new server is at 10.0.0.5 now.', 'The Acme server is 10.0.0.5.', 'Acme - the new server is at 10.0.0.5 now'],
    ['Markdown bold', 'The Acme server runs at **10.0.0.5** today.', 'The Acme server is at 10.0.0.5.', 'The Acme server runs at 10.0.0.5 today'],
    ['Markdown code', 'The Acme server runs at `10.0.0.5` today.', 'The Acme server is at 10.0.0.5.', 'The Acme server runs at 10.0.0.5 today'],
    ['a JSON list is not a decimal', '{"app":"acme","ports":[8081,8082]}', 'Acme uses ports 8081 and 8082.', '"app":"acme","ports":[8081,8082]'],
    ['a JSON list is not a thousands group', '{"app":"acme","ports":[80,443]}', 'Acme uses ports 80 and 443.', '"app":"acme","ports":[80,443]'],
    ['values from separate quotes', 'The Acme server changed. The new address is 10.0.0.7 now. The port was set to 8443 as well.', 'The Acme server is at 10.0.0.7 on port 8443.', ['The Acme server changed', 'The new address is 10.0.0.7 now', 'The port was set to 8443 as well']],
  ];
  it.each(faithful)('accepts: %s', (_name, input, fact, quote) => {
    expect(groundFact(fact, quote, normalizeQuote(input, false))).toMatchObject({ ok: true });
  });

  // [name, input, fact, quote, missing value]: a made-up or changed value is rejected
  const fabricated: Array<[string, string, string, string, string]> = [
    ['another day', 'The Acme launch will take place on 24 September 2026.', 'The Acme launch is on 2026-09-25.', 'The Acme launch will take place on 24 September 2026', '2026-09-25'],
    ['another month', 'The contract ends on 24.09.2026.', 'The contract ends on 24 October 2026.', 'The contract ends on 24.09.2026', '2026-10-24'],
    ['another month (Turkish)', 'Sözleşme 24.09.2026 tarihinde bitiyor.', 'Sözleşme 24 Ekim 2026 tarihinde bitiyor.', 'Sözleşme 24.09.2026 tarihinde bitiyor', '2026-10-24'],
    ['another thousands value', 'The monthly limit was set to 10,000 requests.', 'The monthly limit is 100000 requests.', 'The monthly limit was set to 10,000 requests', '100000'],
    ['another decimal', 'The average response time dropped to 1,5 seconds.', 'The average response time is 1.6 seconds.', 'The average response time dropped to 1,5 seconds', '1.6'],
    ['another time', 'The backup runs every night at 04:00 sharp.', 'The backup runs every night at 05:00 sharp.', 'The backup runs every night at 04:00 sharp', '05.00'],
    ['"at 4" is not 04:00', 'The backup runs every night at 4 sharp.', 'The backup runs every night at 04:00 sharp.', 'The backup runs every night at 4 sharp', '04.00'],
    ['1.9 ≠ 1.9.0', 'Appwrite 1.9 is in use.', 'Appwrite 1.9.0 is in use.', 'Appwrite 1.9 is in use', '1.9.0'],
    ['v0.16.2 ≠ v0.16.23', 'Stalwart v0.16.23 was installed.', 'Stalwart v0.16.2 was installed.', 'Stalwart v0.16.23 was installed', '0.16.2'],
    ['209 ≠ 210', 'The music library now holds 209 albums.', 'The music library has 210 albums.', 'The music library now holds 209 albums', '210'],
    ['10.0.0.9 ≠ 10.0.0.90', 'The Acme server is at 10.0.0.90 today.', 'The Acme server is at 10.0.0.9 today.', 'The Acme server is at 10.0.0.90 today', '10.0.0.9'],
    ['an IP is not a thousands group', 'The panel runs at 192.168.100.200 today.', 'The panel is at 192168100200 today.', 'The panel runs at 192.168.100.200 today', '192168100200'],
    ['another phone', 'The support line is 0 212 555 44 33.', 'The support line is 02125554434.', 'The support line is 0 212 555 44 33', '02125554434'],
    ['another unit', 'The server has 16 GB of RAM.', 'The server has 16 MB of RAM.', 'The server has 16 GB of RAM', '16mb'],
  ];
  it.each(fabricated)('rejects: %s', (_name, input, fact, quote, value) => {
    const g = groundFact(fact, quote, normalizeQuote(input, false));
    expect(g.ok).toBe(false);
    expect((g as { missing?: string[] }).missing).toContain(value);
  });

  it('the canonical form belongs to the evidence check only: the general fixed-value check is unchanged', () => {
    expect(canonicalForGrounding('24 Eylül 2026, 10.000 TL, 1,5 sn, 4:00, v2.6, 16 GB, 0 212 555 44 33')).toBe('2026-09-24, 10000 tl, 1.5 sn, 04.00, 2.6, 16gb, 02125554433');
    expect(canonicalForGrounding('September 24, 2026; 24 Sep 2026; 24th of September 2026; 10,000 USD; v2.6; 16 GB')).toBe('2026-09-24; 2026-09-24; 2026-09-24; 10000 usd; 2.6; 16gb');
    expect(missingFixedValues(['Limit 10000 requests.'], 'Limit 10.000 requests.')).toEqual(['10000']);
    expect(missingFixedValues(['Limit 10000 requests.'], 'Limit 10,000 requests.')).toEqual(['10000']);
    expect(missingFixedValues(['Launch 2026-09-24.'], 'Launch 24 September 2026.')).toContain('2026-09-24');
    expect(missingFixedValues(['Lansman 2026-09-24.'], 'Lansman 24 Eylül 2026.')).toContain('2026-09-24');
  });

  it('normalisation: Markdown emphasis/code marks are removed and a long dash becomes a hyphen (on both sides)', () => {
    expect(normalizeQuote('**Acme** `10.0.0.5` ~~old~~ __new__ — değer')).toBe('acme 10.0.0.5 old new - deger');
    const src = normalizeQuote('## Summary\n- The **Acme** server runs at `10.0.0.5` today.', false);
    expect(groundFact('The Acme server runs at 10.0.0.5.', 'The Acme server runs at 10.0.0.5 today', src).ok).toBe(true);
  });

  it('evidence may be an array of at most 3 quotes: each must be in the text, a fixed value may come from any of them', () => {
    const src = normalizeQuote(INPUT, false);
    expect(groundFact('Acme runs on port 8081, on the 10.0.0.5 server.', ['moved the Acme project to port 8081', 'the server now runs at 10.0.0.5'], src))
      .toEqual({ ok: true, quote: 'moved the Acme project to port 8081 … the server now runs at 10.0.0.5' });
    expect(groundFact('Acme runs on port 8081, on the 10.0.0.5 server.', ['moved the Acme project to port 8081', 'the server now runs at 10.0.0.6'], src)).toMatchObject({ ok: false, reason: 'the evidence quote is not in the text' });
    expect(groundFact('Acme runs on port 8081.', ['moved the Acme project to port 8081', 'moved'], src)).toMatchObject({ ok: false, reason: expect.stringContaining('too short') });
    // More than three are ignored: a value in the fourth quote is not grounds
    expect(groundFact('Acme is on the 10.0.0.5 server.', ['Yesterday Alex moved', 'the Acme project to', 'port 8081; the server', 'the server now runs at 10.0.0.5'], src)).toMatchObject({ ok: false, missing: ['10.0.0.5'] });
    // An item that is not text or is empty is not a quote
    expect(groundFact('Acme is on port 8081.', [42, '  '], src)).toMatchObject({ ok: false, reason: 'no evidence quote' });
  });

  it('a quote shorter than 12 characters counts only when it is the whole input', () => {
    const src = normalizeQuote('Use Zed.', false);
    expect(groundFact('Alex uses the Zed editor.', 'Use Zed', src)).toMatchObject({ ok: true });
    expect(groundFact('Alex uses the Zed editor.', 'Zed', src)).toMatchObject({ ok: false, reason: expect.stringContaining('too short') });
    expect(groundFact('Acme runs on port 8081.', 'port 8081', normalizeQuote(INPUT, false))).toMatchObject({ ok: false, reason: expect.stringContaining('too short') });
  });

  it('the quote must share at least one content word or fixed value with the fact', () => {
    const src = normalizeQuote('Maria manages the Acme project. The coffee machine is broken.', false);
    expect(groundFact('Alex started using Kubernetes.', 'The coffee machine is broken', src)).toMatchObject({ ok: false, reason: expect.stringContaining('unrelated') });
    const legit: Array<[string, string]> = [
      ['Acme runs on port 8081.', 'moved the Acme project to port 8081'],
      ['Alex moved the Acme project to a new port.', 'Yesterday Alex moved the Acme project to port 8081'],
      ["Alex's e-mail system runs on Stalwart v0.16.23.", "Stalwart v0.16.23 was installed for Alex's e-mails"],
      ["Alex'ın e-posta sistemi Stalwart v0.16.23 ile çalışıyor.", "Alex'ın e-postası için Stalwart v0.16.23 kuruldu"],
      ['The Tracker project uses Appwrite.', 'decided to use Appwrite for Tracker'],
      ['Acme backups are taken at 03:00 at night.', 'decided that the backups are taken at 03:00 at night'],
      ['Alex uses the OpenCode Go membership in the ArnexBrain persistent memory.', 'Use my OpenCode Go membership only for persistent memory'],
      ['Alex prefers Zed as the editor.', 'I always use Zed now'],
      ['The Acme admin login is kept in the Vault under the title "Acme admin".', '"title":"Acme admin"'],
      // Without a shared word, a fixed value in the quote makes the link
      ['Subnet: 10.0.0.0/24.', 'The office LAN uses the 10.0.0.0/24 block'],
    ];
    for (const [fact, quote] of legit) expect(groundFact(fact, quote, normalizeQuote(quote, false)), fact).toMatchObject({ ok: true });
  });
});

describe('process: evidence for a merge and for the activity journal', () => {
  it('a merged text cannot carry a fixed value that is in neither the sources nor the text: it is not applied and goes neither to approval nor to the queue', async () => {
    const a = (await memory.save({ key: 'acme-server', text: 'The Acme server is at 10.0.0.5.', category: 'infrastructure' })).entry;
    const b = (await memory.save({ key: 'acme-host', text: 'The Acme application is hosted on 10.0.0.5.', category: 'infrastructure' })).entry;
    const merge = { action: 'merge', targetKey: a.key, sourceKeys: [b.key], text: 'The Acme server runs at 10.0.0.5, on port 8443.', confidence: 0.97, reason: 'duplicate' };
    let p = provider({ actions: [merge] });
    const service = ai(p.fetcher);
    const reviews = { known: vi.fn(async () => null), add: vi.fn() };
    service.reviews = reviews as never;
    const r = await service.process('Two entries about the Acme server say the same thing and can be merged.', false, [a, b]);
    expect(r.actions[0]).toMatchObject({ action: 'merge', applied: false, ungrounded: true, key: a.key, missing: ['8443'] });
    expect(String(r.actions[0]!.reason)).toContain('ungrounded merge: 8443');
    expect(r.ungrounded).toBe(1);
    expect(p.calls.filter((c) => c.approval)).toHaveLength(0);
    expect(reviews.add).not.toHaveBeenCalled();
    expect(await memory.get(a.id)).toMatchObject({ text: a.text, revision: a.revision });
    expect((await memory.get(b.id)).tags).not.toContain(`merged-into:${a.key}`);
    // A value that is in the text may go into the merged text (the approver still decides)
    p = provider({ actions: [merge] });
    const ok = await ai(p.fetcher).process('The Acme server now listens on port 8443 as well; the two entries can be merged.', false, [a, b]);
    expect(ok.actions[0]).toMatchObject({ action: 'merge', applied: true, approval: { approve: true } });
    expect((await memory.get(a.id)).text).toBe(merge.text);
  });

  it('the instruction header of the activity journal cannot be evidence; the model still sees the header', async () => {
    const head = 'ArnexBrain tool activity journal (kept automatically by the server). From these operations, extract the DURABLE information that will be useful in later sessions: important changes made, decisions taken. Never write secret values.\n\n';
    const body = '- 2026-09-24 10:00 dokploy_restart OK · client: <data>x</data>\n  args: <data>{"app":"acme-api"}</data>\n  result: <data>ok</data>';
    const { fetcher, calls } = provider({ actions: [
      { action: 'create', key: 'acme-decision', text: 'Alex decided to use Kubernetes for Acme.', category: 'decision', evidence: 'decisions taken', confidence: 0.95 },
      { action: 'create', key: 'acme-restart', text: 'Acme was restarted on Dokploy.', category: 'fact', evidence: ['dokploy_restart OK', '{"app":"acme-api"}'], confidence: 0.95 },
    ] });
    const r = await ai(fetcher).process(body, false, undefined, undefined, { createOnly: true, session: 'journal', preamble: head });
    expect(r.actions[0]).toMatchObject({ applied: false, ungrounded: true, reason: 'the evidence quote is not in the text; the fact was not written.' });
    expect(r.actions[1]).toMatchObject({ applied: true, key: 'acme-restart' });
    expect(calls[0]!.user).toContain(`ACTIVITY JOURNAL:\n${head}${body}`);
    await expect(memory.get('acme-decision')).rejects.toThrow();
  });

  it('the brain processes the activity journal with the header kept out of the evidence', async () => {
    const control = new MemoryAiControl(store, memory, vault);
    await control.journal.add({ at: '2026-09-24T10:00:00.000Z', skill: 'dokploy', tool: 'restart', ok: true, args: '{"app":"acme"}', result: 'ok', client: 'test' });
    await control.journal.save();
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => init?.body ? chat({ actions: [{ action: 'create', key: 'acme-decision', text: 'Alex decided to use Kubernetes for Acme.', category: 'decision', evidence: 'decisions taken', confidence: 0.95 }] }) : new Response('', { status: 404 })));
    const r = await control.work(false);
    expect(r).toMatchObject({ job: 'journal', ungrounded: 1 });
    expect(String((r.actions as Array<Record<string, unknown>>)[0]!.reason)).toContain('the evidence quote is not in the text');
    await expect(memory.get('acme-decision')).rejects.toThrow();
  });
});

describe('process cache: only a round that finished cleanly', () => {
  const rows = async () => (await store.listSecrets('memory-ai-ingest-cache')).length;
  const create = { action: 'create', key: 'acme-port', text: 'Acme runs on port 8081.', category: 'infrastructure', evidence: 'moved the Acme project to port 8081', confidence: 0.95 };

  it('a round is not cached when an action throws (transient store error); the resent text is processed again and written', async () => {
    const { fetcher, calls } = provider({ actions: [create] });
    const service = ai(fetcher);
    service.cache = new ProcessCache(store);
    vi.spyOn(memory, 'save').mockRejectedValueOnce(new Error('Appwrite 503 transient error'));
    const first = await service.process(INPUT);
    expect(first.actions[0]).toMatchObject({ action: 'noop', applied: false, retryable: true });
    expect(await rows()).toBe(0);
    const second = await service.process(INPUT);
    expect(second.cached).toBeUndefined();
    expect(second.actions[0]).toMatchObject({ action: 'create', applied: true, key: 'acme-port' });
    expect(calls).toHaveLength(2);
    // A round that finished cleanly is cached
    expect(await rows()).toBe(1);
  });

  it('a round with an ungrounded fact is not cached', async () => {
    const { fetcher, calls } = provider({ actions: [{ ...create, text: 'Acme runs on port 8082.' }] });
    const service = ai(fetcher);
    service.cache = new ProcessCache(store);
    expect((await service.process(INPUT)).ungrounded).toBe(1);
    expect((await service.process(INPUT)).cached).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(await rows()).toBe(0);
  });

  it('is not cached when an unapproved proposal could not be queued; it is cached when the proposal was queued', async () => {
    const e = (await memory.save({ key: 'acme-port', text: 'Acme runs on port 8080.', category: 'infrastructure' })).entry;
    const update = { action: 'update', targetKey: e.key, text: 'Acme runs on port 8081.', evidence: 'moved the Acme project to port 8081', confidence: 0.97 };
    const { fetcher } = provider({ actions: [update] }, { approve: false, lossless: false, confidence: 0.5, reason: 'not sure' });
    const service = ai(fetcher);
    service.cache = new ProcessCache(store);
    service.reviews = { known: async () => null, add: async () => { throw new Error('store is down'); } } as never;
    const lost = await service.process(INPUT);
    expect(lost.actions[0]).toMatchObject({ applied: false, review: null });
    expect(await rows()).toBe(0);
    service.reviews = { known: async () => null, add: async () => ({ id: 'proposal-1' }) } as never;
    const queued = await service.process(INPUT);
    expect(queued.actions[0]).toMatchObject({ applied: false, review: 'proposal-1' });
    expect(await rows()).toBe(1);
  });

  it('a round that is deferred because the approver is on hold, cut short, or left partial is not cached', async () => {
    const e = (await memory.save({ key: 'acme-port', text: 'Acme runs on port 8080.', category: 'infrastructure' })).entry;
    let p = provider({ actions: [{ action: 'update', targetKey: e.key, text: 'Acme runs on port 8081.', evidence: 'moved the Acme project to port 8081', confidence: 0.97 }] });
    let service = ai(p.fetcher);
    service.cache = new ProcessCache(store);
    service.approverReady = () => false;
    expect((await service.process(INPUT)).actions[0]).toMatchObject({ applied: false, deferred: true });
    expect(await rows()).toBe(0);
    // The AI was turned off in the middle of the round
    let n = 0;
    p = provider({ actions: [create] });
    service = new MemoryAiService(memory, vault, p.fetcher, (async () => ({ ...(await settings()), enabled: ++n < 2 })) as never);
    service.cache = new ProcessCache(store);
    expect((await service.process(INPUT)).actions[0]).toMatchObject({ applied: false, reason: 'AI was turned off' });
    expect(await rows()).toBe(0);
    // The merge target was written, the archive tag of the source could not be written (partial)
    const a = (await memory.save({ key: 'acme-server', text: 'The Acme server is at 10.0.0.5.', category: 'infrastructure' })).entry;
    const b = (await memory.save({ key: 'acme-host', text: 'The Acme server is hosted on 10.0.0.5.', category: 'infrastructure' })).entry;
    p = provider({ actions: [{ action: 'merge', targetKey: a.key, sourceKeys: [b.key], text: 'The Acme server is at 10.0.0.5 and is hosted there.', confidence: 0.97, reason: 'duplicate' }] });
    service = ai(p.fetcher);
    service.cache = new ProcessCache(store);
    const update = memory.update.bind(memory);
    let writes = 0;
    vi.spyOn(memory, 'update').mockImplementation(async (...args: Parameters<MemoryService['update']>) => {
      if (++writes === 2) throw new Error('store is down');
      return update(...args);
    });
    const partial = await service.process('The Acme server is at 10.0.0.5; two entries say the same thing.');
    expect(partial.actions[0]).toMatchObject({ action: 'merge', applied: true, partial: true });
    expect(await rows()).toBe(0);
  });

  it('a result served from the cache has no model; it states the earlier number of ungrounded facts at the top level and in the note', async () => {
    const { fetcher, calls } = provider({ actions: [] });
    const service = ai(fetcher);
    service.cache = new ProcessCache(store);
    // Relative date: the cache is valid for 7 days, a fixed date left a test that expired over time
    await service.cache.put(inputHash(INPUT), { at: new Date(Date.now() - 86_400_000).toISOString(), model: 'glm-5.3-flash', mode: 'process', applied: 1, ungrounded: 2, actions: [] });
    const r = await service.process(INPUT);
    expect(r).toMatchObject({ mode: 'ai', cached: true, model: null, ungrounded: 2, actions: [], previous: { model: 'glm-5.3-flash', ungrounded: 2 } });
    expect(r.note).toContain('1 action(s) applied, 2 ungrounded fact(s) not applied');
    expect(calls).toHaveLength(0);
  });

  it('a result served from the cache is not logged as a process call with a model; it touches neither the budget nor the tier health', async () => {
    const control = new MemoryAiControl(store, memory, vault);
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => (init?.body ? chat({ actions: [] }) : new Response('', { status: 404 }))));
    await control.ai.process(INPUT);
    const health = vi.spyOn(control as unknown as { noteOutcome: (...a: unknown[]) => void }, 'noteOutcome');
    expect(await control.ai.process(INPUT)).toMatchObject({ cached: true, model: null });
    const [latest, earlier] = await control.history();
    expect(latest).toMatchObject({ operation: 'process-cache', ok: true, model: null });
    expect(earlier).toMatchObject({ operation: 'process', ok: true, model: 'glm-5.3-flash' });
    expect(health).not.toHaveBeenCalled();
    expect((await control.view()).brain.callsLastHour).toBe(1);
  });

  it('the tier health is not marked successful when the activity journal is served from the cache', async () => {
    const control = new MemoryAiControl(store, memory, vault);
    const event = { at: '2026-09-24T10:00:00.000Z', skill: 'dokploy', tool: 'restart', ok: true, args: '{"app":"acme"}', result: 'ok', client: 'test' };
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => (init?.body ? chat({ actions: [] }) : new Response('', { status: 404 }))));
    await control.journal.add(event);
    await control.journal.save();
    expect(await control.work(false)).toMatchObject({ job: 'journal', mode: 'ai' });
    const health = vi.spyOn(control as unknown as { noteOutcome: (...a: unknown[]) => void }, 'noteOutcome');
    await control.journal.add(event);
    await control.journal.save();
    expect(await control.work(false)).toMatchObject({ job: 'journal', cached: true });
    expect(health).not.toHaveBeenCalledWith(true, expect.anything(), expect.anything());
    expect(health).not.toHaveBeenCalled();
  });
});
