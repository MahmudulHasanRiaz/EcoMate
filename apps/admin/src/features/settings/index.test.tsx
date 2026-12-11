import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

const mockPathname = vi.hoisted(() => vi.fn(() => '/op/settings/personal'))

vi.mock('@tanstack/react-router', () => ({
  Outlet: () => <div>Profile Settings</div>,
  useLocation: () => ({ pathname: mockPathname() }),
}))
vi.mock('@/context/features-provider', () => ({
  useFeatures: () => ({ hasFeature: () => true, loading: false }),
}))
vi.mock('@/components/layout/header', () => ({
  Header: ({ children }: any) => <header>{children}</header>,
}))
vi.mock('@/components/layout/main', () => ({
  Main: ({ children }: any) => <main>{children}</main>,
}))
vi.mock('@/components/global-search-bar', () => ({
  GlobalSearchBar: () => null,
}))
vi.mock('@/components/theme-switch', () => ({ ThemeSwitch: () => null }))
vi.mock('@/components/profile-dropdown', () => ({
  ProfileDropdown: () => null,
}))
vi.mock('@/components/ui/separator', () => ({
  Separator: () => <hr />,
}))
vi.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => <div />,
}))
vi.mock('./components/sidebar-nav', () => ({
  SidebarNav: () => <nav data-testid='settings-nav' />,
}))

import { Settings } from './index'

describe('Settings shell', () => {
  it('renders profile settings independently, without the generic shell', async () => {
    mockPathname.mockReturnValue('/op/settings/personal')
    const view = await render(<Settings />)

    await expect.element(view.getByText('Profile Settings')).toBeVisible()
    expect(view.container.querySelector('[data-testid="settings-nav"]')).toBeNull()
    expect(view.container.textContent).not.toContain(
      'Configure system-level settings'
    )
    expect(view.container.querySelectorAll('h1').length).toBe(0)
  })

  it('keeps the generic shell for store/system settings', async () => {
    mockPathname.mockReturnValue('/mon/settings/general')
    const view = await render(<Settings />)

    await expect
      .element(view.getByRole('heading', { name: 'Settings' }))
      .toBeVisible()
    expect(
      view.container.querySelector('[data-testid="settings-nav"]')
    ).not.toBeNull()
  })
})
