import { Hono } from 'hono';
import { requireUser, type PanelUser } from '../auth/session.js';
import type { Store } from '../store/types.js';
import { VaultError, VaultService } from '../vault/service.js';

type Env = { Variables: { user: PanelUser } };

/** Panel Vault API: every endpoint requires a session; reveals are written to the audit log */
export function vaultRoutes(deps: { store: Store; vault: VaultService }): Hono<Env> {
  const app = new Hono<Env>();
  app.use('/api/vault/*', requireUser);
  app.use('/api/vault', requireUser);

  const audit = (c: { get: (k: 'user') => PanelUser }, tool: string, args: unknown, ok: boolean, ms: number, result: string) =>
    deps.store
      .addAudit({ ts: new Date().toISOString(), skill: 'vault', tool, clientId: 'panel', userId: c.get('user').email, ok, ms, argsPreview: JSON.stringify(args).slice(0, 300), resultPreview: result.slice(0, 300) })
      .catch(() => undefined);

  app.onError((err, c) => {
    if (err instanceof VaultError) return c.json({ error: 'vault', message: err.message }, err.status);
    throw err;
  });

  app.get('/api/vault/types', (c) => c.json({ types: deps.vault.types() }));
  app.get('/api/vault/facets', async (c) => c.json(await deps.vault.facets()));

  app.get('/api/vault', async (c) => {
    const items = await deps.vault.list({ q: c.req.query('q'), type: c.req.query('type'), tag: c.req.query('tag'), favorite: c.req.query('favorite') === '1', project: c.req.query('project'), category: c.req.query('category'), trashed: c.req.query('trashed') === '1' });
    return c.json({ items: items.map((it) => deps.vault.toPublic(it)) });
  });

  app.post('/api/vault/:id/restore', async (c) => {
    const item = await deps.vault.restore(c.req.param('id'));
    void audit(c, 'restore', { id: item.id, title: item.title }, true, 0, 'restored');
    return c.json({ item: deps.vault.toPublic(item) });
  });

  /** Permanent delete: only for a record in the trash */
  app.delete('/api/vault/:id/purge', async (c) => {
    const id = c.req.param('id');
    await deps.vault.purge(id);
    void audit(c, 'purge', { id }, true, 0, 'permanently deleted');
    return c.json({ ok: true });
  });

  app.get('/api/vault/:id', async (c) => c.json({ item: deps.vault.toPublic(await deps.vault.get(c.req.param('id'))) }));

  app.post('/api/vault/:id/reveal', async (c) => {
    const started = Date.now();
    const item = await deps.vault.reveal(c.req.param('id'));
    void audit(c, 'reveal', { id: item.id, title: item.title }, true, Date.now() - started, `revealed: ${item.title}`);
    return c.json({ item: deps.vault.toPublic(item, true) }, 200, { 'Cache-Control': 'no-store' });
  });

  app.post('/api/vault', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Parameters<VaultService['create']>[0];
    const item = await deps.vault.create(body);
    void audit(c, 'create', { type: item.type, title: item.title }, true, 0, item.id);
    return c.json({ item: deps.vault.toPublic(item) }, 201);
  });

  app.put('/api/vault/:id', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Parameters<VaultService['update']>[1];
    const item = await deps.vault.update(c.req.param('id'), body);
    void audit(c, 'update', { id: item.id, keys: Object.keys(body) }, true, 0, item.title);
    return c.json({ item: deps.vault.toPublic(item) });
  });

  app.delete('/api/vault/:id', async (c) => {
    const id = c.req.param('id');
    const item = await deps.vault.remove(id);
    void audit(c, 'delete', { id, title: item.title }, true, 0, 'moved to trash');
    return c.json({ ok: true, trashed: true });
  });

  return app;
}
