import { describe, expect, it } from 'vitest'
import { bulkToggleTargets, couponTogglePayload, validateCouponForm, type CouponForm } from './coupon-logic'

const base: CouponForm = {
  code: 'SAVE10', type: 'percentage', value: '10', minOrderValue: '',
  maxUses: '', maxUsesPerCustomer: '', percentageCap: '', startsAt: '', expiresAt: '',
}

describe('validateCouponForm bounds', () => {
  it('accepts a valid coupon and exact 100%', () => {
    expect(validateCouponForm(base)).toBe('')
    expect(validateCouponForm({ ...base, value: '100' })).toBe('')
  })
  it('rejects >100%, zero/negative/NaN value, empty code', () => {
    expect(validateCouponForm({ ...base, value: '150' })).toContain('between 0 and 100')
    for (const value of ['0', '-5', '', 'abc']) {
      expect(validateCouponForm({ ...base, value })).not.toBe('')
    }
    expect(validateCouponForm({ ...base, code: '  ' })).toContain('required')
  })
  it('rejects negative limits and fractional/zero use caps', () => {
    expect(validateCouponForm({ ...base, minOrderValue: '-1' })).toContain('negative')
    expect(validateCouponForm({ ...base, percentageCap: '-1' })).toContain('negative')
    expect(validateCouponForm({ ...base, maxUses: '0' })).toContain('whole number')
    expect(validateCouponForm({ ...base, maxUsesPerCustomer: '1.5' })).toContain('whole number')
  })
  it('rejects per-customer > max uses and expiry before start', () => {
    expect(validateCouponForm({ ...base, maxUses: '5', maxUsesPerCustomer: '6' })).toContain('cannot exceed')
    expect(validateCouponForm({ ...base, startsAt: '2026-01-02', expiresAt: '2026-01-01' })).toContain('Expiry')
  })
})

describe('coupon toggle (row + bulk deactivate)', () => {
  const row = { id: '1', code: 'AUDITTESTB', type: 'flat', value: 100, isActive: true, maxUses: null }
  it('payload flips isActive, preserves fields, omits nulls', () => {
    expect(couponTogglePayload(row, false)).toEqual({
      isActive: false, code: 'AUDITTESTB', type: 'flat', value: 100,
    })
  })
  it('bulk targets only selected rows that change state (empty selection = none)', () => {
    const list = [row, { id: '2', code: 'B', isActive: false }, { id: '3', code: 'C', isActive: true }]
    expect(bulkToggleTargets(list, ['1', '2'], false).map((c) => c['id'])).toEqual(['1'])
    expect(bulkToggleTargets(list, [], false)).toEqual([])
    expect(bulkToggleTargets(list, ['2'], true).map((c) => c['id'])).toEqual(['2'])
  })
})
