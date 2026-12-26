import type {
  CoverageResponse,
  DedupResponse,
  FailuresResponse,
  FreshnessResponse,
  HealthScoreResponse,
  MirrorCaptureStats,
  OverviewResponse,
  PurchaseReconciliationResponse,
  QualityResponse,
  TimelineResponse,
  WatchdogResponse,
} from './monitoring-api'

/**
 * Contract bridge (audit cycle-10 hard 500): the Rust monitoring
 * handler returned flat aggregates ({byEventType:{…}, snapshots,…})
 * while this page expects nested shapes
 * ({volumeByEventType:[…], healthScore:{penalties:[…]}, …}), so
 * `data.healthScore.penalties` / `data.violations.map` threw and
 * the whole settings shell died. The handler now emits the nested
 * fields too; these normalizers accept BOTH shapes and always
 * return complete, render-safe objects — a partial/legacy payload
 * degrades a card, never the page. Values are only ever derived
 * from fields the server actually measured.
 */

type Obj = Record<string, any>

const obj = (v: unknown): Obj => (v && typeof v === 'object' ? (v as Obj) : {})
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const arr = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : [])
const countMap = (v: unknown): Record<string, number> =>
  Object.fromEntries(
    Object.entries(obj(v)).map(([k, val]) => [k, num(val)]),
  )

export function normalizeOverview(raw: unknown): OverviewResponse {
  const r = obj(raw)
  const byEventType = countMap(r.byEventType)
  const outbox = countMap(r.outboxByStatus)
  return {
    volumeByEventType: Array.isArray(r.volumeByEventType)
      ? r.volumeByEventType
      : Object.entries(byEventType)
          .map(([eventType, count]) => ({ eventType, count }))
          .sort((a, b) => b.count - a.count),
    dispatchFunnel: obj(r.dispatchFunnel) as OverviewResponse['dispatchFunnel'],
    deadStats: {
      deadCount: num(r.deadStats?.deadCount ?? outbox.DEAD),
      dlqDepth: num(r.deadStats?.dlqDepth ?? outbox.DEAD),
    },
    relayHealth: r.relayHealth,
  }
}

export function normalizeFailures(raw: unknown): FailuresResponse {
  const r = obj(raw)
  if (Array.isArray(r.topFailures) || Array.isArray(r.retryHistogram)) {
    return {
      topFailures: arr(r.topFailures),
      retryHistogram: arr(r.retryHistogram),
    }
  }
  const failures = arr<Obj>(r.failures)
  const byError = new Map<string, number>()
  const byAttempt = new Map<number, number>()
  for (const f of failures) {
    const msg = String(f.lastError ?? 'Unknown error')
    byError.set(msg, (byError.get(msg) ?? 0) + 1)
    const attempt = num(f.attemptCount)
    byAttempt.set(attempt, (byAttempt.get(attempt) ?? 0) + 1)
  }
  return {
    topFailures: [...byError.entries()]
      .map(([errorMsg, count]) => ({ errorMsg, count }))
      .sort((a, b) => b.count - a.count),
    retryHistogram: [...byAttempt.entries()]
      .map(([attemptCount, count]) => ({ attemptCount, count }))
      .sort((a, b) => a.attemptCount - b.attemptCount),
  }
}

export function normalizeFreshness(raw: unknown): FreshnessResponse {
  const r = obj(raw)
  return {
    avgCaptureToDispatchSec: num(r.avgCaptureToDispatchSec),
    p95CaptureToDispatchSec: num(r.p95CaptureToDispatchSec),
  }
}

export function normalizeDedup(raw: unknown): DedupResponse {
  const r = obj(raw)
  if (Array.isArray(r.keyUsage)) return { keyUsage: r.keyUsage }
  const keyUsage: DedupResponse['keyUsage'] = []
  if (r.distinctEventIds != null)
    keyUsage.push({ key: 'event_id', events: num(r.distinctEventIds) })
  if (r.contexts != null)
    keyUsage.push({ key: 'context_external_id', events: num(r.contexts) })
  return { keyUsage }
}

export function normalizeMirror(raw: unknown): { mirrorCapture: MirrorCaptureStats } {
  const r = obj(raw)
  const m = obj(r.mirrorCapture)
  if (Object.keys(m).length > 0) {
    return {
      mirrorCapture: {
        totalSnapshots: num(m.totalSnapshots),
        browserOrigin: num(m.browserOrigin),
        serverOrigin: num(m.serverOrigin),
        browserMirrorRatio: num(m.browserMirrorRatio),
      },
    }
  }
  const total = num(r.snapshots)
  const bySource = countMap(r.byActionSource)
  const browser = Object.entries(bySource)
    .filter(([k]) => /browser|website/i.test(k))
    .reduce((sum, [, v]) => sum + v, 0)
  return {
    mirrorCapture: {
      totalSnapshots: total,
      browserOrigin: browser,
      serverOrigin: Math.max(0, total - browser),
      browserMirrorRatio: total > 0 ? browser / total : 0,
    },
  }
}

const gradeFor = (score: number): HealthScoreResponse['healthScore']['grade'] =>
  score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : score >= 40 ? 'D' : 'F'

export function normalizeHealthScore(raw: unknown): HealthScoreResponse {
  const r = obj(raw)
  const hs = obj(r.healthScore)
  const score = num(hs.score ?? r.score)
  const penalties = arr<Obj>(hs.penalties)
  if (penalties.length === 0 && r.components) {
    const c = obj(r.components)
    if (num(c.identityCoveragePct) < 100 && num(r.snapshots) > 0)
      penalties.push({
        code: 'identity_coverage',
        points: Math.round((100 - num(c.identityCoveragePct)) * 0.4),
        message: `Identity coverage ${num(c.identityCoveragePct)}%`,
      })
    if (num(c.deadOutbox) > 0)
      penalties.push({
        code: 'dead_outbox',
        points: num(c.deadOutbox),
        message: `${num(c.deadOutbox)} dead dispatch(es)`,
      })
  }
  return {
    healthScore: {
      score,
      grade: (hs.grade as HealthScoreResponse['healthScore']['grade']) ?? gradeFor(score),
      penalties: penalties.map((p) => ({
        code: String(p.code ?? 'penalty'),
        points: num(p.points),
        message: String(p.message ?? ''),
      })),
    },
  }
}

export function normalizeQuality(raw: unknown): QualityResponse {
  const r = obj(raw)
  const q = obj(r.quality)
  const emq = obj(q.emq)
  const mirror = obj(q.mirror)
  const snapshots = num(q.capturedSnapshots ?? r.snapshots)
  const identityPct = num(r.components?.identityCoveragePct)
  return {
    quality: {
      windowedDispatches: num(q.windowedDispatches),
      sent: num(q.sent),
      deduped: num(q.deduped),
      failed: num(q.failed),
      dead: num(q.dead ?? r.components?.deadOutbox),
      retried: num(q.retried),
      dedupedCaptures: num(q.dedupedCaptures),
      capturedSnapshots: snapshots,
      replayed: num(q.replayed),
      dedupRate: num(q.dedupRate),
      retryRate: num(q.retryRate),
      emq: {
        windowedDispatches: num(emq.windowedDispatches ?? q.windowedDispatches),
        qualityFlagged: num(emq.qualityFlagged),
        noEmPhShare:
          emq.noEmPhShare != null
            ? num(emq.noEmPhShare)
            : snapshots > 0
              ? Math.max(0, 1 - identityPct / 100)
              : 0,
      },
      mirror: {
        totalSnapshots: num(mirror.totalSnapshots ?? snapshots),
        browserOrigin: num(mirror.browserOrigin),
        serverOrigin: num(mirror.serverOrigin),
        browserMirrorRatio: num(mirror.browserMirrorRatio),
      },
    },
  }
}

export function normalizeCoverage(raw: unknown): CoverageResponse {
  const r = obj(raw)
  if (Array.isArray(r.identityCoverage)) return { identityCoverage: r.identityCoverage }
  const total = num(r.snapshots)
  const identity = obj(r.identity)
  const rows: CoverageResponse['identityCoverage'] = []
  const push = (field: string, count: number) => {
    if (total > 0)
      rows.push({ field, base: 'snapshot', count, total, coverage: count / total })
  }
  if (r.withContext != null) push('context', num(r.withContext))
  if (r.withOrder != null) push('order', num(r.withOrder))
  for (const field of ['email', 'phone', 'firstName', 'any'] as const) {
    if (identity[field] != null) push(field, num(identity[field]))
  }
  if (rows.length === 0 && r.identityCoveragePct != null && total > 0) {
    push('any', Math.round((num(r.identityCoveragePct) / 100) * total))
  }
  return { identityCoverage: rows }
}

export function normalizeWatchdog(raw: unknown): WatchdogResponse {
  const r = obj(raw)
  if (Array.isArray(r.violations)) return { violations: r.violations }
  const violations: WatchdogResponse['violations'] = []
  for (const alert of arr<Obj>(r.alerts)) {
    const kind = String(alert.kind ?? '')
    const count = num(alert.count)
    violations.push({
      severity: kind === 'dead_outbox' ? 'critical' : kind === 'overdue_pending' ? 'warning' : 'info',
      code: kind || 'alert',
      message:
        kind === 'dead_outbox'
          ? `${count} dead dispatch(es) need attention`
          : kind === 'overdue_pending'
            ? `${count} dispatch(es) overdue`
            : `${count} dispatch(es) in flight`,
    })
  }
  return { violations }
}

export function normalizeReconciliation(
  raw: unknown,
): PurchaseReconciliationResponse {
  const r = obj(raw)
  const rec = obj(r.reconciliation)
  if (Object.keys(rec).length > 0) {
    return {
      reconciliation: {
        newOrders: num(rec.newOrders),
        confirmedOrders: num(rec.confirmedOrders),
        deliveredOrders: num(rec.deliveredOrders),
        confirmedBySource: {
          DIRECT_WEBSITE: num(rec.confirmedBySource?.DIRECT_WEBSITE),
          POS: num(rec.confirmedBySource?.POS),
          INCOMPLETE_CONVERSION: num(rec.confirmedBySource?.INCOMPLETE_CONVERSION),
          MANUAL: num(rec.confirmedBySource?.MANUAL),
        },
        eligibleConfirmed: num(rec.eligibleConfirmed),
        configExcludedConfirmed: num(rec.configExcludedConfirmed),
        configExcludedBreakdown: arr(rec.configExcludedBreakdown),
        expectedPurchases: num(rec.expectedPurchases),
        canonicalPurchases: num(rec.canonicalPurchases),
        matchedPurchases: num(rec.matchedPurchases),
        missingEligiblePurchases: num(rec.missingEligiblePurchases),
        unexpectedPurchases: num(rec.unexpectedPurchases),
        dedupedPurchases: num(rec.dedupedPurchases),
        instantPurchases: num(rec.instantPurchases),
        validatedPurchases: num(rec.validatedPurchases),
        offlinePurchases: num(rec.offlinePurchases),
        browserPurchases: num(rec.browserPurchases),
        replayedEvents: num(rec.replayedEvents),
        providerReconciliation: arr(rec.providerReconciliation),
        missingOrderIds: arr(rec.missingOrderIds),
        unexpectedOrderIds: arr(rec.unexpectedOrderIds),
        configExcludedOrderIds: arr(rec.configExcludedOrderIds),
        metaPurchaseMode: String(rec.metaPurchaseMode ?? ''),
        metaValidatedStatus: String(rec.metaValidatedStatus ?? ''),
        range: {
          from: String(rec.range?.from ?? ''),
          to: String(rec.range?.to ?? ''),
        },
        partial: rec.partial === true,
      },
    }
  }
  // Flat Rust shape: only measured totals; classification sections
  // are hidden via `partial` instead of showing invented zeros.
  const orders = num(r.orders)
  const matched = num(r.ordersWithPurchase)
  return {
    reconciliation: {
      newOrders: orders,
      confirmedOrders: 0,
      deliveredOrders: 0,
      confirmedBySource: { DIRECT_WEBSITE: 0, POS: 0, INCOMPLETE_CONVERSION: 0, MANUAL: 0 },
      eligibleConfirmed: orders,
      configExcludedConfirmed: 0,
      configExcludedBreakdown: [],
      expectedPurchases: orders,
      canonicalPurchases: num(r.purchaseSnapshots),
      matchedPurchases: matched,
      missingEligiblePurchases: Math.max(0, orders - matched),
      unexpectedPurchases: 0,
      dedupedPurchases: Math.max(0, num(r.duplicatePurchaseSnapshots)),
      instantPurchases: 0,
      validatedPurchases: 0,
      offlinePurchases: 0,
      browserPurchases: 0,
      replayedEvents: 0,
      providerReconciliation: [],
      missingOrderIds: arr(r.missingOrderIds),
      unexpectedOrderIds: [],
      configExcludedOrderIds: [],
      metaPurchaseMode: '',
      metaValidatedStatus: '',
      range: { from: String(r.range?.from ?? ''), to: String(r.range?.to ?? '') },
      partial: true,
    },
  }
}

export function normalizeTimeline(raw: unknown): TimelineResponse {
  const r = obj(raw)
  return {
    eventType: (r.eventType as string | null) ?? null,
    status: (r.status as string | null) ?? null,
    events: arr(r.events),
  }
}
