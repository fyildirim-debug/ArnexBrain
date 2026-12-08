import { createHmac } from 'node:crypto';

export interface TotpParams {
  secret: string;
  period: number;
  digits: number;
  algorithm: 'sha1' | 'sha256' | 'sha512';
}

/** Parses a plain base32 secret or an otpauth:// URI (including period/digits/algorithm) */
export function parseTotp(input: string): TotpParams {
  const raw = input.trim();
  const out: TotpParams = { secret: raw, period: 30, digits: 6, algorithm: 'sha1' };
  if (!/^otpauth:\/\//i.test(raw)) return out;
  try {
    const u = new URL(raw);
    out.secret = u.searchParams.get('secret') ?? '';
    const period = Number(u.searchParams.get('period'));
    if (Number.isInteger(period) && period >= 5 && period <= 300) out.period = period;
    const digits = Number(u.searchParams.get('digits'));
    if (Number.isInteger(digits) && digits >= 6 && digits <= 10) out.digits = digits;
    const alg = (u.searchParams.get('algorithm') ?? '').toLowerCase().replace('-', '');
    if (alg === 'sha256' || alg === 'sha512' || alg === 'sha1') out.algorithm = alg;
  } catch {
    const m = /secret=([^&]+)/i.exec(raw);
    out.secret = m ? decodeURIComponent(m[1]!) : '';
  }
  return out;
}

/** RFC 6238 TOTP — defaults: 6 digits, 30 s, SHA-1; otpauth URI parameters are applied */
export function totp(input: string, now = Date.now()): { code: string; remaining: number } | null {
  const p = parseTotp(input);
  const key = base32Decode(p.secret);
  if (!key || key.length === 0) return null;
  const counter = Math.floor(now / 1000 / p.period);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const h = createHmac(p.algorithm, key).update(buf).digest();
  const off = h[h.length - 1]! & 0xf;
  const bin = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  const code = String(bin % 10 ** p.digits).padStart(p.digits, '0');
  return { code, remaining: p.period - (Math.floor(now / 1000) % p.period) };
}

function base32Decode(s: string): Buffer | null {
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
  return Buffer.from(out);
}
