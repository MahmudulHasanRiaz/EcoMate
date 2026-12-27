import { apiClient } from '@/lib/api-client'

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

export const orderStatusApi = {
  list: () => apiClient.get<OrderStatusConfig[]>('/order-statuses'),
  update: (id: string, data: Partial<OrderStatusConfig>) => apiClient.put(`/order-statuses/${id}`, data),
}
