import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
import { DATABASE_SERVICE } from '../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { CourierWebhookService } from './courier-webhook.service';
import { CourierManagerService } from './courier-manager.service';
import { PrismaService } from '../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { CancelReturnStockService } from '../stock/cancel-return-stock.service';

/**
 * AUTHORITATIVE BUSINESS RULE (PARTIAL):
 *  - Rule A: PARTIAL from ANY courier → order becomes 'Partial' automatically.
 *  - Rule B: 'Partial' is automation-stopped — no webhook, replay, courier
 *    sync or reconciliation may move it; only manual staff action may.
 */
describe('CourierWebhookService — PARTIAL rules', () => {
  let service: CourierWebhookService;
  let prisma: any;
  let ordersService: any;

  const order = {
    id: 'order-1',
    status: { id: 'status-shipping', name: 'Shipping' },
    courierStatus: 'shipping',
    courierTrackingCode: null,
    courierConsignmentId: 'CG-1',
    displayId: 'INV-1',
    courierService: 'redx',
  };

  const partialStatus = { id: 'status-partial', name: 'Partial' };
  const deliveredStatus = { id: 'status-delivered', name: 'Delivered' };

  beforeEach(async () => {
    prisma = {
      order: {
        findFirst: jest.fn().mockResolvedValue(order),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(order),
        update: jest.fn().mockResolvedValue({}),
      },
      orderStatus: {
        findFirst: jest.fn().mockResolvedValue(partialStatus),
      },
      dispatch: {
        upsert: jest.fn().mockResolvedValue({}),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        // Chunk 1, Piece A: refreshOrderRecognition reads MAX(deliveredAt).
        aggregate: jest.fn().mockResolvedValue({ _max: { deliveredAt: null } }),
      },
      courierDispatchLog: {
        create: jest.fn().mockResolvedValue({}),
      },
      courierWebhookLog: {
        create: jest.fn().mockResolvedValue({}),
      },
      // Chunk 1, Piece A: upsertDispatch re-derives the order's recognition
      // columns in a short transaction after stamping deliveredAt. The
      // callback receives the prisma mock itself (same pattern as
      // dispatch.service.spec); the order fixture carries timeline: [] and
      // no stored dates, so the refresh is a no-op skip here.
      $transaction: jest.fn((cb: any) => cb(prisma)),
    };
    ordersService = {
      updateStatus: jest.fn().mockResolvedValue({}),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CourierWebhookService,
        ...(() => { const __p = attachSqlFake(prisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        { provide: OrdersService, useValue: ordersService },
        { provide: CourierManagerService, useValue: { getSteadfastReturnStatus: jest.fn() } },
        { provide: CancelReturnStockService, useValue: { restoreForOrder: jest.fn() } },
      ],
    }).compile();

    service = module.get<CourierWebhookService>(CourierWebhookService);
  });

  describe('Rule A — PARTIAL from any courier advances the order to Partial', () => {
    it('Steadfast partial_delivered → dispatch PARTIAL → order Partial', async () => {
      prisma.orderStatus.findFirst.mockResolvedValue(partialStatus);

      const result = await service.handleSteadfast({
        notification_type: 'status_change',
        consignment_id: 'CG-1',
        status: 'partial_delivered',
      });

      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'PARTIAL' }),
        }),
      );
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        { statusId: 'status-partial' },
        'system',
        undefined,
        undefined,
        { courier: 'steadfast' },
      );
    });

    it('Steadfast partial_delivered_approval_pending → dispatch PARTIAL too (official docs)', async () => {
      prisma.orderStatus.findFirst.mockResolvedValue(partialStatus);

      const result = await service.handleSteadfast({
        notification_type: 'delivery_status',
        consignment_id: 'CG-1',
        status: 'partial_delivered_approval_pending',
      });

      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'PARTIAL' }),
        }),
      );
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        { statusId: 'status-partial' },
        'system',
        undefined,
        undefined,
        { courier: 'steadfast' },
      );
    });

    it('Steadfast unknown_approval_pending is skipped (no forced status)', async () => {
      const result = await service.handleSteadfast({
        notification_type: 'delivery_status',
        consignment_id: 'CG-1',
        status: 'unknown_approval_pending',
      });

      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).not.toHaveBeenCalled();
      expect(ordersService.updateStatus).not.toHaveBeenCalled();
    });

    it('Steadfast delivered_approval_pending keeps the dispatch at rider stage', async () => {
      const result = await service.handleSteadfast({
        notification_type: 'delivery_status',
        consignment_id: 'CG-1',
        status: 'delivered_approval_pending',
      });

      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'ASSIGNED_TO_RIDER' }),
        }),
      );
    });

    it('Pathao order.partial-delivery → dispatch PARTIAL → order Partial', async () => {
      prisma.orderStatus.findFirst.mockResolvedValue(partialStatus);

      await service.handlePathao({
        event: 'order.partial-delivery',
        consignment_id: 'CG-1',
      });

      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'PARTIAL' }),
        }),
      );
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        { statusId: 'status-partial' },
        'system',
        undefined,
        undefined,
        { courier: 'pathao' },
      );
    });

    it('RedX delivered + partial-delivery delivery type → dispatch PARTIAL → order Partial', async () => {
      prisma.orderStatus.findFirst.mockResolvedValue(partialStatus);

      await service.handleRedx({
        tracking_number: 'TN-1',
        invoice_number: 'INV-1',
        status: 'delivered',
        delivery_type: 'partial-delivery',
        message_en: 'Partially delivered',
      });

      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'PARTIAL' }),
        }),
      );
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        { statusId: 'status-partial' },
        'system',
        undefined,
        undefined,
        { courier: 'redx' },
      );
    });

    it('RedX raw partial status → dispatch PARTIAL → order Partial', async () => {
      prisma.orderStatus.findFirst.mockResolvedValue(partialStatus);

      await service.handleRedx({
        tracking_number: 'TN-1',
        status: 'partial',
      });

      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'PARTIAL' }),
        }),
      );
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        { statusId: 'status-partial' },
        'system',
        undefined,
        undefined,
        { courier: 'redx' },
      );
    });

    it('Carrybee order.partial-delivery → dispatch PARTIAL → order Partial', async () => {
      prisma.orderStatus.findFirst.mockResolvedValue(partialStatus);

      await service.handleCarrybee({
        event: 'order.partial-delivery',
        consignment_id: 'CG-1',
      });

      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'PARTIAL' }),
        }),
      );
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        { statusId: 'status-partial' },
        'system',
        undefined,
        undefined,
        { courier: 'carrybee' },
      );
    });
  });

  describe('Order resolution — Steadfast webhook', () => {
    it('primary lookup by order.courierConsignmentId still wins', async () => {
      const result = await service.handleSteadfast({
        notification_type: 'delivery_status',
        consignment_id: 'CG-1',
        status: 'delivered',
      });

      expect(prisma.order.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            courierConsignmentId: 'CG-1',
            trashedAt: null,
          }),
        }),
      );
      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalled();
      // Primary hit → order-resolution fallbacks never run (the post-match
      // manual-row fill uses orderId-keyed lookups, never the registry shape).
      const registryLookups = (prisma.dispatch.findFirst as jest.Mock).mock.calls.filter(
        (call) => call[0]?.where?.order,
      );
      expect(registryLookups).toEqual([]);
    });

    it('falls back to the Dispatch registry when Order.courierConsignmentId is unset (manual dispatch)', async () => {
      prisma.order.findFirst.mockResolvedValueOnce(null); // order column miss
      prisma.dispatch.findFirst.mockResolvedValueOnce({
        orderId: 'order-1',
      });
      prisma.order.findFirst.mockResolvedValueOnce(order);
      prisma.orderStatus.findFirst.mockResolvedValue(deliveredStatus);

      const result = await service.handleSteadfast({
        notification_type: 'delivery_status',
        consignment_id: 'CG-1',
        status: 'delivered',
      });

      expect(prisma.dispatch.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            courier: 'steadfast',
            consignmentId: 'CG-1',
          }),
        }),
      );
      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'DELIVERED' }),
        }),
      );
    });

    it('falls back to the documented invoice identifier (order.displayId)', async () => {
      prisma.order.findFirst
        .mockResolvedValueOnce(null) // order.courierConsignmentId miss
        .mockResolvedValueOnce(order); // invoice → displayId hit
      prisma.dispatch.findFirst.mockResolvedValue(null); // no dispatch row
      prisma.orderStatus.findFirst.mockResolvedValue(deliveredStatus);

      const result = await service.handleSteadfast({
        notification_type: 'delivery_status',
        consignment_id: 'CG-1',
        invoice: 'INV-1',
        status: 'delivered',
      });

      // invoice lookup is the 2nd order.findFirst call (primary miss → invoice hit)
      expect(prisma.order.findFirst).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: expect.objectContaining({
            displayId: 'INV-1',
            courierService: 'steadfast',
          }),
        }),
      );
      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalled();
    });

    it('trims whitespace from consignment_id before lookup', async () => {
      const result = await service.handleSteadfast({
        notification_type: 'delivery_status',
        consignment_id: '  CG-1  ',
        status: 'delivered',
      });

      expect(prisma.order.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ courierConsignmentId: 'CG-1' }),
        }),
      );
      expect(result.status).toBe('success');
    });

    it('records an UNMATCHED dispatch when every source misses (2026-11-01: no longer dropped as 404)', async () => {
      prisma.order.findFirst.mockResolvedValue(null); // consignment + invoice miss
      prisma.dispatch.findFirst.mockResolvedValue(null);

      const result = await service.handleSteadfast({
        notification_type: 'delivery_status',
        consignment_id: 'UNKNOWN-99',
        invoice: 'INV-MISSING',
        status: 'delivered',
      });
      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            orderId: null,
            courier: 'steadfast',
            consignmentId: 'UNKNOWN-99',
            courierInvoiceRef: 'INV-MISSING',
          }),
        }),
      );
      expect(ordersService.updateStatus).not.toHaveBeenCalled();
    });
  });

  describe('Order resolution — Pathao webhook', () => {
    const pathaoOrder = {
      id: 'order-1',
      status: { id: 'status-pending', name: 'Shipping' },
      courierConsignmentId: 'P-CG-1',
      displayId: 'INV-1',
      courierService: 'pathao',
    };

    it('primary lookup by order.courierConsignmentId still wins', async () => {
      prisma.order.findFirst.mockResolvedValue(pathaoOrder);
      prisma.dispatch.findFirst.mockResolvedValue(null);
      prisma.orderStatus.findFirst.mockResolvedValue(deliveredStatus);

      const result = await service.handlePathao({
        event: 'order.delivered',
        consignment_id: 'P-CG-1',
      });

      expect(prisma.order.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            courierConsignmentId: 'P-CG-1',
            trashedAt: null,
          }),
        }),
      );
      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalled();
      // Primary hit → order-resolution fallbacks never run (the post-match
      // manual-row fill uses orderId-keyed lookups, never the registry shape).
      const registryLookups = (prisma.dispatch.findFirst as jest.Mock).mock.calls.filter(
        (call) => call[0]?.where?.order,
      );
      expect(registryLookups).toEqual([]);
    });

    it('falls back to the Dispatch registry when Order.courierConsignmentId is unset (manual dispatch list)', async () => {
      prisma.order.findFirst.mockResolvedValueOnce(null); // order column miss
      prisma.dispatch.findFirst.mockResolvedValueOnce({
        orderId: 'order-1',
      });
      prisma.order.findFirst.mockResolvedValueOnce(order);
      prisma.orderStatus.findFirst.mockResolvedValue(deliveredStatus);

      const result = await service.handlePathao({
        event: 'order.delivered',
        consignment_id: 'P-CG-9',
      });

      expect(prisma.dispatch.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            courier: 'pathao',
            consignmentId: 'P-CG-9',
          }),
        }),
      );
      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'DELIVERED' }),
        }),
      );
    });

    it('falls back to the documented merchant_order_id (order.displayId)', async () => {
      prisma.order.findFirst
        .mockResolvedValueOnce(null) // order.courierConsignmentId miss
        .mockResolvedValueOnce(pathaoOrder); // merchant_order_id → displayId hit
      prisma.dispatch.findFirst.mockResolvedValue(null); // no dispatch row
      prisma.orderStatus.findFirst.mockResolvedValue(deliveredStatus);

      const result = await service.handlePathao({
        event: 'order.delivered',
        consignment_id: 'P-CG-9',
        merchant_order_id: 'INV-1',
      });

      expect(prisma.order.findFirst).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: expect.objectContaining({
            displayId: 'INV-1',
            courierService: 'pathao',
          }),
        }),
      );
      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalled();
    });

    it('records an UNMATCHED dispatch when every source misses (2026-11-01: no longer dropped as 404)', async () => {
      prisma.order.findFirst.mockResolvedValue(null);
      prisma.dispatch.findFirst.mockResolvedValue(null);

      const result = await service.handlePathao({
        event: 'order.delivered',
        consignment_id: 'UNKNOWN-99',
      });
      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            orderId: null,
            courier: 'pathao',
            consignmentId: 'UNKNOWN-99',
          }),
        }),
      );
      expect(ordersService.updateStatus).not.toHaveBeenCalled();
    });
  });

  describe('Consignment auto-connect (2026-11-01)', () => {
    it('pathao: a new consignment under a dispatched original\u2019s invoice routes to its unshipped exchange', async () => {
      const original = {
        ...order,
        id: 'order-1',
        displayId: 'ORD-100',
        courierService: 'pathao',
        courierConsignmentId: 'PH-ORIGINAL',
      };
      const exchange = {
        ...order,
        id: 'ex-1',
        displayId: 'Ex-200',
        kind: 'EXCHANGE',
        courierService: 'pathao',
        courierConsignmentId: null,
      };
      // Consignment + registry miss; the invoice identifies the original.
      prisma.order.findFirst.mockImplementation((args: any) =>
        args?.where?.displayId ? original : null,
      );
      prisma.order.findMany.mockResolvedValue([exchange]);
      prisma.dispatch.findFirst.mockResolvedValue(null);
      // Original already has its own pathao dispatch; the exchange has none.
      prisma.dispatch.count.mockImplementation((args: any) =>
        args?.where?.orderId === 'order-1' ? 1 : 0,
      );

      const result = await service.handlePathao({
        event: 'order.created',
        consignment_id: 'PH-EXCHANGE',
        merchant_order_id: 'ORD-100',
      });

      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            orderId: 'ex-1',
            courier: 'pathao',
            consignmentId: 'PH-EXCHANGE',
          }),
        }),
      );
    });

    it('pathao: the same invoice routes to the ORIGINAL while it has no dispatch of its own', async () => {
      const original = {
        ...order,
        id: 'order-1',
        displayId: 'ORD-100',
        courierService: 'pathao',
        courierConsignmentId: null,
      };
      prisma.order.findFirst.mockImplementation((args: any) =>
        args?.where?.displayId ? original : null,
      );
      prisma.order.findFirst.mockResolvedValue(original);
      prisma.order.findMany.mockResolvedValue([
        { ...original, id: 'ex-1', displayId: 'Ex-200', kind: 'EXCHANGE' },
      ]);
      prisma.dispatch.findFirst.mockResolvedValue(null);
      prisma.dispatch.count.mockResolvedValue(0);

      const result = await service.handlePathao({
        event: 'order.created',
        consignment_id: 'PH-PANEL',
        merchant_order_id: 'ORD-100',
      });

      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            orderId: 'order-1',
            consignmentId: 'PH-PANEL',
          }),
        }),
      );
    });
  });

  describe('Pathao skip-statuses record raw state without forcing a workflow change', () => {
    beforeEach(() => {
      // The "all sources miss" test above leaves findFirst → null; the raw
      // record path needs the order resolvable.
      prisma.order.findFirst.mockResolvedValue(order);
    });

    // Task 3 (owner-locked F7): pickup-failed is a real PICKUP_FAILED
    // workflow state (record attempt + reason + alert) — no longer the
    // record-only skip path. Owner ruling 2026-10-30: the ORDER status is
    // NOT moved (the parcel never left). delivery-failed stays record-only.
    it('order.pickup-failed: upserts PICKUP_FAILED + order status UNCHANGED', async () => {
      prisma.order.findFirst.mockResolvedValue({
        ...order,
        status: { id: 'status-packed', name: 'Packed' },
        timeline: [],
      });
      prisma.order.findFirst.mockResolvedValue({
        ...order,
        status: { id: 'status-packed', name: 'Packed' },
      });
      prisma.orderStatus.findFirst.mockResolvedValue({
        id: 'status-shipping',
        name: 'Shipping',
      });

      const result = await service.handlePathao({
        event: 'order.pickup-failed',
        consignment_id: 'CG-1',
        reason: 'Rider could not reach pickup point',
        attempt: 1,
      });

      expect(result.status).toBe('success');
      // Order courier status recorded verbatim…
      const orderUpdate = (prisma.order.update as jest.Mock).mock.calls[0];
      expect(orderUpdate[0].data.courierStatus).toBe('order.pickup-failed');
      // …dispatch moves to the PICKUP_FAILED workflow state (same row —
      // staff can retry/update it; never CANCELLED)…
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'PICKUP_FAILED' }),
        }),
      );
      // …timeline carries the attempt + reason (staff alert surface)…
      const timelineWrite = (prisma.order.update as jest.Mock).mock.calls.find(
        (c: any) => c[0]?.data?.timeline,
      );
      const notes = JSON.stringify(timelineWrite[0].data.timeline);
      expect(notes).toContain('Rider could not reach pickup point');
      expect(notes).toContain('1');
      // …and the order status is NOT advanced (owner ruling 2026-10-30):
      // a failed pickup means the parcel never left, so the order keeps
      // its current status (here: Packed).
      expect(ordersService.updateStatus).not.toHaveBeenCalled();
    });

    it('order.delivery-failed: records courierStatus + timeline, never forces RETURN_PENDING', async () => {
      const result = await service.handlePathao({
        event: 'order.delivery-failed',
        consignment_id: 'CG-1',
        reason: 'Customer not reachable',
      });

      expect(result.status).toBe('success');
      const orderUpdate = (prisma.order.update as jest.Mock).mock.calls[0];
      expect(orderUpdate[0].data.courierStatus).toBe('order.delivery-failed');
      const upsertCalls = (prisma.dispatch.upsert as jest.Mock).mock.calls;
      if (upsertCalls.length > 0) {
        expect(upsertCalls[0][0].update.status).toBeUndefined();
      }
      expect(ordersService.updateStatus).not.toHaveBeenCalled();
    });

    it('order.updated (informational) is recorded the same way', async () => {
      const result = await service.handlePathao({
        event: 'order.updated',
        consignment_id: 'CG-1',
      });

      expect(result.status).toBe('success');
      const orderUpdate = (prisma.order.update as jest.Mock).mock.calls[0];
      expect(orderUpdate[0].data.courierStatus).toBe('order.updated');
      expect(ordersService.updateStatus).not.toHaveBeenCalled();
    });
  });

  describe('Pathao picked/in-transit guarantee the order reaches Shipping', () => {
    beforeEach(() => {
      // Order behind the courier: webhook (or pickup event) missed, order
      // still Packed while the courier already has the parcel.
      prisma.order.findFirst.mockResolvedValue({
        ...order,
        status: { id: 'status-packed', name: 'Packed' },
      });
      prisma.order.findFirst.mockResolvedValue({
        ...order,
        status: { id: 'status-packed', name: 'Packed' },
        timeline: [],
      });
      prisma.orderStatus.findFirst.mockResolvedValue({
        id: 'status-shipping',
        name: 'Shipping',
      });
    });

    it('order.picked → dispatch PICKED_UP → order advances Packed → Shipping', async () => {
      const result = await service.handlePathao({
        event: 'order.picked',
        consignment_id: 'CG-1',
      });

      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'PICKED_UP' }),
        }),
      );
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        expect.objectContaining({ statusId: 'status-shipping' }),
        'system',
        undefined,
        undefined,
        { courier: 'pathao' },
      );
    });

    it('order.picked stamps dispatch.pickedUpAt so pickup KPIs have an event time', async () => {
      await service.handlePathao({
        event: 'order.picked',
        consignment_id: 'CG-1',
      });

      // First write wins: only stamped while still null.
      expect(prisma.dispatch.updateMany).toHaveBeenCalledWith({
        where: {
          courier: 'pathao',
          consignmentId: 'CG-1',
          pickedUpAt: null,
        },
        data: { pickedUpAt: expect.any(Date) },
      });
    });

    it('order.in-transit with null pickedUpAt stamps the pickup KPI timestamp (skipped pickup webhook)', async () => {
      await service.handlePathao({
        event: 'order.in-transit',
        consignment_id: 'CG-1',
      });

      expect(prisma.dispatch.updateMany).toHaveBeenCalledWith({
        where: {
          courier: 'pathao',
          consignmentId: 'CG-1',
          pickedUpAt: null,
        },
        data: { pickedUpAt: expect.any(Date) },
      });
    });

    it('never overwrites an existing pickedUpAt (first write wins via null guard)', async () => {
      await service.handlePathao({
        event: 'order.in-transit',
        consignment_id: 'CG-1',
      });

      // The where clause must require pickedUpAt: null so a repeated
      // post-pickup event cannot move the original KPI event time.
      const calls = prisma.dispatch.updateMany.mock.calls.filter((c: any) =>
        c[0]?.data && 'pickedUpAt' in c[0].data,
      );
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) {
        expect(c[0].where.pickedUpAt).toBeNull();
      }
    });

    it('order.delivered stamps both pickedUpAt and deliveredAt when null', async () => {
      await service.handlePathao({
        event: 'order.delivered',
        consignment_id: 'CG-1',
      });

      expect(prisma.dispatch.updateMany).toHaveBeenCalledWith({
        where: {
          courier: 'pathao',
          consignmentId: 'CG-1',
          pickedUpAt: null,
        },
        data: { pickedUpAt: expect.any(Date) },
      });
      expect(prisma.dispatch.updateMany).toHaveBeenCalledWith({
        where: {
          courier: 'pathao',
          consignmentId: 'CG-1',
          deliveredAt: null,
        },
        data: { deliveredAt: expect.any(Date) },
      });
    });

    it('order.in-transit → dispatch IN_TRANSIT → order advances Packed → Shipping (missed picked webhook)', async () => {
      const result = await service.handlePathao({
        event: 'order.in-transit',
        consignment_id: 'CG-1',
      });

      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'IN_TRANSIT' }),
        }),
      );
      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        expect.objectContaining({ statusId: 'status-shipping' }),
        'system',
        undefined,
        undefined,
        { courier: 'pathao' },
      );
    });

    it('order.at-the-sorting-hub → dispatch IN_TRANSIT → order Shipping', async () => {
      await service.handlePathao({
        event: 'order.at-the-sorting-hub',
        consignment_id: 'CG-1',
      });

      expect(ordersService.updateStatus).toHaveBeenCalledWith(
        'order-1',
        expect.objectContaining({ statusId: 'status-shipping' }),
        'system',
        undefined,
        undefined,
        { courier: 'pathao' },
      );
    });
  });

  describe('Rule B — Partial order is automation-stopped', () => {
    it('a Delivered webhook on a Partial order locks the ORDER but still updates the DISPATCH (Steadfast)', async () => {
      // Order is already Partial; the OrdersService lock rejects the advance.
      prisma.order.findFirst.mockResolvedValue({
        ...order,
        status: { id: 'status-partial', name: 'Partial' },
      });
      prisma.orderStatus.findFirst.mockResolvedValue(deliveredStatus);
      ordersService.updateStatus.mockRejectedValue(
        new BadRequestException(
          'Order is Partial: automated processes cannot change its status. It must be changed manually.',
        ),
      );

      const result = await service.handleSteadfast({
        notification_type: 'status_change',
        consignment_id: 'CG-1',
        status: 'delivered',
      });

      expect(result.status).toBe('success');
      // ORDER status must never move…
      const orderUpdates = (prisma.order.update as jest.Mock).mock.calls;
      for (const call of orderUpdates) {
        expect(call[0].data.statusId).toBeUndefined();
      }
      // …but the DISPATCH status keeps tracking the courier automatically.
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ status: 'DELIVERED' }),
        }),
      );
      expect(ordersService.updateStatus).not.toHaveBeenCalled();
    });

    it('a Returned webhook replay on a Partial order never transitions it (Pathao)', async () => {
      prisma.order.findFirst.mockResolvedValue({
        ...order,
        status: { id: 'status-partial', name: 'Partial' },
      });
      ordersService.updateStatus.mockRejectedValue(
        new BadRequestException('lock'),
      );

      await service.handlePathao({
        event: 'order.returned',
        consignment_id: 'CG-1',
      });

      const orderUpdates = (prisma.order.update as jest.Mock).mock.calls;
      for (const call of orderUpdates) {
        expect(call[0].data.statusId).toBeUndefined();
      }
    });

    it('a Cancelled webhook on a Partial order never transitions it (RedX)', async () => {
      prisma.order.findFirst.mockResolvedValue({
        ...order,
        status: { id: 'status-partial', name: 'Partial' },
      });
      ordersService.updateStatus.mockRejectedValue(
        new BadRequestException('lock'),
      );

      await service.handleRedx({
        tracking_number: 'TN-1',
        status: 'cancelled',
      });

      const orderUpdates = (prisma.order.update as jest.Mock).mock.calls;
      for (const call of orderUpdates) {
        expect(call[0].data.statusId).toBeUndefined();
      }
    });

    it('a PARTIAL replay on a Partial order is a no-op for order status (Carrybee)', async () => {
      prisma.order.findFirst.mockResolvedValue({
        ...order,
        status: { id: 'status-partial', name: 'Partial' },
      });
      prisma.orderStatus.findFirst.mockResolvedValue(partialStatus);
      ordersService.updateStatus.mockRejectedValue(
        new BadRequestException('lock'),
      );

      await service.handleCarrybee({
        event: 'order.partial-delivery',
        consignment_id: 'CG-1',
      });

      const orderUpdates = (prisma.order.update as jest.Mock).mock.calls;
      for (const call of orderUpdates) {
        expect(call[0].data.statusId).toBeUndefined();
      }
    });
  });

  describe('Manual-row identifier autofill (Task 4)', () => {
    beforeEach(() => {
      prisma.dispatch.update = jest.fn().mockResolvedValue({});
    });

    it('steadfast invoice→displayId match fills the NULL-identifier manual row', async () => {
      const manualOrder = {
        ...order,
        id: 'order-9',
        displayId: 'ORD-9',
        courierService: 'steadfast',
        courierConsignmentId: null,
        status: { id: 'status-packed', name: 'Packed' },
      };
      // Direct consignment lookup misses (manual row never stamped the order);
      // the invoice fallback resolves via displayId.
      prisma.order.findFirst.mockImplementation((args: any) =>
        args?.where?.displayId ? manualOrder : null,
      );
      prisma.order.findFirst.mockResolvedValue(manualOrder);
      prisma.orderStatus.findFirst.mockResolvedValue(deliveredStatus);
      // Registry has no consignment row; exactly one NULL-identifier manual row.
      prisma.dispatch.findFirst.mockImplementation((args: any) =>
        args?.where?.orderId
          ? { id: 'manual-1', orderId: 'order-9', courier: 'steadfast', consignmentId: null }
          : null,
      );

      const result = await service.handleSteadfast({
        notification_type: 'status_change',
        consignment_id: 'SF-9',
        invoice: 'ORD-9',
        status: 'delivered',
      });

      expect(result.status).toBe('success');
      expect(prisma.dispatch.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'manual-1' },
          data: expect.objectContaining({ consignmentId: 'SF-9' }),
        }),
      );
    });

    it('pathao merchant_order_id→displayId match fills the NULL-identifier manual row', async () => {
      const manualOrder = {
        ...order,
        id: 'order-9',
        displayId: 'ORD-9',
        courierService: 'pathao',
        courierConsignmentId: null,
        status: { id: 'status-packed', name: 'Packed' },
      };
      // Direct consignment lookup misses (manual row never stamped the order);
      // the merchant_order_id fallback resolves via displayId.
      prisma.order.findFirst.mockImplementation((args: any) =>
        args?.where?.displayId ? manualOrder : null,
      );
      prisma.order.findFirst.mockResolvedValue(manualOrder);
      prisma.orderStatus.findFirst.mockResolvedValue(deliveredStatus);
      // Registry has no consignment row; exactly one NULL-identifier manual row.
      prisma.dispatch.findFirst.mockImplementation((args: any) =>
        args?.where?.orderId
          ? { id: 'manual-1', orderId: 'order-9', courier: 'pathao', consignmentId: null }
          : null,
      );

      const result = await service.handlePathao({
        consignment_id: 'PH-9',
        merchant_order_id: 'ORD-9',
        event: 'order.delivered',
      });

      expect(result.status).toBe('success');
      expect(prisma.dispatch.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'manual-1' },
          data: expect.objectContaining({ consignmentId: 'PH-9' }),
        }),
      );
    });

    it('redx invoice_number→displayId match fills the NULL-identifier manual row', async () => {
      const manualOrder = {
        ...order,
        id: 'order-9',
        displayId: 'ORD-9',
        courierService: 'redx',
        courierConsignmentId: null,
        courierTrackingCode: null,
        status: { id: 'status-packed', name: 'Packed' },
      };
      // Direct tracking-code lookup misses (manual row never stamped the
      // order); the invoice_number fallback resolves via displayId.
      prisma.order.findFirst.mockImplementation((args: any) =>
        args?.where?.displayId ? manualOrder : null,
      );
      prisma.order.findFirst.mockResolvedValue(manualOrder);
      prisma.orderStatus.findFirst.mockResolvedValue(deliveredStatus);
      // Registry has no consignment row; exactly one NULL-identifier manual row.
      prisma.dispatch.findFirst.mockImplementation((args: any) =>
        args?.where?.orderId
          ? { id: 'manual-1', orderId: 'order-9', courier: 'redx', consignmentId: null }
          : null,
      );

      const result = await service.handleRedx({
        tracking_number: 'RX-9',
        invoice_number: 'ORD-9',
        status: 'delivered',
      });

      expect(result.status).toBe('success');
      expect(prisma.dispatch.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'manual-1' },
          data: expect.objectContaining({ consignmentId: 'RX-9' }),
        }),
      );
    });

    it('skips the fill when a dispatch row already owns the consignment', async () => {
      prisma.order.findFirst.mockResolvedValue(order);
      // Registry/existing row owns CG-1 — the manual fill must not run.
      prisma.dispatch.findFirst.mockResolvedValue({
        id: 'd-owned',
        orderId: 'order-1',
        courier: 'steadfast',
        consignmentId: 'CG-1',
      });

      await service.handleSteadfast({
        notification_type: 'status_change',
        consignment_id: 'CG-1',
        status: 'delivered',
      });

      expect(prisma.dispatch.update).not.toHaveBeenCalled();
      expect(prisma.dispatch.upsert).toHaveBeenCalled();
    });

    it('carrybee with no match records an UNMATCHED dispatch (2026-11-01)', async () => {
      prisma.order.findFirst.mockResolvedValue(null);
      prisma.dispatch.findFirst.mockResolvedValue(null);
      const warnSpy = jest.spyOn((service as any).logger, 'warn');

      const result = await service.handleCarrybee({
        event: 'order.delivered',
        consignment_id: 'CB-NOPE',
      });
      expect(result.status).toBe('success');
      expect(prisma.dispatch.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            orderId: null,
            courier: 'carrybee',
            consignmentId: 'CB-NOPE',
          }),
        }),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('UNMATCHED'),
      );
      warnSpy.mockRestore();
    });
  });
});