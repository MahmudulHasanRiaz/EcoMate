import { describe, it, expect, beforeEach } from 'vitest'
import { getLastCourier, setLastCourier } from './last-courier'

describe('last dispatch courier', () => {
  beforeEach(() => localStorage.clear())

  it('round-trips the last-used courier', () => {
    expect(getLastCourier()).toBe('')
    setLastCourier('pathao')
    expect(getLastCourier()).toBe('pathao')
  })

  it('never returns a courier outside the entitled set', () => {
    setLastCourier('redx')
    expect(getLastCourier(['steadfast', 'pathao'])).toBe('')
    expect(getLastCourier(['redx'])).toBe('redx')
  })
})
