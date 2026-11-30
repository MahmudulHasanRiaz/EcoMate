import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from '@tanstack/react-router';
import { useAuth, type MfaSetup } from '../auth';
import { AuthBrandHeader } from '../components/auth-brand-header';
import { AuthCardFooter } from '../components/auth-card-footer';
import { AuthLayout } from '../components/auth-layout';
import { QrCode } from '../components/qr-code';
import { errorMessage, ApiError } from '../lib/api';
import { groupSecret } from '../lib/mfa';

type Step =
  | 'password'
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
 * (/accept-invite), there is no public operator sign-up. There is no
 * social row: no provider is configured on staging yet, and an
 * unconfigured provider must never render.
 *
 * The AUTH FLOW is unchanged from the old split-layout page — same
 * steps, same calls, same order: email + password first, then the
 * TOTP second-factor step (6-digit authenticator-app code, or a
 * recovery code), forced MFA enrolment (QR + secret) for a SUPERADMIN
 * without MFA, and the recovery-codes screen shown once. The console
 * has no forgot-password flow; none is invented here.
 */
export function LoginPage() {
  const {
    session,
    isCentralBa,
    login,
    completeMfa,
    startMfaSetup,
    verifyMfaSetup,
    acknowledgeBackupCodes,
  } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  // Enrolment codes come from the setup flow; fresh codes are issued
  // once for a migrated MFA operator at first central-ba login (their
  // old recovery codes stop working — the copy says so).
  const [recoveryKind, setRecoveryKind] = useState<
    'enrolment' | 'fresh-codes' | null
  >(null);
  const [copied, setCopied] = useState(false);
  const [step, setStep] = useState<Step>('password');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Mid-login MFA enrollment stores the session as soon as the setup code
  // verifies — but the user must still see the recovery-codes step before
  // leaving. Without the step check the redirect below fires first and the
  // codes are never shown (they exist — the account page counts them — but
  // the user never gets to save them).
  if (session && step !== 'recovery') return <Navigate to="/" />;

  async function submitPassword(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await login(email.trim(), password);
      if (outcome.kind === 'session') {
        // Central-ba first login for a migrated MFA operator: fresh
        // backup codes were issued — show them once before entering.
        // The session is held until the operator continues (see the
        // recovery step), so the redirect guard above cannot fire yet.
        if (outcome.recoveryCodes && outcome.recoveryCodes.length > 0) {
          setRecoveryCodes(outcome.recoveryCodes);
          setRecoveryKind('fresh-codes');
          setStep('recovery');
          return;
        }
        await navigate({ to: '/' });
        return;
      }
      setCode('');
      if (!outcome.mfaSetupRequired) {
        setStep('code');
        return;
      }
      // SUPERADMIN without MFA: enroll before proceeding. The password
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

  async function submitCode(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // The password rides along so the first-login fresh-codes screen
      // can issue codes (BA needs password proof to generate them).
      const result = await completeMfa(code.trim(), password);
      if (result.recoveryCodes && result.recoveryCodes.length > 0) {
        setRecoveryCodes(result.recoveryCodes);
        setRecoveryKind('fresh-codes');
        setStep('recovery');
        return;
      }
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
        setRecoveryKind('enrolment');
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

  function backToPassword() {
    setStep('password');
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
            <form onSubmit={submitPassword}>
              <p className="muted-note">
                Operator accounts only. Tenant users sign in on their own
                store host.
              </p>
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
                  onClick={backToPassword}
                >
                  Back
                </button>
              </div>
            </form>
          ) : null}

          {step === 'setup' && setup ? (
            <div>
              <h2 className="auth-step-title">Set up MFA</h2>
              <p className="muted-note">
                Superadmin accounts must use two-factor authentication. Add
                this account to your authenticator app, then enter a code to
                finish signing in.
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
            </div>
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
              </div>
            </form>
          ) : null}

          {step === 'recovery' ? (
            <div>
              <h2 className="auth-step-title">Save your recovery codes</h2>
              {recoveryKind === 'fresh-codes' ? (
                <p className="muted-note">
                  These are new recovery codes for your account. Your old
                  recovery codes no longer work — keep these somewhere safe.
                  Each one signs you in once if you lose your authenticator.
                  They are shown only this once.
                </p>
              ) : (
                <p className="muted-note">
                  MFA is on. Keep these codes somewhere safe — each one signs
                  you in once if you lose your authenticator. They are shown
                  only this once.
                </p>
              )}
              <ul className="recovery-codes">
                {recoveryCodes.map((rc) => (
                  <li key={rc}>{rc}</li>
                ))}
              </ul>
              <button
                type="button"
                className="button auth-btn auth-btn-primary auth-btn-block"
                onClick={() => {
                  // Central-ba mode holds the session until the codes have
                  // been seen; release it, then enter the console.
                  if (isCentralBa) acknowledgeBackupCodes();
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
