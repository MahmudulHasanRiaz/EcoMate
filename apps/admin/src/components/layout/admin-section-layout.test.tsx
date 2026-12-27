import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

// The shell contract (Boss, 2026-12-16): Analytics subpages and CMS Pages
// opened as a blank canvas with no menu/back on mobile because they
// rendered no <Header> — and the mobile sidebar trigger lives only there.
// AdminSectionLayout is what their route layouts render, so it must always
// carry the sticky top bar (with the sidebar/menu trigger) around the
// routed content.
vi.mock('@/components/ui/sidebar', () => ({
  SidebarTrigger: () => <button type='button'>Toggle sidebar</button>,
}))
vi.mock('@/components/layout/org-switcher', () => ({
  OrgSwitcher: () => null,
}))
vi.mock('@/components/layout/header-user-menu', () => ({
  HeaderUserMenu: () => <button type='button'>Account menu</button>,
}))
vi.mock('@/components/global-search-bar', () => ({
  GlobalSearchBar: () => <input aria-label='Search' />,
}))
// Header's MobileCenterBrand reads branding via useQuery; no
// QueryClientProvider in this suite, so stub the hook.
vi.mock('@/features/auth/use-public-branding', () => ({
  usePublicBranding: () => ({ branding: null, isLoading: false }),
}))
vi.mock('@/components/layout/header-actions', () => ({ HeaderActions: () => null }))
vi.mock('@/components/theme-switch', () => ({ ThemeSwitch: () => null }))
vi.mock('@/components/profile-dropdown', () => ({ ProfileDropdown: () => null }))
vi.mock('@tanstack/react-router', () => ({
  Outlet: () => <div data-testid='routed-content'>Page content</div>,
}))

import { AdminSectionLayout } from './admin-section-layout'

describe('AdminSectionLayout', () => {
  it('renders the sticky top bar with the menu trigger around the routed page', async () => {
    const screen = await render(<AdminSectionLayout />)

    // Menu trigger + account entry are reachable — the way back exists.
    await expect
      .element(screen.getByRole('button', { name: 'Toggle sidebar' }))
      .toBeInTheDocument()
    await expect
      .element(screen.getByRole('button', { name: 'Account menu' }))
      .toBeInTheDocument()

    const header = screen.container.querySelector('header')
    expect(header?.className).toContain('sticky')

    const main = screen.container.querySelector('main')
    expect(main).not.toBeNull()
    expect(main?.querySelector('[data-testid="routed-content"]')).not.toBeNull()
    // Default (CMS Pages): Main supplies the page padding the screen lacks.
    expect(main?.className).toContain('px-4')
    expect(main?.className).toContain('min-w-0')
  })

  it('flush drops Main padding so self-padded pages (analytics) never double-pad', async () => {
    const screen = await render(<AdminSectionLayout flush />)

    await expect
      .element(screen.getByRole('button', { name: 'Toggle sidebar' }))
      .toBeInTheDocument()
    const main = screen.container.querySelector('main')
    expect(main?.className).toContain('p-0')
    expect(main?.className).not.toContain('px-4')
    expect(main?.className).not.toContain('py-6')
    expect(main?.className).not.toContain('md:px-6')
  })
})
