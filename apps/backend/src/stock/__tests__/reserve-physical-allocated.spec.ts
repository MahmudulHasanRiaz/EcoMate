import { StockService } from '../stock.service';

/**
 * reservePhysicalAllocated (Round 4): bin rows are locked FOR UPDATE in
 * id order before availability is read, allocation still walks bins in
 * updatedAt order, writes are batched, and a shortfall is decided
 * before any allocation write (no partial allocations without a caller
 * transaction). Database lock semantics are proven against disposable
 * PostgreSQL in the Round 4 proof; these tests pin the application
 * contract.
 */
describe('StockService.reservePhysicalAllocated', () => {
  const makeService = (tx: any) => {
    const prisma: any = {
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const service = new StockService(
      prisma,
      { invalidateByPrefix: jest.fn().mockResolvedValue(undefined) } as any,
      { consumeFIFOAggregated: jest.fn() } as any,
    );
    return service;
  };

  const makeTx = (bins: any[]) => ({
    physicalReservation: {
      upsert: jest.fn().mockResolvedValue({ id: 'res-1' }),
    },
    physicalReservationAllocation: {
      findMany: jest.fn().mockResolvedValue([]),
      createManyAndReturn: jest.fn(async ({ data }: any) =>
        data.map((d: any, i: number) => ({ id: `alloc-${i}`, ...d })),
      ),
    },
    $queryRawUnsafe: jest.fn().mockResolvedValue(bins),
    $executeRawUnsafe: jest.fn().mockResolvedValue(1),
  });

  const params = {
    orderId: 'o1',
    cycleId: 'c1',
    orderItemId: 'oi1',
    productId: 'p1',
    warehouseId: 'w1',
    quantity: 7,
  };

  it('locks bins in id order, allocates in updatedAt order, batches writes', async () => {
    const tx = makeTx([
      // Returned in id order by the locking query; bin-b is older.
      { id: 'bin-a', binLocationId: 'A', quantity: 10, reservedQuantity: 8, updatedAt: new Date('2026-01-02') },
      { id: 'bin-b', binLocationId: 'B', quantity: 10, reservedQuantity: 5, updatedAt: new Date('2026-01-01') },
    ]);
    const service = makeService(tx);

    const allocations = await service.reservePhysicalAllocated({
      ...params,
      tx: tx as any,
    });

    const lockSql = tx.$queryRawUnsafe.mock.calls[0][0] as string;
    expect(lockSql).toContain('ORDER BY id');
    expect(lockSql).toContain('FOR UPDATE');
    expect(lockSql).toContain('"variantId" IS NULL');
    // bin-b first (older updatedAt): 5 available, then bin-a: 2.
    expect(allocations.map((a: any) => [a.physicalInventoryId, a.quantity])).toEqual([
      ['bin-b', 5],
      ['bin-a', 2],
    ]);
    expect(tx.physicalReservationAllocation.createManyAndReturn).toHaveBeenCalledTimes(1);
    expect(tx.$executeRawUnsafe).toHaveBeenCalledTimes(1);
    const updateSql = tx.$executeRawUnsafe.mock.calls[0][0] as string;
    expect(updateSql).toContain('UPDATE "PhysicalInventory"');
    expect(tx.$executeRawUnsafe.mock.calls[0].slice(1)).toEqual([
      'bin-b', 5, 'bin-a', 2,
    ]);
  });

  it('shortfall throws before any allocation or reservedQuantity write', async () => {
    const tx = makeTx([
      { id: 'bin-a', binLocationId: 'A', quantity: 3, reservedQuantity: 1, updatedAt: new Date('2026-01-01') },
    ]);
    const service = makeService(tx);

    await expect(
      service.reservePhysicalAllocated({ ...params, tx: tx as any }),
    ).rejects.toThrow('Insufficient physical stock');
    expect(tx.physicalReservationAllocation.createManyAndReturn).not.toHaveBeenCalled();
    expect(tx.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('existing allocations return as-is without locking bins', async () => {
    const tx = makeTx([]);
    tx.physicalReservationAllocation.findMany.mockResolvedValue([
      { id: 'alloc-0', physicalInventoryId: 'bin-a', quantity: 7 },
    ]);
    const service = makeService(tx);

    const allocations = await service.reservePhysicalAllocated({
      ...params,
      tx: tx as any,
    });

    expect(allocations).toHaveLength(1);
    expect(tx.$queryRawUnsafe).not.toHaveBeenCalled();
  });
});
