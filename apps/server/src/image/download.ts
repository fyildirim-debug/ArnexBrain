import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';

/**
 * Downloads an image from a URL (image_import, or a URL given as an edit source or reference).
 * The server must not send requests into its own internal network (SSRF): https and port 443 only, no
 * credentials in the URL, the IP resolved on every connection is checked (DNS rebinding is caught too),
 * at most 3 redirects, each one re-checked, and size and time are limited.
 */

export class DownloadError extends Error {}

export const DOWNLOAD_MAX = 20 * 1024 * 1024;

/** Is it routable on the public internet: private, loopback, link-local, CGNAT, multicast ... no */
export function isPublicIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a = 0, b = 0, c = 0] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a >= 224) return false;
    return true;
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    if (x === '::' || x === '::1') return false;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isPublicIp(mapped[1]!);
    if (/^::ffff:/.test(x) || /^64:ff9b:/.test(x)) return false;
    if (/^f[cd]/.test(x) || /^fe[89ab]/.test(x) || /^ff/.test(x)) return false;
    if (/^2001:db8:/.test(x)) return false;
    return true;
  }
  return false;
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

/** Called at connect time: if any resolved address is internal, the connection is refused */
export function safeLookup(hostname: string, options: dns.LookupOptions, cb: LookupCb): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return cb(err, '');
    const list = addrs as dns.LookupAddress[];
    if (!list.length || list.some((a) => !isPublicIp(a.address))) return cb(Object.assign(new DownloadError(`Internal network addresses are not allowed: ${hostname}`), { code: 'EACCES' }), '');
    if (options.all) cb(null, list);
    else cb(null, list[0]!.address, list[0]!.family);
  });
}

export function checkUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new DownloadError('Invalid URL');
  }
  if (u.protocol !== 'https:') throw new DownloadError('Only https URLs are accepted');
  if (u.username || u.password) throw new DownloadError('URLs containing credentials are not accepted');
  if (u.port && u.port !== '443') throw new DownloadError('Only port 443 is accepted');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicIp(host)) throw new DownloadError(`Internal network addresses are not allowed: ${host}`);
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) throw new DownloadError(`Internal network addresses are not allowed: ${host}`);
  return u;
}

export function fetchImageSafe(raw: string, maxBytes = DOWNLOAD_MAX, hops = 3): Promise<Buffer> {
  let u: URL;
  try {
    u = checkUrl(raw);
  } catch (err) {
    return Promise.reject(err);
  }
  return new Promise<Buffer>((resolve, reject) => {
    const req = https.get(u, { lookup: safeLookup as unknown as typeof dns.lookup, timeout: 20_000, headers: { 'user-agent': 'ArnexBrain-image/1', accept: 'image/*' } }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (hops <= 0) return reject(new DownloadError('Too many redirects'));
        return resolve(fetchImageSafe(new URL(res.headers.location, u).toString(), maxBytes, hops - 1));
      }
      if (status !== 200) {
        res.resume();
        return reject(new DownloadError(`Could not download image: HTTP ${status}`));
      }
      if (Number(res.headers['content-length'] ?? 0) > maxBytes) {
        res.destroy();
        return reject(new DownloadError(`Image may be at most ${Math.round(maxBytes / 1024 / 1024)} MB`));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) {
          res.destroy();
          reject(new DownloadError(`Image may be at most ${Math.round(maxBytes / 1024 / 1024)} MB`));
        } else chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', (e) => reject(new DownloadError(`Could not download image: ${e.message}`)));
    });
    req.on('timeout', () => req.destroy(new DownloadError('Image download timed out')));
    req.on('error', (e) => reject(e instanceof DownloadError ? e : new DownloadError(`Could not download image: ${e.message}`)));
  });
}
