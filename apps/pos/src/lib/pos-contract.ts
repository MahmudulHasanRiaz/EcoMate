/**
 * POS wire-contract normalisation.
 *
 * The Rust tenant-api and the terminal grew different shapes for the
 * same resources (products: `{data, meta.total}` + raw Product row vs
 * the terminal's `{data, total, inventoryManagement}` + `_showroom*`
 * fields; validate-stock: `{valid, items[].valid}` vs
 * `{allAvailable, items[].available}`; customer find: object|null vs
 * array). Every consumer used to guess, and a guess miss rendered as
 * "offline / 0 cached" or an always-out-of-stock popup. Normalise
 * ONCE here, at the API edge, so components only see one shape.
 */

const num = (v: unknown): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

export interface PosProduct {
  [key: string]: unknown
  id: string
  name: string
  type?: string
  sku?: string
  salePrice: number
  basePrice: number
  variants: PosVariant[]
  updatedAt?: string
  managedStockQuantity: number
  _showroomStock: number
  _showroomAvailable: number
  _networkAvailable: number
  availabilityMode?: string
}

export interface PosVariant {
  [key: string]: unknown
  id: string
  sku?: string
  salePrice: number
  price: number
  managedStockQuantity: number
  _showroomAvailable: number
  _networkAvailable: number
  attributeValues?: any[]
  updatedAt?: string
}

function normaliseVariant(raw: any): PosVariant {
  const managed = num(raw?.managedStockQuantity ?? raw?.stock) - num(raw?.reservedStock)
  const showroom = raw?._showroomAvailable ?? raw?.showroomStock
  return {
    ...raw,
    id: String(raw?.id ?? ''),
    salePrice: num(raw?.salePrice),
    price: num(raw?.price ?? raw?.basePrice),
    managedStockQuantity: managed,
    _showroomAvailable: showroom === undefined ? managed : num(showroom),
    _networkAvailable: num(raw?._networkAvailable ?? managed),
  }
}

export function normaliseProduct(raw: any): PosProduct {
  const basePrice = num(raw?.basePrice ?? raw?.price)
  const salePrice = num(raw?.salePrice) || basePrice
  const managed =
    raw?.managedStockQuantity !== undefined
      ? num(raw.managedStockQuantity) - num(raw?.reservedStock)
      : num(raw?.stock) - num(raw?.reservedStock)
  // Rust returns the showroom's physical available sum as
  // `showroomStock`; managed-stock products have no physical rows, so
  // fall back to managed availability instead of claiming 0.
  const physical = raw?._showroomAvailable ?? raw?.showroomStock
  const mode = raw?.availabilityMode as string | undefined
  const showroomAvailable =
    mode === 'ALWAYS_IN_STOCK'
      ? Math.max(managed, 1)
      : mode === 'ALWAYS_OUT_OF_STOCK'
        ? 0
        : physical !== undefined && num(physical) !== 0
          ? num(physical)
          : managed
  return {
    ...raw,
    id: String(raw?.id ?? ''),
    name: String(raw?.name ?? ''),
    salePrice,
    basePrice,
    variants: Array.isArray(raw?.variants) ? raw.variants.map(normaliseVariant) : [],
    managedStockQuantity: managed,
    _showroomStock: num(raw?._showroomStock ?? physical ?? managed),
    _showroomAvailable: showroomAvailable,
    _networkAvailable: num(raw?._networkAvailable ?? Math.max(managed, showroomAvailable)),
  }
}

export interface PosProductsPage {
  products: PosProduct[]
  total: number
  inventoryManagement: boolean
}

export function normaliseProductsPage(payload: any): PosProductsPage {
  const rows: any[] = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload)
      ? payload
      : []
  const products = rows.map(normaliseProduct)
  const total = num(payload?.meta?.total ?? payload?.total) || products.length
  return {
    products,
    total,
    inventoryManagement:
      payload?.inventoryManagement === true ||
      products.some((p) => p.availabilityMode === 'INVENTORY_CONTROLLED'),
  }
}

export type LoadErrorKind = 'offline' | 'unreachable' | 'server' | 'permission' | 'unknown'

/**
 * Honest error classification: only a transport failure while the
 * browser reports offline may be called "offline". A 5xx is a server
 * error (the audit's permanent "offline" banner hid a backend 500),
 * a 403 is a permission refusal.
 */
export function classifyLoadError(err: any, online: boolean): LoadErrorKind {
  const status = err?.response?.status
  if (status === 403) return 'permission'
  if (typeof status === 'number') return 'server'
  // Offline copy only when the device is really offline — a network
  // error while the badge says Online is "server unreachable", never
  // "you are offline" (cycle-15 contradiction).
  if (!online) return 'offline'
  if (err?.code === 'ERR_NETWORK' || err?.code === 'ECONNABORTED') return 'unreachable'
  return 'unknown'
}

export function loadErrorMessage(kind: LoadErrorKind, cachedCount: number): string {
  switch (kind) {
    case 'offline':
      return cachedCount > 0
        ? `You are offline. Showing ${cachedCount} cached product${cachedCount === 1 ? '' : 's'}.`
        : 'You are offline and no products are cached yet.'
    case 'unreachable':
      return cachedCount > 0
        ? `Server unreachable. Showing ${cachedCount} cached product${cachedCount === 1 ? '' : 's'}. Retry.`
        : 'Server unreachable. Retry.'
    case 'server':
      return 'The server returned an error loading products. This is not a connection problem — retry, and report it if it persists.'
    case 'permission':
      return 'This account does not have permission to load POS products.'
    default:
      return 'Products could not be loaded. Retry.'
  }
}

export interface StockValidation {
  allAvailable: boolean
  items: { productId?: string; variantId?: string; requested: number; currentAvailable: number; available: boolean }[]
}

export function normaliseStockValidation(payload: any): StockValidation {
  const items = (Array.isArray(payload?.items) ? payload.items : []).map((r: any) => ({
    productId: r?.productId ?? undefined,
    variantId: r?.variantId ?? undefined,
    requested: num(r?.requestedQuantity ?? r?.requested),
    currentAvailable: num(r?.currentAvailable),
    available: r?.valid === true || r?.available === true,
  }))
  return {
    allAvailable:
      payload?.valid === true || payload?.allAvailable === true ||
      (items.length > 0 && items.every((i: { available: boolean }) => i.available)),
    items,
  }
}

/** Customer find: Rust returns object|null, older shape was an array. */
export function normaliseCustomer(payload: any): any | null {
  if (Array.isArray(payload)) return payload[0] ?? null
  if (payload && typeof payload === 'object' && payload.id) return payload
  return null
}

export function customerDisplayName(c: any): string {
  if (!c) return ''
  return [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || c.name || ''
}

/** Session order total: Rust row carries `total`, terminal read `totalAmount`. */
export function orderTotal(order: any): number {
  const t = num(order?.total ?? order?.totalAmount)
  return t === 0 ? 0 : t // never -0
}

/** Cashier label: session payload has no cashierName — fall back to identity. */
export function cashierDisplayName(
  sessionCashier: string | null | undefined,
  identityName: string | null | undefined,
): string {
  return (sessionCashier || '').trim() || (identityName || '').trim() || 'Cashier'
}

export const STALE_SESSION_MS = 16 * 60 * 60 * 1000

/**
 * A session is stale when it was opened on a previous Dhaka calendar
 * day or has been open longer than a long shift. Stale sessions must
 * never be silently reused (audit: 489h-old drawer resumed as-is).
 */
export function isStaleSession(openedAt: string | null | undefined, now = new Date()): boolean {
  if (!openedAt) return true
  const opened = new Date(openedAt)
  if (Number.isNaN(opened.getTime())) return true
  if (now.getTime() - opened.getTime() > STALE_SESSION_MS) return true
  const dhakaDay = (d: Date) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(d)
  return dhakaDay(opened) !== dhakaDay(now)
}

/**
 * Cold-start guard: a persisted stale drawer must not silently resume.
 * An explicit Resume click in THIS visit (explicitResumeId matches)
 * is the cashier's decision and must enter the terminal — blocking it
 * too looped Resume back to Select Showroom (2026-12-27 live proof).
 */
export function shouldBlockStaleResume(
  openedAt: string | null | undefined,
  sessionId: string | null | undefined,
  explicitResumeId: string | null | undefined,
  now = new Date(),
): boolean {
  if (!sessionId) return false
  if (explicitResumeId && explicitResumeId === sessionId) return false
  return isStaleSession(openedAt, now)
}

export function sessionAgeLabel(openedAt: string | null | undefined, now = new Date()): string {
  if (!openedAt) return ''
  const ms = now.getTime() - new Date(openedAt).getTime()
  if (!Number.isFinite(ms) || ms < 0) return ''
  const mins = Math.floor(ms / 60000)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 48) return `${hours}h ${mins % 60}m`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}
