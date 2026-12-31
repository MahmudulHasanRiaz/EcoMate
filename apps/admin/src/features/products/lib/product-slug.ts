// Latin-only slug helpers (shared by the product form).
//
// Smart normalize (Boss 2026-12-31): lowercase, space/special runs
// -> '-', collapsed, edge dashes trimmed. A Bengali-only value
// derives "" so the fallback chain actually triggers.

/** Latin-only smart slug: lowercase, special runs -> -, trimmed. */
export function slugifyLatin(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** True when the slug contains at least one latin letter or digit. */
export function slugHasChars(slug: string): boolean {
  return /[a-z0-9]/.test(slug)
}

/**
 * Resolve the slug a save actually sends. Fallback order: the provided
 * slug (smart-normalized, when usable) → derived from the name →
 * derived from the SKU → `product-<base36 timestamp>`. A product whose
 * info is entirely in Bengali with no SKU still yields a valid ASCII,
 * unique slug; no transliteration is attempted.
 */
export function resolveProductSlug(input: {
  slug?: string
  name?: string
  sku?: string
}): string {
  const provided = slugifyLatin(input.slug || '')
  if (provided && slugHasChars(provided)) return provided
  const derived = slugifyLatin(input.name || '')
  if (derived && slugHasChars(derived)) return derived
  const skuSlug = slugifyLatin(input.sku || '')
  if (skuSlug && slugHasChars(skuSlug)) return skuSlug
  return `product-${Date.now().toString(36)}`
}
