import { AxiosError } from 'axios'

export type ApiErrorKind = 'offline'|'ip_blocked'|'session'|'org'|'feature'|'role'|'permission'|'tenant'|'payment_pending'|'waf'|'upstream'|'unknown'
export interface ClassifiedApiError { kind: ApiErrorKind; message: string; code?: string; retryable: boolean }

const MESSAGES: Record<ApiErrorKind,string> = {
  offline: 'Internet connection issue. Check your connection and try again.',
  ip_blocked: 'Your IP address is blocked. Contact support to whitelist it.',
  session: 'Your session has expired. Sign in again.',
  org: 'You are not a member of this organization.',
  feature: 'This feature is not included in your plan.',
  role: 'Your role cannot access this area.',
  permission: 'You do not have permission for this action.',
  tenant: 'This workspace is not available for this action.',
  payment_pending: 'Payment approval is pending. Basic setup and billing are open; this opens as soon as the payment is approved.',
  waf: 'Request blocked by network security. Try again or contact support.',
  upstream: 'Service temporarily unavailable. Try again in a moment.',
  unknown: 'Could not load data. Try again.',
}
const CODE_KIND: Record<string,ApiErrorKind> = {
  IP_BLOCKED:'ip_blocked', ORG_NOT_MEMBER:'org', FEATURE_NOT_INCLUDED:'feature',
  ROLE_DENIED:'role', PERMISSION_DENIED:'permission',
  TENANT_CONTEXT_REQUIRED:'tenant', TENANT_ACCESS_DENIED:'tenant', PAYMENT_PENDING:'payment_pending',
  AUTH_UPSTREAM_UNAVAILABLE:'upstream',
}

export function classifyApiError(error: unknown): ClassifiedApiError {
  const online = typeof navigator === 'undefined' || navigator.onLine !== false
  if (error instanceof AxiosError) {
    if (!error.response) return { kind:'offline', message:MESSAGES.offline, retryable:true }
    const { status, data, headers } = error.response as any
    const code = typeof data?.code === 'string' ? data.code : undefined
    if (code && CODE_KIND[code]) return { kind:CODE_KIND[code], code, message:MESSAGES[CODE_KIND[code]], retryable:CODE_KIND[code]==='upstream' }
    if (status === 401) return { kind:'session', message:MESSAGES.session, retryable:false }
    const serverMsg = typeof data?.message === 'string' ? data.message : ''
    if (/ip has been blocked|ip.*blocked/i.test(serverMsg)) return { kind:'ip_blocked', message:MESSAGES.ip_blocked, retryable:false }
    if (/not a member of this organization/i.test(serverMsg)) return { kind:'org', message:MESSAGES.org, retryable:false }
    if (/not included in your plan/i.test(serverMsg)) return { kind:'feature', message:MESSAGES.feature, retryable:false }
    if (/insufficient permissions/i.test(serverMsg)) return { kind:'permission', message:MESSAGES.permission, retryable:false }
    const h = headers ?? {}
    const headerText = `${h['cf-ray']??''} ${h.server??''} ${h['x-amzn-requestid']??''}`
    const isHtml = typeof data === 'string' && /<html|cloudflare|attention required|access denied/i.test(data)
    if (status === 403 && (isHtml || /cloudflare/i.test(headerText))) return { kind:'waf', message:MESSAGES.waf, retryable:false }
    if (status === 403) return { kind:'permission', message:MESSAGES.permission, retryable:false }
    if (status === 429 || status >= 500) return { kind:'upstream', message:MESSAGES.upstream, retryable:true }
  }
  if (!online) return { kind:'offline', message:MESSAGES.offline, retryable:true }
  return { kind:'unknown', message:MESSAGES.unknown, retryable:false }
}

/** React Query retry: never retry 401/403; network/5xx backoff (delay fn below). */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 3) return false
  if (error instanceof AxiosError) {
    const s = error.response?.status
    if (s === 401 || s === 403) return false
    // Auth-upstream 503/429: one retry only — parallel widgets retrying
    // 3x each is what keeps the shared upstream bucket rate-limited;
    // the 30 s polling refetch is the recovery path after that.
    const code = (error.response?.data as any)?.code
    if (code === 'AUTH_UPSTREAM_UNAVAILABLE' || s === 429) return failureCount < 1
    return !s || s >= 500
  }
  return failureCount < 3
}
export const queryRetryDelay = (attempt: number) => Math.min(1000 * 2 ** attempt, 8000)

/**
 * Server-supplied title/message is only shown when it reads like human
 * copy. Raw backend text — "Internal Server Error", "/sync/issues 500",
 * stack frames, HTML, snake_case codes, over-long dumps — must never
 * reach a toast (audit 2026-12-26); the classified message replaces it.
 */
export function humanServerMessage(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > 160) return null
  if (/internal server error|request failed with status|status code \d{3}/i.test(text)) return null
  if (/^\//.test(text) || /\s\d{3}$/.test(text)) return null // "/sync/issues 500"
  if (/<[a-z][\s>]/i.test(text)) return null // HTML error page fragment
  if (/^[A-Z][A-Z0-9_]+$/.test(text)) return null // FEATURE_NOT_INCLUDED etc.
  if (/\bat\s+\S+\s*\(|\.ts:\d+|\.js:\d+|prisma|sqlstate|ECONNREFUSED/i.test(text)) return null
  return text
}
