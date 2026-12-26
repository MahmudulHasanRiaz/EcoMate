import { apiClient } from './api-client'

/**
 * Full filtered export: the server streams ALL rows matching the
 * list's current filters as CSV (`GET /exports/<resource>`), so
 * Export is never just the loaded page. A row selection, when one
 * exists, is sent as `ids` and exports exactly those rows.
 */
export type ExportParams = Record<
  string,
  string | number | boolean | undefined | null
>

/** Drop empty values; join a selection into the `ids` param. */
export function buildExportParams(
  params: ExportParams,
  selectedIds?: string[],
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '' || value === false) {
      continue
    }
    out[key] = String(value)
  }
  if (selectedIds && selectedIds.length > 0) {
    out.ids = selectedIds.join(',')
  }
  return out
}

export async function downloadServerCsv(
  resource: 'orders' | 'products' | 'customers' | 'payments' | 'refunds',
  filename: string,
  params: ExportParams,
  selectedIds?: string[],
): Promise<void> {
  let blob: Blob
  try {
    const response = await apiClient.get<Blob>(`/exports/${resource}`, {
      params: buildExportParams(params, selectedIds),
      responseType: 'blob',
      // Full exports can stream for a while; the 15s default is
      // for JSON calls.
      timeout: 0,
    })
    blob = response.data
  } catch (error) {
    // Error bodies arrive as blobs too — surface the server message.
    const data = (error as { response?: { data?: unknown } })?.response?.data
    if (data instanceof Blob) {
      try {
        const parsed = JSON.parse(await data.text()) as { message?: string }
        if (parsed.message) throw new Error(parsed.message)
      } catch (e) {
        if (e instanceof Error && e.message) throw e
      }
    }
    throw error
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}
