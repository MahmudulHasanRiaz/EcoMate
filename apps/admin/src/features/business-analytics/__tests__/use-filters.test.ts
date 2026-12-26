import { describe, expect, it } from 'vitest'
import { parsePersistedRange } from '../use-filters'

describe('parsePersistedRange', () => {
  it('restores a preset', () => {
    expect(parsePersistedRange('{"preset":"last_30_days"}')).toEqual({ preset: 'last_30_days' })
  })
  it('restores a valid custom range', () => {
    expect(parsePersistedRange('{"preset":"custom","startDate":"2026-12-01","endDate":"2026-12-20"}'))
      .toEqual({ preset: 'custom', startDate: '2026-12-01', endDate: '2026-12-20' })
  })
  it('falls back on junk, unknown presets and reversed custom ranges', () => {
    expect(parsePersistedRange(null).preset).toBe('today')
    expect(parsePersistedRange('not json').preset).toBe('today')
    expect(parsePersistedRange('{"preset":"all_time"}').preset).toBe('today')
    expect(parsePersistedRange('{"preset":"custom","startDate":"2026-12-20","endDate":"2026-12-01"}').preset).toBe('today')
    expect(parsePersistedRange('{"preset":"custom","startDate":"undefined","endDate":"2026-12-01"}').preset).toBe('today')
  })
})
