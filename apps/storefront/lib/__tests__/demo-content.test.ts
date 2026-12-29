import { describe, it, expect } from "vitest";
import { demoContentFor } from "../design-templates/demo-content";

describe("A5 demo content seed", () => {
  it("food/gur get Bangla labelled seed with weight + prices", () => {
    for (const id of ["food", "gur"]) {
      const demo = demoContentFor(id);
      expect(demo.badge).toBe("ডেমো");
      expect(demo.slides.length).toBeGreaterThanOrEqual(3);
      expect(demo.categories.length).toBeGreaterThanOrEqual(4);
      expect(demo.products.length).toBe(4);
      for (const p of demo.products) {
        expect(p.weight).not.toBe("");
        expect(p.originalPrice).toBeGreaterThan(p.price);
      }
    }
  });

  it("unknown/classic templates get the generic seed, never food copy", () => {
    expect(demoContentFor("classic").badge).toBe("Demo");
    expect(demoContentFor(undefined).badge).toBe("Demo");
  });

  it("seed carries no image URLs (gradient ghost, no fake photo)", () => {
    const json = JSON.stringify([demoContentFor("food"), demoContentFor("classic")]);
    expect(json).not.toMatch(/https?:|\.jpg|\.png|\.webp/);
  });
});
