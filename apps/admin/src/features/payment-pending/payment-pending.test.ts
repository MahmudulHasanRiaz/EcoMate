import { describe, expect, it } from 'vitest'
import {
  PAYMENT_PENDING_COPY,
  isPaymentPending,
  isPaymentPendingAllowedPath,
  shouldShowPaymentPendingScreen,
} from './payment-pending'

describe('isPaymentPending', () => {
  it('is true only for the server-reported payment_pending state', () => {
    expect(isPaymentPending('payment_pending')).toBe(true)
    expect(isPaymentPending('full')).toBe(false)
    expect(isPaymentPending('grace')).toBe(false)
    expect(isPaymentPending('read_only')).toBe(false)
    expect(isPaymentPending('suspended')).toBe(false)
  })

  it('never locks an active tenant out on unknown/absent state', () => {
    // A transient /entitlements/me failure must not look like
    // payment-pending; the backend gate is the enforcement either way.
    expect(isPaymentPending(null)).toBe(false)
    expect(isPaymentPending(undefined)).toBe(false)
    expect(isPaymentPending('')).toBe(false)
    expect(isPaymentPending('PAYMENT_PENDING')).toBe(false)
  })
})

describe('isPaymentPendingAllowedPath', () => {
  it('keeps billing and basic setup open', () => {
    for (const path of [
      '/mon/subscription',
      '/mon/subscription?tab=renew',
      '/mon/settings/subscription',
      '/mon/settings/billing',
      '/mon/settings/general',
      '/mon/settings/branding',
      '/mon/settings/storefront',
      '/mon/settings/homepage',
      '/mon/settings/auth',
      '/op/my-profile',
    ]) {
      expect(isPaymentPendingAllowedPath(path), path).toBe(true)
    }
  })

  it('closes every module route, including by direct URL', () => {
    for (const path of [
      '/',
      '/op/overview',
      '/op/orders',
      '/op/orders/123',
      '/op/products',
      '/op/payments',
      '/op/media',
      '/op/packing',
      '/mon/overview',
      '/mon/analytics',
      '/mon/users',
      '/hr/overview',
      '/hr/employees',
      '/inbox',
      '/inbox/channels',
      // Setup-adjacent integrations are modules, not basic setup.
      '/mon/settings/gateways',
      '/mon/settings/courier',
      '/mon/settings/smtp',
      '/mon/settings/domains',
      '/mon/settings/tracking',
    ]) {
      expect(isPaymentPendingAllowedPath(path), path).toBe(false)
    }
  })

  it('does not let a lookalike prefix slip through', () => {
    expect(isPaymentPendingAllowedPath('/mon/subscription-evil')).toBe(false)
    expect(isPaymentPendingAllowedPath('/mon/settings/generalx')).toBe(false)
    expect(isPaymentPendingAllowedPath('/op/my-profilex')).toBe(false)
  })

  it('normalises trailing slash and the /admin base', () => {
    expect(isPaymentPendingAllowedPath('/mon/subscription/')).toBe(true)
    expect(isPaymentPendingAllowedPath('/admin/mon/subscription')).toBe(true)
    expect(isPaymentPendingAllowedPath('/admin/op/orders')).toBe(false)
  })
})

describe('shouldShowPaymentPendingScreen', () => {
  it('gates module routes only while payment-pending', () => {
    expect(shouldShowPaymentPendingScreen('payment_pending', '/op/orders')).toBe(true)
    expect(shouldShowPaymentPendingScreen('payment_pending', '/mon/subscription')).toBe(false)
    expect(shouldShowPaymentPendingScreen('full', '/op/orders')).toBe(false)
    expect(shouldShowPaymentPendingScreen(null, '/op/orders')).toBe(false)
  })
})

describe('PAYMENT_PENDING_COPY', () => {
  it('has complete English and Bangla copy, one language each', () => {
    for (const lang of ['en', 'bn'] as const) {
      for (const value of Object.values(PAYMENT_PENDING_COPY[lang])) {
        expect(value.trim().length).toBeGreaterThan(0)
      }
    }
    // Bangla surface carries no English sentence fragments.
    expect(PAYMENT_PENDING_COPY.bn.title).not.toMatch(/[A-Za-z]/)
    expect(PAYMENT_PENDING_COPY.bn.body).not.toMatch(/[A-Za-z]/)
    expect(PAYMENT_PENDING_COPY.en.title).not.toMatch(/[\u0980-\u09FF]/)
  })
})
