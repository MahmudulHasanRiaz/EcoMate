import { AxiosError } from 'axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { handleQueryError } from './query-error-handler'

const toastError = vi.hoisted(() => vi.fn())

vi.mock('sonner', () => ({
  toast: {
    error: toastError,
  },
}))

beforeEach(() => {
  vi.mocked(toastError).mockClear()
})

function axiosError(status: number, url?: string, data?: unknown) {
  const err = new AxiosError(`Request failed with status code ${status}`)
  err.response = { status, data } as never
  if (url) err.config = { url } as never
  return err
}

describe('handleQueryError', () => {
  it('toasts a deduped, endpoint-named error on a 500 — and never navigates', () => {
    handleQueryError(axiosError(500, '/access-presets'))

    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError).toHaveBeenCalledWith('Internal Server Error — /access-presets', {
      id: 'query-cache-500-/access-presets',
    })
  })

  it('falls back to the generic message when the failing URL is unknown', () => {
    handleQueryError(axiosError(500))

    expect(toastError).toHaveBeenCalledWith('Internal Server Error!', {
      id: 'query-cache-500-',
    })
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
    })
  })

  it('toasts the plan message when the 403 carries FEATURE_NOT_INCLUDED', () => {
    handleQueryError(axiosError(403, '/v1/feeds/config', { code: 'FEATURE_NOT_INCLUDED' }))

    expect(toastError).toHaveBeenCalledWith('This feature is not included in your plan.', {
      id: 'query-cache-403',
    })
  })

  it('toasts a deduped upstream message on other 5xx statuses', () => {
    handleQueryError(axiosError(503, '/access-presets'))

    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError).toHaveBeenCalledWith('Service temporarily unavailable. Try again in a moment.', {
      id: 'query-cache-503-/access-presets',
    })
  })

  it('stays silent on non-Axios errors', () => {
    handleQueryError(new Error('network'))

    expect(toastError).not.toHaveBeenCalled()
  })
})
