import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { sessionRedirect } from '../../lib/session-redirect'

const { signInEmail, signInEmailOtp, sendVerificationOtp, verifyTotp, verifyBackupCode, signOut, apiGet } =
  vi.hoisted(() => ({
    signInEmail: vi.fn(),
    signInEmailOtp: vi.fn(),
    sendVerificationOtp: vi.fn(),
    verifyTotp: vi.fn(),
    verifyBackupCode: vi.fn(),
    signOut: vi.fn(() => Promise.resolve({ data: null, error: null })),
    apiGet: vi.fn(),
  }))

vi.mock('../../lib/better-auth-client', () => ({
  authClient: {
    signIn: { email: signInEmail, emailOtp: signInEmailOtp },
    emailOtp: { sendVerificationOtp },
    twoFactor: { verifyTotp, verifyBackupCode },
    signOut,
  },
}))

vi.mock('../../api/client', () => ({
  default: { get: apiGet },
}))

import { LoginPage } from '../../pages/login'

/**
 * POS login tests (Phase 3 central Better Auth cutover).
 *
 * Email sign-in goes through `authClient.signIn.email()`; the gate
 * (role + manage_pos_sessions, mirroring the backend) is enforced
 * after `GET /auth/me`; a
 * TOTP-enabled user is challenged instead of erroring; social buttons
 * navigate to the CENTRAL start page (central-redirect OAuth) for the
 * providers actually configured on the central service — the branding
 * fetch is stubbed with all three configured here.
 */

function fillLoginForm(email = 'cashier@shop.test', password = 'Secret123!') {
  fireEvent.change(screen.getByPlaceholderText('Enter email address'), {
    target: { value: email },
  })
  fireEvent.change(screen.getByPlaceholderText('Enter password'), {
    target: { value: password },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Launch POS Terminal' }))
}

describe('POS LoginPage (Phase 3)', () => {
  let assignSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    signInEmail.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null })
    signInEmailOtp.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null })
    sendVerificationOtp.mockResolvedValue({ data: null, error: null })
    verifyTotp.mockResolvedValue({ data: { token: 't' }, error: null })
    verifyBackupCode.mockResolvedValue({ data: { token: 't' }, error: null })
    apiGet.mockResolvedValue({ data: { id: 'p1', role: 'cashier' } })
    // The login page fetches the public branding on mount (store logo
    // + configured social providers + central auth host). Stub it
    // with all three providers configured.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          storeLogo: null,
          socialProviders: ['google', 'github', 'facebook'],
          centralAuthHost: 'https://auth.staging.em.commercians.com',
        }),
      }),
    )
    assignSpy = vi.spyOn(sessionRedirect, 'assign').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    assignSpy.mockRestore()
  })

  it('renders email/password fields and the three social buttons', async () => {
    render(<LoginPage onSuccess={() => {}} />)
    expect(screen.getByPlaceholderText('Enter email address')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Enter password')).toBeInTheDocument()
    // Social buttons render after the branding fetch resolves.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: 'Continue with GitHub' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue with Facebook' })).toBeInTheDocument()
  })

  it('signs in via the BA client and enters the terminal for a cashier', async () => {
    const onSuccess = vi.fn()
    render(<LoginPage onSuccess={onSuccess} />)
    fillLoginForm()
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
    expect(signInEmail).toHaveBeenCalledWith({
      email: 'cashier@shop.test',
      password: 'Secret123!',
    })
    expect(apiGet).toHaveBeenCalledWith('/auth/me')
  })

  it('shows a sign-in error inline and never enters the terminal', async () => {
    signInEmail.mockResolvedValue({
      data: null,
      error: { status: 401, message: 'Invalid email or password' },
    })
    const onSuccess = vi.fn()
    render(<LoginPage onSuccess={onSuccess} />)
    fillLoginForm()
    await waitFor(() =>
      expect(screen.getByText('Invalid email or password')).toBeInTheDocument(),
    )
    expect(onSuccess).not.toHaveBeenCalled()
    expect(apiGet).not.toHaveBeenCalled()
  })

  it('refuses an employee WITHOUT manage_pos_sessions and signs back out', async () => {
    apiGet.mockResolvedValue({
      data: { id: 'p1', role: 'employee', permissions: ['view_orders'] },
    })
    const onSuccess = vi.fn()
    render(<LoginPage onSuccess={onSuccess} />)
    fillLoginForm()
    await waitFor(() =>
      expect(
        screen.getByText(
          'Access denied. This account does not have POS permission.',
        ),
      ).toBeInTheDocument(),
    )
    expect(signOut).toHaveBeenCalledTimes(1)
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('admits an employee WITH manage_pos_sessions (POS Manager toggle)', async () => {
    apiGet.mockResolvedValue({
      data: {
        id: 'p1',
        role: 'employee',
        permissions: ['manage_pos_sessions'],
      },
    })
    const onSuccess = vi.fn()
    render(<LoginPage onSuccess={onSuccess} />)
    fillLoginForm()
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
    expect(signOut).not.toHaveBeenCalled()
  })

  it('refuses a customer session even with stray permissions', async () => {
    apiGet.mockResolvedValue({
      data: {
        id: 'p1',
        role: 'customer',
        permissions: ['manage_pos_sessions'],
      },
    })
    const onSuccess = vi.fn()
    render(<LoginPage onSuccess={onSuccess} />)
    fillLoginForm()
    await waitFor(() =>
      expect(
        screen.getByText(
          'Access denied. This account does not have POS permission.',
        ),
      ).toBeInTheDocument(),
    )
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('switches to the TOTP challenge on the 200 twoFactorRedirect response and verifies the code', async () => {
    signInEmail.mockResolvedValue({
      data: { twoFactorRedirect: true, twoFactorMethods: ['totp'] },
      error: null,
    })
    const onSuccess = vi.fn()
    render(<LoginPage onSuccess={onSuccess} />)
    fillLoginForm()
    await waitFor(() =>
      expect(
        screen.getByText(/Two-factor authentication is on for this account/),
      ).toBeInTheDocument(),
    )
    expect(onSuccess).not.toHaveBeenCalled()

    fireEvent.change(screen.getByPlaceholderText('123456'), {
      target: { value: '123456' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify and sign in' }))
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
    expect(verifyTotp).toHaveBeenCalledWith({
      code: '123456',
      trustDevice: true,
    })
  })

  it('accepts a recovery code on the challenge screen', async () => {
    signInEmail.mockResolvedValue({
      data: { twoFactorRedirect: true, twoFactorMethods: ['totp'] },
      error: null,
    })
    const onSuccess = vi.fn()
    render(<LoginPage onSuccess={onSuccess} />)
    fillLoginForm()
    await waitFor(() =>
      expect(
        screen.getByText(/Two-factor authentication is on for this account/),
      ).toBeInTheDocument(),
    )
    fireEvent.click(screen.getByText('Use a recovery code instead'))
    fireEvent.change(screen.getByPlaceholderText('XXXXX-XXXXX'), {
      target: { value: 'ABCDE-FGHIJ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify and sign in' }))
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
    expect(verifyBackupCode).toHaveBeenCalledWith({ code: 'ABCDE-FGHIJ' })
  })

  it('navigates the Google button to the central start page', async () => {
    render(<LoginPage onSuccess={() => {}} />)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }))
    expect(assignSpy).toHaveBeenCalledWith(
      'https://auth.staging.em.commercians.com/auth/social/start?provider=google&rt=' +
        encodeURIComponent('http://localhost:3000/pos/'),
    )
  })

  it('shows the social error banner when returning with ?error=', () => {
    window.history.pushState({}, '', '/pos/?error=access_denied')
    render(<LoginPage onSuccess={() => {}} />)
    expect(
      screen.getByText('Social sign-in was cancelled. Please try again or sign in with email.'),
    ).toBeInTheDocument()
    window.history.pushState({}, '', '/pos/')
  })

  it('OTP login: sends a code, verifies it, and enters the terminal', async () => {
    const onSuccess = vi.fn()
    render(<LoginPage onSuccess={onSuccess} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with OTP' }))
    fireEvent.change(screen.getByPlaceholderText('Enter email address'), {
      target: { value: 'cashier@shop.test' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }))
    await waitFor(() =>
      expect(sendVerificationOtp).toHaveBeenCalledWith({
        email: 'cashier@shop.test',
        type: 'sign-in',
      }),
    )
    fireEvent.change(screen.getByPlaceholderText('123456'), {
      target: { value: '123456' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Verify and sign in' }))
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
    expect(signInEmailOtp).toHaveBeenCalledWith({
      email: 'cashier@shop.test',
      otp: '123456',
    })
    expect(apiGet).toHaveBeenCalledWith('/auth/me')
  })

  it('OTP login: resend requests a fresh code', async () => {
    render(<LoginPage onSuccess={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with OTP' }))
    fireEvent.change(screen.getByPlaceholderText('Enter email address'), {
      target: { value: 'cashier@shop.test' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send OTP' }))
    await waitFor(() => expect(sendVerificationOtp).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Resend code' }))
    await waitFor(() => expect(sendVerificationOtp).toHaveBeenCalledTimes(2))
  })
})
