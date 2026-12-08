import { createHash, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { bodyMac, hexId, openText, sealText } from './crypto.js';
import { assertId } from './store/rows.js';
import { MEDIUMTEXT_BYTES } from './store/schema.js';

it('sealed text: round trip, error when tampered, shrinks with gzip', () => {
  const plain = 'The Acme app runs on myserver. '.repeat(200);
  const sealed = sealText(plain);
  expect(sealed.startsWith('g1.')).toBe(true);
  expect(openText(sealed)).toBe(plain);
  expect(sealed.length).toBeLessThan(plain.length);
  expect(sealText(plain)).not.toBe(sealed); // every seal gets a new IV
  const [v, iv, tag, ct] = sealed.split('.');
  const flipped = ct!.slice(0, 5) + (ct![5] === 'A' ? 'B' : 'A') + ct!.slice(6);
  expect(() => openText([v, iv, tag, flipped].join('.'))).toThrow();
  expect(() => openText('v1.a.b.c')).toThrow('format');
  expect(openText(sealText(''))).toBe('');
});

it('bodyMac is keyed (not a plain sha256); an incompressible 64 KiB body fits the mediumtext column', () => {
  const body = 'short body';
  expect(bodyMac(body)).toMatch(/^[0-9a-f]{64}$/);
  expect(bodyMac(body)).not.toBe(createHash('sha256').update(body).digest('hex'));
  expect(bodyMac(body)).toBe(bodyMac(body));
  const random = randomBytes(64 * 1024).toString('base64');
  const sealed = sealText(random);
  expect(openText(sealed)).toBe(random);
  expect(Buffer.byteLength(sealed)).toBeLessThan(MEDIUMTEXT_BYTES);
  expect(Buffer.byteLength(sealed)).toBeLessThan(16 * 1024 * 1024);
});

it('hexId: 32 lowercase hex characters, deterministic and follows the row id rule', () => {
  const id = hexId('fv', 'abc', 3, 'deadbeef');
  expect(id).toMatch(/^[0-9a-f]{32}$/);
  expect(hexId('fv', 'abc', 3, 'deadbeef')).toBe(id);
  expect(hexId('fv', 'abc', 4, 'deadbeef')).not.toBe(id);
  expect(assertId(id)).toBe(id);
  // Live evidence id: writer (12 hex) + '-' + sequence (10 hex) = 23 characters; ledger: 24
  expect(assertId(`${'a1b2c3d4e5f6'}-${(42).toString(16).padStart(10, '0')}`)).toHaveLength(23);
  expect(assertId(`${'a1b2c3d4e5f6'}-l${(42).toString(16).padStart(10, '0')}`)).toHaveLength(24);
  for (const bad of ['A'.repeat(10), 'x'.repeat(37), '-abc', '_abc', 'a b']) expect(() => assertId(bad)).toThrow('Invalid row id');
});
