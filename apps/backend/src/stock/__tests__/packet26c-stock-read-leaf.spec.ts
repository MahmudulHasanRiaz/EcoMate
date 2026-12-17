import {
  hasExistingPhysicalReservationInTx,
  isInventoryManagementEnabledInTx,
  physicalAvailabilityByWarehouseInTx,
  type StockReadTx,
} from '../stock-read-drizzle';

/**
 * Packet26-C unit proof (DB-free): stock-read InTx leaf
 * branching + tenant predicate / bound params on every query.
 * Real-DB equivalence is the packet26c golden.
 */
const T = 'tenant-1';

function fakeTx(responses: Record<string, unknown>[][]) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const tx: StockReadTx = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      return responses.shift() ?? [];
    },
  };
  return { tx, calls };
}

describe('packet26c stock-read InTx leaves', () => {
  it('inventory flag: only exact true; missing/other = false', async () => {
    const { tx, calls } = fakeTx([[{ value: 'true' }], [{ value: 'TRUE' }], []]);
    await expect(isInventoryManagementEnabledInTx(tx, T)).resolves.toBe(true);
    await expect(isInventoryManagementEnabledInTx(tx, T)).resolves.toBe(false);
    await expect(isInventoryManagementEnabledInTx(tx, T)).resolves.toBe(false);
    expect(calls[0].sql).toContain('tenant_id = $1');
    expect(calls[0].params).toEqual([T, 'inventory_enabled']);
  });

  it('reservation: item form with cycle; bare order form; combo form', async () => {
    let f = fakeTx([[{ one: 1 }]]);
    await expect(
      hasExistingPhysicalReservationInTx(f.tx, T, 'o1', 'i1', undefined, 'c1'),
    ).resolves.toBe(true);
    expect(f.calls[0].sql).toContain('"PhysicalReservation"');
    expect(f.calls[0].sql).toContain("status IN ('ACTIVE', 'CONSUMED')");
    expect(f.calls[0].sql).toContain('"orderItemId" = $3');
    expect(f.calls[0].sql).toContain('"cycleId" = $4');
    expect(f.calls[0].params).toEqual([T, 'o1', 'i1', 'c1']);

    f = fakeTx([[]]);
    await expect(hasExistingPhysicalReservationInTx(f.tx, T, 'o1')).resolves.toBe(false);
    expect(f.calls[0].sql).not.toContain('orderItemId');
    expect(f.calls[0].sql).not.toContain('cycleId');
    expect(f.calls[0].params).toEqual([T, 'o1']);

    f = fakeTx([[{ one: 1 }]]);
    await expect(
      hasExistingPhysicalReservationInTx(f.tx, T, 'o1', 'i1', 'comp1', 'c1'),
    ).resolves.toBe(true);
    expect(f.calls[0].sql).toContain('"ComboComponentPhysicalReservation"');
    expect(f.calls[0].sql).toContain('"componentId" = $3');
    expect(f.calls[0].sql).not.toContain('orderItemId');
    expect(f.calls[0].params).toEqual([T, 'o1', 'comp1', 'c1']);
    for (const c of f.calls) expect(c.sql).toContain('tenant_id = $1');
  });

  it('availability: sums per warehouse, rowCount, total; variant null-folding', async () => {
    const { tx, calls } = fakeTx([
      [
        { warehouseId: 'w1', quantity: 10, reservedQuantity: 3, n: 2 },
        { warehouseId: 'w2', quantity: 5, reservedQuantity: 5, n: 1 },
      ],
      [],
    ]);
    const r = await physicalAvailabilityByWarehouseInTx(tx, T, 'p1');
    expect(r.rowCount).toBe(3);
    expect(r.totalAvailable).toBe(7);
    expect([...r.byWarehouse.entries()]).toEqual([
      ['w1', 7],
      ['w2', 0],
    ]);
    expect(calls[0].sql).toContain('tenant_id = $1');
    expect(calls[0].sql).toContain('IS NOT DISTINCT FROM $3');
    expect(calls[0].params).toEqual([T, 'p1', null]);

    const empty = await physicalAvailabilityByWarehouseInTx(tx, T, 'p1', '');
    expect(empty).toEqual({ rowCount: 0, totalAvailable: 0, byWarehouse: new Map() });
    expect(calls[1].params).toEqual([T, 'p1', null]);
  });
});
