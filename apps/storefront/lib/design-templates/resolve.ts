import { DEFAULT_TEMPLATE, TEMPLATES } from "./registry";
import type { SectionType, TemplateManifest } from "./types";

/** Unknown/removed template id falls back to Classic; page never breaks. */
export function resolveTemplate(id?: string | null): TemplateManifest {
  return TEMPLATES.find((t) => t.id === (id ?? "").trim().toLowerCase()) ?? DEFAULT_TEMPLATE;
}

/**
 * Published theme document is the source of truth for the live
 * template: the registry Website.templateId column can lag a
 * publish (it is synced best-effort), so a document naming a
 * known template wins over the x-template-id header. No/invalid
 * document = header, then Classic.
 */
export function resolveLiveTemplate(
  themeDocument: unknown,
  headerTemplateId?: string | null,
): TemplateManifest {
  const docId =
    themeDocument && typeof themeDocument === "object"
      ? (themeDocument as { templateId?: unknown }).templateId
      : null;
  if (typeof docId === "string" && TEMPLATES.some((t) => t.id === docId.trim().toLowerCase())) {
    return resolveTemplate(docId);
  }
  return resolveTemplate(headerTemplateId);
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
 * element (html[data-template]). Tenant brand_* colours are applied
 * after these in the layout, so branding always wins. Classic emits
 * exactly today's defaults: zero visual change.
 */
export function tokenCssVars(t: TemplateManifest): Record<string, string> {
  return {
    "--tpl-radius-card": `${t.tokens.radiusCardPx}px`,
    "--tpl-radius-button": `${t.tokens.radiusButtonPx}px`,
    "--tpl-density": t.tokens.density,
    "--tpl-card-ratio": t.tokens.cardImageRatio,
  };
}
