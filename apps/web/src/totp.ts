/** Browser-side TOTP (RFC 6238) — WebCrypto; period/digits/algorithm of the otpauth URI are applied */
interface TotpParams { secret: string; period: number; digits: number; hash: 'SHA-1' | 'SHA-256' | 'SHA-512' }

function parseTotp(input: string): TotpParams {
  const raw = input.trim();
  const out: TotpParams = { secret: raw, period: 30, digits: 6, hash: 'SHA-1' };
  if (!/^otpauth:\/\//i.test(raw)) return out;
  const q = new URLSearchParams(raw.split('?')[1] ?? '');
  out.secret = q.get('secret') ?? '';
  const period = Number(q.get('period'));
  if (Number.isInteger(period) && period >= 5 && period <= 300) out.period = period;
  const digits = Number(q.get('digits'));
  if (Number.isInteger(digits) && digits >= 6 && digits <= 10) out.digits = digits;
  const alg = (q.get('algorithm') ?? '').toUpperCase().replace('-', '');
  if (alg === 'SHA256') out.hash = 'SHA-256';
  else if (alg === 'SHA512') out.hash = 'SHA-512';
  return out;
}

function base32Decode(s: string): Uint8Array<ArrayBuffer> | null {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, '');
  if (!clean) return null;
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const arr = new Uint8Array(new ArrayBuffer(out.length));
  arr.set(out);
  return arr;
}

/** The code, the seconds it has left and the real period from the URI (so the progress bar does not assume 30 s) */
export async function totp(secret: string, now = Date.now()): Promise<{ code: string; remaining: number; period: number } | null> {
  const p = parseTotp(secret);
  const key = base32Decode(p.secret);
  if (!key || key.length === 0 || !crypto.subtle) return null;
  const counter = Math.floor(now / 1000 / p.period);
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setUint32(0, Math.floor(counter / 0x100000000));
  view.setUint32(4, counter >>> 0);
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: p.hash }, false, ['sign']);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', k, buf));
  const off = h[h.length - 1]! & 0xf;
  const bin = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return { code: String(bin % 10 ** p.digits).padStart(p.digits, '0'), remaining: p.period - (Math.floor(now / 1000) % p.period), period: p.period };
}

/** Readable grouping: 6 digits 3+3, 8 digits 4+4 (with an odd count the first group is longer) */
export function groupCode(code: string): string {
  const half = Math.ceil(code.length / 2);
  return `${code.slice(0, half)} ${code.slice(half)}`;
}

/** Strong password: 20 characters, letters/digits/symbols */
export function generatePassword(length = 20): string {
  const set = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*-_=+?';
  const arr = new Uint32Array(length);
  crypto.getRandomValues(arr);
  return Array.from(arr, (n) => set[n % set.length]).join('');
}
