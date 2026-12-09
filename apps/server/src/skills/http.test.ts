import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildRequest } from './runner.js';
import { manifestFromOpenApi } from './openapi.js';
import { manifestSchema } from './manifest.js';
import { rmTemp } from '../test/tmp.js';

describe('buildRequest', () => {
  const httpCfg = { baseUrl: 'https://api.example.com/v1', headers: { Authorization: 'Bearer ${TOKEN}' }, query: {} };
  it('distributes path/query/body and fills in secrets', () => {
    const { url, init } = buildRequest(
      httpCfg,
      { method: 'POST', path: '/zones/{zone}/records', query: ['type', 'tags'], body: ['name', 'content', 'proxied'], headers: {}, encoding: 'json' },
      { zone: 'a b', type: 'A', tags: ['x', 'y'], name: 'www', content: '1.2.3.4', proxied: false, ignored: 1 },
      { TOKEN: 'tok' },
    );
    expect(url).toBe('https://api.example.com/v1/zones/a%20b/records?type=A&tags=x&tags=y');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body as string)).toEqual({ name: 'www', content: '1.2.3.4', proxied: false });
  });
  it('rawBody and form encoding', () => {
    const raw = buildRequest(httpCfg, { method: 'PUT', path: '/x', query: [], body: [], rawBody: 'data', headers: {}, encoding: 'json' }, { data: { a: 1 } }, {});
    expect(raw.init.body).toBe('{"a":1}');
    const form = buildRequest(httpCfg, { method: 'POST', path: '/x', query: [], body: ['a', 'b'], headers: {}, encoding: 'form' }, { a: 1, b: 'two' }, {});
    expect(form.init.body).toBe('a=1&b=two');
    expect((form.init.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded');
  });
  it('throws on a missing path parameter', () => {
    expect(() => buildRequest(httpCfg, { method: 'GET', path: '/z/{id}', query: [], body: [], headers: {}, encoding: 'json' }, {}, {})).toThrow(/is required/);
  });
  it("a path parameter of '.' / '..' (including encoded forms) cannot escape the baseUrl prefix", () => {
    const req = { method: 'DELETE' as const, path: '/zones/{zone}/records', query: [], body: [], headers: {}, encoding: 'json' as const };
    for (const zone of ['..', '.', '%2e%2e', '%2E.', '%252e%252e', '..%2f..', 'a/../..', '..\\x']) {
      expect(() => buildRequest(httpCfg, req, { zone }, {}), zone).toThrow(/cannot be '\.' or '\.\.'/);
    }
    // ordinary values containing dots pass
    expect(buildRequest(httpCfg, req, { zone: 'a.b' }, {}).url).toBe('https://api.example.com/v1/zones/a.b/records');
    expect(buildRequest(httpCfg, req, { zone: '...' }, {}).url).toBe('https://api.example.com/v1/zones/.../records');
  });
  it('a relative path in the template cannot escape the baseUrl prefix either', () => {
    expect(() => buildRequest(httpCfg, { method: 'GET', path: '/../admin', query: [], body: [], headers: {}, encoding: 'json' }, {}, {})).toThrow(/escapes the baseUrl prefix/);
    expect(() => buildRequest(httpCfg, { method: 'GET', path: '/%2e%2e/admin', query: [], body: [], headers: {}, encoding: 'json' }, {}, {})).toThrow(/escapes the baseUrl prefix/);
  });
});

describe('manifestFromOpenApi', () => {
  it('turns operations into tools and passes the manifest schema', () => {
    const doc = {
      info: { title: 'Pet API', description: 'Pets' },
      servers: [{ url: 'https://pets.example.com/api' }],
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } }, schemas: { Pet: { type: 'object', required: ['name'], properties: { name: { type: 'string', description: 'name' }, age: { type: 'integer' } } } } },
      paths: {
        '/pets': {
          get: { operationId: 'listPets', summary: 'List', parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }] },
          post: { operationId: 'createPet', summary: 'Add', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } } },
        },
        '/pets/{petId}': { delete: { operationId: 'deletePet', parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }] } },
      },
    };
    const { manifest } = manifestFromOpenApi(doc, { name: 'pets' });
    const parsed = manifestSchema.safeParse(manifest);
    expect(parsed.success).toBe(true);
    const names = manifest.tools.map((t) => t.name);
    expect(names).toEqual(['list_pets', 'create_pet', 'delete_pet']);
    expect(manifest.tools[1]!.request!.body).toEqual(['name', 'age']);
    expect(manifest.tools[1]!.params.name!.required).toBe(true);
    expect(manifest.tools[2]!.destructive).toBe(true);
    expect(manifest.http!.headers.Authorization).toBe('Bearer ${API_TOKEN}');
  });

  it('carries array element types (object, boolean, number)', () => {
    const doc = {
      components: { schemas: { Rule: { type: 'object', properties: { alias: { type: 'string' } } } } },
      paths: {
        '/dicts': {
          post: {
            operationId: 'createDict',
            parameters: [{ name: 'ids', in: 'query', schema: { type: 'array', items: { type: 'integer' } } }],
            requestBody: { content: { 'application/json': { schema: { type: 'object', properties: {
              rules: { type: 'array', items: { $ref: '#/components/schemas/Rule' } },
              flags: { type: 'array', items: { type: 'boolean' } },
              names: { type: 'array', items: { type: 'string' } },
              grid: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
            } } } } },
          },
        },
      },
    };
    const { manifest } = manifestFromOpenApi(doc, { name: 'dicts' });
    expect(manifestSchema.safeParse(manifest).success).toBe(true);
    const p = manifest.tools[0]!.params;
    expect(p.ids).toMatchObject({ type: 'array', items: 'integer' });
    expect(p.rules).toMatchObject({ type: 'array', items: 'object' });
    expect(p.flags).toMatchObject({ type: 'array', items: 'boolean' });
    expect(p.names!.items).toBeUndefined();
    expect(p.grid!.items).toBeUndefined(); // a nested array cannot be represented: string, as before
  });
});

describe('http skill end to end (local fake API)', () => {
  let server: http.Server;
  let port = 0;
  let hits = 0;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits++;
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => server.close());

  it('the runner makes an http tool call and puts the secret in the header', async () => {
    const { SkillRunner } = await import('./runner.js');
    const { encrypt } = await import('../crypto.js');
    const { SqliteStore } = await import('../store/sqlite.js');
    const os = await import('node:os');
    const path = await import('node:path');
    const fs = await import('node:fs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-h-'));
    const store = new SqliteStore(path.join(dir, 's.db'));
    await store.init();
    await store.putSecret('fake', 'API_TOKEN', encrypt('s3cret'));
    const manifest = manifestSchema.parse({
      name: 'fake', title: 'Fake', description: 'x', kind: 'http',
      http: { baseUrl: `http://127.0.0.1:${port}`, headers: { Authorization: 'Bearer ${API_TOKEN}' } },
      secrets: [{ key: 'API_TOKEN', label: 'T' }],
      tools: [{ name: 'add', description: 'x', params: { id: { type: 'string', description: 'i', required: true }, q: { type: 'string', description: 'q' }, v: { type: 'integer', description: 'v' } }, request: { method: 'POST', path: '/items/{id}', query: ['q'], body: ['v'] } }],
    });
    const skill = { manifest, source: 'db' as const, sourceDir: null, runtimeDir: null, tools: new Map(manifest.tools.map((t) => [t.name, t])) };
    const r = await new SkillRunner(store).run(skill, manifest.tools[0]!, { id: '42', q: 'x', v: 7 });
    expect(r.ok).toBe(true);
    const out = JSON.parse(r.stdout);
    expect(out).toEqual({ method: 'POST', url: '/items/42?q=x', auth: 'Bearer s3cret', body: { v: 7 } });
    expect(r.argv[1]).not.toContain('s3cret');
    rmTemp(dir);
  });

  it('cuts an unbounded response body at the limit, does not split a character and closes the connection', async () => {
    const { SkillRunner } = await import('./runner.js');
    const { config } = await import('../config.js');
    const { SqliteStore } = await import('../store/sqlite.js');
    const os = await import('node:os');
    const path = await import('node:path');
    const fs = await import('node:fs');
    let closed!: () => void;
    const clientGone = new Promise<void>((r) => (closed = r));
    // A body that never ends: read with res.text() the call would hang and fill memory
    const endless = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      const timer = setInterval(() => res.write('é🙂'.repeat(500)), 2);
      res.on('close', () => {
        clearInterval(timer);
        closed();
      });
    });
    await new Promise<void>((r) => endless.listen(0, '127.0.0.1', r));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-h-'));
    const store = new SqliteStore(path.join(dir, 's.db'));
    await store.init();
    const manifest = manifestSchema.parse({
      name: 'stream', title: 'Stream', description: 'x', kind: 'http',
      http: { baseUrl: `http://127.0.0.1:${(endless.address() as { port: number }).port}` },
      tools: [{ name: 'read', description: 'x', request: { method: 'GET', path: '/' }, readOnly: true }],
    });
    const skill = { manifest, source: 'db' as const, sourceDir: null, runtimeDir: null, tools: new Map(manifest.tools.map((t) => [t.name, t])) };
    const limit = config.toolOutputLimit;
    config.toolOutputLimit = 1001; // 'é🙂' = 3 units: the limit falls in the middle of an emoji
    try {
      const r = await new SkillRunner(store).run(skill, manifest.tools[0]!, {});
      expect(r.ok).toBe(true);
      expect(r.truncated).toBe(true);
      expect(r.stdout.length).toBeLessThanOrEqual(1001);
      expect(r.stdout.length).toBeGreaterThan(990);
      expect(r.stdout).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|�/);
      await clientGone;
    } finally {
      config.toolOutputLimit = limit;
      endless.close();
      rmTemp(dir);
    }
  });

  it('no request is sent with arguments that violate the schema', async () => {
    const { SkillRunner, SkillRunError } = await import('./runner.js');
    const { SqliteStore } = await import('../store/sqlite.js');
    const os = await import('node:os');
    const path = await import('node:path');
    const fs = await import('node:fs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-h-'));
    const store = new SqliteStore(path.join(dir, 's.db'));
    await store.init();
    const manifest = manifestSchema.parse({
      name: 'fake', title: 'Fake', description: 'x', kind: 'http',
      http: { baseUrl: `http://127.0.0.1:${port}` },
      tools: [{ name: 'del', description: 'x', params: { id: { type: 'string', description: 'i', required: true } }, request: { method: 'DELETE', path: '/items/{id}' }, destructive: true }],
    });
    const skill = { manifest, source: 'db' as const, sourceDir: null, runtimeDir: null, tools: new Map(manifest.tools.map((t) => [t.name, t])) };
    const runner = new SkillRunner(store);
    const before = hits;
    await expect(runner.run(skill, manifest.tools[0]!, { id: 42 })).rejects.toBeInstanceOf(SkillRunError);
    await expect(runner.run(skill, manifest.tools[0]!, { id: '..' })).rejects.toThrow(/cannot be '\.' or '\.\.'/);
    await expect(runner.run(skill, manifest.tools[0]!, { id: 'x', all: true })).rejects.toThrow(/unknown parameter: all/);
    expect(hits).toBe(before);
    rmTemp(dir);
  });
});
