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

  it('Orders hides plan-excluded Incomplete Leads; Reviews lives in Admin Growth with its gate', () => {
    // Audit 2026-12-26: plan-excluded pages sat in nav while their
    // routes/pages self-gated. Nav must match (absent = hidden).
    // Workspace mapping 2026-12-30: Reviews moved Orders -> Admin Growth,
    // keeping the exact storefront_reviews feature gate.
    const orders = opGroup.items.find(i => i.title === 'Orders')!
    const titles = (features: string[]) => {
      const r = filterNavItems([orders], features, ownPermissions)
      return r.length && 'items' in r[0] ? r[0].items.map(i => i.title) : []
    }
    expect(titles(['admin_orders'])).toEqual(['All Orders', 'Returns', 'Exchanges'])
    expect(titles(['admin_orders', 'admin_incomplete_orders'])).toContain('Incomplete Leads')
    expect(titles([EVERYTHING_FEATURE])).toContain('Incomplete Leads')
    expect(titles([EVERYTHING_FEATURE])).not.toContain('Reviews')
    const reviews = monitoringGroup.items.find(i => i.title === 'Reviews')!
    expect(reviews).toBeDefined()
    expect(reviews.feature).toBe('storefront_reviews')
    expect(filterNavItems([reviews], [], ownPermissions)).toHaveLength(0)
    expect(filterNavItems([reviews], ['storefront_reviews'], ownPermissions)).toHaveLength(1)
  })

  it('footer Billing & Plan shows only with a billing permission', () => {
    // Workspace mapping 2026-12-30: Billing & Plan is a footer item
    // (no System group), keeping its exact permission gate.
    const footerGroup = sidebarData.navGroups.find(g => g.title === 'Footer')!
    const billing = footerGroup.items.find(i => i.title === 'Billing & Plan')!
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

  /* ── Sales Channels submenu (Boss, 2027-01-03): Website/Messaging/
   * Phone Call/Point of Sale under one collapsible parent, not direct
   * top-level items; each channel keeps its own feature gate. ── */

  const opGroup = sidebarData.navGroups.find(g => g.panel === 'operational')!
  const adminGroup = sidebarData.navGroups.find(g => g.panel === 'monitoring')!
  const salesChannels = adminGroup.items.find(i => i.title === 'Sales Channels')!
  const channelItems = 'items' in salesChannels && salesChannels.items ? salesChannels.items : []
  const productsGroup = opGroup.items.find(
    (i): i is NavItem & { items: NavItem[] } =>
      'items' in i && i.items !== undefined && i.title === 'Products',
  )!

  it('Sales Channels submenu: channels nested under parent, none direct, no Chat', () => {
    expect('items' in salesChannels).toBe(true)
    expect(channelItems.map(i => i.title)).toEqual([
      'Overview', 'Website', 'Pages', 'Messaging', 'Phone Call', 'Point of Sale', 'Media Library',
    ])
    expect(channelItems.map(i => i.title)).not.toContain('Chat')
    // Not direct top-level items in the Admin panel.
    for (const t of ['Website', 'Messaging', 'Phone Call', 'Point of Sale']) {
      expect(adminGroup.items.map(i => i.title), t).not.toContain(t)
    }
  })

  it('Landing Pages is in Admin Growth, outside Sales Channels, media under it', () => {
    const landing = adminGroup.items.find(i => i.title === 'Landing Pages')!
    expect(landing.section).toBe('Growth')
    expect('items' in landing && landing.items?.map(i => [i.title, i.url, i.feature])).toEqual([
      ['Landing Pages', '/op/landing-pages', 'admin_landing_pages'],
      ['Media Library', '/op/media?folder=landing-pages', 'admin_media'],
    ])
    // Media child survives without the landing feature (own gate).
    const shown = filterNavItems([landing], ['admin_media'], [])
    expect('items' in shown[0] && shown[0].items.map(i => i.title)).toEqual(['Media Library'])
  })

  it('channel gates: Overview/Phone always, Website any-of, Messaging/POS own feature', () => {
    const titles = (features: string[]) =>
      filterNavItems(channelItems, features, []).map(i => i.title)
    expect(titles([])).toEqual(['Overview', 'Phone Call'])
    expect(titles(['storefront'])).toContain('Website')
    expect(titles(['admin_stores'])).toContain('Website')
    expect(titles(['admin_unified_inbox'])).toContain('Messaging')
    expect(titles(['pos_system'])).toContain('Point of Sale')
    expect(titles(['admin_media'])).toContain('Media Library')
  })

  it('Products hides Store Availability without admin_stores', () => {
    const result = filterNavItems([productsGroup], ['admin_products'], [])
    const titles = ('items' in result[0] && result[0].items ? result[0].items : []).map(i => i.title)
    expect(titles).not.toContain('Store Availability')
  })

  it('Products shows Store Availability with admin_stores', () => {
    const result = filterNavItems([productsGroup], ['admin_products', 'admin_stores'], [])
    const titles = ('items' in result[0] && result[0].items ? result[0].items : []).map(i => i.title)
    expect(titles).toContain('Store Availability')
  })
})

describe('workspace mapping (sections, flag scope, nothing lost)', () => {
  const sectionsOf = (panel: string) => {
    const group = sidebarData.navGroups.find(g => g.panel === panel)!
    return [...new Set(group.items.map(i => i.section).filter(Boolean))]
  }
  const panelOf = (title: string) =>
    sidebarData.navGroups.find(g => g.items.some(i => i.title === title))?.panel
  const sectionOf = (panel: string, title: string) =>
    sidebarData.navGroups.find(g => g.panel === panel)!.items.find(i => i.title === title)?.section

  it('operational sections Sell/Money/Catalog/Stock & Purchasing/Tools', () => {
    expect(sectionsOf('operational')).toEqual(['Sell', 'Money', 'Catalog', 'Stock & Purchasing', 'Tools'])
  })

  it('admin sections Growth/Finance/Content/Business/Access & Security (Sales Channels is a submenu)', () => {
    expect(sectionsOf('monitoring')).toEqual([
      'Growth', 'Finance', 'Content', 'Business', 'Access & Security',
    ])
  })

  it('hr sections People/Time/Payroll (Time before Payroll), no System', () => {
    expect(sectionsOf('hr')).toEqual(['People', 'Time', 'Payroll'])
  })

  it('moved menus live in Admin with their gates; daily money stays Operational', () => {
    for (const t of ['Reviews', 'Coupons & Discounts', 'Marketing', 'Marketing Attribution', 'Referrals', 'Landing Pages', 'Product Catalogs', 'Expenses', 'Accounting', 'Blocked', 'Media Gallery', 'Store Locations']) {
      expect(panelOf(t), t).toBe('monitoring')
    }
    for (const t of ['Payments', 'Refunds', 'Courier Settlement', 'Orders', 'Dispatch', 'Scanner', 'Customers', 'Products', 'Inventory', 'Tasks']) {
      expect(panelOf(t), t).toBe('operational')
    }
    expect(sectionOf('monitoring', 'Store Locations')).toBe('Business')
    expect(sectionOf('monitoring', 'Media Gallery')).toBe('Content')
    expect(sectionOf('operational', 'Media Library')).toBe('Catalog')
  })

  it('flag-off hides moved menus at new home (hide, never lock)', () => {
    const admin = sidebarData.navGroups.find(g => g.panel === 'monitoring')!
    const none = filterNavItems(admin.items, [], []).map(i => i.title)
    for (const t of ['Reviews', 'Coupons & Discounts', 'Expenses', 'Accounting', 'Media Gallery', 'Store Locations', 'Messaging', 'Point of Sale']) {
      expect(none, t).not.toContain(t)
    }
    const some = filterNavItems(admin.items, ['admin_coupons', 'admin_media'], []).map(i => i.title)
    expect(some).toContain('Coupons & Discounts')
    expect(some).toContain('Media Gallery')
    expect(some).not.toContain('Reviews')
  })

  it('HR media needs media + HR module + view_hr; Access Presets stay in HR', () => {
    const hr = sidebarData.navGroups.find(g => g.panel === 'hr')!
    const media = hr.items.find(i => i.title === 'Media Library')!
    expect(filterNavItems([media], ['admin_media'], ['view_hr'])).toHaveLength(0)
    expect(filterNavItems([media], ['admin_media', 'admin_hr'], [])).toHaveLength(0)
    expect(filterNavItems([media], ['admin_media', 'admin_hr'], ['view_hr'])).toHaveLength(1)
    const employees = hr.items.find(i => i.title === 'Employees')!
    expect('items' in employees && employees.items?.map(i => i.title)).toContain('Access Presets')
  })

  it('inbox: Saved Replies + Analytics are menus, gated by inbox feature + permission', () => {
    const inbox = sidebarData.navGroups.find(g => g.panel === 'inbox')!
    expect(inbox.items.map(i => i.title)).toEqual(['Inbox', 'Saved Replies', 'Staff performance'])
    expect(filterNavItems(inbox.items, [], ['view_inbox'])).toHaveLength(0)
    expect(filterNavItems(inbox.items, ['admin_unified_inbox'], [])).toHaveLength(0)
    expect(filterNavItems(inbox.items, ['admin_unified_inbox'], ['view_inbox'])).toHaveLength(3)
  })

  it('packing: Queue/Hold/Packed tab links, admin_packing gated', () => {
    const packing = sidebarData.navGroups.find(g => g.panel === 'packing')!
    expect(packing.items.map(i => [i.title, i.url])).toEqual([
      ['Queue', '/op/packing?tab=queue'],
      ['Packing Hold', '/op/packing?tab=held'],
      ['Packed', '/op/packing?tab=packed'],
    ])
    expect(filterNavItems(packing.items, [], [])).toHaveLength(0)
    expect(filterNavItems(packing.items, ['admin_packing'], [])).toHaveLength(3)
  })

  it('every leaf route survives; only intentional duplicates (Access Presets link)', () => {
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
    // 100 before - Notifications (into Settings) + Saved Replies +
    // Staff performance + 4 dedicated Media Libraries +
    // Access Presets link + 3 Packing tabs = 109.
    expect(internal).toHaveLength(109)
    expect(internal.filter(u => u === '/hr/presets')).toHaveLength(2)
    expect(new Set(internal).size).toBe(108)
    expect(internal).not.toContain('/mon/notifications')
    for (const url of ['/op/media', '/op/media?folder=products', '/op/media?folder=websites', '/op/media?folder=landing-pages', '/op/media?folder=hr', '/inbox/saved-replies', '/inbox/performance']) {
      expect(internal, url).toContain(url)
    }
    // POS Terminal is an app shortcut now, not a sidebar leaf.
    expect(urls.filter(u => !u.startsWith('/'))).toHaveLength(0)
  })

  it('footer: Billing & Plan + Settings + Help Centers, panel-scoped, no Secondary/System', () => {
    const footer = sidebarData.navGroups.find(g => g.title === 'Footer')!
    expect(footer.items.map(i => [i.title, i.url, i.panel])).toEqual([
      ['Billing & Plan', '/mon/subscription', 'monitoring'],
      ['Settings', '/mon/settings/general', 'monitoring'],
      ['Help Center', '/op/help-center', 'operational'],
      ['Help Center', '/mon/help-center', 'monitoring'],
    ])
    expect(sidebarData.navGroups.map(g => g.title)).not.toContain('Secondary')
    const billing = footer.items[0]
    expect(filterNavItems([billing], ['*'], [])).toHaveLength(0)
    expect(filterNavItems([billing], [], ['view_billing'])).toHaveLength(1)
  })
})
