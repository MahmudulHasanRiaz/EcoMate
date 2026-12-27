import axios from 'axios'
import { useAuthStore } from '@/stores/auth-store'
import { authClient } from './better-auth-client'
import { sanitizeRedirectTarget, sessionRedirect } from './session-redirect'
import { safeRedirectTarget } from './auth-loop-guard'

export { sessionRedirect } from './session-redirect'

/**
 * Tenant API client — Phase 3 central Better Auth cutover.
 *
 * Auth is the BA session cookie now (httpOnly, set by the central service
 * via the same-origin `/api/better-auth/*` proxy, sent with
 * `withCredentials`). There is NO Bearer token anymore, and NO refresh
 * machinery: the BA session refreshes server-side (`updateAge`), so a 401
 * usually means the session is gone and the user signs in again. But a
 * 401 alone does NOT prove it — the backend guard also 401s while the
 * session is alive (transient guard failures), so the interceptor
 * confirms the session against the central service before resetting
 * local auth state and redirecting. It never replays the request.
 */

function resolveApiUrl(): string {
  if (import.meta.env.VITE_API_URL) return import.meta.env.VITE_API_URL
  return '/api'
}

const API_BASE_URL = resolveApiUrl()

export const apiClient = axios.create({
  baseURL: API_BASE_URL,
  withCredentials: true,
  timeout: 15000,
  headers: {
    'Content-Type': 'application/json',
  },
})

/**
 * Sign-in redirect used after a 401 with no live session.
 * `expired=1` lets the sign-in page surface a friendly "session expired"
 * banner, so it is attached ONLY when this page load had a prior
 * authenticated session (`hadPriorAuth`). A never-signed-in visitor who
 * lands on a protected route still bounces to sign-in (preserving the
 * return route, stripped of the /admin base), but must not be told a
 * session they never had has expired.
 */
export function buildSessionExpiredRedirect(
  pathname: string,
  search: string,
  hadPriorAuth: boolean,
): string {
  let returnPath = pathname + search
  if (returnPath.startsWith('/admin/')) {
    returnPath = '/' + returnPath.slice(7)
  }
  // feat guard rejects nested/auth targets outright; main's
  // sanitizer unwraps them to the innermost real target (or '/').
  // Combine: strict first, unwrap as fallback — never nest.
  const safe = safeRedirectTarget(returnPath) ?? sanitizeRedirectTarget(returnPath)
  return `/admin/sign-in?redirect=${encodeURIComponent(safe)}${hadPriorAuth ? '&expired=1' : ''}`
}

/**
 * Public auth pages: unauthenticated by design. A 401 here (e.g. a
 * background entitlements fetch while logged out) is NOT a session
 * expiring — there is no session. The interceptor must never bounce the
 * user off these pages to sign-in. The OTP page is gone (D7=B: BA native
 * reset links replace the OTP flow), so `/otp` is no longer listed.
 */
const PUBLIC_AUTH_PATHS = new Set([
  '/sign-in',
  // Alias route that redirects to /sign-in (routes/(auth)/login.tsx);
  // a 401 while it resolves is not a session expiring either.
  '/login',
  '/sign-up',
  '/forgot-password',
  '/reset-password',
])

export function isPublicAuthPath(pathname: string): boolean {
  let path = pathname.replace(/\/+$/, '') || '/'
  if (path === '/admin') path = '/'
  else if (path.startsWith('/admin/')) path = path.slice('/admin'.length)
  return PUBLIC_AUTH_PATHS.has(path)
}

/**
 * Redirect a 401 with no live session off protected pages to sign-in,
 * whether or not this page load was ever authenticated — an anonymous
 * visitor on a protected route still belongs on sign-in. Whether the
 * "session expired" banner shows is decided separately by prior auth
 * (see buildSessionExpiredRedirect). A 401 on any public auth page is
 * never a session expiring (see isPublicAuthPath) and must not bounce —
 * that would loop on the sign-in page itself.
 */
export function shouldRedirectOnSessionExpiry(isSignedIn: boolean, pathname: string): boolean {
  if (isPublicAuthPath(pathname)) return false
  return isSignedIn || pathname !== '/admin/sign-in'
}

apiClient.interceptors.request.use((config) => {
  if (config.data instanceof FormData) {
    if (config.headers) {
      delete config.headers['Content-Type']
      delete config.headers['content-type']
    }
  }
  return config
})

/**
 * Concurrent-401 latch: a burst of in-flight requests failing together
 * (session expiry mid-page) must confirm/reset/redirect ONCE, not once
 * per request. The first 401 owns the handling; later 401s reject
 * immediately while it runs. Released when handling finishes, so a
 * later genuine expiry is still handled.
 */
let sessionExpiryHandling: Promise<void> | null = null

apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config

    // Only handle 401 responses
    if (error.response?.status !== 401) {
      return Promise.reject(error)
    }

    // If this request was already handled, give up (no replay: there is
    // no client-side refresh under BA).
    if (originalRequest._retry) {
      return Promise.reject(error)
    }
    originalRequest._retry = true

    // A 401 from the backend is NOT proof the session is gone. The
    // central guard also 401s while the BA session is alive — the
    // permissions loader fails closed on a DB error, a profile lookup
    // can race, and a null session is negative-cached for 5 s — and
    // bouncing on that kicks a signed-in user to sign-in with a false
    // "session expired" banner (reported live 2026-11-27, twice, while
    // get-session kept returning the same valid session). Confirm
    // against the central session first: a live session means the 401
    // was the backend's, not the session's — leave auth state alone and
    // reject the error so the caller (React Query retries) can recover.
    // Only bounce when the session is proven gone (or the check itself
    // cannot confirm it — fail closed, as before).
    if (sessionExpiryHandling) {
      return Promise.reject(error)
    }
    sessionExpiryHandling = (async () => {
      let sessionAlive = false
      try {
        const { data } = await authClient.getSession()
        sessionAlive = !!data?.session
      } catch {
        sessionAlive = false
      }
      if (sessionAlive) return

      // Clear auth (user + session flag) so any other in-flight request /
      // protected UI sees a logged-out state immediately.
      const wasSignedIn = useAuthStore.getState().auth.isSignedIn
      useAuthStore.getState().auth.reset()

      // ?expired=1 (the "session expired" banner) only when this page
      // load actually had an authenticated session; anonymous 401s
      // bounce to sign-in silently.
      if (shouldRedirectOnSessionExpiry(wasSignedIn, window.location.pathname)) {
        sessionRedirect.assign(
          buildSessionExpiredRedirect(
            window.location.pathname,
            window.location.search,
            wasSignedIn,
          ),
        )
      }
    })()
    const handling = sessionExpiryHandling
    try {
      await handling
    } catch {
      // Handling failures must not swallow the original 401 below.
    } finally {
      if (sessionExpiryHandling === handling) sessionExpiryHandling = null
    }
    return Promise.reject(error)
  },
)
