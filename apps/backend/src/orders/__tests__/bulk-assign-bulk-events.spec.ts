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

  function buildService(prisma: any) {
    return new OrdersService(attachSqlFake(prisma), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), stub(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma) as never);
  }

  it('walks token-less orders in bounded batches instead of one unbounded read', async () => {
    const firstBatch = Array.from({ length: 500 }, (_, i) => ({ id: `o${i}` }));
    const prisma: any = {
      order: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce(firstBatch)
          .mockResolvedValueOnce([{ id: 'o500' }]),
        update: jest.fn(async () => ({})),
      },
    };
    const service = buildService(prisma);

    const res = await service.backfillViewTokens();

    expect(res).toEqual({ updated: 501, total: 501 });
    expect(prisma.order.findMany).toHaveBeenCalledTimes(2);
    // First call: no cursor, bounded take. Second call: resumes after the last id.
    expect(prisma.order.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: { viewToken: null },
      orderBy: { id: 'asc' },
      take: 500,
    }));
    expect(prisma.order.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: { viewToken: null, id: { gt: 'o499' } },
      take: 500,
    }));
    expect(prisma.order.update).toHaveBeenCalledTimes(501);
    const token = (prisma.order.update.mock.calls[0][0] as any).data.viewToken;
    expect(token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('returns zero when nothing needs a token', async () => {
    const prisma: any = {
      order: { findMany: jest.fn(async () => []), update: jest.fn() },
    };
    const service = buildService(prisma);

    await expect(service.backfillViewTokens()).resolves.toEqual({ updated: 0, total: 0 });
    expect(prisma.order.update).not.toHaveBeenCalled();
  });
});
