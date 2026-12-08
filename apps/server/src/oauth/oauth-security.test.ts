/**
 * Gateway security (with a production-like https origin): origin check of the consent form,
 * __Host- cookies and session-bound CSRF, open redirects, consent screen defaults,
 * client registration limit, cache flush on revocation, atomic refresh consumption, GCM tag,
 * session payload validation, CSP and the startup warning.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmTemp } from '../test/tmp.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-oauth-'));
process.env.ARNEX_STORE = 'file';
process.env.ARNEX_MASTER_KEY = 'test-master-key-test-master-key-0123456789';
process.env.PUBLIC_URL = 'https://mcp.example.test';
process.env.SKILLS_DIR = path.join(tmp, 'skills');
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.RUNTIME_DIR = path.join(tmp, 'runtime');
process.env.ARNEX_LOCAL_ADMIN_EMAIL = 'admin@example.com';
process.env.ARNEX_LOCAL_ADMIN_PASSWORD = 'pw-secret';
process.env.ARNEX_MAX_CLIENTS = '8';
delete process.env.ARNEX_ALLOWED_EMAILS;

fs.mkdirSync(path.join(tmp, 'skills', 'echo', 'scripts'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'skills', 'echo', 'scripts', 'echo.py'), 'print("ok")\n');
fs.writeFileSync(
  path.join(tmp, 'skills', 'echo', 'skill.json'),
  JSON.stringify({
    name: 'echo',
    title: 'Echo',
    description: 'test skill',
    entry: 'scripts/echo.py',
    tools: [{ name: 'say', description: 'echo', params: {}, args: ['say'], readOnly: true }],
  }),
);

const base = 'https://mcp.example.test';
const b64u = (b: Buffer) => b.toString('base64url');
const verifier = b64u(randomBytes(32));
const challenge = b64u(createHash('sha256').update(verifier).digest());
const CLAUDE_CB = 'https://claude.ai/api/mcp/auth_callback';
const EVIL_CB = 'https://evil.example/cb';

type Fetcher = { fetch: (req: Request) => Response | Promise<Response> };
let app: Fetcher;
let store: import('../store/file.js').FileStore;
let clientId = '';
let session = '';
let ipSeq = 0;

function req(pathname: string, init: RequestInit = {}): Promise<Response> {
  return Promise.resolve(app.fetch(new Request(base + pathname, { redirect: 'manual', ...init })));
}
const cookieOf = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
const pair = (setCookie: string) => setCookie.split(';')[0]!;

async function login(): Promise<string> {
  const res = await req('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': `198.51.100.${++ipSeq}` },
    body: JSON.stringify({ email: 'admin@example.com', password: 'pw-secret' }),
  });
  expect(res.status).toBe(200);
  return pair(cookieOf(res, '__Host-arnex_session')!);
}

const authorizeQs = (redirectUri = CLAUDE_CB, extra: Record<string, string> = {}) =>
  new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state: 'st1', code_challenge: challenge, code_challenge_method: 'S256', ...extra }).toString();

async function consent(sessionCookie: string, redirectUri = CLAUDE_CB): Promise<{ html: string; csrf: string; csrfCookie: string }> {
  const res = await req(`/oauth/authorize?${authorizeQs(redirectUri)}`, { headers: { cookie: sessionCookie } });
  expect(res.status).toBe(200);
  const html = await res.text();
  return { html, csrf: /name="csrf" value="([^"]+)"/.exec(html)![1]!, csrfCookie: pair(cookieOf(res, '__Host-arnex_csrf')!) };
}

function approveForm(csrf: string, redirectUri = CLAUDE_CB): string {
  return new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state: 'st1', code_challenge: challenge, code_challenge_method: 'S256', csrf, decision: 'approve', skills: 'echo' }).toString();
}

function post(body: string, cookie: string, headers: Record<string, string> = { origin: base }): Promise<Response> {
  return req('/oauth/authorize', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, ...headers }, body });
}

beforeAll(async () => {
  const { createStore } = await import('../store/index.js');
  const { SkillRegistry } = await import('../skills/registry.js');
  const { SkillRunner } = await import('../skills/runner.js');
  const { createApp } = await import('../app.js');
  const { VaultService } = await import('../vault/service.js');
  const { vaultSkill } = await import('../vault/skill.js');
  const { MemoryService } = await import('../memory/service.js');
  const { KnowledgeService } = await import('../knowledge/service.js');
  const { knowledgeSkill } = await import('../knowledge/skill.js');
  store = (await createStore()) as import('../store/file.js').FileStore;
  const vault = new VaultService(store);
  const memory = new MemoryService(store);
  const knowledge = new KnowledgeService(store, memory);
  const registry = new SkillRegistry(store, [vaultSkill(vault), knowledgeSkill(knowledge)]);
  await registry.load();
  app = createApp({ store, registry, runner: new SkillRunner(store), vault, knowledge, memory });

  const reg = await req('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.200' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CLAUDE_CB, EVIL_CB], token_endpoint_auth_method: 'none' }),
  });
  expect(reg.status).toBe(201);
  clientId = (await reg.json()).client_id;
  session = await login();
});

afterAll(() => rmTemp(tmp));

describe('cookies: the __Host- prefix and the transition', () => {
  it('the session cookie is written with the __Host- name, Secure, Path=/, no Domain and SameSite=Lax', async () => {
    const res = await req('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.250' },
      body: JSON.stringify({ email: 'admin@example.com', password: 'pw-secret' }),
    });
    const c = cookieOf(res, '__Host-arnex_session')!;
    expect(c).toMatch(/; Path=\/(;|$)/);
    expect(c).toMatch(/; Secure/);
    expect(c).toMatch(/; HttpOnly/);
    expect(c).toMatch(/; SameSite=Lax/);
    expect(c).not.toMatch(/Domain=/i);
    // the old name is deleted in the same response
    expect(cookieOf(res, 'arnex_session')).toMatch(/Max-Age=0/);
  });

  it('the CSRF cookie is written with the __Host- name and SameSite=Strict', async () => {
    const res = await req(`/oauth/authorize?${authorizeQs()}`, { headers: { cookie: session } });
    const c = cookieOf(res, '__Host-arnex_csrf')!;
    expect(c).toMatch(/; Path=\/(;|$)/);
    expect(c).toMatch(/; Secure/);
    expect(c).toMatch(/; SameSite=Strict/);
    expect(c).not.toMatch(/Domain=/i);
  });

  it('a session under the old name is read and moved to the new name; a new-version payload planted under the old name is rejected', async () => {
    const { encrypt } = await import('../crypto.js');
    const user = { id: 'local-admin', email: 'admin@example.com', name: 'Local admin' };
    const legacy = encrypt(JSON.stringify({ s: 'local', u: user, exp: Date.now() + 60_000 }));
    const res = await req('/api/me', { headers: { cookie: `arnex_session=${legacy}` } });
    expect(res.status).toBe(200);
    expect(cookieOf(res, '__Host-arnex_session')).toContain(legacy);
    expect(cookieOf(res, 'arnex_session')).toMatch(/Max-Age=0/);

    // The new code writes only to the __Host- name: the same value planted under the old name (cookie tossing) is not accepted
    const fresh = session.slice('__Host-arnex_session='.length);
    expect((await req('/api/me', { headers: { cookie: session } })).status).toBe(200); // let it enter the cache too
    expect((await req('/api/me', { headers: { cookie: `arnex_session=${fresh}` } })).status).toBe(401);
  });

  it('a session is invalid if exp is not a number or is missing', async () => {
    const { encrypt } = await import('../crypto.js');
    const user = { id: 'local-admin', email: 'admin@example.com', name: 'x' };
    for (const payload of [{ s: 'local', u: user, exp: String(Date.now() + 60_000), v: 2 }, { s: 'local', u: user, v: 2 }, { s: 'local', u: user, exp: Date.now() - 1, v: 2 }, { s: 'local', exp: Date.now() + 60_000, v: 2 }]) {
      const raw = encrypt(JSON.stringify(payload));
      expect((await req('/api/me', { headers: { cookie: `__Host-arnex_session=${raw}` } })).status, JSON.stringify(payload)).toBe(401);
    }
  });
});

describe('POST /oauth/authorize origin check', () => {
  it('another origin, a cross-site request and a request without headers get 403', async () => {
    const { csrf, csrfCookie } = await consent(session);
    const cookie = `${session}; ${csrfCookie}`;
    for (const headers of [{ origin: 'https://evil.example' }, { origin: 'https://sub.mcp.example.test' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'null', 'sec-fetch-site': 'cross-site' }, {}]) {
      const res = await post(approveForm(csrf), cookie, headers);
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(res.headers.get('location')).toBeNull();
      expect(await res.text()).toContain('Request rejected');
    }
  });

  it('the same origin, same-origin/none without Origin and Origin:null + same-origin pass', async () => {
    for (const headers of [{ origin: base }, { 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'none' }, { origin: 'null', 'sec-fetch-site': 'same-origin' }]) {
      const { csrf, csrfCookie } = await consent(session);
      const res = await post(approveForm(csrf), `${session}; ${csrfCookie}`, headers);
      expect(res.status, JSON.stringify(headers)).toBe(302);
      const loc = new URL(res.headers.get('location')!);
      expect(loc.origin + loc.pathname).toBe(CLAUDE_CB);
      expect(loc.searchParams.get('code')).toBeTruthy();
    }
  });
});

describe('CSRF is bound to the session', () => {
  it('a planted csrf cookie or the token of another session does not match', async () => {
    const { csrf, csrfCookie } = await consent(session);
    const nonce = csrf.split('.')[0]!;
    // The old double-submit form: cookie = form value. Without the session binding it is no longer enough.
    expect((await post(approveForm('tossed'), `${session}; __Host-arnex_csrf=tossed`)).status).toBe(400);
    expect((await post(approveForm(nonce), `${session}; ${csrfCookie}`)).status).toBe(400);
    expect((await post(approveForm(`${nonce}.${'A'.repeat(43)}`), `${session}; ${csrfCookie}`)).status).toBe(400);
    expect((await post(approveForm(`${csrf}.extra`), `${session}; ${csrfCookie}`)).status).toBe(400);
    // The same token with another (valid) session
    const other = await login();
    expect(other).not.toBe(session);
    const res = await post(approveForm(csrf), `${other}; ${csrfCookie}`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Form expired');
    // The same token with the right session passes
    expect((await post(approveForm(csrf), `${session}; ${csrfCookie}`)).status).toBe(302);
  });
});

describe('GET /oauth/authorize does not redirect openly', () => {
  it('an error page when client_id is missing/unknown or redirect_uri is unregistered', async () => {
    const cases = [
      `redirect_uri=${encodeURIComponent('https://attacker.example/x')}&response_type=code&state=s`,
      `client_id=unknown&redirect_uri=${encodeURIComponent('https://attacker.example/x')}&response_type=code`,
      authorizeQs('https://attacker.example/x'),
      `client_id=${clientId}&response_type=code`,
    ];
    for (const qs of cases) {
      const res = await req(`/oauth/authorize?${qs}`);
      expect(res.status, qs).toBeGreaterThanOrEqual(400);
      expect(res.headers.get('location'), qs).toBeNull();
      expect(await res.text()).toContain('Invalid request');
    }
  });

  it('an error after the client and address are verified redirects to the registered address', async () => {
    const res = await req(`/oauth/authorize?${authorizeQs(CLAUDE_CB, { response_type: 'token' })}`);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(CLAUDE_CB);
    expect(loc.searchParams.get('error')).toBe('invalid_request');
    expect(loc.searchParams.get('state')).toBe('st1');
  });
});

describe('consent screen', () => {
  it('the Vault and knowledge are not selected by default; another ready skill is', async () => {
    const { html } = await consent(session);
    expect(html).toMatch(/name="skills" value="echo" checked>/);
    expect(html).toMatch(/name="skills" value="vault" >/);
    expect(html).toMatch(/name="skills" value="knowledge" >/);
    expect(html).toContain('sensitive');
  });

  it('on a link opened for a single skill (resource=/mcp/vault, /mcp/knowledge) the sensitive skill comes selected', async () => {
    for (const name of ['vault', 'knowledge']) {
      const res = await req(`/oauth/authorize?${authorizeQs(CLAUDE_CB, { resource: `${base}/mcp/${name}` })}`, { headers: { cookie: session } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toMatch(new RegExp(`name="skills" value="${name}" checked>`));
      expect(html).not.toMatch(/name="skills" value="echo"/);
      expect(html).toContain('sensitive');
    }
  });

  it('the return address is shown prominently; an unknown address shows a warning', async () => {
    const known = (await consent(session, CLAUDE_CB)).html;
    expect(known).toMatch(/class="host">claude\.ai</);
    expect(known).not.toContain('Warning');
    const unknown = (await consent(session, EVIL_CB)).html;
    expect(unknown).toMatch(/class="dest unknown"/);
    expect(unknown).toMatch(/class="host">evil\.example</);
    expect(unknown).toContain('Warning');
  });

  it('known client addresses', async () => {
    const { isKnownClientRedirect } = await import('../pages.js');
    for (const u of [CLAUDE_CB, 'https://claude.com/cb', 'https://chatgpt.com/connector_platform_oauth_redirect', 'https://platform.openai.com/cb', 'http://localhost:33418/callback', 'http://127.0.0.1:5555/cb']) {
      expect(isKnownClientRedirect(u), u).toBe(true);
    }
    for (const u of [EVIL_CB, 'https://claude.ai.evil.example/cb', 'https://notclaude.ai/cb', 'http://claude.ai/cb', 'broken']) {
      expect(isKnownClientRedirect(u), u).toBe(false);
    }
  });
});

describe('token revocation and refresh', () => {
  async function freshPair(s: import('../store/types.js').Store, cid: string) {
    const { issueCode, exchangeToken } = await import('./service.js');
    const code = await issueCode(s, { client_id: cid, redirect_uri: CLAUDE_CB, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' }, { id: 'u1', email: 'admin@example.com' }, 'mcp skill:echo');
    return exchangeToken(s, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: cid }, null);
  }

  it('revoke and refresh reuse immediately drop the cached access token', async () => {
    const { FileStore } = await import('../store/file.js');
    const { registerClient, revoke, exchangeToken, validateBearer } = await import('./service.js');
    const s = new FileStore(path.join(tmp, 'revoke.json'));
    await s.init();
    const { client } = await registerClient(s, { redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: 'none' });

    const a = await freshPair(s, client.clientId);
    expect(await validateBearer(s, a.access_token)).not.toBeNull(); // cached for 30 s
    await revoke(s, { token: a.refresh_token, client_id: client.clientId }, null);
    expect(await validateBearer(s, a.access_token)).toBeNull();

    const b = await freshPair(s, client.clientId);
    const rotated = await exchangeToken(s, { grant_type: 'refresh_token', refresh_token: b.refresh_token, client_id: client.clientId }, null);
    expect(await validateBearer(s, rotated.access_token)).not.toBeNull();
    expect(await validateBearer(s, b.access_token)).not.toBeNull();
    // The old refresh token is reused: the chain is revoked and the cache empties without waiting
    await expect(exchangeToken(s, { grant_type: 'refresh_token', refresh_token: b.refresh_token, client_id: client.clientId }, null)).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(await validateBearer(s, rotated.access_token)).toBeNull();
    expect(await validateBearer(s, b.access_token)).toBeNull();
  });

  it('in the file store the same refresh token cannot be exchanged twice concurrently', async () => {
    const { FileStore } = await import('../store/file.js');
    const { registerClient, exchangeToken } = await import('./service.js');
    const s = new FileStore(path.join(tmp, 'race.json'));
    await s.init();
    const { client } = await registerClient(s, { redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: 'none' });
    const p = await freshPair(s, client.clientId);
    const body = { grant_type: 'refresh_token', refresh_token: p.refresh_token, client_id: client.clientId };
    const results = await Promise.allSettled([exchangeToken(s, body, null), exchangeToken(s, body, null)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'invalid_grant' });
  });

  it('in the Appwrite store consumption has a single winner; the loser of the race does not drop the chain; revocation errors are not swallowed', async () => {
    const { AppwriteStore } = await import('../store/appwrite.js');
    const { AppwriteError } = await import('../appwrite/rest.js');
    const { registerClient, exchangeToken, validateBearer } = await import('./service.js');

    /** An in-memory fake that imitates the 404/409 behaviour of Appwrite TablesDB; every call waits one tick */
    class FakeApi {
      rows = new Map<string, Record<string, unknown>>();
      failUpdates: number | null = null;
      private tick = () => new Promise<void>((r) => setImmediate(r));
      private view = (id: string, r: Record<string, unknown>) => ({ ...r, $id: id, $createdAt: '2026-01-01T00:00:00.000Z', $updatedAt: '2026-01-01T00:00:00.000Z' });
      async getRow(t: string, id: string) {
        await this.tick();
        const r = this.rows.get(`${t}/${id}`);
        return r ? this.view(id, r) : null;
      }
      async createRow(t: string, id: string, data: Record<string, unknown>) {
        await this.tick();
        if (this.rows.has(`${t}/${id}`)) throw new AppwriteError(409, 'row_already_exists', 'exists');
        this.rows.set(`${t}/${id}`, { ...data });
        return this.view(id, data);
      }
      async upsertRow(t: string, id: string, data: Record<string, unknown>) {
        await this.tick();
        this.rows.set(`${t}/${id}`, { ...(this.rows.get(`${t}/${id}`) ?? {}), ...data });
        return this.view(id, data);
      }
      async updateRow(t: string, id: string, data: Record<string, unknown>) {
        await this.tick();
        if (this.failUpdates) throw new AppwriteError(this.failUpdates, 'general_error', 'broken');
        const r = this.rows.get(`${t}/${id}`);
        if (!r) throw new AppwriteError(404, 'row_not_found', 'missing');
        Object.assign(r, data);
        return this.view(id, r);
      }
      async deleteRow(t: string, id: string) {
        await this.tick();
        return this.rows.delete(`${t}/${id}`);
      }
      async allRows() {
        return [...this.rows.entries()].filter(([k]) => k.startsWith('oauth_clients/')).map(([k, r]) => this.view(k.split('/')[1]!, r));
      }
    }
    const fake = new FakeApi();
    const s = new AppwriteStore(fake as unknown as import('../appwrite/rest.js').AppwriteRest);
    const { client } = await registerClient(s, { redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: 'none' });

    // Store level: of two concurrent consumptions only one gets the row
    const p = await freshPair(s, client.clientId);
    const { hashSecret } = await import('../crypto.js');
    const h = hashSecret(p.refresh_token);
    const [x, y] = await Promise.all([s.consumeToken(h), s.consumeToken(h)]);
    expect([x, y].filter(Boolean)).toHaveLength(1);
    expect((await s.getToken(h))?.revokedAt).toBeTruthy();
    expect(await s.consumeToken(h)).toBeNull();

    // Service level: the request that loses the race gets an error but the winner's new token stays valid
    const q = await freshPair(s, client.clientId);
    const body = { grant_type: 'refresh_token', refresh_token: q.refresh_token, client_id: client.clientId };
    const results = await Promise.allSettled([exchangeToken(s, body, null), exchangeToken(s, body, null)]);
    const won = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{ access_token: string }>[];
    expect(won).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'invalid_grant' });
    expect(await validateBearer(s, won[0]!.value.access_token)).not.toBeNull();

    // revokeToken: a missing token is silent, other errors propagate
    await expect(s.revokeToken('0'.repeat(64))).resolves.toBeUndefined();
    fake.failUpdates = 500;
    await expect(s.revokeToken(hashSecret(q.access_token))).rejects.toThrow('broken');
  });
});

describe('client registration limit', () => {
  it('when the limit is reached a new registration is rejected and existing clients are not deleted', async () => {
    const { config } = await import('../config.js');
    expect(config.maxClients).toBe(8);
    const now = new Date().toISOString();
    for (let i = (await store.listClients()).length; i < config.maxClients; i++) {
      await store.putClient({ clientId: `filler${i}`, clientSecretHash: null, name: `filler ${i}`, redirectUris: [CLAUDE_CB], tokenEndpointAuthMethod: 'none', grantTypes: ['authorization_code'], createdAt: now, metadata: {} });
    }
    const before = (await store.listClients()).map((c) => c.clientId).sort();
    const res = await req('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.201' },
      body: JSON.stringify({ client_name: 'extra', redirect_uris: [CLAUDE_CB] }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('invalid_client_metadata');
    expect(body.error_description).toContain('limit');
    expect((await store.listClients()).map((c) => c.clientId).sort()).toEqual(before);
  });

  it('old records that never got authorized do not count toward the limit and are not deleted', async () => {
    const { config } = await import('../config.js');
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    // Age the filler records that fill the limit to more than a day old; let one have a token (it stays live)
    for (const c of await store.listClients()) if (c.clientId.startsWith('filler')) await store.putClient({ ...c, createdAt: old });
    await store.putToken({ tokenHash: 'h'.repeat(64), kind: 'refresh', clientId: 'filler1', userId: 'u', userEmail: 'admin@example.com', scope: 'mcp', resource: `${base}/mcp`, family: 'f-filler', expiresAt: new Date(Date.now() + 86_400_000).toISOString(), createdAt: old, lastUsedAt: null, revokedAt: null });
    const before = await store.listClients();
    expect(before.length).toBeGreaterThanOrEqual(config.maxClients);
    const reg = (name: string) => req('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.202' },
      body: JSON.stringify({ client_name: name, redirect_uris: [CLAUDE_CB] }),
    });
    expect((await reg('new connection')).status).toBe(201);
    // None of the old records was deleted
    const after = (await store.listClients()).map((c) => c.clientId);
    for (const c of before) expect(after).toContain(c.clientId);
  });
});

describe('encryption and headers', () => {
  it('the GCM tag must be 16 bytes; data written in the old format can still be read', async () => {
    const { encrypt, decrypt } = await import('../crypto.js');
    const blob = encrypt('hello');
    expect(decrypt(blob)).toBe('hello');
    const [v, iv, tag, ct] = blob.split('.');
    const short = b64u(Buffer.from(tag!, 'base64url').subarray(0, 12));
    expect(() => decrypt([v, iv, short, ct].join('.'))).toThrow();
    expect(() => decrypt([v, b64u(randomBytes(16)), tag, ct].join('.'))).toThrow();

    // Data produced by the code before the change (without authTagLength) with the same key derivation
    const key = Buffer.from(hkdfSync('sha256', Buffer.from(process.env.ARNEX_MASTER_KEY!, 'utf8'), 'arnexbrain', 'secret-encryption-v1', 32));
    const oldIv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, oldIv);
    const oldCt = Buffer.concat([cipher.update('old record', 'utf8'), cipher.final()]);
    expect(decrypt(`v1.${b64u(oldIv)}.${b64u(cipher.getAuthTag())}.${b64u(oldCt)}`)).toBe('old record');
  });

  it("CSP script-src does not contain 'unsafe-inline'; the referrer goes only to the same origin", async () => {
    const res = await req('/healthz');
    const csp = res.headers.get('content-security-policy')!;
    const scriptSrc = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src'))!;
    expect(scriptSrc).toBe("script-src 'self'");
    expect(csp).toMatch(/style-src 'self' 'unsafe-inline'/);
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
  });

  it('there is no inline script in the panel and server pages', async () => {
    const { consentPage, errorPage } = await import('../pages.js');
    const indexHtml = fs.readFileSync(path.resolve(__dirname, '../../../web/index.html'), 'utf8');
    const pages = [
      indexHtml,
      errorPage('x', 'y').html,
      consentPage({ user: { email: 'a@b.c', name: 'a' }, clientName: 'c', clientId: 'id', redirectUri: CLAUDE_CB, resource: `${base}/mcp`, skills: [], hidden: {}, csrf: 'x' }),
    ];
    for (const html of pages) {
      for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) expect(tag).toMatch(/\bsrc=/);
      expect(html).not.toMatch(/\son[a-z]+=/i);
    }
  });

  it('Appwrite + production + empty ARNEX_ALLOWED_EMAILS produces a warning at startup (does not shut down)', async () => {
    const { securityWarnings } = await import('../config.js');
    expect(securityWarnings({ isProd: true, store: 'appwrite', allowedEmails: [] })[0]).toContain('ARNEX_ALLOWED_EMAILS');
    expect(securityWarnings({ isProd: true, store: 'appwrite', allowedEmails: ['alex@example.com'] })).toEqual([]);
    expect(securityWarnings({ isProd: false, store: 'appwrite', allowedEmails: [] })).toEqual([]);
    expect(securityWarnings({ isProd: true, store: 'file', allowedEmails: [] })).toEqual([]);
  });
});
