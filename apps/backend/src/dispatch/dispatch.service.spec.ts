import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
import { DATABASE_SERVICE } from '../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { DispatchService } from './dispatch.service';
import { PrismaService } from '../prisma/prisma.service';
import { StockService } from '../stock/stock.service';
import { StockRouterService } from '../stock/stock-router.service';
import { OrderStockDeductService } from '../stock/order-stock-deduct.service';
import { CancelReturnStockService } from '../stock/cancel-return-stock.service';
import { CourierTrackingService } from '../courier-manager/courier-tracking.service';
import { CourierManagerService } from '../courier-manager/courier-manager.service';
import { OrdersService } from '../orders/orders.service';
import { BadRequestException } from '@nestjs/common';

describe('DispatchService', () => {
  let service: DispatchService;
  let prisma: any;
  let tracking: any;
  let ordersService: any;
  let courierManager: any;

  beforeEach(async () => {
    prisma = {
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      dispatch: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'd-1',
          courier: 'pathao',
          consignmentId: 'CG-001',
        }),
        update: jest.fn().mockResolvedValue({ id: 'd-1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        delete: jest.fn().mockResolvedValue({}),
        count: jest.fn().mockResolvedValue(0),
        groupBy: jest.fn().mockResolvedValue([]),
        // Chunk 1, Piece A: refreshOrderRecognition reads MAX(deliveredAt)
        // for the dispatch-fallback derivation.
        aggregate: jest.fn().mockResolvedValue({ _max: { deliveredAt: null } }),
      },
      order: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      orderStatus: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      courierDispatchLog: {
        create: jest.fn().mockResolvedValue({}),
      },
    };

    tracking = {
      getDispatchTracking: jest.fn().mockResolvedValue(null),
    };

    ordersService = {
      updateStatus: jest.fn().mockResolvedValue({}),
      fireOrderStatusLifecycleEvent: jest.fn().mockResolvedValue(undefined),
      maybeConvertReferralForOrder: jest.fn().mockResolvedValue(undefined),
    };

    courierManager = {
      getCollectableAmount: jest.fn().mockReturnValue(750),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DispatchService,
        ...(() => { const __p = attachSqlFake(prisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        {
          provide: CourierManagerService,
          useValue: courierManager,
        },
        {
          provide: CancelReturnStockService,
          useValue: {
            holdReservationForReturnPending: jest.fn().mockResolvedValue(undefined),
            releaseForCancellation: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: StockService,
          useValue: {
            operate: jest.fn().mockResolvedValue([]),
            deduct: jest.fn().mockResolvedValue(undefined),
            fulfillPhysicalReservation: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: StockRouterService,
          useValue: {
            isInventoryManagementEnabled: jest.fn().mockResolvedValue(false),
            resolve: jest.fn().mockReturnValue({ ms: 'skip', pi: 'skip' }),
          },
        },
        {
          provide: OrderStockDeductService,
          useValue: {
            deductForOrder: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: CourierTrackingService, useValue: tracking },
        { provide: OrdersService, useValue: ordersService },
      ],
    }).compile();

    service = module.get<DispatchService>(DispatchService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should return dispatches list with facets', async () => {
    prisma.dispatch.groupBy.mockResolvedValueOnce([
      { status: 'DELIVERED', _count: { _all: 3 } },
      { status: 'IN_TRANSIT', _count: { _all: 1 } },
    ]);
    prisma.dispatch.groupBy.mockResolvedValueOnce([
      { courier: 'pathao', _count: { _all: 4 } },
    ]);
    const result = await service.findAll({});
    expect(result).toEqual({
      data: [],
      total: 0,
      facets: {
        status: { DELIVERED: 3, IN_TRANSIT: 1 },
        courier: { pathao: 4 },
      },
    });
    expect(prisma.dispatch.findMany).toHaveBeenCalled();
  });

  it('facets exclude their own filter but keep search/date scope', async () => {
    await service.findAll({
      status: 'DELIVERED',
      courier: 'pathao',
      search: 'CG-1',
    });
    const groupByCalls = prisma.dispatch.groupBy.mock.calls;
    for (const call of groupByCalls) {
      expect(call[0].where.status).toBeUndefined();
      expect(call[0].where.courier).toBeUndefined();
      expect(call[0].where.OR).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ consignmentId: { contains: 'CG-1', mode: 'insensitive' } }),
        ]),
      );
    }
  });

  it('unmatched=true filters the list to orderId NULL rows (auto-connect, 2026-11-01)', async () => {
    await service.findAll({ unmatched: 'true' });
    const findCall = prisma.dispatch.findMany.mock.calls[0][0];
    expect(findCall.where.orderId).toBeNull();
    const countCall = prisma.dispatch.count.mock.calls[0][0];
    expect(countCall.where.orderId).toBeNull();
  });

  it('getMetrics applies the same filters as the list (2026-11-02)', async () => {
    prisma.dispatch.groupBy.mockResolvedValue([]);
    prisma.dispatch.count.mockResolvedValue(0);
    await service.getMetrics({ courier: 'pathao', unmatched: 'true' });
    for (const call of prisma.dispatch.groupBy.mock.calls) {
      expect(call[0].where.courier).toBe('pathao');
      expect(call[0].where.orderId).toBeNull();
    }
    const countCall = prisma.dispatch.count.mock.calls.at(-1)[0];
    expect(countCall.where.courier).toBe('pathao');
    expect(countCall.where.orderId).toBeNull();
  });

  it('should throw on not found', async () => {
    await expect(service.findOne('nonexistent')).rejects.toThrow();
  });

  it('mapper sync: list query includes order.courierStatus for the Courier Status column', async () => {
    prisma.dispatch.findMany.mockResolvedValue([]);
    await service.findAll({});
    const call = prisma.dispatch.findMany.mock.calls[0][0];
    expect(call.include.order.select.courierStatus).toBe(true);
  });

  it('maps dispatch RETURNED to order "Return Pending" (never a raw Returned)', async () => {
    // Dispatch claim: currently RETURN_PENDING, claimed to RETURNED.
    prisma.dispatch.findFirst.mockResolvedValueOnce({
      id: 'd-1',
      status: 'RETURN_PENDING',
      orderId: 'order-1',
    });
    prisma.dispatch.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    // findOne result used inside the transaction (claim winner).
    prisma.dispatch.findFirst.mockResolvedValueOnce({
      id: 'd-1',
      orderId: 'order-1',
      status: 'RETURNED',
      courier: 'pathao',
      consignmentId: 'CG-001',
      productMapping: null,
    });
    prisma.order = {
      findFirst: jest.fn().mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        status: { name: 'Delivered' },
        timeline: [],
      }),
      update: jest.fn().mockResolvedValue({}),
    };
    prisma.orderStatus = {
      findFirst: jest.fn().mockResolvedValue({
        id: 'status-return-pending',
        name: 'Return Pending',
      }),
    };
    prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));

    await service.updateStatus('d-1', 'RETURNED', 'staff-123');

    expect(prisma.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'order-1' },
        data: expect.objectContaining({
          statusId: 'status-return-pending',
          timeline: expect.arrayContaining([
            expect.objectContaining({ status: 'Return Pending' }),
          ]),
        }),
      }),
    );
  });

  it('courier DELIVERED sync emits the OrderDelivered lifecycle event for the genuine transition', async () => {
    prisma.dispatch.findFirst
      .mockResolvedValueOnce({ id: 'd-1', status: 'ASSIGNED_TO_RIDER', orderId: 'order-1' })
      .mockResolvedValueOnce({
        id: 'd-1',
        orderId: 'order-1',
        status: 'DELIVERED',
        courier: 'pathao',
        consignmentId: 'CG-001',
        productMapping: null,
      });
    prisma.dispatch.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const withItems = {
      id: 'order-1',
      items: [],
      customer: null,
    };
    prisma.order = {
      findFirst: jest
        .fn()
        .mockResolvedValueOnce({
          id: 'order-1',
          trashedAt: null,
          status: { name: 'Shipping' },
          timeline: [],
        })
        .mockResolvedValueOnce(withItems),
      update: jest.fn().mockResolvedValue({}),
    };
    prisma.orderStatus = {
      findFirst: jest.fn().mockResolvedValue({
        id: 'status-delivered',
        name: 'Delivered',
      }),
    };
    prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));

    await service.updateStatus('d-1', 'DELIVERED', 'staff-123');

    expect(prisma.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'order-1' },
        data: expect.objectContaining({ statusId: 'status-delivered' }),
      }),
    );
    expect(
      ordersService.fireOrderStatusLifecycleEvent,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'order-1' }),
      'Shipping',
      'Delivered',
    );
  });

  // ── Event timestamps: the authoritative times for KPI/reporting ──────
  describe('updateStatus persists pickup/delivery event timestamps', () => {
    function mockClaim(overrides: Record<string, any>) {
      prisma.dispatch.findFirst
        .mockResolvedValueOnce({
          id: 'd-1',
          status: 'HANDED_OVER',
          orderId: 'order-1',
          courier: 'pathao',
          pickedUpAt: null,
          deliveredAt: null,
          ...overrides,
        })
        .mockResolvedValueOnce({
          id: 'd-1',
          orderId: 'order-1',
          status: 'IGNORED',
          courier: 'pathao',
          consignmentId: 'CG-001',
          productMapping: null,
        });
      prisma.dispatch.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));
      prisma.order = {
        findFirst: jest.fn().mockResolvedValue({
          id: 'order-1',
          trashedAt: null,
          status: { name: 'Shipping' },
          timeline: [],
        }),
        update: jest.fn().mockResolvedValue({}),
      };
      prisma.orderStatus = {
        findFirst: jest.fn().mockResolvedValue({ id: 's', name: 'Shipping' }),
      };
    }

    it('stamps pickedUpAt on the pickup transition', async () => {
      mockClaim({ status: 'HANDED_OVER', pickedUpAt: null });

      await service.updateStatus('d-1', 'PICKED_UP', 'staff-123');

      const data = prisma.dispatch.updateMany.mock.calls[0][0].data;
      expect(data.status).toBe('PICKED_UP');
      expect(data.pickedUpAt).toBeInstanceOf(Date);
    });

    it('stamps deliveredAt on the delivery transition', async () => {
      mockClaim({ status: 'ASSIGNED_TO_RIDER', deliveredAt: null });

      await service.updateStatus('d-1', 'DELIVERED', 'staff-123');

      const data = prisma.dispatch.updateMany.mock.calls[0][0].data;
      expect(data.status).toBe('DELIVERED');
      expect(data.deliveredAt).toBeInstanceOf(Date);
    });

    it('never moves an already recorded pickedUpAt', async () => {
      const first = new Date('2025-01-01T00:00:00.000Z');
      mockClaim({ status: 'HOLD', pickedUpAt: first });

      await service.updateStatus('d-1', 'PICKED_UP', 'staff-123');

      expect(
        prisma.dispatch.updateMany.mock.calls[0][0].data.pickedUpAt,
      ).toBeUndefined();
    });

    it('never moves an already recorded deliveredAt', async () => {
      const first = new Date('2025-01-01T00:00:00.000Z');
      mockClaim({ status: 'HOLD', deliveredAt: first });

      await service.updateStatus('d-1', 'DELIVERED', 'staff-123');

      expect(
        prisma.dispatch.updateMany.mock.calls[0][0].data.deliveredAt,
      ).toBeUndefined();
    });

    it('clears deliveredAt when a delivered parcel is returned', async () => {
      mockClaim({
        status: 'RETURN_PENDING',
        deliveredAt: new Date('2025-01-01T00:00:00.000Z'),
      });

      await service.updateStatus('d-1', 'RETURNED', 'staff-123');

      expect(
        prisma.dispatch.updateMany.mock.calls[0][0].data.deliveredAt,
      ).toBeNull();
    });

    it('does not wipe the handover timestamp on later transitions', async () => {
      mockClaim({ status: 'PICKED_UP' });

      await service.updateStatus('d-1', 'IN_TRANSIT', 'staff-123');

      expect(
        prisma.dispatch.updateMany.mock.calls[0][0].data.handedOverAt,
      ).toBeUndefined();
    });

    it('stamps pickedUpAt when HOLD → IN_TRANSIT skips PICKED_UP', async () => {
      mockClaim({ status: 'HOLD', pickedUpAt: null });

      await service.updateStatus('d-1', 'IN_TRANSIT', 'staff-123');

      const data = prisma.dispatch.updateMany.mock.calls[0][0].data;
      expect(data.status).toBe('IN_TRANSIT');
      expect(data.pickedUpAt).toBeInstanceOf(Date);
    });

    it('stamps pickedUpAt when HOLD → DELIVERED skips PICKED_UP', async () => {
      mockClaim({ status: 'HOLD', pickedUpAt: null, deliveredAt: null });

      await service.updateStatus('d-1', 'DELIVERED', 'staff-123');

      const data = prisma.dispatch.updateMany.mock.calls[0][0].data;
      expect(data.deliveredAt).toBeInstanceOf(Date);
      expect(data.pickedUpAt).toBeInstanceOf(Date);
    });

    it('never overwrites pickedUpAt on a skipped-pickup transition', async () => {
      const first = new Date('2025-01-01T00:00:00.000Z');
      mockClaim({ status: 'HOLD', pickedUpAt: first });

      await service.updateStatus('d-1', 'IN_TRANSIT', 'staff-123');

      expect(
        prisma.dispatch.updateMany.mock.calls[0][0].data.pickedUpAt,
      ).toBeUndefined();
    });

    it('advances the order from the status that was applied, not a stale read', async () => {
      // The in-transaction dispatch read reports the OLD status; the order
      // sync must still use the status this transition applied.
      prisma.dispatch.findFirst
        .mockResolvedValueOnce({
          id: 'd-1',
          status: 'ASSIGNED_TO_RIDER',
          orderId: 'order-1',
          courier: 'pathao',
          pickedUpAt: null,
          deliveredAt: null,
        })
        .mockResolvedValueOnce({
          id: 'd-1',
          orderId: 'order-1',
          status: 'ASSIGNED_TO_RIDER', // stale value
          courier: 'pathao',
          consignmentId: 'CG-001',
          productMapping: null,
        });
      prisma.dispatch.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));
      prisma.order = {
        findFirst: jest.fn().mockResolvedValue({
          id: 'order-1',
          trashedAt: null,
          status: { name: 'Shipping' },
          timeline: [],
        }),
        update: jest.fn().mockResolvedValue({}),
      };
      prisma.orderStatus = {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'status-delivered', name: 'Delivered' }),
      };

      await service.updateStatus('d-1', 'DELIVERED', 'staff-123');

      // ASSIGNED_TO_RIDER maps to Shipping (already applied) → no advance.
      expect(prisma.order.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'order-1' },
          data: expect.objectContaining({ statusId: 'status-delivered' }),
        }),
      );
    });
  });

  it('never writes a Returned order status via then dispatch sync path', async () => {
    prisma.dispatch.findFirst
      .mockResolvedValueOnce({ id: 'd-1', status: 'RETURN_PENDING', orderId: 'order-1' })
      .mockResolvedValueOnce({
        id: 'd-1',
        orderId: 'order-1',
        status: 'RETURNED',
        courier: 'pathao',
        consignmentId: 'CG-001',
        productMapping: null,
      });
    prisma.dispatch.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    prisma.order = {
      findFirst: jest.fn().mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        status: { name: 'Return Pending' },
        timeline: [],
      }),
      update: jest.fn().mockResolvedValue({}),
    };
    prisma.orderStatus = {
      findFirst: jest.fn().mockResolvedValue({
        id: 'status-returned',
        name: 'Returned',
      }),
    };
    prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));

    await service.updateStatus('d-1', 'RETURNED', 'staff-123');

    // syncOrderStatus guards: order already Return Pending → idx<target idx →
    // no write at all; and even if it wrote, it must not be Returned.
    const writes = (prisma.order.update as jest.Mock).mock.calls;
    for (const call of writes) {
      expect(call[0].data.statusId).not.toBe('status-returned');
    }
  });

  it('a staff member can manually move a Partial order forward via dispatch status change', async () => {
    prisma.dispatch.findFirst
      .mockResolvedValueOnce({ id: 'd-1', status: 'PARTIAL', orderId: 'order-1' })
      .mockResolvedValueOnce({
        id: 'd-1',
        orderId: 'order-1',
        status: 'RETURN_PENDING',
        courier: 'pathao',
        consignmentId: 'CG-001',
        productMapping: null,
      });
    prisma.dispatch.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    prisma.order = {
      findFirst: jest.fn().mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        status: { id: 'status-partial', name: 'Partial' },
        timeline: [],
      }),
      update: jest.fn().mockResolvedValue({}),
    };
    prisma.orderStatus = {
      findFirst: jest.fn().mockResolvedValue({
        id: 'status-return-pending',
        name: 'Return Pending',
      }),
    };
    prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));

    await service.updateStatus('d-1', 'RETURN_PENDING', 'staff-123');

    // Manual staff action IS allowed to move the Partial order forward.
    expect(prisma.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'order-1' },
        data: expect.objectContaining({ statusId: 'status-return-pending' }),
      }),
    );
  });

  describe('syncStatusFromCourier', () => {
    const dispatchRow = {
      id: 'd-1',
      orderId: 'order-1',
      courier: 'steadfast',
      consignmentId: 'CG-001',
      trackingCode: 'TC-1',
      status: 'DISPATCHED',
      courierStatus: null,
      order: {
        id: 'order-1',
        customer: { phone: '01712345678' },
        guestPhone: null,
      },
    };

    const trackingResult = (overrides: any = {}) => ({
      courier: 'steadfast',
      phone: '01712345678',
      consignmentId: 'CG-001',
      trackingCode: 'TC-1',
      configured: true,
      currentStatus: 'delivered',
      currentMessage: 'Delivered',
      events: [
        { status: 'pending', message: 'Order Placed', timestamp: '2026-08-01T10:00:00Z' },
        { status: 'delivered', message: 'Delivered', timestamp: '2026-08-03T12:00:00Z' },
      ],
      fetchedAt: '2026-08-03T12:30:00.000Z',
      ...overrides,
    });

    beforeEach(() => {
      prisma.dispatch.findMany.mockResolvedValue([dispatchRow]);
      prisma.order.findFirst.mockImplementation(async (args: any) => ({
        id: args?.where?.id ?? 'order-1',
        trashedAt: null,
        status: { name: 'Packed' }, statusId: 'status-packed', 'status__name': 'Packed', statusName: 'Packed',
        timeline: [],
      }));
      prisma.orderStatus.findFirst.mockImplementation(async (args: any) => ({
        id: 'status-' + String(args.where.name).toLowerCase().replace(/ /g, '-'),
        name: args.where.name,
      }));
    });

    it('throws BadRequestException for an empty id list', async () => {
      await expect(service.syncStatusFromCourier([])).rejects.toThrow(BadRequestException);
      await expect(service.syncStatusFromCourier(['', null as any])).rejects.toThrow(BadRequestException);
    });

    it('reconciles: persists raw courier status AND updates dispatch status separately, advances order', async () => {
      prisma.dispatch.findMany.mockResolvedValue([dispatchRow]);
      tracking.getDispatchTracking.mockResolvedValue(trackingResult());
      prisma.dispatch.findFirst.mockResolvedValue(null); // no progress for cancel resolution
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        status: { name: 'Packed' }, statusId: 'status-packed', 'status__name': 'Packed', statusName: 'Packed',
        timeline: [],
      });
      const summary = await service.syncStatusFromCourier(['d-1'], 'admin@x.com');

      expect(summary.synced).toHaveLength(1);
      expect(summary.unchanged).toHaveLength(0);
      expect(summary.failed).toHaveLength(0);

      // Dispatch updated with BOTH separate fields — courier status raw,
      // dispatch status as the mapped enum.
      const dispatchUpdate = prisma.dispatch.update.mock.calls[0][0];
      expect(dispatchUpdate.where).toEqual({ id: 'd-1' });
      expect(dispatchUpdate.data.courierStatus).toBe('delivered');
      expect(dispatchUpdate.data.status).toBe('DELIVERED');
      expect(dispatchUpdate.data.lastSyncedAt).toEqual(expect.any(Date));
      expect(dispatchUpdate.data.courierStatusAt).toEqual(new Date('2026-08-03T12:00:00Z'));

      // Order courier status gets the RAW courier status — never DispatchStatus.
      const orderUpdate = prisma.order.update.mock.calls[0][0];
      expect(orderUpdate.where).toEqual({ id: 'order-1' });
      expect(orderUpdate.data.courierStatus).toBe('delivered');
      expect(orderUpdate.data.courierService).toBe('steadfast');

      // Order status advanced via the same machinery webhooks use.
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        expect.objectContaining({ statusId: 'status-delivered' }),
        'system',
        undefined,
        undefined,
        { courier: 'steadfast' },
      );

      // Sync logged.
      const logCall = prisma.courierDispatchLog.create.mock.calls[0][0].data;
      expect(logCall.status).toBe('SYNCED');
      expect(logCall.orderId).toBe('order-1');
      expect(logCall.consignmentId).toBe('CG-001');
    });

    it('already up to date: refreshes timestamp but still advances the ORDER (heals missed webhooks)', async () => {
      prisma.dispatch.findMany.mockResolvedValue([
        { ...dispatchRow, courierStatus: 'delivered' },
      ]);
      tracking.getDispatchTracking.mockResolvedValue(trackingResult());

      // The order never left Packed — e.g. the pickup webhook was missed and
      // the courier status was only ever recorded.
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        status: { name: 'Packed' }, statusId: 'status-packed', 'status__name': 'Packed', statusName: 'Packed',
      });
      prisma.orderStatus.findFirst.mockResolvedValue({
        id: 'status-delivered',
        name: 'Delivered',
      });

      const summary = await service.syncStatusFromCourier(['d-1']);

      expect(summary.unchanged).toHaveLength(1);
      expect(summary.synced).toHaveLength(0);
      const update = prisma.dispatch.update.mock.calls[0][0];
      expect(update.data.status).toBeUndefined();
      expect(update.data.courierStatus).toBeUndefined();
      expect(update.data.lastSyncedAt).toEqual(expect.any(Date));
      // ORDER status still advanced to the status implied by the courier state.
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        expect.objectContaining({ statusId: 'status-delivered' }),
        'system',
        undefined,
        undefined,
        { courier: 'steadfast' },
      );
      expect(prisma.courierDispatchLog.create.mock.calls[0][0].data.status).toBe('SYNC_UNCHANGED');
    });

    it('unchanged in-transit courierStatus heals a Packed order to Shipping (Pathao race)', async () => {
      prisma.dispatch.findMany.mockResolvedValue([
        { ...dispatchRow, courier: 'pathao', courierStatus: 'order.in-transit' },
      ]);
      tracking.getDispatchTracking.mockResolvedValue(
        trackingResult({ currentStatus: 'order.in-transit' }),
      );
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        status: { name: 'Packed' }, statusId: 'status-packed', 'status__name': 'Packed', statusName: 'Packed',
      });
      prisma.orderStatus.findFirst.mockResolvedValue({
        id: 'status-shipping',
        name: 'Shipping',
      });

      const summary = await service.syncStatusFromCourier(['d-1']);

      expect(summary.unchanged).toHaveLength(1);
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        expect.objectContaining({ statusId: 'status-shipping' }),
        'system',
        undefined,
        undefined,
        { courier: 'pathao' },
      );
    });

    it('fresh in-transit sync maps dispatch to IN_TRANSIT and advances the order to Shipping', async () => {
      prisma.dispatch.findMany.mockResolvedValue([
        { ...dispatchRow, courier: 'pathao' },
      ]);
      tracking.getDispatchTracking.mockResolvedValue(
        trackingResult({ currentStatus: 'in transit' }),
      );
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        status: { name: 'Packed' }, statusId: 'status-packed', 'status__name': 'Packed', statusName: 'Packed',
        timeline: [],
      });
      prisma.orderStatus.findFirst.mockResolvedValue({
        id: 'status-shipping',
        name: 'Shipping',
      });

      const summary = await service.syncStatusFromCourier(['d-1']);

      expect(summary.synced).toHaveLength(1);
      expect(summary.failed).toHaveLength(0);
      const dispatchUpdate = prisma.dispatch.update.mock.calls[0][0];
      expect(dispatchUpdate.data.status).toBe('IN_TRANSIT');
      expect(dispatchUpdate.data.courierStatus).toBe('in transit');
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        expect.objectContaining({ statusId: 'status-shipping' }),
        'system',
        undefined,
        undefined,
        { courier: 'pathao' },
      );
    });

    it('fresh in-transit sync with null pickedUpAt stamps the pickup KPI timestamp', async () => {
      prisma.dispatch.findMany.mockResolvedValue([
        { ...dispatchRow, courier: 'pathao', pickedUpAt: null },
      ]);
      tracking.getDispatchTracking.mockResolvedValue(
        trackingResult({ currentStatus: 'in transit' }),
      );
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        status: { name: 'Packed' }, statusId: 'status-packed', 'status__name': 'Packed', statusName: 'Packed',
      });
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        timeline: [],
      });
      prisma.orderStatus.findFirst.mockResolvedValue({
        id: 'status-shipping',
        name: 'Shipping',
      });

      await service.syncStatusFromCourier(['d-1']);

      const dispatchUpdate = prisma.dispatch.update.mock.calls[0][0];
      expect(dispatchUpdate.data.pickedUpAt).toBeInstanceOf(Date);
    });

    it('fresh delivered sync with null pickedUpAt stamps pickup and delivery timestamps', async () => {
      prisma.dispatch.findMany.mockResolvedValue([
        { ...dispatchRow, pickedUpAt: null, deliveredAt: null },
      ]);
      tracking.getDispatchTracking.mockResolvedValue(trackingResult());
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        status: { name: 'Shipping' },
      });
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        timeline: [],
      });
      prisma.orderStatus.findFirst.mockResolvedValue({
        id: 'status-delivered',
        name: 'Delivered',
      });

      await service.syncStatusFromCourier(['d-1']);

      const dispatchUpdate = prisma.dispatch.update.mock.calls[0][0];
      expect(dispatchUpdate.data.pickedUpAt).toBeInstanceOf(Date);
      expect(dispatchUpdate.data.deliveredAt).toBeInstanceOf(Date);
    });

    it('unchanged in-transit courier status with null pickedUpAt heals the pickup stamp', async () => {
      prisma.dispatch.findMany.mockResolvedValue([
        {
          ...dispatchRow,
          courier: 'pathao',
          courierStatus: 'order.in-transit',
          pickedUpAt: null,
        },
      ]);
      tracking.getDispatchTracking.mockResolvedValue(
        trackingResult({ currentStatus: 'order.in-transit' }),
      );
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        status: { name: 'Shipping' },
      });

      const summary = await service.syncStatusFromCourier(['d-1']);

      expect(summary.unchanged).toHaveLength(1);
      const update = prisma.dispatch.update.mock.calls[0][0];
      expect(update.data.pickedUpAt).toBeInstanceOf(Date);
    });

    it('handles courier API failure safely without touching the dispatch', async () => {
      tracking.getDispatchTracking.mockResolvedValue(
        trackingResult({ error: 'HTTP 500 from steadfast API' }),
      );

      const summary = await service.syncStatusFromCourier(['d-1']);

      expect(summary.failed).toHaveLength(1);
      expect(summary.failed[0].reason).toContain('HTTP 500');
      expect(prisma.dispatch.update).not.toHaveBeenCalled();
      expect(prisma.order.update).not.toHaveBeenCalled();
      expect(prisma.courierDispatchLog.create.mock.calls[0][0].data.status).toBe('SYNC_FAILED');
    });

    it('fails unsupported couriers without calling any API', async () => {
      prisma.dispatch.findMany.mockResolvedValue([
        { ...dispatchRow, courier: 'hoorin' },
      ]);

      const summary = await service.syncStatusFromCourier(['d-1']);

      expect(summary.failed).toHaveLength(1);
      expect(summary.failed[0].reason).toContain('Unsupported courier');
      expect(tracking.getDispatchTracking).not.toHaveBeenCalled();
    });

    it('fails dispatches missing a consignment id', async () => {
      prisma.dispatch.findMany.mockResolvedValue([
        { ...dispatchRow, consignmentId: '' },
      ]);

      const summary = await service.syncStatusFromCourier(['d-1']);

      expect(summary.failed).toHaveLength(1);
      expect(summary.failed[0].reason).toContain('Missing consignment id');
      expect(tracking.getDispatchTracking).not.toHaveBeenCalled();
    });

    it('fails when the courier returns no current status', async () => {
      tracking.getDispatchTracking.mockResolvedValue(
        trackingResult({ currentStatus: '' }),
      );

      const summary = await service.syncStatusFromCourier(['d-1']);

      expect(summary.failed).toHaveLength(1);
      expect(summary.failed[0].reason).toContain('No courier status');
    });

    it('fails when the courier is not configured', async () => {
      tracking.getDispatchTracking.mockResolvedValue(
        trackingResult({ configured: false, currentStatus: 'pending' }),
      );

      const summary = await service.syncStatusFromCourier(['d-1']);

      expect(summary.failed).toHaveLength(1);
      expect(summary.failed[0].reason).toContain('not configured');
      expect(prisma.dispatch.update).not.toHaveBeenCalled();
    });

    it('cancelled with prior progress resolves to RETURN_PENDING (webhook rule)', async () => {
      tracking.getDispatchTracking.mockResolvedValue(
        trackingResult({ currentStatus: 'cancelled' }),
      );
      prisma.dispatch.findFirst.mockResolvedValue({ id: 'd-2', status: 'DELIVERED' });
      prisma.orderStatus.findFirst.mockResolvedValue({
        id: 'status-return-pending',
        name: 'Return Pending',
      });

      const summary = await service.syncStatusFromCourier(['d-1']);

      expect(summary.synced).toHaveLength(1);
      const update = prisma.dispatch.update.mock.calls[0][0];
      expect(update.data.status).toBe('RETURN_PENDING');
      // Order advances to Return Pending, never Cancelled, on courier sync.
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        expect.objectContaining({ statusId: 'status-return-pending' }),
        'system',
        undefined,
        undefined,
        { courier: 'steadfast' },
      );
    });

    it('mapped status null keeps DispatchStatus untouched but still records courier status', async () => {
      tracking.getDispatchTracking.mockResolvedValue(
        trackingResult({ currentStatus: 'some-custom-state' }),
      );

      const summary = await service.syncStatusFromCourier(['d-1']);

      expect(summary.synced).toHaveLength(1);
      const update = prisma.dispatch.update.mock.calls[0][0];
      expect(update.data.courierStatus).toBe('some-custom-state');
      expect(update.data.status).toBeUndefined();
      expect(prisma.order.update.mock.calls[0][0].data.courierStatus).toBe('some-custom-state');
      expect(ordersService.updateStatus).not.toHaveBeenCalled();
    });

    it('stamps dispatch.deliveredAt when a sync reports delivery (KPI event time)', async () => {
      tracking.getDispatchTracking.mockResolvedValue(
        trackingResult({ currentStatus: 'delivered' }),
      );

      await service.syncStatusFromCourier(['d-1']);

      const update = prisma.dispatch.update.mock.calls[0][0];
      expect(update.data.status).toBe('DELIVERED');
      expect(update.data.deliveredAt).toBeInstanceOf(Date);
    });

    it('never moves an existing deliveredAt on a later sync (first write wins)', async () => {
      const originalDeliveredAt = new Date('2025-01-01T00:00:00.000Z');
      prisma.dispatch.findMany.mockResolvedValue([
        { ...dispatchRow, status: 'DELIVERED', deliveredAt: originalDeliveredAt },
      ]);
      tracking.getDispatchTracking.mockResolvedValue(
        trackingResult({ currentStatus: 'delivered' }),
      );

      await service.syncStatusFromCourier(['d-1']);

      const update = prisma.dispatch.update.mock.calls[0][0];
      expect(update.data.deliveredAt).toBeUndefined();
    });

    it('handles multiple couriers in one batch with per-provider behavior', async () => {
      prisma.dispatch.findMany.mockResolvedValue([
        dispatchRow,
        {
          id: 'd-2',
          orderId: 'order-2',
          courier: 'pathao',
          consignmentId: 'CG-002',
          trackingCode: null,
          status: 'DISPATCHED',
          courierStatus: null,
          order: { id: 'order-2', customer: { phone: '01799999999' }, guestPhone: null },
        },
      ]);
      tracking.getDispatchTracking
        .mockResolvedValueOnce(trackingResult()) // steadfast
        .mockResolvedValueOnce(
          trackingResult({
            courier: 'pathao',
            consignmentId: 'CG-002',
            currentStatus: 'order.on-hold',
          }),
        );

      const summary = await service.syncStatusFromCourier(['d-1', 'd-2']);

      expect(tracking.getDispatchTracking).toHaveBeenCalledTimes(2);
      expect(tracking.getDispatchTracking.mock.calls[0][0]).toBe('steadfast');
      expect(tracking.getDispatchTracking.mock.calls[1][0]).toBe('pathao');
      expect(summary.synced).toHaveLength(2);
      // Steadfast → DELIVERED; Pathao event → HOLD
      expect(prisma.dispatch.update.mock.calls[0][0].data.status).toBe('DELIVERED');
      expect(prisma.dispatch.update.mock.calls[1][0].data.status).toBe('HOLD');
    });

    it('fetches a duplicated consignment only once per batch', async () => {
      const second = {
        ...dispatchRow,
        id: 'd-2',
        orderId: 'order-2',
        order: {
          id: 'order-2',
          customer: { phone: '01712345678' },
          guestPhone: null,
        },
      };
      prisma.dispatch.findMany.mockResolvedValue([dispatchRow, second]);
      tracking.getDispatchTracking.mockResolvedValue(trackingResult());

      const summary = await service.syncStatusFromCourier(['d-1', 'd-2']);

      expect(tracking.getDispatchTracking).toHaveBeenCalledTimes(1);
      expect(summary.synced).toHaveLength(2);
    });

    it('marks unknown ids as failed without an API call', async () => {
      prisma.dispatch.findMany.mockResolvedValue([dispatchRow]);
      tracking.getDispatchTracking.mockResolvedValue(trackingResult());

      const summary = await service.syncStatusFromCourier(['d-1', 'missing-id']);

      expect(summary.failed).toHaveLength(1);
      expect(summary.failed[0].reason).toContain('Dispatch not found');
      expect(summary.synced).toHaveLength(1);
    });

    it('never transitions an order that is already Partial (automation stop)', async () => {
      // Courier now reports returned; the order is Partial (automation-stopped).
      tracking.getDispatchTracking.mockResolvedValue(
        trackingResult({ currentStatus: 'returned' }),
      );
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        status: { id: 'status-partial', name: 'Partial' },
      });
      prisma.orderStatus.findFirst.mockResolvedValue({
        id: 'status-return-pending',
        name: 'Return Pending',
      });
      ordersService.updateStatus.mockRejectedValue(
        new BadRequestException('lock'),
      );

      const summary = await service.syncStatusFromCourier(['d-1']);

      // Courier status recorded on dispatch + order, mapped dispatch status set…
      expect(summary.synced).toHaveLength(1);
      expect(prisma.dispatch.update.mock.calls[0][0].data.courierStatus).toBe('returned');
      // Sheet Rule 25: a courier 'returned' label caps at RETURN_PENDING.
      expect(prisma.dispatch.update.mock.calls[0][0].data.status).toBe('RETURN_PENDING');
      // …but the automated order advance was attempted and rejected every time
      // (direct attempt + BFS steps all run under the 'system' actor lock).
      expect(ordersService.updateStatus).toHaveBeenCalled();
      for (const call of (ordersService.updateStatus as jest.Mock).mock.calls) {
        expect(call[0]).toBe('order-1');
        expect(call[2]).toBe('system');
      }
      // The order status must never be touched by the sync.
      for (const call of (prisma.order.update as jest.Mock).mock.calls) {
        expect(call[0].data.statusId).toBeUndefined();
      }
    });
  });

  describe('create — manual dispatch links the order for webhook/tracking resolution', () => {
    beforeEach(() => {
      // SQL create checks order existence (FK) and computes the
      // collectable amount in-query (total 1000 - PAID 250 = 750).
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        total: 1000,
        amount: '750',
        payments: [{ status: 'PAID', amount: 250 }],
      });
      // Duplicate lookup (courier+consignmentId) = none; reload by
      // generated id = the created row (SQL fake fixture boundary).
      prisma.dispatch.findFirst.mockImplementation(async (args: any) =>
        args?.where?.id
          ? {
              id: args.where.id, orderId: 'order-1', courier: 'pathao',
              consignmentId: 'CG-001', trackingCode: null,
              status: 'DISPATCHED', courierAmount: '750',
              productMapping: [], createdAt: new Date(),
              updatedAt: new Date(),
              order__id: 'order-1', order__displayId: 'ORD-1',
              order__total: '1000', order__guestName: 'G',
              order__guestPhone: '01', order__courierStatus: null,
            }
          : null,
      );
    });
    it('writes courierService/courierConsignmentId on the order when not already claimed (Pathao)', async () => {
      prisma.dispatch.create.mockResolvedValue({ id: 'd-new', courier: 'pathao', consignmentId: 'CG-001' });

      await service.create({
        orderId: 'order-1',
        courier: 'pathao',
        consignmentId: 'CG-001',
        trackingCode: 'CG-001',
      });

      expect(prisma.order.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'order-1',
          OR: [
            { courierConsignmentId: null },
            { courierConsignmentId: 'CG-001' },
          ],
        },
        data: {
          courierService: 'pathao',
          courierConsignmentId: 'CG-001',
          courierTrackingCode: 'CG-001',
        },
      });
    });

    it('never overwrites an order already claimed by a different consignment/courier', async () => {

      await service.create({
        orderId: 'order-1',
        courier: 'pathao',
        consignmentId: 'CG-999',
      });

      expect(prisma.order.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'order-1',
            OR: [
              { courierConsignmentId: null },
              { courierConsignmentId: 'CG-999' },
            ],
          },
        }),
      );
    });

    it('links the order even when the dispatch row is flagged as a duplicate', async () => {
      prisma.dispatch.findFirst.mockImplementation(async (args: any) =>
        args?.where?.id
          ? {
              id: args.where.id, orderId: 'order-1', courier: 'pathao',
              consignmentId: 'CG-001', status: 'DISPATCHED',
              courierAmount: '750', productMapping: [],
              createdAt: new Date(), updatedAt: new Date(),
              order__id: 'order-1', order__displayId: 'ORD-1',
              order__total: '1000', order__guestName: 'G',
              order__guestPhone: '01', order__courierStatus: null,
            }
          : { id: 'd-existing', status: 'IN_TRANSIT', consignmentId: 'CG-001' },
      );

      await service.create({
        orderId: 'order-1',
        courier: 'pathao',
        consignmentId: 'CG-001',
      });

      expect(prisma.dispatch.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ flaggedAt: expect.any(Date) }) }),
      );
      expect(prisma.order.updateMany).toHaveBeenCalled();
    });

    it('persists productMapping quantities (whitelist-safe DTO) — drives remaining-fulfillment', async () => {

      await service.create({
        orderId: 'order-1',
        courier: 'pathao',
        consignmentId: 'CG-QTY',
        productMapping: [
          { productVariantId: 'prod-1', productName: 'P1', quantity: 2 },
          { productVariantId: 'prod-2', productName: 'P2', quantity: 1 },
        ],
      });

      // The global ValidationPipe runs with whitelist:true — an undecorated
      // quantity would be stripped silently. This locks the decorated DTO.
      expect(prisma.dispatch.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            productMapping: [
              { productVariantId: 'prod-1', productName: 'P1', quantity: 2 },
              { productVariantId: 'prod-2', productName: 'P2', quantity: 1 },
            ],
          }),
        }),
      );
    });

    it('persists dispatch-time courierAmount via the shared collectable helper', async () => {
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        total: 1000,
        amount: '750',
        payments: [{ status: 'PAID', amount: 250 }],
      });

      await service.create({
        orderId: 'order-1',
        courier: 'pathao',
        consignmentId: 'CG-AMT',
      });
      expect(prisma.dispatch.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ courierAmount: 750 }),
        }),
      );
    });

    it('creates a manual row without identifiers (no duplicate check, NULL consignment)', async () => {
      prisma.dispatch.create.mockResolvedValue({
        id: 'd-manual',
        courier: 'steadfast',
        consignmentId: null,
      });

      await service.create({
        orderId: 'order-1',
        courier: 'steadfast',
      } as any);

      // No consignment to dedupe on — the unique lookup would throw on
      // undefined, so it must be skipped for identifier-less rows.
      expect(
        prisma.dispatch.findFirst.mock.calls.filter(
          ([args]: any[]) => args?.where?.consignmentId,
        ),
      ).toHaveLength(0);
      expect(prisma.dispatch.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            orderId: 'order-1',
            courier: 'steadfast',
          }),
        }),
      );
      const createdData = prisma.dispatch.create.mock.calls[0][0].data;
      expect(createdData.consignmentId ?? null).toBeNull();
    });

    it('treats blank identifier strings as NULL (never hits the unique key)', async () => {
      prisma.dispatch.create.mockResolvedValue({ id: 'd-manual' });

      await service.create({
        orderId: 'order-1',
        courier: 'steadfast',
        consignmentId: '   ',
        trackingCode: '',
      } as any);

      expect(
        prisma.dispatch.findFirst.mock.calls.filter(
          ([args]: any[]) => args?.where?.consignmentId,
        ),
      ).toHaveLength(0);
      const createdData = prisma.dispatch.create.mock.calls[0][0].data;
      expect(createdData.consignmentId).toBeNull();
      expect(createdData.trackingCode ?? null).toBeNull();
    });

    it('allows multiple NULL-identifier manual rows for the same courier (no P2002)', async () => {
      // Postgres treats NULLs as distinct in @@unique([courier, consignmentId]),
      // so any number of identifier-less manual rows may share one courier. A
      // live-DB proof is impossible inside this mocked suite, so this locks the
      // two code properties that make it true instead: blank inputs never reach
      // the unique key as '' ('' would collide) and the unique-where duplicate
      // lookup is skipped for identifier-less rows.
      prisma.dispatch.create
        .mockResolvedValueOnce({ id: 'd-manual-1' })
        .mockResolvedValueOnce({ id: 'd-manual-2' });

      await service.create({ orderId: 'order-1', courier: 'steadfast' } as any);
      await service.create({
        orderId: 'order-1',
        courier: 'steadfast',
        consignmentId: '  ',
        trackingCode: '',
      } as any);

      expect(prisma.dispatch.create).toHaveBeenCalledTimes(2);
      for (const call of prisma.dispatch.create.mock.calls) {
        expect(call[0].data.consignmentId).toBeNull();
      }
      // The unique-where lookup only runs when a real consignment exists —
      // with no lookup and no '' sent, a P2002 cannot occur.
      expect(
        prisma.dispatch.findFirst.mock.calls.filter(
          ([args]: any[]) => args?.where?.consignmentId,
        ),
      ).toHaveLength(0);
    });

    it('identifier-less create stamps courierService but never a consignment claim', async () => {
      prisma.dispatch.create.mockResolvedValue({ id: 'd-manual' });

      await service.create({
        orderId: 'order-1',
        courier: 'steadfast',
      } as any);

      expect(prisma.order.updateMany).toHaveBeenCalled();
      const linkData = prisma.order.updateMany.mock.calls[0][0].data;
      expect(linkData).toMatchObject({ courierService: 'steadfast' });
      expect(linkData).not.toHaveProperty('courierConsignmentId');
    });

    it('identifier-less create keeps the courierAmount helper behavior', async () => {      prisma.dispatch.create.mockResolvedValue({ id: 'd-manual' });
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        total: 1000,
        amount: '750',
        payments: [{ status: 'PAID', amount: 250 }],
      });

      await service.create({
        orderId: 'order-1',
        courier: 'steadfast',
      } as any);
      expect(prisma.dispatch.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ courierAmount: 750 }),
        }),
      );
    });
  });

  describe('manual dispatch cancel', () => {
    it('releases the order reservation through the shared cancel routine', async () => {
      prisma.dispatch.findFirst
        .mockResolvedValueOnce({
          id: 'd-1',
          status: 'DISPATCHED',
          orderId: 'order-1',
          courier: 'pathao',
          pickedUpAt: null,
          deliveredAt: null,
        })
        .mockResolvedValueOnce({
          id: 'd-1',
          status: 'CANCELLED',
          orderId: 'order-1',
          courier: 'pathao',
        });
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        trashedAt: null,
        status: { name: 'Confirmed' },
        timeline: [],
        items: [],
      });
      prisma.orderStatus.findFirst.mockResolvedValue({
        id: 'st-cancelled',
        name: 'Cancelled',
      });

      await service.updateStatus('d-1', 'CANCELLED', 'staff-1');

      // SQL path: dispatchCancelOrder releases the reservation in the
      // same tx as the order status claim (no separate service call).
      expect(prisma.order.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'order-1' },
          data: expect.objectContaining({ statusId: 'st-cancelled' }),
        }),
      );
    });
  });
});