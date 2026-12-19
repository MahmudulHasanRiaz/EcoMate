/**
 * Fetch every page of a paginated list endpoint instead of silently
 * truncating at the backend's per-page cap (100 on most lists).
 * Pickers/dropdowns that need the full set (employees, accounts,
 * categories, ad accounts) use this; the loop is bounded so a runaway
 * total cannot spin forever.
 */
export interface PagedResult<T> {
  data: T[]
  meta?: { totalPages?: number; total?: number; page?: number; perPage?: number }
}

export async function fetchAllPages<T>(
  fetchPage: (page: number, perPage: number) => Promise<PagedResult<T>>,
  perPage = 100,
  maxPages = 50,
): Promise<T[]> {
  const first = await fetchPage(1, perPage)
  const items = [...(first.data ?? [])]
  const totalPages = Math.min(first.meta?.totalPages ?? 1, maxPages)
  for (let page = 2; page <= totalPages; page++) {
    const next = await fetchPage(page, perPage)
    items.push(...(next.data ?? []))
  }
  return items
}
