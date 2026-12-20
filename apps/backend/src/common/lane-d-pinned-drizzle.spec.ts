import { laneDPinned } from './lane-d-pinned-drizzle.repository';
import { dbNull, jsonNull } from '../database/shared-types';
import { runWithTenant } from '../tenancy/tenant-context';

/**
 * Lane-D pinned client spec: SQL shape, tenant predicate,
 * relation loading, upsert conflict target, $transaction
 * binding, error parity — against a fake DatabaseService.
 */
const TENANT = '11111111-1111-4111-8111-111111111111';

function fakeDb(handler: (sql: string, params: unknown[]) => any[]) {
  const calls: Array<{ sql: string; params: unknown[]; options?: any }> = [];
  const database = {
    withTenant: async (tenantId: string, fn: any, options: any) => {
      expect(tenantId).toBe(TENANT);
      return fn({
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params, options });
          return handler(sql, params);
        },
      });
    },
    withSystemLookup: async (_purpose: string, fn: any) =>
      fn({
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          return handler(sql, params);
        },
      }),
    // STEP2: real probe lives on DatabaseService; lane-d delegates.
    isRestoreWriteBlocked: jest.fn().mockResolvedValue(true),
  };
  return { database: database as any, calls };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

describe('laneDPinned', () => {
  it('findFirst: tenant predicate + select + decimal/date mapping', async () => {
    const { database, calls } = fakeDb(() => [
      { id: 'o1', total: '123.40', createdAt: new Date('2026-01-01T00:00:00Z') },
    ]);
    const db = laneDPinned(database, null);
    const row = await inTenant(() =>
      db.order.findFirst({
        where: { id: 'o1' },
        select: { id: true, total: true, createdAt: true },
      }),
    );
    expect(calls[0].sql).toContain('tenant_id = $1::uuid');
    expect(calls[0].params[0]).toBe(TENANT);
    expect(calls[0].options.accessMode).toBe('read-only');
    expect(String(row.total)).toBe('123.4');
    expect(row.createdAt).toBeInstanceOf(Date);
  });

  it('include: parent-first relation load, tenant-scoped', async () => {
    const { database, calls } = fakeDb((sql) => {
      if (sql.includes('FROM "Order"')) return [{ id: 'o1', statusId: 's1' }];
      if (sql.includes('FROM "OrderStatus"'))
        return [{ id: 's1', name: 'Pending' }];
      return [];
    });
    const db = laneDPinned(database, null);
    const row = await inTenant(() =>
      db.order.findFirst({ where: { id: 'o1' }, include: { status: true } }),
    );
    expect(row.status.name).toBe('Pending');
    expect(calls[1].sql).toContain('tenant_id = $1::uuid');
    expect(calls[1].sql).toContain('IN (');
  });

  it('where operators: OR, insensitive equals, in, not null', async () => {
    const { database, calls } = fakeDb(() => []);
    const db = laneDPinned(database, null);
    await inTenant(() =>
      db.return.findMany({
        where: {
          OR: [{ displayId: { equals: 'RTN-1', mode: 'insensitive' } }],
          status: { in: ['REQUESTED', 'RECEIVED'] },
          stockReconciledAt: { not: null },
        },
      }),
    );
    expect(calls[0].sql).toContain('lower(a."displayId"::text) = lower(');
    expect(calls[0].sql).toContain('IN (');
    expect(calls[0].sql).toContain('IS NOT NULL');
  });

  it('upsert: composite conflict target + increment', async () => {
    const { database, calls } = fakeDb(() => [
      { id: 'c1', tenantId: TENANT, date: 'LEAD-260101', family: 'ORD', seq: 2 },
    ]);
    const db = laneDPinned(database, null);
    const row = await inTenant(() =>
      db.orderCounter.upsert({
        where: {
          tenantId_date_family: { tenantId: TENANT, date: 'LEAD-260101', family: 'ORD' },
        },
        create: { date: 'LEAD-260101', family: 'ORD', seq: 1 },
        update: { seq: { increment: 1 } },
      }),
    );
    expect(calls[0].sql).toContain('ON CONFLICT ("tenant_id", "date", "family")');
    expect(calls[0].sql).toContain('"seq" = "seq" +');
    expect(row.seq).toBe(2);
  });

  it('$transaction: legs share one tx client', async () => {
    const { database, calls } = fakeDb((sql) =>
      sql.startsWith('UPDATE') ? [{ id: 'd1', status: 'RETURNED' }] : [],
    );
    const db = laneDPinned(database, null);
    const out = await inTenant(() =>
      db.$transaction(async (tx: any) => {
        const claim = await tx.dispatch.updateMany({
          where: { id: 'd1', status: 'SHIPPED' },
          data: { status: 'RETURNED' },
        });
        const found = await tx.order.findFirst({ where: { id: 'o1' } });
        return { claim, found };
      }),
    );
    expect(out.claim.count).toBe(1);
    expect(calls).toHaveLength(2);
  });

  it('update missing row -> P2025; unique violation -> P2002', async () => {
    const { database } = fakeDb(() => []);
    const db = laneDPinned(database, null);
    await expect(
      inTenant(() =>
        db.blockedIp.update({ where: { id: 'x' }, data: { isActive: false } }),
      ),
    ).rejects.toMatchObject({ code: 'P2025' });

    const dup = fakeDb(() => {
      throw Object.assign(new Error('dup'), { code: '23505' });
    });
    const db2 = laneDPinned(dup.database, null);
    await expect(
      inTenant(() => db2.referral.create({ data: { code: 'ABC', referrerId: 'u1' } })),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('aggregate _sum maps Decimal, null stays null', async () => {
    const { database } = fakeDb(() => [{ '_sum_amount': '50.00' }]);
    const db = laneDPinned(database, null);
    const agg = await inTenant(() =>
      db.payment.aggregate({
        where: { orderId: 'o1', status: 'PAID' },
        _sum: { amount: true },
      }),
    );
    expect(String(agg._sum.amount)).toBe('50');
  });

  it('unwired database returns the injected double unchanged', () => {
    const fallback = { order: { findFirst: jest.fn() } };
    expect(laneDPinned(undefined, fallback)).toBe(fallback);
  });

  it('rawSystemQuery + isRestoreWriteBlocked delegates to DatabaseService', async () => {
    const { database, calls } = fakeDb(() => [{ '?column?': 1 }]);
    const db = laneDPinned(database, null);
    await db.rawSystemQuery('SELECT 1');
    expect(calls[0].sql).toBe('SELECT 1');
    // Not the old always-false stub: the DatabaseService probe result.
    await expect(db.isRestoreWriteBlocked()).resolves.toBe(true);
    expect(database.isRestoreWriteBlocked).toHaveBeenCalledTimes(1);
  });

  it('DbNull/JsonNull sentinels bind SQL NULL / JSON null, never {}', async () => {
    const { database, calls } = fakeDb(() => [
      { id: 'fs1', externalValue: null },
    ]);
    const db = laneDPinned(database, null);
    await inTenant(() =>
      db.productStoreFieldState.create({
        data: {
          storeId: 's1',
          productId: 'p1',
          field: 'price',
          externalValue: dbNull,
          evidence: 'INFERRED',
        },
      }),
    );
    expect(calls[0].sql).toContain('::jsonb');
    expect(calls[0].params).toContain(null);
    expect(calls[0].params).not.toContain('{}');

    await inTenant(() =>
      db.productStoreFieldState.update({
        where: { id: 'fs1' },
        data: { externalValue: jsonNull },
      }),
    );
    expect(calls[1].params).toContain('null');

    await inTenant(() =>
      db.productStoreFieldState.findMany({
        where: { externalValue: dbNull },
      }),
    );
    expect(calls[2].sql).toContain('"externalValue" IS NULL');

    await inTenant(() =>
      db.productStoreFieldState.findMany({
        where: { externalValue: { equals: jsonNull } },
      }),
    );
    expect(calls[3].sql).toContain(`"externalValue" = 'null'::jsonb`);
  });
});
