import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ReturnsService } from '../returns.service';
import { ReturnsDrizzleRepository } from '../returns-drizzle.repository';

/** packet15-G: flag selection + mapping. Not golden proof (DEC-22 owed). */
const TENANT = '11111111-2222-4333-8444-555555555555';
const returnRow = {
  tenantId: TENANT, id: 'ret-1', orderId: 'ord-1', displayId: 'RTN-1',
  type: 'FULL', status: 'REQUESTED', items: [{ productId: 'p1', quantity: 2 }],
  reason: null, source: 'STAFF', courier: null, createdBy: null,
  courierReturnId: null, courierStatus: null, stockReconciled: false,
  stockReconciledAt: null, receivedAt: null, receivedById: null,
  refundId: null, exchangeOrderId: null,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  ord__id: 'ord-1', ord__displayId: 'ORD-1',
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
      'returns.reads': { owner: 'drizzle-migration', description: 'r', expiry: 'L3' },
    },
    auditLog: () => {}, warnLog: () => {},
  });
}
const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

describe('returns drizzle reads (packet15-G)', () => {
  it('list maps shape, tenant predicate everywhere, no writes', async () => {
    const { database, query } = makeDb((sql) =>
      sql.includes('count(*)') ? [{ total: '1' }]
      : sql.includes('FROM "Return"') ? [returnRow]
      : sql.includes('FROM "OrderItem"')
        ? [{ orderId: 'ord-1', productId: 'p1', variantId: null, quantity: 2,
             price: '499.50', prod__id: 'p1', prod__name: 'Panjabi',
             prod__sku: 'SKU1', prod__images: [], var__id: null }]
        : [],
    );
    const repo = new ReturnsDrizzleRepository(database as never);
    const { data, total } = await repo.list(TENANT, { page: 1, limit: 20, search: 'RTN_%' });
    expect(total).toBe(1);
    expect(data[0].displayId).toBe('RTN-1');
    const item = (data[0].order as any).items[0];
    expect(item.price).toBeInstanceOf(Prisma.Decimal);
    expect(item.price.toString()).toBe('499.5');
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
      expect((params as unknown[])[0]).toBe(TENANT);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
    }
    const search = query.mock.calls.find(([s]) => s.includes('ILIKE'));
    expect(search?.[1]).toContain('%RTN\\_\\%%');
  });

  it('get missing -> service 404 when enabled; Prisma untouched', async () => {
    const { database } = makeDb(() => []);
    const prisma = { return: { findFirst: jest.fn() } };
    const svc = new ReturnsService(
      prisma as never, undefined as never, undefined,
      database as never,
      flags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'returns.reads' }),
    );
    await expect(inTenant(() => svc.get('nope'))).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.return.findFirst).not.toHaveBeenCalled();
  });

  it('flag OFF stays on Prisma', async () => {
    const { database, withTenant } = makeDb(() => []);
    const prisma = {
      return: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const svc = new ReturnsService(
      prisma as never, undefined as never, undefined,
      database as never, flags({}),
    );
    const out = await inTenant(() => svc.list({}));
    expect(out.meta.total).toBe(0);
    expect(withTenant).not.toHaveBeenCalled();
  });
});
