import { DEFAULT_TEMPLATE, TEMPLATES } from "./registry";
import type { SectionType, TemplateManifest } from "./types";

/** Unknown/removed template id falls back to Classic; page never breaks. */
export function resolveTemplate(id?: string | null): TemplateManifest {
  return TEMPLATES.find((t) => t.id === (id ?? "").trim().toLowerCase()) ?? DEFAULT_TEMPLATE;
}

/**
 * Published theme document is the ONLY source of truth for the
 * live template. The registry Website.templateId header is a
 * best-effort sync of the same publish; letting it restyle a
 * host with no published document meant a stale/polluted
 * registry row alone turned the main Classic website into
 * Food anatomy (bottom nav/category/section titles, Boss
 * 2026-12-30). No/invalid document = Classic, always.
 * The header argument is kept for call-site compatibility
 * (cache identity still scopes by it) but never selects design.
 */
export function resolveLiveTemplate(
  themeDocument: unknown,
  _headerTemplateId?: string | null,
): TemplateManifest {
  const docId =
    themeDocument && typeof themeDocument === "object"
      ? (themeDocument as { templateId?: unknown }).templateId
      : null;
  if (typeof docId === "string" && TEMPLATES.some((t) => t.id === docId.trim().toLowerCase())) {
    return resolveTemplate(docId);
  }
  return DEFAULT_TEMPLATE;
}

/** Variant for a section type, falling back to the Classic variant. */
export function variantFor(t: TemplateManifest, type: SectionType): string {
  return t.variants[type] ?? DEFAULT_TEMPLATE.variants[type] ?? `classic-${type}`;
}

const parse = (v: string) => v.split(".").map((n) => parseInt(n, 10) || 0);
/** Patch auto-applies, minor needs notice, major NEVER auto (Boss). */
export function updatePolicy(pinned: string, available: string): "none" | "auto-patch" | "notice-minor" | "manual-major" {
  const [a, b, c] = parse(pinned); const [x, y, z] = parse(available);
  if (x !== a) return x > a ? "manual-major" : "none";
  if (y !== b) return y > b ? "notice-minor" : "none";
  return z > c ? "auto-patch" : "none";
}

/** WCAG contrast ratio for #rrggbb pairs; publish gate requires AA 4.5. */
export function contrastRatio(fg: string, bg: string): number {
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [hi, lo] = [lum(fg), lum(bg)].sort((m, n) => n - m);
  return (hi + 0.05) / (lo + 0.05);
}
export const passesAA = (t: TemplateManifest) =>
  contrastRatio(t.tokens.palette.text, t.tokens.palette.bg) >= 4.5;

/**
 * Server-rendered token CSS variables, scoped to the website root
 * element (html[data-template]). Classic emits exactly today's
 * defaults: zero visual change.
 */
export function tokenCssVars(t: TemplateManifest): Record<string, string> {
  return {
    "--tpl-radius-card": `${t.tokens.radiusCardPx}px`,
    "--tpl-radius-button": `${t.tokens.radiusButtonPx}px`,
    "--tpl-density": t.tokens.density,
    "--tpl-card-ratio": t.tokens.cardImageRatio,
  };
}

export interface BrandingColors {
  colors?: {
    primary?: string;
    primaryDark?: string;
    accent?: string;
    text?: string;
    background?: string;
    success?: string;
    danger?: string;
    border?: string;
  };
  colorsExplicit?: Partial<Record<string, boolean>>;
}

const HEX = /^#[0-9a-f]{6}$/i;

/**
 * Brand colour CSS variables for ONE website (isolation: main
 * Features vs Food Lover, 2026-12-29). The backend defaults every
 * unset brand_* key to the Classic blue, so "branding always wins"
 * leaked Classic into every non-Classic website and the template
 * palette / builder colour tokens never reached the page.
 * Precedence per colour:
 *   1. explicitly set brand_* for this website (backend
 *      colorsExplicit, after the per-website identity overlay)
 *   2. builder document token colour for this website
 *   3. this template's palette
 *   4. Classic default (success/danger have no palette entry)
 * Classic palette == Classic defaults, so an untouched Classic
 * website renders byte-identical colours. A backend too old to
 * send colorsExplicit keeps the legacy branding-wins behaviour.
 */
export function brandColorVars(
  t: TemplateManifest,
  themeDocument: unknown,
  branding?: BrandingColors | null,
): Record<string, string> {
  const docTokens =
    themeDocument && typeof themeDocument === "object"
      ? ((themeDocument as { tokens?: unknown }).tokens as
          | Record<string, unknown>
          | undefined)
      : undefined;
  const colors = (branding?.colors ?? {}) as Record<string, string | undefined>;
  const explicit = branding?.colorsExplicit;
  const pick = (
    colorKey: string,
    docKey: string | null,
    palette: string | undefined,
    fallback: string,
  ): string => {
    const branded = colors[colorKey];
    const isExplicit =
      explicit === undefined ? Boolean(branded) : explicit[colorKey] === true;
    if (isExplicit && branded) return branded;
    const doc = docKey ? docTokens?.[docKey] : undefined;
    if (typeof doc === "string" && HEX.test(doc)) return doc;
    if (palette) return palette;
    return branded || fallback;
  };
  const p = t.tokens.palette;
  return {
    "--color-brand-blue": pick("primary", "primary", p.primary, "#1446CB"),
    "--color-brand-blue-dark": pick(
      "primaryDark",
      "primaryDark",
      p.primaryDark,
      "#0F3497",
    ),
    "--color-brand-coral": pick("accent", "accent", p.accent, "#E77250"),
    "--color-brand-dark": pick("text", "text", p.text, "#0a0a0a"),
    "--color-brand-bg": pick("background", "bg", p.bg, "#FFFFFF"),
    "--color-brand-success": pick("success", null, undefined, "#22C55E"),
    "--color-brand-danger": pick("danger", null, undefined, "#EF4444"),
    "--color-brand-border": pick("border", "border", p.border, "#E5E7EB"),
  };
}
