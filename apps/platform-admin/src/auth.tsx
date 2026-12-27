import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { PlatformUser, Session } from './types';
import { ApiError, readJson } from './lib/api';
import {
  authClient,
  type BaSessionUser,
} from './lib/better-auth-client';
import {
  baErrorMessage,
} from './lib/ba-auth-errors';
import {
  deriveMfaSetupState,
  type MfaPolicy,
  extractTotpSecret,
  isBaTwoFactorChallenge,
  isTotpCode,
  type LoginOutcome,
} from './lib/mfa';

const API_BASE = (import.meta.env.VITE_PLATFORM_API_URL || '/api').replace(
  /\/+$/,
  '',
);

/**
 * Endpoints where a 401 means "the credential you just typed is wrong"
 * (current password / MFA code), NOT "your session is dead" — the
 * backend returns 401 for that validation. These must never drop the
 * session: the error has to surface to the form instead.
 */
const CREDENTIAL_VALIDATION_PATHS = new Set([
  '/auth/change-password',
]);

function isCredentialValidationPath(path: string): boolean {
  return CREDENTIAL_VALIDATION_PATHS.has(path.split('?')[0] ?? path);
}

export interface MfaSetup {
  secret: string;
  otpauthUrl: string;
}

export type SessionStatus = 'loading' | 'authenticated' | 'unauthenticated';
interface AuthValue {
  session: Session | null;
  /**
   * Boot session resolution. `loading` until the BA session +
   * /auth/me bridge have settled —
   * the shell and login page render a branded splash meanwhile, never
   * the login form (reload flash, Boss 2026-12-10: dashboard → login
   * page → dashboard on every reload, because BA sessions are
   * cookie-only and `session` starts null on every boot).
   */
  sessionStatus: SessionStatus;
  /** Enrolment prompt pending (e.g. social return / reload mid-setup). */
  mfaSetupPending: { policy: MfaPolicy; canSkip: boolean } | null;
  login: (email: string, password: string) => Promise<LoginOutcome>;
  /**
   * Email-OTP first factor: send a
   * 6-digit sign-in code to the operator's mailbox. Unknown addresses
   * get the server's `USER_NOT_FOUND` message (no mail is sent).
   * Throws ApiError on failure; the login page surfaces it on the
   * email step.
   */
  sendEmailOtp: (email: string) => Promise<void>;
  /**
   * Email-OTP first factor: verify the code.
   * On success the outcome mirrors `login` — either a session, or
   * the mandatory TOTP step (`kind: 'mfa'`). The server challenges
   * TOTP-enabled operators after EITHER first factor, so this never
   * signs an operator in without the second factor.
   */
  loginWithEmailOtp: (email: string, otp: string) => Promise<LoginOutcome>;
  /**
   * Complete the login second step for an MFA-enrolled account.
   * Never issues or returns recovery codes — an already-configured
   * account's codes stay untouched at login; new codes come only
   * from first setup or explicit regenerate on the account page.
   */
  completeMfa: (code: string) => Promise<void>;
  /**
   * Start MFA enrollment: BA's `twoFactor.enable` needs the
   * password (the login page passes the one just typed).
   */
  startMfaSetup: (password: string) => Promise<MfaSetup>;
  /** Verify the new secret; on success the login completes and the
   * recovery codes are returned (shown once). */
  verifyMfaSetup: (code: string) => Promise<{ recoveryCodes: string[] }>;
  /**
   * Skip MFA *setup* (never the enrolled challenge): publishes the
   * session only when the effective policy is `optional` and the
   * server prompted (`mfaSetupPrompt`). Required/disabled/no-prompt
   * skips are refused.
   */
  skipMfaSetup: () => Promise<void>;
  /**
   * Release the sign-in hold after the operator has seen the
   * first-setup recovery codes, publishing the session so the
   * console can be entered.
   */
  acknowledgeBackupCodes: () => void;
  logout: () => void;
  api: (path: string, init?: RequestInit) => Promise<Response>;
  /** Re-fetch /auth/me and merge the user into the stored session
   * (e.g. after an avatar change, so the account menu updates at once). */
  refreshProfile: () => Promise<void>;
}
const AuthContext = createContext<AuthValue | null>(null);

/**
 * Hard cap on the boot session resolution. Neither the BA client
 * fetch nor `/auth/me` had a timeout, so a hung/slow auth endpoint
 * (staging 2026-12-22: sign-in stuck on the loading splash) left
 * `sessionStatus` at `loading` forever. After the cap the login
 * form wins; a session that settles later still publishes through
 * the bridge as usual.
 */
export const SESSION_BOOT_TIMEOUT_MS = 8_000;

/** Canonical operator via the platform-api `/auth/me` shim (BA cookie auth). */
async function fetchMe(): Promise<PlatformUser> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/auth/me`, {
      credentials: 'include',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ApiError('Cannot reach the platform API.', 0);
  }
  return readJson<PlatformUser>(response);
}

/**
 * A SUPERADMIN without MFA must never hold a published console session
 * enrolment is forced at login, and a stale BA
 * session (e.g. after a page reload mid-enrolment, or after another
 * superadmin reset their MFA) must not slip past the gate. The login
 * flow enforces this with `deriveMfaSetupRequired`; the bridge enforces
 * it again here so a returning session cannot bypass enrolment.
 */
function isSessionPublishable(me: PlatformUser): boolean {
  // A setup prompt (required or optional) blocks publishing until
  // enrolment completes or (optional only) is skipped — this is what
  // makes social returns and reloads land on the setup step.
  // Enrolled users were already challenged by BA before a session.
  return !deriveMfaSetupState(me).prompt;
}

/**
 * Better Auth session bridge.
 *
 * `useSession` is a hook, so it lives in this child component — the
 * provider itself cannot call it conditionally. The bridge reports BA
 * user transitions (null on first paint is skipped: `useSession` is
 * briefly null while it fetches, which must not clear a session).
 */
function CentralSessionBridge({
  onBaUser,
}: {
  onBaUser: (user: BaSessionUser | null) => void;
}) {
  const { data, isPending } = authClient.useSession();
  const userId = (data?.user as BaSessionUser | undefined)?.id ?? null;
  const onBaUserRef = useRef(onBaUser);
  onBaUserRef.current = onBaUser;
  // `undefined` = nothing reported yet, so the first settled reading
  // (including a settled null = signed out) always reports once.
  const prevUserIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    // While the first fetch is in flight `data` is null but that is
    // NOT a signed-out reading — reporting it would settle the boot
    // status as unauthenticated and flash the login page.
    if (isPending) return;
    if (prevUserIdRef.current === userId) return;
    prevUserIdRef.current = userId;
    onBaUserRef.current(
      userId ? (data?.user as BaSessionUser) : null,
    );
  }, [userId, data?.user, isPending]);
  return null;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const sessionRef = useRef<Session | null>(session);
  sessionRef.current = session;
  const [sessionStatus, setSessionStatus] =
    useState<SessionStatus>('loading');
  const [mfaSetupPending, setMfaSetupPending] = useState<{
    policy: MfaPolicy;
    canSkip: boolean;
  } | null>(null);
  const sessionStatusRef = useRef<SessionStatus>('loading');
  const settleSessionStatus = useCallback((next: SessionStatus) => {
    sessionStatusRef.current = next;
    setSessionStatus(next);
  }, []);
  // Never strand on the splash: if the BA session + /auth/me bridge
  // has not settled within the cap, settle as unauthenticated so
  // the login form renders. A late-settling session still publishes
  // through handleBaUser and flips this to authenticated.
  useEffect(() => {
    if (sessionStatus !== 'loading') return;
    const timer = setTimeout(() => {
      if (sessionStatusRef.current === 'loading') {
        settleSessionStatus('unauthenticated');
      }
    }, SESSION_BOOT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [sessionStatus, settleSessionStatus]);
  /**
   * Sign-in hold: while true, the bridge must not publish a
   * BA session — the operator is mid-login (MFA challenge or forced
   * enrolment incl. its first-setup recovery codes) and the login
   * page owns the next step. `pendingSessionRef` holds the session
   * to publish when the hold is released.
   */
  const holdRef = useRef(false);
  const pendingSessionRef = useRef<Session | null>(null);
  /** Backup codes issued by `twoFactor.enable`, shown after verify. */
  const pendingBackupCodesRef = useRef<string[]>([]);
  /** Last BA user id the bridge resolved (guards /me refetch storms). */
  const lastBaUserIdRef = useRef<string | null>(null);
  /** True once the bridge has ever seen a BA user this boot. */
  const seenBaUserRef = useRef(false);

  // Better Auth only: purge any pre-cutover legacy JWT session left in
  // browser storage so stale tokens do not linger after the removal.
  useEffect(() => {
    try {
      window.localStorage.removeItem('ecomate.platform.session');
      window.sessionStorage.removeItem('ecomate.platform.session');
    } catch {
      // Storage unavailable (private mode) — nothing to purge.
    }
  }, []);
  // Keep the ref in sync synchronously with every session write. The ref
  // is only re-assigned during render (`sessionRef.current = session`
  // above); a synchronous api() retry after a refresh would otherwise
  // read the STALE session — the exact cause of the flaky "Invalid
  // platform session" error on Settings saves (F9).
  //
  // Nothing is stored: there are no tokens (BA cookie session).
  const storeSession = useCallback(
    (next: Session | null) => {
      sessionRef.current = next;
      setSession(next);
      if (next) setMfaSetupPending(null);
      if (next) {
        settleSessionStatus('authenticated');
      } else if (sessionStatusRef.current === 'authenticated') {
        // Sign-out / dead-session 401 after a settled boot. A null
        // write DURING boot must not settle as unauthenticated —
        // that is exactly the login flash.
        settleSessionStatus('unauthenticated');
      }
    },
    [settleSessionStatus],
  );

  /**
   * Publish a BA session, honouring the sign-in hold and the
   * SUPERADMIN enrolment gate. `null` always publishes (sign-out).
   */
  const publishCentralSession = useCallback(
    (next: Session | null) => {
      if (next && !isSessionPublishable(next.user)) {
        // MFA enrolment prompt owns the next step on the login page;
        // settle so the splash does not strand the operator.
        const setup = deriveMfaSetupState(next.user);
        setMfaSetupPending({ policy: setup.policy, canSkip: setup.canSkip });
        settleSessionStatus('unauthenticated');
        return;
      }
      if (next) setMfaSetupPending(null);
      if (holdRef.current) {
        pendingSessionRef.current = next;
        // Mid-login (MFA / enrolment): the login
        // page must render its step, not the boot splash.
        settleSessionStatus('unauthenticated');
        return;
      }
      pendingSessionRef.current = null;
      storeSession(next);
      if (!next) settleSessionStatus('unauthenticated');
    },
    [storeSession, settleSessionStatus],
  );

  /** Bridge callback: a BA user appeared, changed, or went away. */
  const handleBaUser = useCallback(
    async (baUser: BaSessionUser | null) => {
      if (!baUser) {
        // The bridge only reports null once useSession has settled,
        // so this is a real signed-out reading (boot or sign-out
        // elsewhere) — settle the boot status either way.
        lastBaUserIdRef.current = null;
        if (seenBaUserRef.current) {
          publishCentralSession(null);
        } else {
          settleSessionStatus('unauthenticated');
        }
        return;
      }
      seenBaUserRef.current = true;
      if (
        baUser.id === lastBaUserIdRef.current &&
        sessionRef.current
      ) {
        return;
      }
      lastBaUserIdRef.current = baUser.id;
      try {
        const me = await fetchMe();
        publishCentralSession({ user: me });
      } catch (err) {
        // 401 = the BA session is not accepted by platform-api: drop it.
        // Anything else (platform-api down): leave the session alone.
        if (err instanceof ApiError && err.status === 401) {
          lastBaUserIdRef.current = null;
          publishCentralSession(null);
        } else {
          // /auth/me unreachable: never strand the operator on the
          // splash — the login page is the honest fallback.
          settleSessionStatus('unauthenticated');
        }
      }
    },
    [publishCentralSession, settleSessionStatus],
  );

  const acknowledgeBackupCodes = useCallback(() => {
    holdRef.current = false;
    const pending = pendingSessionRef.current;
    pendingSessionRef.current = null;
    if (pending) storeSession(pending);
  }, [storeSession]);

  const api = useCallback(
    async (path: string, init: RequestInit = {}): Promise<Response> => {
      const headers = new Headers(init.headers);
      const isFormData =
        typeof FormData !== 'undefined' && init.body instanceof FormData;
      if (init.body && !isFormData && !headers.has('content-type')) {
        headers.set('content-type', 'application/json');
      }
      // No Authorization header: the BA session cookies are the
      // credential (same-origin, so they ride along). No refresh dance:
      // BA owns the session lifetime.
      const response = await fetch(`${API_BASE}${path}`, {
        ...init,
        headers,
        credentials: 'include',
      });
      if (response.status === 401 && !isCredentialValidationPath(path)) {
        // The BA session is dead — drop the context session so AppShell
        // sends the operator back to sign-in. The cookies themselves are
        // owned by signOut, not by this call.
        storeSession(null);
      }
      return response;
    },
    [storeSession],
  );
  /**
   * Shared post-first-factor completion for BA sign-ins
   * (password in `login`, email OTP in `loginWithEmailOtp`):
   * prompt MFA enrolment when policy says so, otherwise publish.
   * Recovery codes are NEVER issued here: an already-configured
   * account keeps its existing codes, and BA's
   * `generate-backup-codes` (which invalidates the previous set on
   * every call) runs only at first setup (`verifyMfaSetup` shows the
   * enrolment set) or on explicit regenerate from the account page.
   * Callers hold the bridge (`holdRef.current = true`) before
   * calling; this clears the hold on the publish path and leaves it
   * held on the enrolment path.
   */
  const finishCentralLogin = useCallback(
    async (me: PlatformUser): Promise<LoginOutcome> => {
      const setup = deriveMfaSetupState(me);
      if (setup.prompt) {
        // Hold stays on: no context session until enrolment completes
        // (required) or is skipped (optional only).
        return {
          kind: 'mfa',
          mfaSetupRequired: true,
          mfaPolicy: setup.policy,
          mfaSetupPrompt: true,
          canSkipSetup: setup.canSkip,
        };
      }
      holdRef.current = false;
      storeSession({ user: me });
      return { kind: 'session', user: me };
    },
    [storeSession],
  );
  const login = useCallback(
    async (email: string, password: string): Promise<LoginOutcome> => {
      // Hold the bridge until this login resolves: the BA session must
      // not publish (and bounce the login page to `/`) while the MFA
      // challenge or forced enrolment is pending.
      holdRef.current = true;
      try {
        const { data, error } = await authClient.signIn.email({
          email,
          password,
        });
        if (isBaTwoFactorChallenge(data, error)) {
          return { kind: 'mfa', mfaSetupRequired: false, mfaPolicy: 'required', mfaSetupPrompt: false, canSkipSetup: false };
        }
        if (error || !data?.user) {
          throw new ApiError(
            baErrorMessage(error, 'Sign-in failed. Please try again.'),
            error?.status ?? 0,
          );
        }
        // Signed in. The canonical operator comes from /auth/me (the
        // platform-api central shim), never from the BA session user.
        const me = await fetchMe();
        return finishCentralLogin(me);
      } catch (err) {
        holdRef.current = false;
        throw err;
      }
    },
    [finishCentralLogin],
  );

  /**
   * Email-OTP first factor.
   * The server's OTP gate accepts platform operators (they are central
   * users); a TOTP-enabled operator is challenged after the code, by
   * the auth-service hook — the outcome shape is identical to the
   * password flow, so the login page needs no OTP-specific MFA branch.
   */
  const sendEmailOtp = useCallback(
    async (email: string): Promise<void> => {
      const { error } = await authClient.emailOtp.sendVerificationOtp({
        email,
        type: 'sign-in',
      });
      if (error) {
        throw new ApiError(
          baErrorMessage(error, 'Could not send the code. Please try again.'),
          error?.status ?? 0,
        );
      }
    },
    [],
  );

  const loginWithEmailOtp = useCallback(
    async (email: string, otp: string): Promise<LoginOutcome> => {
      holdRef.current = true;
      try {
        const { data, error } = await authClient.signIn.emailOtp({
          email,
          otp: otp.trim(),
        });
        if (isBaTwoFactorChallenge(data, error)) {
          return { kind: 'mfa', mfaSetupRequired: false, mfaPolicy: 'required', mfaSetupPrompt: false, canSkipSetup: false };
        }
        if (error || !data?.user) {
          throw new ApiError(
            baErrorMessage(error, 'Invalid code. Please try again.'),
            error?.status ?? 0,
          );
        }
        const me = await fetchMe();
        return finishCentralLogin(me);
      } catch (err) {
        holdRef.current = false;
        throw err;
      }
    },
    [finishCentralLogin],
  );
  const completeMfa = useCallback(
    async (code: string): Promise<void> => {
      holdRef.current = true;
      try {
        const trimmed = code.trim();
        if (isTotpCode(trimmed)) {
          const { error } = await authClient.twoFactor.verifyTotp({
            code: trimmed,
          });
          if (error) {
            throw new ApiError(
              baErrorMessage(error, 'Invalid code. Please try again.'),
              error.status ?? 0,
            );
          }
        } else {
          const { error } = await authClient.twoFactor.verifyBackupCode({
            code: trimmed,
          });
          if (error) {
            throw new ApiError(
              baErrorMessage(
                error,
                'Invalid recovery code. Please try again.',
              ),
              error.status ?? 0,
            );
          }
        }
        const me = await fetchMe();
        holdRef.current = false;
        storeSession({ user: me });
      } catch (err) {
        holdRef.current = false;
        throw err;
      }
    },
    [storeSession],
  );
  const refreshProfile = useCallback(async () => {
    if (!sessionRef.current) return;
    const me = await fetchMe();
    storeSession({ user: me });
  }, [storeSession]);

  const startMfaSetup = useCallback(async (password: string) => {
    // BA `twoFactor.enable` needs the password and returns the TOTP
    // URI + the one-time backup codes in one call (no separate
    // `getTotpUri` call — the URI is already in the response).
    const { data, error } = await authClient.twoFactor.enable({
      password,
    });
    if (error || !data || data.method !== 'totp') {
      throw new ApiError(
        baErrorMessage(error, 'Could not start two-factor setup.'),
        error?.status ?? 0,
      );
    }
    pendingBackupCodesRef.current = data.backupCodes ?? [];
    return {
      secret: extractTotpSecret(data.totpURI),
      otpauthUrl: data.totpURI,
    };
  }, []);

  const verifyMfaSetup = useCallback(
    async (code: string) => {
      const { error } = await authClient.twoFactor.verifyTotp({
        code: code.trim(),
      });
      if (error) {
        throw new ApiError(
          baErrorMessage(error, 'Invalid code. Please try again.'),
          error.status ?? 0,
        );
      }
      let me: PlatformUser;
      try {
        me = await fetchMe();
      } catch (err) {
        // Enrolment already succeeded and the BA session is live;
        // release the hold so the bridge can publish it, and surface
        // the profile-read failure instead of stranding the operator
        // on the setup step with a held session.
        holdRef.current = false;
        throw err;
      }
      const codes = pendingBackupCodesRef.current;
      pendingBackupCodesRef.current = [];
      // Enrolment just completed, so the published user is MFA-on
      // even if the /me read raced the flag flip.
      const sessionUser: PlatformUser = { ...me, mfaEnabled: true };
      if (codes.length > 0) {
        pendingSessionRef.current = { user: sessionUser };
        return { recoveryCodes: codes };
      }
      holdRef.current = false;
      storeSession({ user: sessionUser });
      return { recoveryCodes: [] as string[] };
    },
    [storeSession],
  );

  const skipMfaSetup = useCallback(async () => {
    const me = await fetchMe();
    if (!deriveMfaSetupState(me).canSkip) {
      throw new ApiError(
        'MFA setup is required for this account and cannot be skipped.',
        403,
      );
    }
    holdRef.current = false;
    storeSession({ user: me });
  }, [storeSession]);

  const logout = useCallback(() => {
    settleSessionStatus('unauthenticated');
    holdRef.current = false;
    pendingSessionRef.current = null;
    pendingBackupCodesRef.current = [];
    lastBaUserIdRef.current = null;
    seenBaUserRef.current = false;
    storeSession(null);
    void authClient.signOut().catch(() => undefined);
  }, [storeSession, settleSessionStatus]);

  const value = useMemo(
    () => ({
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
      logout,
      api,
      refreshProfile,
    }),
    [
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
      logout,
      api,
      refreshProfile,
    ],
  );

  return (
    <AuthContext.Provider value={value}>
      <CentralSessionBridge onBaUser={handleBaUser} />
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside AuthProvider');
  return value;
}
