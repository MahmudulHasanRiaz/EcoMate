import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import axios, { AxiosError } from 'axios'
import {
  apiClient,
  buildSessionExpiredRedirect,
  isPublicAuthPath,
  shouldRedirectOnSessionExpiry,
  sessionRedirect,
} from './api-client'
import { useAuthStore } from '@/stores/auth-store'

// The 401 interceptor confirms the BA session before bouncing (live
// 2026-11-27: backend 401s while the session is alive). Mock the
// central session check; default is "no session" so the legacy
// reset-and-redirect behaviour is what the older tests exercise.
const getSession = vi.hoisted(() => vi.fn())

vi.mock('@/lib/better-auth-client', () => ({
  authClient: { getSession },
}))

function unauthorized(config: any): never {
  throw new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, config, {
    status: 401,
    statusText: 'Unauthorized',
    data: { message: 'Authentication required' },
    headers: {},
    config,
  } as any)
}

/**
 * Phase 3: there is no refresh machinery anymore — the BA session cookie
 * is the credential and it refreshes server-side. A 401 usually means
 * the session is gone: the interceptor resets local auth state and
 * redirects once to sign-in. It never replays the request and never
 * calls `/auth/refresh`.
 *
 * But a 401 alone does NOT prove the session is gone (live 2026-11-27:
 * the backend guard 401s while the BA session is alive, and the old
 * bounce sent a signed-in user to sign-in with a false "session
 * expired" banner). So the interceptor first confirms the session with
 * the central service: a live session means the 401 was the backend's,
 * and auth state is left alone.
 *
 * The `sessionRedirect.assign` spy is installed in beforeEach for EVERY
 * test in this file: the real `window.location.assign` would navigate the
 * vitest browser iframe away from the test page and kill the whole run
 * (the as-found baseline died exactly this way — 79 files never ran).
 */
describe('apiClient 401 handling (Phase 3)', () => {
  let assignSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    useAuthStore.getState().auth.reset()
    vi.restoreAllMocks()
    getSession.mockResolvedValue({ data: null, error: null })
    assignSpy = vi
      .spyOn(sessionRedirect, 'assign')
      .mockImplementation(() => {})
    apiClient.defaults.adapter = async (config) => unauthorized(config) as never
  })

  afterEach(() => {
    assignSpy.mockRestore()
  })

  it('resets auth and redirects once on a 401, without replaying the request', async () => {
    const postSpy = vi.spyOn(axios, 'post')
    useAuthStore.getState().auth.setSignedIn(true)
    useAuthStore
      .getState()
      .auth.setUser({ id: '1', email: 'a@b.c', role: 'admin', permissions: [] })
    let adapterCalls = 0
    apiClient.defaults.adapter = async (config) => {
      adapterCalls += 1
      return unauthorized(config) as never
    }
    const resetSpy = vi.spyOn(useAuthStore.getState().auth, 'reset')
    const originalUrl = window.location.pathname + window.location.search
    window.history.pushState({}, '', '/admin/op/orders')

    try {
      await expect(apiClient.get('/protected/resource')).rejects.toBeTruthy()
      expect(adapterCalls).toBe(1)
      expect(postSpy).not.toHaveBeenCalled()
      expect(resetSpy).toHaveBeenCalled()
      expect(useAuthStore.getState().auth.isSignedIn).toBe(false)
      expect(assignSpy).toHaveBeenCalledWith(
        expect.stringContaining('expired=1'),
      )
    } finally {
      window.history.pushState({}, '', originalUrl)
    }
  })

  it('latches concurrent 401s: one session check and one redirect for the burst', async () => {
    getSession.mockClear()
    useAuthStore.getState().auth.setSignedIn(true)
    let releaseSession!: (v: unknown) => void
    getSession.mockImplementation(
      () => new Promise((resolve) => { releaseSession = resolve }),
    )
    const originalUrl = window.location.pathname + window.location.search
    window.history.pushState({}, '', '/admin/op/orders')
    try {
      const burst = Promise.allSettled([
        apiClient.get('/a'),
        apiClient.get('/b'),
        apiClient.get('/c'),
      ])
      // Let all three 401s reach the interceptor while the session
      // check is still in flight.
      await new Promise((r) => setTimeout(r, 20))
      releaseSession({ data: null, error: null })
      const results = await burst
      expect(results.every((r) => r.status === 'rejected')).toBe(true)
      expect(getSession).toHaveBeenCalledTimes(1)
      expect(assignSpy).toHaveBeenCalledTimes(1)
    } finally {
      window.history.pushState({}, '', originalUrl)
    }
  })

  it('does NOT reset or redirect on a 401 when the BA session is still alive', async () => {
    // Live 2026-11-27: the backend guard 401s while the BA session is
    // alive, and the old bounce sent a signed-in user to sign-in with a
    // false "session expired" banner. A live session means the 401 was
    // the backend's, not the session's — auth state is left alone and
    // the error just rejects so the caller can retry it.
    getSession.mockResolvedValue({
      data: {
        session: { id: 's1', expiresAt: new Date(Date.now() + 3600_000).toISOString() },
        user: { id: 'u1', email: 'a@b.c' },
      },
      error: null,
    })
    useAuthStore.getState().auth.setSignedIn(true)
    useAuthStore
      .getState()
      .auth.setUser({ id: '1', email: 'a@b.c', role: 'admin', permissions: [] })
    const originalUrl = window.location.pathname + window.location.search
    window.history.pushState({}, '', '/admin/op/orders')

    try {
      await expect(apiClient.get('/protected/resource')).rejects.toBeTruthy()
      expect(getSession).toHaveBeenCalled()
      expect(useAuthStore.getState().auth.isSignedIn).toBe(true)
      expect(useAuthStore.getState().auth.user).not.toBeNull()
      expect(assignSpy).not.toHaveBeenCalled()
    } finally {
      window.history.pushState({}, '', originalUrl)
    }
  })

  it('still resets and redirects when the session check itself fails', async () => {
    // The session cannot be confirmed (auth service unreachable) — fail
    // closed, as before: the 401 stands and the user is bounced.
    getSession.mockRejectedValue(new Error('network down'))
    useAuthStore.getState().auth.setSignedIn(true)
    const originalUrl = window.location.pathname + window.location.search
    window.history.pushState({}, '', '/admin/op/orders')

    try {
      await expect(apiClient.get('/protected/resource')).rejects.toBeTruthy()
      expect(useAuthStore.getState().auth.isSignedIn).toBe(false)
      expect(assignSpy).toHaveBeenCalledWith(
        expect.stringContaining('expired=1'),
      )
    } finally {
      window.history.pushState({}, '', originalUrl)
    }
  })

  it('never calls /auth/refresh on a 401', async () => {
    const postSpy = vi.spyOn(axios, 'post').mockResolvedValue({ data: {} } as any)
    await expect(apiClient.get('/a')).rejects.toBeTruthy()
    await expect(apiClient.get('/b')).rejects.toBeTruthy()
    // Two DISTINCT 401s: no refresh is attempted for either.
    expect(postSpy).not.toHaveBeenCalled()
  })

  it('does NOT redirect on a 401 from a public auth page', async () => {
    const originalUrl = window.location.pathname + window.location.search
    window.history.pushState({}, '', '/admin/forgot-password?email=a@b.com')

    try {
      await expect(apiClient.get('/entitlements/me')).rejects.toBeTruthy()
      // Auth is still cleared — only the bounce is suppressed.
      expect(useAuthStore.getState().auth.isSignedIn).toBe(false)
      expect(assignSpy).not.toHaveBeenCalled()
    } finally {
      window.history.pushState({}, '', originalUrl)
    }
  })

  it('does NOT redirect when already on the sign-in page with no session', async () => {
    const originalUrl = window.location.pathname + window.location.search
    window.history.pushState({}, '', '/admin/sign-in')

    try {
      await expect(apiClient.get('/entitlements/me')).rejects.toBeTruthy()
      expect(assignSpy).not.toHaveBeenCalled()
    } finally {
      window.history.pushState({}, '', originalUrl)
    }
  })

  it('redirects with expired=1 from an authenticated page after prior auth', async () => {
    useAuthStore.getState().auth.setSignedIn(true)
    const originalUrl = window.location.pathname + window.location.search
    window.history.pushState({}, '', '/admin/op/orders')

    try {
      await expect(apiClient.get('/hr/anything')).rejects.toBeTruthy()
      expect(assignSpy).toHaveBeenCalledWith(
        expect.stringMatching(/^\/admin\/sign-in\?/),
      )
      expect(assignSpy).toHaveBeenCalledWith(
        expect.stringContaining('expired=1'),
      )
    } finally {
      window.history.pushState({}, '', originalUrl)
    }
  })

  it('redirects WITHOUT expired=1 when there was no prior auth', async () => {
    // A never-signed-in visitor on a protected route still belongs on
    // sign-in, but must not see "Your session has expired" — there was
    // no session to expire.
    const originalUrl = window.location.pathname + window.location.search
    window.history.pushState({}, '', '/admin/op/orders')

    try {
      await expect(apiClient.get('/hr/anything')).rejects.toBeTruthy()
      expect(assignSpy).toHaveBeenCalledTimes(1)
      const target = assignSpy.mock.calls[0][0] as string
      expect(target).toMatch(/^\/admin\/sign-in\?/)
      expect(target).toContain('redirect=%2Fop%2Forders')
      expect(target).not.toContain('expired=1')
    } finally {
      window.history.pushState({}, '', originalUrl)
    }
  })

  it('lets non-401 errors propagate without resetting or redirecting', async () => {
    // A custom axios adapter settles itself: a 500 must REJECT (the
    // built-in adapters do this via validateStatus; a custom one that
    // resolves a 500 response would look like success).
    apiClient.defaults.adapter = (async (config: any) => {
      throw new AxiosError('Server Error', 'ERR_BAD_RESPONSE', config, config, {
        status: 500,
        statusText: 'Server Error',
        data: {},
        headers: {},
        config,
      } as any)
    }) as any
    useAuthStore.getState().auth.setSignedIn(true)
    await expect(apiClient.get('/x')).rejects.toBeTruthy()
    expect(useAuthStore.getState().auth.isSignedIn).toBe(true)
    expect(assignSpy).not.toHaveBeenCalled()
  })

  it('builds a sign-in redirect URL that preserves the path, marking expired only after prior auth', () => {
    expect(buildSessionExpiredRedirect('/admin/op/orders?page=2', '', true)).toBe(
      '/admin/sign-in?redirect=%2Fop%2Forders%3Fpage%3D2&expired=1',
    )
    expect(buildSessionExpiredRedirect('/admin/op/orders?page=2', '', false)).toBe(
      '/admin/sign-in?redirect=%2Fop%2Forders%3Fpage%3D2',
    )
    expect(buildSessionExpiredRedirect('/admin/sign-in', '?expired=1', true)).toContain('expired=1')
    // Live loop 2026-12-22: a bounce starting on sign-in must never
    // nest redirect=/sign-in?redirect=... — collapse to '/'.
    expect(
      buildSessionExpiredRedirect('/admin/sign-in', '?redirect=%2Fsign-in%3Fredirect%3D%252Fop', false),
    ).toBe('/admin/sign-in?redirect=%2Fop')
    expect(buildSessionExpiredRedirect('/admin/sign-in', '', false)).toBe(
      '/admin/sign-in?redirect=%2F',
    )
    expect(buildSessionExpiredRedirect('/admin/sign-in', '', false)).not.toContain('expired=1')
  })
})

describe('apiClient session expiry helpers (Phase 3)', () => {
  it('redirects off protected pages with or without prior auth, never off sign-in', () => {
    expect(shouldRedirectOnSessionExpiry(true, '/admin/op/orders')).toBe(true)
    expect(shouldRedirectOnSessionExpiry(false, '/admin/op/orders')).toBe(true)
    // No session + already on the sign-in page → a failed anonymous call, no bounce.
    expect(shouldRedirectOnSessionExpiry(false, '/admin/sign-in')).toBe(false)
  })

  it('never redirects from a public auth page, with or without a session', () => {
    // A 401 on a public auth page is not a session expiring — there is no
    // session. The OTP page is gone (D7=B: BA native reset links replace
    // the OTP flow), so `/otp` is NOT public anymore.
    for (const path of [
      '/admin/sign-in',
      '/admin/login',
      '/admin/sign-up',
      '/admin/forgot-password',
      '/admin/reset-password',
    ]) {
      expect(shouldRedirectOnSessionExpiry(false, path)).toBe(false)
      expect(shouldRedirectOnSessionExpiry(true, path)).toBe(false)
    }
    expect(shouldRedirectOnSessionExpiry(false, '/admin/otp')).toBe(true)
  })

  it('still redirects from protected pages, with or without prior auth (banner gated separately)', () => {
    expect(shouldRedirectOnSessionExpiry(true, '/admin/op/orders')).toBe(true)
    expect(shouldRedirectOnSessionExpiry(false, '/admin/op/orders')).toBe(true)
    expect(shouldRedirectOnSessionExpiry(true, '/admin/')).toBe(true)
    expect(shouldRedirectOnSessionExpiry(false, '/admin/')).toBe(true)
  })

  it('isPublicAuthPath normalises the /admin basepath and trailing slashes', () => {
    // The OTP page is gone (D7=B) — it is no longer a public auth path.
    expect(isPublicAuthPath('/admin/otp')).toBe(false)
    expect(isPublicAuthPath('/otp')).toBe(false)
    expect(isPublicAuthPath('/admin/forgot-password')).toBe(true)
    expect(isPublicAuthPath('/admin/login')).toBe(true)
    expect(isPublicAuthPath('/forgot-password/')).toBe(true)
    expect(isPublicAuthPath('/reset-password')).toBe(true)
    expect(isPublicAuthPath('/admin/op/orders')).toBe(false)
    expect(isPublicAuthPath('/admin/')).toBe(false)
    expect(isPublicAuthPath('/')).toBe(false)
  })
})
