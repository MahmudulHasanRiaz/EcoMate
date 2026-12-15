import { describe, expect, it } from 'vitest'
import { defaultPanelRoute } from './default-panel'

describe('defaultPanelRoute (Boss 2026-12-15: Owner/Admin default Monitoring)', () => {
  it('lands Owner (superadmin) in Monitoring when the plan has a Monitoring feature', () => {
    expect(defaultPanelRoute('superadmin', ['admin_analytics'], true)).toBe('/mon/overview')
    expect(defaultPanelRoute('superadmin', ['admin_settings'], true)).toBe('/mon/overview')
    expect(defaultPanelRoute('superadmin', ['*'], true)).toBe('/mon/overview')
  })

  it('lands Admin in Monitoring', () => {
    expect(defaultPanelRoute('admin', ['admin_users', 'admin_orders'], true)).toBe('/mon/overview')
  })

  it('lands Owner/Admin in Operational when the plan has no Monitoring feature', () => {
    expect(defaultPanelRoute('superadmin', ['admin_orders', 'admin_products'], true)).toBe('/op/overview')
    expect(defaultPanelRoute('admin', [], true)).toBe('/op/overview')
  })

  it('waits instead of guessing while entitlements have not loaded (cold cache)', () => {
    expect(defaultPanelRoute('superadmin', [], false)).toBeNull()
    expect(defaultPanelRoute('admin', ['admin_orders'], false)).toBeNull()
  })

  it('decides immediately from a cached Monitoring feature before loaded', () => {
    expect(defaultPanelRoute('superadmin', ['admin_analytics'], false)).toBe('/mon/overview')
  })

  it('lands every other role in Operational regardless of plan', () => {
    for (const role of ['employee', 'cashier', 'manager']) {
      expect(defaultPanelRoute(role, ['*'], true)).toBe('/op/overview')
      expect(defaultPanelRoute(role, [], false)).toBe('/op/overview')
    }
  })

  it('keeps packing_assistant in the packing workspace', () => {
    expect(defaultPanelRoute('packing_assistant', ['*'], true)).toBe('/op/packing')
  })

  it('waits while the tenant profile (role) has not loaded', () => {
    expect(defaultPanelRoute(null, ['*'], true)).toBeNull()
    expect(defaultPanelRoute(undefined, [], false)).toBeNull()
  })
})
