import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  blendThroughMask,
  conformFrame,
  cutoutFlatBackground,
  flattenOntoBackdrop,
  hasTransparency,
} from "./processing.js";

describe("editing a cutout", () => {
  /** A red square floating on nothing — what a keyed generation leaves behind. */
  async function cutout(): Promise<Buffer> {
    const size = 64;
    const raw = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const offset = (y * size + x) * 4;
        const inside = x > 20 && x < 44 && y > 20 && y < 44;
        raw[offset] = inside ? 214 : 0;
        raw[offset + 1] = inside ? 40 : 0;
        raw[offset + 2] = inside ? 40 : 0;
        raw[offset + 3] = inside ? 255 : 0;
      }
    }
    return sharp(raw, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
  }

  it("knows a cutout from a filled picture", async () => {
    expect(await hasTransparency(await cutout())).toBe(true);
    expect(await hasTransparency(await solid(32, 32))).toBe(false);
  });

  it("survives the trip out to the backdrop and back", async () => {
    // What the pipeline does to a cutout that is about to be edited: lay it on
    // the keyable backdrop, then key that backdrop out of the answer.
    const onBackdrop = await flattenOntoBackdrop(await cutout());
    expect(await hasTransparency(onBackdrop)).toBe(false);

    const restored = (await cutoutFlatBackground(onBackdrop)).png;
    const { data, info } = await sharp(restored).raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number) => (y * info.width + x) * 4;
    expect(data[at(2, 2) + 3]).toBe(0);
    expect(data[at(32, 32) + 3]).toBe(255);
    expect(data[at(32, 32)]).toBeGreaterThan(180);
  });
});

describe("blendThroughMask", () => {
  const size = 64;
  const fill = (r: number, g: number, b: number) => sharp({
    create: { width: size, height: size, channels: 4, background: { r, g, b, alpha: 1 } },
  }).png().toBuffer();

  /** Opaque where the picture must be kept, clear where it may be redrawn. */
  async function maskWithHole(): Promise<Buffer> {
    const raw = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const offset = (y * size + x) * 4;
        const inside = Math.hypot(x - size / 2, y - size / 2) < 14;
        raw[offset + 3] = inside ? 0 : 255;
      }
    }
    return sharp(raw, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
  }

  it("takes the redrawn pixels only where the mask was painted", async () => {
    const blended = await blendThroughMask(
      await fill(20, 40, 200),
      await fill(220, 30, 30),
      await maskWithHole(),
    );
    const { data, info } = await sharp(blended).raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number) => (y * info.width + x) * 4;

    // Centre of the marked circle takes the new picture.
    expect(data[at(32, 32)]).toBeGreaterThan(200);
    // A corner well outside it keeps the original, pixel for pixel.
    expect([data[at(2, 2)], data[at(2, 2) + 1], data[at(2, 2) + 2]]).toEqual([20, 40, 200]);
  });

  it("hands over gradually instead of leaving a cut edge", async () => {
    const blended = await blendThroughMask(
      await fill(20, 40, 200),
      await fill(220, 30, 30),
      await maskWithHole(),
    );
    const { data, info } = await sharp(blended).raw().toBuffer({ resolveWithObject: true });
    const seam = data[((32 * info.width) + 46) * 4];
    expect(seam).toBeGreaterThan(20);
    expect(seam).toBeLessThan(220);
  });
});

const solid = (width: number, height: number) => sharp({
  create: { width, height, channels: 4, background: { r: 90, g: 90, b: 90, alpha: 1 } },
}).png().toBuffer();

describe("conformFrame", () => {
  it("crops a square render to the frame the preset promises", async () => {
    // What the gateway actually returns for a 16:9 hero request.
    const framed = await conformFrame(await solid(1254, 1254), { width: 1920, height: 1080 });
    const { width, height } = await sharp(framed).metadata();
    expect(width! / height!).toBeCloseTo(1920 / 1080, 2);
  });

  it("never scales a render up to hit the promised size", async () => {
    const framed = await conformFrame(await solid(1254, 1254), { width: 1920, height: 1080 });
    const { width } = await sharp(framed).metadata();
    expect(width).toBeLessThanOrEqual(1254);
  });

  it("scales down to the promised size when the render is larger", async () => {
    const framed = await conformFrame(await solid(1254, 1254), { width: 512, height: 512 });
    const { width, height } = await sharp(framed).metadata();
    expect([width, height]).toEqual([512, 512]);
  });

  it("keeps the alpha channel of a cutout it reframes", async () => {
    const cutout = await sharp({
      create: { width: 800, height: 800, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    }).png().toBuffer();
    const framed = await conformFrame(cutout, { width: 512, height: 512 });
    expect((await sharp(framed).metadata()).hasAlpha).toBe(true);
  });
});

/** A red square centred on the chroma green the prompt asks the model for. */
async function renderOnChroma(size = 64, subject = 24): Promise<Buffer> {
  const inset = Math.round((size - subject) / 2);
  return sharp({
    create: { width: size, height: size, channels: 4, background: { r: 0, g: 177, b: 64, alpha: 1 } },
  })
    .composite([{
      input: {
        create: { width: subject, height: subject, channels: 4, background: { r: 214, g: 40, b: 40, alpha: 1 } },
      },
      left: inset,
      top: inset,
    }])
    .png()
    .toBuffer();
}

describe("cutoutFlatBackground edges", () => {
  /**
   * A thin dark shape drawn against chroma green with anti-aliased edges —
   * the antenna-and-leg case, where the outline pixels are a blend of subject
   * and backdrop and used to survive as a green fringe.
   */
  async function antennaOnChroma(): Promise<Buffer> {
    const size = 64;
    const key = [0, 177, 64];
    const subject = [58, 44, 34];
    const raw = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        // Coverage falls off over two pixels on each side of a 3px stroke.
        const distance = Math.abs(x - size / 2);
        const coverage = distance <= 1.5 ? 1 : distance >= 3.5 ? 0 : (3.5 - distance) / 2;
        const offset = (y * size + x) * 4;
        for (let channel = 0; channel < 3; channel += 1) {
          raw[offset + channel] = Math.round(subject[channel] * coverage + key[channel] * (1 - coverage));
        }
        raw[offset + 3] = 255;
      }
    }
    return sharp(raw, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
  }

  it("leaves no green fringe along a blended edge", async () => {
    const cut = (await cutoutFlatBackground(await antennaOnChroma())).png;
    const { data, info } = await sharp(cut).raw().toBuffer({ resolveWithObject: true });

    let worstLead = -255;
    let visible = 0;
    for (let offset = 0; offset < data.length; offset += 4) {
      if (data[offset + 3] === 0) continue;
      visible += 1;
      worstLead = Math.max(worstLead, data[offset + 1] - Math.max(data[offset], data[offset + 2]));
    }
    expect(visible).toBeGreaterThan(0);
    // Every pixel that still shows must be brown-ish: green never leads.
    expect(worstLead).toBeLessThanOrEqual(0);
    // And the stroke itself survives at full opacity in the middle.
    expect(data[(32 * info.width + 32) * 4 + 3]).toBe(255);
  });

  it("leaves no key colour hidden under the cleared pixels", async () => {
    // Consumers that resize or premultiply without honouring alpha first read
    // the RGB of transparent pixels; it must not still be chroma green.
    const cut = (await cutoutFlatBackground(await antennaOnChroma())).png;
    const { data } = await sharp(cut).raw().toBuffer({ resolveWithObject: true });

    let worstHiddenLead = -255;
    let cleared = 0;
    for (let offset = 0; offset < data.length; offset += 4) {
      if (data[offset + 3] !== 0) continue;
      cleared += 1;
      worstHiddenLead = Math.max(worstHiddenLead, data[offset + 1] - Math.max(data[offset], data[offset + 2]));
    }
    expect(cleared).toBeGreaterThan(0);
    expect(worstHiddenLead).toBeLessThanOrEqual(0);
  });

  it("clears backdrop trapped between hairs and tames the bounce it casts", async () => {
    // A body far from the frame, holding a gap the flood cannot reach and a
    // patch tinted by light bouncing off the backdrop — the head-region case.
    const size = 64;
    const key = { r: 0, g: 177, b: 64 };
    const body = await sharp({
      create: { width: 40, height: 40, channels: 4, background: { r: 70, g: 60, b: 50, alpha: 1 } },
    }).png().toBuffer();
    const gap = await sharp({
      create: { width: 3, height: 3, channels: 4, background: { ...key, alpha: 1 } },
    }).png().toBuffer();
    const bounced = await sharp({
      create: { width: 6, height: 6, channels: 4, background: { r: 70, g: 120, b: 70, alpha: 1 } },
    }).png().toBuffer();
    const framed = await sharp({
      create: { width: size, height: size, channels: 4, background: { ...key, alpha: 1 } },
    })
      .composite([
        { input: body, left: 12, top: 12 },
        { input: gap, left: 30, top: 30 },
        { input: bounced, left: 18, top: 18 },
      ])
      .png()
      .toBuffer();

    const cut = (await cutoutFlatBackground(framed)).png;
    const { data, info } = await sharp(cut).raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number) => (y * info.width + x) * 4;

    // The trapped gap goes, even though no path from the frame reaches it.
    expect(data[at(31, 31) + 3]).toBe(0);
    // The body around it stays whole.
    expect(data[at(20, 40) + 3]).toBe(255);
    // And the bounced patch keeps its pixels but loses the green cast.
    const patch = at(21, 21);
    expect(data[patch + 3]).toBe(255);
    expect(data[patch + 1] - Math.max(data[patch], data[patch + 2])).toBeLessThanOrEqual(15);
  });

  it("fades coverage across the blend instead of cutting a hard step", async () => {
    const cut = (await cutoutFlatBackground(await antennaOnChroma())).png;
    const { data, info } = await sharp(cut).raw().toBuffer({ resolveWithObject: true });
    const alphaAt = (x: number) => data[(32 * info.width + x) * 4 + 3];

    expect(alphaAt(28)).toBe(0);
    expect(alphaAt(30)).toBeGreaterThan(0);
    expect(alphaAt(30)).toBeLessThan(255);
    expect(alphaAt(32)).toBe(255);
  });
});

describe("cutoutFlatBackground", () => {
  it("clears the flat backdrop and leaves the subject opaque", async () => {
    const cut = (await cutoutFlatBackground(await renderOnChroma())).png;
    const { data, info } = await sharp(cut).raw().toBuffer({ resolveWithObject: true });
    const alphaAt = (x: number, y: number) => data[(y * info.width + x) * 4 + 3];

    expect(alphaAt(0, 0)).toBe(0);
    expect(alphaAt(info.width - 1, info.height - 1)).toBe(0);
    expect(alphaAt(32, 32)).toBe(255);
  });

  it("keeps a large backdrop-coloured area that the frame cannot reach", async () => {
    // A wide green field walled off inside the subject reads as part of the
    // subject, not as backdrop the flood missed.
    const framed = await sharp(await renderOnChroma(64, 48))
      .composite([{
        input: {
          create: { width: 24, height: 24, channels: 4, background: { r: 0, g: 177, b: 64, alpha: 1 } },
        },
        left: 20,
        top: 20,
      }])
      .png()
      .toBuffer();

    const cut = (await cutoutFlatBackground(framed)).png;
    const { data, info } = await sharp(cut).raw().toBuffer({ resolveWithObject: true });
    expect(data[(32 * info.width + 32) * 4 + 3]).toBe(255);
  });

  it("clears a small pocket of backdrop walled off by the subject", async () => {
    // What a strap or handle leaves behind: a scrap of backdrop the flood
    // cannot reach from the frame, which would otherwise sit in the cutout.
    const framed = await sharp(await renderOnChroma(64, 48))
      .composite([{
        input: {
          create: { width: 4, height: 4, channels: 4, background: { r: 0, g: 177, b: 64, alpha: 1 } },
        },
        left: 30,
        top: 30,
      }])
      .png()
      .toBuffer();

    const cut = (await cutoutFlatBackground(framed)).png;
    const { data, info } = await sharp(cut).raw().toBuffer({ resolveWithObject: true });
    expect(data[(31 * info.width + 31) * 4 + 3]).toBe(0);
    expect(data[(20 * info.width + 20) * 4 + 3]).toBe(255);
  });

  it("rescues a backdrop that is real but unevenly painted", async () => {
    // The model drew the green, then shaded it: the border no longer agrees
    // with itself, so the flood stalls. Before the fallback chain this lost
    // the whole job; the subject is still plainly there to be cut.
    const size = 96;
    const raw = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const offset = (y * size + x) * 4;
        const inSubject = x > 30 && x < 66 && y > 30 && y < 66;
        // A gradient across the green: still green, never uniform.
        const shade = Math.round((x / size) * 70);
        raw[offset] = inSubject ? 150 : 0;
        raw[offset + 1] = inSubject ? 90 : 140 + shade;
        raw[offset + 2] = inSubject ? 60 : 40;
        raw[offset + 3] = 255;
      }
    }
    const framed = await sharp(raw, { raw: { width: size, height: size, channels: 4 } })
      .png()
      .toBuffer();

    const { png, report } = await cutoutFlatBackground(framed);
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    // The subject survived and the backdrop is gone.
    expect(data[(48 * info.width + 48) * 4 + 3]).toBe(255);
    expect(data[(5 * info.width + 5) * 4 + 3]).toBe(0);
    expect(report.clearedShare).toBeGreaterThan(0.5);
    expect(report.subjectShare).toBeGreaterThan(0.05);
  });

  it("reports what it did, so a bad run can be recognised later", async () => {
    const { report } = await cutoutFlatBackground(await renderOnChroma());
    expect(["flood", "distance", "global"]).toContain(report.strategy);
    expect(report.keyColour).toMatch(/^#[0-9a-f]{6}$/);
    expect(report.borderAgreement).toBeGreaterThan(0.9);
    expect(report.visibleSpill).toBe(0);
  });

  it("refuses an image whose background was never flat", async () => {
    // A scene the model rendered normally: colour varies across the frame, so
    // there is no single backdrop to key and guessing one would eat the image.
    const size = 64;
    const raw = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const offset = (y * size + x) * 4;
        raw[offset] = (x * 4) % 256;
        raw[offset + 1] = (y * 4) % 256;
        raw[offset + 2] = ((x + y) * 2) % 256;
        raw[offset + 3] = 255;
      }
    }
    const scene = await sharp(raw, { raw: { width: size, height: size, channels: 4 } })
      .png()
      .toBuffer();

    await expect(cutoutFlatBackground(scene)).rejects.toThrow(/Could not prepare a transparent background/);
  });
});
