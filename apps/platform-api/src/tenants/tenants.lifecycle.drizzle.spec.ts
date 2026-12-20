import type { PlatformTx } from '../database';
import {
  tenantsLifecycleEnabled,
  updateTenantStatusAuditDescriptor,
  updateTenantStatusRow,
} from './tenants.lifecycle.drizzle';

/**
 * Fake-tx spec for the P10-D tenants.lifecycle Tx form: flag
 * guard fail-to-Prisma until coordinator registration, branch
 * table parity (subscription follow rules), audit descriptor
 * shape. Real-DB proof: platform-p10d golden spec.
 */

const TENANT_ROW = {
  id: 'tenant-1',
  slug: 'acme',
  name: 'Acme',
  status: 'SUSPENDED',
  isSystem: false,
  ownerEmail: 'a@acme.test',
  ownerPhone: null,
  mediaRetentionDays: null,
  planVersionId: 'pv-1',
  trialEndsAt: null,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  graceEndsAt: null,
  suspendedAt: '2026-12-17 12:00:00.000',
  deletedAt: null,
  createdAt: '2026-12-01 00:00:00.000',
  updatedAt: '2026-12-17 12:00:00.000',
};

function fakeTx(subStatus: string | null) {
  const calls: Array<{ text: string; params: unknown[] }> = [];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      if (text.includes('FROM "Tenant" WHERE id')) {
        return [{ id: 'tenant-1', status: 'ACTIVE' }];
      }
      if (text.includes('SELECT') && text.includes('FROM "Tenant" t')) {
        return [{ ...TENANT_ROW, status: 'ACTIVE' }];
      }
      if (text.startsWith('UPDATE "Tenant"')) return [TENANT_ROW];
      if (text.includes('FROM "Subscription"') && text.includes('FOR UPDATE')) {
        return subStatus ? [{ id: 'sub-1', status: subStatus }] : [];
      }
      if (text.includes('FROM "Subscription" s')) {
        return [
          {
            id: 'sub-1',
            tenantId: 'tenant-1',
            planVersionId: 'pv-1',
            status: subStatus,
            cancelAtPeriodEnd: false,
            pendingPlanVersionId: null,
            entitlementsSnapshot: {},
            freePeriodsRemaining: 0,
            startedAt: '2026-12-01 00:00:00.000',
            currentPeriodStart: '2026-12-01 00:00:00.000',
            currentPeriodEnd: '2027-01-01 00:00:00.000',
            trialEndsAt: null,
            canceledAt: null,
            endedAt: null,
            pendingPlanEffectiveAt: null,
            createdAt: '2026-12-01 00:00:00.000',
            updatedAt: '2026-12-01 00:00:00.000',
          },
        ];
      }
      return [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

describe('tenantsLifecycleEnabled guard (Drizzle-only)', () => {
  it('false without platformDb, true when wired (no closure flag)', () => {
    expect(tenantsLifecycleEnabled({})).toBe(false);
    expect(
      tenantsLifecycleEnabled({ platformDb: {} as never }),
    ).toBe(true);
  });
});

describe('updateTenantStatusRow branch table', () => {
  it('SUSPENDED follows unless subscription CANCELLED', async () => {
    const { tx, calls } = fakeTx('CANCELLED');
    const result = await updateTenantStatusRow(tx, 'tenant-1', {
      status: 'SUSPENDED',
      reason: 'Grace period ended',
      now: new Date('2026-12-17T12:00:00.000Z'),
    });
    expect(result.subscriptionStatus).toBe('CANCELLED');
    expect(
      calls.some((c) => c.text.startsWith('UPDATE "Subscription"')),
    ).toBe(false);
    expect(updateTenantStatusAuditDescriptor(result)).toMatchObject({
      action: 'tenant.status.update',
      before: { status: 'ACTIVE' },
      after: { status: 'SUSPENDED', reason: 'Grace period ended' },
    });
  });

  it('PAST_DUE only from ACTIVE subscription', async () => {
    const { tx, calls } = fakeTx('TRIAL');
    const result = await updateTenantStatusRow(tx, 'tenant-1', {
      status: 'PAST_DUE',
    });
    expect(result.subscriptionStatus).toBe('TRIAL');
    expect(
      calls.some((c) => c.text.startsWith('UPDATE "Subscription"')),
    ).toBe(false);
  });

  it('no subscription: tenant-only transition', async () => {
    const { tx } = fakeTx(null);
    const result = await updateTenantStatusRow(tx, 'tenant-1', {
      status: 'SUSPENDED',
    });
    expect(result.subscriptionStatus).toBeNull();
    expect(result.slug).toBe('acme');
  });
});
