import { useEffect } from 'react'
import { usePublicBranding } from '@/features/auth/use-public-branding'

/**
 * Tenant brand colour as the ONE admin accent.
 *
 * Source: Tenant Settings → Branding `brand_primary`, served as
 * `colors.primary` by GET /system-settings/branding (the same source the
 * Sales Channels accent uses). Fallback EcoMate #1446CB while loading, on
 * error, or when the stored value is not a valid hex colour.
 *
 * The accent drives primary, the focus ring and the sidebar active state
 * through CSS variables on :root, so portals (dialogs, dropdowns) follow
 * too. Semantic colours (destructive / success / warning / info) are never
 * touched. Every derived tone mixes the brand toward the theme ink
 * (--ink in theme.css; there is NO --foreground token — mixing toward an
 * undefined variable made --primary invalid and primary CTAs rendered
 * transparent with white text). Primary itself is the solid brand colour
 * with a contrast-picked black/white foreground (always WCAG AA, both
 * themes, any brand colour incl. near-white / near-black); ink/ring tones
 * mix toward the ink so brand text darkens on light, lightens on dark.
 */
export const FALLBACK_BRAND = '#1446CB'

export function resolveBrand(raw: string | null | undefined): string {
  const value = raw?.trim()
  return value && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value)
    ? value
    : FALLBACK_BRAND
}

/** Relative luminance (WCAG) of a #rgb / #rrggbb colour, 0–1. */
export function brandLuminance(brand: string): number {
  const hex =
    brand.length === 4
      ? brand.slice(1).split('').map((c) => c + c).join('')
      : brand.slice(1)
  const [r, g, b] = [0, 2, 4].map(
    (i) => parseInt(hex.slice(i, i + 2), 16) / 255,
  )
  const lin = (c: number) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

type Rgb = [number, number, number]

function hexToRgb(hex: string): Rgb {
  const h =
    hex.length === 4
      ? hex.slice(1).split('').map((c) => c + c).join('')
      : hex.slice(1)
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb
}

function rgbLuminance([r, g, b]: Rgb): number {
  const lin = (c: number) => {
    const v = c / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [rgbLuminance(a), rgbLuminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

/**
 * On-brand foreground for the SOLID brand primary. Black or white,
 * whichever contrasts more — for any colour the better of the two is
 * always >= ~4.58:1 (WCAG AA), in both themes, because the primary
 * background itself does not change per theme. (A per-theme mixed
 * primary cannot guarantee that for mid-luminance brands.)
 */
export function onBrandForeground(brand: string): string {
  const rgb = hexToRgb(resolveBrand(brand))
  return contrastRatio([0, 0, 0], rgb) >= contrastRatio([0xff, 0xff, 0xff], rgb)
    ? '#000000'
    : '#ffffff'
}

/** The CSS variables the brand accent owns. Nothing semantic is listed. */
export function brandAccentVars(raw: string | null | undefined): Record<string, string> {
  const brand = resolveBrand(raw)
  const onBrand = onBrandForeground(brand)
  // Solid brand: identical in light/dark, so the contrast-picked
  // foreground above is guaranteed readable in both.
  const primary = brand
  const ink = `color-mix(in srgb, ${brand} 62%, var(--ink))`
  const soft = `color-mix(in srgb, ${brand} 12%, transparent)`
  const ring = `color-mix(in srgb, ${brand} 75%, var(--ink))`
  return {
    '--brand-accent': brand,
    '--primary': primary,
    '--primary-foreground': onBrand,
    '--primary-soft': soft,
    '--primary-ink': ink,
    '--ring': ring,
    '--accent': soft,
    '--accent-foreground': ink,
    '--sidebar-primary': primary,
    '--sidebar-primary-foreground': onBrand,
    '--sidebar-accent': soft,
    '--sidebar-accent-foreground': ink,
    '--sidebar-ring': ring,
  }
}

/**
 * Apply the tenant brand accent to :root for the authenticated shell.
 * Previous inline values are restored on unmount, so signing out returns
 * the auth pages to their own scoped branding.
 */
export function useBrandAccent() {
  const { branding } = usePublicBranding()
  const raw = branding?.colors.primary

  useEffect(() => {
    const root = document.documentElement
    const vars = brandAccentVars(raw)
    const previous = Object.keys(vars).map(
      (key) => [key, root.style.getPropertyValue(key)] as const,
    )
    for (const [key, value] of Object.entries(vars)) {
      root.style.setProperty(key, value)
    }
    return () => {
      for (const [key, value] of previous) {
        if (value) root.style.setProperty(key, value)
        else root.style.removeProperty(key)
      }
    }
  }, [raw])
}
