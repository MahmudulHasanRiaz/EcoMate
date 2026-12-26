import { describe, expect, it } from 'vitest'
import { pickDefaultPeriod, type FinancialPeriodResponse } from './api'

const p = (id: string, startDate: string, endDate: string): FinancialPeriodResponse =>
  ({ id, name: id, startDate, endDate, isClosed: false })

describe('pickDefaultPeriod', () => {
  const periods = [p('nov', '2026-11-01', '2026-11-30'), p('dec', '2026-12-01', '2026-12-31'), p('jan', '2027-01-01', '2027-01-31')]
  it('picks the current month', () => {
    expect(pickDefaultPeriod(periods, '2026-12-27')?.id).toBe('dec')
  })
  it('falls back to the most recent started period', () => {
    expect(pickDefaultPeriod(periods, '2027-03-01')?.id).toBe('jan')
  })
  it('falls back to the earliest upcoming period', () => {
    expect(pickDefaultPeriod(periods, '2026-10-01')?.id).toBe('nov')
  })
  it('handles no periods', () => {
    expect(pickDefaultPeriod([], '2026-12-27')).toBeUndefined()
  })
})
