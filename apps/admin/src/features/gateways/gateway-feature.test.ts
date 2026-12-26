import { describe, expect, it } from 'vitest'
import {
  ENTITLED_GATEWAY_CATALOGUE,
  gatewayFeatureFor,
  optionNeedsGatewayWarning,
} from './gateway-feature'

describe('gatewayFeatureFor', () => {
  it('maps seeded plain codes to their own entitlement (not manual)', () => {
    expect(gatewayFeatureFor({ code: 'bkash', type: 'api' })).toBe('gateway_bkash')
    expect(gatewayFeatureFor({ code: 'nagad', type: 'api' })).toBe('gateway_nagad')
    expect(gatewayFeatureFor({ code: 'rocket', type: 'api' })).toBe('gateway_rocket')
    expect(gatewayFeatureFor({ code: 'sslcommerz', type: 'api' })).toBe('gateway_sslcommerz')
    expect(gatewayFeatureFor({ code: 'surjopay', type: 'api' })).toBe('gateway_surjopay')
    expect(gatewayFeatureFor({ code: 'aamarpay', type: 'api' })).toBe('gateway_aamarpay')
  })

  it('keeps legacy aliases and manual/cod classification', () => {
    expect(gatewayFeatureFor({ code: 'bkash_pgw' })).toBe('gateway_bkash')
    expect(gatewayFeatureFor({ code: 'bank', type: 'manual' })).toBe('gateway_manual')
    expect(gatewayFeatureFor({ code: 'cash', type: 'cash' })).toBe('gateway_cod')
  })

  it('catalogue covers every Billing gateway feature', () => {
    const features = ENTITLED_GATEWAY_CATALOGUE.map((c) => c.feature)
    expect(features).toContain('gateway_bkash')
    expect(features).toContain('gateway_nagad')
    expect(features).toContain('gateway_manual')
  })
})

describe('optionNeedsGatewayWarning', () => {
  it('warns when Full/Partial active with no enabled gateway', () => {
    expect(
      optionNeedsGatewayWarning({ type: 'FULL_PAYMENT', enabled: true, gateways: [{ enabled: false }] }),
    ).toBe(true)
    expect(
      optionNeedsGatewayWarning({ type: 'PARTIAL_PAYMENT', enabled: true, gateways: [] }),
    ).toBe(true)
  })

  it('does not warn when a gateway is enabled, option off, or COD', () => {
    expect(
      optionNeedsGatewayWarning({ type: 'FULL_PAYMENT', enabled: true, gateways: [{ enabled: true }] }),
    ).toBe(false)
    expect(
      optionNeedsGatewayWarning({ type: 'PARTIAL_PAYMENT', enabled: true, gateways: [] }, true),
    ).toBe(false)
    expect(
      optionNeedsGatewayWarning({ type: 'FULL_PAYMENT', enabled: false, gateways: [] }),
    ).toBe(false)
    expect(
      optionNeedsGatewayWarning({ type: 'CASH_ON_DELIVERY', enabled: true, gateways: [] }),
    ).toBe(false)
  })
})
