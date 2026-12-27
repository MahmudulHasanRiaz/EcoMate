import { describe, expect, it } from 'vitest'
import { cleanMovementNote, movementTypeLabel } from './movement-type-labels'

describe('movement history labels/notes (cycle-12)', () => {
  it('humanizes raw movement types', () => {
    expect(movementTypeLabel('physical_adjustment')).toBe('Physical Adjustment')
    expect(movementTypeLabel('PHYSICAL_ADJUSTMENT')).toBe('Physical Adjustment')
    expect(movementTypeLabel('some_new_type')).toBe('Some New Type')
  })
  it('strips raw UUIDs from notes', () => {
    expect(cleanMovementNote('Transfer 3f6b2c1e-1234-4abc-9def-0123456789ab done')).toBe('Transfer done')
    expect(cleanMovementNote('3f6b2c1e-1234-4abc-9def-0123456789ab')).toBe('—')
    expect(cleanMovementNote(null)).toBe('—')
  })
})
