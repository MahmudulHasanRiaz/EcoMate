import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  CustomersOrderMoneySummaryDrizzleRepository,
  selectCustomersOrderMoneySummary,
} from '../customers-order-money-summary-drizzle.repository';

/**
 * Packet49-B unit: 'customers.order-money-summary'
 * selection + SQL shape + exact-Decimal mapping. Flag
 * OFF / context-less = Prisma (selector null);
 * enabled-but-unwired throws; total/SUM pinned ::text
 * -> Prisma.Decimal, never float; no capability-secret
 * column referenced. Real-DB equivalence + isolation
 * is the packet49b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'customers.order-money-summary': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};

function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'customers.order-money-summary',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function makeRepo(detail: boolean) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const options: unknown[] = [];
  const agg = [{ count: 2, total: '250.01' }];
  const recent = [
    {
      id: 'o2',
      displayId: 'ORD-2',
      total: '0.01',
      statusId: 's1',
      createdAt: new Date('2026-12-02T00:00:00.000Z'),
      ...(detail ? { secondaryPhone: '+8801000000000' } : {}),
      statusName: 'Delivered',
      statusColor: '#22C55E',
      ...(detail ? { itemCount: 3 } : {}),
    },
    {
      id: 'o1',
      displayId: 'ORD-1',
      total: '250.00',
      statusId: 'sX',
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
      ...(detail ? { secondaryPhone: null } : {}),
      statusName: null,
      statusColor: null,
      ...(detail ? { itemCount: 0 } : {}),
    },
  ];
  let n = 0;
  const database = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: {
        query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          return n++ === 0 ? agg : recent;
        },
      });
    },
  };
  return {
    repo: new CustomersOrderMoneySummaryDrizzleRepository(database as never),
    calls,
    options,
  };
}

describe('packet49-B order-money-summary selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo(true);
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectCustomersOrderMoneySummary(repo, makeFlags(false)),
      ).toBeNull();
      expect(selectCustomersOrderMoneySummary(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo(true);
    expect(selectCustomersOrderMoneySummary(repo, makeFlags(true))).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo(true);
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectCustomersOrderMoneySummary(repo, makeFlags(true))).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectCustomersOrderMoneySummary(undefined, makeFlags(true)),
      ).toThrow(/order-money-summary.*not wired/);
    });
  });
});

describe('packet49-B order-money-summary SQL + money shape', () => {
  it('detail (findOne): exact Decimal, secondaryPhone + _count, take 15', async () => {
    const { repo, calls, options } = makeRepo(true);
    const out = await repo.orderMoneySummary(TENANT, 'cust-1', true);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(2);
    expect(out.aggregation._count).toBe(2);
    expect(out.aggregation._sum.total).toBeInstanceOf(Prisma.Decimal);
    expect(out.aggregation._sum.total?.toString()).toBe('250.01');
    expect(out.recentOrders[0].total.toString()).toBe('0.01');
    expect(out.recentOrders[0]).toEqual({
      id: 'o2',
      displayId: 'ORD-2',
      total: new Prisma.Decimal('0.01'),
      statusId: 's1',
      createdAt: new Date('2026-12-02T00:00:00.000Z'),
      secondaryPhone: '+8801000000000',
      status: { name: 'Delivered', color: '#22C55E' },
      _count: { items: 3 },
    });
    // Corrupt/cross-tenant status -> null, never leaked.
    expect(out.recentOrders[1].status).toBeNull();
    for (const { sql, params } of calls) {
      expect(sql).toContain('tenant_id = $1');
      expect(sql).toContain(`o.kind::text = 'SALE'`);
      expect(sql).toContain('o."trashedAt" IS NULL');
      expect(sql).not.toContain('viewToken');
      expect(sql).not.toContain('idempotencyKey');
      expect(params?.[0]).toBe(TENANT);
      expect(params?.[1]).toBe('cust-1');
    }
    expect(calls[0].sql).toContain('SUM(o.total)::text');
    expect(calls[1].sql).toContain('o.total::text');
    expect(calls[1].sql).toContain('"secondaryPhone"');
    expect(calls[1].params?.[2]).toBe(15);
  });

  it('summary (getOrderSummary): no secondaryPhone/_count, take 5', async () => {
    const { repo, calls } = makeRepo(false);
    const out = await repo.orderMoneySummary(TENANT, 'cust-1', false);
    expect(out.recentOrders[0]).not.toHaveProperty('secondaryPhone');
    expect(out.recentOrders[0]).not.toHaveProperty('_count');
    expect(calls[1].sql).not.toContain('secondaryPhone');
    expect(calls[1].sql).not.toContain('OrderItem');
    expect(calls[1].params?.[2]).toBe(5);
  });

  it('empty set: count 0, SUM null -> _sum.total null (Prisma shape)', async () => {
    const database = {
      withTenant: async (
        _t: string,
        fn: (tx: { query: () => Promise<unknown[]> }) => Promise<unknown>,
      ) => {
        let n = 0;
        return fn({
          query: async () => (n++ === 0 ? [{ count: 0, total: null }] : []),
        });
      },
    };
    const repo = new CustomersOrderMoneySummaryDrizzleRepository(
      database as never,
    );
    await expect(repo.orderMoneySummary(TENANT, 'none', true)).resolves.toEqual(
      { aggregation: { _count: 0, _sum: { total: null } }, recentOrders: [] },
    );
  });
});
