import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { config } from '../config.js';
import { decrypt, encrypt, safeEqual } from '../crypto.js';
import { AppwriteRest } from '../appwrite/rest.js';

export interface PanelUser {
  id: string;
  email: string;
  name: string;
}

/** In production (https) cookies are Secure; the __Host- prefix can only be used then */
export const SECURE_COOKIES = config.publicUrl.startsWith('https://');
/**
 * Name with the __Host- prefix: it must be Secure, Path=/ and have no Domain. This way another app
 * under *.example.com cannot overwrite this cookie or plant its own session in its place.
 * In development (http) the prefix cannot be used, so the plain name stays.
 */
export const SESSION_COOKIE = SECURE_COOKIES ? '__Host-arnex_session' : 'arnex_session';
/** Transition period: a session opened under the old name is read and moved to the new name; writing always uses the new name */
const LEGACY_COOKIE = 'arnex_session';
/** Payload version of the new format; a v2 payload arriving under the old name is rejected (no session fixation with a planted cookie) */
const PAYLOAD_VERSION = 2;
const api = new AppwriteRest();

interface SessionPayload {
  /** Appwrite session secret or 'local' */
  s: string;
  u: PanelUser;
  exp: number;
  /** only in cookies written under the new name */
  v?: number;
}

/** Keep verified sessions in memory for a short time, so not every panel request goes to Appwrite */
const cache = new Map<string, { user: PanelUser; until: number; v: number | undefined }>();

function emailAllowed(email: string): boolean {
  return config.allowedEmails.length === 0 || config.allowedEmails.includes(email.toLowerCase());
}

export class AuthError extends Error {}

function writeSessionCookie(c: Context, value: string, maxAge: number): void {
  setCookie(c, SESSION_COOKIE, value, { httpOnly: true, secure: SECURE_COOKIES, sameSite: 'Lax', path: '/', maxAge });
}

function dropLegacyCookie(c: Context): void {
  if (SESSION_COOKIE !== LEGACY_COOKIE) deleteCookie(c, LEGACY_COOKIE, { path: '/', secure: SECURE_COOKIES });
}

/** The raw session cookie (new name first); for the CSRF context and for logout */
export function sessionCookie(c: Context): { raw: string; legacy: boolean } | null {
  const raw = getCookie(c, SESSION_COOKIE);
  if (raw) return { raw, legacy: false };
  if (SESSION_COOKIE === LEGACY_COOKIE) return null;
  const old = getCookie(c, LEGACY_COOKIE);
  return old ? { raw: old, legacy: true } : null;
}

/** Decrypts the payload; null if the format is broken or exp is not a number */
function parsePayload(raw: string): SessionPayload | null {
  let p: unknown;
  try {
    p = JSON.parse(decrypt(raw));
  } catch {
    return null;
  }
  if (!p || typeof p !== 'object') return null;
  const o = p as Record<string, unknown>;
  const u = o.u as Record<string, unknown> | undefined;
  if (typeof o.s !== 'string' || typeof o.exp !== 'number' || !Number.isFinite(o.exp)) return null;
  if (!u || typeof u !== 'object' || typeof u.id !== 'string' || typeof u.email !== 'string') return null;
  return { s: o.s, exp: o.exp, v: typeof o.v === 'number' ? o.v : undefined, u: { id: u.id, email: u.email, name: typeof u.name === 'string' ? u.name : u.email } };
}

/** Login with email + password. With the Appwrite store it uses the Appwrite Account, with the file store the local admin. */
export async function login(c: Context, email: string, password: string): Promise<PanelUser> {
  let user: PanelUser;
  let secret: string;
  if (config.store === 'appwrite') {
    if (!emailAllowed(email)) throw new AuthError('This account is not allowed to access the panel');
    let session;
    try {
      session = await api.createEmailSession(email, password);
    } catch {
      throw new AuthError('Wrong email or password');
    }
    const account = await api.getAccount(session.secret);
    user = { id: account.$id, email: account.email, name: account.name || account.email };
    secret = session.secret;
  } else {
    const { email: adminEmail, password: adminPass } = config.localAdmin;
    if (!adminEmail || !adminPass) throw new AuthError('ARNEX_LOCAL_ADMIN_EMAIL / ARNEX_LOCAL_ADMIN_PASSWORD are not set');
    if (!(safeEqual(email.toLowerCase(), adminEmail.toLowerCase()) && safeEqual(password, adminPass))) {
      throw new AuthError('Wrong email or password');
    }
    user = { id: 'local-admin', email: adminEmail, name: 'Local admin' };
    secret = 'local';
  }
  const payload: SessionPayload = { s: secret, u: user, exp: Date.now() + config.sessionTtlSec * 1000, v: PAYLOAD_VERSION };
  writeSessionCookie(c, encrypt(JSON.stringify(payload)), config.sessionTtlSec);
  dropLegacyCookie(c);
  return user;
}

export async function logout(c: Context): Promise<void> {
  const found = sessionCookie(c);
  if (found) {
    cache.delete(found.raw);
    const p = parsePayload(found.raw);
    if (p && p.s !== 'local') await api.deleteSession(p.s);
  }
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: SECURE_COOKIES });
  dropLegacyCookie(c);
}

/** Resolves the user from the cookie; null if invalid */
export async function currentUser(c: Context): Promise<PanelUser | null> {
  const found = sessionCookie(c);
  if (!found) return null;
  const { raw, legacy } = found;
  const hit = cache.get(raw);
  if (hit && hit.until > Date.now()) {
    if (legacy && hit.v === PAYLOAD_VERSION) return null;
    return hit.user;
  }
  const p = parsePayload(raw);
  if (!p || p.exp < Date.now()) return null;
  // A new-version payload can only arrive under the new name; if it is under the old name it was planted from outside
  if (legacy && p.v === PAYLOAD_VERSION) return null;
  if (p.s !== 'local') {
    try {
      const account = await api.getAccount(p.s);
      if (!emailAllowed(account.email)) return null;
      p.u = { id: account.$id, email: account.email, name: account.name || account.email };
    } catch {
      return null;
    }
  }
  if (legacy) {
    // Transition: move the same value to the new name (so the CSRF context does not change) and delete the old one
    writeSessionCookie(c, raw, Math.max(1, Math.floor((p.exp - Date.now()) / 1000)));
    dropLegacyCookie(c);
  }
  if (cache.size > 1000) for (const [k, v] of cache) if (v.until <= Date.now()) cache.delete(k);
  cache.set(raw, { user: p.u, until: Date.now() + 60_000, v: p.v });
  return p.u;
}

type AuthEnv = { Variables: { user: PanelUser } };

/** Required session for the panel APIs */
export const requireUser: MiddlewareHandler<AuthEnv> = async (c, next) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: 'unauthorized', message: 'Session required' }, 401);
  c.set('user', user);
  await next();
};
