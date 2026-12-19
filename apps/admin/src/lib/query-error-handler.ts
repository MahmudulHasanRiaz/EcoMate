import { AxiosError } from 'axios'
import { toast } from 'sonner'
import { classifyApiError } from './api-error'

/**
 * Global react-query error handler (wired as the QueryCache onError in
 * main.tsx).
 *
 * Until 2026-10-31 this handler also NAVIGATED THE WHOLE APP to the /500
 * page on any query 500. One transient or page-specific backend failure
 * therefore hijacked whatever the user was doing, and because the shell's
 * own queries refetch on return, the error appeared to "loop" across
 * unrelated pages (owner report from fixedplus: entered HR → Access
 * Presets once, then "Internal Server Error" kept appearing everywhere).
 * A failed background query is not a fatal app error: the affected page
 * shows its own empty/error state, and a single deduped toast names the
 * failing endpoint so a report identifies the exact request.
 */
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
      // generic 403 -> permission message). Deduped like the 500
      // toast so parallel gated queries refresh one toast.
      toast.error(classifyApiError(error).message, {
        id: 'query-cache-403',
      })
      return
    }
    // Every other failure also surfaces: a page rendering the failure
    // as an empty list / ৳0 must not be the only signal. Deduped by
    // endpoint so background refetches refresh one toast.
    const url = error.config?.url
    const status = error.response?.status
    toast.error(
      status === 500
        ? url
          ? `Internal Server Error — ${url}`
          : 'Internal Server Error!'
        : classifyApiError(error).message,
      { id: `query-cache-${status ?? 'network'}-${url ?? ''}` },
    )
  }
}
