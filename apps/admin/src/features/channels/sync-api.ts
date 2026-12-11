import { apiClient } from '@/lib/api-client'

// ─── Sync Center shapes (§10 sync operations) ─────────────────────────────

export type SyncRunStatus = 'RUNNING' | 'SUCCESS' | 'PARTIAL' | 'FAILED' | 'CANCELLED'
export type SyncScope = 'PRODUCT' | 'STOCK' | 'ORDER_INGEST' | 'ORDER_PUSH' | 'RECONCILE' | 'MAINTENANCE' | 'PUBLISH' | 'PRODUCT_IMPORT'
export type SyncItemStatus = 'PENDING' | 'SUCCESS' | 'SKIPPED' | 'FAILED' | 'DEAD'
export type SyncIssueStatus = 'OPEN' | 'RESOLVED' | 'IGNORED'
export type FieldOwnership = 'ECOMATE' | 'EXTERNAL' | 'CONFLICT'

export interface SyncRunResponse {
  id: string
  scope: SyncScope
  status: SyncRunStatus
  triggerType: string
  storeId?: string | null
  provider?: string | null
  windowDays?: number | null
  wideningReason?: string | null
  /** Additive P11 alias: { days, reason } alongside windowDays/wideningReason. */
  widenedWindow?: { days: number | null; reason?: string | null } | null
  correlationId?: string | null
  createdCount: number
  updatedCount: number
  skippedCount: number
  failedCount: number
  totalCount: number
  startedAt: string
  finishedAt?: string | null
  storeName?: string; storeKind?: string
}

export interface SyncRunItemResponse {
  id: string
  runId: string
  storeId?: string | null
  productId?: string | null
  objectType: string
  externalObjectId?: string | null
  status: SyncItemStatus
  reason?: string | null
  field?: string | null
  auditLevel?: string | null
}

export interface SyncIssueResponse {
  id: string
  storeId: string
  code: string
  objectType: string
  objectKey: string
  productId?: string | null
  field?: string | null
  message: string
  status: SyncIssueStatus
  occurrences: number
  firstSeenAt: string
  lastSeenAt: string
  resolveNote?: string | null
  storeName?: string; productName?: string; productSku?: string
  ecoMateValue?: string | null; externalValue?: string | null
}

export interface SyncAttemptResponse {
  id: string
  runId?: string | null
  storeId?: string | null
  objectType: string
  objectKey: string
  productId?: string | null
  field?: string | null
  attemptNo: number
  status: SyncItemStatus
  errorCategory?: string | null
  errorMessage?: string | null
  nextRetryAt?: string | null
  createdAt: string
  storeName?: string; productName?: string; productSku?: string
}

export interface StoreHealthGridRow {
  storeId: string
  name: string
  kind: string
  provider: string
  status: string
  healthState: string
  lastSyncAt?: string | null
  lastHealthCheckAt?: string | null
  lastError?: string | null
  latestCheck?: Record<string, unknown> | null
  openIssues: number
  activeRuns: number
}

export interface RetentionStatusResponse {
  policy: {
    syncRunsDays: number
    syncRunItemsDays: number
    syncAttemptsDays: number
    resolvedIgnoredIssuesDays: number
    openIssues: string
    webhookDeliveriesDays: number
    healthChecksDays: number
  }
  lastPurgeRun?: SyncRunResponse | null
}

export interface OverrideAuditItem {
  id: string
  runId: string
  storeId?: string | null
  productId?: string | null
  objectType: string
  status: SyncItemStatus
  reason?: string | null
  field?: string | null
  createdAt: string
  storeName?: string; productName?: string; productSku?: string
}

export interface FieldStateResponse {
  id: string
  storeId: string
  productId: string
  field: string
  ownership: FieldOwnership
  baselineHash?: string | null
  externalHash?: string | null
  evidence?: 'PLUGIN' | 'INFERRED' | null
  ecoMateValue?: unknown
  externalValue?: unknown
  lastPushedAt?: string | null
  updatedAt: string
  storeName?: string; productName?: string; productSku?: string
}

/** GET /sync/product-history — mapping + field states + recent items for one
 * product on one store. `mapping.externalUrl` is the "View in store" link
 * after a push (StoreProductMapping.externalUrl, nullable until mapped). */
export interface ProductHistoryResponse {
  storeId: string
  productId: string
  mapping?: { externalId?: string | null; externalUrl?: string | null } | null
  states?: { field: string; ownership: string; evidence?: string | null; lastPushedAt?: string | null }[]
  items?: { id: string; status: string; objectType: string; field?: string | null; reason?: string | null; createdAt: string }[]
}

/** GET /stores/:id/remote-product?sku= — SKU-exists probe for the adopt
 * warning (BR-05): a same-SKU remote product is linked, not re-created. */
export interface RemoteSkuProbeResponse {
  exists: boolean
  externalId?: string
}

// ─── Webhook failures (Phase 9 G-12/G-16) ───────────────────────────────────

export type WebhookFailureStatus = 'OPEN' | 'RESOLVED' | 'IGNORED'

/** Sanitized allowlist payload (J-11) — order identity + totals only, never PII/secrets. */
export interface WebhookFailurePayload {
  externalOrderId?: string
  status?: string
  total?: number
  currency?: string
  itemCount?: number
  storeKey?: string
}

export interface WebhookFailureResponse {
  id: string
  storeId: string | null
  deliveryKey: string | null
  topic: string | null
  reason: string
  status: WebhookFailureStatus
  payload: WebhookFailurePayload | null
  occurrences: number
  firstSeenAt: string
  lastSeenAt: string
  resolvedAt: string | null
}

export interface WebhookFailureListResponse {
  data: WebhookFailureResponse[]
  meta: { page: number; limit: number; total: number; totalPages: number }
}

export interface WebhookReplayResponse {
  replayed: boolean
  runId: string
  jobId: string
}

// ─── Pure helpers (unit-tested) ───────────────────────────────────────────

export function runStatusTone(status: SyncRunStatus): 'success' | 'warning' | 'destructive' | 'muted' | 'info' {
  switch (status) {
    case 'SUCCESS': return 'success'
    case 'PARTIAL': return 'warning'
    case 'FAILED': return 'destructive'
    case 'RUNNING': return 'info'
    case 'CANCELLED':
    default: return 'muted'
  }
}

/** Polling: 5s while a run is RUNNING, 30s otherwise (§11). */
export function syncPollInterval(runs: SyncRunResponse[] | undefined): number {
  return (runs ?? []).some((r) => r.status === 'RUNNING') ? 5000 : 30000
}

/** Business-first failure sentence with a primary action (§11 UX contract). */
export function failureSummary(run: SyncRunResponse, storeName?: string): { sentence: string; action: string } {
  const store = storeName ?? 'A store'
  // Import runs (§5.1) are SyncRuns too — but "product sync failed" would
  // misname an import failure, so they get their own sentences.
  if (run.scope === 'PRODUCT_IMPORT') {
    if (run.status === 'PARTIAL') {
      return { sentence: `${store} product import partially failed (${run.failedCount} of ${run.totalCount} items).`, action: 'Review failed items' }
    }
    return { sentence: `${store} product import failed before any item succeeded.`, action: 'Review import' }
  }
  if (run.status === 'PARTIAL') {
    return { sentence: `${store} product sync partially failed (${run.failedCount} of ${run.totalCount} items).`, action: 'Review failed items' }
  }
  return { sentence: `${store} product sync failed before any item succeeded.`, action: 'Reconnect Store' }
}

export function shortHash(hash: string | null | undefined): string {
  if (!hash) return '—'
  return hash.length > 12 ? `${hash.slice(0, 8)}…${hash.slice(-4)}` : hash
}

/** P11: mirrors backend `isAttemptEligible` — gates Retry buttons in the UI. */
export function isAttemptEligibleUi(
  attempt: { status: SyncItemStatus; nextRetryAt?: string | null },
  now: Date = new Date(),
): boolean {
  if (attempt.status !== 'PENDING' && attempt.status !== 'FAILED') return false
  if (!attempt.nextRetryAt) return true
  return new Date(attempt.nextRetryAt).getTime() <= now.getTime()
}

/** Phase 9 G-12: mirrors backend `REPLAYABLE_FAILURE_REASONS` — only an OPEN
 * ENQUEUE_FAILED / INGEST_FAILED row with a known external order id can be
 * replayed (signature/unknown-store rows never had a verified payload). */
export function isWebhookFailureReplayableUi(failure: WebhookFailureResponse): boolean {
  if (failure.status !== 'OPEN') return false
  if (failure.reason !== 'ENQUEUE_FAILED' && failure.reason !== 'INGEST_FAILED') return false
  return typeof failure.payload?.externalOrderId === 'string' && failure.payload.externalOrderId.length > 0
}

/** Plain-English labels for sync-item reasons. Unknown reasons pass through
 * verbatim so a new backend reason is never hidden. EMPTY_SWEEP is the
 * backend's SKIPPED item when a sweep finds nothing to push — without the
 * label the run detail would show a bare success with 0 counts and a cryptic
 * code, so the explanation must be visible here. */
const SYNC_ITEM_REASON_LABELS: Record<string, string> = {
  EMPTY_SWEEP: 'Nothing to push — no products were assigned to this store when the sweep ran.',
}

export function syncItemReasonLabel(reason: string | null | undefined): string {
  if (!reason) return '—'
  // Backend reason codes ride as a `CODE: detail` prefix (the EMPTY_SWEEP
  // item carries the full sentence) — match on the code before the colon.
  const code = reason.split(':')[0]
  // Same internal-reference stripping as cleanChannelText (channel-pages).
  const cleaned = reason
    // Parenthetical internal asides, incl. one nesting level:
    // "(operator-directed deviation from BR-13/BR-16)", "(BR-17)".
    .replace(/\((?:[^()]|\([^()]*\))*\)/g, (m) =>
      /\b(?:deviations?|operator[-\s]directed)\b/i.test(m) ||
      /^\(\s*(?:BR|P)-?\d+(?:\s*[/,+]\s*(?:BR|P)-?\d+)*\s*\)$/i.test(m) ? '' : m)
    // Standalone internal deviation phrase, bounded by its rule codes so
    // the rest of the sentence survives (the old clause-eating regex left
    // fragments like "Rejected per )" and deleted legitimate text such as
    // "Stock deviation detected: quantity differs").
    .replace(/\b(?:operator[-\s]directed\s+)?deviations?\s+from\s+(?:BR|P)-?\d+(?:\s*[/,+]\s*(?:BR|P)-?\d+)*/gi, '')
    .replace(/\boperator[-\s]directed\s+deviations?\b/gi, '')
    .replace(/\bper\s+deviation\s+note\b/gi, '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '')
    .replace(/\b[0-9a-f]{32,}\b/gi, '')
    .replace(/\b(?:BR|P)-?\d+\b/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/([,.;:])\s*([,.;:])/g, '$1')
    .replace(/^[\s·—–-]+|[\s·—–-]+$/g, '')
    .trim()
  return SYNC_ITEM_REASON_LABELS[code] ?? SYNC_ITEM_REASON_LABELS[reason] ?? (cleaned || '—')
}

// ─── API client ───────────────────────────────────────────────────────────

export const syncApi = {
  triggerStoreSync: (storeId: string, scope = 'PRODUCT') =>
    apiClient.post<{ runId: string }>(`/stores/${storeId}/sync`, { scope }).then((r) => r.data),
  /** Per-product push (P1): auto-assigns the product to the store (D-2) and
   * returns immediately — the run is async, poll runDetail for the result. */
  pushProductToStore: (storeId: string, productId: string) =>
    apiClient.post<{ runId: string }>(`/stores/${storeId}/sync-product`, { productId }).then((r) => r.data),
  /** SKU-exists probe for the adopt warning (BR-05 / G-9). */
  probeRemoteSku: (storeId: string, sku: string) =>
    apiClient.get<RemoteSkuProbeResponse>(`/stores/${storeId}/remote-product`, { params: { sku } }).then((r) => r.data),
  reconcileOrders: (storeId: string) =>
    apiClient.post<{ runId: string }>(`/stores/${storeId}/reconcile-orders`, {}).then((r) => r.data),
  stockSync: (storeId: string) =>
    apiClient.post<{ runId: string }>(`/sync/stores/${storeId}/stock-sync`, {}).then((r) => r.data),
  syncAll: (scope = 'PRODUCT') =>
    apiClient.post<{ batchRunId: string; childRunIds: string[]; excludedNativeCount: number }>('/stores/sync-all', { scope }).then((r) => r.data),
  publish: () => apiClient.post<{ runId: string }>('/sync/publish', {}).then((r) => r.data),
  runs: (params?: Record<string, string>) => apiClient.get<SyncRunResponse[]>('/sync/runs', { params }).then((r) => r.data),
  runDetail: (id: string) => apiClient.get<SyncRunResponse & { items: SyncRunItemResponse[] }>(`/sync/runs/${id}`).then((r) => r.data),
  runItems: (id: string, params?: Record<string, string>) =>
    apiClient.get<SyncRunItemResponse[]>(`/sync/runs/${id}/items`, { params }).then((r) => r.data),
  cancelRun: (id: string) => apiClient.post(`/sync/runs/${id}/cancel`, {}).then((r) => r.data),
  attempts: (params?: Record<string, string>) => apiClient.get('/sync/attempts', { params }).then((r) => r.data),
  retryAttempt: (id: string) => apiClient.post(`/sync/attempts/${id}/retry`, {}).then((r) => r.data),
  retryAttempts: (attemptIds: string[]) => apiClient.post('/sync/attempts/retry', { attemptIds }).then((r) => r.data),
  retryAllAttempts: (storeId?: string) => apiClient.post('/sync/attempts/retry-all', storeId ? { storeId } : {}).then((r) => r.data),
  ignoreAttempt: (id: string, note?: string) => apiClient.post(`/sync/attempts/${id}/ignore`, { note }).then((r) => r.data),
  healthGrid: (kind?: string) =>
    apiClient.get<StoreHealthGridRow[]>('/sync/health', { params: kind ? { kind } : {} }).then((r) => r.data),
  overridesHistory: (storeId?: string) =>
    apiClient.get<OverrideAuditItem[]>('/sync/overrides/history', { params: storeId ? { storeId } : {} }).then((r) => r.data),
  retentionStatus: () => apiClient.get<RetentionStatusResponse>('/sync/retention/status').then((r) => r.data),
  triggerRetentionPurge: () => apiClient.post('/sync/retention/purge', {}).then((r) => r.data),
  issues: (params?: Record<string, string>) => apiClient.get<SyncIssueResponse[]>('/sync/issues', { params }).then((r) => r.data),
  resolveIssue: (id: string, note?: string) => apiClient.post(`/sync/issues/${id}/resolve`, { note }).then((r) => r.data),
  ignoreIssue: (id: string, note?: string) => apiClient.post(`/sync/issues/${id}/ignore`, { note }).then((r) => r.data),
  productHistory: (storeId: string, productId: string) =>
    apiClient.get<ProductHistoryResponse>(`/sync/product-history`, { params: { storeId, productId } }).then((r) => r.data),
  overrides: (storeId?: string) =>
    apiClient.get<FieldStateResponse[]>('/sync/overrides', { params: storeId ? { storeId } : {} }).then((r) => r.data),
  retryOverrides: (overrideIds: string[]) => apiClient.post('/sync/overrides/retry', { overrideIds }).then((r) => r.data),
  forceEcoMate: (storeId: string, productId: string, fields: string[]) =>
    apiClient.post(`/stores/${storeId}/products/${productId}/overrides/reset`, { fields }).then((r) => r.data),
  keepExternal: (storeId: string, productId: string, fields: string[]) =>
    apiClient.post(`/stores/${storeId}/products/${productId}/overrides/keep`, { fields }).then((r) => r.data),
  resetAll: (storeId: string, productId: string) =>
    apiClient.post(`/stores/${storeId}/products/${productId}/overrides/reset-all`, {}).then((r) => r.data),
  // Phase 9 G-12/G-16: failed webhook deliveries per store (paginated, newest first).
  webhookFailures: (storeId: string, params?: Record<string, string>) =>
    apiClient.get<WebhookFailureListResponse>(`/stores/${storeId}/webhook-failures`, { params }).then((r) => r.data),
  replayWebhookFailure: (storeId: string, failureId: string) =>
    apiClient.post<WebhookReplayResponse>(`/stores/${storeId}/webhook-failures/${failureId}/replay`, {}).then((r) => r.data),
  ignoreWebhookFailure: (storeId: string, failureId: string) =>
    apiClient.post(`/stores/${storeId}/webhook-failures/${failureId}/ignore`, {}).then((r) => r.data),
}
