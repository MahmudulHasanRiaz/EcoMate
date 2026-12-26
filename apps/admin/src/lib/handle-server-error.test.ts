import { AxiosError } from 'axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { handleServerError } from './handle-server-error'

const toastError = vi.hoisted(() => vi.fn())

vi.mock('sonner', () => ({
  toast: {
    error: toastError,
  },
}))

beforeEach(() => {
  vi.mocked(toastError).mockClear()
})

describe('handleServerError', () => {
  it('shows a generic message when the error is not recognised', () => {
    handleServerError(new Error('network'))

    expect(toastError).toHaveBeenCalledWith('Something went wrong!')
  })

  it('maps a plain object with status 204 to the no-content message', () => {
    handleServerError({ status: 204 })

    expect(toastError).toHaveBeenCalledWith('No content.')
  })

  it('prefers the API title when the error is an Axios error with response data', () => {
    const error = new AxiosError('Bad request')
    error.response = {
      status: 422,
      data: { title: 'Validation failed' },
    } as AxiosError['response']

    handleServerError(error)

    expect(toastError).toHaveBeenCalledWith('Validation failed')
  })

  it('shows the upstream message for a 500 response with no data.title', () => {
    const error = new AxiosError('Request failed with status code 500')
    error.response = {
      status: 500,
      data: {},
    } as AxiosError['response']

    handleServerError(error)

    expect(toastError).toHaveBeenCalledWith(
      'Service temporarily unavailable. Try again in a moment.',
    )
  })

  it('falls back to the classified message when data.title is an empty string', () => {
    const error = new AxiosError('Request failed with status code 400')
    error.response = {
      status: 400,
      data: { title: '' },
    } as AxiosError['response']

    handleServerError(error)

    expect(toastError).toHaveBeenCalledWith('Could not load data. Try again.')
  })

  it('logs the error to the console in development', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const err = new Error('logged')

    handleServerError(err)

    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(err)

    log.mockRestore()
  })

  it('does not log the error to the console in production', () => {
    vi.stubEnv('DEV', false)

    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const err = new Error('not logged')

    handleServerError(err)

    expect(log).not.toHaveBeenCalled()

    log.mockRestore()
  })
  it('dedupes plan-excluded errors under one navigation-dismissed toast id', () => {
    const error = new AxiosError('Forbidden')
    error.response = {
      status: 403,
      data: { code: 'FEATURE_NOT_INCLUDED', message: 'Internal Server Error' },
    } as AxiosError['response']

    handleServerError(error)

    expect(toastError).toHaveBeenCalledWith(
      'This feature is not included in your plan.',
      { id: 'plan-excluded', duration: 5000 },
    )
  })

  it('never surfaces a raw Internal Server Error title on a 500', () => {
    const error = new AxiosError('Request failed with status code 500')
    error.response = {
      status: 500,
      data: { title: 'Internal Server Error', message: '/sync/issues 500' },
    } as AxiosError['response']

    handleServerError(error)

    expect(toastError).toHaveBeenCalledWith(
      'Service temporarily unavailable. Try again in a moment.',
    )
  })
})
