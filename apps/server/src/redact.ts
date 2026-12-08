/**
 * Shared secret scrubber: text sent to an external service (the model provider),
 * audit-log previews and memory texts all pass through here.
 * The goal is high sensitivity: a suspicious value may disappear, but a real secret must not leak.
 *
 * Note: the memory service does not save text that comes back with `redacted: true`. So the
 * ambiguous rules (a bare "key" field, an anonymous random string) fire only when the value really
 * looks like a secret; kebab-case memory keys, UUIDs and hex hashes are preserved.
 *
 * Turkish and English are both supported in the natural-language rules and field names
 * (parola/şifre/anahtar alongside password/passphrase/secret/token/api key).
 */
export const REDACTED = '[SECRET VALUE REMOVED]';

// ---------------------------------------------------------------------------
// Field name classification (JSON key, header name, masking)
// ---------------------------------------------------------------------------

const deaccent = (s: string) => s.replace(/ı/g, 'i').replace(/İ/g, 'I').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');

/** camelCase / snake_case / kebab-case / "X-Api-Key" → lowercase words */
function nameWords(name: string): string[] {
  return deaccent(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Words that denote a secret on their own (the last two are Turkish: parolası, şifresi) */
const STRONG_WORDS = new Set(['pwd', 'pass', 'cookie', 'authorization', 'totp', 'otp', 'pin', 'cvv', 'iban', 'dsn', 'mnemonic', 'bearer', 'secrets', 'parolasi', 'sifresi']);
/** Single words that end with these also count as secrets: accesstoken, apikey, clientsecret, dbpassword (parola and sifre are Turkish) */
const STRONG_SUFFIX = /(?:password|passwd|passphrase|passcode|secret|token|apikey|privatekey|secretkey|accesskey|credentials?|parola|sifre)$/;
/** If one of these precedes "key" there is no ambiguity: api key, private key, auth key … */
const KEY_QUALIFIERS = new Set(['api', 'access', 'secret', 'private', 'auth', 'master', 'signing', 'encryption', 'license', 'account', 'service', 'admin', 'root', 'client', 'session', 'webhook', 'bot', 'deploy', 'ssh', 'gpg', 'pgp']);
/** Suffixes after a secret word that do not change its meaning: password_hash, privateKeyPem, token_v2 */
const SUFFIX_WORDS = new Set(['hash', 'value', 'val', 'enc', 'encrypted', 'b64', 'base64', 'pem', 'der', 'plain', 'raw', 'text', 'str', 'string', 'data', 'prod', 'dev', 'test', 'live', 'old', 'new', 'current', 'next', 'prev', 'previous', 'code', 'env', 'content']);

/**
 * How likely a field name is to carry a secret.
 * - strong: the value is always hidden (password, apiKey, accessToken, X-Auth-Key …)
 * - ambiguous: hidden only if the value looks random/secret (key, anahtar, memoryKey, appwriteKey …)
 */
export function secretNameKind(name: string): 'strong' | 'ambiguous' | null {
  const words = nameWords(name);
  if (words.length === 0 || words.length > 8) return null;
  let end = words.length;
  while (end > 1 && (SUFFIX_WORDS.has(words[end - 1]!) || /^\d+$/.test(words[end - 1]!))) end--;
  const core = words[end - 1]!;
  const prev = words[end - 2];
  if (STRONG_WORDS.has(core) || STRONG_SUFFIX.test(core)) return 'strong';
  if (core === 'key' || core === 'anahtar' || core === 'anahtari') {
    if (prev === 'public') return null;
    return prev && KEY_QUALIFIERS.has(prev) ? 'strong' : 'ambiguous';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Value heuristics
// ---------------------------------------------------------------------------

const charClass = (ch: string) => (ch >= 'A' && ch <= 'Z' ? 1 : ch >= 'a' && ch <= 'z' ? 2 : ch >= '0' && ch <= '9' ? 3 : 4);

/**
 * Heuristic for an unnamed random string (API key, session token). Deliberately conservative:
 * - uppercase + lowercase + digit must all be present → ordinary words, UUIDs and hex
 *   hashes (commit sha, sha256, database ids) are never caught;
 * - the character class must change often (~60% in a random string, ~30% in a camelCase identifier);
 * - long word fragments (≥4 letters of the same case) must not approach half of the string;
 * - separators (_-+) must be few → structured names such as "Screenshot_2024-09-24_at_10" pass.
 * Cost: ~2-3% of random tokens slip through and unnamed secrets that are pure hex are never caught;
 * base64 data and some mixed product names may be hidden unnecessarily. Secrets with a known name
 * (JSON field, env, header) and known prefixes are already caught by separate rules.
 */
export function looksRandomToken(s: string, minLength = 32): boolean {
  if (s.length < minLength) return false;
  let upper = false;
  let lower = false;
  let digit = false;
  let symbols = 0;
  let transitions = 0;
  let prev = 0;
  let alnum = 0;
  for (const ch of s) {
    const k = charClass(ch);
    if (k === 4) {
      symbols++;
      continue;
    }
    if (k === 1) upper = true;
    else if (k === 2) lower = true;
    else digit = true;
    if (prev && k !== prev) transitions++;
    prev = k;
    alnum++;
  }
  if (!(upper && lower && digit)) return false;
  if (symbols > Math.max(2, s.length / 10)) return false;
  if (transitions / Math.max(1, alnum - 1) < 0.35) return false;
  const wordy = (s.match(/[a-z]{4,}|[A-Z]{4,}/g) ?? []).join('').length / s.length;
  return wordy <= 0.45;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether the value of an ambiguously named field (key, anahtar) is a secret: random string, long hex or a known prefix */
function secretLikeValue(v: string): boolean {
  if (UUID_RE.test(v)) return false;
  return looksRandomToken(v, 16) || /^[0-9a-f]{32,}$/i.test(v) || /^(?:standard|sk|pk|rk|ghp|github_pat|xox[abprs])[-_]/.test(v) || /^eyJ[\w-]+\.[\w-]+\./.test(v);
}

// ---------------------------------------------------------------------------
// Text rules
// ---------------------------------------------------------------------------

/** Narrow list for plain text / env / yaml: must not break ordinary sentences (parola/şifre are Turkish) */
const TEXT_SECRET_NAME = String.raw`(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|secret|token|password|passwd|pwd|parola(?:s[ıiİ])?|[şŞsS][iİıI]fre(?:s[iİıI])?|passphrase)(?:[_-][A-Za-z0-9]+)*`;
/**
 * The value must contain a digit or a symbol: this protects sentences such as "password changed". A trailing
 * single period does not count as a symbol ("password was changed." is a sentence, not a value).
 */
const VALUEISH = String.raw`(?=[^\s"',;]*(?:[0-9!@#$%^&*_+/=-]|\.[^\s"',;]))[^\s"',;]{6,}`;
const VALUEISH_RE = new RegExp(String.raw`^${VALUEISH}$`);
/** Uppercase env name with a part that is PASS/PASSWD/PASSWORD/PWD/SECRET/TOKEN/KEY/DSN (DB_PASS, APPWRITE_KEY, SENTRY_DSN, APIKEY) */
const ENV_SECRET_NAME = String.raw`(?:[A-Z][A-Z0-9]*_)*(?:API|SECRET|ACCESS|AUTH|PRIVATE|MASTER|SERVICE|ADMIN|DB)?(?:PASS|PASSWD|PASSWORD|PWD|SECRET|TOKEN|KEY|DSN)(?:_(?:HASH|VALUE|B64|BASE64|BASE|PEM|RAW|PLAIN|ENC|PROD|DEV|TEST|LIVE|OLD|NEW|CURRENT|NEXT|PREV|V?\d+))*`;
/** X- headers that carry a secret value, and Api-Key: X-Auth-Key, X-Api-Key, X-Appwrite-Key, X-Vault-Token */
const HEADER_SECRET_NAME = String.raw`X-[A-Za-z0-9-]*(?:Key|Token|Secret|Auth)|Api-Key`;
/** A template/variable instead of a value: ${VAR}, $VAR, <password>, or already redacted */
const PLACEHOLDER = String.raw`(?!["']?\[SECRET VALUE)(?!["']?\$\{?[A-Za-z_])(?!["']?<[^>\s]*>)`;

/** If the PEM block label contains one of these it is public data (certificate, public key); everything else is hidden */
const PUBLIC_PEM = /PUBLIC|CERTIFICATE|CRL|SIGNATURE|PARAMETERS/;

/**
 * JSON "name": "value" pair; the name goes through the classifier (two forms: plain and \"escaped\" JSON).
 * A JSON string has no raw line break: with an unclosed quote the scan stops at the end of the line.
 */
const JSON_PAIR = /(?<!\\)(["'])([\p{L}\p{N}_$.\- ]{1,80}?)\1(\s*:\s*)(?:(["'])((?:(?!\4)[^\\\n]|\\.){0,8000}?)\4|(-?\d{4,}))/gu;
const JSON_PAIR_ESCAPED = /(\\")([\p{L}\p{N}_$.\- ]{1,80}?)\\"(\s*:\s*)\\"((?:(?!\\")[^\n]){0,8000}?)\\"/gu;

function redactPair(name: string, value: string | undefined, numeric: boolean): boolean {
  const kind = secretNameKind(name);
  if (!kind) return false;
  if (numeric) return kind === 'strong';
  if (!value || value.startsWith(REDACTED)) return false;
  return kind === 'strong' || secretLikeValue(value);
}

/** An env name that is a bare secret word (no prefix): its value must also look like a value */
const BARE_ENV_NAME = /^(?:PASS|PASSWD|PASSWORD|PWD|SECRET|TOKEN|KEY|DSN)$/;

/** anonymous: a rule that catches an unnamed string by its shape alone (see redactSecrets) */
const RULES: Array<{ re: RegExp; to: (m: string, ...g: string[]) => string; anonymous?: boolean }> = [
  // PEM blocks (private key, OpenSSH, PGP …); certificates and public keys are left alone
  { re: /-----BEGIN ([A-Z0-9 ]{1,60})-----[\s\S]*?-----END \1-----/g, to: (m, label) => (PUBLIC_PEM.test(label) ? m : REDACTED) },
  // Truncated private key block (no END): drop the base64 lines that follow too
  { re: /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY[A-Z ]*)-----(?:(?:\s|\\[nr])+(?:[A-Za-z0-9+/=]{1,100}|[A-Za-z-]+:[^\r\n\\]*))*/g, to: () => REDACTED },
  { re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, to: (_m, kind) => `${kind} ${REDACTED}` },
  // "Token" is also an ordinary English word ("the token lifetime"): the value must contain a digit or a symbol
  { re: /\b(Token)\s+(?=[A-Za-z0-9._~+/=-]*(?:[0-9~+/=-]|[._][A-Za-z0-9]))[A-Za-z0-9._~+/=-]{8,}/gi, to: (_m, kind) => `${kind} ${REDACTED}` },
  // JSON: "password": "value", "apiKey": "…", "X-Api-Key": "…", "key": "<random>"
  {
    re: JSON_PAIR,
    to: (m, q, name, sep, vq, value, num) => (redactPair(name!, value, num !== undefined) ? `${q}${name}${q}${sep}${vq ?? q}${REDACTED}${vq ?? q}` : m),
  },
  // Escaped JSON (a JSON string inside an argument): {\"password\":\"value\"}
  { re: JSON_PAIR_ESCAPED, to: (m, q, name, sep, value) => (redactPair(name!, value, false) ? `${q}${name}\\"${sep}\\"${REDACTED}\\"` : m) },
  // HTTP header: X-Auth-Key: …, curl -H "X-Api-Key: …"
  {
    re: new RegExp(String.raw`(^|[^A-Za-z0-9-])(${HEADER_SECRET_NAME})(\s*:\s*)(?!\[SECRET VALUE)([^\s"',;]{4,})`, 'gim'),
    to: (_m, pre, name, sep) => `${pre}${name}${sep}${REDACTED}`,
  },
  // Authorization: <scheme> <value>. So that plain prose such as "authorization: required" is not broken,
  // the value must contain a digit or a symbol (Bearer/Basic are already caught above).
  {
    re: /(^|[^A-Za-z0-9-])((?:Proxy-)?Authorization)(\s*:\s*)(?!(?:[A-Za-z]+\s+)?\[SECRET VALUE)(?:(Token|Digest|Bot|ApiKey|Key|SSWS|Splunk)\s+)?(?=[^\s"',;]*[0-9._~+/=-])([^\s"',;]{8,})/gim,
    to: (_m, pre, name, sep, scheme) => `${pre}${name}${sep}${scheme ? `${scheme} ` : ''}${REDACTED}`,
  },
  // env / yaml (uppercase name): DB_PASS=…, APPWRITE_KEY: …, export SENTRY_DSN="…".
  // With an ambiguous name (PRIMARY_KEY, SORT_KEY, KEY) the value must look like a secret; with a bare
  // TOKEN/PASS/SECRET name it must contain a digit or a symbol: "PRIMARY_KEY=id", "KEY: acme-prod", "TOKEN: none" are preserved.
  {
    re: new RegExp(String.raw`(^|[^A-Za-z0-9_])(${ENV_SECRET_NAME})(\s*=\s*|:[ \t]+)${PLACEHOLDER}("[^"\n]+"|'[^'\n]+'|[^\s'"]+)`, 'gm'),
    to: (m, pre, name, sep, value) => {
      const v = value!.replace(/^(["'])([\s\S]*)\1$/, '$2');
      const kind = secretNameKind(name!);
      if (kind === 'ambiguous' ? !secretLikeValue(v) : BARE_ENV_NAME.test(name!) && !VALUEISH_RE.test(v)) return m;
      return `${pre}${name}${sep}${REDACTED}`;
    },
  },
  // env / yaml / plain text: DOKPLOY_API_KEY=..., password: ...
  {
    re: new RegExp(String.raw`(^|[^A-Za-z0-9])(${TEXT_SECRET_NAME})(\s*[:=]\s*)(?!\[SECRET VALUE)["']?[^\s,;'"}\]]{4,}`, 'gim'),
    to: (_m, pre, name, sep) => `${pre}${name}${sep}${REDACTED}`,
  },
  // Natural language, Turkish and English: "parolası X", "wifi şifresi: X", "password is X", "api key: X",
  // "the secret is X", "passphrase X", "token: X". \b does not work with Turkish letters ("ş" is not a word
  // character); the previous character is checked with a Unicode class. İ/ı do not take part in case folding, so they are written out.
  {
    re: new RegExp(String.raw`(?<![\p{L}\p{N}_])(password|passphrase|passcode|secret|token|api[\s_-]?key|access[\s_-]?key|private[\s_-]?key|secret[\s_-]?key|client[\s_-]?secret|gizli\s+anahtar(?:[ıi])?|anahtar(?:[ıi])?|parola(?:s[ıiİ])?|[şs][iİı]fre(?:s[iİı])?)(\s*[:=]\s*|\s+(?:is\s+|was\s+|olarak\s+)?)["']?${VALUEISH}`, 'giu'),
    to: (_m, name, sep) => `${name}${sep}${REDACTED}`,
  },
  // Known token formats
  { re: /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}/g, to: () => REDACTED },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, to: () => REDACTED },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, to: () => REDACTED },
  { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, to: () => REDACTED },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, to: () => REDACTED },
  { re: /\bAIza[0-9A-Za-z_-]{30,}/g, to: () => REDACTED },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, to: () => REDACTED },
  // Appwrite API key
  { re: /\bstandard_[0-9a-f]{64,}/gi, to: () => REDACTED },
  // Webhook URLs: the path carries an id + a secret token
  { re: /\b(https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/)[^\s"'<>)]+/gi, to: (_m, base) => `${base}${REDACTED}` },
  { re: /\b(https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/)[^\s"'<>)]+/gi, to: (_m, base) => `${base}${REDACTED}` },
  // user:password inside a URL
  { re: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s/@]+@/gi, to: (_m, scheme) => `${scheme}${REDACTED}@` },
  // Unnamed random string (last resort; see looksRandomToken). '/' and '.' count as separators: paths and domain names are split.
  // A URL path segment is skipped (Google Sheets/Drive document id); query values such as ?token= are caught by the rules above.
  {
    re: /(?<![A-Za-z0-9_+-])[A-Za-z0-9_+-]{32,}={0,2}(?![A-Za-z0-9_+=-])/g,
    to: (m, at, whole) => (looksRandomToken(m.replace(/=+$/, '')) && !inUrlPath(whole!, Number(at)) ? REDACTED : m),
    anonymous: true,
  },
];

/** Whether the piece at this position is a URL path segment: '/' right before it, and "://" earlier in the same whitespace-free run */
function inUrlPath(text: string, at: number): boolean {
  if (text[at - 1] !== '/') return false;
  // Only the previous 2 KB is examined: in a long text every piece is not scanned back to the start
  const before = text.slice(Math.max(0, at - 2048), at);
  const scheme = before.lastIndexOf('://');
  return scheme >= 0 && !/[\s"'<>]/.test(before.slice(scheme));
}

/**
 * `anonymous: false`: the unnamed random string rule does not run. Memory writes use this: ids such as a Drive
 * folder or a YouTube playlist cannot be told apart from a key and must not block saving a fact.
 * Text sent to an external model always passes through all the rules (the default).
 */
export function redactSecrets(raw: string, opts: { anonymous?: boolean } = {}): { text: string; redacted: boolean } {
  const input = String(raw ?? '');
  let text = input;
  for (const rule of RULES) {
    if (rule.anonymous && opts.anonymous === false) continue;
    text = text.replace(rule.re, rule.to as (substring: string, ...args: string[]) => string);
  }
  return { text, redacted: text !== input };
}

export const redactText = (raw: string): string => redactSecrets(raw).text;

// ---------------------------------------------------------------------------
// Structured value masking (tool output)
// ---------------------------------------------------------------------------

/** The shortest value maskSecretFields touches: short values (e.g. "none", "Bearer") stay as information */
export const MASK_MIN_LENGTH = 16;

/** Whether the 16+ character value of a field (or name/value pair) whose name denotes a secret is masked */
function secretByName(name: string, v: string): boolean {
  if (v.length < MASK_MIN_LENGTH || v.startsWith(REDACTED)) return false;
  const kind = secretNameKind(name);
  return kind === 'strong' || (kind === 'ambiguous' && secretLikeValue(v));
}

/**
 * The field that carries the value in a name/value pair: Appwrite variable {key, value}, settings list {name, value}.
 * Only `value`: a memory entry {key: 'cloudflare-api-token', text: '…is kept in the Vault'} is not a secret, it is location information.
 */
const PAIR_VALUE_FIELD = 'value';
/** Env assignment at the start of a line: an env block pasted from a deploy panel ("DB_PASSWORD=…\nJWT_SECRET=…") */
const ENV_LINE = /^(?:export\s+)?[A-Z][A-Z0-9_]*\s*=/m;

/**
 * A string that looks like an env block is cleaned with the named-secret rules (a short DB_PASS=x too); other
 * strings are left alone. The unnamed random string rule does not run: in env a secret comes with its name, and
 * ids in a document body must not be hidden unnecessarily.
 */
function maskEnvBlob(v: string): string {
  return ENV_LINE.test(v) ? redactSecrets(v, { anonymous: false }).text : v;
}

/**
 * In a JSON value, replaces the 16+ character string values of fields with secret names (password, apiKey,
 * accessToken, clientSecret, privateKeyPem, X-Api-Key, key/anahtar …) with REDACTED. It does not modify the
 * input, it returns a new value; it stops at a circular reference.
 * With ambiguous names (key, anahtar, memoryKey) the value is masked only if it looks like a secret.
 * In a name/value pair ({key: 'DB_PASSWORD', value: '…'}) the name is read from the `key`/`name` field;
 * strings that hold an env block ("DB_PASSWORD=…\nJWT_SECRET=…") are cleaned with the env rules.
 *
 * Where it is called: SkillRunner.run (skills/runner.ts) applies maskSecretFieldsInText to every tool output;
 * MCP, brain_route, the panel "try" endpoint and the memory probe all go through the same path. It is NOT
 * applied to Vault tools: the job of vault_reveal is to show the value.
 */
export function maskSecretFields<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (typeof value === 'string') return maskEnvBlob(value) as T;
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    return value.map((v) => maskSecretFields(v, seen)) as unknown as T;
  }
  // Only plain objects are traversed (Date, Buffer, Map stay as they are)
  const proto = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (value && typeof value === 'object' && (proto === Object.prototype || proto === null)) {
    if (seen.has(value)) return value;
    seen.add(value);
    const obj = value as Record<string, unknown>;
    const pairName = typeof obj.key === 'string' ? obj.key : typeof obj.name === 'string' ? obj.name : null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && (secretByName(k, v) || (pairName !== null && k === PAIR_VALUE_FIELD && secretByName(pairName, v)))) out[k] = REDACTED;
      else out[k] = maskSecretFields(v, seen);
    }
    return out as T;
  }
  return value;
}

/** "name": "value" pair; an unclosed value at the end of a truncated text also matches (including a trailing half escape) */
const TEXT_JSON_PAIR = /("([^"\\\n]{1,80})"\s*:\s*")((?:[^"\\\n]|\\.)*)("|\\?$)/gm;
/** Adjacent name and value fields: "key": "DB_PASSWORD", "value": "…" */
const TEXT_JSON_KV = /("(?:key|name)"\s*:\s*"([^"\\\n]{1,80})"\s*,\s*"value"\s*:\s*")((?:[^"\\\n]|\\.)*)("|\\?$)/gm;

/**
 * JSON that cannot be parsed (mostly truncated at the output limit): fields are masked pair by pair.
 * Since the real length of a truncated value is unknown, a strong name is hidden even if the value is short.
 */
function maskSecretPairsInText(text: string): string {
  const one = (m: string, head: string, name: string, raw: string, end: string): string => {
    const close = end === '"' ? '"' : '';
    let value = raw;
    let decoded = false;
    try {
      value = JSON.parse(`"${raw}"`) as string;
      decoded = true;
    } catch {
      /* half escape: raw text */
    }
    if (value.startsWith(REDACTED)) return m;
    const kind = secretNameKind(name);
    const cut = end !== '"';
    if (cut ? kind === 'strong' || (kind === 'ambiguous' && secretLikeValue(value)) : secretByName(name, value)) return `${head}${REDACTED}${close}`;
    const env = maskEnvBlob(value);
    return env === value ? m : `${head}${decoded ? JSON.stringify(env).slice(1, -1) : env}${close}`;
  };
  return text.replace(TEXT_JSON_KV, one).replace(TEXT_JSON_PAIR, one);
}

/**
 * If the text is JSON, masks the secret fields and rewrites it with the same indentation. If it starts like JSON
 * but cannot be parsed (truncated at the output limit), the field pairs are masked on the text.
 * Text that does not start like JSON is left alone.
 */
export function maskSecretFieldsInText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return maskSecretPairsInText(text);
  }
  const masked = maskSecretFields(parsed);
  if (JSON.stringify(masked) === JSON.stringify(parsed)) return text;
  const indent = /^[[{]\s*\n(\s+)/.exec(trimmed)?.[1]?.length ?? 0;
  return JSON.stringify(masked, null, indent || undefined);
}

/**
 * Audit log preview. Vault tools never write a field value;
 * for other tools the arguments and the result are cleaned and truncated.
 */
export function auditPreview(skill: string, tool: string, args: unknown, result: string, limit = 1500): { argsPreview: string; resultPreview: string } {
  if (skill === 'vault') {
    const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const safe: Record<string, unknown> = {};
    for (const k of ['id', 'type', 'title', 'project', 'category', 'query', 'tag', 'favorite']) if (a[k] !== undefined) safe[k] = a[k];
    if (a.fields && typeof a.fields === 'object') safe.fieldKeys = Object.keys(a.fields as object);
    if (a.notes !== undefined) safe.notes = '(encrypted note)';
    const summary = tool === 'reveal' ? '(secret fields were revealed; values are not written to the log)' : '(Vault output is not written to the log)';
    return { argsPreview: redactText(JSON.stringify(safe)).slice(0, limit), resultPreview: summary };
  }
  let argsText: string;
  try {
    argsText = JSON.stringify(args ?? {});
  } catch {
    argsText = '(could not be serialized)';
  }
  return { argsPreview: redactText(argsText).slice(0, limit), resultPreview: redactText(result ?? '').slice(0, limit) };
}
