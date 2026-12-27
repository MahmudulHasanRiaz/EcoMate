import { describe, expect, it } from "vitest";
import { TEMPLATES, classic, essential } from "../design-templates/registry";
import { passesAA, resolveTemplate, tokenCssVars, updatePolicy, variantFor } from "../design-templates/resolve";

describe("design templates", () => {
  it("classic is default and unknown ids fall back", () => {
    expect(resolveTemplate()).toBe(classic);
    expect(resolveTemplate("nope")).toBe(classic);
    expect(resolveTemplate(" Essential ")).toBe(essential);
  });
  it("every template: Anek Bangla, checkout token-only, preview mandatory, AA", () => {
    for (const t of TEMPLATES) {
      expect(t.tokens.banglaFont).toBe("Anek Bangla");
      expect(t.checkoutVariant).toBeNull();
      expect(t.previewRequired).toBe(true);
      expect(passesAA(t)).toBe(true);
      expect(t.tokens.radiusCardPx).toBeLessThanOrEqual(4);
    }
  });
  it("essential composition puts category grid first, classic hero first", () => {
    expect(essential.composition[0].type).toBe("category-grid");
    expect(classic.composition[0].type).toBe("hero");
    expect(variantFor(essential, "category-grid")).toBe("essential-category-grid");
    expect(variantFor(essential, "testimonials")).toBe("classic-testimonials");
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
