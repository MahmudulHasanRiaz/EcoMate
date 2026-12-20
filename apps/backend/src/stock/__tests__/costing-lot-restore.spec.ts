import { Logger } from '@nestjs/common';
import { installTenantContext, SQL_FAKE_TENANT } from '../../testing/sql-fake';
installTenantContext();
import { Decimal } from '../../database/shared-types';
import { CostingLotService } from '../costing-lot.service';

/**
 * restoreForReturn integrity (inventory audit fix round, WS1 item 12):
 *  · A second call with the SAME returnReferenceId is a no-op — the first
 *    version re-walked the pool and restored the same units twice (or
 *    threw "insufficient consumption history" on an already-done restore).
 *  · A call interrupted mid-way resumes for the remainder only, topping up
 *    the existing restoration row (the (consumptionId, returnReferenceId)
 *    unique key forbids a second row).
 *  · When the caller identifies the returned order's own consumptions
 *    (orderItemIds / cycleId), those are restored from FIRST — the exact
 *    cost basis of the units that went out — before the general pool.
 *  · FIFO consumption orders by receivedAt, then createdAt (item 11).
 */
describe('CostingLotService — restoreForReturn', () => {
  let service: CostingLotService;
  let query: jest.Mock;
  let priorRows: any[];
  let consumptionRows: any[];

  const D = (n: number) => new Decimal(n);

  const consumption = (overrides: Record<string, any> = {}) => ({
    id: 'cons-1',
    referenceId: 'oi-foreign',
    cycleId: null,
    quantity: 5,
    unitCost: D(10),
    restorations: [] as { quantity: number }[],
    ...overrides,
  });

  const callsFor = (fragment: string) =>
    query.mock.calls.filter(([sql]: any[]) => String(sql).includes(fragment));

  beforeEach(() => {
    priorRows = [];
    consumptionRows = [];
    // SQL boundary: prior-restorations read, consumption-pool read,
    // then restoration/lot writes — dispatched on the statement.
    query = jest.fn(async (sql: string) => {
      if (sql.includes('r."returnReferenceId"')) return priorRows;
      if (sql.includes('AS restored'))
        return consumptionRows.map((c) => ({
          id: c.id,
          quantity: c.quantity,
          unitCost: String(c.unitCost),
          referenceId: c.referenceId,
          cycleId: c.cycleId,
          restored: (c.restorations ?? []).reduce(
            (s: number, r: any) => s + r.quantity,
            0,
          ),
        }));
      return [];
    });
    const database: any = {
      withTenant: jest.fn(async (_tenantId: string, cb: any) =>
        cb({ query }),
      ),
    };
    service = new CostingLotService({} as never, database as never);
  });

  const params = (overrides: Record<string, any> = {}) => ({
    returnReferenceId: 'RET-1',
    productId: 'p1',
    variantId: null,
    warehouseId: 'w1',
    returnQty: 3,
    ...overrides,
  });

  it('restores from the pool and writes a restoration + RET lot per batch', async () => {
    consumptionRows = [consumption()];

    await service.restoreForReturn(params());

    const restInserts = callsFor('INSERT INTO "CostingLotRestoration"');
    expect(restInserts).toHaveLength(1);
    expect(restInserts[0][1]).toEqual(
      expect.arrayContaining(['cons-1', 'RET-1', 3]),
    );
    const lotInserts = callsFor('INSERT INTO "CostingLot"');
    expect(lotInserts).toHaveLength(1);
    // quantity and remainingQty share the $9 bind.
    expect(lotInserts[0][0]).toContain('$9,$9');
    expect(lotInserts[0][1][8]).toBe(3);
  });

  it('is a no-op when the same returnReferenceId already restored the full quantity', async () => {
    priorRows = [{ id: 'rest-1', consumptionId: 'cons-1', quantity: 3 }];

    await service.restoreForReturn(params());

    // Only the prior-restorations read ran; no pool read, no writes.
    expect(query).toHaveBeenCalledTimes(1);
    expect(callsFor('INSERT')).toHaveLength(0);
    expect(callsFor('UPDATE')).toHaveLength(0);
  });

  it('resumes an interrupted restore: tops up the existing row and restores only the remainder', async () => {
    // First call restored 2 of 5 under RET-1, then died.
    priorRows = [{ id: 'rest-1', consumptionId: 'cons-1', quantity: 2 }];
    consumptionRows = [consumption({ restorations: [{ quantity: 2 }] })];

    await service.restoreForReturn(params({ returnQty: 5 }));

    // Remaining = 5 − 2 already restored = 3, applied as a top-up of the
    // existing row (a second create would violate the unique key).
    expect(callsFor('INSERT INTO "CostingLotRestoration"')).toHaveLength(0);
    const updates = callsFor('UPDATE "CostingLotRestoration"');
    expect(updates).toHaveLength(1);
    expect(updates[0][1]).toEqual([SQL_FAKE_TENANT, 'rest-1', 3]);
    const lotInserts = callsFor('INSERT INTO "CostingLot"');
    expect(lotInserts).toHaveLength(1);
    expect(lotInserts[0][1][8]).toBe(3);
  });

  it("prefers the returned order's OWN consumptions over newer foreign ones", async () => {
    const foreignNewer = consumption({
      id: 'cons-foreign',
      referenceId: 'oi-foreign',
      unitCost: D(99),
    });
    const ownOlder = consumption({
      id: 'cons-own',
      referenceId: 'oi-own',
      unitCost: D(10),
    });
    // Pool arrives newest-first (foreign first) — preference must reorder.
    consumptionRows = [foreignNewer, ownOlder];

    await service.restoreForReturn(params({ orderItemIds: ['oi-own'] }));

    const restInserts = callsFor('INSERT INTO "CostingLotRestoration"');
    expect(restInserts).toHaveLength(1);
    expect(restInserts[0][1]).toEqual(
      expect.arrayContaining(['cons-own', 3]),
    );
  });

  it('prefers own consumptions by cycleId as well', async () => {
    const foreign = consumption({ id: 'cons-foreign', cycleId: 'cycle-x' });
    const own = consumption({ id: 'cons-own', cycleId: 'cycle-1', referenceId: 'oi-z' });
    consumptionRows = [foreign, own];

    await service.restoreForReturn(params({ cycleId: 'cycle-1' }));

    const restInserts = callsFor('INSERT INTO "CostingLotRestoration"');
    expect(restInserts).toHaveLength(1);
    expect(restInserts[0][1]).toEqual(expect.arrayContaining(['cons-own']));
  });

  it('still throws when the restorable pool genuinely cannot cover the return', async () => {
    consumptionRows = [consumption({ quantity: 2 })];

    await expect(service.restoreForReturn(params({ returnQty: 5 }))).rejects.toThrow(
      /insufficient consumption history/,
    );
    expect(callsFor('INSERT INTO "CostingLotRestoration"')).toHaveLength(0);
  });
});

describe('CostingLotService — FIFO order tiebreak (item 11)', () => {
  it('consumeFIFO orders by receivedAt asc, then createdAt asc (id breaks exact ties)', async () => {
    const query = jest
      .fn()
      .mockResolvedValue([
        { lotId: null, quantity: null, unitCost: null, needed_count: 0 },
      ]);
    const database: any = {
      withTenant: jest.fn(async (_tenantId: string, cb: any) =>
        cb({ query }),
      ),
    };
    const service = new CostingLotService({} as never, database as never);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});

    await service.consumeFIFO({
      productId: 'p1',
      variantId: null,
      warehouseId: 'w1',
      quantity: 1,
      type: 'FULFILLMENT' as any,
      referenceType: 'ORDER_ITEM',
      referenceId: 'oi-1',
      allowShortfall: true,
    });

    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain('ORDER BY "receivedAt", "createdAt", id');
  });
});
