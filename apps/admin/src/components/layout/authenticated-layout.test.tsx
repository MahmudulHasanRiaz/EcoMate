import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'

// No global RTL auto-cleanup is configured for this suite, so unmount
// explicitly: a layout left mounted by an earlier test re-reads the
// shared session mock on its next state update and can refetch/bounce
// inside a later test, corrupting its redirect/refetch counts.
afterEach(() => cleanup())

const authState = vi.hoisted(() => ({
  isSignedIn: true as boolean,
  impersonatedBy: null as string | null,
  user: null as null | { id: string; email: string; role: string; permissions?: string[] },
}))

const setUser = vi.hoisted(() => vi.fn())
const setSignedIn = vi.hoisted(() => vi.fn())
const setImpersonatedBy = vi.hoisted(() => vi.fn())
const reset = vi.hoisted(() => vi.fn())
const getMe = vi.hoisted(() => vi.fn())
const getEntitlements = vi.hoisted(() => vi.fn())
const setActive = vi.hoisted(() => vi.fn())
const refetchSession = vi.hoisted(() => vi.fn())

/** Phase 3: the BA session is the source of truth — mock it, not tokens. */
const sessionState = vi.hoisted(() => ({
  session: {
    user: { id: 'u1', email: 'a@b.c', name: 'Admin' },
    session: { id: 's1', impersonatedBy: undefined as string | undefined, activeOrganizationId: null },
  } as any,
  pending: false,
  organizations: [] as any[],
  activeOrganization: null as any,
}))

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: Object.assign(
    (selector: (s: any) => unknown) =>
      selector({
        auth: {
          isSignedIn: authState.isSignedIn,
          impersonatedBy: authState.impersonatedBy,
          user: authState.user,
          setUser,
          setSignedIn,
          setImpersonatedBy,
          reset,
        },
      }),
    {
      getState: () => ({
        auth: {
          isSignedIn: authState.isSignedIn,
          impersonatedBy: authState.impersonatedBy,
          user: authState.user,
          setUser,
          setSignedIn,
          setImpersonatedBy,
          reset,
        },
      }),
    }
  ),
}))

vi.mock('@/lib/better-auth-client', () => ({
  authClient: {
    useSession: () => ({ data: sessionState.session, isPending: sessionState.pending, refetch: refetchSession }),
    useListOrganizations: () => ({ data: sessionState.organizations }),
    useActiveOrganization: () => ({ data: sessionState.activeOrganization }),
    // The layout fetches organizations imperatively after access is
    // allowed (no useListOrganizations hook), so list() must serve the
    // same fixture the hook mock used to — a hardcoded [] stranded the
    // default-org test waiting for a setActive that could never fire.
    organization: {
      setActive,
      list: vi.fn(async () => ({ data: sessionState.organizations })),
    },
    signOut: vi.fn().mockResolvedValue({}),
    admin: { stopImpersonating: vi.fn() },
  },
}))

vi.mock('@/lib/api-client', () => ({
  apiClient: { get: (url: string) => (url === '/auth/me' ? getMe() : getEntitlements()) },
  sessionRedirect: { assign: vi.fn(), reload: vi.fn() },
}))

vi.mock('@/stores/entitlements-store', () => ({
  useEntitlementsStore: Object.assign(
    (selector: (s: any) => unknown) => selector({ features: ['*'], accessState: null, setFeatures: vi.fn(), getState: () => ({ setFeatures: vi.fn() }) }),
    { getState: () => ({ setFeatures: vi.fn() }) }
  ),
  entitlementsCacheKey: () => 'entitlements-test',
}))

// Layout chrome is irrelevant to these assertions and pulls in the whole shell.
vi.mock('@/components/layout/app-sidebar', () => ({ AppSidebar: () => null }))
// Brand accent reads public branding via react-query; not under test here.
vi.mock('@/components/layout/brand-accent', () => ({ useBrandAccent: () => null }))
// Tenant realtime (ADR-010) calls useQueryClient; this suite renders the
// layout without a QueryClientProvider, so stub the hook (keep the real
// SAFETY_POLL_MS the layout's payment-pending interval reads).
vi.mock('@/lib/use-tenant-realtime', () => ({
  useTenantRealtime: () => null,
  SAFETY_POLL_MS: 300_000,
}))
// The real widget portals into the <Header>; stub it so the layout test stays
// focused on permission + entitlement bootstrapping.
vi.mock('@/features/hr-attendance/components/attendance-clock', () => ({ AttendanceClock: () => null }))
// Same for the purge button: its mutation needs a QueryClient the layout
// test does not provide; the button itself is covered by its own tests.
vi.mock('@/features/cache-purge/components/purge-all-cache-button', () => ({ PurgeAllCacheButton: () => null, PurgeCacheDialogs: () => null }))
vi.mock('@/components/skip-to-main', () => ({ SkipToMain: () => null }))
vi.mock('@/components/layout/header', () => ({ Header: () => null, ShellHeaderFallback: () => null }))
vi.mock('@/components/layout/main', () => ({ Main: ({ children }: any) => children }))
vi.mock('@/components/layout/profile-dropdown', () => ({ ProfileDropdown: () => null }))
vi.mock('@/components/theme-switch', () => ({ ThemeSwitch: () => null }))
vi.mock('@/components/global-search-bar', () => ({ GlobalSearchBar: () => null }))
vi.mock('@/components/ui/sidebar', () => ({
  SidebarProvider: ({ children }: any) => children,
  SidebarInset: ({ children }: any) => children,
  SidebarTrigger: () => null,
}))
vi.mock('@/context/layout-provider', () => ({ LayoutProvider: ({ children }: any) => children }))
vi.mock('@/context/search-provider', () => ({ SearchProvider: ({ children }: any) => children }))
vi.mock('@/context/panel-provider', () => ({ PanelProvider: ({ children }: any) => children }))

const navigate = vi.hoisted(() => vi.fn())
const location = vi.hoisted(() => ({ pathname: '/op/overview' }))

vi.mock('@tanstack/react-router', () => ({
  Outlet: () => null,
  useNavigate: () => navigate,
  useLocation: () => location,
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/cookies', () => ({ getCookie: () => 'true', setCookie: vi.fn(), removeCookie: vi.fn() }))

import { AuthenticatedLayout } from './authenticated-layout'

describe('AuthenticatedLayout permission bootstrap', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authState.isSignedIn = true
    authState.impersonatedBy = null
    authState.user = null
    sessionState.session = {
      user: { id: 'u1', email: 'a@b.c', name: 'Admin' },
      session: { id: 's1', impersonatedBy: undefined, activeOrganizationId: null },
    }
    sessionState.pending = false
    sessionState.organizations = []
    sessionState.activeOrganization = null
    sessionStorage.clear()
    setActive.mockResolvedValue({})
    refetchSession.mockResolvedValue(undefined)
    getEntitlements.mockResolvedValue({ data: { active: true, features: ['*'] } })
  })

  it('fetches /auth/me when no user is cached', async () => {
    getMe.mockResolvedValue({ data: { id: 'u1', email: 'a@b.c', role: 'superadmin', permissions: ['manage_hr_settings'] } })
    render(<AuthenticatedLayout />)
    await waitFor(() => expect(getMe).toHaveBeenCalled())
    expect(setUser).toHaveBeenCalledWith(
      expect.objectContaining({ permissions: ['manage_hr_settings'] })
    )
  })

  it('re-fetches when the cached user has NO permissions (the login-response shape)', async () => {
    // POST /auth/login returns { id, email, role } — no permissions key. That
    // object was cached verbatim, so every permission-gated surface read
    // `undefined` and the superadmin saw no HR Settings.
    authState.user = { id: 'u1', email: 'a@b.c', role: 'superadmin' }
    getMe.mockResolvedValue({ data: { id: 'u1', email: 'a@b.c', role: 'superadmin', permissions: ['manage_hr_settings'] } })

    render(<AuthenticatedLayout />)

    await waitFor(() => expect(getMe).toHaveBeenCalled())
    expect(setUser).toHaveBeenCalledWith(
      expect.objectContaining({ permissions: ['manage_hr_settings'] })
    )
  })

  it('skips /auth/me once permissions are already present', async () => {
    authState.user = { id: 'u1', email: 'a@b.c', role: 'superadmin', permissions: ['view_hr'] }
    render(<AuthenticatedLayout />)
    await waitFor(() => expect(getEntitlements).toHaveBeenCalled())
    expect(getMe).not.toHaveBeenCalled()
    expect(setUser).not.toHaveBeenCalled()
  })
})

describe("AuthenticatedLayout '*' wildcard handling", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authState.isSignedIn = true
    authState.impersonatedBy = null
    authState.user = null
    sessionState.session = {
      user: { id: 'u1', email: 'a@b.c', name: 'Admin' },
      session: { id: 's1', impersonatedBy: undefined, activeOrganizationId: null },
    }
    sessionState.pending = false
    sessionState.organizations = []
    sessionState.activeOrganization = null
    sessionStorage.clear()
    setActive.mockResolvedValue({})
    refetchSession.mockResolvedValue(undefined)
    getMe.mockResolvedValue({ data: { id: 'u1', email: 'a@b.c', role: 'superadmin', permissions: ['*'] } })
  })

  it('reads the effective feature list from /entitlements/me', async () => {
    // The backend returns the effective list at the top level — that is where
    // the '*' wildcard lives. Reading a nested field alone yielded [] and hid
    // every sidebar section.
    getEntitlements.mockResolvedValue({ data: { features: ['*'], planName: 'All Access' } })
    render(<AuthenticatedLayout />)
    await waitFor(() => expect(getEntitlements).toHaveBeenCalled())
    // No crash, and no redirect away from the requested page.
    expect(navigate).not.toHaveBeenCalledWith(
      expect.objectContaining({ to: '/mon/settings/plan' }),
      undefined
    )
  })
})

describe('AuthenticatedLayout session bridge (Phase 3)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authState.isSignedIn = true
    authState.impersonatedBy = null
    authState.user = null
    sessionState.session = {
      user: { id: 'u1', email: 'a@b.c', name: 'Admin' },
      session: { id: 's1', impersonatedBy: undefined, activeOrganizationId: null },
    }
    sessionState.pending = false
    sessionState.organizations = []
    sessionState.activeOrganization = null
    sessionStorage.clear()
    setActive.mockResolvedValue({})
    refetchSession.mockResolvedValue(undefined)
    getMe.mockResolvedValue({ data: { id: 'u1', email: 'a@b.c', role: 'admin', permissions: ['view_hr'] } })
    getEntitlements.mockResolvedValue({ data: { active: true, features: ['*'] } })
  })

  it('syncs the store to signed-in when a BA session exists', async () => {
    render(<AuthenticatedLayout />)
    await waitFor(() => expect(setSignedIn).toHaveBeenCalledWith(true))
    expect(setImpersonatedBy).toHaveBeenCalledWith(null)
    expect(navigate).not.toHaveBeenCalledWith(
      expect.objectContaining({ to: '/sign-in' }),
    )
  })

  it('syncs impersonatedBy from the session', async () => {
    sessionState.session = {
      user: { id: 'u1', email: 'a@b.c', name: 'Admin' },
      session: { id: 's1', impersonatedBy: 'operator-9', activeOrganizationId: null },
    }
    render(<AuthenticatedLayout />)
    await waitFor(() => expect(setImpersonatedBy).toHaveBeenCalledWith('operator-9'))
  })

  it('bounces to sign-in and resets when there is no session', async () => {
    sessionState.session = null
    render(<AuthenticatedLayout />)
    await waitFor(() => expect(reset).toHaveBeenCalled())
    // Deep link preserved across sign-in; prior signed-in state in this
    // page load earns the session-expired banner.
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '/sign-in',
        search: { redirect: '/op/overview', expired: '1' },
        replace: true,
      }),
    )
  })

  it('never-signed-in visitor bounces silently — redirect kept, no expired banner', async () => {
    authState.isSignedIn = false
    sessionState.session = null
    render(<AuthenticatedLayout />)
    await waitFor(() => expect(reset).toHaveBeenCalled())
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '/sign-in',
        search: { redirect: '/op/overview' },
        replace: true,
      }),
    )
  })

  it('does NOT bounce on a stale null — refetches once, then signs in when the session appears', async () => {
    // Live 2026-11-27: after a successful login the layout saw a stale
    // cached null and bounced straight back to sign-in; only a manual
    // reload (a fresh server fetch) reached the dashboard. The bridge
    // must confirm a null reading with one fresh server check before
    // bouncing — here the check finds the session, so there is no
    // bounce and the store signs in.
    sessionState.session = null
    refetchSession.mockImplementation(async () => {
      sessionState.session = {
        user: { id: 'u1', email: 'a@b.c', name: 'Admin' },
        session: { id: 's1', impersonatedBy: undefined, activeOrganizationId: null },
      }
    })
    render(<AuthenticatedLayout />)
    await waitFor(() => expect(setSignedIn).toHaveBeenCalledWith(true))
    expect(refetchSession).toHaveBeenCalledTimes(1)
    expect(refetchSession).toHaveBeenCalledWith(
      expect.objectContaining({ query: { disableCookieCache: true } }),
    )
    expect(reset).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalledWith(
      expect.objectContaining({ to: '/sign-in' }),
    )
  })

  it('refetches exactly once before bouncing when the session is really gone', async () => {
    sessionState.session = null
    render(<AuthenticatedLayout />)
    await waitFor(() => expect(reset).toHaveBeenCalled())
    expect(refetchSession).toHaveBeenCalledTimes(1)
    expect(refetchSession).toHaveBeenCalledWith(
      expect.objectContaining({ query: { disableCookieCache: true } }),
    )
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/sign-in', replace: true }),
    )
  })

  it('bounces a customer account to sign-in with ?customer=1', async () => {
    authState.user = { id: 'u9', email: 'shopper@example.com', role: 'customer', permissions: [] }
    render(<AuthenticatedLayout />)
    await waitFor(() => expect(reset).toHaveBeenCalled())
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/sign-in', search: { customer: '1' } }),
    )
  })

  it('renders the shell when access is granted', async () => {
    const { container } = render(
      <AuthenticatedLayout><div>secret dashboard</div></AuthenticatedLayout>,
    )
    await waitFor(() =>
      expect(container.textContent).toContain('secret dashboard'),
    )
    expect(container.textContent).not.toContain('No access to this store')
    expect(container.textContent).not.toContain('Access check unavailable')
    await waitFor(() => expect(getEntitlements).toHaveBeenCalled())
  })

  it('account switch re-verifies: previous grant never carries over', async () => {
    getMe
      .mockResolvedValueOnce({
        data: { id: 'u1', email: 'a@b.c', role: 'admin', permissions: ['view_hr'] },
      })
      .mockRejectedValueOnce({
        response: { status: 403, data: { code: 'ORG_NOT_MEMBER' } },
      })
    const { container, rerender } = render(
      <AuthenticatedLayout><div>secret dashboard</div></AuthenticatedLayout>,
    )
    await waitFor(() =>
      expect(container.textContent).toContain('secret dashboard'),
    )

    sessionState.session = {
      user: { id: 'u2', email: 'other@example.com', name: 'Other' },
      session: { id: 's2', impersonatedBy: undefined, activeOrganizationId: null },
    }
    rerender(
      <AuthenticatedLayout><div>secret dashboard</div></AuthenticatedLayout>,
    )
    // The stale grant is dropped immediately, before the new check settles.
    expect(container.textContent).not.toContain('secret dashboard')
    await waitFor(() =>
      expect(container.textContent).toContain('No access to this store'),
    )
    expect(getMe).toHaveBeenCalledTimes(2)
  })

  it('P0: non-member session (403 ORG_NOT_MEMBER) gets no-access, never the shell', async () => {
    getMe.mockRejectedValue({ response: { status: 403, data: { code: 'ORG_NOT_MEMBER' } } })
    const { container } = render(
      <AuthenticatedLayout><div>secret dashboard</div></AuthenticatedLayout>,
    )
    await waitFor(() => expect(container.textContent).toContain('No access to this store'))
    expect(container.textContent).not.toContain('secret dashboard')
    expect(getEntitlements).not.toHaveBeenCalled()
  })

  it('transient /auth/me failure shows unavailable + Retry, never the shell; retry can allow', async () => {
    getMe
      .mockRejectedValueOnce({
        response: { status: 503, data: { code: 'AUTH_UPSTREAM_UNAVAILABLE' } },
      })
      .mockResolvedValueOnce({
        data: { id: 'u1', email: 'a@b.c', role: 'admin', permissions: ['view_hr'] },
      })
    const { container, getByRole } = render(
      <AuthenticatedLayout><div>secret dashboard</div></AuthenticatedLayout>,
    )
    await waitFor(() =>
      expect(container.textContent).toContain('Access check unavailable'),
    )
    expect(container.textContent).not.toContain('secret dashboard')
    expect(container.textContent).not.toContain('No access to this store')
    expect(getEntitlements).not.toHaveBeenCalled()

    fireEvent.click(getByRole('button', { name: 'Retry' }))

    await waitFor(() =>
      expect(container.textContent).toContain('secret dashboard'),
    )
    expect(getMe).toHaveBeenCalledTimes(2)
  })

  it('force-routes a packing_assistant to /op/packing', async () => {
    sessionState.session = {
      user: { id: 'u2', email: 'packer@example.com', name: 'Packer' },
      session: { id: 's2', impersonatedBy: undefined, activeOrganizationId: null },
    }
    getMe.mockResolvedValue({
      data: { id: 'u2', email: 'packer@example.com', role: 'packing_assistant', permissions: [] },
    })
    render(<AuthenticatedLayout />)
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith(
        expect.objectContaining({ to: '/op/packing' }),
      ),
    )
  })

  it('sets the default active org matching the current host', async () => {
    // window.location.hostname is `localhost` in the test browser.
    sessionState.organizations = [
      { id: 'org-other', slug: 'other-store', name: 'Other' },
      { id: 'org-local', slug: 'localhost', name: 'Local' },
    ]
    render(<AuthenticatedLayout />)
    await waitFor(() =>
      expect(setActive).toHaveBeenCalledWith({ organizationId: 'org-local' }),
    )
  })

  it('does not set a default org when one is already active', async () => {
    sessionState.organizations = [{ id: 'org-local', slug: 'localhost', name: 'Local' }]
    sessionState.activeOrganization = { id: 'org-local', slug: 'localhost', name: 'Local' }
    // Production reads the active org off the session, not the
    // useActiveOrganization hook fixture.
    sessionState.session.session.activeOrganizationId = 'org-local'
    render(<AuthenticatedLayout />)
    await new Promise((r) => setTimeout(r, 100))
    expect(setActive).not.toHaveBeenCalled()
  })

  it('rejected pre-session /auth/me is not adopted by the session that then appears', async () => {
    // Parallel start: /auth/me fires before useSession() resolves and
    // 401s against the stale-null reading. When the real session then
    // appears, the gate must re-verify fresh — replaying the settled
    // rejection would strand a valid member on no-access.
    sessionState.session = null
    sessionState.pending = true
    getMe
      .mockRejectedValueOnce({ response: { status: 401, data: {} } })
      .mockResolvedValueOnce({
        data: { id: 'u1', email: 'a@b.c', role: 'admin', permissions: ['view_hr'] },
      })
    const { container, rerender } = render(
      <AuthenticatedLayout><div>secret dashboard</div></AuthenticatedLayout>,
    )
    await waitFor(() => expect(getMe).toHaveBeenCalledTimes(1))
    // Let the rejection settle while the identity is still pending.
    await new Promise((r) => setTimeout(r, 50))

    sessionState.session = {
      user: { id: 'u1', email: 'a@b.c', name: 'Admin' },
      session: { id: 's1', impersonatedBy: undefined, activeOrganizationId: null },
    }
    sessionState.pending = false
    rerender(
      <AuthenticatedLayout><div>secret dashboard</div></AuthenticatedLayout>,
    )
    await waitFor(() =>
      expect(container.textContent).toContain('secret dashboard'),
    )
    expect(getMe).toHaveBeenCalledTimes(2)
    expect(container.textContent).not.toContain('No access to this store')
  })

  it('profile verified for a different account never opens the shell; re-verifies', async () => {
    // The parallel /auth/me verifies account A; the session that then
    // appears is account B. A's grant must not open B's shell — the
    // gate re-verifies and only B's own profile allows.
    sessionState.session = null
    sessionState.pending = true
    getMe
      .mockResolvedValueOnce({
        data: { id: 'u1', email: 'a@b.c', role: 'admin', permissions: ['view_hr'] },
      })
      .mockResolvedValueOnce({
        data: { id: 'u2', email: 'other@example.com', role: 'admin', permissions: ['view_hr'] },
      })
    const { container, rerender } = render(
      <AuthenticatedLayout><div>secret dashboard</div></AuthenticatedLayout>,
    )
    await waitFor(() => expect(getMe).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 50))
    expect(container.textContent).not.toContain('secret dashboard')

    sessionState.session = {
      user: { id: 'u2', email: 'other@example.com', name: 'Other' },
      session: { id: 's2', impersonatedBy: undefined, activeOrganizationId: null },
    }
    sessionState.pending = false
    rerender(
      <AuthenticatedLayout><div>secret dashboard</div></AuthenticatedLayout>,
    )
    await waitFor(() =>
      expect(container.textContent).toContain('secret dashboard'),
    )
    expect(getMe).toHaveBeenCalledTimes(2)
    expect(setUser).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'other@example.com' }),
    )
    expect(setUser).not.toHaveBeenCalledWith(
      expect.objectContaining({ email: 'a@b.c' }),
    )
  })

  it('each null-session episode gets its own fresh check before bouncing', async () => {
    sessionState.session = null
    refetchSession.mockImplementation(async () => {
      sessionState.session = {
        user: { id: 'u1', email: 'a@b.c', name: 'Admin' },
        session: { id: 's1', impersonatedBy: undefined, activeOrganizationId: null },
      }
    })
    const { rerender } = render(<AuthenticatedLayout />)
    await waitFor(() => expect(setSignedIn).toHaveBeenCalledWith(true))
    expect(refetchSession).toHaveBeenCalledTimes(1)
    expect(reset).not.toHaveBeenCalled()

    // Session reads null again later: one more fresh check (which now
    // finds nothing), then the bounce — not an instant bounce on the
    // first episode's flag.
    refetchSession.mockResolvedValue(undefined)
    sessionState.session = null
    rerender(<AuthenticatedLayout />)
    await waitFor(() => expect(reset).toHaveBeenCalled())
    expect(refetchSession).toHaveBeenCalledTimes(2)
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/sign-in', replace: true }),
    )
  })
})
