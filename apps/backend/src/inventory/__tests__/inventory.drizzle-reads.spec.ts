import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { InventoryService } from '../inventory.service';
import { InventoryDrizzleRepository } from '../inventory-drizzle.repository';

/** packet15-G: flag selection + mapping. Not golden proof (DEC-22 owed). */
const TENANT = '11111111-2222-4333-8444-555555555555';
const ledgerRow = {
  id: 'led-1', productId: 'p1', variantId: null, warehouseId: 'w1',
  quantity: 5, direction: 'IN', stockBefore: 0, stockAfter: 5,
  reservedBefore: null, reservedAfter: null, type: 'ADJUSTMENT',
  reason: 'count', performedBy: null, unitCost: '120.50',
  createdAt: new Date('2026-12-01T00:00:00Z'),
  prod__id: 'p1', prod__name: 'Panjabi', prod__sku: 'SKU1',
  prod__images: ['/a.jpg'], var__id: null, wh__id: 'w1', wh__name: 'Main',
};
function makeDb(rows: (sql: string) => unknown[]) {
  const query = jest.fn(async (sql: string, _p?: unknown[]) => rows(sql));
  const withTenant = jest.fn(async (_t: string, fn: any, _o?: unknown) =>
    fn({ query }),
  );
  return { database: { withTenant }, query, withTenant };
}
function flags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: {
      'inventory.reads': { owner: 'drizzle-migration', description: 'i', expiry: 'L3' },
    },
    auditLog: () => {}, warnLog: () => {},
  });
}
const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);
function makeService(prisma: unknown, database: unknown, f: ClosureFlagsService) {
  return new InventoryService(
    prisma as never, undefined as never, undefined as never,
    undefined as never, undefined as never, undefined as never,
    undefined, database as never, f,
  );
}

describe('inventory drizzle reads (packet15-G)', () => {
  it('logs maps Prisma shape; Decimal exact; tenant predicate; no writes', async () => {
    const { database, query } = makeDb((sql) =>
      sql.includes('count(*)') ? [{ total: '1' }]
      : sql.includes('PhysicalInventoryLedger') ? [ledgerRow]
      : [],
    );
    const repo = new InventoryDrizzleRepository(database as never);
    const { data, total } = await repo.logs(TENANT, 1, 20, 'adjustment');
    expect(total).toBe(1);
    expect(data[0].unitCost).toBeInstanceOf(Prisma.Decimal);
    expect((data[0].unitCost as Prisma.Decimal).toString()).toBe('120.5');
    expect((data[0].product as any).name).toBe('Panjabi');
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
      expect((params as unknown[])[0]).toBe(TENANT);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
    }
    // adjustment alias set bound as array param
    const main = query.mock.calls[0];
    expect(main[1]).toContainEqual(
      expect.arrayContaining(['adjustment', 'PHYSICAL_ADJUSTMENT']),
    );
  });

  it('service logs enabled: mapper output identical shape', async () => {
    const { database } = makeDb((sql) =>
      sql.includes('count(*)') ? [{ total: '1' }]
      : sql.includes('PhysicalInventoryLedger') ? [ledgerRow]
      : [],
    );
    const prisma = { physicalInventoryLedger: { findMany: jest.fn(), count: jest.fn() } };
    const svc = makeService(prisma, database,
      flags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'inventory.reads' }));
    const out = await inTenant(() => svc.logs());
    expect(out.data[0]).toMatchObject({
      id: 'led-1', type: 'adjustment', unitCost: 120.5,
      productName: 'Panjabi', warehouseName: 'Main', performedBy: 'System',
    });
    expect(prisma.physicalInventoryLedger.findMany).not.toHaveBeenCalled();
  });

  it('flag OFF stays on Prisma for logs + transfer requests', async () => {
    const { database, withTenant } = makeDb(() => []);
    const prisma = {
      physicalInventoryLedger: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      stockTransfer: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const svc = makeService(prisma, database, flags({}));
    await inTenant(() => svc.logs());
    await inTenant(() => svc.listTransferRequests());
    expect(prisma.physicalInventoryLedger.findMany).toHaveBeenCalled();
    expect(prisma.stockTransfer.findMany).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('listTransferRequests maps headers/items/requester', async () => {
    const { database } = makeDb((sql) =>
      sql.includes('count(*)') ? [{ total: '1' }]
      : sql.includes('StockTransferItem')
        ? [{ tenant_id: TENANT, id: 'i1', transferId: 't1', productId: 'p1',
             variantId: null, quantity: 3, createdAt: new Date(),
             prod__id: 'p1', prod__name: 'Panjabi', prod__sku: 'S1', var__id: null }]
      : sql.includes('FROM "User"')
        ? [{ id: 'u1', firstName: 'A', lastName: 'B', email: 'a@b.c' }]
      : sql.includes('"StockTransfer"')
        ? [{ tenant_id: TENANT, id: 't1', idempotencyKey: 'POS_TRF_1',
             sourceWarehouseId: 'w1', destWarehouseId: 'w2', status: 'REQUESTED',
             notes: null, performedBy: null, requestedBy: 'u1', orderId: null,
             createdAt: new Date(), completedAt: null,
             sw__id: 'w1', sw__name: 'Main', sw__type: 'main',
             dw__id: 'w2', dw__name: 'Shop', dw__type: 'showroom' }]
        : [],
    );
    const repo = new InventoryDrizzleRepository(database as never);
    const { data, total } = await repo.listTransferRequests(TENANT, 1, 20, ['REQUESTED']);
    expect(total).toBe(1);
    expect((data[0].items as any[])[0].product.name).toBe('Panjabi');
    expect((data[0].requestedByUser as any).email).toBe('a@b.c');
    expect(data[0].completedAt).toBeNull();
  });
});
