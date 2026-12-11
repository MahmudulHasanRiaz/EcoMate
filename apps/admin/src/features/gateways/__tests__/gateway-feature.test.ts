import { describe, expect, it } from 'vitest'
import { gatewayFeatureFor, paymentOptionFeatureFor } from '../gateway-feature'

describe('gatewayFeatureFor (admin mirror)', () => {
  it('classifies manual/COD/API', () => {
    expect(gatewayFeatureFor({ code: 'cash', type: 'cash' })).toBe('gateway_cod')
    expect(gatewayFeatureFor({ code: 'bkash', type: 'manual' })).toBe('gateway_manual')
    expect(gatewayFeatureFor({ code: 'bank', type: 'manual' })).toBe('gateway_manual')
    expect(gatewayFeatureFor({ code: 'bkash_pgw', type: 'api' })).toBe('gateway_bkash')
    expect(gatewayFeatureFor({ code: 'piprapay', type: 'api' })).toBe('gateway_piprapay')
    expect(paymentOptionFeatureFor('CASH_ON_DELIVERY')).toBe('gateway_cod')
    expect(paymentOptionFeatureFor('FULL_PAYMENT')).toBeNull()
  })
})
