import { useState, useEffect, useCallback } from 'react'
import { Toaster } from 'sonner'
import { LoginPage } from './pages/login'
import { SessionSelectPage } from './pages/session-select'
import { SessionOpenPage } from './pages/session-open'
import { PosTerminalPage } from './pages/pos-terminal'
import { SessionClosePage } from './pages/session-close'
import { useSessionStore } from './stores/session-store'
import { authClient } from './lib/better-auth-client'
import { checkPosAccess } from './lib/pos-access'
import { LanguageProvider, LanguageSwitch } from './lib/language'
import { EcoMateLoader } from './components/ecomate-loader'
import { shouldBlockStaleResume } from './lib/pos-contract'

type Page = 'login' | 'session-select' | 'session-open' | 'pos' | 'session-close'
type Gate = 'checking' | 'allowed' | 'denied' | 'error'

export function App() {
  return (
    <LanguageProvider>
      <PosApp />
    </LanguageProvider>
  )
}

function PosApp() {
  const [page, setPage] = useState<Page>('login')
  const [gate, setGate] = useState<Gate>('checking')
  const [loginError, setLoginError] = useState('')
  const { sessionId, openedAt, explicitResumeId, clearAccess, clearSession } = useSessionStore()
  // Phase 3: the BA session cookie is the credential — there is no
  // `pos_access_token` in localStorage anymore.
  const { data: session, isPending: sessionPending } = authClient.useSession()
  const signedIn = !!session
  const userId = (session as { user?: { id?: string } } | null)?.user?.id

  // EVERY signed-in session passes the POS gate before any terminal
  // screen renders — password, OTP, TOTP, social return and restored
  // cookie alike. (The old gate ran only inside the login page, so a
  // social/restored customer session entered the terminal UI and
  // died on API 403s.) Denied = sign out + explain on the login
  // page. Profile-read failure = honest retry screen, session kept,
  // terminal never entered.
  const runGate = useCallback(async () => {
    setGate('checking')
    const access = await checkPosAccess()
    if (access.status === 'allowed') {
      setLoginError('')
      setGate('allowed')
      return
    }
    if (access.status === 'denied') {
      clearAccess()
      await authClient.signOut().catch(() => {})
      setLoginError('Access denied. This account does not have POS permission.')
      setGate('denied')
      setPage('login')
      return
    }
    setGate('error')
  }, [clearAccess])

  useEffect(() => {
    if (sessionPending) return
    if (!signedIn) {
      setGate('checking')
      setPage('login')
      return
    }
    void runGate()
    // Re-check when the signed-in account changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, sessionPending, userId])

  useEffect(() => {
    if (sessionPending || !signedIn || gate !== 'allowed') return
    if (sessionId) {
      // A persisted drawer from a previous day / long shift must never
      // silently resume selling (cycle-13: 492h session). Drop the
      // local resume; session-open surfaces the stale drawer and its
      // close-first flow. The server session stays open until closed
      // there — no silent auto-close of a cash drawer.
      if (shouldBlockStaleResume(openedAt, sessionId, explicitResumeId)) {
        clearSession()
        setPage('session-select')
        return
      }
      setPage((prev) => (prev === 'session-close' ? prev : 'pos'))
      return
    }
    // No open session: only leave the login page on a cold start. Picking a
    // showroom stores sessionId as '' before the drawer opens, so downgrading
    // unconditionally here would bounce the user straight back to this screen.
    // sessionId === null means the showroom choice itself was cleared (Back),
    // which really must return to the picker.
    setPage((prev) => {
      if (prev === 'login' || prev === 'pos') return 'session-select'
      if (prev === 'session-open' && sessionId === null) return 'session-select'
      return prev
    })
  }, [signedIn, sessionPending, sessionId, openedAt, explicitResumeId, gate, clearSession])

  // Closing the drawer signs the cashier out of the terminal. The
  // close screen's Back button returns here WITHOUT signing out.
  async function handleSessionClosed() {
    clearAccess()
    await authClient.signOut().catch(() => {})
    setPage('login')
  }

  // Session restore is part of the gate: rendering LoginPage while
  // useSession() is pending flashed a fresh login (then a blank tab)
  // at staff who already hold an admin session on this origin — the
  // BA cookie is the SSO handoff, it just had not resolved yet
  // (audit 2026-12-26). Loader until the session is known either way.
  const showGateScreen =
    sessionPending || (signedIn && (gate === 'checking' || gate === 'error'))

  return (
    <>
      <Toaster position="top-center" />
      <LanguageSwitch />
      {showGateScreen ? (
        <div className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-slate-950 p-6 text-center text-white">
          {sessionPending || gate === 'checking' ? (
            <>
              <EcoMateLoader size="lg" />
              <p className="text-sm text-slate-300">Checking POS access…</p>
            </>
          ) : (
            <>
              <p className="max-w-sm text-sm text-slate-200" role="alert">
                Could not load your account. Check the connection and try again —
                you are still signed in.
              </p>
              <button
                type="button"
                onClick={() => void runGate()}
                className="rounded bg-emerald-500 px-5 py-2.5 text-sm font-bold text-slate-950 hover:bg-emerald-400 cursor-pointer"
              >
                Retry
              </button>
            </>
          )}
        </div>
      ) : (
        <>
          {page === 'login' && (
            <LoginPage
              initialError={loginError}
              onSuccess={() => setPage('session-select')}
            />
          )}
          {page === 'session-select' && <SessionSelectPage onSelected={() => setPage('session-open')} />}
          {page === 'session-open' && <SessionOpenPage onOpened={() => setPage('pos')} />}
          {page === 'pos' && <PosTerminalPage onCloseSession={() => setPage('session-close')} />}
          {page === 'session-close' && (
            <SessionClosePage onClosed={handleSessionClosed} onBack={() => setPage('pos')} />
          )}
        </>
      )}
    </>
  )
}
