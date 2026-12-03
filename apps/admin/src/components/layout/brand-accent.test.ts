import { describe, expect, it } from 'vitest'
import {
  FALLBACK_BRAND,
  brandAccentVars,
  brandLuminance,
  onBrandForeground,
  resolveBrand,
} from './brand-accent'

describe('brand accent (tenant brand_primary)', () => {
  it('falls back to EcoMate #1446CB when missing or invalid', () => {
    expect(resolveBrand(undefined)).toBe(FALLBACK_BRAND)
    expect(resolveBrand(null)).toBe(FALLBACK_BRAND)
    expect(resolveBrand('')).toBe(FALLBACK_BRAND)
    expect(resolveBrand('red')).toBe(FALLBACK_BRAND)
    expect(resolveBrand('#12')).toBe(FALLBACK_BRAND)
  })

  it('accepts valid hex brand colours verbatim', () => {
    expect(resolveBrand('#0078B5')).toBe('#0078B5')
    expect(resolveBrand(' #abc ')).toBe('#abc')
  })

  it('drives primary, ring and sidebar active from the one brand colour', () => {
    const vars = brandAccentVars('#0078B5')
    expect(vars['--brand-accent']).toBe('#0078B5')
    expect(vars['--primary']).toContain('#0078B5')
    expect(vars['--ring']).toContain('#0078B5')
    expect(vars['--sidebar-accent']).toContain('#0078B5')
    expect(vars['--sidebar-accent-foreground']).toContain('#0078B5')
    expect(vars['--sidebar-ring']).toBe(vars['--ring'])
  })

  it('never touches semantic colours', () => {
    const keys = Object.keys(brandAccentVars('#0078B5'))
    for (const semantic of ['--destructive', '--success', '--warning', '--info', '--danger']) {
      expect(keys).not.toContain(semantic)
    }
  })

  it('picks a readable foreground on the brand colour', () => {
    expect(brandAccentVars('#1446CB')['--primary-foreground']).toBe('#ffffff')
    expect(brandAccentVars('#ffffff')['--primary-foreground']).toBe('#000000')
    expect(brandAccentVars('#000000')['--primary-foreground']).toBe('#ffffff')
    expect(brandLuminance('#ffffff')).toBeCloseTo(1)
    expect(brandLuminance('#000000')).toBeCloseTo(0)
  })

  it('never mixes toward the undefined --foreground token', () => {
    // theme.css defines --ink, not --foreground; color-mix toward an
    // undefined variable invalidated --primary and primary CTAs rendered
    // transparent with white text (white-on-white).
    for (const value of Object.values(brandAccentVars('#0078B5'))) {
      expect(value).not.toContain('var(--foreground)')
    }
    expect(brandAccentVars('#0078B5')['--primary']).toBe('#0078B5')
  })

  it('foreground contrasts with the solid primary in both themes', () => {
    // Primary is the solid brand colour (same in light/dark); the picked
    // black/white foreground must reach WCAG AA against it for any brand,
    // including near-white, near-black and mid-luminance hues.
    const brands = ['#1446CB', '#0078B5', '#ffffff', '#f8fafc', '#000000',
      '#111827', '#E77250', '#f59e0b', '#22C55E', '#ec4899', '#8b5cf6', '#eab308']
    const rgb = (hex: string) => [0, 2, 4].map((i) => parseInt(hex.slice(1 + i, 3 + i), 16))
    const lum = (c: number[]) => {
      const lin = (v: number) => {
        const x = v / 255
        return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2])
    }
    const ratio = (a: number[], b: number[]) => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
      return (hi + 0.05) / (lo + 0.05)
    }
    for (const brand of brands) {
      expect(brandAccentVars(brand)['--primary']).toBe(brand)
      expect(ratio(rgb(onBrandForeground(brand)), rgb(brand)), brand)
        .toBeGreaterThanOrEqual(4.5)
    }
  })
})
