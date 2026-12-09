/**
 * Tool name clashes and brain_route: full-name matching, argument validation, and destructive
 * or mutating tools never running through routing. The script skill is built from the real
 * example manifest with a fake notes.py; whether it ran is read from a marker file.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TRACE_SUFFIX } from '../trace.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { BuiltinSkill, SkillRegistry } from './registry.js';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';
const REPO_SKILLS = fileURLToPath(new URL('../../../../skills', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-route-'));
// The config module is read on first import: do not touch the real repo directories
process.env.SKILLS_DIR = path.join(dir, 'skills');
process.env.RUNTIME_DIR = path.join(dir, 'runtime');
const marker = path.join(dir, 'notes-ran');

fs.mkdirSync(path.join(dir, 'skills', 'example', 'scripts'), { recursive: true });
fs.copyFileSync(path.join(REPO_SKILLS, 'example', 'skill.json'), path.join(dir, 'skills', 'example', 'skill.json'));
fs.writeFileSync(
  path.join(dir, 'skills', 'example', 'scripts', 'notes.py'),
  ['import sys, json', `open(${JSON.stringify(marker)}, "a").write(json.dumps(sys.argv[1:]) + "\\n")`, 'print("fake-notes " + " ".join(sys.argv[1:]))'].join('\n'),
);

let client: Client;
let registry: SkillRegistry;
let store: import('../store/sqlite.js').SqliteStore;
const warnings: string[] = [];
const calls: string[] = [];
const text = (r: unknown) => JSON.parse(((r as { content: Array<{ text: string }> }).content)[0]!.text) as Record<string, unknown>;
const ranScripts = () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);

async function builtin(name: string, tools: Array<Record<string, unknown>>): Promise<BuiltinSkill> {
  const { manifestSchema } = await import('./manifest.js');
  const manifest = manifestSchema.parse({ name, title: name.toUpperCase(), description: `${name} test skill`, kind: 'builtin', tools });
  const handlers = new Map(manifest.tools.map((t) => [t.name, async (input: Record<string, unknown>) => {
    calls.push(`${name}.${t.name}`);
    return { ok: true, text: `ran: ${name}.${t.name} ${JSON.stringify(input)}` };
  }]));
  return { manifest, handlers };
}

beforeAll(async () => {
  const { SqliteStore } = await import('../store/sqlite.js');
  const { VaultService } = await import('../vault/service.js');
  const { vaultSkill } = await import('../vault/skill.js');
  const { SkillRegistry } = await import('./registry.js');
  const { SkillRunner } = await import('./runner.js');
  const { buildMcpServer } = await import('./mcp.js');
  store = new SqliteStore(path.join(dir, 's.db'));
  await store.init();
  const now = new Date().toISOString();
  // "aa_bb" + "cc" added from the panel (under the old rule) → the same full name as builtin "aa" + "bb_cc"
  await store.putSkillDef({
    name: 'aa_bb',
    enabled: true,
    createdAt: now,
    updatedAt: now,
    manifest: { name: 'aa_bb', title: 'AB', description: 'x', kind: 'http', http: { baseUrl: 'https://ab.example.com' }, tools: [{ name: 'cc', description: 'x', request: { method: 'GET', path: '/' }, readOnly: true }] },
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void warnings.push(args.map(String).join(' ')));
  registry = new SkillRegistry(store, [
    vaultSkill(new VaultService(store)),
    await builtin('aa', [{ name: 'bb_cc', description: 'bc tool', readOnly: true }]),
    await builtin('brain', [{ name: 'route', description: 'fake router', readOnly: true }]),
    await builtin('xx', [{ name: 'other', description: 'another tool', readOnly: true }]),
    await builtin('xx_yy', [
      { name: 'zz', description: 'read by id', params: { id: { type: 'string', description: 'id', required: true } }, readOnly: true },
      { name: 'dangerous', description: 'a destructive tool that looks like a read', readOnly: true, destructive: true },
    ]),
  ]);
  await registry.load();
  warn.mockRestore();
  const server = await buildMcpServer(registry.list(), { store, runner: new SkillRunner(store), vault: new VaultService(store) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  client = new Client({ name: 'test', version: '0' });
  await client.connect(ct);
});
afterAll(async () => {
  // Let the audit writes queued in the background finish before the directory is deleted
  await store.deleteSecret('none', 'none');
  rmTemp(dir);
});

describe('tool name clashes', () => {
  it('a later clashing skill is skipped with a warning and the server is built', async () => {
    const names = registry.list().map((s) => s.manifest.name);
    expect(names).toContain('aa');
    expect(names).not.toContain('aa_bb');
    expect(names).not.toContain('brain');
    expect(warnings.join('\n')).toMatch(/'aa_bb' skipped: tool name clash → aa_bb_cc \(aa\)/);
    expect(warnings.join('\n')).toMatch(/'brain' skipped: tool name clash → brain_route/);
    const listed = (await client.listTools()).tools.map((t) => t.name);
    expect(listed.filter((n) => n === 'aa_bb_cc')).toHaveLength(1);
    expect(listed.filter((n) => n === 'brain_route')).toHaveLength(1);
  });

  it('panel validation reports the clash by name', async () => {
    const { manifestSchema } = await import('./manifest.js');
    const m = manifestSchema.parse({ name: 'aa_bb', title: 'AB', description: 'x', kind: 'http', http: { baseUrl: 'https://ab.example.com' }, tools: [{ name: 'cc', description: 'x', request: { method: 'GET', path: '/' } }] });
    expect(registry.toolNameClashes(m)).toEqual(['aa_bb_cc (aa)']);
    const route = manifestSchema.parse({ name: 'brain', title: 'Brain', description: 'x', kind: 'http', http: { baseUrl: 'https://brain.example.com' }, tools: [{ name: 'route', description: 'x', request: { method: 'GET', path: '/' } }] });
    expect(registry.toolNameClashes(route)).toEqual(['brain_route (ArnexBrain)']);
  });
});

describe('brain_route', () => {
  const route = (request: string, args?: Record<string, unknown>) => client.callTool({ name: 'brain_route', arguments: { request, ...(args ? { arguments: args } : {}) } });

  it("finds a tool by its full name; does not split the name at the first '_'", async () => {
    const r = await route('run the xx_yy_zz tool', { id: '7' });
    expect(r.isError).toBe(false);
    expect(text(r)).toMatchObject({ routedBy: 'local', selected: 'xx_yy_zz' });
    expect(String(text(r).result)).toContain('ran: xx_yy.zz {"id":"7"}');
  });

  it('rejects invalid arguments and runs nothing', async () => {
    const before = calls.length;
    const missing = await route('run the xx_yy_zz tool', {});
    expect(missing.isError).toBe(true);
    expect(text(missing)).toMatchObject({ routedBy: 'local', selected: 'xx_yy_zz' });
    expect(String(text(missing).error)).toContain("'id' is required");
    const unknown = await route('run the xx_yy_zz tool', { id: '7', extra: true });
    expect(String(text(unknown).error)).toContain('unknown parameter: extra');
    const wrongType = await route('run the xx_yy_zz tool', { id: 7 });
    expect(String(text(wrongType).error)).toContain("'id' must be a string");
    expect(calls.length).toBe(before);

    fs.rmSync(marker, { force: true });
    const script = await route('use example_search to find the note', { query: 'milk', fuzzy: true });
    expect(script.isError).toBe(true);
    expect(String(text(script).error)).toContain('unknown parameter: fuzzy');
    expect(ranScripts()).toEqual([]);
  });

  it('runs a valid read-only script tool', async () => {
    fs.rmSync(marker, { force: true });
    const r = await route('use example_search to find the note', { query: 'milk', limit: 5 });
    expect(r.isError).toBe(false);
    expect(String(text(r).result)).toContain('fake-notes search --limit 5 -- milk');
    expect(ranScripts()).toEqual([['search', '--limit', '5', '--', 'milk']]);
  });

  it('never runs a destructive tool (or any tool marked destructive) itself', async () => {
    fs.rmSync(marker, { force: true });
    const before = calls.length;
    for (const [request, args] of [
      ['delete a note with example_delete', { id: 'n1' }],
      ['call example_delete', {}],
      ['run xx_yy_dangerous', {}],
    ] as const) {
      const r = await route(request, args);
      expect(r.isError, request).toBe(true);
      expect(String(text(r).error), request).toContain('A destructive tool is not run through routing');
    }
    const add = await route('call example_add', { text: 'buy milk' });
    expect(add.isError).toBe(true);
    expect(String(text(add).error)).toContain('A mutating tool is not run through routing');
    expect(ranScripts()).toEqual([]);
    expect(calls.length).toBe(before);
    const del = (await client.listTools()).tools.find((t) => t.name === 'example_delete')!;
    expect(del.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false });
  });

  it('when unclear, returns the best 5 candidates with their fields and runs nothing', async () => {
    const before = calls.length;
    fs.rmSync(marker, { force: true });
    const r = await route('I want to look for something in my notes');
    expect(r.isError).toBe(true);
    const body = text(r);
    expect(body).toMatchObject({ routedBy: 'local', rankedBy: 'lexical' });
    const candidates = body.candidates as Array<Record<string, unknown>>;
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.length).toBeLessThanOrEqual(5);
    for (const c of candidates) expect(Object.keys(c).sort()).toEqual(['description', 'destructive', 'name', 'params', 'readOnly', 'title']);
    const find = candidates.find((c) => c.name === 'example_search')!;
    expect(find).toMatchObject({ readOnly: true, destructive: false });
    expect((find.params as Record<string, { required: boolean }>).query).toMatchObject({ type: 'string', required: true });
    expect(calls.length).toBe(before);
    expect(ranScripts()).toEqual([]);
  });

  it('a refused choice and a clear choice with invalid arguments also return the candidates (chosen one first)', async () => {
    const refused = text(await route('run xx_yy_dangerous', {}));
    expect((refused.candidates as Array<{ name: string; destructive: boolean }>)[0]).toMatchObject({ name: 'xx_yy_dangerous', destructive: true });
    const invalid = text(await route('run the xx_yy_zz tool', {}));
    expect(invalid.selected).toBe('xx_yy_zz');
    expect((invalid.candidates as Array<{ name: string }>)[0]!.name).toBe('xx_yy_zz');
  });

  it('the trace of every call (request with secrets stripped, candidates, decision) is written to the audit table', async () => {
    await route('run the xx_yy_zz tool', { id: '11' });
    await route('api_key=abcdefghijklmnopqrstuv look for something in my notes');
    await vi.waitFor(async () => {
      const traces = (await store.listAudit(500)).filter((a) => a.skill === 'brain' && a.tool === `route${TRACE_SUFFIX}`);
      expect(traces.length).toBeGreaterThanOrEqual(2);
    });
    const traces = (await store.listAudit(500)).filter((a) => a.skill === 'brain' && a.tool === `route${TRACE_SUFFIX}`);
    const ran = traces.find((t) => JSON.parse(t.resultPreview).decision === 'ran')!;
    expect(JSON.parse(ran.argsPreview)).toEqual({ request: 'run the xx_yy_zz tool', argumentKeys: ['id'] });
    expect(JSON.parse(ran.resultPreview)).toMatchObject({ selected: 'xx_yy_zz', candidates: [] });
    const suggested = traces.find((t) => t.argsPreview.includes('look for something in my notes'))!;
    expect(suggested.argsPreview).not.toContain('abcdefghijklmnopqrstuv');
    const out = JSON.parse(suggested.resultPreview) as { decision: string; candidates: string[]; rankedBy: string };
    expect(out.decision).toBe('suggested');
    expect(out.rankedBy).toBe('lexical');
    expect(out.candidates).toHaveLength(5);
    expect(out.candidates.some((n) => n.startsWith('example_'))).toBe(true);
    for (const decision of ['refused', 'invalid']) expect(traces.some((t) => JSON.parse(t.resultPreview).decision === decision), decision).toBe(true);
  });

  it('behaves the same for a direct MCP call: valid input runs, an unknown key is refused', async () => {
    const ok = await client.callTool({ name: 'xx_yy_zz', arguments: { id: '9' } });
    expect(ok.isError).toBe(false);
    expect((ok.content as Array<{ text: string }>)[0]!.text).toContain('ran: xx_yy.zz {"id":"9"}');
    const r = await client.callTool({ name: 'xx_yy_zz', arguments: { id: '9', extra: 1 } });
    expect(r.isError).toBe(true);
    expect((r.content as Array<{ text: string }>)[0]!.text).toContain('extra');
  });
});
