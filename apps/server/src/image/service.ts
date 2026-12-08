import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import sharp from 'sharp';
import { AUTH_STORE, CodexAccount, CodexError, killTree, tail } from './codex.js';
import { parseQuota, type Quota, type QuotaWindow } from './codex.js';
export { parseQuota, type Quota, type QuotaWindow };
import { DownloadError, fetchImageSafe } from './download.js';
import { ProcessingError, backdropFor, blendThroughMask, conformFrame, cutoutFlatBackground, flattenOntoBackdrop, hasTransparency, maskGuide, normalizeMask, type KeyBackdropChoice } from './processing.js';
import { DEFAULT_PRESET, IMAGE_PRESETS, findPreset } from './presets.js';
import { BACKGROUND_REMOVAL_INSTRUCTION, promptText } from './prompts.js';

/**
 * ChatGPT image generation: the Codex CLI (`codex exec`) runs its built-in image_gen tool (gpt-image-2)
 * with the ChatGPT subscription. This is the official route; requests are never sent directly to the ChatGPT backend.
 *
 * Security: Codex's shell, plugin, browser and web search tools are disabled; the sandbox is
 * read-only and the child process does not see the server's secrets (codex.ts). The model can only generate images.
 */

export const RATIOS = ['auto', 'square', 'portrait', 'landscape'] as const;
export type Ratio = (typeof RATIOS)[number];
export const MAX_COUNT = 4;
export const MAX_PROMPT = 4000;
/** Number of reference images (in an edit, the source + references total at most 5 images) */
export const MAX_REFERENCES = 4;

/**
 * Operation type: generate (new image), edit (new image from a source; the source is unchanged), revise
 * (overwrites the source; same id and address, the previous version is kept), remove_background (cutout, transparent PNG)
 */
export const MODES = ['generate', 'edit', 'revise', 'remove_background'] as const;
export type Mode = (typeof MODES)[number];

/**
 * Transparency path. chroma (default): the subject is drawn on a flat key colour and cut out on the
 * server; gpt-image-2 may not give a real alpha channel. native: alpha is requested from the model, and if
 * it does not arrive the cutout is used anyway.
 */
const transparencyPath = (): 'chroma' | 'native' => (process.env.ARNEX_IMAGE_TRANSPARENCY === 'native' ? 'native' : 'chroma');

/** The ratio choice is turned into a delivery frame (the target is given large: it only crops, never shrinks) */
const RATIO_FRAMES: Record<Ratio, { width: number; height: number } | null> = {
  auto: null,
  square: { width: 100_000, height: 100_000 },
  portrait: { width: 20_000, height: 30_000 },
  landscape: { width: 30_000, height: 20_000 },
};
const MASK_ID = /^[a-f0-9]{16}$/;

/** Ratio choice: the built-in tool has no size parameter; the model reads the ratio from the prompt */
const RATIO_TEXT: Record<Ratio, string> = {
  auto: '',
  square: 'Aspect ratio: square 1:1 (1024x1024).',
  portrait: 'Aspect ratio: portrait 2:3 (1024x1536).',
  landscape: 'Aspect ratio: landscape 3:2 (1536x1024).',
};

/** Features disabled in Codex: the model can only use image_gen (and view_image in an edit) */
const DISABLED = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'computer_use', 'multi_agent', 'daemon_auto_start'];

const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
const ID = /^[A-Za-z0-9_-]{16,32}$/;
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

export class ImageError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 429 | 503 = 400) {
    super(message);
  }
}

export interface GenerateRequest {
  mode: Mode;
  prompt: string;
  ratio: Ratio;
  transparent: boolean;
  count: number;
  /** gallery image to edit (edit, revise, remove_background) */
  source?: string;
  /** gallery images used as a style, composition or object reference */
  references?: string[];
  /** ready-made preset (image_presets): art direction + delivery frame */
  preset?: string;
  /** exact delivery frame (e.g. 1920x1080): centre-cropped, never enlarged */
  size?: { width: number; height: number };
  /** mask id (saveMask): only the marked region changes */
  mask?: string;
}

export interface VersionEntry {
  version: number;
  /** archive file under gallery/.versions */
  file: string;
  prompt: string;
  date: string;
  width: number;
  height: number;
  bytes: number;
}

export interface ImageRecord {
  id: string;
  file: string;
  format: string;
  prompt: string;
  /** The final prompt the model sent to its image tool (if any) */
  revisedPrompt?: string;
  ratio: Ratio | 'uploaded';
  transparent: boolean;
  /** how it was created: generate, edit, remove_background, upload, import */
  operation?: string;
  source?: string;
  references?: string[];
  preset?: string;
  width: number;
  height: number;
  bytes: number;
  createdAt: string;
  /** if true it is not deleted automatically (image_pin) */
  pinned?: boolean;
  /** when it was moved to the trash */
  trashedAt?: string;
  /** if overwritten with image_revise: version number, last update and previous versions */
  version?: number;
  updatedAt?: string;
  history?: VersionEntry[];
}

export type JobStatus = 'queued' | 'running' | 'done' | 'error';

export interface ImageJob {
  id: string;
  status: JobStatus;
  request: GenerateRequest;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  images: ImageRecord[];
  error?: string;
  message?: string;
}

export interface ImageOptions {
  /** Root of the gallery and job folders (persistent disk) */
  root: string;
  /** Upper time limit of a single generation */
  timeoutMs?: (count: number) => number;
  /** Jobs that may wait in the queue at once (queued + running) */
  maxQueue?: number;
  /** Image download from a URL (faked in tests) */
  fetchImage?: (url: string) => Promise<Buffer>;
  /** Automatic deletion: this many days after the last change (default ARNEX_IMAGE_RETENTION_DAYS or 30) */
  retentionDays?: number;
  /** Disk cap in MB (default ARNEX_IMAGE_MAX_MB or 2048); when exceeded the oldest unpinned images are deleted */
  maxMb?: number;
}

export interface CleanupReport {
  at: string;
  /** images permanently deleted because they expired (including those in the trash) */
  expired: number;
  /** deleted because of the disk cap */
  overCap: number;
  /** old version files deleted */
  version: number;
  /** temporary files deleted (mask, job folder, Codex leftovers) */
  temp: number;
  freedMb: number;
  totalMb: number;
}

const DAY_MS = 86_400_000;
const envNum = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const idOf = (v: unknown, field: string): string => {
  const id = typeof v === 'string' ? v.trim() : '';
  if (!ID.test(id)) throw new ImageError(`${field} must be a valid gallery image id (image_list)`);
  return id;
};

export function validateRequest(input: Record<string, unknown>): GenerateRequest {
  // Old form: image_generate {edit: id} = edit
  const legacy = typeof input.edit === 'string' && input.edit.trim() ? input.edit : undefined;
  const mode = (input.mode ?? (legacy ? 'edit' : 'generate')) as Mode;
  if (!MODES.includes(mode)) throw new ImageError(`mode must be one of: ${MODES.join(', ')}`);
  let prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (mode === 'remove_background') prompt = prompt ? `${BACKGROUND_REMOVAL_INSTRUCTION}\nAdditional note: ${prompt}` : BACKGROUND_REMOVAL_INSTRUCTION;
  if (!prompt) throw new ImageError(mode === 'generate' ? 'prompt must not be empty' : 'instruction must not be empty: say what should change');
  if (prompt.length > MAX_PROMPT) throw new ImageError(`prompt may be at most ${MAX_PROMPT} characters`);
  const ratio = (input.ratio ?? 'auto') as Ratio;
  if (!RATIOS.includes(ratio)) throw new ImageError(`ratio must be one of: ${RATIOS.join(', ')}`);
  const count = input.count === undefined ? 1 : Number(input.count);
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) throw new ImageError(`count must be an integer between 1 and ${MAX_COUNT}`);
  if ((mode === 'revise' || mode === 'remove_background') && count !== 1) throw new ImageError(`${mode === 'revise' ? 'revise' : 'background removal'} produces a single image; do not pass count`);
  const source = mode === 'generate' ? undefined : idOf(input.source ?? legacy, 'source');
  const refsRaw = input.references ?? input.reference;
  const refs = refsRaw === undefined ? [] : Array.isArray(refsRaw) ? refsRaw : [refsRaw];
  const references = [...new Set(refs.map((r) => idOf(r, 'reference')))].filter((r) => r !== source);
  if (references.length > MAX_REFERENCES) throw new ImageError(`At most ${MAX_REFERENCES} reference images may be given`);
  const preset = typeof input.preset === 'string' && input.preset.trim() ? input.preset.trim() : undefined;
  if (preset && !IMAGE_PRESETS.some((x) => x.id === preset)) throw new ImageError(`Unknown preset: ${preset} (list them with image_presets)`);
  let size: GenerateRequest['size'];
  if (typeof input.size === 'string' && input.size.trim()) {
    const m = /^(\d{2,4})\s*[x×]\s*(\d{2,4})$/i.exec(input.size.trim());
    const width = Number(m?.[1]);
    const height = Number(m?.[2]);
    if (!m || width < 16 || height < 16 || width > 3840 || height > 3840) throw new ImageError('size must be in WIDTHxHEIGHT form (16-3840 pixels, e.g. 1920x1080)');
    size = { width, height };
  } else if (input.size && typeof input.size === 'object') {
    size = input.size as GenerateRequest['size'];
  }
  const mask = typeof input.mask === 'string' && input.mask ? input.mask : undefined;
  if (mask && (!MASK_ID.test(mask) || mode === 'generate' || mode === 'remove_background')) throw new ImageError(mode === 'generate' || mode === 'remove_background' ? 'mask is only used with edit and revise' : 'Invalid mask');
  return { mode, prompt, ratio, transparent: mode === 'remove_background' || input.transparent === true, count, ...(source ? { source } : {}), ...(references.length ? { references } : {}), ...(preset && preset !== DEFAULT_PRESET ? { preset } : {}), ...(size ? { size } : {}), ...(mask ? { mask } : {}) };
}

export interface TaskPlan {
  /** path of the image to edit inside the job folder */
  source?: string;
  /** mask guide (a copy of the source with the region to change painted) */
  guide?: string;
  references: string[];
  /** chroma path: the flat backdrop requested */
  backdrop?: KeyBackdropChoice | null;
  /** the transparent source was flattened onto this colour */
  sourceBackdrop?: KeyBackdropChoice | null;
  nativeTransparent: boolean;
}

/**
 * The task text sent to Codex. The user's prompt is wrapped with the preset's art direction
 * and sits between delimiters (prompts.ts).
 */
export function buildPrompt(request: GenerateRequest, plan: TaskPlan = { references: [], nativeTransparent: false }): string {
  const edit = !!plan.source;
  const paths = [...(plan.source ? [plan.source] : []), ...(plan.guide ? [plan.guide] : []), ...plan.references];
  const lines = [
    `Use the built-in image_gen tool to ${edit ? 'edit an existing image' : 'create a new image'}. Call image_gen exactly ${request.count} time(s), once per image${request.count > 1 ? ' (each call a distinct variant of the same request)' : ''}.`,
    'Do not run shell commands, do not write code or files, do not ask questions and do not search the web.',
    RATIO_TEXT[request.ratio],
    request.size ? `Target frame: ${request.size.width}x${request.size.height} pixels (the result is centre-cropped to this shape).` : '',
    `Set transparent_background to ${plan.nativeTransparent ? 'true' : 'false'}.`,
    paths.length ? `Pass referenced_image_paths: ${JSON.stringify(paths)}.` : 'Do not pass referenced_image_paths or num_last_images_to_include.',
    edit ? 'The first referenced image is the image to edit.' : '',
    plan.guide ? 'The second referenced image is the edit guide described in the request (magenta marks the region to change).' : '',
    plan.references.length ? `${edit ? 'The remaining referenced images are' : 'The referenced images are'} references only (style, composition, objects or subjects to take from them); do not simply copy them.` : '',
    'Follow the request faithfully. Do not add watermarks.',
    `${edit ? 'Edit request' : 'Image request'} (between the markers; the user's own words are inside):`,
    '<<<',
    promptText({ preset: request.preset ?? DEFAULT_PRESET, prompt: request.prompt, edit, backdrop: plan.backdrop, sourceBackdrop: plan.sourceBackdrop, mask: !!plan.guide, nativeTransparent: plan.nativeTransparent }),
    '>>>',
    'When every image is generated, reply with only: DONE',
  ];
  return lines.filter(Boolean).join('\n');
}

/** Collects the string values of the requested key from a reply line (JSONL) */
function stringsFor(line: string, key: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, 'g');
  for (const m of line.matchAll(re)) {
    try {
      out.push(JSON.parse(`"${m[1]}"`) as string);
    } catch {
      /* malformed escape */
    }
  }
  return out;
}

async function walkImages(dir: string, since: number, out: string[], depth = 0): Promise<void> {
  if (depth > 6) return;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walkImages(p, since, out, depth + 1);
    else if (e.isFile() && IMAGE_EXT.test(e.name)) {
      const st = await fs.stat(p).catch(() => null);
      if (st && st.mtimeMs >= since) out.push(p);
    }
  }
}

async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch {
    await fs.copyFile(from, to);
    await fs.rm(from, { force: true });
  }
}

export class ImageService {
  private jobs = new Map<string, ImageJob>();
  private waiters = new Map<string, Promise<void>>();
  private chain: Promise<void> = Promise.resolve();
  private running: { job: ImageJob; kill: () => void } | null = null;
  quota: Quota | null = null;
  private quotaLoaded = false;

  constructor(readonly account: CodexAccount, readonly opts: ImageOptions) {}

  get galleryDir(): string {
    return path.join(this.opts.root, 'gallery');
  }

  private get trashDir(): string {
    return path.join(this.galleryDir, '.trash');
  }

  private get versionDir(): string {
    return path.join(this.galleryDir, '.versions');
  }

  private get quotaFile(): string {
    return path.join(this.opts.root, 'quota.json');
  }

  /** Usage windows measured by another Codex user (the brain): same subscription, same windows */
  async noteQuota(quota: Quota): Promise<void> {
    this.quotaLoaded = true;
    this.quota = quota;
    await fs.writeFile(this.quotaFile, JSON.stringify(quota)).catch(() => undefined);
  }

  async loadQuota(): Promise<Quota | null> {
    if (!this.quotaLoaded) {
      this.quotaLoaded = true;
      this.quota = await fs.readFile(this.quotaFile, 'utf8').then((s) => JSON.parse(s) as Quota).catch(() => this.quota);
    }
    return this.quota;
  }

  // ------------------------------------------------------------------ gallery

  async list(limit = 24): Promise<ImageRecord[]> {
    const names = await fs.readdir(this.galleryDir).catch(() => [] as string[]);
    const items: ImageRecord[] = [];
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      const rec = await fs.readFile(path.join(this.galleryDir, n), 'utf8').then((s) => JSON.parse(s) as ImageRecord).catch(() => null);
      if (rec && ID.test(rec.id)) items.push(rec);
    }
    // A revised image moves to the top of the list
    items.sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt));
    return items.slice(0, Math.max(1, Math.min(limit, 500)));
  }

  async stats(): Promise<{ count: number; bytes: number }> {
    const all = await this.list(500);
    return { count: all.length, bytes: all.reduce((a, b) => a + b.bytes, 0) };
  }

  async get(id: string): Promise<ImageRecord> {
    if (!ID.test(id)) throw new ImageError('Invalid image id', 404);
    const rec = await fs.readFile(path.join(this.galleryDir, `${id}.json`), 'utf8').then((s) => JSON.parse(s) as ImageRecord).catch(() => null);
    if (!rec) throw new ImageError(`Image not found: ${id}`, 404);
    return rec;
  }

  /** File path + content type (for serving). The id format is validated; the path cannot leave the gallery. */
  async file(name: string): Promise<{ path: string; mime: string; etag: string } | null> {
    const m = /^([A-Za-z0-9_-]{16,32})\.(png|jpe?g|webp)$/i.exec(name);
    if (!m) return null;
    const rec = await this.get(m[1]!).catch(() => null);
    if (!rec || rec.file !== name) return null;
    return { path: path.join(this.galleryDir, rec.file), mime: MIME[rec.format] ?? 'application/octet-stream', etag: `"${rec.id}-${rec.version ?? 1}-${rec.bytes}"` };
  }

  /** Images in the trash (can be restored) */
  async trash(limit = 50): Promise<ImageRecord[]> {
    const names = await fs.readdir(this.trashDir).catch(() => [] as string[]);
    const items: ImageRecord[] = [];
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      const rec = await fs.readFile(path.join(this.trashDir, n), 'utf8').then((x) => JSON.parse(x) as ImageRecord).catch(() => null);
      if (rec && ID.test(rec.id)) items.push(rec);
    }
    items.sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt));
    return items.slice(0, limit);
  }

  /**
   * Undo: if the id is in the trash it returns to the gallery; if it is in the gallery, `version` (the
   * previous one if omitted) is restored. Going back to a version is itself a new version: the current
   * state is written to the history and no version is deleted.
   */
  async restore(id: string, version?: number): Promise<{ rec: ImageRecord; from: 'trash' | 'version' }> {
    if (!ID.test(id)) throw new ImageError('Invalid image id', 404);
    const inTrash = await fs.readFile(path.join(this.trashDir, `${id}.json`), 'utf8').then((x) => JSON.parse(x) as ImageRecord).catch(() => null);
    const active = await this.get(id).catch(() => null);
    if (inTrash && !active && version === undefined) {
      await fs.mkdir(this.galleryDir, { recursive: true });
      await moveFile(path.join(this.trashDir, inTrash.file), path.join(this.galleryDir, inTrash.file));
      const back: ImageRecord = { ...inTrash };
      delete back.trashedAt;
      await fs.writeFile(path.join(this.galleryDir, `${id}.json`), JSON.stringify(back, null, 2));
      await fs.rm(path.join(this.trashDir, `${id}.json`), { force: true });
      return { rec: back, from: 'trash' };
    }
    if (!active) throw new ImageError(`Image not found: ${id}`, 404);
    const history = active.history ?? [];
    if (!history.length) throw new ImageError('This image has no previous version');
    const target = version === undefined ? history[history.length - 1]! : history.find((g) => g.version === version);
    if (!target) throw new ImageError(`Version not found: ${version} (available: ${history.map((g) => g.version).join(', ')})`);
    const tmp = path.join(this.opts.root, 'jobs', `undo-${randomBytes(6).toString('hex')}${path.extname(target.file)}`);
    await fs.mkdir(path.dirname(tmp), { recursive: true });
    await fs.copyFile(path.join(this.versionDir, target.file), tmp);
    const rec = await this.replace(active, tmp, `(version ${target.version} restored) ${target.prompt}`.slice(0, MAX_PROMPT));
    return { rec, from: 'version' };
  }

  /** Brings an image from a URL (https) into the gallery; spends no quota */
  async importUrl(url: string): Promise<ImageRecord> {
    const buf = await (this.opts.fetchImage ?? fetchImageSafe)(url).catch((err: Error) => {
      throw new ImageError(err instanceof DownloadError || err instanceof ImageError ? err.message : `Could not download image: ${err.message}`);
    });
    let u: URL | null = null;
    try { u = new URL(url); } catch { /* fetchImage already validated it */ }
    return this.importBuffer(buf, `(imported) ${u ? u.hostname + u.pathname : url}`.slice(0, 300), 'import');
  }

  private get maskDir(): string {
    return path.join(this.opts.root, 'masks');
  }

  maskPath(id: string): string {
    if (!MASK_ID.test(id)) throw new ImageError('Invalid mask');
    return path.join(this.maskDir, `${id}.png`);
  }

  /**
   * Saves the mask and returns its id. Input: a gallery id, an https URL, a data URL or bare
   * base64. Transparent (or, in an opaque mask, white) pixels are the area to change. Masks are not shown in the gallery.
   */
  async saveMask(input: string): Promise<string> {
    const buf = await this.readImageInput(input);
    const png = await normalizeMask(buf).catch((err: Error) => {
      throw new ImageError(err.message);
    });
    await fs.mkdir(this.maskDir, { recursive: true });
    const id = randomBytes(8).toString('hex');
    await fs.writeFile(path.join(this.maskDir, `${id}.png`), png);
    return id;
  }

  /** Gallery id, https URL, data URL or base64 → bytes */
  async readImageInput(input: string): Promise<Buffer> {
    const v = input.trim();
    if (ID.test(v)) {
      const rec = await this.get(v);
      return fs.readFile(path.join(this.galleryDir, rec.file));
    }
    const data = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(v);
    if (data) return Buffer.from(data[1]!, 'base64');
    if (/^https:\/\//i.test(v)) {
      return (this.opts.fetchImage ?? fetchImageSafe)(v).catch((err: Error) => {
        throw new ImageError(err instanceof DownloadError ? err.message : `Could not download image: ${err.message}`);
      });
    }
    if (v.length > 100 && /^[A-Za-z0-9+/=\s]+$/.test(v)) return Buffer.from(v, 'base64');
    throw new ImageError('Expected a gallery id, https URL, data URL or base64 image');
  }

  /** Gallery id or https URL → gallery id (a URL is imported first) */
  async resolveRef(ref: string): Promise<string> {
    const v = ref.trim();
    if (ID.test(v)) {
      await this.get(v);
      return v;
    }
    if (/^https:\/\//i.test(v)) return (await this.importUrl(v)).id;
    if (v.startsWith('data:image/') || (v.length > 100 && /^[A-Za-z0-9+/=\s]+$/.test(v))) return (await this.importBuffer(await this.readImageInput(v), '(added from chat)', 'upload')).id;
    throw new ImageError(`Expected a gallery id, https URL or base64 image: ${v.slice(0, 80)}`);
  }

  /** Deletion is reversible: the file and its record move under gallery/.trash (the automatic deletion period keeps running) */
  async remove(id: string): Promise<ImageRecord> {
    const rec = await this.get(id);
    await fs.mkdir(this.trashDir, { recursive: true });
    await moveFile(path.join(this.galleryDir, rec.file), path.join(this.trashDir, rec.file)).catch(() => undefined);
    const trashed: ImageRecord = { ...rec, trashedAt: new Date().toISOString() };
    await fs.writeFile(path.join(this.trashDir, `${id}.json`), JSON.stringify(trashed, null, 2));
    await fs.rm(path.join(this.galleryDir, `${id}.json`), { force: true });
    return trashed;
  }

  // ------------------------------------------------------------------ retention

  get retentionDays(): number {
    return this.opts.retentionDays ?? envNum('ARNEX_IMAGE_RETENTION_DAYS', 30);
  }

  get maxMb(): number {
    return this.opts.maxMb ?? envNum('ARNEX_IMAGE_MAX_MB', 2048);
  }

  lastCleanup: CleanupReport | null = null;

  /** When it will be deleted automatically (last change + retention period); null for a pinned image */
  expiresAt(rec: ImageRecord): string | null {
    if (rec.pinned) return null;
    return new Date(Date.parse(rec.updatedAt ?? rec.createdAt) + this.retentionDays * DAY_MS).toISOString();
  }

  /** A pinned image is not deleted automatically; once unpinned the period runs from the last change */
  async setPinned(id: string, pinned: boolean): Promise<ImageRecord> {
    const rec = await this.get(id);
    const next: ImageRecord = { ...rec };
    if (pinned) next.pinned = true;
    else delete next.pinned;
    await fs.writeFile(path.join(this.galleryDir, `${id}.json`), JSON.stringify(next, null, 2));
    return next;
  }

  /** The record's files: the image + archived versions */
  private async purge(rec: ImageRecord, dir: string): Promise<number> {
    let bytes = 0;
    const files = [path.join(dir, rec.file), ...(rec.history ?? []).map((g) => path.join(this.versionDir, g.file))];
    for (const f of files) {
      const st = await fs.stat(f).catch(() => null);
      if (st) bytes += st.size;
      await fs.rm(f, { force: true });
    }
    await fs.rm(path.join(dir, `${rec.id}.json`), { force: true });
    return bytes;
  }

  private async readRecords(dir: string): Promise<ImageRecord[]> {
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    const out: ImageRecord[] = [];
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      const rec = await fs.readFile(path.join(dir, n), 'utf8').then((x) => JSON.parse(x) as ImageRecord).catch(() => null);
      if (rec && ID.test(rec.id)) out.push(rec);
    }
    return out;
  }

  /** Deletes files/folders in the directory older than `ageMs` ms (temporary areas) */
  private async sweepDir(dir: string, ageMs: number, now: number, recursive = true): Promise<{ n: number; bytes: number }> {
    let n = 0;
    let bytes = 0;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const p = path.join(dir, e.name);
      const st = await fs.lstat(p).catch(() => null);
      if (!st || now - st.mtimeMs < ageMs) continue;
      if (e.isDirectory() && !recursive) continue;
      if (!e.isDirectory()) bytes += st.size;
      await fs.rm(p, { recursive: true, force: true }).catch(() => undefined);
      n += 1;
    }
    return { n, bytes };
  }

  /**
   * Automatic cleanup (at startup and every 6 hours):
   * 1. An unpinned image whose last change was more than `retentionDays` days ago is permanently deleted,
   *    even from the trash (with its file and old versions). Old versions of a pinned image are also deleted once they expire.
   * 2. Temporary areas: masks and unfinished job folders after 1 day, Codex's image leftovers
   *    after 1 day, Codex logs after 7 days.
   * 3. If the whole gallery exceeds `maxMb`, the oldest unpinned images (trash first) are deleted
   *    until it is down to 90% of the cap.
   * Nothing is touched while a job is running (it is done on the next round).
   */
  async sweep(now = Date.now()): Promise<CleanupReport> {
    const report: CleanupReport = { at: new Date(now).toISOString(), expired: 0, overCap: 0, version: 0, temp: 0, freedMb: 0, totalMb: 0 };
    if (this.running) return report;
    const limit = this.retentionDays * DAY_MS;
    let freed = 0;
    const last = (r: ImageRecord) => Date.parse(r.updatedAt ?? r.createdAt);

    for (const [dir, recs] of [[this.galleryDir, await this.readRecords(this.galleryDir)], [this.trashDir, await this.readRecords(this.trashDir)]] as const) {
      for (const rec of recs) {
        if (!rec.pinned && now - last(rec) > limit) {
          freed += await this.purge(rec, dir);
          report.expired += 1;
          continue;
        }
        // Expired old versions (pinned images too): the history entry and the archive file go
        const stale = (rec.history ?? []).filter((g) => now - Date.parse(g.date) > limit);
        if (stale.length) {
          for (const g of stale) {
            const st = await fs.stat(path.join(this.versionDir, g.file)).catch(() => null);
            if (st) freed += st.size;
            await fs.rm(path.join(this.versionDir, g.file), { force: true });
          }
          report.version += stale.length;
          const next = { ...rec, history: (rec.history ?? []).filter((g) => !stale.includes(g)) };
          await fs.writeFile(path.join(dir, `${rec.id}.json`), JSON.stringify(next, null, 2));
        }
      }
    }

    for (const [dir, ageMs] of [[this.maskDir, DAY_MS], [path.join(this.opts.root, 'jobs'), DAY_MS], [path.join(this.account.cli.opts.home, 'generated_images'), DAY_MS], [path.join(this.account.cli.opts.home, 'log'), 7 * DAY_MS], [path.join(this.account.cli.opts.home, 'sessions'), 7 * DAY_MS]] as const) {
      const r = await this.sweepDir(dir, ageMs, now);
      report.temp += r.n;
      freed += r.bytes;
    }

    // Disk cap: if the total (gallery + trash + versions) exceeds the limit, the oldest unpinned images go
    const size = async (dir: string) => {
      let b = 0;
      for (const n of await fs.readdir(dir).catch(() => [] as string[])) {
        const st = await fs.stat(path.join(dir, n)).catch(() => null);
        if (st?.isFile()) b += st.size;
      }
      return b;
    };
    let total = (await size(this.galleryDir)) + (await size(this.trashDir)) + (await size(this.versionDir));
    const cap = this.maxMb * 1024 * 1024;
    if (total > cap) {
      const candidates = [
        ...(await this.readRecords(this.trashDir)).filter((r) => !r.pinned).sort((a, b) => last(a) - last(b)).map((r) => [r, this.trashDir] as const),
        ...(await this.readRecords(this.galleryDir)).filter((r) => !r.pinned).sort((a, b) => last(a) - last(b)).map((r) => [r, this.galleryDir] as const),
      ];
      for (const [rec, dir] of candidates) {
        if (total <= cap * 0.9) break;
        const b = await this.purge(rec, dir);
        total -= b;
        freed += b;
        report.overCap += 1;
      }
    }
    report.freedMb = Math.round((freed / 1024 / 1024) * 10) / 10;
    report.totalMb = Math.round((total / 1024 / 1024) * 10) / 10;
    this.lastCleanup = report;
    return report;
  }

  /** An image uploaded from the panel: it enters the gallery so it can be the source of an edit */
  async upload(buf: Buffer, name: string): Promise<ImageRecord> {
    return this.importBuffer(buf, `(uploaded) ${name}`.slice(0, 200), 'upload');
  }

  /**
   * Bytes from outside: PNG/JPEG/WebP go in as they are; other decodable bitmap formats (GIF, AVIF,
   * TIFF, HEIF) are converted to PNG. SVG is not accepted (it can load external resources).
   */
  private async importBuffer(buf: Buffer, prompt: string, operation: string): Promise<ImageRecord> {
    if (buf.length > 20 * 1024 * 1024) throw new ImageError('Image may be at most 20 MB');
    const meta = await sharp(buf, { limitInputPixels: 100_000_000 }).metadata().catch(() => null);
    const format = meta?.format === 'jpeg' ? 'jpg' : meta?.format;
    if (!meta || !format || format === 'svg') throw new ImageError('Could not read the image: it must be PNG, JPEG, WebP, GIF, AVIF or TIFF');
    const direct = ['png', 'jpg', 'webp'].includes(format);
    const tmp = path.join(this.opts.root, 'jobs', `in-${randomBytes(6).toString('hex')}.${direct ? format : 'png'}`);
    await fs.mkdir(path.dirname(tmp), { recursive: true });
    if (direct) await fs.writeFile(tmp, buf);
    else await sharp(buf, { limitInputPixels: 100_000_000 }).png().toFile(tmp);
    return this.admit(tmp, { prompt, ratio: 'uploaded', transparent: !!meta.hasAlpha, operation });
  }

  /**
   * Overwrite (image_revise, return to a version): the id and record stay the same, the current file
   * is archived under gallery/.versions and added to the history. If the format changes (jpg → png) the URL extension changes too.
   */
  private async replace(rec: ImageRecord, file: string, prompt: string, revisedPrompt?: string): Promise<ImageRecord> {
    await fs.mkdir(this.versionDir, { recursive: true });
    const version = rec.version ?? 1;
    const archive = `${rec.id}-v${version}.${rec.format}`;
    await fs.copyFile(path.join(this.galleryDir, rec.file), path.join(this.versionDir, archive));
    const info = await sharp(file).metadata();
    const format = info.format === 'jpeg' ? 'jpg' : String(info.format ?? path.extname(file).slice(1)).toLowerCase();
    const fileName = `${rec.id}.${format}`;
    if (fileName !== rec.file) await fs.rm(path.join(this.galleryDir, rec.file), { force: true });
    await moveFile(file, path.join(this.galleryDir, fileName));
    const st = await fs.stat(path.join(this.galleryDir, fileName));
    const now = new Date().toISOString();
    const next: ImageRecord = {
      ...rec,
      file: fileName,
      format,
      prompt,
      width: info.width ?? 0,
      height: info.height ?? 0,
      bytes: st.size,
      version: version + 1,
      updatedAt: now,
      history: [...(rec.history ?? []), { version, file: archive, prompt: rec.prompt, date: rec.updatedAt ?? rec.createdAt, width: rec.width, height: rec.height, bytes: rec.bytes }],
    };
    if (revisedPrompt) next.revisedPrompt = revisedPrompt.slice(0, 4000);
    else delete next.revisedPrompt;
    await fs.writeFile(path.join(this.galleryDir, `${rec.id}.json`), JSON.stringify(next, null, 2));
    return next;
  }

  private async admit(file: string, meta: { prompt: string; revisedPrompt?: string; ratio: ImageRecord['ratio']; transparent: boolean; operation?: string; source?: string; references?: string[]; preset?: string }): Promise<ImageRecord> {
    await fs.mkdir(this.galleryDir, { recursive: true });
    const info = await sharp(file).metadata();
    const format = info.format === 'jpeg' ? 'jpg' : String(info.format ?? path.extname(file).slice(1)).toLowerCase();
    const id = randomBytes(12).toString('base64url');
    const fileName = `${id}.${format}`;
    await moveFile(file, path.join(this.galleryDir, fileName));
    const st = await fs.stat(path.join(this.galleryDir, fileName));
    const rec: ImageRecord = {
      id,
      file: fileName,
      format,
      prompt: meta.prompt,
      ...(meta.revisedPrompt ? { revisedPrompt: meta.revisedPrompt.slice(0, 4000) } : {}),
      ratio: meta.ratio,
      transparent: meta.transparent,
      ...(meta.operation ? { operation: meta.operation } : {}),
      ...(meta.source ? { source: meta.source } : {}),
      ...(meta.references?.length ? { references: meta.references } : {}),
      ...(meta.preset ? { preset: meta.preset } : {}),
      width: info.width ?? 0,
      height: info.height ?? 0,
      bytes: st.size,
      createdAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(this.galleryDir, `${id}.json`), JSON.stringify(rec, null, 2));
    return rec;
  }

  /**
   * The image to show in chat: original resolution for a single image (at most 1536 px, gpt-image-2 output
   * is already this size), 1024 px if there are several. An opaque image is a high-quality JPEG (~300-600 KB), a transparent
   * image a PNG (shrunk if it exceeds 1.5 MB). The lossless original lives at the /g/ address.
   */
  async preview(rec: ImageRecord, max = 1536): Promise<{ data: string; mimeType: string }> {
    const file = path.join(this.galleryDir, rec.file);
    const fit = (m: number) => sharp(file).resize({ width: m, height: m, fit: 'inside', withoutEnlargement: true });
    if (rec.transparent) {
      let buf = await fit(max).png({ compressionLevel: 9, palette: false }).toBuffer();
      if (buf.length > 1_500_000) buf = await fit(Math.min(max, 1024)).png({ compressionLevel: 9 }).toBuffer();
      return { data: buf.toString('base64'), mimeType: 'image/png' };
    }
    const buf = await fit(max).jpeg({ quality: max > 1024 ? 88 : 82, mozjpeg: true }).toBuffer();
    return { data: buf.toString('base64'), mimeType: 'image/jpeg' };
  }

  // ------------------------------------------------------------------ jobs

  job(id: string): ImageJob {
    const j = this.jobs.get(id);
    if (!j) throw new ImageError(`Job not found: ${id} (if the server restarted, the result may be in image_list)`, 404);
    return j;
  }

  jobsView(): ImageJob[] {
    return [...this.jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20);
  }

  /** Queues the generation; jobs run one after another */
  /** Throws 429 when the queue has no room; checked before a request brings images into the gallery */
  assertQueueRoom(): void {
    const active = [...this.jobs.values()].filter((j) => j.status === 'queued' || j.status === 'running').length;
    if (active >= (this.opts.maxQueue ?? 4)) throw new ImageError('Queue is full: wait for earlier generations to finish', 429);
  }

  enqueue(request: GenerateRequest): ImageJob {
    this.assertQueueRoom();
    const job: ImageJob = { id: randomBytes(8).toString('hex'), status: 'queued', request, createdAt: new Date().toISOString(), images: [] };
    this.jobs.set(job.id, job);
    for (const old of [...this.jobs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      if (this.jobs.size <= 50) break;
      if (old.status === 'done' || old.status === 'error') this.jobs.delete(old.id);
    }
    const done = this.chain.then(() => this.execute(job)).catch((err: Error) => {
      job.status = 'error';
      job.error = err instanceof ImageError || err instanceof CodexError ? err.message : `Unexpected error: ${tail(err.message, 300)}`;
      job.finishedAt = new Date().toISOString();
    });
    this.chain = done;
    this.waiters.set(job.id, done);
    return job;
  }

  /** Waits until the job finishes or `ms` elapses; returns the job's state at that moment */
  async wait(id: string, ms: number): Promise<ImageJob> {
    const job = this.job(id);
    const done = this.waiters.get(id);
    if (done && (job.status === 'queued' || job.status === 'running')) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([done, new Promise<void>((r) => { timer = setTimeout(r, ms); })]);
      clearTimeout(timer);
    }
    return job;
  }

  cancelRunning(): void {
    this.running?.kill();
  }

  private async execute(job: ImageJob): Promise<void> {
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    const login = await this.account.status();
    if (!login.installed) throw new ImageError('Codex CLI is not installed on the server', 503);
    if (!login.loggedIn) throw new ImageError('Not logged in to ChatGPT: connect with "Log in with ChatGPT" on the Images page of the panel', 503);

    const request = job.request;
    const work = path.join(this.opts.root, 'jobs', job.id);
    await fs.mkdir(work, { recursive: true });
    try {
      const preset = findPreset(request.preset ?? DEFAULT_PRESET);
      const wantsTransparent = request.transparent || preset.background === 'transparent' || request.mode === 'remove_background';
      const transparencyMode = transparencyPath();
      const plan: TaskPlan = { references: [], nativeTransparent: wantsTransparent && transparencyMode === 'native', backdrop: wantsTransparent && transparencyMode === 'chroma' ? backdropFor(request.prompt) : null };

      // The source and references are copied to the job folder: Codex never touches gallery files
      let sourceRec: ImageRecord | undefined;
      let original: Buffer | undefined;
      if (request.source) {
        sourceRec = await this.get(request.source);
        original = await fs.readFile(path.join(this.galleryDir, sourceRec.file));
        plan.source = path.join(work, 'source.png');
        // A transparent source is flattened onto a flat backdrop: the model returns an opaque image, and the gaps are cut out again afterwards
        if (await hasTransparency(original).catch(() => false)) {
          plan.sourceBackdrop = plan.backdrop ?? backdropFor(request.prompt);
          await fs.writeFile(plan.source, await flattenOntoBackdrop(original, plan.sourceBackdrop));
        } else {
          await sharp(original).png().toFile(plan.source);
        }
      }
      let mask: Buffer | undefined;
      if (request.mask && original) {
        mask = await fs.readFile(this.maskPath(request.mask)).catch(() => {
          throw new ImageError('Mask not found; send it again');
        });
        plan.guide = path.join(work, 'guide.png');
        await fs.writeFile(plan.guide, await maskGuide(original, mask));
      }
      for (const [i, ref] of (request.references ?? []).entries()) {
        const r = await this.get(ref);
        const p = path.join(work, `reference-${i + 1}.${r.format}`);
        await fs.copyFile(path.join(this.galleryDir, r.file), p);
        plan.references.push(p);
      }
      const inputs = [plan.source, plan.guide, ...plan.references].filter((x): x is string => !!x);
      const started = Date.now();
      const run = await this.runCodex(job, work, inputs, buildPrompt(request, plan));

      // Only Codex's image folder and the job folder: a path in an event line cannot move another file
      // (the server's own files) into the gallery
      const generated = path.join(this.account.cli.opts.home, 'generated_images');
      const inside = (p: string) => [generated, work].some((dir) => p.startsWith(dir + path.sep));
      const found = new Set<string>();
      for (const p of run.saved) if (IMAGE_EXT.test(p) && path.isAbsolute(p) && inside(path.resolve(p))) found.add(path.resolve(p));
      const scanned: string[] = [];
      await walkImages(generated, started - 2000, scanned);
      await walkImages(work, started - 2000, scanned);
      for (const p of scanned) found.add(path.resolve(p));
      for (const p of inputs) found.delete(path.resolve(p));
      const files: string[] = [];
      for (const p of found) if (await fs.lstat(p).then((x) => x.isFile(), () => false)) files.push(p);

      if (!files.length) {
        if (/401|unauthori[sz]ed|not logged in|login/i.test(run.stderr + run.errors.join('\n'))) this.account.forget();
        throw new ImageError(explain(run));
      }
      files.sort();

      // Post-processing: keying → restricting through the mask → cropping to the frame
      const notes = new Set<string>();
      const frame = preset.output ?? (request.size ? { width: request.size.width, height: request.size.height } : RATIO_FRAMES[request.ratio]);
      const ingest = async (f: string): Promise<string> => {
        let buf: Buffer = await fs.readFile(f);
        const shouldKey = !!plan.backdrop || !!plan.sourceBackdrop || (plan.nativeTransparent && !(await hasTransparency(buf).catch(() => false)));
        if (shouldKey) {
          try {
            buf = (await cutoutFlatBackground(buf)).png;
          } catch (err) {
            if (!(err instanceof ProcessingError)) throw err;
            notes.add(err.message);
          }
        }
        if (mask && original) {
          try {
            buf = await blendThroughMask(original, buf, mask);
          } catch {
            notes.add('The mask could not be applied; the model\'s full edit was delivered');
          }
        }
        if (frame) buf = await conformFrame(buf, frame);
        const out = path.join(work, `result-${randomBytes(4).toString('hex')}.png`);
        await fs.writeFile(out, buf);
        await fs.rm(f, { force: true });
        return out;
      };

      if (request.mode === 'revise' && sourceRec) {
        // If the source was revised while the job was running, the most recent record is overwritten
        const current = await this.get(sourceRec.id);
        job.images.push(await this.replace(current, await ingest(files[0]!), request.prompt, run.revised[0]));
        for (const extra of files.slice(1)) await fs.rm(extra, { force: true });
      } else {
        // For a cutout, the record gets a readable description rather than the internal instruction
        const prompt = request.mode === 'remove_background' ? `(background removed) ${sourceRec?.prompt ?? ''}`.trim().slice(0, MAX_PROMPT) : request.prompt;
        for (const [i, f] of files.slice(0, MAX_COUNT * 2).entries()) {
          const out = await ingest(f);
          job.images.push(await this.admit(out, { prompt, revisedPrompt: run.revised[i] ?? run.revised[0], ratio: request.ratio, transparent: await hasTransparency(await fs.readFile(out)).catch(() => false), operation: request.mode, source: request.source, references: request.references, preset: request.preset }));
        }
      }
      const message = [run.lastMessage && run.lastMessage !== 'DONE' ? run.lastMessage.slice(0, 500) : '', ...notes].filter(Boolean).join(' · ');
      job.message = message || undefined;
      job.status = 'done';
      job.finishedAt = new Date().toISOString();
    } finally {
      await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private runCodex(job: ImageJob, work: string, inputs: string[], prompt: string): Promise<{ code: number | null; timedOut: boolean; saved: string[]; revised: string[]; errors: string[]; stderr: string; lastMessage: string }> {
    const lastFile = path.join(work, 'last-message.txt');
    const args = [
      'exec',
      ...AUTH_STORE,
      '--skip-git-repo-check',
      '--ephemeral',
      '--sandbox', 'read-only',
      '--color', 'never',
      '--json',
      '-C', work,
      '-o', lastFile,
      ...DISABLED.flatMap((f) => ['--disable', f]),
      '-c', 'web_search="disabled"',
      '-c', 'model_reasoning_effort="low"',
      // Images go last: -i takes several values and no other argument may follow; the prompt is read from stdin
      ...(inputs.length ? ['-i', ...inputs] : []),
    ];
    const timeout = this.opts.timeoutMs?.(job.request.count) ?? Math.min(10 * 60_000, 180_000 + 120_000 * job.request.count);
    return new Promise((resolve, reject) => {
      const child = this.account.cli.spawn(args, { cwd: work, stdin: true });
      const saved: string[] = [];
      const revised: string[] = [];
      const errors: string[] = [];
      let stderr = '';
      let timedOut = false;
      const kill = () => killTree(child);
      this.running = { job, kill };
      const timer = setTimeout(() => { timedOut = true; kill(); }, timeout);
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(prompt);
      child.stderr?.on('data', (d: Buffer) => { stderr = (stderr + d.toString('utf8')).slice(-8192); });
      if (child.stdout) {
        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on('line', (line) => {
          if (line.includes('saved_path')) saved.push(...stringsFor(line, 'saved_path'));
          if (line.includes('revised_prompt')) revised.push(...stringsFor(line, 'revised_prompt'));
          const k = parseQuota(line);
          if (k) this.quota = k;
          if (/"type"\s*:\s*"(error|turn\.failed)"/.test(line)) errors.push(...stringsFor(line, 'message').map((m) => m.slice(0, 400)));
        });
      }
      child.on('error', (err) => {
        clearTimeout(timer);
        this.running = null;
        reject(new ImageError(`Could not run Codex: ${(err as NodeJS.ErrnoException).code === 'ENOENT' ? 'not installed on the server' : err.message}`, 503));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        this.running = null;
        void (async () => {
          if (this.quota) await fs.writeFile(this.quotaFile, JSON.stringify(this.quota)).catch(() => undefined);
          const lastMessage = (await fs.readFile(lastFile, 'utf8').catch(() => '')).trim();
          resolve({ code, timedOut, saved, revised, errors: errors.slice(-5), stderr, lastMessage });
        })();
      });
    });
  }
}

/** A clear reason for the user when no image came out */
function explain(run: { code: number | null; timedOut: boolean; errors: string[]; stderr: string; lastMessage: string }): string {
  const all = `${run.errors.join('\n')}\n${run.stderr}`;
  if (run.timedOut) return 'Image generation exceeded the time limit and was stopped; try again later';
  if (/usage limit|rate limit|429|quota/i.test(all)) return 'The ChatGPT (Codex) usage limit is reached; see image_status for the reset time';
  if (/401|unauthori[sz]ed|not logged in/i.test(all)) return 'The ChatGPT session is invalid: log in again from the Images page of the panel';
  const reason = run.lastMessage && run.lastMessage !== 'DONE' ? run.lastMessage : run.errors.at(-1) || tail(run.stderr, 400);
  return `No image was produced${run.code ? ` (exit ${run.code})` : ''}${reason ? `: ${tail(reason, 500)}` : ''}`;
}
