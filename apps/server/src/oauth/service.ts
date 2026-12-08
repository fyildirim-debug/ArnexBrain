import { config } from '../config.js';
import { hashSecret, randomId, randomToken, safeEqual, verifyPkce } from '../crypto.js';
import type { OAuthClient, OAuthCode, OAuthToken, Store } from '../store/types.js';
import type { Skill } from '../skills/registry.js';

/** How long a newly registered client counts toward the limit even without being authorized */
const CLIENT_GRACE_MS = 24 * 3600_000;

export class OAuthError extends Error {
  constructor(
    public readonly code:
      | 'invalid_request'
      | 'invalid_client'
      | 'invalid_grant'
      | 'unauthorized_client'
      | 'unsupported_grant_type'
      | 'invalid_scope'
      | 'access_denied'
      | 'invalid_client_metadata'
      | 'invalid_redirect_uri'
      | 'server_error',
    description: string,
    public readonly status: 400 | 401 | 403 | 500 = 400,
    /** Only a verified redirect_uri: the error can be reported to the client by redirecting (RFC 6749 §4.1.2.1) */
    public readonly redirectUri?: string,
  ) {
    super(description);
  }
  toJSON() {
    return { error: this.code, error_description: this.message };
  }
}

export const BASE_SCOPE = 'mcp';
export const skillScope = (name: string) => `skill:${name}`;

export function scopeSet(scope: string): Set<string> {
  return new Set(scope.split(/\s+/).filter(Boolean));
}

/** Extracts the allowed skill names from the scope text; with no skill scope only the * scope allows all of them */
export function grantedSkills(scope: string, all: Skill[]): Skill[] {
  const set = scopeSet(scope);
  const named = [...set].filter((s) => s.startsWith('skill:')).map((s) => s.slice(6));
  if (named.length === 0) return set.has('*') ? all : [];
  return all.filter((s) => named.includes(s.manifest.name));
}

export const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();

/** The port may change in loopback (Claude Code CLI) redirects (RFC 8252 §7.3) */
export function redirectUriMatches(registered: string, actual: string): boolean {
  if (registered === actual) return true;
  try {
    const r = new URL(registered);
    const a = new URL(actual);
    const loopback = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
    return r.protocol === 'http:' && a.protocol === 'http:' && loopback(r.hostname) && loopback(a.hostname) && r.pathname === a.pathname;
  } catch {
    return false;
  }
}

export interface RegisterInput {
  redirect_uris?: unknown;
  client_name?: unknown;
  token_endpoint_auth_method?: unknown;
  grant_types?: unknown;
  response_types?: unknown;
  [k: string]: unknown;
}

/** RFC 7591 dynamic registration: Claude.ai and Claude Code register themselves here when connecting */
export async function registerClient(store: Store, input: RegisterInput): Promise<{ client: OAuthClient; secret: string | null }> {
  const uris = Array.isArray(input.redirect_uris) ? input.redirect_uris.filter((u): u is string => typeof u === 'string') : [];
  if (uris.length === 0) throw new OAuthError('invalid_redirect_uri', 'redirect_uris is required');
  if (uris.length > 10 || uris.some((u) => u.length > 2000)) throw new OAuthError('invalid_redirect_uri', 'At most 10 redirect_uris, each at most 2000 characters');
  for (const u of uris) {
    let parsed: URL;
    try {
      parsed = new URL(u);
    } catch {
      throw new OAuthError('invalid_redirect_uri', `Invalid redirect_uri: ${u}`);
    }
    const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
      throw new OAuthError('invalid_redirect_uri', `redirect_uri must be https or loopback http: ${u}`);
    }
  }
  const method = (typeof input.token_endpoint_auth_method === 'string' ? input.token_endpoint_auth_method : 'client_secret_basic') as string;
  if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
    throw new OAuthError('invalid_client_metadata', `Unsupported token_endpoint_auth_method: ${method}`);
  }
  const grantTypes = Array.isArray(input.grant_types) ? input.grant_types.filter((g): g is string => typeof g === 'string') : ['authorization_code', 'refresh_token'];
  for (const g of grantTypes) {
    if (!['authorization_code', 'refresh_token'].includes(g)) throw new OAuthError('invalid_client_metadata', `Unsupported grant_type: ${g}`);
  }
  // Storage must not be inflated through the unauthenticated endpoint: the number of live clients is limited. Live = has a token or
  // registered within the last 24 hours. Old records that never got authorized are not counted (nor deleted): junk
  // records thrown in through the unauthenticated endpoint cannot fill the limit forever and lock out new connections. A few extra are possible with concurrent registrations (soft limit).
  const clients = await store.listClients();
  if (clients.length >= config.maxClients) {
    const withToken = new Set((await store.listTokens()).map((t) => t.clientId));
    // A record whose date cannot be read counts as live (a NaN comparison is false)
    const live = clients.filter((c) => withToken.has(c.clientId) || !(Date.now() - Date.parse(c.createdAt) >= CLIENT_GRACE_MS));
    if (live.length >= config.maxClients) {
      throw new OAuthError('invalid_client_metadata', `Client registration limit reached (${config.maxClients}); remove unused ones under Connections in the panel`);
    }
  }
  const secret = method === 'none' ? null : randomToken(32);
  const { redirect_uris: _r, client_name: _n, token_endpoint_auth_method: _m, grant_types: _g, response_types: _rt, ...rest } = input;
  // Extra metadata is informational only; if it exceeds the column limit it is not stored at all (truncated JSON would corrupt the row)
  const metadata = JSON.stringify(rest).length <= 4000 ? rest : {};
  const client: OAuthClient = {
    clientId: randomId(16),
    clientSecretHash: secret ? hashSecret(secret) : null,
    name: typeof input.client_name === 'string' && input.client_name.trim() ? input.client_name.trim().slice(0, 120) : 'Unnamed client',
    redirectUris: uris,
    tokenEndpointAuthMethod: method as OAuthClient['tokenEndpointAuthMethod'],
    grantTypes,
    createdAt: new Date().toISOString(),
    metadata,
  };
  await store.putClient(client);
  return { client, secret };
}

export interface AuthorizeParams {
  client_id: string;
  redirect_uri: string;
  response_type: string;
  state?: string;
  scope?: string;
  code_challenge: string;
  code_challenge_method?: string;
  resource?: string;
}

/** Validates the client/redirect side of the authorize request (before the user's consent) */
export async function validateAuthorizeRequest(store: Store, p: Partial<AuthorizeParams>): Promise<{ client: OAuthClient; params: AuthorizeParams }> {
  if (!p.client_id) throw new OAuthError('invalid_request', 'client_id is missing');
  const client = await store.getClient(p.client_id);
  if (!client) throw new OAuthError('invalid_client', 'Unknown client_id', 401);
  if (!p.redirect_uri) throw new OAuthError('invalid_request', 'redirect_uri is missing');
  if (!client.redirectUris.some((u) => redirectUriMatches(u, p.redirect_uri!))) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uri is not registered for this client');
  }
  // From here on redirect_uri is registered: errors can be reported to the client by redirecting
  const fail = (description: string) => new OAuthError('invalid_request', description, 400, p.redirect_uri);
  if (p.response_type !== 'code') throw fail('Only response_type=code is supported');
  if (!p.code_challenge) throw fail('PKCE is required: code_challenge is missing');
  const method = p.code_challenge_method ?? 'plain';
  if (method !== 'S256') throw fail('code_challenge_method=S256 is required');
  if (p.resource) {
    try {
      new URL(p.resource);
    } catch {
      throw fail('resource must be a valid URL');
    }
  }
  return {
    client,
    params: {
      client_id: p.client_id,
      redirect_uri: p.redirect_uri,
      response_type: 'code',
      state: p.state,
      scope: p.scope,
      code_challenge: p.code_challenge,
      code_challenge_method: 'S256',
      resource: p.resource,
    },
  };
}

export async function issueCode(
  store: Store,
  params: AuthorizeParams,
  user: { id: string; email: string },
  grantedScope: string,
): Promise<string> {
  const code = randomToken(32);
  const row: OAuthCode = {
    codeHash: hashSecret(code),
    clientId: params.client_id,
    userId: user.id,
    userEmail: user.email,
    redirectUri: params.redirect_uri,
    codeChallenge: params.code_challenge,
    codeChallengeMethod: 'S256',
    scope: grantedScope,
    resource: params.resource ?? null,
    expiresAt: iso(config.codeTtlSec * 1000),
  };
  await store.putCode(row);
  return code;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

async function authenticateClient(store: Store, body: Record<string, string>, basic: { id: string; secret: string } | null): Promise<OAuthClient> {
  const clientId = basic?.id ?? body.client_id;
  if (!clientId) throw new OAuthError('invalid_client', 'client_id is missing', 401);
  const client = await store.getClient(clientId);
  if (!client) throw new OAuthError('invalid_client', 'Unknown client', 401);
  if (client.tokenEndpointAuthMethod === 'none') return client;
  const secret = basic?.secret ?? body.client_secret;
  if (!secret || !client.clientSecretHash || !safeEqual(hashSecret(secret), client.clientSecretHash)) {
    throw new OAuthError('invalid_client', 'client_secret is wrong', 401);
  }
  return client;
}

async function issuePair(store: Store, base: Pick<OAuthToken, 'clientId' | 'userId' | 'userEmail' | 'scope' | 'resource' | 'family'>): Promise<TokenResponse> {
  const access = randomToken(32);
  const refresh = randomToken(32);
  const now = new Date().toISOString();
  const common = { ...base, createdAt: now, revokedAt: null, lastUsedAt: null };
  await store.putToken({ ...common, tokenHash: hashSecret(access), kind: 'access', expiresAt: iso(config.accessTokenTtlSec * 1000) });
  await store.putToken({ ...common, tokenHash: hashSecret(refresh), kind: 'refresh', expiresAt: iso(config.refreshTokenTtlSec * 1000) });
  return { access_token: access, token_type: 'Bearer', expires_in: config.accessTokenTtlSec, refresh_token: refresh, scope: base.scope };
}

export async function exchangeToken(store: Store, body: Record<string, string>, basic: { id: string; secret: string } | null): Promise<TokenResponse> {
  const client = await authenticateClient(store, body, basic);
  const grant = body.grant_type;
  if (grant === 'authorization_code') {
    if (!client.grantTypes.includes('authorization_code')) throw new OAuthError('unauthorized_client', 'The client is not authorized for this grant');
    if (!body.code) throw new OAuthError('invalid_request', 'code is missing');
    if (!body.code_verifier) throw new OAuthError('invalid_request', 'code_verifier is missing');
    const code = await store.takeCode(hashSecret(body.code));
    if (!code) throw new OAuthError('invalid_grant', 'The code is invalid or already used');
    if (code.clientId !== client.clientId) throw new OAuthError('invalid_grant', 'The code belongs to another client');
    if (Date.parse(code.expiresAt) < Date.now()) throw new OAuthError('invalid_grant', 'The code has expired');
    if (body.redirect_uri && body.redirect_uri !== code.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri does not match');
    if (!verifyPkce(body.code_verifier, code.codeChallenge, code.codeChallengeMethod)) throw new OAuthError('invalid_grant', 'PKCE verification failed');
    if (body.resource && code.resource && body.resource !== code.resource) throw new OAuthError('invalid_grant', 'resource does not match');
    return issuePair(store, {
      clientId: client.clientId,
      userId: code.userId,
      userEmail: code.userEmail,
      scope: code.scope,
      resource: code.resource,
      family: randomId(12),
    });
  }
  if (grant === 'refresh_token') {
    if (!client.grantTypes.includes('refresh_token')) throw new OAuthError('unauthorized_client', 'The client is not authorized for refresh');
    if (!body.refresh_token) throw new OAuthError('invalid_request', 'refresh_token is missing');
    const hash = hashSecret(body.refresh_token);
    const t = await store.getToken(hash);
    if (!t || t.kind !== 'refresh' || t.clientId !== client.clientId) throw new OAuthError('invalid_grant', 'refresh_token is invalid');
    if (t.revokedAt) {
      // A reused refresh token: the chain may have been compromised, revoke all of it (RFC 9700 §4.14)
      await store.revokeFamily(t.family);
      forgetBearerFamily(t.family);
      throw new OAuthError('invalid_grant', 'refresh_token has been revoked');
    }
    if (Date.parse(t.expiresAt) < Date.now()) throw new OAuthError('invalid_grant', 'refresh_token has expired');
    let scope = t.scope;
    if (body.scope) {
      const requested = scopeSet(body.scope);
      const have = scopeSet(t.scope);
      for (const s of requested) if (!have.has(s)) throw new OAuthError('invalid_scope', `The scope can be narrowed but not widened: ${s}`);
      scope = [...requested].join(' ');
    }
    // Single use: of two concurrent exchanges only one consumes the token (like takeCode).
    // The request that loses the race does not revoke the chain: a double request from the same client must not drop the session;
    // every reuse outside the race falls into the revokedAt branch above and revokes the chain.
    if (!(await store.consumeToken(hash))) throw new OAuthError('invalid_grant', 'refresh_token was already used');
    return issuePair(store, { clientId: client.clientId, userId: t.userId, userEmail: t.userEmail, scope, resource: t.resource, family: t.family });
  }
  throw new OAuthError('unsupported_grant_type', `Unsupported grant_type: ${grant ?? '(none)'}`);
}

/** RFC 7009: an unknown token also returns 200 */
export async function revoke(store: Store, body: Record<string, string>, basic: { id: string; secret: string } | null): Promise<void> {
  if (!body.token) throw new OAuthError('invalid_request', 'token is missing');
  const client = await authenticateClient(store, body, basic);
  const t = await store.getToken(hashSecret(body.token));
  if (!t || t.clientId !== client.clientId) return;
  await store.revokeFamily(t.family);
  forgetBearerFamily(t.family);
}

export interface BearerInfo {
  token: OAuthToken;
  client: OAuthClient | null;
}

const bearerCache = new Map<string, { info: BearerInfo; until: number }>();
/** Increases on every revocation: a validation that started before the revocation cannot write the old row into the cache */
let bearerEpoch = 0;
const pruneBearerCache = () => {
  if (bearerCache.size < 2000) return;
  const now = Date.now();
  for (const [k, v] of bearerCache) if (v.until <= now) bearerCache.delete(k);
};

export async function validateBearer(store: Store, token: string): Promise<BearerInfo | null> {
  const hash = hashSecret(token);
  const hit = bearerCache.get(hash);
  if (hit && hit.until > Date.now()) return hit.info;
  const epoch = bearerEpoch;
  const t = await store.getToken(hash);
  if (!t || t.kind !== 'access' || t.revokedAt || Date.parse(t.expiresAt) < Date.now()) {
    bearerCache.delete(hash);
    return null;
  }
  const client = await store.getClient(t.clientId);
  const info = { token: t, client };
  pruneBearerCache();
  if (epoch === bearerEpoch) bearerCache.set(hash, { info, until: Date.now() + 30_000 });
  void store.touchToken(hash);
  return info;
}

export function forgetBearerCache(): void {
  bearerEpoch++;
  bearerCache.clear();
}

/** Immediately drops the cached access tokens of a family; revocation does not wait 30 s */
export function forgetBearerFamily(family: string): void {
  bearerEpoch++;
  for (const [k, v] of bearerCache) if (v.info.token.family === family) bearerCache.delete(k);
}
