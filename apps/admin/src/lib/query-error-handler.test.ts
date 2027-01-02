import { AxiosError } from 'axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dismissQueryErrorToasts, handleQueryError } from './query-error-handler'

const toastError = vi.hoisted(() => vi.fn())
const toastDismiss = vi.hoisted(() => vi.fn())

vi.mock('sonner', () => ({
  toast: {
    error: toastError,
    dismiss: toastDismiss,
  },
}))

beforeEach(() => {
  vi.mocked(toastError).mockClear()
  vi.mocked(toastDismiss).mockClear()
})

function axiosError(status: number, url?: string, data?: unknown) {
  const err = new AxiosError(`Request failed with status code ${status}`)
  err.response = { status, data } as never
  if (url) err.config = { url } as never
  return err
}

describe('handleQueryError', () => {
  it('toasts human copy on a 500 — raw backend text/endpoint never shown', () => {
    handleQueryError(
      axiosError(500, '/access-presets', { message: 'Internal Server Error' }),
    )

    expect(toastError).toHaveBeenCalledTimes(1)
    // Endpoint survives only in the dedupe id, never in the copy.
    expect(toastError).toHaveBeenCalledWith(
      'Service temporarily unavailable. Try again in a moment.',
      { id: 'query-cache-500-/access-presets', duration: 6000 },
    )
  })

  it('falls back to the generic message when the failing URL is unknown', () => {
    handleQueryError(axiosError(500))

    expect(toastError).toHaveBeenCalledWith(
      'Service temporarily unavailable. Try again in a moment.',
      { id: 'query-cache-500-', duration: 6000 },
    )
  })

  it('stays silent on 401 (the apiClient interceptor owns session expiry)', () => {
    handleQueryError(axiosError(401, '/access-presets'))

    expect(toastError).not.toHaveBeenCalled()
  })

  it('toasts a deduped permission message on a generic 403', () => {
    handleQueryError(axiosError(403, '/access-presets'))

    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError).toHaveBeenCalledWith('You do not have permission for this action.', {
      id: 'query-cache-403',
      duration: 6000,
    })
  })

  it('does not re-toast the same 403 on background refetch/navigation', () => {
    handleQueryError(axiosError(403, '/inbox/overview'))
    handleQueryError(axiosError(403, '/inbox/overview'))
    dismissQueryErrorToasts()
    handleQueryError(axiosError(403, '/inbox/overview'))
    expect(toastError).toHaveBeenCalledTimes(1)
  })

  it('toasts the plan message when the 403 carries FEATURE_NOT_INCLUDED', () => {
    handleQueryError(axiosError(403, '/v1/feeds/config', { code: 'FEATURE_NOT_INCLUDED' }))

    expect(toastError).toHaveBeenCalledWith('This feature is not included in your plan.', {
      id: 'query-cache-403',
      duration: 6000,
    })
  })

  it('toasts a deduped upstream message on other 5xx statuses', () => {
    handleQueryError(axiosError(503, '/access-presets'))

    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError).toHaveBeenCalledWith('Service temporarily unavailable. Try again in a moment.', {
      id: 'query-cache-503-/access-presets',
      duration: 6000,
    })
  })

  it('stays silent on non-Axios errors', () => {
    handleQueryError(new Error('network'))

    expect(toastError).not.toHaveBeenCalled()
  })
  it('dismissQueryErrorToasts clears raised toasts + plan-excluded on navigation', () => {
    handleQueryError(axiosError(500, '/sync/issues'))
    handleQueryError(axiosError(403, '/access-presets'))
    dismissQueryErrorToasts()

    expect(toastDismiss).toHaveBeenCalledWith('query-cache-500-/sync/issues')
    expect(toastDismiss).toHaveBeenCalledWith('query-cache-403')
    expect(toastDismiss).toHaveBeenCalledWith('plan-excluded')
  })
})
