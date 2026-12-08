// API editor form ⇄ manifest conversion: editing must not drop the fields the form does not show.
// Run (Node 22.18+ loads the .ts directly with type stripping): node --test apps/web/src/manifestForm.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blankForm, fromManifest, toManifest } from './manifestForm.ts';

/** A realistic http manifest with everything the form does not show */
const rich = () => ({
  name: 'example',
  title: 'Example API',
  description: 'Example service',
  kind: 'http',
  instructions: 'list_items first',
  http: {
    baseUrl: 'https://api.example.com/${ACCOUNT_ID}',
    headers: { Authorization: 'Bearer ${API_TOKEN}', 'X-Client': 'arnexbrain', Accept: 'application/json' },
    query: { region: 'eu' },
  },
  secrets: [
    { key: 'API_TOKEN', label: 'Main token', description: 'Generated in the dashboard', required: false, secret: true, multiline: false },
    { key: 'ACCOUNT_ID', label: 'Account', required: true, secret: false, multiline: false, default: '42' },
    { key: 'WEBHOOK_SECRET', label: 'Webhook', required: false, secret: true, multiline: false },
  ],
  tools: [
    {
      name: 'list_items',
      title: 'List items',
      description: 'Lists items',
      params: {
        tags: { type: 'array', description: 'tags', required: false, items: 'string', default: ['a'] },
        mode: { type: 'string', description: 'mode', required: false, enum: ['a,b', 'c'] },
        limit: { type: 'integer', description: 'count', required: false, default: 20 },
        hidden: { type: 'string', description: 'not sent with the request', required: false },
      },
      request: { method: 'GET', path: '/items', query: ['tags', 'mode', 'limit'], body: [], headers: { 'X-Trace': '${WEBHOOK_SECRET}' }, encoding: 'json' },
      readOnly: true,
      destructive: false,
      idempotent: true,
      timeoutMs: 45000,
    },
    {
      name: 'update_item',
      description: 'Updates an item',
      params: {
        id: { type: 'string', description: 'id', required: true },
        payload: { type: 'object', description: 'body', required: true },
      },
      request: { method: 'PATCH', path: '/items/{id}', query: [], body: [], rawBody: 'payload', headers: {}, encoding: 'json' },
      readOnly: false,
      destructive: false,
    },
  ],
  links: { Docs: 'https://docs.example.com' },
});

test('saving without edits keeps the manifest exactly', () => {
  const m = rich();
  assert.deepEqual(toManifest(fromManifest(m), m), m);
});

test('form fields are written over the base, fields the form does not show stay', () => {
  const m = rich();
  const f = fromManifest(m);
  f.title = 'New title';
  f.tools[0].description = 'New description';
  f.tools[0].name = 'list_all'; // rename: matched by the original name
  f.tools[0].params[2].name = 'max'; // limit → max
  f.tools[0].params[2].description = 'at most';
  const out = toManifest(f, m);
  assert.equal(out.title, 'New title');
  assert.deepEqual(out.links, m.links);
  assert.deepEqual(out.secrets, m.secrets);
  assert.deepEqual(out.http, m.http);
  const t = out.tools[0];
  assert.equal(t.name, 'list_all');
  assert.equal(t.title, 'List items');
  assert.equal(t.timeoutMs, 45000);
  assert.equal(t.idempotent, true);
  assert.deepEqual(t.request.headers, { 'X-Trace': '${WEBHOOK_SECRET}' });
  assert.deepEqual(t.params.max, { type: 'integer', description: 'at most', required: false, default: 20 });
  assert.equal(t.params.limit, undefined);
  assert.deepEqual(t.request.query, ['tags', 'mode', 'max']);
  assert.deepEqual(t.params.tags, m.tools[0].params.tags);
  assert.deepEqual(t.params.mode.enum, ['a,b', 'c']);
  assert.equal(t.request.query.includes('hidden'), false);
  assert.equal(out.tools[1].request.rawBody, 'payload');
});

test('a changed enum writes the new list, items is dropped when the type is not array', () => {
  const m = rich();
  const f = fromManifest(m);
  f.tools[0].params[1].enum = 'x, y';
  f.tools[0].params[0].type = 'string';
  const t = toManifest(f, m).tools[0];
  assert.deepEqual(t.params.mode.enum, ['x', 'y']);
  assert.equal(t.params.tags.items, undefined);
  assert.deepEqual(t.params.tags.default, ['a']);
});

test('changing auth changes only the auth entry; other headers and secrets stay', () => {
  const m = rich();
  const f = fromManifest(m);
  assert.equal(f.auth, 'bearer');
  f.auth = 'header';
  f.headerName = 'X-API-Key';
  const out = toManifest(f, m);
  assert.deepEqual(out.http.headers, { 'X-Client': 'arnexbrain', Accept: 'application/json', 'X-API-Key': '${API_TOKEN}' });
  assert.deepEqual(out.http.query, { region: 'eu' });
  assert.deepEqual(out.secrets, m.secrets);
});

test('renaming the secret key carries the label and description over', () => {
  const m = rich();
  const f = fromManifest(m);
  f.secretKey = 'MAIN_TOKEN';
  const out = toManifest(f, m);
  assert.equal(out.http.headers.Authorization, 'Bearer ${MAIN_TOKEN}');
  assert.deepEqual(out.secrets[0], { ...m.secrets[0], key: 'MAIN_TOKEN' });
  assert.deepEqual(out.secrets.slice(1), m.secrets.slice(1));
});

test('turning auth off keeps a secret used elsewhere and drops an unused one', () => {
  const m = rich();
  m.tools[0].request.headers = { 'X-Trace': '${API_TOKEN}' };
  const f = fromManifest(m);
  f.auth = 'none';
  const kept = toManifest(f, m);
  assert.equal(kept.http.headers.Authorization, undefined);
  assert.ok(kept.secrets.some((s) => s.key === 'API_TOKEN'));

  const m2 = rich();
  const f2 = fromManifest(m2);
  f2.auth = 'none';
  const dropped = toManifest(f2, m2);
  assert.deepEqual(dropped.secrets.map((s) => s.key), ['ACCOUNT_ID', 'WEBHOOK_SECRET']);
});

test('a blank form builds a new manifest as before', () => {
  const f = blankForm();
  f.name = 'fresh';
  f.title = 'Fresh';
  f.description = 'fresh api';
  f.tools[0].name = 'ping';
  f.tools[0].description = 'pings';
  const out = toManifest(f);
  assert.deepEqual(out, {
    name: 'fresh',
    title: 'Fresh',
    description: 'fresh api',
    kind: 'http',
    instructions: '',
    http: { baseUrl: 'https://', headers: { Authorization: 'Bearer ${API_TOKEN}' }, query: {} },
    secrets: [{ key: 'API_TOKEN', label: 'API token', required: true, secret: true, multiline: false }],
    tools: [{ name: 'ping', description: 'pings', params: {}, request: { method: 'GET', path: '/', query: [], body: [], headers: {}, encoding: 'json' }, readOnly: true, destructive: false }],
    links: {},
  });
});

test('a removed tool is gone, an added tool is built from the form alone', () => {
  const m = rich();
  const f = fromManifest(m);
  f.tools = [f.tools[1], { name: 'create_item', description: 'Adds an item', method: 'POST', path: '/items', encoding: 'form', readOnly: false, destructive: false, params: [{ name: 'label', type: 'string', in: 'body', required: true, description: '', enum: '' }] }];
  const out = toManifest(f, m);
  assert.deepEqual(out.tools.map((t) => t.name), ['update_item', 'create_item']);
  assert.deepEqual(out.tools[1], {
    name: 'create_item',
    description: 'Adds an item',
    params: { label: { type: 'string', description: 'label', required: true } },
    request: { method: 'POST', path: '/items', query: [], body: ['label'], headers: {}, encoding: 'form' },
    readOnly: false,
    destructive: false,
  });
});
