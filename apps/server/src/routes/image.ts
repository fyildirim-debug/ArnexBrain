import fs from 'node:fs/promises';
import { Hono } from 'hono';
import { requireUser, type PanelUser } from '../auth/session.js';
import { CodexError } from '../image/codex.js';
import { ImageError, validateRequest, type ImageRecord, type ImageService } from '../image/service.js';
import { imageView, jobView, quotaView } from '../image/skill.js';
import { IMAGE_PRESETS, PRESET_GROUPS } from '../image/presets.js';
import type { Store } from '../store/types.js';

type Env = { Variables: { user: PanelUser } };

const UPLOAD_MAX = 20 * 1024 * 1024;

/**
 * Panel: ChatGPT (Codex) login, image generation and the gallery. The contents of the session file
 * (tokens) are never returned by any endpoint. /g/<file> is public, but the address carries a 96-bit
 * random id and is closed to search engines (so a link in an MCP client opens without a panel login).
 */
export function imageRoutes(deps: { store: Store; image: ImageService; beforeLogout?: () => Promise<void> }): Hono<Env> {
  const app = new Hono<Env>();
  const svc = deps.image;
  const expiry = (r: ImageRecord) => svc.expiresAt(r);

  app.get('/g/:file', async (c) => {
    const f = await svc.file(c.req.param('file'));
    if (!f) return c.text('Not found', 404);
    // image_revise changes the content at the same address: the browser asks with the ETag every time
    const headers = { 'Cache-Control': 'private, no-cache', ETag: f.etag, 'X-Robots-Tag': 'noindex, nofollow' };
    if (c.req.header('if-none-match') === f.etag) return c.body(null, 304, headers);
    const body = await fs.readFile(f.path).catch(() => null);
    if (!body) return c.text('Not found', 404);
    return c.body(body, 200, { ...headers, 'Content-Type': f.mime });
  });

  app.use('/api/image/*', requireUser);
  app.use('/api/image', requireUser);

  const audit = (c: { get: (k: 'user') => PanelUser }, tool: string, args: unknown, ok: boolean, result: string) =>
    deps.store
      .addAudit({ ts: new Date().toISOString(), skill: 'image', tool, clientId: 'panel', userId: c.get('user').email, ok, ms: 0, argsPreview: JSON.stringify(args).slice(0, 300), resultPreview: result.slice(0, 300) })
      .catch(() => undefined);

  app.onError((err, c) => {
    if (err instanceof ImageError) return c.json({ error: 'image', message: err.message }, err.status);
    if (err instanceof CodexError) return c.json({ error: 'image', message: err.message }, 502);
    throw err;
  });

  app.get('/api/image', async (c) => {
    const fresh = c.req.query('refresh') === '1';
    const [login, quota, gallery] = await Promise.all([svc.account.status(fresh), svc.loadQuota(), svc.stats()]);
    const pending = svc.account.current();
    return c.json({
      login,
      pending,
      lastError: svc.account.lastError,
      lastLoginAt: svc.account.lastLoginAt,
      quota: quotaView(quota),
      jobs: svc.jobsView().map((j) => jobView(j, expiry)),
      gallery,
      retention: { days: svc.retentionDays, capMb: svc.maxMb, lastCleanup: svc.lastCleanup },
    });
  });

  app.post('/api/image/login', async (c) => {
    const login = await svc.account.start();
    void audit(c, 'login', {}, true, 'device code issued');
    return c.json({ pending: login });
  });

  app.post('/api/image/login/cancel', async (c) => {
    svc.account.cancel();
    return c.json({ ok: true });
  });

  app.post('/api/image/logout', async (c) => {
    // If the brain uses the same session it first falls back to OpenCode Go (after logout every call of it would fail)
    await deps.beforeLogout?.().catch(() => undefined);
    await svc.account.logout();
    void audit(c, 'logout', {}, true, 'ChatGPT session closed');
    return c.json({ ok: true });
  });

  app.get('/api/image/list', async (c) => {
    const limit = Math.max(1, Math.min(Number(c.req.query('limit') ?? 60) || 60, 500));
    return c.json({ images: (await svc.list(limit)).map((r) => imageView(r, expiry)) });
  });

  app.post('/api/image/generate', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    // A mask painted in the panel arrives as a data URL; it is saved and attached to the job by its id,
    // but only once the request (checked first with a stand-in mask id) and the queue would accept it
    const build = (mask: string | undefined) => validateRequest({ mode: body.mode, prompt: body.prompt, ratio: body.ratio, transparent: body.transparent, count: body.count, source: body.source, references: body.references, edit: body.edit, preset: body.preset, size: body.size, mask });
    const hasMask = typeof body.mask === 'string' && !!body.mask;
    build(hasMask ? '0000000000000000' : undefined);
    svc.assertQueueRoom();
    const request = build(hasMask ? await svc.saveMask(body.mask as string) : undefined);
    for (const id of [...(request.source ? [request.source] : []), ...(request.references ?? [])]) await svc.get(id);
    const job = svc.enqueue(request);
    void audit(c, request.mode, { ratio: request.ratio, transparent: request.transparent, count: request.count, source: request.source, references: request.references, prompt: request.prompt.slice(0, 120) }, true, `job ${job.id}`);
    return c.json(jobView(job, expiry));
  });

  app.post('/api/image/import', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { url?: unknown };
    if (typeof body.url !== 'string' || !body.url.trim()) throw new ImageError('url is required');
    const rec = await svc.importUrl(body.url.trim());
    void audit(c, 'import', { url: body.url.slice(0, 200) }, true, rec.id);
    return c.json({ image: imageView(rec, expiry) });
  });

  app.get('/api/image/presets', (c) => c.json({
    groups: PRESET_GROUPS,
    presets: IMAGE_PRESETS.map((x) => ({ id: x.id, label: x.label, group: x.group, description: x.description, example: x.placeholder, frame: x.output ? `${x.output.width}x${x.output.height}` : null, transparent: x.background === 'transparent' })),
  }));

  app.get('/api/image/trash', async (c) => c.json({ images: (await svc.trash(100)).map((r) => imageView(r, expiry)) }));

  app.post('/api/image/:id/undo', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { version?: unknown };
    const version = body.version === undefined || body.version === null ? undefined : Number(body.version);
    if (version !== undefined && !Number.isInteger(version)) throw new ImageError('version must be an integer');
    const r = await svc.restore(c.req.param('id'), version);
    void audit(c, 'undo', { id: r.rec.id, version }, true, r.from);
    return c.json({ image: imageView(r.rec, expiry), from: r.from });
  });

  app.post('/api/image/:id/pin', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { pinned?: unknown };
    const rec = await svc.setPinned(c.req.param('id'), body.pinned !== false);
    void audit(c, 'pin', { id: rec.id, pinned: !!rec.pinned }, true, rec.pinned ? 'pinned' : 'unpinned');
    return c.json({ image: imageView(rec, expiry) });
  });

  app.get('/api/image/:id', async (c) => {
    const rec = await svc.get(c.req.param('id'));
    return c.json({ image: imageView(rec, expiry), history: rec.history ?? [] });
  });

  app.get('/api/image/job/:id', async (c) => c.json(jobView(svc.job(c.req.param('id')), expiry)));

  app.post('/api/image/upload', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { filename?: unknown; data?: unknown };
    if (typeof body.data !== 'string' || !body.data) throw new ImageError('data (base64) is required');
    if (body.data.length > Math.ceil((UPLOAD_MAX * 4) / 3) + 8) throw new ImageError('Image may be at most 20 MB');
    const rec = await svc.upload(Buffer.from(body.data, 'base64'), typeof body.filename === 'string' ? body.filename : 'image');
    void audit(c, 'upload', { filename: body.filename }, true, rec.id);
    return c.json({ image: imageView(rec, expiry) });
  });

  app.delete('/api/image/:id', async (c) => {
    const rec = await svc.remove(c.req.param('id'));
    void audit(c, 'delete', { id: rec.id }, true, 'moved to the trash');
    return c.json({ ok: true });
  });

  return app;
}
