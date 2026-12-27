import { describe, expect, it } from 'vitest'
import { filterNavItems, EVERYTHING_FEATURE } from './sidebar-filter'
import { sidebarData } from './sidebar-data'
import type { NavItem } from '../types'

/*
 * Route-module imports (mon/users/presets, op/employees/presets) are tested in
 * a separate vitest Node-mode config (vitest.route.config.ts) because the
 * @/ alias required by those modules is not available in vitest-browser.
 * This file tests filterNavItems and sidebarData integration only.
 */

describe('filterNavItems', () => {
  /* ── Root-level items (flat links) ── */

  // `permissions` is supplied from the signed-in user. An item with no
  // `permissions` requirement is shown on its feature alone.
  const flatItems: NavItem[] = [
    { title: 'All Users', url: '/mon/users', feature: 'admin_users' },
    { title: 'Access Presets', url: '/mon/users/presets', feature: 'admin_access_presets' },
  ]
  const ownPermissions: string[] = []

  it('shows both when both features are present', () => {
    const result = filterNavItems(flatItems, ['admin_users', 'admin_access_presets'], ownPermissions)
    expect(result).toHaveLength(2)
  })

  it('shows only the item whose feature matches', () => {
    const result = filterNavItems(flatItems, ['admin_users'], ownPermissions)
    expect(result).toHaveLength(1)
    expect(result[0].title).toBe('All Users')
  })

  it('shows only the other item when its feature matches', () => {
    const result = filterNavItems(flatItems, ['admin_access_presets'], ownPermissions)
    expect(result).toHaveLength(1)
    expect(result[0].title).toBe('Access Presets')
  })

  it('shows nothing when no features match', () => {
    const result = filterNavItems(flatItems, [], ownPermissions)
    expect(result).toHaveLength(0)
  })

  it('allFeatures: Dispatch hidden when plan excludes admin_courier', () => {
    const operational = sidebarData.navGroups.find((g) => g.panel === 'operational')!
    const titles = (features: string[]) =>
      filterNavItems(operational.items, features, []).map((i) => i.title)
    expect(titles(['admin_dispatch'])).not.toContain('Dispatch')
    expect(titles(['admin_courier'])).not.toContain('Dispatch')
    expect(titles(['admin_dispatch', 'admin_courier'])).toContain('Dispatch')
  })

  it('shows everything with wildcard feature', () => {
    const result = filterNavItems(flatItems, [EVERYTHING_FEATURE], ownPermissions)
    expect(result).toHaveLength(2)
  })

  /* ── Collapsible parent items ── */

  const collapsibleItems: NavItem[] = [
    {
      title: 'User Management',
      items: [
        { title: 'All Users', url: '/mon/users', feature: 'admin_users' },
        { title: 'Access Presets', url: '/mon/users/presets', feature: 'admin_access_presets' },
      ],
    },
  ]

  it('collapsible parent without feature shows when child matches', () => {
    const result = filterNavItems(collapsibleItems, ['admin_users'], ownPermissions)
    expect(result).toHaveLength(1)
    expect(result[0].title).toBe('User Management')
    expect('items' in result[0] && result[0].items).toHaveLength(1)
    expect(('items' in result[0] && result[0].items?.[0])?.title).toBe('All Users')
  })

  it('collapsible parent without feature hides when no children match', () => {
    const result = filterNavItems(collapsibleItems, [], ownPermissions)
    expect(result).toHaveLength(0)
  })

  it('collapsible parent without feature shows all children when all features present', () => {
    const result = filterNavItems(collapsibleItems, [EVERYTHING_FEATURE], ownPermissions)
    expect(result).toHaveLength(1)
    expect('items' in result[0] && result[0].items).toHaveLength(2)
  })

  /* ── Feature-gated parent ── */

  const gatedCollapsible: NavItem[] = [
    {
      title: 'Employees',
      feature: 'admin_employees',
      items: [
        { title: 'All Employees', url: '/op/employees' },
        { title: 'Designations', url: '/op/employees/designations' },
      ],
    },
  ]

  it('collapsible parent with feature hides completely when feature missing', () => {
    const result = filterNavItems(gatedCollapsible, [], ownPermissions)
    expect(result).toHaveLength(0)
  })

  it('collapsible parent with feature shows when feature present', () => {
    const result = filterNavItems(gatedCollapsible, ['admin_employees'], ownPermissions)
    expect(result).toHaveLength(1)
  })

  /* ── Item without feature always shows ── */

  it('item without feature always passes through', () => {
    const result = filterNavItems([{ title: 'Dashboard', url: '/op/overview' }], [], ownPermissions)
    expect(result).toHaveLength(1)
  })

  /* ── Permission-gated items (HR panel) ── */

  const permissionItems: NavItem[] = [
    { title: 'HR Dashboard', url: '/hr/overview', feature: 'admin_hr', permissions: ['view_hr'] },
  ]

  it('permission-gated item hidden when permission missing', () => {
    const result = filterNavItems(permissionItems, ['admin_hr'], [])
    expect(result).toHaveLength(0)
  })

  it('permission-gated item hidden when feature missing even with permission', () => {
    const result = filterNavItems(permissionItems, [], ['view_hr'])
    expect(result).toHaveLength(0)
  })

  it('permission-gated item shows when feature + any permission present', () => {
    const result = filterNavItems(permissionItems, ['admin_hr'], ['some_other', 'view_hr'])
    expect(result).toHaveLength(1)
  })

  it('permission-gated collapsible parent hides entirely without permission', () => {
    const items: NavItem[] = [
      {
        title: 'Employees',
        feature: 'admin_employees',
        permissions: ['view_hr'],
        items: [{ title: 'All Employees', url: '/hr/employees' }],
      },
    ]
    const result = filterNavItems(items, ['admin_employees'], ['manage_employees'])
    expect(result).toHaveLength(0)
  })

  it('items without permissions still show without permission list', () => {
    const result = filterNavItems(flatItems, ['admin_users'], ownPermissions)
    expect(result).toHaveLength(1)
  })

  it('an omitted permission list is not treated as "holds every permission"', () => {
    // The command palette filters on features only. A permission-gated item must
    // not slip through that path just because no permission list was passed.
    const result = filterNavItems(permissionItems, ['admin_hr'])
    expect(result).toHaveLength(0)
  })

  /* ── Production sidebarData integration ── */

  const hrGroup = sidebarData.navGroups.find(g => g.panel === 'hr')!
  const monGroup = sidebarData.navGroups.find(g => g.panel === 'monitoring')!

  /** Access Presets now live under Employees in the HR panel. */
  const hrEmployees = hrGroup.items.find(
    (i): i is NavItem & { items: NavItem[] } =>
      'items' in i && i.items !== undefined && i.title === 'Employees',
  )!

  /** User administration moved to the Admin/monitoring panel. */
  const monUserMgmt = monGroup.items.find(
    (i): i is NavItem & { items: NavItem[] } =>
      'items' in i && i.items !== undefined && i.title === 'User Management',
  )!

  it('sidebarData HR > Employees shows Access Presets with the feature + manage_presets', () => {
    // The Employees parent is gated on admin_employees; Access Presets is a
    // child gated on admin_access_presets AND manage_presets. All must be
    // present for it to show.
    const result = filterNavItems(
      [hrEmployees],
      ['admin_employees', 'admin_access_presets'],
      ['view_hr', 'manage_presets'],
    )
    expect(result).toHaveLength(1)
    const items = 'items' in result[0] ? result[0].items : []
    expect(items.some(i => i.title === 'Access Presets')).toBe(true)
    expect(items.find(i => i.title === 'Access Presets')?.url).toBe('/hr/presets')
  })

  it('sidebarData HR > Employees hides Access Presets without admin_access_presets', () => {
    const result = filterNavItems([hrEmployees], ['admin_employees'], ['view_hr', 'manage_presets'])
    const items = 'items' in result[0] ? result[0].items : []
    expect(items.some(i => i.title === 'Access Presets')).toBe(false)
  })

  it('sidebarData HR > Employees hides Access Presets without manage_presets', () => {
    // Feature alone is not enough: the route guard requires manage_presets too,
    // so showing the link would only lead to a bounce off /hr/presets.
    const result = filterNavItems([hrEmployees], ['admin_employees', 'admin_access_presets'], ['view_hr'])
    const items = 'items' in result[0] ? result[0].items : []
    expect(items.some(i => i.title === 'Access Presets')).toBe(false)
  })

  it('sidebarData HR has no User Management group any more', () => {
    expect(
      hrGroup.items.some(
        (i) => 'items' in i && i.items !== undefined && i.title === 'User Management',
      ),
    ).toBe(false)
  })

  it('sidebarData monitoring > User Management shows All Users when admin_users', () => {
    // Preset supremacy 2026-10-24: the group is gated on view_users (not
    // view_hr), and All Users lives at /mon/users (HR no longer duplicates it).
    const result = filterNavItems([monUserMgmt], ['admin_users'], ['view_users'])
    expect(result).toHaveLength(1)
    expect(result[0].title).toBe('User Management')
    const items = 'items' in result[0] ? result[0].items : []
    expect(items).toHaveLength(2)
    expect(items[0].title).toBe('All Users')
    expect(items[0].url).toBe('/mon/users')
    expect(items[1].title).toBe('User Creation')
    expect(items[1].url).toBe('/mon/users/create')
  })

  it('sidebarData monitoring > User Management hides without view_hr permission', () => {
    // Holding the feature alone must not expose user administration: the
    // group is gated on BOTH the `admin_users` feature and the `view_hr`
    // permission (feature AND permission, per filterNavItems).
    const result = filterNavItems([monUserMgmt], ['admin_users'], [])
    expect(result).toHaveLength(0)
  })

  it('sidebarData monitoring > User Management hides with an unrelated permission', () => {
    const result = filterNavItems(
      [monUserMgmt],
      ['admin_users'],
      ['some_other_permission'],
    )
    expect(result).toHaveLength(0)
  })

  it('sidebarData monitoring > User Management hides without admin_users', () => {
    expect(filterNavItems([monUserMgmt], [], ['view_hr'])).toHaveLength(0)
  })

  it('sidebarData monitoring > User Management shows all children with wildcard', () => {
    // The `*` wildcard satisfies the FEATURE gate only — the permission gate
    // still applies, so `view_users` must be supplied here too.
    const result = filterNavItems([monUserMgmt], [EVERYTHING_FEATURE], ['view_users'])
    expect(result).toHaveLength(1)
    expect('items' in result[0] ? result[0].items : []).toHaveLength(2)
  })

  it('sidebarData monitoring > User Management is hidden by wildcard without view_users', () => {
    expect(filterNavItems([monUserMgmt], [EVERYTHING_FEATURE], [])).toHaveLength(0)
  })

  it('sidebarData hr top-level items filter without crashing on production data', () => {
    // User admin moved out of HR, so admin_users alone no longer surfaces an
    // HR entry — gate on the features HR still owns.
    const result = filterNavItems(hrGroup.items, ['admin_employees'], ['view_hr'])
    expect(result.length).toBeGreaterThanOrEqual(1)
  })

  it('sidebarData monitoring top-level items filter without crashing on production data', () => {
    const result = filterNavItems(monGroup.items, ['admin_users'], ['view_hr'])
    expect(result.length).toBeGreaterThanOrEqual(1)
  })

  /* ── Monitoring Dashboard & Analytics consolidation ── */

  const opGroup = sidebarData.navGroups.find(g => g.panel === 'operational')!
  const monitoringGroup = sidebarData.navGroups.find(g => g.panel === 'monitoring')!

  it('operational panel has no Business Analytics group', () => {
    expect(opGroup.items.some(i => i.title === 'Business Analytics')).toBe(false)
  })

  it('no sidebar url points at legacy /op/analytics', () => {
    const urls: string[] = []
    for (const g of sidebarData.navGroups) {
      for (const item of g.items) {
        if ('url' in item && item.url) urls.push(item.url as string)
        if ('items' in item && item.items) {
          for (const sub of item.items) {
            if (sub.url) urls.push(sub.url as string)
          }
        }
      }
    }
    expect(urls.filter(u => u.startsWith('/op/analytics'))).toEqual([])
  })

  it('monitoring panel has no duplicate group title above Dashboard', () => {
    expect(monitoringGroup.title).toBe('')
  })

  it('monitoring panel keeps Dashboard entry first', () => {
    expect(monitoringGroup.items[0].title).toBe('Dashboard')
    expect('url' in monitoringGroup.items[0] && monitoringGroup.items[0].url).toBe('/mon/overview')
  })

  it('monitoring Analytics entry is canonical-named with 8 children', () => {
    const analytics = monitoringGroup.items.find(i => i.title === 'Analytics')!
    expect(analytics).toBeDefined()
    expect('items' in analytics && analytics.items).toHaveLength(8)
    const urls = ('items' in analytics && analytics.items ? analytics.items : []).map(s => s.url)
    expect(urls).toEqual([
      '/mon/analytics',
      '/mon/analytics/sales',
      '/mon/analytics/products',
      '/mon/analytics/customers',
      '/mon/analytics/marketing',
      '/mon/analytics/inventory',
      '/mon/analytics/expenses',
      '/mon/analytics/help',
    ])
  })

  it('monitoring Analytics gate preserves admin_analytics with no child permissions', () => {
    const analytics = monitoringGroup.items.find(i => i.title === 'Analytics')!
    expect(analytics.feature).toBe('admin_analytics')
    expect(analytics.permissions).toBeUndefined()
    const children = 'items' in analytics && analytics.items ? analytics.items : []
    for (const child of children) {
      expect(child.permissions).toBeUndefined()
    }
  })

  it('monitoring Analytics shows all children when admin_analytics present', () => {
    const analytics = monitoringGroup.items.find(i => i.title === 'Analytics')!
    const result = filterNavItems([analytics], ['admin_analytics'], ownPermissions)
    expect(result).toHaveLength(1)
    expect('items' in result[0] && result[0].items).toHaveLength(8)
  })

  it('monitoring Analytics hides completely without admin_analytics', () => {
    const analytics = monitoringGroup.items.find(i => i.title === 'Analytics')!
    expect(filterNavItems([analytics], [], ownPermissions)).toHaveLength(0)
  })

  it('Orders hides plan-excluded Incomplete Leads + Reviews, shows them when entitled', () => {
    // Audit 2026-12-26: plan-excluded pages sat in nav while their
    // routes/pages self-gated. Nav must match (absent = hidden).
    const orders = opGroup.items.find(i => i.title === 'Orders')!
    const titles = (features: string[]) => {
      const r = filterNavItems([orders], features, ownPermissions)
      return r.length && 'items' in r[0] ? r[0].items.map(i => i.title) : []
    }
    expect(titles(['admin_orders'])).toEqual(['All Orders', 'Returns', 'Exchanges'])
    expect(titles(['admin_orders', 'admin_incomplete_orders'])).toContain('Incomplete Leads')
    expect(titles(['admin_orders', 'admin_incomplete_orders'])).not.toContain('Reviews')
    expect(titles(['admin_orders', 'storefront_reviews'])).toContain('Reviews')
    expect(titles(['admin_orders', 'storefront_reviews'])).not.toContain('Incomplete Leads')
    expect(titles([EVERYTHING_FEATURE])).toEqual(
      expect.arrayContaining(['Incomplete Leads', 'Reviews']),
    )
  })

  it('monitoring Billing & Plan shows only with a billing permission', () => {
    const billing = monitoringGroup.items.find(i => i.title === 'Billing & Plan')!
    expect(billing).toBeDefined()
    expect('url' in billing && billing.url).toBe('/mon/subscription')
    expect(billing.permissions).toEqual(['view_billing', 'manage_billing'])
    expect(filterNavItems([billing], [], ['view_billing'])).toHaveLength(1)
    expect(filterNavItems([billing], [], ['manage_billing'])).toHaveLength(1)
    expect(filterNavItems([billing], [], ['view_orders'])).toHaveLength(0)
    expect(filterNavItems([billing], [EVERYTHING_FEATURE], [])).toHaveLength(0)
  })
})

describe('permission gating (journal, preset supremacy 2026-10-24)', () => {
  const accountingGroup: NavItem[] = [
    {
      title: 'Accounting',
      feature: 'admin_accounting',
      items: [
        { title: 'Chart of Accounts', url: '/op/accounting' },
        { title: 'Journal Entries', url: '/op/accounting/journal-entries', permissions: ['view_accounting'] },
        { title: 'Reports', url: '/op/accounting/reports' },
      ],
    },
  ]

  it('a holder of view_accounting sees Journal Entries; the other children are unaffected', () => {
    const result = filterNavItems(accountingGroup, ['admin_accounting'], ['view_accounting'])
    expect(result).toHaveLength(1)
    expect('items' in result[0] && result[0].items).toHaveLength(3)
  })

  it('a preset-granted employee WITH view_accounting sees Journal Entries (preset supremacy: no role gate may hide it)', () => {
    // The old role gate hid this from every employee even when their preset
    // granted view_accounting. Under preset supremacy the permission decides.
    const result = filterNavItems(accountingGroup, ['admin_accounting'], ['view_accounting'])
    const titles = ('items' in result[0] && result[0].items ? result[0].items : []).map(i => i.title)
    expect(titles).toContain('Journal Entries')
  })

  it('without view_accounting, Journal Entries hides but Chart of Accounts + Reports stay', () => {
    const result = filterNavItems(accountingGroup, ['admin_accounting'], [])
    expect(result).toHaveLength(1)
    const titles = ('items' in result[0] && result[0].items ? result[0].items : []).map(i => i.title)
    expect(titles).toEqual(['Chart of Accounts', 'Reports'])
  })

  it('live sidebar data gates Journal Entries on view_accounting, not on a role', () => {
    const accounting = sidebarData.navGroups
      .flatMap(g => g.items)
      .find(i => i.title === 'Accounting')!
    const journal = 'items' in accounting && accounting.items
      ? accounting.items.find(i => i.title === 'Journal Entries')
      : undefined
    expect(journal?.permissions).toEqual(['view_accounting'])
    expect('roles' in (journal ?? {})).toBe(false)
  })

  /* ── Phase 9 central-commerce: Sales Channels + Store Availability ── */

  const opGroup = sidebarData.navGroups.find(g => g.panel === 'operational')!
  const salesChannels = opGroup.items.find(
    (i): i is NavItem & { items: NavItem[] } =>
      'items' in i && i.items !== undefined && i.title === 'Sales Channels',
  )!
  const productsGroup = opGroup.items.find(
    (i): i is NavItem & { items: NavItem[] } =>
      'items' in i && i.items !== undefined && i.title === 'Products',
  )!

  it('sidebarData has Sales Channels gated on admin_stores with Overview/Website/POS/Messaging/Phone', () => {
    expect(salesChannels).toBeDefined()
    expect(salesChannels.feature).toBeUndefined()
    const urls = salesChannels.items.map(i => i.url)
    expect(urls).toEqual(['/op/channels', '/op/channels/website', '/op/channels/pos', '/op/channels/messaging', '/op/channels/phone'])
    const titles = salesChannels.items.map(i => i.title)
    expect(titles).toEqual(['Overview', 'EcoMate Website', 'Point of Sale', 'Messaging', 'Phone Call'])
  })

  it('sidebarData has Landing Pages as its own item outside Sales Channels', () => {
    const landing = opGroup.items.find(i => i.title === 'Landing Pages')
    expect(landing).toBeDefined()
    expect(landing?.url).toBe('/op/landing-pages')
    expect(landing?.feature).toBe('admin_landing_pages')
    expect(salesChannels.items.map(i => i.title)).not.toContain('Landing Pages')
  })

  it('sidebarData keeps Overview/Phone Call without admin_stores (built-in channels)', () => {
    const result = filterNavItems([salesChannels], ['admin_products', 'admin_orders'], [])
    expect(result).toHaveLength(1)
    expect('items' in result[0] && result[0].items.map(i => i.title)).toEqual(['Overview', 'Phone Call'])
  })

  it('EcoMate Website shows with internal storefront only, external only, hidden with neither', () => {
    const titles = (features: string[]) => {
      const r = filterNavItems([salesChannels], features, [])
      return r.length && 'items' in r[0] ? r[0].items.map(i => i.title) : []
    }
    expect(titles(['storefront'])).toContain('EcoMate Website')
    expect(titles(['admin_stores'])).toContain('EcoMate Website')
    expect(titles(['admin_products'])).not.toContain('EcoMate Website')
  })

  it('sidebarData shows Sales Channels with admin_stores', () => {
    const result = filterNavItems([salesChannels], ['admin_stores','admin_landing_pages'], [])
    expect(result).toHaveLength(1)
    expect('items' in result[0] && result[0].items).toHaveLength(3)
  })

  it('sidebarData Products hides Store Availability without admin_stores', () => {
    const result = filterNavItems([productsGroup], ['admin_products'], [])
    const titles = ('items' in result[0] && result[0].items ? result[0].items : []).map(i => i.title)
    expect(titles).not.toContain('Store Availability')
  })

  it('sidebarData Products shows Store Availability with admin_stores', () => {
    const result = filterNavItems([productsGroup], ['admin_products', 'admin_stores'], [])
    const titles = ('items' in result[0] && result[0].items ? result[0].items : []).map(i => i.title)
    expect(titles).toContain('Store Availability')
    const item = ('items' in result[0] && result[0].items
      ? result[0].items.find(i => i.title === 'Store Availability')
      : undefined)
    expect(item?.url).toBe('/op/products/store-availability')
  })
})

describe('sidebar restructure (sections, nothing lost)', () => {
  const sectionsOf = (panel: string) => {
    const group = sidebarData.navGroups.find(g => g.panel === panel)!
    return [...new Set(group.items.map(i => i.section).filter(Boolean))]
  }
  const sectionOf = (panel: string, title: string) =>
    sidebarData.navGroups
      .find(g => g.panel === panel)!
      .items.find(i => i.title === title)?.section

  it('operational sections are Sell/Money/Catalog/Stock & Purchasing/Channels/Growth/Tools', () => {
    expect(sectionsOf('operational')).toEqual([
      'Sell', 'Money', 'Catalog', 'Stock & Purchasing', 'Channels', 'Growth', 'Tools',
    ])
  })

  it('hr sections are People/Payroll/Time/System with Dashboard unsectioned', () => {
    expect(sectionsOf('hr')).toEqual(['People', 'Payroll', 'Time', 'System'])
    expect(sectionOf('hr', 'Dashboard')).toBeUndefined()
  })

  it('monitoring sections are Insights/Access & Security/Content/System', () => {
    expect(sectionsOf('monitoring')).toEqual([
      'Insights', 'Access & Security', 'Content', 'System',
    ])
  })

  it('order money and finance share Money; channels and landing are separate', () => {
    for (const title of ['Payments', 'Refunds', 'Courier Settlement', 'Expenses', 'Accounting']) {
      expect(sectionOf('operational', title)).toBe('Money')
    }
    expect(sectionOf('operational', 'Sales Channels')).toBe('Channels')
    expect(sectionOf('operational', 'Landing Pages')).toBe('Growth')
    expect(sectionOf('operational', 'Products')).toBe('Catalog')
    expect(sectionOf('operational', 'Inventory')).toBe('Stock & Purchasing')
    expect(sectionOf('operational', 'Suppliers')).toBe('Stock & Purchasing')
    expect(sectionOf('operational', 'Purchase Orders')).toBe('Stock & Purchasing')
  })

  it('every leaf route survives exactly once (100 internal + POS Terminal external)', () => {
    const urls: string[] = []
    for (const g of sidebarData.navGroups) {
      for (const item of g.items) {
        if ('url' in item && item.url) urls.push(item.url as string)
        if ('items' in item && item.items) {
          for (const sub of item.items) if (sub.url) urls.push(sub.url as string)
        }
      }
    }
    const internal = urls.filter(u => u.startsWith('/'))
    // 98 pre-Inbox leaves + the single Unified Inbox sidebar route
    // + the Activity Logs leaf (monitoring, Access & Security)
    // - the removed Support Enquiries leaf (Boss 2026-12-16: Unified
    // Inbox replaces it, storefront contact form removed too).
    // Channels/saved/auto/analytics moved under the settings gear;
    // their routes stay deep-linkable but are not sidebar leaves.
    // +1: Billing & Plan leaf (/mon/subscription, permission-gated).
    expect(internal).toHaveLength(100)
    expect(new Set(internal).size).toBe(100)
    expect(internal.filter(u => u === '/mon/subscription')).toHaveLength(1)
    expect(internal.filter(u => u === '/inbox')).toHaveLength(1)
    expect(internal.filter(u => u === '/mon/activity-logs')).toHaveLength(1)
    for (const url of [
      '/inbox/channels',
      '/inbox/saved-replies',
      '/inbox/auto-replies',
      '/inbox/performance',
    ]) {
      expect(internal).not.toContain(url)
    }
    expect(urls.filter(u => !u.startsWith('/'))).toHaveLength(1)
  })

  it('footer keeps Settings + both Help Centers, panel-scoped', () => {
    const footer = sidebarData.navGroups.find(g => g.title === 'Secondary')!
    expect(footer.items.map(i => [i.title, i.url, i.panel])).toEqual([
      ['Settings', '/mon/settings/general', 'monitoring'],
      ['Help Center', '/op/help-center', 'operational'],
      ['Help Center', '/mon/help-center', 'monitoring'],
    ])
  })
})
