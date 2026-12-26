import { apiClient } from '@/lib/api-client'
import type { QueueItem, PackingStats, HoldFormData, HistoryEntry, ActiveLock, ProductPhotoCatalogEntry } from './types'

/** Raw photo data per product, keyed by product id. Shared across the page. */
export type PhotoCatalog = Record<string, ProductPhotoCatalogEntry>

/**
 * `GET /packing/queue` response. The catalog is shared by every order in the
 * page and returned once at the top level (it used to be attached to each
 * order, serializing the whole catalog once per order).
 *
 * `total` is the number of orders matching the query (NOT the page length), so
 * the workspace can tell the packer when more orders exist than were loaded.
 */
export interface PackingQueueResponse {
  orders: QueueItem[]
  photoCatalog: PhotoCatalog
  total: number
}

/**
 * Boundary normalization: a malformed/partial payload (shape drift between
 * Rust and this client) must degrade to empty lists, never crash the whole
 * workspace on first load (history.filter / items.reduce on undefined).
 */
export function normalizeQueueResponse(raw: any): PackingQueueResponse {
  const orders = (Array.isArray(raw?.orders) ? raw.orders : []).map((o: any) => ({
    ...o,
    id: String(o?.id ?? ''),
    displayId: String(o?.displayId ?? o?.id ?? ''),
    items: Array.isArray(o?.items) ? o.items : [],
    totalItems: typeof o?.totalItems === 'number' ? o.totalItems : (Array.isArray(o?.items) ? o.items.length : 0),
    statusName: String(o?.statusName ?? ''),
    packingLock: o?.packingLock ?? null,
    customer: o?.customer ?? null,
  }))
  return {
    orders,
    photoCatalog: raw?.photoCatalog && typeof raw.photoCatalog === 'object' ? raw.photoCatalog : {},
    total: typeof raw?.total === 'number' ? raw.total : orders.length,
  }
}
export function normalizeHistory(raw: any): HistoryEntry[] {
  return (Array.isArray(raw) ? raw : []).map((h: any) => ({
    ...h,
    id: String(h?.id ?? ''),
    displayId: String(h?.displayId ?? h?.id ?? ''),
    statusName: String(h?.statusName ?? ''),
    packerName: String(h?.packerName ?? ''),
    updatedAt: String(h?.updatedAt ?? ''),
  }))
}

export const packingApi = {
  getQueue: (search?: string) =>
    apiClient
      .get<PackingQueueResponse>('/packing/queue', { params: search ? { search } : {} })
      .then((r) => normalizeQueueResponse(r.data)),

  openOrder: (id: string) =>
    apiClient.get(`/packing/queue/${id}`).then((r) => r.data),

  /** Full detail for a single order, in the queue envelope shape. */
  getOrderDetail: (id: string) =>
    apiClient
      .get<PackingQueueResponse | null>(`/packing/queue/${id}/detail`)
      .then((r) => (r.data ? normalizeQueueResponse(r.data) : null)),

  markDone: (id: string, verificationMode: string) =>
    apiClient.post(`/packing/queue/${id}/done`, { verificationMode }).then((r) => r.data),

  markHold: (id: string, data: HoldFormData) =>
    apiClient.post(`/packing/queue/${id}/hold`, data).then((r) => r.data),

  releaseLock: (id: string) =>
    apiClient.delete(`/packing/queue/${id}/lock`).then((r) => r.data),

  checkOrderStatus: (code: string) =>
    apiClient
      .get<{
        exists: boolean
        id?: string
        displayId?: string
        status?: string
      }>(`/packing/check/${code}`)
      .then((r) => r.data),

  getStats: (all?: boolean) =>
    apiClient.get<PackingStats>('/packing/stats', { params: all ? { all: 'true' } : {} }).then((r) => r.data),

  getLocks: () =>
    apiClient.get<ActiveLock[]>('/packing/locks').then((r) => r.data),

  getHistory: (packerId?: string) =>
    apiClient.get<HistoryEntry[]>('/packing/history', { params: packerId ? { packerId } : {} }).then((r) => normalizeHistory(r.data)),
}
