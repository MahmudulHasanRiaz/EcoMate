import type { TemplateManifest } from "./types";

/** Current design extracted verbatim: zero visual change (T1). */
export const classic: TemplateManifest = {
  id: "classic", version: "1.0.0",
  name: { en: "Classic", bn: "ক্লাসিক" }, niche: "fashion",
  tokens: {
    palette: { primary: "#1446CB", primaryDark: "#0F3497", accent: "#E77250", text: "#0a0a0a", bg: "#FFFFFF", border: "#E5E7EB" },
    radiusCardPx: 4, radiusButtonPx: 4, density: "comfortable",
    sectionSpacing: "comfortable", cardImageRatio: "1/1",
    banglaFont: "Anek Bangla", fontWeights: [400, 500, 600, 700],
    heroAspect: "5/2", heroMaxKiB: { mobile: 200, desktop: 350 },
  },
  composition: [
    { type: "hero", variant: "classic-hero" },
    { type: "category-grid", variant: "classic-category-row" },
    { type: "product-rail", variant: "classic-rail" },
    { type: "brand-row", variant: "classic-brands" },
    { type: "combo-deals", variant: "classic-combo" },
    { type: "testimonials", variant: "classic-testimonials" },
  ],
  variants: { hero: "classic-hero", "category-grid": "classic-category-row", "product-rail": "classic-rail" },
  checkoutVariant: null, previewRequired: true,
  budget: { deltaJsKiBGzip: 15, deltaCssKiBGzip: 10, fontPreloads: 2 },
};

/** Second template (T2): general/minimal, category grid first, compact. */
export const essential: TemplateManifest = {
  id: "essential", version: "1.0.0",
  name: { en: "Essential", bn: "এসেনশিয়াল" }, niche: "general",
  tokens: {
    palette: { primary: "#0F766E", primaryDark: "#115E59", accent: "#F59E0B", text: "#111827", bg: "#FFFFFF", border: "#E5E7EB" },
    radiusCardPx: 4, radiusButtonPx: 4, density: "compact",
    sectionSpacing: "compact", cardImageRatio: "1/1",
    banglaFont: "Anek Bangla", fontWeights: [400, 600, 700],
    heroAspect: "5/2", heroMaxKiB: { mobile: 200, desktop: 350 },
  },
  composition: [
    { type: "category-grid", variant: "essential-category-grid" },
    { type: "product-rail", variant: "essential-compact-rail" },
    { type: "hero", variant: "classic-hero" },
    { type: "combo-deals", variant: "classic-combo" },
  ],
  variants: { "category-grid": "essential-category-grid", "product-rail": "essential-compact-rail", hero: "classic-hero" },
  checkoutVariant: null, previewRequired: true,
  budget: { deltaJsKiBGzip: 15, deltaCssKiBGzip: 10, fontPreloads: 2 },
};

export const TEMPLATES: readonly TemplateManifest[] = [classic, essential];
export const DEFAULT_TEMPLATE = classic;
