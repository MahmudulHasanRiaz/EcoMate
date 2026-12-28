import { describe, expect, it } from 'vitest'
import {
  OVERRIDE_KEYS, WEBSITE_SECTIONS, isBooleanKey, isOverridden,
  canManageWebsites, resolveWebsiteSetting, settingLabel,
  slugifyWebsiteName, type WebsiteSettings,
} from './api'

const data: WebsiteSettings = {
  websiteId: 'w1',
  website: { store_name: 'B Shop', store_phone: '0123' },
  general: { store_name: 'A Shop', store_phone: '0999', currency: 'BDT' },
}

describe('resolveWebsiteSetting', () => {
  it('website value wins over General', () => {
    expect(resolveWebsiteSetting('store_name', data))
      .toEqual({ value: 'B Shop', source: 'website' })
  })
  it('C-class without override inherits General default', () => {
    const noOverride = { ...data, website: {} }
    expect(resolveWebsiteSetting('store_phone', noOverride))
      .toEqual({ value: '0999', source: 'general' })
    expect(isOverridden('store_phone', noOverride)).toBe(false)
    expect(isOverridden('store_phone', data)).toBe(true)
  })
  it('absent everywhere stays absent, never fabricated', () => {
    expect(resolveWebsiteSetting('seo_title', data))
      .toEqual({ value: '', source: 'none' })
  })
})

describe('classification', () => {
  it('no key is both B-section and C-override', () => {
    const b = new Set(WEBSITE_SECTIONS.flatMap((s) => s.keys))
    for (const k of OVERRIDE_KEYS) expect(b.has(k)).toBe(false)
  })
  it('A-class keys never render per website', () => {
    const all = [...WEBSITE_SECTIONS.flatMap((s) => s.keys), ...OVERRIDE_KEYS]
    for (const k of ['currency', 'currency_symbol', 'inventory_enabled',
      'webhook_url', 'cache_version', 'admin_title', 'tracking_relay_enabled'])
      expect(all).not.toContain(k)
  })
  it('labels never say Storefront', () => {
    const all = [...WEBSITE_SECTIONS.flatMap((s) => s.keys), ...OVERRIDE_KEYS]
    for (const k of all) expect(settingLabel(k)).not.toMatch(/storefront/i)
  })
  it('boolean detection', () => {
    expect(isBooleanKey('checkout_email_enabled')).toBe(true)
    expect(isBooleanKey('store_name')).toBe(false)
  })
})

describe('lifecycle (Phase 5)', () => {
  it('only Owner/Admin manage websites', () => {
    expect(canManageWebsites('superadmin')).toBe(true)
    expect(canManageWebsites('admin')).toBe(true)
    expect(canManageWebsites('employee')).toBe(false)
    expect(canManageWebsites('cashier')).toBe(false)
    expect(canManageWebsites(null)).toBe(false)
    expect(canManageWebsites(undefined)).toBe(false)
  })
  it('slugify makes a DNS label', () => {
    expect(slugifyWebsiteName('My Shop 2!')).toBe('my-shop-2')
    expect(slugifyWebsiteName('  --A--B-- ')).toBe('a-b')
    expect(slugifyWebsiteName('')).toBe('')
  })
})
