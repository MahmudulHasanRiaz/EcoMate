import { describe, expect, it } from 'vitest'
import { TOPIC_QUERY_KEYS } from './use-tenant-realtime'

const firstElements = (topic: keyof typeof TOPIC_QUERY_KEYS) =>
  TOPIC_QUERY_KEYS[topic].map((key) => key[0])

describe('TOPIC_QUERY_KEYS (WS remainder)', () => {
  it('inventory topic refreshes the inventory surfaces, not only low-stock', () => {
    const keys = firstElements('inventory')
    expect(keys).toContain('dashboard-low-stock')
    expect(keys).toContain('inventory')
    expect(keys).toContain('inventory-stock-overview')
    expect(keys).toContain('inventory-physical-list')
    expect(keys).toContain('inventory-history-logs')
  })

  it('orders topic refreshes the orders list and order detail', () => {
    const keys = firstElements('orders')
    expect(keys).toContain('orders')
    expect(keys).toContain('order')
    expect(keys).toContain('dashboard-stats-kpi')
    expect(keys).toContain('packing')
  })

  it('dashboard topic refreshes expenses and expense analytics', () => {
    const keys = firstElements('dashboard')
    expect(keys).toContain('dashboard-stats-kpi')
    expect(keys).toContain('expenses')
    expect(keys).toContain('expenses-summary')
    expect(keys).toContain('business-analytics-expenses-summary')
  })
})
