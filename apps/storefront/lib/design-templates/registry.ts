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
  checkoutVariant: "classic-split", checkoutPopup: "center", previewRequired: true,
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
  checkoutVariant: "classic-split", checkoutPopup: "center", previewRequired: true,
  budget: { deltaJsKiBGzip: 15, deltaCssKiBGzip: 10, fontPreloads: 2 },
};

/** Food Lover = mangolover.com.bd exact (Boss 2026-12-30):
 * light #F6F6F6 field incl. hero, amber #FBBB14, coral price,
 * circular categories, timeline story hero, flush cards, lime
 * dock cart. No editorial/reviews/FAQ on the reference home. */
export const food: TemplateManifest = {
  id: "food", version: "1.0.0",
  name: { en: "Food Lover", bn: "ফুড লাভার" }, niche: "food",
  tokens: {
    palette: { primary: "#FBBB14", primaryDark: "#E5A80F", accent: "#F26B4F", text: "#000000", bg: "#F6F6F6", border: "#E5E5E5" },
    radiusCardPx: 0, radiusButtonPx: 0, density: "comfortable",
    sectionSpacing: "comfortable", cardImageRatio: "1/1",
    banglaFont: "Anek Bangla", fontWeights: [400, 500, 600, 700, 800],
    heroAspect: "4/5", heroMaxKiB: { mobile: 200, desktop: 350 },
  },
  composition: [
    { type: "hero", variant: "timeline" },
    { type: "category-grid", variant: "snap-row" },
    { type: "product-rail", variant: "food-grid" },
    { type: "banner", variant: "full-bleed" },
    { type: "product-rail", variant: "food-grid" },
  ],
  variants: { header: "food-bar", footer: "food", hero: "timeline", "category-grid": "snap-row", "product-rail": "food-grid", "product-card": "food" },
  checkoutVariant: "single-column", checkoutPopup: "bottom-sheet", previewRequired: true,
  budget: { deltaJsKiBGzip: 15, deltaCssKiBGzip: 10, fontPreloads: 2 },
};

/** Gur Lover is a LANDING-page template only (Boss 2026-12-30):
 * the landing preset/renderer variant "gur" is separate. This
 * manifest stays only so a website already pinned to a gur
 * document keeps rendering (grandfather); it is NOT in the
 * website gallery catalog (Rust TEMPLATE_CATALOG) and cannot
 * be published/applied to a website. */
export const gur: TemplateManifest = {
  id: "gur", version: "1.0.0",
  name: { en: "Gur Lover", bn: "গুড় লাভার" }, niche: "food",
  tokens: {
    palette: { primary: "#AB3819", primaryDark: "#8C2D13", accent: "#495322", text: "#462615", bg: "#F4EEE3", border: "#E3D5BE" },
    radiusCardPx: 8, radiusButtonPx: 8, density: "comfortable",
    sectionSpacing: "comfortable", cardImageRatio: "1/1",
    banglaFont: "Anek Bangla", fontWeights: [400, 500, 600, 700, 800],
    heroAspect: "4/5", heroMaxKiB: { mobile: 200, desktop: 350 },
  },
  composition: food.composition,
  variants: food.variants,
  checkoutVariant: "single-column", checkoutPopup: "bottom-sheet", previewRequired: true,
  budget: { deltaJsKiBGzip: 15, deltaCssKiBGzip: 10, fontPreloads: 2 },
};

export const TEMPLATES: readonly TemplateManifest[] = [classic, essential, food, gur];
export const DEFAULT_TEMPLATE = classic;
