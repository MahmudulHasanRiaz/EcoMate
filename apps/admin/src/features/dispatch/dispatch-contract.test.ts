import { describe, expect, it } from 'vitest'
import { normalizeDispatchList, normalizeDispatchMetrics } from './api'
import { dispatchErrorMessage } from './hooks'

describe('dispatch Rust contract', () => {
  it('reads total from meta.total (Page 1 of 0 root)', () => {
    const r = normalizeDispatchList({ data: [{ id: 'd1' }], meta: { total: 37, page: 1, perPage: 10 }, facets: { status: {}, courier: {} } })
    expect(r.total).toBe(37)
    expect(r.data).toHaveLength(1)
  })
  it('empty/malformed payloads are safe', () => {
    expect(normalizeDispatchList(null)).toEqual({ data: [], total: 0, facets: undefined })
    expect(normalizeDispatchMetrics(null)).toEqual({ total: 0, byCourier: [], byStatus: [] })
  })
  it('raw endpoint/status messages never reach a toast', () => {
    const e = { response: { status: 500, data: { message: '/api/dispatch 500' } } }
    expect(dispatchErrorMessage(e, 'Failed')).not.toContain('/api/')
    const human = { response: { status: 422, data: { message: 'Courier is not configured for this store.' } } }
    expect(dispatchErrorMessage(human, 'Failed')).toBe('Courier is not configured for this store.')
  })
})
