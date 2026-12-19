import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'
import { storesApi, type CreateStorePayload } from './api'

export const STORES_KEYS = {
  all: ['stores'] as const,
  detail: (id: string) => ['stores', id] as const,
  health: (id: string) => ['stores', id, 'health'] as const,
}

/**
 * The Sales Channels OVERVIEW cards (`GET /sales-channel/overview`) and the
 * store list (`GET /stores`) are two independently cached reads of the same
 * stores. Refreshing only one makes the Overview cards disagree with the tab
 * counts (a store connected/disconnected, a showroom added, an issue
 * resolved), so every channel mutation refreshes BOTH through this one
 * helper — one invalidation rule, one place.
 */
export const CHANNELS_OVERVIEW_KEY = ['channels-overview'] as const

export function invalidateChannelCounts(queryClient: QueryClient, storeId?: string) {
  queryClient.invalidateQueries({ queryKey: STORES_KEYS.all })
  if (storeId) queryClient.invalidateQueries({ queryKey: STORES_KEYS.detail(storeId) })
  queryClient.invalidateQueries({ queryKey: CHANNELS_OVERVIEW_KEY })
}

export function useStores(enabled = true) {
  return useQuery({ queryKey: STORES_KEYS.all, queryFn: storesApi.list, enabled })
}

export function useStoreDetail(id: string) {
  return useQuery({ queryKey: STORES_KEYS.detail(id), queryFn: () => storesApi.detail(id) })
}

export function useStoreHealth(id: string) {
  return useQuery({ queryKey: STORES_KEYS.health(id), queryFn: () => storesApi.health(id) })
}

export function useCreateStore() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (payload: CreateStorePayload) => storesApi.create(payload),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: STORES_KEYS.all }),
  })
}

export function useDisconnectStore() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => storesApi.disconnect(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: STORES_KEYS.all }),
  })
}
