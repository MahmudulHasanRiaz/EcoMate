import { describe, expect, it } from 'vitest'
import { normalizeBalanceSheet, normalizeLedger, normalizeProfitAndLoss, normalizeTrialBalance, pickDefaultPeriod, type FinancialPeriodResponse } from './api'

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

describe('report contract normalization (cycle-12 blank rows / Unbalanced 0=0)', () => {
  it('flattens nested account + numeric totals', () => {
    const tb = normalizeTrialBalance({
      accounts: [{ account: { id: 'a1', code: 'SHADOW-ACC', name: 'Shadow' }, type: 'asset', total_debit: '0', total_credit: '0' }],
      totalDebit: '0', totalCredit: '0',
    })
    expect(tb.accounts[0]).toMatchObject({ account_id: 'a1', account_code: 'SHADOW-ACC', account_name: 'Shadow' })
    expect(tb.totalDebit).toBe(0)
  })
  it('0 = 0 balance sheet is balanced (no string concat)', () => {
    const bs = normalizeBalanceSheet({ assetAccounts: [], liabilityAccounts: [], equityAccounts: [], totalAssets: '0', totalLiabilities: '0', totalEquity: '0' })
    expect(bs.totalAssets).toBe(bs.totalLiabilities + bs.totalEquity)
  })
  it('p&l net + ledger totals are numbers, entry defaults present', () => {
    expect(normalizeProfitAndLoss({ incomeAccounts: [], expenseAccounts: [{ account: { id: 'e', code: 'X', name: 'Rent' }, balance: '-5.50' }], totalIncome: '0', totalExpense: '5.50', netProfit: '-5.50' }).netProfit).toBe(-5.5)
    const led = normalizeLedger({ account: { id: 'a', code: 'C', name: 'Cash', type: 'asset' }, entries: [{ id: 'l1', debit: '10', credit: 0 }], totalDebit: '10', totalCredit: '0' })
    expect(led.entries[0].debit).toBe(10)
    expect(led.entries[0].entry.entryNo).toBe('')
    expect(led.totalDebit).toBe(10)
  })
})
