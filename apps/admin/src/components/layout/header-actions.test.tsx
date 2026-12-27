import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...rest }: any) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

const state = vi.hoisted(() => ({
  language: 'en' as 'en' | 'bn',
  setLanguage: vi.fn(),
  resolvedTheme: 'light' as 'light' | 'dark',
  setTheme: vi.fn(),
  activePanel: 'operational' as string,
}))

vi.mock('@/lib/language', () => ({
  useAdminLanguage: () => ({
    language: state.language,
    setLanguage: state.setLanguage,
  }),
}))
vi.mock('@/context/theme-provider', () => ({
  useTheme: () => ({
    resolvedTheme: state.resolvedTheme,
    setTheme: state.setTheme,
  }),
}))
vi.mock('@/features/hr-attendance/hooks', () => ({ useAttendanceClockApplicability: () => ({ employee: null, hasHr: false }) }))
vi.mock('@/context/panel-provider', () => ({
  usePanel: () => ({ activePanel: state.activePanel }),
}))

import { HeaderActions } from './header-actions'
import { useAuthStore } from '@/stores/auth-store'

describe('HeaderActions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.language = 'en'
    state.resolvedTheme = 'light'
    state.activePanel = 'operational'
    useAuthStore.getState().auth.setUser({
      id: 'u-1',
      email: 'owner@ecomate.com',
      role: 'admin',
      permissions: [],
    } as any)
  })

  it('shows the EN | বাংলা pill in the header and switches on click', async () => {
    const screen = await render(<HeaderActions />)
    const en = screen.getByRole('button', { name: 'EN' })
    const bn = screen.getByRole('button', { name: 'বাংলা' })
    await expect.element(en).toHaveAttribute('aria-pressed', 'true')
    await expect.element(bn).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(bn)
    expect(state.setLanguage).toHaveBeenCalledWith('bn')
  })

  it('theme toggle flips the resolved theme', async () => {
    const screen = await render(<HeaderActions />)
    await userEvent.click(screen.getByRole('button', { name: 'Dark theme' }))
    expect(state.setTheme).toHaveBeenCalledWith('dark')
  })

  it('help opens the current panel Help Center', async () => {
    state.activePanel = 'monitoring'
    const screen = await render(<HeaderActions />)
    await expect
      .element(screen.getByRole('link', { name: 'Help' }))
      .toHaveAttribute('href', '/mon/help-center')
  })

  it('billing entry: admin shown, non-admin without employee profile hidden', async () => {
    useAuthStore.getState().auth.setUser({ id: 'u-2', email: 'staff@ecomate.com', role: 'employee', permissions: ['view_billing'] } as any)
    const screen = await render(<HeaderActions />)
    expect(
      screen.container.querySelector('a[href="/mon/subscription"]')
    ).toBeNull()

    useAuthStore.getState().auth.setUser({
      id: 'u-1',
      email: 'owner@ecomate.com',
      role: 'admin',
      permissions: ['view_billing'],
    } as any)
    const screen2 = await render(<HeaderActions />)
    expect(
      screen2.container.querySelector('a[href="/mon/subscription"]')
    ).not.toBeNull()
  })
})
