import { describe, it, expect } from 'vitest'
import {
  normaliseProductsPage,
  classifyLoadError,
  loadErrorMessage,
  normaliseStockValidation,
  normaliseCustomer,
  orderTotal,
  cashierDisplayName,
  isStaleSession,
  shouldBlockStaleResume,
  sessionAgeLabel,
} from '../pos-contract'
import { formatTaka, formatTakaAmount } from '../money'
import { normalizePhone, isValidBdPhone } from '../phone'
import { formatBDT } from '../analytics-range'

describe('products contract (Rust shape)', () => {
  it('reads meta.total and raw Product rows', () => {
    const page = normaliseProductsPage({
      data: [
        {
          id: 'p1', name: 'Panjabi', type: 'simple', sku: 'SKU1',
          basePrice: '1000', salePrice: '800', price: '800',
          stock: 10, reservedStock: 2, showroomStock: 5,
          availabilityMode: 'MANAGED_STOCK', variants: [],
        },
      ],
      meta: { total: 42, page: 1, perPage: 100 },
    })
    expect(page.total).toBe(42)
    expect(page.products[0].salePrice).toBe(800)
    expect(page.products[0].basePrice).toBe(1000)
    expect(page.products[0].managedStockQuantity).toBe(8)
    expect(page.products[0]._showroomAvailable).toBe(5)
  })

  it('managed-stock product with no physical rows is not 0-available', () => {
    const page = normaliseProductsPage({
      data: [{ id: 'p2', name: 'Cap', basePrice: 300, stock: 7, reservedStock: 0, showroomStock: 0 }],
      meta: { total: 1 },
    })
    expect(page.products[0]._showroomAvailable).toBe(7)
    expect(page.products[0].salePrice).toBe(300)
  })

  it('variable product variants normalise with stock', () => {
    const page = normaliseProductsPage({
      data: [{
        id: 'p3', name: 'Shirt', type: 'variable', basePrice: 500, stock: 0,
        availabilityMode: 'INVENTORY_CONTROLLED',
        variants: [{ id: 'v1', sku: 'S-M', price: '550', salePrice: null, stock: 3, reservedStock: 1 }],
      }],
      meta: { total: 1 },
    })
    expect(page.inventoryManagement).toBe(true)
    expect(page.products[0].variants[0].price).toBe(550)
    expect(page.products[0].variants[0].managedStockQuantity).toBe(2)
  })

  it('empty/garbage payload is an empty page, not a crash', () => {
    expect(normaliseProductsPage(null).products).toEqual([])
    expect(normaliseProductsPage({}).total).toBe(0)
  })
})

describe('honest load errors', () => {
  it('a server 500 is never called offline', () => {
    expect(classifyLoadError({ response: { status: 500 } }, true)).toBe('server')
    expect(loadErrorMessage('server', 0)).not.toMatch(/offline/i)
  })
  it('403 is permission, transport failure offline is offline', () => {
    expect(classifyLoadError({ response: { status: 403 } }, true)).toBe('permission')
    expect(classifyLoadError({ code: 'ERR_NETWORK' }, false)).toBe('offline')
    // Online badge + network error = unreachable, never "offline" copy.
    expect(classifyLoadError({ code: 'ERR_NETWORK' }, true)).toBe('unreachable')
    expect(loadErrorMessage('unreachable', 0)).not.toMatch(/offline/i)
  })
  it('cached count is the true count', () => {
    expect(loadErrorMessage('offline', 12)).toContain('12 cached products')
    expect(loadErrorMessage('offline', 0)).toContain('no products are cached')
  })
})

describe('validate-stock + customer contracts', () => {
  it('Rust {valid, items[].valid} shape', () => {
    const v = normaliseStockValidation({
      valid: false,
      items: [{ productId: 'p1', requestedQuantity: 3, currentAvailable: 1, valid: false }],
    })
    expect(v.allAvailable).toBe(false)
    expect(v.items[0]).toMatchObject({ requested: 3, currentAvailable: 1, available: false })
    expect(normaliseStockValidation({ valid: true, items: [] }).allAvailable).toBe(true)
  })
  it('customer object|null and legacy array', () => {
    expect(normaliseCustomer({ id: 'c1' })?.id).toBe('c1')
    expect(normaliseCustomer(null)).toBeNull()
    expect(normaliseCustomer([{ id: 'c2' }])?.id).toBe('c2')
    expect(normaliseCustomer([])).toBeNull()
  })
})

describe('session staleness + cashier label', () => {
  const now = new Date('2026-12-27T10:00:00+06:00')
  it('489h-old session is stale', () => {
    expect(isStaleSession('2026-12-06T20:00:00+06:00', now)).toBe(true)
    expect(sessionAgeLabel('2026-12-06T20:00:00+06:00', now)).toMatch(/d /)
  })
  it('same-day recent session is fresh; yesterday is stale', () => {
    expect(isStaleSession('2026-12-27T09:00:00+06:00', now)).toBe(false)
    expect(isStaleSession('2026-12-26T23:00:00+06:00', now)).toBe(true)
    expect(isStaleSession(null, now)).toBe(true)
    expect(isStaleSession('garbage', now)).toBe(true)
  })
  it('explicit Resume enters terminal; cold-start stale still blocked', () => {
    const old = '2026-12-06T20:00:00+06:00'
    expect(shouldBlockStaleResume(old, 's1', null, now)).toBe(true)
    expect(shouldBlockStaleResume(old, 's1', 's1', now)).toBe(false)
    expect(shouldBlockStaleResume(old, 's1', 'other', now)).toBe(true)
    expect(shouldBlockStaleResume('2026-12-27T09:00:00+06:00', 's1', null, now)).toBe(false)
  })
  it('cashier falls back to identity, never ?', () => {
    expect(cashierDisplayName('', 'Owner Name')).toBe('Owner Name')
    expect(cashierDisplayName(null, 'owner@example.com')).toBe('owner@example.com')
    expect(cashierDisplayName(null, null)).toBe('Cashier')
  })
})

describe('money formatting', () => {
  it('never renders -0', () => {
    expect(formatTaka(-0)).toBe('0.00')
    expect(formatTakaAmount(-0)).toBe('৳0')
    expect(formatTakaAmount(Number.NaN)).toBe('৳0')
    expect(formatBDT(-0)).toBe('৳0')
    expect(orderTotal({ total: '-0' })).toBe(0)
    expect(Object.is(orderTotal({ total: -0 }), -0)).toBe(false)
  })
  it('order total reads Rust `total`', () => {
    expect(orderTotal({ total: '1250.50' })).toBe(1250.5)
    expect(orderTotal({ totalAmount: 10 })).toBe(10)
  })
})

describe('BD phone validation', () => {
  it('rejects junk that used to tick valid', () => {
    expect(isValidBdPhone('123')).toBe(false)
    expect(isValidBdPhone('+123')).toBe(false)
    expect(normalizePhone('+123')).toBeNull()
    expect(isValidBdPhone('01234567890')).toBe(false)
  })
  it('accepts Bangla-digit forms', () => {
    expect(isValidBdPhone('০১৭১২৩৪৫৬৭৮')).toBe(true)
    expect(normalizePhone('+৮৮০১৭১২৩৪৫৬৭৮')).toBe('+8801712345678')
    expect(normalizePhone('০17১২-৩৪৫ ৬৭৮')).toBe('+8801712345678')
    expect(isValidBdPhone('০১২৩৪৫৬৭৮৯০')).toBe(false)
    expect(normalizePhone('০১৭১২')).toBeNull()
  })
  it('accepts canonical forms', () => {
    expect(isValidBdPhone('01712345678')).toBe(true)
    expect(isValidBdPhone('+8801712345678')).toBe(true)
    expect(normalizePhone('01712-345678')).toBe('+8801712345678')
  })
})
