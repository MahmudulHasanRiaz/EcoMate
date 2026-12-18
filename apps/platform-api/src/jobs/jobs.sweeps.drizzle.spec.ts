import type { PlatformTx } from '../database';
import {
  JobsSweepConflictError,
  applyPendingPlan,
  applySubscriptionTenantTransition,
  claimReminder,
  jobsSweepsEnabled,
  rollSubscriptionPeriod,
} from './jobs.sweeps.drizzle';
import {
  jobsReadsEnabled,
  midCycleCredit,
  operatorEmails,
  tlsDomains,
} from './jobs.reads.drizzle';

/**
 * Fake-tx spec for jobs.reads + jobs.sweeps (P9-A): whitelist
 * field mapping, conditional decrement, ON CONFLICT claim,
 * exact mid-cycle money, secrets never selected, flag guards
 * fail to Prisma pre-registration.
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const NOW = new Date('2026-12-17T12:00:00.000Z');

describe('jobs.sweeps transitions', () => {
  it('updates subscription then tenant with whitelisted casts', async () => {
    const { tx, calls } = fakeTx([[{ id: 's-1' }], [{ id: 't-1' }]]);
    await applySubscriptionTenantTransition(tx, {
      subscriptionId: 's-1',
      tenantId: 't-1',
      subscription: { status: 'PAST_DUE' },
      tenant: { status: 'PAST_DUE', graceEndsAt: NOW },
      now: NOW,
    });
    expect(calls[0].text).toContain('UPDATE "Subscription"');
    expect(calls[0].text).toContain('"status" = $2::"SubscriptionStatus"');
    expect(calls[1].text).toContain('UPDATE "Tenant"');
    expect(calls[1].text).toContain('"graceEndsAt" = $3::timestamp');
    expect(calls[1].params).toContain('2026-12-17T12:00:00.000');
  });

  it('vanished subscription throws (pair rolls back)', async () => {
    const { tx } = fakeTx([[]]);
    await expect(
      applySubscriptionTenantTransition(tx, {
        subscriptionId: 'gone',
        tenantId: 't-1',
        subscription: { status: 'ACTIVE' },
        tenant: { status: 'ACTIVE' },
        now: NOW,
      }),
    ).rejects.toBeInstanceOf(JobsSweepConflictError);
  });

  it('pending plan serialises the entitlements snapshot as jsonb', async () => {
    const { tx, calls } = fakeTx([[{ id: 's-1' }], [{ id: 't-1' }]]);
    await applyPendingPlan(tx, {
      subscriptionId: 's-1',
      tenantId: 't-1',
      pendingPlanVersionId: 'pv-2',
      entitlementsSnapshot: { features: ['a'], limits: {}, changedAt: 'x' },
      now: NOW,
    });
    expect(calls[0].text).toContain('"entitlementsSnapshot" = $5::jsonb');
    expect(calls[0].params[4]).toBe(
      JSON.stringify({ features: ['a'], limits: {}, changedAt: 'x' }),
    );
  });
});

describe('jobs.sweeps rolls + claims', () => {
  it('free-period decrement is conditional on a positive counter', async () => {
    const { tx, calls } = fakeTx([[{ id: 's-1' }]]);
    await rollSubscriptionPeriod(tx, {
      subscriptionId: 's-1',
      currentPeriodStart: NOW,
      currentPeriodEnd: NOW,
      decrementFreePeriods: true,
      now: NOW,
    });
    expect(calls[0].text).toContain('"freePeriodsRemaining" > 0');
    expect(calls[0].text).toContain(
      '"freePeriodsRemaining" = "freePeriodsRemaining" - 1',
    );
  });

  it('lost decrement race throws conflict', async () => {
    const { tx } = fakeTx([[]]);
    await expect(
      rollSubscriptionPeriod(tx, {
        subscriptionId: 's-1',
        currentPeriodStart: NOW,
        currentPeriodEnd: NOW,
        decrementFreePeriods: true,
        now: NOW,
      }),
    ).rejects.toBeInstanceOf(JobsSweepConflictError);
  });

  it('reminder claim is ON CONFLICT DO NOTHING, false when claimed', async () => {
    const first = fakeTx([[{ id: 'r-1' }]]);
    await expect(
      claimReminder(first.tx, {
        tenantId: 't-1',
        kind: 'OVERDUE',
        referenceId: 'inv-1',
        now: NOW,
      }),
    ).resolves.toBe(true);
    expect(first.calls[0].text).toContain(
      'ON CONFLICT ("tenantId", kind, "referenceId") DO NOTHING',
    );
    const second = fakeTx([[]]);
    await expect(
      claimReminder(second.tx, {
        tenantId: 't-1',
        kind: 'OVERDUE',
        referenceId: 'inv-1',
        now: NOW,
      }),
    ).resolves.toBe(false);
  });
});

describe('jobs.reads money + secrets', () => {
  it('mid-cycle credit sums exact text, rounds once HALF_UP', async () => {
    const { tx, calls } = fakeTx([
      [{ subtotal: '2.135' }, { subtotal: '0.005' }],
    ]);
    // Exact 2.140 -> 2.14 (float sum of the same texts can drift).
    await expect(midCycleCredit(tx, 's-1', NOW)).resolves.toBe(2.14);
    expect(calls[0].text).toContain('metadata @> $6::jsonb');
  });

  it('operator + TLS scans never select secrets', async () => {
    const ops = fakeTx([[{ email: 'op@example.com' }]]);
    await operatorEmails(ops.tx);
    expect(ops.calls[0].text).not.toContain('passwordHash');
    expect(ops.calls[0].text).not.toContain('mfa');
    const tls = fakeTx([[]]);
    await tlsDomains(tls.tx);
    expect(tls.calls[0].text).not.toContain('verificationToken');
  });
});

describe('jobs flag guards', () => {
  it('fail to Prisma without deps or registration', () => {
    expect(jobsReadsEnabled({})).toBe(false);
    expect(jobsSweepsEnabled({})).toBe(false);
    const deps = {
      platformDb: {} as never,
      closureFlags: {
        snapshot: () => [{ key: 'jobs.writes' }],
        isEnabled: () => true,
      } as never,
    };
    expect(jobsReadsEnabled(deps)).toBe(false);
    expect(jobsSweepsEnabled(deps)).toBe(false);
  });
});
