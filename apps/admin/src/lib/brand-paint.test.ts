import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyCachedBrandPaint,
  cachedBrandingPayload,
  cachedBrandPrimary,
  resolveInitialTheme,
} from './brand-paint'
import { brandAccentVars } from '@/components/layout/brand-accent'
// `?raw` (Vite) instead of node:fs — these tests run in the browser runner.
import indexHtml from '../../index.html?raw'
import themeProviderSource from '../context/theme-provider.tsx?raw'

/**
 * "Final colour/style from the first paint" — the reload branding/theme
 * flash. These tests lock the pre-paint sources (cache keys, cookie rule,
 * applied variables) that main.tsx and the index.html boot script read.
 */

const HEX_TENANT = '#B45309'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  document.documentElement.removeAttribute('style')
  document.documentElement.classList.remove('light', 'dark')
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('cachedBrandingPayload', () => {
  it('reads the payload the index.html boot script caches', () => {
    localStorage.setItem(
      'admin_branding',
      JSON.stringify({ storeName: 'Acme', colors: { primary: HEX_TENANT } }),
    )

    expect(cachedBrandingPayload()).toMatchObject({ storeName: 'Acme' })
    expect(cachedBrandPrimary()).toBe(HEX_TENANT)
  })

  it('falls back to the session prefetch written before the bundle ran', () => {
    sessionStorage.setItem(
      'admin_prefetch',
      JSON.stringify({ branding: { colors: { primary: HEX_TENANT } } }),
    )

    expect(cachedBrandPrimary()).toBe(HEX_TENANT)
  })

  it('never returns a non-hex accent (no crash, no invalid CSS)', () => {
    localStorage.setItem(
      'admin_branding',
      JSON.stringify({ colors: { primary: 'rgb(1,2,3)' } }),
    )

    expect(cachedBrandPrimary()).toBeNull()
  })

  it('survives unreadable cache entries', () => {
    localStorage.setItem('admin_branding', '{not json')

    expect(cachedBrandingPayload()).toBeNull()
    expect(cachedBrandPrimary()).toBeNull()
  })
})

describe('applyCachedBrandPaint', () => {
  it('applies exactly the shared brandAccentVars values to :root', () => {
    localStorage.setItem(
      'admin_branding',
      JSON.stringify({ colors: { primary: HEX_TENANT } }),
    )

    applyCachedBrandPaint()

    const root = document.documentElement
    const expected = brandAccentVars(HEX_TENANT)
    for (const [key, value] of Object.entries(expected)) {
      expect(root.style.getPropertyValue(key)).toBe(value)
    }
  })

  it('touches nothing when no colour was ever cached', () => {
    applyCachedBrandPaint()

    expect(document.documentElement.getAttribute('style')).toBeFalsy()
  })
})

describe('resolveInitialTheme', () => {
  it('honours the stored cookie', () => {
    expect(resolveInitialTheme('dark', false)).toBe('dark')
    expect(resolveInitialTheme('light', true)).toBe('light')
  })

  it('falls back to the OS setting for system / missing cookies', () => {
    expect(resolveInitialTheme('system', true)).toBe('dark')
    expect(resolveInitialTheme(null, false)).toBe('light')
  })
})

describe('pre-paint sources stay in sync with the app', () => {
  it('the boot script reads the same theme cookie the provider writes', () => {
    expect(themeProviderSource).toContain("THEME_COOKIE_NAME = 'vite-ui-theme'")
    expect(indexHtml).toContain('vite-ui-theme')
  })

  it('the boot script reads the same cache keys brand-paint.ts reads', () => {
    expect(indexHtml).toContain('admin_branding')
    expect(indexHtml).toContain('admin_prefetch')
  })

  it('only the raw accent is set in HTML — derived tones stay in brandAccentVars', () => {
    // One implementation of the colour maths: the boot script must not
    // hardcode --primary/--ring/--primary-foreground values.
    expect(indexHtml).toContain("setProperty('--brand-accent'")
    expect(indexHtml).not.toContain("setProperty('--primary'")
    expect(indexHtml).not.toContain("setProperty('--ring'")
  })
})
