import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CENTRAL_AUTH_HOST,
  normalizeCentralAuthHost,
  normalizeSocialProviders,
  socialStartUrl,
} from '../ba-auth-errors'

/**
 * Central-redirect OAuth: social buttons navigate top-level to the
 * central start page — never `authClient.signIn.social` on the tenant
 * host. The provider callback is the central host, and the central
 * host hands the session back to this tenant via the one-time
 * handoff, so social works on subdomains AND custom domains.
 */
describe('socialStartUrl (central-redirect OAuth)', () => {
  const HOST = 'https://auth.staging.em.commercians.com'

  it('builds the central start URL with the /account return-to by default', () => {
    expect(socialStartUrl('google', HOST)).toBe(
      `${HOST}/auth/social/start?provider=google&rt=` +
        encodeURIComponent(`${window.location.origin}/account`),
    )
  })

  it('uses an explicit redirectTo when given', () => {
    expect(socialStartUrl('github', HOST, '/orders')).toBe(
      `${HOST}/auth/social/start?provider=github&rt=` +
        encodeURIComponent(`${window.location.origin}/orders`),
    )
  })

  it('ignores a redirectTo that is not an absolute path', () => {
    expect(socialStartUrl('facebook', HOST, 'https://evil.example/x')).toBe(
      `${HOST}/auth/social/start?provider=facebook&rt=` +
        encodeURIComponent(`${window.location.origin}/account`),
    )
  })
})

describe('normalizeSocialProviders', () => {
  it('passes the three known ids through in canonical order', () => {
    expect(normalizeSocialProviders(['google', 'github', 'facebook'])).toEqual([
      'google',
      'github',
      'facebook',
    ])
    expect(normalizeSocialProviders(['facebook', 'google'])).toEqual([
      'google',
      'facebook',
    ])
  })

  it('drops unknown ids and duplicates', () => {
    expect(normalizeSocialProviders(['google', 'apple', 'x', 'google'])).toEqual([
      'google',
    ])
  })

  it('returns no providers for anything else', () => {
    expect(normalizeSocialProviders(undefined)).toEqual([])
    expect(normalizeSocialProviders(null)).toEqual([])
    expect(normalizeSocialProviders('google')).toEqual([])
    expect(normalizeSocialProviders({})).toEqual([])
    expect(normalizeSocialProviders([])).toEqual([])
  })
})

describe('normalizeCentralAuthHost', () => {
  it('passes a valid https host through, stripping trailing slashes', () => {
    expect(
      normalizeCentralAuthHost('https://auth.staging.em.commercians.com/'),
    ).toBe('https://auth.staging.em.commercians.com')
    expect(normalizeCentralAuthHost('https://auth.em.commercians.com')).toBe(
      'https://auth.em.commercians.com',
    )
  })

  it('falls back to the production central host for anything else', () => {
    expect(normalizeCentralAuthHost(undefined)).toBe(DEFAULT_CENTRAL_AUTH_HOST)
    expect(normalizeCentralAuthHost(null)).toBe(DEFAULT_CENTRAL_AUTH_HOST)
    expect(normalizeCentralAuthHost('')).toBe(DEFAULT_CENTRAL_AUTH_HOST)
    // http is never a central auth host — the provider callback must be https.
    expect(
      normalizeCentralAuthHost('http://auth.staging.em.commercians.com'),
    ).toBe(DEFAULT_CENTRAL_AUTH_HOST)
    expect(normalizeCentralAuthHost('not-a-url')).toBe(DEFAULT_CENTRAL_AUTH_HOST)
  })
})
