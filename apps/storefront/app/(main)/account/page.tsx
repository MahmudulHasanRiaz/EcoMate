"use client";

import { useState, useEffect } from 'react';
import { EcoMateLoader } from '@/components/EcoMateLoader';
import { useAuth } from '@/context/AuthContext';
import { useStorefrontConfig } from '@/context/StorefrontConfigContext';
import apiClient from '@/lib/api-client';
import {
  DEFAULT_CENTRAL_AUTH_HOST,
  normalizeCentralAuthHost,
  normalizeSocialProviders,
  type SocialProviderId,
} from '@/lib/ba-auth-errors';
import {
  resolveBrandMark,
  brandMarkInputFromBranding,
  type BrandMarkInput,
  type ResolvedBrandMark,
} from '@/lib/brand-mark';
import {
  normalizeLoginMethods,
  DEFAULT_LOGIN_METHODS,
} from '@/lib/login-methods';
import { BrandMark } from '@/components/BrandMark';
import { SocialSignIn } from '@/components/auth/SocialSignIn';
import { AuthCardFooter } from '@/components/auth/AuthCardFooter';
import { OtpCodeInput } from '@/components/auth/OtpCodeInput';
import { useResendCooldown } from '@/components/auth/use-resend-cooldown';
import { Sidebar, canViewMyHr } from './Sidebar';
import { ProfileSection } from './sections/ProfileSection';
import { OrdersSection } from './sections/OrdersSection';
import { AddressesSection } from './sections/AddressesSection';
import dynamic from 'next/dynamic';
// HR + referral ship only to customers who open those sections, not in
// every account page bundle.
const HrSection = dynamic(
  () => import('./sections/HrSection').then((m) => m.HrSection),
  { ssr: false },
);
const ReferralSection = dynamic(
  () => import('./sections/ReferralSection').then((m) => m.ReferralSection),
  { ssr: false },
);

type Section = 'profile' | 'orders' | 'addresses' | 'hr' | 'referral';

/**
 * Sign-in stages — the tenant admin widget's one-step-at-a-time flow
 * (login redesign Step 1): email first, then the tenant's default
 * method (password, or the 6-digit code when email OTP is default).
 */
type SignInStage = 'email' | 'password' | 'otp-code';
/** Forgot-password stages — email → code → new password → done. */
type ForgotStage = 'forgot-email' | 'forgot-code' | 'forgot-password' | 'forgot-done';

/**
 * The customer auth widget — the tenant admin login's Clerk-like
 * mini widget (login redesign Step 1), adapted to the storefront:
 * one compact 400px card, 34px fields, 3px radius, the brand header
 * (the store's own mark, exactly as the storefront header renders
 * it — tenant logo when configured, else the V2 EcoMate mark) first
 * inside the card, no tagline, social row for configured providers
 * only, email-first one-step-at-a-time sign-in, and the shared
 * footer (plain switch row + "Secured by {store}" strip).
 *
 * The storefront's own language is kept: the tenant brand-blue
 * button (`bg-brand-blue`), the gray-50 fields, the existing
 * `AuthContext` calls — only the presentation changes, never the
 * auth logic. Everything on this page is English: no Bangla label
 * may appear on any auth card (Boss rule, 2026-11-30).
 *
 * Auth-scoped tokens (do NOT leak these into the rest of the
 * storefront): card `max-w-[400px]`, fields/buttons `h-[34px]`,
 * radius `rounded-[3px]`.
 */
const FIELD_CLASS =
  'w-full h-[34px] px-3 bg-gray-50 border border-gray-200 rounded-[3px] outline-none transition-colors hover:border-gray-300 focus:bg-white focus:border-brand-blue focus-visible:ring-2 focus-visible:ring-[color:var(--color-brand-blue)]/40 text-sm';
const LABEL_CLASS = 'text-xs font-semibold text-gray-600 ml-1';
const PRIMARY_BTN_CLASS =
  'w-full h-[34px] bg-brand-blue hover:bg-brand-blue/90 text-white text-sm font-bold rounded-[3px] transition-all shadow-lg shadow-brand-blue/20 active:scale-[0.98] disabled:opacity-60 disabled:cursor-not-allowed flex items-center justify-center gap-2';
const LINK_CLASS =
  'font-medium text-brand-blue underline underline-offset-4 hover:underline';
const ERROR_CLASS =
  'text-red-500 text-xs font-medium bg-red-50 p-3 rounded-[3px]';

/**
 * Brand header for the customer auth cards — the store's own mark from
 * the same display mode as the storefront header, EcoMate's V2 mark
 * when the tenant has no logo set up (never the bare name alone, never
 * the old two-leaf mark). While the branding is still loading the
 * generic EcoMate mark shows, so the header never flashes a wrong
 * brand. Same rules as the tenant admin login's brand header.
 */
function AccountBrandHeader({ mark }: { mark: ResolvedBrandMark }) {
  return (
    <div className="mb-4 flex justify-center">
      <BrandMark mark={mark} stack />
    </div>
  );
}

/** The widget shell: one centered 400px card, brand header first. */
function AuthCard({
  mark,
  shake,
  onAnimationEnd,
  children,
}: {
  mark: ResolvedBrandMark;
  shake: boolean;
  onAnimationEnd: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="mx-auto px-4 py-12 md:py-24">
      <div
        className={`mx-auto w-full max-w-[400px] rounded-[3px] border border-gray-100 bg-white p-5 shadow-sm ${
          shake ? 'auth-shake' : ''
        }`}
        onAnimationEnd={onAnimationEnd}
      >
        <AccountBrandHeader mark={mark} />
        {children}
      </div>
    </div>
  );
}

export default function AccountPage() {
  const {
    user,
    loading,
    login,
    requestLoginOtp,
    loginWithOtp,
    requestPasswordReset,
    resetPassword,
    register,
    twoFactorRequired,
    verifyTwoFactor,
    verifyBackupCode,
    clearTwoFactor,
  } = useAuth();
  const { config } = useStorefrontConfig();
  const [activeSection, setActiveSection] = useState<Section>('profile');
  // Deep-linkable sections: #orders / #addresses / #hr / #referral,
  // synced both ways so back/forward and shared links land correctly.
  useEffect(() => {
    const fromHash = () => {
      const h = window.location.hash.replace('#', '') as Section;
      if (['profile', 'orders', 'addresses', 'hr', 'referral'].includes(h)) {
        setActiveSection(h);
      }
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    return () => window.removeEventListener('hashchange', fromHash);
  }, []);
  const navigateSection = (section: Section) => {
    setActiveSection(section);
    window.history.pushState(null, '', `#${section}`);
  };
  const [isLoginMode, setIsLoginMode] = useState(true);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [username, setUsername] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [challengeCode, setChallengeCode] = useState('');
  const [backupCode, setBackupCode] = useState('');
  const [useBackupCode, setUseBackupCode] = useState(false);
  // Central-redirect OAuth: which providers the central service has
  // configured for this tenant + the central auth host — from the
  // PUBLIC `GET /system-settings/branding` (same endpoint the admin
  // login reads). An old backend sends none → no social row at all:
  // an unconfigured provider never renders.
  const [configuredProviders, setConfiguredProviders] = useState<SocialProviderId[]>([]);
  const [centralAuthHost, setCentralAuthHost] = useState(DEFAULT_CENTRAL_AUTH_HOST);
  // Brand header for the login form (same endpoint, same fetch): the
  // store's name / logo / favicon / display mode. Null while loading
  // or when the fetch fails — the header then shows the generic
  // EcoMate mark, never a broken image.
  const [brandInput, setBrandInput] = useState<BrandMarkInput | null>(null);
  // Sign-in methods are SETTINGS-DRIVEN (same `login_methods` setting
  // as the tenant admin login): which methods show and which one opens
  // by default. While the fetch resolves the defaults apply
  // (password + email OTP on, password default), so the first view
  // never flashes a wrong method. Phone OTP is forced off — there is
  // no SMS provider yet (see normalizeLoginMethods).
  const [loginMethods, setLoginMethods] = useState(DEFAULT_LOGIN_METHODS);
  // Sign-in stages (email-first, one step at a time) + forgot flow.
  const [signInStage, setSignInStage] = useState<SignInStage>('email');
  const [showForgot, setShowForgot] = useState(false);
  const [forgotStage, setForgotStage] = useState<ForgotStage>('forgot-email');
  const [otpCode, setOtpCode] = useState('');
  const [forgotCode, setForgotCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [forgotError, setForgotError] = useState('');
  // Submit-error shake (300ms, one 4px shake — see auth-shake in
  // globals.css). Set on submit failure, cleared when the animation ends.
  const [shake, setShake] = useState(false);
  const resendCooldown = useResendCooldown(30);

  // Fetch the public branding only while the login form is showing —
  // the social row lives there, and a signed-in user never sees it.
  useEffect(() => {
    if (user || loading) return;
    let cancelled = false;
    apiClient
      .get('/system-settings/branding')
      .then((res) => {
        if (cancelled) return;
        const data = (res.data ?? {}) as Record<string, unknown>;
        setConfiguredProviders(normalizeSocialProviders(data['socialProviders']));
        setCentralAuthHost(normalizeCentralAuthHost(data['centralAuthHost']));
        setBrandInput(brandMarkInputFromBranding(data));
        setLoginMethods(
          normalizeLoginMethods(data['loginMethods'], data['smsAvailable'] === true),
        );
      })
      .catch((err) => { console.error('Request failed:', err); }) // silently fall back: no social row
    return () => {
      cancelled = true;
    };
  }, [user, loading]);

  // Social sign-in returns here with `?error=` when the provider (or the
  // user) refuses — surface it instead of a silent landing on the form.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const err = params.get('error');
    if (!err) return;
    setError(
      err === 'access_denied'
        ? 'Social sign-in was cancelled. Please try again or sign in with email.'
        : 'Social sign-in failed. Please try again or sign in with email.',
    );
    window.history.replaceState(null, '', window.location.pathname);
  }, []);

  // Brand header for the auth cards below (computed once — pure).
  const brandMark = resolveBrandMark(brandInput ?? {});
  // Store name for the "Secured by …" strip — the raw store name from
  // the branding payload, EcoMate when the tenant set none.
  const storeName =
    typeof brandInput?.name === 'string' && brandInput.name.trim()
      ? brandInput.name.trim()
      : 'EcoMate';

  /** Send the sign-in code; true when sent (caller moves to otp-code). */
  async function sendSignInCode(targetEmail: string): Promise<boolean> {
    setSubmitting(true);
    setError('');
    try {
      await requestLoginOtp(targetEmail);
      setOtpCode('');
      resendCooldown.start();
      setSignInStage('otp-code');
      return true;
    } catch (err: unknown) {
      setError(
        (err as { message?: string })?.message ||
          'Could not send the code. Please try again.',
      );
      setShake(true);
      return false;
    } finally {
      setSubmitting(false);
    }
  }

  async function handleEmailContinue(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    // The step that opens follows the tenant's DEFAULT method: the
    // 6-digit code boxes (code sent first) when email OTP is default,
    // the password field otherwise. If the code cannot be sent, fall
    // back to the password step when it is enabled, so the user is
    // never stuck on step 1.
    const emailOtpFirst =
      loginMethods.emailOtp && loginMethods.default === 'emailOtp';
    if (emailOtpFirst) {
      const sent = await sendSignInCode(email);
      if (!sent && loginMethods.password) setSignInStage('password');
      return;
    }
    setSignInStage('password');
  }

  async function handlePasswordSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await login(email, password);
    } catch (err: unknown) {
      const message =
        (err as { response?: { data?: { message?: string } }; message?: string })
          ?.response?.data?.message ||
        (err as { message?: string })?.message ||
        'Authentication failed';
      setError(message);
      setShake(true);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleOtpSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await loginWithOtp(email, otpCode.trim());
    } catch (err: unknown) {
      setError(
        (err as { message?: string })?.message || 'Invalid code. Please try again.',
      );
      setShake(true);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleOtpResend() {
    setError('');
    setSubmitting(true);
    try {
      // Resend rotates: a fresh code is issued and the previous one stops
      // working (resendStrategy "rotate", service-side).
      await requestLoginOtp(email);
      setOtpCode('');
      resendCooldown.start();
    } catch (err: unknown) {
      setError(
        (err as { message?: string })?.message || 'Could not resend the code.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRegisterSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await register({ firstName, lastName, username, email, phoneNumber, password });
    } catch (err: unknown) {
      setError(
        (err as { response?: { data?: { message?: string } }; message?: string })
          ?.response?.data?.message ||
          (err as { message?: string })?.message ||
          'Authentication failed',
      );
      setShake(true);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleChallengeSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      if (useBackupCode) await verifyBackupCode(backupCode.trim());
      else await verifyTwoFactor(challengeCode.trim());
    } catch (err: unknown) {
      setError(
        (err as { message?: string })?.message || 'Invalid code. Please try again.',
      );
      setShake(true);
    } finally {
      setSubmitting(false);
    }
  }

  // --- Forgot password (login redesign Step 2): email → 6-digit code
  // → new password, in-widget. The response is generic by design
  // (anti-enumeration) — the same confirmation shows whether or not
  // the email exists, and the flow always advances to the code step.
  async function handleForgotEmailSubmit(e: React.FormEvent) {
    e.preventDefault();
    setForgotError('');
    setSubmitting(true);
    try {
      await requestPasswordReset(email);
    } catch {
      // Never reveal whether the email exists.
    } finally {
      setForgotCode('');
      resendCooldown.start();
      setForgotStage('forgot-code');
      setSubmitting(false);
    }
  }

  async function handleForgotResend() {
    setForgotError('');
    setSubmitting(true);
    try {
      await requestPasswordReset(email);
      resendCooldown.start();
    } catch {
      // Same confirmation either way (anti-enumeration).
    } finally {
      setSubmitting(false);
    }
  }

  // Mirrors the backend StrongPasswordConstraint exactly (same as the
  // tenant admin forgot flow), so the user gets the failure here
  // instead of a round-trip: min 8 chars, one uppercase, one
  // lowercase, one number, one special character.
  function validateNewPassword(pw: string, confirm: string): string | null {
    if (pw.length < 8) return 'Password must be at least 8 characters long.';
    if (!/[A-Z]/.test(pw)) return 'Password must include an uppercase letter.';
    if (!/[a-z]/.test(pw)) return 'Password must include a lowercase letter.';
    if (!/[0-9]/.test(pw)) return 'Password must include a number.';
    if (!/[!@#$%^&*()_+\-=[\]{}|;':",./<>?]/.test(pw))
      return 'Password must include a special character.';
    if (pw !== confirm) return "Passwords don't match.";
    return null;
  }

  async function handleForgotPasswordSubmit(e: React.FormEvent) {
    e.preventDefault();
    const validation = validateNewPassword(newPassword, confirmPassword);
    if (validation) {
      setForgotError(validation);
      setShake(true);
      return;
    }
    setForgotError('');
    setSubmitting(true);
    try {
      // The code is verified together with the password submit (the
      // service has no verify-only call); a wrong code surfaces here,
      // with a link back to the code step.
      await resetPassword(email, forgotCode.trim(), newPassword);
      setForgotStage('forgot-done');
    } catch (err: unknown) {
      setForgotError(
        (err as { message?: string })?.message ||
          'Could not reset your password. Please try again.',
      );
      setShake(true);
    } finally {
      setSubmitting(false);
    }
  }

  function backToSignIn() {
    setShowForgot(false);
    setForgotStage('forgot-email');
    setForgotError('');
    setForgotCode('');
    setNewPassword('');
    setConfirmPassword('');
    setSignInStage('email');
    setOtpCode('');
    setError('');
  }

  function switchMode(toLogin: boolean) {
    setIsLoginMode(toLogin);
    backToSignIn();
  }

  if (loading) {
    return (
      <div className="max-w-md mx-auto px-4 py-24 flex items-center justify-center">
        <EcoMateLoader size="lg" />
      </div>
    );
  }

  // Phase 3 (Q11): a TOTP-enabled customer signs in with password first,
  // then verifies a code here. `login()` sets `twoFactorRequired` instead
  // of throwing, so this screen replaces the form until the challenge
  // succeeds (or the user goes back to the password form).
  if (!user && twoFactorRequired) {
    return (
      <AuthCard mark={brandMark} shake={shake} onAnimationEnd={() => setShake(false)}>
        <div key="challenge" className="auth-step grid gap-3">
          <div>
            <h2 className="text-base font-semibold tracking-tight text-gray-800">
              Two-factor authentication
            </h2>
            <p className="mt-1 text-sm text-gray-500">
              Two-factor authentication is on for this account. Enter the 6-digit
              code from your authenticator app to continue.
            </p>
          </div>
          <form onSubmit={handleChallengeSubmit} className="grid gap-3">
            {!useBackupCode ? (
              <div className="space-y-1">
                <label className={LABEL_CLASS}>Authentication code</label>
                <OtpCodeInput
                  value={challengeCode}
                  onChange={setChallengeCode}
                  disabled={submitting}
                  autoFocus
                  invalid={Boolean(error)}
                  ariaLabel="Authentication code"
                />
              </div>
            ) : (
              <div className="space-y-1">
                <label className={LABEL_CLASS}>Recovery code</label>
                <input
                  type="text"
                  autoComplete="one-time-code"
                  value={backupCode}
                  onChange={(e) => setBackupCode(e.target.value)}
                  placeholder="XXXXX-XXXXX"
                  className={FIELD_CLASS}
                  required
                  autoFocus
                />
              </div>
            )}
            {error && (
              <div role="alert" className={ERROR_CLASS}>
                {error}
              </div>
            )}
            <button
              type="submit"
              disabled={
                submitting ||
                (!useBackupCode && challengeCode.length < 6) ||
                (useBackupCode && !backupCode.trim())
              }
              className={PRIMARY_BTN_CLASS}
            >
              {submitting ? (
                <EcoMateLoader size="sm" tone="current" />
              ) : (
                'Verify and sign in'
              )}
            </button>
          </form>
          <div className="flex items-center justify-between text-sm">
            <button
              type="button"
              onClick={() => setUseBackupCode(!useBackupCode)}
              className={`${LINK_CLASS} text-sm`}
            >
              {useBackupCode ? 'Use authenticator code instead' : 'Use a recovery code instead'}
            </button>
            <button
              type="button"
              onClick={() => {
                clearTwoFactor();
                setChallengeCode('');
                setBackupCode('');
                setUseBackupCode(false);
                setError('');
              }}
              className={`${LINK_CLASS} text-sm`}
            >
              Back to sign-in
            </button>
          </div>
        </div>
        <AuthCardFooter
          mode="sign-in"
          storeName={storeName}
          onSwitchMode={() => switchMode(false)}
        />
      </AuthCard>
    );
  }

  if (!user) {
    return (
      <AuthCard mark={brandMark} shake={shake} onAnimationEnd={() => setShake(false)}>
        {isLoginMode && !showForgot && (
          <div key={signInStage} className="auth-step grid gap-4">
            <SocialSignIn
              providers={configuredProviders}
              centralAuthHost={centralAuthHost}
            />
            {signInStage === 'email' && (
              <form onSubmit={handleEmailContinue} className="grid gap-3">
                {/*
                  R-BITWARDEN: explicit autocomplete tokens so password
                  managers can identify the auth form (see the tenant
                  admin sign-in form). The password token switches with
                  the login/signup mode below.
                */}
                <div className="space-y-1">
                  <label className={LABEL_CLASS}>Email address</label>
                  <input
                    type="email"
                    autoComplete="username"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@example.com"
                    className={FIELD_CLASS}
                    required
                    autoFocus
                  />
                </div>
                {error && (
                  <div role="alert" className={ERROR_CLASS}>
                    {error}
                  </div>
                )}
                <button type="submit" disabled={submitting} className={PRIMARY_BTN_CLASS}>
                  {submitting ? <EcoMateLoader size="sm" tone="current" /> : 'Continue'}
                </button>
              </form>
            )}
            {signInStage === 'password' && (
              <form onSubmit={handlePasswordSubmit} className="grid gap-3">
                <p className="text-sm text-gray-500">
                  Signing in as <span className="font-medium text-gray-800">{email}</span>{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setSignInStage('email');
                      setError('');
                    }}
                    className={LINK_CLASS}
                  >
                    Change
                  </button>
                </p>
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label className={LABEL_CLASS}>Password</label>
                    <button
                      type="button"
                      onClick={() => {
                        setShowForgot(true);
                        setForgotStage('forgot-email');
                        setForgotError('');
                      }}
                      className={`${LINK_CLASS} text-sm`}
                    >
                      Forgot password?
                    </button>
                  </div>
                  <input
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    className={FIELD_CLASS}
                    required
                    autoFocus
                  />
                </div>
                {error && (
                  <div role="alert" className={ERROR_CLASS}>
                    {error}
                  </div>
                )}
                <button type="submit" disabled={submitting} className={PRIMARY_BTN_CLASS}>
                  {submitting ? <EcoMateLoader size="sm" tone="current" /> : 'Sign in'}
                </button>
                {loginMethods.emailOtp && (
                  <button
                    type="button"
                    onClick={() => {
                      void sendSignInCode(email);
                    }}
                    disabled={submitting}
                    className={`${LINK_CLASS} justify-self-center text-sm disabled:opacity-50`}
                  >
                    Email me a sign-in code instead
                  </button>
                )}
              </form>
            )}
            {signInStage === 'otp-code' && (
              <div className="grid gap-3">
                <p className="text-sm text-gray-500">
                  {email} — a 6-digit code was sent to this email. It expires in
                  15 minutes.
                </p>
                {error && (
                  <p role="alert" className="text-sm text-red-500">
                    {error}
                  </p>
                )}
                <form onSubmit={handleOtpSubmit} className="grid gap-2">
                  <OtpCodeInput
                    value={otpCode}
                    onChange={setOtpCode}
                    disabled={submitting}
                    autoFocus
                    invalid={Boolean(error)}
                    ariaLabel="Login code"
                  />
                  <button
                    type="submit"
                    disabled={submitting || otpCode.length < 6}
                    className={PRIMARY_BTN_CLASS}
                  >
                    {submitting ? (
                      <EcoMateLoader size="sm" tone="current" />
                    ) : (
                      'Verify and sign in'
                    )}
                  </button>
                </form>
                <div className="flex items-center justify-between text-sm">
                  <button
                    type="button"
                    onClick={handleOtpResend}
                    disabled={submitting || resendCooldown.remaining > 0}
                    className={`${LINK_CLASS} text-sm disabled:opacity-50`}
                  >
                    {resendCooldown.remaining > 0
                      ? `Resend code (${resendCooldown.remaining}s)`
                      : 'Resend code'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSignInStage('email');
                      setOtpCode('');
                      setError('');
                    }}
                    className={`${LINK_CLASS} text-sm`}
                  >
                    Use a different email
                  </button>
                </div>
                {loginMethods.password && (
                  <button
                    type="button"
                    onClick={() => {
                      setSignInStage('password');
                      setError('');
                    }}
                    className={`${LINK_CLASS} justify-self-center text-sm`}
                  >
                    Use password instead
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {isLoginMode && showForgot && (
          <div key={forgotStage} className="auth-step grid gap-3">
            <div>
              <h2 className="text-base font-semibold tracking-tight text-gray-800">
                Forgot password
              </h2>
              <p className="mt-1 text-sm text-gray-500">
                {forgotStage === 'forgot-done'
                  ? 'Your password has been reset. Sign in with your new password.'
                  : "Enter your email and we'll send you a 6-digit code."}
              </p>
            </div>
            {forgotStage === 'forgot-email' && (
              <form onSubmit={handleForgotEmailSubmit} className="grid gap-3">
                <div className="space-y-1">
                  <label className={LABEL_CLASS}>Email</label>
                  <input
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@example.com"
                    className={FIELD_CLASS}
                    required
                    autoFocus
                  />
                </div>
                <button type="submit" disabled={submitting} className={PRIMARY_BTN_CLASS}>
                  {submitting ? (
                    <EcoMateLoader size="sm" tone="current" />
                  ) : (
                    'Send reset code'
                  )}
                </button>
              </form>
            )}
            {forgotStage === 'forgot-code' && (
              <div className="grid gap-3">
                <p className="text-sm text-gray-500">
                  Enter the 6-digit code sent to {email}. It expires in 15 minutes.
                </p>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (forgotCode.length === 6) setForgotStage('forgot-password');
                  }}
                  className="grid gap-2"
                >
                  <OtpCodeInput
                    value={forgotCode}
                    onChange={setForgotCode}
                    disabled={submitting}
                    autoFocus
                    ariaLabel="Reset code"
                  />
                  <button
                    type="submit"
                    disabled={submitting || forgotCode.length < 6}
                    className={PRIMARY_BTN_CLASS}
                  >
                    Continue
                  </button>
                </form>
                <div className="flex items-center justify-between text-sm">
                  <button
                    type="button"
                    onClick={handleForgotResend}
                    disabled={submitting || resendCooldown.remaining > 0}
                    className={`${LINK_CLASS} text-sm disabled:opacity-50`}
                  >
                    {resendCooldown.remaining > 0
                      ? `Resend code (${resendCooldown.remaining}s)`
                      : 'Resend code'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setForgotStage('forgot-email');
                      setForgotError('');
                      setForgotCode('');
                    }}
                    className={`${LINK_CLASS} text-sm`}
                  >
                    Send to a different email
                  </button>
                </div>
              </div>
            )}
            {forgotStage === 'forgot-password' && (
              <form onSubmit={handleForgotPasswordSubmit} className="grid gap-3">
                <p className="text-sm text-gray-500">Choose a new password for {email}.</p>
                <div className="space-y-1">
                  <label className={LABEL_CLASS}>New password</label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="••••••••"
                    className={FIELD_CLASS}
                    required
                    autoFocus
                  />
                </div>
                <div className="space-y-1">
                  <label className={LABEL_CLASS}>Confirm new password</label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="••••••••"
                    className={FIELD_CLASS}
                    required
                  />
                </div>
                {forgotError && (
                  <p role="alert" className="text-sm text-red-500">
                    {forgotError}{' '}
                    <button
                      type="button"
                      onClick={() => {
                        setForgotStage('forgot-code');
                        setForgotError('');
                      }}
                      className={LINK_CLASS}
                    >
                      Check the code again.
                    </button>
                  </p>
                )}
                <button type="submit" disabled={submitting} className={PRIMARY_BTN_CLASS}>
                  {submitting ? (
                    <EcoMateLoader size="sm" tone="current" />
                  ) : (
                    'Reset password'
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setForgotStage('forgot-code')}
                  className={`${LINK_CLASS} self-start text-sm`}
                >
                  Back to the code
                </button>
              </form>
            )}
            {forgotStage === 'forgot-done' && (
              <button
                type="button"
                onClick={backToSignIn}
                className={PRIMARY_BTN_CLASS}
              >
                Back to sign-in
              </button>
            )}
            {forgotStage !== 'forgot-done' && (
              <button
                type="button"
                onClick={backToSignIn}
                className={`${LINK_CLASS} self-start text-sm`}
              >
                Back to sign-in
              </button>
            )}
          </div>
        )}

        {!isLoginMode && (
          <div key="register" className="auth-step grid gap-4">
            <div>
              <h2 className="text-base font-semibold tracking-tight text-gray-800">
                Create account
              </h2>
              <p className="mt-1 text-sm text-gray-500">
                Create your account to shop, track orders and check out faster.
              </p>
            </div>
            <form onSubmit={handleRegisterSubmit} className="grid gap-3">
              {/*
                R-BITWARDEN: explicit autocomplete tokens so password
                managers can identify the auth form (see the tenant
                admin sign-in form). The password token switches with
                the login/signup mode below.
              */}
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className={LABEL_CLASS}>First Name</label>
                  <input
                    type="text"
                    autoComplete="given-name"
                    value={firstName}
                    onChange={(e) => setFirstName(e.target.value)}
                    placeholder="First name"
                    className={FIELD_CLASS}
                  />
                </div>
                <div className="space-y-1">
                  <label className={LABEL_CLASS}>Last Name</label>
                  <input
                    type="text"
                    autoComplete="family-name"
                    value={lastName}
                    onChange={(e) => setLastName(e.target.value)}
                    placeholder="Last name"
                    className={FIELD_CLASS}
                  />
                </div>
              </div>
              <div className="space-y-1">
                <label className={LABEL_CLASS}>Username</label>
                <input
                  type="text"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="username"
                  className={FIELD_CLASS}
                />
              </div>
              <div className="space-y-1">
                <label className={LABEL_CLASS}>Phone Number</label>
                <input
                  type="tel"
                  autoComplete="tel"
                  value={phoneNumber}
                  onChange={(e) => setPhoneNumber(e.target.value)}
                  placeholder="+8801700000000"
                  className={FIELD_CLASS}
                />
              </div>
              <div className="space-y-1">
                <label className={LABEL_CLASS}>Email</label>
                <input
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@example.com"
                  className={FIELD_CLASS}
                  required
                />
              </div>
              <div className="space-y-1">
                <label className={LABEL_CLASS}>Password</label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className={FIELD_CLASS}
                  required
                />
              </div>
              {error && (
                <div role="alert" className={ERROR_CLASS}>
                  {error}
                </div>
              )}
              <button type="submit" disabled={submitting} className={PRIMARY_BTN_CLASS}>
                {submitting ? (
                  <EcoMateLoader size="sm" tone="current" />
                ) : (
                  'Create Account'
                )}
              </button>
            </form>
          </div>
        )}

        <AuthCardFooter
          mode={isLoginMode ? 'sign-in' : 'sign-up'}
          storeName={storeName}
          onSwitchMode={() => switchMode(!isLoginMode)}
        />
      </AuthCard>
    );
  }

  const renderSection = () => {
    const canViewHr = canViewMyHr(user, config);
    switch (activeSection) {
      case 'profile': return <ProfileSection />;
      case 'orders': return <OrdersSection />;
      case 'addresses': return <AddressesSection />;
      case 'hr': return canViewHr ? <HrSection /> : <ProfileSection />;
      case 'referral': return <ReferralSection />;
      default: return <ProfileSection />;
    }
  };

  return (
    <div className="max-w-5xl mx-auto px-4 py-8 md:py-12">
      <div className="flex flex-col md:flex-row gap-8">
        <div className="w-full md:w-80 flex-shrink-0">
          <Sidebar activeSection={activeSection} onNavigate={navigateSection} />
        </div>
        <div className="flex-1 space-y-6">
          {renderSection()}
        </div>
      </div>
    </div>
  );
}
