import { Hono, type Context } from 'hono';
import { config } from '../config.js';
import { VERSION } from '../version.js';
import { decrypt, encrypt } from '../crypto.js';
import { AuthError, currentUser, login, logout, requireUser, type PanelUser } from '../auth/session.js';
import { forgetBearerCache } from '../oauth/service.js';
import { formatIssues, manifestSchema } from '../skills/manifest.js';
import { manifestFromOpenApi } from '../skills/openapi.js';
import type { SkillRegistry } from '../skills/registry.js';
import { SkillRunError, type SkillRunner } from '../skills/runner.js';
import { auditPreview } from '../redact.js';
import { RateLimiter, clientIp } from '../ratelimit.js';
import type { Store } from '../store/types.js';

export interface ApiDeps {
  store: Store;
  registry: SkillRegistry;
  runner: SkillRunner;
}

type Env = { Variables: { user: PanelUser } };

/** Failed-login limit: 10 per 15 min per IP, 30 per hour per account */
const loginByIp = new RateLimiter(10, 15 * 60_000);
const loginByEmail = new RateLimiter(30, 60 * 60_000);

const mask = (v: string) => (v.length <= 8 ? '••••' : `${v.slice(0, 3)}…${v.slice(-3)}`);

/**
 * The MCP name of a tool is "<skill>_<tool>", so a '_' in the skill name makes names ambiguous
 * ("a_b" + "c" and "a" + "b_c" end up with the same name). A new panel skill cannot contain '_'.
 */
const UNDERSCORE_NAME = "Skill name cannot contain '_': tool names are joined as \"<skill>_<tool>\" and could be confused with another skill's tool";
const clashMessage = (clashes: string[]) => `Tool name clashes with another skill's tool: ${clashes.join(', ')}`;

/** The JSON API used by the panel; everything requires a session (except login) */
export function apiRoutes(deps: ApiDeps): Hono<Env> {
  const app = new Hono<Env>();

  app.get('/api/info', (c) =>
    c.json({
      publicUrl: config.publicUrl,
      store: 'sqlite',
      mcpEndpoint: `${config.publicUrl}/mcp`,
      version: VERSION,
      features: { image: !config.disabledSkills.includes('image'), web: !config.disabledSkills.includes('web'), router: !config.disabledSkills.includes('router'), apiEditor: config.apiEditor },
      // The demo login is public on purpose: the login page shows it
      ...(config.demo ? { demo: { email: config.localAdmin.email, password: config.localAdmin.password } } : {}),
    }),
  );

  app.post('/api/auth/login', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { email?: string; password?: string };
    if (typeof body.email !== 'string' || typeof body.password !== 'string' || !body.email || !body.password) return c.json({ error: 'invalid', message: 'Email and password are required' }, 400);
    // The backend is reached with an API key, so its own attempt limit does not apply; the limit lives here
    const ipKey = `ip:${clientIp(c)}`;
    const emailKey = `email:${body.email.trim().toLowerCase()}`;
    const wait = Math.max(loginByIp.retryAfter(ipKey), config.demo ? 0 : loginByEmail.retryAfter(emailKey));
    if (wait) return c.json({ error: 'rate_limited', message: `Too many failed attempts. Try again in ${Math.ceil(wait / 60)} minutes.` }, 429, { 'Retry-After': String(wait) });
    try {
      const user = await login(c, body.email.trim(), body.password);
      loginByIp.reset(ipKey);
      return c.json({ user });
    } catch (err) {
      if (err instanceof AuthError) {
        loginByIp.hit(ipKey);
        loginByEmail.hit(emailKey);
        return c.json({ error: 'auth', message: err.message }, 401);
      }
      throw err;
    }
  });

  app.post('/api/auth/logout', async (c) => {
    await logout(c);
    return c.json({ ok: true });
  });

  app.get('/api/me', async (c) => {
    const user = await currentUser(c);
    return user ? c.json({ user }) : c.json({ error: 'unauthorized' }, 401);
  });

  app.use('/api/*', requireUser);

  app.get('/api/skills', async (c) => {
    const skills = await Promise.all(
      deps.registry.list().map(async (s) => {
        const rows = await deps.store.listSecrets(s.manifest.name);
        const secrets = s.manifest.secrets.map((def) => {
          const row = rows.find((r) => r.key === def.key);
          let preview: string | null = null;
          if (row) {
            const plain = decrypt(row.value);
            preview = def.secret ? mask(plain) : plain;
          }
          return { ...def, set: !!row, preview, updatedAt: row?.updatedAt ?? null };
        });
        return {
          name: s.manifest.name,
          title: s.manifest.title,
          description: s.manifest.description,
          instructions: s.manifest.instructions,
          kind: s.manifest.kind,
          source: s.source,
          entry: s.manifest.entry ?? (s.manifest.http ? s.manifest.http.baseUrl : ''),
          manifest: s.source === 'db' ? s.manifest : undefined,
          links: s.manifest.links,
          endpoint: `${config.publicUrl}/mcp/${s.manifest.name}`,
          tools: [...s.tools.values()].map((t) => ({
            name: t.name,
            fullName: `${s.manifest.name}_${t.name}`,
            title: t.title ?? null,
            description: t.description,
            params: t.params,
            readOnly: t.readOnly,
            destructive: t.destructive,
          })),
          secrets,
          missing: secrets.filter((x) => x.required && !x.set && !x.default).map((x) => x.key),
        };
      }),
    );
    return c.json({ skills });
  });

  // ARNEX_API_EDITOR=off: skills defined in the panel stay usable but cannot be added or changed
  const editorOff = (c: Context) => c.json({ error: 'disabled', message: 'The API editor is turned off on this server (ARNEX_API_EDITOR=off)' }, 403);
  for (const [method, route] of [['POST', '/api/skills'], ['POST', '/api/skills/import-openapi'], ['PUT', '/api/skills/:name'], ['DELETE', '/api/skills/:name']] as const) {
    app.on(method, route, async (c, next) => (config.apiEditor ? next() : editorOff(c)));
  }

  /** Manifest validation (without saving) */
  app.post('/api/skills/validate', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { manifest?: unknown } | null;
    const parsed = manifestSchema.safeParse(body?.manifest);
    if (!parsed.success) return c.json({ ok: false, issues: formatIssues(parsed.error) });
    const clash = deps.registry.get(parsed.data.name);
    const issues: string[] = [];
    if (parsed.data.kind !== 'http') issues.push('Only kind=http skills can be added from the panel');
    if (clash && clash.source === 'repo') issues.push(`'${parsed.data.name}' clashes with a repo skill`);
    // When an existing panel record is edited its old name is kept (see PUT); a new name cannot contain '_'
    if (parsed.data.name.includes('_') && clash?.source !== 'db') issues.push(UNDERSCORE_NAME);
    const clashes = deps.registry.toolNameClashes(parsed.data);
    if (clashes.length) issues.push(clashMessage(clashes));
    return c.json({ ok: issues.length === 0, issues, manifest: parsed.data, tools: parsed.data.tools.length });
  });

  /** Draft manifest from an OpenAPI spec (does not save) */
  app.post('/api/skills/import-openapi', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { url?: string; spec?: unknown; name?: string; title?: string; baseUrl?: string; pathPrefix?: string; maxTools?: number };
    if (!body.name) return c.json({ error: 'invalid', message: 'name is required' }, 400);
    let doc: unknown = body.spec;
    if (!doc && body.url) {
      let u: URL;
      try {
        u = new URL(body.url);
      } catch {
        return c.json({ error: 'invalid', message: 'Invalid URL' }, 400);
      }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return c.json({ error: 'invalid', message: 'An http(s) URL is required' }, 400);
      const res = await fetch(u, { headers: { accept: 'application/json, application/yaml, text/plain' }, signal: AbortSignal.timeout(20_000) }).catch((e: Error) => e);
      if (res instanceof Error) return c.json({ error: 'fetch', message: `Could not download the spec: ${res.message}` }, 400);
      if (!res.ok) return c.json({ error: 'fetch', message: `Could not download the spec: HTTP ${res.status}` }, 400);
      const text = await res.text();
      try {
        doc = JSON.parse(text);
      } catch {
        return c.json({ error: 'invalid', message: 'The spec must be JSON (YAML is not supported yet; provide the JSON version)' }, 400);
      }
    }
    if (!doc || typeof doc !== 'object') return c.json({ error: 'invalid', message: 'url or spec is required' }, 400);
    try {
      const { manifest, skipped } = manifestFromOpenApi(doc as Parameters<typeof manifestFromOpenApi>[0], {
        name: body.name,
        title: body.title,
        baseUrl: body.baseUrl,
        pathPrefix: body.pathPrefix,
        maxTools: body.maxTools,
      });
      const parsed = manifestSchema.safeParse(manifest);
      if (!parsed.success) return c.json({ error: 'invalid', message: formatIssues(parsed.error).join('; ') }, 400);
      return c.json({ manifest: parsed.data, skipped });
    } catch (err) {
      return c.json({ error: 'invalid', message: (err as Error).message }, 400);
    }
  });

  /** New http skill from the panel */
  app.post('/api/skills', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { manifest?: unknown } | null;
    const parsed = manifestSchema.safeParse(body?.manifest);
    if (!parsed.success) return c.json({ error: 'invalid', message: 'Invalid manifest', issues: formatIssues(parsed.error) }, 400);
    const m = parsed.data;
    if (m.kind !== 'http') return c.json({ error: 'invalid', message: 'Only kind=http skills can be added from the panel' }, 400);
    if (m.name.includes('_')) return c.json({ error: 'invalid', message: UNDERSCORE_NAME }, 400);
    if (deps.registry.get(m.name)) return c.json({ error: 'conflict', message: `'${m.name}' already exists` }, 409);
    const clashes = deps.registry.toolNameClashes(m);
    if (clashes.length) return c.json({ error: 'conflict', message: clashMessage(clashes) }, 409);
    const now = new Date().toISOString();
    await deps.store.putSkillDef({ name: m.name, manifest: m, enabled: true, createdAt: now, updatedAt: now });
    await deps.registry.load();
    return c.json({ ok: true, name: m.name }, 201);
  });

  app.put('/api/skills/:name', async (c) => {
    const name = c.req.param('name');
    const existing = await deps.store.getSkillDef(name);
    if (!existing) return c.json({ error: 'not_found', message: 'Only skills added from the panel can be edited' }, 404);
    const body = (await c.req.json().catch(() => null)) as { manifest?: unknown; enabled?: boolean } | null;
    let manifest = existing.manifest;
    if (body?.manifest !== undefined) {
      const parsed = manifestSchema.safeParse(body.manifest);
      if (!parsed.success) return c.json({ error: 'invalid', message: 'Invalid manifest', issues: formatIssues(parsed.error) }, 400);
      if (parsed.data.name !== name) return c.json({ error: 'invalid', message: 'name cannot be changed' }, 400);
      if (parsed.data.kind !== 'http') return c.json({ error: 'invalid', message: 'Only kind=http' }, 400);
      // The name cannot be changed, so skills saved with '_' before this rule stay editable
      // (deleting and re-adding would lose their secrets); a full-name clash is still rejected
      const clashes = deps.registry.toolNameClashes(parsed.data);
      if (clashes.length) return c.json({ error: 'conflict', message: clashMessage(clashes) }, 409);
      manifest = parsed.data;
    }
    await deps.store.putSkillDef({ ...existing, manifest, enabled: body?.enabled ?? existing.enabled, updatedAt: new Date().toISOString() });
    await deps.registry.load();
    deps.runner.invalidate(name);
    return c.json({ ok: true });
  });

  app.delete('/api/skills/:name', async (c) => {
    const name = c.req.param('name');
    const existing = await deps.store.getSkillDef(name);
    if (!existing) return c.json({ error: 'not_found', message: 'Only skills added from the panel can be deleted' }, 404);
    await deps.store.deleteSkillDef(name);
    for (const s of await deps.store.listSecrets(name)) await deps.store.deleteSecret(name, s.key);
    await deps.registry.load();
    return c.json({ ok: true });
  });

  app.put('/api/skills/:name/secrets', async (c) => {
    const skill = deps.registry.get(c.req.param('name'));
    if (!skill) return c.json({ error: 'not_found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { values?: Record<string, unknown> };
    const values = body.values ?? {};
    const known = new Set(skill.manifest.secrets.map((s) => s.key));
    const changed: string[] = [];
    for (const [key, value] of Object.entries(values)) {
      if (!known.has(key)) return c.json({ error: 'invalid', message: `Unknown field: ${key}` }, 400);
      if (typeof value !== 'string') continue;
      if (value === '') await deps.store.deleteSecret(skill.manifest.name, key);
      else await deps.store.putSecret(skill.manifest.name, key, encrypt(value));
      changed.push(key);
    }
    deps.runner.invalidate(skill.manifest.name);
    return c.json({ ok: true, changed });
  });

  app.delete('/api/skills/:name/secrets/:key', async (c) => {
    const skill = deps.registry.get(c.req.param('name'));
    if (!skill) return c.json({ error: 'not_found' }, 404);
    await deps.store.deleteSecret(skill.manifest.name, c.req.param('key'));
    deps.runner.invalidate(skill.manifest.name);
    return c.json({ ok: true });
  });

  /** Test run of a tool from the panel: same runner as MCP, same audit record */
  app.post('/api/skills/:name/tools/:tool/run', async (c) => {
    const skill = deps.registry.get(c.req.param('name'));
    const tool = skill?.tools.get(c.req.param('tool'));
    if (!skill || !tool) return c.json({ error: 'not_found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { input?: Record<string, unknown> };
    const input = body.input ?? {};
    const started = Date.now();
    try {
      const r = await deps.runner.run(skill, tool, input);
      void deps.store.addAudit({
        ts: new Date().toISOString(),
        skill: skill.manifest.name,
        tool: tool.name,
        clientId: 'panel',
        userId: c.get('user').email,
        ok: r.ok,
        ms: r.ms,
        ...auditPreview(skill.manifest.name, tool.name, input, r.stdout || r.stderr),
      }).catch(() => undefined);
      return c.json({ ...r, argv: skill.manifest.kind === 'script' ? r.argv.map((a, i) => (i === 0 ? skill.manifest.entry! : a)) : r.argv });
    } catch (err) {
      if (err instanceof SkillRunError) return c.json({ ok: false, error: err.message, ms: Date.now() - started }, 400);
      throw err;
    }
  });

  app.get('/api/connections', async (c) => {
    const [clients, tokens] = await Promise.all([deps.store.listClients(), deps.store.listTokens()]);
    const now = Date.now();
    const connections = clients.map((cl) => {
      const mine = tokens.filter((t) => t.clientId === cl.clientId);
      const active = mine.filter((t) => !t.revokedAt && Date.parse(t.expiresAt) > now);
      const lastUsed = mine.map((t) => t.lastUsedAt).filter(Boolean).sort().pop() ?? null;
      const scope = active.find((t) => t.kind === 'refresh')?.scope ?? active[0]?.scope ?? '';
      return {
        clientId: cl.clientId,
        name: cl.name,
        createdAt: cl.createdAt,
        redirectUris: cl.redirectUris,
        authMethod: cl.tokenEndpointAuthMethod,
        users: [...new Set(mine.map((t) => t.userEmail))],
        activeAccess: active.filter((t) => t.kind === 'access').length,
        activeRefresh: active.filter((t) => t.kind === 'refresh').length,
        lastUsedAt: lastUsed,
        skills: scope
          .split(/\s+/)
          .filter((s) => s.startsWith('skill:'))
          .map((s) => s.slice(6)),
      };
    });
    return c.json({ connections });
  });

  /**
   * Adds skills to a connection: the client sees the new skill without reconnecting (consent screen). The scope
   * of active access and refresh tokens is widened; renewed tokens take their scope from the refresh token.
   */
  app.post('/api/connections/:clientId/skills', async (c) => {
    const id = c.req.param('clientId');
    const body = (await c.req.json().catch(() => ({}))) as { add?: unknown };
    const known = new Set(deps.registry.list().map((s) => s.manifest.name));
    const add = Array.isArray(body.add) ? body.add.filter((x): x is string => typeof x === 'string') : [];
    const unknown = add.filter((n) => !known.has(n));
    if (!add.length || unknown.length) return c.json({ error: 'invalid_request', message: unknown.length ? `Unknown skill: ${unknown.join(', ')}` : 'The add list is empty' }, 400);
    const now = Date.now();
    const active = (await deps.store.listTokens()).filter((t) => t.clientId === id && !t.revokedAt && Date.parse(t.expiresAt) > now);
    if (!active.length) return c.json({ error: 'not_found', message: 'The connection has no active token; reconnect from the client' }, 404);
    for (const t of active) {
      const scope = new Set(t.scope.split(/\s+/).filter(Boolean));
      // A token that covers all skills (*) or carries no skill names is left unchanged
      if (scope.has('*') || ![...scope].some((s) => s.startsWith('skill:'))) continue;
      for (const n of add) scope.add(`skill:${n}`);
      await deps.store.setTokenScope(t.tokenHash, [...scope].join(' '));
    }
    forgetBearerCache();
    await deps.store
      .addAudit({ ts: new Date().toISOString(), skill: 'panel', tool: 'connection_scope', clientId: 'panel', userId: c.get('user').email, ok: true, ms: 0, argsPreview: JSON.stringify({ clientId: id, add }).slice(0, 300), resultPreview: `${active.length} token` })
      .catch(() => undefined);
    return c.json({ ok: true, tokens: active.length });
  });

  app.delete('/api/connections/:clientId', async (c) => {
    const id = c.req.param('clientId');
    await deps.store.revokeClientTokens(id);
    await deps.store.deleteClient(id);
    forgetBearerCache();
    return c.json({ ok: true });
  });

  app.get('/api/audit', async (c) => {
    const limit = Math.min(Number(c.req.query('limit') ?? 50) || 50, 100);
    return c.json({ entries: await deps.store.listAudit(limit) });
  });

  return app;
}
