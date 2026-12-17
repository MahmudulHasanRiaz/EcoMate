import type { PlatformTx } from '../database';
import { Prisma } from '../generated/prisma/client';
import { metricsOverviewData } from './metrics.drizzle';

/**
 * Fake-tx spec for metrics.reads (P3-B): 7-read overview shape,
 * Decimal money byte-identity, null-sum parity, wall-time
 * cutoff binds (no session-TZ shift), system-tenant exclusion.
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

describe('metrics.drizzle (metrics.reads)', () => {
  it('maps all seven reads with Decimal money and wall-time binds', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 's1',
          tenantId: 't1',
          status: 'ACTIVE',
          startedAt: '2026-01-01 00:00:00.000',
          trialEndsAt: null,
          endedAt: null,
          canceledAt: null,
          pv_id: 'pv1',
          pv_version: 3,
          pv_price: '2499.00',
          pv_currency: 'BDT',
          pv_interval: 'MONTHLY',
          pv_intervalDays: null,
          pv_planName: 'Growth',
          tenant_id: 't1',
          tenant_name: 'Acme',
          tenant_status: 'ACTIVE',
        },
      ],
      [{ status: 'ACTIVE', total: '5' }],
      [{ currency: 'BDT', amount: '1000.50', total: '2' }],
      [{ month: '2026-12', currency: 'BDT', amount: '1000.50' }],
      [{ currency: 'BDT', total_amount: null, total: '0' }],
      [],
      [{ createdAt: '2026-12-01 00:00:00.000' }],
    ]);
    const data = await metricsOverviewData(tx, {
      now: new Date('2026-12-17T12:00:00.000Z'),
      windowStart: new Date('2026-11-17T12:00:00.000Z'),
      seriesStart: new Date('2026-07-17T12:00:00.000Z'),
    });
    expect(calls).toHaveLength(7);
    expect(data.subscriptions[0].planVersion?.price).toBeInstanceOf(
      Prisma.Decimal,
    );
    expect(data.subscriptions[0].planVersion?.price.toString()).toBe('2499');
    expect(data.subscriptions[0].tenant).toEqual({
      id: 't1',
      name: 'Acme',
      status: 'ACTIVE',
    });
    expect(data.tenantGroups).toEqual([
      { status: 'ACTIVE', _count: { _all: 5 } },
    ]);
    expect(data.collectedGroups[0]._sum.amount?.toString()).toBe('1000.5');
    expect(data.seriesRows[0].amount.toString()).toBe('1000.5');
    // Null sum stays null (service ?? 0 parity), never coerced here.
    expect(data.openGroups[0]._sum.total).toBeNull();
    expect(data.tenants[0].createdAt.toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );
    // Cutoffs bind wall-time text, Z stripped.
    expect(calls[2].params).toEqual(['2026-11-17T12:00:00.000']);
    expect(calls[3].params).toEqual(['2026-07-17T12:00:00.000']);
    expect(calls[5].params).toEqual(['2026-12-17T12:00:00.000']);
    // System tenant excluded from subscription + tenant reads.
    expect(calls[0].text).toContain('t."isSystem" = false');
    expect(calls[1].text).toContain('"isSystem" = false');
    // Dhaka month expression preserved from the Prisma raw query.
    expect(calls[3].text).toContain("interval '6 hours'");
  });
});
