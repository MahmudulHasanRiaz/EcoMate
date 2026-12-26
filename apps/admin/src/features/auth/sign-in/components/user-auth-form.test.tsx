import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, type RenderResult } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { UserAuthForm } from './user-auth-form'
import { useAuthStore } from '@/stores/auth-store'
import { sessionRedirect } from '@/lib/session-redirect'
import {
  DEFAULT_LOGIN_METHODS,
  type LoginMethods,
  type PublicBranding,
} from '../../branding'

/**
 * Login round 2: the sign-in methods shown (and the default that
 * opens) come from the tenant's `login_methods` setting via
 * usePublicBranding. The hook is mocked here with a mutable value
 * (null = branding not loaded yet → the form's defaults apply).
 */
const brandingMethods = vi.hoisted(() => ({
  value: null as LoginMethods | null,
}))

// Configured social providers for the mocked branding (login round
// 3) — empty by default so the social row stays out of the way
// unless a test opts in.
const brandingSocialProviders = vi.hoisted(() => ({
  value: [] as import('../../branding').SocialProviderId[],
}))

vi.mock('../../use-public-branding', () => ({
  usePublicBranding: () => ({
    branding: brandingMethods.value
      ? ({
          loginMethods: brandingMethods.value,
          socialProviders: brandingSocialProviders.value,
          centralAuthHost: 'https://auth.staging.em.commercians.com',
        } as unknown as PublicBranding)
      : null,
    isLoading: false,
    isError: false,
  }),
}))

/**
 * Phase 3: sign-in goes through `authClient.signIn.email()` (BA client),
 * the tenant profile comes from `GET /auth/me`, and there is no access
 * token to store. A TOTP-enabled user gets TWO_FACTOR_REQUIRED and sees
 * the challenge screen instead of an error.
 *
 * Login polish: email-first, one step at a time — step 1 is ONLY the
 * email field + Continue; step 2 is the password field (with the
 * Password / Email-code choice as a subtle switcher link, not tabs).
 */

const navigate = vi.hoisted(() => vi.fn())
const signInEmail = vi.hoisted(() => vi.fn())
const signInEmailOtp = vi.hoisted(() => vi.fn())
const sendVerificationOtp = vi.hoisted(() => vi.fn())
const sendPhoneOtp = vi.hoisted(() => vi.fn())
const verifyPhoneNumber = vi.hoisted(() => vi.fn())
const verifyTotp = vi.hoisted(() => vi.fn())
const verifyBackupCode = vi.hoisted(() => vi.fn())
const signOut = vi.hoisted(() => vi.fn())
const refetchSession = vi.hoisted(() => vi.fn())
const getMe = vi.hoisted(() => vi.fn())
const toastError = vi.hoisted(() => vi.fn())
const toastSuccess = vi.hoisted(() => vi.fn())

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  Link: ({ children, to, className }: { children?: React.ReactNode; to: string; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
}))

vi.mock('sonner', () => ({
  toast: { error: toastError, success: toastSuccess },
}))

vi.mock('@/lib/better-auth-client', () => ({
  authClient: {
    signIn: {
      email: signInEmail,
      emailOtp: signInEmailOtp,
    },
    emailOtp: { sendVerificationOtp },
    phoneNumber: { sendOtp: sendPhoneOtp, verify: verifyPhoneNumber },
    twoFactor: { verifyTotp, verifyBackupCode },
    signOut,
    useSession: () => ({
      data: null,
      isPending: false,
      isRefetching: false,
      error: null,
      refetch: refetchSession,
    }),
  },
}))

vi.mock('@/lib/api-client', () => ({
  apiClient: { get: getMe },
}))

const staffProfile = {
  id: 'u1',
  email: 'admin@example.com',
  role: 'admin',
  permissions: ['view_hr'],
}

/** Step 1 (email + Continue) then step 2 (password + Sign in). */
async function fillAndSubmit(email: string, password: string): Promise<RenderResult> {
  const screen = await render(<UserAuthForm />)
  await userEvent.fill(screen.getByLabelText('Email address'), email)
  await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))
  await userEvent.fill(screen.getByLabelText('Password', { exact: true }), password)
  await userEvent.click(screen.getByRole('button', { name: 'Sign in', exact: true }))
  return screen
}

/** Step 1 only, then the "Email me a sign-in code instead" switcher. */
async function goToOtpCodeStep(email: string): Promise<RenderResult> {
  const screen = await render(<UserAuthForm />)
  await userEvent.fill(screen.getByLabelText('Email address'), email)
  await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))
  await userEvent.click(screen.getByText('Email me a sign-in code instead'))
  await vi.waitFor(() =>
    expect(sendVerificationOtp).toHaveBeenCalledWith({
      email,
      type: 'sign-in',
    }),
  )
  return screen
}

describe('UserAuthForm (Phase 3)', () => {
  let assignSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    brandingMethods.value = null
    brandingSocialProviders.value = []
    useAuthStore.getState().auth.reset()
    assignSpy = vi.spyOn(sessionRedirect, 'assign').mockImplementation(() => {})
    signInEmail.mockResolvedValue({ error: null })
    signInEmailOtp.mockResolvedValue({ error: null })
    sendVerificationOtp.mockResolvedValue({ error: null })
    sendPhoneOtp.mockResolvedValue({ error: null })
    verifyPhoneNumber.mockResolvedValue({ error: null })
    verifyTotp.mockResolvedValue({ error: null })
    verifyBackupCode.mockResolvedValue({ error: null })
    signOut.mockResolvedValue({})
    refetchSession.mockResolvedValue(undefined)
    getMe.mockResolvedValue({ data: staffProfile })
  })

  it('step 1 shows ONLY the email field + Continue (no password yet)', async () => {
    const screen = await render(<UserAuthForm />)

    await expect.element(screen.getByLabelText('Email address')).toBeInTheDocument()
    await expect.element(screen.getByRole('button', { name: 'Continue', exact: true })).toBeInTheDocument()
    const passwords = await screen.getByLabelText('Password', { exact: true }).all()
    expect(passwords.length).toBe(0)
    // No method tabs — the choice lives on step 2 as a switcher link.
    const tablists = await screen.getByRole('tablist').all()
    expect(tablists.length).toBe(0)
    const tabs = await screen.getByRole('tab').all()
    expect(tabs.length).toBe(0)
  })

  it('shows the email validation error when submitting an empty step 1', async () => {
    const screen = await render(<UserAuthForm />)
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))

    await expect.element(screen.getByText('Please enter your email.')).toBeInTheDocument()
    expect(signInEmail).not.toHaveBeenCalled()
  })

  it('shows the password validation error on an empty step 2', async () => {
    const screen = await render(<UserAuthForm />)
    await userEvent.fill(screen.getByLabelText('Email address'), 'admin@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))
    await userEvent.click(screen.getByRole('button', { name: 'Sign in', exact: true }))

    await expect.element(screen.getByText('Please enter your password.')).toBeInTheDocument()
    expect(signInEmail).not.toHaveBeenCalled()
  })

  it('rejects a password shorter than 6 characters', async () => {
    const screen = await render(<UserAuthForm />)
    await userEvent.fill(screen.getByLabelText('Email address'), 'admin@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))
    await userEvent.fill(screen.getByLabelText('Password', { exact: true }), 'abc')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in', exact: true }))

    await expect
      .element(screen.getByText('Password must be at least 6 characters long.'))
      .toBeInTheDocument()
    expect(signInEmail).not.toHaveBeenCalled()
  })

  it('signs in, loads the tenant profile, and navigates into the app', async () => {
    await fillAndSubmit('admin@example.com', 'correct horse battery')

    expect(signInEmail).toHaveBeenCalledWith({
      email: 'admin@example.com',
      password: 'correct horse battery',
    })
    expect(getMe).toHaveBeenCalledWith('/auth/me')
    expect(useAuthStore.getState().auth.user).toEqual(
      expect.objectContaining({ id: 'u1', role: 'admin', permissions: ['view_hr'] }),
    )
    expect(useAuthStore.getState().auth.isSignedIn).toBe(true)
    expect(navigate).toHaveBeenCalledWith({ to: '/', replace: true })
  })

  it('refreshes the client session cache before navigating after sign-in', async () => {
    // Live 2026-11-27: after a successful login the app stayed on the
    // sign-in page because the authenticated layout saw a stale cached
    // null session. The form refreshes the BA client's session cache
    // (fresh server check, no cookie cache) as part of completing the
    // sign-in, so the layout lands on a live session.
    await fillAndSubmit('admin@example.com', 'correct horse battery')

    expect(refetchSession).toHaveBeenCalledWith(
      expect.objectContaining({ query: { disableCookieCache: true } }),
    )
    expect(navigate).toHaveBeenCalledWith({ to: '/', replace: true })
  })

  it('navigates to redirectTo when provided', async () => {
    const screen = await render(<UserAuthForm redirectTo='/op/orders' />)
    await userEvent.fill(screen.getByLabelText('Email address'), 'admin@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))
    await userEvent.fill(screen.getByLabelText('Password', { exact: true }), 'correct horse battery')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in', exact: true }))

    expect(navigate).toHaveBeenCalledWith({ to: '/op/orders', replace: true })
  })

  it('shows the server error and stays signed out on invalid credentials', async () => {
    signInEmail.mockResolvedValue({
      error: { message: 'Invalid email or password', code: 'INVALID_EMAIL_OR_PASSWORD', status: 401 },
    })
    await fillAndSubmit('admin@example.com', 'wrong password')

    expect(toastError).toHaveBeenCalledWith('Invalid email or password')
    expect(useAuthStore.getState().auth.isSignedIn).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('shows the TOTP challenge screen on the 200 twoFactorRedirect response', async () => {
    signInEmail.mockResolvedValue({
      data: { twoFactorRedirect: true, twoFactorMethods: ['totp'] },
      error: null,
    })
    const screen = await fillAndSubmit('admin@example.com', 'correct horse battery')

    await expect
      .element(screen.getByText('Two-factor authentication is on for this account. Enter the 6-digit code from your authenticator app to continue.'))
      .toBeInTheDocument()
    expect(getMe).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('verifies the TOTP code and completes sign-in', async () => {
    signInEmail.mockResolvedValue({
      data: { twoFactorRedirect: true, twoFactorMethods: ['totp'] },
      error: null,
    })
    const screen = await fillAndSubmit('admin@example.com', 'correct horse battery')
    await expect
      .element(screen.getByText('Two-factor authentication is on for this account. Enter the 6-digit code from your authenticator app to continue.'))
      .toBeInTheDocument()

    const otpInput = screen.container.querySelector('input[autocomplete="one-time-code"]')
    expect(otpInput).not.toBeNull()
    await userEvent.fill(otpInput as HTMLInputElement, '123456')
    await userEvent.click(screen.getByText('Verify and sign in'))

    expect(verifyTotp).toHaveBeenCalledWith({ code: '123456', trustDevice: true })
    expect(useAuthStore.getState().auth.isSignedIn).toBe(true)
    expect(navigate).toHaveBeenCalledWith({ to: '/', replace: true })
  })

  it('verifies a recovery code from the challenge screen', async () => {
    signInEmail.mockResolvedValue({
      data: { twoFactorRedirect: true, twoFactorMethods: ['totp'] },
      error: null,
    })
    const screen = await fillAndSubmit('admin@example.com', 'correct horse battery')
    await userEvent.click(screen.getByText('Use a recovery code instead'))

    await userEvent.fill(screen.getByLabelText('Recovery code'), 'ABCDE-12345')
    await userEvent.click(screen.getByText('Verify and sign in'))

    expect(verifyBackupCode).toHaveBeenCalledWith({ code: 'ABCDE-12345' })
    expect(useAuthStore.getState().auth.isSignedIn).toBe(true)
    expect(navigate).toHaveBeenCalledWith({ to: '/', replace: true })
  })

  it('bounces a customer account out: banner, sign-out, no navigation', async () => {
    getMe.mockResolvedValue({
      data: { id: 'u9', email: 'shopper@example.com', role: 'customer', permissions: [] },
    })
    const screen = await fillAndSubmit('shopper@example.com', 'correct horse battery')

    await expect
      .element(screen.getByText('You are signed in with a customer account. Customer accounts cannot access the admin application.'))
      .toBeInTheDocument()
    expect(signOut).toHaveBeenCalled()
    expect(useAuthStore.getState().auth.isSignedIn).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('renders the three social buttons and navigates Google to the central start page', async () => {
    brandingMethods.value = {
      password: true,
      emailOtp: true,
      phoneOtp: false,
      default: 'password',
    }
    brandingSocialProviders.value = ['google', 'github', 'facebook']
    const screen = await render(<UserAuthForm />)

    // Named buttons (login round 3): the provider name is visible text.
    await expect.element(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
    await expect.element(screen.getByRole('button', { name: 'Continue with GitHub' })).toBeInTheDocument()
    await expect.element(screen.getByRole('button', { name: 'Continue with Facebook' })).toBeInTheDocument()
    // Central redirect: no custom-domain hint anywhere on the form.
    expect(screen.container.textContent).not.toContain('main address')

    await userEvent.click(screen.getByRole('button', { name: 'Continue with Google' }))
    expect(assignSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'https://auth.staging.em.commercians.com/auth/social/start?provider=google&rt=',
      ),
    )
  })

  it('OTP login: sends a code, verifies it, and completes sign-in', async () => {
    const screen = await goToOtpCodeStep('admin@example.com')

    const otpInput = screen.container.querySelector('input[autocomplete="one-time-code"]')
    expect(otpInput).not.toBeNull()
    await userEvent.fill(otpInput as HTMLInputElement, '123456')
    await userEvent.click(screen.getByText('Verify and sign in'))

    expect(signInEmailOtp).toHaveBeenCalledWith({
      email: 'admin@example.com',
      otp: '123456',
    })
    expect(useAuthStore.getState().auth.isSignedIn).toBe(true)
    expect(navigate).toHaveBeenCalledWith({ to: '/', replace: true })
  })

  it('OTP login: resend starts a 30-second cooldown, then requests a fresh code', async () => {
    const screen = await goToOtpCodeStep('admin@example.com')
    await vi.waitFor(() =>
      expect(sendVerificationOtp).toHaveBeenCalledTimes(1),
    )

    // Cooldown engages immediately: the button is disabled with a countdown.
    const resend = screen.getByRole('button', { name: /Resend code/ })
    await expect.element(resend).toBeDisabled()
    await expect.element(screen.getByText(/Resend code \(\d+s\)/)).toBeInTheDocument()

    // After the cooldown elapses the same button resends (rotates the code).
    await vi.waitFor(
      async () => {
        const btn = screen.getByRole('button', { name: /Resend code/ })
        await expect.element(btn).not.toBeDisabled()
      },
      { timeout: 34000 },
    )
    await userEvent.click(screen.getByRole('button', { name: 'Resend code' }))
    await vi.waitFor(() =>
      expect(sendVerificationOtp).toHaveBeenCalledTimes(2),
    )
    expect(sendVerificationOtp).toHaveBeenNthCalledWith(2, {
      email: 'admin@example.com',
      type: 'sign-in',
    })
  }, 45000)

  it('switches back from the code step to the password step', async () => {
    const screen = await goToOtpCodeStep('admin@example.com')

    await userEvent.click(screen.getByText('Use password instead'))
    await expect.element(screen.getByLabelText('Password', { exact: true })).toBeInTheDocument()
    await expect.element(screen.getByText('Email me a sign-in code instead')).toBeInTheDocument()
  })

  it('goes back to the email step from the password step', async () => {
    const screen = await render(<UserAuthForm />)
    await userEvent.fill(screen.getByLabelText('Email address'), 'admin@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))
    await expect.element(screen.getByText(/Signing in as/)).toBeInTheDocument()

    await userEvent.click(screen.getByText('Change'))
    await expect.element(screen.getByLabelText('Email address')).toBeInTheDocument()
    const passwords = await screen.getByLabelText('Password', { exact: true }).all()
    expect(passwords.length).toBe(0)
  })

  it('opens the email-OTP code step by default when emailOtp is the default method', async () => {
    brandingMethods.value = {
      password: true,
      emailOtp: true,
      phoneOtp: false,
      default: 'emailOtp',
    }
    const screen = await render(<UserAuthForm />)
    await userEvent.fill(screen.getByLabelText('Email address'), 'admin@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))

    // The code is sent straight from step 1 — no password step first.
    await vi.waitFor(() =>
      expect(sendVerificationOtp).toHaveBeenCalledWith({
        email: 'admin@example.com',
        type: 'sign-in',
      }),
    )
    const otpInput = screen.container.querySelector(
      'input[autocomplete="one-time-code"]',
    )
    expect(otpInput).not.toBeNull()
    const passwords = await screen.getByLabelText('Password', { exact: true }).all()
    expect(passwords.length).toBe(0)
  })

  it('hides the email-code switcher when email OTP is disabled', async () => {
    brandingMethods.value = {
      password: true,
      emailOtp: false,
      phoneOtp: false,
      default: 'password',
    }
    const screen = await render(<UserAuthForm />)
    await userEvent.fill(screen.getByLabelText('Email address'), 'admin@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))

    await expect.element(screen.getByLabelText('Password', { exact: true })).toBeInTheDocument()
    const switchers = await screen
      .getByText('Email me a sign-in code instead')
      .all()
    expect(switchers.length).toBe(0)
    expect(sendVerificationOtp).not.toHaveBeenCalled()
  })

  it('password disabled: the code step opens with no password switcher', async () => {
    brandingMethods.value = {
      password: false,
      emailOtp: true,
      phoneOtp: false,
      default: 'emailOtp',
    }
    const screen = await render(<UserAuthForm />)
    await userEvent.fill(screen.getByLabelText('Email address'), 'admin@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))

    await vi.waitFor(() =>
      expect(sendVerificationOtp).toHaveBeenCalledWith({
        email: 'admin@example.com',
        type: 'sign-in',
      }),
    )
    const switchers = await screen.getByText('Use password instead').all()
    expect(switchers.length).toBe(0)
  })

  it('falls back to the password step when the default email-OTP code cannot be sent', async () => {
    brandingMethods.value = {
      password: true,
      emailOtp: true,
      phoneOtp: false,
      default: 'emailOtp',
    }
    sendVerificationOtp.mockResolvedValue({
      error: { message: 'Mail service down' },
    })
    const screen = await render(<UserAuthForm />)
    await userEvent.fill(screen.getByLabelText('Email address'), 'admin@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))

    await expect.element(screen.getByLabelText('Password', { exact: true })).toBeInTheDocument()
    expect(toastError).toHaveBeenCalledWith('Mail service down')
    expect(toastError).toHaveBeenCalledTimes(1)
  })

  it('email-OTP only: a send failure stays on the email step with the error inline and one toast', async () => {
    brandingMethods.value = {
      password: false,
      emailOtp: true,
      phoneOtp: false,
      default: 'emailOtp',
    }
    sendVerificationOtp.mockResolvedValue({
      error: { message: 'Mail service down' },
    })
    const screen = await render(<UserAuthForm />)
    await userEvent.fill(screen.getByLabelText('Email address'), 'admin@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))

    await expect.element(screen.getByText('Mail service down')).toBeInTheDocument()
    await expect.element(screen.getByLabelText('Email address')).toBeInTheDocument()
    expect(toastError).toHaveBeenCalledTimes(1)
  })

  it('uses the password default while branding is still loading', async () => {
    // brandingMethods.value is null in beforeEach — the form's
    // DEFAULT_LOGIN_METHODS apply, so step 2 is the password step.
    expect(DEFAULT_LOGIN_METHODS.default).toBe('password')
    const screen = await render(<UserAuthForm />)
    await userEvent.fill(screen.getByLabelText('Email address'), 'admin@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))

    await expect.element(screen.getByLabelText('Password', { exact: true })).toBeInTheDocument()
    expect(sendVerificationOtp).not.toHaveBeenCalled()
  })

  // Phone OTP (login round 3) — the UI is built and settings-driven,
  // but unreachable live until an SMS provider exists (phoneOtp is
  // forced off by the normalizers). These tests drive it through the
  // mocked branding, the way the email-OTP tests do.
  const phoneDefaultMethods = {
    password: true,
    emailOtp: true,
    phoneOtp: true,
    default: 'phoneOtp',
  } as const

  it('phone OTP default: step 1 shows the phone field with the fixed +880 prefix', async () => {
    brandingMethods.value = { ...phoneDefaultMethods }
    const screen = await render(<UserAuthForm />)

    await expect.element(screen.getByLabelText('Phone number')).toBeInTheDocument()
    await expect.element(screen.getByText('+880')).toBeInTheDocument()
    const emails = await screen.getByLabelText('Email address').all()
    expect(emails.length).toBe(0)
    const passwords = await screen.getByLabelText('Password', { exact: true }).all()
    expect(passwords.length).toBe(0)
  })

  it('phone OTP: sends a code to +880…, verifies it, and completes sign-in', async () => {
    brandingMethods.value = { ...phoneDefaultMethods }
    const screen = await render(<UserAuthForm />)

    await userEvent.fill(screen.getByLabelText('Phone number'), '1712345678')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))

    await vi.waitFor(() =>
      expect(sendPhoneOtp).toHaveBeenCalledWith({
        phoneNumber: '+8801712345678',
      }),
    )
    await expect
      .element(screen.getByText('+8801712345678 — a 6-digit code was sent to this number.'))
      .toBeInTheDocument()
    const codeInput = screen.container.querySelector(
      'input[autocomplete="one-time-code"]',
    )
    expect(codeInput).not.toBeNull()
    await userEvent.fill(codeInput as HTMLInputElement, '123456')
    await userEvent.click(screen.getByText('Verify and sign in'))

    expect(verifyPhoneNumber).toHaveBeenCalledWith({
      phoneNumber: '+8801712345678',
      code: '123456',
    })
    expect(navigate).toHaveBeenCalled()
  })

  it('phone OTP: accepts a leading 0 and strips it', async () => {
    brandingMethods.value = { ...phoneDefaultMethods }
    const screen = await render(<UserAuthForm />)

    await userEvent.fill(screen.getByLabelText('Phone number'), '01712345678')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))

    await vi.waitFor(() =>
      expect(sendPhoneOtp).toHaveBeenCalledWith({
        phoneNumber: '+8801712345678',
      }),
    )
  })

  it('phone OTP: rejects an invalid number without sending', async () => {
    brandingMethods.value = { ...phoneDefaultMethods }
    const screen = await render(<UserAuthForm />)

    await userEvent.fill(screen.getByLabelText('Phone number'), '123')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))

    await expect
      .element(screen.getByText('Enter a valid mobile number, e.g. 1712345678.'))
      .toBeInTheDocument()
    expect(sendPhoneOtp).not.toHaveBeenCalled()
  })

  it('phone OTP: the code step offers "Use email sign-in instead" and returns to the email field', async () => {
    brandingMethods.value = { ...phoneDefaultMethods }
    const screen = await render(<UserAuthForm />)

    await userEvent.fill(screen.getByLabelText('Phone number'), '1712345678')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))
    await vi.waitFor(() =>
      expect(sendPhoneOtp).toHaveBeenCalled(),
    )

    await userEvent.click(screen.getByText('Use email sign-in instead'))
    await expect.element(screen.getByLabelText('Email address')).toBeInTheDocument()
    const phones = await screen.getByLabelText('Phone number').all()
    expect(phones.length).toBe(0)
  })

  it('phone OTP: falls back to the email first step when the code cannot be sent', async () => {
    brandingMethods.value = { ...phoneDefaultMethods }
    sendPhoneOtp.mockResolvedValue({
      error: { message: 'SMS service down' },
    })
    const screen = await render(<UserAuthForm />)

    await userEvent.fill(screen.getByLabelText('Phone number'), '1712345678')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))

    await expect.element(screen.getByLabelText('Email address')).toBeInTheDocument()
    expect(toastError).toHaveBeenCalledWith('SMS service down')
  })

  it('hides every phone switcher when phone OTP is disabled', async () => {
    brandingMethods.value = {
      password: true,
      emailOtp: true,
      phoneOtp: false,
      default: 'password',
    }
    const screen = await render(<UserAuthForm />)
    await userEvent.fill(screen.getByLabelText('Email address'), 'admin@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Continue', exact: true }))

    await expect.element(screen.getByLabelText('Password', { exact: true })).toBeInTheDocument()
    expect(
      await screen.getByText('Use phone sign-in code instead').all(),
    ).toHaveLength(0)

    await userEvent.click(screen.getByText('Email me a sign-in code instead'))
    await vi.waitFor(() => expect(sendVerificationOtp).toHaveBeenCalled())
    expect(
      await screen.getByText('Use phone sign-in code instead').all(),
    ).toHaveLength(0)
    expect(
      await screen.getByLabelText('Phone number').all(),
    ).toHaveLength(0)
  })

  it('OTP login: twoFactorRedirect routes to the challenge, never skippable', async () => {
    signInEmailOtp.mockResolvedValue({
      data: { twoFactorRedirect: true, twoFactorMethods: ['totp'] },
      error: null,
    })
    const screen = await goToOtpCodeStep('admin@example.com')
    const otpInput = screen.container.querySelector(
      'input[autocomplete="one-time-code"]',
    )
    await userEvent.fill(otpInput as HTMLInputElement, '123456')
    await userEvent.click(screen.getByText('Verify and sign in'))

    await expect
      .element(
        screen.getByText(
          'Two-factor authentication is on for this account. Enter the 6-digit code from your authenticator app to continue.',
        ),
      )
      .toBeInTheDocument()
    expect(await screen.getByText('Skip for now').all()).toHaveLength(0)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('optional policy prompt: setup stage with Skip, skip signs in', async () => {
    getMe.mockResolvedValue({
      data: {
        ...staffProfile,
        mfaPolicy: 'optional',
        mfaEnabled: false,
        mfaSetupPrompt: true,
      },
    })
    const screen = await fillAndSubmit(
      'admin@example.com',
      'correct horse battery',
    )
    await expect
      .element(screen.getByText('Set up two-factor authentication'))
      .toBeInTheDocument()
    expect(navigate).not.toHaveBeenCalled()
    await userEvent.click(screen.getByText('Skip for now'))
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({ to: '/', replace: true }),
    )
  })

  it('required policy prompt: setup stage with no Skip', async () => {
    getMe.mockResolvedValue({
      data: {
        ...staffProfile,
        mfaPolicy: 'required',
        mfaRequired: true,
        mfaEnabled: false,
        mfaSetupPrompt: true,
      },
    })
    const screen = await fillAndSubmit(
      'admin@example.com',
      'correct horse battery',
    )
    await expect
      .element(
        screen.getByText(
          'Two-factor authentication is required for your role.',
        ),
      )
      .toBeInTheDocument()
    expect(await screen.getByText('Skip for now').all()).toHaveLength(0)
    expect(navigate).not.toHaveBeenCalled()
  })
})
