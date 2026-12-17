import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CustomerCreditService } from '../customer-credit.service';

/**
 * Packet20h pin: customer-credit has ZERO safe write sites.
 * grantFromOverpayment runs inside the caller's payment tx;
 * applyCredit is balance + payment exactly-once under row locks.
 * No 'customer-credit.writes' closure exists, so even a
 * hypothetical writes flag must not route either to Drizzle.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';

describe('customer-credit writes pin (packet20h)', () => {
  it('applyCredit + grant stay Prisma even with hypothetical writes flag on', async () => {
    const prisma = {
      $transaction: jest.fn(async () => {
        throw new Error('prisma-tx-entered');
      }),
    };
    const withTenant = jest.fn();
    const flags = new ClosureFlagsService({
      env: {
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'customer-credit.writes',
      } as NodeJS.ProcessEnv,
      registry: {
        'customer-credit.writes': { owner: 'd', description: 't', expiry: 't' },
      } as never,
      auditLog: () => {},
      warnLog: () => {},
    });
    const svc = new CustomerCreditService(
      prisma as never,
      undefined,
      undefined,
      { withTenant } as never,
      flags,
    );
    await expect(
      runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, () =>
        svc.applyCredit('order-1', 100, 'u1'),
      ),
    ).rejects.toThrow('prisma-tx-entered');
    const tx = {
      customerCreditEntry: {
        create: jest.fn().mockResolvedValue({ id: 'e1' }),
      },
    };
    await svc.grantFromOverpayment(tx, {
      isPaid: true, orderTotal: 100, paidBefore: 0, newAmount: 150,
      customerId: 'c1', orderId: 'o1', paymentId: 'p1',
    } as never);
    expect(tx.customerCreditEntry.create).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });
});
