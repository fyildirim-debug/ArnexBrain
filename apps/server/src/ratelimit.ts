import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';

/**
 * In-process sliding-window limiter. Enough for a single-instance deployment;
 * old keys are dropped regularly so memory stays bounded.
 */
export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  private recent(key: string, now: number): number[] {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }

  /** If the limit is exceeded, how many seconds until a retry is possible; otherwise 0 */
  retryAfter(key: string, now = Date.now()): number {
    const list = this.recent(key, now);
    if (list.length < this.max) return 0;
    return Math.max(1, Math.ceil((list[0]! + this.windowMs - now) / 1000));
  }

  hit(key: string, now = Date.now()): void {
    const list = this.recent(key, now);
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 5000) for (const k of [...this.hits.keys()].slice(0, 1000)) this.recent(k, now);
  }

  reset(key: string): void {
    this.hits.delete(key);
  }
}

/**
 * Edge address ranges published by Cloudflare.
 * Source: https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6 (as of 2026-09-24).
 * Cloudflare rarely changes the list; if it does, update this (otherwise requests from a new edge
 * are counted under the Cloudflare IP instead of the client IP — safe, but coarse).
 */
export const CLOUDFLARE_IPV4 = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
] as const;

export const CLOUDFLARE_IPV6 = [
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
] as const;

function parseV4(s: string): number[] | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    out.push(Number(p));
  }
  return out;
}

/** Converts an IPv4 or IPv6 string to a byte array; null if invalid. ::ffff:a.b.c.d counts as IPv4. */
export function parseIp(raw: string): { v: 4 | 6; bytes: number[] } | null {
  const ip = raw.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!ip.includes(':')) {
    const b = parseV4(ip);
    return b ? { v: 4, bytes: b } : null;
  }
  // IPv6: a trailing embedded IPv4 (::ffff:1.2.3.4) is converted to two groups
  let text = ip.toLowerCase();
  const tail = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail) {
    const b = parseV4(tail[1]!);
    if (!b) return null;
    text = `${text.slice(0, tail.index)}:${((b[0]! << 8) | b[1]!).toString(16)}:${((b[2]! << 8) | b[3]!).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const groups = (h: string) => (h ? h.split(':') : []);
  const head = groups(halves[0]!);
  const rest = halves.length === 2 ? groups(halves[1]!) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...rest];
  const bytes: number[] = [];
  for (const g of all) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const n = parseInt(g, 16);
    bytes.push(n >> 8, n & 0xff);
  }
  // IPv4-mapped IPv6 (::ffff:0:0/96) is compared as IPv4
  if (bytes.slice(0, 10).every((x) => x === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return { v: 4, bytes: bytes.slice(12) };
  return { v: 6, bytes };
}

/** Matcher for a CIDR list; a malformed CIDR throws at startup (it is never silently ignored) */
export function cidrMatcher(cidrs: readonly string[]): (ip: string) => boolean {
  const nets = cidrs.map((cidr) => {
    const [addr, bitsRaw] = cidr.split('/');
    const parsed = parseIp(addr ?? '');
    const bits = Number(bitsRaw);
    if (!parsed || bitsRaw === undefined || !Number.isInteger(bits) || bits < 0 || bits > parsed.bytes.length * 8) throw new Error(`Invalid CIDR: ${cidr}`);
    return { ...parsed, bits };
  });
  return (raw: string) => {
    const ip = parseIp(raw);
    if (!ip) return false;
    return nets.some((n) => {
      if (n.v !== ip.v) return false;
      for (let i = 0, left = n.bits; left > 0; i++, left -= 8) {
        const mask = left >= 8 ? 0xff : (0xff << (8 - left)) & 0xff;
        if ((ip.bytes[i]! & mask) !== (n.bytes[i]! & mask)) return false;
      }
      return true;
    });
  };
}

export const isCloudflareIp = cidrMatcher([...CLOUDFLARE_IPV4, ...CLOUDFLARE_IPV6]);

/** Socket peers treated as proxies: the local machine and the Docker/private network (a reverse proxy such as Traefik is a container on the same network) */
const isPrivatePeer = cidrMatcher(['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '::1/128', 'fc00::/7']);

/** The remote end of the TCP connection; unknown outside a Node server (e.g. app.request in tests) */
function socketAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Client IP. The forwarding headers are trusted only if the remote end of the connection is on a local/private
 * network (the reverse proxy); a client that connects to port 8787 directly cannot pick its own rate-limit key
 * with a header, so its socket address is used. Traefik always appends the peer it saw to the end of
 * X-Forwarded-For, but leaves X-Real-IP unchanged if it came from a peer it trusts. That is why the last
 * X-Forwarded-For entry takes precedence. CF-Connecting-IP is valid only if that peer really is a Cloudflare
 * edge; otherwise the header is controlled by the client.
 */
export function clientIp(c: Context): string {
  const socket = socketAddress(c);
  if (socket && !isPrivatePeer(socket)) return socket;
  const fwdLast = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
  const real = c.req.header('x-real-ip')?.trim();
  const peer = fwdLast || real;
  const cf = c.req.header('cf-connecting-ip')?.trim();
  if (cf && peer && isCloudflareIp(peer) && parseIp(cf)) return cf;
  return peer || socket || 'local';
}
