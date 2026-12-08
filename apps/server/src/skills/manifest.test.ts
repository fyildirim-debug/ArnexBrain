import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { argPartSchema, manifestSchema, paramSchema } from './manifest.js';
import { expandArgs } from './runner.js';

const SKILLS = fileURLToPath(new URL('../../../../skills', import.meta.url));
const load = (name: string) => manifestSchema.parse(JSON.parse(fs.readFileSync(path.join(SKILLS, name, 'skill.json'), 'utf8')));
const flagged = (p: unknown) => !!p && typeof p === 'object' && ('flag' in p || 'flagIf' in p || 'repeat' in p);

describe('manifest argument parts', () => {
  it('keeps flagged parts when parsing', () => {
    expect(argPartSchema.parse({ flag: '--tail', param: 'tail' })).toEqual({ flag: '--tail', param: 'tail' });
    expect(argPartSchema.parse({ flagIf: '--pinned', param: 'pinned' })).toEqual({ flagIf: '--pinned', param: 'pinned' });
    expect(argPartSchema.parse({ repeat: '--tag', param: 'tags' })).toEqual({ repeat: '--tag', param: 'tags' });
    expect(argPartSchema.parse({ param: 'id' })).toEqual({ param: 'id' });
    expect(() => argPartSchema.parse({ param: 'x', unknown: 1 })).toThrow();
  });

  it('every manifest in the repo parses without losing any of its flags', () => {
    let total = 0;
    for (const name of fs.readdirSync(SKILLS)) {
      const file = path.join(SKILLS, name, 'skill.json');
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { tools: Array<{ name: string; args?: unknown[] }> };
      const parsed = manifestSchema.parse(raw) as { tools: Array<{ name: string; args?: unknown[] }> };
      raw.tools.forEach((tool, i) => {
        const before = (tool.args ?? []).filter(flagged);
        const after = (parsed.tools[i]!.args ?? []).filter(flagged);
        expect(after, `${name}.${tool.name}`).toEqual(before);
        total += before.length;
      });
    }
    expect(total).toBeGreaterThanOrEqual(5);
  });

  it('builds argv with flags from a real manifest', () => {
    const tool = (name: string) => load('example').tools.find((t) => t.name === name)!;
    expect(expandArgs(tool('list').args ?? [], { limit: 5, tag: 'work' })).toEqual(['list', '--limit', '5', '--tag', 'work']);
    const add = expandArgs(tool('add').args ?? [], { text: 'buy milk', tags: ['home', 'food'], pinned: true });
    expect(add).toEqual(['add', '--tag', 'home', '--tag', 'food', '--pinned', '--', 'buy milk']);
    expect(expandArgs(tool('add').args ?? [], { text: '- not a flag', pinned: false })).toEqual(['add', '--', '- not a flag']);
  });

  it('marks the delete tool destructive and the read tools read-only', () => {
    const tool = (name: string) => load('example').tools.find((t) => t.name === name)!;
    expect(tool('delete').destructive).toBe(true);
    expect(tool('delete').readOnly).toBe(false);
    for (const name of ['list', 'search']) {
      expect(tool(name).readOnly, name).toBe(true);
      expect(tool(name).destructive, name).toBe(false);
    }
  });

  it('keeps the destructive and read-only marks of a raw HTTP API manifest', () => {
    const manifest = manifestSchema.parse({
      name: 'acme',
      title: 'Acme API',
      description: 'Inline fixture with a raw API tool',
      kind: 'http',
      http: { baseUrl: 'https://api.example.com' },
      tools: [
        { name: 'call', description: 'Raw call', params: { path: { type: 'string', description: 'Path', required: true } }, request: { method: 'POST', path: '/{path}' }, destructive: true },
        { name: 'get', description: 'Raw GET', params: { path: { type: 'string', description: 'Path', required: true } }, request: { method: 'GET', path: '/{path}' }, readOnly: true },
        { name: 'plain', description: 'Defaults', request: { method: 'GET', path: '/x' } },
      ],
    });
    const tool = (name: string) => manifest.tools.find((t) => t.name === name)!;
    expect(tool('call')).toMatchObject({ destructive: true, readOnly: false });
    expect(tool('get')).toMatchObject({ destructive: false, readOnly: true });
    expect(tool('plain')).toMatchObject({ destructive: false, readOnly: false });
  });

  it('array elements may be objects; existing tools keep their element type (tags are strings)', () => {
    const tags = load('example').tools.find((t) => t.name === 'add')!.params.tags!;
    expect(tags.type).toBe('array');
    expect(tags.items ?? 'string').toBe('string');
    expect(paramSchema.safeParse({ type: 'array', items: 'object', description: 'x' }).success).toBe(true);
    expect(paramSchema.safeParse({ type: 'array', items: 'boolean', description: 'x' }).success).toBe(true);
    expect(paramSchema.safeParse({ type: 'array', items: 'tuple', description: 'x' }).success).toBe(false);
  });

  it('rejects an http manifest tool whose path placeholder is not a parameter', () => {
    const result = manifestSchema.safeParse({
      name: 'acme',
      title: 'Acme API',
      description: 'x',
      kind: 'http',
      http: { baseUrl: 'https://api.example.com' },
      tools: [{ name: 'get', description: 'x', request: { method: 'GET', path: '/items/{id}' } }],
    });
    expect(result.success).toBe(false);
  });
});
