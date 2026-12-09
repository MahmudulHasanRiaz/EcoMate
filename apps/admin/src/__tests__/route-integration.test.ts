import { describe, expect, it, beforeEach } from 'vitest'
import { Route as MonPresetsRoute } from '../routes/_authenticated/mon/users/presets'
import { Route as OpEmployeesPresetsRoute } from '../routes/_authenticated/op/employees/presets'
import { Route as HrPresetsRoute } from '../routes/_authenticated/hr/presets'
import AccessPresetsPage from '../features/access-presets'
import { Route as OpAnalyticsOverviewRoute } from '../routes/_authenticated/op/analytics/overview'
import { Route as OpAnalyticsSalesRoute } from '../routes/_authenticated/op/analytics/sales'
import { Route as OpAnalyticsProductsRoute } from '../routes/_authenticated/op/analytics/products'
import { Route as OpAnalyticsProductsIdRoute } from '../routes/_authenticated/op/analytics/products.$id'
import { Route as OpAnalyticsCustomersRoute } from '../routes/_authenticated/op/analytics/customers'
import { Route as OpAnalyticsMarketingRoute } from '../routes/_authenticated/op/analytics/marketing'
import { Route as OpAnalyticsInventoryRoute } from '../routes/_authenticated/op/analytics/inventory'
import { Route as OpAnalyticsExpensesRoute } from '../routes/_authenticated/op/analytics/expenses'
import { Route as MonAnalyticsLandingRoute } from '../routes/_authenticated/mon/analytics/index'
import BusinessOverview from '../features/business-analytics'
import { Route as MonAnalyticsProductsRoute } from '../routes/_authenticated/mon/analytics/products/index'
import { Route as MonAnalyticsProductsIdRoute } from '../routes/_authenticated/mon/analytics/products/$id'
import ProductAnalytics from '../features/business-analytics/products'
import ProductAnalyticsDetail from '../features/business-analytics/product-detail'
import { isRedirect } from '@tanstack/react-router'
import { useAuthStore } from '@/stores/auth-store'
import { Route as OpChannelsRoute } from '../routes/_authenticated/op/channels/index'
import { Route as OpChannelsStoresRoute } from '../routes/_authenticated/op/channels/stores/index'
import { Route as OpChannelsStoresIdRoute } from '../routes/_authenticated/op/channels/stores/$id/index'
import { Route as OpChannelsStoresIdImportRoute } from '../routes/_authenticated/op/channels/stores/$id/import'
import { Route as OpChannelsStoresNewRoute } from '../routes/_authenticated/op/channels/stores/new/index'
import { Route as OpChannelsSyncCenterRoute } from '../routes/_authenticated/op/channels/sync-center'
import { Route as OpProductsStoreAvailabilityRoute } from '../routes/_authenticated/op/products/store-availability'
import { Route as MonSettingsStoreAvailabilityRoute } from '../routes/_authenticated/mon/settings/store-availability/index'
import {
  ChannelsOverview,
  ChannelsStores,
  ChannelStoreDetail,
  ChannelStoreImport,
  StoreConnectPage,
} from '../features/channels'
import { SyncCenter } from '../features/channels/sync-center'
import { ProductAvailability } from '../features/channels/product-availability'
import { AvailabilityRules } from '../features/channels/availability-rules'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { Route as MonHelpCenterRoute } from '../routes/_authenticated/mon/help-center/index'
import { HelpCenterPage } from '../features/help-center'

function signInAs(user: { role: string; permissions: string[] } | null) {
  useAuthStore.setState((s) => ({
    ...s,
    auth: {
      ...s.auth,
      user: user
        ? { id: 'u1', email: 'admin@ecomate.com', ...user }
        : null,
    },
  }))
}

function expectRedirect(fn: ((ctx: any) => unknown) | undefined) {
  expect(fn).toBeDefined()
  try {
    fn!({} as any)
    expect.unreachable('should have thrown')
  } catch (e) {
    expect(isRedirect(e)).toBe(true)
  }
}

function redirectOptions(fn: ((ctx: any) => unknown) | undefined, ctx: any = {}) {
  expect(fn).toBeDefined()
  try {
    fn!({ ...({} as any), ...ctx })
    expect.unreachable('should have thrown')
  } catch (e) {
    expect(isRedirect(e)).toBe(true)
    return (e as unknown as { options: { to?: string; search?: unknown; params?: unknown } }).options
  }
  throw new Error('unreachable')
}

describe('Access Preset Route Integration', () => {
  beforeEach(() => signInAs(null))

  it('hr/presets route uses AccessPresetsPage component', () => {
    expect(HrPresetsRoute.options.component).toBe(AccessPresetsPage)
  })

  it.each([
    ['legacy mon/users/presets route', MonPresetsRoute],
    ['legacy op/employees/presets route', OpEmployeesPresetsRoute],
  ])('%s beforeLoad redirects to /hr/presets', (_label, route) => {
    expectRedirect(route.options.beforeLoad)
  })

  /*
   * Hiding the sidebar link is not access control: without a beforeLoad guard a
   * user who typed /hr/presets got the full editor, and the first thing the
   * backend would refuse is the save.
   */
  it('hr/presets redirects a signed-out visitor', () => {
    expectRedirect(HrPresetsRoute.options.beforeLoad)
  })

  it('hr/presets redirects a non-admin role', () => {
    signInAs({ role: 'employee', permissions: ['manage_presets'] })
    expectRedirect(HrPresetsRoute.options.beforeLoad)
  })

  it('hr/presets redirects an admin without manage_presets', () => {
    signInAs({ role: 'admin', permissions: ['view_hr'] })
    expectRedirect(HrPresetsRoute.options.beforeLoad)
  })

  it('hr/presets redirects an admin whose permission list is missing', () => {
    signInAs({ role: 'superadmin', permissions: undefined as unknown as string[] })
    expectRedirect(HrPresetsRoute.options.beforeLoad)
  })

  it('hr/presets lets a superadmin holding manage_presets through', () => {
    signInAs({ role: 'superadmin', permissions: ['view_hr', 'manage_presets'] })
    expect(HrPresetsRoute.options.beforeLoad!({} as any)).toBeUndefined()
  })
})

describe('Analytics consolidation redirects (/op/analytics/* → /mon/analytics/*)', () => {
  it('Business Overview renders directly at /mon/analytics (no intermediate page)', () => {
    expect(MonAnalyticsLandingRoute.options.component).toBe(BusinessOverview)
  })
  it.each([
    ['overview → Business Overview landing', OpAnalyticsOverviewRoute, {}, { to: '/mon/analytics' }],
    ['sales → Sales & Orders', OpAnalyticsSalesRoute, {}, { to: '/mon/analytics/sales' }],
    ['products → Products', OpAnalyticsProductsRoute, {}, { to: '/mon/analytics/products' }],
    ['products/$id → product detail (params preserved)', OpAnalyticsProductsIdRoute, { params: { id: 'p1' } }, { to: '/mon/analytics/products/$id', params: { id: 'p1' } }],
    ['customers → Customers', OpAnalyticsCustomersRoute, {}, { to: '/mon/analytics/customers' }],
    ['marketing → Marketing', OpAnalyticsMarketingRoute, {}, { to: '/mon/analytics/marketing' }],
    ['inventory → Inventory (search preserved)', OpAnalyticsInventoryRoute, { search: { view: 'ledger', productId: 'p1' } }, { to: '/mon/analytics/inventory', search: { view: 'ledger', productId: 'p1' } }],
    ['expenses → Expenses (search preserved)', OpAnalyticsExpensesRoute, { search: { view: 'list', categoryId: 'c1' } }, { to: '/mon/analytics/expenses', search: { view: 'list', categoryId: 'c1' } }],
  ])('%s', (_label, route, ctx, expected) => {
    const options = redirectOptions(route.options.beforeLoad, ctx)
    expect(options.to).toBe(expected.to)
    if (expected.params !== undefined) expect(options.params).toEqual(expected.params)
    if (expected.search !== undefined) expect(options.search).toEqual(expected.search)
  })
})

describe('Product analytics detail route (nested-outlet regression)', () => {
  // TanStack file routing nests `products.$id.tsx` under `products.tsx`, and the
  // list parent renders no <Outlet/>, so the detail child was silently dropped:
  // `/mon/analytics/products/:id` rendered the PRODUCTS LIST. The established
  // repo pattern (op/products, op/orders) is sibling routes via
  // `products/index.tsx` + `products/$id.tsx`. These imports pin that convention:
  // re-nesting the files deletes these modules and fails this suite.
  it('list route renders the products LIST', () => {
    expect(MonAnalyticsProductsRoute.options.component).toBe(ProductAnalytics)
  })

  it('detail route renders the product DETAIL, not the list', () => {
    expect(MonAnalyticsProductsIdRoute.options.component).toBe(ProductAnalyticsDetail)
  })

  it('detail and list routes never resolve to the same component (detail URL must not render the list)', () => {
    // The reported symptom: `/mon/analytics/products/:id` rendered the LIST.
    // Distinct sibling route modules with distinct components pin the fix.
    // (Drill-href shape `/mon/analytics/products/${id}` is pinned by
    // products.test.tsx; detail rendering by product-detail.test.tsx.)
    expect(MonAnalyticsProductsIdRoute.options.component).not.toBe(MonAnalyticsProductsRoute.options.component)
  })
})

describe('Phase 9 central-commerce routes (channels UI)', () => {
  // Upstream has NO beforeLoad gating on these routes — the SaaS port adds
  // it. Hiding the sidebar link is not access control: without the guard
  // a tenant who typed the URL would reach the page and only hit the
  // backend 403 on the first API call.
  function setEntitlements(features: string[]) {
    useEntitlementsStore.setState({ features, previousFeatures: features, loaded: true })
  }

  beforeEach(() => setEntitlements([]))

  const storeRoutes = [
    ['channels overview', OpChannelsRoute, ChannelsOverview, 'admin_stores'],
    ['channels stores list', OpChannelsStoresRoute, ChannelsStores, 'admin_stores'],
    ['channels store detail', OpChannelsStoresIdRoute, ChannelStoreDetail, 'admin_stores'],
    ['channels store import', OpChannelsStoresIdImportRoute, ChannelStoreImport, 'admin_stores'],
    ['channels store connect', OpChannelsStoresNewRoute, StoreConnectPage, 'admin_stores'],
    ['product store availability', OpProductsStoreAvailabilityRoute, ProductAvailability, 'admin_stores'],
    ['settings store availability rules', MonSettingsStoreAvailabilityRoute, AvailabilityRules, 'admin_stores'],
  ] as const

  it.each(storeRoutes)('%s renders its component', (_label, route, component) => {
    expect(route.options.component).toBe(component)
  })

  it.each(storeRoutes)('%s beforeLoad redirects without admin_stores', (_label, route) => {
    setEntitlements(['admin_products', 'admin_orders'])
    const options = redirectOptions(route.options.beforeLoad)
    expect(options.to).toBe('/feature-unavailable')
    expect(options.search).toEqual({ feature: 'admin_stores' })
  })

  it.each(storeRoutes)('%s beforeLoad lets an entitled tenant through', (_label, route) => {
    setEntitlements(['admin_stores'])
    expect(route.options.beforeLoad!({} as any)).toBeUndefined()
  })

  it('store import renders the wizard, never the store detail (nested-outlet regression)', () => {
    // $id/import.tsx sits beside $id/index.tsx under the $id/route.tsx
    // layout (which renders only <Outlet/>). If import were nested under
    // the detail route instead, ChannelStoreDetail — which renders no
    // <Outlet/> — would swallow the wizard and the URL would show the
    // store detail. Distinct sibling modules with distinct components pin
    // the fix; the layout file documents the trap.
    expect(OpChannelsStoresIdImportRoute.options.component).toBe(ChannelStoreImport)
    expect(OpChannelsStoresIdImportRoute.options.component).not.toBe(ChannelStoreDetail)
  })

  it('sync-center renders SyncCenter', () => {
    expect(OpChannelsSyncCenterRoute.options.component).toBe(SyncCenter)
  })

  it('sync-center beforeLoad redirects without admin_sync_center', () => {
    setEntitlements(['admin_products', 'admin_orders'])
    const options = redirectOptions(OpChannelsSyncCenterRoute.options.beforeLoad)
    expect(options.to).toBe('/feature-unavailable')
    expect(options.search).toEqual({ feature: 'admin_sync_center' })
  })

  it('sync-center beforeLoad redirects with admin_stores alone (its own key)', () => {
    // admin_sync_center is a separate key — holding admin_stores does not
    // open the Sync Center.
    setEntitlements(['admin_stores'])
    const options = redirectOptions(OpChannelsSyncCenterRoute.options.beforeLoad)
    expect(options.to).toBe('/feature-unavailable')
    expect(options.search).toEqual({ feature: 'admin_sync_center' })
  })

  it('sync-center beforeLoad lets a tenant with admin_sync_center through', () => {
    setEntitlements(['admin_stores', 'admin_sync_center'])
    expect(OpChannelsSyncCenterRoute.options.beforeLoad!({} as any)).toBeUndefined()
  })
})

describe('Monitoring help center route', () => {
  it('renders HelpCenterPage, not the placeholder stub', () => {
    expect(MonHelpCenterRoute.options.component).toBe(HelpCenterPage)
  })
})
