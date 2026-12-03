import { describe, expect, it } from 'vitest'
import {
  FALLBACK_BRAND,
  brandAccentVars,
  brandLuminance,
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
    expect(brandAccentVars('#ffffff')['--primary-foreground']).toBe('#111111')
    expect(brandLuminance('#ffffff')).toBeCloseTo(1)
    expect(brandLuminance('#000000')).toBeCloseTo(0)
  })
})
