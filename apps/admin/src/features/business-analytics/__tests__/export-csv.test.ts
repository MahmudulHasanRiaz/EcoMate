import { describe, expect, it } from 'vitest'
import {
  analyticsRangeLabel,
  flattenAnalyticsExport,
} from '../export-csv'

describe('flattenAnalyticsExport', () => {
  it('flattens envelope payloads, KPI objects and row arrays', () => {
    const rows = flattenAnalyticsExport({
      Summary: {
        data: {
          netSales: { value: 1200, state: 'ok' },
          trend: [{ label: '2026-12-01', netSales: 500, orders: 3 }],
          empty: null,
          zero: 0,
        },
        meta: { range: { start: '2026-12-01', end: '2026-12-27' } },
      },
      Missing: undefined,
    })
    expect(rows).toContainEqual(['Summary', '', 'netSales.value', 1200])
    expect(rows).toContainEqual(['Summary', '2026-12-01', 'trend.netSales', 500])
    expect(rows).toContainEqual(['Summary', '2026-12-01', 'trend.orders', 3])
    expect(rows).toContainEqual(['Summary', '', 'zero', 0])
    expect(rows).toContainEqual(['Summary', '', 'range.start', '2026-12-01'])
    expect(rows.some((r) => r[2] === 'empty')).toBe(false)
    expect(rows.some((r) => r[0] === 'Missing')).toBe(false)
  })

  it('labels unlabelled array items by position', () => {
    const rows = flattenAnalyticsExport({
      Rows: { data: { items: [{ amount: 10 }, { amount: 20 }] } },
    })
    expect(rows).toContainEqual(['Rows', '1', 'items.amount', 10])
    expect(rows).toContainEqual(['Rows', '2', 'items.amount', 20])
  })
})

describe('analyticsRangeLabel', () => {
  it('uses preset or the custom range', () => {
    expect(analyticsRangeLabel({ preset: 'last_30_days' })).toBe('last_30_days')
    expect(
      analyticsRangeLabel({
        preset: 'custom',
        startDate: '2026-12-01',
        endDate: '2026-12-27',
      }),
    ).toBe('2026-12-01-to-2026-12-27')
  })
})
