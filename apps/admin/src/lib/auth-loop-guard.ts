const KEY = 'admin_auth_auto_redirect_at'
const WINDOW_MS = 30_000

/** True only for the first auto-redirect in a window; a bounce back
 * within the window means layout<->sign-in disagree on the session,
 * so the form must show instead of looping (device hang). */
export function claimAutoRedirect(now = Date.now()): boolean {
  try {
    const last = Number(sessionStorage.getItem(KEY) ?? 0)
    if (last && now - last < WINDOW_MS) return false
    sessionStorage.setItem(KEY, String(now))
    return true
  } catch {
    return true
  }
}
export function clearAutoRedirect() {
  try { sessionStorage.removeItem(KEY) } catch { /* ignore */ }
}

const AUTH_PATHS = new Set(['/sign-in','/login','/sign-up','/forgot-password','/reset-password'])
/** Safe internal return target, or undefined. Rejects sign-in itself,
 * nested/encoded redirect params (the %252525 explosion: each bounce
 * re-encoded the previous sign-in URL until 1MB), external and overlong. */
export function safeRedirectTarget(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 512) return undefined
  let v = raw
  try { v = decodeURIComponent(raw) } catch { return undefined }
  if (v.length > 512 || !v.startsWith('/') || v.startsWith('//')) return undefined
  if (/%25|redirect=/i.test(v)) return undefined
  let path = v.split(/[?#]/)[0].replace(/\/+$/,'') || '/'
  if (path === '/admin') path = '/'
  else if (path.startsWith('/admin/')) path = path.slice(6)
  if (AUTH_PATHS.has(path)) return undefined
  return v
}
