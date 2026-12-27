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
