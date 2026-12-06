import { describe, expect, it } from 'vitest'
import {
  brandingInitials,
  DEFAULT_BRAND_COLORS,
  DEFAULT_CENTRAL_AUTH_HOST,
  DEFAULT_LOGIN_METHODS,
  isValidHexColor,
  normalizeBrandColors,
  normalizeBrandDisplay,
  normalizeCentralAuthHost,
  normalizeLoginMethods,
  normalizeSocialProviders,
  resolveBrandMark,
  type PublicBranding,
} from './branding'

function makeBranding(overrides: Partial<PublicBranding>): PublicBranding {
  return {
    storeName: '',
    adminTitle: '',
    adminFavicon: '',
    adminTagline: '',
    storefrontFavicon: '',
    storefrontOgImage: '',
    storeLogo: '',
    seoTitle: '',
    seoDescription: '',
    colors: DEFAULT_BRAND_COLORS,
    display: 'name',
    loginMethods: DEFAULT_LOGIN_METHODS,
    socialProviders: [],
    centralAuthHost: DEFAULT_CENTRAL_AUTH_HOST,
    ...overrides,
  }
}

describe('normalizeLoginMethods (login round 2)', () => {
  it('defaults to password + email OTP on, phone off, password default when unset', () => {
    expect(normalizeLoginMethods(undefined)).toEqual(DEFAULT_LOGIN_METHODS)
    expect(normalizeLoginMethods(null)).toEqual(DEFAULT_LOGIN_METHODS)
    expect(normalizeLoginMethods('not-an-object')).toEqual(
      DEFAULT_LOGIN_METHODS,
    )
    expect(normalizeLoginMethods({})).toEqual({
      password: true,
      emailOtp: true,
      phoneOtp: false,
      default: 'password',
    })
  })

  it('keeps a stored email-OTP default', () => {
    expect(
      normalizeLoginMethods({
        password: true,
        emailOtp: true,
        phoneOtp: false,
        default: 'emailOtp',
      }),
    ).toEqual({
      password: true,
      emailOtp: true,
      phoneOtp: false,
      default: 'emailOtp',
    })
  })

  it('falls back to the first enabled method when the default is disabled', () => {
    expect(
      normalizeLoginMethods({
        password: false,
        emailOtp: true,
        default: 'password',
      }).default,
    ).toBe('emailOtp')
  })

  it('never offers phone OTP — a stored true is forced off without a gateway', () => {
    expect(
      normalizeLoginMethods({
        password: true,
        emailOtp: true,
        phoneOtp: true,
        default: 'phoneOtp',
      }),
    ).toEqual({
      password: true,
      emailOtp: true,
      phoneOtp: false,
      default: 'password',
    })
    // Explicit false is the same as the omitted second arg.
    expect(
      normalizeLoginMethods(
        {
          password: true,
          emailOtp: true,
          phoneOtp: true,
          default: 'phoneOtp',
        },
        false,
      ).phoneOtp,
    ).toBe(false)
  })

  it('offers phone OTP when stored on AND a gateway is available (SMS gateway phase)', () => {
    expect(
      normalizeLoginMethods(
        {
          password: true,
          emailOtp: true,
          phoneOtp: true,
          default: 'phoneOtp',
        },
        true,
      ),
    ).toEqual({
      password: true,
      emailOtp: true,
      phoneOtp: true,
      default: 'phoneOtp',
    })
  })

  it('keeps phone OTP off when stored off even with a gateway available', () => {
    expect(
      normalizeLoginMethods(
        {
          password: true,
          emailOtp: true,
          phoneOtp: false,
          default: 'password',
        },
        true,
      ).phoneOtp,
    ).toBe(false)
  })

  it('falls back to the defaults when everything is off', () => {
    expect(
      normalizeLoginMethods({
        password: false,
        emailOtp: false,
        phoneOtp: false,
        default: 'emailOtp',
      }),
    ).toEqual(DEFAULT_LOGIN_METHODS)
  })
})

describe('brandingInitials', () => {
  it('takes the first letters of the first two words', () => {
    expect(brandingInitials('Features Test Store')).toBe('FT')
  })

  it('takes two letters from a single word', () => {
    expect(brandingInitials('Acme')).toBe('AC')
  })

  it('handles a one-letter name', () => {
    expect(brandingInitials('a')).toBe('A')
  })

  it('returns empty for a blank name', () => {
    expect(brandingInitials('')).toBe('')
    expect(brandingInitials('   ')).toBe('')
  })

  it('ignores extra whitespace between words', () => {
    expect(brandingInitials('My   Shop')).toBe('MS')
  })
})

describe('resolveBrandMark', () => {
  it("shows the store logo alone in 'logo' mode (no name tile)", () => {
    const mark = resolveBrandMark(
      makeBranding({
        storeName: 'Features Test Store',
        storeLogo: '/uploads/logo.png',
        storefrontFavicon: '/uploads/favicon.png',
        display: 'logo',
      }),
    )
    expect(mark.kind).toBe('logo')
    expect(mark.src).toBe('/uploads/logo.png')
    expect(mark.name).toBe('Features Test Store')
  })

  it("falls back to the EcoMate logo alone when 'logo' mode has no logo (round 3)", () => {
    const mark = resolveBrandMark(
      makeBranding({ storeName: 'Features Test Store', display: 'logo' }),
    )
    expect(mark.kind).toBe('ecomate')
    expect(mark.src).toBe('')
    // Logo-only mode: no name either.
    expect(mark.name).toBe('')
  })

  it("shows the storefront favicon beside the name in 'name+logo' mode", () => {
    const mark = resolveBrandMark(
      makeBranding({
        storeName: 'Features Test Store',
        storeLogo: '/uploads/logo.png',
        storefrontFavicon: '/uploads/favicon.png',
        display: 'name+logo',
      }),
    )
    expect(mark.kind).toBe('favicon')
    expect(mark.src).toBe('/uploads/favicon.png')
    expect(mark.name).toBe('Features Test Store')
  })

  it("falls back to the EcoMate logo above the name when 'name+logo' mode has no favicon (round 3)", () => {
    const mark = resolveBrandMark(
      makeBranding({
        storeName: 'Features Test Store',
        storeLogo: '/uploads/logo.png',
        display: 'name+logo',
      }),
    )
    expect(mark.kind).toBe('ecomate')
    expect(mark.src).toBe('')
    expect(mark.name).toBe('Features Test Store')
  })

  it("shows the EcoMate logo above the name in 'name' mode when no logo is set up (round 3)", () => {
    const mark = resolveBrandMark(
      makeBranding({ storeName: 'Features Test Store', display: 'name' }),
    )
    expect(mark.kind).toBe('ecomate')
    expect(mark.src).toBe('')
    expect(mark.name).toBe('Features Test Store')
  })

  it("shows the name alone in 'name' mode when the tenant HAS a logo (mode hides it by choice)", () => {
    const mark = resolveBrandMark(
      makeBranding({
        storeName: 'Features Test Store',
        storeLogo: '/uploads/logo.png',
        storefrontFavicon: '/uploads/favicon.png',
        display: 'name',
      }),
    )
    expect(mark.kind).toBe('name')
    expect(mark.src).toBe('')
    expect(mark.name).toBe('Features Test Store')
  })

  it('never renders an initials tile — the storefront has none', () => {
    for (const display of ['name', 'logo', 'name+logo'] as const) {
      const mark = resolveBrandMark(
        makeBranding({ storeName: 'Features Test Store', display }),
      )
      expect(mark.kind).not.toBe('initials')
    }
  })

  it('prefers the admin title over the store name', () => {
    const mark = resolveBrandMark(
      makeBranding({ storeName: 'My Shop', adminTitle: 'My Shop Admin' }),
    )
    expect(mark.name).toBe('My Shop Admin')
    expect(mark.initials).toBe('MS')
  })

  it('defaults the tagline to "Admin Dashboard"', () => {
    expect(
      resolveBrandMark(makeBranding({ storeName: 'My Shop' })).tagline,
    ).toBe('Admin Dashboard')
    expect(
      resolveBrandMark(
        makeBranding({ storeName: 'My Shop', adminTagline: 'Back office' }),
      ).tagline,
    ).toBe('Back office')
  })

  it('returns the generic mark when there is no branding at all', () => {
    for (const branding of [null, undefined, makeBranding({})]) {
      const mark = resolveBrandMark(branding)
      expect(mark.kind).toBe('generic')
      expect(mark.name).toBe('')
      expect(mark.initials).toBe('')
    }
  })
})

describe('normalizeSocialProviders (login round 3)', () => {
  it('passes the three known ids through in canonical order', () => {
    expect(normalizeSocialProviders(['google', 'github', 'facebook'])).toEqual(
      ['google', 'github', 'facebook'],
    )
    expect(normalizeSocialProviders(['facebook', 'google'])).toEqual([
      'google',
      'facebook',
    ])
  })

  it('drops unknown ids and duplicates', () => {
    expect(
      normalizeSocialProviders(['google', 'apple', 'x', 'google']),
    ).toEqual(['google'])
  })

  it('returns no providers for anything else', () => {
    expect(normalizeSocialProviders(undefined)).toEqual([])
    expect(normalizeSocialProviders(null)).toEqual([])
    expect(normalizeSocialProviders('google')).toEqual([])
    expect(normalizeSocialProviders({})).toEqual([])
    expect(normalizeSocialProviders([])).toEqual([])
  })
})

describe('normalizeCentralAuthHost (central-redirect OAuth)', () => {
  it('passes a valid https host through, stripping trailing slashes', () => {
    expect(
      normalizeCentralAuthHost('https://auth.staging.em.commercians.com/'),
    ).toBe('https://auth.staging.em.commercians.com')
    expect(
      normalizeCentralAuthHost('https://auth.em.commercians.com'),
    ).toBe('https://auth.em.commercians.com')
  })

  it('falls back to the production central host for anything else', () => {
    expect(normalizeCentralAuthHost(undefined)).toBe(DEFAULT_CENTRAL_AUTH_HOST)
    expect(normalizeCentralAuthHost(null)).toBe(DEFAULT_CENTRAL_AUTH_HOST)
    expect(normalizeCentralAuthHost('')).toBe(DEFAULT_CENTRAL_AUTH_HOST)
    // http is never a central auth host — the provider callback must be https.
    expect(normalizeCentralAuthHost('http://auth.staging.em.commercians.com')).toBe(
      DEFAULT_CENTRAL_AUTH_HOST,
    )
    expect(normalizeCentralAuthHost('not-a-url')).toBe(DEFAULT_CENTRAL_AUTH_HOST)
  })

  it('passes any other https host through — the value is platform env, not tenant input', () => {
    expect(normalizeCentralAuthHost('https://auth.example.test')).toBe(
      'https://auth.example.test',
    )
  })
})

describe('normalizeBrandDisplay', () => {
  it('passes the three storefront modes through', () => {
    expect(normalizeBrandDisplay('name')).toBe('name')
    expect(normalizeBrandDisplay('logo')).toBe('logo')
    expect(normalizeBrandDisplay('name+logo')).toBe('name+logo')
  })

  it("falls back to 'name' for anything else", () => {
    expect(normalizeBrandDisplay(undefined)).toBe('name')
    expect(normalizeBrandDisplay(null)).toBe('name')
    expect(normalizeBrandDisplay('banner')).toBe('name')
    expect(normalizeBrandDisplay(42)).toBe('name')
  })
})

describe('normalizeBrandColors (login redesign Step 1)', () => {
  it('returns the storefront defaults when nothing is provided', () => {
    expect(normalizeBrandColors(undefined)).toEqual(DEFAULT_BRAND_COLORS)
    expect(DEFAULT_BRAND_COLORS.primary).toBe('#1446CB')
    expect(DEFAULT_BRAND_COLORS.primaryDark).toBe('#0F3497')
    expect(DEFAULT_BRAND_COLORS.accent).toBe('#E77250')
    expect(normalizeBrandColors(null)).toEqual(DEFAULT_BRAND_COLORS)
    expect(normalizeBrandColors({})).toEqual(DEFAULT_BRAND_COLORS)
  })

  it('keeps valid configured hex colours', () => {
    const colors = normalizeBrandColors({
      primary: '#123456',
      accent: '#abcdef',
    })
    expect(colors.primary).toBe('#123456')
    expect(colors.accent).toBe('#abcdef')
    expect(colors.primaryDark).toBe(DEFAULT_BRAND_COLORS.primaryDark)
  })

  it('falls back per-key on invalid values instead of passing them through', () => {
    const colors = normalizeBrandColors({
      primary: 'red',
      accent: '#12',
      text: 'javascript:alert(1)',
      border: 123,
    })
    expect(colors.primary).toBe(DEFAULT_BRAND_COLORS.primary)
    expect(colors.accent).toBe(DEFAULT_BRAND_COLORS.accent)
    expect(colors.text).toBe(DEFAULT_BRAND_COLORS.text)
    expect(colors.border).toBe(DEFAULT_BRAND_COLORS.border)
  })

  it('accepts 3-digit hex', () => {
    expect(normalizeBrandColors({ primary: '#abc' }).primary).toBe('#abc')
  })
})

describe('isValidHexColor', () => {
  it('accepts #RGB and #RRGGBB only', () => {
    expect(isValidHexColor('#0089CD')).toBe(true)
    expect(isValidHexColor('#abc')).toBe(true)
    expect(isValidHexColor('#0089CD ')).toBe(true)
    expect(isValidHexColor('0089CD')).toBe(false)
    expect(isValidHexColor('red')).toBe(false)
    expect(isValidHexColor('#12')).toBe(false)
    expect(isValidHexColor('')).toBe(false)
    expect(isValidHexColor(undefined)).toBe(false)
    expect(isValidHexColor(123)).toBe(false)
  })
})
