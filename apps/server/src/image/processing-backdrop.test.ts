import { describe, expect, it } from "vitest";
import { KEY_BACKDROPS, backdropFor } from "./processing.js";

describe("backdropFor", () => {
  it("keys against green when nothing in the prompt claims that colour", () => {
    expect(backdropFor("a ceramic coffee mug")).toBe("green");
  });

  it("moves to magenta when the subject itself is green", () => {
    expect(backdropFor("a lime green sneaker")).toBe("magenta");
  });

  it("falls through to blue when the subject is both green and magenta-ish", () => {
    expect(backdropFor("a purple orchid on a green stem")).toBe("blue");
  });

  it("recognises Turkish colour words", () => {
    expect(backdropFor("kırmızı spor araba")).toBe("green");
    expect(backdropFor("yeşil bir elma")).toBe("magenta");
    expect(backdropFor("mor orkide, yeşil sapıyla")).toBe("blue");
  });

  it("comes back to green when the prompt names every key colour", () => {
    expect(backdropFor("green, pink and blue striped fabric")).toBe("green");
  });

  it("only ever names a backdrop that exists", () => {
    for (const prompt of ["cat", "green cat", "purple green cat", "blue purple green cat", "yeşil kedi"]) {
      expect(KEY_BACKDROPS[backdropFor(prompt)]).toMatch(/^#[0-9a-f]{6}$/);
    }
  });
});
