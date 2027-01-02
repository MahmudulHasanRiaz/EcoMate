import { describe, expect, it } from "vitest";
import {
  BLOCK_DEFS, SECTION_DEFS, defaultThemeDocument, enabledSections,
  normalizeThemeDocument, pageSections, parseThemeDocument,
  validateThemeDocument, withPageSections,
} from "../design-templates/builder-schema";
import { checkoutModeFromDocument, checkoutStyleFromDocument } from "../design-templates/checkout-style";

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

  it("checkout is never a section, nesting cap 2, 20-section cap", () => {
    const doc: any = defaultThemeDocument("classic");
    doc.sections = [
      { id: "c", type: "checkout", variant: "x", enabled: true, settings: {} },
      { id: "f", type: "faq", variant: "accordion", enabled: true, settings: {},
        blocks: [{ question: "q", answer: "a", blocks: [] }] },
    ];
    const errors = validateThemeDocument(doc);
    expect(errors.some((e) => e.includes("not a section"))).toBe(true);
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

  it("A4 checkout group: variants + popup, field-smuggling rejected", () => {
    expect(defaultThemeDocument("classic").checkout)
      .toEqual({ variant: "classic-split", settings: { popup: "center", mode: "page" } });
    expect(defaultThemeDocument("food").checkout)
      .toEqual({ variant: "single-column", settings: { popup: "bottom-sheet", mode: "popup" } });
    const doc: any = defaultThemeDocument("classic");
    doc.checkout = { variant: "summary-first", settings: { popup: "full-screen" } };
    expect(validateThemeDocument(doc)).toEqual([]);
    doc.checkout = { variant: "evil", settings: { popup: "center", hidePhone: true } };
    expect(validateThemeDocument(doc)).toHaveLength(2);
    const landing: any = { schema: 1, docType: "landing", templateId: "classic",
      templateVersion: "1.0.0", revision: 0, sections: [],
      checkout: { variant: "classic-split", settings: {} } };
    expect(validateThemeDocument(landing).length).toBeGreaterThan(0);
    // Render-time resolver: unknown/absent = Classic, never breaks.
    expect(checkoutStyleFromDocument(null)).toEqual({ variant: "classic-split", popup: "center" });
    expect(checkoutStyleFromDocument({ checkout: { variant: "x", settings: { popup: "y" } } }))
      .toEqual({ variant: "classic-split", popup: "center" });
    expect(checkoutStyleFromDocument(doc.checkout ? { checkout: { variant: "summary-first", settings: { popup: "bottom-sheet" } } } : null))
      .toEqual({ variant: "summary-first", popup: "bottom-sheet" });
    // Mode (Boss 2027-01-02): Food popup default, merchant can
    // choose Classic page; popup honoured only for Food.
    expect(checkoutModeFromDocument(defaultThemeDocument("food"))).toBe("popup");
    expect(checkoutModeFromDocument(defaultThemeDocument("classic"))).toBe("page");
    const foodPage: any = defaultThemeDocument("food");
    foodPage.checkout.settings.mode = "page";
    expect(validateThemeDocument(foodPage)).toEqual([]);
    expect(checkoutModeFromDocument(foodPage)).toBe("page");
    foodPage.checkout.settings.mode = "evil";
    expect(validateThemeDocument(foodPage)).toHaveLength(1);
    expect(checkoutModeFromDocument({ templateId: "classic",
      checkout: { variant: "classic-split", settings: { mode: "popup" } } })).toBe("page");
  });

  it("A6 reusable blocks: typed, legacy migrate, wrong-section rejected", () => {
    expect(BLOCK_DEFS.map((b) => b.type))
      .toEqual(["faq-item", "banner-tile", "text-block", "cta-block"]);
    const doc: any = defaultThemeDocument("classic");
    doc.sections = [
      { id: "faq", type: "faq", variant: "accordion", enabled: true, settings: {},
        blocks: [{ question: "legacy", answer: "a" },
                 { type: "faq-item", question: "typed", answer: "a" }] },
      { id: "story", type: "rich-text", variant: "plain", enabled: true, settings: {},
        blocks: [{ type: "text-block", heading: "H", body: "B" },
                 { type: "cta-block", label: "Go", href: "/products" },
                 { type: "faq-item", question: "reuse", answer: "a" }] },
    ];
    expect(validateThemeDocument(doc)).toEqual([]);
    const migrated = normalizeThemeDocument(doc);
    expect(migrated.sections[0].blocks?.[0].type).toBe("faq-item");
    expect(doc.sections[0].blocks[0].type).toBeUndefined();
    expect(validateThemeDocument(migrated)).toEqual([]);
    doc.sections[0].blocks = [{ type: "cta-block", label: "x", href: "/" },
                              { type: "evil", label: "x" }];
    doc.sections[1].blocks = [{ heading: "untyped" }];
    expect(validateThemeDocument(doc)).toHaveLength(3);
  });

  it("page documents: defaults are engine-only (zero visual change)", () => {
    for (const id of ["classic", "essential", "food", "gur"]) {
      const doc = defaultThemeDocument(id);
      expect(validateThemeDocument(doc)).toEqual([]);
      for (const page of ["product", "category", "cart"] as const) {
        expect(pageSections(doc, page).map((s) => s.type)).toEqual([`${page}-main`]);
        expect(enabledSections(doc, page)).toHaveLength(1);
      }
    }
  });

  it("pre-A2 document without pages validates and falls back to defaults", () => {
    const doc: any = defaultThemeDocument("classic");
    delete doc.pages;
    expect(validateThemeDocument(doc)).toEqual([]);
    expect(pageSections(doc, "product")[0].type).toBe("product-main");
  });

  it("enabled_on + engine rules per page", () => {
    const doc = defaultThemeDocument("classic");
    const withRail = withPageSections(doc, "product", [
      ...pageSections(doc, "product"),
      { id: "rel", type: "product-rail", variant: "grid", enabled: true,
        settings: { heading: "Related", source: "popular", limit: 4, columns: 4 } },
    ]);
    expect(validateThemeDocument(withRail)).toEqual([]);
    expect(withRail.sections).toEqual(doc.sections);

    const heroOnProduct: any = defaultThemeDocument("classic");
    heroOnProduct.pages.product.sections.push(
      { id: "h", type: "hero", variant: "split", enabled: true, settings: {} });
    expect(validateThemeDocument(heroOnProduct)
      .some((e) => e.includes("not allowed on product page"))).toBe(true);

    const noEngine: any = defaultThemeDocument("classic");
    noEngine.pages.cart.sections = [];
    expect(validateThemeDocument(noEngine)
      .some((e) => e.includes("exactly one cart-main"))).toBe(true);

    const disabledEngine: any = defaultThemeDocument("classic");
    disabledEngine.pages.product.sections[0].enabled = false;
    expect(validateThemeDocument(disabledEngine)
      .some((e) => e.includes("cannot be disabled"))).toBe(true);

    const engineOnHome: any = defaultThemeDocument("classic");
    engineOnHome.sections.push(
      { id: "pm", type: "product-main", variant: "classic", enabled: true, settings: {} });
    expect(validateThemeDocument(engineOnHome)
      .some((e) => e.includes("not allowed on home page"))).toBe(true);

    const unknownPage: any = defaultThemeDocument("classic");
    unknownPage.pages.checkout = { sections: [] };
    expect(validateThemeDocument(unknownPage).length).toBeGreaterThan(0);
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
