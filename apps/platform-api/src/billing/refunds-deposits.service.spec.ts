import { RefundService } from './refunds.service';
import { DepositService } from './deposits.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

function makeServices(
  refundPolicy: { enabled: boolean; periodDays: number | null } = {
    enabled: false,
    periodDays: null,
  },
) {
  const requests: any[] = [];
  const deposits: any[] = [];
  const prisma: any = {
    tenant: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'tenant-1' ? { id: 'tenant-1' } : null,
      ),
    },
    refundRequest: {
      findFirst: jest.fn(async ({ where }: any) =>
        requests.find(
          (r) =>
            r.subscriptionId === where.subscriptionId && r.status === 'PENDING',
        ) ?? null,
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `ref-${requests.length + 1}`, ...data };
        requests.push(row);
        return row;
      }),
      findUnique: jest.fn(async ({ where }: any) =>
        requests.find((r) => r.id === where.id) ?? null,
      ),
      findMany: jest.fn(async () => requests),
      update: jest.fn(async ({ where, data }: any) => {
        const row = requests.find((r) => r.id === where.id);
        Object.assign(row, data);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = requests.find(
          (r) => r.id === where.id && r.status === where.status,
        );
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    prepaidDeposit: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `dep-${deposits.length + 1}`, ...data };
        deposits.push(row);
        return row;
      }),
      findUnique: jest.fn(async ({ where }: any) =>
        deposits.find((d) => d.id === where.id) ?? null,
      ),
      findMany: jest.fn(async () => deposits),
      update: jest.fn(async ({ where, data }: any) => {
        const row = deposits.find((d) => d.id === where.id);
        Object.assign(row, data);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = deposits.find(
          (d) => d.id === where.id && d.status === where.status,
        );
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    subscription: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'sub-1' ? { id: 'sub-1', tenantId: 'tenant-1' } : null,
      ),
    },
    invoice: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'inv-1'
          ? { id: 'inv-1', tenantId: 'tenant-1', total: 5000 }
          : null,
      ),
    },
    paymentMethod: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'm-1' ? { id: 'm-1', isActive: true } : null,
      ),
    },
    creditNote: {
      create: jest.fn(async ({ data }: any) => ({
        id: `cn-${Math.random().toString(36).slice(2, 8)}`,
        ...data,
      })),
    },
  };
  prisma.$transaction = jest.fn(async (arg: any) =>
    Array.isArray(arg) ? Promise.all(arg) : arg(prisma),
  );
  const audit: any = { record: jest.fn().mockResolvedValue(undefined) };
  const settings: any = {
    getBillingSettings: jest.fn().mockReturnValue({
      minDepositBdt: 2000,
      refundPolicy,
      posGraceOrders: 10,
    }),
  };
  return {
    prisma,
    audit,
    settings,
    requests,
    deposits,
    refunds: withActor(new RefundService(audit as any, settings as any, attachSqlFake(prisma, audit) as any)),
    depositService: withActor(new DepositService(audit as any, settings as any, attachSqlFake(prisma, audit) as any)),
  };
}

describe('RefundService (G7/G8)', () => {
  it('no refund by default: requests are refused while the policy is disabled', async () => {
    const { refunds } = makeServices({ enabled: false, periodDays: null });
    await expect(
      refunds.requestRefund('tenant-1', {
        amount: 1000,
        reason: 'Closing early',
      }),
    ).rejects.toThrow('non-refundable by default');
  });

  it('with a policy configured: request → operator approve creates open credit', async () => {
    const { refunds } = makeServices({ enabled: true, periodDays: 30 });
    const request = await refunds.requestRefund('tenant-1', {
      subscriptionId: 'sub-1',
      invoiceId: 'inv-1',
      amount: 1000,
      reason: 'Closing early',
    });
    expect(request.status).toBe('PENDING');
    const { request: decided, creditNote } = await refunds.review(
      request.id,
      'APPROVED',
      'op-1',
    );
    expect(decided.status).toBe('APPROVED');
    expect(creditNote).not.toBeNull();
    expect(Number(creditNote!.amount)).toBe(1000);
    expect(creditNote!.appliedInvoiceId).toBeNull();
  });

  it('rejects over-invoice amounts, duplicate pending requests, and double decisions', async () => {
    const { refunds } = makeServices({ enabled: true, periodDays: 30 });
    await expect(
      refunds.requestRefund('tenant-1', {
        invoiceId: 'inv-1',
        amount: 99999,
        reason: 'Too much',
      }),
    ).rejects.toThrow('cannot exceed the invoice total');
    const first = await refunds.requestRefund('tenant-1', {
      subscriptionId: 'sub-1',
      amount: 500,
      reason: 'Closing',
    });
    await expect(
      refunds.requestRefund('tenant-1', {
        subscriptionId: 'sub-1',
        amount: 500,
        reason: 'Again',
      }),
    ).rejects.toThrow('already has a pending refund request');
    await refunds.review(first.id, 'REJECTED', 'op-1', 'Outside the window');
    await expect(
      refunds.review(first.id, 'APPROVED', 'op-1'),
    ).rejects.toThrow('already been decided');
  });
});

describe('RefundService cumulative cap (money audit r2)', () => {
  it('repeated refunds against one invoice cannot exceed its total in sum', async () => {
    const { refunds } = makeServices({ enabled: true, periodDays: 30 });
    const first = await refunds.requestRefund('tenant-1', {
      invoiceId: 'inv-1',
      amount: 4000,
      reason: 'Partial',
    });
    await refunds.review(first.id, 'APPROVED', 'op-1');
    await expect(
      refunds.requestRefund('tenant-1', {
        invoiceId: 'inv-1',
        amount: 1000.01,
        reason: 'Too much in sum',
      }),
    ).rejects.toThrow('cannot exceed the invoice total');
    const second = await refunds.requestRefund('tenant-1', {
      invoiceId: 'inv-1',
      amount: 1000,
      reason: 'Remainder',
    });
    expect(second.status).toBe('PENDING');
  });

  it('rejects >2dp amounts and another tenant subscription', async () => {
    const { refunds } = makeServices({ enabled: true, periodDays: 30 });
    await expect(
      refunds.requestRefund('tenant-1', { amount: 10.999, reason: 'x' }),
    ).rejects.toThrow('2 decimal places');
    await expect(
      refunds.requestRefund('tenant-1', {
        subscriptionId: 'sub-other',
        amount: 10,
        reason: 'x',
      }),
    ).rejects.toThrow('Subscription not found for this tenant');
  });
});

describe('DepositService (G12)', () => {
  it('rejects deposits below the configurable minimum (seed 2000)', async () => {
    const { depositService } = makeServices();
    await expect(
      depositService.requestDeposit('tenant-1', { amount: 1999 }),
    ).rejects.toThrow('at least ৳2,000');
  });

  it('accepts any amount at or above the minimum; approval creates open credit', async () => {
    const { depositService } = makeServices();
    const deposit = await depositService.requestDeposit('tenant-1', {
      amount: 2500,
      methodId: 'm-1',
      transactionId: 'TXN-1',
    });
    expect(deposit.status).toBe('PENDING');
    const { deposit: decided, creditNote } = await depositService.review(
      deposit.id,
      'APPROVED',
      'op-1',
    );
    expect(decided.status).toBe('APPROVED');
    expect(decided.creditNoteId).toBe(creditNote!.id);
    expect(Number(creditNote!.amount)).toBe(2500);
    expect(creditNote!.appliedInvoiceId).toBeNull();
  });

  it('a lower configured minimum is honoured', async () => {
    const { depositService, settings } = makeServices();
    settings.getBillingSettings.mockReturnValue({
      minDepositBdt: 500,
      refundPolicy: { enabled: false, periodDays: null },
      posGraceOrders: 10,
    });
    const deposit = await depositService.requestDeposit('tenant-1', {
      amount: 500,
    });
    expect(deposit.status).toBe('PENDING');
  });
});
