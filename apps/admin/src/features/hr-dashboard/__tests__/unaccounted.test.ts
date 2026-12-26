import { describe, expect, it } from 'vitest'
import { unaccountedStaff } from '../index'

describe('unaccountedStaff (HR overview must sum to Total)', () => {
  it('cycle-8 case: Total 2, Present/Absent/Leave 0 -> 2 not checked in', () => {
    expect(unaccountedStaff(2, 0, 0, 0)).toBe(2)
  })
  it('partitioned staff leave nothing unaccounted', () => {
    expect(unaccountedStaff(10, 7, 2, 1)).toBe(0)
  })
  it('never negative when categories overlap', () => {
    expect(unaccountedStaff(2, 2, 1, 0)).toBe(0)
  })
})
