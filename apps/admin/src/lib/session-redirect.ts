/**
 * Navigation seam for code that must redirect or reload the page outside
 * React (session-expiry bounce, org switching, impersonation stop).
 *
 * `window.location.assign` / `reload` are non-configurable on the
 * Location object in Chromium, so tests cannot spy on them directly —
 * they spy on this plain object's methods instead. This lives in its own
 * module (not in `api-client`) on purpose: many test files mock
 * `@/lib/api-client` with a partial mock, and a named import of the seam
 * from there breaks every file whose component tree transitively imports
 * it.
 */
export const sessionRedirect = {
  assign: (url: string) => window.location.assign(url),
  reload: () => window.location.reload(),
}

const PUBLIC_AUTH_PATHS = new Set([
  '/sign-in',
  '/login',
  '/sign-up',
  '/forgot-password',
  '/reset-password',
])

function stripAdminBase(pathname: string): string {
  const path = pathname.replace(/\/+$/, '') || '/'
  if (path === '/admin') return '/'
  return path.startsWith('/admin/') ? path.slice('/admin'.length) : path
}

/**
 * A post-sign-in redirect target must never point back at an auth page.
 * Live 2026-12-22: a stale-cached session on /sign-in and a fresh null
 * in the authenticated layout bounced each other, nesting
 * `redirect=/sign-in?redirect=...` one layer per cycle until the URL
 * was ~550KB and the browser hung reloading. Unwrap nested auth
 * redirects to the innermost real target; anything unusable (auth
 * page with no inner target, external, oversized) falls back to '/'.
 */
export function sanitizeRedirectTarget(raw: string | null | undefined): string {
  if (!raw || raw.length > 2048) return '/'
  let target = raw
  for (let depth = 0; depth < 5; depth++) {
    let url: URL
    try {
      url = new URL(target, 'http://admin.local')
    } catch {
      return '/'
    }
    if (url.origin !== 'http://admin.local') return '/'
    const path = stripAdminBase(url.pathname)
    if (PUBLIC_AUTH_PATHS.has(path)) {
      const inner = url.searchParams.get('redirect')
      if (!inner) return '/'
      target = inner
      continue
    }
    if (!path.startsWith('/') || path.startsWith('//')) return '/'
    return path + url.search + url.hash
  }
  return '/'
}
