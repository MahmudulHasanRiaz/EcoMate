import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const mockGet = vi.hoisted(() => vi.fn())
const mockPut = vi.hoisted(() => vi.fn())
const mockPost = vi.hoisted(() => vi.fn())
const mockNavigate = vi.hoisted(() => vi.fn())
const featureState = vi.hoisted(() => ({ twoFactor: true }))

vi.mock('@/lib/api-client', () => ({
  apiClient: { get: mockGet, put: mockPut, post: mockPost },
}))
vi.mock('@/lib/better-auth-client', () => ({
  authClient: {
    useSession: () => ({
      data: { user: { twoFactorEnabled: false } },
      refetch: vi.fn(),
    }),
    twoFactor: {
      enable: vi.fn(),
      verifyTotp: vi.fn(),
      generateBackupCodes: vi.fn(),
      disable: vi.fn(),
    },
  },
}))
vi.mock('@/context/features-provider', () => ({
  useFeatures: () => ({
    features: featureState.twoFactor ? ['two_factor_auth'] : [],
    planName: 'Trial',
    accessState: 'full',
    hasFeature: (key: string) =>
      featureState.twoFactor && key === 'two_factor_auth',
    loading: false,
    error: null,
  }),
}))
vi.mock('@tanstack/react-router', () => ({
  useBlocker: () => ({ status: 'idle', proceed: vi.fn(), reset: vi.fn() }),
  useNavigate: () => mockNavigate,
  useLocation: () => ({
    href: '/admin/op/settings/personal?section=security',
    pathname: '/op/settings/personal',
  }),
}))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

import { PersonalSettings } from './personal-settings'
import { ThemeProvider } from '@/context/theme-provider'

function wrap(section: 'profile' | 'security' | 'preferences') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <PersonalSettings initialSection={section} />
      </ThemeProvider>
    </QueryClientProvider>
  )
}

describe('PersonalSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    featureState.twoFactor = true
    mockGet.mockResolvedValue({
      data: {
        id: 'u-1',
        firstName: 'Rahim',
        lastName: 'Ahmed',
        username: 'rahim',
        email: 'rahim@ecomate.com',
        phoneNumber: '+8801700000000',
        role: 'employee',
        isEmployee: true,
      },
    })
  })

  it('profile section shows real identity fields and no fake tabs', async () => {
    const screen = await wrap('profile')
    await expect.element(screen.getByLabelText('First name')).toBeVisible()
    await expect.element(screen.getByLabelText('Email')).toBeVisible()
    await expect.element(screen.getByLabelText('Phone')).toBeVisible()
    const text = screen.container.textContent || ''
    expect(screen.container.querySelectorAll('h1').length).toBe(1)
    expect(screen.container.querySelector('h1')?.textContent).toBe(
      'Profile Settings'
    )
    expect(text).toContain('Rahim Ahmed')
    expect(text).toContain('rahim@ecomate.com')
    expect(text).not.toContain('Your account, security and preferences')
    expect(text).not.toContain('Your name and contact details')
    expect(text).not.toContain('Display')
    expect(text).not.toContain('Notifications')
    expect(text).not.toContain('Bio')
    expect(text).not.toContain('Font')
  })

  it('security deep link opens password section', async () => {
    const screen = await wrap('security')
    // Password inputs have no textbox ARIA role, so Vitest's getByLabelText
    // (which resolves through role=textbox) can never find them. Assert on
    // the labelled inputs directly once the profile query settles.
    await vi.waitFor(() => {
      const current = screen.container.querySelector<HTMLInputElement>(
        '#security-current-password'
      )
      const next = screen.container.querySelector<HTMLInputElement>(
        '#security-new-password'
      )
      expect(current).not.toBeNull()
      expect(next).not.toBeNull()
      expect(current?.type).toBe('password')
      expect(next?.type).toBe('password')
      expect(current?.offsetParent).not.toBeNull()
      expect(next?.offsetParent).not.toBeNull()
      expect(
        screen.container.querySelector(
          "label[for='security-current-password']"
        )?.textContent
      ).toContain('Current password')
      expect(
        screen.container.querySelector("label[for='security-new-password']")
          ?.textContent
      ).toContain('New password')
    })
  })

  it('security section shows two-factor setup when the plan includes it', async () => {
    const screen = await wrap('security')
    await vi.waitFor(() => {
      const text = screen.container.textContent || ''
      expect(text).toContain('Two-factor authentication')
      expect(text).toContain('Set up two-factor authentication')
      expect(
        screen.container.querySelector('#totp-password')
      ).not.toBeNull()
    })
  })

  it('security section hides two-factor when the plan excludes it, password stays', async () => {
    featureState.twoFactor = false
    const screen = await wrap('security')
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('#security-current-password')
      ).not.toBeNull()
    })
    const text = screen.container.textContent || ''
    expect(text).not.toContain('Two-factor authentication')
    expect(text).not.toContain('Set up two-factor authentication')
    expect(text).toContain('Current password')
  })

  it('preferences theme syncs the real app theme', async () => {
    const screen = await wrap('preferences')
    await userEvent.click(screen.getByRole('radio', { name: /Dark/ }))
    await vi.waitFor(() => {
      expect(document.documentElement.classList.contains('dark')).toBe(true)
    })
    await userEvent.click(screen.getByRole('radio', { name: /Light/ }))
    await vi.waitFor(() => {
      expect(document.documentElement.classList.contains('light')).toBe(true)
    })
  })
})
