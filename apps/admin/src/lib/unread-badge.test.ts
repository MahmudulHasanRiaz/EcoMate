import { describe, expect, it } from 'vitest'
import { unreadBadgeText } from './unread-badge'

describe('unreadBadgeText', () => {
  it('badges only real positive counts, capped at 99+', () => {
    expect(unreadBadgeText(1)).toBe('1')
    expect(unreadBadgeText(42)).toBe('42')
    expect(unreadBadgeText(250)).toBe('99+')
  })

  it('unknown, zero and garbage render no badge', () => {
    expect(unreadBadgeText(0)).toBeNull()
    expect(unreadBadgeText(null)).toBeNull()
    expect(unreadBadgeText(undefined)).toBeNull()
    expect(unreadBadgeText(Number.NaN)).toBeNull()
    expect(unreadBadgeText(-3)).toBeNull()
  })
})
