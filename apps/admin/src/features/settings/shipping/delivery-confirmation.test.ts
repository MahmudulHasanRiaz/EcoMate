import { describe, expect, it } from 'vitest'
import {
  isDeliveryConfigured,
  parseConfirmedCharges,
  SUGGESTED_INSIDE_DHAKA,
  SUGGESTED_OUTSIDE_DHAKA,
} from './delivery-confirmation'

describe('isDeliveryConfigured', () => {
  it('explicit free 0 is configured, absent is not', () => {
    expect(
      isDeliveryConfigured({ deliveryCharge: '0', activeOptions: 0, activeCustomZones: 0 }),
    ).toBe(true)
    expect(
      isDeliveryConfigured({ activeOptions: 0, activeCustomZones: 0 }),
    ).toBe(false)
    expect(
      isDeliveryConfigured({ deliveryCharge: '', activeOptions: 0, activeCustomZones: 0 }),
    ).toBe(false)
  })

  it('options mode needs an active option', () => {
    expect(
      isDeliveryConfigured({
        shippingMode: 'options',
        deliveryCharge: '60',
        activeOptions: 0,
        activeCustomZones: 0,
      }),
    ).toBe(false)
    expect(
      isDeliveryConfigured({ shippingMode: 'options', activeOptions: 1, activeCustomZones: 0 }),
    ).toBe(true)
  })

  it('zone or district map configures auto_district', () => {
    expect(isDeliveryConfigured({ activeOptions: 0, activeCustomZones: 1 })).toBe(true)
    expect(
      isDeliveryConfigured({
        districtCharges: '{"Dhaka":0}',
        activeOptions: 0,
        activeCustomZones: 0,
      }),
    ).toBe(true)
  })
})

describe('parseConfirmedCharges', () => {
  it('accepts the 60/120 suggestions and explicit free 0', () => {
    expect(parseConfirmedCharges(SUGGESTED_INSIDE_DHAKA, SUGGESTED_OUTSIDE_DHAKA)).toEqual({
      insideDhaka: 60,
      outsideDhaka: 120,
    })
    expect(parseConfirmedCharges('0', '0')).toEqual({ insideDhaka: 0, outsideDhaka: 0 })
  })

  it('rejects empty, negative and non-numeric', () => {
    expect(parseConfirmedCharges('', '120')).toBeNull()
    expect(parseConfirmedCharges('60', '')).toBeNull()
    expect(parseConfirmedCharges('-1', '120')).toBeNull()
    expect(parseConfirmedCharges('free', '120')).toBeNull()
  })
})
