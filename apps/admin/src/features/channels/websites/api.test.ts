import { describe, expect, it } from 'vitest'
import {
  COLOR_DEFAULTS, COLOR_KEYS, OVERRIDE_KEYS, WEBSITE_SECTIONS,
  builderPanelState, canManageWebsites, countWebsites, effectiveColor,
  isBooleanKey, isOverridden, isValidJsonSetting, jsonSettingSummary,
  pendingCustomDomain, resolveWebsiteSetting, settingLabel, shouldArmOverride,
  slugifyWebsiteName, subdomainHost, visitHost, websiteSubdomainHost,
  type EcoMateWebsite, type WebsiteSettings,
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

describe('override enable with empty default (delivery keys)', () => {
  it('empty default arms local editing, never writes empty', () => {
    // delivery_charge / district_charges unset in General: the
    // Override click must not PUT '' (server validation rejects
    // it and the field stayed locked on staging).
    expect(shouldArmOverride('')).toBe(true)
    expect(shouldArmOverride('  ')).toBe(true)
  })
  it('non-empty default copies into the override row as before', () => {
    expect(shouldArmOverride('60')).toBe(false)
    expect(shouldArmOverride('{"Dhaka":60}')).toBe(false)
    expect(shouldArmOverride('false')).toBe(false)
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

describe('colour defaults + JSON summary (defect 8)', () => {
  it('every colour key has its own default, not one fake blue', () => {
    for (const k of COLOR_KEYS) expect(COLOR_DEFAULTS[k]).toMatch(/^#[0-9a-f]{6}$/i)
    expect(new Set(Object.values(COLOR_DEFAULTS)).size).toBe(COLOR_KEYS.size)
    expect(effectiveColor('brand_accent', '')).toBe('#e77250')
    expect(effectiveColor('brand_bg', '')).toBe('#ffffff')
    expect(effectiveColor('brand_accent', '#123456')).toBe('#123456')
  })
  it('raw empty JSON summarises as Not set, never []', () => {
    expect(jsonSettingSummary('[]')).toBe('Not set')
    expect(jsonSettingSummary('{}')).toBe('Not set')
    expect(jsonSettingSummary('')).toBe('Not set')
    expect(jsonSettingSummary('[{"a":1},{"b":2}]')).toBe('2 items')
    expect(jsonSettingSummary('{"w":1,"h":1}')).toBe('2 settings')
    expect(jsonSettingSummary('not json')).toBeNull()
    expect(isValidJsonSetting('[]')).toBe(true)
    expect(isValidJsonSetting('')).toBe(true)
    expect(isValidJsonSetting('[{')).toBe(false)
  })
})

describe('lifecycle (Phase 5)', () => {
  it('only Owner/Admin manage websites', () => {
    expect(canManageWebsites('superadmin')).toBe(true)
    expect(canManageWebsites('admin')).toBe(true)
    expect(canManageWebsites('owner')).toBe(true)
    expect(canManageWebsites('Owner')).toBe(true)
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

const site = (domains: EcoMateWebsite['domains'],
  status: EcoMateWebsite['status'] = 'ACTIVE'): EcoMateWebsite => ({
  id: 'w2', slug: 'second', name: 'Second', status, isDefault: false,
  templateId: 'classic', templateVersion: null, sortOrder: 1,
  domain: domains[0]?.host ?? null, domains,
})
const sub = { host: 'second.example.net', role: 'SUBDOMAIN_FALLBACK',
  status: 'ACTIVE', type: 'SUBDOMAIN', tlsStatus: null }

describe('visit host (custom SSL vs subdomain)', () => {
  it('unverified custom domain never becomes the Visit target', () => {
    const w = site([sub, { host: 'shop.example.com', role: 'PRIMARY',
      status: 'PENDING', type: 'CUSTOM', tlsStatus: null }])
    expect(visitHost(w, 'admin.example.net')).toBe('second.example.net')
    expect(pendingCustomDomain(w)).toBe('shop.example.com')
  })
  it('verified custom with TLS still issuing falls back to subdomain', () => {
    const w = site([sub, { host: 'shop.example.com', role: 'PRIMARY',
      status: 'VERIFIED', type: 'CUSTOM', tlsStatus: 'PENDING' }])
    expect(visitHost(w, 'admin.example.net')).toBe('second.example.net')
  })
  it('verified custom with active TLS wins in production', () => {
    const w = site([sub, { host: 'shop.example.com', role: 'PRIMARY',
      status: 'VERIFIED', type: 'CUSTOM', tlsStatus: 'ACTIVE' }])
    expect(visitHost(w, 'admin.example.net')).toBe('shop.example.com')
    expect(pendingCustomDomain(w)).toBeNull()
  })
  it('staging admin visits the staging subdomain, never the custom domain', () => {
    const w = site([
      { ...sub, host: 'second.staging.example.net' },
      { host: 'shop.example.com', role: 'PRIMARY', status: 'VERIFIED',
        type: 'CUSTOM', tlsStatus: 'ACTIVE' },
    ])
    expect(visitHost(w, 'second.staging.example.net'))
      .toBe('second.staging.example.net')
  })
  it('legacy subdomain row with role PRIMARY is still the fallback', () => {
    const w = site([{ ...sub, role: 'PRIMARY' }])
    expect(subdomainHost(w)).toBe('second.example.net')
    expect(visitHost(w, 'admin.example.net')).toBe('second.example.net')
  })
  it('nothing serving = no Visit host', () => {
    const w = site([{ host: 'shop.example.com', role: 'PRIMARY',
      status: 'PENDING', type: 'CUSTOM', tlsStatus: null }])
    expect(visitHost(w, 'admin.example.net')).toBeNull()
  })
})

describe('native website counts', () => {
  it('counts every live website, deleted excluded', () => {
    expect(countWebsites([
      site([sub]), site([sub], 'DISABLED'),
      site([sub], 'PENDING_PAYMENT'), site([sub], 'DELETED'),
    ])).toEqual({ total: 3, active: 1, pending: 1, other: 1 })
    expect(countWebsites(undefined))
      .toEqual({ total: 0, active: 0, pending: 0, other: 0 })
  })
})

describe('secondary website platform subdomain', () => {
  it('secondary is tenant-prefixed in one label, never nested', () => {
    expect(websiteSubdomainHost('demo', 'food', 'faah.net'))
      .toBe('demo-food.faah.net')
    expect(websiteSubdomainHost('demo', 'demo', 'faah.net', true))
      .toBe('demo.faah.net')
    // Already-prefixed slug is never double-prefixed.
    expect(websiteSubdomainHost('demo', 'demo-food', 'faah.net'))
      .toBe('demo-food.faah.net')
    expect(websiteSubdomainHost('demo', 'food', 'faah.net'))
      .not.toContain('food.demo')
  })
  it('over-long combined label is refused, not truncated', () => {
    expect(websiteSubdomainHost('a'.repeat(40), 'b'.repeat(40), 'faah.net'))
      .toBeNull()
    expect(websiteSubdomainHost('demo', 'food', null)).toBeNull()
  })
})

describe('builder panel state (never a blank white panel)', () => {
  it('confirmed disabled gate hides the entry', () => {
    expect(builderPanelState({
      isLoading: false, isError: false, data: { enabled: false },
    })).toBe('disabled')
  })
  it('loading and error stay visible, ready only when enabled', () => {
    expect(builderPanelState({ isLoading: true, isError: false }))
      .toBe('loading')
    expect(builderPanelState({ isLoading: false, isError: true }))
      .toBe('error')
    expect(builderPanelState({
      isLoading: false, isError: false, data: { enabled: true },
    })).toBe('ready')
  })
})
