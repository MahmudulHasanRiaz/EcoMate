import {
  physicalRestoreApplies,
  restoreForOrderInTx,
  selectCancelReturnStock,
  CancelReturnStockDrizzleRepository,
} from '../cancel-return-stock-drizzle.repository';
import { StockRouterService } from '../stock-router.service';
import { runWithTenant } from '../../tenancy/tenant-context';

/**
 * Packet28-A unit: selector fail-to-Prisma, router-decision
 * equivalence, leaf leg shapes on a recording fake tx.
 * Real-DB proof is the golden spec (DEC-22); fakes here are
 * logic only, never counted as equivalence.
 */
const TENANT = '22222222-2222-4222-8222-222222222222';

describe('packet28-A selector', () => {
  const repo = new CancelReturnStockDrizzleRepository({
    withTenant: async () => undefined,
  } as never);
  const flags = (on: boolean) =>
    ({ isClosureEnabled: () => on }) as never;

  it('flag off / no flags / no tenant context -> Prisma (null)', async () => {
    expect(selectCancelReturnStock(undefined, repo)).toBeNull();
    await runWithTenant({ tenantId: TENANT, slug: 'b' }, async () => {
      expect(selectCancelReturnStock(flags(false), repo)).toBeNull();
      expect(selectCancelReturnStock(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
    });
    // Context-less leg stays Prisma even when enabled.
    expect(selectCancelReturnStock(flags(true), repo)).toBeNull();
  });

  it('enabled but unwired throws, never silent fallback', async () => {
    await runWithTenant({ tenantId: TENANT, slug: 'b' }, async () => {
      expect(() => selectCancelReturnStock(flags(true), undefined)).toThrow(
        /orders\.cancel-return-stock.*not wired/,
      );
    });
  });
});

describe('packet28-A physicalRestoreApplies == router pi decision', () => {
  const router = new StockRouterService(undefined as never);
  const modes = [
    'ALWAYS_IN_STOCK',
    'ALWAYS_OUT_OF_STOCK',
    'MANAGED_STOCK',
    'INVENTORY_CONTROLLED',
    'SOMETHING_ELSE',
    null,
    undefined,
  ];
  it('matches for every mode x IM on/off', () => {
    for (const mode of modes) {
      for (const im of [true, false]) {
        expect(physicalRestoreApplies(mode, im)).toBe(
          router.resolve(mode, 'add', im).pi !== 'skip',
        );
      }
    }
  });
});

type Call = { sql: string; params: unknown[] };
function fakeTx(claimWon: boolean) {
  const calls: Call[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('FROM "Order" AS o') && sql.includes('FOR UPDATE'))
      return [{ id: 'ord1' }];
    if (sql.includes('FROM "OrderStockCycle"')) return [{ id: 'cy1' }];
    if (sql.includes('"SystemSetting"')) return [{ value: 'true' }];
    if (sql.includes('FROM "OrderItem" AS i'))
      return [
        {
          id: 'item1', productId: 'p1', variantId: null, comboId: null,
          quantity: 5, isManual: false,
          managedStockReserved: true, managedStockDeducted: true,
          prodId: 'p1', prodAvailabilityMode: 'MANAGED_STOCK',
          prodManageStock: true, prodSyncManagedStock: false,
          prodWarehouseId: 'wh1', prodName: 'P1',
        },
      ];
    if (sql.includes('FROM "Return" AS r'))
      return [
        {
          id: 'ret1',
          items: [{ productId: 'p1', quantity: 3, damagedQuantity: 1 }],
        },
      ];
    if (sql.includes('UPDATE "OrderItem" AS r'))
      return claimWon ? [{ id: 'item1' }] : [];
    if (sql.includes('FROM "Product" p WHERE') && sql.includes('ANY'))
      return [
        {
          id: 'p1', type: 'simple', manageStock: true,
          availabilityMode: 'MANAGED_STOCK',
          managedStockQuantity: 10, reservedStock: 3,
        },
      ];
    if (sql.includes('SELECT p.stock AS s'))
      return [{ s: 12, r: 3 }];
    if (sql.includes('FROM "PhysicalReservation" AS r'))
      return [
        {
          id: 'res1', status: 'CONSUMED', productId: 'p1',
          variantId: null, warehouseId: 'wh1',
        },
      ];
    if (sql.includes('UPDATE "PhysicalReservation" AS r'))
      return [{ id: 'res1' }];
    if (sql.includes('PhysicalReservationAllocation'))
      return [{ id: 'al1', physicalInventoryId: 'pi1', quantity: 5 }];
    if (sql.includes('UPDATE "PhysicalInventory" AS pi') && sql.includes('>='))
      return [{ id: 'pi1' }];
    if (sql.includes('FROM "PhysicalInventory" AS pi'))
      return [{ quantity: 12, reservedQuantity: 1 }];
    if (sql.includes('CostingLotConsumption'))
      return [
        {
          id: 'cc1', costingLotId: 'lot1', quantity: 5,
          unitCost: '10.50', restoredQty: 0,
        },
      ];
    if (sql.includes('INSERT INTO "CostingLotRestoration"'))
      return [{ id: 'clr1' }];
    if (sql.includes('UPDATE "OrderStockCycle"')) return [{ id: 'cy1' }];
    return [];
  };
  return { tx: { query }, calls };
}

describe('packet28-A restoreForOrderInTx legs (fake tx)', () => {
  it('settled replay: managed add + physical walk only the unsettled remainder', async () => {
    const { tx, calls } = fakeTx(true);
    const out = await restoreForOrderInTx(tx as never, TENANT, {
      orderId: 'ord1',
      referencePrefix: 'cancel',
      performedBy: 'staff1',
    });
    expect(out).toEqual({ found: true, cycleId: 'cy1', cycleTerminated: true });
    // Every statement tenant-predicated / tenant-bound first.
    for (const c of calls) {
      if (c.sql.includes('set_config')) continue;
      expect(c.params[0]).toBe(TENANT);
    }
    // Managed add quantity = 5 - settled total 3 = 2.
    const invLogs = calls.filter((c) => c.sql.includes('INSERT INTO "InventoryLog"'));
    expect(invLogs.map((c) => c.params[4])).toContain(2);
    // Physical increment take = 2 (skip settled good 2, budget 2).
    const piInc = calls.find(
      (c) => c.sql.includes('UPDATE "PhysicalInventory" AS pi') && c.sql.includes('quantity = pi.quantity +'),
    );
    expect(piInc?.params[2]).toBe(2);
    // RELEASE + RESTORATION ledgers, reference cancel-ord1.
    const ledgers = calls.filter((c) =>
      c.sql.includes('INSERT INTO "PhysicalInventoryLedger"'),
    );
    expect(ledgers.map((c) => c.params[10])).toEqual(['RELEASE', 'RESTORATION']);
    expect(ledgers[0].params[11]).toBe('cancel-ord1');
    // Costing: full remaining 5 (preserved Prisma quirk),
    // exact money string via bignumber, on-conflict guard.
    const costing = calls.find((c) =>
      c.sql.includes('INSERT INTO "CostingLotRestoration"'),
    );
    expect(costing?.sql).toContain('ON CONFLICT ("consumptionId", "returnReferenceId") DO NOTHING');
    expect(costing?.params[5]).toBe(5);
    expect(costing?.params[6]).toBe('10.5');
    expect(costing?.params[4]).toBe('reversal-cy1');
  });

  it('lost managed claim spends no managed leg (exactly-once)', async () => {
    const { tx, calls } = fakeTx(false);
    await restoreForOrderInTx(tx as never, TENANT, {
      orderId: 'ord1',
      referencePrefix: 'cancel',
    });
    expect(
      calls.some((c) => c.sql.includes('INSERT INTO "InventoryLog"')),
    ).toBe(false);
    expect(
      calls.some((c) => c.sql.includes('INSERT INTO "ManagedStockLedger"')),
    ).toBe(false);
  });

  it('missing / cross-tenant order is a no-op', async () => {
    const calls: Call[] = [];
    const tx = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return [];
      },
    };
    const out = await restoreForOrderInTx(tx as never, TENANT, {
      orderId: 'other-tenant-order',
      referencePrefix: 'return',
    });
    expect(out).toEqual({ found: false, cycleId: null, cycleTerminated: false });
    expect(calls).toHaveLength(1);
  });
});
