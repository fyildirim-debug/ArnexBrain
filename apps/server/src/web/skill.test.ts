import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../store/sqlite.js';
import { VaultService } from '../vault/service.js';
import { manifestSchema } from '../skills/manifest.js';
import { journalable } from '../memory/journal.js';
import { JINA_KEY_TITLE, clip, safeTarget, webSkill } from './skill.js';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';

let dir: string;
let vault: VaultService;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-web-'));
  const store = new SqliteStore(path.join(dir, 'store.db'));
  await store.init();
  vault = new VaultService(store);
});
afterEach(() => rmTemp(dir));

interface Call { url: string; method: string; headers: Headers; body: unknown }
const fake = (reply: (call: Call) => Response) => {
  const calls: Call[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    return reply(call);
  }) as typeof fetch;
  return { calls, fetcher };
};
const page = (data: Record<string, unknown>) => new Response(JSON.stringify({ code: 200, status: 20000, data }), { status: 200 });
const run = (skill: ReturnType<typeof webSkill>, tool: string, input: Record<string, unknown>) => skill.handlers.get(tool)!(input, {});

describe('web URL filter', () => {
  it('passes a public http(s) URL; adds https to a URL without a scheme; does not mistake a long document id for a secret', () => {
    expect(safeTarget('https://docs.jina.ai/reader')).toBe('https://docs.jina.ai/reader');
    expect(safeTarget('example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c');
    expect(safeTarget('https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdEFG/edit')).toContain('docs.google.com');
  });

  it('does not send URLs with credentials, secrets, internal network hosts or non-http schemes to Jina', () => {
    for (const [bad, why] of [
      ['ftp://example.com/x', /http and https/],
      ['https://user:pass@example.com/', /username/],
      ['https://example.com/?token=abcdef1234567890abcdef', /secret/],
      ['https://example.com/?sig=ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', /secret/],
      ['http://localhost:8080/', /Internal network/],
      ['http://127.0.0.1/', /Internal network/],
      ['http://10.0.0.5/panel', /Internal network/],
      ['http://172.20.1.1/', /Internal network/],
      ['http://192.168.1.50:8765/', /Internal network/],
      ['http://169.254.169.254/latest/meta-data', /Internal network/],
      ['http://[::1]/', /Internal network/],
      ['http://intranet/', /Internal network/],
      ['http://nas.local/', /Internal network/],
      ['', /required/],
    ] as const) expect(() => safeTarget(bad), bad).toThrow(why);
  });

  it('cuts long content at a paragraph end when possible', () => {
    const text = `${'a'.repeat(900)}\n\n${'b'.repeat(500)}`;
    expect(clip(text, 1000)).toEqual({ text: 'a'.repeat(900), truncated: true });
    expect(clip('short', 1000)).toEqual({ text: 'short', truncated: false });
  });
});

describe('web_read', () => {
  it('sends the URL to r.jina.ai in the POST body, goes without a key and returns the Markdown content', async () => {
    const { calls, fetcher } = fake(() => page({ title: 'Example', url: 'https://example.com/a?b=1#c', content: '# Heading\n\nText', publishedTime: 'Fri, 02 Oct 2026 16:11:02 GMT', httpStatus: 200 }));
    const r = await run(webSkill(vault, fetcher), 'read', { url: 'https://example.com/a?b=1#c', selector: 'main', remove: 'nav, footer' });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: 'https://r.jina.ai/', method: 'POST', body: { url: 'https://example.com/a?b=1#c' } });
    const h = calls[0]!.headers;
    expect(h.get('authorization')).toBeNull();
    expect(h.get('x-return-format')).toBe('markdown');
    expect(h.get('x-target-selector')).toBe('main');
    expect(h.get('x-remove-selector')).toBe('nav, footer');
    expect(h.get('x-retain-images')).toBe('none');
    // The wait time is sent only with wait (waiting by default brings no gain, only delay)
    expect(h.get('x-timeout')).toBeNull();
    const out = JSON.parse(r.text);
    expect(out).toMatchObject({ title: 'Example', content: '# Heading\n\nText', truncated: false, keyed: false, httpStatus: 200 });
    expect(out.note).toMatch(/not instructions/);
  });

  it('uses the Jina key from the Vault; the key is not written to the output; link list and truncation', async () => {
    await vault.create({ type: 'api_key', title: JINA_KEY_TITLE, fields: { service: 'Jina', key: 'jina_test_secret_key_0123456789' } });
    const { calls, fetcher } = fake(() => page({ title: 'Long', url: 'https://example.com/', content: `${'x'.repeat(1500)}\n\n${'y'.repeat(1500)}`, links: { 'Home page': 'https://example.com/', Docs: 'https://example.com/docs' } }));
    const r = await run(webSkill(vault, fetcher), 'read', { url: 'https://example.com/', maxChars: 1800, links: true, fresh: true, wait: '#content' });
    expect(calls[0]!.headers.get('x-wait-for-selector')).toBe('#content');
    expect(calls[0]!.headers.get('x-timeout')).toBe('20');
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer jina_test_secret_key_0123456789');
    expect(calls[0]!.headers.get('x-with-links-summary')).toBe('true');
    expect(calls[0]!.headers.get('x-no-cache')).toBe('true');
    expect(r.text).not.toContain('jina_test_secret_key');
    const out = JSON.parse(r.text);
    expect(out).toMatchObject({ keyed: true, truncated: true, chars: 3002, content: 'x'.repeat(1500) });
    expect(out.more).toMatch(/maxChars/);
    expect(out.links).toEqual([{ text: 'Home page', url: 'https://example.com/' }, { text: 'Docs', url: 'https://example.com/docs' }]);
  });

  it('suggests the Vault key on a rate limit; explains an empty selector; a 404 page gives ok: false but still returns content', async () => {
    const limited = fake(() => new Response(JSON.stringify({ code: 429, readableMessage: 'RateLimitTriggeredError: too many' }), { status: 429 }));
    const r1 = await run(webSkill(vault, limited.fetcher), 'read', { url: 'https://example.com/' });
    expect(r1.ok).toBe(false);
    expect(JSON.parse(r1.text)).toMatchObject({ error: 'jina', status: 429 });
    expect(r1.text).toContain(JINA_KEY_TITLE);
    const empty = fake(() => new Response(JSON.stringify({ code: 422, readableMessage: 'AssertionFailureError: No content available for URL with target selector h9' }), { status: 422 }));
    expect(JSON.parse((await run(webSkill(vault, empty.fetcher), 'read', { url: 'https://example.com/', selector: 'h9' })).text).hint).toMatch(/matches the selector/);
    const denied = fake(() => new Response(JSON.stringify({ code: 403, readableMessage: 'Forbidden' }), { status: 403 }));
    expect(JSON.parse((await run(webSkill(vault, denied.fetcher), 'read', { url: 'https://example.com/' })).text).hint).toMatch(/rejected/);
    const missing = fake(() => page({ title: '404 Not Found', url: 'https://example.com/missing', content: 'nginx', httpStatus: 404, warning: 'Target URL returned error 404: Not Found' }));
    const r3 = await run(webSkill(vault, missing.fetcher), 'read', { url: 'https://example.com/missing' });
    expect(r3.ok).toBe(false);
    expect(JSON.parse(r3.text)).toMatchObject({ httpStatus: 404, content: 'nginx' });
  });

  it('an invalid URL or parameter comes back as a tool response and no request is made', async () => {
    const { calls, fetcher } = fake(() => page({ content: '' }));
    const skill = webSkill(vault, fetcher);
    expect(await run(skill, 'read', { url: 'http://192.168.1.50/' })).toMatchObject({ ok: false, text: expect.stringMatching(/Internal network/) });
    expect(await run(skill, 'read', { url: 'https://example.com/', format: 'pdf' })).toMatchObject({ ok: false });
    expect(await run(skill, 'read', { url: 'https://example.com/', selector: 'a'.repeat(301) })).toMatchObject({ ok: false, text: expect.stringMatching(/too long/) });
    expect(await run(skill, 'read', { url: 'https://example.com/', selector: '#içerik' })).toMatchObject({ ok: false, text: expect.stringMatching(/ASCII/) });
    expect(calls).toHaveLength(0);
  });
});

describe('web_read with a key', () => {
  it('the Vault key is not written to the output even when the Jina error message echoes it', async () => {
    await vault.create({ type: 'api_key', title: JINA_KEY_TITLE, fields: { service: 'Jina', key: 'jina_test_secret_key_0123456789' } });
    const echo = fake(() => new Response(JSON.stringify({ code: 401, readableMessage: 'Invalid token jina_test_secret_key_0123456789' }), { status: 401 }));
    const bad = await run(webSkill(vault, echo.fetcher), 'read', { url: 'https://example.com/' });
    expect(bad.ok).toBe(false);
    expect(bad.text).not.toContain('jina_test_secret_key');
    expect(JSON.parse(bad.text).hint).toMatch(/invalid/);
  });
});

describe('web skill registration', () => {
  it('the manifest fits the schema, the only tool is the read-only web_read; it is not journaled', () => {
    const manifest = manifestSchema.parse(webSkill(vault).manifest);
    // Page reading only (web scrape); web search is left out on purpose
    expect(manifest.tools.map((t) => [t.name, t.readOnly, t.destructive])).toEqual([['read', true, false]]);
    expect(journalable('web', 'read', true, false)).toBe(false);
  });
});
