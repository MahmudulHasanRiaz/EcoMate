import { attachSqlFake } from '../../testing/sql-fake';
import { installTenantContext } from '../../testing/sql-fake';
import { Decimal } from '../../database/shared-types';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DiscountsService } from '../discounts.service';

/**
 * packet15-I: 'discounts.reads' flips admin findAll/findOne/
 * findApplications only. Evaluation (findActiveRules/
 * evaluateForCart) stays Prisma even when enabled.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT);
const D = new Date('2026-12-01T10:00:00.000Z');
const row = {
  tenantId: TENANT, id: 'd1', title: 'Eid', scope: 'CATEGORY',
  categoryIds: ['c1', 'ghost'], productIds: [], type: 'percentage',
  value: '10.50', minOrderAmount: null, startsAt: null, endsAt: null,
  isActive: true, minQuantity: null, excludeSaleItems: false,
  maxDiscountAmount: '500.00', combineWithCoupon: true, maxUses: null,
  maxUsesPerCustomer: null, firstOrderOnly: false, priority: 0,
  variantIds: [], createdAt: D, updatedAt: D, applicationsCount: '3',
};

function make(enabled: boolean) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const database: any = {
    withTenant: async (_t: string, fn: any) =>
      fn({
        query: async (sql: string, params: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes('FROM "Discount"')) return [row];
          if (sql.includes('FROM "Category"')) return [{ id: 'c1', name: 'Panjabi' }];
          if (sql.includes('DiscountApplication'))
            return [{
              tenantId: TENANT, id: 'da1', discountId: 'd1', orderId: 'o1',
              amount: '105.25', createdAt: D, orderRowId: 'o1',
              orderDisplayId: 'ORD-1', orderTotal: '1000.00',
            }];
          return [];
        },
      }),
  };
  const prisma: any = {
    discount: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    category: { findMany: jest.fn().mockResolvedValue([]) },
    product: { findMany: jest.fn().mockResolvedValue([]) },
    discountApplication: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const flags = new ClosureFlagsService({
    env: enabled
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'discounts.reads' }
      : {},
  });
  const service = new DiscountsService(attachSqlFake(prisma) as never, undefined, (database ?? attachSqlFake(prisma)) as never, flags);
  return { service, prisma, queries };
}
const run = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT } as any, fn);

describe('discounts.reads dual-path', () => {


  it('flag on: findAll Decimal/_count/scopeNames with ghost fallback', async () => {
    const { service, prisma } = make(true);
    const res: any = await run(() => service.findAll());
    expect(prisma.discount.findMany).not.toHaveBeenCalled();
    expect(res[0].value).toBeInstanceOf(Decimal);
    expect(res[0].value.toString()).toBe('10.5');
    expect(res[0]._count).toEqual({ applications: 3 });
    expect(res[0].scopeNames).toEqual(['Panjabi', 'ghost']);
  });

  it('flag on: findApplications order shape has no id key', async () => {
    const { service } = make(true);
    const res: any = await run(() => service.findApplications('d1'));
    expect(res[0].amount.toString()).toBe('105.25');
    expect(res[0].order).toEqual({
      displayId: 'ORD-1',
      total: new Decimal('1000.00'),
    });
    expect(Object.keys(res[0].order)).toEqual(['displayId', 'total']);
  });

  it('findActiveRules (money path) reads via SQL, Prisma untouched', async () => {
    const { service, prisma, queries } = make(true);
    const res: any = await run(() => service.findActiveRules());
    expect(prisma.discount.findMany).not.toHaveBeenCalled();
    expect(queries.some((q) => q.sql.includes('FROM "Discount"'))).toBe(true);
    expect(res).toHaveLength(1);
  });
});
