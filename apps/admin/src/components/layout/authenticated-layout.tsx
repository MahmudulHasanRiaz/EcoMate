import { useEffect, useRef, useState } from 'react'
import { Outlet, useNavigate, useLocation } from '@tanstack/react-router'
import { getCookie } from '@/lib/cookies'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { authClient } from '@/lib/better-auth-client'
import { apiClient } from '@/lib/api-client'
import { safeRedirectTarget } from '@/lib/auth-loop-guard'
import { useTenantRealtime, SAFETY_POLL_MS } from '@/lib/use-tenant-realtime'
import { useEntitlementsStore, entitlementsCacheKey } from '@/stores/entitlements-store'
import { LayoutProvider } from '@/context/layout-provider'
import { SearchProvider } from '@/context/search-provider'
import { PanelProvider } from '@/context/panel-provider'
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar'
import { AppSidebar } from '@/components/layout/app-sidebar'
import { ShellHeaderFallback } from '@/components/layout/header'
import { dismissQueryErrorToasts } from '@/lib/query-error-handler'
import { useBrandAccent } from '@/components/layout/brand-accent'
import { ImpersonationBanner } from '@/components/layout/impersonation-banner'
import { AttendanceClock } from '@/features/hr-attendance/components/attendance-clock'
import { SkipToMain } from '@/components/skip-to-main'
import {
  isPaymentPending,
  shouldShowPaymentPendingScreen,
} from '@/features/payment-pending/payment-pending'
import { PaymentPendingScreen } from '@/features/payment-pending/payment-pending-screen'
import { toast } from 'sonner'

type AuthenticatedLayoutProps = {
  children?: React.ReactNode
}

/**
 * Authenticated layout — Phase 3 central Better Auth cutover.
 *
 * The BA session (`authClient.useSession()`) is the source of truth for
 * "signed in". The tenant profile (role, permissions, names) is enriched
 * once per session from the backend `GET /auth/me` — the central session
 * user carries no tenant role/permissions (the service has no
 * `customSession` enrichment), so that one call stays. What is gone:
 * the access-token cookie, the localStorage user cache, the `/auth/me`
 * prefetch entry, and the 5-minute keepalive poll (the BA session
 * refreshes server-side via `updateAge`).
 *
 * KEPT VERBATIM (survey §9): the customer bounce out of admin and the
 * packing_assistant force-route.
 */
export function AuthenticatedLayout({ children }: AuthenticatedLayoutProps) {
  // Tenant brand_primary as the one admin accent (primary / ring / sidebar).
  useBrandAccent()
  const defaultOpen = getCookie('sidebar_state') !== 'false'
  const [sidebarOpen, setSidebarOpen] = useState(defaultOpen)
  const [sidebarHover, setSidebarHover] = useState(false)
  const navigate = useNavigate()
  const location = useLocation()
  const user = useAuthStore((s) => s.auth.user)
  // Whole-tenant payment-pending gate (Boss, 2026-12-14): the
  // server-reported accessState from /entitlements/me, tenant-scoped
  // in the entitlements store. Unknown (null) never gates here.
  const entitlementAccessState = useEntitlementsStore((s) => s.accessState)
  const paymentPending = isPaymentPending(entitlementAccessState)
  const isSignedIn = useAuthStore((s) => s.auth.isSignedIn)
  const { data: session, isPending: sessionPending, refetch: refetchSession } = authClient.useSession()
  const defaultOrgAppliedRef = useRef<{ identity: string; applied: boolean }>({
    identity: '',
    applied: false,
  })
  // One fresh server check per mount (see the session bridge below).
  const [sessionCheckDone, setSessionCheckDone] = useState(false)
  // P0 cross-tenant gate: a BA session proves identity only, NOT membership
  // of THIS tenant. The shell (sidebar/dashboard/data) must not render until
  // GET /auth/me — which the backend guard membership-checks — succeeds for
  // this host. OAuth returns and direct /admin/op/* URLs land here without
  // completeSignIn(), so this layout is the gate for every entry path.
  const [accessState, setAccessState] = useState<{
    identity: string
    status: 'checking' | 'allowed' | 'denied' | 'unavailable'
    verifiedEmail?: string
  }>({ identity: 'pending-session', status: 'checking' })
  const [accessAttempt, setAccessAttempt] = useState(0)
  const sessionUserId = session?.user.id
  const sessionEmail = session?.user.email
  const accessIdentity = sessionUserId ?? sessionEmail ?? 'pending-session'
  // A result is only usable for the identity it was verified for. If the
  // session account changes while this layout stays mounted, the previous
  // account's allowed/denied/unavailable state must not carry over — the
  // gate falls back to checking until the new identity is verified. The
  // verified-email arm covers /auth/me resolving before useSession(): that
  // result was keyed 'pending-session', and it may open the shell only when
  // it verified the same account the session then reports.
  const access =
    accessState.identity === accessIdentity ||
    (accessState.status === 'allowed' &&
      accessState.verifiedEmail !== undefined &&
      accessState.verifiedEmail === sessionEmail)
      ? accessState.status
      : 'checking'

  // Session bridge: a live BA session signs the store in; no session signs
  // it out and bounces to sign-in. The bounce marker preserves the
  // customer explanation across the redirect.
  //
  // A null reading is NOT proof of no session: the BA client's session
  // atom can report a stale cached null right after sign-in (mount
  // dedupe, or a failed first fetch — the atom keeps `data: null` with
  // `isPending: false` and only an `error` field) while the server
  // session is alive. Bouncing on that strands the user on the sign-in
  // page after a successful login (reported live 2026-11-27: "success"
  // shown, no navigation, a manual reload needed). So a null session is
  // confirmed with ONE fresh server check (disableCookieCache) before
  // any bounce. The flag is set when the check is *started*, so the
  // effect never re-checks in a loop; it re-runs when the check settles
  // (state update) or the hook updates, and only then bounces.
  useEffect(() => {
    if (sessionPending) return
    if (session) {
      // A confirmed session ends this null episode: if the session later
      // reads null again (expiry, account switch), that reading gets its
      // own one fresh server check instead of bouncing on a stale flag
      // left over from an earlier episode.
      if (sessionCheckDone) setSessionCheckDone(false)
      const { setSignedIn, setImpersonatedBy } = useAuthStore.getState().auth
      setSignedIn(true)
      setImpersonatedBy(session.session.impersonatedBy ?? null)
      return
    }
    if (!sessionCheckDone) {
      setSessionCheckDone(true)
      refetchSession({ query: { disableCookieCache: true } }).catch(() => {})
      return
    }
    const { reset, isSignedIn: wasSignedIn } = useAuthStore.getState().auth
    reset()
    const bounce = sessionStorage.getItem('admin_customer_bounce')
    sessionStorage.removeItem('admin_customer_bounce')
    // Preserve the deep link across sign-in (the api-client 401 bounce
    // already does; this layout bounce used to drop it, stranding the
    // operator on the dashboard after re-login). ?expired=1 only when
    // this page load actually had a session — a never-signed-in visitor
    // must not be told a session expired. Customer bounce outranks it.
    navigate({
      to: '/sign-in',
      search: {
        redirect: safeRedirectTarget(location.href ?? location.pathname),
        ...(bounce
          ? { customer: '1' as const }
          : wasSignedIn
            ? { expired: '1' as const }
            : {}),
      },
      replace: true,
    })
  }, [session, sessionPending, sessionCheckDone, navigate, refetchSession, location.href, location.pathname])

  // Default active org = the org matching the current host on sign-in.
  // Deferred until access is allowed and fetched imperatively: the
  // useListOrganizations/useActiveOrganization hooks fired two extra BA
  // round-trips on every admin load, competing with the access gate.
  useEffect(() => {
    if (!session || access !== 'allowed') return
    // Scoped to the account: a previous account's applied default must
    // not suppress the default-org pick for a switched-in account.
    if (defaultOrgAppliedRef.current.identity !== accessIdentity) {
      defaultOrgAppliedRef.current = { identity: accessIdentity, applied: false }
    }
    if (defaultOrgAppliedRef.current.applied) return
    if (session.session.activeOrganizationId) return
    defaultOrgAppliedRef.current.applied = true
    authClient.organization
      .list()
      .then(async ({ data: organizations }) => {
        if (!organizations?.length) return
        const hostSlug = window.location.hostname.split('.')[0]
        const match =
          organizations.find((o) => o.slug === hostSlug) ??
          (organizations.length === 1 ? organizations[0] : undefined)
        if (match) {
          await authClient.organization.setActive({ organizationId: match.id })
        }
      })
      .catch(() => { defaultOrgAppliedRef.current.applied = false })
  }, [session, access, accessIdentity])

  // A customer account must never use the admin app. Any customer session —
  // however it got here — is cleared and bounced to sign-in with an
  // explanation.
  useEffect(() => {
    if (user?.role !== 'customer') return
    const { reset } = useAuthStore.getState().auth
    sessionStorage.setItem('admin_customer_bounce', '1')
    reset()
    navigate({ to: '/sign-in', search: { customer: '1' }, replace: true })
  }, [user?.role, navigate])

  // Enrich the tenant profile once per session identity: role +
  // permissions + names come from the backend, which reads them off the
  // central session. Share one in-flight /auth/me across effect re-runs
  // for the same identity + attempt. Keying on the session OBJECT stranded
  // the gate in 'checking' (a new object cancelled the first handler while
  // a started-ref blocked re-runs); keying on nothing let a settled result
  // leak across an account switch. Primitive identity deps avoid both:
  // object churn does not re-run, an account change always re-verifies.
  const accessPromiseRef = useRef<{
    identity: string
    startedIdentity: string
    attempt: number
    settled: 'pending' | 'resolved' | 'rejected'
    promise: Promise<{ data: any }>
  } | null>(null)
  useEffect(() => {
    const { user: cachedUser, setUser } = useAuthStore.getState().auth
    // Cached profile from completeSignIn() on THIS host: already verified,
    // but only for the same account as the live session. A stale cache from
    // another account must never reopen the shell.
    if (cachedUser?.permissions?.length && cachedUser.email === sessionEmail) {
      setAccessState({
        identity: accessIdentity,
        status: 'allowed',
        verifiedEmail: cachedUser.email,
      })
      return
    }
    // Start /auth/me immediately, in parallel with useSession(), instead
    // of waterfalling session -> membership. The cookie rides along;
    // a failure only becomes 'denied' once a session is confirmed
    // (no-session still bounces to sign-in via the bridge above). A
    // request started before the session resolved is adopted by that
    // session identity instead of duplicated; a request verified for a
    // different known identity is never reused.
    let accessRequest = accessPromiseRef.current
    if (
      !accessRequest ||
      accessRequest.attempt !== accessAttempt ||
      (accessRequest.identity !== 'pending-session' &&
        accessRequest.identity !== accessIdentity) ||
      // A request that already REJECTED while the session was still
      // unconfirmed must not be adopted by the identity that then
      // appears: the 401 may have raced the stale-null session reading,
      // and replaying it would strand a valid member on no-access.
      // Re-verify fresh now that the identity is known. (A resolved
      // request is adopted — that is the parallel-start win.)
      (accessRequest.identity === 'pending-session' &&
        accessIdentity !== 'pending-session' &&
        accessRequest.settled === 'rejected')
    ) {
      const promise: Promise<{ data: any }> = apiClient.get('/auth/me')
      accessRequest = {
        identity: accessIdentity,
        startedIdentity: accessIdentity,
        attempt: accessAttempt,
        settled: 'pending',
        promise,
      }
      const entry = accessRequest
      promise.then(
        () => { entry.settled = 'resolved' },
        () => { entry.settled = 'rejected' },
      )
      accessPromiseRef.current = accessRequest
    } else if (accessRequest.identity === 'pending-session') {
      accessRequest.identity = accessIdentity
    }
    const request = accessRequest

    let cancelled = false
    request.promise.then(r => {
      if (cancelled) return
      const u = r.data?.user || r.data
      if (!u || !u.email || u.role === 'customer') {
        setAccessState({ identity: accessIdentity, status: 'denied' })
        return
      }
      // The profile must belong to the session account. A request
      // started before the session resolved can verify a DIFFERENT
      // account than the one that then appears (account switch racing
      // the parallel start) — that grant must never open this shell.
      // Re-verify once for the known identity; a mismatch on a request
      // already started for that identity fails closed instead of
      // looping.
      if (sessionEmail && u.email && u.email !== sessionEmail) {
        if (request.startedIdentity === 'pending-session') {
          if (accessPromiseRef.current === request) {
            accessPromiseRef.current = null
          }
          setAccessState({ identity: accessIdentity, status: 'checking' })
          setAccessAttempt((a) => a + 1)
        } else {
          setAccessState({ identity: accessIdentity, status: 'denied' })
        }
        return
      }
      setAccessState({
        identity: accessIdentity,
        status: 'allowed',
        verifiedEmail: u.email,
      })
      // Profile lands in the store only once the session confirms it is
      // the same account. While the session is still pending the grant
      // above is recorded, and the handler replay on session arrival
      // (adopted promise) performs the store write then.
      if (sessionEmail !== u.email) return
      setUser({
        id: u.id,
        email: u.email,
        role: u.role,
        permissions: u.permissions || [],
        firstName: u.firstName,
        lastName: u.lastName,
        username: u.username,
      })
      if (u.role === 'packing_assistant') {
        const isOnPacking = window.location.pathname.startsWith('/op/packing')
        if (!isOnPacking) navigate({ to: '/op/packing', replace: true })
      }
    }).catch((error: any) => {
      if (cancelled) return
      // Definitive refusal (401 dead session / 403 non-member): fail
      // closed with a clear no-access screen. Never render the shell on
      // identity alone (live P0, 2026-12-05: another tenant's owner
      // opened this dashboard shell via Google OAuth).
      // Transient failure (network, 429, 5xx / AUTH_UPSTREAM_UNAVAILABLE)
      // is NOT proof of non-membership: show a retryable unavailable
      // state — still never the shell — instead of a false denial.
      const status = error?.response?.status
      const code = error?.response?.data?.code
      const definitive = status === 401 || status === 403
      setAccessState({
        identity: accessIdentity,
        status:
          definitive && code !== 'AUTH_UPSTREAM_UNAVAILABLE'
            ? 'denied'
            : 'unavailable',
      })
    })
    return () => { cancelled = true }
    // navigate is stable; including it would only re-attach handlers to
    // the shared promise. Identity primitives + attempt are the real keys.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accessAttempt, accessIdentity, sessionEmail])

  // Enforce redirection for packing_assistant role on path changes.
  // Payment-pending wins: packing is a module and stays closed until
  // approval, so never force-route into it while pending.
  useEffect(() => {
    if (user?.role === 'packing_assistant' && !paymentPending) {
      const isOnPacking = location.pathname.startsWith('/op/packing')
      if (!isOnPacking) {
        navigate({ to: '/op/packing', replace: true })
      }
    }
  }, [user, location.pathname, navigate, paymentPending])

  // Error/plan toasts belong to the page that raised them: navigation
  // dismisses them so they never persist over the next page.
  useEffect(() => {
    dismissQueryErrorToasts()
  }, [location.pathname])

  useEffect(() => {
    if (!isSignedIn || access !== 'allowed') return

    const applyEntitlements = (data: {
      features?: string[]
      tenantId?: string | null
      accessState?: string | null
    }) => {
      // /entitlements/me returns the effective feature list (`*` opens all).
      const newFeatures: string[] = data?.features || []
      const { added, removed } = useEntitlementsStore
        .getState()
        .setFeatures(newFeatures, data?.tenantId ?? null, data?.accessState ?? null)

      if (added.length > 0 && removed.length > 0) {
        toast.info(
          `Your plan has been updated. New: ${added.join(', ')}. Removed: ${removed.join(', ')}.`,
          { duration: 6000 }
        )
      } else if (added.length > 0) {
        toast.success(
          `New features unlocked: ${added.join(', ')}.`,
          { duration: 6000 }
        )
      } else if (removed.length > 0) {
        const hasInventory = removed.includes('admin_inventory')
        const inventoryNote = hasInventory
          ? ' Inventory is now read-only — existing products reverted to basic stock.'
          : ''
        toast.warning(
          `Features removed from your plan: ${removed.join(', ')}. Some sections may be hidden.${inventoryNote}`,
          { duration: 6000 }
        )
      }
    }

    // Prefetched by the inline script during bundle download — apply instantly.
    try {
      const raw = sessionStorage.getItem('admin_prefetch')
      if (raw) {
        // Single-use: the prefetch was fetched for whoever held the
        // cookie at page load; never replay it for a switched account.
        sessionStorage.removeItem('admin_prefetch')
        const parsed = JSON.parse(raw)
        if (parsed.entitlements) {
          applyEntitlements(parsed.entitlements)
          return
        }
      }
    } catch { /* fall through to API call */ }

    apiClient.get('/entitlements/me').then(r => applyEntitlements(r.data)).catch(() => {
      // A transient network failure must NOT look like "no plan": clearing
      // features here used to collapse the whole sidebar on a momentary blip.
    })
  }, [isSignedIn, access])

  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      // Tenant-scoped cache key only — the legacy unscoped key is gone
      // and must never rehydrate another tenant's feature list.
      if (e.key === entitlementsCacheKey() && e.newValue) {
        try {
          const parsed = JSON.parse(e.newValue)
          if (parsed && Array.isArray(parsed.features)) {
            useEntitlementsStore
              .getState()
              .setFeatures(
                parsed.features,
                parsed.tenantId ?? null,
                typeof parsed.accessState === 'string'
                  ? parsed.accessState
                  : undefined,
              )
          }
        } catch { /* ignore malformed feature payload */ }
      }
    }
    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
  }, [])

  // Approval must lift the gate at once on the already-warmed
  // workspace: an entitlements push re-reads /entitlements/me
  // immediately; while payment-pending a slow safety poll (and the
  // screen's "Check again") covers a missed event. Silent apply —
  // no feature-diff toast from a poll.
  const recheckEntitlements = () => {
    apiClient
      .get('/entitlements/me')
      .then((r) =>
        useEntitlementsStore
          .getState()
          .setFeatures(
            r.data?.features || [],
            r.data?.tenantId ?? null,
            r.data?.accessState ?? null,
          ),
      )
      .catch(() => {
        // Transient failure keeps the current gate state; the next
        // poll (or a manual recheck) decides.
      })
  }
  // ADR-010: one tenant socket for the whole admin; topic events
  // invalidate query keys, and an entitlements push re-reads
  // /entitlements/me so payment approval lifts the gate at once.
  useTenantRealtime({
    enabled: isSignedIn && access === 'allowed',
    onEntitlements: recheckEntitlements,
  })
  useEffect(() => {
    if (!paymentPending || !isSignedIn || access !== 'allowed') return
    const timer = setInterval(recheckEntitlements, SAFETY_POLL_MS)
    return () => clearInterval(timer)
    // recheckEntitlements is re-created per render; the interval only
    // needs the pending/signed-in/access primitives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paymentPending, isSignedIn, access])

  if (sessionPending || !session) {
    return (
      <div
        style={{
          position: 'fixed',
          inset: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#f8fafc',
        }}
      >
        <div
          style={{
            width: 32,
            height: 32,
            border: '3px solid #e2e8f0',
            borderTopColor: '#2563eb',
            borderRadius: '50%',
            animation: 'auth-spin 0.8s linear infinite',
          }}
        />
        <style>{`@keyframes auth-spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    )
  }

  if (access !== 'allowed') {
    return (
      <div className='flex min-h-dvh items-center justify-center bg-background p-4'>
        {access === 'checking' ? (
          <p className='text-sm text-muted-foreground'>Checking access…</p>
        ) : access === 'unavailable' ? (
          <div className='w-full max-w-sm rounded-lg border bg-card p-5 text-center'>
            <h1 className='text-base font-semibold'>Access check unavailable</h1>
            <p className='mt-2 text-sm text-muted-foreground'>
              We could not verify your access to this store right now. This
              does not mean you have no access — please try again.
            </p>
            <button
              type='button'
              className='mt-4 h-9 w-full rounded-[4px] bg-primary px-3 text-sm font-medium text-primary-foreground'
              onClick={() => {
                accessPromiseRef.current = null
                setAccessState({ identity: accessIdentity, status: 'checking' })
                setAccessAttempt((a) => a + 1)
              }}
            >
              Retry
            </button>
          </div>
        ) : (
          <div className='w-full max-w-sm rounded-lg border bg-card p-5 text-center'>
            <h1 className='text-base font-semibold'>No access to this store</h1>
            <p className='mt-2 text-sm text-muted-foreground'>
              This account is not a member of this store&apos;s admin. Sign in
              with an account that has access, or ask the store owner to invite you.
            </p>
            <button
              type='button'
              className='mt-4 h-9 w-full rounded-[4px] bg-primary px-3 text-sm font-medium text-primary-foreground'
              onClick={async () => {
                await authClient.signOut().catch(() => {})
                useAuthStore.getState().auth.reset()
                navigate({ to: '/sign-in', replace: true })
              }}
            >
              Sign in with another account
            </button>
          </div>
        )}
      </div>
    )
  }

  const isPackingWorkspace =
    !paymentPending && location.pathname.startsWith('/op/packing')
  // Direct-URL guard: a module route while payment-pending renders
  // the pending screen INSTEAD of mounting the module (no module API
  // calls into the backend PAYMENT_PENDING 403). Billing/basic-setup
  // routes render normally; the sidebar is nav-hidden to match.
  const showPaymentPendingScreen = shouldShowPaymentPendingScreen(
    entitlementAccessState,
    location.pathname,
  )

  // Panel identity for the 2px accent line under the top bar (presentational only).
  const panel = location.pathname.startsWith('/mon')
    ? 'monitoring'
    : location.pathname.startsWith('/hr')
      ? 'hr'
      : location.pathname.startsWith('/inbox')
        ? 'inbox'
        : location.pathname.startsWith('/op/packing')
          ? 'packing'
          : 'operational'

  if (isPackingWorkspace) {
    return (
      <SearchProvider>
        <PanelProvider>
          <LayoutProvider>
            <div className="no-print"><SkipToMain /></div>
            <main
              data-panel="packing"
              className="flex h-dvh w-full flex-col overflow-hidden bg-zinc-50 dark:bg-zinc-950"
            >
              <div className="panel-accent-line" aria-hidden />
              <div className="px-3 pt-2 empty:hidden">
                <ImpersonationBanner />
              </div>
              {children ?? <Outlet />}
            </main>
          </LayoutProvider>
        </PanelProvider>
      </SearchProvider>
    )
  }

  return (
    <SearchProvider>
      <PanelProvider>
      <LayoutProvider>
        {/* Settings: main sidebar auto-collapses, hover expands,
            unhover collapses; leaving restores prior state. */}
        <SidebarProvider
          open={location.pathname.includes('/settings') ? sidebarHover : sidebarOpen}
          onOpenChange={(v) =>
            location.pathname.includes('/settings') ? setSidebarHover(v) : setSidebarOpen(v)
          }
        >
          <div className="no-print"><SkipToMain /></div>
          <div
            onMouseEnter={() => location.pathname.includes('/settings') && setSidebarHover(true)}
            onMouseLeave={() => location.pathname.includes('/settings') && setSidebarHover(false)}
          >
            <AppSidebar />
          </div>
          {/* Portals the attendance clock into whatever <Header> the current
              page renders. Keeping it mounted here (not per-page) is what makes
              the clock available across the whole app. */}
          {!paymentPending && <AttendanceClock />}
          {/* Purge cache: labelled account-menu entry only — no
              floating tab (cycle-7 lane A). */}
          <SidebarInset
            data-panel={panel}
            className={cn(
              '@container/content',
              // min-w-0: a flex child defaults to min-content width, so one
              // wide filter row could push the whole inset past the phone
              // viewport (horizontal overflow / cut content). Content must
              // shrink/scroll inside the inset, never widen it.
              'min-w-0',
              'has-data-[layout=fixed]:h-dvh',
              'peer-data-[variant=inset]:has-data-[layout=fixed]:h-[calc(100dvh-(var(--spacing)*4))]'
            )}
          >
            <div className="px-3 pt-2 empty:hidden">
              <ImpersonationBanner />
            </div>
            {/* One shell on every page: renders the standard header
                only when the page itself renders none. */}
            {!showPaymentPendingScreen && <ShellHeaderFallback />}
            {showPaymentPendingScreen ? (
              <PaymentPendingScreen onRecheck={recheckEntitlements} />
            ) : (
              (children ?? <Outlet />)
            )}
          </SidebarInset>
        </SidebarProvider>
      </LayoutProvider>
      </PanelProvider>
    </SearchProvider>
  )
}
