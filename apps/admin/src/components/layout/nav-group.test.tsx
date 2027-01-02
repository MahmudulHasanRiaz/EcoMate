import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import type { NavItem } from './types'

const hrefState = vi.hoisted(() => ({ href: '/op/overview' }))
const setOpenMobile = vi.hoisted(() => vi.fn())

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...rest }: any) => (
    <a href={to as string} {...rest}>
      {children}
    </a>
  ),
  useLocation: () => hrefState.href,
}))

vi.mock('@/components/ui/sidebar', () => ({
  SidebarGroup: ({ children, ...props }: any) => <div {...props}>{children}</div>,
  SidebarMenu: ({ children, ...props }: any) => <ul {...props}>{children}</ul>,
  SidebarMenuButton: ({ children, isActive, tooltip, asChild, ...props }: any) => (
    <button {...props}>{children}</button>
  ),
  SidebarMenuItem: ({ children, ...props }: any) => <li {...props}>{children}</li>,
  SidebarMenuSub: ({ children, ...props }: any) => <ul {...props}>{children}</ul>,
  // The real SubButton uses asChild (Slot), so the <a> IS the button — no
  // extra button role. Render children directly for the same shape.
  SidebarMenuSubButton: ({ children }: any) => <>{children}</>,
  SidebarMenuSubItem: ({ children, ...props }: any) => <li {...props}>{children}</li>,
  useSidebar: () => ({ state: 'expanded', isMobile: false, setOpenMobile }),
}))

import { NavGroup, sidebarRevealDelta } from './nav-group'

const ITEMS: NavItem[] = [
  { title: 'Dashboard', url: '/op/overview' },
  {
    title: 'Orders',
    items: [
      { title: 'All Orders', url: '/op/orders' },
      { title: 'Returns', url: '/op/returns' },
    ],
  },
  {
    title: 'Products',
    items: [
      { title: 'All Products', url: '/op/products' },
      { title: 'Categories', url: '/op/categories' },
    ],
  },
  {
    title: 'Settings',
    items: [
      { title: 'General', url: '/op/settings/general' },
      { title: 'Payment', url: '/op/settings/payment' },
    ],
  },
]

function trigger(screen: any, name: string) {
  // Playwright name matching is substring by default; exact keeps 'Orders'
  // from also matching the 'All Orders' sub-item.
  return screen.getByRole('button', { name, exact: true })
}

describe('NavGroup smart accordion', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hrefState.href = '/op/overview'
  })

  it('opens the group holding the current route on first load and keeps the others closed', async () => {
    hrefState.href = '/op/orders'
    const screen = await render(<NavGroup title="" items={ITEMS} />)

    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'true')
    await expect.element(trigger(screen, 'Products')).toHaveAttribute('aria-expanded', 'false')
    await expect.element(trigger(screen, 'Settings')).toHaveAttribute('aria-expanded', 'false')
    await expect.element(screen.getByRole('link', { name: 'All Orders' })).toBeVisible()
  })

  it('keeps every group closed when the route belongs to none of them', async () => {
    const screen = await render(<NavGroup title="" items={ITEMS} />)

    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'false')
    await expect.element(trigger(screen, 'Products')).toHaveAttribute('aria-expanded', 'false')
    await expect.element(trigger(screen, 'Settings')).toHaveAttribute('aria-expanded', 'false')
  })

  it('opening one group never closes the group holding the current route (spec §4)', async () => {
    hrefState.href = '/op/orders'
    const screen = await render(<NavGroup title="" items={ITEMS} />)

    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'true')

    await userEvent.click(trigger(screen, 'Products'))

    // Products opens AND Orders — the page the user is on — stays open.
    await expect.element(trigger(screen, 'Products')).toHaveAttribute('aria-expanded', 'true')
    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'true')
    await expect.element(screen.getByRole('link', { name: 'All Products' })).toBeVisible()
    await expect.element(screen.getByRole('link', { name: 'All Orders' })).toBeVisible()
  })

  it('accordion still applies among manually opened groups, never the active one', async () => {
    hrefState.href = '/op/orders'
    const screen = await render(<NavGroup title="" items={ITEMS} />)
    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'true')

    await userEvent.click(trigger(screen, 'Products'))
    await expect.element(trigger(screen, 'Products')).toHaveAttribute('aria-expanded', 'true')

    await userEvent.click(trigger(screen, 'Settings'))
    // Hand-opened Products collapses; the active Orders group stays open.
    await expect.element(trigger(screen, 'Settings')).toHaveAttribute('aria-expanded', 'true')
    await expect.element(trigger(screen, 'Products')).toHaveAttribute('aria-expanded', 'false')
    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'true')
  })

  it('clicking the open group closes it manually', async () => {
    hrefState.href = '/op/orders'
    const screen = await render(<NavGroup title="" items={ITEMS} />)

    await userEvent.click(trigger(screen, 'Orders'))

    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'false')
  })

  it('a manually closed active group stays closed when another group opens', async () => {
    hrefState.href = '/op/orders'
    const screen = await render(<NavGroup title="" items={ITEMS} />)

    await userEvent.click(trigger(screen, 'Orders'))
    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'false')

    await userEvent.click(trigger(screen, 'Products'))
    await expect.element(trigger(screen, 'Products')).toHaveAttribute('aria-expanded', 'true')
    // The manual close of the active group is respected — not re-opened.
    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'false')
  })

  it('auto-opens the new active group on navigation and closes the previous one', async () => {
    hrefState.href = '/op/orders'
    const screen = await render(<NavGroup title="" items={ITEMS} />)
    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'true')

    hrefState.href = '/op/settings/payment'
    await screen.rerender(<NavGroup title="" items={ITEMS} />)

    await expect.element(trigger(screen, 'Settings')).toHaveAttribute('aria-expanded', 'true')
    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'false')
    await expect.element(trigger(screen, 'Products')).toHaveAttribute('aria-expanded', 'false')
  })

  it('a manually closed active group stays closed until the next navigation', async () => {
    hrefState.href = '/op/orders'
    const screen = await render(<NavGroup title="" items={ITEMS} />)

    await userEvent.click(trigger(screen, 'Orders'))
    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'false')

    // Same route re-render must not yank the manual close back open.
    await screen.rerender(<NavGroup title="" items={ITEMS} />)
    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'false')

    // Navigating elsewhere and back re-opens the active group.
    hrefState.href = '/op/products'
    await screen.rerender(<NavGroup title="" items={ITEMS} />)
    await expect.element(trigger(screen, 'Products')).toHaveAttribute('aria-expanded', 'true')

    hrefState.href = '/op/orders'
    await screen.rerender(<NavGroup title="" items={ITEMS} />)
    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'true')
  })

  it('a route with a query string still opens its group', async () => {
    hrefState.href = '/op/orders?status=pending'
    const screen = await render(<NavGroup title="" items={ITEMS} />)

    await expect.element(trigger(screen, 'Orders')).toHaveAttribute('aria-expanded', 'true')
    await expect.element(trigger(screen, 'Products')).toHaveAttribute('aria-expanded', 'false')
  })
})

describe('NavGroup expand indicator (+/- only)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hrefState.href = '/op/overview'
  })

  it('shows plus on closed groups and minus on the open group, never a chevron', async () => {
    hrefState.href = '/op/orders'
    const screen = await render(<NavGroup title="" items={ITEMS} />)

    const toggles = screen.container.querySelectorAll('[data-expand-toggle]')
    expect(toggles).toHaveLength(3)
    expect(screen.container.querySelectorAll('[data-expand-toggle="minus"]')).toHaveLength(1)
    expect(screen.container.querySelectorAll('[data-expand-toggle="plus"]')).toHaveLength(2)
    // The open (Orders) trigger carries the minus.
    expect(
      trigger(screen, 'Orders').element().querySelector('[data-expand-toggle="minus"]'),
    ).not.toBeNull()
  })

  it('flips plus to minus when a group is opened', async () => {
    const screen = await render(<NavGroup title="" items={ITEMS} />)
    expect(screen.container.querySelectorAll('[data-expand-toggle="minus"]')).toHaveLength(0)

    await userEvent.click(trigger(screen, 'Products'))

    await expect.element(trigger(screen, 'Products')).toHaveAttribute('aria-expanded', 'true')
    expect(
      trigger(screen, 'Products').element().querySelector('[data-expand-toggle="minus"]'),
    ).not.toBeNull()
  })

  it('separates sections with dividers only — names are aria-labels, never visual labels', async () => {
    const items: NavItem[] = [
      { title: 'Dashboard', url: '/op/overview' },
      { title: 'Orders', url: '/op/orders', section: 'Sell' },
      { title: 'Payments', url: '/op/payments', section: 'Money' },
    ]
    const screen = await render(<NavGroup title="" items={items} />)
    // No visual group-name text anywhere.
    expect(screen.container.textContent).not.toContain('Sell')
    expect(screen.container.textContent).not.toContain('Money')
    // One divider per section boundary after the first block.
    expect(
      screen.container.querySelectorAll('[data-sidebar-group-divider]'),
    ).toHaveLength(2)
    // Screen readers still get the group names.
    expect(
      screen.container.querySelector('ul[aria-label="Sell"]'),
    ).not.toBeNull()
    expect(
      screen.container.querySelector('ul[aria-label="Money"]'),
    ).not.toBeNull()
  })
})

describe('NavGroup compact spacing', () => {
  it('uses one 2px gap only — menu/submenu never stack gap + space-y', async () => {
    hrefState.href = '/op/orders'
    const screen = await render(<NavGroup title="" items={ITEMS} />)
    const lists = Array.from(screen.container.querySelectorAll('ul'))
    expect(lists.length).toBeGreaterThan(1)
    for (const list of lists) {
      expect(list.className).toContain('gap-0.5')
      expect(list.className).not.toContain('space-y')
    }
    // Expanded submenu: no wasted right margin/padding from the
    // primitive defaults (mx-3.5 / px-2.5 / py-0.5).
    const sub = lists.find((list) => list.className.includes('border-l') && list.textContent?.includes('All Orders'))
    expect(sub?.className).toContain('mr-0')
    expect(sub?.className).toContain('pr-0')
    expect(sub?.className).toContain('py-0')
  })
})

describe('NavGroup link routing (basepath)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hrefState.href = '/inbox'
  })

  it('renders every Unified Inbox sidebar route as an internal router link, never a raw external anchor', async () => {
    const items: NavItem[] = [
      { title: 'Inbox', url: '/inbox' },
      { title: 'Channels', url: '/inbox/channels', section: 'Setup' },
      { title: 'Saved Replies', url: '/inbox/saved-replies', section: 'Setup' },
      { title: 'Auto Replies', url: '/inbox/auto-replies', section: 'Setup' },
      { title: 'Performance', url: '/inbox/performance', section: 'Insights' },
    ]
    const screen = await render(<NavGroup title="" items={items} />)

    for (const item of items) {
      const link = screen.getByRole('link', { name: item.title, exact: true }).element()
      expect(link.getAttribute('href')).toBe(item.url)
      // External rendering opens a new tab and bypasses the router
      // basepath (/admin) — that is what 404'd /inbox/channels live.
      expect(link.getAttribute('target')).toBeNull()
      expect(link.getAttribute('rel')).toBeNull()
    }
  })

  it('keeps absolute URLs (POS Terminal) external in a new tab', async () => {
    const items: NavItem[] = [
      { title: 'POS Terminal', url: 'https://pos.example.com/pos' },
    ]
    const screen = await render(<NavGroup title="" items={items} />)

    const link = screen.getByRole('link', { name: 'POS Terminal', exact: true }).element()
    expect(link.getAttribute('href')).toBe('https://pos.example.com/pos')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toContain('noopener')
  })
})

describe('sidebarRevealDelta', () => {
  const scroller = { top: 100, bottom: 600 }
  it('is 0 when the expanded group already fits', () => {
    expect(sidebarRevealDelta(scroller, { top: 200, bottom: 500 })).toBe(0)
  })
  it('scrolls exactly the below-fold overflow', () => {
    expect(sidebarRevealDelta(scroller, { top: 400, bottom: 720 })).toBe(120)
  })
  it('caps at the trigger offset for a group taller than the container', () => {
    expect(sidebarRevealDelta(scroller, { top: 300, bottom: 1200 })).toBe(200)
  })
  it('scrolls up when the active item is above the fold', () => {
    expect(sidebarRevealDelta(scroller, { top: 40, bottom: 70 })).toBe(-60)
  })
})
