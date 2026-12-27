import { sanitizeRedirectTarget } from '@/lib/session-redirect'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { Link, useNavigate } from '@tanstack/react-router'
import { CircleAlert } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { toast } from 'sonner'
import { useAuthStore } from '@/stores/auth-store'
import { authClient } from '@/lib/better-auth-client'
import {
  baErrorMessage,
  isTwoFactorRequiredError,
} from '@/lib/ba-auth-errors'
import { apiClient } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/password-input'
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSeparator,
  InputOTPSlot,
} from '@/components/ui/input-otp'
import { QRCodeSVG } from 'qrcode.react'
import {
  deriveMfaSetupState,
  isTwoFactorChallenge,
  type MfaPolicy,
} from '@/lib/mfa-policy'
import { SocialSignIn } from './social-sign-in'
import { useResendCooldown } from '../../use-resend-cooldown'
import { usePublicBranding } from '../../use-public-branding'
import { DEFAULT_LOGIN_METHODS } from '../../branding'

const emailSchema = z.object({
  email: z.email({
    error: (iss) => (iss.input === '' ? 'Please enter your email.' : undefined),
  }),
})

const passwordSchema = z.object({
  password: z
    .string()
    .min(1, 'Please enter your password.')
    .min(6, 'Password must be at least 6 characters long.'),
})

const challengeSchema = z.object({
  code: z
    .string()
    .min(6, 'Please enter the 6-digit code.')
    .max(6, 'Please enter the 6-digit code.'),
})

const backupCodeSchema = z.object({
  code: z.string().min(1, 'Please enter a recovery code.'),
})

const otpCodeSchema = z.object({
  code: z
    .string()
    .min(6, 'Please enter the 6-digit code.')
    .max(6, 'Please enter the 6-digit code.'),
})

/**
 * Bangladesh mobile number, after the fixed +880 prefix: 10 digits
 * starting with 1 (operator codes 13–19). A leading 0 is accepted
 * and stripped — users type 017… as often as 17…. Spaces/dashes are
 * ignored. The full number sent to the server is `+880` + digits.
 */
const phoneSchema = z.object({
  phone: z
    .string()
    .min(1, 'Please enter your phone number.')
    .refine(
      (v) => /^1[3-9]\d{8}$/.test(v.replace(/[\s-]/g, '').replace(/^0/, '')),
      'Enter a valid mobile number, e.g. 1712345678.',
    ),
})

const phoneCodeSchema = z.object({
  code: z
    .string()
    .min(6, 'Please enter the 6-digit code.')
    .max(6, 'Please enter the 6-digit code.'),
})

interface UserAuthFormProps extends React.HTMLAttributes<HTMLDivElement> {
  redirectTo?: string
  /** Fires when the no-access/customer-blocked banner shows or clears,
   *  so the page can suppress lower-priority banners (session-expired)
   *  instead of stacking two warnings. */
  onBlockedChange?: (blocked: boolean) => void
  /** Social return with a pending enrolment prompt (sign-in page). */
  initialMfaSetup?: { policy: MfaPolicy; canSkip: boolean } | null
}

// Phone OTP UI (login round 3): the whole phone flow is BUILT —
// phone-number step (+880 prefix) → 6-digit code in-widget, wired to
// the `login_methods` setting exactly like email OTP (switcher shows
// it when phone is on, it opens by default when phone is default).
// It can NEVER render live yet: there is no SMS provider, so
// `normalizeLoginMethods` (admin + backend) forces phoneOtp off
// whatever is stored, and the server has no phoneNumber plugin —
// `authClient.phoneNumber.*` would fail until the gateway lands.
// When it lands, only the server plugin + that force-off lift; no UI
// work. Rendering a dead phone option before then would be a fake
// button, so the gating stays.
//
// Sign-in methods are SETTINGS-DRIVEN (login round 2): which methods
// show and which one opens by default come from the tenant's
// `login_methods` setting (`GET /system-settings/branding` —
// `usePublicBranding`), edited in Settings → Auth & Integrations.
// While branding loads (or an old backend sends none) the defaults
// apply: password + email OTP on, password default.

/**
 * Admin sign-in — Phase 3 central Better Auth cutover, reskinned in
 * the login redesign (Step 1) as a Clerk-style compact widget and
 * polished to one-step-at-a-time: the default view shows ONLY the
 * first field + Continue (email-first, like Clerk). Continue swaps
 * in-widget to the next step — which step that is follows the
 * tenant's DEFAULT sign-in method (login round 2, `login_methods`
 * setting): the password field (with a Forgot password? link) when
 * password is default, the 6-digit code boxes (code sent first)
 * when email OTP is default, the phone-number field when phone OTP
 * is default (login round 3 — gated off until an SMS provider
 * exists). The other enabled methods are reachable via subtle
 * switcher links on the step-2 screens — disabled methods show no
 * switcher at all. There are no tabs and no stacked forms.
 *
 * Email sign-in goes through `authClient.signIn.email()` (same-origin
 * `/api/better-auth/*` proxy → central service). There is no access token
 * to store: the BA session cookie is the credential.
 *
 * After sign-in the tenant profile (role + permissions) is read from the
 * backend `GET /auth/me` — the central session user carries no tenant
 * role/permissions — and a `customer` is signed straight back out with
 * the same inline banner the old 403 produced (the customer bounce out of
 * admin is unchanged behaviour; the layout enforces it again as a second
 * layer).
 *
 * A TOTP-enabled user gets HTTP 200 { twoFactorRedirect: true } with
 * no session yet (BA twoFactor plugin; console isBaTwoFactorChallenge) — the form switches to the challenge screen
 * instead of erroring out.
 *
 * OTP login: "Email me a sign-in code instead" sends a 6-digit code
 * and signs in with it (`signIn.emailOtp`). An enrolled account is
 * challenged after ANY first factor (password, email OTP, phone OTP,
 * social): twoFactorRedirect / TWO_FACTOR_REQUIRED routes to the
 * challenge stage, which is never skippable. A not-yet-enrolled
 * account may get the setup prompt from /auth/me policy fields.
 */
export function UserAuthForm({
  className,
  redirectTo,
  onBlockedChange,
  initialMfaSetup,
  ...props
}: UserAuthFormProps) {
  const [isLoading, setIsLoading] = useState(false)
  const [customerBlocked, setCustomerBlocked] = useState('')
  useEffect(() => {
    onBlockedChange?.(customerBlocked !== '')
  }, [customerBlocked, onBlockedChange])
  // Social callback challenged an enrolled user (?error=
  // TWO_FACTOR_REQUIRED): straight to the challenge, never skippable.
  useEffect(() => {
    const failed = new URLSearchParams(window.location.search).get('error')
    if (failed === 'TWO_FACTOR_REQUIRED' || failed === 'two_factor_required') {
      setStage('challenge')
    }
  }, [])
  useEffect(() => {
    if (!initialMfaSetup) return
    setSetupPolicy(initialMfaSetup.policy)
    setCanSkipSetup(initialMfaSetup.canSkip)
    setStage('mfa-setup')
  }, [initialMfaSetup])
  const [stage, setStage] = useState<
    | 'email'
    | 'password'
    | 'otp-code'
    | 'phone'
    | 'phone-code'
    | 'challenge'
    | 'mfa-setup'
    | 'mfa-recovery'
  >('email')
  const [setupPolicy, setSetupPolicy] = useState<MfaPolicy>('optional')
  const [canSkipSetup, setCanSkipSetup] = useState(false)
  const [setupPassword, setSetupPassword] = useState('')
  const [setupEnrol, setSetupEnrol] = useState<{
    totpURI: string
    backupCodes: string[]
  } | null>(null)
  const [setupCode, setSetupCode] = useState('')
  const [setupError, setSetupError] = useState('')
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([])
  const [useBackupCode, setUseBackupCode] = useState(false)
  const [email, setEmail] = useState('')
  const [otpError, setOtpError] = useState('')
  // Phone OTP (login round 3): the full E.164 number (+880…) once
  // entered, and the code-step error. The first step's field follows
  // `step1Mode`: 'auto' means the tenant's default method (phone
  // field when phone OTP is default, email field otherwise); the
  // switcher links on the code steps set it explicitly so "Use email
  // sign-in instead" really shows the email field even when phone is
  // the default.
  const [phone, setPhone] = useState('')
  const [phoneError, setPhoneError] = useState('')
  const [step1Mode, setStep1Mode] = useState<'auto' | 'email' | 'phone'>(
    'auto',
  )
  // Submit-error shake (300ms, one 4px shake — see auth-widget.css).
  // Set on submit failure, cleared when the animation ends.
  const [shake, setShake] = useState(false)
  const resendCooldown = useResendCooldown(30)
  const navigate = useNavigate()
  const { auth } = useAuthStore()
  // Settings-driven sign-in methods (login round 2): which methods
  // are offered and which one opens by default. Same cached query
  // as AuthLayout/AuthBrandHeader — no extra request. Before the
  // fetch resolves the defaults apply (password default), so the
  // first view never flashes a wrong method.
  const { branding } = usePublicBranding()
  const methods = branding?.loginMethods ?? DEFAULT_LOGIN_METHODS
  // The BA client's session cache is refreshed explicitly after sign-in
  // (see completeSignIn): the authenticated layout bounces on a stale
  // cached null, and the cache is not guaranteed fresh right after the
  // sign-in call returns.
  const { refetch: refetchSession } = authClient.useSession()

  const emailForm = useForm<z.infer<typeof emailSchema>>({
    resolver: zodResolver(emailSchema),
    defaultValues: { email: '' },
  })

  const passwordForm = useForm<z.infer<typeof passwordSchema>>({
    resolver: zodResolver(passwordSchema),
    defaultValues: { password: '' },
  })

  const challengeForm = useForm<z.infer<typeof challengeSchema>>({
    resolver: zodResolver(challengeSchema),
    defaultValues: { code: '' },
  })

  const backupForm = useForm<z.infer<typeof backupCodeSchema>>({
    resolver: zodResolver(backupCodeSchema),
    defaultValues: { code: '' },
  })

  const otpCodeForm = useForm<z.infer<typeof otpCodeSchema>>({
    resolver: zodResolver(otpCodeSchema),
    defaultValues: { code: '' },
  })

  const phoneForm = useForm<z.infer<typeof phoneSchema>>({
    resolver: zodResolver(phoneSchema),
    defaultValues: { phone: '' },
  })

  const phoneCodeForm = useForm<z.infer<typeof phoneCodeSchema>>({
    resolver: zodResolver(phoneCodeSchema),
    defaultValues: { code: '' },
  })

  const challengeCode = challengeForm.watch('code')
  const otpCode = otpCodeForm.watch('code')
  const phoneCode = phoneCodeForm.watch('code')

  /**
   * The first step's field: 'phone' when the tenant's default method
   * is phone OTP (login round 3) or a switcher explicitly chose it,
   * 'email' otherwise. The phone field can only resolve here when
   * phone OTP is actually enabled — it never is while the SMS
   * provider is missing.
   */
  const firstStepField: 'email' | 'phone' =
    step1Mode === 'phone' ||
    (step1Mode === 'auto' &&
      methods.default === 'phoneOtp' &&
      methods.phoneOtp)
      ? 'phone'
      : 'email'

  /**
   * Where a blocked / failed sign-in lands: the first ENABLED method,
   * never a hardcoded password step the tenant may have disabled.
   * Password keeps the known email; email/phone OTP restart at the
   * first step with that method's field.
   */
  function goToFirstEnabledMethod() {
    if (methods.password) {
      setStep1Mode('email')
      setStage('password')
    } else if (methods.emailOtp) {
      setStep1Mode('email')
      setStage('email')
    } else if (methods.phoneOtp) {
      setStep1Mode('phone')
      setStage('email')
    } else {
      setStep1Mode('email')
      setStage('email')
    }
  }

  /**
   * Step 1 → step 2: the email is kept, and the step that opens is
   * the tenant's DEFAULT method (login round 2) — the password step
   * when password is default, the code boxes (code sent first) when
   * email OTP is default. If the code cannot be sent, fall back to
   * the password step when it is enabled, so the user is never stuck
   * on step 1; with password disabled too, stay on step 1 and the
   * error toast is the whole story.
   *
   * Phone default (login round 3): the user reaches the email field
   * only by switching away from the phone field — then email OTP is
   * the email path, so the code goes first when it is enabled.
   */
  async function onEmailSubmit(data: z.infer<typeof emailSchema>) {
    setEmail(data.email)
    setCustomerBlocked('')
    setOtpError('')
    const emailOtpFirst =
      methods.emailOtp &&
      (methods.default === 'emailOtp' || methods.default === 'phoneOtp')
    if (emailOtpFirst) {
      // Pass the address explicitly: `email` state has not updated
      // yet from the setEmail above, so the sender must not read it.
      const error = await sendSignInCode(data.email)
      if (!error) return
      // sendSignInCode already showed the single toast and set the
      // inline error; falling back must not toast a second time.
      if (methods.password) {
        setStage('password')
      }
      return
    }
    setStage('password')
  }

  /**
   * Send the sign-in code to `targetEmail` and show the boxes.
   * Returns null on success, the user-facing error message on
   * failure (the message is also shown inline on the code step,
   * where it is rendered). Used both by the step-2 switcher and by
   * the email-OTP-default path out of step 1. The address is a
   * parameter (not the `email` state) because the step-1 path calls
   * this in the same tick as setEmail, before state has updated.
   */
  async function sendSignInCode(targetEmail: string): Promise<string | null> {
    setIsLoading(true)
    setOtpError('')
    try {
      const { error } = await authClient.emailOtp.sendVerificationOtp({
        email: targetEmail,
        type: 'sign-in',
      })
      if (error) throw error
      otpCodeForm.reset()
      resendCooldown.start()
      setStage('otp-code')
      return null
    } catch (error: any) {
      const message = baErrorMessage(
        error,
        'Could not send the code. Please try again.',
      )
      setOtpError(message)
      toast.error(message)
      setShake(true)
      return message
    } finally {
      setIsLoading(false)
    }
  }

  async function onOtpCodeSubmit(data: z.infer<typeof otpCodeSchema>) {
    setIsLoading(true)
    setOtpError('')
    try {
      const { data: signInData, error } = await authClient.signIn.emailOtp({
        email,
        otp: data.code,
      })
      if (isTwoFactorChallenge(signInData, error)) {
        setStage('challenge')
        return
      }
      if (error) throw error
      await completeSignIn()
    } catch (error: any) {
      const message = baErrorMessage(
        error,
        'Invalid code. Please try again.',
      )
      otpCodeForm.setError('code', { message })
      setOtpError(message)
      setShake(true)
    } finally {
      setIsLoading(false)
    }
  }

  async function onOtpResend() {
    setIsLoading(true)
    setOtpError('')
    try {
      // Resend rotates: a fresh code is issued and the previous one stops
      // working (resendStrategy "rotate", service-side).
      const { error } = await authClient.emailOtp.sendVerificationOtp({
        email,
        type: 'sign-in',
      })
      if (error) throw error
      otpCodeForm.reset()
      resendCooldown.start()
      toast.success('A new code has been sent to your email')
    } catch (error: any) {
      setOtpError(
        baErrorMessage(error, 'Could not resend the code. Please try again.'),
      )
    } finally {
      setIsLoading(false)
    }
  }

  /**
   * Phone OTP (login round 3) — mirrors the email-OTP send/verify
   * pair exactly: send a 6-digit code to the number, then verify it
   * (`authClient.phoneNumber.verify`, POST /phone-number/verify —
   * it verifies the code AND creates the session). Like email OTP, no
   * TOTP challenge follows — the SMS code is itself the possession
   * proof. Unreachable live until the SMS gateway + server plugin
   * land (phoneOtp is forced off); the send-failure path falls back
   * to the email first step when another method is enabled, so the
   * user is never stuck on the phone step.
   */
  async function sendPhoneCode(targetPhone: string): Promise<string | null> {
    setIsLoading(true)
    setPhoneError('')
    try {
      const { error } = await authClient.phoneNumber.sendOtp({
        phoneNumber: targetPhone,
      })
      if (error) throw error
      phoneCodeForm.reset()
      resendCooldown.start()
      setStage('phone-code')
      return null
    } catch (error: any) {
      const message = baErrorMessage(
        error,
        'Could not send the code. Please try again.',
      )
      setPhoneError(message)
      setShake(true)
      return message
    } finally {
      setIsLoading(false)
    }
  }

  async function onPhoneSubmit(data: z.infer<typeof phoneSchema>) {
    const digits = data.phone.replace(/[\s-]/g, '').replace(/^0/, '')
    const fullNumber = `+880${digits}`
    setPhone(fullNumber)
    setPhoneError('')
    const error = await sendPhoneCode(fullNumber)
    if (!error) return
    // The code could not be sent — fall back to the email first step
    // when another method is enabled, so the user is never stuck.
    if (methods.password || methods.emailOtp) {
      toast.error(error)
      setStep1Mode('email')
      setStage('email')
    }
  }

  async function onPhoneCodeSubmit(data: z.infer<typeof phoneCodeSchema>) {
    setIsLoading(true)
    setPhoneError('')
    try {
      // Phone OTP sign-in is `phoneNumber.verify` (POST
      // /phone-number/verify) — it verifies the code AND creates the
      // session. (`signIn.phoneNumber` is the password-based phone
      // sign-in, not the OTP one.)
      const { data: signInData, error } = await authClient.phoneNumber.verify({
        phoneNumber: phone,
        code: data.code,
      })
      if (isTwoFactorChallenge(signInData, error)) {
        setStage('challenge')
        return
      }
      if (error) throw error
      await completeSignIn()
    } catch (error: any) {
      const message = baErrorMessage(
        error,
        'Invalid code. Please try again.',
      )
      phoneCodeForm.setError('code', { message })
      setPhoneError(message)
      setShake(true)
    } finally {
      setIsLoading(false)
    }
  }

  async function onPhoneResend() {
    setIsLoading(true)
    setPhoneError('')
    try {
      const { error } = await authClient.phoneNumber.sendOtp({
        phoneNumber: phone,
      })
      if (error) throw error
      phoneCodeForm.reset()
      resendCooldown.start()
      toast.success('A new code has been sent to your phone')
    } catch (error: any) {
      setPhoneError(
        baErrorMessage(error, 'Could not resend the code. Please try again.'),
      )
    } finally {
      setIsLoading(false)
    }
  }

  /**
   * The session cookie is set — confirm the tenant profile, enforce the
   * customer bounce, and land in the app. Runs after password sign-in AND
   * after a successful TOTP challenge.
   */
  async function completeSignIn(options?: {
    skipSetupPrompt?: boolean
    typedPassword?: string
  }) {
    let me: {
      id: string
      email: string
      role: string
      permissions?: string[]
      firstName?: string
      lastName?: string
      username?: string
      mfaPolicy?: MfaPolicy
      mfaRequired?: boolean
      mfaEnabled?: boolean
      mfaSetupPrompt?: boolean
      mfaBackupCodesRemaining?: number
      backupCodesRemaining?: number
    }
    try {
      const res = await apiClient.get('/auth/me')
      me = res.data?.user || res.data
      if (!me || !me.id) throw new Error('empty profile')
    } catch (err: any) {
      // Fail closed: a session whose tenant profile cannot be read must
      // never land in the shell. A 403 here is the cross-tenant case
      // (valid identity, not a member of THIS store) — say so plainly.
      await authClient.signOut().catch(() => {})
      auth.reset()
      const status = err?.response?.status ?? err?.status
      if (status === 403) {
        setCustomerBlocked(
          'This account does not have access to this store. Sign in with an account that is a member of this store.',
        )
      } else {
        toast.error('Could not load your account. Please try again.')
      }
      goToFirstEnabledMethod()
      return
    }

    if (me.role === 'customer') {
      await authClient.signOut().catch(() => {})
      auth.reset()
      setCustomerBlocked(
        'You are signed in with a customer account. Customer accounts cannot access the admin application.',
      )
      goToFirstEnabledMethod()
      return
    }

    // Enrolment prompt (required = no skip, optional = skip setup
    // only). Enrolled users were challenged before a session existed;
    // disabled/no-prompt goes straight in.
    const setup = deriveMfaSetupState(me)
    if (setup.prompt && !options?.skipSetupPrompt) {
      setSetupPolicy(setup.policy)
      setCanSkipSetup(setup.canSkip)
      if (options?.typedPassword) setSetupPassword(options.typedPassword)
      setSetupEnrol(null)
      setSetupCode('')
      setSetupError('')
      setStage('mfa-setup')
      return
    }

    auth.setUser({
      id: me.id,
      email: me.email,
      role: me.role,
      permissions: me.permissions || [],
      firstName: me.firstName,
      lastName: me.lastName,
      username: me.username,
      mfaPolicy: me.mfaPolicy,
      mfaRequired: me.mfaRequired,
      mfaEnabled: me.mfaEnabled,
      mfaSetupPrompt: me.mfaSetupPrompt,
      mfaBackupCodesRemaining: me.mfaBackupCodesRemaining,
      backupCodesRemaining: me.backupCodesRemaining,
    })
    auth.setSignedIn(true)

    // Refresh the BA client's session cache before navigating: the
    // authenticated layout bounces on a stale cached null, and the cache
    // is not guaranteed fresh right after sign-in (the signal-triggered
    // fetch may still be in flight, or a logged-out fetch may still be
    // inside the mount-dedupe window). Fire-and-forget — the layout's
    // own refetch-before-bounce is the backstop, so navigation never
    // waits on this call.
    refetchSession({ query: { disableCookieCache: true } }).catch(() => {})

    const targetPath = sanitizeRedirectTarget(redirectTo)
    navigate({ to: targetPath, replace: true })
    toast.success(`Welcome back!`)
  }

  async function onPasswordSubmit(data: z.infer<typeof passwordSchema>) {
    setIsLoading(true)
    setCustomerBlocked('')

    try {
      // Retry on network errors (ECONNREFUSED during backend startup race)
      for (let attempt = 0; attempt <= 3; attempt++) {
        try {
          const { data: signInData, error } = await authClient.signIn.email({
            email,
            password: data.password,
          })
          if (
            (signInData as { twoFactorRedirect?: boolean } | null)
              ?.twoFactorRedirect
          ) {
            setStage('challenge')
            return
          }
          if (error) {
            if (isTwoFactorRequiredError(error)) {
              setStage('challenge')
              return
            }
            throw error
          }
          await completeSignIn({ typedPassword: data.password })
          return
        } catch (error: any) {
          // Only retry on network errors (no HTTP response from the service:
          // the BA client error carries no `status` then, and a bare fetch
          // throw has none either). A real 4xx/5xx must never be retried.
          const status = error?.status ?? error?.body?.status
          if (attempt < 3 && !status) {
            const delay = 500 * Math.pow(2, attempt)
            if (import.meta.env.DEV) console.warn(`[login] Retry ${attempt + 1}/3 in ${delay}ms`)
            await new Promise((r) => setTimeout(r, delay))
            continue
          }
          throw error
        }
      }
    } catch (error: any) {
      toast.error(baErrorMessage(error, 'Sign-in failed. Please try again.'))
      setShake(true)
    } finally {
      setIsLoading(false)
    }
  }

  async function onChallengeSubmit(data: z.infer<typeof challengeSchema>) {
    setIsLoading(true)
    try {
      const { error } = await authClient.twoFactor.verifyTotp({
        code: data.code,
        trustDevice: true,
      })
      if (error) {
        const message = baErrorMessage(error, 'Invalid code. Please try again.')
        challengeForm.setError('code', { message })
        toast.error(message)
        setShake(true)
        return
      }
      await completeSignIn({ skipSetupPrompt: true })
    } catch {
      toast.error('Could not verify the code. Please try again.')
      setShake(true)
    } finally {
      setIsLoading(false)
    }
  }

  async function onBackupCodeSubmit(data: z.infer<typeof backupCodeSchema>) {
    setIsLoading(true)
    try {
      const { error } = await authClient.twoFactor.verifyBackupCode({
        code: data.code.trim(),
      })
      if (error) {
        const message = baErrorMessage(
          error,
          'Invalid recovery code. Please try again.',
        )
        backupForm.setError('code', { message })
        toast.error(message)
        setShake(true)
        return
      }
      await completeSignIn({ skipSetupPrompt: true })
    } catch {
      toast.error('Could not verify the recovery code. Please try again.')
      setShake(true)
    } finally {
      setIsLoading(false)
    }
  }

  async function onStartMfaSetup() {
    if (!setupPassword) {
      setSetupError('Enter your password to start two-factor setup.')
      return
    }
    setIsLoading(true)
    setSetupError('')
    try {
      const { data, error } = await authClient.twoFactor.enable({
        password: setupPassword,
      })
      if (error || !data || data.method !== 'totp') {
        setSetupError(
          baErrorMessage(error, 'Could not start two-factor setup.'),
        )
        return
      }
      setSetupEnrol({ totpURI: data.totpURI, backupCodes: data.backupCodes })
      setRecoveryCodes(data.backupCodes ?? [])
    } catch {
      setSetupError('Could not start two-factor setup. Please try again.')
    } finally {
      setIsLoading(false)
    }
  }

  async function onVerifyMfaSetup() {
    if (setupCode.length < 6) return
    setIsLoading(true)
    setSetupError('')
    try {
      const { error } = await authClient.twoFactor.verifyTotp({
        code: setupCode,
      })
      if (error) {
        setSetupError(baErrorMessage(error, 'Invalid code. Please try again.'))
        return
      }
      if (recoveryCodes.length > 0) {
        setStage('mfa-recovery')
        return
      }
      await completeSignIn({ skipSetupPrompt: true })
    } catch {
      setSetupError('Could not verify the code. Please try again.')
    } finally {
      setIsLoading(false)
    }
  }

  async function onSkipMfaSetup() {
    // Skip SETUP only, and only when policy is optional.
    if (!canSkipSetup) return
    setIsLoading(true)
    try {
      await completeSignIn({ skipSetupPrompt: true })
    } finally {
      setIsLoading(false)
    }
  }

  function downloadRecoveryCodes() {
    const url = URL.createObjectURL(
      new Blob([recoveryCodes.join('\n') + '\n'], { type: 'text/plain' }),
    )
    const a = document.createElement('a')
    a.href = url
    a.download = 'ecomate-recovery-codes.txt'
    a.click()
    URL.revokeObjectURL(url)
  }

  const otpSlots = (keyPrefix: string) => (
    <>
      <InputOTPGroup key={`${keyPrefix}-g1`}>
        <InputOTPSlot index={0} />
        <InputOTPSlot index={1} />
      </InputOTPGroup>
      <InputOTPSeparator key={`${keyPrefix}-s1`} />
      <InputOTPGroup key={`${keyPrefix}-g2`}>
        <InputOTPSlot index={2} />
        <InputOTPSlot index={3} />
      </InputOTPGroup>
      <InputOTPSeparator key={`${keyPrefix}-s2`} />
      <InputOTPGroup key={`${keyPrefix}-g3`}>
        <InputOTPSlot index={4} />
        <InputOTPSlot index={5} />
      </InputOTPGroup>
    </>
  )

  if (stage === 'mfa-setup' || stage === 'mfa-recovery') {
    const totpSecret = setupEnrol
      ? new URL(setupEnrol.totpURI).searchParams.get('secret') ?? ''
      : ''
    return (
      <div
        className={cn('auth-step grid gap-3', shake && 'auth-shake', className)}
        onAnimationEnd={() => setShake(false)}
        {...props}
      >
        {stage === 'mfa-recovery' ? (
          <>
            <p className='text-sm font-medium'>Save your recovery codes</p>
            <p className='text-sm text-muted-foreground'>
              Two-factor authentication is on. Keep these codes somewhere
              safe — each one signs you in once if you lose your
              authenticator. They are shown only this once.
            </p>
            <ul className='grid grid-cols-2 gap-1.5 font-mono text-xs'>
              {recoveryCodes.map((code) => (
                <li
                  key={code}
                  className='rounded-md bg-muted px-2 py-1.5 text-center'
                >
                  {code}
                </li>
              ))}
            </ul>
            <div className='flex gap-2'>
              <Button
                type='button'
                variant='outline'
                onClick={() =>
                  void navigator.clipboard?.writeText(recoveryCodes.join('\n'))
                }
              >
                Copy codes
              </Button>
              <Button
                type='button'
                variant='outline'
                onClick={downloadRecoveryCodes}
              >
                Download codes
              </Button>
            </div>
            <Button
              type='button'
              className='auth-btn auth-btn-primary'
              disabled={isLoading}
              onClick={() => {
                setIsLoading(true)
                void completeSignIn({ skipSetupPrompt: true }).finally(() =>
                  setIsLoading(false),
                )
              }}
            >
              Continue
            </Button>
          </>
        ) : (
          <>
            <p className='text-sm font-medium'>
              Set up two-factor authentication
            </p>
            <p className='text-sm text-muted-foreground'>
              {setupPolicy === 'required'
                ? 'Two-factor authentication is required for your role.'
                : 'Protect your account with two-factor authentication.'}
            </p>
            {!setupEnrol ? (
              <div className='grid gap-2'>
                <label htmlFor='mfa-setup-password' className='text-sm font-medium'>
                  Confirm your password
                </label>
                <PasswordInput
                  id='mfa-setup-password'
                  autoComplete='current-password'
                  value={setupPassword}
                  onChange={(e) => setSetupPassword(e.target.value)}
                />
                {setupError && (
                  <p role='alert' className='text-sm text-destructive'>
                    {setupError}
                  </p>
                )}
                <Button
                  type='button'
                  className='auth-btn auth-btn-primary'
                  disabled={isLoading || !setupPassword}
                  onClick={() => void onStartMfaSetup()}
                >
                  Continue
                </Button>
              </div>
            ) : (
              <div className='grid gap-3'>
                <p className='text-sm text-muted-foreground'>
                  Scan the QR code with your authenticator app, or enter
                  the key manually, then enter a code to finish.
                </p>
                <div className='w-fit rounded-md border border-border bg-white p-3'>
                  <QRCodeSVG value={setupEnrol.totpURI} size={160} />
                </div>
                <code className='break-all rounded-md bg-muted px-2 py-1.5 font-mono text-xs'>
                  {totpSecret}
                </code>
                <label htmlFor='mfa-setup-code' className='text-sm font-medium'>
                  Code from your authenticator app
                </label>
                <Input
                  id='mfa-setup-code'
                  inputMode='numeric'
                  autoComplete='one-time-code'
                  placeholder='123456'
                  value={setupCode}
                  onChange={(e) => setSetupCode(e.target.value)}
                />
                {setupError && (
                  <p role='alert' className='text-sm text-destructive'>
                    {setupError}
                  </p>
                )}
                <Button
                  type='button'
                  className='auth-btn auth-btn-primary'
                  disabled={isLoading || setupCode.length < 6}
                  onClick={() => void onVerifyMfaSetup()}
                >
                  Verify and sign in
                </Button>
              </div>
            )}
            {canSkipSetup && (
              <button
                type='button'
                disabled={isLoading}
                onClick={() => void onSkipMfaSetup()}
                className='auth-link min-h-0 text-sm font-medium underline underline-offset-4'
              >
                Skip for now
              </button>
            )}
          </>
        )}
      </div>
    )
  }

  if (stage === 'challenge') {
    return (
      <div
        className={cn('auth-step grid gap-3', shake && 'auth-shake', className)}
        onAnimationEnd={() => setShake(false)}
        {...props}
      >
        <p className='text-sm text-muted-foreground'>
          Two-factor authentication is on for this account. Enter the 6-digit
          code from your authenticator app to continue.
        </p>
        {!useBackupCode ? (
          <Form {...challengeForm}>
            <form
              onSubmit={challengeForm.handleSubmit(onChallengeSubmit)}
              className='grid gap-2'
            >
              <FormField
                control={challengeForm.control}
                name='code'
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className='sr-only'>Authentication code</FormLabel>
                    <FormControl>
                      <InputOTP
                        maxLength={6}
                        {...field}
                        containerClassName='justify-between'
                      >
                        {otpSlots('challenge')}
                      </InputOTP>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <Button
                className='auth-btn auth-btn-primary mt-2'
                disabled={challengeCode.length < 6 || isLoading}
              >
                {isLoading ? <EcoMateLoader size='sm' className='text-white dark:text-white' /> : null}
                Verify and sign in
              </Button>
            </form>
          </Form>
        ) : (
          <Form {...backupForm}>
            <form
              onSubmit={backupForm.handleSubmit(onBackupCodeSubmit)}
              className='grid gap-2'
            >
              <FormField
                control={backupForm.control}
                name='code'
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Recovery code</FormLabel>
                    <FormControl>
                      <Input
                        autoComplete='one-time-code'
                        placeholder='XXXXX-XXXXX'
                        className='auth-field'
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <Button className='auth-btn auth-btn-primary mt-2' disabled={isLoading}>
                {isLoading ? <EcoMateLoader size='sm' className='text-white dark:text-white' /> : null}
                Verify and sign in
              </Button>
            </form>
          </Form>
        )}
        <div className='flex items-center justify-between text-sm'>
          <button
            type='button'
            onClick={() => setUseBackupCode((v) => !v)}
            className='auth-link min-h-0 font-medium underline underline-offset-4'
          >
            {useBackupCode
              ? 'Use authenticator code instead'
              : 'Use a recovery code instead'}
          </button>
          <button
            type='button'
            onClick={() => {
              setStage('password')
              setUseBackupCode(false)
            }}
            className='auth-link min-h-0 font-medium underline underline-offset-4'
          >
            Back to sign-in
          </button>
        </div>
      </div>
    )
  }

  return (
    <div
      className={cn('grid gap-4', shake && 'auth-shake', className)}
      onAnimationEnd={() => setShake(false)}
      {...props}
    >
      <SocialSignIn redirectTo={redirectTo} />

      {customerBlocked && (
        <div
          role='alert'
          className='flex items-start gap-2 rounded-[3px] border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300'
        >
          <CircleAlert className='h-4 w-4 mt-0.5 shrink-0' />
          <span>{customerBlocked}</span>
        </div>
      )}

      <div key={stage} className='auth-step'>
        {stage === 'email' && firstStepField === 'phone' && (
          <Form {...phoneForm}>
            <form
              onSubmit={phoneForm.handleSubmit(onPhoneSubmit)}
              className='grid gap-3'
            >
              {/*
                Phone OTP (login round 3): the +880 country code is a
                FIXED prefix — the user types only the 10-digit mobile
                number. The prefix and the input share one 34px /
                3px-radius outline (see .auth-phone-field in
                auth-widget.css); the design is final, so the gateway
                needs no redesign later.
              */}
              <FormField
                control={phoneForm.control}
                name='phone'
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Phone number</FormLabel>
                    <div className='auth-phone-field flex'>
                      <span
                        className='auth-phone-prefix'
                        aria-hidden='true'
                      >
                        +880
                      </span>
                      <FormControl>
                        <Input
                          type='tel'
                          inputMode='tel'
                          autoComplete='tel-national'
                          placeholder='1712345678'
                          className='auth-field'
                          {...field}
                        />
                      </FormControl>
                    </div>
                    <FormMessage />
                  </FormItem>
                )}
              />
              {phoneError && (
                <p role='alert' className='text-sm text-destructive'>
                  {phoneError}
                </p>
              )}
              <Button
                className='auth-btn auth-btn-primary mt-2'
                disabled={isLoading}
              >
                {isLoading ? <EcoMateLoader size='sm' className='text-white dark:text-white' /> : null}
                Continue
              </Button>
              {methods.password || methods.emailOtp ? (
                <button
                  type='button'
                  onClick={() => setStep1Mode('email')}
                  disabled={isLoading}
                  className='auth-link min-h-0 justify-self-center text-sm font-medium underline underline-offset-4 disabled:opacity-50'
                >
                  Use email sign-in instead
                </button>
              ) : null}
            </form>
          </Form>
        )}

        {stage === 'email' && firstStepField === 'email' && (
          <Form {...emailForm}>
            <form
              onSubmit={emailForm.handleSubmit(onEmailSubmit)}
              className='grid gap-3'
            >
              {/*
                R-BITWARDEN: explicit autocomplete tokens on the login fields.
                Without them, password managers (Bitwarden) cannot identify the
                form and warn that the page is "interfering" — the console had
                the same gap until fix round #1. username + current-password
                is the standard login pairing.
              */}
              <FormField
                control={emailForm.control}
                name='email'
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Email address</FormLabel>
                    <FormControl>
                      <Input
                        type='email'
                        autoComplete='username'
                        placeholder='name@example.com'
                        className='auth-field'
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              {otpError && (
                <p role='alert' className='text-sm text-destructive'>
                  {otpError}
                </p>
              )}
              <Button
                className='auth-btn auth-btn-primary mt-2'
                disabled={isLoading}
              >
                {isLoading ? <EcoMateLoader size='sm' className='text-white dark:text-white' /> : null}
                Continue
              </Button>
            </form>
          </Form>
        )}

        {stage === 'password' && (
          <Form {...passwordForm}>
            <form
              onSubmit={passwordForm.handleSubmit(onPasswordSubmit)}
              className='grid gap-3'
            >
              <p className='text-sm text-muted-foreground'>
                Signing in as <span className='font-medium text-foreground'>{email}</span>{' '}
                <button
                  type='button'
                  onClick={() => {
                    setStage('email')
                    setCustomerBlocked('')
                  }}
                  className='auth-link font-medium underline underline-offset-4'
                >
                  Change
                </button>
              </p>
              <FormField
                control={passwordForm.control}
                name='password'
                render={({ field }) => (
                  <FormItem className='relative'>
                    <FormLabel>Password</FormLabel>
                    <FormControl>
                      <PasswordInput
                        autoComplete='current-password'
                        placeholder='********'
                        className='auth-field'
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                    <Link
                      to='/forgot-password'
                      className='auth-link absolute inset-e-0 -top-0.5 text-sm font-medium'
                    >
                      Forgot password?
                    </Link>
                  </FormItem>
                )}
              />
              <Button
                className='auth-btn auth-btn-primary mt-2'
                disabled={isLoading}
              >
                {isLoading ? <EcoMateLoader size='sm' className='text-white dark:text-white' /> : null}
                Sign in
              </Button>
              {otpError && (
                <p role='alert' className='text-sm text-destructive'>{otpError}</p>
              )}
              {methods.emailOtp ? (
                <button
                  type='button'
                  onClick={() => {
                    void sendSignInCode(email)
                  }}
                  disabled={isLoading}
                  className='auth-link min-h-0 justify-self-center text-sm font-medium underline underline-offset-4 disabled:opacity-50'
                >
                  Email me a sign-in code instead
                </button>
              ) : null}
              {methods.phoneOtp ? (
                <button
                  type='button'
                  onClick={() => {
                    setStep1Mode('phone')
                    setStage('email')
                  }}
                  disabled={isLoading}
                  className='auth-link min-h-0 justify-self-center text-sm font-medium underline underline-offset-4 disabled:opacity-50'
                >
                  Use phone sign-in code instead
                </button>
              ) : null}
            </form>
          </Form>
        )}

        {stage === 'otp-code' && (
          <div className='grid gap-3'>
            <p className='text-sm text-muted-foreground'>
              {email} — a 6-digit code was sent to this email. It expires
              in 15 minutes.
            </p>
            {otpError && (
              <p role='alert' className='text-sm text-destructive'>
                {otpError}
              </p>
            )}
            <Form {...otpCodeForm}>
              <form
                onSubmit={otpCodeForm.handleSubmit(onOtpCodeSubmit)}
                className='grid gap-2'
              >
                <FormField
                  control={otpCodeForm.control}
                  name='code'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className='sr-only'>Login code</FormLabel>
                      <FormControl>
                        <InputOTP
                          maxLength={6}
                          {...field}
                          containerClassName='justify-between'
                        >
                          {otpSlots('otp')}
                        </InputOTP>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Button
                  className='auth-btn auth-btn-primary mt-2'
                  disabled={otpCode.length < 6 || isLoading}
                >
                  {isLoading ? <EcoMateLoader size='sm' className='text-white dark:text-white' /> : null}
                  Verify and sign in
                </Button>
              </form>
            </Form>
            <div className='flex items-center justify-between text-sm'>
              <button
                type='button'
                onClick={onOtpResend}
                disabled={isLoading || resendCooldown.remaining > 0}
                className='auth-link min-h-0 font-medium underline underline-offset-4 disabled:opacity-50'
              >
                {resendCooldown.remaining > 0
                  ? `Resend code (${resendCooldown.remaining}s)`
                  : 'Resend code'}
              </button>
              <button
                type='button'
                onClick={() => {
                  setStage('email')
                  setOtpError('')
                }}
                className='auth-link min-h-0 font-medium underline underline-offset-4'
              >
                Use a different email
              </button>
            </div>
            {methods.password ? (
              <button
                type='button'
                onClick={() => {
                  setStage('password')
                  setOtpError('')
                }}
                className='auth-link min-h-0 justify-self-center text-sm font-medium underline underline-offset-4'
              >
                Use password instead
              </button>
            ) : null}
            {methods.phoneOtp ? (
              <button
                type='button'
                onClick={() => {
                  setStep1Mode('phone')
                  setStage('email')
                  setOtpError('')
                }}
                className='auth-link min-h-0 justify-self-center text-sm font-medium underline underline-offset-4'
              >
                Use phone sign-in code instead
              </button>
            ) : null}
          </div>
        )}

        {stage === 'phone-code' && (
          <div className='grid gap-3'>
            <p className='text-sm text-muted-foreground'>
              {phone} — a 6-digit code was sent to this number.
            </p>
            {phoneError && (
              <p role='alert' className='text-sm text-destructive'>
                {phoneError}
              </p>
            )}
            <Form {...phoneCodeForm}>
              <form
                onSubmit={phoneCodeForm.handleSubmit(onPhoneCodeSubmit)}
                className='grid gap-2'
              >
                <FormField
                  control={phoneCodeForm.control}
                  name='code'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className='sr-only'>Login code</FormLabel>
                      <FormControl>
                        <InputOTP
                          maxLength={6}
                          {...field}
                          containerClassName='justify-between'
                        >
                          {otpSlots('phone')}
                        </InputOTP>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Button
                  className='auth-btn auth-btn-primary mt-2'
                  disabled={phoneCode.length < 6 || isLoading}
                >
                  {isLoading ? <EcoMateLoader size='sm' className='text-white dark:text-white' /> : null}
                  Verify and sign in
                </Button>
              </form>
            </Form>
            <div className='flex items-center justify-between text-sm'>
              <button
                type='button'
                onClick={onPhoneResend}
                disabled={isLoading || resendCooldown.remaining > 0}
                className='auth-link min-h-0 font-medium underline underline-offset-4 disabled:opacity-50'
              >
                {resendCooldown.remaining > 0
                  ? `Resend code (${resendCooldown.remaining}s)`
                  : 'Resend code'}
              </button>
              <button
                type='button'
                onClick={() => {
                  setStep1Mode('phone')
                  setStage('email')
                  setPhoneError('')
                }}
                className='auth-link min-h-0 font-medium underline underline-offset-4'
              >
                Use a different number
              </button>
            </div>
            {methods.password || methods.emailOtp ? (
              <button
                type='button'
                onClick={() => {
                  setStep1Mode('email')
                  setStage('email')
                  setPhoneError('')
                }}
                className='auth-link min-h-0 justify-self-center text-sm font-medium underline underline-offset-4'
              >
                Use email sign-in instead
              </button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  )
}
