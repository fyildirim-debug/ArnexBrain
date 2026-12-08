import { Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { config } from '../config.js';
import { csrfTag, randomToken, safeEqual } from '../crypto.js';
import { SECURE_COOKIES, currentUser, sessionCookie } from '../auth/session.js';
import { RateLimiter, clientIp } from '../ratelimit.js';
import { consentPage, errorPage } from '../pages.js';
import type { SkillRegistry } from '../skills/registry.js';
import type { SkillRunner } from '../skills/runner.js';
import type { Store } from '../store/types.js';
import {
  BASE_SCOPE,
  OAuthError,
  exchangeToken,
  issueCode,
  registerClient,
  revoke,
  skillScope,
  validateAuthorizeRequest,
  type AuthorizeParams,
} from './service.js';

export interface OAuthDeps {
  store: Store;
  registry: SkillRegistry;
  runner: SkillRunner;
}

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' } as const;
const registerLimiter = new RateLimiter(30, 60 * 60_000);

function parseBasic(header: string | undefined): { id: string; secret: string } | null {
  if (!header?.startsWith('Basic ')) return null;
  try {
    const [id, ...rest] = Buffer.from(header.slice(6), 'base64').toString('utf8').split(':');
    return id ? { id: decodeURIComponent(id), secret: decodeURIComponent(rest.join(':')) } : null;
  } catch {
    return null;
  }
}

async function readBody(c: { req: { header: (n: string) => string | undefined; parseBody: () => Promise<Record<string, unknown>>; json: () => Promise<unknown> } }): Promise<Record<string, string>> {
  const ct = c.req.header('content-type') ?? '';
  const raw = ct.includes('application/json') ? ((await c.req.json()) as Record<string, unknown>) : await c.req.parseBody();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw ?? {})) if (typeof v === 'string') out[k] = v;
  return out;
}

export function scopesSupported(registry: SkillRegistry): string[] {
  return [BASE_SCOPE, ...registry.list().map((s) => skillScope(s.manifest.name))];
}

/** RFC 8414 + RFC 9728 metadata, RFC 7591 registration, authorize/token/revoke endpoints */
export function oauthRoutes(deps: OAuthDeps): Hono {
  const app = new Hono();
  const issuer = config.publicUrl;

  const asMetadata = () => ({
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: scopesSupported(deps.registry),
    service_documentation: `${issuer}/`,
    ui_locales_supported: ['en'],
  });

  const prMetadata = (resourcePath: string) => ({
    resource: `${issuer}${resourcePath}`,
    authorization_servers: [issuer],
    scopes_supported: scopesSupported(deps.registry),
    bearer_methods_supported: ['header'],
    resource_name: 'ArnexBrain MCP',
    resource_documentation: `${issuer}/`,
  });

  app.get('/.well-known/oauth-authorization-server', (c) => c.json(asMetadata()));
  app.get('/.well-known/oauth-authorization-server/*', (c) => c.json(asMetadata()));
  app.get('/.well-known/openid-configuration', (c) => c.json(asMetadata()));
  app.get('/.well-known/oauth-protected-resource', (c) => c.json(prMetadata('/mcp')));
  app.get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(prMetadata('/mcp')));
  app.get('/.well-known/oauth-protected-resource/mcp/:skill', (c) => c.json(prMetadata(`/mcp/${c.req.param('skill')}`)));

  app.post('/oauth/register', async (c) => {
    // Unauthenticated endpoint: client registration is limited to 30 per hour per IP
    const ipKey = clientIp(c);
    const wait = registerLimiter.retryAfter(ipKey);
    if (wait) return c.json({ error: 'invalid_client_metadata', error_description: 'Too many registration requests; try again later' }, 429, { 'Retry-After': String(wait) });
    registerLimiter.hit(ipKey);
    if (Number(c.req.header('content-length') ?? 0) > 16_384) return c.json({ error: 'invalid_client_metadata', error_description: 'Registration body is too large' }, 400);
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'invalid_client_metadata', error_description: 'A JSON body is expected' }, 400);
    }
    try {
      const { client, secret } = await registerClient(deps.store, body);
      return c.json(
        {
          client_id: client.clientId,
          ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
          client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000),
          client_name: client.name,
          redirect_uris: client.redirectUris,
          token_endpoint_auth_method: client.tokenEndpointAuthMethod,
          grant_types: client.grantTypes,
          response_types: ['code'],
        },
        201,
        NO_STORE,
      );
    } catch (err) {
      if (err instanceof OAuthError) return c.json(err.toJSON(), err.status);
      throw err;
    }
  });

  // With the __Host- prefix in production: it cannot be planted from a subdomain. In development (http) the prefix cannot be used.
  const CSRF_COOKIE = SECURE_COOKIES ? '__Host-arnex_csrf' : 'arnex_csrf';
  const issuerOrigin = new URL(issuer).origin;

  /**
   * The consent form can only be submitted from this origin. If Origin is missing or "null" (old/strict
   * Referrer-Policy), the Sec-Fetch-Site header written by the browser itself is checked; if neither is present, it is rejected.
   */
  const sameOriginPost = (header: (name: string) => string | undefined): boolean => {
    const origin = header('origin');
    if (origin && origin !== 'null') return origin === issuerOrigin;
    const site = header('sec-fetch-site');
    return site === 'same-origin' || site === 'none';
  };

  app.get('/oauth/authorize', async (c) => {
    const q = c.req.query() as Partial<AuthorizeParams>;
    let validated;
    try {
      validated = await validateAuthorizeRequest(deps.store, q);
    } catch (err) {
      if (err instanceof OAuthError) {
        // It redirects only to an address verified as registered for the client (RFC 6749 §4.1.2.1);
        // if client_id is missing/unknown or redirect_uri is not registered, an error page is shown.
        if (!err.redirectUri) {
          const p = errorPage('Invalid request', err.message, err.status);
          return c.html(p.html, p.status as 400);
        }
        const u = new URL(err.redirectUri);
        u.searchParams.set('error', err.code);
        u.searchParams.set('error_description', err.message);
        if (q.state) u.searchParams.set('state', q.state);
        return c.redirect(u.toString(), 302);
      }
      throw err;
    }
    const user = await currentUser(c);
    const session = sessionCookie(c);
    if (!user || !session) {
      const next = new URL(c.req.url);
      return c.redirect(`/login?next=${encodeURIComponent(next.pathname + next.search)}`, 302);
    }
    const { client, params } = validated;
    // Double submit + session binding: the nonce in the cookie, nonce.HMAC(nonce | session cookie) in the form
    const nonce = randomToken(16);
    const csrf = `${nonce}.${csrfTag(nonce, session.raw)}`;
    setCookie(c, CSRF_COOKIE, nonce, { httpOnly: true, sameSite: 'Strict', path: '/', maxAge: 600, secure: SECURE_COOKIES });

    const requestedSkills = params.resource ? resourceSkill(params.resource) : null;
    const skills = await Promise.all(
      deps.registry
        .list()
        .filter((s) => !requestedSkills || requestedSkills === s.manifest.name)
        .map(async (s) => {
          const missing = await deps.runner.missingSecrets(s);
          return { name: s.manifest.name, title: s.manifest.title, description: s.manifest.description, ready: missing.length === 0, missing };
        }),
    );
    return c.html(
      consentPage({
        user,
        clientName: client.name,
        clientId: client.clientId,
        redirectUri: params.redirect_uri,
        resource: params.resource ?? `${issuer}/mcp`,
        skills,
        requestedSkill: requestedSkills,
        hidden: {
          client_id: params.client_id,
          redirect_uri: params.redirect_uri,
          response_type: 'code',
          state: params.state ?? '',
          scope: params.scope ?? '',
          code_challenge: params.code_challenge,
          code_challenge_method: 'S256',
          resource: params.resource ?? '',
        },
        csrf,
      }),
    );
  });

  app.post('/oauth/authorize', async (c) => {
    if (!sameOriginPost((n) => c.req.header(n))) {
      const p = errorPage('Request rejected', 'Consent can only be submitted from this server\'s own consent page.', 403);
      return c.html(p.html, 403);
    }
    const form = await c.req.parseBody({ all: true });
    const get = (k: string) => (typeof form[k] === 'string' ? (form[k] as string) : undefined);
    const user = await currentUser(c);
    const session = sessionCookie(c);
    if (!user || !session) {
      const p = errorPage('No session', 'You need to sign in to give consent.', 401);
      return c.html(p.html, 401);
    }
    const nonceCookie = getCookie(c, CSRF_COOKIE);
    const [nonce, tag, extra] = (get('csrf') ?? '').split('.');
    if (!nonceCookie || !nonce || !tag || extra !== undefined || !safeEqual(nonceCookie, nonce) || !safeEqual(tag, csrfTag(nonce, session.raw))) {
      const p = errorPage('Form expired', 'Reload the page and try again.', 400);
      return c.html(p.html, 400);
    }
    let validated;
    try {
      validated = await validateAuthorizeRequest(deps.store, {
        client_id: get('client_id'),
        redirect_uri: get('redirect_uri'),
        response_type: get('response_type'),
        state: get('state') || undefined,
        scope: get('scope') || undefined,
        code_challenge: get('code_challenge'),
        code_challenge_method: get('code_challenge_method'),
        resource: get('resource') || undefined,
      });
    } catch (err) {
      if (err instanceof OAuthError) {
        const p = errorPage('Invalid request', err.message, err.status);
        return c.html(p.html, p.status as 400);
      }
      throw err;
    }
    const { params } = validated;
    const redirect = new URL(params.redirect_uri);
    if (params.state) redirect.searchParams.set('state', params.state);

    if (get('decision') !== 'approve') {
      redirect.searchParams.set('error', 'access_denied');
      redirect.searchParams.set('error_description', 'The user denied the request');
      return c.redirect(redirect.toString(), 302);
    }
    const raw = form.skills;
    // For a request that comes with resource=/mcp/<skill>, only that skill can be granted
    const onlySkill = params.resource ? resourceSkill(params.resource) : null;
    const chosen = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((s): s is string => typeof s === 'string' && !!deps.registry.get(s) && (!onlySkill || s === onlySkill));
    if (chosen.length === 0) {
      redirect.searchParams.set('error', 'access_denied');
      redirect.searchParams.set('error_description', 'No skill was selected');
      return c.redirect(redirect.toString(), 302);
    }
    const grantedScope = [BASE_SCOPE, ...chosen.map(skillScope)].join(' ');
    const code = await issueCode(deps.store, params, user, grantedScope);
    redirect.searchParams.set('code', code);
    return c.redirect(redirect.toString(), 302);
  });

  app.post('/oauth/token', async (c) => {
    try {
      const body = await readBody(c);
      const res = await exchangeToken(deps.store, body, parseBasic(c.req.header('authorization')));
      return c.json(res, 200, NO_STORE);
    } catch (err) {
      if (err instanceof OAuthError) {
        const headers: Record<string, string> = { ...NO_STORE };
        if (err.status === 401) headers['WWW-Authenticate'] = 'Basic realm="arnexbrain"';
        return c.json(err.toJSON(), err.status, headers);
      }
      throw err;
    }
  });

  app.post('/oauth/revoke', async (c) => {
    try {
      await revoke(deps.store, await readBody(c), parseBasic(c.req.header('authorization')));
      return c.body(null, 200, NO_STORE);
    } catch (err) {
      if (err instanceof OAuthError) return c.json(err.toJSON(), err.status, NO_STORE);
      throw err;
    }
  });

  return app;
}

/** If resource=https://host/mcp/<skill>, offer only that skill for consent */
export function resourceSkill(resource: string): string | null {
  try {
    const u = new URL(resource);
    const m = /^\/mcp\/([a-z][a-z0-9_]*)\/?$/.exec(u.pathname);
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}
