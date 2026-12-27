import { useEffect, useRef, useState } from 'react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { authClient } from '@/lib/better-auth-client'
import { sanitizeRedirectTarget } from '@/lib/session-redirect'
import { Card, CardContent } from '@/components/ui/card'
import { CircleAlert } from 'lucide-react'
import { AuthLayout } from '../auth-layout'
import { AuthBrandHeader } from '../auth-brand-header'
import { AuthCardFooter } from '../auth-card-footer'
import { UserAuthForm } from './components/user-auth-form'
import { apiClient } from '@/lib/api-client'
import { deriveMfaSetupState, type MfaPolicy } from '@/lib/mfa-policy'
import { claimAutoRedirect, safeRedirectTarget } from '@/lib/auth-loop-guard'

/**
 * Tenant admin sign-in (login redesign Step 1, polished to
 * Clerk-clean): ONE compact 400px card, and nothing else on the
 * page. The brand header (AuthBrandHeader — the store's own mark,
 * exactly as the storefront header renders it) is the FIRST thing
 * inside the card, like Clerk's logo + "Sign in to Clerk"; there is
 * no "Sign in" heading block and no sign-up line in the header.
 * "Don't have an account? Sign up" lives ONLY in the footer strip
 * above "Secured by EcoMate". The Terms / Privacy links live in the
 * PAGE footer (AuthLayout), never in this card.
 *
 * All banners from the old card are kept (?error= social failure,
 * ?expired=1 session expiry, ?customer=1 customer bounce,
 * ?registered=1 new customer account). Social sign-in now goes
 * through the central redirect, so it works on custom domains too —
 * there is no custom-domain hint anymore.
 */
/**
 * Hard cap on the boot session check. The BA client fetch has no
 * timeout of its own, so a hung/slow auth endpoint (staging
 * 2026-12-22: sign-in stuck on the loading splash) would otherwise
 * strand the operator on the splash forever — the form must win
 * after this long. A session that settles after the cap belongs to
 * the form's own flow, exactly like a late-appearing session today.
 */
export const SIGN_IN_BOOT_TIMEOUT_MS = 8_000

export function SignIn() {
  const { redirect, expired, customer, registered, error } = useSearch({
    from: '/(auth)/sign-in',
  })
  // Single-banner priority: the form's no-access banner outranks every
  // page banner; among page banners, social error > customer bounce >
  // registered > session-expired. Never stack warnings (Boss
  // screenshot 2026-12-06).
  const [blocked, setBlocked] = useState(false)
  const [initialMfaSetup, setInitialMfaSetup] = useState<{
    policy: MfaPolicy
    canSkip: boolean
  } | null>(null)
  const navigate = useNavigate()
  // Boot session check before render (same reload-flash pattern as the
  // console, Boss 2026-12-10): a signed-in operator reloading
  // /sign-in sees the branded splash, then lands in the admin — never
  // a flash of the sign-in form. Only the FIRST settled reading
  // decides: a session appearing later belongs to the form's own
  // sign-in flow (MFA / membership / customer checks), which must not
  // be raced by an auto-redirect here. ?customer=1 / ?expired=1 keep
  // the form (the bounce/expiry explanation owns the page).
  const { data: bootSession, isPending: bootPending, refetch: refetchBoot } =
    authClient.useSession()
  const [bootPhase, setBootPhase] = useState<'checking' | 'form'>('checking')
  const bootRefetchedRef = useRef(false)
  const [bootRefetchDone, setBootRefetchDone] = useState(false)
  // Never strand on the splash: if the session check (or its
  // confirm refetch) has not settled within the cap, show the form.
  useEffect(() => {
    if (bootPhase !== 'checking') return
    const timer = setTimeout(
      () => setBootPhase('form'),
      SIGN_IN_BOOT_TIMEOUT_MS,
    )
    return () => clearTimeout(timer)
  }, [bootPhase])
  useEffect(() => {
    if (bootPhase !== 'checking') return
    const t = setTimeout(() => setBootPhase('form'), 10_000)
    return () => clearTimeout(t)
  }, [bootPhase])
  useEffect(() => {
    if (bootPhase !== 'checking' || bootPending) return
    if (bootSession?.session) {
      if (customer === '1' || expired === '1') {
        setBootPhase('form')
        return
      }
      // Social return / reload: an enrolment prompt from policy must
      // show before entering (required = no skip, optional = skip
      // setup). A failed /auth/me read falls through to the app,
      // whose layout re-checks membership.
      let cancelled = false
      apiClient
        .get('/auth/me')
        .then((res) => {
          if (cancelled) return
          const me = res.data?.user || res.data
          const setup = deriveMfaSetupState(me ?? {})
          if (setup.prompt && me?.role !== 'customer') {
            setInitialMfaSetup({ policy: setup.policy, canSkip: setup.canSkip })
            setBootPhase('form')
          } else {
            claimAutoRedirect() ? navigate({ to: safeRedirectTarget(redirect) ?? '/', replace: true }) : setBootPhase('form')
          }
        })
        .catch(() => {
          if (!cancelled) claimAutoRedirect() ? navigate({ to: safeRedirectTarget(redirect) ?? '/', replace: true }) : setBootPhase('form')
        })
      return () => {
        cancelled = true
      }
    }
    if (!bootRefetchedRef.current) {
      // Confirm ONCE against the server before deciding either way.
      // A settled null can be a stale cached reading (see the
      // authenticated layout's bridge) — and a settled session can
      // be a stale cookie-cache reading of a session the server has
      // already dropped. Trusting the cached session here while the
      // layout trusts its fresh null ping-pongs sign-in <-> admin,
      // nesting the redirect URL until the browser hangs (live
      // 2026-12-22, ~550KB URL). Both arms wait for the fresh check.
      bootRefetchedRef.current = true
      refetchBoot({ query: { disableCookieCache: true } })
        .catch(() => {})
        .finally(() => setBootRefetchDone(true))
      return
    }
    if (!bootRefetchDone) return
    if (bootSession?.session) {
      navigate({ to: sanitizeRedirectTarget(redirect), replace: true })
      return
    }
    setBootPhase('form')
  }, [
    bootPhase,
    bootPending,
    bootSession,
    bootRefetchDone,
    customer,
    expired,
    redirect,
    navigate,
    refetchBoot,
  ])
  if (bootPhase === 'checking') {
    return (
      <AuthLayout>
        <Card className='w-full max-w-[400px] gap-4 rounded-[3px]'>
          <CardContent className='px-5'>
            <div className='mb-4'>
              <AuthBrandHeader />
            </div>
            <div className='flex justify-center pb-5 pt-3'>
              <EcoMateLoader size='lg' />
            </div>
          </CardContent>
        </Card>
      </AuthLayout>
    )
  }
  const banner = blocked
    ? null
    : error === 'TWO_FACTOR_REQUIRED' || error === 'two_factor_required'
      ? null // the form shows the challenge step instead
      : error
      ? 'error'
      : customer === '1'
        ? 'customer'
        : registered === '1'
          ? 'registered'
          : expired === '1'
            ? 'expired'
            : null

  return (
    <AuthLayout>
      <Card className='w-full max-w-[400px] gap-4 rounded-[3px]'>
        <CardContent className='px-5'>
          <div className='mb-4'>
            <AuthBrandHeader />
          </div>
          {banner === 'error' && (
            <div
              role='alert'
              className='mb-4 flex items-start gap-2 rounded-[3px] border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300'
            >
              <CircleAlert className='h-4 w-4 mt-0.5 shrink-0' />
              <span>
                {error === 'access_denied'
                  ? 'Social sign-in was cancelled. Please try again or sign in with email.'
                  : error === 'account_not_linked'
                    ? 'That Google account uses a different email than your EcoMate account. Sign in with the Google account for your EcoMate email, or use your password.'
                    : 'Social sign-in failed. Please try again or sign in with email.'}
              </span>
            </div>
          )}
          {banner === 'expired' && (
            <div
              role='status'
              className='mb-4 flex items-start gap-2 rounded-[3px] border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300'
            >
              <CircleAlert className='h-4 w-4 mt-0.5 shrink-0' />
              <span>Your session has expired. Please sign in again.</span>
            </div>
          )}
          {banner === 'customer' && (
            <div
              role='alert'
              className='mb-4 flex items-start gap-2 rounded-[3px] border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300'
            >
              <CircleAlert className='h-4 w-4 mt-0.5 shrink-0' />
              <span>
                You are signed in with a customer account. Customer accounts
                cannot access the admin application.
              </span>
            </div>
          )}
          {banner === 'registered' && (
            <div
              role='status'
              className='mb-4 flex items-start gap-2 rounded-[3px] border border-green-300 bg-green-50 p-3 text-sm text-green-800 dark:border-green-800 dark:bg-green-950/40 dark:text-green-300'
            >
              <CircleAlert className='h-4 w-4 mt-0.5 shrink-0' />
              <span>
                Account created successfully! Your account is a customer
                account — sign in to the EcoMate Website to shop. Customer accounts
                cannot access the admin application.
              </span>
            </div>
          )}
          <UserAuthForm redirectTo={safeRedirectTarget(redirect)} onBlockedChange={setBlocked} initialMfaSetup={initialMfaSetup} />
        </CardContent>
        <AuthCardFooter showSignUp />
      </Card>
    </AuthLayout>
  )
}
