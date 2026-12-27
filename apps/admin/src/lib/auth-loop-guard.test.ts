import { describe, expect, it, beforeEach } from 'vitest'
import { claimAutoRedirect, clearAutoRedirect } from './auth-loop-guard'
describe('auth loop guard', () => {
  beforeEach(() => clearAutoRedirect())
  it('allows first, blocks bounce-back within window', () => {
    expect(claimAutoRedirect(1000)).toBe(true)
    expect(claimAutoRedirect(2000)).toBe(false)
    expect(claimAutoRedirect(1000 + 31_000)).toBe(true)
  })
})
