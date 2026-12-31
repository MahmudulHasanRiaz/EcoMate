import { describe, it, expect } from "vitest";
import { demoContentFor } from "../design-templates/demo-content";

describe("A5 demo content seed", () => {
  it("food/gur get Bangla labelled seed with weight + prices", () => {
    for (const id of ["food", "gur"]) {
      const demo = demoContentFor(id);
      expect(demo.badge).toBe("ডেমো");
      expect(demo.slides.length).toBeGreaterThanOrEqual(3);
      expect(demo.categories.length).toBeGreaterThanOrEqual(4);
      expect(demo.products.length).toBe(6);
      for (const p of demo.products) {
        expect(p.originalPrice).toBeGreaterThanOrEqual(p.price);
      }
      // Reference identity/content/images, not invented seed.
      expect(demo.identity.name).toBe("ফুড লাভার");
      expect(demo.identity.logo).toBe("/templates/food/logo.webp");
      expect(demo.slides[0].title).toBe("শীতের প্রথম ব্যাচ");
      expect(demo.slides).toHaveLength(4);
      expect(demo.slides.every((x) => x.image?.startsWith("/templates/food/hero-"))).toBe(true);
      expect(demo.categories).toHaveLength(8);
      expect(demo.products[0].name).toContain("বীজ গুড়");
      expect(demo.products.every((x) => x.image?.startsWith("/templates/food/demo/"))).toBe(true);
      expect(demo.products[3].name).toContain("কাটিমন আম");
      expect(demo.products[5].price).toBe(800);
    }
  });

  it("unknown/classic templates get the generic seed, never food copy", () => {
    expect(demoContentFor("classic").badge).toBe("Demo");
    expect(demoContentFor(undefined).badge).toBe("Demo");
  });

  it("no template image fallback export; category circles verified", () => {
    const cats = demoContentFor("food").categories;
    expect(cats.filter((c) => c.image).length).toBe(8);
  });

  it("generic seed carries no image URLs; food seed is reference-only", () => {
    expect(JSON.stringify(demoContentFor("classic"))).not.toMatch(/https?:|\.jpg|\.png|\.webp/);
    expect(demoContentFor("classic").identity.name).toBe("");
  });
});
