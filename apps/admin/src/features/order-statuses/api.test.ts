import { describe, expect, it } from 'vitest'
import { allowedNextStatusIds, isSyntheticStatus, visibleStatuses } from './api'

describe('visibleStatuses', () => {
  it('filters synthetic/shadow statuses by id or name', () => {
    const list = [
      { id: 'pending', name: 'Pending' },
      { id: 'SyntheticProofStatus', name: 'Proof' },
      { id: 'paid2', name: 'Synthetic Paid' },
      { id: 'shadow-1', name: 'Shadow' },
      { id: 'confirmed', name: 'Confirmed' },
    ]
    expect(visibleStatuses(list).map((s) => s.id)).toEqual([
      'pending',
      'confirmed',
    ])
    expect(isSyntheticStatus({ name: 'Synthetic Paid' })).toBe(true)
    expect(visibleStatuses(undefined)).toEqual([])
  })
})

describe('allowedNextStatusIds', () => {
  const list = [
    { id: 'p', name: 'Pending', nextStatuses: ['c', 'x'] },
    { id: 'c', name: 'Confirmed', nextStatuses: [] },
    { id: 'x', name: 'Cancelled', nextStatuses: [] },
  ]
  it('uses order payload nextStatuses when present', () => {
    expect(allowedNextStatusIds({ id: 'p', name: 'Pending', nextStatuses: ['x'] }, list)).toEqual(['x'])
  })
  it('falls back to catalogue row when payload omits nextStatuses', () => {
    expect(allowedNextStatusIds({ id: 'p', name: 'Pending' }, list)).toEqual(['c', 'x'])
  })
  it('falls back to canonical transitions when catalogue is unseeded', () => {
    const unseeded = list.map((s) => ({ ...s, nextStatuses: [] }))
    expect(allowedNextStatusIds({ id: 'p', name: 'Pending', nextStatuses: [] }, unseeded)).toContain('x')
    expect(allowedNextStatusIds({ id: 'p', name: 'Pending', nextStatuses: [] }, unseeded).length).toBeGreaterThan(1)
  })
})
