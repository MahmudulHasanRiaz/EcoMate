import { describe, expect, it } from 'vitest';
import {
  activityLabel,
  actorLabel,
  derivedTenantState,
  isCompTenant,
  planNameByVersionId,
  slugProblem,
  sortTenants,
  tenantPlanName,
  tlsSummary,
  validateTenantCreate,
  tenantStatusAction,
  bulkStatusTargets,
} from './tenant-logic';
import type { Plan, Tenant } from '../types';

const NOW = new Date('2026-12-26T00:00:00Z').getTime();

function tenant(overrides: Partial<Tenant> = {}): Tenant {
  return {
    id: 't1',
    slug: 'canary',
    name: 'Canary',
    status: 'ACTIVE',
    ownerEmail: 'owner@example.com',
    createdAt: '2026-11-01T00:00:00Z',
    ...overrides,
  } as Tenant;
}

describe('derivedTenantState', () => {
  it('flags a TRIAL tenant whose trial end already passed (audit tenant)', () => {
    const state = derivedTenantState(
      tenant({ status: 'TRIAL', trialEndsAt: '2026-12-11T00:00:00Z' }),
      NOW,
    );
    expect(state.kind).toBe('trial-expired');
    expect(state.since).toBe('2026-12-11T00:00:00Z');
  });

  it('flags ACTIVE past the next-bill / period-end date', () => {
    const state = derivedTenantState(
      tenant({
        status: 'ACTIVE',
        subscription: {
          status: 'ACTIVE',
          currentPeriodEnd: '2026-12-11T00:00:00Z',
        } as Tenant['subscription'],
      }),
      NOW,
    );
    expect(state.kind).toBe('period-ended');
  });

  it('suspended wins over past dates and says so', () => {
    const state = derivedTenantState(
      tenant({ status: 'SUSPENDED', trialEndsAt: '2026-12-11T00:00:00Z' }),
      NOW,
    );
    expect(state.kind).toBe('suspended');
    expect(state.detail).toContain('trial end date has also passed');
  });

  it('a running trial is not expired by an old period end', () => {
    const state = derivedTenantState(
      tenant({
        status: 'TRIAL',
        trialEndsAt: '2027-01-10T00:00:00Z',
        currentPeriodEnd: '2026-12-11T00:00:00Z',
      }),
      NOW,
    );
    expect(state.kind).toBeNull();
  });

  it('healthy active tenant derives nothing', () => {
    expect(
      derivedTenantState(
        tenant({ currentPeriodEnd: '2027-01-26T00:00:00Z' }),
        NOW,
      ).kind,
    ).toBeNull();
  });

  it('cancelled subscription is terminal even with a future period end', () => {
    const state = derivedTenantState(
      tenant({
        subscription: {
          status: 'CANCELLED',
          currentPeriodEnd: '2027-01-26T00:00:00Z',
        } as Tenant['subscription'],
      }),
      NOW,
    );
    expect(state.kind).toBe('cancelled');
  });
});

describe('plan-name join', () => {
  const plans = [
    {
      id: 'p1',
      name: 'Trial plan',
      versions: [{ id: 'v1' }, { id: 'v2' }],
      currentVersion: { id: 'v2' },
    },
  ] as unknown as Plan[];

  it('resolves the plan name by version id when the row join is missing', () => {
    const names = planNameByVersionId(plans);
    // Filtered list rows arrive without planVersion.plan — the audit
    // degradation "Trial plan" → "v1". The catalogue join must hold.
    const row = tenant({
      subscription: {
        planVersionId: 'v1',
        planVersion: { id: 'v1', version: 1 },
      } as Tenant['subscription'],
    });
    expect(tenantPlanName(row, names)).toBe('Trial plan');
  });

  it('falls back to the joined plan name, then null', () => {
    const names = planNameByVersionId(plans);
    const joined = tenant({
      planVersion: {
        id: 'vx',
        version: 3,
        plan: { id: 'px', name: 'Growth', slug: 'growth' },
      } as Tenant['planVersion'],
    });
    expect(tenantPlanName(joined, names)).toBe('Growth');
    expect(tenantPlanName(tenant(), names)).toBeNull();
  });
});

describe('sortTenants', () => {
  const names = new Map([['v1', 'Trial plan'], ['v2', 'Growth']]);
  const rows = [
    tenant({ id: 'a', name: 'Beta', trialEndsAt: null, createdAt: '2026-12-01T00:00:00Z' }),
    tenant({
      id: 'b', name: 'Alpha', trialEndsAt: '2027-01-01T00:00:00Z',
      createdAt: '2026-11-01T00:00:00Z',
      subscription: { planVersionId: 'v2' } as Tenant['subscription'],
    }),
    tenant({
      id: 'c', name: 'Gamma', trialEndsAt: '2026-12-20T00:00:00Z',
      createdAt: '2026-12-10T00:00:00Z',
      subscription: { planVersionId: 'v1' } as Tenant['subscription'],
    }),
  ];

  it('sorts by name both ways without mutating the input', () => {
    expect(sortTenants(rows, 'name', 'asc', names).map((t) => t.id)).toEqual(['b', 'a', 'c']);
    expect(sortTenants(rows, 'name', 'desc', names).map((t) => t.id)).toEqual(['c', 'a', 'b']);
    expect(rows.map((t) => t.id)).toEqual(['a', 'b', 'c']);
  });

  it('sorts by joined plan name; no-plan rows sink last', () => {
    expect(sortTenants(rows, 'plan', 'asc', names).map((t) => t.id)).toEqual(['b', 'c', 'a']);
  });

  it('missing trial dates sink last in both directions', () => {
    expect(sortTenants(rows, 'trialEndsAt', 'asc', names).map((t) => t.id)).toEqual(['c', 'b', 'a']);
    expect(sortTenants(rows, 'trialEndsAt', 'desc', names).map((t) => t.id)).toEqual(['b', 'c', 'a']);
  });

  it('sorts by created date', () => {
    expect(sortTenants(rows, 'createdAt', 'desc', names).map((t) => t.id)).toEqual(['c', 'a', 'b']);
  });
});

describe('tlsSummary — one consistent state', () => {
  it('never-probed NULL is not-checked warning, never not-issued danger', () => {
    const summary = tlsSummary([{ host: 'demo.faah.net', tlsStatus: null }]);
    expect(summary.label).toBe('TLS not checked 0/1');
    expect(summary.tone).toBe('warning');
    expect(summary.issues).toBe(0);
    expect(summary.healthy).toBe(0);
    const failed = tlsSummary([{ host: 'a', tlsStatus: 'FAILED' }]);
    expect(failed.label).toBe('TLS failed 0/1');
    expect(failed.tone).toBe('danger');
    expect(failed.issues).toBe(1);
  });

  it('all healthy, issuing-only, and empty', () => {
    expect(tlsSummary([{ host: 'a', tlsStatus: 'ACTIVE' }]).label).toBe('TLS healthy 1/1');
    const issuing = tlsSummary([
      { host: 'a', tlsStatus: 'ACTIVE' },
      { host: 'b', tlsStatus: 'PENDING' },
    ]);
    expect(issuing.label).toBe('TLS issuing 1/2');
    expect(issuing.tone).toBe('warning');
    expect(tlsSummary([]).label).toBe('No domains');
  });
});

describe('isCompTenant — non-expiring comp state', () => {
  it('ACTIVE with no trial/period end anywhere is comp', () => {
    expect(isCompTenant({
      status: 'ACTIVE', trialEndsAt: null, currentPeriodEnd: null,
      subscription: { status: 'ACTIVE', trialEndsAt: null, currentPeriodEnd: null },
    })).toBe(true);
  });
  it('paid, trial, and cancelled tenants are never comp', () => {
    expect(isCompTenant({
      status: 'ACTIVE', trialEndsAt: null, currentPeriodEnd: '2027-02-01',
      subscription: { status: 'ACTIVE', trialEndsAt: null, currentPeriodEnd: '2027-02-01' },
    })).toBe(false);
    expect(isCompTenant({
      status: 'TRIAL', trialEndsAt: '2027-02-01', currentPeriodEnd: '2027-02-01',
      subscription: { status: 'TRIAL', trialEndsAt: '2027-02-01', currentPeriodEnd: '2027-02-01' },
    })).toBe(false);
    expect(isCompTenant({ status: 'ACTIVE' })).toBe(false);
  });
  it('comp tenant derives no expired state', () => {
    const state = derivedTenantState({
      status: 'ACTIVE', trialEndsAt: null, currentPeriodEnd: null,
      subscription: { status: 'ACTIVE', trialEndsAt: null, currentPeriodEnd: null },
    }, NOW);
    expect(state.kind).toBeNull();
  });
});

describe('activity labels', () => {
  it('humanises dotted and screaming keys, never shows the raw key', () => {
    expect(activityLabel('tenants.suspend')).toBe('Tenant suspended');
    expect(activityLabel('TENANT_SUSPENDED')).toBe('Tenant suspended');
    expect(activityLabel('addOn.confirm')).toBe('Add On confirmed');
    expect(activityLabel('users.create')).toBe('User created');
    expect(activityLabel('sms.topup')).toBe('SMS Topup');
  });

  it('actor: name, then email, then short operator chip', () => {
    expect(actorLabel({ actor: { name: 'Boss', email: 'b@x.com' } })).toBe('Boss');
    expect(actorLabel({ actor: { email: 'b@x.com' } })).toBe('b@x.com');
    expect(
      actorLabel({ actorId: '123e4567-e89b-12d3-a456-426614174000', actorType: 'PLATFORM' }),
    ).toBe('Operator 123e4567');
    expect(actorLabel({ actorType: 'SYSTEM' })).toBe('System');
  });
});

describe('new-tenant validation', () => {
  it('slug format rules', () => {
    expect(slugProblem('acme-store')).toBeNull();
    expect(slugProblem('ab')).toContain('at least 3');
    expect(slugProblem('-acme')).toContain('lowercase');
    expect(slugProblem('')).toContain('required');
  });

  it('collects every inline error at once', () => {
    const errors = validateTenantCreate({
      name: 'A',
      slug: 'x',
      ownerEmail: 'nope',
      ownerPhone: 'abc',
      ownerPassword: 'short',
      planVersionId: '',
      trialDays: '0',
    });
    expect(Object.keys(errors).sort()).toEqual([
      'name', 'ownerEmail', 'ownerPassword', 'ownerPhone',
      'planVersionId', 'slug', 'trialDays',
    ]);
  });

  it('existing account needs no new password', () => {
    expect(
      validateTenantCreate({
        name: 'Acme',
        slug: 'acme',
        ownerEmail: 'owner@acme.com',
        ownerPhone: '',
        ownerPassword: '',
        ownerExistingAccount: true,
        planVersionId: 'v1',
        trialDays: '',
      }),
    ).toEqual({});
  });

  it('valid values pass', () => {
    expect(
      validateTenantCreate({
        name: 'Acme',
        slug: 'acme',
        ownerEmail: 'owner@acme.com',
        ownerPhone: '',
        ownerPassword: 'long-enough',
        planVersionId: 'v1',
        trialDays: '',
      }),
    ).toEqual({});
  });
});

describe('tenant row/bulk status actions (Lane D)', () => {
  it('suspend/reactivate by status; terminal states have no action', () => {
    expect(tenantStatusAction('ACTIVE')).toBe('suspend');
    expect(tenantStatusAction('TRIAL')).toBe('suspend');
    expect(tenantStatusAction('SUSPENDED')).toBe('reactivate');
    for (const s of ['DELETED', 'PROVISIONING', 'CANCELLED', '']) {
      expect(tenantStatusAction(s)).toBeNull();
    }
    const rows = [
      { id: '1', status: 'ACTIVE' }, { id: '2', status: 'SUSPENDED' },
      { id: '3', status: 'DELETED' }, { id: '4', status: 'ACTIVE' },
    ];
    expect(bulkStatusTargets(rows, ['1', '2', '3'], 'suspend').map((t) => t.id)).toEqual(['1']);
    expect(bulkStatusTargets(rows, [], 'suspend')).toEqual([]);
    expect(bulkStatusTargets(rows, ['2'], 'reactivate').map((t) => t.id)).toEqual(['2']);
  });
});
