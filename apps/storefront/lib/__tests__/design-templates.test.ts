import { describe, expect, it } from "vitest";
import { TEMPLATES, classic, essential, food, gur } from "../design-templates/registry";
import { brandColorVars, passesAA, resolveLiveTemplate, resolveTemplate, tokenCssVars, updatePolicy, variantFor } from "../design-templates/resolve";

describe("design templates", () => {
  it("classic is default and unknown ids fall back", () => {
    expect(resolveTemplate()).toBe(classic);
    expect(resolveTemplate("nope")).toBe(classic);
    expect(resolveTemplate(" Essential ")).toBe(essential);
  });
  it("published document is the only live template source", () => {
    expect(resolveLiveTemplate({ templateId: "food" }, "classic")).toBe(food);
    expect(resolveLiveTemplate({ templateId: "gur" }, "classic")).toBe(gur);
    // Registry header alone never restyles a host: main Classic
    // stays Classic even if templateId was polluted to food.
    expect(resolveLiveTemplate(null, "essential")).toBe(classic);
    expect(resolveLiveTemplate(null, "food")).toBe(classic);
    expect(resolveLiveTemplate({ templateId: "nope" }, "food")).toBe(classic);
    expect(resolveLiveTemplate(undefined, null)).toBe(classic);
  });
  it("every template: Anek Bangla, checkout design variant, preview mandatory, AA", () => {
    for (const t of TEMPLATES) {
      expect(t.tokens.banglaFont).toBe("Anek Bangla");
      expect(["classic-split", "single-column", "summary-first"]).toContain(t.checkoutVariant);
      expect(["center", "bottom-sheet", "full-screen"]).toContain(t.checkoutPopup);
      expect(t.previewRequired).toBe(true);
      expect(passesAA(t)).toBe(true);
      expect(t.tokens.radiusCardPx).toBeLessThanOrEqual(t.id === "food" || t.id === "gur" ? 8 : 4);
    }
  });
  it("essential composition puts category grid first, classic hero first", () => {
    expect(essential.composition[0].type).toBe("category-grid");
    expect(classic.composition[0].type).toBe("hero");
    expect(variantFor(essential, "category-grid")).toBe("essential-category-grid");
    expect(variantFor(essential, "testimonials")).toBe("classic-testimonials");
  });
  it("food lover: timeline hero first, amber token, snap categories", () => {
    expect(food.composition[0]).toEqual({ type: "hero", variant: "timeline" });
    expect(food.tokens.palette.primary).toBe("#FBBB14");
    expect(variantFor(food, "category-grid")).toBe("snap-row");
    expect(resolveTemplate("food")).toBe(food);
    expect(resolveTemplate("gur")).toBe(gur);
    expect(variantFor(food, "header")).toBe("food-bar");
    expect(variantFor(gur, "footer")).toBe("food");
    expect(variantFor(gur, "product-card")).toBe("food");
  });
  it("version policy: patch auto, minor notice, major never auto", () => {
    expect(updatePolicy("1.0.0", "1.0.1")).toBe("auto-patch");
    expect(updatePolicy("1.0.0", "1.1.0")).toBe("notice-minor");
    expect(updatePolicy("1.0.0", "2.0.0")).toBe("manual-major");
    expect(updatePolicy("1.0.0", "1.0.0")).toBe("none");
  });
  it("classic tokens equal current defaults (zero visual change)", () => {
    expect(tokenCssVars(classic)["--tpl-radius-card"]).toBe("4px");
    expect(classic.tokens.palette.primary).toBe("#1446CB");
  });
});

// Backend defaults every unset brand_* to Classic blue; only
// colorsExplicit marks a colour this website actually set.
const backendDefaults = {
  colors: {
    primary: "#1446CB", primaryDark: "#0F3497", accent: "#E77250",
    text: "#0a0a0a", background: "#FFFFFF", success: "#22C55E",
    danger: "#EF4444", border: "#E5E7EB",
  },
  colorsExplicit: {},
};

describe("website colour isolation (main vs Food)", () => {
  it("untouched Classic renders exactly today's colours", () => {
    expect(brandColorVars(classic, null, backendDefaults)).toEqual({
      "--color-brand-blue": "#1446CB",
      "--color-brand-blue-dark": "#0F3497",
      "--color-brand-coral": "#E77250",
      "--color-brand-dark": "#0a0a0a",
      "--color-brand-bg": "#FFFFFF",
      "--color-brand-success": "#22C55E",
      "--color-brand-danger": "#EF4444",
      "--color-brand-border": "#E5E7EB",
    });
  });
  it("Food website gets Food palette, not leaked Classic blue", () => {
    const vars = brandColorVars(food, { templateId: "food" }, backendDefaults);
    expect(vars["--color-brand-blue"]).toBe("#FBBB14");
    expect(vars["--color-brand-bg"]).toBe("#F6F6F6");
    expect(vars["--color-brand-border"]).toBe("#E7DDD0");
    expect(Object.values(vars)).not.toContain("#1446CB");
  });
  it("explicit per-website brand colour wins over palette", () => {
    const vars = brandColorVars(food, null, {
      colors: { ...backendDefaults.colors, primary: "#7C3AED" },
      colorsExplicit: { primary: true },
    });
    expect(vars["--color-brand-blue"]).toBe("#7C3AED");
    // Unset colours still come from the Food palette.
    expect(vars["--color-brand-coral"]).toBe("#F28C1B");
  });
  it("builder document token colour applies, invalid token ignored", () => {
    const vars = brandColorVars(
      food,
      { templateId: "food", tokens: { primary: "#123456", accent: "red" } },
      backendDefaults,
    );
    expect(vars["--color-brand-blue"]).toBe("#123456");
    expect(vars["--color-brand-coral"]).toBe("#F28C1B");
  });
  it("old backend without colorsExplicit keeps branding-wins", () => {
    const vars = brandColorVars(food, null, { colors: backendDefaults.colors });
    expect(vars["--color-brand-blue"]).toBe("#1446CB");
  });
});
