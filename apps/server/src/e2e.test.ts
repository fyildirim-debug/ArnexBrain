/**
 * End to end: DCR → authorize (consent) → token (PKCE) → MCP initialize/tools.list/tools.call
 * Runs on the file store with a fake python skill; no network needed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmTemp } from './test/tmp.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-e2e-'));
process.env.ARNEX_STORE = 'file';
process.env.ARNEX_MASTER_KEY = 'test-master-key-test-master-key-0123456789';
process.env.PUBLIC_URL = 'http://localhost:9999';
process.env.SKILLS_DIR = path.join(tmp, 'skills');
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.RUNTIME_DIR = path.join(tmp, 'runtime');
process.env.ARNEX_LOCAL_ADMIN_EMAIL = 'admin@example.com';
process.env.ARNEX_LOCAL_ADMIN_PASSWORD = 'pw-secret';

fs.mkdirSync(path.join(tmp, 'skills', 'echo', 'scripts'), { recursive: true });
fs.writeFileSync(
  path.join(tmp, 'skills', 'echo', 'scripts', 'echo.py'),
  [
    'import sys, os, json',
    'print(json.dumps({"argv": sys.argv[1:], "token": os.environ.get("ECHO_TOKEN"), "cfg": json.load(open(os.path.join(os.path.dirname(__file__), "config.json")))}))',
    'if "fail" in sys.argv: sys.exit(3)',
  ].join('\n'),
);
fs.writeFileSync(
  path.join(tmp, 'skills', 'echo', 'skill.json'),
  JSON.stringify({
    name: 'echo',
    title: 'Echo',
    description: 'test skill',
    entry: 'scripts/echo.py',
    secrets: [{ key: 'ECHO_TOKEN', label: 'Token', required: true }],
    configFile: { path: 'scripts/config.json', template: { token: '${ECHO_TOKEN}' } },
    tools: [
      { name: 'say', description: 'echo', params: { what: { type: 'string', description: 'x', required: true } }, args: ['say', { param: 'what' }], readOnly: true },
      { name: 'fail', description: 'fails', params: {}, args: ['fail'] },
    ],
  }),
);

let app: { fetch: (req: Request) => Response | Promise<Response> };
let cookie = '';
const base = 'http://localhost:9999';
const b64u = (b: Buffer) => b.toString('base64url');

async function api(pathname: string, init: RequestInit = {}, withCookie = true): Promise<Response> {
  const headers = new Headers(init.headers);
  if (withCookie && cookie && !headers.has('cookie')) headers.set('cookie', cookie);
  return app.fetch(new Request(base + pathname, { ...init, headers, redirect: 'manual' }));
}

beforeAll(async () => {
  const { createStore } = await import('./store/index.js');
  const { SkillRegistry } = await import('./skills/registry.js');
  const { SkillRunner } = await import('./skills/runner.js');
  const { createApp } = await import('./app.js');
  const { VaultService } = await import('./vault/service.js');
  const { vaultSkill } = await import('./vault/skill.js');
  const { KnowledgeService } = await import('./knowledge/service.js');
  const { knowledgeSkill } = await import('./knowledge/skill.js');
  const store = await createStore();
  const vault = new VaultService(store);
  const knowledge = new KnowledgeService(store);
  const registry = new SkillRegistry(store, [vaultSkill(vault), knowledgeSkill(knowledge)]);
  await registry.load();
  app = createApp({ store, registry, runner: new SkillRunner(store), vault, knowledge });
});

afterAll(() => rmTemp(tmp));

describe('ArnexBrain end to end', () => {
  let clientId = '';
  let accessToken = '';
  let refreshToken = '';
  const verifier = b64u(randomBytes(32));
  const challenge = b64u(createHash('sha256').update(verifier).digest());
  const redirectUri = 'http://localhost:5555/callback';

  it('metadata endpoints work', async () => {
    const as = await (await api('/.well-known/oauth-authorization-server')).json();
    expect(as.issuer).toBe(base);
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    const pr = await (await api('/.well-known/oauth-protected-resource/mcp')).json();
    expect(pr.resource).toBe(`${base}/mcp`);
    expect(pr.scopes_supported).toContain('skill:echo');
  });

  it('/mcp without a token returns 401 + WWW-Authenticate', async () => {
    const res = await api('/mcp', { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
  });

  it('dynamic client registration (public client)', async () => {
    const res = await api('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude Code', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    clientId = body.client_id;
    expect(body.client_secret).toBeUndefined();
  });

  it('panel login + saving a secret', async () => {
    const login = await api('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.com', password: 'pw-secret' }) });
    expect(login.status).toBe(200);
    cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const put = await api('/api/skills/echo/secrets', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ values: { ECHO_TOKEN: 'tok-123' } }) });
    expect(put.status).toBe(200);
    const skills = await (await api('/api/skills')).json();
    const echo = skills.skills.find((s: { name: string }) => s.name === 'echo');
    expect(echo.secrets[0]).toMatchObject({ key: 'ECHO_TOKEN', set: true });
    expect(echo.secrets[0].preview).not.toContain('tok-123');
  });

  it('authorize: redirects to login without a session, shows the consent page with one', async () => {
    const qs = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      state: 'st1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: `${base}/mcp`,
    });
    const anon = await api(`/oauth/authorize?${qs}`, {}, false);
    expect(anon.status).toBe(302);
    expect(anon.headers.get('location')).toMatch(/^\/login\?next=/);

    const page = await api(`/oauth/authorize?${qs}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Claude Code');
    expect(html).toContain('name="skills" value="echo"');
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const csrfCookie = page.headers.get('set-cookie')!.split(';')[0]!;

    const form = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      state: 'st1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: `${base}/mcp`,
      csrf,
      decision: 'approve',
      skills: 'echo',
    });
    const approve = await api('/oauth/authorize', {
      method: 'POST',
      // The browser posts the consent form from its own origin; the origin check expects that
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${cookie}; ${csrfCookie}`, origin: base },
      body: form.toString(),
    });
    expect(approve.status).toBe(302);
    const loc = new URL(approve.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(redirectUri);
    expect(loc.searchParams.get('state')).toBe('st1');
    const code = loc.searchParams.get('code')!;
    expect(code).toBeTruthy();

    const tok = await api('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier, resource: `${base}/mcp` }).toString(),
    });
    expect(tok.status).toBe(200);
    const t = await tok.json();
    accessToken = t.access_token;
    refreshToken = t.refresh_token;
    expect(t.scope).toBe('mcp skill:echo');

    // the code is single-use
    const again = await api('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier }).toString(),
    });
    expect(again.status).toBe(400);
  });

  const rpc = (id: number, method: string, params: unknown = {}) =>
    api('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });

  async function readRpc(res: Response): Promise<any> {
    const text = await res.text();
    if (res.headers.get('content-type')?.includes('text/event-stream')) {
      const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
      return JSON.parse(data[data.length - 1]!);
    }
    return JSON.parse(text);
  }

  it('MCP initialize + tools/list + tools/call', async () => {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    expect(init.status).toBe(200);
    const initBody = await readRpc(init);
    expect(initBody.result.serverInfo.name).toBe('arnexbrain');
    expect(initBody.result.instructions).toContain('Echo');

    const list = await readRpc(await rpc(2, 'tools/list'));
    const names = list.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(['brain_route', 'echo_say', 'echo_fail']);
    // the vault scope was not selected at consent → its tools are not visible
    const say = list.result.tools.find((t: { name: string }) => t.name === 'echo_say');
    expect(say.inputSchema.required).toEqual(['what']);
    expect(say.annotations.readOnlyHint).toBe(true);

    const call = await readRpc(await rpc(3, 'tools/call', { name: 'echo_say', arguments: { what: 'hello' } }));
    expect(call.result.isError).toBe(false);
    const out = JSON.parse(call.result.content[0].text);
    expect(out.argv).toEqual(['say', 'hello']);
    expect(out.token).toBe('tok-123');
    expect(out.cfg).toEqual({ token: 'tok-123' });

    const fail = await readRpc(await rpc(4, 'tools/call', { name: 'echo_fail', arguments: {} }));
    expect(fail.result.isError).toBe(true);
    expect(fail.result.content[0].text).toContain('exit code 3');
  });

  it('audit log and connection list', async () => {
    const audit = await (await api('/api/audit')).json();
    expect(audit.entries.length).toBeGreaterThanOrEqual(2);
    expect(audit.entries[0].skill).toBe('echo');
    const conns = await (await api('/api/connections')).json();
    expect(conns.connections[0]).toMatchObject({ clientId, name: 'Claude Code', skills: ['echo'] });
  });

  it('refresh rotation and rejection of the old refresh token', async () => {
    const res = await api('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId }).toString(),
    });
    expect(res.status).toBe(200);
    const t = await res.json();
    expect(t.access_token).not.toBe(accessToken);
    const reuse = await api('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId }).toString(),
    });
    expect(reuse.status).toBe(400);
    // reuse revokes the whole family → the new access token is invalid too
    const probe = await api('/mcp', { method: 'POST', headers: { authorization: `Bearer ${t.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }) });
    expect(probe.status).toBe(401);
  });

  it('deleting the connection revokes its tokens', async () => {
    const del = await api(`/api/connections/${clientId}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    const res = await rpc(5, 'ping');
    expect(res.status).toBe(401);
  });
});
