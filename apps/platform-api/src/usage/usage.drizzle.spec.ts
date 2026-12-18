import type { PlatformTx } from '../database';
import { Prisma } from '../generated/prisma/client';
import {
  usageDailyWindow,
  usageLatestSnapshots,
  usageOverviewTenants,
  usageTenantById,
} from './usage.drizzle';

/**
 * Fake-tx spec for usage.reads (P3-B): exact tenant/plan/
 * override shapes, Decimal byte-identity, @db.Date UTC-midnight
 * mapping, UTC-day window bound, DISTINCT ON latest snapshots.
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

const RAW_TENANT: Record<string, unknown> = {
  id: 't1',
  slug: 'acme',
  name: 'Acme',
  status: 'ACTIVE',
  pv_id: 'pv1',
  pv_limits: '{"orders_per_month":100}',
  pv_planName: 'Growth',
  sub_id: 's1',
  spv_id: 'pv2',
  spv_limits: { orders_per_month: 200 },
  spv_planName: 'Scale',
};

describe('usage.drizzle (usage.reads)', () => {
  it('tenant shape: subscription planVersion + overrides key-ordered', async () => {
    const { tx, calls } = fakeTx([
      [RAW_TENANT],
      [
        {
          tenantId: 't1',
          key: 'orders_per_month',
          value: 500,
          note: null,
          updatedAt: '2026-12-01 00:00:00.000',
        },
      ],
    ]);
    const tenant = await usageTenantById(tx, 't1');
    expect(tenant?.planVersion).toEqual({
      limits: { orders_per_month: 100 },
      plan: { name: 'Growth' },
    });
    expect(tenant?.subscription?.planVersion?.plan).toEqual({
      name: 'Scale',
    });
    expect(tenant?.limitOverrides[0].updatedAt.toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
    expect(calls[1].text).toContain('ORDER BY "tenantId" ASC, key ASC');
  });

  it('tenant absent -> null, no override query', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(usageTenantById(tx, 'x')).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('daily window: Decimal exact, date UTC midnight, UTC-day bound', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          metric: 'storage_gb_months',
          value: '2.7500',
          date: '2026-12-16',
          updatedAt: '2026-12-16 18:00:00.000',
        },
      ],
    ]);
    const rows = await usageDailyWindow(
      tx,
      't1',
      new Date('2026-11-17T20:30:00.000Z'),
    );
    expect(rows[0].value).toBeInstanceOf(Prisma.Decimal);
    expect(rows[0].value.toString()).toBe('2.75');
    expect(rows[0].date.toISOString()).toBe('2026-12-16T00:00:00.000Z');
    expect(calls[0].params).toEqual(['t1', '2026-11-17']);
    expect(calls[0].text).toContain('date >= $2::date');
  });

  it('overview tenants exclude DELETED + system, name/id order', async () => {
    const { tx, calls } = fakeTx([[RAW_TENANT], []]);
    const tenants = await usageOverviewTenants(tx);
    expect(tenants).toHaveLength(1);
    expect(calls[0].text).toContain("t.status <> 'DELETED'");
    expect(calls[0].text).toContain('t."isSystem" = false');
    expect(calls[0].text).toContain('ORDER BY t.name ASC, t.id ASC');
  });

  it('latest snapshots bind ids/metrics as placeholders', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          tenantId: 't1',
          metric: 'orders_per_month',
          value: '42.0000',
          date: '2026-12-16',
          lastCollectedAt: '2026-12-16 18:00:00.000',
        },
      ],
    ]);
    const rows = await usageLatestSnapshots(
      tx,
      ['t1'],
      ['orders_per_month', 'swu'],
      new Date('2026-11-17T00:00:00.000Z'),
    );
    expect(rows[0].value.toString()).toBe('42');
    expect(calls[0].text).toContain('DISTINCT ON');
    expect(calls[0].params).toEqual([
      't1',
      '2026-11-17',
      'orders_per_month',
      'swu',
    ]);
  });

  it('latest snapshots with no tenants runs no query', async () => {
    const { tx, calls } = fakeTx([]);
    await expect(
      usageLatestSnapshots(tx, [], ['swu'], new Date()),
    ).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
