import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ href: '/admin/op/overview', pathname: '/op/overview' }),
  Link: ({ to, search, children, ...rest }: any) => (
    <a
      href={`${to}${search?.section ? `?section=${search.section}` : ''}`}
      {...rest}
    >
      {children}
    </a>
  ),
}))
vi.mock('@/components/sign-out-dialog', () => ({
  SignOutDialog: () => null,
}))

const mockProfile = vi.hoisted(() => vi.fn())
const mockIsMobile = vi.hoisted(() => vi.fn(() => false))
vi.mock('@/hooks/use-mobile', () => ({
  useIsMobile: () => mockIsMobile(),
}))
vi.mock('@/features/hr-attendance/hooks', () => ({
  useMyHrProfileQuery: () => ({ data: mockProfile() }),
}))

import { HeaderUserMenu } from './header-user-menu'
import { ThemeProvider } from '@/context/theme-provider'
import { useAuthStore } from '@/stores/auth-store'

function wrap() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <HeaderUserMenu />
      </ThemeProvider>
    </QueryClientProvider>
  )
}

describe('HeaderUserMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIsMobile.mockReturnValue(false)
    useAuthStore.getState().auth.setUser({
      id: 'u-1',
      email: 'rahim@ecomate.com',
      role: 'employee',
      firstName: 'Rahim',
      lastName: 'Ahmed',
      permissions: [],
    })
    mockProfile.mockReturnValue({
      id: 'emp-1',
      employeeId: 'EMP-001',
      designation: { name: 'Operations Executive' },
      betterAuthUser: {
        name: 'Rahim Ahmed',
        email: 'rahim@ecomate.com',
        image: null,
      },
    })
  })

  it('shows only user-profile options with employee identity and theme submenu', async () => {
    const screen = await wrap()
    const trigger = screen.getByRole('button', { name: 'Account menu' })
    // Mobile: avatar-only (name/chevron hidden below md).
    expect(trigger.element().querySelector('.md\\:block')).not.toBeNull()
    // Desktop name allocation fits a full reasonable store/user name —
    // never the old max-w-32 that truncated mid-word at 1412px.
    const nameSpan = trigger.element().querySelector('.lg\\:max-w-60')
    expect(nameSpan).not.toBeNull()
    expect(nameSpan?.className).not.toContain('max-w-32')

    await userEvent.click(trigger)

    await expect.element(screen.getByText('rahim@ecomate.com')).toBeVisible()
    await expect.element(screen.getByText('Operations Executive')).toBeVisible()
    await expect.element(screen.getByText('EMP-001')).toBeVisible()
    await expect
      .element(screen.getByRole('menuitem', { name: /My Profile/ }))
      .toBeVisible()
    await expect
      .element(screen.getByRole('menuitem', { name: /^Profile/ }))
      .toBeVisible()
    await expect
      .element(screen.getByRole('menuitem', { name: /Account & Security/ }))
      .toBeVisible()
    await expect
      .element(screen.getByRole('menuitem', { name: /Preferences/ }))
      .toBeVisible()
    await expect
      .element(screen.getByRole('menuitem', { name: /Sign out/ }))
      .toBeVisible()

    const menuText = document.body.textContent || ''
    expect(menuText).not.toContain('Plan & Usage')
    expect(menuText).not.toContain('System Settings')
    expect(menuText).not.toContain('Billing')

    const profileLink = screen
      .getByRole('menuitem', { name: /^Profile/ })
      .element() as HTMLAnchorElement
    expect(profileLink.getAttribute('href')).toBe(
      '/op/settings/personal?section=profile'
    )
    const securityLink = screen
      .getByRole('menuitem', { name: /Account & Security/ })
      .element() as HTMLAnchorElement
    expect(securityLink.getAttribute('href')).toBe(
      '/op/settings/personal?section=security'
    )

    await userEvent.hover(screen.getByRole('menuitem', { name: /Theme/ }))
    await expect
      .element(screen.getByRole('menuitem', { name: /System/ }))
      .toBeVisible()
    await expect
      .element(screen.getByRole('menuitem', { name: /Dark/ }))
      .toBeVisible()
    await expect
      .element(screen.getByRole('menuitem', { name: /Light/ }))
      .toBeVisible()

    // Pointer-clicking the submenu item races Radix's hover-open submenu
    // (the item detaches / html intercepts pointer events in CI). Keyboard
    // selection is the deterministic path and exercises the same onSelect.
    const darkItem = screen.getByRole('menuitem', { name: /Dark/ }).element()
    darkItem.focus()
    await userEvent.keyboard('{Enter}')
    await vi.waitFor(() => {
      expect(document.documentElement.classList.contains('dark')).toBe(true)
    })
  })

  it('expands theme inline on mobile so every option is reachable', async () => {
    mockIsMobile.mockReturnValue(true)
    const screen = await wrap()

    await userEvent.click(screen.getByRole('button', { name: 'Account menu' }))
    await userEvent.click(screen.getByRole('menuitem', { name: /Theme/ }))

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-testid="mobile-theme-options"]')
      ).not.toBeNull()
    })
    for (const label of ['System', 'Dark', 'Light']) {
      await expect
        .element(screen.getByRole('menuitem', { name: new RegExp(label) }))
        .toBeVisible()
    }

    const darkItem = screen.getByRole('menuitem', { name: /Dark/ }).element()
    darkItem.focus()
    await userEvent.keyboard('{Enter}')
    await vi.waitFor(() => {
      expect(document.documentElement.classList.contains('dark')).toBe(true)
    })
  })
})
