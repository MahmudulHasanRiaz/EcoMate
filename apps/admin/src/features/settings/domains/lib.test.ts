import { describe, expect, it } from 'vitest'
import {
  defaultDomainPurpose,
  defaultWebsiteDomainPurpose,
  domainsForWebsite,
  domainStatusMeta,
  errorMessage,
  isForbiddenError,
  isValidHostname,
  normalizeHostnameInput,
  recheckSummary,
  type RecheckResult,
  type TenantDomain,
} from './lib'

describe('normalizeHostnameInput', () => {
  it('strips scheme, path, port and trailing dot, and lowercases', () => {
    expect(normalizeHostnameInput('https://Shop.Example.com/')).toBe(
      'shop.example.com',
    )
    expect(normalizeHostnameInput('  shop.example.com:443/path  ')).toBe(
      'shop.example.com',
    )
    expect(normalizeHostnameInput('shop.example.com.')).toBe('shop.example.com')
    expect(normalizeHostnameInput('shop.example.com')).toBe('shop.example.com')
  })
})

describe('isValidHostname', () => {
  it('accepts normal hostnames', () => {
    expect(isValidHostname('shop.example.com')).toBe(true)
    expect(isValidHostname('a.bd')).toBe(true)
    expect(isValidHostname('my-shop123.example-store.com.bd')).toBe(true)
  })

  it('rejects schemes, spaces, uppercase and bad edges', () => {
    expect(isValidHostname('https://shop.example.com')).toBe(false)
    expect(isValidHostname('shop example.com')).toBe(false)
    expect(isValidHostname('Shop.Example.com')).toBe(false)
    expect(isValidHostname('-shop.example.com')).toBe(false)
    expect(isValidHostname('shop.example.com-')).toBe(false)
    expect(isValidHostname('shop')).toBe(false)
    expect(isValidHostname('')).toBe(false)
  })
})

describe('defaultDomainPurpose', () => {
  const domain = (overrides: Record<string, unknown> = {}) => ({
    id: 'd1',
    host: 'www.example.com',
    type: 'CUSTOM' as const,
    isPrimary: true,
    status: 'VERIFIED' as const,
    tlsStatus: null,
    verifiedAt: null,
    lastCheckedAt: null,
    createdAt: '2026-12-06T00:00:00.000Z',
    dns: null,
    ...overrides,
  })

  it('defaults the first custom domain to main', () => {
    expect(defaultDomainPurpose([])).toBe('MAIN')
    expect(
      defaultDomainPurpose([
        domain({ type: 'SUBDOMAIN', host: 'store.example.net' }),
      ]),
    ).toBe('MAIN')
  })

  it('does not let a later host steal an existing verified custom main', () => {
    expect(defaultDomainPurpose([domain()])).toBe('STANDARD')
    expect(defaultDomainPurpose([domain({ status: 'ACTIVE' })])).toBe(
      'STANDARD',
    )
  })
})

describe('domainStatusMeta', () => {
  it('maps every status to a label and a badge variant', () => {
    expect(domainStatusMeta('VERIFIED')).toEqual({
      label: 'Verified',
      variant: 'success',
    })
    expect(domainStatusMeta('ACTIVE')).toEqual({
      label: 'Verified',
      variant: 'success',
    })
    expect(domainStatusMeta('PENDING')).toEqual({
      label: 'Pending verification',
      variant: 'warning',
    })
    expect(domainStatusMeta('FAILED')).toEqual({
      label: 'Verification failed',
      variant: 'danger',
    })
    expect(domainStatusMeta('DISABLED')).toEqual({
      label: 'Disabled',
      variant: 'secondary',
    })
  })
})

function recheck(
  overrides: Partial<RecheckResult> = {},
): RecheckResult {
  return {
    verified: false,
    domain: {
      id: 'd1',
      host: 'shop.example.com',
      type: 'CUSTOM',
      isPrimary: false,
      status: 'PENDING',
      tlsStatus: null,
      verifiedAt: null,
      lastCheckedAt: null,
      createdAt: '2026-11-18T00:00:00.000Z',
      dns: null,
    },
    checks: {
      txt: { ok: false },
      cname: { ok: false, expected: 'cname.ecomate.bd', found: [] },
    },
    dns: null,
    ...overrides,
  }
}

describe('recheckSummary', () => {
  it('celebrates a verified domain', () => {
    expect(recheckSummary(recheck({ verified: true }))).toContain(
      'Domain verified',
    )
  })

  it('verified redirect names its main host', () => {
    const result = recheck({ verified: true });
    result.domain.role = 'REDIRECT';
    result.domain.redirectToHost = 'www.example.com';
    expect(recheckSummary(result)).toContain('redirects to www.example.com');
  });

  it('names the missing records', () => {
    expect(recheckSummary(recheck())).toContain('TXT record and traffic record')
    expect(
      recheckSummary(
        recheck({
          checks: {
            txt: { ok: true },
            cname: { ok: false, expected: 'cname.ecomate.bd', found: [] },
          },
        }),
      ),
    ).toContain('traffic record')
    expect(
      recheckSummary(
        recheck({
          checks: {
            txt: { ok: false },
            cname: { ok: true, expected: 'cname.ecomate.bd', found: ['cname.ecomate.bd.'] },
          },
        }),
      ),
    ).toContain('TXT record')
  })

  it('missing records read as a waiting state, not a failure', () => {
    const summary = recheckSummary(recheck())
    expect(summary).toContain('not seen yet')
    expect(summary).toContain('keeps rechecking automatically')
  })

  it('resolver errors read as a retryable lookup problem, never a record problem', () => {
    const summary = recheckSummary(
      recheck({
        checks: {
          txt: { ok: false, result: 'resolver-error' },
          cname: { ok: false, expected: 'cname.ecomate.bd', found: [] },
        },
      }),
    )
    expect(summary).toContain('lookup had a problem on our side')
    expect(summary).toContain('do not need a change right now')
  })

  it('a wrong traffic target is a hard mismatch, not "not found"', () => {
    const summary = recheckSummary(
      recheck({
        checks: {
          txt: { ok: true },
          cname: {
            ok: false,
            expected: 'cname.ecomate.bd',
            found: ['wrong.example.net'],
            result: 'found',
          },
        },
      }),
    )
    expect(summary).toContain('traffic record points to the wrong target')
  })

  it('a wrong TXT value is a hard mismatch, not "not found"', () => {
    const summary = recheckSummary(
      recheck({
        checks: {
          txt: { ok: false, result: 'found' },
          cname: { ok: true, expected: 'cname.ecomate.bd', found: ['cname.ecomate.bd.'] },
        },
      }),
    )
    expect(summary).toContain('TXT record has the wrong value')
  })
})

describe('errorMessage', () => {
  it('prefers the server message, string or array', () => {
    expect(
      errorMessage(
        { response: { data: { message: 'Domain is already assigned' } } },
        'fallback',
      ),
    ).toBe('Domain is already assigned')
    expect(
      errorMessage(
        { response: { data: { message: ['a', 'b'] } } },
        'fallback',
      ),
    ).toBe('a, b')
    expect(errorMessage(new Error('boom'), 'fallback')).toBe('fallback')
    expect(errorMessage({}, 'fallback')).toBe('fallback')
  })
})

describe('isForbiddenError', () => {
  it('detects 403s only', () => {
    expect(isForbiddenError({ response: { status: 403 } })).toBe(true)
    expect(isForbiddenError({ response: { status: 409 } })).toBe(false)
    expect(isForbiddenError(new Error('x'))).toBe(false)
  })
})

describe('per-EcoMate-Website domains (Phase 5 gap)', () => {
  const d = (over: Partial<TenantDomain>): TenantDomain => ({
    id: 'x', host: 'x.example.com', type: 'CUSTOM', isPrimary: false,
    status: 'ACTIVE', tlsStatus: null, verifiedAt: null,
    lastCheckedAt: null, createdAt: '2026-12-28T00:00:00.000Z', dns: null,
    ...over,
  })
  const rows = [
    d({ id: 'a', websiteId: 'w-a', websiteRole: 'PRIMARY' }),
    d({ id: 'b', websiteId: 'w-b', websiteRole: 'PRIMARY' }),
    d({ id: 'legacy', websiteId: null }),
  ]

  it('scopes the list to one website; legacy rows belong to default', () => {
    expect(domainsForWebsite(rows, 'w-b', false).map((r) => r.id)).toEqual(['b'])
    expect(domainsForWebsite(rows, 'w-a', true).map((r) => r.id)).toEqual([
      'a',
      'legacy',
    ])
  })

  it('defaults MAIN until the website has a verified PRIMARY', () => {
    expect(defaultWebsiteDomainPurpose([])).toBe('MAIN')
    expect(
      defaultWebsiteDomainPurpose([
        d({ websiteRole: 'PRIMARY', status: 'PENDING' }),
      ]),
    ).toBe('MAIN')
    expect(defaultWebsiteDomainPurpose([rows[1]])).toBe('STANDARD')
  })
})
