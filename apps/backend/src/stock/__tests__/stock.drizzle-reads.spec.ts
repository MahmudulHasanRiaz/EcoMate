import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { StockService } from '../stock.service';
import { CostingLotService } from '../costing-lot.service';
import { StockReconciliationService } from '../stock-reconciliation.service';
import {
  mapPhysicalInventoryRow,
  mapVariantRow,
  toPrismaDecimal,
} from '../stock-drizzle.repository';

/**
 * Dual-path read tests (packet10, products pattern). Selection
 * goes through the closure-flag system only ('stock.reads');
 * a real ClosureFlagsService is built from env objects with an
 * injected registry (the shipped registry entry + env
 * companions land in the packet10 integration packet).
 *
 * Scope under test: getAvailableStock (no-tx), checkPhysical-
 * Availability, listPhysical, listReservations bundle,
 * getPhysicalRecord, getTotalValuation, getConsumptionHistory,
 * getValuation, verifyStockIntegrity bundle flip. Every write,
 * reservation, deduction and read inside a write closure
 * (asserted via getAvailableStock WITH a caller tx) stays on
 * Prisma even with the closure enabled.
 *
 * Fakes only for Prisma/DatabaseService: these prove flag
 * selection, SQL/parameter shape and row-shape logic — NOT
 * golden/equivalence proof against a real DB (DEC-22), which
 * must pass before 'stock.reads' is enabled anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');
const UPDATED = new Date('2026-12-02T11:30:00.000Z');

const rawPiRow = {
  tenantId: TENANT_ID,
  id: 'pi-1',
  productId: 'prod-1',
  variantId: 'var-1',
  warehouseId: 'wh-1',
  binLocationId: null,
  quantity: 20,
  reservedQuantity: 5,
  createdAt: CREATED,
  updatedAt: UPDATED,
  prod__id: 'prod-1',
  prod__name: 'পাঞ্জাবি',
  prod__sku: 'SKU-1',
  prod__images: ['https://cdn.example.com/a.jpg'],
  prod__lowStockQty: 3,
  wh__tenantId: TENANT_ID,
  wh__id: 'wh-1',
  wh__name: 'Main',
  wh__slug: 'main',
  wh__type: 'main',
  wh__address: null,
  wh__city: 'Dhaka',
  wh__country: 'Bangladesh',
  wh__phone: null,
  wh__email: null,
  wh__logoUrl: null,
  wh__hours: null,
  wh__isActive: true,
  wh__createdAt: CREATED,
  wh__updatedAt: UPDATED,
  bin__tenantId: null,
  bin__id: null,
  bin__warehouseId: null,
  bin__code: null,
  bin__zoneId: null,
  bin__rackId: null,
  bin__shelfId: null,
  bin__isActive: null,
  bin__createdAt: null,
};

const rawVariantRow = {
  tenantId: TENANT_ID,
  id: 'var-1',
  productId: 'prod-1',
  sku: 'SKU-BLACK-L',
  sortOrder: 1,
  price: '1100.00',
  salePrice: null,
  managedStockQuantity: 10,
  standardCost: null,
  image: null,
  images: null,
  isActive: true,
  createdAt: CREATED,
  updatedAt: UPDATED,
  reservedStock: 3,
  warehouseId: null,
  binLocationId: null,
};

function makePrisma() {
  return {
    product: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ managedStockQuantity: 7, reservedStock: 2 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    productVariant: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ managedStockQuantity: 9, reservedStock: 4 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    physicalInventory: {
      aggregate: jest.fn().mockResolvedValue({
        _sum: { quantity: 20, reservedQuantity: 5 },
        _count: { _all: 2 },
      }),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    physicalReservation: { findMany: jest.fn().mockResolvedValue([]) },
    comboComponentPhysicalReservation: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    order: { findMany: jest.fn().mockResolvedValue([]) },
    orderItem: { findMany: jest.fn().mockResolvedValue([]) },
    orderItemComboComponent: { findMany: jest.fn().mockResolvedValue([]) },
    costingLotConsumption: { findMany: jest.fn().mockResolvedValue([]) },
    costingLot: { findMany: jest.fn().mockResolvedValue([]) },
    managedStockLedger: { findMany: jest.fn().mockResolvedValue([]) },
    physicalInventoryLedger: { findMany: jest.fn().mockResolvedValue([]) },
  };
}

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const REGISTERED = {
  'stock.reads': {
    owner: 'drizzle-migration',
    description: 'Stock read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stock Prisma read path at L3.',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'stock.reads',
  });
}

function makeStock(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): StockService {
  return new StockService(
    prisma as never,
    {} as never, // cache
    {} as never, // costingLotService
    undefined,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('Row mapping (exact shape, Decimal exact)', () => {
  it('mapPhysicalInventoryRow: key order, no include leakage', () => {
    const mapped = mapPhysicalInventoryRow({ ...rawPiRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'productId',
      'variantId',
      'warehouseId',
      'binLocationId',
      'quantity',
      'reservedQuantity',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped).not.toHaveProperty('prod__id');
  });

  it('mapVariantRow: Decimal JSON, nullable stays null', () => {
    const mapped = mapVariantRow({ ...rawVariantRow });
    expect(mapped.price).toBeInstanceOf(Prisma.Decimal);
    expect(JSON.stringify(mapped.price)).toBe('"1100"');
    expect(mapped.salePrice).toBeNull();
  });

  it('toPrismaDecimal refuses non-string money (float guard)', () => {
    expect(() => toPrismaDecimal(10.5)).toThrow(/non-string/);
    expect(toPrismaDecimal('10.50').toString()).toBe('10.5');
  });
});

describe('Flag selection (fail-to-Prisma matrix)', () => {
  it('flag off: Prisma serves, database never touched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const svc = makeStock(prisma, database, makeFlags({}));
    const result = await inTenant(() => svc.getAvailableStock('prod-1'));
    expect(result).toEqual({ stock: 7, reserved: 2, available: 5 });
    expect(prisma.product.findFirst).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: closure listed but Prisma serves', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const svc = makeStock(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURES: 'stock.reads' }),
    );
    await inTenant(() => svc.getAvailableStock('prod-1'));
    expect(prisma.product.findFirst).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort mismatch: Prisma serves', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const svc = makeStock(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'stock.reads',
        DRIZZLE_CLOSURE_STOCK_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(() => svc.getAvailableStock('prod-1'));
    expect(prisma.product.findFirst).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService unwired: throws, never silent Prisma', async () => {
    const prisma = makePrisma();
    const svc = makeStock(prisma, undefined, enabledFlags());
    await expect(
      inTenant(() => svc.getAvailableStock('prod-1')),
    ).rejects.toThrow(/not wired into StockModule/);
    expect(prisma.product.findFirst).not.toHaveBeenCalled();
  });

  it('write-closure exclusion: getAvailableStock WITH caller tx stays Prisma flag-on', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const svc = makeStock(prisma, database, enabledFlags());
    const tx = {
      productVariant: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ managedStockQuantity: 9, reservedStock: 4 }),
      },
      product: { findFirst: jest.fn() },
    };
    const result = await inTenant(() =>
      svc.getAvailableStock('prod-1', 'var-1', tx as never),
    );
    expect(result).toEqual({ stock: 9, reserved: 4, available: 5 });
    expect(tx.productVariant.findFirst).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
});

describe('StockService Drizzle path', () => {
  it('getAvailableStock variant + product + 404, tenant predicate, read-only tx', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [{ managedStockQuantity: 10, reservedStock: 3 }],
    ]);
    const svc = makeStock(prisma, database, enabledFlags());
    const result = await inTenant(() =>
      svc.getAvailableStock('prod-1', 'var-1'),
    );
    expect(result).toEqual({ stock: 10, reserved: 3, available: 7 });
    expect(prisma.productVariant.findFirst).not.toHaveBeenCalled();
    expect(withTenant.mock.calls[0][0]).toBe(TENANT_ID);
    expect(withTenant.mock.calls[0][2]).toEqual({
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query.mock.calls[0][0]).toContain('tenant_id = $1');
    expect(query.mock.calls[0][0]).not.toMatch(
      /FOR UPDATE|UPDATE|INSERT|DELETE/,
    );
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'var-1']);

    const missing = makeDatabase([[]]);
    const svc2 = makeStock(prisma, missing.database, enabledFlags());
    await expect(
      inTenant(() => svc2.getAvailableStock('prod-x')),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('checkPhysicalAvailability aggregate incl. empty + fully-reserved', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [{ count: '2', quantity: '20', reservedQuantity: '5' }],
    ]);
    const svc = makeStock(prisma, database, enabledFlags());
    await expect(
      inTenant(() => svc.checkPhysicalAvailability('prod-1', 'wh-1', 'var-1')),
    ).resolves.toEqual({
      available: true,
      currentStock: 20,
      reserved: 5,
      availableStock: 15,
    });
    expect(query.mock.calls[0][1]).toEqual([
      TENANT_ID,
      'prod-1',
      'wh-1',
      'var-1',
    ]);
    expect(prisma.physicalInventory.aggregate).not.toHaveBeenCalled();

    const empty = makeDatabase([
      [{ count: '0', quantity: null, reservedQuantity: null }],
    ]);
    const svc2 = makeStock(prisma, empty.database, enabledFlags());
    await expect(
      inTenant(() => svc2.checkPhysicalAvailability('prod-1', 'wh-1')),
    ).resolves.toEqual({
      available: false,
      currentStock: 0,
      reserved: 0,
      availableStock: 0,
    });
  });

  it('listPhysical: shape, variant + attribute values, bin IS NULL filter', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [{ ...rawPiRow }],
      [{ ...rawVariantRow }],
      [
        {
          tenantId: TENANT_ID,
          id: 'pvav-1',
          variantId: 'var-1',
          attributeValueId: 'av-1',
          av__id: 'av-1',
          av__value: 'Black',
          a__name: 'Color',
        },
      ],
    ]);
    const svc = makeStock(prisma, database, enabledFlags());
    const rows = await inTenant(() => svc.listPhysical('prod-1', 'wh-1', ''));
    expect(rows).toHaveLength(1);
    expect(rows[0].product).toEqual({
      id: 'prod-1',
      name: 'পাঞ্জাবি',
      sku: 'SKU-1',
      images: ['https://cdn.example.com/a.jpg'],
      lowStockQty: 3,
    });
    expect(rows[0].warehouse.name).toBe('Main');
    expect(rows[0].warehouse.type).toBe('main');
    expect(rows[0].binLocation).toBeNull();
    expect(rows[0].variant.sku).toBe('SKU-BLACK-L');
    expect(JSON.stringify(rows[0].variant.price)).toBe('"1100"');
    expect(rows[0].variant.attributeValues).toEqual([
      {
        tenantId: TENANT_ID,
        id: 'pvav-1',
        variantId: 'var-1',
        attributeValueId: 'av-1',
        attributeValue: {
          id: 'av-1',
          value: 'Black',
          attribute: { name: 'Color' },
        },
      },
    ]);
    expect(query.mock.calls[0][0]).toContain('"binLocationId" IS NULL');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'prod-1', 'wh-1']);
    expect(prisma.physicalInventory.findMany).not.toHaveBeenCalled();
  });

  it('listReservations bundle: physical + managed shaping shared', async () => {
    const prisma = makePrisma();
    const itemReservation = {
      tenantId: TENANT_ID,
      id: 'res-1',
      orderId: 'ord-1',
      orderItemId: 'oi-1',
      cycleId: 'cyc-1',
      productId: 'prod-1',
      variantId: 'var-1',
      warehouseId: 'wh-1',
      quantity: 5,
      status: 'ACTIVE',
      createdAt: CREATED,
      updatedAt: UPDATED,
    };
    const managedItem = {
      tenantId: TENANT_ID,
      id: 'oi-9',
      orderId: 'ord-9',
      productId: 'prod-1',
      variantId: null,
      comboId: null,
      comboSelection: null,
      customization: null,
      addonAmount: null,
      addonCostAmount: null,
      quantity: 2,
      price: '500.00',
      costSnapshot: null,
      costType: null,
      isManual: false,
      manualName: null,
      skuSnapshot: null,
      managedStockReserved: true,
      managedStockDeducted: false,
      sourceWarehouseId: null,
      sourceOrderItemId: null,
      createdAt: CREATED,
      prod__id: 'prod-1',
      prod__name: 'পাঞ্জাবি',
      prod__sku: 'SKU-1',
      prod__images: [],
      var__id: null,
      var__sku: null,
      var__managedStockQuantity: null,
      var__reservedStock: null,
      ord__id: 'ord-9',
      ord__displayId: 'ORD-9',
      ord__updatedAt: UPDATED,
    };
    const { database, query } = makeDatabase([
      [{ ...rawPiRow }],
      [itemReservation],
      [],
      [{ id: 'ord-1', displayId: 'ORD-1' }],
      [managedItem],
      [],
    ]);
    const svc = makeStock(prisma, database, enabledFlags());
    const rows = await inTenant(() => svc.listReservations());
    expect(rows).toHaveLength(2);
    const physical = rows.find((r: any) => r.id === 'pi-1');
    expect(physical.orderId).toBe('ord-1');
    expect(physical.orderDisplayId).toBe('ORD-1');
    expect(physical.reservedSince).toEqual(CREATED);
    expect(physical.reservations).toEqual([
      {
        id: 'res-1',
        orderId: 'ord-1',
        orderDisplayId: 'ORD-1',
        quantity: 5,
        createdAt: CREATED,
      },
    ]);
    const managed = rows.find((r: any) => r.id === 'oi-9');
    expect(managed.isManaged).toBe(true);
    expect(managed.warehouseId).toBe('managed');
    expect(managed.reservedQuantity).toBe(2);
    expect(managed.orderDisplayId).toBe('ORD-9');
    // Every bundle query is tenant-scoped and read-only.
    for (const call of query.mock.calls) {
      expect(call[0]).toContain('tenant_id = $1');
      expect(call[0]).not.toMatch(
        /FOR UPDATE|\bUPDATE\b|\bINSERT\b|\bDELETE\b/,
      );
    }
    expect(prisma.physicalInventory.findMany).not.toHaveBeenCalled();
    expect(prisma.orderItem.findMany).not.toHaveBeenCalled();
  });

  it('getPhysicalRecord + null', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([[{ ...rawPiRow }]]);
    const svc = makeStock(prisma, database, enabledFlags());
    const record: any = await inTenant(() => svc.getPhysicalRecord('pi-1'));
    expect(record.id).toBe('pi-1');
    expect(record.product.lowStockQty).toBeUndefined();
    expect(record.warehouse.slug).toBe('main');

    const missing = makeDatabase([[]]);
    const svc2 = makeStock(prisma, missing.database, enabledFlags());
    await expect(
      inTenant(() => svc2.getPhysicalRecord('pi-x')),
    ).resolves.toBeNull();
  });

  it('getTotalValuation: Decimal prices through shared arithmetic', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([
      [
        {
          id: 'prod-1',
          name: 'A',
          managedStockQuantity: 4,
          basePrice: '100.50',
          salePrice: null,
        },
        {
          id: 'prod-2',
          name: 'B',
          managedStockQuantity: 0,
          basePrice: '200.00',
          salePrice: '150.25',
        },
      ],
      [
        {
          id: 'var-1',
          productId: 'prod-2',
          managedStockQuantity: 3,
          price: '175.00',
          sku: 'SKU-V',
        },
      ],
    ]);
    const svc = makeStock(prisma, database, enabledFlags());
    const result = await inTenant(() => svc.getTotalValuation());
    // prod-1 (no variants): 4 * 100.5 = 402; var-1: 3 * 175 = 525.
    expect(result).toEqual({
      items: [
        {
          id: 'var-1',
          type: 'variant',
          sku: 'SKU-V',
          stock: 3,
          unitPrice: 175,
          totalValue: 525,
        },
        {
          id: 'prod-1',
          type: 'product',
          name: 'A',
          stock: 4,
          unitPrice: 100.5,
          totalValue: 402,
        },
      ],
      totalValue: 927,
      totalStock: 7,
      count: 2,
    });
    expect(prisma.product.findMany).not.toHaveBeenCalled();
  });
});

describe('CostingLotService Drizzle path', () => {
  it('getConsumptionHistory: shape, Decimal, restorations, lot filter', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [
        {
          tenantId: TENANT_ID,
          id: 'cons-1',
          costingLotId: 'lot-1',
          type: 'FULFILLMENT',
          quantity: 2,
          unitCost: '80.25',
          referenceType: 'ORDER_ITEM',
          referenceId: 'oi-1',
          cycleId: null,
          createdAt: CREATED,
          sourceLotId: null,
          lot__productId: 'prod-1',
          lot__variantId: null,
          lot__warehouseId: 'wh-1',
          lot__lotNumber: 'LOT-1',
        },
      ],
      [{ consumptionId: 'cons-1', quantity: 1, returnReferenceId: 'ret-1' }],
    ]);
    const svc = new CostingLotService(
      prisma as never,
      database as never,
      enabledFlags(),
    );
    const rows: any[] = await inTenant(() =>
      svc.getConsumptionHistory({ productId: 'prod-1', variantId: null }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].unitCost).toBeInstanceOf(Prisma.Decimal);
    expect(JSON.stringify(rows[0].unitCost)).toBe('"80.25"');
    expect(rows[0].costingLot).toEqual({
      productId: 'prod-1',
      variantId: null,
      warehouseId: 'wh-1',
      lotNumber: 'LOT-1',
    });
    expect(rows[0].restorations).toEqual([
      { quantity: 1, returnReferenceId: 'ret-1' },
    ]);
    expect(query.mock.calls[0][0]).toContain('cl."variantId" IS NULL');
    expect(query.mock.calls[0][1]).toEqual([
      TENANT_ID,
      'FULFILLMENT',
      'ORDER_ITEM',
      'prod-1',
    ]);
    expect(prisma.costingLotConsumption.findMany).not.toHaveBeenCalled();
  });

  it('getValuation: lots aggregate through shared arithmetic', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([
      [
        {
          productId: 'prod-1',
          variantId: null,
          warehouseId: 'wh-1',
          unitCost: '80.00',
          remainingQty: 5,
          totalCost: '400.00',
        },
        {
          productId: 'prod-1',
          variantId: null,
          warehouseId: 'wh-1',
          unitCost: '90.00',
          remainingQty: 5,
          totalCost: '450.00',
        },
      ],
    ]);
    const svc = new CostingLotService(
      prisma as never,
      database as never,
      enabledFlags(),
    );
    const rows = await inTenant(() => svc.getValuation('wh-1'));
    expect(rows).toEqual([
      {
        productId: 'prod-1',
        variantId: null,
        warehouseId: 'wh-1',
        totalQty: 10,
        totalValue: 850,
        weightedUnitCost: 85,
      },
    ]);
    expect(prisma.costingLot.findMany).not.toHaveBeenCalled();
  });
});

describe('StockReconciliationService verify bundle', () => {
  it('verifyStockIntegrity: bundle rows through shared evaluation', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [{ id: 'prod-1', managedStockQuantity: 20, reservedStock: 5 }],
      [],
      [
        {
          productId: 'prod-1',
          variantId: null,
          warehouseId: 'wh-1',
          binLocationId: null,
          quantity: 20,
          reservedQuantity: 5,
        },
      ],
      [
        {
          productId: 'prod-1',
          variantId: null,
          stockAfter: 20,
          reservedAfter: 5,
        },
      ],
      [
        {
          productId: 'prod-1',
          variantId: null,
          warehouseId: 'wh-1',
          stockAfter: 20,
          reservedAfter: 5,
        },
      ],
    ]);
    const svc = new StockReconciliationService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      svc.verifyStockIntegrity(['p:prod-1|']),
    );
    expect(result.checked).toBe(2);
    expect(result.pass).toBe(2);
    expect(result.fail).toBe(0);
    expect(query).toHaveBeenCalledTimes(5);
    for (const call of query.mock.calls) {
      expect(call[0]).toContain('tenant_id = $1');
      expect(call[1]).toEqual([TENANT_ID, ['prod-1']]);
    }
    expect(prisma.product.findMany).not.toHaveBeenCalled();
    expect(prisma.managedStockLedger.findMany).not.toHaveBeenCalled();
  });
});
