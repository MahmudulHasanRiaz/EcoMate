import { describe, it, expect } from 'vitest'
import { runStatusTone, syncPollInterval, failureSummary, shortHash, isAttemptEligibleUi, isWebhookFailureReplayableUi, syncItemReasonLabel } from './sync-api'

describe('sync-api helpers (P4 Sync Center)', () => {
  it('runStatusTone maps run status to badge tones', () => {
    expect(runStatusTone('SUCCESS')).toBe('success')
    expect(runStatusTone('PARTIAL')).toBe('warning')
    expect(runStatusTone('FAILED')).toBe('destructive')
    expect(runStatusTone('RUNNING')).toBe('info')
    expect(runStatusTone('CANCELLED')).toBe('muted')
  })

  it('syncItemReasonLabel explains EMPTY_SWEEP in plain English, passes other reasons through', () => {
    expect(syncItemReasonLabel('EMPTY_SWEEP')).toBe(
      'Nothing to push — no products were assigned to this store when the sweep ran.',
    )
    // The backend item carries the full `CODE: detail` reason — the label
    // matches on the code prefix, not the bare key.
    expect(syncItemReasonLabel('EMPTY_SWEEP: 0 products assigned — nothing to push; product sync pushes EcoMate products out, it does not import')).toBe(
      'Nothing to push — no products were assigned to this store when the sweep ran.',
    )
    expect(syncItemReasonLabel('MISSING_SKU')).toBe('MISSING_SKU')
    expect(syncItemReasonLabel('MISSING_SKU: a product without an SKU cannot be distributed')).toBe(
      'MISSING_SKU: a product without an SKU cannot be distributed',
    )
    expect(syncItemReasonLabel(null)).toBe('—')
    expect(syncItemReasonLabel(undefined)).toBe('—')
  })


  it('syncItemReasonLabel strips internal deviation asides without eating the sentence', () => {
    expect(syncItemReasonLabel('Order rejected: zero stock (operator-directed deviation from BR-13/BR-16)'))
      .toBe('Order rejected: zero stock')
    expect(syncItemReasonLabel('Order rejected (deviation (operator-directed) from BR-13) for zero stock'))
      .toBe('Order rejected for zero stock')
    expect(syncItemReasonLabel('Sync failed; deviation from BR-10 bound (operator review required)'))
      .toBe('Sync failed; bound (operator review required)')
    // Legitimate operator-facing "deviation" text is not an internal aside.
    expect(syncItemReasonLabel('Stock deviation detected: quantity differs'))
      .toBe('Stock deviation detected: quantity differs')
    expect(syncItemReasonLabel('Price deviation from store value; kept EcoMate value'))
      .toBe('Price deviation from store value; kept EcoMate value')
  })

  it('syncPollInterval is 5s while a run is RUNNING, 30s otherwise', () => {
    expect(syncPollInterval(undefined)).toBe(30000)
    expect(syncPollInterval([])).toBe(30000)
    expect(
      syncPollInterval([{ status: 'SUCCESS' } as never]),
    ).toBe(30000)
    expect(
      syncPollInterval([{ status: 'SUCCESS' }, { status: 'RUNNING' }] as never),
    ).toBe(5000)
  })

  it('failureSummary leads with a business sentence and a primary action', () => {
    const partial = failureSummary(
      { status: 'PARTIAL', failedCount: 2, totalCount: 10 } as never,
      'Woo Store',
    )
    expect(partial.sentence).toMatch(/Woo Store.*partially failed/)
    expect(partial.action).toBe('Review failed items')
    const failed = failureSummary({ status: 'FAILED' } as never)
    expect(failed.action).toBe('Reconnect Store')
  })

  it('failureSummary names PRODUCT_IMPORT runs as imports, not syncs', () => {
    const partial = failureSummary(
      { status: 'PARTIAL', scope: 'PRODUCT_IMPORT', failedCount: 2, totalCount: 10 } as never,
      'Woo Store',
    )
    expect(partial.sentence).toMatch(/Woo Store.*import partially failed/)
    expect(partial.action).toBe('Review failed items')
    const failed = failureSummary({ status: 'FAILED', scope: 'PRODUCT_IMPORT' } as never)
    expect(failed.sentence).toMatch(/import failed/)
    expect(failed.action).toBe('Review import')
    // Non-import runs keep the sync wording.
    const syncFailed = failureSummary({ status: 'FAILED', scope: 'PRODUCT' } as never)
    expect(syncFailed.sentence).toMatch(/product sync failed/)
    expect(syncFailed.action).toBe('Reconnect Store')
  })

  it('shortHash truncates 64-hex baselines, passes through short values', () => {
    expect(shortHash(null)).toBe('—')
    expect(shortHash('abc')).toBe('abc')
    expect(shortHash('a'.repeat(64))).toBe(`${'a'.repeat(8)}…aaaa`)
  })

  it('isAttemptEligibleUi mirrors the backend retry gate (P11)', () => {
    const now = new Date('2026-09-25T12:00:00.000Z')
    expect(isAttemptEligibleUi({ status: 'PENDING' } as never, now)).toBe(true)
    expect(isAttemptEligibleUi({ status: 'FAILED' } as never, now)).toBe(true)
    expect(isAttemptEligibleUi({ status: 'PENDING', nextRetryAt: '2026-09-25T11:00:00.000Z' } as never, now)).toBe(true)
    expect(isAttemptEligibleUi({ status: 'PENDING', nextRetryAt: '2026-09-25T13:00:00.000Z' } as never, now)).toBe(false)
    expect(isAttemptEligibleUi({ status: 'DEAD' } as never, now)).toBe(false)
    expect(isAttemptEligibleUi({ status: 'SUCCESS' } as never, now)).toBe(false)
    expect(isAttemptEligibleUi({ status: 'SKIPPED' } as never, now)).toBe(false)
  })

  it('isWebhookFailureReplayableUi mirrors the backend replay gate (G-12)', () => {
    const base = { status: 'OPEN', reason: 'ENQUEUE_FAILED', payload: { externalOrderId: 'ext-1' } } as never
    expect(isWebhookFailureReplayableUi(base)).toBe(true)
    expect(isWebhookFailureReplayableUi({ ...base, reason: 'INGEST_FAILED' } as never)).toBe(true)
    // Non-replayable reasons never had a verified payload to re-fetch.
    expect(isWebhookFailureReplayableUi({ ...base, reason: 'SIGNATURE_MISMATCH' } as never)).toBe(false)
    expect(isWebhookFailureReplayableUi({ ...base, reason: 'UNKNOWN_STORE' } as never)).toBe(false)
    expect(isWebhookFailureReplayableUi({ ...base, reason: 'MISSING_DELIVERY_ID' } as never)).toBe(false)
    expect(isWebhookFailureReplayableUi({ ...base, reason: 'AUTO_SYNC_DISABLED' } as never)).toBe(false)
    // Non-OPEN rows are done.
    expect(isWebhookFailureReplayableUi({ ...base, status: 'RESOLVED' } as never)).toBe(false)
    expect(isWebhookFailureReplayableUi({ ...base, status: 'IGNORED' } as never)).toBe(false)
    // No external order id → nothing to re-fetch.
    expect(isWebhookFailureReplayableUi({ ...base, payload: null } as never)).toBe(false)
    expect(isWebhookFailureReplayableUi({ ...base, payload: { total: 250 } } as never)).toBe(false)
    expect(isWebhookFailureReplayableUi({ ...base, payload: { externalOrderId: '' } } as never)).toBe(false)
  })
})
