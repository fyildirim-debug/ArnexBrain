import { Hono } from 'hono';
import { config } from '../config.js';
import { requireUser, type PanelUser } from '../auth/session.js';
import { importSeeds } from '../knowledge/seed.js';
import { KnowledgeError, KnowledgeService, type KnowledgeInput } from '../knowledge/service.js';
import { IMPORT_MAX_BYTES, ImportError, titleFromFilename, toMarkdown } from '../knowledge/importer.js';
import type { Store } from '../store/types.js';

type Env = { Variables: { user: PanelUser } };

/** Panel knowledge API: requires a session; changes go to the audit log */
export function knowledgeRoutes(deps: { store: Store; knowledge: KnowledgeService }): Hono<Env> {
  const app = new Hono<Env>();
  app.use('/api/knowledge/*', requireUser);
  app.use('/api/knowledge', requireUser);

  const audit = (c: { get: (k: 'user') => PanelUser }, tool: string, args: unknown, result: string) =>
    deps.store
      .addAudit({ ts: new Date().toISOString(), skill: 'knowledge', tool, clientId: 'panel', userId: c.get('user').email, ok: true, ms: 0, argsPreview: JSON.stringify(args).slice(0, 300), resultPreview: result.slice(0, 300) })
      .catch(() => undefined);

  app.onError((err, c) => {
    if (err instanceof KnowledgeError) return c.json({ error: 'knowledge', message: err.message }, err.status);
    throw err;
  });

  app.get('/api/knowledge/kinds', (c) => c.json({ kinds: deps.knowledge.kinds() }));
  app.get('/api/knowledge/facets', async (c) => c.json(await deps.knowledge.facets()));

  app.get('/api/knowledge', async (c) => {
    const docs = await deps.knowledge.list({ q: c.req.query('q'), kind: c.req.query('kind'), project: c.req.query('project'), tag: c.req.query('tag') });
    return c.json({ docs: docs.map((d) => deps.knowledge.summarize(d)) });
  });

  /** Install plan preview (to show in the panel) */
  app.get('/api/knowledge/install-plan', async (c) => {
    const requested = c.req.query('client');
    const client = requested === 'claude' || requested === 'codex' ? requested : 'auto';
    const plan = await deps.knowledge.installPlan({}, client);
    const [instructions, block] = await Promise.all([deps.knowledge.instructionsText(), deps.knowledge.claudeMdBlock()]);
    return c.json({
      plan: { ...plan, files: plan.files.map((f) => ({ ...f, bytes: f.content?.length ?? 0, content: undefined })) },
      claudeMd: block,
      instructions,
      instructionsBytes: instructions.length,
    });
  });

  app.post('/api/knowledge/seed', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { force?: boolean };
    const r = await importSeeds(deps.knowledge, config.knowledgeDir, { force: body.force === true });
    void audit(c, 'seed', body, JSON.stringify(r));
    return c.json(r);
  });

  app.get('/api/knowledge/trash', async (c) => c.json({ docs: await deps.knowledge.trash() }));

  app.get('/api/knowledge/:slug', async (c) => c.json({ doc: await deps.knowledge.get(c.req.param('slug')) }));

  app.post('/api/knowledge', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as KnowledgeInput;
    const doc = await deps.knowledge.create(body, 'panel');
    void audit(c, 'create', { slug: doc.slug, kind: doc.kind }, doc.title);
    return c.json({ doc }, 201);
  });

  /**
   * Document from a file (PDF, DOCX, HTML, MD, TXT): body { filename, data (base64), title?, project?, tags? }.
   * It is converted to Markdown, secret patterns are removed, and it is saved as a document of kind 'note'.
   */
  app.post('/api/knowledge/import', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { filename?: unknown; data?: unknown; title?: unknown; project?: unknown; tags?: unknown };
    const filename = typeof body.filename === 'string' ? body.filename.trim().slice(0, 200) : '';
    if (!filename || typeof body.data !== 'string') return c.json({ error: 'knowledge', message: 'filename and data (base64) are required' }, 400);
    // base64 → bytes; the size is also limited before decoding (4/3 ratio)
    if (body.data.length > Math.ceil((IMPORT_MAX_BYTES * 4) / 3) + 4) return c.json({ error: 'knowledge', message: `The file can be at most ${IMPORT_MAX_BYTES / 1024 / 1024} MB.` }, 413);
    const bytes = new Uint8Array(Buffer.from(body.data, 'base64'));
    let converted: Awaited<ReturnType<typeof toMarkdown>>;
    try {
      converted = await toMarkdown(filename, bytes);
    } catch (err) {
      if (err instanceof ImportError) return c.json({ error: 'knowledge', message: err.message }, 400);
      throw err;
    }
    const tags = [...new Set([...(Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === 'string') : []), 'import', converted.format])];
    const title = (typeof body.title === 'string' && body.title.trim()) || titleFromFilename(filename);
    const doc = await deps.knowledge.create({
      kind: 'note', title, body: converted.markdown, tags,
      project: typeof body.project === 'string' && body.project.trim() ? body.project.trim() : null,
      description: `Imported from file: ${filename.replace(/^.*[\\/]/, '')} (${converted.format}${converted.pages ? `, ${converted.pages} pages` : ''})`.slice(0, 300),
      toInstructions: false,
    }, 'panel-import');
    void audit(c, 'import', { slug: doc.slug, format: converted.format, bytes: bytes.length, redacted: converted.redacted }, doc.title);
    return c.json({ doc: deps.knowledge.summarize(doc), format: converted.format, pages: converted.pages, redacted: converted.redacted, warnings: converted.warnings }, 201);
  });

  app.put('/api/knowledge/:slug', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<KnowledgeInput>;
    const doc = await deps.knowledge.update(c.req.param('slug'), body, 'panel');
    void audit(c, 'update', { slug: doc.slug, keys: Object.keys(body) }, `v${doc.version}`);
    return c.json({ doc });
  });

  app.delete('/api/knowledge/:slug', async (c) => {
    const slug = c.req.param('slug');
    await deps.knowledge.remove(slug, 'panel');
    void audit(c, 'delete', { slug }, 'moved to trash');
    return c.json({ ok: true, trashed: true });
  });

  app.post('/api/knowledge/:slug/restore', async (c) => {
    const doc = await deps.knowledge.restore(c.req.param('slug'));
    void audit(c, 'restore', { slug: doc.slug }, 'restored');
    return c.json({ doc: deps.knowledge.summarize(doc) });
  });

  /** Permanent delete: only for a document in the trash */
  app.delete('/api/knowledge/:slug/purge', async (c) => {
    const slug = c.req.param('slug');
    await deps.knowledge.purge(slug);
    void audit(c, 'purge', { slug }, 'permanently deleted');
    return c.json({ ok: true });
  });

  return app;
}
