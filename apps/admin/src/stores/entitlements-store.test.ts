import { beforeEach, describe, expect, it } from 'vitest'
import {
  entitlementsCacheKey,
  useEntitlementsStore,
} from './entitlements-store'

describe('entitlements store tenant scoping', () => {
  beforeEach(() => {
    localStorage.clear()
    useEntitlementsStore.setState({
      features: [],
      previousFeatures: [],
      tenantId: null,
      accessState: null,
      loaded: false,
    })
  })

  it('persists under a per-host scoped key with the tenant id', () => {
    useEntitlementsStore.getState().setFeatures(['admin_orders'], 'tenant-a')

    const raw = localStorage.getItem(entitlementsCacheKey())
    expect(raw).toBeTruthy()
    expect(JSON.parse(raw as string)).toEqual({
      tenantId: 'tenant-a',
      features: ['admin_orders'],
      accessState: null,
    })
    // Legacy unscoped keys are never written.
    expect(localStorage.getItem('ecomate_entitlements')).toBeNull()
    expect(localStorage.getItem('eco_mate_features')).toBeNull()
  })

  it('does not diff against another tenant\'s feature list', () => {
    useEntitlementsStore
      .getState()
      .setFeatures(['admin_orders', 'admin_hr'], 'tenant-a')
    const { added, removed } = useEntitlementsStore
      .getState()
      .setFeatures(['admin_orders'], 'tenant-b')

    expect(added).toEqual([])
    expect(removed).toEqual([])
    expect(useEntitlementsStore.getState().tenantId).toBe('tenant-b')
    expect(useEntitlementsStore.getState().hasFeature('admin_hr')).toBe(false)
  })

  it('diffs within the same tenant', () => {
    useEntitlementsStore.getState().setFeatures(['admin_orders'], 'tenant-a')
    const { added, removed } = useEntitlementsStore
      .getState()
      .setFeatures(['admin_orders', 'admin_hr'], 'tenant-a')

    expect(added).toEqual(['admin_hr'])
    expect(removed).toEqual([])
  })

  it('clearEntitlements drops state and the persisted cache', () => {
    useEntitlementsStore.getState().setFeatures(['*'], 'tenant-a')
    expect(useEntitlementsStore.getState().hasFeature('anything')).toBe(true)

    useEntitlementsStore.getState().clearEntitlements()

    expect(useEntitlementsStore.getState().features).toEqual([])
    expect(useEntitlementsStore.getState().tenantId).toBeNull()
    expect(useEntitlementsStore.getState().accessState).toBeNull()
    expect(useEntitlementsStore.getState().loaded).toBe(false)
    expect(localStorage.getItem(entitlementsCacheKey())).toBeNull()
  })

  it('rebuilds hasFeature identity on every feature change (subscriber re-render)', () => {
    // Surfaces subscribe via (s) => s.hasFeature; a stable identity
    // never re-rendered them when entitlements landed after mount.
    const before = useEntitlementsStore.getState().hasFeature
    useEntitlementsStore.getState().setFeatures(['courier_steadfast'], 'tenant-a')
    const after = useEntitlementsStore.getState().hasFeature
    expect(after).not.toBe(before)
    expect(after('courier_steadfast')).toBe(true)
    expect(after('courier_pathao')).toBe(false)

    useEntitlementsStore.getState().clearEntitlements()
    const cleared = useEntitlementsStore.getState().hasFeature
    expect(cleared).not.toBe(after)
    expect(cleared('courier_steadfast')).toBe(false)
  })

  it('caches accessState in the tenant-scoped envelope', () => {
    useEntitlementsStore
      .getState()
      .setFeatures(['admin_orders'], 'tenant-a', 'payment_pending')
    expect(useEntitlementsStore.getState().accessState).toBe('payment_pending')
    const raw = localStorage.getItem(entitlementsCacheKey())
    expect(JSON.parse(raw as string).accessState).toBe('payment_pending')
  })

  it('never carries payment-pending across a tenant switch', () => {
    useEntitlementsStore
      .getState()
      .setFeatures(['admin_orders'], 'tenant-a', 'payment_pending')
    // Switch with no fresh state: unknown, not the previous gate.
    useEntitlementsStore.getState().setFeatures(['admin_orders'], 'tenant-b')
    expect(useEntitlementsStore.getState().accessState).toBeNull()
    // Approval for the same tenant lifts it at once.
    useEntitlementsStore
      .getState()
      .setFeatures(['admin_orders'], 'tenant-b', 'payment_pending')
    useEntitlementsStore
      .getState()
      .setFeatures(['admin_orders'], 'tenant-b', 'full')
    expect(useEntitlementsStore.getState().accessState).toBe('full')
  })
})
