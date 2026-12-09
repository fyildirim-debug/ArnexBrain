/**
 * A smarter brain: eval set, layered themes, typed/temporal relations, live verification,
 * reflection and model tier.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-intel-'));
process.env.SKILLS_DIR = path.join(dir, 'skills');
process.env.RUNTIME_DIR = path.join(dir, 'runtime');
afterAll(() => rmTemp(dir));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const reply = (content: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }));

async function setup(name: string) {
  const { SqliteStore } = await import('../store/sqlite.js');
  const { MemoryService } = await import('./service.js');
  const { VaultService } = await import('../vault/service.js');
  const { MemoryAiControl } = await import('./control.js');
  const store = new SqliteStore(path.join(dir, `${name}.db`));
  await store.init();
  const memory = new MemoryService(store);
  const vault = new VaultService(store);
  await vault.create({ type: 'api_key', title: 'OpenCode Go', fields: { service: 'OpenCode Go', key: 'go-key' } });
  const control = new MemoryAiControl(store, memory, vault);
  await control.save({ ...(await control.settings.get()), automatic: true, adaptive: false });
  const e = async (key: string, text: string, extra: Record<string, unknown> = {}) => (await memory.save({ key, text, ...extra })).entry;
  return { store, memory, control, e };
}

describe('typed and temporal relations', () => {
  it('writes a directed link when the model gives a relation type; context and link expansion use it', async () => {
    const { memory, control, e } = await setup('typed');
    const app = await e('acme-app', 'The Acme app runs on myserver.');
    const srv = await e('myserver-server', 'myserver is the main server, Dokploy is installed here.');
    const other = await e('other-fact', 'A completely unrelated other fact.');
    vi.stubGlobal('fetch', vi.fn(async () => reply({ name: 'Server', summary: 'The apps are on myserver.', links: [{ a: 'acme-app', b: 'myserver-server', relation: 'depends_on', reason: 'runs on it', confidence: 0.95 }], conflicts: [] })));
    await control.summarizeCluster({ cluster: { members: [app, srv, other], anchor: app }, theme: null });
    const updated = await memory.get('acme-app');
    expect(updated.tags).toContain('rel:depends_on:myserver-server');
    expect(updated.tags).toContain('related:myserver-server');
    const graph = await memory.graph();
    expect(graph.edges.find((x) => x.source === 'acme-app' && x.target === 'myserver-server')?.rel).toBe('depends_on');
    // Asking about "myserver" also brings the app that depends on it into the context (through the link), with the relation note
    const bundle = await memory.contextBundle('myserver');
    expect(bundle.compiledText).toContain('depends on → myserver-server');
  });

  it('downgrades the link to a plain one for an invalid relation type', async () => {
    const { memory, control, e } = await setup('typed-invalid');
    const a = await e('a-entry', 'The first related fact entry.');
    const b = await e('b-entry', 'The second related fact entry is here.');
    vi.stubGlobal('fetch', vi.fn(async () => reply({ name: 'X', summary: 'Y', links: [{ a: 'a-entry', b: 'b-entry', relation: 'delete-everything', confidence: 0.95 }], conflicts: [] })));
    await control.summarizeCluster({ cluster: { members: [a, b], anchor: a }, theme: null });
    const tags = (await memory.get('a-entry')).tags;
    expect(tags).toContain('related:b-entry');
    expect(tags.some((t) => t.startsWith('rel:'))).toBe(false);
  });

  it('writes no link when the model gives no confidence, a non-number or one above 1', async () => {
    const { memory, control, e } = await setup('typed-confidence');
    const a = await e('c-first', 'The first entry about the confidence check.');
    const b = await e('c-second', 'The second entry about the confidence check.');
    const c = await e('c-third', 'The third entry about the confidence check.');
    const d = await e('c-fourth', 'The fourth entry about the confidence check.');
    vi.stubGlobal('fetch', vi.fn(async () => reply({
      name: 'X',
      summary: 'Y',
      links: [
        { a: 'c-first', b: 'c-second', relation: 'related', reason: 'no confidence' },
        { a: 'c-first', b: 'c-third', relation: 'related', reason: 'text', confidence: 'high' },
        { a: 'c-second', b: 'c-fourth', relation: 'related', reason: 'too large', confidence: 7 },
      ],
      conflicts: [],
    })));
    await control.summarizeCluster({ cluster: { members: [a, b, c, d], anchor: a }, theme: null });
    for (const key of ['c-first', 'c-second', 'c-third', 'c-fourth']) {
      expect((await memory.get(key)).tags.filter((t) => t.startsWith('related:') || t.startsWith('rel:')), key).toEqual([]);
    }
  });
});

describe('layered themes', () => {
  const vec = (group: number, i: number) => {
    const v = Array.from({ length: 8 }, (_, d) => (d === group ? 1 : 0) + Math.sin(i * 7.3 + d * 1.7) * 0.25);
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  };
  const entry = (key: string) => ({ id: key, key, text: `Fact ${key}`, category: 'fact', project: null, tags: [], pinned: false, source: 'mcp', revision: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01' });

  it('splits large clusters and groups themes into areas; the map returns the areas', async () => {
    const { clusterEntries, groupAreas, buildGalaxy, MAX_THEME } = await import('./galaxy.js');
    const entries = Array.from({ length: 90 }, (_, i) => entry(`k${i}`));
    const vectors = new Map(entries.map((e, i) => [e.key, vec(i % 3, i)]));
    const clusters = clusterEntries(entries, vectors);
    expect(clusters.every((c) => c.members.length <= MAX_THEME)).toBe(true);
    expect(clusters.reduce((n, c) => n + c.members.length, 0)).toBe(90);
    const areas = groupAreas(clusters);
    expect(areas.length).toBeGreaterThanOrEqual(2);
    expect(areas.flatMap((a) => a.clusters).sort((x, y) => x - y)).toEqual(clusters.map((c) => c.index).sort((x, y) => x - y));
    const g = buildGalaxy({ entries, vectors, themes: [], areas: [], usage: () => ({ lastUsedAt: null, uses: 0 }), vault: [], docs: [] });
    expect(g.areas.length).toBe(areas.length);
    expect(g.clusters.every((c) => c.area !== null)).toBe(true);
  });

  it('writes an area summary from two summarized themes; it enters the question context as AREAS', async () => {
    const { memory, control, e } = await setup('areas');
    const a = await e('net-one', 'First infrastructure entry server deployment.');
    const b = await e('net-two', 'Second infrastructure entry domain routing.');
    const area = { area: { index: 0, clusters: [0, 1], centroid: [1], anchor: 'net-one' }, members: ['net-one', 'net-two'], stored: null, overlap: 0,
      themes: [
        { cluster: { index: 0, members: [a], centroid: [1], anchor: a }, theme: { id: 't1', name: 'Deployment', summary: 'Deployment with Dokploy.', members: ['net-one'], conflicts: [], updatedAt: '2026-01-01' } },
        { cluster: { index: 1, members: [b], centroid: [1], anchor: b }, theme: { id: 't2', name: 'Domains', summary: 'Cloudflare routing.', members: ['net-two'], conflicts: [], updatedAt: '2026-01-01' } },
      ] };
    vi.spyOn(memory, 'areas').mockResolvedValue([area]);
    vi.stubGlobal('fetch', vi.fn(async () => reply({ name: 'Infrastructure and deployment', summary: 'Server, deployment and domains work together.' })));
    expect((await control.nextArea(30))?.area.anchor).toBe('net-one');
    const r = await control.summarizeAreaJob(area);
    expect(r.ok).toBe(true);
    expect((await memory.storedAreas())[0]?.name).toBe('Infrastructure and deployment');
    const bundle = await memory.contextBundle('infrastructure entry server');
    expect(bundle.compiledText).toContain('AREAS');
    expect(bundle.compiledText).toContain('Infrastructure and deployment');
  });
});

describe('intelligence eval', () => {
  it('generates questions from entries and measures; the target of a merged entry also counts as correct', async () => {
    const { memory, control, e } = await setup('eval');
    await e('server-ip-address', 'The main server myserver has the IP address 203.0.113.10.');
    await e('backup-plan', 'Database backups are taken automatically every night.');
    const batch = await control.nextEvalBatch();
    expect(batch?.map((x) => x.key).sort()).toEqual(['backup-plan', 'server-ip-address']);
    vi.stubGlobal('fetch', vi.fn(async () => reply({ items: [{ key: 'server-ip-address', question: 'Which IP address is myserver on?' }, { key: 'backup-plan', question: 'When are the database backups taken?' }, { key: 'made-up', question: 'A question for a made-up entry?' }] })));
    const out = await control.work(true);
    // Depending on the rotation, entry organizing may come first; question generation runs in its own turn
    for (let i = 0; i < 10 && (await control.evals.cases()).length === 0; i++) await control.work(true);
    expect(out).toBeTruthy();
    const cases = await control.evals.cases();
    expect(cases.map((c) => c.keys[0]).sort()).toEqual(['backup-plan', 'server-ip-address']);
    const run = await control.runEval();
    expect(run.valid).toBe(2);
    expect(run.recall5).toBe(100);
    expect((await control.evals.runs()).length).toBeGreaterThanOrEqual(1);
    // The same question is not added twice; a question added by hand is measured
    expect((await control.evals.add([{ question: 'Which IP address is myserver on?', keys: ['server-ip-address'], source: 'panel' }])).length).toBe(0);
    const { measure } = await import('./eval.js');
    const merged = await memory.update('backup-plan', { tags: ['merged-into:server-ip-address'] });
    expect(merged.tags).toContain('merged-into:server-ip-address');
    const again = await measure(memory, await control.evals.cases());
    expect(again.valid).toBe(2);
  });
});

describe('cluster stability', () => {
  it('keeps most clusters the same when a single entry is added to memory (themes are not re-summarized from scratch)', async () => {
    const { clusterEntries } = await import('./galaxy.js');
    // Synthetic memory: 25 topics, 600 entries, topics close to each other (not cleanly separable, like real data)
    let t = 4242;
    const rnd = () => { t = (t * 1664525 + 1013904223) >>> 0; return t / 4294967296; };
    const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(2 * Math.PI * rnd());
    const topics = Array.from({ length: 25 }, () => Array.from({ length: 32 }, gauss));
    const point = (i: number) => {
      const v = topics[Math.floor(rnd() * topics.length)]!.map((x) => x + 0.8 * gauss());
      const n = Math.hypot(...v);
      return { key: `entry-${String(Math.floor(rnd() * 1e9)).padStart(9, '0')}-${i}`, vec: Float32Array.from(v.map((x) => x / n)) };
    };
    const points = Array.from({ length: 600 }, (_, i) => point(i));
    const run = (list: typeof points) => clusterEntries(
      list.map((p) => ({ id: p.key, key: p.key, text: p.key, category: 'fact', project: null, tags: [], pinned: false, source: 'test', revision: 1, createdAt: '', updatedAt: '' })),
      new Map(list.map((p) => [p.key, p.vec])),
    ).filter((c) => c.members.length >= 3).map((c) => new Set(c.members.map((m) => m.key)));
    const jaccard = (a: Set<string>, b: Set<string>) => { let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i); };
    const before = run(points);
    let total = 0, kept = 0;
    for (let trial = 0; trial < 5; trial++) {
      const after = run([...points, point(9000 + trial)]);
      for (const a of before) { total++; if (after.some((b) => jaccard(a, b) >= 0.8)) kept++; }
    }
    // With the old start selection, which depended on the sequence number, this ratio was below 50%
    expect(kept / total).toBeGreaterThan(0.85);
    // The same data produces the same clusters
    expect(run(points).map((c) => [...c].sort())).toEqual(before.map((c) => [...c].sort()));
  });
});

describe('live verification', () => {
  it('extracts domain and IP targets, finds the zone and observes through public DNS and HTTPS only', async () => {
    const { extractTargets, zoneOf, observe } = await import('./verify.js');
    expect(extractTargets('acme.example.com and shop.example.co.uk, IP 203.0.113.10, local 192.168.1.5').domains).toEqual(['acme.example.com', 'shop.example.co.uk']);
    expect(extractTargets('IP 203.0.113.10, local 192.168.1.5').ips).toEqual(['203.0.113.10']);
    expect(zoneOf('acme.example.com')).toBe('example.com');
    expect(zoneOf('www.shop.example.co.uk')).toBe('example.co.uk');
    expect(await observe('No target at all.')).toBeNull();
    const calls: string[] = [];
    const text = await observe('Acme is at acme.example.com, IP 203.0.113.10.', {
      resolve4: async (host) => { calls.push(`dns:${host}`); return ['198.51.100.7']; },
      head: async (url) => { calls.push(`head:${url}`); return 200; },
    });
    expect(calls).toEqual(['dns:acme.example.com', 'head:https://acme.example.com']);
    expect(text).toContain('Public DNS A acme.example.com: 198.51.100.7');
    expect(text).toContain('HTTPS https://acme.example.com: HTTP 200');
    expect(text).toContain('IP 203.0.113.10: mentioned in the entry');
    // A failed lookup or connection becomes an observation; secret values in it do not reach the model
    const down = await observe('down.example.com', {
      resolve4: async () => { throw Object.assign(new Error('queryA ENOTFOUND down.example.com'), { code: 'ENOTFOUND' }); },
      head: async () => { throw new Error('connect ECONNREFUSED token=abcdefghijklmnopqrstu'); },
    });
    expect(down).toContain('Public DNS A down.example.com: could not be resolved (ENOTFOUND)');
    expect(down).toContain('HTTPS https://down.example.com: could not connect');
    expect(down).not.toContain('abcdefghijklmnopqrstu');
  });

  it('writes a conflict to the tag, does not put the entry back into the organize queue and warns in the context', async () => {
    const { memory, control, e } = await setup('verify');
    const entry = await e('site-address', 'The corporate site is live at old.example.com.');
    // The entry has been organized before
    await memory.markOrganized([entry]);
    // The observation is a public DNS lookup and an HTTPS HEAD request, nothing else
    const dns = (await import('node:dns')).promises;
    const resolve4 = vi.spyOn(dns, 'resolve4').mockRejectedValue(Object.assign(new Error('queryA ENOTFOUND old.example.com'), { code: 'ENOTFOUND' }));
    const requests: Array<{ url: string; method: string; body: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), method: init?.method ?? 'GET', body: String(init?.body ?? '') });
      return String(input).includes('chat/completions')
        ? reply({ status: 'conflict', confidence: 0.9, reason: 'The domain does not resolve' })
        : new Response('', { status: 404 });
    }));
    const picked = await control.nextVerify();
    expect(picked?.key).toBe('site-address');
    const r = await control.verifyEntry(picked!);
    expect(r.status).toBe('conflict');
    expect(resolve4).toHaveBeenCalledWith('old.example.com');
    expect(requests.map((q) => `${q.method} ${q.url}`)).toEqual(['HEAD https://old.example.com', expect.stringContaining('chat/completions')]);
    expect(requests[1]!.body).toContain('Public DNS A old.example.com: could not be resolved (ENOTFOUND)');
    expect(requests[1]!.body).toContain('HTTPS https://old.example.com: HTTP 404');
    const after = await memory.get('site-address');
    expect(after.tags.some((t) => t.startsWith('disputed:'))).toBe(true);
    expect((await memory.reviewQueue(30)).pending).toBe(0);
    expect((await control.verifyLog())[0]).toMatchObject({ key: 'site-address', status: 'conflict' });
    expect((await memory.contextBundle('corporate site')).compiledText).toContain('CONFLICTS with the live system');
    // Not tested again before 14 days are up
    expect(await control.nextVerify()).toBeNull();
    // When turned off, no candidate is picked at all
    await control.save({ ...(await control.settings.get()), liveVerify: false });
    await memory.update('site-address', { tags: [] });
    expect(await control.nextVerify()).toBeNull();
  });

  it('tests only an entry with a measurable claim; an entry that came out uncertain waits 90 days', async () => {
    const { measurable, parseZones } = await import('./verify.js');
    // The owner's domains come from ARNEX_OWN_DOMAINS as a plain list
    const zones = parseZones('example.com, example.co.uk');
    expect([...zones!]).toEqual(['example.com', 'example.co.uk']);
    expect(parseZones('no domain in this text')).toBeNull();
    expect(parseZones('')).toBeNull();
    expect(parseZones(null)).toBeNull();
    // Own domain: always measurable
    expect(measurable('The reader app is on reader.example.com.', zones)).toBe(true);
    expect(measurable('The shop is on www.shop.example.co.uk.', zones)).toBe(true);
    // Domain + IP: the DNS result is compared with the IP (also for a domain that is not the owner's)
    expect(measurable('The site www.example.org is on 198.51.100.77.', zones)).toBe(true);
    // A non-third-party domain and a claim about the address itself
    expect(measurable('The corporate site is live at old.example.org.', zones)).toBe(true);
    // Turkish claim words are recognized too
    expect(measurable('Kurumsal site eski.example.net adresinde yayında.', zones)).toBe(true);
    // Not measurable: services everyone uses, an entry with no claim about the address, an IP alone
    for (const text of [
      'The Mailapp repository is at github.com/example-org/mailapp, v0.1.0 is live.',
      'The document is live at claude.ai/artifact/abc.',
      'The git identity must be dev@users.example.net.',
      'The poster template was taken from a pbs.twimg.com image.',
      'The move to api.example.org for the X API was cancelled.',
      'The IP address of the server is 203.0.113.10.',
      'No address at all.',
    ]) expect(measurable(text, zones), text).toBe(false);
    // Without own domains, an own domain is tested only with a claim about the address
    expect(measurable('The reader app is on reader.example.com.', null)).toBe(false);
    expect(measurable('The reader app is live at reader.example.com.', null)).toBe(true);

    const { memory, control, e } = await setup('verify-measurable');
    const { config } = await import('../config.js');
    const ownDomains = config.ownDomains;
    config.ownDomains = 'example.com';
    try {
      await e('repo-note', 'The Mailapp repository is at github.com/example-org/mailapp, v0.1.0 is live.');
      await e('ip-note', 'The IP address of the server is 203.0.113.10.');
      // Entries that cannot be measured are not candidates
      expect(await control.nextVerify()).toBeNull();
      await e('panel-address', 'The Tracker panel runs on tracker.example.com.');
      expect((await control.nextVerify())?.key).toBe('panel-address');
      // An entry that came out uncertain is tested again after 90 days, not after 14
      const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
      await memory.update('panel-address', { tags: [`unverified:${day(30)}`] });
      expect(await control.nextVerify()).toBeNull();
      await memory.update('panel-address', { tags: [`unverified:${day(91)}`] });
      expect((await control.nextVerify())?.key).toBe('panel-address');
      // A verified entry is tested again every 14 days
      await memory.update('panel-address', { tags: [`verified:${day(15)}`] });
      expect((await control.nextVerify())?.key).toBe('panel-address');
      // Without the owner's domains the same entry is no longer measurable
      config.ownDomains = '';
      expect(await control.nextVerify()).toBeNull();
    } finally {
      config.ownDomains = ownDomains;
    }
  });
});

describe('reflection', () => {
  it('writes the weekly digest and only the strong insights; does not overwrite an entry of another kind', async () => {
    const { memory, control, e } = await setup('reflect');
    for (let i = 0; i < 10; i++) await e(`event-${i}`, `Service${i}x release${i}y was followed by a log${i}z review.`);
    await e('insight-existing-preference', 'Alex always checks the Dokploy logs after a deploy.', { category: 'preference' });
    expect(await control.reflectDue()).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => reply({
      digest: 'Many deploys were made this week and the logs were checked.',
      insights: [
        { key: 'insight-deploy-log', text: 'Alex checks the logs after every deploy.', confidence: 0.9, evidence: 'event-1, event-2' },
        { key: 'insight-weak', text: 'Alex may not work on Mondays.', confidence: 0.4, evidence: 'single event' },
        { key: 'insight-existing-preference', text: 'Alex always checks the Dokploy logs after a deploy.', confidence: 0.95, evidence: 'x' },
      ],
    })));
    const r = await control.reflectNow();
    expect(r.ok).toBe(true);
    expect(r.saved).toEqual(['insight-deploy-log']);
    expect((await memory.get('insight-deploy-log')).category).toBe('insight');
    expect((await memory.get('insight-existing-preference')).category).toBe('preference');
    expect((await control.digests())[0]?.digest).toContain('deploy');
    expect(await control.reflectDue()).toBe(false);
  });
});

describe('model tier', () => {
  it('runs the theme summary on the strong model and entry organizing on the fast model', async () => {
    const { control, e } = await setup('tier');
    await control.save({ ...(await control.settings.get()), heavyModel: 'strong-model' });
    const a = await e('t-one', 'The first theme entry.');
    const b = await e('t-two', 'The second theme entry is here.');
    const models: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string; messages: Array<{ content: string }> };
      models.push(body.model);
      return body.messages[0]!.content.includes('common meaning') ? reply({ name: 'T', summary: 'S', links: [], conflicts: [] }) : reply({ actions: [] });
    }));
    await control.summarizeCluster({ cluster: { members: [a, b], anchor: a }, theme: null });
    await control.organizeSeed(a);
    expect(models).toEqual(['strong-model', 'glm-5.3-flash']);
  });

  it('does not use a retired heavy model (glm-5.2) even if it stays in settings; a heavy job goes with the long budget and its own session', async () => {
    const { control, e } = await setup('deprecated');
    await control.save({ ...(await control.settings.get()), heavyModel: 'glm-5.2' });
    const a = await e('d-one', 'The first heavy job entry.');
    const b = await e('d-two', 'The second heavy job entry is here.');
    const sent: Array<{ model: string; session: string | null }> = [];
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal('fetch', vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string; messages: Array<{ content: string }> };
      sent.push({ model: body.model, session: new Headers(init?.headers).get('x-opencode-session') });
      return body.messages[0]!.content.includes('common meaning') ? reply({ name: 'T', summary: 'S', links: [], conflicts: [] }) : reply({ actions: [] });
    }));
    await control.summarizeCluster({ cluster: { members: [a, b], anchor: a }, theme: null });
    await control.organizeSeed(a);
    expect(sent).toEqual([{ model: 'glm-5.3-flash', session: 'arnexbrain-memory-theme' }, { model: 'glm-5.3-flash', session: 'arnexbrain-memory-organize' }]);
    expect(timeout.mock.calls.map((c) => c[0])).toEqual([180_000, 60_000]);
  });
});
