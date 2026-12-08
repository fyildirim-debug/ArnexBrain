import sharp, { type Metadata, type Sharp } from "sharp";

/**
 * Image processing: cropping to the target frame, fitting a mask to the image, preserving the
 * unmarked area pixel for pixel in a masked edit, and cutting a transparent subject out of an
 * image on a flat backdrop (chroma keying).
 */

export class ProcessingError extends Error {}

export async function imageSize(bytes: Uint8Array): Promise<{ width: number; height: number }> {
  const metadata = await sharp(bytes).metadata();
  if (!metadata.width || !metadata.height) {
    throw new ProcessingError("Could not read the image");
  }
  return { width: metadata.width, height: metadata.height };
}

/**
 * Matches an editing mask to the image it applies to.
 *
 * The upstream API reads fully transparent pixels as "edit here", so the alpha
 * channel is what matters and must survive the resize.
 */
export async function conformMask(
  bytes: Uint8Array,
  width: number,
  height: number,
): Promise<Buffer> {
  try {
    return await sharp(bytes, { failOn: "error", limitInputPixels: 64_000_000 })
      .resize(width, height, { fit: "fill" })
      .ensureAlpha()
      .png({ compressionLevel: 9 })
      .toBuffer();
  } catch {
    throw new ProcessingError("Could not read the mask image");
  }
}

/**
 * Crops a render to the frame its preset promises.
 *
 * The upstream picks its own aspect ratio regardless of the size asked for, so
 * a 16:9 hero comes back square. Cropping to the centre is what makes the
 * delivered file the shape the preset advertises. It never scales up: a render
 * smaller than the target keeps its own pixels rather than being blurred into
 * the promised number.
 */
export async function conformFrame(
  bytes: Uint8Array,
  target: { width: number; height: number },
): Promise<Buffer> {
  const image = sharp(bytes, { failOn: "error", limitInputPixels: 64_000_000 });
  const { width, height } = await image.metadata();
  if (!width || !height) throw new ProcessingError("Could not read the image");

  const ratio = target.width / target.height;
  const cropWidth = Math.min(width, Math.round(height * ratio));
  const cropHeight = Math.min(height, Math.round(width / ratio));
  const scale = Math.min(1, target.width / cropWidth);

  return image
    .extract({
      left: Math.round((width - cropWidth) / 2),
      top: Math.round((height - cropHeight) / 2),
      width: cropWidth,
      height: cropHeight,
    })
    .resize({
      width: Math.max(1, Math.round(cropWidth * scale)),
      height: Math.max(1, Math.round(cropHeight * scale)),
      fit: "fill",
    })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

/** Share of the backdrop's channel lead at which a pixel is pure backdrop. */
const KEY_PURE_LEAD = 0.9;
/** Share below which a pixel counts as subject, not a blended edge. */
const KEY_SUBJECT_LEAD = 0.12;
/** Share above which an edge pixel still needs its colour cast removed. */
const KEY_SPILL_LEAD = 0.05;
/** How far the backdrop's cast is chased in from the silhouette, in pixels. */
const KEY_SPILL_RADIUS = 4;
/** Channel lead a pixel may keep deep inside the subject, as a share of the key's. */
const KEY_BOUNCE_LEAD = 0.08;
/** Below this lead the backdrop has no dominant channel to measure. */
const KEY_MIN_LEAD = 25;
/** Colour distance at or below which a pixel is certainly a neutral backdrop. */
const KEY_SOLID_DISTANCE = 46;
/** Distance where a neutral backdrop has faded into the subject's edge. */
const KEY_EDGE_DISTANCE = 104;
/** How much of the border must match before the frame counts as keyable. */
const KEY_BORDER_AGREEMENT = 0.7;

/**
 * The three thresholds worth changing without a deployment.
 *
 * The rest of the constants describe the physics of blending and never need
 * touching. These three are judgement calls that depend on what people are
 * generating, so they travel with the call.
 */
export type CutoutTuning = {
  /** Share below which a pixel counts as subject, not a blended edge. */
  subjectLead: number;
  /** How far the backdrop's cast is chased in from the silhouette, in pixels. */
  spillRadius: number;
  /** How much of the border must match before the flood is trusted. */
  borderAgreement: number;
};

export const DEFAULT_CUTOUT_TUNING: CutoutTuning = {
  subjectLead: KEY_SUBJECT_LEAD,
  spillRadius: KEY_SPILL_RADIUS,
  borderAgreement: KEY_BORDER_AGREEMENT,
};

/**
 * The backdrop, described by the channel it leads with.
 *
 * `channel` is the one running ahead of the other two — green for the chroma
 * backdrop the prompt asks for — and `lead` is how far ahead it runs. A
 * backdrop with no dominant channel (a grey or white sweep) reports a lead
 * below KEY_MIN_LEAD and is keyed on plain colour distance instead.
 */
type KeyColour = { rgb: [number, number, number]; channel: number; lead: number };

/**
 * What a cutout attempt produced, so it can be judged and recorded.
 *
 * `subjectShare` is the fraction of the frame that survived. A run that keeps
 * almost nothing has eaten the subject; one that keeps almost everything has
 * not found the backdrop at all. Both are failures that used to be delivered
 * as if they had worked.
 */
export type CutoutReport = {
  strategy: "flood" | "distance" | "global";
  keyColour: string;
  borderAgreement: number;
  subjectShare: number;
  clearedShare: number;
  visibleSpill: number;
};

/** A cutout is believable only when it kept some subject and removed some background. */
const MIN_SUBJECT_SHARE = 0.02;
const MAX_SUBJECT_SHARE = 0.97;
/** Below this, nothing was really removed — the picture had no backdrop to key. */
const MIN_CLEARED_SHARE = 0.03;
/**
 * Border agreement below which no strategy is trusted.
 *
 * A frame this inconsistent is a rendered scene, not a subject on a backdrop.
 * The looser strategies would still clear *something* — they always do — and
 * that something would be a hole in somebody's picture.
 */
const KEY_BORDER_FLOOR = 0.35;

export type CutoutResult = { png: Buffer; report: CutoutReport };

/**
 * Cuts a flat backdrop out of a rendered image and returns a PNG with alpha.
 *
 * The key colour is read from the border rather than assumed, so a model that
 * mixed its own shade of the requested backdrop still keys cleanly.
 *
 * Three strategies are tried in turn and the first believable result wins.
 * A single strategy that gave up used to fail the whole job — the caller lost
 * their picture over a backdrop that was merely uneven — so the weaker
 * strategies exist to turn that into something usable rather than nothing.
 */
export async function cutoutFlatBackground(
  bytes: Uint8Array,
  tuning: CutoutTuning = DEFAULT_CUTOUT_TUNING,
): Promise<CutoutResult> {
  const source = await sharp(bytes, { failOn: "error", limitInputPixels: 64_000_000 })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = source.info;
  const key = borderColour(source.data, width, height);
  const agreement = borderAgreement(source.data, width, height, key);

  if (agreement < KEY_BORDER_FLOOR) throw noBackdrop();

  const strategies: Array<CutoutReport["strategy"]> = agreement >= tuning.borderAgreement
    ? ["flood", "distance", "global"]
    // An uneven border means the flood would leak or stall; the looser
    // strategies do not depend on the frame being clean. This band is the
    // rescue zone: a real backdrop that simply was not painted evenly.
    : ["distance", "global", "flood"];

  let fallback: CutoutResult | undefined;
  for (const strategy of strategies) {
    const data = Buffer.from(source.data);
    applyStrategy(strategy, data, width, height, key, tuning);
    const report = describeCutout(data, width, height, key, {
      strategy,
      keyColour: rgbToHex(key.rgb),
      borderAgreement: agreement,
    });
    const result = {
      png: await sharp(data, { raw: { width, height, channels: 4 } })
        .png({ compressionLevel: 9 })
        .toBuffer(),
      report,
    };
    if (believable(report)) return result;
    fallback ??= result;
  }

  // Nothing convinced: this picture has no flat backdrop to remove. Saying so
  // is better than delivering an image that only looks cut out.
  void fallback;
  throw noBackdrop();
}

function noBackdrop(): ProcessingError {
  return new ProcessingError(
    "Could not prepare a transparent background: the model did not produce a flat backdrop. Simplify the prompt and try again.",
  );
}

/**
 * Whether a run is worth delivering.
 *
 * Both ends matter. A result that kept almost nothing has eaten the subject; a
 * result that cleared almost nothing never found a backdrop, and handing that
 * back as a successful cutout would be a lie the caller only discovers when
 * they place it on another picture.
 */
function believable(report: CutoutReport): boolean {
  return report.subjectShare >= MIN_SUBJECT_SHARE
    && report.subjectShare <= MAX_SUBJECT_SHARE
    && report.clearedShare >= MIN_CLEARED_SHARE;
}

function applyStrategy(
  strategy: CutoutReport["strategy"],
  data: Buffer,
  width: number,
  height: number,
  key: KeyColour,
  tuning: CutoutTuning,
): void {
  const pixelCount = width * height;
  const visited = new Uint8Array(pixelCount);
  const queue = new Int32Array(pixelCount);

  if (strategy === "flood") {
    floodFromBorder(data, width, height, key, tuning, visited, queue);
  } else {
    // Every matching pixel goes, wherever it sits. "distance" keeps the
    // channel-lead measure; "global" falls back to plain colour distance,
    // which is all that is left when the backdrop has no dominant channel.
    const wide = strategy === "global";
    for (let pixel = 0; pixel < pixelCount; pixel += 1) {
      const offset = pixel * 4;
      const share = wide
        ? distanceKeyness(data, offset, key)
        : keyness(data, offset, key, tuning);
      if (share <= 0) continue;
      visited[pixel] = 1;
      const alpha = 1 - share;
      data[offset + 3] = Math.round(alpha * 255);
      if (alpha > 0) unblend(data, offset, key, alpha);
    }
  }

  const preserved = new Uint8Array(pixelCount);
  resolveEnclosedRegions(data, width, height, visited, key, queue, preserved);
  suppressSpill(data, width, height, key, preserved, tuning);
  bleedEdgeColour(data, width, height);
}

/** Removal spreading inward from the frame; a backdrop-coloured detail inside the subject survives. */
function floodFromBorder(
  data: Buffer,
  width: number,
  height: number,
  key: KeyColour,
  tuning: CutoutTuning,
  visited: Uint8Array,
  queue: Int32Array,
): void {
  let head = 0;
  let tail = 0;
  const enqueue = (pixel: number) => {
    if (visited[pixel]) return;
    if (keyness(data, pixel * 4, key, tuning) <= 0) return;
    visited[pixel] = 1;
    queue[tail++] = pixel;
  };
  forEachBorderPixel(width, height, (offset) => enqueue(offset / 4));

  while (head < tail) {
    const pixel = queue[head++];
    const offset = pixel * 4;
    const share = keyness(data, offset, key, tuning);
    const alpha = 1 - share;
    data[offset + 3] = Math.round(alpha * 255);
    // What is left of a half-covered pixel is the subject blended with the
    // backdrop, so the backdrop's contribution is subtracted back out. Without
    // this the antenna keeps the green it was drawn against.
    if (alpha > 0) unblend(data, offset, key, alpha);
    const x = pixel % width;
    const y = (pixel - x) / width;
    if (x > 0) enqueue(pixel - 1);
    if (x < width - 1) enqueue(pixel + 1);
    if (y > 0) enqueue(pixel - width);
    if (y < height - 1) enqueue(pixel + width);
  }
}

function borderAgreement(data: Buffer, width: number, height: number, key: KeyColour): number {
  let matched = 0;
  let total = 0;
  forEachBorderPixel(width, height, (offset) => {
    total += 1;
    if (keyness(data, offset, key) > 0) matched += 1;
  });
  return total === 0 ? 0 : matched / total;
}

/** Measures the finished alpha so the result can be judged and reported. */
function describeCutout(
  data: Buffer,
  width: number,
  height: number,
  key: KeyColour,
  head: Pick<CutoutReport, "strategy" | "keyColour" | "borderAgreement">,
): CutoutReport {
  const total = width * height;
  let cleared = 0;
  let subject = 0;
  let spill = 0;
  for (let offset = 0; offset < data.length; offset += 4) {
    const alpha = data[offset + 3];
    if (alpha === 0) { cleared += 1; continue; }
    subject += alpha / 255;
    if (alpha >= 128 && channelLead(data[offset], data[offset + 1], data[offset + 2], key.channel) > 8) {
      spill += 1;
    }
  }
  return {
    ...head,
    borderAgreement: Number(head.borderAgreement.toFixed(3)),
    subjectShare: Number((subject / total).toFixed(4)),
    clearedShare: Number((cleared / total).toFixed(4)),
    visibleSpill: spill,
  };
}

function rgbToHex([r, g, b]: [number, number, number]): string {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * How much of a pixel is backdrop, from 1 (pure key colour) to 0 (subject).
 *
 * Measured on how far the key's own channel runs ahead of the other two rather
 * than on plain colour distance: a dark brown leg sits barely 150 units from
 * chroma green in RGB, so a distance wide enough to catch anti-aliased edges
 * also starts dissolving the subject. The channel lead separates them cleanly
 * — green backdrop scores high, brown scores below zero — and it varies almost
 * linearly across a blended edge, which is what makes it usable as coverage.
 */
function keyness(
  data: Buffer,
  offset: number,
  key: KeyColour,
  tuning: CutoutTuning = DEFAULT_CUTOUT_TUNING,
): number {
  if (key.lead < KEY_MIN_LEAD) {
    const distance = colourDistance(data, offset, key.rgb);
    const share = (KEY_EDGE_DISTANCE - distance) / (KEY_EDGE_DISTANCE - KEY_SOLID_DISTANCE);
    return share <= 0 ? 0 : share >= 1 ? 1 : share;
  }
  const lead = channelLead(data[offset], data[offset + 1], data[offset + 2], key.channel);
  const share = (lead - tuning.subjectLead * key.lead)
    / ((KEY_PURE_LEAD - tuning.subjectLead) * key.lead);
  return share <= 0 ? 0 : share >= 1 ? 1 : share;
}

/**
 * Keyness measured on plain colour distance, whatever the backdrop is.
 *
 * The last resort: it dissolves subjects that merely sit near the backdrop in
 * RGB, so it only runs when the sharper measures have already been judged
 * unbelievable.
 */
function distanceKeyness(data: Buffer, offset: number, key: KeyColour): number {
  const distance = colourDistance(data, offset, key.rgb);
  const share = (KEY_EDGE_DISTANCE - distance) / (KEY_EDGE_DISTANCE - KEY_SOLID_DISTANCE);
  return share <= 0 ? 0 : share >= 1 ? 1 : share;
}

/** Removes the backdrop's contribution from a partly covered pixel. */
function unblend(data: Buffer, offset: number, key: KeyColour, alpha: number): void {
  for (let channel = 0; channel < 3; channel += 1) {
    const recovered = (data[offset + channel] - (1 - alpha) * key.rgb[channel]) / alpha;
    data[offset + channel] = recovered < 0 ? 0 : recovered > 255 ? 255 : recovered;
  }
}

/**
 * Takes the backdrop's colour cast off the edge of the cutout.
 *
 * Even after unblending, pixels the model drew as a soft transition hold a rim
 * of the key colour. Anything still leading with the key's channel next to a
 * transparent pixel gets pulled back level with its neighbours — limited to
 * that rim so a genuinely green subject keeps its colour.
 */
function suppressSpill(
  data: Buffer,
  width: number,
  height: number,
  key: KeyColour,
  preserved: Uint8Array,
  tuning: CutoutTuning = DEFAULT_CUTOUT_TUNING,
): void {
  const others = otherChannels(key.channel);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const pixel = y * width + x;
      const offset = pixel * 4;
      if (data[offset + 3] === 0 || preserved[pixel]) continue;
      const lead = channelLead(data[offset], data[offset + 1], data[offset + 2], key.channel);
      if (lead <= KEY_SPILL_LEAD * key.lead) continue;
      const ceiling = Math.max(data[offset + others[0]], data[offset + others[1]]);
      const value = data[offset + key.channel];
      // Two corrections, and the stronger one wins so the result never gets
      // laxer as it moves away from the edge. Against the silhouette the cast
      // is taken off completely, tapering inwards; everywhere else the
      // backdrop's bounce — worst in dense hair — is capped, leaving a warm or
      // olive body its own hue.
      const distance = distanceToTransparent(data, width, height, x, y);
      const strength = distance <= KEY_SPILL_RADIUS ? 1 - (distance - 1) / tuning.spillRadius : 0;
      const tapered = value - strength * (value - ceiling);
      const capped = Math.min(value, ceiling + KEY_BOUNCE_LEAD * key.lead);
      data[offset + key.channel] = Math.round(Math.min(tapered, capped));
    }
  }
}

/**
 * Pushes the subject's colour outwards into the pixels the key removed.
 *
 * A fully transparent pixel still carries the RGB it was keyed from — chroma
 * green — and nothing in the PNG says to ignore it. Anything that scales,
 * premultiplies or previews the file without honouring alpha first drags that
 * green back into view along every edge. Repainting the cleared area with the
 * nearest surviving colour makes the hidden channels harmless whatever the
 * consumer does with them.
 */
function bleedEdgeColour(data: Buffer, width: number, height: number): void {
  const pixelCount = width * height;
  const source = new Int32Array(pixelCount).fill(-1);
  const queue = new Int32Array(pixelCount);
  let head = 0;
  let tail = 0;
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    if (data[pixel * 4 + 3] === 0) continue;
    source[pixel] = pixel;
    queue[tail++] = pixel;
  }
  if (tail === 0 || tail === pixelCount) return;

  while (head < tail) {
    const pixel = queue[head++];
    const origin = source[pixel] * 4;
    const x = pixel % width;
    const y = (pixel - x) / width;
    const spread = (neighbour: number) => {
      if (source[neighbour] !== -1) return;
      source[neighbour] = source[pixel];
      const offset = neighbour * 4;
      data[offset] = data[origin];
      data[offset + 1] = data[origin + 1];
      data[offset + 2] = data[origin + 2];
      queue[tail++] = neighbour;
    };
    if (x > 0) spread(pixel - 1);
    if (x < width - 1) spread(pixel + 1);
    if (y > 0) spread(pixel - width);
    if (y < height - 1) spread(pixel + width);
  }
}

/** Chebyshev distance to the nearest see-through pixel, capped at the radius. */
function distanceToTransparent(
  data: Buffer,
  width: number,
  height: number,
  x: number,
  y: number,
): number {
  for (let radius = 1; radius <= KEY_SPILL_RADIUS; radius += 1) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height - 1, y + radius);
    const left = Math.max(0, x - radius);
    const right = Math.min(width - 1, x + radius);
    for (let row = top; row <= bottom; row += 1) {
      const edgeRow = row === top || row === bottom;
      for (let column = left; column <= right; column += 1) {
        if (!edgeRow && column !== left && column !== right) continue;
        if (data[(row * width + column) * 4 + 3] < 250) return radius;
      }
    }
  }
  return KEY_SPILL_RADIUS + 1;
}

function channelLead(red: number, green: number, blue: number, channel: number): number {
  const value = channel === 0 ? red : channel === 1 ? green : blue;
  const others = otherChannels(channel);
  const rgb = [red, green, blue];
  return value - Math.max(rgb[others[0]], rgb[others[1]]);
}

function otherChannels(channel: number): [number, number] {
  return channel === 0 ? [1, 2] : channel === 1 ? [0, 2] : [0, 1];
}

/** Largest share of the frame an enclosed key-coloured island may lose. */
const KEY_POCKET_SHARE = 0.01;
/** Coverage at which a pixel joins the island being examined. */
const KEY_ISLAND_MIN = 0.35;
/** An island needs a core this pure before it counts as trapped backdrop. */
const KEY_POCKET_PURITY = 0.85;

/**
 * Resolves backdrop the flood from the frame could not reach.
 *
 * Antennae and the hairs on a head trap the backdrop in gaps that no path
 * from the border can enter, so it stays as green flecks in the middle of the
 * cutout. Each trapped island is cleared the same way the connected backdrop
 * was — coverage, then unblending — as long as it is small and has a core of
 * near-pure backdrop in it.
 *
 * An island that is large and pure is a subject that happens to share the
 * backdrop's colour: it is kept, and marked so the spill pass leaves it alone
 * rather than draining the colour out of it.
 */
function resolveEnclosedRegions(
  data: Buffer,
  width: number,
  height: number,
  visited: Uint8Array,
  key: KeyColour,
  island: Int32Array,
  preserved: Uint8Array,
): void {
  const limit = Math.max(1, Math.round(width * height * KEY_POCKET_SHARE));
  for (let start = 0; start < width * height; start += 1) {
    if (visited[start] || keyness(data, start * 4, key) < KEY_ISLAND_MIN) continue;
    let head = 0;
    let tail = 0;
    let purest = 0;
    visited[start] = 1;
    island[tail++] = start;
    while (head < tail) {
      const pixel = island[head++];
      purest = Math.max(purest, keyness(data, pixel * 4, key));
      const x = pixel % width;
      const y = (pixel - x) / width;
      const neighbours = [
        x > 0 ? pixel - 1 : -1,
        x < width - 1 ? pixel + 1 : -1,
        y > 0 ? pixel - width : -1,
        y < height - 1 ? pixel + width : -1,
      ];
      for (const neighbour of neighbours) {
        if (neighbour < 0 || visited[neighbour]) continue;
        if (keyness(data, neighbour * 4, key) < KEY_ISLAND_MIN) continue;
        visited[neighbour] = 1;
        island[tail++] = neighbour;
      }
    }
    if (purest < KEY_POCKET_PURITY) continue;
    if (tail > limit) {
      for (let index = 0; index < tail; index += 1) preserved[island[index]] = 1;
      continue;
    }
    for (let index = 0; index < tail; index += 1) {
      const offset = island[index] * 4;
      const alpha = 1 - keyness(data, offset, key);
      data[offset + 3] = Math.round(alpha * 255);
      if (alpha > 0) unblend(data, offset, key, alpha);
    }
  }
}

function forEachBorderPixel(
  width: number,
  height: number,
  visit: (offset: number) => void,
): void {
  for (let x = 0; x < width; x += 1) {
    visit((x) * 4);
    visit((x + (height - 1) * width) * 4);
  }
  for (let y = 1; y < height - 1; y += 1) {
    visit((y * width) * 4);
    visit((y * width + width - 1) * 4);
  }
}

/** The most common border shade, averaged over the pixels that voted for it. */
function borderColour(data: Buffer, width: number, height: number): KeyColour {
  const buckets = new Map<number, [number, number, number, number]>();
  forEachBorderPixel(width, height, (offset) => {
    const bucket = ((data[offset] >> 5) << 10) | ((data[offset + 1] >> 5) << 5) | (data[offset + 2] >> 5);
    const entry = buckets.get(bucket) ?? [0, 0, 0, 0];
    entry[0] += data[offset];
    entry[1] += data[offset + 1];
    entry[2] += data[offset + 2];
    entry[3] += 1;
    buckets.set(bucket, entry);
  });
  let winner: [number, number, number, number] = [0, 0, 0, 1];
  for (const entry of buckets.values()) {
    if (entry[3] > winner[3]) winner = entry;
  }
  const rgb: [number, number, number] = [
    winner[0] / winner[3],
    winner[1] / winner[3],
    winner[2] / winner[3],
  ];
  let channel = 0;
  let lead = -Infinity;
  for (let candidate = 0; candidate < 3; candidate += 1) {
    const value = channelLead(rgb[0], rgb[1], rgb[2], candidate);
    if (value > lead) { lead = value; channel = candidate; }
  }
  return { rgb, channel, lead };
}

function colourDistance(data: Buffer, offset: number, key: [number, number, number]): number {
  const dr = data[offset] - key[0];
  const dg = data[offset + 1] - key[1];
  const db = data[offset + 2] - key[2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/** The backdrop a cutout is laid on before it is sent to be edited. */
/**
 * The backdrops a subject can be rendered against.
 *
 * Green is the default because it is furthest from skin and most product
 * colours. It is exactly wrong for a green subject, which disappears with the
 * background, so magenta is kept for those jobs — and blue for the subject
 * that is somehow both, where neither of the first two is safe.
 */
export const KEY_BACKDROPS = { green: "#00b140", magenta: "#ff00ff", blue: "#0047ff" } as const;
export type KeyBackdrop = keyof typeof KEY_BACKDROPS;
export const KEY_BACKDROP = KEY_BACKDROPS.green;

/** Whether a picture carries any see-through pixels at all. */
export async function hasTransparency(bytes: Uint8Array): Promise<boolean> {
  const image = sharp(bytes, { failOn: "error", limitInputPixels: 64_000_000 });
  const { hasAlpha } = await image.metadata();
  if (!hasAlpha) return false;
  const { isOpaque } = await image.stats();
  return !isOpaque;
}

/**
 * Puts a cutout back on a keyable backdrop.
 *
 * The gateway answers with an opaque picture no matter what it was given, so
 * a transparent source edited as-is comes back with its empty areas filled in
 * — black, usually. Sending the emptiness as flat chroma green instead means
 * the same keying that produces a cutout can restore it afterwards.
 */
export async function flattenOntoBackdrop(
  bytes: Uint8Array,
  backdrop: KeyBackdrop = "green",
): Promise<Buffer> {
  return sharp(bytes, { failOn: "error", limitInputPixels: 64_000_000 })
    .flatten({ background: KEY_BACKDROPS[backdrop] })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

/** How far the seam between kept and redrawn pixels is softened. */
const BLEND_FEATHER = 2.5;

/**
 * Keeps everything outside the marked area exactly as it was.
 *
 * A masked edit comes back as a whole new picture: the marked area is redrawn,
 * but so is everything else, a little — recompressed, nudged, regraded. Since
 * the point of marking an area is that only it changes, the result is blended
 * back through the mask, and the rest of the image is the original's own
 * pixels rather than the model's impression of them.
 */
export async function blendThroughMask(
  original: Uint8Array,
  rendered: Uint8Array,
  mask: Uint8Array,
): Promise<Buffer> {
  const source = sharp(original, { failOn: "error", limitInputPixels: 64_000_000 }).ensureAlpha();
  const { data: base, info } = await source.raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;

  const patch = await sharp(rendered, { failOn: "error", limitInputPixels: 64_000_000 })
    .resize(width, height, { fit: "fill" })
    .ensureAlpha()
    .raw()
    .toBuffer();

  // The API's convention: transparent means "redraw here". Blurring the
  // channel first turns the brush's hard rim into a soft handover.
  const cover = await sharp(mask, { failOn: "error", limitInputPixels: 64_000_000 })
    .resize(width, height, { fit: "fill" })
    .ensureAlpha()
    .extractChannel("alpha")
    .blur(BLEND_FEATHER)
    .raw()
    .toBuffer();

  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const keep = cover[pixel] / 255;
    if (keep >= 0.999) continue;
    const offset = pixel * 4;
    for (let channel = 0; channel < 4; channel += 1) {
      data(base, offset + channel, base[offset + channel] * keep + patch[offset + channel] * (1 - keep));
    }
  }

  return sharp(base, { raw: { width, height, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

const data = (buffer: Buffer, index: number, value: number) => {
  buffer[index] = value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
};

/** Node Buffers are views into a shared pool; Blob needs an exact slice. */

/**
 * Words that mean the subject itself may be the backdrop's colour.
 *
 * A green product on a green screen is keyed away with the background, and no
 * amount of tuning recovers it. Spotting the risk in the prompt and rendering
 * against a colour the subject cannot share is the only fix that works — so
 * each backdrop carries the vocabulary that rules it out.
 */
const GREEN_SUBJECT = [
  "yeşil", "yesil", "çimen", "cimen", "çim", "yaprak", "zümrüt", "zumrut",
  "green", "emerald", "lime", "grass", "leaf", "foliage", "mint", "olive",
];

const MAGENTA_SUBJECT = [
  "pembe", "mor", "eflatun", "fuşya", "fusya", "leylak", "menekşe", "menekse",
  "magenta", "pink", "purple", "violet", "fuchsia", "lilac", "orchid", "plum",
];

const BLUE_SUBJECT = [
  "mavi", "lacivert", "turkuaz", "gökyüzü", "gokyuzu", "deniz", "kot",
  "blue", "navy", "azure", "cyan", "teal", "turquoise", "denim", "sky",
];

export type KeyBackdropChoice = "green" | "magenta" | "blue";

/**
 * Which backdrop this subject can safely be rendered against.
 *
 * Green first because it is furthest from skin and from most product colours.
 * When the prompt says the subject is green, magenta takes over; when it is
 * both green and magenta-ish — a lilac orchid on a leafy stem — blue is the
 * one colour left that neither claims. If the prompt somehow names all three,
 * green is still the best key to work with.
 */
export function backdropFor(prompt: string): KeyBackdropChoice {
  const value = ` ${prompt.toLocaleLowerCase("tr")} `;
  const hits = (words: string[]) => words.some((needle) => value.includes(needle));
  if (!hits(GREEN_SUBJECT)) return "green";
  if (!hits(MAGENTA_SUBJECT)) return "magenta";
  if (!hits(BLUE_SUBJECT)) return "blue";
  return "green";
}

// ---------------------------------------------------------------------------
// Mask normalisation and the mask guide
// ---------------------------------------------------------------------------

/**
 * Converts an externally supplied mask to the convention used here: transparent pixel = area to change.
 * In a fully opaque (black-and-white painted) mask, the light colour counts as the area to change.
 * A mask with no area to change, or one that changes everything, is rejected.
 */
export async function normalizeMask(bytes: Uint8Array): Promise<Buffer> {
  let image: Sharp;
  let info: Metadata;
  try {
    image = sharp(bytes, { failOn: "error", limitInputPixels: 64_000_000 });
    info = await image.metadata();
  } catch {
    throw new ProcessingError("Could not read the mask image");
  }
  if (!info.width || !info.height) throw new ProcessingError("Could not read the mask image");
  const transparent = await hasTransparency(bytes).catch(() => false);
  const alpha = transparent
    ? await sharp(bytes).ensureAlpha().extractChannel("alpha").raw().toBuffer()
    : await sharp(bytes).flatten({ background: "#000" }).greyscale().negate().raw().toBuffer();
  let change = 0;
  for (let i = 0; i < alpha.length; i += 1) if (alpha[i]! < 128) change += 1;
  const share = change / alpha.length;
  if (share < 0.0005) throw new ProcessingError("The mask has no area to change: paint the region to change transparent or white");
  if (share > 0.995) throw new ProcessingError("The mask covers everything: use an edit without a mask");
  const rgba = Buffer.alloc(info.width * info.height * 4);
  for (let i = 0; i < alpha.length; i += 1) rgba[i * 4 + 3] = alpha[i]!;
  return sharp(rgba, { raw: { width: info.width, height: info.height, channels: 4 } }).png({ compressionLevel: 9 }).toBuffer();
}

/** The guide the model sees: the original image with the region to change painted magenta */
export async function maskGuide(original: Uint8Array, mask: Uint8Array): Promise<Buffer> {
  const { width, height } = await imageSize(original);
  const alpha = await sharp(mask).resize(width, height, { fit: "fill" }).ensureAlpha().extractChannel("alpha").raw().toBuffer();
  const overlay = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    overlay[i * 4] = 255;
    overlay[i * 4 + 2] = 255;
    overlay[i * 4 + 3] = Math.round((255 - alpha[i]!) * 0.55);
  }
  return sharp(original)
    .flatten({ background: "#808080" })
    .composite([{ input: overlay, raw: { width, height, channels: 4 } }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}
