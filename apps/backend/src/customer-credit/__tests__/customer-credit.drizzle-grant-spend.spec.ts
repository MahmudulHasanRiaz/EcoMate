import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CustomerCreditService } from '../customer-credit.service';
import { CustomerCreditDrizzleRepository } from '../customer-credit-drizzle.repository';

/**
 * Packet22-A 'customer-credit.grant-spend' money closure.
 * Fakes prove selection, exact grant/clamp math, lock order —
 * real-DB equivalence is the packet22a golden spec (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'customer-credit.reads': { owner: 'd', description: 't', expiry: 't' },
  'customer-credit.grant-spend': { owner: 'd', description: 't', expiry: 't' },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'customer-credit.grant-spend',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const entryRow = (amount: string) => ({
  tenantId: TENANT_ID,
  id: 'entry-1',
  customerId: 'cust-1',
  orderId: 'order-1',
  paymentId: 'pay-1',
  amount,
  reason: 'overpayment:order-1',
  createdBy: null,
  createdAt: new Date(),
});

describe('customer-credit.grant-spend (packet22-A)', () => {
  it('grantInTx: marginal excess exact, joins caller tx, null cases', async () => {
    const repo = new CustomerCreditDrizzleRepository({
      withTenant: jest.fn(),
    } as never);
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const tx = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return [entryRow(params?.[5] as string)];
      }),
    };
    // paidBefore 90, total 100, new 25.005 -> excess 15.005 -> 15.01 exact
    // (float round2(15.005) would also give 15.01; 1.005-class below pins).
    const out: any = await repo.grantInTx(tx as never, TENANT_ID, {
      customerId: 'cust-1',
      orderId: 'order-1',
      paymentId: 'pay-1',
      orderTotal: '100',
      paidBefore: '90',
      newAmount: '25.005',
      isPaid: true,
    });
    expect(calls[0].params?.[5]).toBe('15.01');
    expect(out.amount.toString()).toBe('15.01');
    // Marginal 1.005: exact 1.01, float round2 gives 1.00 (pinned divergence).
    await repo.grantInTx(tx as never, TENANT_ID, {
      customerId: 'cust-1',
      orderId: 'order-1',
      paymentId: 'pay-1',
      orderTotal: '100',
      paidBefore: '100',
      newAmount: '1.005',
      isPaid: true,
    });
    expect(calls[1].params?.[5]).toBe('1.01');
    // Nothing to grant: not paid / no excess / non-positive.
    for (const args of [
      { isPaid: false, paidBefore: '0', newAmount: '200' },
      { isPaid: true, paidBefore: '0', newAmount: '50' },
      { isPaid: true, paidBefore: '200', newAmount: '-5' },
    ]) {
      const before = calls.length;
      const res = await repo.grantInTx(tx as never, TENANT_ID, {
        customerId: 'cust-1',
        orderId: 'order-1',
        paymentId: 'pay-1',
        orderTotal: '100',
        ...args,
      });
      expect(res).toBeNull();
      expect(calls).toHaveLength(before);
    }
  });


});
