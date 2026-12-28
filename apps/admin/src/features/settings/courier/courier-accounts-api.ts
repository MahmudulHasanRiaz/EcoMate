import { apiClient } from '@/lib/api-client'
import {
  COURIER_CREDENTIAL_FIELD_LABELS,
  REQUIRED_COURIER_CREDENTIALS,
  type CourierCredentialField,
} from './courier-connection-state'

/**
 * Multiple Courier Accounts — backend contract (CourierManagerController,
 * base /couriers; ALL endpoint/shape mapping lives in this file so the UI
 * keeps its own vocabulary: name, mode 'live'|'sandbox', embedded
 * assignments, storeShopId).
 *
 *   GET    /couriers/accounts?courier=<courier>
 *          -> [{ id, courier, label, isDefault, enabled,
 *                mode: 'production' | 'sandbox', fieldsPresent: string[],
 *                hasStoreShopId }]   (secret VALUES never returned)
 *   GET    /couriers/channel-assignments?courier=<courier>
 *          -> [{ id, courier, accountId, channelKind, channelRefId,
 *                channelName, separateStoreShopId }]
 *          (fetched separately and merged into accounts by list() below)
 *   POST   /couriers/accounts/:courier
 *          { label, enabled, mode, credentials: {…, webhookSecret?} }
 *   PUT    /couriers/accounts/:id
 *          { label, enabled, mode, credentials: {only fields staff typed} }
 *          — omitted/blank credential = keep stored.
 *   DELETE /couriers/accounts/:id
 *          — 4xx with { message } when the account is the default.
 *   POST   /couriers/accounts/:id/make-default   {}
 *   POST   /couriers/channel-assignments
 *          { courier, accountId, channelKind, channelRefId, channelName,
 *            separateStoreShopId, replace: true }
 *          separateStoreShopId null = account's default Store/Shop ID.
 *          replace:true = UI move semantics (a channel already on another
 *          account moves; without it the backend 409s).
 *   DELETE /couriers/channel-assignments/:id
 *   GET    /couriers/channel-options?courier=<courier>
 *          -> [{ id, kind, name, assignedAccountId, assignedAccountName,
 *                assignmentId }]  (assignment fields are per-courier)
 *
 * channelKind values: 'website' | 'landing' | 'woocommerce' | 'shopify' |
 * 'custom' | 'showroom' | 'messaging' | 'call_center'.
 * Upper-case / legacy spellings (WEBSITE, POS, MESSAGING, PHONE_CALL) are
 * normalised here so the UI never has to care.
 */

/** Feature flag for multiple accounts + channel assignments. Without it the
 *  courier card shows the single-account form only (no upsell), matching the
 *  existing gating pattern (courier_<name>, smtp_server: hide, don't tease). */
export const MULTIPLE_COURIER_ACCOUNTS_FEATURE = 'multiple_courier_accounts'

export type CourierMode = 'sandbox' | 'live'
export type ChannelKind =
  | 'website'
  | 'landing'
  | 'woocommerce'
  | 'shopify'
  | 'custom'
  | 'showroom'
  | 'messaging'
  | 'call_center'

export const CHANNEL_KIND_ORDER: readonly ChannelKind[] = [
  'website',
  'landing',
  'woocommerce',
  'shopify',
  'custom',
  'showroom',
  'messaging',
  'call_center',
]

export const CHANNEL_KIND_LABELS: Record<ChannelKind, string> = {
  website: 'EcoMate Websites',
  landing: 'Landing Pages',
  woocommerce: 'WooCommerce Stores',
  shopify: 'Shopify Stores',
  custom: 'Custom Stores',
  showroom: 'Showrooms',
  messaging: 'Messaging / Pages',
  call_center: 'Call centers',
}

export const CHANNEL_KIND_LABELS_BN: Record<ChannelKind, string> = {
  website: 'EcoMate ওয়েবসাইট',
  landing: 'ল্যান্ডিং পেজ',
  woocommerce: 'WooCommerce স্টোর',
  shopify: 'Shopify স্টোর',
  custom: 'কাস্টম স্টোর',
  showroom: 'শোরুম',
  messaging: 'মেসেজিং / পেজ',
  call_center: 'কল সেন্টার',
}

export interface CourierAssignment {
  id: string
  channelKind: ChannelKind
  channelId: string
  channelName: string
  /** Separate Store/Shop ID for this channel; null = account default. */
  storeShopId: string | null
}

export interface CourierAccount {
  id: string
  courier: string
  name: string
  isDefault: boolean
  enabled: boolean
  mode: CourierMode
  fieldsPresent: string[]
  assignments: CourierAssignment[]
}

export interface ChannelOption {
  id: string
  kind: ChannelKind
  name: string
  assignedAccountId: string | null
  assignedAccountName: string | null
}

/** Credential fields shown in the add/edit form, per courier. Keys match the
 *  existing single-account form (courier-settings.tsx). */
export const COURIER_ACCOUNT_FIELDS: Record<string, readonly CourierCredentialField[]> = {
  steadfast: ['apiKey', 'secretKey'],
  pathao: ['clientId', 'clientSecret', 'username', 'password', 'storeId'],
  redx: ['apiKey', 'username', 'password', 'shopId'],
  carrybee: ['clientId', 'clientSecret', 'clientContext', 'username', 'password', 'storeId'],
}

export function accountFieldLabel(
  courier: string,
  field: CourierCredentialField,
  bn = false,
): string {
  const base = COURIER_CREDENTIAL_FIELD_LABELS[field] ?? field
  // The account's own Store/Shop ID is the default assignments fall back to.
  if (field === 'storeId' || field === 'shopId')
    return bn ? `ডিফল্ট ${base}` : `Default ${base}`
  if (courier === 'redx' && field === 'apiKey') return 'API Key (Access Token)'
  return base
}

/** Steadfast has no Store/Shop ID concept — assignments never ask for one. */
export function usesStoreShopId(courier: string): boolean {
  return courier !== 'steadfast'
}

export function storeShopIdLabel(courier: string): string {
  return courier === 'redx' ? 'Shop ID' : 'Store ID'
}

export function normalizeChannelKind(raw: unknown): ChannelKind {
  switch (String(raw ?? '').toLowerCase()) {
    case 'landing':
    case 'landing_page':
      return 'landing'
    case 'woocommerce':
    case 'woo':
      return 'woocommerce'
    case 'shopify':
      return 'shopify'
    case 'custom':
    case 'custom_store':
      return 'custom'
    case 'showroom':
    case 'pos':
    case 'store':
      return 'showroom'
    case 'messaging':
    case 'page':
    case 'pages':
      return 'messaging'
    case 'call_center':
    case 'callcenter':
    case 'phone_call':
    case 'phone':
      return 'call_center'
    default:
      return 'website'
  }
}

function unwrapList<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[]
  const inner = (data as { data?: unknown } | null)?.data
  return Array.isArray(inner) ? (inner as T[]) : []
}

type Raw = Record<string, unknown>

function normalizeAssignment(raw: Raw): CourierAssignment {
  const separate = raw.separateStoreShopId ?? raw.storeShopId
  return {
    id: String(raw.id ?? ''),
    channelKind: normalizeChannelKind(raw.channelKind ?? raw.kind),
    channelId: String(raw.channelRefId ?? raw.channelId ?? ''),
    channelName: String(raw.channelName ?? raw.name ?? 'Channel'),
    storeShopId:
      separate === null || separate === undefined || separate === ''
        ? null
        : String(separate),
  }
}

function normalizeAccount(raw: Raw): CourierAccount {
  return {
    id: String(raw.id ?? ''),
    courier: String(raw.courier ?? ''),
    name: String(raw.name ?? raw.label ?? 'Account'),
    isDefault: Boolean(raw.isDefault ?? raw.is_default),
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    // Legacy single-account rows call live mode 'production'.
    mode: raw.mode === 'live' || raw.mode === 'production' ? 'live' : 'sandbox',
    fieldsPresent: Array.isArray(raw.fieldsPresent) ? (raw.fieldsPresent as string[]) : [],
    assignments: Array.isArray(raw.assignments)
      ? (raw.assignments as Raw[]).map(normalizeAssignment)
      : [],
  }
}

function normalizeChannelOption(raw: Raw): ChannelOption {
  return {
    id: String(raw.id ?? raw.channelId ?? ''),
    kind: normalizeChannelKind(raw.kind ?? raw.channelKind),
    name: String(raw.name ?? raw.channelName ?? 'Channel'),
    assignedAccountId: raw.assignedAccountId ? String(raw.assignedAccountId) : null,
    assignedAccountName: raw.assignedAccountName ? String(raw.assignedAccountName) : null,
  }
}

/** Group items by channel kind, in display order, dropping empty groups. */
export function groupByKind<T>(
  items: readonly T[],
  kindOf: (item: T) => ChannelKind,
  bn = false,
): { kind: ChannelKind; label: string; items: T[] }[] {
  return CHANNEL_KIND_ORDER.map((kind) => ({
    kind,
    label: (bn ? CHANNEL_KIND_LABELS_BN : CHANNEL_KIND_LABELS)[kind],
    items: items.filter((i) => kindOf(i) === kind),
  })).filter((g) => g.items.length > 0)
}

export interface AccountFormValues {
  name: string
  enabled: boolean
  mode: CourierMode
  credentials: Record<string, string>
  webhookSecret: string
}

/** Build the POST/PUT body in backend vocabulary: name -> label, UI mode
 *  'live' -> backend 'production', webhookSecret rides inside the
 *  credentials object. Blank credential fields are omitted entirely: on
 *  edit blank = keep the stored value (never send '' over a secret). The
 *  courier travels in the POST path (/accounts/:courier), never the body. */
export function buildAccountPayload(courier: string, form: AccountFormValues, _isEdit: boolean) {
  const credentials: Record<string, string> = {}
  for (const field of COURIER_ACCOUNT_FIELDS[courier] ?? []) {
    const value = (form.credentials[field] ?? '').trim()
    if (value) credentials[field] = value
  }
  if (form.webhookSecret.trim()) credentials.webhookSecret = form.webhookSecret.trim()
  return {
    label: form.name.trim(),
    enabled: form.enabled,
    mode: form.mode === 'live' ? 'production' : 'sandbox',
    credentials,
  }
}

/** First validation problem, or null. Required credentials only enforced on
 *  create — on edit a blank field keeps the stored value. */
export function validateAccountForm(
  courier: string,
  form: AccountFormValues,
  isEdit: boolean,
  bn = false,
): string | null {
  if (!form.name.trim()) return bn ? 'অ্যাকাউন্টের নাম লাগবে' : 'Account name is required'
  if (!isEdit) {
    const missing = (REQUIRED_COURIER_CREDENTIALS[courier] ?? []).filter(
      (f) => !(form.credentials[f] ?? '').trim(),
    )
    if (missing.length > 0) {
      const fields = missing
        .map((f) => COURIER_CREDENTIAL_FIELD_LABELS[f] ?? f)
        .join(', ')
      return bn ? `লাগবে: ${fields}` : `Required: ${fields}`
    }
  }
  return null
}

/** Console count limit for accounts per courier; null = unlimited.
 *  Backend enforces the same cap on create — this only drives the
 *  Add button / usage chip so staff never hit a surprise 403. */
export async function courierAccountsLimit(
  courier?: string,
): Promise<number | null> {
  try {
    const r = await apiClient.get('/entitlements/me')
    const limits = (r.data as { limits?: Record<string, unknown> })?.limits
    // Per-courier-platform cap wins over the shared cap.
    const v =
      (courier ? limits?.[`courier_accounts_${courier}`] : undefined) ??
      limits?.['courier_accounts_per_courier']
    return typeof v === 'number' && Number.isFinite(v) ? v : null
  } catch {
    return null
  }
}

export const courierAccountsApi = {
  /** Accounts with their channel assignments merged in (the backend serves
   *  the two lists separately, both scoped by ?courier=). */
  list: async (courier: string): Promise<CourierAccount[]> => {
    const [accountsRes, assignmentsRes] = await Promise.all([
      apiClient.get('/couriers/accounts', { params: { courier } }),
      apiClient.get('/couriers/channel-assignments', { params: { courier } }),
    ])
    const byAccount = new Map<string, CourierAssignment[]>()
    for (const raw of unwrapList<Raw>(assignmentsRes.data)) {
      const accountId = String(raw.accountId ?? '')
      const list = byAccount.get(accountId) ?? []
      list.push(normalizeAssignment(raw))
      byAccount.set(accountId, list)
    }
    return unwrapList<Raw>(accountsRes.data).map((raw) => {
      const account = normalizeAccount(raw)
      // Embedded assignments (if a future backend adds them) win; otherwise
      // the separately fetched list is the source of truth.
      if (account.assignments.length === 0) {
        account.assignments = byAccount.get(account.id) ?? []
      }
      return account
    })
  },
  create: (courier: string, form: AccountFormValues) =>
    apiClient.post(`/couriers/accounts/${courier}`, buildAccountPayload(courier, form, false)),
  update: (id: string, courier: string, form: AccountFormValues) =>
    apiClient.put(`/couriers/accounts/${id}`, buildAccountPayload(courier, form, true)),
  setEnabled: (id: string, enabled: boolean) =>
    apiClient.put(`/couriers/accounts/${id}`, { enabled }),
  remove: (id: string) => apiClient.delete(`/couriers/accounts/${id}`),
  makeDefault: (id: string) => apiClient.post(`/couriers/accounts/${id}/make-default`, {}),
  assign: (courier: string, accountId: string, option: ChannelOption, storeShopId: string | null) =>
    apiClient.post('/couriers/channel-assignments', {
      courier,
      accountId,
      channelKind: option.kind,
      channelRefId: option.id,
      channelName: option.name,
      separateStoreShopId: storeShopId,
      // UI move semantics: assigning a channel that sits on another
      // account moves it (the picker warns "(will move)").
      replace: true,
    }),
  unassign: (assignmentId: string) =>
    apiClient.delete(`/couriers/channel-assignments/${assignmentId}`),
  /** Change/clear an assignment's separate Store/Shop ID.
   *  null clears back to the account default (explicit null). */
  updateAssignmentStoreShopId: (assignmentId: string, storeShopId: string | null) =>
    apiClient.put(`/couriers/channel-assignments/${assignmentId}`, {
      separateStoreShopId: storeShopId,
    }),
  channelOptions: (courier: string) =>
    apiClient
      .get('/couriers/channel-options', { params: { courier } })
      .then((r) => unwrapList<Raw>(r.data).map(normalizeChannelOption)),
}

export function apiErrorMessage(e: unknown, fallback: string): string {
  const err = e as { response?: { data?: { message?: string } }; message?: string }
  return err?.response?.data?.message || err?.message || fallback
}
