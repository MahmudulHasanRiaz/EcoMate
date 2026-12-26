import { describe, expect, it } from 'vitest'
import {
  normalizeCoverage,
  normalizeFailures,
  normalizeHealthScore,
  normalizeOverview,
  normalizeQuality,
  normalizeReconciliation,
  normalizeTimeline,
  normalizeWatchdog,
} from './monitoring-normalize'

/** Flat Rust payloads (pre-fix handler) must never crash the page. */
describe('monitoring normalizers (flat Rust shape)', () => {
  it('overview: byEventType object -> rows, dead from outbox', () => {
    const out = normalizeOverview({
      snapshots: 59,
      byEventType: { Purchase: 42, AddToCart: 17 },
      outboxByStatus: { DEAD: 3, PENDING: 1 },
    })
    expect(out.volumeByEventType).toEqual([
      { eventType: 'Purchase', count: 42 },
      { eventType: 'AddToCart', count: 17 },
    ])
    expect(out.deadStats).toEqual({ deadCount: 3, dlqDepth: 3 })
    expect(out.dispatchFunnel).toEqual({})
  })

  it('healthScore/watchdog/coverage/quality always complete', () => {
    const hs = normalizeHealthScore({
      score: 82,
      snapshots: 10,
      components: { identityCoveragePct: 50, deadOutbox: 2 },
    })
    expect(hs.healthScore.grade).toBe('B')
    expect(hs.healthScore.penalties.length).toBeGreaterThan(0)

    const wd = normalizeWatchdog({ alerts: [{ kind: 'dead_outbox', count: 2 }] })
    expect(wd.violations[0].severity).toBe('critical')

    const cov = normalizeCoverage({ snapshots: 10, withContext: 8, withOrder: 5 })
    expect(cov.identityCoverage[0]).toMatchObject({ field: 'context', coverage: 0.8 })

    const q = normalizeQuality({
      snapshots: 10,
      components: { identityCoveragePct: 40, deadOutbox: 1 },
    })
    expect(q.quality.emq.noEmPhShare).toBeCloseTo(0.6)
    expect(q.quality.dead).toBe(1)
  })

  it('failures grouped from dead rows; timeline defaults empty', () => {
    const f = normalizeFailures({
      failures: [
        { lastError: 'timeout', attemptCount: 2 },
        { lastError: 'timeout', attemptCount: 2 },
        { lastError: 'bad token', attemptCount: 1 },
      ],
    })
    expect(f.topFailures[0]).toEqual({ errorMsg: 'timeout', count: 2 })
    expect(f.retryHistogram).toEqual([
      { attemptCount: 1, count: 1 },
      { attemptCount: 2, count: 2 },
    ])
    expect(normalizeTimeline({ points: [] }).events).toEqual([])
  })

  it('reconciliation flat -> partial with measured totals only', () => {
    const out = normalizeReconciliation({
      orders: 10,
      ordersWithPurchase: 7,
      purchaseSnapshots: 8,
      duplicatePurchaseSnapshots: 1,
      missingOrderIds: ['o1'],
      range: { from: '2026-12-27', to: '2026-12-27' },
    })
    expect(out.reconciliation.partial).toBe(true)
    expect(out.reconciliation.matchedPurchases).toBe(7)
    expect(out.reconciliation.missingEligiblePurchases).toBe(3)
    expect(out.reconciliation.missingOrderIds).toEqual(['o1'])
  })

  it('empty payloads are render-safe', () => {
    expect(normalizeOverview(null).volumeByEventType).toEqual([])
    expect(normalizeHealthScore(undefined).healthScore.penalties).toEqual([])
    expect(normalizeWatchdog(null).violations).toEqual([])
    expect(normalizeCoverage(null).identityCoverage).toEqual([])
  })
})
