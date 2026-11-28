import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { SocialSignIn } from './social-sign-in'
import type { SocialProviderId } from '../../branding'

/**
 * Phase 3 (D9=B): Google / GitHub / Facebook sign-in buttons, wired to
 * the central service's BA built-in OAuth config. Social works only on
 * the fixed host set (providers forbid wildcard redirect URIs).
 *
 * Login round 3: the row renders ONLY the providers actually
 * configured on the central service (`branding.socialProviders`,
 * from GET /system-settings/branding) — an unconfigured provider
 * never renders. The buttons show the provider NAME now, and their
 * layout follows the count: 3 or 2 side by side, 1 big full-width
 * "Login with Google". Zero configured = no row at all, not even
 * the "or" divider.
 */

const signInSocial = vi.hoisted(() => vi.fn())
const toastError = vi.hoisted(() => vi.fn())

const brandingProviders = vi.hoisted(() => ({
  value: ['google', 'github', 'facebook'] as SocialProviderId[],
}))

vi.mock('@/lib/better-auth-client', () => ({
  authClient: { signIn: { social: signInSocial } },
}))

vi.mock('sonner', () => ({
  toast: { error: toastError },
}))

vi.mock('../../use-public-branding', () => ({
  usePublicBranding: () => ({
    branding: { socialProviders: brandingProviders.value },
    isLoading: false,
    isError: false,
  }),
}))

describe('SocialSignIn (Phase 3)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    signInSocial.mockResolvedValue({ error: null })
    brandingProviders.value = ['google', 'github', 'facebook']
  })

  it('renders three named buttons side by side and NO custom-domain hint by default', async () => {
    const screen = await render(<SocialSignIn />)

    // Named buttons: the provider name is visible text now.
    await expect.element(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
    await expect.element(screen.getByRole('button', { name: 'Continue with GitHub' })).toBeInTheDocument()
    await expect.element(screen.getByRole('button', { name: 'Continue with Facebook' })).toBeInTheDocument()
    await expect.element(screen.getByText('Google')).toBeInTheDocument()
    await expect.element(screen.getByText('Facebook')).toBeInTheDocument()
    // Login polish: the default view stays Clerk-clean — the hint
    // shows only after a social failure (see next test).
    const hints = await screen.getByText(/Social sign-in works on your store's main address/).all()
    expect(hints.length).toBe(0)
    await expect.element(screen.getByText('or')).toBeInTheDocument()
  })

  it('renders two named buttons side by side when only two are configured', async () => {
    brandingProviders.value = ['google', 'facebook']
    const screen = await render(<SocialSignIn />)

    await expect.element(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
    await expect.element(screen.getByRole('button', { name: 'Continue with Facebook' })).toBeInTheDocument()
    const github = await screen.getByRole('button', { name: 'Continue with GitHub' }).all()
    expect(github.length).toBe(0)
    await expect.element(screen.getByText('or')).toBeInTheDocument()
  })

  it('renders ONE big full-width "Login with Google" button when only one is configured', async () => {
    brandingProviders.value = ['google']
    const screen = await render(<SocialSignIn />)

    const button = screen.getByRole('button', { name: 'Login with Google' })
    await expect.element(button).toBeInTheDocument()
    await expect.element(screen.getByText('Login with Google')).toBeInTheDocument()
    const github = await screen.getByRole('button', { name: 'Continue with GitHub' }).all()
    expect(github.length).toBe(0)
    // Still a social row: the "or" divider stays.
    await expect.element(screen.getByText('or')).toBeInTheDocument()
  })

  it('renders "Sign up with Google" for the single button on the sign-up page', async () => {
    brandingProviders.value = ['github']
    const screen = await render(<SocialSignIn mode='sign-up' />)

    await expect
      .element(screen.getByRole('button', { name: 'Sign up with GitHub' }))
      .toBeInTheDocument()
  })

  it('renders NOTHING — no buttons, no divider — when zero providers are configured', async () => {
    brandingProviders.value = []
    const screen = await render(<SocialSignIn />)

    const buttons = await screen.getByRole('button').all()
    expect(buttons.length).toBe(0)
    const dividers = await screen.getByText('or', { exact: true }).all()
    expect(dividers.length).toBe(0)
  })

  it('still shows the custom-domain hint with zero providers configured (the hint is URL-driven, not provider-driven)', async () => {
    brandingProviders.value = []
    const screen = await render(<SocialSignIn showCustomDomainHint />)

    // Regression (login round 3): the zero-provider early return used
    // to swallow the hint too, so `?error=access_denied` showed nothing.
    await expect
      .element(screen.getByText(/Social sign-in works on your store's main address/))
      .toBeInTheDocument()
    const buttons = await screen.getByRole('button').all()
    expect(buttons.length).toBe(0)
    // Exact match: the hint text itself contains "or" ("works"), so a
    // substring query would false-positive here.
    const dividers = await screen.getByText('or', { exact: true }).all()
    expect(dividers.length).toBe(0)
  })

  it('never renders Apple or X — they are not configured', async () => {
    const screen = await render(<SocialSignIn />)

    const apple = await screen.getByRole('button', { name: /Apple/ }).all()
    expect(apple.length).toBe(0)
    expect(screen.container.textContent).not.toContain('Apple')
    expect(screen.container.textContent).not.toContain(' X ')
  })

  it('shows the custom-domain hint only when a social button failed', async () => {
    const screen = await render(<SocialSignIn showCustomDomainHint />)

    await expect
      .element(screen.getByText(/Social sign-in works on your store's main address/))
      .toBeInTheDocument()
  })

  it('starts Google sign-in with the sign-in callback URLs', async () => {
    const screen = await render(<SocialSignIn redirectTo='/op/orders' />)

    await userEvent.click(screen.getByRole('button', { name: 'Continue with Google' }))

    expect(signInSocial).toHaveBeenCalledWith({
      provider: 'google',
      callbackURL: `${window.location.origin}/admin/op/orders`,
      errorCallbackURL: `${window.location.origin}/admin/sign-in`,
    })
  })

  it('wires GitHub to its provider', async () => {
    const screen = await render(<SocialSignIn />)

    await userEvent.click(screen.getByRole('button', { name: 'Continue with GitHub' }))
    expect(signInSocial).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'github' }),
    )
  })

  it('wires Facebook to its provider', async () => {
    // A successful social start disables the other buttons (pending
    // provider), so each provider gets its own render.
    const screen = await render(<SocialSignIn />)

    await userEvent.click(screen.getByRole('button', { name: 'Continue with Facebook' }))
    expect(signInSocial).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'facebook' }),
    )
  })

  it('shows an inline error when the provider redirect cannot start', async () => {
    signInSocial.mockResolvedValue({ error: { message: 'provider down' } })
    const screen = await render(<SocialSignIn />)

    await userEvent.click(screen.getByRole('button', { name: 'Continue with Google' }))

    expect(toastError).toHaveBeenCalledWith(
      'Could not start google sign-in. Please try email sign-in instead.',
    )
  })
})
