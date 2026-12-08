import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';

const KB = 1024;
const MB = 1024 * KB;

/**
 * Largest request body per path. The body is counted as it arrives, so a chunked request with no
 * Content-Length cannot get past it. Unauthenticated endpoints get a small limit; the upload
 * routes get room for their base64 payload (4/3 of the file limit) plus the JSON around it.
 */
const LIMITS: { match: (p: string) => boolean; max: number }[] = [
  { match: (p) => p.startsWith('/oauth/'), max: 64 * KB },
  { match: (p) => p.startsWith('/api/auth/'), max: 16 * KB },
  // Chat export: 50 MB file
  { match: (p) => p === '/api/memory/import-chats', max: 72 * MB },
  // Document import: 10 MB file
  { match: (p) => p === '/api/knowledge/import', max: 16 * MB },
  // Image upload and masks: 20 MB image
  { match: (p) => p === '/api/image' || p.startsWith('/api/image/'), max: 32 * MB },
  // Image tools accept a data URL or base64 image as an argument
  { match: (p) => p === '/mcp' || p.startsWith('/mcp/'), max: 32 * MB },
];

const DEFAULT_LIMIT = 4 * MB;

export function bodyLimitFor(pathname: string): number {
  return LIMITS.find((l) => l.match(pathname))?.max ?? DEFAULT_LIMIT;
}

const limiters = new Map<number, MiddlewareHandler>();

/** Rejects a request whose body is larger than the limit of its path with 413 */
export function requestBodyLimit(): MiddlewareHandler {
  return (c, next) => {
    const max = bodyLimitFor(c.req.path);
    let limiter = limiters.get(max);
    if (!limiter) {
      limiter = bodyLimit({
        maxSize: max,
        onError: (ctx) => ctx.json({ error: 'payload_too_large', message: `The request body can be at most ${max >= MB ? `${max / MB} MB` : `${max / KB} KB`}.` }, 413),
      });
      limiters.set(max, limiter);
    }
    return limiter(c, next);
  };
}
