import { describe, it, expect } from 'vitest'
import { healthTone, capabilityNotices, webhookEnsureOf, DEFAULT_SYNC_SCOPE, INITIAL_SYNC_POLICY, type ProviderCapabilities } from './api'

const baseCaps: ProviderCapabilities = {
  products: true, variations: true, categories: true, media: true,
  delete: true, seo: true, costPrice: true, weight: true, dimensions: true,
  slug: true, orders: true, webhooks: true, orderStatusUpdate: true,
  orderStatusUpdateTargets: ['cancelled', 'completed'],
  stockStatusFidelity: 'faithful', contactCheckExposure: true,
  categoryModel: 'taxonomy', seoModel: 'native', mediaModel: 'url-fetch',
  combos: false, externalEditsDetectable: 'plugin',
}

describe('channels API helpers (P1)', () => {
  describe('healthTone', () => {
    it('maps the §12 health vocabulary to badge tones', () => {
      expect(healthTone('HEALTHY')).toBe('success')
      expect(healthTone('ATTENTION_REQUIRED')).toBe('warning')
      expect(healthTone('ERROR')).toBe('destructive')
      expect(healthTone('DISCONNECTED')).toBe('muted')
    })
  })

  describe('capabilityNotices', () => {
    it('returns no rows for a fully-capable provider', () => {
      expect(capabilityNotices({ ...baseCaps, combos: true })).toEqual([])
    })

    it('surfaces Shopify-style monitor-only stock as information, never failure', () => {
      const rows = capabilityNotices({ ...baseCaps, stockStatusFidelity: 'unsupported' })
      expect(rows.some(r => r.includes('monitor-only'))).toBe(true)
      expect(rows.some(r => r.toLowerCase().includes('fail'))).toBe(false)
    })

    it('always notes combos=false (BR-22) and missing SEO/dimensions', () => {
      const rows = capabilityNotices({ ...baseCaps, seo: false, dimensions: false })
      expect(rows.some(r => /combo/i.test(r))).toBe(true)
      expect(rows.some(r => /BR-\d+/.test(r))).toBe(false)
      expect(rows.some(r => r.includes('companion plugin'))).toBe(true)
      expect(rows.some(r => r.includes('Dimensions'))).toBe(true)
    })

    it('renders the Shopify P9 fidelity notice (monitor-only stock + dimensions, no cost row)', () => {
      const shopifyCaps: ProviderCapabilities = {
        ...baseCaps,
        stockStatusFidelity: 'unsupported',
        costPrice: true,
        seo: true,
        dimensions: false,
        categoryModel: 'collection',
        externalEditsDetectable: 'inferred',
      }
      const rows = capabilityNotices(shopifyCaps)
      expect(rows.some(r => r.includes('monitor-only'))).toBe(true)
      expect(rows.some(r => /combo/i.test(r))).toBe(true)
      expect(rows.some(r => /BR-\d+/.test(r))).toBe(false)
      expect(rows.some(r => r.includes('Dimensions'))).toBe(true)
      // Cost HAS a native field on Shopify (inventory_item.cost) — no BR-23 row.
      expect(rows.some(r => r.includes('Cost price'))).toBe(false)
      // SEO is native on Shopify — no SEO plugin row (the inferred-provenance
      // row may still mention the companion plugin).
      expect(rows.some(r => r.includes('SEO fields need'))).toBe(false)
      expect(rows.some(r => r.toLowerCase().includes('fail'))).toBe(false)
    })

    it('handles null capabilities', () => {
      expect(capabilityNotices(null)).toEqual([])
      expect(capabilityNotices(undefined)).toEqual([])
    })
  })

  describe('P9 sync-configuration defaults', () => {
    it('defaults every sync scope on (Products, Orders, Stock status)', () => {
      expect(DEFAULT_SYNC_SCOPE).toEqual({ products: true, orders: true, stock: true })
    })

    it('fixes the initial sync policy to adopt_existing (BR-05, not editable)', () => {
      expect(INITIAL_SYNC_POLICY).toBe('adopt_existing')
    })
  })

  describe('webhookEnsureOf (auto-configured summary)', () => {
    it('reads the persisted outcome with topics', () => {
      const outcome = webhookEnsureOf({
        webhookEnsure: {
          status: 'ok',
          topics: ['orders/create', 'products/update'],
          created: ['orders/create'],
          recreated: [],
          deleted: 0,
          at: '2026-12-03T00:00:00.000Z',
        },
      })
      expect(outcome?.status).toBe('ok')
      expect(outcome?.topics).toEqual(['orders/create', 'products/update'])
    })

    it('returns null when never reported or malformed — never invents', () => {
      expect(webhookEnsureOf(null)).toBeNull()
      expect(webhookEnsureOf({})).toBeNull()
      expect(webhookEnsureOf({ webhookEnsure: { status: 'weird' } })).toBeNull()
      expect(webhookEnsureOf({ webhookEnsure: 'ok' })).toBeNull()
    })
  })
})
