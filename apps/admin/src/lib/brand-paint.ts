import { brandAccentVars } from '@/components/layout/brand-accent'

/**
 * Pre-paint brand + theme application ("no branding/theme flash on reload").
 *
 * The tenant brand colour and the chosen theme are both known from the
 * previous visit (the boot script in index.html caches the branding payload;
 * the theme lives in a cookie). Waiting for React to fetch them means the
 * first paint shows the default accent / light theme and then swaps — the
 * reported flash. So the accent is applied to :root from the cache BEFORE the
 * first React render (this module is imported for its side effect by
 * main.tsx), and usePublicBranding() is seeded from the same cache so the
 * first render of the auth shell already carries the tenant colours.
 *
 * One implementation of the colour maths: the values come from
 * `brandAccentVars()` (brand-accent.ts) — the same function the authenticated
 * shell uses. The inline boot script in index.html only needs the raw accent
 * for the boot skeleton, which it takes straight from this cache.
 */

/** Branding payload cached by the index.html boot script. */
export const BRANDING_CACHE_KEY = 'admin_branding'
/** Session prefetch payload cached by the index.html boot script. */
export const PREFETCH_CACHE_KEY = 'admin_prefetch'

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

function readJson(storage: Storage | undefined, key: string): unknown {
  if (!storage) return null
  try {
    const raw = storage.getItem(key)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/**
 * The branding payload cached on the previous visit, in the shape
 * GET /system-settings/branding returns (never normalized — the query layer
 * normalizes it). localStorage first (written on every load), then the
 * session prefetch written by the boot script before the bundle runs.
 */
export function cachedBrandingPayload(): unknown {
  if (typeof window === 'undefined') return null
  const stored = readJson(window.localStorage, BRANDING_CACHE_KEY)
  if (stored && typeof stored === 'object') return stored
  const prefetch = readJson(window.sessionStorage, PREFETCH_CACHE_KEY) as
    | { branding?: unknown }
    | null
  return prefetch && typeof prefetch.branding === 'object'
    ? prefetch.branding
    : null
}

/** Tenant brand primary from the cache, validated; null when absent/invalid. */
export function cachedBrandPrimary(): string | null {
  const payload = cachedBrandingPayload() as { colors?: { primary?: unknown } } | null
  const raw = payload?.colors?.primary
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  return HEX.test(value) ? value : null
}

/**
 * Apply the cached tenant accent to :root. No cache (first ever visit) means
 * nothing to apply — there is no previous colour to be consistent with, so
 * the theme.css default stands until the API answers.
 */
export function applyCachedBrandPaint(): void {
  if (typeof document === 'undefined') return
  const primary = cachedBrandPrimary()
  if (!primary) return
  const root = document.documentElement
  for (const [key, value] of Object.entries(brandAccentVars(primary))) {
    root.style.setProperty(key, value)
  }
}

const THEME_COOKIE = 'vite-ui-theme'

/** The theme this page will start in, resolved from the cookie + OS setting. */
export function resolveInitialTheme(
  cookieValue: string | null,
  prefersDark: boolean,
): 'light' | 'dark' {
  if (cookieValue === 'dark') return 'dark'
  if (cookieValue === 'light') return 'light'
  return prefersDark ? 'dark' : 'light'
}

/**
 * Paint the theme class before React mounts, so the first painted frame is
 * already the final theme. Kept here (not only in ThemeProvider) because the
 * provider's effect runs after the first paint; main.tsx calls this at module
 * scope and the index.html boot script mirrors it for the boot skeleton.
 */
export function applyInitialThemeClass(): void {
  if (typeof document === 'undefined') return
  const cookie = document.cookie
    .split('; ')
    .find((c) => c.startsWith(`${THEME_COOKIE}=`))
  const value = cookie ? decodeURIComponent(cookie.slice(THEME_COOKIE.length + 1)) : null
  const prefersDark =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  const theme = resolveInitialTheme(value, prefersDark)
  const root = document.documentElement
  root.classList.remove('light', 'dark')
  root.classList.add(theme)
  root.style.colorScheme = theme
}
