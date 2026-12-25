import { useEffect, useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from '@tanstack/react-router';
import { useAuth, type MfaSetup } from '../auth';
import { AuthBrandHeader } from '../components/auth-brand-header';
import { AuthCardFooter } from '../components/auth-card-footer';
import { AuthLayout } from '../components/auth-layout';
import { QrCode } from '../components/qr-code';
import { SessionSplash } from '../components/session-splash';
import { SocialSignIn } from '../components/social-sign-in';
import { errorMessage, ApiError, readJson } from '../lib/api';
import { groupSecret, type MfaPolicy } from '../lib/mfa';
import {
  forgotPasswordUrl,
  isSocialProviderId,
  type SocialProviderId,
} from '../lib/social';

type Step =
  | 'password'
  | 'otp'
  | 'code'
  | 'setup'
  | 'setup-code'
  | 'recovery';

/**
 * Console sign-in (login redesign, console step — the same centered
 * floating widget as the tenant admin login, EcoMate official brand).
 *
 * ONE compact 400px card and nothing else on the page (AuthLayout):
 * the brand header (EcoMate logo + name, no tagline) is the FIRST
 * thing inside the card; the page footer sits at the very bottom of
 * the PAGE, below the card. The console has no /terms or /privacy
 * routes, so the footer is plain "© <year> EcoMate" text, never dead
 * links. There is no sign-up row: operators are invited
 * (/accept-invite), there is no public operator sign-up. The social
 * row renders only for providers configured in Settings → OAuth
 * (fetched from the public endpoint before sign-in); with none
 * configured there is no row at all.
 *
 * The AUTH FLOW is unchanged from the old split-layout page — same
 * steps, same calls, same order — with ONE addition (2026-11-30):
 * email OTP as an ALTERNATIVE first factor, same widget, tenant-admin
 * pattern (email-first one-step-at-a-time, "Change email" on the code
 * screen, 60s resend cooldown). After EITHER first factor verifies,
 * the TOTP second-factor step follows unchanged — including forced MFA
 * enrolment (QR + secret) for a SUPERADMIN without MFA, and the
 * recovery-codes screen shown once. The server challenges
 * TOTP-enabled operators after either first factor, so email OTP never
 * signs an operator in without the second factor.
 *
 * Social sign-in (same pattern as the tenant admin login): the
 * configured OAuth providers are fetched from the PUBLIC endpoint
 * `GET /public/oauth-providers` before sign-in (no session needed)
 * and rendered as named buttons above the password form — 1 provider
 * full-width, 2–3 side by side, 0 providers no row at all (and no
 * "or" divider). A failed social flow lands back here with
 * ?error=social_failed and shows the banner above the buttons. An
 * unconfigured provider never renders — unconfigured means hidden at
 * runtime, never missing from the code.
 */
export function LoginPage() {
  const {
    session,
    sessionStatus,
    mfaSetupPending,
    login,
    sendEmailOtp,
    loginWithEmailOtp,
    completeMfa,
    startMfaSetup,
    verifyMfaSetup,
    skipMfaSetup,
    acknowledgeBackupCodes,
    api,
  } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  // First-factor method shown on the sign-in step (Better Auth).
  const [method, setMethod] = useState<'password' | 'email-otp'>('password');
  // First factor actually used — decides where Back goes, and whether
  // the MFA setup step must ask for the password (the OTP path never
  // typed one; BA's twoFactor.enable requires it).
  const [firstFactor, setFirstFactor] = useState<'password' | 'email-otp'>(
    'password',
  );
  // Password typed on the MFA setup step (OTP path only).
  const [setupPassword, setSetupPassword] = useState('');
  // Seconds until the OTP resend button re-enables (60s cooldown).
  const [resendCooldown, setResendCooldown] = useState(0);
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  // First-setup enrolment codes only — a normal login for an
  // already-configured account never shows or re-issues codes.
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  // Policy for the setup prompt: Skip renders only when optional.
  const [setupPolicy, setSetupPolicy] = useState<MfaPolicy>('required');
  const [canSkipSetup, setCanSkipSetup] = useState(false);
  const [copied, setCopied] = useState(false);
  const [step, setStep] = useState<Step>('password');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Social sign-in: enabled providers + central auth host, fetched
  // once from the public endpoint before sign-in. A failed fetch (or
  // an empty list) means no social row — never a guessed button.
  const [socialProviders, setSocialProviders] = useState<SocialProviderId[]>(
    [],
  );
  const [centralAuthHost, setCentralAuthHost] = useState('');
  // A failed social flow lands back here with ?error=… (set by the
  // central service, same as the tenant admin login).
  const [socialError, setSocialError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api('/public/oauth-providers')
      .then((response) =>
        readJson<{
          providers: unknown;
          centralAuthHost: unknown;
        }>(response),
      )
      .then((body) => {
        if (cancelled) return;
        const providers = Array.isArray(body.providers)
          ? body.providers.filter(isSocialProviderId)
          : [];
        const host =
          typeof body.centralAuthHost === 'string'
            ? body.centralAuthHost
            : '';
        // Without a central host the buttons could not start the flow.
        setSocialProviders(host ? providers : []);
        setCentralAuthHost(host);
      })
      .catch(() => {
        // No social row — a branding fetch failure is not a login
        // failure (same posture as the branding provider).
      });
    const params = new URLSearchParams(window.location.search);
    const failed = params.get('error');
    if (failed === 'TWO_FACTOR_REQUIRED' || failed === 'two_factor_required') {
      // Social callback challenged an enrolled operator: straight to
      // the code step — the challenge is never skippable.
      setStep('code');
    } else
    if (failed) {
      setSocialError(
        failed === 'access_denied'
          ? 'Social sign-in was cancelled. Please try again or sign in with your password.'
          : failed === 'account_not_linked'
            ? 'That Google account uses a different email than your EcoMate account. Sign in with the Google account for your EcoMate email, or use your password.'
            : 'Social sign-in failed. Please try again or sign in with your password.',
      );
    }
    return () => {
      cancelled = true;
    };
  }, [api]);

  // Social return / reload with a pending enrolment prompt: enter
  // the setup step (password first — no password was typed here).
  useEffect(() => {
    if (!mfaSetupPending || session) return;
    setSetupPolicy(mfaSetupPending.policy);
    setCanSkipSetup(mfaSetupPending.canSkip);
    setStep((current) =>
      current === 'password' ? 'setup' : current,
    );
  }, [mfaSetupPending, session]);

  // OTP resend cooldown ticker (60s after each send).
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setTimeout(
      () => setResendCooldown((value) => Math.max(0, value - 1)),
      1000,
    );
    return () => window.clearTimeout(timer);
  }, [resendCooldown]);

  // Mid-login MFA enrollment stores the session as soon as the setup code
  // verifies — but the user must still see the recovery-codes step before
  // leaving. Without the step check the redirect below fires first and the
  // codes are never shown (they exist — the account page counts them — but
  // the user never gets to save them).
  if (session && step !== 'recovery') return <Navigate to="/" />;
  // Reloading /login while signed in: branded splash until the boot
  // session check settles, never a flash of the sign-in form.
  if (sessionStatus === 'loading') return <SessionSplash />;

  async function submitPassword(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setSocialError(null);
    setFirstFactor('password');
    try {
      const outcome = await login(email.trim(), password);
      if (outcome.kind === 'session') {
        await navigate({ to: '/' });
        return;
      }
      setCode('');
      if (!outcome.mfaSetupRequired) {
        setStep('code');
        return;
      }
      setSetupPolicy(outcome.mfaPolicy);
      setCanSkipSetup(outcome.canSkipSetup);
      // Enrolment prompted by policy: enroll before proceeding. The password
      // just typed is passed through: BA's twoFactor.enable needs it.
      const next = await startMfaSetup(password);
      setSetup(next);
      setStep('setup');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function submitEmailOtp(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setSocialError(null);
    try {
      await sendEmailOtp(email.trim());
      setFirstFactor('email-otp');
      setCode('');
      setResendCooldown(60);
      setStep('otp');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function submitOtpCode(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await loginWithEmailOtp(email.trim(), code.trim());
      if (outcome.kind === 'session') {
        await navigate({ to: '/' });
        return;
      }
      setCode('');
      if (!outcome.mfaSetupRequired) {
        setStep('code');
        return;
      }
      setSetupPolicy(outcome.mfaPolicy);
      setCanSkipSetup(outcome.canSkipSetup);
      // Enrolment prompted by policy: enrolment needs the password (BA's
      // twoFactor.enable requires it) — the setup step asks for it,
      // because this path never typed one.
      setSetup(null);
      setStep('setup');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function resendOtp() {
    if (busy || resendCooldown > 0) return;
    setBusy(true);
    setError(null);
    try {
      await sendEmailOtp(email.trim());
      setResendCooldown(60);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function submitSetupPassword(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await startMfaSetup(setupPassword);
      setSetup(next);
      setSetupPassword('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function submitCode(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await completeMfa(code.trim());
      await navigate({ to: '/' });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function submitSetupCode(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await verifyMfaSetup(code.trim());
      if (result.recoveryCodes.length > 0) {
        setRecoveryCodes(result.recoveryCodes);
        setStep('recovery');
        return;
      }
      // Enrolment verified but no codes came back (should not happen):
      // release the hold and enter.
      acknowledgeBackupCodes();
      await navigate({ to: '/' });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function copyText(text: string) {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => undefined);
  }

  async function skipSetup() {
    setBusy(true);
    setError(null);
    try {
      await skipMfaSetup();
      void navigate({ to: '/' });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function backToSignIn() {
    setStep(firstFactor === 'email-otp' ? 'otp' : 'password');
    setSetup(null);
    setCode('');
    setError(null);
  }

  return (
    <AuthLayout>
      <div className="card auth-card">
        <div className="auth-step" key={step}>
          <AuthBrandHeader />
          {step === 'password' ? (
            <>
              {socialError ? (
                <div className="notice notice--error" role="alert">
                  {socialError}
                </div>
              ) : null}
              <SocialSignIn
                providers={socialProviders}
                centralAuthHost={centralAuthHost}
              />
                <div className="button-row" role="tablist" aria-label="Sign-in method">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={method === 'password'}
                    className={`button auth-btn ${
                      method === 'password'
                        ? 'auth-btn-primary'
                        : 'button--ghost'
                    }`}
                    onClick={() => {
                      setMethod('password');
                      setError(null);
                    }}
                    disabled={busy}
                  >
                    Password
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={method === 'email-otp'}
                    className={`button auth-btn ${
                      method === 'email-otp'
                        ? 'auth-btn-primary'
                        : 'button--ghost'
                    }`}
                    onClick={() => {
                      setMethod('email-otp');
                      setError(null);
                    }}
                    disabled={busy}
                  >
                    Email code
                  </button>
                </div>
              {method === 'email-otp' ? (
                <form onSubmit={submitEmailOtp}>
                  <label className="field auth-field">
                    <span>Email</span>
                    <input
                      type="email"
                      autoComplete="username"
                      required
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                      placeholder="admin@example.com"
                    />
                  </label>
                  {error ? (
                    <div className="notice notice--error" role="alert">
                      {error}
                    </div>
                  ) : null}
                  <button
                    className="button auth-btn auth-btn-primary auth-btn-block"
                    type="submit"
                    disabled={busy}
                  >
                    {busy ? 'Sending…' : 'Send code'}
                  </button>
                </form>
              ) : (
                <form onSubmit={submitPassword}>
                  <label className="field auth-field">
                    <span>Email</span>
                    <input
                      type="email"
                      autoComplete="username"
                      required
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                      placeholder="admin@example.com"
                    />
                  </label>
                  <label className="field auth-field">
                    <span>Password</span>
                    <input
                      type="password"
                      autoComplete="current-password"
                      required
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      placeholder="••••••••••••"
                    />
                  </label>
                  <p className="muted-note" style={{ textAlign: 'right' }}>
                    <a href={forgotPasswordUrl(centralAuthHost)}>
                      Forgot password?
                    </a>
                  </p>
                  {error ? (
                    <div className="notice notice--error" role="alert">
                      {error}
                    </div>
                  ) : null}
                  <button
                    className="button auth-btn auth-btn-primary auth-btn-block"
                    type="submit"
                    disabled={busy}
                  >
                    {busy ? 'Signing in…' : 'Sign in'}
                  </button>
                </form>
              )}
            </>
          ) : null}

          {step === 'otp' ? (
            <form onSubmit={submitOtpCode}>
              <h2 className="auth-step-title">Check your email</h2>
              <p className="muted-note">
                We sent a 6-digit code to {email}. It expires in 15
                minutes.
              </p>
              <label className="field auth-field">
                <span>Code</span>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  required
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  placeholder="123456"
                />
              </label>
              {error ? (
                <div className="notice notice--error" role="alert">
                  {error}
                </div>
              ) : null}
              <button
                className="button auth-btn auth-btn-primary auth-btn-block"
                type="submit"
                disabled={busy}
              >
                {busy ? 'Verifying…' : 'Verify and sign in'}
              </button>
              <div className="button-row">
                <button
                  type="button"
                  className="button auth-btn button--ghost"
                  onClick={() => void resendOtp()}
                  disabled={busy || resendCooldown > 0}
                >
                  {resendCooldown > 0
                    ? `Resend code in ${resendCooldown}s`
                    : 'Resend code'}
                </button>
                <button
                  type="button"
                  className="button auth-btn button--ghost"
                  onClick={() => {
                    setMethod('email-otp');
                    setStep('password');
                    setCode('');
                    setError(null);
                  }}
                >
                  Change email
                </button>
              </div>
            </form>
          ) : null}

          {step === 'code' ? (
            <form onSubmit={submitCode}>
              <h2 className="auth-step-title">Enter your code</h2>
              <p className="muted-note">
                Enter the 6-digit code from your authenticator app. Lost your
                device? Use one of your recovery codes instead.
              </p>
              <label className="field auth-field">
                <span>Code</span>
                <input
                  type="text"
                  inputMode="text"
                  autoComplete="one-time-code"
                  required
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  placeholder="123456 or XXXX-XXXXX"
                />
              </label>
              {error ? (
                <div className="notice notice--error" role="alert">
                  {error}
                </div>
              ) : null}
              <div className="button-row">
                <button
                  className="button auth-btn auth-btn-primary"
                  type="submit"
                  disabled={busy}
                >
                  {busy ? 'Verifying…' : 'Verify and sign in'}
                </button>
                <button
                  type="button"
                  className="button auth-btn button--ghost"
                  onClick={backToSignIn}
                >
                  Back
                </button>
              </div>
            </form>
          ) : null}

          {step === 'setup' ? (
            setup ? (
              <div>
                <h2 className="auth-step-title">Set up MFA</h2>
              <p className="muted-note">
                {setupPolicy === 'required'
                  ? 'Two-factor authentication is required for your role. Add this account to your authenticator app, then enter a code to finish signing in.'
                  : 'Protect your account with two-factor authentication. Add this account to your authenticator app, then enter a code to finish signing in.'}
              </p>
              <p className="muted-note">
                Scan the code with your authenticator app, or enter the key
                manually:
              </p>
              <QrCode
                value={setup.otpauthUrl}
                label="Scan this QR code with your authenticator app"
              />
              <p className="mono">{groupSecret(setup.secret)}</p>
              <div className="button-row">
                <button
                  type="button"
                  className="button auth-btn button--ghost"
                  onClick={() => copyText(setup.secret)}
                >
                  {copied ? 'Copied' : 'Copy key'}
                </button>
                <button
                  type="button"
                  className="button auth-btn button--ghost"
                  onClick={() => copyText(setup.otpauthUrl)}
                >
                  Copy setup link
                </button>
              </div>
              {error ? (
                <div className="notice notice--error" role="alert">
                  {error}
                </div>
              ) : null}
              <button
                type="button"
                className="button auth-btn auth-btn-primary auth-btn-block"
                onClick={() => {
                  setCode('');
                  setStep('setup-code');
                }}
              >
                I added it — enter a code
              </button>
              {canSkipSetup ? (
              <button
                type="button"
                className="button auth-btn button--ghost auth-btn-block"
                disabled={busy}
                onClick={() => void skipSetup()}
              >
                Skip for now
              </button>
              ) : null}
              </div>
            ) : (
              <form onSubmit={submitSetupPassword}>
                <h2 className="auth-step-title">Set up MFA</h2>
                <p className="muted-note">
                  {setupPolicy === 'required'
                    ? 'Two-factor authentication is required for your role. Enter your password to start the setup — your authenticator app is next.'
                    : 'Protect your account with two-factor authentication. Enter your password to start the setup — your authenticator app is next.'}
                </p>
                <label className="field auth-field">
                  <span>Password</span>
                  <input
                    type="password"
                    autoComplete="current-password"
                    required
                    value={setupPassword}
                    onChange={(event) =>
                      setSetupPassword(event.target.value)
                    }
                    placeholder="••••••••••••"
                  />
                </label>
                {error ? (
                  <div className="notice notice--error" role="alert">
                    {error}
                  </div>
                ) : null}
                <div className="button-row">
                  <button
                    className="button auth-btn auth-btn-primary"
                    type="submit"
                    disabled={busy}
                  >
                    {busy ? 'Starting…' : 'Continue'}
                  </button>
                  <button
                    type="button"
                    className="button auth-btn button--ghost"
                    onClick={backToSignIn}
                  >
                    Back
                  </button>
                  {canSkipSetup ? (
                  <button
                    type="button"
                    className="button auth-btn button--ghost"
                    disabled={busy}
                    onClick={() => void skipSetup()}
                  >
                    Skip for now
                  </button>
                  ) : null}
                </div>
              </form>
            )
          ) : null}

          {step === 'setup-code' ? (
            <form onSubmit={submitSetupCode}>
              <h2 className="auth-step-title">Confirm the setup</h2>
              <p className="muted-note">
                Enter the 6-digit code your authenticator app shows for
                EcoMate to prove the setup works.
              </p>
              <label className="field auth-field">
                <span>Code</span>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  required
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  placeholder="123456"
                />
              </label>
              {error ? (
                <div className="notice notice--error" role="alert">
                  {error}
                </div>
              ) : null}
              <div className="button-row">
                <button
                  className="button auth-btn auth-btn-primary"
                  type="submit"
                  disabled={busy}
                >
                  {busy ? 'Verifying…' : 'Verify and sign in'}
                </button>
                <button
                  type="button"
                  className="button auth-btn button--ghost"
                  onClick={() => setStep('setup')}
                >
                  Back
                </button>
                {canSkipSetup ? (
                <button
                  type="button"
                  className="button auth-btn button--ghost"
                  disabled={busy}
                  onClick={() => void skipSetup()}
                >
                  Skip for now
                </button>
                ) : null}
              </div>
            </form>
          ) : null}

          {step === 'recovery' ? (
            <div>
              <h2 className="auth-step-title">Save your recovery codes</h2>
              <p className="muted-note">
                MFA is on. Keep these codes somewhere safe — each one signs
                you in once if you lose your authenticator. They are shown
                only this once.
              </p>
              <ul className="recovery-codes">
                {recoveryCodes.map((rc) => (
                  <li key={rc}>{rc}</li>
                ))}
              </ul>
              <div className="button-row">
                <button
                  type="button"
                  className="button auth-btn button--ghost"
                  onClick={() => copyText(recoveryCodes.join('\n'))}
                >
                  {copied ? 'Copied' : 'Copy codes'}
                </button>
                <button
                  type="button"
                  className="button auth-btn button--ghost"
                  onClick={() => {
                    const url = URL.createObjectURL(
                      new Blob([recoveryCodes.join('\n') + '\n'], {
                        type: 'text/plain',
                      }),
                    );
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = 'ecomate-recovery-codes.txt';
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                >
                  Download codes
                </button>
              </div>
              <button
                type="button"
                className="button auth-btn auth-btn-primary auth-btn-block"
                onClick={() => {
                  // The session is held until the codes have
                  // been seen; release it, then enter the console.
                  acknowledgeBackupCodes();
                  void navigate({ to: '/' });
                }}
              >
                Continue to the console
              </button>
            </div>
          ) : null}
        </div>
        <AuthCardFooter />
      </div>
    </AuthLayout>
  );
}
