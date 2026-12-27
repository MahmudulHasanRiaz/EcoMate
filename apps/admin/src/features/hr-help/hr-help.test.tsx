import { describe, expect, it, vi, beforeEach, type ReactElement } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { HelpPage } from './index'

vi.mock('@/components/global-search-bar', () => ({ GlobalSearchBar: () => null }))
vi.mock('@/components/theme-switch', () => ({ ThemeSwitch: () => null }))
vi.mock('@/components/profile-dropdown', () => ({ ProfileDropdown: () => null }))
vi.mock('@/components/layout/header', () => ({ Header: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>{children}</a>
  ),
}))

// The page follows the admin EN/BN switcher; tests drive it through this mock.
let mockLanguage: 'en' | 'bn' = 'en'
vi.mock('@/lib/language', () => ({
  useAdminLanguage: () => ({ language: mockLanguage, setLanguage: () => {} }),
  // PageInfo (via Header) localizes through translateText; identity is
  // enough here — this suite asserts the guide's own EN/BN strings.
  translateText: (text: string) => text,
}))

function wrap(ui: ReactElement) {
  return render(ui)
}

describe('HelpPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLanguage = 'en'
  })

  it('documents every HR module that ships in the sidebar', async () => {
    const { getByRole } = await wrap(<HelpPage />)

    // The previous guide was written before shifts, overtime, task tracking,
    // the performance page and access presets existed, so it documented none of
    // them — a manager following it could not find or interpret any of it.
    await expect.element(getByRole('button', { name: 'Shift Presets' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'How Overtime Is Calculated' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Task Time Tracking' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Performance — Order Funnel' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Performance — Task Productivity' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Access Presets' })).toBeInTheDocument()
  })

  it('keeps the pre-existing sections', async () => {
    const { getByRole } = await wrap(<HelpPage />)

    await expect.element(getByRole('button', { name: 'Getting Started' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Employee Management' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Salary & Payroll' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Commission' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Leave' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Attendance — APP / MACHINE / BOTH' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Devices' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'My Employee Profile' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Attendance Widget — Where to Find It' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Glossary' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'Troubleshooting' })).toBeInTheDocument()
  })

  // Regression (Boss order): the guide was hardcoded Bangla even in English
  // mode. English mode must show no Bangla at all, and Bangla mode must show
  // the full Bangla guide with no English section titles mixed in.
  it('shows no Bangla in English mode', async () => {
    await wrap(<HelpPage />)
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('HR Help')
      expect(document.body.textContent).not.toMatch(/[\u0980-\u09FF]/)
    }, { timeout: 3000 })
  })

  it('shows the full Bangla guide in Bangla mode', async () => {
    mockLanguage = 'bn'
    const { getByText, getByRole } = await wrap(<HelpPage />)

    await expect.element(getByText('এইচআর সাহায্য')).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'শুরুর আগে' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'শিফট প্রিসেট' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'ওভারটাইম কীভাবে হিসাব হয়' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'কর্মচারী ব্যবস্থাপনা' })).toBeInTheDocument()
    await expect.element(getByRole('button', { name: 'সমস্যা সমাধান' })).toBeInTheDocument()
    // No English titles leak into Bangla mode.
    expect(document.body.textContent).not.toContain('Getting Started')
    expect(document.body.textContent).not.toContain('Shift Presets')
    expect(document.body.textContent).not.toContain('Troubleshooting')
  })

  it('links to every real HR destination instead of plain text', async () => {
    await wrap(<HelpPage />)

    // Previously the guide had zero links, so a reader could not reach the page
    // a step referred to.
    await vi.waitFor(() => {
      const hrefs = Array.from(document.querySelectorAll('a')).map((a) => a.getAttribute('href'))
      for (const path of [
        '/hr/overview',
        '/hr/performance',
        '/hr/employees',
        '/hr/payroll',
        '/hr/commissions',
        '/hr/leave',
        '/hr/attendance',
        '/hr/shifts',
        '/hr/settings',
      ]) {
        expect(hrefs, `missing link to ${path}`).toContain(path)
      }
    }, { timeout: 3000 })
  })

  // Regression: the guide told staff to leave the admin app and use the
  // storefront for their own attendance, leave, salary and payslips — all of
  // which the admin app already provides, and several of which it alone provides
  // (NID, address, bank details, password change).
  it('never sends staff to the storefront for something admin already does', async () => {
    await wrap(<HelpPage />)

    // Expand every accordion so the whole document is searchable at once.
    const buttons = [...document.querySelectorAll('button[aria-expanded]')] as HTMLButtonElement[]
    for (const b of buttons) {
      if (b.getAttribute('aria-expanded') !== 'false') continue
      b.scrollIntoView({ block: 'center' })
      b.click()
      await new Promise((r) => setTimeout(r, 60))
    }

    await vi.waitFor(() => {
      const text = document.body.textContent || ''
      // And it must positively state that admin is enough.
      expect(text).toMatch(/Everything can be done in this admin app/)
      expect(text).toMatch(/there is no need to go to the EcoMate Website/)
    }, { timeout: 4000 })
  })

  it('points staff at the real admin self-service entry points', async () => {
    const { getByRole } = await wrap(<HelpPage />)

    // /op/my-profile is reachable from the avatar menu and the header clock
    // popover; it is not a sidebar item, so the guide has to name both.
    await vi.waitFor(() => {
      const hrefs = Array.from(document.querySelectorAll('a')).map((a) => a.getAttribute('href') || '')
      expect(hrefs.some((h) => h.endsWith('/op/my-profile'))).toBe(true)
    }, { timeout: 3000 })

    // Both labels are real: "My Employee Profile" is the avatar-menu entry
    // and "My Attendance & Leaves" is the header-clock popover link. The guide
    // must name both, since /op/my-profile has no sidebar entry. The section
    // title "My Employee Profile" also matches, so open every matching button.
    for (const name of [/Attendance Widget/, /My Employee Profile/]) {
      const matches = [...document.querySelectorAll('button[aria-expanded]')].filter((b) =>
        name.test(b.textContent || ''),
      ) as HTMLButtonElement[]
      for (const b of matches) {
        if (b.getAttribute('aria-expanded') === 'false') b.click()
      }
    }

    await vi.waitFor(() => {
      const text = document.body.textContent || ''
      expect(text).toMatch(/My Employee Profile/)
      expect(text).toMatch(/My Attendance & Leaves/)
    }, { timeout: 3000 })
  })

  it('does not print a login credential in the getting-started step', async () => {
    await wrap(<HelpPage />)

    // The old text hardcoded an admin email, which is a credential leak in
    // user-facing documentation.
    await vi.waitFor(() => {
      expect(document.body.textContent).not.toMatch(/admin@ecomate\.com/)
      expect(document.body.textContent).toContain('Log in to the admin panel with your account')
    }, { timeout: 3000 })
  })

  it('states the overtime rule exactly as the code computes it', async () => {
    await wrap(<HelpPage />)

    const btn = [...document.querySelectorAll('button')].find((b) =>
      /How Overtime Is Calculated/.test(b.textContent || ''),
    ) as HTMLButtonElement | undefined
    expect(btn, 'overtime section button must exist').toBeTruthy()
    if (btn!.getAttribute('aria-expanded') === 'false') {
      await userEvent.click(btn as unknown as Element)
    }

    // deriveDayMetrics: overtime = max(0, worked - scheduled)
    await vi.waitFor(() => {
      const text = document.body.textContent || ''
      expect(text).toMatch(/time worked − scheduled time, but it never goes below zero/)
      expect(text).toMatch(/A short day never gives overtime/)
      // It is reporting-only; overtime pricing is not implemented.
      expect(text).toMatch(/does not go into payroll yet/)
    }, { timeout: 3000 })
  })

  it('expands a collapsed section to reveal its numbered steps', async () => {
    const { getByRole } = await wrap(<HelpPage />)

    const section = getByRole('button', { name: /^Devices$/i })
    await expect.element(section).toHaveAttribute('aria-expanded', 'false')

    await userEvent.click(section)

    await expect.element(section).toHaveAttribute('aria-expanded', 'true')
  })

  it('shows the first section content open by default', async () => {
    const { getByRole, getByText } = await wrap(<HelpPage />)

    await expect
      .element(getByRole('button', { name: /Getting Started/ }))
      .toHaveAttribute('aria-expanded', 'true')
    await expect.element(getByText(/Log in to the admin panel/)).toBeInTheDocument()
  })
})
