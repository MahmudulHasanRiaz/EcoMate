import { describe, it, expect } from 'vitest'
import {
  baErrorMessage,
  DEFAULT_CENTRAL_AUTH_HOST,
  getBaErrorCode,
  isTwoFactorRequiredError,
  normalizeCentralAuthHost,
  normalizeSocialProviders,
  socialStartUrl,
} from '../ba-auth-errors'

describe('ba-auth-errors (POS)', () => {
  it('detects TWO_FACTOR_REQUIRED from code and from body.code', () => {
    expect(isTwoFactorRequiredError({ code: 'TWO_FACTOR_REQUIRED' })).toBe(true)
    expect(
      isTwoFactorRequiredError({ body: { code: 'TWO_FACTOR_REQUIRED' } }),
    ).toBe(true)
    expect(isTwoFactorRequiredError({ code: 'INVALID_CREDENTIALS' })).toBe(false)
    expect(isTwoFactorRequiredError(null)).toBe(false)
    expect(isTwoFactorRequiredError(undefined)).toBe(false)
  })

  it('reads the code from wherever the client put it', () => {
    expect(getBaErrorCode({ code: 'X' })).toBe('X')
    expect(getBaErrorCode({ body: { code: 'Y' } })).toBe('Y')
    expect(getBaErrorCode({})).toBeUndefined()
  })

  it('prefers the server message, then the client message, then the fallback', () => {
    expect(
      baErrorMessage({ body: { message: 'Server says no' } }, 'Fallback'),
    ).toBe('Server says no')
    expect(baErrorMessage({ message: 'Client says no' }, 'Fallback')).toBe(
      'Client says no',
    )
    expect(baErrorMessage({ status: 500 }, 'Fallback')).toBe('Fallback (error 500)')
    expect(baErrorMessage(null, 'Fallback')).toBe('Fallback')
  })

  it('builds the central start URL with the /pos/ return-to by default', () => {
    const host = 'https://auth.staging.em.commercians.com'
    expect(socialStartUrl('google', host)).toBe(
      `${host}/auth/social/start?provider=google&rt=` +
        encodeURIComponent(`${window.location.origin}/pos/`),
    )
  })

  it('ignores a redirectTo that is not an absolute path', () => {
    const host = 'https://auth.staging.em.commercians.com'
    expect(socialStartUrl('github', host, 'https://evil.example/x')).toBe(
      `${host}/auth/social/start?provider=github&rt=` +
        encodeURIComponent(`${window.location.origin}/pos/`),
    )
  })

  it('passes the three known provider ids through in canonical order', () => {
    expect(normalizeSocialProviders(['facebook', 'google'])).toEqual([
      'google',
      'facebook',
    ])
    expect(normalizeSocialProviders(['google', 'apple', 'x', 'google'])).toEqual([
      'google',
    ])
    expect(normalizeSocialProviders(undefined)).toEqual([])
    expect(normalizeSocialProviders('google')).toEqual([])
  })

  it('passes a valid https central host through, else the production default', () => {
    expect(
      normalizeCentralAuthHost('https://auth.staging.em.commercians.com/'),
    ).toBe('https://auth.staging.em.commercians.com')
    expect(normalizeCentralAuthHost(undefined)).toBe(DEFAULT_CENTRAL_AUTH_HOST)
    expect(
      normalizeCentralAuthHost('http://auth.staging.em.commercians.com'),
    ).toBe(DEFAULT_CENTRAL_AUTH_HOST)
    expect(normalizeCentralAuthHost('not-a-url')).toBe(DEFAULT_CENTRAL_AUTH_HOST)
  })
})
