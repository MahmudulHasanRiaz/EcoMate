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
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = jest.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes('FOR UPDATE')) {
        return [
          {
            tenantId,
            id: 'coupon-a',
            code: 'EID10',
            type: 'flat',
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
          },
        ];
      }
      return [{ id: 'coupon-a' }];
    });
    const database = {
      withTenant: jest.fn(async (_t: string, fn: any) => fn({ query })),
    };
    const service = new CouponsService(
      {} as never,
      undefined,
      database as never,
    );
    await expect(
      runWithTenant({ tenantId, slug: 'a' }, () =>
        service.apply('EID10', 'order-1', 'user-1', 10)),
    ).resolves.toEqual({ success: true, discount: 10 });
    const lock = calls.find((c) => c.sql.includes('FOR UPDATE'));
    expect(lock?.sql).toContain(
      'WHERE c.tenant_id = $1 AND c.code = $2 LIMIT 1 FOR UPDATE',
    );
    expect(lock?.params).toEqual([tenantId, 'EID10']);
    // Redemption writes stay tenant-scoped in the same tx.
    expect(
      calls.some(
        (c) =>
          c.sql.startsWith('UPDATE "Coupon"') &&
          c.sql.includes('WHERE tenant_id = $1 AND id = $2'),
      ),
    ).toBe(true);
    expect(
      calls.some((c) => c.sql.startsWith('INSERT INTO "CouponUsage"')),
    ).toBe(true);
  });
});
