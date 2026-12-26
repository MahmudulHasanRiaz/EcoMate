import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: '/mon/settings/general' }),
  useNavigate: () => vi.fn(),
  Link: ({ to, children, ...rest }: any) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

import { SidebarNav } from './sidebar-nav'

const groups = [
  {
    groupLabel: 'General',
    items: [
      { href: '/mon/settings/general', title: 'General', icon: <span /> },
      { href: '/mon/settings/branding', title: 'Branding', icon: <span /> },
    ],
  },
  {
    groupLabel: 'Integrations',
    items: [
      { href: '/mon/settings/smtp', title: 'Email (SMTP)', icon: <span /> },
      { href: '/mon/settings/sms', title: 'SMS', icon: <span /> },
    ],
  },
]

describe('SidebarNav (settings)', () => {
  it('renders visible group labels and a search box', async () => {
    const screen = await render(<SidebarNav groups={groups} />)
    expect(screen.container.textContent).toContain('General')
    expect(screen.container.textContent).toContain('Integrations')
    expect(
      screen.container.querySelector('input[aria-label="Search settings"]')
    ).not.toBeNull()
  })

  it('search filters items and keeps the matching group label', async () => {
    const screen = await render(<SidebarNav groups={groups} />)
    const inputs = screen.container.querySelectorAll(
      'input[aria-label="Search settings"]'
    )
    await userEvent.fill(inputs[inputs.length - 1] as HTMLElement, 'smtp')
    expect(screen.container.textContent).toContain('Email (SMTP)')
    expect(screen.container.textContent).toContain('Integrations')
    expect(screen.container.textContent).not.toContain('Branding')
  })

  it('no-match search shows an honest empty state, never a blank nav', async () => {
    const screen = await render(<SidebarNav groups={groups} />)
    const inputs = screen.container.querySelectorAll(
      'input[aria-label="Search settings"]'
    )
    await userEvent.fill(inputs[inputs.length - 1] as HTMLElement, 'zzzz')
    expect(screen.container.textContent).toContain('No settings match')
  })
})
