import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { StockRouterService } from '../../stock/stock-router.service';
import { PurchasesService } from '../purchases.service';

/**
 * Packet24 batch B dual-path tests: granular 'purchases.grn'
 * whole Serializable owning closure (GRN + lots + stock leaf
 * legs + supplier money + status + event, ONE tx). Flag OFF =
 * Prisma byte-identical. Real flags + router; fakes else.
 * Golden: packet24b-grn spec.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = Object.fromEntries(
  [
    'purchases.reads', 'purchases.writes', 'purchases.create',
    'purchases.short-close', 'purchases.cancel', 'purchases.grn',
  ].map((k) => [k, { owner: 'd', description: 't', expiry: 't' }]),
);
function makeFlags(closures?: string) {
  return new ClosureFlagsService({
    env: (closures
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: closures }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}

const grnRow = (params?: unknown[]) => ({
  tenantId: TENANT_ID, id: params?.[1], grnNumber: params?.[2],
  purchaseId: 'po-1', warehouseId: 'wh-1', receivedBy: 'user-1',
  receivedAt: new Date(), status: 'received', notes: null,
  createdAt: new Date(), clientKey: params?.[7] ?? null,
});
const grnItemRow = (params?: unknown[]) => ({
  tenantId: TENANT_ID, id: params?.[1], grnId: params?.[2],
  purchaseItemId: params?.[3], productId: params?.[4],
  variantId: params?.[5], expectedQty: params?.[6],
  receivedQty: params?.[7], acceptedQty: params?.[8],
  rejectedQty: params?.[9], unitCost: params?.[10],
  totalCost: params?.[11], damageResponsibility: params?.[12],
  freeOfCharge: params?.[13], lineWarehouseId: params?.[14],
});

function happyHandler(over: Partial<Record<string, Handler>> = {}): Handler {
  let seq = 0;
  return (text, params) => {
    for (const [k, h] of Object.entries(over))
      if (h && text.includes(k)) return h(text, params);
    if (text.includes('FROM "Purchase" pu') && text.includes('supplierId'))
      return [{ id: 'po-1', supplierId: 'sup-1', status: 'ordered' }];
    if (text.includes('FROM "GoodsReceiptNote" g') && text.includes('clientKey'))
      return [];
    if (text.includes('FROM "Warehouse" w')) return [{ id: 'wh-1' }];
    if (text.includes('FROM "PurchaseItem" i'))
      return [{
        tenantId: TENANT_ID, id: 'pi-1', purchaseId: 'po-1',
        productId: 'prod-1', variantId: null, description: null,
        quantity: 64, unitPrice: '0.16', totalPrice: '10.00',
        totalBill: '10.00', receivedQty: 0, shortClosedQty: 0,
        shortCloseReason: null,
      }];
    if (text.includes('FROM "GoodsReceiptNoteItem"') && text.includes('"receivedQty",'))
      return [];
    if (text.includes('INSERT INTO "PurchaseCounter"'))
      return [{ seq: ++seq }];
    if (text.includes('INSERT INTO "GoodsReceiptNote" AS g'))
      return [grnRow(params)];
    if (text.includes('INSERT INTO "GoodsReceiptNoteItem" AS gi'))
      return [grnItemRow(params)];
    if (text.startsWith('UPDATE "PurchaseItem"')) return [{ id: 'pi-1' }];
    if (text.includes('FROM "SystemSetting"')) return [{ value: 'true' }];
    if (text.includes('p."availabilityMode"::text AS "availabilityMode"') &&
        text.includes('ANY($2)'))
      return [{ id: 'prod-1', availabilityMode: 'MANAGED_STOCK' }];
    if (text.includes('INSERT INTO "CostingLot"')) return [{ id: 'lot-1' }];
    // stock leaf: lockRows + applyStockChange + ledger reads
    if (text.includes('ORDER BY p.id FOR UPDATE')) return [{ id: 'prod-1' }];
    if (text.includes('p.stock AS "managedStockQuantity"'))
      return [{
        id: 'prod-1', type: 'simple', manageStock: true,
        availabilityMode: 'MANAGED_STOCK', managedStockQuantity: 5,
        reservedStock: 0,
      }];
    if (text.includes('SELECT p.stock AS s')) return [{ s: 16, r: 0 }];
    if (text.includes('FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2'))
      return [{ availabilityMode: 'MANAGED_STOCK' }];
    if (text.includes('FROM "PhysicalInventory" pi')) return [];
    if (text.includes('INSERT INTO "PhysicalInventory"'))
      return [{ id: 'phys-1', binLocationId: null }];
    if (text.startsWith('UPDATE "Supplier"')) return [{ id: 'sup-1' }];
    if (text.startsWith('SELECT i.quantity'))
      return [{ quantity: 64, shortClosedQty: 0, received: 12, accepted: 11, rejected: 1 }];
    if (text.startsWith('UPDATE "Purchase" AS pu SET status'))
      return [{ id: 'po-1' }];
    if (text.includes('INSERT INTO "PurchaseEvent"')) return [{ id: 'ev-1' }];
    return [];
  };
}

function makeService(database: unknown, flags: ClosureFlagsService, prisma?: unknown) {
  const cache = { invalidateByPrefix: jest.fn(async () => undefined) };
  const stockStatus = { notifyStockChanged: jest.fn(async () => undefined) };
  const svc = new PurchasesService(
    (prisma ?? {
      purchase: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'po-1', status: 'cancelled', items: [],
        }),
      },
      goodsReceiptNote: { findFirst: jest.fn() },
    }) as never,
    {} as never,
    new StockRouterService({} as never),
    database as never,
    flags,
    cache as never,
    stockStatus as never,
  );
  return { svc, cache, stockStatus };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const dto = {
  warehouseId: 'wh-1',
  items: [{
    purchaseItemId: 'pi-1', receivedQty: 12, acceptedQty: 11,
    rejectedQty: 1, damageResponsibility: 'company' as const,
  }],
};

describe('packet24B purchases.grn dual-path', () => {
  it('flag OFF + other keys ON: GRN stays Prisma identical', async () => {
    for (const closures of [
      undefined,
      'purchases.writes,purchases.create,purchases.short-close,purchases.cancel',
    ]) {
      const { database, withTenant } = makeDatabase(happyHandler());
      const { svc } = makeService(database, makeFlags(closures));
      await expect(inTenant(() => svc.createGrn('po-1', dto as never)))
        .rejects.toThrow('Cannot create GRN for a cancelled purchase');
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('flag ON: one Serializable tx, exact money, stock legs, post-commit notify', async () => {
    const { database, calls, options } = makeDatabase(happyHandler());
    const { svc, cache, stockStatus } = makeService(
      database, makeFlags('purchases.grn'),
    );
    const out = (await inTenant(() =>
      svc.createGrn('po-1', dto as never, 'user-1', 'key-1'),
    )) as Record<string, any>;
    expect(options).toEqual([{
      accessMode: 'read-write', operationClass: 'write',
      isolationLevel: 'serializable',
    }]);
    // Exact pinned divergence case: 10/64 spread company damage.
    expect(String(out.items[0].unitCost)).toBe('0.17');
    expect(String(out.items[0].totalCost)).toBe('1.88');
    expect(out.status).toBe('received');
    expect(out.clientKey).toBe('key-1');
    const supplier = calls.find((c) => c.text.startsWith('UPDATE "Supplier"'))!;
    expect(supplier.params).toEqual([TENANT_ID, 'sup-1', '1.88']);
    const ev = calls.find((c) => c.text.includes('INSERT INTO "PurchaseEvent"'))!;
    expect(ev.params?.[3]).toBe('grn');
    expect(ev.params?.[4]).toContain('accepted value ৳1.88');
    expect(JSON.parse(ev.params?.[5] as string).lines[0].damageValue)
      .toBe(0.15625);
    // Managed + physical legs both ran inside the same tx.
    expect(calls.some((c) => c.text.includes('INSERT INTO "ManagedStockLedger"')))
      .toBe(true);
    expect(calls.some((c) => c.text.includes('INSERT INTO "PhysicalInventoryLedger"')))
      .toBe(true);
    expect(calls.some((c) => c.text.includes('INSERT INTO "CostingLot"')))
      .toBe(true);
    // Post-commit: one invalidation, notify per leg, Prisma reason.
    expect(cache.invalidateByPrefix).toHaveBeenCalledTimes(1);
    expect(cache.invalidateByPrefix).toHaveBeenCalledWith('product:');
    expect(stockStatus.notifyStockChanged).toHaveBeenCalledTimes(2);
    expect(stockStatus.notifyStockChanged)
      .toHaveBeenCalledWith('prod-1', null, 'managed:add');
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
  });

  it('clientKey replay: returns winner, no stock legs, no notify', async () => {
    const handler = happyHandler({
      'g."clientKey" = $2': (_t, params) => [{
        ...grnRow([TENANT_ID, 'grn-old', 'GRN-OLD', 'po-1', 'wh-1',
          'user-0', null, params?.[1]]),
      }],
      'gi."grnId" = $2': () => [grnItemRow([
        TENANT_ID, 'gi-old', 'grn-old', 'pi-1', 'prod-1', null, 64,
        12, 11, 1, '0.17', '1.88', 'company', false, 'wh-1',
      ])],
    });
    const { database, calls } = makeDatabase(handler);
    const { svc, cache, stockStatus } = makeService(
      database, makeFlags('purchases.grn'),
    );
    const out = (await inTenant(() =>
      svc.createGrn('po-1', dto as never, 'user-1', 'key-1'),
    )) as Record<string, any>;
    expect(out.id).toBe('grn-old');
    expect(calls.some((c) => c.text.includes('INSERT INTO "CostingLot"')))
      .toBe(false);
    expect(cache.invalidateByPrefix).not.toHaveBeenCalled();
    expect(stockStatus.notifyStockChanged).not.toHaveBeenCalled();
  });

  it('guards exact: cancelled, warehouse, over-remaining, line math', async () => {
    const cancelled = makeService(
      makeDatabase(happyHandler({
        'FROM "Purchase" pu': () => [
          { id: 'po-1', supplierId: 'sup-1', status: 'cancelled' },
        ],
      })).database,
      makeFlags('purchases.grn'),
    ).svc;
    await expect(inTenant(() => cancelled.createGrn('po-1', dto as never)))
      .rejects.toThrow('Cannot create GRN for a cancelled purchase');

    const noWh = makeService(
      makeDatabase(happyHandler({ 'FROM "Warehouse" w': () => [] })).database,
      makeFlags('purchases.grn'),
    ).svc;
    await expect(inTenant(() => noWh.createGrn('po-1', dto as never)))
      .rejects.toThrow('Warehouse wh-1 not found');

    const over = makeService(
      makeDatabase(happyHandler()).database, makeFlags('purchases.grn'),
    ).svc;
    await expect(inTenant(() => over.createGrn('po-1', {
      warehouseId: 'wh-1',
      items: [{ purchaseItemId: 'pi-1', receivedQty: 65, acceptedQty: 65, rejectedQty: 0 }],
    } as never))).rejects.toThrow(
      'Received qty (65) exceeds remaining qty (64 ordered, 0 already received, 0 short-closed) for item pi-1',
    );
    await expect(inTenant(() => over.createGrn('po-1', {
      warehouseId: 'wh-1',
      items: [{ purchaseItemId: 'pi-1', receivedQty: 1, acceptedQty: 1, rejectedQty: 1 }],
    } as never))).rejects.toThrow(
      'acceptedQty (1) + rejectedQty (1) exceeds receivedQty (1) for item pi-1',
    );
  });

  it('serialization failure retries whole tx (40001), then succeeds', async () => {
    const inner = makeDatabase(happyHandler());
    let attempts = 0;
    const database = {
      withTenant: jest.fn(async (...args: unknown[]) => {
        attempts++;
        if (attempts === 1) {
          const e = new Error('serialization') as Error & { code: string };
          e.code = '40001';
          throw e;
        }
        return (inner.database.withTenant as never as (
          ...a: unknown[]
        ) => Promise<unknown>)(...args);
      }),
    };
    const { svc } = makeService(database, makeFlags('purchases.grn'));
    const out = (await inTenant(() =>
      svc.createGrn('po-1', dto as never, 'user-1'),
    )) as Record<string, any>;
    expect(attempts).toBe(2);
    expect(out.status).toBe('received');
  });
});
