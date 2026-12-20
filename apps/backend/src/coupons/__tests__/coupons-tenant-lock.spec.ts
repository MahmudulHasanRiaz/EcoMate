import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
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
    const tx: any = {
      $queryRawUnsafe: jest.fn().mockResolvedValue([
        { id: 'coupon-a', isActive: true, maxUses: null, usedCount: 0,
          maxUsesPerCustomer: null, expiresAt: null, startsAt: null },
      ]),
      couponUsage: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({}) },
      coupon: { update: jest.fn().mockResolvedValue({}) },
    };
    const prisma: any = { $transaction: jest.fn(async (fn: any) => fn(tx)) };
    const service = new CouponsService(attachSqlFake(prisma), undefined, attachSqlFake(prisma) as never);
    const tenantId = '11111111-1111-4111-8111-111111111111';
    await expect(
      runWithTenant({ tenantId, slug: 'a' }, () =>
        service.apply('EID10', 'order-1', 'user-1', 10)),
    ).resolves.toEqual({ success: true, discount: 10 });
    expect(tx.$queryRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('WHERE tenant_id = $1 AND code = $2 FOR UPDATE'),
      tenantId,
      'EID10',
    );
  });
});
