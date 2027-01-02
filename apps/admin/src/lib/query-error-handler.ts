import { AxiosError } from 'axios'
import { toast } from 'sonner'
import { classifyApiError } from './api-error'

/**
 * Global react-query error handler (wired as the QueryCache onError in
 * main.tsx).
 *
 * A failed background query is not a fatal app error: the affected page
 * shows its own empty/error state, and one deduped toast names the
 * problem in human copy. Raw backend text ("Internal Server Error",
 * "/sync/issues 500") never reaches the toast — the endpoint stays in
 * the toast ID (dedupe + dev console) only.
 *
 * Toasts are page-scoped: every id raised here is registered, and the
 * shell calls dismissQueryErrorToasts() on navigation so a
 * plan-excluded / 500 toast from the previous page never persists over
 * the next page's content or pagination (audit 2026-12-26).
 */
const activeToastIds = new Set<string>()
// A 403 is a standing state (role/permission/plan), not an event:
// background polls (e.g. header inbox overview every 60s) and page
// navigations must not re-toast the same denial forever. Show each
// endpoint+kind once per session; the page's own empty/error state
// stays as the persistent signal.
const shown403 = new Set<string>()

export function dismissQueryErrorToasts() {
  for (const id of activeToastIds) toast.dismiss(id)
  activeToastIds.clear()
  // Plan-excluded toasts raised by handleServerError share this id.
  toast.dismiss('plan-excluded')
}

function showQueryErrorToast(message: string, id: string) {
  activeToastIds.add(id)
  toast.error(message, { id, duration: 6000 })
}

export function handleQueryError(error: unknown) {
  if (import.meta.env.DEV) console.error('[Query Error]', error)

  if (error instanceof AxiosError) {
    if (error.response?.status === 401) {
      // The apiClient interceptor owns session expiry (refresh + redirect).
      return
    }
    if (error.response?.status === 403) {
      // Plan/permission denial must not collapse into a silent empty
      // state: classifyApiError maps the server code (e.g.
      // FEATURE_NOT_INCLUDED -> plan message, PERMISSION_DENIED /
      // generic 403 -> permission message). Deduped so parallel gated
      // queries refresh one toast; dismissed on navigation.
      const classified = classifyApiError(error)
      const key = `${classified.kind}:${error.config?.url ?? ''}`
      if (shown403.has(key)) return
      shown403.add(key)
      showQueryErrorToast(classified.message, 'query-cache-403')
      return
    }
    // Every other failure also surfaces in human copy: a page rendering
    // the failure as an empty list / ৳0 must not be the only signal.
    // Deduped by endpoint so background refetches refresh one toast.
    const url = error.config?.url
    const status = error.response?.status
    showQueryErrorToast(
      classifyApiError(error).message,
      `query-cache-${status ?? 'network'}-${url ?? ''}`,
    )
  }
}
