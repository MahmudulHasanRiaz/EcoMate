import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'

const gate = vi.hoisted(() => ({
  features: [] as string[],
  permissions: [] as string[],
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useLocation: (opts?: any) => {
    const location = { pathname: '/op/overview' }
    return opts?.select ? opts.select(location) : location
  },
}))
vi.mock('@/context/panel-provider', () => ({
  usePanel: () => ({ activePanel: 'operational', setActivePanel: vi.fn() }),
}))
vi.mock('@/lib/permissions', () => ({
  usePermission: (key: string) => gate.permissions.includes(key),
}))
vi.mock('@/stores/entitlements-store', () => ({
  useEntitlementsStore: (selector: any) =>
    selector({
      hasFeature: (key: string) =>
        gate.features.includes('*') || gate.features.includes(key),
    }),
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

function setUser(role: string) {
  useAuthStore.getState().auth.setUser({
    id: 'u-1',
    email: 'owner@ecomate.com',
    role,
    permissions: gate.permissions,
  })
}

async function openSwitcher() {
  const screen = await render(<TeamSwitcher />)
  await userEvent.click(screen.getByRole('button', { name: 'Switch workspace' }))
  await expect.element(screen.getByText('Switch workspace')).toBeVisible()
  return screen
}

describe('TeamSwitcher', () => {
  beforeEach(() => {
    gate.features = ['admin_hr', 'admin_unified_inbox']
    gate.permissions = ['view_hr', 'view_inbox']
  })

  it('uses a switch affordance, never plus/minus', async () => {
    setUser('admin')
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

  it('shows Unified Inbox to an admin when the add-on is licensed', async () => {
    setUser('admin')
    const screen = await openSwitcher()
    await expect.element(screen.getByText('Unified Inbox')).toBeVisible()
    // Text-less (cycle-7): name only, no subtitle; ⌘N hint instead.
    expect(screen.getByText('Messenger · WhatsApp · More').query()).toBeNull()
    expect(document.body.textContent).toContain('⌘1')
  })

  it('hides Unified Inbox without the add-on, even for admins', async () => {
    gate.features = ['admin_hr']
    setUser('admin')
    const screen = await openSwitcher()
    expect(screen.getByText('Unified Inbox').query()).toBeNull()
  })

  it('hides Unified Inbox from staff without view_inbox', async () => {
    gate.permissions = ['view_hr']
    setUser('employee')
    const screen = await openSwitcher()
    expect(screen.getByText('Unified Inbox').query()).toBeNull()
  })

  it('shows Unified Inbox to staff with view_inbox', async () => {
    setUser('employee')
    const screen = await openSwitcher()
    await expect.element(screen.getByText('Unified Inbox')).toBeVisible()
  })
})
