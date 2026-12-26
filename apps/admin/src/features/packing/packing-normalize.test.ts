import { describe, expect, it } from 'vitest'
import { normalizeHistory, normalizeQueueResponse } from './api'

describe('packing boundary normalization (first-load crash guard)', () => {
  it('malformed payloads degrade to empty lists, never undefined derefs', () => {
    expect(normalizeQueueResponse(null)).toEqual({ orders: [], photoCatalog: {}, total: 0 })
    expect(normalizeQueueResponse({ orders: 'nope', total: 'x' }).orders).toEqual([])
    expect(normalizeHistory({ data: [] })).toEqual([])
    expect(normalizeHistory(undefined)).toEqual([])
  })
  it('fills items/displayId/total defaults per order', () => {
    const r = normalizeQueueResponse({ orders: [{ id: 'o1' }] })
    expect(r.orders[0]).toMatchObject({ id: 'o1', displayId: 'o1', items: [], totalItems: 0, statusName: '' })
    expect(r.total).toBe(1)
  })
})
