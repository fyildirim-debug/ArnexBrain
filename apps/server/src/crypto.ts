import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual, type CipherGCM, type DecipherGCM } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { config } from './config.js';

const ikm = Buffer.from(config.masterKey, 'utf8');
const encKey = Buffer.from(hkdfSync('sha256', ikm, 'arnexbrain', 'secret-encryption-v1', 32));
const macKey = Buffer.from(hkdfSync('sha256', ikm, 'arnexbrain', 'token-hash-v1', 32));
const csrfKey = Buffer.from(hkdfSync('sha256', ikm, 'arnexbrain', 'csrf-binding-v1', 32));
/** Evidence body digest: keyed, so short bodies cannot be found by dictionary attack */
const bodyKey = Buffer.from(hkdfSync('sha256', ikm, 'arnexbrain', 'episode-body-v1', 32));
/** Fact snapshot digest: keyed, so permanently deleted text cannot be guessed and verified against the version id/digest */
const factKey = Buffer.from(hkdfSync('sha256', ikm, 'arnexbrain', 'fact-snapshot-v1', 32));

/** The GCM tag is always written as 16 bytes; a truncated tag makes forgery easier and is not accepted */
const GCM_TAG_BYTES = 16;
const GCM_IV_BYTES = 12;

const b64u = (b: Buffer) => b.toString('base64url');
const unb64u = (s: string) => Buffer.from(s, 'base64url');

/** AES-256-GCM; output: v1.<iv>.<tag>.<ciphertext> (base64url) */
export function encrypt(plain: string): string {
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', encKey, iv, { authTagLength: GCM_TAG_BYTES });
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `v1.${b64u(iv)}.${b64u(cipher.getAuthTag())}.${b64u(ct)}`;
}

export function decrypt(blob: string): string {
  const [v, iv, tag, ct] = blob.split('.');
  if (v !== 'v1' || !iv || !tag || !ct) throw new Error('Invalid encrypted data format');
  const ivBuf = unb64u(iv);
  const tagBuf = unb64u(tag);
  if (ivBuf.length !== GCM_IV_BYTES || tagBuf.length !== GCM_TAG_BYTES) throw new Error('Invalid encrypted data format');
  const decipher = createDecipheriv('aes-256-gcm', encKey, ivBuf, { authTagLength: GCM_TAG_BYTES });
  decipher.setAuthTag(tagBuf);
  return Buffer.concat([decipher.update(unb64u(ct)), decipher.final()]).toString('utf8');
}

/** Backup file encrypted as a stream: separately derived key (domain separation), same ARNEX_MASTER_KEY root */
const backupKey = Buffer.from(hkdfSync('sha256', ikm, 'arnexbrain', 'backup-stream-v2', 32));
export const STREAM_IV_BYTES = GCM_IV_BYTES;
export const STREAM_TAG_BYTES = GCM_TAG_BYTES;

/**
 * Stream cipher (AES-256-GCM): data passes through in chunks, no single buffer is built in memory. `aad` is the file
 * header (format marker): it goes into the tag, so a file whose header changed cannot be opened. The tag is
 * taken with `cipher.getAuthTag()` when the stream ends and written at the end of the file.
 */
export function streamCipher(aad: Buffer): { iv: Buffer; cipher: CipherGCM } {
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', backupKey, iv, { authTagLength: GCM_TAG_BYTES });
  cipher.setAAD(aad);
  return { iv, cipher };
}

/** Stream decipher: if the tag is wrong it fails at the END of the stream; the output must be treated as untrusted until then */
export function streamDecipher(iv: Buffer, tag: Buffer, aad: Buffer): DecipherGCM {
  if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES) throw new Error('Invalid encrypted data format');
  const decipher = createDecipheriv('aes-256-gcm', backupKey, iv, { authTagLength: GCM_TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return decipher;
}

/** Keyed hash for tokens / codes / client secrets — the raw value is never stored in the database */
export function hashSecret(value: string): string {
  return createHmac('sha256', macKey).update(value).digest('hex');
}

/**
 * Binds the CSRF token to the session: HMAC(nonce | session cookie). A csrf cookie
 * tossed from a sibling subdomain cannot produce a matching tag without knowing the session cookie.
 */
export function csrfTag(nonce: string, session: string): string {
  return createHmac('sha256', csrfKey).update(`${nonce}|${session}`).digest('base64url');
}

export function randomToken(bytes = 32): string {
  return b64u(randomBytes(bytes));
}

export function randomId(bytes = 12): string {
  return randomBytes(bytes).toString('hex');
}

export function sha256b64u(value: string): string {
  return b64u(createHash('sha256').update(value).digest());
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** PKCE verification (S256 is required, plain only for backward compatibility) */
export function verifyPkce(verifier: string, challenge: string, method: string): boolean {
  if (method === 'S256') return safeEqual(sha256b64u(verifier), challenge);
  if (method === 'plain') return safeEqual(verifier, challenge);
  return false;
}

/** An Appwrite row id is limited to 36 characters — deterministic shortening */
export function rowId(...parts: string[]): string {
  return createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 32);
}

/**
 * Sealed text (storage v3): gzip(utf8) → AES-256-GCM, output g1.<iv>.<tag>.<ct> (base64url).
 * No double base64 as in encodeBlob; the same encryption key is used.
 */
export function sealText(plain: string): string {
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', encKey, iv, { authTagLength: GCM_TAG_BYTES });
  const ct = Buffer.concat([cipher.update(gzipSync(Buffer.from(String(plain), 'utf8'))), cipher.final()]);
  return `g1.${b64u(iv)}.${b64u(cipher.getAuthTag())}.${b64u(ct)}`;
}

export function openText(sealed: string): string {
  const [v, iv, tag, ct] = String(sealed ?? '').split('.');
  if (v !== 'g1' || !iv || !tag || ct === undefined) throw new Error('Invalid sealed text format');
  const ivBuf = unb64u(iv);
  const tagBuf = unb64u(tag);
  if (ivBuf.length !== GCM_IV_BYTES || tagBuf.length !== GCM_TAG_BYTES) throw new Error('Invalid sealed text format');
  const decipher = createDecipheriv('aes-256-gcm', encKey, ivBuf, { authTagLength: GCM_TAG_BYTES });
  decipher.setAuthTag(tagBuf);
  return gunzipSync(Buffer.concat([decipher.update(unb64u(ct)), decipher.final()])).toString('utf8');
}

/** Body digest (HMAC-SHA256, hex): not a plain sha256, so a short body cannot be verified by dictionary attack */
export function bodyMac(plain: string): string {
  return createHmac('sha256', bodyKey).update(String(plain), 'utf8').digest('hex');
}

/**
 * Fact content digest (HMAC-SHA256, hex): fact_versions.snapshotHash, the version id and
 * memories.contentHash derive from it. With an unkeyed sha256 the text of a permanently deleted fact
 * could be guessed (since key, date and tags are known) and verified against the id.
 */
export function factMac(canonical: string): string {
  return createHmac('sha256', factKey).update(String(canonical), 'utf8').digest('hex');
}

export function sha256hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Deterministic lowercase hex id (32 characters): sha256(parts joined with '|').slice(0,32) */
export function hexId(...parts: Array<string | number>): string {
  return sha256hex(parts.map(String).join('|')).slice(0, 32);
}
