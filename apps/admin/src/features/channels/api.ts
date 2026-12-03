import { apiClient } from '@/lib/api-client'

// ─── Response shapes (secrets are never returned by any read) ───────────────

export type StoreKind = 'NATIVE' | 'WOOCOMMERCE' | 'SHOPIFY' | 'CUSTOM'
export type StoreStatus = 'PENDING' | 'CONNECTED' | 'DISCONNECTED' | 'AUTH_FAILED' | 'ATTENTION_REQUIRED'
export type StoreHealthState = 'HEALTHY' | 'ATTENTION_REQUIRED' | 'ERROR' | 'DISCONNECTED'

export interface StoreResponse {
  id: string
  kind: StoreKind
  name: string
  logoUrl?: string | null
  domainNormalised?: string | null
  providerStoreId?: string | null
  status: StoreStatus
  healthState: StoreHealthState
  autoSyncEnabled: boolean
  settings?: Record<string, unknown> | null
  pluginVersion?: string | null
  capabilities?: ProviderCapabilities | null
  lastSyncAt?: string | null
  lastHealthCheckAt?: string | null
  lastError?: string | null
  createdAt: string
  updatedAt: string
  ordersToday?: number
  productsCount?: number
  healthDots?: string[]
  _count?: { credentials: number; healthChecks: number }
}

/**
 * Last webhook auto-registration outcome, persisted by the backend into
 * `settings.webhookEnsure` on connect/test (topics + counts, no secrets).
 */
export interface WebhookEnsureOutcome {
  status: 'ok' | 'failed'
  topics: string[]
  created: string[]
  recreated: string[]
  deleted: number
  error?: string
  at: string
}

/** Defensive read of `settings.webhookEnsure`; null when never reported. */
export function webhookEnsureOf(
  settings: Record<string, unknown> | null | undefined,
): WebhookEnsureOutcome | null {
  const raw = settings?.webhookEnsure
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o.status !== 'ok' && o.status !== 'failed') return null
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  return {
    status: o.status,
    topics: strings(o.topics),
    created: strings(o.created),
    recreated: strings(o.recreated),
    deleted: typeof o.deleted === 'number' ? o.deleted : 0,
    ...(typeof o.error === 'string' ? { error: o.error } : {}),
    at: typeof o.at === 'string' ? o.at : '',
  }
}

export interface ProviderCapabilities {
  products: boolean
  variations: boolean
  categories: boolean
  media: boolean
  delete: boolean
  seo: boolean
  costPrice: boolean
  weight: boolean
  dimensions: boolean
  slug: boolean
  orders: boolean
  webhooks: boolean
  orderStatusUpdate: boolean
  orderStatusUpdateTargets: string[]
  stockStatusFidelity: 'faithful' | 'unsupported'
  contactCheckExposure: boolean
  categoryModel: string
  seoModel: string
  mediaModel: string
  combos: boolean
  externalEditsDetectable: 'plugin' | 'inferred'
}

export interface TestConnectionResponse {
  reachable: boolean
  authenticated: boolean
  permissionsOk: boolean
  mediaReachable?: boolean
  /** Best-effort webhook-list probe (Shopify): false = the token cannot list webhooks — warn, never fail. */
  webhooksOk?: boolean
  providerStoreId?: string
  existingStoreConflict?: { storeId: string; storeName: string }
  plugin?: { installed: boolean; version?: string }
  capabilities: ProviderCapabilities
}

export interface StoreHealthCheckResponse {
  id: string
  storeId: string
  state: StoreHealthState
  reason?: string | null
  reachable: boolean
  authenticated: boolean
  permissionsOk: boolean
  mediaReachable?: boolean | null
  checkedAt: string
}

export interface CreateStorePayload {
  kind: 'WOOCOMMERCE' | 'SHOPIFY' | 'CUSTOM'
  name: string
  domain?: string
  providerStoreId?: string
  credentials?: Record<string, unknown>
}

// ─── P9 wizard "Sync configuration" (§11 canonical steps) ──────────────────

export type InitialSyncPolicy = 'adopt_existing'

/** Fixed first-contact policy (BR-05, not editable in the wizard). */
export const INITIAL_SYNC_POLICY: InitialSyncPolicy = 'adopt_existing'

export interface SyncScope {
  products: boolean
  orders: boolean
  stock: boolean
}

/** Wizard defaults: every scope on. */
export const DEFAULT_SYNC_SCOPE: SyncScope = { products: true, orders: true, stock: true }

export interface UpdateStorePayload {
  name?: string
  settings?: Record<string, unknown>
  autoSyncEnabled?: boolean
  logoUrl?: string
  /** P9 additive: persisted into `settings.syncScope` server-side. */
  syncScope?: Partial<SyncScope>
  syncDirection?: Partial<Record<'products' | 'orders' | 'stock', 'both' | 'pull' | 'push'>>
  /** P9 additive: persisted into `settings.initialSyncPolicy` server-side. */
  initialSyncPolicy?: InitialSyncPolicy
}

// ─── Pure helpers (unit-tested in api.test.ts) ──────────────────────────────

export function healthTone(state: StoreHealthState): 'success' | 'warning' | 'destructive' | 'muted' {
  switch (state) {
    case 'HEALTHY': return 'success'
    case 'ATTENTION_REQUIRED': return 'warning'
    case 'ERROR': return 'destructive'
    case 'DISCONNECTED':
    default: return 'muted'
  }
}

/**
 * Informational capability rows (never failures — §11 UX contract).
 * Shopify stock, WooCommerce SEO without the plugin, combos and
 * unsupported categories state the consequence, never a failure.
 */
export function capabilityNotices(caps: ProviderCapabilities | null | undefined): string[] {
  if (!caps) return []
  const rows: string[] = []
  if (caps.stockStatusFidelity === 'unsupported') {
    rows.push('Stock status is monitor-only on this provider: EcoMate never writes stock here (BR-08); drift is reported for operator review.')
  }
  if (!caps.seo) {
    rows.push('SEO fields need the companion plugin on this provider; products sync without them until it is installed.')
  }
  if (!caps.combos) {
    rows.push('Combos are skipped with an explicit reason on this provider — a combo is never fabricated as a simple product (BR-22).')
  }
  if (caps.categoryModel === 'unsupported') {
    rows.push('Categories are unsupported on this provider: the EcoMate hierarchy stays local and product sync proceeds.')
  }
  if (!caps.costPrice) {
    rows.push('Cost price has no native field on this provider and is never pushed (BR-23).')
  }
  if (!caps.dimensions) {
    rows.push('Dimensions are not native to this provider and are skipped with a reason.')
  }
  if (caps.externalEditsDetectable === 'inferred') {
    rows.push('Store-side edits are detected by comparison; the companion plugin upgrades this to authoritative provenance.')
  }
  return rows
}

// ─── API client ─────────────────────────────────────────────────────────────

export interface StoreProductRow {
  id: string
  name: string
  sku: string | null
  status: string
  isActive: boolean
  basePrice: string | number
  salePrice: string | number | null
  syncState: 'synced' | 'failed' | 'pending'
  reason?: string
  assigned: boolean
  mapped: boolean
}

export interface OrderSyncRow {
  id: string
  kind: 'failed' | 'pending'
  externalOrderId: string | null
  topic: string | null
  reason: string
  occurrences?: number
  objectKey?: string
  attemptNo?: number
  firstSeenAt: string
  lastSeenAt: string
  nextRetryAt?: string | null
  retryable: boolean
}

export const storesApi = {
  list: () => apiClient.get<StoreResponse[]>('/stores').then(r => r.data),
  detail: (id: string) => apiClient.get<StoreResponse>(`/stores/${id}`).then(r => r.data),
  create: (payload: CreateStorePayload) => apiClient.post<StoreResponse>('/stores', payload).then(r => r.data),
  update: (id: string, payload: UpdateStorePayload) =>
    apiClient.patch<StoreResponse>(`/stores/${id}`, payload).then(r => r.data),
  disconnect: (id: string) => apiClient.delete<StoreResponse>(`/stores/${id}`).then(r => r.data),
  rotateCredentials: (id: string, credentials: Record<string, unknown>) =>
    apiClient.post(`/stores/${id}/credentials`, { credentials }).then(r => r.data),
  testConnection: (id: string, credentials?: Record<string, unknown>) =>
    apiClient.post<TestConnectionResponse>(`/stores/${id}/test-connection`, { credentials }).then(r => r.data),
  reconnect: (id: string, credentials: Record<string, unknown>) =>
    apiClient.post<StoreResponse>(`/stores/${id}/reconnect`, { credentials }).then(r => r.data),
  health: (id: string) => apiClient.get<StoreHealthCheckResponse | null>(`/stores/${id}/health`).then(r => r.data),
  /**
   * One-click connect (Boss D5/D18): returns the provider authorize URL
   * for the browser to open. The backend gates it per-provider
   * (feature + store cap) and signs the round-trip state.
   */
  syncStates: (id: string) =>
    apiClient.get<{ states: Record<string, { state: string; reason?: string }>
      counts: { synced: number; failed: number; pending: number }
      orderCounts: { synced: number; failed: number; pending: number } }>(`/stores/${id}/sync-states`).then(r => r.data),
  /** Products tab: server-side sync-state filter/search/sort/pagination. */
  storeProducts: (id: string, params: { syncState?: string; search?: string; page?: number; perPage?: number; sort?: string }) =>
    apiClient.get<{ data: StoreProductRow[]
      counts: { synced: number; failed: number; pending: number }
      meta: { page: number; perPage: number; total: number; totalPages: number } }>(
      `/stores/${id}/products`, { params }).then(r => r.data),
  /** Orders tab Failed/Pending chips: real failure/attempt rows. */
  orderSyncRows: (id: string, params: { state: 'failed' | 'pending'; search?: string; page?: number; perPage?: number }) =>
    apiClient.get<{ data: OrderSyncRow[]
      meta: { page: number; perPage: number; total: number; totalPages: number } }>(
      `/stores/${id}/order-sync-rows`, { params }).then(r => r.data),
  syncProduct: (id: string, productId: string) =>
    apiClient.post(`/stores/${id}/sync-product`, { productId }).then(r => r.data),
  oauthAuthorize: (
    provider: 'shopify' | 'woocommerce',
    params: { shop?: string; storeUrl?: string; name?: string },
  ) =>
    apiClient
      .get<{ authorizeUrl: string }>(`/stores/oauth/${provider}/authorize`, { params })
      .then(r => r.data),
}
