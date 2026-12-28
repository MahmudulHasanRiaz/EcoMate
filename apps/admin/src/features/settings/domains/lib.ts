export interface DnsRecord {
  name: string
  value: string
}

export interface DnsRecordInstruction extends DnsRecord {
  type: 'CNAME' | 'A' | 'AAAA' | 'TXT'
}

export interface DnsInstructions {
  mode?: 'apex' | 'cname'
  records?: DnsRecordInstruction[]
  cname: DnsRecord | null
  a?: DnsRecord[]
  aaaa?: DnsRecord[]
  txt: DnsRecord
  edgeConfigured?: boolean
}

export type DomainPurpose = 'MAIN' | 'REDIRECT' | 'STANDARD'

export type TenantDomainType = 'SUBDOMAIN' | 'CUSTOM'

export type TenantDomainStatus =
  | 'PENDING'
  | 'VERIFIED'
  | 'ACTIVE'
  | 'FAILED'
  | 'DISABLED'

export interface TenantDomain {
  id: string
  host: string
  type: TenantDomainType
  isPrimary: boolean
  role?: 'STANDARD' | 'REDIRECT'
  isApex?: boolean
  redirectToHost?: string | null
  status: TenantDomainStatus
  tlsStatus: string | null
  verifiedAt: string | null
  lastCheckedAt: string | null
  createdAt: string
  /** Owning EcoMate Website (Phase 5); null/absent = legacy tenant-level. */
  websiteId?: string | null
  websiteRole?: 'PRIMARY' | 'ALIAS' | 'SUBDOMAIN_FALLBACK' | null
  /** DNS setup instructions, only while a custom domain needs setup. */
  dns: DnsInstructions | null
}

export interface AddDomainResult {
  domain: TenantDomain
  dns: DnsInstructions | null
}

export type DnsCheckResultClass = 'found' | 'not-found' | 'resolver-error'

export interface RecheckResult {
  verified: boolean
  domain: TenantDomain
  checks: {
    txt: {
      ok: boolean
      /** present on newer API responses: found | not-found | resolver-error */
      result?: DnsCheckResultClass
      source?: string
    }
    traffic?: {
      ok: boolean
      via: 'cname' | 'a' | 'aaaa' | 'http-probe' | null
      expected: string[]
      found: string[]
      result?: DnsCheckResultClass
      source?: string
    }
    cname: {
      ok: boolean
      expected: string
      found: string[]
      result?: DnsCheckResultClass
      source?: string
    }
  }
  dns: DnsInstructions | null
}

export const CUSTOM_DOMAIN_FEATURE = 'custom_domain'

/**
 * Safe add-domain default: the first custom host becomes main after
 * verification, but once a verified custom main exists a new host must
 * not steal main merely because the tenant left the selector untouched.
 * Redirect remains an explicit choice.
 */
export function defaultDomainPurpose(
  domains: readonly TenantDomain[],
): DomainPurpose {
  return domains.some(
    (domain) =>
      domain.type === 'CUSTOM' &&
      domain.isPrimary &&
      (domain.status === 'VERIFIED' || domain.status === 'ACTIVE'),
  )
    ? 'STANDARD'
    : 'MAIN'
}

export const LOCKED_MESSAGE =
  'Custom domains are not included in your current plan.'

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9.-]{1,251}[a-z0-9])$/

/**
 * Normalize what the tenant typed into a bare hostname: strip a
 * pasted scheme/path/port/trailing dot and lowercase it. Mirrors the
 * platform's normaliseHost so the UI and the API agree.
 */
export function normalizeHostnameInput(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '')
}

export function isValidHostname(host: string): boolean {
  // Stricter than the API regex on purpose: a custom domain needs a
  // DNS zone, so a dotless label can never verify. The API still has
  // the final say — this just fails fast with a friendly message.
  return HOSTNAME_RE.test(host) && host.includes('.')
}

export function domainStatusMeta(status: TenantDomainStatus): {
  label: string
  variant: 'success' | 'warning' | 'danger' | 'secondary'
} {
  switch (status) {
    case 'VERIFIED':
    case 'ACTIVE':
      return { label: 'Verified', variant: 'success' }
    case 'PENDING':
      return { label: 'Pending verification', variant: 'warning' }
    case 'FAILED':
      return { label: 'Verification failed', variant: 'danger' }
    case 'DISABLED':
      return { label: 'Disabled', variant: 'secondary' }
    default:
      return { label: status, variant: 'secondary' }
  }
}

/**
 * Plain-language summary of a recheck, for the toast + inline result.
 * Honest states: a lookup problem on our side and a wrong value are
 * different from "not published yet" — they must never be presented as
 * the same flat "not found".
 */
export function recheckSummary(result: RecheckResult): string {
  if (result.verified) {
    return result.domain.role === 'REDIRECT'
      ? `Domain verified — it now redirects to ${result.domain.redirectToHost ?? 'your main domain'}.`
      : 'Domain verified — your store is now live on this domain.'
  }
  const traffic = result.checks.traffic ?? result.checks.cname
  const lookupProblem =
    result.checks.txt.result === 'resolver-error' ||
    traffic.result === 'resolver-error'
  if (lookupProblem) {
    return 'DNS lookup had a problem on our side — EcoMate keeps rechecking automatically. Your records do not need a change right now; try again in a few minutes.'
  }
  const wrong: string[] = []
  // 'found' but !ok means the record EXISTS with the wrong value — a
  // hard mismatch, not a waiting state.
  if (!result.checks.txt.ok && result.checks.txt.result === 'found') {
    wrong.push('TXT record has the wrong value')
  }
  if (!traffic.ok && traffic.found.length > 0) {
    wrong.push('traffic record points to the wrong target')
  }
  if (wrong.length > 0) {
    return `${wrong.join(' and ')} — compare it with the values below and fix the record at your DNS provider.`
  }
  const missing: string[] = []
  if (!result.checks.txt.ok) missing.push('TXT record')
  if (!traffic.ok) missing.push('traffic record')
  if (missing.length === 0) {
    return 'Verification is still pending.'
  }
  return `${missing.join(' and ')} not seen yet — EcoMate keeps rechecking automatically. Double-check the records at your DNS provider; new records can take a few minutes to appear.`
}

export function errorMessage(err: unknown, fallback: string): string {
  const axiosErr = err as {
    response?: { data?: { message?: string | string[] } }
  }
  const message = axiosErr?.response?.data?.message
  if (typeof message === 'string' && message) return message
  if (Array.isArray(message) && message.length > 0) return message.join(', ')
  return fallback
}

export function isForbiddenError(err: unknown): boolean {
  const axiosErr = err as { response?: { status?: number } }
  return axiosErr?.response?.status === 403
}

/**
 * Domains belonging to one EcoMate Website. Legacy unassigned
 * rows belong to the default website (Phase 1 backfill assigns
 * them there; a null here is a pre-backfill row, never another
 * website's domain).
 */
export function domainsForWebsite(
  domains: readonly TenantDomain[],
  websiteId: string,
  isDefaultWebsite: boolean,
): TenantDomain[] {
  return domains.filter(
    (d) => d.websiteId === websiteId || (isDefaultWebsite && !d.websiteId),
  )
}

/** Add-domain default inside one EcoMate Website: MAIN until
 *  that website has a verified PRIMARY domain. */
export function defaultWebsiteDomainPurpose(
  domains: readonly TenantDomain[],
): DomainPurpose {
  return domains.some(
    (d) =>
      d.websiteRole === 'PRIMARY' &&
      (d.status === 'VERIFIED' || d.status === 'ACTIVE'),
  )
    ? 'STANDARD'
    : 'MAIN'
}
