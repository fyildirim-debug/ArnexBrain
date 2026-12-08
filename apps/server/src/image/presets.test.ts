import { describe, expect, it } from "vitest";
import { IMAGE_PRESETS, PRESET_GROUPS, directPrompt, findPreset, searchPresets, wantsText } from "./presets.js";

describe("wantsText", () => {
  it("spots a direct request for lettering", () => {
    expect(wantsText("add the title underneath")).toBe(true);
    expect(wantsText("write congratulations at the bottom")).toBe(true);
    expect(wantsText("a short tagline on top")).toBe(true);
    expect(wantsText("with the CAPTION below")).toBe(true);
  });

  it("recognises Turkish requests for lettering", () => {
    expect(wantsText("Altında yazı olacak, tebrikler diye")).toBe(true);
    expect(wantsText("başlık ekle")).toBe(true);
    expect(wantsText("alt tarafa slogan yazsın")).toBe(true);
  });

  it("treats quoted wording as a request", () => {
    expect(wantsText('the word "Champion" on top')).toBe(true);
  });

  it("leaves ordinary prompts alone", () => {
    expect(wantsText("sports shoe on a matte black background")).toBe(false);
    expect(wantsText("misty forest, golden hour light")).toBe(false);
    expect(wantsText("mat siyah fonda spor ayakkabı")).toBe(false);
  });
});

describe("preset catalogue", () => {
  it("has unique ids", () => {
    const ids = IMAGE_PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("falls back to the free preset for an unknown id", () => {
    expect(findPreset("missing-preset").id).toBe("free");
  });

  it("passes a free-form prompt through untouched", () => {
    expect(directPrompt("free", "  a red balloon  ")).toBe("a red balloon");
  });

  it("wraps a subject in the preset's direction", () => {
    const directed = directPrompt("logo", "coffee shop");
    expect(directed).toContain("coffee shop");
    expect(directed.length).toBeGreaterThan(200);
  });
});

describe("searchPresets", () => {
  it("matches English label and description text case-insensitively", () => {
    expect(searchPresets("FAVICON").map((preset) => preset.id)).toContain("favicon");
    expect(searchPresets("illustration").length).toBeGreaterThan(0);
  });

  it("returns nothing for an empty or unmatched term", () => {
    expect(searchPresets("   ")).toEqual([]);
    expect(searchPresets("zzzz-no-such-preset")).toEqual([]);
  });

  it("only uses English group ids that have labels", () => {
    const groups = new Set(PRESET_GROUPS.map((group) => group.id));
    for (const preset of IMAGE_PRESETS) expect(groups.has(preset.group)).toBe(true);
  });
});
