import { describe, expect, it, beforeEach } from 'vitest'
import { claimAutoRedirect, clearAutoRedirect, safeRedirectTarget } from './auth-loop-guard'
describe('auth loop guard', () => {
  beforeEach(() => clearAutoRedirect())
  it('allows first, blocks bounce-back within window', () => {
    expect(claimAutoRedirect(1000)).toBe(true)
    expect(claimAutoRedirect(2000)).toBe(false)
    expect(claimAutoRedirect(1000 + 31_000)).toBe(true)
  })
})

describe('safeRedirectTarget', () => {
  it('keeps normal internal path', () => {
    expect(safeRedirectTarget('/op/orders?page=2')).toBe('/op/orders?page=2')
  })
  it('rejects sign-in and nested encoded explosion', () => {
    expect(safeRedirectTarget('/sign-in?redirect=%2Fsign-in')).toBeUndefined()
    expect(safeRedirectTarget('/sign-in%3Fredirect%3D%252Fsign-in%25253Fredirect')).toBeUndefined()
    expect(safeRedirectTarget('/admin/sign-in')).toBeUndefined()
    expect(safeRedirectTarget('//evil.example')).toBeUndefined()
    expect(safeRedirectTarget('/' + 'a'.repeat(600))).toBeUndefined()
  })
})
