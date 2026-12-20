import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { CostingLotService, CostingLotShortfallError } from '../costing-lot.service';

/**
 * FIFO consumption integrity (Round 4 single-statement claim).
 *
 * The claim itself is one SQL statement; its database semantics
 * (FIFO order, fresh-quantity recompute after lock wait, concurrency,
 * tenant isolation, aggregated merge) are proven against disposable
 * PostgreSQL in the Round 4 proof script. These unit tests pin the
 * application contract around the statement: parameters, retry on a
 * concurrently drained candidate set, shortfall behaviour, and that
 * the statement keeps the correctness-critical shape (FOR UPDATE in
 * FIFO order — never SKIP LOCKED, which would consume a newer lot and
 * change COGS).
 */
describe('CostingLotService — FIFO consumption integrity', () => {
  const prisma: any = {
    $queryRawUnsafe: jest.fn(),
  };
  const service = new CostingLotService(attachSqlFake(prisma), attachSqlFake(prisma) as never);

  const baseParams = {
    productId: 'p1',
    variantId: null,
    warehouseId: 'w1',
    type: 'FULFILLMENT' as any,
    referenceType: 'ORDER_ITEM',
    referenceId: 'oi-1',
  };

  beforeEach(() => jest.clearAllMocks());

  it('claims oldest lots first in one statement and returns Decimal unit costs', async () => {
    prisma.$queryRawUnsafe.mockResolvedValueOnce([
      { lotId: 'lot-1', quantity: 5, unitCost: '10.00', needed_count: 2 },
      { lotId: 'lot-2', quantity: 2, unitCost: '11.50', needed_count: 2 },
    ]);

    const consumed = await service.consumeFIFO({ ...baseParams, quantity: 7 });

    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(consumed.map((c) => [c.lotId, c.quantity, c.unitCost.toString()])).toEqual([
      ['lot-1', 5, '10'],
      ['lot-2', 2, '11.5'],
    ]);
    const [sql, ...args] = prisma.$queryRawUnsafe.mock.calls[0];
    // Null variant: IS NULL predicate, no variant bind parameter.
    expect(sql).toContain('"variantId" IS NULL');
    expect(args).toEqual(['p1', 'w1', 7, 'FULFILLMENT', 'ORDER_ITEM', 'oi-1']);
  });

  it('locks candidates FOR UPDATE in FIFO order, never SKIP LOCKED', async () => {
    prisma.$queryRawUnsafe.mockResolvedValueOnce([
      { lotId: 'lot-1', quantity: 1, unitCost: '10.00', needed_count: 1 },
    ]);

    await service.consumeFIFO({ ...baseParams, quantity: 1 });

    const sql = prisma.$queryRawUnsafe.mock.calls[0][0] as string;
    expect(sql).toContain('FOR UPDATE OF l');
    expect(sql).not.toContain('SKIP LOCKED');
    expect(sql).toContain('ORDER BY "receivedAt", "createdAt", id');
    // Guarded decrement: remainingQty can never go negative.
    expect(sql).toContain('l."remainingQty" >= c.qty');
    // Plain mode inserts (unique violation on repeated reference+lot,
    // as before); only aggregated mode upserts.
    expect(sql).not.toContain('ON CONFLICT');
  });

  it('binds the variant id when a variant is given', async () => {
    prisma.$queryRawUnsafe.mockResolvedValueOnce([
      { lotId: 'lot-v', quantity: 3, unitCost: '9.00', needed_count: 1 },
    ]);

    await service.consumeFIFO({ ...baseParams, variantId: 'v1', quantity: 3 });

    const [sql, ...args] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('"variantId" = $2');
    expect(args).toEqual(['p1', 'v1', 'w1', 3, 'FULFILLMENT', 'ORDER_ITEM', 'oi-1']);
  });

  it('retries when candidates were drained concurrently, then consumes the next lots', async () => {
    prisma.$queryRawUnsafe
      // Candidates existed but claimed 0: drained while waiting on locks.
      .mockResolvedValueOnce([
        { lotId: null, quantity: null, unitCost: null, needed_count: 1 },
      ])
      .mockResolvedValueOnce([
        { lotId: 'lot-2', quantity: 4, unitCost: '11.00', needed_count: 1 },
      ]);

    const consumed = await service.consumeFIFO({ ...baseParams, quantity: 4 });

    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(2);
    expect(consumed.map((c) => c.lotId)).toEqual(['lot-2']);
  });

  it('throws CostingLotShortfallError when no lots cover the movement', async () => {
    prisma.$queryRawUnsafe.mockResolvedValueOnce([
      { lotId: null, quantity: null, unitCost: null, needed_count: 0 },
    ]);
    const errorSpy = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => {});

    await expect(
      service.consumeFIFO({ ...baseParams, quantity: 7 }),
    ).rejects.toBeInstanceOf(CostingLotShortfallError);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('shortfall 7'),
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('ORDER_ITEM:oi-1'),
    );
  });

  it('allowShortfall returns the partial consumption instead of throwing', async () => {
    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([
        { lotId: 'lot-1', quantity: 2, unitCost: '10.00', needed_count: 1 },
      ])
      .mockResolvedValueOnce([
        { lotId: null, quantity: null, unitCost: null, needed_count: 0 },
      ]);
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => {});

    const consumed = await service.consumeFIFO({
      ...baseParams,
      quantity: 7,
      allowShortfall: true,
    });

    expect(consumed.map((c) => [c.lotId, c.quantity])).toEqual([['lot-1', 2]]);
  });

  it('aggregated mode upserts on the reference+lot unique key and tolerates shortfall', async () => {
    prisma.$queryRawUnsafe.mockResolvedValueOnce([
      { lotId: null, quantity: null, unitCost: null, needed_count: 0 },
    ]);
    const errorSpy = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => {});

    const consumed = await service.consumeFIFOAggregated({
      ...baseParams,
      quantity: 7,
    });

    expect(consumed).toEqual([]);
    const sql = prisma.$queryRawUnsafe.mock.calls[0][0] as string;
    expect(sql).toContain(
      'ON CONFLICT ("referenceType", "referenceId", "costingLotId", type)',
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('shortfall 7'),
    );
  });

  it('logs nothing when the lots fully cover the movement', async () => {
    prisma.$queryRawUnsafe.mockResolvedValueOnce([
      { lotId: 'lot-1', quantity: 4, unitCost: '10.00', needed_count: 1 },
    ]);
    const errorSpy = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => {});

    const consumed = await service.consumeFIFO({ ...baseParams, quantity: 4 });

    expect(consumed).toHaveLength(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('zero quantity is a no-op without touching the database', async () => {
    const consumed = await service.consumeFIFO({ ...baseParams, quantity: 0 });
    expect(consumed).toEqual([]);
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });
});
