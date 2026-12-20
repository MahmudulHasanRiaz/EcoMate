import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { OrdersService } from '../orders.service';

/**
 * Slice C (2026-12-07): bulkAssign used to record one staff-ledger event per
 * order, each resolving the actor's employee first (up to 5 queries/order),
 * with no cap on the id list. These tests build OrdersService directly —
 * the shared orders.service.spec.ts module leaves staffPerformance
 * unwired, so the bulk path cannot be exercised there.
 */
describe('OrdersService.bulkAssign (Slice C)', () => {
  const stub = () => ({}) as any;

  function buildService(prisma: any, staffPerformance: any) {
    return new OrdersService(attachSqlFake(prisma), stub(), // trackingCapture
      stub(), // trackingSettings
      stub(), // trackingContext
      stub(), // customersService
      stub(), // customerAddressService
      stub(), // salesChannelService
      stub(), // events
      stub(), // stockService
      stub(), // stockRouter
      stub(), // blockedEntries
      stub(), // security
      stub(), // couponsService
      stub(), // managedStockLedger
      stub(), // costingLotService
      stub(), // cancelReturnStock
      stub(), // customizationService
      stub(), // orderStockDeduct
      stub(), // editLock
      stub(), // commissionsService
      stub(), // eligibilityGate
      undefined, // marketingAttribution
      undefined, // cache
      staffPerformance, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma) as never);
  }

  function buildPrisma(foundIds: string[]) {
    return {
      order: {
        findMany: jest.fn(async () => foundIds.map((id) => ({ id }))),
        updateMany: jest.fn(async () => ({ count: foundIds.length })),
      },
    };
  }

  it('records the whole batch in one bulk ledger call', async () => {
    const prisma = buildPrisma(['order-1', 'order-2']);
    const staffPerformance = {
      recordStaffEventsBulk: jest.fn(async () => 2),
      recordStaffEvent: jest.fn(),
    };
    const service = buildService(prisma, staffPerformance);

    const res = await service.bulkAssign(['order-1', 'order-2', 'missing'], 'staff-1');

    expect(res).toEqual({ updated: 2, total: 3 });
    expect(staffPerformance.recordStaffEventsBulk).toHaveBeenCalledTimes(1);
    expect(staffPerformance.recordStaffEventsBulk).toHaveBeenCalledWith({
      userId: 'staff-1',
      orderIds: ['order-1', 'order-2'],
      action: 'assigned',
      note: 'Assigned to staff',
    });
    expect(staffPerformance.recordStaffEvent).not.toHaveBeenCalled();
  });

  it('rejects more than 500 ids before touching the database', async () => {
    const prisma = buildPrisma([]);
    const staffPerformance = { recordStaffEventsBulk: jest.fn(), recordStaffEvent: jest.fn() };
    const service = buildService(prisma, staffPerformance);
    const ids = Array.from({ length: 501 }, (_, i) => `order-${i}`);

    await expect(service.bulkAssign(ids, 'staff-1')).rejects.toThrow(
      'At most 500 orders can be assigned at once.',
    );
    expect(prisma.order.findMany).not.toHaveBeenCalled();
  });

  it('falls back to per-order events when the bulk method is absent', async () => {
    const prisma = buildPrisma(['order-1']);
    const staffPerformance = { recordStaffEvent: jest.fn(async () => ({})) };
    const service = buildService(prisma, staffPerformance);

    await service.bulkAssign(['order-1'], 'staff-1');

    expect(staffPerformance.recordStaffEvent).toHaveBeenCalledTimes(1);
    expect(staffPerformance.recordStaffEvent).toHaveBeenCalledWith({
      orderId: 'order-1',
      userId: 'staff-1',
      action: 'assigned',
      note: 'Assigned to staff',
    });
  });
});

describe('OrdersService.backfillViewTokens (Slice C)', () => {
  const stub = () => ({}) as any;
  const TENANT = '11111111-1111-4111-8111-111111111111';

  // SQL-only path: queue-style fake DatabaseService. (attachSqlFake's
  // store merge re-serves the 500 updated rows on every batch read,
  // so the bounded-batch loop never terminates against it.)
  function buildService(handler: (sql: string, params: any[]) => any[]) {
    const calls: { sql: string; params: any[] }[] = [];
    const database = {
      withTenant: async (_t: string, fn: any) =>
        fn({
          query: async (sql: string, params: any[] = []) => {
            calls.push({ sql, params });
            return handler(sql, params);
          },
        }),
      withPlatform: async (fn: any) => fn({ query: async () => [] }),
      withLookup: async (fn: any) => fn({ query: async () => [] }),
      withSystemLookup: async (fn: any) => fn({ query: async () => [] }),
    };
    const prisma: any = { order: { findMany: jest.fn(), update: jest.fn() } };
    const service = new OrdersService(attachSqlFake(prisma), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, database as never);
    return { service, calls };
  }

  it('walks token-less orders in bounded batches instead of one unbounded read', async () => {
    const firstBatch = Array.from({ length: 500 }, (_, i) => ({ id: `o${i}` }));
    let selects = 0;
    const { service, calls } = buildService((sql, params) => {
      if (sql.includes('"viewToken" IS NULL')) {
        selects += 1;
        return selects === 1 ? firstBatch : [{ id: 'o500' }];
      }
      if (sql.startsWith('UPDATE "Order"')) return [{ id: params[1] }];
      return [];
    });

    const res = await service.backfillViewTokens();

    expect(res).toEqual({ updated: 501, total: 501 });
    const selectCalls = calls.filter((c) => c.sql.includes('"viewToken" IS NULL'));
    expect(selectCalls).toHaveLength(2);
    // First call: no cursor, bounded take. Second: resumes after last id.
    expect(selectCalls[0].sql).toContain('ORDER BY o.id ASC LIMIT $3');
    expect(selectCalls[0].params).toEqual([TENANT, null, 500]);
    expect(selectCalls[1].params).toEqual([TENANT, 'o499', 500]);
    const updates = calls.filter((c) => c.sql.startsWith('UPDATE "Order"'));
    expect(updates).toHaveLength(501);
    expect(updates[0].params[2]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it('returns zero when nothing needs a token', async () => {
    const { service, calls } = buildService(() => []);

    await expect(service.backfillViewTokens()).resolves.toEqual({ updated: 0, total: 0 });
    expect(calls.filter((c) => c.sql.startsWith('UPDATE'))).toHaveLength(0);
  });
});
