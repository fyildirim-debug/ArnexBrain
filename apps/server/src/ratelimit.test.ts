/**
 * Client IP: CF-Connecting-IP is trusted only if the peer the reverse proxy saw is a Cloudflare edge.
 * CIDR matching is tested for IPv4, IPv6 and IPv4-mapped IPv6.
 */
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { CLOUDFLARE_IPV4, CLOUDFLARE_IPV6, cidrMatcher, clientIp, isCloudflareIp, parseIp } from './ratelimit.js';

describe('CIDR matching', () => {
  it('IPv4 boundaries', () => {
    const m = cidrMatcher(['10.0.0.0/8', '192.168.1.0/24', '203.0.113.7/32', '172.64.0.0/13']);
    expect(m('10.255.1.2')).toBe(true);
    expect(m('11.0.0.1')).toBe(false);
    expect(m('192.168.1.255')).toBe(true);
    expect(m('192.168.2.0')).toBe(false);
    expect(m('203.0.113.7')).toBe(true);
    expect(m('203.0.113.8')).toBe(false);
    // /13: 172.64.0.0 – 172.71.255.255
    expect(m('172.71.255.255')).toBe(true);
    expect(m('172.72.0.0')).toBe(false);
    expect(cidrMatcher(['0.0.0.0/0'])('8.8.8.8')).toBe(true);
  });

  it('IPv6 boundaries and version separation', () => {
    const m = cidrMatcher(['2a06:98c0::/29', '2400:cb00::/32']);
    // /29: 2a06:98c0:: – 2a06:98c7:ffff:…
    expect(m('2a06:98c7:ffff::1')).toBe(true);
    expect(m('2a06:98c8::1')).toBe(false);
    expect(m('2400:CB00:0:0:0:0:0:1')).toBe(true);
    expect(m('2400:cb01::1')).toBe(false);
    expect(m('[2400:cb00::1]')).toBe(true);
    // An IPv4 rule does not match an IPv6 address, and an IPv6 rule does not match an IPv4 address
    expect(cidrMatcher(['0.0.0.0/0'])('::1')).toBe(false);
    expect(cidrMatcher(['::/0'])('1.2.3.4')).toBe(false);
    // IPv4-mapped IPv6 is compared as IPv4
    expect(cidrMatcher(['173.245.48.0/20'])('::ffff:173.245.48.1')).toBe(true);
    expect(cidrMatcher(['173.245.48.0/20'])('::ffff:adf5:3001')).toBe(true);
  });

  it('malformed addresses do not match, a malformed CIDR throws immediately', () => {
    for (const bad of ['1.2.3', '256.1.1.1', '1.2.3.4.5', '1::2::3', 'gggg::1', '1:2:3:4:5:6:7:8:9', 'evil', '']) {
      expect(parseIp(bad), bad).toBeNull();
      expect(isCloudflareIp(bad), bad).toBe(false);
    }
    expect(parseIp('::')?.bytes).toEqual(Array(16).fill(0));
    expect(() => cidrMatcher(['10.0.0.0/33'])).toThrow('CIDR');
    expect(() => cidrMatcher(['10.0.0.0'])).toThrow('CIDR');
    expect(() => cidrMatcher(['2400:cb00::/129'])).toThrow('CIDR');
  });

  it('the embedded Cloudflare list is valid and covers known edges', () => {
    expect(CLOUDFLARE_IPV4.length).toBeGreaterThan(10);
    expect(CLOUDFLARE_IPV6.length).toBeGreaterThan(5);
    expect(isCloudflareIp('104.16.1.1')).toBe(true);
    expect(isCloudflareIp('162.159.200.1')).toBe(true);
    expect(isCloudflareIp('2606:4700:4700::1111')).toBe(true);
    expect(isCloudflareIp('8.8.8.8')).toBe(false);
    expect(isCloudflareIp('2001:4860:4860::8888')).toBe(false);
  });
});

describe('clientIp', () => {
  const app = new Hono().get('/', (c) => c.text(clientIp(c)));
  const ip = async (headers: Record<string, string>) => (await app.request('/', { headers })).text();

  it('CF-Connecting-IP is used only if it comes from a Cloudflare edge', async () => {
    expect(await ip({ 'cf-connecting-ip': '198.51.100.4', 'x-real-ip': '173.245.48.9' })).toBe('198.51.100.4');
    expect(await ip({ 'cf-connecting-ip': '2001:db8::7', 'x-real-ip': '2606:4700::1' })).toBe('2001:db8::7');
    expect(await ip({ 'cf-connecting-ip': '198.51.100.4', 'x-forwarded-for': '203.0.113.1, 104.16.0.10' })).toBe('198.51.100.4');
    expect(await ip({ 'cf-connecting-ip': '198.51.100.4', 'x-real-ip': '::ffff:173.245.48.9' })).toBe('198.51.100.4');
  });

  it("the header is ignored for a non-Cloudflare peer; the proxy's peer is used", async () => {
    // An attacker who bypasses Cloudflare and connects directly: a different CF-Connecting-IP on every request
    expect(await ip({ 'cf-connecting-ip': '1.1.1.1', 'x-real-ip': '203.0.113.9' })).toBe('203.0.113.9');
    expect(await ip({ 'cf-connecting-ip': '1.1.1.1', 'x-forwarded-for': '173.245.48.9, 203.0.113.9' })).toBe('203.0.113.9');
    // The last X-Forwarded-For entry, which Traefik always appends, takes precedence over X-Real-IP, which can pass through unchanged from a trusted peer
    expect(await ip({ 'x-real-ip': '198.51.100.77', 'x-forwarded-for': '198.51.100.77, 203.0.113.9' })).toBe('203.0.113.9');
    // A valid Cloudflare edge but an invalid CF-Connecting-IP: the edge address
    expect(await ip({ 'cf-connecting-ip': 'evil', 'x-real-ip': '173.245.48.9' })).toBe('173.245.48.9');
    // With no peer information at all, the CF header is not trusted
    expect(await ip({ 'cf-connecting-ip': '198.51.100.4' })).toBe('local');
    expect(await ip({})).toBe('local');
  });

  // Connection info in a Node server: @hono/node-server env.incoming.socket
  const viaSocket = async (remoteAddress: string, headers: Record<string, string> = {}) =>
    (await app.request('/', { headers }, { incoming: { socket: { remoteAddress } } })).text();

  it('a client that connects directly (without the proxy) cannot choose its key with a header: the socket address is used', async () => {
    for (const spoof of ['10.0.0.1', '10.0.0.2', '173.245.48.1']) {
      expect(await viaSocket('203.0.113.50', { 'x-real-ip': spoof, 'x-forwarded-for': spoof, 'cf-connecting-ip': '9.9.9.9' })).toBe('203.0.113.50');
    }
  });

  it('headers from a proxy on the private network are valid; without headers the socket address is used', async () => {
    expect(await viaSocket('172.18.0.3', { 'x-forwarded-for': '198.51.100.4' })).toBe('198.51.100.4');
    expect(await viaSocket('::ffff:10.0.1.7', { 'x-real-ip': '198.51.100.5' })).toBe('198.51.100.5');
    expect(await viaSocket('127.0.0.1', { 'x-forwarded-for': '203.0.113.1, 104.16.0.10', 'cf-connecting-ip': '198.51.100.6' })).toBe('198.51.100.6');
    // Even if the X-Real-IP sent by the client is a Cloudflare address, the real peer appended by the proxy is used
    expect(await viaSocket('172.18.0.3', { 'x-real-ip': '173.245.48.1', 'x-forwarded-for': '203.0.113.60', 'cf-connecting-ip': '9.9.9.9' })).toBe('203.0.113.60');
    expect(await viaSocket('172.18.0.3')).toBe('172.18.0.3');
  });
});
