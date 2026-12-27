import { describe, expect, it } from 'vitest'
import { isSyntheticStatus, visibleStatuses } from './api'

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
