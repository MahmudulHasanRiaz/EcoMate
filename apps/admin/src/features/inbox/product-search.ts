import { useEffect, useRef, useState } from 'react'
import { apiClient } from '@/lib/api-client'

export interface ProductOption {
  id: string
  name: string
  sku?: string
  barcode?: string
  salePrice?: number | string
  basePrice?: number | string
  price?: number | string
  effectivePrice?: number | string
  variants?: Array<{
    id: string
    name?: string
    sku?: string
    salePrice?: number | string
    price?: number | string
  }>
}

export type ProductSearchStatus = 'loading' | 'error' | 'ready'

/**
 * Unwrap a product list payload: `{ data: [...] }`, `{ items: [...] }`
 * or a bare array. Anything else is an empty list — never a crash.
 * Exported pure for tests.
 */
export function unwrapProductOptions(payload: unknown): ProductOption[] {
  if (Array.isArray(payload)) return payload as ProductOption[]
  if (payload && typeof payload === 'object') {
    const raw = payload as Record<string, unknown>
    for (const key of ['data', 'items', 'results']) {
      if (Array.isArray(raw[key])) return raw[key] as ProductOption[]
    }
  }
  return []
}

/**
 * One product lookup for the inbox pickers. Throws on failure so the
 * caller can show an error instead of silently rendering an empty
 * list — a failed request used to look exactly like "no products".
 */
export async function fetchProductOptions(
  search: string,
  perPage: number,
): Promise<ProductOption[]> {
  const trimmed = search.trim()
  // Staff-only picker endpoint (view_inbox): the public /products
  // list forces active-only and silently downgrades an unresolved
  // session to the public catalogue.
  const res = await apiClient.get('/inbox/products', {
    params: trimmed ? { search: trimmed, perPage } : { perPage },
  })
  return unwrapProductOptions(res.data)
}

/**
 * Product search for the inbox pickers (Send Catalog, Create Order).
 *
 * The picker used to show nothing until staff typed a name they had
 * to guess — and a failed request rendered exactly like "no match".
 * Now the dialog opens on a browse list (newest products, no search
 * term), typing filters it, and loading / error / empty states are
 * explicit. `active` is the dialog's open state: opening resets the
 * search and reloads the browse list.
 */
export function useProductSearch(perPage: number, active: boolean) {
  const [search, setSearch] = useState('')
  const [results, setResults] = useState<ProductOption[]>([])
  const [status, setStatus] = useState<ProductSearchStatus>('loading')
  const requestId = useRef(0)

  const load = async (term: string) => {
    const id = ++requestId.current
    setStatus('loading')
    try {
      const options = await fetchProductOptions(term, perPage)
      if (requestId.current !== id) return
      setResults(options)
      setStatus('ready')
    } catch {
      if (requestId.current !== id) return
      setResults([])
      setStatus('error')
    }
  }

  // Opening the dialog resets to the browse list (the search effect
  // below loads it once `active` flips true).
  useEffect(() => {
    if (!active) return
    setSearch('')
  }, [active])

  // Typing filters (debounced); clearing the search goes back to browse.
  useEffect(() => {
    if (!active) return
    const timer = setTimeout(() => void load(search), 300)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, active])

  return { search, setSearch, results, status }
}
