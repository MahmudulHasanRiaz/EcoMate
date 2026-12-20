import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { CouponsService } from '../coupons.service';
import { runWithTenant } from '../../tenancy/tenant-context';

/**
 * Coupon lock tenant predicate (2026-12-17, Boss staging-first):
 * apply() lock SQL must carry tenant_id explicitly — code is unique
 * only per tenant. Golden proof: test/golden/coupon-lock.golden.spec.ts
 * (branch). Orders create lock carries the same predicate.
 */
describe('coupons apply tenant-predicate lock', () => {
  it('locks WHERE tenant_id=$1 AND code=$2 with caller tenant', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const couponRow = {
      tenantId: '11111111-1111-4111-8111-111111111111',
      id: 'coupon-a',
      code: 'EID10',
      type: 'percentage',
      value: '10',
      minOrderValue: null,
      maxUses: null,
      usedCount: 0,
      maxUsesPerCustomer: null,
      percentageCap: null,
      startsAt: null,
      expiresAt: null,
      isActive: true,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
      updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    };
    const database = {
      withTenant: async (_t: string, fn: any) =>
        fn({
          query: async (sql: string, params?: unknown[]) => {
            calls.push({ sql, params });
            return sql.includes('FOR UPDATE') ? [couponRow] : [{ id: 'coupon-a' }];
          },
        }),
    };
    const service = new CouponsService({} as never, undefined, database as never);
    const tenantId = '11111111-1111-4111-8111-111111111111';
    await expect(
      runWithTenant({ tenantId, slug: 'a' }, () =>
        service.apply('EID10', 'order-1', 'user-1', 10)),
    ).resolves.toEqual({ success: true, discount: 10 });
    expect(calls[0].sql).toContain('WHERE c.tenant_id = $1 AND c.code = $2');
    expect(calls[0].sql).toContain('FOR UPDATE');
    expect(calls[0].params).toEqual([tenantId, 'EID10']);
    // Write legs stay tenant-scoped too.
    expect(calls.slice(1).every((c) => c.sql.includes('tenant_id = $1') || c.sql.includes('(tenant_id,'))).toBe(true);
  });
});
