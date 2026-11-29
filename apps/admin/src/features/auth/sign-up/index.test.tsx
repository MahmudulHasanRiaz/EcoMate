import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { SignUp } from './index'
import {
  DEFAULT_BRAND_COLORS,
  DEFAULT_LOGIN_METHODS,
  type PublicBranding,
  type SocialProviderId,
} from '../branding'

/**
 * Login round 3: the sign-up page was never restructured to the new
 * design — now it is the same language as the redesigned sign-in:
 * one compact 400px floating card, brand header (EcoMate-logo
 * fallback) first inside the card, the same configured-only social
 * row, the same bottom strips, Terms / Privacy in the page footer
 * only. Behaviour is unchanged (the form itself is covered by
 * sign-up-form.test.tsx).
 */

const brandingState = vi.hoisted(() => ({
  value: null as PublicBranding | null,
}))

const signInSocial = vi.hoisted(() => vi.fn())

vi.mock('../use-public-branding', () => ({
  usePublicBranding: () => ({
    branding: brandingState.value,
    isLoading: false,
    isError: false,
  }),
}))

vi.mock('@/lib/better-auth-client', () => ({
  authClient: {
    signUp: { email: vi.fn() },
    signIn: { social: signInSocial },
    signOut: vi.fn(),
  },
}))

vi.mock('@/lib/api-client', () => ({
  apiClient: { put: vi.fn() },
}))

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  Link: ({
    children,
    to,
    className,
  }: {
    children?: React.ReactNode
    to: string
    className?: string
  }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}))

function makeBranding(overrides: Partial<PublicBranding>): PublicBranding {
  return {
    storeName: 'Features Test Store',
    adminTitle: '',
    adminFavicon: '',
    adminTagline: '',
    storefrontFavicon: '',
    storefrontOgImage: '',
    storeLogo: '',
    seoTitle: '',
    seoDescription: '',
    colors: DEFAULT_BRAND_COLORS,
    display: 'name',
    loginMethods: DEFAULT_LOGIN_METHODS,
    socialProviders: [] as SocialProviderId[],
    ...overrides,
  }
}

describe('SignUp page (login round 3 redesign)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    signInSocial.mockResolvedValue({ error: null })
    brandingState.value = makeBranding({})
  })

  it('renders the same compact card: brand header, one short title, form, footer strips', async () => {
    const screen = await render(<SignUp />)

    // Brand header inside the card — no logo set up, so the EcoMate
    // logo above the store name (round 3 fallback).
    await expect
      .element(screen.getByRole('heading', { name: 'Features Test Store' }))
      .toBeInTheDocument()
    expect(screen.container.querySelector('svg#ecomate-logo')).not.toBeNull()

    // One short title, no description paragraph.
    await expect
      .element(screen.getByRole('heading', { name: 'Create an account' }))
      .toBeInTheDocument()
    expect(screen.container.textContent).not.toContain(
      'Enter your email and password to create an account',
    )

    // The form itself renders (first/last name + submit).
    await expect.element(screen.getByLabelText('First Name')).toBeInTheDocument()
    await expect
      .element(screen.getByRole('button', { name: 'Create Account' }))
      .toBeInTheDocument()

    // Bottom strips: sign-in link row + distinct secured strip.
    await expect
      .element(screen.getByText(/Already have an account?/))
      .toBeInTheDocument()
    await expect.element(screen.getByText('Secured by EcoMate')).toBeInTheDocument()

    // Terms / Privacy live in the PAGE footer only — never inside
    // the card.
    const card = screen.container.querySelector('[data-slot="card"]')
    expect(card).not.toBeNull()
    expect(card?.textContent).not.toContain('Terms of Service')
    expect(card?.textContent).not.toContain('Privacy Policy')
    expect(screen.container.textContent).toContain('Terms of Service')
  })

  it('renders no social row when zero providers are configured', async () => {
    const screen = await render(<SignUp />)

    const buttons = await screen
      .getByRole('button', { name: /Google|GitHub|Facebook/ })
      .all()
    expect(buttons.length).toBe(0)
    // The "or" divider is an exact-text <span> — substring matches
    // ("Store", "Password") do not count.
    expect(await screen.getByText('or', { exact: true }).all()).toHaveLength(0)
  })

  it('renders the single-provider "Sign up with Google" button when only Google is configured', async () => {
    brandingState.value = makeBranding({ socialProviders: ['google'] })
    const screen = await render(<SignUp />)

    await expect
      .element(screen.getByRole('button', { name: 'Sign up with Google' }))
      .toBeInTheDocument()
    await expect.element(screen.getByText('or', { exact: true })).toBeInTheDocument()
  })
})
