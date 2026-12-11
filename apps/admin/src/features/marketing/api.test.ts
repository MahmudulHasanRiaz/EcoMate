import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  money, fmtDate, enabledOAuthPlatforms, normalizePendingOAuth, connectionState,
  apiErrorMessage, isCampaignRunning, canFullyDeleteAdAccount, canFullyDeleteConnection,
  isDisconnectedAdAccount, isDisconnectedConnection, isActivityConflict,
  canViewMarketing, canManageMarketing,
} from './api'

describe('marketing API helpers', () => {
  describe('money()', () => {
    it('formats BDT by default', () => {
      expect(money(1234.5)).toContain('1,234.50')
    })
    it('formats USD when specified', () => {
      const result = money(99.9, 'USD')
      expect(result).toContain('99.90')
    })
    it('handles zero', () => {
      expect(money(0)).toContain('0.00')
    })
    it('handles null/undefined', () => {
      expect(money(null)).toContain('0.00')
      expect(money(undefined)).toContain('0.00')
    })
    it('handles string amounts', () => {
      expect(money('1234.5')).toContain('1,234.50')
    })
  })

  describe('fmtDate()', () => {
    it('formats ISO date strings', () => {
      const result = fmtDate('2026-08-15T00:00:00Z')
      expect(result).toContain('Aug')
      expect(result).toContain('2026')
    })
    it('returns — for null/undefined', () => {
      expect(fmtDate(null)).toBe('—')
      expect(fmtDate(undefined)).toBe('—')
    })
  })
  describe('enabledOAuthPlatforms()', () => {
    it('shows only platforms the backend reports as oauthEnabled', () => {
      const result = enabledOAuthPlatforms([
        { slug: 'facebook', oauthEnabled: true },
        { slug: 'google_ads', oauthEnabled: false },
        { slug: 'tiktok' },
        { slug: 'linkedin', oauthEnabled: true },
      ])
      expect(result.map((p) => p.slug)).toEqual(['facebook'])
    })
    it('hides everything while platforms are unloaded/unconfigured', () => {
      expect(enabledOAuthPlatforms(undefined)).toEqual([])
      expect(enabledOAuthPlatforms([])).toEqual([])
    })
    it('gates each platform independently', () => {
      const result = enabledOAuthPlatforms([
        { slug: 'google_ads', oauthEnabled: true },
        { slug: 'tiktok', oauthEnabled: true },
      ])
      expect(result.map((p) => p.slug)).toEqual(['google_ads', 'tiktok'])
    })
  })

  describe('normalizePendingOAuth()', () => {
    it('normalises the object envelope', () => {
      const result = normalizePendingOAuth(
        { pendingId: 'p1', platform: 'facebook', accounts: [{ providerAccountId: 'act_1', name: 'A', currency: 'BDT' }] },
        'fallback',
      )
      expect(result.pendingId).toBe('p1')
      expect(result.accounts).toEqual([
        { providerAccountId: 'act_1', name: 'A', currency: 'BDT', timezone: null, status: null, existingState: 'new', canReEnable: false, alreadyConnected: false },
      ])
    })
    it('accepts a bare accounts array and id field', () => {
      const result = normalizePendingOAuth([{ id: '123', name: 'G', connected: true }], 'p2')
      expect(result.pendingId).toBe('p2')
      expect(result.accounts[0].providerAccountId).toBe('123')
      expect(result.accounts[0].alreadyConnected).toBe(true)
    })
    it('drops accounts without an id', () => {
      expect(normalizePendingOAuth({ accounts: [{ name: 'X' }] }, 'p3').accounts).toEqual([])
    })
    it('collapses duplicate provider accounts across connections', () => {
      const result = normalizePendingOAuth(
        { accounts: [
          { providerAccountId: 'act_1', name: 'A' },
          { providerAccountId: 'act_1', name: 'A (again)', currency: 'BDT', alreadyConnected: true },
          { providerAccountId: 'act_2', name: 'B' },
        ] },
        'p4',
      )
      expect(result.accounts.map((a) => a.providerAccountId)).toEqual(['act_1', 'act_2'])
      expect(result.accounts[0].alreadyConnected).toBe(true)
      expect(result.accounts[0].currency).toBe('BDT')
    })
    it('keeps a disconnected existing account selectable for re-enable', () => {
      const result = normalizePendingOAuth(
        { accounts: [
          { providerAccountId: 'act_9', name: 'Old', existingState: 'disconnected', canReEnable: true },
          { providerAccountId: 'act_8', name: 'Live', existingState: 'connected', alreadyConnected: true },
        ] },
        'p5',
      )
      expect(result.accounts[0].existingState).toBe('disconnected')
      expect(result.accounts[0].canReEnable).toBe(true)
      expect(result.accounts[0].alreadyConnected).toBe(false)
      expect(result.accounts[1].alreadyConnected).toBe(true)
      expect(result.accounts[1].canReEnable).toBe(false)
    })
  })

  describe('connectionState()', () => {
    const now = new Date('2026-12-09T00:00:00Z').getTime()
    it('connected without expiry or error', () => {
      expect(connectionState({ status: 'connected' }, now)).toBe('connected')
    })
    it('disconnected wins over expiry', () => {
      expect(connectionState({ status: 'disconnected', tokenExpiry: '2020-01-01' }, now)).toBe('disconnected')
    })
    it('expired and expiring-soon', () => {
      expect(connectionState({ status: 'connected', tokenExpiry: '2026-12-01' }, now)).toBe('expired')
      expect(connectionState({ status: 'connected', tokenExpiry: '2026-12-12' }, now)).toBe('expiring')
      expect(connectionState({ status: 'connected', tokenExpiry: '2027-06-01' }, now)).toBe('connected')
    })
    it('error when lastError set and token still valid', () => {
      expect(connectionState({ status: 'connected', lastError: 'boom' }, now)).toBe('error')
    })
  })

  describe('apiErrorMessage()', () => {
    it('reads Nest message string and array', () => {
      expect(apiErrorMessage({ response: { data: { message: 'Nope' } } }, 'fb')).toBe('Nope')
      expect(apiErrorMessage({ response: { data: { message: ['a', 'b'] } } }, 'fb')).toBe('a; b')
    })
    it('falls back otherwise', () => {
      expect(apiErrorMessage(new Error('x'), 'fb')).toBe('fb')
      expect(apiErrorMessage(null, 'fb')).toBe('fb')
    })
  })
  describe('remove semantics (Boss 2026-12-09)', () => {
    it('full delete only for brand-new ad account with no activity', () => {
      expect(canFullyDeleteAdAccount({ _count: { campaigns: 0 } })).toBe(true)
      expect(canFullyDeleteAdAccount({ _count: { campaigns: 3 } })).toBe(false)
      expect(canFullyDeleteAdAccount({ _count: { campaigns: 0 }, lastSyncAt: '2026-12-01' })).toBe(false)
      expect(canFullyDeleteAdAccount({ hasActivity: true, _count: { campaigns: 0 } })).toBe(false)
      expect(canFullyDeleteAdAccount({ canDelete: true, hasActivity: true })).toBe(true)
      expect(canFullyDeleteAdAccount({ canDelete: false })).toBe(false)
    })
    it('full delete only for brand-new connection with no activity', () => {
      expect(canFullyDeleteConnection({ _count: { adAccounts: 0 } })).toBe(true)
      expect(canFullyDeleteConnection({ _count: { adAccounts: 1 } })).toBe(false)
      expect(canFullyDeleteConnection({ _count: { adAccounts: 0 }, lastSyncAt: '2026-12-01' })).toBe(false)
      expect(canFullyDeleteConnection({ hasActivity: true })).toBe(false)
    })
    it('disconnected detection for hide-by-default lists', () => {
      expect(isDisconnectedAdAccount({ isActive: false, status: 'ACTIVE' })).toBe(true)
      expect(isDisconnectedAdAccount({ isActive: true, status: 'disconnected' })).toBe(true)
      expect(isDisconnectedAdAccount({ isActive: true, status: 'ACTIVE' })).toBe(false)
      expect(isDisconnectedConnection({ status: 'disconnected' })).toBe(true)
      expect(isDisconnectedConnection({ status: 'connected' })).toBe(false)
    })
    it('activity conflict = 409 or activity code/message', () => {
      expect(isActivityConflict({ response: { status: 409, data: {} } })).toBe(true)
      expect(isActivityConflict({ response: { status: 400, data: { code: 'HAS_ACTIVITY' } } })).toBe(true)
      expect(isActivityConflict({ response: { status: 500, data: { message: 'boom' } } })).toBe(false)
      expect(isActivityConflict(null)).toBe(false)
    })
  })

  describe('marketing access (admin-only, preset-grantable)', () => {
    it('admin and superadmin always have view + manage', () => {
      expect(canViewMarketing({ role: 'admin', permissions: [] })).toBe(true)
      expect(canManageMarketing({ role: 'superadmin', permissions: [] })).toBe(true)
    })
    it('employee needs preset-granted keys', () => {
      expect(canViewMarketing({ role: 'employee', permissions: [] })).toBe(false)
      expect(canViewMarketing({ role: 'employee', permissions: ['view_marketing'] })).toBe(true)
      expect(canManageMarketing({ role: 'employee', permissions: ['view_marketing'] })).toBe(false)
      expect(canViewMarketing({ role: 'employee', permissions: ['manage_marketing'] })).toBe(true)
      expect(canManageMarketing({ role: 'employee', permissions: ['manage_marketing'] })).toBe(true)
    })
    it('deny by default when user/permissions missing', () => {
      expect(canViewMarketing(null)).toBe(false)
      expect(canManageMarketing(undefined)).toBe(false)
      expect(canViewMarketing({ role: 'employee' })).toBe(false)
    })
  })

  describe('isCampaignRunning()', () => {
    it('only ACTIVE and not archived is running', () => {
      expect(isCampaignRunning({ status: 'ACTIVE', isArchived: false })).toBe(true)
      expect(isCampaignRunning({ status: 'PAUSED', isArchived: false })).toBe(false)
      expect(isCampaignRunning({ status: 'ACTIVE', isArchived: true })).toBe(false)
      expect(isCampaignRunning({ status: 'ARCHIVED', isArchived: true })).toBe(false)
    })
  })
})
