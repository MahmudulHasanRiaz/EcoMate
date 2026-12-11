import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { SocialSignIn } from './social-sign-in'
import { sessionRedirect } from '@/lib/session-redirect'
import type { SocialProviderId } from '../../branding'

/**
 * Phase 3 (D9=B): Google / GitHub / Facebook sign-in buttons, wired to
 * the central service's BA built-in OAuth config.
 *
 * Login round 3: the row renders ONLY the providers actually
 * configured on the central service (`branding.socialProviders`,
 * from GET /system-settings/branding) — an unconfigured provider
 * never renders. The buttons show the provider NAME now, and their
 * layout follows the count: 3 or 2 side by side, 1 big full-width
 * "Login with Google". Zero configured = no row at all, not even
 * the "or" divider.
 *
 * Central redirect: a click navigates top-level to the central
 * start page (`branding.centralAuthHost` + `/auth/social/start`) —
 * never `authClient.signIn.social` on the tenant host. The
 * navigation goes through the `sessionRedirect` seam so tests can
 * spy on it instead of navigating the test iframe away. There is no
 * custom-domain hint anymore: social works on custom domains via
 * the central callback.
 */

const brandingProviders = vi.hoisted(() => ({
  value: ['google', 'github', 'facebook'] as SocialProviderId[],
}))

const brandingHost = vi.hoisted(() => ({
  value: 'https://auth.staging.em.commercians.com',
}))

vi.mock('../../use-public-branding', () => ({
  usePublicBranding: () => ({
    branding: {
      socialProviders: brandingProviders.value,
      centralAuthHost: brandingHost.value,
    },
    isLoading: false,
    isError: false,
  }),
}))

describe('SocialSignIn (Phase 3)', () => {
  let assignSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    brandingProviders.value = ['google', 'github', 'facebook']
    brandingHost.value = 'https://auth.staging.em.commercians.com'
    assignSpy = vi.spyOn(sessionRedirect, 'assign').mockImplementation(() => {})
  })

  it('renders three named buttons side by side and no custom-domain hint', async () => {
    const screen = await render(<SocialSignIn />)

    // Named buttons: the provider name is visible text now.
    await expect.element(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
    await expect.element(screen.getByRole('button', { name: 'Continue with GitHub' })).toBeInTheDocument()
    await expect.element(screen.getByRole('button', { name: 'Continue with Facebook' })).toBeInTheDocument()
    await expect.element(screen.getByText('Google')).toBeInTheDocument()
    await expect.element(screen.getByText('Facebook')).toBeInTheDocument()
    // Central redirect: the old custom-domain hint is gone entirely.
    expect(screen.container.textContent).not.toContain('main address')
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

  it('never renders Apple or X — they are not configured', async () => {
    const screen = await render(<SocialSignIn />)

    const apple = await screen.getByRole('button', { name: /Apple/ }).all()
    expect(apple.length).toBe(0)
    expect(screen.container.textContent).not.toContain('Apple')
    expect(screen.container.textContent).not.toContain(' X ')
  })

  it('navigates to the central start page for Google, with the tenant return-to', async () => {
    const screen = await render(<SocialSignIn redirectTo='/op/orders' />)

    await userEvent.click(screen.getByRole('button', { name: 'Continue with Google' }))

    expect(assignSpy).toHaveBeenCalledWith(
      'https://auth.staging.em.commercians.com/auth/social/start?provider=google&rt=' +
        encodeURIComponent(`${window.location.origin}/admin/op/orders`),
    )
  })

  it('navigates to the central start page for GitHub, landing on / by default', async () => {
    const screen = await render(<SocialSignIn />)

    await userEvent.click(screen.getByRole('button', { name: 'Continue with GitHub' }))

    expect(assignSpy).toHaveBeenCalledWith(
      'https://auth.staging.em.commercians.com/auth/social/start?provider=github&rt=' +
        encodeURIComponent(`${window.location.origin}/admin/`),
    )
  })

  it('navigates to the central start page for Facebook', async () => {
    const screen = await render(<SocialSignIn />)

    await userEvent.click(screen.getByRole('button', { name: 'Continue with Facebook' }))

    expect(assignSpy).toHaveBeenCalledWith(
      expect.stringContaining('/auth/social/start?provider=facebook&rt='),
    )
  })

  it('disables the other buttons while one provider is pending', async () => {
    const screen = await render(<SocialSignIn />)

    await userEvent.click(screen.getByRole('button', { name: 'Continue with Google' }))

    // The click navigates (mocked), but the pending state disables the rest.
    await expect
      .element(screen.getByRole('button', { name: 'Continue with GitHub' }))
      .toBeDisabled()
  })
})
