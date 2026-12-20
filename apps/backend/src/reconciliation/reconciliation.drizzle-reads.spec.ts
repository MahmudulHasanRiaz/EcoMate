import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { ReconciliationFinderService } from './reconciliation-finder.service';

/**
 * Dual-path read tests (packet16-F, hr-schedule pattern). Fakes
 * prove flag selection, SQL/params and shape — NOT golden proof
 * (real-DB golden owed before flag-on). 'reconciliation.reads'
 * is not in the shipped registry yet; the coordinator registers
 * it + env in the packet16 integration, so the spec supplies
 * its own registry entry.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'reconciliation.reads': {
    owner: 'drizzle-migration',
    description: 'Reconciliation report reads served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
};

function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'reconciliation.reads',
  });
const disabled = () => makeFlags({});

const MODELS = [
  'return',
  'order',
  'product',
  'productVariant',
  'physicalReservation',
  'comboComponentPhysicalReservation',
  'physicalInventoryLedger',
  'orderItemComboComponent',
  'dispatch',
  'managedStockLedger',
  'physicalInventory',
  'costingLot',
  'orderItem',
  'costingLotConsumption',
] as const;

function makePrisma() {
  const prisma: Record<string, any> = {};
  for (const model of MODELS) {
    prisma[model] = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    };
  }
  return prisma;
}

function makeDatabase(handler: (sql: string, params?: unknown[]) => unknown[]) {
  const query = jest.fn(async (sql: string, params?: unknown[]) =>
    handler(sql, params),
  );
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _opts?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

function makeService(prisma: any, database?: any, flags?: any) {
  return new ReconciliationFinderService(
    prisma,
    {
      isInventoryManagementEnabled: jest.fn().mockResolvedValue(false),
    } as never,
    {
      scanDriftedOrders: jest.fn().mockResolvedValue([]),
      verifyStockIntegrity: jest
        .fn()
        .mockResolvedValue({ checked: 0, pass: 0, fail: 0, products: [] }),
    } as never,
    database,
    flags,
  );
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function prismaCalls(prisma: Record<string, any>): number {
  return MODELS.reduce(
    (sum, m) =>
      sum +
      prisma[m].findMany.mock.calls.length +
      prisma[m].count.mock.calls.length,
    0,
  );
}

describe('ReconciliationFinderService closure-flag selection', () => {
  it('flag off: buildReport stays on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeService(prisma, database, disabled());
    const report = await inTenant(() => svc.buildReport());
    expect(report.rows).toEqual([]);
    expect(prismaCalls(prisma)).toBeGreaterThan(0);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on: empty report via SQL only, every query tenant-scoped', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase((sql) =>
      sql.includes('count(*)') ? [{ total: '0' }] : [],
    );
    const svc = makeService(prisma, database, enabled());
    const report = await inTenant(() => svc.buildReport());
    expect(prismaCalls(prisma)).toBe(0);
    expect(report.rows).toEqual([]);
    expect(report.counts).toMatchObject({ R1: 0, R2: 0, R6: 0, R8: 0 });
    expect(report.checks.map((c) => c.key)).toEqual([
      'Q1',
      'Q2',
      'Q3',
      'Q4',
      'Q5',
      'Q6',
      'Q7',
      'Q8',
    ]);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    // 20 unconditional queries on empty data; conditional clusters
    // (deductions, R4 orphans, Q6 terminal, Q7 consumptions, Q8
    // names) short-circuit exactly like the Prisma path.
    expect(query.mock.calls.length).toBeGreaterThanOrEqual(20);
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
      expect(params?.[0]).toBe(TENANT_ID);
    }
  });

  it('flag on: R1 row computed from SQL rows (restored evidence keyed)', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase((sql, params) => {
      if (sql.includes('count(*)')) return [{ total: '0' }];
      // Received returns
      if (sql.includes('FROM "Return"') && sql.includes('stockReconciled')) {
        return [
          {
            id: 'ret-1',
            displayId: 'RET-1',
            orderId: 'order-1',
            type: 'FULL',
            status: 'RECEIVED',
            items: [{ productId: 'p-1', variantId: 'v-1', quantity: 5 }],
            stockReconciled: false,
          },
        ];
      }
      // Managed restored by return: 2 of 5 already restored
      if (
        sql.includes('ManagedStockLedger') &&
        sql.includes('"referenceType"')
      ) {
        return [
          {
            referenceId: 'return-ret-1',
            productId: 'p-1',
            variantId: 'v-1',
            quantity: 2,
          },
        ];
      }
      // Orders with items
      if (sql.includes('FROM "Order"') && sql.includes('id = ANY')) {
        return [{ id: 'order-1', displayId: 'ORD-1' }];
      }
      if (sql.includes('FROM "OrderItem"') && sql.includes('"orderId" = ANY')) {
        return [
          {
            orderId: 'order-1',
            productId: 'p-1',
            variantId: 'v-1',
            quantity: 5,
          },
        ];
      }
      // Products by ids
      if (sql.includes('FROM "Product"') && sql.includes('manageStock')) {
        return [
          {
            id: 'p-1',
            name: 'Panjabi',
            availabilityMode: 'MANAGED_STOCK',
            manageStock: true,
          },
        ];
      }
      void params;
      return [];
    });
    const svc = makeService(prisma, database, enabled());
    const report = await inTenant(() => svc.buildReport());
    expect(prismaCalls(prisma)).toBe(0);
    expect(report.counts.R1).toBe(1);
    const row = report.rows.find((r) => r.category === 'R1');
    expect(row).toMatchObject({
      orderDisplayId: 'ORD-1',
      returnDisplayId: 'RET-1',
      productName: 'Panjabi',
      variantId: 'v-1',
      orderedQty: 5,
      receivedGoodQty: 5,
      alreadyRestoredManaged: 2,
      missingManagedQty: 3,
    });
  });

  it('flag on + prismaPinned: apply/fix-all guard stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeService(prisma, database, enabled());
    const report = await inTenant(() =>
      svc.buildReport({ prismaPinned: true }),
    );
    expect(report.rows).toEqual([]);
    expect(prismaCalls(prisma)).toBeGreaterThan(0);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on but unwired: throws instead of silently serving Prisma', async () => {
    const svc = makeService(makePrisma(), undefined, enabled());
    await expect(inTenant(() => svc.buildReport())).rejects.toThrow(
      'reconciliation.reads',
    );
  });
});
