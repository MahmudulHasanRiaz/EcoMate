import { installTenantContext } from '../../testing/sql-fake';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CustomerCreditService } from '../customer-credit.service';

/**
 * Packet20h pin, updated packet22-A: no coarse
 * 'customer-credit.writes' closure exists — money routes only
 * via granular 'customer-credit.grant-spend' (not enabled
 * here), so a hypothetical writes flag must not route
 * applyCredit/grant to Drizzle. The Prisma grant leg inside
 * caller txs (payments Prisma path, courier-settlement
 * import) stays pinned.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT_ID);

describe('customer-credit writes pin (packet20h)', () => {
  it('applyCredit routes to SQL withTenant; grant tx leg stays on caller tx', async () => {
    const prisma = {
      $transaction: jest.fn(async () => {
        throw new Error('prisma-tx-entered');
      }),
    };
    const withTenant = jest.fn(async () => {
      throw new Error('sql-tx-entered');
    });
    const flags = new ClosureFlagsService({
      env: {
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'customer-credit.writes',
      } as NodeJS.ProcessEnv,
      registry: {
        'customer-credit.writes': { owner: 'd', description: 't', expiry: 't' },
        // packet22-A granular money closure (registered at
        // integration); NOT enabled here, so the pin holds.
        'customer-credit.grant-spend': {
          owner: 'd',
          description: 't',
          expiry: 't',
        },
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
    ).rejects.toThrow('sql-tx-entered');
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).not.toHaveBeenCalled();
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
    expect(withTenant).toHaveBeenCalledTimes(1);
  });
});
