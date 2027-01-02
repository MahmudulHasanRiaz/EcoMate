import { apiClient } from '@/lib/api-client'
import { ORDER_TRANSITIONS } from '@/features/orders/status-transitions'

export interface OrderStatusConfig {
  id: string; name: string; color: string; nextStatuses: string[] | null;
  isInitial: boolean; isFinal: boolean; sortOrder: number;
}

/** Internal shadow/synthetic test statuses (e.g. SyntheticProofStatus,
 *  "Synthetic Paid") never surface on tenant screens — options, filters,
 *  transitions or settings. Match id AND name: either can carry the mark. */
export function isSyntheticStatus(s: {
  id?: string | null
  name?: string | null
}): boolean {
  return /shadow|synthetic|synth/i.test(`${s.id ?? ''} ${s.name ?? ''}`)
}

export function visibleStatuses<T extends { id?: string | null; name?: string | null }>(
  list: T[] | null | undefined,
): T[] {
  return (Array.isArray(list) ? list : []).filter((s) => !isSyntheticStatus(s))
}

/** Allowed next-status ids for an order. The order payload's
 *  status.nextStatuses is authoritative when present; older payloads
 *  (and tenants whose status rows predate nextStatuses seeding) fall
 *  back to the catalogue row, then to the canonical transition map —
 *  otherwise the status dropdown offered only the current status. */
export function allowedNextStatusIds(
  status: { id?: string | null; name?: string | null; nextStatuses?: string[] | null } | null | undefined,
  statusList: { id: string; name: string; nextStatuses?: string[] | null }[],
): string[] {
  if (Array.isArray(status?.nextStatuses) && status.nextStatuses.length > 0) {
    return status.nextStatuses
  }
  const catalogue = statusList.find((s) => s.id === status?.id)
  if (Array.isArray(catalogue?.nextStatuses) && catalogue.nextStatuses.length > 0) {
    return catalogue.nextStatuses
  }
  const names = ORDER_TRANSITIONS[status?.name ?? ''] ?? []
  return names
    .map((name) => statusList.find((s) => s.name === name)?.id)
    .filter((id): id is string => !!id)
}

export const orderStatusApi = {
  list: () => apiClient.get<OrderStatusConfig[]>('/order-statuses'),
  update: (id: string, data: Partial<OrderStatusConfig>) => apiClient.put(`/order-statuses/${id}`, data),
}
