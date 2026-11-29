/**
 * Shared Better Auth error + social helpers (Phase 3 tenant cutover).
 *
 * The BA client returns `{ data, error }` (it does not throw on a 4xx);
 * the error shape varies by call site, so every reader goes through these
 * helpers instead of reaching into one assumed shape.
 */

export type BaClientError = {
  status?: number
  statusText?: string
  code?: string
  message?: string
  body?: { code?: string; message?: string; status?: number } | string | null
} | null | undefined

/** Error code, wherever the client put it (`code` or `body.code`). */
export function getBaErrorCode(error: BaClientError): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  if (typeof error.code === 'string' && error.code) return error.code
  const body = error.body
  if (body && typeof body === 'object' && typeof body.code === 'string') {
    return body.code
  }
  return undefined
}

/** Human-readable message, with a fallback when the server sent none. */
export function baErrorMessage(error: BaClientError, fallback: string): string {
  if (!error || typeof error !== 'object') return fallback
  const body = error.body
  if (body && typeof body === 'object') {
    const message = body.message
    if (typeof message === 'string' && message) return message
  }
  if (typeof error.message === 'string' && error.message) return error.message
  if (error.status) return `${fallback} (error ${error.status})`
  return fallback
}

/**
 * Phase 1 Q11: after a password sign-in, a TOTP-enabled user gets
 * FORBIDDEN { code: "TWO_FACTOR_REQUIRED" } and NO session cookie.
 * The login screen must show the challenge instead of a generic error.
 */
export function isTwoFactorRequiredError(error: BaClientError): boolean {
  return getBaErrorCode(error) === 'TWO_FACTOR_REQUIRED'
}

/** Social providers wired to the central service (D9=B). */
export const SOCIAL_PROVIDERS = [
  { id: 'google', label: 'Google' },
  { id: 'github', label: 'GitHub' },
  { id: 'facebook', label: 'Facebook' },
] as const

export type SocialProviderId = (typeof SOCIAL_PROVIDERS)[number]['id']

/** Fail-soft: only the three known provider ids pass through, canonical order. */
export function normalizeSocialProviders(value: unknown): SocialProviderId[] {
  if (!Array.isArray(value)) return []
  const known = SOCIAL_PROVIDERS.map((p) => p.id)
  return known.filter((id) => value.includes(id))
}

/** Production central auth host — the fallback when the backend sends none. */
export const DEFAULT_CENTRAL_AUTH_HOST = 'https://auth.em.commercians.com'

/**
 * Fail-soft: the central auth host must be an https URL; anything
 * else (missing / malformed / http / non-URL) falls back to the
 * production default — a bad host must never send the user to a
 * guessed or insecure origin. Trailing slashes are stripped.
 */
export function normalizeCentralAuthHost(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    return DEFAULT_CENTRAL_AUTH_HOST
  }
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:') return DEFAULT_CENTRAL_AUTH_HOST
    return url.toString().replace(/\/+$/, '')
  } catch {
    return DEFAULT_CENTRAL_AUTH_HOST
  }
}

/**
 * Central-redirect OAuth: the URL a social button navigates to.
 *
 * The login NEVER calls `authClient.signIn.social` on the tenant
 * host anymore — the provider callback must be the CENTRAL host
 * (one exact redirect URI per provider, no wildcards, no per-tenant
 * registration). The button navigates top-level to the central
 * start page (`GET /auth/social/start` on `centralAuthHost`, from
 * `GET /system-settings/branding`), which fetches sign-in/social
 * same-origin and sends the browser to the provider. The provider
 * returns to the central callback, and the central host hands the
 * session back to THIS tenant via the one-time handoff — so social
 * works on faah.net subdomains AND custom domains with zero
 * per-tenant configuration.
 *
 * `redirectTo` is the tenant path to land on after sign-in (default
 * '/account' — the login lives there); it travels as the `rt` param
 * and is validated against the tenant registry by the central host —
 * a forged return-to is refused there, never echoed.
 */
export function socialStartUrl(
  provider: SocialProviderId,
  centralAuthHost: string,
  redirectTo?: string,
): string {
  const target =
    redirectTo && redirectTo.startsWith('/') ? redirectTo : '/account'
  const returnTo = `${window.location.origin}${target}`
  return `${centralAuthHost}/auth/social/start?provider=${provider}&rt=${encodeURIComponent(returnTo)}`
}
