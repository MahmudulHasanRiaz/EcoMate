import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
import { DATABASE_SERVICE } from '../database/database.module';
installTenantContext();
import { Test } from '@nestjs/testing';
import { StockReconciliationService } from './stock-reconciliation.service';
import { PrismaService } from '../prisma/prisma.service';
import { OrderStockDeductService } from './order-stock-deduct.service';
import { CancelReturnStockService } from './cancel-return-stock.service';
import { StockService } from './stock.service';
import { StockRouterService } from './stock-router.service';

describe('StockReconciliationService', () => {
  let service: StockReconciliationService;
  let prisma: any;
  let cancelReturnStock: any;
  let orderStockDeduct: any;
  let stockService: any;
  let stockRouter: any;

  const manage = (productId: string, variantId: string | null, qty: number) =>
    variantId
      ? {
          id: variantId,
          managedStockQuantity: qty, stock: qty, reservedStock: 3,
          manageStock: true,
          productId,
        }
      : {
          id: productId,
          managedStockQuantity: qty, stock: qty, reservedStock: 3,
          manageStock: true,
        };
  const manageMock = (productId: string, variantId: string | null, qty: number) =>
    () => Promise.resolve(manage(productId, variantId, qty));

  beforeEach(async () => {
    prisma = {
      order: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue({ status: { name: 'Delivered' } }),
      },
      orderItem: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      orderItemComboComponent: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      comboComponentPhysicalReservation: { get findUnique() { return (this as any).findFirst; },
        findMany: jest.fn().mockResolvedValue([]),
      },
      physicalReservation: { get findUnique() { return (this as any).findFirst; },
        findMany: jest.fn().mockResolvedValue([]),
      },
      physicalInventory: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      managedStockLedger: { findMany: jest.fn().mockResolvedValue([]) },
      physicalInventoryLedger: { findMany: jest.fn().mockResolvedValue([]) },
      orderStockCycle: { findMany: jest.fn().mockResolvedValue([]) },
      productVariant: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      product: {
        findMany: jest.fn().mockImplementation(async () => { const r = await prisma.product.findFirst(); return r ? [r] : []; }),
        findFirst: jest.fn().mockResolvedValue({ manageStock: true, managedStockQuantity: 0 }),
      },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    cancelReturnStock = { restoreForOrder: jest.fn().mockResolvedValue(undefined) }; cancelReturnStock.restoreForOrderPinned = jest.fn().mockImplementation(async (...a: any[]) => cancelReturnStock.restoreForOrder(a[1] ?? a[0]));
    // deductForOrder now reports movement (DeductForOrderResult); the heal
    // labels 'deducted' only when it moved. Default mock: one unit moved.
    orderStockDeduct = {
      deductForOrder: jest.fn().mockResolvedValue({ moved: true, managedDeductedUnits: 1, physicalFulfilledUnits: 0 }),
      deductForOrderPinned: jest.fn().mockImplementation(async (...a: any[]) => orderStockDeduct.deductForOrder(...a)),
    };
    stockService = {
      release: jest.fn().mockResolvedValue(undefined),
      deduct: jest.fn().mockResolvedValue(undefined),
    };
    stockRouter = {
      isInventoryManagementEnabled: jest.fn().mockResolvedValue(false),
      resolve: jest.fn().mockReturnValue({ ms: 'deduct', pi: 'skip', msConditionalOnSync: false }),
    };

    const module = await Test.createTestingModule({
      providers: [
        StockReconciliationService,
        ...(() => { const __p: any = attachSqlFake(prisma); const orig = __p.withTenant.bind(__p); __p.withTenant = async (tenantId: string, cb: any, opts?: any) => orig(tenantId, async (tx: any) => cb({ ...tx, query: async (sql: string, params?: any[]) => { if ((prisma as any).__scanRows && sql.includes('jsonb_agg') && sql.includes('statusName')) { const rows = await prisma.order.findMany(); return rows; } if (sql.includes('AS pending')) { const items = await prisma.orderItem.findMany(); return [{ pending: items.some((i: any) => i.managedStockReserved || i.managedStockDeducted) }]; } return tx.query(sql, params); } }), opts); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        { provide: OrderStockDeductService, useValue: orderStockDeduct },
        { provide: CancelReturnStockService, useValue: cancelReturnStock },
        { provide: StockService, useValue: stockService },
        { provide: StockRouterService, useValue: stockRouter },
      ],
    }).compile();

    service = module.get(StockReconciliationService);
  });

  const item = (overrides: Record<string, any> = {}) => ({
    id: 'item-1',
    orderId: 'order-1',
    productId: 'product-1',
    variantId: null,
    comboId: null,
    quantity: 3,
    managedStockReserved: true,
    managedStockDeducted: false,
    product: { id: 'product-1', type: 'simple', manageStock: true, availabilityMode: 'MANAGED_STOCK', syncManagedStock: null }, product__type: 'simple', product__manageStock: true, product__availabilityMode: 'MANAGED_STOCK',
    comboComponents: [],
    ...overrides,
  });

  it('deducts stock for Delivered orders when managed on-hand is sufficient', async () => {
    prisma.orderItem.findMany.mockResolvedValue([item()]);
    prisma.product.findFirst.mockImplementation(
      manageMock('product-1', null, 10),
    );

    const result = await service.healOrder('order-1', 'Delivered');

    expect(result).toBe('deducted');
    expect(orderStockDeduct.deductForOrder).toHaveBeenCalled();
    expect(stockService.release).not.toHaveBeenCalled();
    expect(cancelReturnStock.restoreForOrder).not.toHaveBeenCalled();
  });

  it('releases orphaned managed reservation when on-hand is insufficient', async () => {
    const it = item();
    prisma.orderItem.findMany.mockResolvedValue([it]);
    prisma.product.findFirst.mockImplementation(manageMock('product-1', null, 1));
    prisma.orderItem.findFirst.mockResolvedValue(it);

    const result = await service.healOrder('order-1', 'Delivered');

    expect(result).toBe('released');
    expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('product-1');
    expect(prisma.orderItem.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'item-1' }, data: { managedStockReserved: false } }),
    );
    expect(orderStockDeduct.deductForOrder).toHaveBeenCalled();
  });

  it('does not release when managed on-hand exactly matches quantity', async () => {
    prisma.orderItem.findMany.mockResolvedValue([item()]);
    prisma.product.findFirst.mockImplementation(manageMock('product-1', null, 3));

    const result = await service.healOrder('order-1', 'Delivered');

    expect(result).toBe('deducted');
    expect(stockService.release).not.toHaveBeenCalled();
  });

  it('releases orphaned combo component reservation when component on-hand is insufficient', async () => {
    const comboItem = item({
      id: 'item-combo',
      productId: null,
      comboId: 'combo-1',
      quantity: 1,
      comboComponents: [
        {
          id: 'comp-1',
          orderItemId: 'item-combo',
          productId: 'product-1',
          variantId: null,
          totalQuantity: 3,
          managedStockReserved: true,
          managedStockDeducted: false,
          product: {
            id: 'product-1',
            type: 'simple',
            manageStock: true,
            availabilityMode: 'MANAGED_STOCK',
            syncManagedStock: null,
          },
        },
      ],
    });
    prisma.orderItem.findMany.mockResolvedValue([comboItem]); prisma.orderItemComboComponent.findMany.mockResolvedValue(comboItem.comboComponents);
    prisma.product.findFirst.mockImplementation(manageMock('product-1', null, 1));
    prisma.orderItemComboComponent.findFirst.mockResolvedValue(comboItem.comboComponents[0]);

    const result = await service.healOrder('order-1', 'Delivered');

    expect(result).toBe('released');
    expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('product-1');
    expect(orderStockDeduct.deductForOrder).toHaveBeenCalled();
  });

  it('never treats physical-engine (INVENTORY_CONTROLLED) items as orphans', async () => {
    const it = item({
      product: {
        id: 'product-1',
        type: 'simple',
        manageStock: false,
        availabilityMode: 'INVENTORY_CONTROLLED',
        syncManagedStock: null,
      },
    });
    prisma.orderItem.findMany.mockResolvedValue([it]);
    stockRouter.resolve.mockReturnValue({ ms: 'skip', pi: 'fulfill', msConditionalOnSync: false });

    const result = await service.healOrder('order-1', 'Delivered');

    expect(result).toBe('deducted');
    expect(stockService.release).not.toHaveBeenCalled();
    expect(orderStockDeduct.deductForOrder).toHaveBeenCalled();
  });

  it('releases a held reservation but only for a not-yet-deducted unit', async () => {
    const it = item({ managedStockDeducted: true });
    prisma.orderItem.findMany.mockResolvedValue([it]);
    prisma.product.findFirst.mockImplementation(manageMock('product-1', null, 1));

    const result = await service.healOrder('order-1', 'Delivered');

    expect(result).toBe('deducted');
    expect(stockService.release).not.toHaveBeenCalled();
    expect(orderStockDeduct.deductForOrder).toHaveBeenCalled();
  });

  it('skips deduction release for units that never held a reservation', async () => {
    const it = item({ managedStockReserved: false });
    prisma.orderItem.findMany.mockResolvedValue([it]);
    prisma.product.findFirst.mockImplementation(manageMock('product-1', null, 0));
    prisma.orderItem.findFirst.mockResolvedValue(it);

    const result = await service.healOrder('order-1', 'Delivered');

    expect(result).toBe('released');
    expect(stockService.release).not.toHaveBeenCalled();
    expect(orderStockDeduct.deductForOrder).toHaveBeenCalled();
  });

  it('restores stock for Cancelled orders', async () => {
    // Pending restore work: a unit still flagged deducted.
    prisma.orderItem.findMany.mockResolvedValue([
      { id: 'item-1', orderId: 'order-1', productId: 'product-1', variantId: null, quantity: 1, managedStockReserved: false, managedStockDeducted: true, comboComponents: [] },
    ]);
    prisma.orderStockCycle.findMany.mockResolvedValue([{ id: 'cycle-1', orderId: 'order-1', status: 'ACTIVE' }]);
    const result = await service.healOrder('order-1', 'Cancelled');
    expect(result).toBe('restored');
    expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('Order');
  });

  it('restores stock (return prefix) for Returned orders', async () => {
    prisma.orderItem.findMany.mockResolvedValue([
      { id: 'item-1', orderId: 'order-1', productId: 'product-1', variantId: null, quantity: 1, managedStockReserved: true, managedStockDeducted: false, comboComponents: [] },
    ]);
    prisma.orderStockCycle.findMany.mockResolvedValue([{ id: 'cycle-1', orderId: 'order-1', status: 'ACTIVE' }]);
    const result = await service.healOrder('order-1', 'Returned');
    expect(result).toBe('restored');
    expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('Order');
  });

  // ── Heal-label honesty (inventory audit fix round, WS1 item 8) ──────

  it('reports noop for a Delivered order whose deduction moves nothing', async () => {
    prisma.orderItem.findMany.mockResolvedValue([]);
    orderStockDeduct.deductForOrder.mockResolvedValue({
      moved: false,
      managedDeductedUnits: 0,
      physicalFulfilledUnits: 0,
    });

    const result = await service.healOrder('order-1', 'Delivered');

    expect(result).toBe('noop');
    expect(orderStockDeduct.deductForOrder).toHaveBeenCalled();
  });

  it('reports noop for a Cancelled order with no pending restore work (restore still runs)', async () => {
    // Default mocks: no flagged items, no ACTIVE cycle/reservations.
    const result = await service.healOrder('order-1', 'Cancelled');
    expect(result).toBe('noop');
    expect(JSON.stringify((prisma as any).__sqlCalls)).toContain('Order');
  });

  it('NEVER touches stock for Return Pending orders', async () => {
    const result = await service.healOrder('order-1', 'Return Pending');
    expect(result).toBe('noop');
    expect(cancelReturnStock.restoreForOrder).not.toHaveBeenCalled();
    expect(orderStockDeduct.deductForOrder).not.toHaveBeenCalled();
  });

  it('NEVER restores stock for Damaged orders (owner Q7, 2026-10-23)', async () => {
    const result = await service.healOrder('order-1', 'Damaged');
    expect(result).toBe('noop');
    expect(cancelReturnStock.restoreForOrder).not.toHaveBeenCalled();
    expect(orderStockDeduct.deductForOrder).not.toHaveBeenCalled();
  });

  it('excludes Return Pending orders from the dirty-stock scan', async () => {
    prisma.order.findMany.mockResolvedValue([
      {
        id: 'order-1',
        status: { name: 'Return Pending' },
        items: [],
      },
      {
        id: 'order-2',
        status: { name: 'Delivered' },
        items: [{ managedStockReserved: true, managedStockDeducted: false, comboComponents: [] }],
      },
    ]);
    prisma.order.findFirst.mockResolvedValue({
      status: { name: 'Delivered' },
    });
    prisma.orderItem.findMany = jest.fn().mockResolvedValue([]);

    const result = await service.healAll();

    // Return Pending is no longer among scanned statuses.
    expect(JSON.stringify((prisma as any).__sqlCalls)).not.toContain('Return Pending');
    // Only the flagged Delivered order survives the dirty-stock filter.
    expect(result.scanned).toBe(1);
  });

  it('reports released orphans in the healAll result', async () => {
    prisma.order.findMany.mockResolvedValue([
      {
        id: 'order-1',
        status: { name: 'Delivered' },
        items: [{ managedStockReserved: true, managedStockDeducted: false, comboComponents: [] }],
      },
    ]);
    prisma.order.findFirst.mockResolvedValue({ status: { name: 'Delivered' } });
    prisma.orderItem.findMany.mockResolvedValue([item()]);
    prisma.orderItem.findFirst.mockResolvedValue(item());
    prisma.product.findFirst.mockImplementation(manageMock('product-1', null, 0));
    prisma.orderItemComboComponent.findMany.mockResolvedValue([]);

    const result = await service.healAll();

    expect(result.scanned).toBe(1);
    expect(result.releasedOrphaned).toBe(1);
    expect(result.deliveredDeducted).toBe(0);
  });

  // ── 2026-10-30 reconciliation directive §5 ──────────────────────────

  it('boot: warns and does NOT heal when STOCK_RECONCILE_ON_BOOT is set (auto-heal removed)', async () => {
    const prev = process.env['STOCK_RECONCILE_ON_BOOT'];
    process.env['STOCK_RECONCILE_ON_BOOT'] = 'true';
    const healSpy = jest.spyOn(service, 'healAll');
    const warnSpy = jest
      .spyOn((service as any).logger, 'warn')
      .mockImplementation(() => undefined);
    try {
      await service.onApplicationBootstrap();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('auto-heal was removed'),
      );
      expect(healSpy).not.toHaveBeenCalled();
      expect(cancelReturnStock.restoreForOrder).not.toHaveBeenCalled();
      expect(orderStockDeduct.deductForOrder).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env['STOCK_RECONCILE_ON_BOOT'];
      else process.env['STOCK_RECONCILE_ON_BOOT'] = prev;
    }
  });

  it('boot: silent when the flag is absent', async () => {
    const prev = process.env['STOCK_RECONCILE_ON_BOOT'];
    delete process.env['STOCK_RECONCILE_ON_BOOT'];
    const warnSpy = jest
      .spyOn((service as any).logger, 'warn')
      .mockImplementation(() => undefined);
    try {
      await service.onApplicationBootstrap();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      if (prev !== undefined) process.env['STOCK_RECONCILE_ON_BOOT'] = prev;
    }
  });

  // ── Q5 drift scan is status-aware (2026-11-12, staging Q5=3) ───────
  // A Delivered order whose lines were deducted is DONE — its flags are
  // history (the restore path requires BOTH flags to restore a deducted
  // line), so the scan must not flag it. Only reserved-but-never-deducted
  // (Delivered/Partial) or any-flag-set (Cancelled/Returned) is drift.

  const scanOrder = (overrides: Record<string, any> = {}) => ({
    id: 'order-1',
    displayId: 'ORD-1',
    status: { name: 'Delivered' },
    items: [],
    ...overrides,
  });
  const scanItem = (overrides: Record<string, any> = {}) => ({
    managedStockReserved: false,
    managedStockDeducted: false,
    comboComponents: [],
    ...overrides,
  });

  it('scan: Delivered order with reserved+deducted lines is NOT drift (correct terminal state)', async () => {
    prisma.order.findMany.mockResolvedValue([
      scanOrder({
        items: [scanItem({ managedStockReserved: true, managedStockDeducted: true })],
      }),
    ]);

    const result = await service.scanDriftedOrders();

    expect(result).toHaveLength(0);
  });

  it('scan: Delivered order with reserved-but-never-deducted lines IS drift', async () => {
    prisma.order.findMany.mockResolvedValue([
      scanOrder({
        items: [scanItem({ managedStockReserved: true, managedStockDeducted: false })],
      }),
    ]);

    const result = await service.scanDriftedOrders();

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: 'order-1',
      displayId: 'ORD-1',
      statusName: 'Delivered',
      reasons: ['reserved-not-deducted'],
    });
  });

  it('scan: Cancelled order with only the deducted flag set IS drift (restore clears both)', async () => {
    prisma.order.findMany.mockResolvedValue([
      scanOrder({
        status: { name: 'Cancelled' },
        items: [scanItem({ managedStockReserved: false, managedStockDeducted: true })],
      }),
    ]);

    const result = await service.scanDriftedOrders();

    expect(result).toHaveLength(1);
    expect(result[0].reasons).toEqual(['managed-flags-lingering']);
  });

  it('scan: Delivered order with no managed flags but an ACTIVE physical reservation IS drift', async () => {
    prisma.order.findMany.mockResolvedValue([
      scanOrder({ items: [scanItem()] }),
    ]);
    prisma.physicalReservation.findMany.mockResolvedValue([{ orderId: 'order-1' }]);

    const result = await service.scanDriftedOrders();

    expect(result).toHaveLength(1);
    expect(result[0].reasons).toEqual(['active-physical-reservation']);
  });

  it('scan: Delivered combo component reserved-but-never-deducted IS drift', async () => {
    prisma.order.findMany.mockResolvedValue([
      scanOrder({
        items: [
          scanItem({
            comboComponents: [
              { managedStockReserved: true, managedStockDeducted: false },
            ],
          }),
        ],
      }),
    ]);

    const result = await service.scanDriftedOrders();

    expect(result).toHaveLength(1);
    expect(result[0].reasons).toEqual(['reserved-not-deducted']);
  });

  it('heal double-run: the second healAll produces an EMPTY delta (idempotency regression)', async () => {
    // Stateful fake: the Cancelled order is dirty until restoreForOrder
    // "heals" it; the scan then no longer returns it — the same contract
    // the real flag-clearing restore path provides.
    let healed = false;
    let scanCount = 0; (prisma as any).__scanRows = true;
    prisma.order.findMany.mockImplementation(async () =>
      (++scanCount > 1 || healed)
        ? []
        : [
            {
              id: 'order-1', statusId: 'st-cancelled', statusName: 'Cancelled',
              items: [
                {
                  managedStockReserved: false,
                  managedStockDeducted: true,
                  comboComponents: [],
                },
              ],
            },
          ],
    );
    prisma.order.findFirst.mockResolvedValue({ id: 'order-1', statusId: 'st-cancelled', statusName: 'Cancelled', status: { name: 'Cancelled' } });
    prisma.order.findFirst.mockResolvedValue({ id: 'order-1', statusId: 'st-cancelled', statusName: 'Cancelled', status: { name: 'Cancelled' } });
    // healOrder's pending-work probe reads the order's items: the scanned
    // order carries a deducted unit, so the first heal has work to do.
    prisma.orderItem.findMany.mockResolvedValue([
      { id: 'item-1', orderId: 'order-1', productId: 'product-1', variantId: null, quantity: 1, managedStockReserved: false, managedStockDeducted: true, comboComponents: [] },
    ]);
    cancelReturnStock.restoreForOrder.mockImplementation(async () => {
      healed = true;
    });

    const first = await service.healAll();
    expect(first.scanned).toBe(1);
    expect(first.cancelledRestored).toBe(1);
    const second = await service.healAll();
    expect(second.scanned).toBe(0);
    expect(second.deliveredDeducted).toBe(0);
    expect(second.cancelledRestored).toBe(0);
    expect(second.releasedOrphaned).toBe(0);
    expect(second.delta.reservationsReleased).toBe(0);
    expect(second.delta.deductions).toBe(0);
    expect(second.delta.restorations).toBe(0);
    expect(second.delta.ordersRepaired).toBe(0);
    expect(second.scanned).toBe(0);
  });
});
