import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { bodyLimitFor, requestBodyLimit } from './body-limit.js';

const KB = 1024;
const MB = 1024 * KB;

/** A body sent in chunks with no Content-Length header (Transfer-Encoding: chunked) */
function chunked(total: number, chunk = 64 * KB): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= total) return controller.close();
      const n = Math.min(chunk, total - sent);
      sent += n;
      controller.enqueue(new Uint8Array(n).fill(0x61));
    },
  });
}

function app(): Hono {
  const a = new Hono();
  a.use('*', requestBodyLimit());
  a.post('*', async (c) => c.json({ size: (await c.req.text()).length }));
  return a;
}

describe('request body limit', () => {
  it('gives unauthenticated endpoints a small limit and uploads a larger one', () => {
    expect(bodyLimitFor('/oauth/register')).toBe(64 * KB);
    expect(bodyLimitFor('/oauth/token')).toBe(64 * KB);
    expect(bodyLimitFor('/api/auth/login')).toBe(16 * KB);
    expect(bodyLimitFor('/api/memory/import-chats')).toBeGreaterThan((50 * MB * 4) / 3);
    expect(bodyLimitFor('/api/knowledge/import')).toBeGreaterThan((10 * MB * 4) / 3);
    expect(bodyLimitFor('/api/image/upload')).toBeGreaterThan((20 * MB * 4) / 3);
    expect(bodyLimitFor('/mcp')).toBeGreaterThan((20 * MB * 4) / 3);
    expect(bodyLimitFor('/mcp/image')).toBe(bodyLimitFor('/mcp'));
    expect(bodyLimitFor('/api/memory')).toBe(4 * MB);
    // A look-alike path does not get the larger limit
    expect(bodyLimitFor('/api/memory/import-chats-x')).toBe(4 * MB);
    expect(bodyLimitFor('/mcpx')).toBe(4 * MB);
  });

  it('rejects a chunked body without Content-Length once it passes the limit', async () => {
    const res = await app().request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chunked(256 * KB),
      // @ts-expect-error Node's fetch needs duplex for a stream body
      duplex: 'half',
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: 'payload_too_large' });
  });

  it('rejects an oversized Content-Length before reading the body', async () => {
    const res = await app().request('/api/auth/login', { method: 'POST', headers: { 'content-length': String(32 * KB) }, body: 'x'.repeat(32 * KB) });
    expect(res.status).toBe(413);
  });

  it('lets a body within the limit through, chunked or not', async () => {
    const plain = await app().request('/oauth/token', { method: 'POST', body: 'grant_type=x' });
    expect(plain.status).toBe(200);
    expect(await plain.json()).toEqual({ size: 12 });
    // @ts-expect-error Node's fetch needs duplex for a stream body
    const streamed = await app().request('/api/memory', { method: 'POST', body: chunked(512 * KB), duplex: 'half' });
    expect(streamed.status).toBe(200);
    expect(await streamed.json()).toEqual({ size: 512 * KB });
  });
});
