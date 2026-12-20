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

  it('applyCredit flag off: Prisma tx; flag on: clamped exact spend', async () => {
    const prisma = {
      $transaction: jest.fn(async () => {
        throw new Error('prisma-tx-entered');
      }),
    };
    const off = new CustomerCreditService(
      prisma as never,
      undefined,
      undefined,
      { withTenant: jest.fn() } as never,
      makeFlags({}),
    );
    await expect(inTenant(() => off.applyCredit('order-1', 10, 'u1'))).rejects.toThrow(
      'prisma-tx-entered',
    );

    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const options: unknown[] = [];
    const query = jest.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes('FOR UPDATE') && sql.includes('"Order"')) return [{ id: 'order-1' }];
      if (sql.includes('FROM "Order"'))
        return [
          {
            id: 'order-1',
            customerId: 'cust-1',
            total: '100.00',
            paymentStatus: 'PARTIAL_PAID',
          },
        ];
      if (sql.includes('FROM "Payment" WHERE'))
        return [
          {
            amount: '60.00',
            status: 'PAID',
            gatewayCode: 'bkash',
            appliedCreditAmount: null,
          },
          {
            amount: '999.00',
            status: 'PAID',
            gatewayCode: 'courier_settlement',
            appliedCreditAmount: null,
          },
        ];
      if (sql.includes('"CustomerProfile"')) return [{ id: 'cust-1' }];
      if (sql.includes('SUM(amount)')) return [{ total: '30.00' }];
      if (sql.includes('INSERT INTO "Payment"'))
        return [
          {
            tenantId: TENANT_ID,
            id: 'pay-credit',
            orderId: 'order-1',
            gatewayCode: 'customer_credit',
            accountId: null,
            amount: params?.[3],
            transactionId: null,
            providerPaymentId: null,
            screenshot: null,
            account: 'customer_credit',
            recordedBy: 'staff:u1',
            submittedBy: 'staff:u1',
            recordedAt: new Date(),
            status: 'PAID',
            verifiedBy: 'u1',
            verifiedAt: new Date(),
            verificationSource: null,
            notes: null,
            feeAmount: null,
            sourceOrderId: null,
            appliedCreditAmount: null,
            sourcePaymentId: null,
            journalEntryId: null,
            reversalJournalEntryId: null,
            createdAt: new Date(),
          },
        ];
      if (sql.includes('INSERT INTO "CustomerCreditEntry"'))
        return [entryRow(params?.[5] as string)];
      return [];
    });
    const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
      options.push(opts);
      return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
    });
    const svc = new CustomerCreditService(
      prisma as never,
      undefined,
      undefined,
      { withTenant } as never,
      enabled(),
    );
    // due = 100 - 60 = 40 (courier row ignored); balance 30; request 50
    // -> use 30 exact.
    const out: any = await inTenant(() => svc.applyCredit('order-1', '50', 'u1'));
    expect(out.applied).toBe(30);
    expect(out.balance).toBe(0);
    expect(options).toEqual([{ accessMode: 'read-write', operationClass: 'money' }]);
    const locks = calls.filter((c) => c.sql.includes('FOR UPDATE'));
    expect(locks[0].sql).toContain('"Order"');
    expect(locks[0].sql).toContain('tenant_id = $1');
    expect(locks[1].sql).toContain('"CustomerProfile"');
    const entryInsert = calls.find((c) =>
      c.sql.includes('INSERT INTO "CustomerCreditEntry"'),
    );
    expect(entryInsert?.params?.[5]).toBe('-30');
  });
});
