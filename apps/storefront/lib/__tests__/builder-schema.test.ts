import { describe, expect, it } from "vitest";
import {
  SECTION_DEFS, defaultThemeDocument, enabledSections,
  parseThemeDocument, validateThemeDocument,
} from "../design-templates/builder-schema";

describe("builder schema (S1/S2 mirror of Rust validator)", () => {
  it("Classic and Essential defaults validate", () => {
    expect(validateThemeDocument(defaultThemeDocument("classic"))).toEqual([]);
    expect(validateThemeDocument(defaultThemeDocument("essential"))).toEqual([]);
    expect(validateThemeDocument(defaultThemeDocument("food"))).toEqual([]);
    expect(validateThemeDocument(defaultThemeDocument("gur"))).toEqual([]);
    expect(defaultThemeDocument("food").sections[0].variant).toBe("timeline");
  });

  it("rejects merchant code and unknown variant/setting", () => {
    const doc: any = defaultThemeDocument("classic");
    doc.customJs = "alert(1)";
    doc.sections[0].variant = "evil";
    doc.sections[0].settings.onclick = "x";
    expect(validateThemeDocument(doc)).toHaveLength(3);
    expect(parseThemeDocument(doc)).toBeNull();
  });

  it("checkout/cart/account are token-only, nesting cap 2, 20-section cap", () => {
    const doc: any = defaultThemeDocument("classic");
    doc.sections = [
      { id: "c", type: "checkout", variant: "x", enabled: true, settings: {} },
      { id: "f", type: "faq", variant: "accordion", enabled: true, settings: {},
        blocks: [{ question: "q", answer: "a", blocks: [] }] },
    ];
    const errors = validateThemeDocument(doc);
    expect(errors.some((e) => e.includes("token-only"))).toBe(true);
    expect(errors.some((e) => e.includes("nesting"))).toBe(true);
    doc.sections = Array.from({ length: 21 }, (_, i) => ({
      id: `s${i}`, type: "rich-text", variant: "plain", enabled: true, settings: {},
    }));
    expect(validateThemeDocument(doc).some((e) => e.includes("over 20"))).toBe(true);
  });

  it("Anek Bangla only; javascript: href rejected", () => {
    const doc: any = defaultThemeDocument("classic");
    doc.tokens = { fontFamily: "Hind Siliguri" };
    doc.sections[0].settings.ctaHref = "javascript:alert(1)";
    expect(validateThemeDocument(doc)).toHaveLength(2);
  });

  it("landing subset: order-form allowed once, header rejected", () => {
    const doc: any = {
      schema: 1, docType: "landing", templateId: "classic",
      templateVersion: "1.0.0", revision: 0,
      sections: [
        { id: "hero", type: "hero", variant: "split", enabled: true, settings: { heading: "Offer" } },
        { id: "order", type: "order-form", variant: "cod", enabled: true, settings: { showNote: true } },
      ],
    };
    expect(validateThemeDocument(doc)).toEqual([]);
    doc.header = { variant: "classic-bar", settings: {} };
    expect(validateThemeDocument(doc).length).toBeGreaterThan(0);
  });

  it("registry covers header/hero/category/rail/card/footer variants", () => {
    const byType = Object.fromEntries(SECTION_DEFS.map((d) => [d.type, d.variants]));
    expect(byType.header).toContain("search-first");
    expect(byType.hero).toContain("search-hero");
    expect(byType.category).toContain("chips-scroll");
    expect(byType["product-rail"]).toContain("carousel");
    expect(byType["product-card"]).toContain("compact-price");
    expect(byType.footer).toContain("mega-links");
  });

  it("enabledSections hides disabled and hero-none", () => {
    const doc = defaultThemeDocument("classic");
    doc.sections[0].variant = "none";
    doc.sections[1].enabled = false;
    const ids = enabledSections(doc).map((s) => s.id);
    expect(ids).not.toContain("hero");
    expect(ids).not.toContain("categories");
  });
});
