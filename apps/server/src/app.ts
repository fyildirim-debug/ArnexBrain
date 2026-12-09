import type { MemoryAiControl } from './memory/control.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import { requestBodyLimit } from './body-limit.js';
import { config } from './config.js';
import { demoGuard } from './demo/guard.js';
import { oauthRoutes } from './oauth/routes.js';
import { errorPage } from './pages.js';
import { apiRoutes } from './routes/api.js';
import { mcpRoutes } from './routes/mcp.js';
import { vaultRoutes } from './routes/vault.js';
import { knowledgeRoutes } from './routes/knowledge.js';
import { memoryRoutes } from './routes/memory.js';
import { storageRoutes } from './routes/storage.js';
import { imageRoutes } from './routes/image.js';
import type { ImageService } from './image/service.js';
import type { KnowledgeService } from './knowledge/service.js';
import type { MemoryService } from './memory/service.js';
import type { VaultService } from './vault/service.js';
import type { SkillRegistry } from './skills/registry.js';
import type { SkillRunner } from './skills/runner.js';
import type { Store } from './store/types.js';

export interface AppDeps {
  store: Store;
  registry: SkillRegistry;
  runner: SkillRunner;
  vault: VaultService;
  knowledge: KnowledgeService;
  memory: MemoryService;
  memoryAiControl?: MemoryAiControl;
  /** ChatGPT image generation (without it the panel endpoints and /g/ are off) */
  image?: ImageService;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  if (!config.isProd) app.use('*', logger());
  app.use(
    '*',
    secureHeaders({
      // The panel uses Google Fonts; inline style is needed for the SPA and the consent page.
      // There is no inline script (index.html, the Vite output and pages.ts load only external modules):
      // with no 'unsafe-inline' in script-src an injected <script> does not run.
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
      // With no-referrer, browsers send "Origin: null" on a form POST to the same origin and the
      // consent form's origin check cannot see the Origin. same-origin: no referrer is still sent to any other origin.
      referrerPolicy: 'same-origin',
      crossOriginResourcePolicy: false,
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: false,
    }),
  );

  // Request bodies are counted as they arrive: a chunked upload with no Content-Length cannot exhaust memory
  app.use('*', requestBodyLimit());

  if (config.demo) app.use('*', demoGuard());

  app.get('/healthz', (c) => c.json({ ok: true, skills: deps.registry.list().map((s) => s.manifest.name) }));

  // State-changing requests to the panel API may come only from the panel's own origin (CSRF).
  // A SameSite=Lax cookie does not stop a request coming from another app under the same site (*.example.com).
  const panelOrigin = new URL(config.publicUrl).origin;
  app.use('/api/*', async (c, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next();
    const origin = c.req.header('origin');
    const devOrigin = !config.isProd && !!origin && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    if (origin ? origin !== panelOrigin && !devOrigin : ['cross-site', 'same-site'].includes(c.req.header('sec-fetch-site') ?? '')) {
      return c.json({ error: 'forbidden', message: 'The request origin does not match the panel' }, 403);
    }
    return next();
  });

  app.route('/', oauthRoutes(deps));
  // brain_route semantic ranking shares the memory's loaded embedding model and vector cache
  app.route('/', mcpRoutes({ ...deps, vault: deps.vault, embed: deps.memory ? (kind, text, id, version) => deps.memory.semantic.embed(kind, text, id, version) : undefined }));
  app.route('/', apiRoutes(deps));
  app.route('/', vaultRoutes(deps));
  app.route('/', knowledgeRoutes(deps));
  app.route('/', memoryRoutes({ ...deps, knowledge: deps.knowledge }));
  app.route('/', storageRoutes({ store: deps.store }));
  if (deps.image) app.route('/', imageRoutes({ store: deps.store, image: deps.image, beforeLogout: async () => { await deps.memoryAiControl?.leaveChatGpt(); } }));
  else app.all('/api/image/*', (c) => c.json({ error: 'disabled', message: 'The image skill is turned off on this server (ARNEX_DISABLED_SKILLS)' }, 404)).all('/api/image', (c) => c.json({ error: 'disabled', message: 'The image skill is turned off on this server (ARNEX_DISABLED_SKILLS)' }, 404));

  // Panel (React SPA), if it has been built
  app.get('*', async (c) => {
    const url = new URL(c.req.url);
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/mcp') || url.pathname.startsWith('/g/')) {
      return c.json({ error: 'not_found' }, 404);
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(url.pathname);
    } catch {
      return c.text('Bad Request', 400);
    }
    const rel = path.posix.normalize(decoded).replace(/^\/+/, '');
    const candidate = path.join(config.webDist, rel);
    if (candidate !== config.webDist && !candidate.startsWith(config.webDist + path.sep)) return c.text('Forbidden', 403);
    const tryFile = async (p: string) => {
      const st = await fs.stat(p).catch(() => null);
      if (!st?.isFile()) return null;
      const body = await fs.readFile(p);
      const ext = path.extname(p);
      const immutable = rel.startsWith('assets/');
      return c.body(body, 200, {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      });
    };
    return (await tryFile(candidate)) ?? (await tryFile(path.join(config.webDist, 'index.html'))) ?? (() => {
      const p = errorPage('Panel not installed', 'apps/web has not been built yet: run "pnpm build".', 404);
      return c.html(p.html, 404);
    })();
  });

  app.onError((err, c) => {
    console.error('[error]', err);
    if (c.req.header('accept')?.includes('text/html')) {
      const p = errorPage('Server error', config.isProd ? 'An unexpected error occurred.' : err.message, 500);
      return c.html(p.html, 500);
    }
    return c.json({ error: 'server_error', error_description: config.isProd ? 'Unexpected error' : err.message }, 500);
  });

  return app;
}
