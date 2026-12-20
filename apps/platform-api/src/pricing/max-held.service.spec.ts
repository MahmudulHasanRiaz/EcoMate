import { MaxHeldService } from './max-held.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

function makeService() {
  const rows: any[] = [];
  const prisma: any = {
    heldLimitSnapshot: {
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const key = where.tenantId_date_limitKey;
        const existing = rows.find(
          (r) =>
            r.tenantId === key.tenantId &&
            r.date.getTime() === key.date.getTime() &&
            r.limitKey === key.limitKey,
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { id: `snap-${rows.length + 1}`, ...create };
        rows.push(row);
        return row;
      }),
      findMany: jest.fn(async ({ where }: any) => {
        let out = rows.filter(
          (r) =>
            r.tenantId === where.tenantId && r.limitKey === where.limitKey,
        );
        if (where.date?.gte)
          out = out.filter((r) => r.date >= where.date.gte);
        if (where.date?.lt) out = out.filter((r) => r.date < where.date.lt);
        if (where.date?.lte)
          out = out.filter((r) => r.date <= where.date.lte);
        out = [...out].sort((a, b) => b.date.getTime() - a.date.getTime());
        return out;
      }),
    },
    subscription: {
      findMany: jest.fn(async () => []),
    },
  };
  return { prisma, rows, service: withActor(new MaxHeldService(attachSqlFake(prisma) as any)) };
}

function day(iso: string): Date {
  return new Date(iso);
}

describe('MaxHeldService', () => {
  it('dhakaDay maps a timestamp to its Dhaka calendar day', () => {
    // 2026-12-01 00:30 UTC = 2026-12-01 06:30 Dhaka.
    expect(MaxHeldService.dhakaDay(new Date('2026-12-01T00:30:00.000Z'))).toEqual(
      new Date('2026-12-01T00:00:00.000Z'),
    );
    // 2026-11-30 19:30 UTC = 2026-12-01 01:30 Dhaka.
    expect(MaxHeldService.dhakaDay(new Date('2026-11-30T19:30:00.000Z'))).toEqual(
      new Date('2026-12-01T00:00:00.000Z'),
    );
  });

  it('max held in a period is the max snapshot, and null with no snapshots', async () => {
    const { service } = makeService();
    await service.recordSnapshot('t-1', 'staff_users', 5, day('2026-11-05T10:00:00Z'));
    await service.recordSnapshot('t-1', 'staff_users', 7, day('2026-11-10T10:00:00Z'));
    await service.recordSnapshot('t-1', 'staff_users', 6, day('2026-11-20T10:00:00Z'));
    // Outside the window: must not count.
    await service.recordSnapshot('t-1', 'staff_users', 99, day('2026-12-05T10:00:00Z'));

    expect(
      await service.maxHeldInPeriod(
        't-1',
        'staff_users',
        day('2026-11-01T00:00:00Z'),
        day('2026-12-01T00:00:00Z'),
      ),
    ).toBe(7);
    expect(
      await service.maxHeldInPeriod(
        't-1',
        'staff_users',
        day('2026-10-01T00:00:00Z'),
        day('2026-11-01T00:00:00Z'),
      ),
    ).toBeNull();
  });

  it('re-snapshotting the same day overwrites (upsert), never duplicates', async () => {
    const { service, rows } = makeService();
    await service.recordSnapshot('t-1', 'staff_users', 5, day('2026-11-05T05:00:00Z'));
    await service.recordSnapshot('t-1', 'staff_users', 8, day('2026-11-05T12:00:00Z'));
    expect(rows).toHaveLength(1);
    expect(rows[0].held).toBe(8);
  });

  it('maxHeldForBilling falls back to the latest snapshot, then null', async () => {
    const { service } = makeService();
    await service.recordSnapshot('t-1', 'staff_users', 4, day('2026-10-15T10:00:00Z'));
    // No snapshots inside November: fall back to October's latest.
    expect(
      await service.maxHeldForBilling(
        't-1',
        'staff_users',
        day('2026-11-01T00:00:00Z'),
        day('2026-12-01T00:00:00Z'),
      ),
    ).toBe(4);
    expect(
      await service.maxHeldForBilling(
        't-2',
        'staff_users',
        day('2026-11-01T00:00:00Z'),
        day('2026-12-01T00:00:00Z'),
      ),
    ).toBeNull();
  });

  it('snapshotPricedLimits snapshots only tenants with priced limits, and reports fetcher failures', async () => {
    const { service, prisma } = makeService();
    prisma.subscription.findMany.mockResolvedValue([
      {
        tenantId: 't-1',
        tenant: { slug: 'acme' },
        planVersion: {
          pricing: { pricedLimits: [{ limitKey: 'staff_users', included: 5, unitPrice: 120 }] },
        },
      },
      {
        tenantId: 't-2',
        tenant: { slug: 'beta' },
        planVersion: { pricing: {} },
      },
      {
        tenantId: 't-3',
        tenant: { slug: 'gamma' },
        planVersion: {
          pricing: { pricedLimits: [{ limitKey: 'staff_users', included: 5, unitPrice: 120 }] },
        },
      },
    ]);
    const fetcher = jest.fn(async (tenantId: string) => {
      if (tenantId === 't-3') throw new Error('backend unreachable');
      return { staff_users: 6, orders_per_month: 42 };
    });

    const result = await service.snapshotPricedLimits(fetcher, day('2026-11-10T10:00:00Z'));

    expect(result).toEqual({
      tenantsChecked: 2,
      snapshotsRecorded: 1,
      errors: ['t-3: backend unreachable'],
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(
      await service.maxHeldInPeriod(
        't-1',
        'staff_users',
        day('2026-11-01T00:00:00Z'),
        day('2026-12-01T00:00:00Z'),
      ),
    ).toBe(6);
  });
});
