import type { MemoryAiControl } from '../memory/control.js';
import { Hono } from 'hono';
import { requireUser, type PanelUser } from '../auth/session.js';
import { MemoryError, MemoryService, type MemoryInput } from '../memory/service.js';
import { ChatGptError } from '../chatgpt/chat.js';
import type { Store } from '../store/types.js';
import { auditPreview } from '../redact.js';
import type { VaultService } from '../vault/service.js';
import type { KnowledgeService } from '../knowledge/service.js';
import { backupStatus, type BackupStatus } from '../backup.js';
import { withWrite } from '../storage/context.js';
import { REVIEW_ID } from '../memory/review.js';
import { gunzipSync, gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { decrypt, encrypt } from '../crypto.js';
import { ChatImportError, parseExport, queueChats } from '../memory/chat-import.js';
import { enqueueIngest } from '../storage/ingest.js';

/** Maximum size of a chat export file (conversations.json or the export zip) */
const CHAT_IMPORT_MAX_BYTES = 50 * 1024 * 1024;

type Env = { Variables: { user: PanelUser } };

/** Panel persistent memory API: requires a session; changes go to the audit log */
export function memoryRoutes(deps: { store: Store; memory: MemoryService; knowledge?: KnowledgeService; memoryAiControl?: MemoryAiControl; vault?: VaultService; backups?: { status(): Promise<BackupStatus> } }): Hono<Env> {
  const app = new Hono<Env>();
  app.use('/api/memory/*', requireUser);
  app.use('/api/memory', requireUser);
  app.use('/api/backups', requireUser);

  /** Local backups: file name, size, time, age of the latest backup (no content and no restore) */
  app.get('/api/backups', async (c) => c.json(await (deps.backups ? deps.backups.status() : backupStatus())));

  const audit = (c: { get: (k: 'user') => PanelUser }, tool: string, args: unknown, result: string) =>
    deps.store
      .addAudit({ ts: new Date().toISOString(), skill: 'memory', tool, clientId: 'panel', userId: c.get('user').email, ok: true, ms: 0, ...auditPreview('memory', tool, args, result, 300) })
      .catch(() => undefined);

  /**
   * Panel change: with storage v3 a `panel-memory` evidence record is written first (actor: the panel email),
   * the operation runs in the context of that evidence; if it is rejected the evidence becomes `rejected`. Without v3 it runs directly.
   */
  const evidenced = async <T>(c: { get: (k: 'user') => PanelUser }, tool: string, input: unknown, fn: () => Promise<T>): Promise<T> => {
    const actor = c.get('user').email;
    const ev = await deps.memory.evidence({ kind: 'panel-memory', source: 'panel', actor, input, meta: { tool } });
    return withWrite({ episodeId: ev?.id, actor }, fn).catch(async (err: unknown) => {
      await ev?.reject(err);
      throw err;
    });
  };

  app.onError((err, c) => {
    if (err instanceof MemoryError) return c.json({ error: 'memory', message: err.message }, err.status);
    if (err instanceof ChatGptError) return c.json({ error: 'chatgpt', message: err.message }, 502);
    throw err;
  });

  if (deps.memoryAiControl) {
    const ai = deps.memoryAiControl;
    app.get('/api/memory/ai', async c => c.json(await ai.view()));
    app.put('/api/memory/ai', async c => c.json(await ai.save(await c.req.json())));
    app.post('/api/memory/ai/test', async c => c.json(await ai.test()));
    // ChatGPT provider: Codex session status and usage windows (login/logout live on the Images page; no endpoint returns the token)
    app.get('/api/memory/ai/chatgpt', async c => c.json(await ai.chatGptView(c.req.query('refresh') === '1')));
    app.get('/api/memory/ai/chatgpt/models', async c => c.json({ models: await ai.chatGptModels(c.req.query('refresh') === '1') }));
    app.post('/api/memory/ai/models', async c => c.json({models: await ai.models()}));
    // Test the models and pick the best fit: runs in the background, the result shows up in the panel view
    app.post('/api/memory/ai/models/bench', async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { apply?: unknown };
      void ai.runModelBench(body.apply !== false).catch((err: Error) => console.warn('[memory-ai] model benchmark failed:', err.message));
      return c.json({ started: true });
    });
    app.post('/api/memory/ai/restore/:id', async c => c.json(await evidenced(c, 'restore', { id: c.req.param('id') }, () => ai.restore(c.req.param('id')))));
    app.delete('/api/memory/ai/trash/:id', async c => {
      const purged = await evidenced(c, 'purge', { id: c.req.param('id') }, () => deps.memory.purgeDeleted(c.req.param('id')));
      // Permanently deleted text must not stay in the proposals of the review queue either (those matching by id or key)
      await ai.reviews.forget(purged).catch((err: Error) => console.warn('[memory-ai] could not clean up review proposals:', err.message));
      void audit(c, 'purge', { id: c.req.param('id') }, 'permanently deleted');
      return c.json({ ok: true });
    });
    // Review queue: destructive brain proposals that could not get approval from a different family; the owner applies or discards them
    app.get('/api/memory/ai/reviews', async (c) => c.json({ items: await ai.reviews.list() }));
    app.post('/api/memory/ai/reviews/:id/apply', async (c) => {
      const id = c.req.param('id');
      if (!REVIEW_ID.test(id)) return c.json({ error: 'memory', message: 'Invalid review proposal id' }, 400);
      const r = await evidenced(c, 'review-apply', { id }, () => ai.applyReview(id));
      // A partially applied proposal also shows as partial in the audit log
      void audit(c, 'review-apply', { id, action: r.item.action.action, keys: r.item.involved.map((e) => e.key), partial: r.partial }, r.partial ? `proposal PARTIALLY applied: ${r.message}` : `proposal applied with the owner's approval${r.warning ? ` (warning: ${r.warning})` : ''}`);
      return c.json({ ok: true, partial: r.partial, message: r.message, ...(r.warning ? { warning: r.warning } : {}), result: r.result });
    });
    app.post('/api/memory/ai/reviews/:id/discard', async (c) => {
      const id = c.req.param('id');
      if (!REVIEW_ID.test(id)) return c.json({ error: 'memory', message: 'Invalid review proposal id' }, 400);
      const r = await evidenced(c, 'review-discard', { id }, () => ai.discardReview(id));
      void audit(c, 'review-discard', { id, action: r.item.action.action, keys: r.item.involved.map((e) => e.key) }, `proposal discarded${r.warning ? ` (warning: ${r.warning})` : ''}`);
      return c.json({ ok: true, ...(r.warning ? { warning: r.warning } : {}) });
    });
    // Manual trigger: the next queued job runs without waiting for the interval and budget
    app.post('/api/memory/ai/organize', async c => c.json(await ai.work(false)));
    // Intelligence measurement: measure now (no model call), add/remove questions
    app.post('/api/memory/ai/eval/run', async (c) => c.json(await ai.runEval()));
    app.post('/api/memory/ai/eval/cases', async (c) => {
      const body = (await c.req.json().catch(() => null)) as { question?: unknown; keys?: unknown } | null;
      const question = typeof body?.question === 'string' ? body.question.trim() : '';
      const keys = Array.isArray(body?.keys) ? body.keys.filter((k): k is string => typeof k === 'string' && k.length <= 120) : [];
      if (question.length < 5 || question.length > 300 || !keys.length) return c.json({ error: 'memory', message: 'A question (5–300 characters) and at least one expected entry key are required' }, 400);
      const known = new Set((await deps.memory.all(true)).map((e) => e.key));
      const missing = keys.filter((k) => !known.has(k));
      if (missing.length) return c.json({ error: 'memory', message: `These keys are not in memory: ${missing.join(', ')}` }, 400);
      return c.json({ added: await ai.evals.add([{ question, keys, source: 'panel' }]) });
    });
    app.delete('/api/memory/ai/eval/cases/:id', async (c) => c.json({ ok: await ai.evals.remove(c.req.param('id')) }));
    // Run the reflection now (a single strong model call)
    app.post('/api/memory/ai/reflect', async (c) => {
      const s = await ai.settings.get();
      if (!s.enabled) return c.json({ error: 'memory', message: 'Memory AI is off' }, 409);
      await ai.assertBrainLock();
      return c.json(await ai.reflectNow());
    });
    // From the map: summarize a cluster without waiting for its turn (a single model call)
    app.post('/api/memory/galaxy/summarize', async (c) => {
      const body = (await c.req.json().catch(() => null)) as { anchor?: unknown } | null;
      const anchor = typeof body?.anchor === 'string' ? body.anchor.trim() : '';
      if (!anchor || anchor.length > 200) return c.json({ error: 'memory', message: 'A cluster anchor (anchor) is required' }, 400);
      const r = await ai.summarizeNow(anchor);
      void audit(c, 'theme', { anchor }, `theme: ${r.name}`);
      return c.json(r);
    });
  }

  /**
   * Chat export import (Claude/ChatGPT `conversations.json` or the export zip): chats are spread out
   * over time into the memory_process queue (at most 60 chunks per day, 400 per source in 30 days);
   * the brain extracts facts with its own budget, with an evidence quote. The same chat is not taken twice.
   * Needs storage v3 (the queue lives in the evidence table).
   */
  app.post('/api/memory/import-chats', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { filename?: unknown; data?: unknown };
    const filename = typeof body.filename === 'string' ? body.filename.trim().slice(0, 200) : '';
    if (!filename || typeof body.data !== 'string') return c.json({ error: 'memory', message: 'filename and data (base64) are required' }, 400);
    if (body.data.length > Math.ceil((CHAT_IMPORT_MAX_BYTES * 4) / 3) + 4) return c.json({ error: 'memory', message: 'The file can be at most 50 MB.' }, 413);
    const s = await deps.memory.storage();
    if (!s) return c.json({ error: 'memory', message: 'Chat import needs storage v3 (the queue lives in the evidence table).' }, 409);
    const bytes = Buffer.from(body.data, 'base64');
    let json: unknown;
    try {
      let text: string;
      if (bytes.subarray(0, 4).toString('latin1') === 'PK\u0003\u0004') {
        const zip = await JSZip.loadAsync(bytes);
        const entry = Object.values(zip.files).find((f) => !f.dir && /(^|\/)conversations\.json$/i.test(f.name));
        if (!entry) return c.json({ error: 'memory', message: 'There is no conversations.json in the zip.' }, 400);
        // Limit on the unpacked size (zip bomb): JSZip keeps this information only in an internal field
        const size = Number((entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0);
        if (size > 300 * 1024 * 1024) return c.json({ error: 'memory', message: 'conversations.json exceeds 300 MB when unpacked.' }, 413);
        text = await entry.async('string');
      } else text = bytes.toString('utf8').replace(/^\uFEFF/, '');
      json = JSON.parse(text);
    } catch {
      return c.json({ error: 'memory', message: 'Could not read the file: it is not a valid conversations.json or export zip.' }, 400);
    }
    let parsed: ReturnType<typeof parseExport>;
    try {
      parsed = parseExport(json);
    } catch (err) {
      if (err instanceof ChatImportError) return c.json({ error: 'memory', message: err.message }, 400);
      throw err;
    }
    // State rows are kept small (16 KB): gzip + encrypted
    const pack = (v: string) => encrypt('gzip:' + gzipSync(v).toString('base64'));
    const unpack = (raw: string) => { const plain = decrypt(raw); return plain.startsWith('gzip:') ? gunzipSync(Buffer.from(plain.slice(5), 'base64')).toString() : plain; };
    const summary = await queueChats({
      enqueue: async (text, meta) => (await enqueueIngest(s, text, `import:${parsed.source}`, meta))?.id ?? null,
      schedule: (id, at) => s.episodes.setState(id, { stateAt: at.toISOString() }),
      load: async (key) => { const row = await deps.store.getSecret('memory-chat-import', key); return row ? unpack(row.value) : null; },
      save: (key, value) => deps.store.putSecret('memory-chat-import', key, pack(value)),
    }, parsed.source, parsed.conversations);
    void audit(c, 'import-chats', { filename, source: parsed.source, conversations: summary.conversations }, `${summary.queuedConversations} chats, ${summary.queuedChunks} chunks queued`);
    return c.json(summary);
  });

  app.get('/api/memory/categories', (c) => c.json({ categories: deps.memory.categories() }));
  app.get('/api/memory/stats', async (c) => c.json(await deps.memory.stats()));
  app.get('/api/memory/graph', async (c) => c.json(await deps.memory.graph()));
  /** Neuron map: entries, themes and links in semantic space (from the Vault only title/type) */
  app.get('/api/memory/galaxy', async (c) => {
    const vault = deps.vault ? (await deps.vault.list()).map((v) => ({ id: v.id, title: v.title, type: v.type, project: v.project })) : [];
    const docs = deps.knowledge ? (await deps.knowledge.all()).map((d) => ({ slug: d.slug, title: d.title, kind: d.kind, project: d.project })) : [];
    return c.json(await deps.memory.galaxy({ vault, docs }));
  });
  app.get('/api/memory/context', async (c) => {
    const query = c.req.query('q') ?? '';
    if (!query.trim()) return c.json({ error: 'memory', message: 'q is required' }, 400);
    const maxChars = Number(c.req.query('maxChars') ?? 8000);
    return c.json(await deps.memory.contextBundle(query, Number.isFinite(maxChars) ? maxChars : 8000, { track: false }));
  });

  app.get('/api/memory', async (c) => {
    const passive = c.req.query('passive');
    const entries = await deps.memory.list({ q: c.req.query('q'), category: c.req.query('category'), project: c.req.query('project'), tag: c.req.query('tag'), archived: c.req.query('archived') === 'true', passive: passive === 'true' ? true : passive === 'false' ? false : undefined });
    return c.json({ entries });
  });

  /** The block that goes into the instructions, for preview in the panel */
  app.get('/api/memory/instructions', async (c) => {
    const text = await deps.memory.instructionsText();
    return c.json({ text, bytes: text.length });
  });

  app.post('/api/memory', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as MemoryInput;
    const r = await evidenced(c, 'create', body, () => deps.memory.save(body, 'panel'));
    void audit(c, r.created ? 'create' : 'update', { key: r.entry.key }, r.entry.text);
    return c.json(r, r.created ? 201 : 200);
  });

  app.put('/api/memory/:id', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<MemoryInput>;
    const entry = await evidenced(c, 'update', { id: c.req.param('id'), ...body }, () => deps.memory.update(c.req.param('id'), body, 'panel'));
    void audit(c, 'update', { id: entry.id, keys: Object.keys(body) }, entry.text);
    return c.json({ entry });
  });

  app.get('/api/memory/:id/history', async (c) => c.json({ history: await deps.memory.history(c.req.param('id')) }));

  app.delete('/api/memory/:id', async (c) => {
    const entry = await evidenced(c, 'delete', { id: c.req.param('id') }, () => deps.memory.remove(c.req.param('id'), { by: 'panel' }));
    const linked = deps.knowledge ? await deps.knowledge.pruneMemoryLinks([entry.key]) : { deleted: [], updated: [] };
    void audit(c, 'delete', { id: entry.id, key: entry.key }, 'moved to trash');
    return c.json({ ok: true, key: entry.key, trashed: true, linked });
  });

  return app;
}
