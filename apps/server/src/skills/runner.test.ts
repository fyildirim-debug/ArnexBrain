import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../config.js';
import { REDACTED } from '../redact.js';
import { SqliteStore } from '../store/sqlite.js';
import { manifestSchema, type ArgPart } from './manifest.js';
import type { Skill } from './registry.js';
import { SkillRunError, SkillRunner, expandArgs, renderTemplate, safeSlice } from './runner.js';
import { rmTemp } from '../test/tmp.js';

describe('expandArgs', () => {
  it('joins fixed, param, flag and flagIf parts', () => {
    const argv = expandArgs(
      ['logs', { param: 'service' }, { flag: '--tail', param: 'tail' }, { flagIf: '--proxied', param: 'proxied' }],
      { service: 'acme', tail: 50, proxied: true },
    );
    expect(argv).toEqual(['logs', 'acme', '--tail', '50', '--proxied']);
  });

  it('skips missing optional parameters together with their flag', () => {
    expect(expandArgs(['status', { param: 'service' }, { flag: '--tail', param: 'tail' }], {})).toEqual(['status']);
    expect(expandArgs([{ flagIf: '--apply', param: 'apply' }], { apply: false })).toEqual([]);
  });

  it('handles json, repeat, spread and kv parts', () => {
    const argv = expandArgs(
      ['call', { flag: '--data', param: 'data', json: true }, { repeat: '--query', param: 'queries' }, { spread: 'urls' }, { kv: 'params' }],
      { data: { a: 1 }, queries: ['limit(5)', 'equal("x","y")'], urls: ['https://a', 'https://b'], params: { projectId: 'p1', empty: '' } },
    );
    expect(argv).toEqual(['call', '--data', '{"a":1}', '--query', 'limit(5)', '--query', 'equal("x","y")', 'https://a', 'https://b', '--projectId', 'p1']);
  });

  it('does not allow injection in kv keys', () => {
    expect(() => expandArgs([{ kv: 'params' }], { params: { 'x y': 1 } })).toThrow(/Invalid parameter name/);
  });
});

describe("argv safety: values starting with '-'", () => {
  const dash = /cannot start with '-'/;
  it('is rejected in a positional part, a flag value, an array element and a kv value', () => {
    expect(() => expandArgs(['dns', { param: 'domain' }], { domain: '--apply' })).toThrow(dash);
    expect(() => expandArgs(['dns', { param: 'domain' }], { domain: '-x' })).toThrow(dash);
    expect(() => expandArgs([{ flag: '--name', param: 'name' }], { name: '--proxied' })).toThrow(dash);
    expect(() => expandArgs([{ repeat: '--query', param: 'q' }], { q: ['limit(5)', '--project'] })).toThrow(dash);
    expect(() => expandArgs(['purge', { spread: 'urls' }], { urls: ['https://a', '-rf'] })).toThrow(dash);
    expect(() => expandArgs([{ kv: 'params' }], { params: { a: '--data' } })).toThrow(dash);
    expect(() => expandArgs([{ kv: 'params' }], { params: { a: '-1abc' } })).toThrow(dash);
  });

  it('allows negative numbers and JSON values', () => {
    expect(expandArgs([{ param: 'n' }, { flag: '--k', param: 'k' }, { param: 's' }], { n: -5, k: -0.5, s: '-12' })).toEqual(['-5', '--k', '-0.5', '-12']);
    expect(expandArgs([{ param: 'rules', json: true }], { rules: [{ alias: '-x' }] })).toEqual(['[{"alias":"-x"}]']);
    expect(() => expandArgs([{ param: 'n' }], { n: -1e21 })).toThrow(dash);
  });

  it("a positional value after the '--' separator may start with '-', but a value of '--' is still rejected", () => {
    const parts: ArgPart[] = ['tts', { flag: '--speed', param: 'speed' }, '--', { param: 'text' }, { spread: 'more' }];
    expect(expandArgs(parts, { speed: 1, text: '- item one', more: ['-two'] })).toEqual(['tts', '--speed', '1', '--', '- item one', '-two']);
    expect(() => expandArgs(parts, { text: '--' })).toThrow(dash);
    // a flag value before the separator is still protected
    expect(() => expandArgs(parts, { speed: '--x', text: 'a' })).toThrow(dash);
  });

  it("the manifest does not allow a flagged part after the '--' separator", () => {
    const base = { name: 'sample', title: 'S', description: 'x', entry: 'scripts/o.py' };
    const tool = (args: unknown[]) => ({ ...base, tools: [{ name: 'tt', description: 'x', params: { a: { type: 'string', description: 'a' } }, args }] });
    expect(manifestSchema.safeParse(tool(['t', { flag: '--a', param: 'a' }, '--', { param: 'a' }])).success).toBe(true);
    expect(manifestSchema.safeParse(tool(['t', '--', { flag: '--a', param: 'a' }])).success).toBe(false);
    expect(manifestSchema.safeParse(tool(['t', '--', '--fixed'])).success).toBe(false);
  });
});

describe('safeSlice', () => {
  it('does not split a surrogate pair (emoji)', () => {
    const s = `a${'🙂'.repeat(3)}`;
    expect(safeSlice(s, 4)).toBe('a🙂');
    expect(safeSlice(s, 5)).toBe('a🙂🙂');
    expect(safeSlice(s, 100)).toBe(s);
  });
  it('does not separate a combining mark from its base letter (NFD)', () => {
    const nfd = 'café'.normalize('NFD'); // c a f e U+0301
    expect(nfd.length).toBe(5);
    expect(safeSlice(nfd, 4)).toBe('caf');
    expect(safeSlice('café', 4)).toBe('café');
  });
});

describe('renderTemplate', () => {
  it('fills placeholders and embeds json values', () => {
    const out = renderTemplate(
      { base_url: '${URL}', api_key: '${KEY}', nested: { keys: '${KEYS:json}' }, mixed: 'x-${KEY}-y', list: ['${URL}'] },
      { URL: 'https://x', KEY: 'k', KEYS: '{"p":"v"}' },
    );
    expect(out).toEqual({ base_url: 'https://x', api_key: 'k', nested: { keys: { p: 'v' } }, mixed: 'x-k-y', list: ['https://x'] });
  });

  it('missing values become an empty string / empty object', () => {
    expect(renderTemplate({ a: '${NOPE}', b: '${NOPE:json}' }, {})).toEqual({ a: '', b: {} });
  });
});

describe('running a script skill', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-r-'));
  const runtimeDir = path.join(dir, 'runtime', 'sample');
  const scripts = path.join(runtimeDir, 'scripts');
  const marker = path.join(dir, 'ran');
  let runner: SkillRunner;
  let skill: Skill;
  const tool = (name: string) => skill.tools.get(name)!;

  beforeAll(async () => {
    fs.mkdirSync(scripts, { recursive: true });
    fs.writeFileSync(
      path.join(scripts, 'sample.py'),
      [
        'import sys, os, time',
        'HERE = os.path.dirname(os.path.abspath(__file__))',
        `open(${JSON.stringify(marker)}, "a").write(sys.argv[1] + "\\n")`,
        'cmd = sys.argv[1]',
        'if cmd == "cfg":',
        '    sys.stdout.write(open(os.path.join(HERE, "config.json"), encoding="utf-8").read())',
        'elif cmd == "split":',
        '    # the bytes of each character arrive in separate chunks',
        '    for ch in "éñøå€中🙂":',
        '        b = ch.encode("utf-8")',
        '        for i in range(len(b)):',
        '            sys.stdout.buffer.write(b[i:i + 1]); sys.stdout.buffer.flush(); time.sleep(0.01)',
        'elif cmd == "emoji":',
        '    sys.stdout.write("a" + "🙂" * 100)',
        'elif cmd == "big":',
        '    import json',
        '    print(json.dumps({"total": 900, "items": [{"username": "user%d" % i, "password": "Sup3rS3cret!Pass%04d" % i} for i in range(900)]}, indent=2))',
      ].join('\n'),
    );
    const store = new SqliteStore(path.join(dir, 's.db'));
    await store.init();
    runner = new SkillRunner(store);
    const manifest = manifestSchema.parse({
      name: 'sample',
      title: 'Sample',
      description: 'x',
      entry: 'scripts/sample.py',
      secrets: [{ key: 'TOKEN', label: 'T', default: 'abc' }],
      configFile: { path: 'scripts/config.json', template: { token: '${TOKEN}' } },
      tools: [
        { name: 'cfg', description: 'x', args: ['cfg'], readOnly: true },
        { name: 'split', description: 'x', args: ['split'], readOnly: true },
        { name: 'emoji', description: 'x', args: ['emoji'], readOnly: true },
        { name: 'big', description: 'x', args: ['big'], readOnly: true },
        { name: 'dns', description: 'x', params: { domain: { type: 'string', description: 'd', required: true }, state: { type: 'string', description: 's', enum: ['on', 'off'] } }, args: ['cfg', { param: 'domain' }] },
      ],
    });
    skill = { manifest, source: 'repo', sourceDir: null, runtimeDir, tools: new Map(manifest.tools.map((t) => [t.name, t])) };
  });
  afterAll(() => rmTemp(dir));

  it('rejects invalid arguments without starting the script', async () => {
    fs.rmSync(marker, { force: true });
    await expect(runner.run(skill, tool('dns'), { domain: 'example.com', zone: 'x' })).rejects.toThrow(/Invalid arguments \(sample_dns\): unknown parameter: zone/);
    await expect(runner.run(skill, tool('dns'), {})).rejects.toThrow(/'domain' is required/);
    await expect(runner.run(skill, tool('dns'), { domain: 5 })).rejects.toThrow(/'domain' must be a string/);
    await expect(runner.run(skill, tool('dns'), { domain: 'example.com', state: 'open' })).rejects.toThrow(/must be one of: on, off/);
    await expect(runner.run(skill, tool('dns'), { domain: 'example.com' })).resolves.toMatchObject({ ok: true });
    expect(fs.readFileSync(marker, 'utf8').trim().split('\n')).toEqual(['cfg']);
  });

  it('a builtin skill handler is validated too', async () => {
    let called = 0;
    const manifest = manifestSchema.parse({ name: 'inner', title: 'Inner', description: 'x', kind: 'builtin', tools: [{ name: 'read', description: 'x', params: { id: { type: 'string', description: 'i', required: true } }, readOnly: true }] });
    const builtin: Skill = {
      manifest,
      source: 'builtin',
      handlers: new Map([['read', async () => ({ ok: true, text: String(++called) })]]),
      sourceDir: null,
      runtimeDir: null,
      tools: new Map(manifest.tools.map((t) => [t.name, t])),
    };
    await expect(runner.run(builtin, manifest.tools[0]!, { id: 'x', extra: true })).rejects.toBeInstanceOf(SkillRunError);
    expect(called).toBe(0);
    await expect(runner.run(builtin, manifest.tools[0]!, { id: 'x' })).resolves.toMatchObject({ ok: true, stdout: '1' });
  });

  it('masks secret fields in JSON output; Vault output is left alone', async () => {
    const secret = 'Zx8vQ2mN7pL4kR9tW3yB6cD1';
    const body = JSON.stringify({ name: 'deploy', apiKey: secret, $id: 'a1b2c3' }, null, 2);
    const make = (name: string): Skill => {
      const manifest = manifestSchema.parse({ name, title: name, description: 'x', kind: 'builtin', tools: [{ name: 'read', description: 'x', readOnly: true }] });
      return { manifest, source: 'builtin', handlers: new Map([['read', async () => ({ ok: true, text: body })]]), sourceDir: null, runtimeDir: null, tools: new Map(manifest.tools.map((t) => [t.name, t])) };
    };
    const infra = make('infrastructure');
    const masked = await runner.run(infra, infra.manifest.tools[0]!, {});
    expect(JSON.parse(masked.stdout)).toEqual({ name: 'deploy', apiKey: REDACTED, $id: 'a1b2c3' });
    expect(masked.stdout).toContain('\n  "name"');
    const vault = make('vault');
    expect((await runner.run(vault, vault.manifest.tools[0]!, {})).stdout).toBe(body);
  });

  it('masks secret fields in JSON truncated at the output limit too', async () => {
    const limit = config.toolOutputLimit;
    // Not every cut point is tried; a few different limits land in the middle of a value, a key or an escape
    try {
      for (const cut of [5000, 5017, 5023, 5031, 5040]) {
        config.toolOutputLimit = cut;
        const r = await runner.run(skill, tool('big'), {});
        expect(r.truncated).toBe(true);
        expect(r.stdout, String(cut)).not.toMatch(/Sup3|S3cret|Pass\d/);
        expect(r.stdout).toContain(`"password": "${REDACTED}"`);
        expect(r.stdout).toContain('"username": "user0"');
      }
    } finally {
      config.toolOutputLimit = limit;
    }
  });

  it('is not run when a masked value is sent back as an argument', async () => {
    fs.rmSync(marker, { force: true });
    await expect(runner.run(skill, tool('dns'), { domain: REDACTED })).rejects.toThrow(/masked value/);
    // a copy with the brackets stripped and a nested object are caught too
    let called = 0;
    const manifest = manifestSchema.parse({ name: 'writer', title: 'Writer', description: 'x', kind: 'builtin', tools: [{ name: 'update', description: 'x', params: { data: { type: 'object', description: 'd', required: true } } }] });
    const builtin: Skill = { manifest, source: 'builtin', handlers: new Map([['update', async () => ({ ok: true, text: String(++called) })]]), sourceDir: null, runtimeDir: null, tools: new Map(manifest.tools.map((t) => [t.name, t])) };
    await expect(runner.run(builtin, manifest.tools[0]!, { data: { user: 'alice', password: REDACTED } })).rejects.toBeInstanceOf(SkillRunError);
    await expect(runner.run(builtin, manifest.tools[0]!, { data: { env: `DB_PASS=${REDACTED.slice(1, -1)}` } })).rejects.toThrow(/Vault/);
    expect(called).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    await expect(runner.run(builtin, manifest.tools[0]!, { data: { password: 'real-value' } })).resolves.toMatchObject({ ok: true, stdout: '1' });
  });

  it('rewrites the config file atomically when it is changed from outside', async () => {
    const first = await runner.run(skill, tool('cfg'), {});
    expect(JSON.parse(first.stdout)).toEqual({ token: 'abc' });
    // let the script write its own cache into config.json
    fs.writeFileSync(path.join(scripts, 'config.json'), JSON.stringify({ token: 'stale', zones: { 'example.com': 'z1' } }));
    const second = await runner.run(skill, tool('cfg'), {});
    expect(JSON.parse(second.stdout)).toEqual({ token: 'abc' });
    // concurrent calls do not overwrite each other's temp file, and no .tmp is left behind
    fs.writeFileSync(path.join(scripts, 'config.json'), '{}');
    const all = await Promise.all(Array.from({ length: 6 }, () => runner.run(skill, tool('cfg'), {})));
    for (const r of all) expect(JSON.parse(r.stdout)).toEqual({ token: 'abc' });
    expect(fs.readdirSync(scripts).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(fs.statSync(path.join(scripts, 'config.json')).mode & 0o777).toBe(0o600);
  });

  it('multi-byte UTF-8 characters split across chunks are not corrupted', async () => {
    const r = await runner.run(skill, tool('split'), {});
    expect(r.ok).toBe(true);
    expect(r.stdout).toBe('éñøå€中🙂');
    expect(r.stdout).not.toContain('�');
  });

  it('does not split a character at the output limit', async () => {
    const limit = config.toolOutputLimit;
    config.toolOutputLimit = 12; // 'a' + 5 emoji = 11 units; the 12th unit is half of the 6th emoji
    try {
      const r = await runner.run(skill, tool('emoji'), {});
      expect(r.truncated).toBe(true);
      expect(r.stdout).toBe(`a${'🙂'.repeat(5)}`);
    } finally {
      config.toolOutputLimit = limit;
    }
  });
});
