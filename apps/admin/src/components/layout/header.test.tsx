import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

vi.mock('@/components/ui/sidebar', () => ({
  SidebarTrigger: ({ className }: { className?: string }) => (
    <button type='button' className={className}>
      Toggle sidebar
    </button>
  ),
}))
vi.mock('@/components/layout/org-switcher', () => ({
  OrgSwitcher: () => <button type='button'>Switch store</button>,
}))
vi.mock('@/components/layout/header-user-menu', () => ({
  HeaderUserMenu: () => <button type='button'>Account menu</button>,
}))
vi.mock('@/components/layout/header-notifications', () => ({
  HeaderNotifications: () => <button type='button'>Notifications</button>,
}))
// MobileCenterBrand reads tenant branding via useQuery; this suite
// renders Header without a QueryClientProvider, so stub the hook.
vi.mock('@/features/auth/use-public-branding', () => ({
  usePublicBranding: () => ({ branding: null, isLoading: false }),
}))
vi.mock('@/components/layout/header-actions', () => ({
  HeaderActions: () => (
    <div>
      <button type='button'>EN</button>
      <button type='button'>Dark theme</button>
      <button type='button'>Help</button>
    </div>
  ),
}))

import { Header } from './header'

describe('Header', () => {
  it('keeps one non-wrapping row with attendance immediately left of the user menu', async () => {
    const screen = await render(
      <Header fixed>
        <input aria-label='Search' className='min-w-0 flex-1' />
      </Header>
    )

    const row = screen.container.querySelector('header > div')
    expect(row?.className).toContain('flex-nowrap')
    expect(row?.className).not.toContain('flex-wrap')

    const attendanceSlot = screen.container.querySelector(
      '[data-attendance-clock-slot]'
    )
    const account = screen.getByRole('button', { name: 'Account menu' })
    expect(attendanceSlot).not.toBeNull()
    expect(
      attendanceSlot!.compareDocumentPosition(account.element()) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(attendanceSlot!.nextElementSibling).toBe(account.element())
    // Notification bell sits in the same right cluster, before the clock.
    const bell = screen.getByRole('button', { name: 'Notifications' })
    expect(
      bell.element().compareDocumentPosition(attendanceSlot!) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    // Utility cluster (language pill, theme, help) sits in the same
    // right cluster, before the bell — visible, not buried in the
    // account submenu (cycle-7 lane A).
    // 360px: 40px sidebar touch target; centre brand is mobile-only
    // (sm:hidden) and pointer-events-none so it never blocks the row.
    expect(
      screen.getByRole('button', { name: 'Toggle sidebar' }).element()
        .className
    ).toContain('size-10')
    const centreBrand = screen.container.querySelector('header .absolute')
    expect(centreBrand?.className).toContain('sm:hidden')
    expect(centreBrand?.className).toContain('pointer-events-none')

    for (const name of ['EN', 'Dark theme', 'Help']) {
      const el = screen.getByRole('button', { name, exact: true })
      expect(
        el.element().compareDocumentPosition(bell.element()) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    }
  })
})
