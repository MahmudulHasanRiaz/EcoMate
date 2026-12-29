/**
 * Design template contract (Multiple EcoMate Website, template T1).
 * One engine, template = declarative preset only: tokens +
 * composition + section-variant choice. No custom JS/CSS/plugin
 * ever enters through a template; variant components are EcoMate
 * code that passes review + the budget gate.
 */
export type SectionType =
  | "header" | "footer" | "hero" | "category-grid" | "product-rail"
  | "brand-row" | "combo-deals" | "testimonials" | "banner"
  | "product-card" | "plp-grid" | "pdp-gallery" | "pdp-info";

export interface TemplateTokens {
  /** Default palette; tenant brand_* override always wins. */
  palette: { primary: string; primaryDark: string; accent: string; text: string; bg: string; border: string };
  radiusCardPx: number;
  radiusButtonPx: number;
  density: "comfortable" | "compact";
  sectionSpacing: "comfortable" | "compact";
  cardImageRatio: string;
  /** Bangla face is Anek Bangla for every template (Boss 2026-12-27). */
  banglaFont: "Anek Bangla";
  fontWeights: readonly number[];
  heroAspect: string;
  heroMaxKiB: { mobile: number; desktop: number };
}

export interface CompositionEntry { type: SectionType; variant: string }

export interface TemplateManifest {
  id: string;
  version: string; // semver; patch auto, minor notice, major never auto
  name: { en: string; bn: string };
  niche: string;
  tokens: TemplateTokens;
  composition: readonly CompositionEntry[];
  variants: Partial<Record<SectionType, string>>;
  /** A4: full checkout design variant (page + popup presentation);
   *  fields/validation/totals/payment stay 100% engine-owned.
   *  Cart/account remain token-only. */
  checkoutVariant: "classic-split" | "single-column" | "summary-first";
  checkoutPopup: "center" | "bottom-sheet" | "full-screen";
  previewRequired: true;
  budget: { deltaJsKiBGzip: number; deltaCssKiBGzip: number; fontPreloads: number };
}
