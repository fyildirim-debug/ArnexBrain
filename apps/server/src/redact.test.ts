/**
 * Secret scrubber v2: env/JSON/header names, known prefixes, webhook URLs,
 * PEM blocks and the unnamed random string heuristic. The memory service does not save
 * text that comes back `redacted`, so false positives are tested here as well.
 */
import { describe, expect, it } from 'vitest';
import { REDACTED, looksRandomToken, maskSecretFields, maskSecretFieldsInText, redactSecrets, secretNameKind } from './redact.js';

const hex64 = 'a3f1'.repeat(16);
/** Fixed, random-looking 36 characters (upper/lower case + digits) */
const RANDOM = 'tR8kPq2ZxW9vNb4LmC7yHs1DfG6jK3aE5uQ0';

describe('redact v2: what must be caught', () => {
  it('env-style names: PASS/PASSWD/PWD/SECRET/TOKEN/KEY/DSN', () => {
    for (const raw of [
      'DB_PASS=hunter2',
      'DB_PWD=x1',
      `export APPWRITE_KEY="standard_${hex64}"`,
      'SENTRY_DSN=https://abc123@o1.ingest.sentry.io/42',
      'SECRET_KEY_BASE=abcdef123456',
      'API_KEY_2: xyz789abc',
      'GITHUB_TOKEN=gho_x',
      'SMTP_PASSWD=Parola.2024',
    ]) {
      const r = redactSecrets(raw);
      expect(r.redacted, raw).toBe(true);
      expect(r.text, raw).toContain(REDACTED);
      // the name is kept, only the value goes
      expect(r.text.split(/[=:]/)[0]).toBe(raw.split(/[=:]/)[0]);
    }
    expect(redactSecrets('DB_PASS=hunter2').text).not.toContain('hunter2');
  });

  it('JSON fields: key/apiKey/api_key/accessToken/refreshToken/clientSecret/privateKey/privateKeyPem/password/secret/token/anahtar/parola/şifre', () => {
    for (const [name, value] of [
      ['apiKey', 'abc'],
      ['api_key', 'x1'],
      ['accessToken', 't'],
      ['refreshToken', 't'],
      ['clientSecret', 's'],
      ['privateKey', 'k'],
      ['privateKeyPem', 'MIIEvQIBADANBg'],
      ['password', 'p'],
      ['secret', 's'],
      ['token', 't'],
      ['parola', 'x'],
      ['şifre', 'x'],
      ['X-Api-Key', 'abc'],
      ['key', RANDOM],
      ['anahtar', RANDOM.slice(0, 20)],
      ['appwriteKey', `standard_${hex64}`],
    ]) {
      const raw = JSON.stringify({ [name!]: value, name: 'visible' });
      const r = redactSecrets(raw);
      expect(r.text, raw).toBe(JSON.stringify({ [name!]: REDACTED, name: 'visible' }));
    }
    expect(redactSecrets('{"pin": 123456}').text).toBe(`{"pin": "${REDACTED}"}`);
    expect(redactSecrets("{'client_secret': 'abc'}").text).toBe(`{'client_secret': '${REDACTED}'}`);
  });

  it('escaped JSON inside an argument is cleaned too', () => {
    const raw = JSON.stringify({ args: JSON.stringify({ password: 'hunter2', user: 'jane' }) });
    const r = redactSecrets(raw);
    expect(r.text).not.toContain('hunter2');
    expect(r.text).toContain('jane');
  });

  it('headers: X-Auth-Key, X-Api-Key, X-Appwrite-Key, Authorization', () => {
    for (const raw of [
      'X-Auth-Key: 0123456789abcdef',
      'x-api-key: abc123def456',
      `curl -H "X-Appwrite-Key: standard_${hex64}" https://appwrite.example.com/v1`,
      'Authorization: Token 9f8e7d6c5b4a',
      'Authorization: 9f8e7d6c5b4a3210',
      'Authorization: Bearer abcdefghijklmnop',
    ]) {
      const r = redactSecrets(raw);
      expect(r.redacted, raw).toBe(true);
      expect(r.text, raw).not.toMatch(/0123456789abcdef|abc123def456|a3f1a3f1|9f8e7d6c5b4a|abcdefghijklmnop/);
    }
    expect(redactSecrets('curl -H "X-Api-Key: abc123def456" https://x').text).toBe(`curl -H "X-Api-Key: ${REDACTED}" https://x`);
  });

  it('Appwrite key, webhook URLs and PEM blocks', () => {
    expect(redactSecrets(`the key was standard_${hex64} then`).text).toBe(`the key was ${REDACTED} then`);
    // The paths are assembled at run time, so the source holds no string shaped like a real webhook
    const hook = (...parts: string[]) => parts.join('/');
    expect(redactSecrets(`https://discord.com/api/webhooks/${hook('1'.repeat(18), 'a-B_'.repeat(17))}`).text).toBe(`https://discord.com/api/webhooks/${REDACTED}`);
    expect(redactSecrets(`https://canary.discordapp.com/api/v10/webhooks/${hook('2'.repeat(18), 'c-D_'.repeat(17))}`).text).toBe(`https://canary.discordapp.com/api/v10/webhooks/${REDACTED}`);
    expect(redactSecrets(`https://hooks.slack.com/services/${hook('T' + '0'.repeat(8), 'B' + '0'.repeat(8), 'x'.repeat(24))}`).text).toBe(`https://hooks.slack.com/services/${REDACTED}`);
    for (const raw of [
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----',
      '-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBF\n-----END PGP PRIVATE KEY BLOCK-----',
      '-----BEGIN ENCRYPTED PRIVATE KEY-----\\nMIIFHzBJBgkqhkiG9w0BBQ0w\\n-----END ENCRYPTED PRIVATE KEY-----',
    ]) expect(redactSecrets(raw).text, raw).toBe(REDACTED);
    // truncated block: no END, the body still goes
    const cut = redactSecrets('before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\nqL9x');
    expect(cut.text).toBe(`before\n${REDACTED}`);
  });

  it('Turkish password/şifre spellings: possessive suffix, colon, uppercase, inside a sentence', () => {
    for (const raw of [
      'Dokploy admin şifresi: Abc123!x',
      'Dokploy admin parolası: Abc123!x',
      'Dokploy admin sifresi: Abc123!x',
      'Dokploy admin şifresi Abc123!x',
      'şifresi Abc123!x',
      'Şifresi: Abc123!x',
      'parolasi: Abc123!x',
      'PAROLASI: Abc123!x',
      'ŞİFRE: Abc123!x',
      'ŞİFRESİ Abc123!x',
      'wifi şifresi Abc123!x',
      'mail parolası "Abc123!x"',
    ]) {
      const r = redactSecrets(raw);
      expect(r.redacted, raw).toBe(true);
      expect(r.text, raw).not.toContain('Abc123');
    }
  });

  it('English password/secret/token/api key phrases in natural language', () => {
    for (const raw of [
      'the admin password is Abc123!x',
      'Password: Abc123!x',
      'wifi password Abc123!x',
      'my passphrase is correct-horse-9',
      'the secret is Abc123!x',
      'api key: Abc123!x',
      'API key Abc123!x',
      'apikey = Abc123!x',
      'access token: Abc123!x',
      'the token was Abc123!x',
      'private key: Abc123!x',
      'client secret Abc123!x',
      'mail password "Abc123!x"',
    ]) {
      const r = redactSecrets(raw);
      expect(r.redacted, raw).toBe(true);
      expect(r.text, raw).not.toContain('Abc123');
      expect(r.text, raw).not.toContain('correct-horse');
    }
    // Turkish anahtar / gizli anahtar
    for (const raw of ['API anahtarı: Abc123!x', 'gizli anahtar Abc123!x']) {
      expect(redactSecrets(raw).text, raw).not.toContain('Abc123');
    }
  });

  it('anonymous random strings are caught', () => {
    expect(redactSecrets(`New key: ${RANDOM} was set`).text).toBe(`New key: ${REDACTED} was set`);
    expect(looksRandomToken(RANDOM)).toBe(true);
    expect(looksRandomToken('Q2hlY2tpbmcgYmFzZTY0IGVuY29kZWQgdGV4dCBoZXJl')).toBe(true);
  });
});

describe('redact v2: what must be left alone', () => {
  it('ordinary text, memory keys, UUIDs and sha values are unchanged', () => {
    for (const raw of [
      'The Acme project uses Appwrite.',
      'The token lifetime is 1 hour.',
      "The password changed and was saved to the Vault.",
      'MAX_TOKENS=4096',
      'DB_PASS=${DB_PASS}',
      'APPWRITE_KEY=<key>',
      'authorization: required',
      '{"key":"acme-appwrite-project-v2"}',
      '{"key":"email","type":"string","size":256}',
      '{"key":"server.listener.smtp.bind","value":"[::]:25"}',
      '{"targetKey":"provider-subscription","sourceKeys":["a"],"replacementKey":"x-2"}',
      '{"memoryKey":"cloudflare-api-token-location","category":"infrastructure"}',
      '{"hasPassword":true,"pinned":false}',
      '{"tokenEndpointAuthMethod":"none","token_type":"Bearer","authorization_endpoint":"https://brain.example.com/oauth/authorize"}',
      '{"id":"550e8400-e29b-41d4-a716-446655440000","key":"550e8400-e29b-41d4-a716-446655440000"}',
      'commit 0762a20f3b9c1d2e4a5b6c7d8e9f0a1b2c3d4e5f Merge pull request #12',
      'sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      'Cloudflare zone 023e105f4ecef8ad9ca31a8372d0c353 and Appwrite project 6512ab34cd56ef7890ab',
      'The getUserProfileByIdAndOrganization2 function and MemoryAiControlActivateContinuousOnce2 are called',
      'Screenshot_2024-09-24_at_10-15-30_PM.png',
      'IBMPlexMono300400500Italic1Weight2026',
      "The Cloudflare API key is in the Vault under the title \"cloudflare-api\".",
      'https://github.com/example-org/example-repo/blob/main/apps/server/src/redact.ts',
      'claude --dangerously-skip-permissions-and-sandbox-2',
      'Dokploy compose id: Xk2_9aBcD3eFgH1iJkLmN',
      'The Acme project uses PRIMARY_KEY=id',
      'KEY: acme-prod',
      'TOKEN: no, anonymous access',
      'Dokploy admin password was changed.',
      'Dokploy admin şifresi değiştirildi.',
      'Şifresi sıfırlandı, yenisi Kasa\'da.', // Turkish prose is preserved
      'The password was reset, the new one is in the Vault.',
      'The secret santa list is ready',
      'Rotate the API key after the release',
      'Tracker sheet: https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit',
    ]) {
      const r = redactSecrets(raw);
      expect(r.redacted, raw).toBe(false);
      expect(r.text).toBe(raw);
    }
  });

  it('memory write (anonymous: false): a Drive/YouTube id stays as a fact; a secret with a known name is still caught', () => {
    for (const raw of ['Drive folder id 1A2b3C4d5E6f7G8h9I0jKlMnOpQrStUvW', 'YouTube playlist PLplAlrcG5Zax0l3G6u3HVivhmPbl1MFMD']) {
      expect(redactSecrets(raw, { anonymous: false }).redacted, raw).toBe(false);
      // text sent to an external model passes through all the rules
      expect(redactSecrets(raw).redacted, raw).toBe(true);
    }
    expect(redactSecrets('DB_PASS=hunter2', { anonymous: false }).redacted).toBe(true);
    expect(redactSecrets(`key standard_${hex64}`, { anonymous: false }).redacted).toBe(true);
  });

  it('field name classification', () => {
    expect(secretNameKind('X-Auth-Key')).toBe('strong');
    expect(secretNameKind('privateKeyPem')).toBe('strong');
    expect(secretNameKind('password_hash')).toBe('strong');
    expect(secretNameKind('STRIPE_SECRET_KEY')).toBe('strong');
    expect(secretNameKind('key')).toBe('ambiguous');
    expect(secretNameKind('memoryKey')).toBe('ambiguous');
    expect(secretNameKind('publicKey')).toBeNull();
    expect(secretNameKind('token_type')).toBeNull();
    expect(secretNameKind('max_tokens')).toBeNull();
    expect(secretNameKind('pinned')).toBeNull();
  });
});

describe('maskSecretFields', () => {
  it('masks secret fields of 16+ characters and does not modify the input', () => {
    const src = {
      a: { password: 'x'.repeat(20), short: 'ok' },
      list: [{ apiKey: 'k'.repeat(16), name: 'y'.repeat(30) }],
      key: 'acme-appwrite-project-v2',
      anahtar: RANDOM,
      token: 'short',
      count: 3,
      when: new Date(0),
    };
    const before = JSON.stringify(src);
    const out = maskSecretFields(src);
    expect(out.a.password).toBe(REDACTED);
    expect(out.a.short).toBe('ok');
    expect(out.list[0]!.apiKey).toBe(REDACTED);
    expect(out.list[0]!.name).toBe('y'.repeat(30));
    expect(out.key).toBe('acme-appwrite-project-v2');
    expect(out.anahtar).toBe(REDACTED);
    expect(out.token).toBe('short');
    expect(out.when).toBeInstanceOf(Date);
    expect(JSON.stringify(src)).toBe(before);
  });

  it('does not hang on a circular structure; rewrites JSON text with the same indentation', () => {
    const cyc: Record<string, unknown> = { clientSecret: 'c'.repeat(20) };
    cyc.self = cyc;
    expect((maskSecretFields(cyc) as Record<string, unknown>).clientSecret).toBe(REDACTED);
    expect(maskSecretFieldsInText('{\n  "clientSecret": "abcdefghijklmnopqrstu",\n  "name": "x"\n}')).toBe(`{\n  "clientSecret": "${REDACTED}",\n  "name": "x"\n}`);
    expect(maskSecretFieldsInText('[{"refresh_token":"abcdefghijklmnopqrstu"}]')).toBe(`[{"refresh_token":"${REDACTED}"}]`);
    for (const raw of ['plain text', '{broken json', '{"name":"x"}']) expect(maskSecretFieldsInText(raw)).toBe(raw);
  });

  it('name/value pairs and env blocks are masked', () => {
    const vars = maskSecretFields({
      variables: [
        { $id: '66a1', key: 'OPENAI_API_KEY', value: 'sk-proj-AbCdEf0123456789XyZ', secret: false },
        { $id: '66a2', key: 'DB_PASSWORD', value: 'Correct-Horse-Battery-9' },
        { $id: '66a3', key: 'PUBLIC_SITE_URL', value: 'https://acme.example.com' },
        { name: 'APPWRITE_KEY', value: `standard_${hex64}` },
        { key: 'email', type: 'string', size: 256 },
      ],
    });
    expect(vars.variables.map((v) => (v as { value?: string }).value)).toEqual([REDACTED, REDACTED, 'https://acme.example.com', REDACTED, undefined]);
    expect(vars.variables[0]!.secret).toBe(false);
    const app = maskSecretFields({ applicationId: 'x', env: 'DB_PASSWORD=Correct-Horse-Battery-9\nJWT_SECRET=abcdefghijklmnop123\nNODE_ENV=production', buildArgs: '', list: ['export SENTRY_DSN=https://abc123@o1.ingest.sentry.io/42'] });
    expect(app.env).toBe(`DB_PASSWORD=${REDACTED}\nJWT_SECRET=${REDACTED}\nNODE_ENV=production`);
    expect(app.list[0]).not.toContain('abc123');
    expect(app.buildArgs).toBe('');
    expect(maskSecretFields({ env: 'DB_PASS=hunter2' }).env).toBe(`DB_PASS=${REDACTED}`);
    // unnamed ids in an env block (a Drive folder) are not treated as secrets
    const ids = 'DRIVE_FOLDER=1A2b3C4d5E6f7G8h9I0jKlMnOpQrStUvW\nNODE_ENV=production';
    expect(maskSecretFields({ env: ids }).env).toBe(ids);
    // A memory entry describes where a secret is, not the secret itself: its text stays even if its key ends with "token"
    const memoryRow = { key: 'cloudflare-api-token', text: 'The Cloudflare API token is in the Vault under the title "cloudflare-api".', category: 'infrastructure' };
    expect(maskSecretFields(memoryRow)).toEqual(memoryRow);
    const listed = JSON.stringify({ items: [memoryRow, memoryRow] }, null, 2);
    expect(maskSecretFieldsInText(listed)).toBe(listed);
    expect(maskSecretFieldsInText(listed.slice(0, -40))).toBe(listed.slice(0, -40));
  });

  it('JSON truncated at the output limit: pairs are masked on the text and the trailing half value goes too', () => {
    const full = JSON.stringify({ total: 3, items: [{ username: 'a', password: 'Sup3rS3cret!Pass0001' }, { key: 'DB_PASSWORD', value: 'Correct-Horse-Battery-9' }, { env: 'API_TOKEN=Zx8vQ2mN7pL4kR9t\nMODE=prod' }] }, null, 2);
    for (let cut = full.indexOf('Sup3') + 1; cut < full.length; cut += 3) {
      const out = maskSecretFieldsInText(full.slice(0, cut));
      expect(out, String(cut)).not.toMatch(/Sup3r|Correct-Horse|Zx8v/);
    }
    const tail = maskSecretFieldsInText('[{"name":"a","password":"Sup3');
    expect(tail).toBe(`[{"name":"a","password":"${REDACTED}`);
    expect(maskSecretFieldsInText('{"clientSecret": "abc\\')).toBe(`{"clientSecret": "${REDACTED}`);
    // fields without a secret name and short values stay as they are
    const plain = '{"items":[{"name":"acme","token_type":"Bearer","status":"ok"},{"name":"gum';
    expect(maskSecretFieldsInText(plain)).toBe(plain);
  });
});
