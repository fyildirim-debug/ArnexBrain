import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip, gunzipSync, gzipSync } from 'node:zlib';
import { config } from './config.js';
import { STREAM_IV_BYTES, STREAM_TAG_BYTES, decrypt, encrypt, streamCipher, streamDecipher } from './crypto.js';
import { factHash } from './store/heads.js';
import { BATCH, RowConflict, W, chunks, isMissingTable, type StoredRow } from './store/rows.js';
import { MEMORIES_TABLE, MEMORIES_V3_COLUMNS, V3, V3_TABLES } from './store/schema.js';
import type { AuditEntry, KnowledgeRow, MemoryRow, OAuthClient, SecretRow, SkillDef, Store, VaultRow } from './store/types.js';

/**
 * In-app local backup: ALL the data in the ArnexBrain store (memory entries, knowledge documents,
 * encrypted state rows, Vault entries, skill definitions, OAuth clients, the tail of the audit log)
 * in a single file. JSON → gzip → AES-256-GCM (key derived from ARNEX_MASTER_KEY), all streamed:
 * no single compressed or encrypted buffer is built in memory (see writeBackupFile). Vault values and
 * state rows are already encrypted; they are backed up as they are (encrypted).
 *
 * File: DATA_DIR/backups/arnex-YYYYMMDD-HHmm.json.gz.enc (UTC), 0600, written atomically via a temp file
 * + rename and verified by reading it back as a stream. Taken at startup (before the brain starts any job)
 * and every 24 hours. Retention: the two newest backups (RETENTION), plus the last one that is much
 * larger than those when the store has shrunk (see retentionPlan); only older BACKUP files that match
 * this name are deleted. Restore is not exposed to MCP: it is a command (cli/restore.ts,
 * install.sh --restore).
 *
 * The metadata of evidence (episodes) rows is always backed up; their bodies only for the last 14 days and
 * for those waiting to be processed, newest first, up to 64 MB in total. Older bodies that are left out
 * are in the database dump (logged). The JSON is not built as one huge string; it is gzipped piece by piece.
 */

export const BACKUP_FORMAT = 'arnexbrain-backup';
export const BACKUP_VERSION = 1;
const NAME = /^arnex-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})\.json\.gz\.enc$/;
const TMP = /^\.arnex-.*\.tmp$/;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Number of local backups kept: only the two newest remain (a backup can be large and older ones should not fill the disk) */
export const RETENTION = { keep: 2 } as const;
/** The last audit rows that go into the backup */
const AUDIT_TAIL = 2000;
/** Evidence bodies: how many recent days of bodies go into the backup */
export const EPISODE_BODY_DAYS = 14;
/** Total size limit of evidence bodies in the backup (sealed body length) */
export const EPISODE_BODY_BUDGET = 64 * 1024 * 1024;

export interface EpisodeBodyReport {
  /** evidence rows whose body is in the backup */
  included: number;
  /** evidence rows whose body is not in the backup (old or over the limit): metadata is in the backup, the body is in the database dump */
  omitted: number;
  /** total length of the bodies in the backup */
  bytes: number;
  days: number;
  budget: number;
}

export interface BackupData {
  format: typeof BACKUP_FORMAT;
  version: number;
  createdAt: string;
  store: string;
  counts: Record<string, number>;
  memories: MemoryRow[];
  knowledge: KnowledgeRow[];
  vault: VaultRow[];
  skillDefs: SkillDef[];
  secrets: SecretRow[];
  clients: OAuthClient[];
  audit: AuditEntry[];
  /**
   * Storage v3 tables (extra field; an older version ignores it and still reads the backup). Absent from
   * a backup taken before the schema was set up.
   */
  tables?: Record<string, StoredRow[]>;
  /**
   * memories.versionId / contentHash: kept outside the `memories` array so that restoring
   * into the old schema does not fail with an unknown-column error.
   */
  memoryHeads?: Record<string, { versionId: string | null; contentHash: string | null }>;
  /** Evidence bodies summary (extra field): rows whose body was left out carry `$bodyOmitted` */
  episodeBodies?: EpisodeBodyReport;
}

export interface BackupFile {
  name: string;
  size: number;
  /** Time in the file name (UTC, minute) */
  at: string;
  /** Row counts from the head of the file, when they were read (see readBackupCounts) */
  counts?: Record<string, number> | null;
}

export const backupDir = (): string => path.join(config.dataDir, 'backups');

/** File name → time; null if it is not a backup name */
export function backupTime(name: string): string | null {
  const m = NAME.exec(name);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00.000Z` : null;
}

export function backupName(at: Date): string {
  const iso = at.toISOString();
  return `arnex-${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}.json.gz.enc`;
}

export interface ExportOptions {
  /** day window for evidence bodies (default 14) */
  bodyDays?: number;
  /** total size limit of evidence bodies (default 64 MB) */
  bodyBudget?: number;
}

/**
 * Evidence rows: metadata (without body) always; the body only for the last `bodyDays` days and for
 * those waiting to be processed (state new: journal, memory_process), newest first, up to `bodyBudget`.
 * A row whose body is not taken carries `$bodyOmitted: true` (on restore it is not a column and is dropped).
 */
async function exportEpisodes(store: Store, now: Date, opts: ExportOptions): Promise<{ rows: StoredRow[]; report: EpisodeBodyReport }> {
  const days = opts.bodyDays ?? EPISODE_BODY_DAYS;
  const budget = opts.bodyBudget ?? EPISODE_BODY_BUDGET;
  const spec = V3_TABLES.find((t) => t.id === V3.episodes)!;
  const rows: StoredRow[] = [];
  await store.rows.scan(V3.episodes, { limit: 100, select: spec.columns.map((c) => c.key).filter((k) => k !== 'body') }, (page) => { rows.push(...page); });
  const cutoff = now.getTime() - days * DAY;
  const pendingParents = new Set(rows.filter((r) => r.state === 'new').map((r) => r.$id));
  // Candidate bodies, newest first; estimate: sealed body ≈ plain size × 1.4 (base64 overhead on incompressible data)
  const want: string[] = [];
  let estimate = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    const recent = (Date.parse(String(r.recordedAt ?? r.$createdAt)) || 0) >= cutoff;
    const pending = r.state === 'new' || (!!r.parentId && pendingParents.has(String(r.parentId)));
    if (!recent && !pending) continue;
    const est = Math.ceil(Number(r.size ?? 0) * 1.4) + 64;
    if (estimate + est > budget) continue;
    estimate += est;
    want.push(r.$id);
  }
  const bodies = new Map<string, string>();
  let bytes = 0;
  for (const batch of chunks(want, 100)) {
    for (const r of await store.rows.list(V3.episodes, { where: [W.eq('$id', ...batch)], limit: 100, select: ['body'] })) {
      const body = typeof r.body === 'string' ? r.body : null;
      if (body === null) continue;
      if (bytes + body.length > budget) continue;
      bytes += body.length;
      bodies.set(r.$id, body);
    }
  }
  let omitted = 0;
  const out = rows.map((r) => {
    const body = bodies.get(r.$id);
    if (body !== undefined) return { ...r, body };
    if (Number(r.size ?? 0) > 0) {
      omitted++;
      return { ...r, $bodyOmitted: true };
    }
    return { ...r, body: null };
  });
  return { rows: out, report: { included: bodies.size, omitted, bytes, days, budget } };
}

/** Reads the v3 tables page by page; a missing table (before the schema is set up) is skipped */
async function exportTables(store: Store, now: Date, opts: ExportOptions): Promise<{ tables: Record<string, StoredRow[]>; bodies: EpisodeBodyReport | null }> {
  const out: Record<string, StoredRow[]> = {};
  let bodies: EpisodeBodyReport | null = null;
  for (const spec of V3_TABLES) {
    try {
      if (spec.id === V3.episodes) {
        const ep = await exportEpisodes(store, now, opts);
        out[spec.id] = ep.rows;
        bodies = ep.report;
        continue;
      }
      const rows: StoredRow[] = [];
      await store.rows.scan(spec.id, { limit: 100 }, (page) => { rows.push(...page); });
      out[spec.id] = rows;
    } catch (err) {
      if (isMissingTable(err)) continue;
      throw err;
    }
  }
  return { tables: out, bodies };
}

/** Collects all the data in the store through the existing list methods (no value conversion; encrypted data stays encrypted) */
export async function exportStore(store: Store, now = new Date(), opts: ExportOptions = {}): Promise<BackupData> {
  const [rawMemories, knowledge, vault, skillDefs, secrets, clients, audit] = await Promise.all([
    store.listMemories(), store.listKnowledge(), store.listVaultRows(), store.listSkillDefs(), store.listSecrets(), store.listClients(), store.listAudit(AUDIT_TAIL),
  ]);
  const heads: NonNullable<BackupData['memoryHeads']> = {};
  const memories = rawMemories.map((r) => {
    const { versionId, contentHash, stamp: _stamp, ...plain } = r;
    if (versionId || contentHash) heads[r.id] = { versionId: versionId ?? null, contentHash: contentHash ?? null };
    return plain as MemoryRow;
  });
  const { tables, bodies } = await exportTables(store, now, opts);
  const counts: Record<string, number> = { memories: memories.length, knowledge: knowledge.length, vault: vault.length, skillDefs: skillDefs.length, secrets: secrets.length, clients: clients.length, audit: audit.length };
  for (const [name, rows] of Object.entries(tables)) counts[`tables.${name}`] = rows.length;
  if (bodies) counts['tables.episodes.bodies'] = bodies.included;
  return {
    format: BACKUP_FORMAT, version: BACKUP_VERSION, createdAt: now.toISOString(), store: 'sqlite',
    counts, memories, knowledge, vault, skillDefs, secrets, clients, audit,
    ...(Object.keys(tables).length ? { tables } : {}),
    ...(Object.keys(heads).length ? { memoryHeads: heads } : {}),
    ...(bodies ? { episodeBodies: bodies } : {}),
  };
}

/** OLD single-string format: JSON → gzip → AES-256-GCM (crypto.encrypt). Only for small data and compatibility with old files; backup files are written with writeBackupFile */
export function encodeBackup(data: BackupData): string {
  return encrypt(gzipSync(JSON.stringify(data)).toString('base64'));
}

/** Produces the same text as JSON.stringify(data) piece by piece (large arrays row by row) */
function* jsonParts(data: BackupData): Generator<string> {
  const array = function* (rows: unknown[]): Generator<string> {
    yield '[';
    // Rows are stringified one by one; they go to gzip in chunks of ~256 KB
    let buf = '';
    for (let i = 0; i < rows.length; i++) {
      buf += (i ? ',' : '') + (JSON.stringify(rows[i]) ?? 'null');
      if (buf.length >= 256 * 1024) {
        yield buf;
        buf = '';
      }
    }
    if (buf) yield buf;
    yield ']';
  };
  yield '{';
  let first = true;
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    yield `${first ? '' : ','}${JSON.stringify(key)}:`;
    first = false;
    if (Array.isArray(value)) yield* array(value);
    else if (key === 'tables' && value && typeof value === 'object') {
      yield '{';
      let firstTable = true;
      for (const [table, rows] of Object.entries(value as Record<string, unknown[]>)) {
        yield `${firstTable ? '' : ','}${JSON.stringify(table)}:`;
        firstTable = false;
        yield* array(rows);
      }
      yield '}';
    } else yield JSON.stringify(value);
  }
  yield '}';
}

/**
 * Backup file format v2 (stream): `axb2\n` | IV (12 bytes) | encrypted gzip stream | GCM tag (16 bytes).
 * JSON pieces flow into gzip, from there into AES-256-GCM, from there into the file: no single compressed
 * or encrypted buffer is built in memory. The old format (`v1.<iv>.<tag>.<base64url>` single string) can still be read.
 */
const MAGIC = Buffer.from('axb2\n', 'ascii');
const HEADER_BYTES = MAGIC.length + STREAM_IV_BYTES;
/** Chunk size going into the stream (bytes) */
const CHUNK = 1 << 20;

/** Sink that writes to `handle` in order (the file is not closed: the tag and fsync are left to the caller) */
const fileSink = (handle: fs.FileHandle): Writable =>
  new Writable({ write: (chunk: Buffer, _enc, cb) => { handle.write(chunk).then(() => cb(), cb); } });

/**
 * Writes the backup to `file` in v2 format (0600, fsync). `sha256` and `plainBytes` refer to the uncompressed JSON:
 * the written file is verified against them when it is read back.
 */
export async function writeBackupFile(data: BackupData, file: string): Promise<{ sha256: string; plainBytes: number; size: number }> {
  const hash = createHash('sha256');
  let plainBytes = 0;
  // The piece is converted to bytes first and then split: splitting a string by character count can cut a surrogate pair (emoji) in half
  const parts = function* (): Generator<Buffer> {
    for (const part of jsonParts(data)) {
      const bytes = Buffer.from(part, 'utf8');
      for (let i = 0; i < bytes.length; i += CHUNK) {
        const slice = bytes.subarray(i, i + CHUNK);
        hash.update(slice);
        plainBytes += slice.length;
        yield slice;
      }
    }
  };
  const { iv, cipher } = streamCipher(MAGIC);
  const handle = await fs.open(file, 'w', 0o600);
  try {
    await handle.write(Buffer.concat([MAGIC, iv]));
    await pipeline(Readable.from(parts(), { objectMode: false }), createGzip(), cipher, fileSink(handle));
    await handle.write(cipher.getAuthTag());
    await handle.sync();
    return { sha256: hash.digest('hex'), plainBytes, size: (await handle.stat()).size };
  } finally {
    await handle.close();
  }
}

/**
 * Feeds the uncompressed JSON of a backup file to `onChunk` piece by piece (v2: streamed; old format:
 * the file is loaded into memory). It returns only after the cipher tag and the gzip end are verified: the caller
 * must not rely on the chunks it received BEFORE the return (a file whose tag does not match fails at the end).
 */
export async function scanBackupFile(file: string, onChunk: (chunk: Buffer) => void): Promise<void> {
  const sink = () => new Writable({ write: (chunk: Buffer, _enc, cb) => { try { onChunk(chunk); cb(); } catch (err) { cb(err as Error); } } });
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const head = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await handle.read(head, 0, HEADER_BYTES, 0);
    if (bytesRead < MAGIC.length || !head.subarray(0, MAGIC.length).equals(MAGIC)) {
      // Old format: single string (v1.…); decrypted and then streamed through gunzip
      const packed = Buffer.from(decrypt((await handle.readFile('utf8')).trim()), 'base64');
      await pipeline(Readable.from([packed], { objectMode: false }), createGunzip(), sink());
      return;
    }
    if (size < HEADER_BYTES + STREAM_TAG_BYTES + 1) throw new Error('Backup file is incomplete (header or tag missing)');
    const tag = Buffer.alloc(STREAM_TAG_BYTES);
    await handle.read(tag, 0, STREAM_TAG_BYTES, size - STREAM_TAG_BYTES);
    const decipher = streamDecipher(head.subarray(MAGIC.length), tag, MAGIC);
    const body = handle.createReadStream({ start: HEADER_BYTES, end: size - STREAM_TAG_BYTES - 1, autoClose: false, highWaterMark: CHUNK });
    await pipeline(body, decipher, createGunzip(), sink());
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Uncompressed JSON of a backup file (tag verified) */
export async function readBackupPlain(file: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await scanBackupFile(file, (c) => chunks.push(c));
  return Buffer.concat(chunks);
}

class StopReading extends Error {}

/**
 * Row counts of a backup, read from the head of the file: `counts` is written before the rows, so only
 * the first piece is decrypted and unpacked. The cipher tag is not verified (reading stops early); this is
 * for comparing backups with each other, not for trusting their content. null if they cannot be read.
 */
export async function readBackupCounts(file: string): Promise<Record<string, number> | null> {
  let head = '';
  let found: Record<string, number> | null = null;
  try {
    await scanBackupFile(file, (chunk) => {
      head += chunk.toString('latin1');
      const m = /"counts":(\{[^{}]*\})/.exec(head);
      if (m) found = JSON.parse(m[1]!) as Record<string, number>;
      if (m || head.length > 256 * 1024) throw new StopReading();
    });
  } catch (err) {
    if (!(err instanceof StopReading)) return null;
  }
  return found;
}

const WS = new Set([0x20, 0x0a, 0x0d, 0x09]);
/**
 * Parses the backup JSON without building one huge string: top-level arrays (and the arrays under `tables`) are
 * parsed element by element. JSON.parse(buffer.toString()) hits Node's ~512 MB string limit; as the backup
 * grew, restoring would have silently become impossible at that limit. Structural characters are ASCII,
 * so scanning over bytes is safe (the bytes of multi-byte UTF-8 characters are ≥ 0x80).
 */
export function parseBackupJson(buf: Buffer): BackupData {
  let i = 0;
  const fail = (what: string): never => { throw new Error(`Backup JSON is corrupt: ${what} (position ${i})`); };
  const ws = () => { while (i < buf.length && WS.has(buf[i]!)) i++; };
  const expect = (ch: string) => { ws(); if (buf[i] !== ch.charCodeAt(0)) fail(`expected '${ch}'`); i++; };
  /** position where the value at i ends (aware of strings and nesting) */
  const skip = (): number => {
    ws();
    const start = i;
    let depth = 0;
    for (; i < buf.length; i++) {
      const c = buf[i]!;
      if (c === 0x22) {
        for (i++; i < buf.length && buf[i] !== 0x22; i++) if (buf[i] === 0x5c) i++;
        if (i >= buf.length) fail('unterminated string');
        if (!depth) { i++; break; }
      } else if (c === 0x7b || c === 0x5b) depth++;
      else if (c === 0x7d || c === 0x5d) {
        if (!depth) break;
        if (!--depth) { i++; break; }
      } else if (!depth && (c === 0x2c || WS.has(c))) break;
    }
    if (depth || i === start) fail('missing value');
    return start;
  };
  const value = (): unknown => { const start = skip(); return JSON.parse(buf.toString('utf8', start, i)); };
  const array = (): unknown[] => {
    expect('[');
    const out: unknown[] = [];
    ws();
    if (buf[i] === 0x5d) { i++; return out; }
    for (;;) {
      out.push(value());
      ws();
      if (buf[i] === 0x2c) { i++; continue; }
      if (buf[i] === 0x5d) { i++; return out; }
      fail("expected ',' or ']'");
    }
  };
  /** Object: reads the value for each field with `read(key)` */
  const object = (read: (key: string) => unknown): Record<string, unknown> => {
    expect('{');
    const out: Record<string, unknown> = {};
    ws();
    if (buf[i] === 0x7d) { i++; return out; }
    for (;;) {
      ws();
      if (buf[i] !== 0x22) fail('expected a field name');
      const key = value() as string;
      expect(':');
      out[key] = read(key);
      ws();
      if (buf[i] === 0x2c) { i++; continue; }
      if (buf[i] === 0x7d) { i++; return out; }
      fail("expected ',' or '}'");
    }
  };
  const next = () => { ws(); return buf[i]; };
  const data = object((key) => {
    if (next() === 0x5b) return array();
    if (key === 'tables' && next() === 0x7b) return object(() => (next() === 0x5b ? array() : value()));
    return value();
  }) as unknown as BackupData;
  ws();
  if (i !== buf.length) fail('extra data after the object');
  if (data?.format !== BACKUP_FORMAT || typeof data.version !== 'number' || data.version > BACKUP_VERSION) throw new Error('Backup format not recognized');
  return data;
}

/** Decodes the old single-string format (encodeBackup output) */
export function decodeBackup(raw: string): BackupData {
  return parseBackupJson(gunzipSync(Buffer.from(decrypt(raw.trim()), 'base64')));
}

/** Reads a backup file (v2 or old format) */
export async function readBackup(file: string): Promise<BackupData> {
  return parseBackupJson(await readBackupPlain(file));
}

/**
 * Writes the backup: temp file (0600) → fsync → rename. Before renaming, the file is read back as
 * a stream: the cipher tag is verified, gzip is unpacked and the content digest is compared with that of the
 * written JSON; a corrupt backup never becomes the latest backup.
 */
export async function writeBackup(store: Store, dir = backupDir(), now = new Date(), opts: ExportOptions = {}): Promise<BackupFile & { counts: Record<string, number>; episodeBodies: EpisodeBodyReport | null; plainBytes: number }> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const data = await exportStore(store, now, opts);
  const name = backupName(now);
  const tmp = path.join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  try {
    const written = await writeBackupFile(data, tmp);
    await fs.chmod(tmp, 0o600);
    const check = createHash('sha256');
    let readBytes = 0;
    await scanBackupFile(tmp, (c) => { check.update(c); readBytes += c.length; });
    if (readBytes !== written.plainBytes || check.digest('hex') !== written.sha256) throw new Error('Backup content digest did not match when read back');
    // Names carry the minute: a restart loop on a lost store would otherwise write an empty backup over a good one
    const target = path.join(dir, name);
    const existing = await fs.stat(target).catch(() => null);
    if (existing?.isFile() && shrank({ size: written.size, counts: data.counts }, { size: existing.size, counts: await readBackupCounts(target) })) {
      throw new Error(`not written: ${name} from the same minute holds much more; the store may have lost data`);
    }
    await fs.rename(tmp, path.join(dir, name));
    return { name, size: written.size, at: backupTime(name)!, counts: data.counts, episodeBodies: data.episodeBodies ?? null, plainBytes: written.plainBytes };
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** Backups in the directory, newest first (files that do not match the backup name are not listed) */
export async function listBackups(dir = backupDir()): Promise<BackupFile[]> {
  const names = await fs.readdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [] as string[];
    throw err;
  });
  const out: BackupFile[] = [];
  for (const name of names) {
    const at = backupTime(name);
    if (!at) continue;
    const st = await fs.stat(path.join(dir, name)).catch(() => null);
    if (st?.isFile()) out.push({ name, size: st.size, at });
  }
  return out.sort((a, b) => b.at.localeCompare(a.at) || b.name.localeCompare(a.name));
}

/** How long an older backup that holds much more than the newest ones is held back from deletion */
export const GUARD_DAYS = 30;

/** What the owner put in: entries, documents and vault records */
const ownRows = (c: Record<string, number>): number => (c.memories ?? 0) + (c.knowledge ?? 0) + (c.vault ?? 0);

/**
 * Whether the store behind `newer` looks as if it lost its data compared with `older`: less than half
 * the rows, or no memory entries / vault records where there were some. Without row counts (a file
 * that could not be read, the old format) the file size decides.
 */
export function shrank(newer: Pick<BackupFile, 'size' | 'counts'>, older: Pick<BackupFile, 'size' | 'counts'>): boolean {
  const n = newer.counts, o = older.counts;
  if (!n || !o) return newer.size * 2 < older.size;
  return ownRows(n) * 2 < ownRows(o) || (!n.memories && !!o.memories) || (!n.vault && !!o.vault);
}

/**
 * Retention plan: the newest `RETENTION.keep` (2) backups stay; the rest go on the delete list.
 * A backup is put in place only after it has been written and verified by reading it back, so the
 * remaining files are always backups that can be opened.
 * One exception protects against a lost or emptied store: the server starts on the empty store and
 * writes backups of it, which would push the good ones out after two runs. The newest older backup
 * against which both kept ones have shrunk (see `shrank`) is therefore kept as well (`guarded`), for
 * `GUARD_DAYS` days.
 */
export function retentionPlan(files: BackupFile[], now = Date.now()): { keep: string[]; remove: string[]; guarded: string | null } {
  const sorted = [...files].sort((a, b) => b.at.localeCompare(a.at) || b.name.localeCompare(a.name));
  const newest = sorted.slice(0, RETENTION.keep);
  const rest = sorted.slice(RETENTION.keep);
  const guard = rest.find((f) => now - Date.parse(f.at) < GUARD_DAYS * DAY && newest.every((k) => shrank(k, f))) ?? null;
  return {
    keep: [...newest, ...(guard ? [guard] : [])].map((f) => f.name),
    remove: rest.filter((f) => f !== guard).map((f) => f.name),
    guarded: guard?.name ?? null,
  };
}

/** The backups with their row counts read from each file (a handful of files: the newest two and what is about to go) */
async function listBackupsWithCounts(dir: string): Promise<BackupFile[]> {
  const files = await listBackups(dir);
  if (files.length <= RETENTION.keep) return files;
  return Promise.all(files.map(async (f) => ({ ...f, counts: await readBackupCounts(path.join(dir, f.name)) })));
}

/**
 * The backup a restore should start from: the newest one, unless an older backup is being held back
 * because the newest ones are of a store that lost its data (`guarded`); then that one.
 */
export async function suggestedBackup(dir = backupDir(), now = Date.now()): Promise<{ file: BackupFile; guarded: boolean } | null> {
  const files = await listBackupsWithCounts(dir);
  if (!files.length) return null;
  const guarded = retentionPlan(files, now).guarded;
  const file = files.find((f) => f.name === guarded) ?? files[0]!;
  return { file, guarded: file.name === guarded };
}

/** Deletes old BACKUP files outside retention and half-written temp files older than an hour */
export async function pruneBackups(dir = backupDir(), now = Date.now()): Promise<string[]> {
  const plan = retentionPlan(await listBackupsWithCounts(dir), now);
  const removed: string[] = [];
  for (const name of plan.remove) {
    if (!NAME.test(name)) continue;
    await fs.rm(path.join(dir, name), { force: true });
    removed.push(name);
  }
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    if (!TMP.test(name)) continue;
    const st = await fs.stat(path.join(dir, name)).catch(() => null);
    if (st && now - st.mtimeMs > HOUR) await fs.rm(path.join(dir, name), { force: true }).catch(() => undefined);
  }
  return removed;
}

export type RestoreReport = Record<'memories' | 'knowledge' | 'vault' | 'skillDefs' | 'secrets' | 'clients' | 'audit', { restored: number; skipped: number }> & {
  /** v3 tables: only missing rows are added (an existing id is skipped); `bodiesMissing`: evidence added without a body */
  tables?: { restored: number; skipped: number; bodiesMissing?: number };
  /** number of heads whose memories.versionId was re-linked (those whose content digest matches) */
  heads?: { restored: number; skipped: number };
};

/**
 * Restores a backup into a store (from the restore command only; there is no MCP tool). By default an existing
 * row is not overwritten and only missing ones are added; if `overwrite` is given explicitly, the version
 * in the backup is written. Audit rows are deduplicated by content fingerprint, not by id: a row
 * written without an id gets a new one, so comparing ids would duplicate rows on a repeated restore.
 */
export async function restoreBackup(store: Store, data: BackupData, opts: { overwrite?: boolean } = {}): Promise<RestoreReport> {
  if (data?.format !== BACKUP_FORMAT) throw new Error('Backup format not recognized');
  const report = {} as RestoreReport;
  const put = async <T>(name: keyof RestoreReport, rows: T[] | undefined, exists: (row: T) => Promise<unknown>, write: (row: T) => Promise<void>) => {
    const r = { restored: 0, skipped: 0 };
    for (const row of rows ?? []) {
      if (!opts.overwrite && (await exists(row))) { r.skipped++; continue; }
      await write(row);
      r.restored++;
    }
    report[name] = r;
  };
  await put('memories', data.memories, (r) => store.getMemory(r.id), (r) => store.putMemory(r));
  await put('knowledge', data.knowledge, (r) => store.getKnowledge(r.slug), (r) => store.putKnowledge(r));
  await put('vault', data.vault, (r) => store.getVaultRow(r.id), (r) => store.putVaultRow(r));
  await put('skillDefs', data.skillDefs, (r) => store.getSkillDef(r.name), (r) => store.putSkillDef(r));
  await put('secrets', data.secrets, (r) => store.getSecret(r.skill, r.key), (r) => store.putSecret(r.skill, r.key, r.value));
  await put('clients', data.clients, (r) => store.getClient(r.clientId), (r) => store.putClient(r));
  // The audit log is append-only (overwrite is meaningless here): skipped if the same trace already exists.
  // Listed newest first; added oldest to newest so the order is preserved.
  const seen = new Set((await store.listAudit(AUDIT_TAIL * 2)).map(auditFingerprint));
  const audit = { restored: 0, skipped: 0 };
  for (const a of [...(data.audit ?? [])].reverse()) {
    const fp = auditFingerprint(a);
    if (seen.has(fp)) {
      audit.skipped++;
      continue;
    }
    await store.addAudit(a);
    seen.add(fp);
    audit.restored++;
  }
  report.audit = audit;
  if (data.tables && Object.keys(data.tables).length) {
    report.tables = await restoreTables(store, data.tables);
    report.heads = await restoreHeads(store, data.memoryHeads ?? {});
  }
  return report;
}

/** System columns ($sequence, $createdAt, $updatedAt) are reassigned in the target; $id is kept */
const rowData = (r: StoredRow): Record<string, unknown> & { $id: string } => {
  const out: Record<string, unknown> & { $id: string } = { $id: r.$id };
  for (const [k, v] of Object.entries(r)) if (!k.startsWith('$')) out[k] = v;
  return out;
};

/**
 * Table rows are only created: an existing id is skipped, no row is overwritten.
 * Evidence whose body was not backed up (`$bodyOmitted`) is added with its metadata (the chain stays intact)
 * but without a body; the body is in the database dump.
 */
async function restoreTables(store: Store, tables: Record<string, StoredRow[]>): Promise<{ restored: number; skipped: number; bodiesMissing: number }> {
  const r = { restored: 0, skipped: 0, bodiesMissing: 0 };
  const schema = await store.rows.ensureSchema(V3_TABLES, [{ table: MEMORIES_TABLE, columns: MEMORIES_V3_COLUMNS }]);
  if (!schema.ok) {
    console.error(`[backup] v3 tables could not be restored: schema is not ready (${schema.error ?? 'drift'})`);
    for (const rows of Object.values(tables)) r.skipped += rows.length;
    return r;
  }
  for (const [table, rows] of Object.entries(tables)) {
    if (!V3_TABLES.some((t) => t.id === table)) continue;
    for (const source of chunks(rows, BATCH)) {
      const batch = source.map(rowData);
      const omitted = new Set(source.filter((row) => row.$bodyOmitted === true).map((row) => row.$id));
      try {
        await store.rows.createMany(table, batch);
        r.restored += batch.length;
        r.bodiesMissing += omitted.size;
        continue;
      } catch (err) {
        if (!(err instanceof RowConflict)) throw err;
      }
      for (const row of batch) {
        const { $id, ...data } = row;
        try {
          await store.rows.create(table, $id, data);
          r.restored++;
          if (omitted.has($id)) r.bodiesMissing++;
        } catch (err) {
          if (!(err instanceof RowConflict)) throw err;
          r.skipped++;
        }
      }
    }
  }
  if (r.bodiesMissing) console.warn(`[backup] ${r.bodiesMissing} evidence rows were restored without a body (only their metadata was in the backup): older bodies come from a backup of the store itself (the data volume or the database)`);
  return r;
}

/** The head pointer is re-linked only if the row content matches the digest in the backup */
async function restoreHeads(store: Store, heads: NonNullable<BackupData['memoryHeads']>): Promise<{ restored: number; skipped: number }> {
  const r = { restored: 0, skipped: 0 };
  for (const [id, head] of Object.entries(heads)) {
    const row = await store.getMemory(id);
    if (!row || !head.versionId || !head.contentHash || row.versionId === head.versionId || factHash(row) !== head.contentHash || !row.stamp) {
      r.skipped++;
      continue;
    }
    try {
      await store.updateMemoryIf({ ...row, versionId: head.versionId, contentHash: head.contentHash }, row.stamp);
      r.restored++;
    } catch (err) {
      if (!(err instanceof RowConflict)) throw err;
      r.skipped++;
    }
  }
  return r;
}

/** Id-independent fingerprint of an audit row: the same call restored twice gives the same fingerprint */
function auditFingerprint(a: AuditEntry): string {
  return JSON.stringify([a.ts, a.skill, a.tool, a.clientId, a.argsPreview]);
}

/** Last failed attempt per directory (for the panel and the MCP instructions; cleared by a successful backup) */
const failures = new Map<string, { at: string; message: string }>();

export interface BackupStatus {
  dir: string;
  files: BackupFile[];
  last: BackupFile | null;
  ageHours: number | null;
  lastFailure: { at: string; message: string } | null;
  retention: typeof RETENTION;
}

export async function backupStatus(dir = backupDir(), now = Date.now()): Promise<BackupStatus> {
  const files = await listBackups(dir).catch(() => [] as BackupFile[]);
  const last = files[0] ?? null;
  const failure = failures.get(path.resolve(dir)) ?? null;
  return { dir, files, last, ageHours: last ? Math.max(0, Math.floor((now - Date.parse(last.at)) / HOUR)) : null, lastFailure: failure, retention: RETENTION };
}

/** "last local backup: N hours ago" (or "none"); a warning if the last attempt failed or the backup is old */
export async function backupLine(dir = backupDir(), now = Date.now()): Promise<string> {
  const s = await backupStatus(dir, now);
  const age = s.ageHours === null ? 'last local backup: none' : `last local backup: ${s.ageHours} hours ago`;
  const warn = s.lastFailure ? ` — WARNING: last backup attempt failed (${s.lastFailure.message.slice(0, 120)})` : s.ageHours !== null && s.ageHours > 36 ? ' — WARNING: daily backup is overdue' : '';
  return age + warn;
}

/**
 * Scheduler: a startup backup and one every 24 hours. A failed backup does not stop the server; it is
 * written loudly to the server log and shows up in the panel/MCP status.
 */
export class BackupService {
  private running: Promise<BackupFile | null> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  /** After a backup (successful or not): the storage v3 daily integrity job and the migration gate */
  afterRun: ((file: BackupFile | null, reason: string) => Promise<void>) | null = null;

  constructor(private readonly store: Store, readonly dir = backupDir()) {}

  /** Whether a backup is running right now (memory peaks; heavy side jobs wait for it) */
  get busy(): boolean {
    return this.running !== null;
  }

  run(reason: string): Promise<BackupFile | null> {
    this.running ??= (async () => {
      const started = Date.now();
      try {
        const file = await writeBackup(this.store, this.dir);
        failures.delete(path.resolve(this.dir));
        const removed = await pruneBackups(this.dir).catch((err: Error) => {
          console.error(`[backup] old backups could not be cleaned up: ${err.message}`);
          return [] as string[];
        });
        const guarded = retentionPlan(await listBackupsWithCounts(this.dir).catch(() => [])).guarded;
        if (guarded) console.error(`[backup] !!! WARNING: ${guarded} is kept although it is older: it holds much more than the newest backups. If the store lost data, restore it (install.sh --restore ${guarded}); it is deleted ${GUARD_DAYS} days after it was taken.`);
        const counts = Object.entries(file.counts).map(([k, v]) => `${k} ${v}`).join(', ');
        console.log(`[backup] ${reason}: ${file.name} (${Math.round(file.size / 1024)} KB, ${Math.round(file.plainBytes / 1048576)} MB uncompressed, ${Math.round((Date.now() - started) / 1000)} s; ${counts})${removed.length ? ` · ${removed.length} old backups deleted` : ''}`);
        const b = file.episodeBodies;
        if (b?.omitted) console.log(`[backup] ${b.omitted} evidence bodies were not included in the backup (outside the last ${b.days} days and the ${Math.round(b.budget / 1024 / 1024)} MB limit; their metadata is in the backup): to keep older bodies, back up the store itself (the data volume or the database)`);
        return file;
      } catch (err) {
        const message = (err as Error)?.message ?? String(err);
        failures.set(path.resolve(this.dir), { at: new Date().toISOString(), message: message.slice(0, 300) });
        console.error(`[backup] !!! LOCAL BACKUP FAILED (${reason}): ${message}`);
        return null;
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /**
   * Writes a backup status line to the log. Since a backup is taken once a day, the "[backup]" line is
   * usually not visible in the last few hours of the log; whoever reads the log (a nightly auditor, a human)
   * sees the age of the backup from this hourly line. If there is no backup, it is overdue or the last
   * attempt failed, it is written as a warning.
   */
  async logStatus(): Promise<string> {
    const s = await this.status();
    const problem = !s.last ? 'no local backup'
      : s.lastFailure ? `last backup attempt failed (${s.lastFailure.message.slice(0, 120)})`
      : (s.ageHours ?? 0) > 36 ? 'daily backup is overdue' : '';
    const last = s.last ? `last successful local backup ${s.ageHours} hours ago (${s.last.name}, ${Math.round(s.last.size / 1024)} KB)` : '';
    const text = `[backup] status: ${problem ? `!!! WARNING: ${problem}${last ? ' · ' : ''}` : ''}${last}`;
    (problem ? console.error : console.log)(text);
    return text;
  }

  /** A backup every 24 hours (does not keep the process alive); then the daily storage job if there is one. A status line every hour */
  start(everyMs = DAY, statusEveryMs = HOUR): void {
    if (this.timer) return;
    this.statusTimer = setInterval(() => { void this.logStatus().catch(() => undefined); }, statusEveryMs);
    this.statusTimer.unref();
    this.timer = setInterval(() => {
      void this.run('daily').then((file) => this.afterRun?.(file, 'daily')).catch((err: Error) => console.error(`[backup] post-backup job failed: ${err.message}`));
    }, everyMs);
    this.timer.unref();
  }

  status(): Promise<BackupStatus> {
    return backupStatus(this.dir);
  }

  line(): Promise<string> {
    return backupLine(this.dir);
  }
}
