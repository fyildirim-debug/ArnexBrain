import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CodexAccount, CodexCli } from './codex.js';
import { ImageError, ImageService, buildPrompt, parseQuota, validateRequest } from './service.js';
import { checkUrl, isPublicIp, safeLookup } from './download.js';
import { imageSkill } from './skill.js';
import { rmTemp } from '../test/tmp.js';

process.env.ARNEX_MASTER_KEY ??= 'test-master-key-test-master-key-0123456789';
process.env.APPWRITE_API_KEY_TEST_MARK = 'must-not-leak';

/**
 * Fake codex: reads its behaviour from CODEX_HOME/fake.json (the child process does not see the server
 * environment, so settings cannot be passed as environment variables). Logs every call with its environment to calls.log.
 */
const FAKE = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const args = process.argv.slice(2); const home = process.env.CODEX_HOME;
const cfg = fs.existsSync(path.join(home, 'fake.json')) ? JSON.parse(fs.readFileSync(path.join(home, 'fake.json'), 'utf8')) : {};
const envKeys = Object.keys(process.env);
const log = (x) => fs.appendFileSync(path.join(home, 'calls.log'), JSON.stringify(x) + '\\n');
const auth = path.join(home, 'auth.json');
const idToken = () => { const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url'); return b({ alg: 'none' }) + '.' + b({ email: 'user@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }) + '.sig'; };
if (args[0] === 'login' && args.includes('status')) {
  log({ cmd: 'status', args, envKeys });
  if (fs.existsSync(auth)) { console.log('Logged in using ChatGPT'); process.exit(0); }
  console.log('Not logged in'); process.exit(1);
}
if (args[0] === 'login' && args.includes('--device-auth')) {
  log({ cmd: 'device', args, envKeys });
  process.stdout.write('\\nWelcome to Codex\\n1. Open this link in your browser\\n   \\u001b[94mhttps://auth.openai.com/codex/device\\u001b[0m\\n\\n2. Enter this one-time code \\u001b[90m(expires in 15 minutes)\\u001b[0m\\n   \\u001b[94mABCD-EFGH2\\u001b[0m\\n');
  setTimeout(() => { if (cfg.loginFail) { console.error('device code expired'); process.exit(1); } fs.writeFileSync(auth, JSON.stringify({ tokens: { id_token: idToken(), access_token: 'secret-access-token' } })); process.exit(0); }, cfg.loginMs ?? 150);
  return;
}
if (args[0] === 'logout') { log({ cmd: 'logout', args }); if (fs.existsSync(auth)) fs.rmSync(auth); console.log('Successfully logged out'); process.exit(0); }
if (args[0] === 'exec') {
  let prompt = '';
  process.stdin.on('data', (d) => { prompt += d; });
  process.stdin.on('end', () => {
    log({ cmd: 'exec', args, envKeys, prompt, cwd: process.cwd() });
    const out = args[args.indexOf('-o') + 1];
    const emit = (o) => console.log(JSON.stringify(o));
    emit({ type: 'thread.started', thread_id: 't1' });
    emit({ type: 'token_count', info: null, rate_limits: { primary: { used_percent: 12.5, window_minutes: 300, resets_at: 1790000000 }, secondary: { used_percent: 3, window_minutes: 10080 } } });
    const n = cfg.images ?? 1;
    for (let i = 0; i < n; i++) {
      const dir = path.join(home, 'generated_images', 't1'); fs.mkdirSync(dir, { recursive: true });
      const p = path.join(dir, 'ig_' + Date.now() + '_' + i + '.png'); fs.copyFileSync(path.join(home, cfg.src ?? 'src.png'), p);
      emit({ type: 'item.completed', item: { id: 'item_' + i, type: 'image_generation', revised_prompt: 'revised ' + i, saved_path: p, result: 'aGVsbG8=' } });
    }
    if (cfg.decoy) emit({ type: 'item.completed', item: { type: 'image_generation', saved_path: cfg.decoy } });
    if (cfg.fail) { emit({ type: 'turn.failed', error: { message: cfg.fail } }); fs.writeFileSync(out, cfg.last ?? ''); process.exit(1); }
    fs.writeFileSync(out, cfg.last ?? 'DONE');
    emit({ type: 'turn.completed' });
    process.exit(0);
  });
  return;
}
console.error('unknown ' + args.join(' ')); process.exit(2);
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arnex-image-'));
const home = path.join(dir, 'codex');
const bin = path.join(dir, 'codex-fake');
let account: CodexAccount;
let svc: ImageService;

/** The text of a reply with images starts with summary lines; the JSON is found by skipping to the first brace */
const js = <T = any>(t: string): T => JSON.parse(t.slice(t.indexOf('{'))) as T;
const calls = () => fs.readFileSync(path.join(home, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { cmd: string; args: string[]; envKeys: string[]; prompt?: string; cwd?: string });
const fake = (cfg: Record<string, unknown>) => fs.writeFileSync(path.join(home, 'fake.json'), JSON.stringify(cfg));
const login = () => fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { id_token: 'e30.' + Buffer.from(JSON.stringify({ email: 'user@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } })).toString('base64url') + '.x' } }));

beforeAll(async () => {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  await sharp({ create: { width: 64, height: 48, channels: 3, background: '#e03' } }).png().toFile(path.join(home, 'src.png'));
  await sharp({ create: { width: 64, height: 48, channels: 3, background: '#03e' } }).png().toFile(path.join(home, 'src2.png'));
  // Subject on a chroma backdrop: a red square on a green ground (keying tests)
  await sharp({ create: { width: 64, height: 64, channels: 3, background: '#00b140' } })
    .composite([{ input: await sharp({ create: { width: 24, height: 24, channels: 3, background: '#d02020' } }).png().toBuffer(), left: 20, top: 20 }])
    .png()
    .toFile(path.join(home, 'green.png'));
});
afterAll(() => rmTemp(dir));
beforeEach(() => {
  fs.rmSync(path.join(home, 'auth.json'), { force: true });
  fs.rmSync(path.join(home, 'calls.log'), { force: true });
  fake({});
  account = new CodexAccount(new CodexCli({ bin, home }), 0);
  svc = new ImageService(account, { root: fs.mkdtempSync(path.join(dir, 'image-')) });
});

describe('Codex session', () => {
  it('reads the status, takes the account and plan from the id_token; server secrets do not reach the child process', async () => {
    expect((await account.status()).loggedIn).toBe(false);
    login();
    const s = await account.status(true);
    expect(s).toMatchObject({ installed: true, loggedIn: true, method: 'chatgpt', email: 'user@example.com', plan: 'plus' });
    for (const c of calls()) {
      expect(c.envKeys).not.toContain('ARNEX_MASTER_KEY');
      expect(c.envKeys).not.toContain('APPWRITE_API_KEY_TEST_MARK');
      expect(c.envKeys).toContain('CODEX_HOME');
      expect(c.args).toContain('cli_auth_credentials_store="file"');
    }
  });

  it('device-code flow: returns the link and code stripped of ANSI colours; the session opens after confirmation', async () => {
    fake({ loginMs: 300 });
    // Two simultaneous starts open a single process
    const [d, d2] = await Promise.all([account.start(), account.start()]);
    expect(d2).toEqual(d);
    expect(d.url).toBe('https://auth.openai.com/codex/device');
    expect(d.code).toBe('ABCD-EFGH2');
    expect(Date.parse(d.expiresAt) - Date.parse(d.startedAt)).toBe(15 * 60_000);
    // The second call does not open a new process, it returns the same code
    expect((await account.start()).code).toBe('ABCD-EFGH2');
    await new Promise((r) => setTimeout(r, 700));
    expect(account.current()).toBeNull();
    expect(account.lastLoginAt).not.toBeNull();
    const s = await account.status();
    expect(s.loggedIn).toBe(true);
    expect(JSON.stringify(s)).not.toContain('secret-access-token');
    expect(calls().filter((c) => c.cmd === 'device')).toHaveLength(1);
  });

  it('keeps the reason on a failed login, cancel closes the process', async () => {
    fake({ loginFail: true, loginMs: 100 });
    await account.start();
    await new Promise((r) => setTimeout(r, 500));
    expect(account.lastError).toMatch(/Login did not complete/);
    fake({ loginMs: 10_000 });
    await account.start();
    account.cancel();
    expect(account.current()).toBeNull();
  });

  it('logout removes the session file', async () => {
    login();
    await account.logout();
    expect(fs.existsSync(path.join(home, 'auth.json'))).toBe(false);
    expect((await account.status(true)).loggedIn).toBe(false);
  });
});

describe('Image generation', () => {
  it('without a login it errors with a pointer to the panel and Codex is not run', async () => {
    const job = svc.enqueue(validateRequest({ prompt: 'cat' }));
    const done = await svc.wait(job.id, 5000);
    expect(done.status).toBe('error');
    expect(done.error).toMatch(/Not logged in to ChatGPT/);
    expect(calls().some((c) => c.cmd === 'exec')).toBe(false);
  });

  it('generates: the prompt goes through stdin, restricted flags, the image is moved to the gallery, quota is read', async () => {
    login();
    const job = svc.enqueue(validateRequest({ prompt: 'Balloons over Cappadocia, with the text "HELLO"', ratio: 'landscape', count: 2 }));
    fake({ images: 2 });
    const done = await svc.wait(job.id, 10_000);
    expect(done.error).toBeUndefined();
    expect(done.status).toBe('done');
    expect(done.images).toHaveLength(2);
    const g = done.images[0]!;
    // the landscape (3:2) choice is really cropped to the frame: 64x48 → 64x43
    expect(g).toMatchObject({ width: 64, height: 43, format: 'png', ratio: 'landscape', revisedPrompt: 'revised 0' });
    expect(fs.existsSync(path.join(svc.galleryDir, g.file))).toBe(true);
    // No copy is left in the Codex folder; the job folder is deleted
    expect(fs.readdirSync(path.join(home, 'generated_images', 't1')).filter((f) => f.endsWith('.png'))).toEqual([]);
    expect(fs.existsSync(path.join(svc.opts.root, 'jobs', job.id))).toBe(false);

    const exec = calls().find((c) => c.cmd === 'exec')!;
    expect(exec.envKeys).not.toContain('ARNEX_MASTER_KEY');
    expect(exec.prompt).toContain('Balloons over Cappadocia, with the text "HELLO"');
    expect(exec.prompt).toContain('landscape 3:2');
    expect(exec.prompt).toContain('exactly 2 time(s)');
    expect(exec.args).toEqual(expect.arrayContaining(['--sandbox', 'read-only', '--ephemeral', '--json', '--skip-git-repo-check']));
    for (const f of ['shell_tool', 'unified_exec', 'plugins', 'browser_use']) expect(exec.args.join(' ')).toContain(`--disable ${f}`);
    expect(exec.args).not.toContain('Cappadocia');
    expect(svc.quota?.primary).toMatchObject({ percent: 12.5, windowMin: 300 });
    expect(svc.quota?.secondary?.percent).toBe(3);

    const list = await svc.list();
    expect(list.map((x) => x.id).sort()).toEqual(done.images.map((x) => x.id).sort());
    expect((await svc.file(g.file))?.mime).toBe('image/png');
  });

  it('a path outside the gallery in an event is ignored (a server file cannot be moved)', async () => {
    login();
    const decoy = path.join(dir, 'server-file.png');
    fs.copyFileSync(path.join(home, 'src.png'), decoy);
    fake({ images: 1, decoy });
    const done = await svc.wait(svc.enqueue(validateRequest({ prompt: 'x' })).id, 10_000);
    expect(done.images).toHaveLength(1);
    expect(fs.existsSync(decoy)).toBe(true);
  });

  it('when no image comes out it returns the model\'s reason, and a clear reason when the quota is used up', async () => {
    login();
    fake({ images: 0, last: 'This request could not be generated because of the content policy.' });
    const a = await svc.wait(svc.enqueue(validateRequest({ prompt: 'x' })).id, 10_000);
    expect(a.status).toBe('error');
    expect(a.error).toContain('content policy');
    fake({ images: 0, fail: 'You have hit your usage limit' });
    const b = await svc.wait(svc.enqueue(validateRequest({ prompt: 'x' })).id, 10_000);
    expect(b.error).toMatch(/usage limit/);
  });

  it('edit: the source image is passed with -i and as referenced_image_paths', async () => {
    login();
    fake({ images: 1 });
    const first = (await svc.wait(svc.enqueue(validateRequest({ prompt: 'first' })).id, 10_000)).images[0]!;
    const done = await svc.wait(svc.enqueue(validateRequest({ prompt: 'make the background blue', edit: first.id })).id, 10_000);
    expect(done.status).toBe('done');
    expect(done.images[0]!.source).toBe(first.id);
    const exec = calls().filter((c) => c.cmd === 'exec').at(-1)!;
    const i = exec.args.indexOf('-i');
    expect(i).toBeGreaterThan(0);
    expect(exec.args[i + 1]).toMatch(/source\.png$/);
    expect(i + 2).toBe(exec.args.length);
    expect(exec.prompt).toContain('referenced_image_paths');
    // The source image stays in the gallery and is not copied as a new image
    expect(fs.existsSync(path.join(svc.galleryDir, first.file))).toBe(true);
    expect((await svc.list()).length).toBe(2);
  });

  it('delete moves to the trash; invalid file names are not served', async () => {
    login();
    fake({ images: 1 });
    const g = (await svc.wait(svc.enqueue(validateRequest({ prompt: 'x' })).id, 10_000)).images[0]!;
    await svc.remove(g.id);
    expect(await svc.file(g.file)).toBeNull();
    expect(fs.existsSync(path.join(svc.galleryDir, '.trash', g.file))).toBe(true);
    for (const bad of ['../codex/auth.json', '..%2fauth.json', 'short.png', `${g.id}.json`, `${g.id}.png/../x`]) expect(await svc.file(bad)).toBeNull();
    await expect(svc.get('../../etc')).rejects.toBeInstanceOf(ImageError);
  });

  it('upload: only a real image is accepted', async () => {
    const png = fs.readFileSync(path.join(home, 'src.png'));
    const rec = await svc.upload(png, 'logo.png');
    expect(rec).toMatchObject({ ratio: 'uploaded', width: 64, height: 48 });
    await expect(svc.upload(Buffer.from('<svg/>'), 'x.svg')).rejects.toThrow(/Could not read/);
  });

  it('queue limit', async () => {
    const small = new ImageService(account, { root: path.join(dir, 'queue'), maxQueue: 1 });
    login();
    fake({ images: 1 });
    small.enqueue(validateRequest({ prompt: 'a' }));
    expect(() => small.enqueue(validateRequest({ prompt: 'b' }))).toThrow(/Queue is full/);
  });
});

describe('Validation and helpers', () => {
  it('request validation', () => {
    expect(() => validateRequest({ prompt: '  ' })).toThrow(/empty/);
    expect(() => validateRequest({ prompt: 'x', count: 5 })).toThrow(/count/);
    expect(() => validateRequest({ prompt: 'x', count: 1.5 })).toThrow(/count/);
    expect(() => validateRequest({ prompt: 'x', ratio: 'wide' })).toThrow(/ratio/);
    expect(() => validateRequest({ prompt: 'x', edit: '../a' })).toThrow(/gallery image id/);
    expect(validateRequest({ prompt: ' x ', transparent: true })).toEqual({ mode: 'generate', prompt: 'x', ratio: 'auto', transparent: true, count: 1 });
    const gid = 'A'.repeat(16);
    expect(validateRequest({ prompt: 'x', edit: gid })).toMatchObject({ mode: 'edit', source: gid });
    expect(() => validateRequest({ mode: 'edit', prompt: 'x' })).toThrow(/source/);
    expect(() => validateRequest({ mode: 'revise', prompt: 'x', source: gid, count: 2 })).toThrow(/single image/);
    expect(validateRequest({ mode: 'remove_background', source: gid })).toMatchObject({ transparent: true, count: 1 });
    expect(validateRequest({ mode: 'remove_background', source: gid }).prompt).toMatch(/Remove the background/);
    expect(() => validateRequest({ prompt: 'x', references: ['B'.repeat(16), 'C'.repeat(16), 'D'.repeat(16), 'E'.repeat(16), 'F'.repeat(16)] })).toThrow(/at most 4/i);
    // The source is not repeated in the reference list
    expect(validateRequest({ mode: 'edit', prompt: 'x', source: gid, references: [gid, 'B'.repeat(16)] }).references).toEqual(['B'.repeat(16)]);
  });

  it('prompt text: transparency and the edit instruction', () => {
    const p = buildPrompt({ mode: 'generate', prompt: 'logo', ratio: 'square', transparent: true, count: 1 }, { references: [], nativeTransparent: true });
    expect(p).toContain('transparent_background to true');
    expect(p).toContain('square 1:1');
    expect(p).toContain('Do not pass referenced_image_paths');
    // Chroma path: native transparency off, a flat key backdrop is requested
    const k = buildPrompt({ mode: 'generate', prompt: 'red apple', ratio: 'auto', transparent: true, count: 1 }, { references: [], nativeTransparent: false, backdrop: 'green' });
    expect(k).toContain('transparent_background to false');
    expect(k).toContain('chroma key green (#00B140)');
    // A preset wraps the description with art direction; quoted text lifts the text ban
    const logo = buildPrompt({ mode: 'generate', prompt: 'coffee shop "MOKA"', ratio: 'auto', transparent: false, count: 1, preset: 'logo' });
    expect(logo).toContain('coffee shop "MOKA"');
    expect(logo).toContain('TEXT OVERRIDE');
    expect(logo.length).toBeGreaterThan(buildPrompt({ mode: 'generate', prompt: 'coffee shop', ratio: 'auto', transparent: false, count: 1 }).length + 200);
    // The EDIT MODE directive in an edit
    expect(buildPrompt({ mode: 'edit', prompt: 'make it green', ratio: 'auto', transparent: false, count: 1, source: 'A'.repeat(16) }, { source: '/x/source.png', references: [], nativeTransparent: false })).toContain('EDIT MODE');
  });

  it('quota line', () => {
    expect(parseQuota('{"type":"x"}')).toBeNull();
    expect(parseQuota(JSON.stringify({ msg: { rate_limits: { primary: { used_percent: 40, window_minutes: 300, resets_at: 1790000000 } } } }))?.primary).toMatchObject({ percent: 40, resetsAt: new Date(1790000000 * 1000).toISOString() });
  });
});

describe('image skill', () => {
  it('generate: returns text + a preview image; an error comes back as text', async () => {
    const skill = imageSkill(svc);
    const fail = await skill.handlers.get('generate')!({ prompt: 'x' }, {});
    expect(fail.ok).toBe(false);
    expect(fail.text).toContain('Not logged in to ChatGPT');
    login();
    fake({ images: 1 });
    const r = await skill.handlers.get('generate')!({ prompt: 'lighthouse', ratio: 'portrait' }, {});
    expect(r.ok).toBe(true);
    const body = js(r.text) as { images: { id: string; url: string }[]; quota: { short: { usage: string } } };
    expect(body.images[0]!.url).toMatch(/\/g\/[A-Za-z0-9_-]{16}\.png$/);
    expect(body.quota.short.usage).toBe('13%');
    expect(r.images).toHaveLength(1);
    expect(r.images![0]!.mimeType).toBe('image/jpeg');
    const listed = await skill.handlers.get('list')!({ limit: 5 }, {});
    expect(listed.text).toContain(body.images[0]!.id);
    const status = await skill.handlers.get('status')!({}, {});
    expect(js(status.text)).toMatchObject({ login: { connected: true, account: 'user@example.com', plan: 'plus' } });
    expect(skill.manifest.tools.find((t) => t.name === 'delete')?.destructive).toBe(true);
  });
});

describe('Edit, revise and undo', () => {
  const run = async (input: Record<string, unknown>) => svc.wait(svc.enqueue(validateRequest(input)).id, 10_000);

  it('revise: same id and address, the previous version is archived; undo brings the old content back as a new version', async () => {
    login();
    fake({ images: 1 });
    const first = (await run({ prompt: 'red box' })).images[0]!;
    const etag1 = (await svc.file(first.file))!.etag;
    const v1 = fs.readFileSync(path.join(svc.galleryDir, first.file));
    fake({ images: 1, src: 'src2.png' });
    const job = await run({ mode: 'revise', source: first.id, prompt: 'make the box blue' });
    expect(job.status).toBe('done');
    const g = job.images[0]!;
    expect(g).toMatchObject({ id: first.id, file: first.file, version: 2, prompt: 'make the box blue' });
    expect(g.history).toHaveLength(1);
    expect(g.history![0]).toMatchObject({ version: 1, prompt: 'red box' });
    expect(fs.readFileSync(path.join(svc.galleryDir, '.versions', g.history![0]!.file))).toEqual(v1);
    expect(fs.readFileSync(path.join(svc.galleryDir, g.file))).not.toEqual(v1);
    expect((await svc.file(g.file))!.etag).not.toBe(etag1);
    expect((await svc.list()).map((x) => x.id)).toEqual([first.id]);
    const exec = calls().filter((c) => c.cmd === 'exec').at(-1)!;
    expect(exec.prompt).toContain('The first referenced image is the image to edit');

    const undone = await svc.restore(first.id);
    expect(undone.from).toBe('version');
    expect(undone.rec.version).toBe(3);
    expect(undone.rec.history!.map((x) => x.version)).toEqual([1, 2]);
    expect(fs.readFileSync(path.join(svc.galleryDir, undone.rec.file))).toEqual(v1);
    await expect(svc.restore(first.id, 9)).rejects.toThrow(/Version not found/);
  });

  it('an image thrown into the trash comes back; undo on an image without versions is an error', async () => {
    login();
    fake({ images: 1 });
    const g = (await run({ prompt: 'x' })).images[0]!;
    await expect(svc.restore(g.id)).rejects.toThrow(/no previous version/);
    await svc.remove(g.id);
    expect((await svc.trash()).map((x) => x.id)).toEqual([g.id]);
    const r = await svc.restore(g.id);
    expect(r.from).toBe('trash');
    expect(await svc.file(g.file)).not.toBeNull();
    expect(await svc.trash()).toEqual([]);
  });

  it('background removal: transparent, a new image, the source does not change', async () => {
    login();
    fake({ images: 1 });
    const k = (await run({ prompt: 'product' })).images[0]!;
    // The model returns the subject on a green key backdrop, the server cuts it out
    fake({ images: 1, src: 'green.png' });
    const job = await run({ mode: 'remove_background', source: k.id });
    const g = job.images[0]!;
    expect(g.id).not.toBe(k.id);
    expect(g).toMatchObject({ transparent: true, operation: 'remove_background', source: k.id, prompt: '(background removed) product' });
    const exec = calls().filter((c) => c.cmd === 'exec').at(-1)!;
    expect(exec.prompt).toContain('Remove the background');
    expect(exec.prompt).toMatch(/chroma key (green|magenta|blue)/);
    const px = await sharp(path.join(svc.galleryDir, g.file)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number) => px.data[(y * px.info.width + x) * 4 + 3];
    expect(at(2, 2)).toBe(0);
    expect(at(32, 32)).toBe(255);
    expect((await svc.get(k.id)).version).toBeUndefined();
  });

  it('references: copied to the job folder, passed with -i and referenced_image_paths, written to the record', async () => {
    login();
    fake({ images: 1 });
    const a = (await run({ prompt: 'style' })).images[0]!;
    const b = (await run({ prompt: 'product' })).images[0]!;
    const fresh = (await run({ prompt: 'this product in this style', references: [a.id, b.id] })).images[0]!;
    expect(fresh.references).toEqual([a.id, b.id]);
    let exec = calls().filter((c) => c.cmd === 'exec').at(-1)!;
    expect(exec.args.slice(exec.args.indexOf('-i') + 1).map((x) => path.basename(x))).toEqual(['reference-1.png', 'reference-2.png']);
    expect(exec.prompt).toContain('references only');
    expect(exec.prompt).not.toContain('The first referenced image is the image to edit');
    await run({ mode: 'edit', source: a.id, prompt: 'add the product', references: [b.id] });
    exec = calls().filter((c) => c.cmd === 'exec').at(-1)!;
    expect(exec.args.slice(exec.args.indexOf('-i') + 1).map((x) => path.basename(x))).toEqual(['source.png', 'reference-1.png']);
    // Source and reference files do not count as new images
    expect((await svc.list()).length).toBe(4);
  });

  it('import from a URL: PNG as is, GIF becomes PNG, SVG and broken data are rejected', async () => {
    const png = fs.readFileSync(path.join(home, 'src.png'));
    const gif = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#0f0' } }).gif().toBuffer();
    const urls: string[] = [];
    const s2 = new ImageService(account, { root: fs.mkdtempSync(path.join(dir, 'import-')), fetchImage: async (u) => { urls.push(u); return u.endsWith('.gif') ? gif : u.endsWith('.svg') ? Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>') : u.endsWith('.bin') ? Buffer.from('broken') : png; } });
    const a = await s2.importUrl('https://example.com/a.png');
    expect(a).toMatchObject({ format: 'png', operation: 'import', width: 64 });
    expect(a.prompt).toContain('example.com/a.png');
    expect((await s2.importUrl('https://example.com/b.gif')).format).toBe('png');
    await expect(s2.importUrl('https://example.com/c.svg')).rejects.toThrow(/Could not read/);
    await expect(s2.importUrl('https://example.com/d.bin')).rejects.toThrow(/Could not read/);
    expect(await s2.resolveRef(a.id)).toBe(a.id);
    const viaUrl = await s2.resolveRef('https://example.com/e.png');
    expect(viaUrl).not.toBe(a.id);
    await expect(s2.resolveRef('ftp://x')).rejects.toThrow(/https URL/);
    expect(urls).toHaveLength(5);
  });
});

describe('Safe download', () => {
  it('internal network addresses are rejected', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.3.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1']) expect(isPublicIp(ip), ip).toBe(false);
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) expect(isPublicIp(ip), ip).toBe(true);
  });

  it('URL rules: https only, port 443, no credentials, no internal network name', () => {
    expect(checkUrl('https://example.com/a.png').hostname).toBe('example.com');
    for (const bad of ['http://example.com/a.png', 'https://u:p@example.com/a.png', 'https://example.com:8443/a.png', 'https://127.0.0.1/a.png', 'https://[::1]/a.png', 'https://localhost/a.png', 'https://metadata.internal/a', 'file']) expect(() => checkUrl(bad), bad).toThrow();
  });

  it('an internal address resolved at connect time is rejected (DNS rebinding)', async () => {
    const err = await new Promise<Error | null>((resolve) => safeLookup('localhost', {}, (e) => resolve(e)));
    expect(err?.message).toMatch(/Internal network addresses are not allowed/);
  });
});

describe('image skill: a refused request imports nothing', () => {
  it('a bad preset, count or full queue leaves no image from a URL source or reference in the gallery', async () => {
    const png = fs.readFileSync(path.join(home, 'src.png'));
    const s3 = new ImageService(account, { root: fs.mkdtempSync(path.join(dir, 'refused-')), fetchImage: async () => png, maxQueue: 0 });
    const h = (n: string) => imageSkill(s3).handlers.get(n)!;
    login();
    const url = 'https://example.com/foto.png';
    for (const input of [
      { source: url, instruction: 'x', preset: 'no-such-preset' },
      { source: url, instruction: 'x', count: 9 },
      { source: url, instruction: 'x', reference: url, size: 'huge' },
      // Valid request, but the queue has no room
      { source: url, instruction: 'make the sky purple' },
    ]) {
      const r = await h('edit')(input, {});
      expect(r.ok, JSON.stringify(input)).toBe(false);
      expect(await s3.list(), JSON.stringify(input)).toEqual([]);
    }
  });
});

describe('image skill: editing tools', () => {
  it('14 tools are defined separately; edit works with a URL, revise/show/undo/trash', async () => {
    const png = fs.readFileSync(path.join(home, 'src.png'));
    const s2 = new ImageService(account, { root: fs.mkdtempSync(path.join(dir, 'skill-')), fetchImage: async () => png });
    const skill = imageSkill(s2);
    expect(skill.manifest.tools.map((t) => t.name)).toEqual(['generate', 'edit', 'revise', 'remove_background', 'import', 'show', 'presets', 'preset', 'undo', 'job', 'status', 'list', 'pin', 'delete']);
    const h = (n: string) => skill.handlers.get(n)!;
    login();
    fake({ images: 1 });

    const d = await h('edit')({ source: 'https://example.com/foto.png', instruction: 'make the sky purple' }, {});
    expect(d.ok).toBe(true);
    const dj = js(d.text) as { images: { id: string; source: string; operation: string }[] };
    expect(dj.images[0]!.operation).toBe('edit');
    const sourceId = dj.images[0]!.source;
    expect((await s2.get(sourceId)).operation).toBe('import');
    expect(d.images).toHaveLength(1);

    fake({ images: 1, src: 'src2.png' });
    const g = await h('revise')({ id: dj.images[0]!.id, instruction: 'brighter' }, {});
    const gj = js(g.text) as { images: { id: string; version: number; previousVersions: number[] }[]; note: string };
    expect(gj.images[0]).toMatchObject({ id: dj.images[0]!.id, version: 2, previousVersions: [1] });
    expect(gj.note).toContain('image_undo');
    // Revise takes a gallery id only: a URL cannot be given
    expect((await h('revise')({ id: 'https://example.com/x.png', instruction: 'x' }, {})).text).toMatch(/gallery image id/);

    const shown = await h('show')({ id: dj.images[0]!.id }, {});
    expect(js(shown.text).history).toHaveLength(1);
    expect(shown.images).toHaveLength(1);

    const undone = await h('undo')({ id: dj.images[0]!.id, version: 1 }, {});
    expect(js(undone.text).image.version).toBe(3);

    // If the model gives no flat backdrop it cannot be cut out: the image is still delivered, the reason is in modelNote
    const flat = js((await h('remove_background')({ source: sourceId }, {})).text) as { images: { transparent: boolean }[]; modelNote: string };
    expect(flat.images[0]!.transparent).toBe(false);
    expect(flat.modelNote).toContain('Could not prepare a transparent background');
    fake({ images: 1, src: 'green.png' });
    const cut = await h('remove_background')({ source: sourceId }, {});
    expect(js(cut.text).images[0]).toMatchObject({ transparent: true, operation: 'remove_background' });
    expect(cut.images![0]!.mimeType).toBe('image/png');

    const imported = await h('import')({ url: 'https://example.com/other.png' }, {});
    expect(js(imported.text).image.operation).toBe('import');

    await h('delete')({ id: sourceId }, {});
    const trashed = js((await h('list')({ trash: true }, {})).text) as { images: { id: string }[] };
    expect(trashed.images.map((x) => x.id)).toEqual([sourceId]);
    expect((await h('undo')({ id: sourceId }, {})).text).toContain('back from the trash');

    const ref = await h('generate')({ prompt: 'in this style', reference: [sourceId, 'https://example.com/r.png'] }, {});
    expect(js(ref.text).images[0].references).toHaveLength(2);
    expect((await h('generate')({ prompt: 'x', reference: ['1', '2', '3', '4', '5'] }, {})).text).toMatch(/At most 4/);
  });
});

describe('Presets, frame, mask, transparent source', () => {
  const run = async (input: Record<string, unknown>) => svc.wait(svc.enqueue(validateRequest(input)).id, 10_000);

  it('preset: art direction in the prompt, the result in the preset\'s frame; an unknown preset is rejected', async () => {
    login();
    fake({ images: 1 });
    const g = (await run({ prompt: 'cat', preset: 'favicon' })).images[0]!;
    const exec = calls().filter((c) => c.cmd === 'exec').at(-1)!;
    expect(exec.prompt).toContain('cat');
    expect(exec.prompt).toMatch(/16 pixels/);
    expect(g.width).toBe(g.height);
    expect(g.preset).toBe('favicon');
    expect(() => validateRequest({ prompt: 'x', preset: 'no-such-preset' })).toThrow(/Unknown preset/);
  });

  it('size: centre-cropped to the exact frame, never enlarged', async () => {
    login();
    fake({ images: 1 });
    const a = (await run({ prompt: 'x', size: '32x32' })).images[0]!;
    expect([a.width, a.height]).toEqual([32, 32]);
    const b = (await run({ prompt: 'x', size: '1920x1080' })).images[0]!;
    expect(b.width).toBeLessThanOrEqual(64);
    expect(Math.abs(b.width / b.height - 16 / 9)).toBeLessThan(0.05);
    expect(() => validateRequest({ prompt: 'x', size: '10x5000' })).toThrow(/size/);
  });

  it('mask: the guide image is sent, the unmarked area keeps the original pixels', async () => {
    login();
    fake({ images: 1 });
    const source = (await run({ prompt: 'red' })).images[0]!;
    // Left half transparent (to change), right half opaque (to keep)
    const raw = Buffer.alloc(64 * 48 * 4);
    for (let y = 0; y < 48; y += 1) for (let x = 0; x < 64; x += 1) raw[(y * 64 + x) * 4 + 3] = x < 32 ? 0 : 255;
    const maskPng = await sharp(raw, { raw: { width: 64, height: 48, channels: 4 } }).png().toBuffer();
    const mask = await svc.saveMask(`data:image/png;base64,${maskPng.toString('base64')}`);
    fake({ images: 1, src: 'src2.png' });
    const g = (await run({ mode: 'revise', source: source.id, prompt: 'make the left side blue', mask })).images[0]!;
    const exec = calls().filter((c) => c.cmd === 'exec').at(-1)!;
    expect(exec.prompt).toContain('MASKED EDIT');
    expect(exec.args.slice(exec.args.indexOf('-i') + 1).map((x) => path.basename(x))).toEqual(['source.png', 'guide.png']);
    const px = await sharp(path.join(svc.galleryDir, g.file)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const rgb = (x: number, y: number) => [...px.data.subarray((y * 64 + x) * 3, (y * 64 + x) * 3 + 3)];
    expect(rgb(60, 24)).toEqual([238, 0, 51]);
    expect(rgb(4, 24)[2]).toBeGreaterThan(200);
    // Black-and-white mask: the white area changes; an empty mask is rejected
    const bw = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).composite([{ input: await sharp({ create: { width: 4, height: 8, channels: 3, background: '#fff' } }).png().toBuffer(), left: 0, top: 0 }]).png().toBuffer();
    expect(await svc.saveMask(bw.toString('base64').padEnd(120, '='))).toMatch(/^[a-f0-9]{16}$/);
    const empty = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer();
    await expect(svc.saveMask(`data:image/png;base64,${empty.toString('base64')}`)).rejects.toThrow(/no area to change/);
    expect(() => validateRequest({ prompt: 'x', mask })).toThrow(/only used with edit/);
  });

  it('a transparent source is flattened onto a flat backdrop when edited, and the result is cut out again', async () => {
    login();
    const cut = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: await sharp({ create: { width: 24, height: 24, channels: 3, background: '#d02020' } }).png().toBuffer(), left: 20, top: 20 }])
      .png()
      .toBuffer();
    const source = await svc.upload(cut, 'cutout.png');
    fake({ images: 1, src: 'green.png' });
    const g = (await run({ mode: 'edit', source: source.id, prompt: 'make the square a bit redder' })).images[0]!;
    const exec = calls().filter((c) => c.cmd === 'exec').at(-1)!;
    expect(exec.prompt).toContain('is empty transparent background');
    expect(g.transparent).toBe(true);
  });

  it('preset tools: list, search, details', async () => {
    const skill = imageSkill(svc);
    const l = js((await skill.handlers.get('presets')!({ group: 'brand' }, {})).text) as { presets: { id: string; group: string }[]; groups: unknown[] };
    expect(l.presets.length).toBeGreaterThan(3);
    expect(l.presets.every((x) => x.group === 'brand')).toBe(true);
    const a = js((await skill.handlers.get('presets')!({ query: 'favicon' }, {})).text) as { presets: { id: string }[] };
    expect(a.presets.map((x) => x.id)).toContain('favicon');
    const d = await skill.handlers.get('preset')!({ id: 'cutout' }, {});
    expect(js(d.text)).toMatchObject({ id: 'cutout', frame: expect.stringContaining('1024x1024') });
    expect((await skill.handlers.get('preset')!({ id: 'missing' }, {})).ok).toBe(false);
  });
});

describe('Retention: 30-day automatic deletion, pinning, disk cap', () => {
  const run = async (input: Record<string, unknown>) => svc.wait(svc.enqueue(validateRequest(input)).id, 10_000);
  const DAY = 86_400_000;
  /** Moves the record's dates into the past (for tests) */
  const age = (dir: string, id: string, days: number, extra: Record<string, unknown> = {}) => {
    const f = path.join(dir, `${id}.json`);
    const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
    const iso = new Date(Date.now() - days * DAY).toISOString();
    rec.createdAt = iso;
    if (rec.updatedAt) rec.updatedAt = iso;
    for (const g of rec.history ?? []) g.date = iso;
    fs.writeFileSync(f, JSON.stringify({ ...rec, ...extra }));
  };

  it('an expired image (including those in the trash) is deleted with its file and versions; pinned and new ones stay', async () => {
    login();
    fake({ images: 1 });
    const old = (await run({ prompt: 'old' })).images[0]!;
    const pinned = (await run({ prompt: 'pinned' })).images[0]!;
    const recent = (await run({ prompt: 'recent' })).images[0]!;
    const inTrash = (await run({ prompt: 'in trash' })).images[0]!;
    fake({ images: 1, src: 'src2.png' });
    await run({ mode: 'revise', source: old.id, prompt: 'change it' });
    await svc.setPinned(pinned.id, true);
    await svc.remove(inTrash.id);
    age(svc.galleryDir, old.id, 31);
    age(svc.galleryDir, pinned.id, 90);
    age(path.join(svc.galleryDir, '.trash'), inTrash.id, 31);
    const r = await svc.sweep();
    expect(r.expired).toBe(2);
    expect((await svc.list()).map((x) => x.id).sort()).toEqual([pinned.id, recent.id].sort());
    expect(await svc.trash()).toEqual([]);
    expect(fs.existsSync(path.join(svc.galleryDir, old.file))).toBe(false);
    expect(fs.readdirSync(path.join(svc.galleryDir, '.versions')).filter((f) => f.startsWith(old.id))).toEqual([]);
    expect(fs.existsSync(path.join(svc.galleryDir, pinned.file))).toBe(true);
    // Deletion date: last change + 30 days; none for a pinned image
    const y = await svc.get(recent.id);
    expect(Date.parse(svc.expiresAt(y)!) - Date.parse(y.createdAt)).toBe(30 * DAY);
    expect(svc.expiresAt(await svc.get(pinned.id))).toBeNull();
    // Once unpinned the period runs
    await svc.setPinned(pinned.id, false);
    expect((await svc.sweep()).expired).toBe(1);
  });

  it('versions of a pinned image older than 30 days are deleted, the image stays', async () => {
    login();
    fake({ images: 1 });
    const g = (await run({ prompt: 'x' })).images[0]!;
    fake({ images: 1, src: 'src2.png' });
    await run({ mode: 'revise', source: g.id, prompt: 'y' });
    await svc.setPinned(g.id, true);
    const rec = JSON.parse(fs.readFileSync(path.join(svc.galleryDir, `${g.id}.json`), 'utf8'));
    rec.history[0].date = new Date(Date.now() - 40 * DAY).toISOString();
    fs.writeFileSync(path.join(svc.galleryDir, `${g.id}.json`), JSON.stringify(rec));
    const r = await svc.sweep();
    expect(r.version).toBe(1);
    expect((await svc.get(g.id)).history).toEqual([]);
    expect(fs.readdirSync(path.join(svc.galleryDir, '.versions'))).toEqual([]);
  });

  it('temporary files: masks, job folders and Codex leftovers older than 1 day are deleted', async () => {
    const stale = (Date.now() - 2 * DAY) / 1000;
    const maskDir = path.join(svc.opts.root, 'masks');
    const isDir = path.join(svc.opts.root, 'jobs', 'partial');
    const gen = path.join(home, 'generated_images', 'old');
    for (const d of [maskDir, isDir, gen]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(maskDir, 'aaaaaaaaaaaaaaaa.png'), 'x');
    fs.writeFileSync(path.join(maskDir, 'bbbbbbbbbbbbbbbb.png'), 'x');
    fs.writeFileSync(path.join(gen, 'ig.png'), 'x');
    fs.utimesSync(path.join(maskDir, 'aaaaaaaaaaaaaaaa.png'), stale, stale);
    fs.utimesSync(isDir, stale, stale);
    fs.utimesSync(gen, stale, stale);
    const r = await svc.sweep();
    expect(r.temp).toBeGreaterThanOrEqual(3);
    expect(fs.readdirSync(maskDir)).toEqual(['bbbbbbbbbbbbbbbb.png']);
    expect(fs.existsSync(isDir)).toBe(false);
    expect(fs.existsSync(gen)).toBe(false);
  });

  it('when the disk cap is exceeded the oldest unpinned images are deleted', async () => {
    const s2 = new ImageService(account, { root: fs.mkdtempSync(path.join(dir, 'cap-')), maxMb: 0.0005 });
    const png = fs.readFileSync(path.join(home, 'src.png'));
    const a = await s2.upload(png, 'a.png');
    const b = await s2.upload(png, 'b.png');
    const c = await s2.upload(png, 'c.png');
    await s2.setPinned(a.id, true);
    age(s2.galleryDir, b.id, 5);
    const r = await s2.sweep();
    expect(r.overCap).toBeGreaterThanOrEqual(1);
    const remaining = (await s2.list()).map((x) => x.id);
    expect(remaining).toContain(a.id);
    expect(remaining).not.toContain(b.id);
    void c;
  });

  it('a record thrown into the trash carries the deletion time, and the field goes away when it comes back', async () => {
    const g = await svc.upload(fs.readFileSync(path.join(home, 'src.png')), 'x.png');
    const t = await svc.remove(g.id);
    expect(t.trashedAt).toBeDefined();
    const r = await svc.restore(g.id);
    expect(r.rec.trashedAt).toBeUndefined();
    expect((await svc.get(g.id)).trashedAt).toBeUndefined();
  });

  it('tool output: the image first at original resolution, a summary line and an attached link; the pin tool', async () => {
    login();
    fake({ images: 1, src: 'green.png' });
    const skill = imageSkill(svc);
    const r = await skill.handlers.get('generate')!({ prompt: 'sea' }, {});
    expect(r.text.split('\n')[0]).toBe('Image ready.');
    expect(r.text).toMatch(/full file \(PNG, [\d,]+ MB\): http.*\/g\/[A-Za-z0-9_-]{16}\.png · deleted automatically on /);
    expect(r.links).toHaveLength(1);
    expect(r.links![0]).toMatchObject({ mimeType: 'image/png', name: expect.stringMatching(/\.png$/) });
    const meta = await sharp(Buffer.from(r.images![0]!.data, 'base64')).metadata();
    expect([meta.width, meta.height]).toEqual([64, 64]);
    const id = js<{ images: { id: string }[] }>(r.text).images[0]!.id;
    const pin = js<{ image: { pinned: boolean; expiresAt: string | null } }>((await skill.handlers.get('pin')!({ id }, {})).text);
    expect(pin.image).toMatchObject({ pinned: true, expiresAt: null });
    expect((await skill.handlers.get('show')!({ id }, {})).text).toContain('pinned (not deleted)');
    const status = js<{ retention: { days: number } }>((await skill.handlers.get('status')!({}, {})).text);
    expect(status.retention.days).toBe(30);
  });
});
