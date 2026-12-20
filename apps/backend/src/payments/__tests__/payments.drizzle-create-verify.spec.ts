import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PaymentsService } from '../payments.service';

/**
 * Packet22-A 'payments.create-verify' money closure
 * (requires 'customer-credit.grant-spend'). Fakes prove
 * selection, exact params, grant hook on same tx, guard
 * parity — real-DB equivalence is the packet22a golden.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'payments.reads': { owner: 'd', description: 't', expiry: 't' },
  'customer-credit.grant-spend': { owner: 'd', description: 't', expiry: 't' },
  'payments.create-verify': {
    owner: 'd',
    description: 't',
    expiry: 't',
    requires: ['customer-credit.grant-spend'],
  },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const paymentRow = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_ID,
  id: 'pay-1',
  orderId: 'order-1',
  gatewayCode: 'bkash',
  accountId: 'acc-1',
  amount: '120.01',
  transactionId: null,
  providerPaymentId: null,
  screenshot: null,
  account: null,
  recordedBy: 'staff:u1',
  submittedBy: 'staff:u1',
  recordedAt: new Date(),
  status: 'PAID',
  verifiedBy: 'u1',
  verifiedAt: new Date(),
  verificationSource: 'auto',
  notes: null,
  feeAmount: null,
  sourceOrderId: null,
  appliedCreditAmount: null,
  sourcePaymentId: null,
  journalEntryId: null,
  reversalJournalEntryId: null,
  createdAt: new Date(),
  ...over,
});

function makeSvc(
  handler: (sql: string, params?: unknown[]) => any[],
  env: Record<string, string>,
) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const query = jest.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    return handler(sql, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  const prisma = {
    $transaction: jest.fn(async () => {
      throw new Error('prisma-tx-entered');
    }),
  };
  const credit = {
    grantFromOverpaymentDrizzle: jest.fn(async () => ({ id: 'entry-1' })),
    grantFromOverpayment: jest.fn(),
  };
  const svc = new PaymentsService(
    prisma as never,
    undefined,
    undefined,
    credit as never,
    undefined,
    undefined,
    undefined,
    { withTenant } as never,
    makeFlags(env),
  );
  return { svc, calls, credit, prisma };
}

const createHandler = (sql: string, params?: unknown[]) => {
  if (sql.includes('FOR UPDATE')) return [{ id: 'order-1' }];
  if (sql.includes('FROM "Order"'))
    return [
      {
        id: 'order-1',
        customerId: 'cust-1',
        total: '100.00',
        paymentOptionType: 'FULL_PAYMENT',
        partialAmount: null,
        viewToken: 'tok',
      },
    ];
  if (sql.includes('FROM "Payment" WHERE'))
    return [{ amount: '0.00', status: 'PENDING' }];
  if (sql.includes('SystemSetting')) return [];
  if (sql.includes('PaymentGateway'))
    return [
      {
        code: 'bkash',
        type: 'manual',
        accountId: 'acc-1',
        staffAutoVerifiedOverride: null,
      },
    ];
  if (sql.includes('INSERT INTO "Payment"'))
    return [paymentRow({ amount: params?.[5] })];
  return [];
};

describe('payments.create-verify (packet22-A)', () => {
  it('payments flag alone still creates via SQL', async () => {
    const { svc, calls } = makeSvc(createHandler, {
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'payments.create-verify',
    });
    const out: any = await inTenant(() =>
      svc.create('order-1', { gatewayCode: 'bkash', amount: 10 } as never, {
        userId: 'u1',
        isStaff: true,
      }),
    );
    expect(out.amount.toString()).toBe('10');
    expect(calls.some((c) => c.sql.includes('INSERT INTO "Payment"'))).toBe(true);
  });
  it('create: exact amount, order lock tenant-scoped, grant hook same tx', async () => {
    const { svc, calls, credit } = makeSvc(createHandler, {
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'payments.create-verify,customer-credit.grant-spend',
    });
    const out: any = await inTenant(() =>
      svc.create(
        'order-1',
        { gatewayCode: 'bkash', amount: 120.005 } as never,
        { userId: 'u1', isStaff: true },
      ),
    );
    expect(out.amount.toString()).toBe('120.01');
    expect(calls[0].sql).toContain('FOR UPDATE');
    expect(calls[0].sql).toContain('tenant_id = $1');
    const insert = calls.find((c) => c.sql.includes('INSERT INTO "Payment"'));
    expect(insert?.params?.[5]).toBe('120.01');
    expect(credit.grantFromOverpaymentDrizzle).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.any(Function) }),
      TENANT_ID,
      expect.objectContaining({
        customerId: 'cust-1',
        orderTotal: '100.00',
        paidBefore: '0',
        newAmount: '120.01',
        isPaid: true,
      }),
    );
    expect(credit.grantFromOverpayment).not.toHaveBeenCalled();
  });

  it('create guard parity: unknown gateway staff 400, zero amount 400', async () => {
    const handler = (sql: string, params?: unknown[]) =>
      sql.includes('PaymentGateway') ? [] : createHandler(sql, params);
    const { svc } = makeSvc(handler, {
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'payments.create-verify,customer-credit.grant-spend',
    });
    await expect(
      inTenant(() =>
        svc.create('order-1', { gatewayCode: 'nope', amount: 10 } as never, {
          userId: 'u1',
          isStaff: true,
        }),
      ),
    ).rejects.toThrow('Unknown payment gateway "nope"');
    const { svc: svc2 } = makeSvc(createHandler, {
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'payments.create-verify,customer-credit.grant-spend',
    });
    await expect(
      inTenant(() =>
        svc2.create('order-1', { gatewayCode: 'bkash', amount: 0 } as never, {
          userId: 'u1',
          isStaff: true,
        }),
      ),
    ).rejects.toThrow('Payment amount must be a non-zero number');
  });

  it('verify: exact fee/total, grant on transition, order status leg', async () => {
    let loads = 0;
    const handler = (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM "Payment" WHERE tenant_id = $1 AND id = $2')) {
        loads += 1;
        return [
          {
            id: 'pay-1',
            orderId: 'order-1',
            status: 'PENDING',
            recordedBy: null,
            amount: '120.00',
            notes: 'orig',
          },
        ];
      }
      if (sql.includes('FOR UPDATE')) return [{ id: 'order-1' }];
      if (sql.includes('UPDATE "Payment"'))
        return [paymentRow({ feeAmount: params?.[5], status: 'PAID' })];
      if (sql.includes('SUM(amount)')) return [{ total: '120.00' }];
      if (sql.includes('FROM "Order"'))
        return [{ total: '100.00', customerId: 'cust-1' }];
      if (sql.includes('UPDATE "Order"')) return [];
      return [];
    };
    const { svc, calls, credit } = makeSvc(handler, {
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'payments.create-verify,customer-credit.grant-spend',
    });
    const out: any = await inTenant(() =>
      svc.verify(
        'pay-1',
        { status: 'PAID', feeAmount: 1.005 } as never,
        'u2',
      ),
    );
    expect(out.feeAmount.toString()).toBe('1.01');
    expect(loads).toBe(2); // pre-lock + post-lock re-read
    expect(credit.grantFromOverpaymentDrizzle).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({
        paidBefore: '0',
        newAmount: '120.00',
        orderTotal: '100',
      }),
    );
    const orderUpdate = calls.find((c) => c.sql.includes('UPDATE "Order"'));
    expect(orderUpdate?.params?.[2]).toBe('PAID');
  });
});
