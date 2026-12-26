import { describe, expect, it } from 'vitest'
import { dhakaToday, dhakaTodayDate, liveDayMinutes, toDateKey } from '../api'

describe('attendance Dhaka business-date helpers (UI == server helper)', () => {
  it('dhakaToday matches the server helper at the Dhaka midnight boundary', () => {
    // UTC 18:30 = 00:30 next Dhaka day
    expect(dhakaToday(new Date('2026-08-24T18:30:00.000Z'))).toBe('2026-08-25')
    expect(dhakaToday(new Date('2026-08-24T17:59:59.000Z'))).toBe('2026-08-24')
  })

  it('dhakaTodayDate + toDateKey round-trips to the same Dhaka date string', () => {
    const d = dhakaTodayDate(new Date('2026-08-24T18:30:00.000Z'))
    expect(toDateKey(d)).toBe('2026-08-25')
  })

  it('renders as YYYY-MM-DD for the real now', () => {
    expect(dhakaToday()).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})

describe('liveDayMinutes (elapsed from clock-in, audit 2026-12-26)', () => {
  // 13:40 Dhaka = 07:40Z; 23:50 Dhaka = 17:50Z. Elapsed 10h10m = 610m.
  const checkInAt = '2026-12-26T07:40:00.000Z'
  const now = new Date('2026-12-26T17:50:00.000Z')

  it('working: computes from check-in when server totals are stale/zero', () => {
    expect(
      liveDayMinutes(
        { state: 'working', checkInAt, workedMinutes: 249, breakMinutes: 0 },
        now,
      ),
    ).toEqual({ workedMinutes: 610, breakMinutes: 0 })
    expect(
      liveDayMinutes(
        { state: 'working', checkInAt, workedMinutes: 0, breakMinutes: 30 },
        now,
      ),
    ).toEqual({ workedMinutes: 580, breakMinutes: 30 })
  })

  it('working: larger server total wins (earlier closed sessions today)', () => {
    expect(
      liveDayMinutes(
        { state: 'working', checkInAt, workedMinutes: 700, breakMinutes: 0 },
        now,
      ).workedMinutes,
    ).toBe(700)
  })

  it('on_break: worked frozen at break start, break keeps counting', () => {
    // Break started 23:20 Dhaka (17:20Z): worked 580m, break 30m by 23:50.
    expect(
      liveDayMinutes(
        {
          state: 'on_break',
          checkInAt,
          workedMinutes: 0,
          breakMinutes: 0,
          breakStartedAt: '2026-12-26T17:20:00.000Z',
        },
        now,
      ),
    ).toEqual({ workedMinutes: 580, breakMinutes: 30 })
  })

  it('checked_out / other-date check-in: server totals untouched', () => {
    expect(
      liveDayMinutes(
        { state: 'checked_out', checkInAt, workedMinutes: 462, breakMinutes: 45 },
        now,
      ),
    ).toEqual({ workedMinutes: 462, breakMinutes: 45 })
    expect(
      liveDayMinutes(
        {
          state: 'working',
          checkInAt: '2026-12-25T07:40:00.000Z',
          workedMinutes: 10,
          breakMinutes: 0,
        },
        now,
      ),
    ).toEqual({ workedMinutes: 10, breakMinutes: 0 })
  })
})
