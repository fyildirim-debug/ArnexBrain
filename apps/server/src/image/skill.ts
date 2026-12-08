import { config } from '../config.js';
import type { ToolDef } from '../skills/manifest.js';
import type { BuiltinHandler, BuiltinSkill, ToolImage, ToolLink } from '../skills/registry.js';
import { CodexError } from './codex.js';
import { IMAGE_PRESETS, PRESET_GROUPS, findPreset, searchPresets, type PresetGroup } from './presets.js';
import { ImageError, ImageService, MAX_COUNT, MAX_REFERENCES, RATIOS, validateRequest, type ImageJob, type ImageRecord, type Quota, type Mode } from './service.js';

/** Longest wait of a single call: so the client does not time out; the job keeps running in the background */
// The Claude client cuts an MCP call off at 60 s: the job id must come back before that
const WAIT_MS = Number(process.env.ARNEX_IMAGE_WAIT_MS ?? 45_000);
/** Stand-in ids (valid in form) for images that are only imported once the request has passed validation */
const PLACEHOLDER_SOURCE = 'pending-source-000';
const PLACEHOLDER_REFERENCE = 'pending-reference-';
const PLACEHOLDER_MASK = '0000000000000000';

export const imageUrl = (rec: Pick<ImageRecord, 'file'>): string => `${config.publicUrl}/g/${rec.file}`;

/** The image record as sent to the client; if `expiresAt` is given, the automatic deletion date is added */
export function imageView(rec: ImageRecord, expiresAt?: (r: ImageRecord) => string | null): Record<string, unknown> {
  return {
    id: rec.id,
    url: imageUrl(rec),
    size: `${rec.width}x${rec.height}`,
    format: rec.format,
    kb: Math.round(rec.bytes / 1024),
    ratio: rec.ratio,
    transparent: rec.transparent,
    prompt: rec.prompt.slice(0, 300),
    ...(rec.revisedPrompt ? { revisedPrompt: rec.revisedPrompt.slice(0, 600) } : {}),
    ...(rec.operation ? { operation: rec.operation } : {}),
    ...(rec.source ? { source: rec.source } : {}),
    ...(rec.references?.length ? { references: rec.references } : {}),
    ...(rec.preset ? { preset: rec.preset } : {}),
    createdAt: rec.createdAt,
    ...(rec.version ? { version: rec.version, updatedAt: rec.updatedAt, previousVersions: (rec.history ?? []).map((g) => g.version) } : {}),
    ...(rec.pinned ? { pinned: true } : {}),
    ...(expiresAt ? { expiresAt: expiresAt(rec) } : {}),
  };
}

const dateText = (iso: string) => new Date(iso).toLocaleDateString('en-US', { timeZone: 'UTC' });
const mb = (b: number) => `${(b / 1024 / 1024).toLocaleString('en-US', { maximumFractionDigits: 1 })} MB`;

export function quotaView(k: Quota | null): Record<string, unknown> | null {
  if (!k) return null;
  const w = (p?: { percent: number; windowMin?: number; resetsAt?: string }) => p && { usage: `${Math.round(p.percent)}%`, ...(p.windowMin ? { window: p.windowMin >= 1440 ? `${Math.round(p.windowMin / 1440)} days` : `${Math.round(p.windowMin / 60)} hours` } : {}), ...(p.resetsAt ? { resetsAt: p.resetsAt } : {}) };
  return { short: w(k.primary), long: w(k.secondary), measuredAt: k.at };
}

export function jobView(job: ImageJob, expiresAt?: (r: ImageRecord) => string | null): Record<string, unknown> {
  return {
    job: job.id,
    status: job.status,
    ...(job.error ? { error: job.error } : {}),
    ...(job.images.length ? { images: job.images.map((g) => imageView(g, expiresAt)) } : {}),
    ...(job.message ? { modelNote: job.message } : {}),
    ...(job.startedAt && job.finishedAt ? { durationSec: Math.round((Date.parse(job.finishedAt) - Date.parse(job.startedAt)) / 1000) } : {}),
  };
}

const text = (v: unknown) => JSON.stringify(v, null, 2);

const SOURCE_DESCRIPTION = 'Image to edit: a gallery id (image_list, the id field of earlier outputs), an https image URL, a data URL or base64 (it is brought into the gallery first)';
const REFERENCE_DESCRIPTION = `Reference images (at most ${MAX_REFERENCES}): a gallery id or an https URL. Style, composition, product or person is taken from these images; references are not changed`;

/**
 * `image`: image generation and editing with a ChatGPT subscription (Codex CLI, gpt-image-2). Login is
 * done from the panel (Images page, device code); this skill does not start a login. The connection scope needs "skill:image".
 */
export function imageSkill(service: ImageService): BuiltinSkill {
  const ratio = { type: 'string' as const, description: 'square (1:1), portrait (2:3), landscape (3:2) or auto (default)', required: false, enum: [...RATIOS] };
  const reference = { type: 'array' as const, items: 'string' as const, description: REFERENCE_DESCRIPTION, required: false };
  const preset = { type: 'string' as const, description: `Ready-made preset id (${IMAGE_PRESETS.length} presets: logo, favicon, hero, story, product, cutout ...; list them with image_presets). Wraps the description in that job's art direction and crops the result to the preset's frame`, required: false };
  const size = { type: 'string' as const, description: 'Exact delivery frame WIDTHxHEIGHT (e.g. 1920x1080, 1080x1350): the result is centre-cropped and, if needed, shrunk, never enlarged', required: false };
  const mask = { type: 'string' as const, description: 'Regional edit mask (gallery id, https, data URL or base64 PNG): the transparent or white-painted area changes, the rest is preserved pixel for pixel', required: false };
  const tools: ToolDef[] = [
    {
      name: 'generate',
      title: 'Generate a new image (ChatGPT)',
      description:
        "Generates a brand-new image from scratch with a ChatGPT Plus subscription (Codex, gpt-image-2); if asked, it uses the style or composition of reference images. To change an existing image use image_edit or image_revise. Takes 1-2 minutes and uses ChatGPT's Codex quota. There is no size/quality parameter: describe the style, lighting, composition and any text in the image in the prompt. If the wait expires, call image_job with the returned job id.",
      params: {
        prompt: { type: 'string', description: 'Detailed description of the image (any language). Put text that should appear in the image in quotes.', required: true },
        ratio,
        transparent: { type: 'boolean', description: 'Transparent background (for a logo, icon or cutout product)', required: false },
        count: { type: 'integer', description: `How many variants of the same prompt (1-${MAX_COUNT}, default 1); each one spends quota separately`, required: false },
        reference,
        preset,
        size,
      },
      readOnly: false,
      destructive: false,
      idempotent: false,
    },
    {
      name: 'edit',
      title: 'Edit an image (new copy)',
      description:
        'Changes an existing image according to the instruction and saves the result as a NEW image; the source image stays as it is. For adding/removing objects, colour, light, weather, style, background changes, text fixes and the like. To overwrite the source use image_revise. Takes 1-2 minutes, spends quota.',
      params: {
        source: { type: 'string', description: SOURCE_DESCRIPTION, required: true },
        instruction: { type: 'string', description: 'Only what should change (e.g. "make the sky a sunset, keep the rest the same")', required: true },
        ratio,
        transparent: { type: 'boolean', description: 'The result should have a transparent background', required: false },
        count: { type: 'integer', description: `How many different edit attempts (1-${MAX_COUNT}, default 1)`, required: false },
        reference,
        mask,
        preset,
        size,
      },
      readOnly: false,
      destructive: false,
      idempotent: false,
    },
    {
      name: 'revise',
      title: 'Revise an image (overwrite)',
      description:
        'Changes a gallery image according to the instruction and updates it at the SAME id and address; the previous state is kept in the version history and can be restored with image_undo. For improving an image step by step. Takes 1-2 minutes, spends quota.',
      params: {
        id: { type: 'string', description: 'Id of the gallery image to revise', required: true },
        instruction: { type: 'string', description: 'Only what should change', required: true },
        transparent: { type: 'boolean', description: 'The result should have a transparent background', required: false },
        reference,
        mask,
      },
      readOnly: false,
      destructive: false,
      idempotent: false,
    },
    {
      name: 'remove_background',
      title: 'Remove the background (cutout)',
      description: 'Removes the image background, keeps the subject exactly as it is and saves a transparent PNG as a NEW image (product, logo, portrait cutout). The source does not change. Spends quota.',
      params: {
        source: { type: 'string', description: SOURCE_DESCRIPTION, required: true },
        note: { type: 'string', description: 'Optional extra instruction (e.g. "keep the shadow too")', required: false },
      },
      readOnly: false,
      destructive: false,
      idempotent: false,
    },
    {
      name: 'import',
      title: 'Import an image from a URL',
      description: 'Brings the image at an https URL into the gallery (spends no quota); the returned id can be edited, revised or used as a reference. PNG, JPEG, WebP, GIF, AVIF, TIFF; at most 20 MB.',
      params: { url: { type: 'string', description: 'The https URL of the image', required: true } },
      readOnly: false,
      destructive: false,
      idempotent: false,
    },
    {
      name: 'show',
      title: 'Show an image',
      description: 'Returns the details, version history and preview of a gallery image (spends no quota).',
      params: { id: { type: 'string', description: 'Image id', required: true } },
      readOnly: true,
      destructive: false,
    },
    {
      name: 'presets',
      title: 'List the ready-made presets',
      description: `Lists the image presets (${IMAGE_PRESETS.length}) with their groups: logo, icon, favicon, hero, banner, product, social media, story, game, character, print, photo, food, fashion ... Each shows what it is for, an example description and its delivery frame. The chosen id is passed to the preset parameter of image_generate/image_edit.`,
      params: {
        group: { type: 'string', description: 'Only this group', required: false, enum: PRESET_GROUPS.map((g) => g.id) },
        query: { type: 'string', description: 'Search in name or description (e.g. "logo", "instagram")', required: false },
      },
      readOnly: true,
      destructive: false,
    },
    {
      name: 'preset',
      title: 'Preset details',
      description: "Shows the art direction a preset adds to the description, its delivery frame, and its transparency/text rules.",
      params: { id: { type: 'string', description: 'Preset id (image_presets)', required: true } },
      readOnly: true,
      destructive: false,
    },
    {
      name: 'undo',
      title: 'Undo (trash or previous version)',
      description: 'Brings a deleted image back from the trash or returns a revised image to its previous version (the one before if version is omitted). Going back to a version is also saved as a new version; no version is deleted.',
      params: {
        id: { type: 'string', description: 'Image id', required: true },
        version: { type: 'integer', description: 'Version number to return to (image_show previousVersions); the previous one if empty', required: false },
      },
      readOnly: false,
      destructive: false,
      idempotent: false,
    },
    {
      name: 'job',
      title: 'Result of an image job',
      description: 'Asks the status of the job id returned when a generation or edit timed out; if the job is still running it waits at most ~45 s for it to finish (call again if it continues). When done it returns the images and the preview.',
      params: { job: { type: 'string', description: 'Job id', required: true } },
      readOnly: true,
      destructive: false,
    },
    {
      name: 'status',
      title: 'ChatGPT connection and quota',
      description: 'Whether ChatGPT (Codex) is logged in, which account and plan, the last measured Codex usage percentages (5-hour and weekly window), the queue and the gallery size.',
      params: {},
      readOnly: true,
      destructive: false,
    },
    {
      name: 'list',
      title: 'Image gallery',
      description: 'Lists generated, edited and imported images, newest first (id, URL, size, prompt, version). The id for an edit is taken from here; trash=true lists images in the trash.',
      params: {
        limit: { type: 'integer', description: 'At most how many images (default 12, max 50)', required: false },
        trash: { type: 'boolean', description: 'List the images in the trash (deleted)', required: false },
      },
      readOnly: true,
      destructive: false,
    },
    {
      name: 'pin',
      title: 'Pin an image (do not auto-delete)',
      description: 'Images are deleted automatically 30 days after the last change; a pinned image is not deleted. pinned=false removes the pin.',
      params: {
        id: { type: 'string', description: 'Image id', required: true },
        pinned: { type: 'boolean', description: 'true (default) pins, false unpins', required: false },
      },
      readOnly: false,
      destructive: false,
      idempotent: true,
    },
    {
      name: 'delete',
      title: 'Delete an image',
      description: 'Removes an image from the gallery; the file is moved to the trash (it comes back with image_undo) and its URL no longer opens.',
      params: { id: { type: 'string', description: 'Image id (image_list)', required: true } },
      readOnly: false,
      destructive: true,
    },
  ];

  const guard = (fn: BuiltinHandler): BuiltinHandler => async (input, ctx) => {
    try {
      return await fn(input, ctx);
    } catch (err) {
      if (err instanceof ImageError || err instanceof CodexError) return { ok: false, text: err.message };
      throw err;
    }
  };

  const expiry = (r: ImageRecord) => service.expiresAt(r);

  /**
   * Response with images: the image itself first (the client shows it in chat; original resolution for a single
   * image), a short line below it, and last the full-resolution file as an attached link (resource_link).
   */
  const present = async (recs: ImageRecord[], heading: string, detail: Record<string, unknown>): Promise<{ ok: boolean; text: string; images: ToolImage[]; links: ToolLink[] }> => {
    const images: ToolImage[] = [];
    const list = recs.slice(0, MAX_COUNT);
    for (const g of list) {
      const p = await service.preview(g, list.length > 1 ? 1024 : 1536).catch(() => null);
      if (p) images.push(p);
    }
    const lines = [heading];
    for (const g of list) {
      const s2 = service.expiresAt(g);
      lines.push(`• ${g.width}x${g.height} · id ${g.id} · full file (${g.format.toUpperCase()}, ${mb(g.bytes)}): ${imageUrl(g)}${s2 ? ` · deleted automatically on ${dateText(s2)}` : ' · pinned (not deleted)'}`);
    }
    const links: ToolLink[] = list.map((g) => ({ uri: imageUrl(g), name: g.file, mimeType: g.format === 'jpg' ? 'image/jpeg' : `image/${g.format}`, description: `Full resolution ${g.width}x${g.height}, ${mb(g.bytes)}` }));
    return { ok: true, text: `${lines.join('\n')}\n\n${text(detail)}`, images, links };
  };

  /** A finished job: image + short summary + attached link */
  const result = async (job: ImageJob) => {
    if (job.status === 'error') return { ok: false, text: text(jobView(job)) };
    if (job.status !== 'done') return { ok: true, text: text({ ...jobView(job), note: `The job is still running. Get the result shortly with image_job {"job":"${job.id}"}.` }) };
    const note = job.request.mode === 'revise'
      ? 'The image was updated at the same id and address; use image_undo for the previous state.'
      : 'To change it use image_edit (new copy) or image_revise (overwrite); to keep it permanently use image_pin.';
    const heading = job.request.mode === 'revise' ? 'Image revised.' : job.images.length > 1 ? `${job.images.length} images ready.` : 'Image ready.';
    return present(job.images, heading, { ...jobView(job, expiry), quota: quotaView(service.quota), note });
  };

  /** A source and references given as URLs are brought into the gallery first, then the job is queued */
  const start = async (mode: Mode, input: Record<string, unknown>, prompt: unknown) => {
    // Before importing URLs: an empty instruction must not add an image to the gallery for nothing
    if (mode !== 'remove_background' && !(typeof prompt === 'string' && prompt.trim())) throw new ImageError(mode === 'generate' ? 'prompt must not be empty' : 'instruction must not be empty: say what should change');
    const refsRaw = input.reference === undefined ? [] : Array.isArray(input.reference) ? input.reference : [input.reference];
    if (refsRaw.length > MAX_REFERENCES) throw new ImageError(`At most ${MAX_REFERENCES} reference images may be given`);
    if (input.mask !== undefined && mode !== 'edit' && mode !== 'revise') throw new ImageError('mask is only used with edit and revise');
    const hasMask = typeof input.mask === 'string' && !!input.mask.trim();
    const build = (source: string | undefined, references: string[], mask: string | undefined) =>
      validateRequest({ mode, prompt, ratio: input.ratio, transparent: input.transparent, count: input.count, source, references, preset: input.preset, size: input.size, mask });
    // Everything that can be refused is checked before a URL, data URL or mask is written into the gallery:
    // stand-in ids take the place of the images that are not imported yet, then the queue must have room
    build(
      typeof input.source === 'string' ? PLACEHOLDER_SOURCE : typeof input.id === 'string' ? input.id : undefined,
      refsRaw.map((_, i) => `${PLACEHOLDER_REFERENCE}${i}`),
      hasMask ? PLACEHOLDER_MASK : undefined,
    );
    service.assertQueueRoom();
    const source = typeof input.source === 'string' ? await service.resolveRef(input.source) : typeof input.id === 'string' ? input.id : undefined;
    const references: string[] = [];
    for (const r of refsRaw) references.push(await service.resolveRef(String(r)));
    const maskId = hasMask ? await service.saveMask(input.mask as string) : undefined;
    const request = build(source, references, maskId);
    const job = service.enqueue(request);
    return result(await service.wait(job.id, WAIT_MS));
  };

  const handlers = new Map<string, BuiltinHandler>();
  handlers.set('generate', guard(async (input) => start('generate', input, input.prompt)));
  handlers.set('edit', guard(async (input) => start('edit', input, input.instruction)));
  handlers.set('revise', guard(async (input) => start('revise', input, input.instruction)));
  handlers.set('remove_background', guard(async (input) => start('remove_background', input, input.note)));
  handlers.set('import', guard(async (input) => {
    const rec = await service.importUrl(String(input.url ?? ''));
    return present([rec], 'Added to the gallery.', { image: imageView(rec, expiry), note: 'With this id you can use image_edit, image_revise, image_remove_background, or pass it as a reference.' });
  }));
  handlers.set('show', guard(async (input) => {
    const rec = await service.get(String(input.id ?? ''));
    return present([rec], 'Image:', { image: imageView(rec, expiry), history: (rec.history ?? []).map((g) => ({ version: g.version, prompt: g.prompt.slice(0, 200), date: g.date, size: `${g.width}x${g.height}` })) });
  }));
  handlers.set('presets', guard(async (input) => {
    const group = typeof input.group === 'string' ? (input.group as PresetGroup) : undefined;
    const query = typeof input.query === 'string' ? input.query : '';
    const list = (query ? searchPresets(query) : IMAGE_PRESETS).filter((x) => !group || x.group === group);
    return {
      ok: true,
      text: text({
        groups: PRESET_GROUPS.map((g) => ({ id: g.id, label: g.label, count: IMAGE_PRESETS.filter((x) => x.group === g.id).length })),
        presets: list.map((x) => ({ id: x.id, label: x.label, group: x.group, description: x.description, example: x.placeholder, frame: x.output ? `${x.output.width}x${x.output.height}` : 'free', transparent: x.background === 'transparent' })),
      }),
    };
  }));
  handlers.set('preset', guard(async (input) => {
    const id = String(input.id ?? '');
    if (!IMAGE_PRESETS.some((x) => x.id === id)) throw new ImageError(`Unknown preset: ${id} (image_presets)`);
    const x = findPreset(id);
    return {
      ok: true,
      text: text({
        id: x.id,
        label: x.label,
        group: x.group,
        description: x.description,
        example: x.placeholder,
        frame: x.output ? `${x.output.width}x${x.output.height} (centre-cropped, never enlarged)` : 'free (the ratio the model chooses)',
        transparent: x.background === 'transparent' ? 'Yes: the subject is drawn on a flat key colour and cut out on the server (the subject must not be that colour)' : 'No',
        direction: x.direction('<subject>'),
        text: 'Presets forbid text by default; the ban is lifted if the description has text in quotes or a request such as "write" or "title".',
      }),
    };
  }));
  handlers.set('undo', guard(async (input) => {
    const version = input.version === undefined ? undefined : Number(input.version);
    const r = await service.restore(String(input.id ?? ''), version);
    return present([r.rec], r.from === 'trash' ? 'The image is back from the trash.' : `Previous version restored (now version ${r.rec.version}).`, { image: imageView(r.rec, expiry) });
  }));
  handlers.set('job', guard(async (input) => result(await service.wait(String(input.job ?? ''), WAIT_MS))));
  handlers.set('status', guard(async () => {
    const login = await service.account.status();
    const pending = service.account.current();
    return {
      ok: true,
      text: text({
        login: login.loggedIn ? { connected: true, method: login.method, account: login.email ?? null, plan: login.plan ?? null } : { connected: false, reason: login.detail, todo: `On the panel, use "Log in with ChatGPT" at ${config.publicUrl}/images` },
        ...(pending ? { pendingLogin: { url: pending.url, code: pending.code, expiresAt: pending.expiresAt } } : {}),
        ...(service.account.lastError ? { lastLoginError: service.account.lastError } : {}),
        quota: quotaView(await service.loadQuota()),
        jobs: service.jobsView().slice(0, 5).map((j) => ({ job: j.id, operation: j.request.mode, status: j.status, createdAt: j.createdAt })),
        gallery: await service.stats(),
        retention: { days: service.retentionDays, capMb: service.maxMb, lastCleanup: service.lastCleanup },
      }),
    };
  }));
  handlers.set('pin', guard(async (input) => {
    const rec = await service.setPinned(String(input.id ?? ''), input.pinned !== false);
    const s2 = service.expiresAt(rec);
    return { ok: true, text: text({ image: imageView(rec, expiry), note: s2 ? `Unpinned; it will be deleted automatically on ${dateText(s2)}.` : 'Pinned: it will not be deleted automatically.' }) };
  }));
  handlers.set('list', guard(async (input) => {
    const limit = Math.max(1, Math.min(Number(input.limit ?? 12) || 12, 50));
    const recs = input.trash === true ? await service.trash(limit) : await service.list(limit);
    return { ok: true, text: text({ ...(input.trash === true ? { trash: true } : {}), retention: `Deleted automatically ${service.retentionDays} days after the last change (except pinned images)`, images: recs.map((r) => imageView(r, expiry)) }) };
  }));
  handlers.set('delete', guard(async (input) => {
    const rec = await service.remove(String(input.id ?? ''));
    return { ok: true, text: text({ deleted: rec.id, note: 'Moved to the trash; it can be brought back with image_undo.' }) };
  }));

  return {
    manifest: {
      name: 'image',
      title: 'Images (ChatGPT)',
      description: 'Image generation, editing, revision and background removal through Codex with a ChatGPT Plus subscription (gpt-image-2)',
      kind: 'builtin',
      instructions:
        "Image jobs spend the Codex quota of the owner's ChatGPT subscription; do not generate images or open needless variants unless the user asks. For a specific job (logo, favicon, product, story, banner ...) first find a suitable preset with image_presets and pass it as preset; if an exact pixel frame is needed, pass size. If only a region should change, give image_edit/image_revise a mask. New image: image_generate. Change an existing one into a new copy: image_edit. Improve the same image by overwriting it: image_revise (the previous version is kept and comes back with image_undo). Cutout: image_remove_background. An image at an external URL: image_import, or pass the https URL directly as source/reference. Jobs take 1-2 minutes; if the wait expires, ask for the returned job id with image_job. If not logged in (image_status), direct the owner to the Images page of the panel. There is no size/quality setting: describe the style, lighting, composition and text in detail in the prompt; choose the aspect with the ratio parameter. The result brings the image itself, shown in chat: do not describe the image again in your reply or relay the JSON; give the full-resolution file as an attached link. Images are deleted automatically 30 days after the last change; to keep one permanently use image_pin.",
      secrets: [],
      tools,
      links: { panel: `${config.publicUrl}/images` },
    },
    handlers,
  };
}
