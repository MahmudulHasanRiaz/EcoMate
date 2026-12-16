import { describe, expect, it } from 'vitest'
import {
  isIosDevice,
  isStandaloneDisplay,
  shouldCacheAdminRequest,
} from './pwa'

describe('tenant-admin PWA cache policy', () => {
  it('caches only hashed admin static assets and icons', () => {
    expect(
      shouldCacheAdminRequest({
        method: 'GET',
        pathname: '/admin/assets/index-abc.js',
      })
    ).toBe(true)
    expect(
      shouldCacheAdminRequest({
        method: 'GET',
        pathname: '/admin/pwa-icon-192.png',
      })
    ).toBe(true)
  })

  it('never caches API, auth, manifest, worker, navigation data or writes', () => {
    for (const pathname of [
      '/api/orders',
      '/api/better-auth/get-session',
      '/admin/manifest.webmanifest',
      '/admin/inbox-manifest.webmanifest',
      '/admin/sw.js',
      '/admin/op/overview',
      '/pos/',
      '/',
    ]) {
      expect(shouldCacheAdminRequest({ method: 'GET', pathname })).toBe(false)
    }
    expect(
      shouldCacheAdminRequest({
        method: 'POST',
        pathname: '/admin/assets/index-abc.js',
      })
    ).toBe(false)
  })
})

describe('install visibility helpers', () => {
  it('detects standalone display mode', () => {
    const win = {
      matchMedia: () => ({ matches: true }),
      navigator: { standalone: false },
    } as unknown as Window
    expect(isStandaloneDisplay(win)).toBe(true)
  })

  it('detects iOS for Add to Home Screen guidance', () => {
    expect(
      isIosDevice({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)',
        platform: 'iPhone',
        maxTouchPoints: 5,
      } as Navigator)
    ).toBe(true)
  })
})
