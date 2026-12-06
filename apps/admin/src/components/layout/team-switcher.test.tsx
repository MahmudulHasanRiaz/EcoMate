import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}))
vi.mock('@/context/panel-provider', () => ({
  usePanel: () => ({ activePanel: 'operational', setActivePanel: vi.fn() }),
}))
vi.mock('@/lib/permissions', () => ({
  usePermission: () => true,
}))
vi.mock('@/stores/entitlements-store', () => ({
  useEntitlementsStore: (selector: any) =>
    selector({ hasFeature: () => true }),
}))
vi.mock('@/components/ui/sidebar', () => ({
  SidebarMenu: ({ children }: any) => <ul>{children}</ul>,
  SidebarMenuItem: ({ children, ...props }: any) => <li {...props}>{children}</li>,
  SidebarMenuButton: ({ children, ...props }: any) => (
    <button type='button' {...props}>
      {children}
    </button>
  ),
  useSidebar: () => ({ isMobile: false }),
}))

import { TeamSwitcher } from './team-switcher'
import { useAuthStore } from '@/stores/auth-store'

describe('TeamSwitcher', () => {
  it('uses a switch affordance, never plus/minus', async () => {
    useAuthStore.getState().auth.setUser({
      id: 'u-1',
      email: 'owner@ecomate.com',
      role: 'admin',
      permissions: [],
    })
    const screen = await render(<TeamSwitcher />)
    const trigger = screen.getByRole('button', { name: 'Switch workspace' })
    await expect.element(trigger).toBeVisible()
    expect(trigger.element().getAttribute('title')).toBe('Switch workspace')
    expect(
      trigger.element().querySelector('.lucide-chevrons-up-down')
    ).not.toBeNull()
    expect(trigger.element().querySelector('.lucide-plus')).toBeNull()
    expect(trigger.element().querySelector('.lucide-minus')).toBeNull()

    await userEvent.click(trigger)
    await expect.element(screen.getByText('Switch workspace')).toBeVisible()
  })
})
