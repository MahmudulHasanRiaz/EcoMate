import { apiClient } from '@/lib/api-client'
import { formatDate, formatMoney } from '@/lib/format'

export interface PlatformResponse {
  id: string
  name: string
  slug: string
  status: string
  /**
   * Whether OAuth connect is configured/enabled for this platform.
   * Each platform is independently enable/disable-able on the backend;
   * the UI shows its OAuth connect button only when this is `true`.
   * Absent or `false` = unconfigured = hidden (config-gated feature).
   */
  oauthEnabled?: boolean
  _count?: { connections: number }
}

/** Platform slugs the backend seeds (marketing.constants.ts) that support OAuth connect. */
export const OAUTH_PLATFORMS = [
  { slug: 'facebook', label: 'Meta' },
  { slug: 'google_ads', label: 'Google Ads' },
  { slug: 'tiktok', label: 'TikTok Ads' },
] as const

export type OAuthPlatformSlug = (typeof OAUTH_PLATFORMS)[number]['slug']

/** Per-provider Marketing Attribution micro add-on keys (slice C). */
export const ATTRIBUTION_PROVIDER_FEATURES: Record<string, string> = {
  facebook: 'attribution_meta',
  meta: 'attribution_meta',
  google_ads: 'attribution_google',
  google: 'attribution_google',
  tiktok: 'attribution_tiktok',
}

export function attributionFeatureFor(slug: string): string | null {
  return ATTRIBUTION_PROVIDER_FEATURES[slug] ?? null
}

export function oauthPlatformLabel(slug: string): string {
  return OAUTH_PLATFORMS.find((p) => p.slug === slug)?.label ?? slug
}

export function isOAuthPlatform(slug: string): slug is OAuthPlatformSlug {
  return OAUTH_PLATFORMS.some((p) => p.slug === slug)
}

/**
 * OAuth platforms to show in the UI: only those the backend reports as
 * configured/enabled (`oauthEnabled: true` on GET /marketing/platforms).
 * Unconfigured platforms stay hidden; each is gated independently.
 */
export function enabledOAuthPlatforms(
  platforms: Array<Pick<PlatformResponse, 'slug' | 'oauthEnabled'>> | undefined,
): Array<(typeof OAUTH_PLATFORMS)[number]> {
  if (!platforms) return []
  const enabled = new Set(platforms.filter((p) => p.oauthEnabled === true).map((p) => p.slug))
  return OAUTH_PLATFORMS.filter((p) => enabled.has(p.slug))
}

/** One ad account offered by the post-OAuth account picker. */
export interface PendingOAuthAccount {
  /** Provider-side account id (e.g. `act_123` for Meta). Sent back on complete. */
  providerAccountId: string
  name: string
  currency?: string | null
  timezone?: string | null
  status?: string | null
  /** Already connected to this tenant — shown disabled in the picker. */
  alreadyConnected?: boolean
  /** Existing local state: connected (blocked), disconnected (re-enable), or new. */
  existingState?: 'new' | 'connected' | 'disconnected'
  /** Disconnected existing account — selecting re-enables it, history kept. */
  canReEnable?: boolean
}

export interface PendingOAuthResponse {
  pendingId: string
  platform?: string | null
  expiresAt?: string | null
  accounts: PendingOAuthAccount[]
}

/**
 * Normalise the pending-OAuth payload. The contract is an object with an
 * `accounts` array, but a bare array is also accepted so a backend that
 * returns `accounts[]` directly does not break the picker.
 */
export function normalizePendingOAuth(raw: unknown, pendingId: string): PendingOAuthResponse {
  const obj = (Array.isArray(raw) ? { accounts: raw } : (raw ?? {})) as Record<string, any>
  const mapped = (Array.isArray(obj.accounts) ? obj.accounts : []).map((a: any) => ({
    providerAccountId: String(a?.providerAccountId ?? a?.id ?? ''),
    name: String(a?.name ?? a?.providerAccountId ?? a?.id ?? 'Ad account'),
    currency: a?.currency ?? null,
    timezone: a?.timezone ?? null,
    status: a?.status ?? null,
    existingState: (a?.existingState === 'connected' || a?.existingState === 'disconnected'
      ? a.existingState
      : a?.alreadyConnected || a?.connected || a?.connectedHere || a?.connectedElsewhere
        ? 'connected'
        : 'new') as PendingOAuthAccount['existingState'],
    canReEnable: Boolean(a?.canReEnable || a?.existingState === 'disconnected'),
    alreadyConnected: Boolean(
      a?.existingState === 'connected' ||
        (!a?.existingState &&
          (a?.alreadyConnected || a?.connected || a?.connectedHere || a?.connectedElsewhere)),
    ),
  })).filter((a: PendingOAuthAccount) => a.providerAccountId !== '')
  // The same provider account can appear more than once (e.g. reachable
  // through two businesses/connections). Collapse duplicates by provider
  // id so picker keys/selection stay unique; the strongest existing
  // state wins (connected > disconnected > new).
  const rank = (s?: string) => (s === 'connected' ? 2 : s === 'disconnected' ? 1 : 0)
  const byId = new Map<string, PendingOAuthAccount>()
  for (const a of mapped) {
    const prev = byId.get(a.providerAccountId)
    if (!prev) { byId.set(a.providerAccountId, a); continue }
    const winner = rank(a.existingState) > rank(prev.existingState) ? a : prev
    byId.set(a.providerAccountId, {
      ...prev,
      currency: prev.currency ?? a.currency,
      timezone: prev.timezone ?? a.timezone,
      status: prev.status ?? a.status,
      existingState: winner.existingState,
      canReEnable: winner.existingState === 'disconnected',
      alreadyConnected: winner.existingState === 'connected',
    })
  }
  const accounts = [...byId.values()]
  return {
    pendingId: String(obj.pendingId ?? obj.id ?? pendingId),
    platform: obj.platform ?? obj.provider ?? null,
    expiresAt: obj.expiresAt ?? null,
    accounts,
  }
}

export type ConnectionState = 'connected' | 'expiring' | 'expired' | 'error' | 'disconnected'

/** Derive the display state of a connection from status, expiry and last error. */
export function connectionState(
  c: Pick<ConnectionResponse, 'status' | 'tokenExpiry' | 'lastError'>,
  now: number = Date.now(),
): ConnectionState {
  if (c.status !== 'connected') return 'disconnected'
  if (c.tokenExpiry) {
    const expiry = new Date(c.tokenExpiry).getTime()
    if (!Number.isNaN(expiry)) {
      if (expiry <= now) return 'expired'
      if (expiry - now <= 7 * 24 * 60 * 60 * 1000) return 'expiring'
    }
  }
  if (c.lastError) return 'error'
  return 'connected'
}

/**
 * Remove semantics (Boss 2026-12-09): full delete is ONLY for a brand-new
 * ad account/connection with no EcoMate activity. Everything else is
 * disconnect-only — history stays, hidden from the main list by default,
 * viewable via "Show disconnected". The backend verdict (`canDelete` /
 * `hasActivity`) wins when present; otherwise delete is offered only when
 * the payload positively shows no activity (no campaigns/accounts and
 * never synced). Unknown activity ⇒ disconnect, never delete.
 */
export function canFullyDeleteAdAccount(
  a: Pick<AdAccountResponse, 'canDelete' | 'hasActivity' | 'lastSyncAt' | 'syncStatus' | '_count'>,
): boolean {
  if (typeof a.canDelete === 'boolean') return a.canDelete
  if (a.hasActivity) return false
  return (a._count?.campaigns ?? 0) === 0 && !a.lastSyncAt && !a.syncStatus?.lastSuccessAt
}

export function canFullyDeleteConnection(
  c: Pick<ConnectionResponse, 'canDelete' | 'hasActivity' | 'lastSyncAt' | '_count'>,
): boolean {
  if (typeof c.canDelete === 'boolean') return c.canDelete
  if (c.hasActivity) return false
  return (c._count?.adAccounts ?? 0) === 0 && !c.lastSyncAt
}

export function isDisconnectedAdAccount(
  a: Pick<AdAccountResponse, 'isActive' | 'status' | 'disconnectedAt'>,
): boolean {
  if (a.disconnectedAt) return true
  const s = (a.status ?? '').toLowerCase()
  return a.isActive === false || s === 'disconnected' || s === 'inactive'
}

export function isDisconnectedConnection(c: Pick<ConnectionResponse, 'status'>): boolean {
  return c.status !== 'connected'
}

/**
 * True when a delete was refused because the entity has EcoMate activity
 * (backend 409). The UI then offers disconnect instead of erroring out.
 */
export function isActivityConflict(e: unknown): boolean {
  const res = (e as any)?.response
  if (res?.status === 409) return true
  const code = String(res?.data?.code ?? '')
  const message = String(res?.data?.message ?? '')
  return /has[_ ]activity|activity/i.test(code) || /has (ecomate )?activity|cannot delete/i.test(message)
}

/**
 * Marketing Attribution access (Boss 2026-12-09): admin-only initially,
 * grantable to employees via existing access presets. Keys come from the
 * backend permission catalogue (`marketing` module extras); admins hold
 * every catalogue key by role default, superadmin is all-open.
 */
export const MARKETING_VIEW_PERMISSION = 'view_marketing'
export const MARKETING_MANAGE_PERMISSION = 'manage_marketing'

export interface MarketingAccessUser {
  role?: string | null
  permissions?: string[] | null
}

function hasMarketingKey(user: MarketingAccessUser | null | undefined, key: string): boolean {
  if (!user) return false
  if (user.role === 'admin' || user.role === 'superadmin') return true
  const perms = user.permissions ?? []
  return perms.includes('*') || perms.includes(key)
}

/** View = admin/superadmin, or preset-granted view/manage marketing. */
export function canViewMarketing(user: MarketingAccessUser | null | undefined): boolean {
  return hasMarketingKey(user, MARKETING_VIEW_PERMISSION) || hasMarketingKey(user, MARKETING_MANAGE_PERMISSION)
}

/** Manage (connect/disconnect/remove, on-off, assignment, sync) needs manage. */
export function canManageMarketing(user: MarketingAccessUser | null | undefined): boolean {
  return hasMarketingKey(user, MARKETING_MANAGE_PERMISSION)
}

/** Extract a human message from an API error (Nest `message` string or string[]). */
export function apiErrorMessage(e: unknown, fallback: string): string {
  const message = (e as any)?.response?.data?.message
  if (typeof message === 'string' && message.trim()) return message
  if (Array.isArray(message) && message.length) return message.join('; ')
  return fallback
}

export interface ConnectionResponse {
  id: string
  name?: string | null
  providerUserId?: string | null
  providerBusinessId?: string | null
  tokenType?: string | null
  tokenExpiry?: string | null
  status: string
  lastSyncAt?: string | null
  lastError?: string | null
  createdAt: string
  updatedAt: string
  platform: PlatformResponse
  _count?: { adAccounts: number }
  /** Backend-reported EcoMate activity (synced campaigns/spend/attribution…). */
  hasActivity?: boolean
  /** Backend verdict: true only for a brand-new connection with no activity. */
  canDelete?: boolean
  disconnectedAt?: string | null
}

export interface AdAccountResponse {
  id: string
  connectionId: string
  providerAccountId: string
  name: string
  currency: string
  timezone?: string | null
  status: string
  isActive: boolean
  lastSyncAt?: string | null
  lastError?: string | null
  connection: { id: string; name?: string | null; platform: PlatformResponse }
  syncStatus?: SyncStatusResponse | null
  _count?: { campaigns: number }
  createdAt?: string
  disconnectedAt?: string | null
  /** Backend-reported EcoMate activity (campaigns/spend/attribution/funding…). */
  hasActivity?: boolean
  /** Backend verdict: true only for a brand-new account with no activity. */
  canDelete?: boolean
}

export interface AssignedProduct {
  id: string
  name: string
  sku?: string | null
}

/** Auto-detected product suggestion for a campaign / ad set / ad. */
export interface SuggestedProduct extends AssignedProduct {
  confidence?: number | null
  reason?: string | null
}

/**
 * Product assignment fields, present on campaign/ad-set/ad payloads when
 * the backend supports assignment. `assignmentSource` distinguishes an
 * accepted auto-detection from a manual override.
 */
export interface ProductAssignment {
  assignedProduct?: AssignedProduct | null
  suggestedProduct?: SuggestedProduct | null
  assignmentSource?: 'auto' | 'manual' | null
}

export interface AdResponse extends ProductAssignment {
  id: string
  adSetId: string
  providerAdId: string
  name: string
  creativeName?: string | null
  status: string
  effectiveStatus?: string | null
  landingUrl?: string | null
  isArchived: boolean
  lastSyncedAt?: string | null
  /** Spend in the requested date range, when the backend aggregates it. */
  spend?: number | string | null
}

export interface AdSetResponse extends ProductAssignment {
  id: string
  campaignId: string
  providerAdSetId: string
  name: string
  status: string
  effectiveStatus?: string | null
  budget?: string | number | null
  isArchived: boolean
  lastSyncedAt?: string | null
  spend?: number | string | null
  ads?: AdResponse[]
}

export interface CampaignResponse extends ProductAssignment {
  id: string
  adAccountId: string
  providerCampaignId: string
  name: string
  objective?: string | null
  status: string
  effectiveStatus?: string | null
  dailyBudget?: string | number | null
  lifetimeBudget?: string | number | null
  isArchived: boolean
  lastSyncedAt?: string | null
  adAccount?: { id: string; name: string; providerAccountId: string }
  _count?: { adSets: number; orderAttributions: number }
  /** Spend in the requested date range, when the backend aggregates it. */
  spend?: number | string | null
  impressions?: number | null
  clicks?: number | null
  purchases?: number | null
  adSets?: AdSetResponse[]
}

export type CampaignDetailResponse = CampaignResponse & { adSets?: AdSetResponse[] }

/** Running = ACTIVE and not archived; everything else is off/old. */
export function isCampaignRunning(c: Pick<CampaignResponse, 'status' | 'isArchived'>): boolean {
  return c.status === 'ACTIVE' && !c.isArchived
}

export interface InsightResponse {
  id: string
  campaignId: string
  campaign: { id: string; name: string }
  date: string
  impressions: number
  clicks: number
  spend: number
  purchases: number
  purchaseValue?: number | null
  roas?: number | null
  ctr?: number | null
  cpc?: number | null
}

export interface FundingEntryResponse {
  id: string
  platform: string
  adAccountId: string
  adAccount: AdAccountResponse
  fundingSource: string
  fundingDate: string
  currency: string
  currencyAmount: string | number
  baseCurrency: string
  baseAmount: string | number
  effectiveRate: string | number
  reference?: string | null
  remarks?: string | null
  journalEntryId?: string | null
  status: string
  postedAt?: string | null
  ledger: Array<{ id: string; remainingAmount: string | number; status: string }>
}

export interface AttributionResponse {
  id: string
  orderId: string
  order: { id: string; displayId: string; total: string | number; createdAt: string }
  campaign?: { id: string; name: string } | null
  confidence: number
  method: string
  explanation?: string | null
  attributedAt: string
}

export interface SessionResponse {
  id: string
  sessionToken: string
  clickId?: string | null
  /** @deprecated Use clickId */
  fbclid?: string | null
  utmSource?: string | null
  utmCampaign?: string | null
  referrer?: string | null
  campaign?: { id: string; name: string } | null
  createdAt: string
}

export interface CampaignAliasResponse {
  utmValue: string
  campaignId: string
  campaignName: string | null
}

export interface MarketingPaymentResponse {
  id: string
  adAccountId: string
  providerPaymentId?: string | null
  platformAmount: string | number
  platformCurrency: string
  actualCost?: string | number | null
  baseCurrency: string
  effectiveRate?: string | number | null
  feeAmount?: string | number | null
  taxAmount?: string | number | null
  processingFee?: string | number | null
  sourceAccountId?: string | null
  paymentDate: string
  status: string
  notes?: string | null
  journalEntryId?: string | null
  reconciledAt?: string | null
  createdAt: string
  adAccount: AdAccountResponse
  sourceAccount?: { id: string; code: string; name: string; type: string } | null
  journalEntry?: { id: string; entryNo: string; description: string } | null
}

export interface CreditDueResponse {
  adAccountId: string
  adAccountName: string
  currency: string
  paidFunded: number
  paidConsumed: number
  paidCredit: number
  promoFunded: number
  promoConsumed: number
  promotionalCredit: number
  totalFunded: number
  totalConsumed: number
  totalCredit: number
  totalPaid: number
  billed: number
  due: number
  netPosition: number
}

export interface SyncStatusResponse {
  id: string
  status: string
  stage?: string | null
  progressPct: number
  lastRunAt?: string | null
  lastSuccessAt?: string | null
  lastError?: string | null
  recordsImported: number
  recordsUpdated: number
}

export interface Paginated<T> {
  data: T[]
  total: number
  page: number
  perPage: number
  totalPages: number
}

export interface KpisResponse {
  range: { from: string; to: string }
  platform: {
    spend: number
    impressions: number
    clicks: number
    purchases: number
    purchaseValue: number
    roas: number | null
    aov: number | null
  }
  store: {
    orders: number
    revenue: number
    marketingCost: number
    grossProfit: number
    roas: number | null
    aov: number | null
  }
}

export interface OverviewResponse {
  current: { spend: number; revenue: number; marketingCost: number; profit: number; orders: number; roas: number | null }
  previous: { spend: number; revenue: number; marketingCost: number; profit: number; orders: number; roas: number | null }
  deltas: { spend: number | null; revenue: number | null; profit: number | null; orders: number | null }
  series: Array<{ date: string; spend: number; revenue: number; marketingCost: number; profit: number }>
}

export interface ProfitabilityResponse {
  range: { from: string; to: string }
  storeRevenue: number
  marketingCost: number
  grossProfit: number
  grossMargin: number | null
  platformSpend: number
  platformOrders: number
  platformPurchaseValue: number
  attributedOrders: number
}

export interface CampaignPerformanceResponse {
  campaign: { id: string; name: string; status: string }
  verdict: 'profitable' | 'near_break_even' | 'loss_making' | 'insufficient_data'
  platform: {
    spend: number; impressions: number; clicks: number; purchases: number; purchaseValue: number; roas: number | null
  }
  store: {
    orders: number; revenue: number; marketingCost: number; profit: number; roas: number | null; aov: number | null
  }
}

export const marketingApi = {
  platforms: () => apiClient.get<PlatformResponse[]>('/marketing/platforms'),
  connections: {
    list: (params?: { includeDisconnected?: boolean }) =>
      apiClient.get<ConnectionResponse[]>('/marketing/connections', { params }),
    create: (data: { provider: string; name?: string; accessToken: string; refreshToken?: string; tokenExpiry?: string; providerUserId?: string }) =>
      apiClient.post<ConnectionResponse>('/marketing/connections', data),
    update: (id: string, data: Partial<{ accessToken: string; refreshToken: string; tokenExpiry: string; providerUserId: string }>) =>
      apiClient.put<ConnectionResponse>(`/marketing/connections/${id}`, data),
    disconnect: (id: string) => apiClient.post(`/marketing/connections/${id}/disconnect`),
    refresh: (id: string) => apiClient.post<ConnectionResponse>(`/marketing/connections/${id}/refresh`),
    remove: (id: string) => apiClient.delete(`/marketing/connections/${id}`),
    /**
     * OAuth connect. `platform` is the seeded platform slug
     * (`facebook` | `google_ads` | `tiktok`). The backend returns the
     * provider authorization URL; after consent it redirects back to
     * `returnTo` (absolute admin URL) with `?pendingId=<connectionId>`
     * (or `?oauth_error=<message>`), and the picker completes via
     * `oauthComplete`. Reconnect passes the existing connection id so
     * tokens replace in place and ad accounts stay linked.
     */
    oauthStart: (platform: OAuthPlatformSlug, returnTo: string, reconnectConnectionId?: string) =>
      apiClient.post<{ url: string }>(`/marketing/connections/oauth/${platform}/start`, {
        returnTo,
        ...(reconnectConnectionId ? { reconnectConnectionId } : {}),
      }),
    oauthPending: (pendingId: string) =>
      apiClient
        .get<unknown>(`/marketing/connections/oauth/pending/${encodeURIComponent(pendingId)}`)
        .then((r) => ({ ...r, data: normalizePendingOAuth(r.data, pendingId) })),
    oauthComplete: (data: { pendingId: string; accountIds: string[] }) =>
      apiClient.post<ConnectionResponse>('/marketing/connections/oauth/complete', data),
  },
  adAccounts: {
    list: (params?: { page?: number; perPage?: number; connectionId?: string; includeDisconnected?: boolean }) =>
      apiClient.get<Paginated<AdAccountResponse>>('/marketing/ad-accounts', { params }),
    create: (data: { connectionId: string; providerAccountId: string; name: string; currency?: string; timezone?: string; status?: string }) =>
      apiClient.post<AdAccountResponse>('/marketing/ad-accounts', data),
    discover: (connectionId: string) => apiClient.post('/marketing/ad-accounts/discover', { connectionId }),
    get: (id: string) => apiClient.get<AdAccountResponse & { campaigns: CampaignResponse[] }>(`/marketing/ad-accounts/${id}`),
    update: (id: string, data: Partial<{ name: string; status: string; isActive: boolean }>) =>
      apiClient.put<AdAccountResponse>(`/marketing/ad-accounts/${id}`, data),
    sync: (id: string) => apiClient.post(`/marketing/ad-accounts/${id}/sync`),
    refresh: (id: string) => apiClient.post(`/marketing/ad-accounts/${id}/refresh`),
    remove: (id: string) => apiClient.delete(`/marketing/ad-accounts/${id}`),
    /**
     * Disconnect-only removal for accounts with EcoMate activity: stops
     * sync, keeps history, hides from the main list (Boss 2026-12-09).
     * Full `remove` (DELETE) is only for brand-new, activity-free accounts
     * and the backend refuses it with 409 when activity exists.
     */
    disconnect: (id: string) => apiClient.post(`/marketing/ad-accounts/${id}/disconnect`),
  },
  campaigns: {
    list: (params?: {
      page?: number; perPage?: number; adAccountId?: string; status?: string; search?: string
      /** Spend aggregation window; backend returns per-campaign spend for it. */
      fromDate?: string; toDate?: string
    }) =>
      apiClient.get<Paginated<CampaignResponse>>('/marketing/campaigns', { params }),
    get: (id: string, params?: { fromDate?: string; toDate?: string }) =>
      apiClient.get<CampaignDetailResponse>(`/marketing/campaigns/${id}`, { params }),
    update: (id: string, data: Partial<{ name: string; isArchived: boolean }>) =>
      apiClient.put<CampaignResponse>(`/marketing/campaigns/${id}`, data),
    pause: (id: string) => apiClient.post<{ ok: boolean; status: string }>(`/marketing/campaigns/${id}/pause`),
    resume: (id: string) => apiClient.post<{ ok: boolean; status: string }>(`/marketing/campaigns/${id}/resume`),
    performance: (id: string, params?: { fromDate?: string; toDate?: string }) =>
      apiClient.get(`/marketing/analysis/campaigns/${id}/performance`, { params }),
    /** Assign (or clear, with null) the product this campaign promotes. Manual override. */
    assignProduct: (id: string, productId: string | null) =>
      apiClient.put(`/marketing/campaigns/${id}/product`, { productId }),
  },
  adSets: {
    pause: (id: string) => apiClient.post<{ ok: boolean; status: string }>(`/marketing/ad-sets/${id}/pause`),
    resume: (id: string) => apiClient.post<{ ok: boolean; status: string }>(`/marketing/ad-sets/${id}/resume`),
    assignProduct: (id: string, productId: string | null) =>
      apiClient.put(`/marketing/ad-sets/${id}/product`, { productId }),
  },
  ads: {
    pause: (id: string) => apiClient.post<{ ok: boolean; status: string }>(`/marketing/ads/${id}/pause`),
    resume: (id: string) => apiClient.post<{ ok: boolean; status: string }>(`/marketing/ads/${id}/resume`),
    assignProduct: (id: string, productId: string | null) =>
      apiClient.put(`/marketing/ads/${id}/product`, { productId }),
  },
  /** Product search for the assignment picker (existing catalogue endpoint). */
  products: {
    search: (search: string) =>
      apiClient
        .get('/products', { params: { search, perPage: 20, isActive: true } })
        .then((r) => ({
          ...r,
          data: (Array.isArray(r.data) ? r.data : (r.data?.data ?? [])) as Array<{
            id: string; name: string; sku?: string | null
          }>,
        })),
  },
  insights: (params?: { campaignId?: string; adAccountId?: string; fromDate?: string; toDate?: string; page?: number; perPage?: number }) =>
    apiClient.get<Paginated<InsightResponse>>('/marketing/insights', { params }),
  funding: {
    list: (params?: { page?: number; perPage?: number; adAccountId?: string }) =>
      apiClient.get<Paginated<FundingEntryResponse>>('/marketing/funding', { params }),
    summary: () => apiClient.get<Array<{ adAccountId: string; adAccountName: string | null; remainingAmount: number; receivedAmount: number; consumedAmount: number }>>('/marketing/funding/summary'),
    create: (data: {
      adAccountId: string
      fundingSource: string
      fundingDate: string
      currency?: string
      currencyAmount: number
      baseCurrency?: string
      baseAmount?: number
      effectiveRate?: number
      reference?: string
      remarks?: string
    }) => apiClient.post('/marketing/funding', data),
    confirm: (id: string) => apiClient.post(`/marketing/funding/${id}/confirm`),
    post: (id: string, fundingAccountId: string) => apiClient.post(`/marketing/funding/${id}/post`, { fundingAccountId }),
    archive: (id: string) => apiClient.post(`/marketing/funding/${id}/archive`),
    remove: (id: string) => apiClient.delete(`/marketing/funding/${id}`),
    consume: (data: { campaignId: string; amount: number; source?: string }) => apiClient.post('/marketing/funding/consume', data),
  },
  payments: {
    list: (params?: { page?: number; perPage?: number; adAccountId?: string; status?: string }) =>
      apiClient.get<Paginated<MarketingPaymentResponse>>('/marketing/payments', { params }),
    get: (id: string) => apiClient.get<MarketingPaymentResponse>(`/marketing/payments/${id}`),
    create: (data: {
      adAccountId: string
      providerPaymentId?: string
      platformAmount: number
      platformCurrency?: string
      paymentDate: string
      notes?: string
      sourceAccountId?: string
    }) => apiClient.post<MarketingPaymentResponse>('/marketing/payments', data),
    reconcile: (id: string, data: {
      actualCost: number
      baseCurrency?: string
      feeAmount?: number
      taxAmount?: number
      processingFee?: number
    }) => apiClient.post<MarketingPaymentResponse>(`/marketing/payments/${id}/reconcile`, data),
    post: (id: string) => apiClient.post<MarketingPaymentResponse>(`/marketing/payments/${id}/post`),
    creditDue: (adAccountId?: string) =>
      apiClient.get<CreditDueResponse[]>('/marketing/payments/credit-due', { params: adAccountId ? { adAccountId } : undefined }),
  },
  accounts: {
    // GET /accounts is paginated (`{ data, meta }`) like the rest of the
    // accounting module; this helper has no consumer yet, keep its type honest.
    list: () =>
      apiClient.get<{
        data: Array<{ id: string; code: string; name: string; type: string; isGroup: boolean; isActive: boolean }>
        meta: { total: number; page: number; perPage: number; totalPages: number }
      }>('/accounts'),
  },
  attribution: {
    list: (params?: { page?: number; perPage?: number; campaignId?: string }) =>
      apiClient.get<Paginated<AttributionResponse>>('/marketing/attributions', { params }),
    rebuild: (data: { fromDate?: string; toDate?: string }) => apiClient.post('/marketing/attribution/rebuild', data),
    sessions: (params?: { page?: number; perPage?: number; utmCampaign?: string }) =>
      apiClient.get<Paginated<SessionResponse>>('/marketing/sessions', { params }),
    /** utm_campaign value → synced campaign, for values that don't match by name. */
    aliases: () => apiClient.get<CampaignAliasResponse[]>('/marketing/campaign-aliases'),
    setAliases: (aliases: Array<{ utmValue: string; campaignId: string }>) =>
      apiClient.put<CampaignAliasResponse[]>('/marketing/campaign-aliases', { aliases }),
  },
  analysis: {
    kpis: (params?: { fromDate?: string; toDate?: string }) =>
      apiClient.get<KpisResponse>('/marketing/analysis/kpis', { params }),
    overview: (params?: { fromDate?: string; toDate?: string }) =>
      apiClient.get<OverviewResponse>('/marketing/analysis/overview', { params }),
    profitability: (params?: { fromDate?: string; toDate?: string }) =>
      apiClient.get<ProfitabilityResponse>('/marketing/analysis/profitability', { params }),
    fundingPnL: (params?: { fromDate?: string; toDate?: string }) =>
      apiClient.get<{ entries: Array<{ id: string; entryNo: string; entryDate: string; description: string; totalDebit: number }>; total: number }>('/marketing/analysis/funding-pnl', { params }),
    recalculate: (params?: { fromDate?: string; toDate?: string }) =>
      apiClient.post('/marketing/analysis/summaries/recalculate', null, { params }),
    rebuildAllocations: (params?: { fromDate?: string; toDate?: string }) =>
      apiClient.post('/marketing/analysis/allocations/rebuild', null, { params }),
    syncAll: (force = false) => apiClient.post(`/marketing/analysis/sync`, null, { params: { force: String(force) } }),
  },
  audit: (params?: { page?: number; perPage?: number }) =>
    apiClient.get<Paginated<{ id: string; action: string; entityType: string; entityId: string; actorEmail?: string | null; metadata?: any; createdAt: string }>>('/marketing/audit', { params }),
}

export function money(n: number | string | null | undefined, currency = 'BDT') {
  const v = typeof n === 'string' ? parseFloat(n) : (n ?? 0)
  // BDT goes through the shared formatter (৳ prefix, lakh grouping);
  // ad-platform currencies keep their own symbol.
  if (currency === 'BDT') return formatMoney(v, 2)
  return new Intl.NumberFormat('en-BD', { style: 'currency', currency, minimumFractionDigits: 2 }).format(v)
}

export function fmtDate(d?: string | null) {
  if (!d) return '—'
  return formatDate(d)
}