import {
  StockWriteDrizzleRepository,
  exactTotalCost,
  exactUnitCost,
  selectStockWrite,
  withSerializableRetry,
} from '../stock-write-drizzle.repository';

describe('packet23 stock write selection + money', () => {
  it('flag off/unwired = Prisma (null)', () => {
    expect(
      selectStockWrite(undefined, undefined, 'stock.managed-operate', 't', () => 't'),
    ).toBeNull();
    expect(
      selectStockWrite(
        { isClosureEnabled: () => false },
        undefined,
        'stock.managed-operate',
        't',
        () => 't',
      ),
    ).toBeNull();
  });

  it('enabled but unwired throws, never silent Prisma', () => {
    expect(() =>
      selectStockWrite(
        { isClosureEnabled: () => true },
        undefined,
        'stock.physical-operate',
        't',
        () => 't',
      ),
    ).toThrow('refusing to silently fall back');
  });

  it('exact money rounding-once HALF_UP', () => {
    expect(exactUnitCost(1.005)).toBe('1.01');
    expect(exactUnitCost(12.5)).toBe('12.5');
    expect(exactTotalCost(1.005, 3)).toBe('3.02');
    expect(exactTotalCost(10, 10)).toBe('100');
  });

  it('serializable retry: 40001/40P01 whole-tx, max 3', async () => {
    let calls = 0;
    const ok = await withSerializableRetry(async () => {
      calls++;
      if (calls < 3) throw Object.assign(new Error('ser'), { code: '40001' });
      return 'done';
    });
    expect(ok).toBe('done');
    expect(calls).toBe(3);
    let calls2 = 0;
    await expect(
      withSerializableRetry(async () => {
        calls2++;
        throw Object.assign(new Error('ser'), { code: '40P01' });
      }),
    ).rejects.toThrow('ser');
    expect(calls2).toBe(3);
    let calls3 = 0;
    await expect(
      withSerializableRetry(async () => {
        calls3++;
        throw Object.assign(new Error('other'), { code: '23505' });
      }),
    ).rejects.toThrow('other');
    expect(calls3).toBe(1);
  });

  it('repository issues tenant-predicate SQL in one withTenant tx', async () => {
    const queries: { sql: string; params?: unknown[] }[] = [];
    const tx = {
      query: async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('FROM "Product" p WHERE p.tenant_id'))
          return [
            {
              id: 'p1',
              type: 'simple',
              manageStock: true,
              availabilityMode: 'MANAGED_STOCK',
              managedStockQuantity: 20,
              reservedStock: 0,
            },
          ];
        if (sql.includes('SELECT p.stock'))
          return [{ s: 24, r: 0 }];
        return [];
      },
    };
    const database = {
      withTenant: async (
        _tenant: string,
        fn: (t: typeof tx) => Promise<unknown>,
        options: unknown,
      ) => {
        expect(options).toEqual({
          accessMode: 'read-write',
          operationClass: 'write',
        });
        return fn(tx);
      },
    };
    const repo = new StockWriteDrizzleRepository(database as never);
    const targets = await repo.operateManaged('tenant-1', 'add', {
      productId: 'p1',
      quantity: 4,
      reference: 'manual-1',
      performedBy: 'u1',
    });
    expect(targets).toEqual([{ productId: 'p1', variantId: null, qty: 4 }]);
    for (const q of queries) {
      expect(q.sql).toContain('tenant_id');
      expect(q.params?.[0]).toBe('tenant-1');
      expect(q.sql).not.toContain('sql.raw');
    }
  });
});
