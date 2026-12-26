import { AxiosError } from 'axios'
import { toast } from 'sonner'
import { classifyApiError, humanServerMessage } from './api-error'

/**
 * Mutation/action error toast. Human copy only: a server title/message
 * is shown only when humanServerMessage accepts it — raw
 * "Internal Server Error" / "/sync/issues 500" text is replaced by the
 * classified message. Plan-excluded errors share one deduped toast id
 * ('plan-excluded') that the shell dismisses on navigation, so it can
 * never follow the user across pages covering pagination.
 */
export function handleServerError(error: unknown) {
  if (import.meta.env.DEV) {
    // eslint-disable-next-line no-console
    console.log(error)
  }

  let errMsg = 'Something went wrong!'

  if (
    error &&
    typeof error === 'object' &&
    'status' in error &&
    Number(error.status) === 204
  ) {
    errMsg = 'No content.'
  }

  let toastId: string | undefined
  if (error instanceof AxiosError) {
    const classified = classifyApiError(error)
    const data = error.response?.data
    // A classified kind with a specific meaning (plan, permission,
    // session…) outranks whatever the server sent; only the generic
    // kinds may surface a human server message (e.g. validation copy).
    if (classified.kind === 'feature') {
      errMsg = classified.message
      toastId = 'plan-excluded'
    } else if (classified.kind === 'unknown' || classified.kind === 'upstream') {
      errMsg =
        humanServerMessage(data?.title) ??
        humanServerMessage(data?.message) ??
        classified.message
    } else {
      errMsg = classified.message
    }
  }

  if (toastId) toast.error(errMsg, { id: toastId, duration: 5000 })
  else toast.error(errMsg)
}
