import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PaymentsService } from '../payments.service';

/**
 * Dual-path read tests (packet16-G, hr-schedule pattern).
 * Fakes prove flag selection, SQL/params and shape — NOT
 * golden proof (real-DB golden owed before flag-on).
 * payments.reads is NOT yet in the shipped registry (shared
 * registry untouched by this packet); the local registry here
 * mirrors the entry the integrator must add.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'payments.reads': {
    owner: 'drizzle-migration',
    description: 'Payments read closures served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
};

function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'payments.reads',
  });

function makePrisma() {
  return {
    order: { findFirst: jest.fn().mockResolvedValue({ id: 'ord-1' }) },
    payment: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
    systemSetting: { findMany: jest.fn().mockResolvedValue([]) },
    paymentGateway: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(),
  };
}

function makeDatabase(rowSets: Record<string, unknown>[][]) {
  const queue = [...rowSets];
  const query = jest.fn(async () => queue.shift() ?? []);
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _opts?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

function makeService(prisma: any, database: any, flags: any) {
  return new PaymentsService(
    prisma,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    database,
    flags,
  );
}

const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const PAYMENT_ROW = {
  tenantId: TENANT_ID,
  id: 'pay-1',
  orderId: 'ord-1',
  gatewayCode: 'bkash',
  accountId: null,
  amount: '1500.50',
  transactionId: 'TXN1',
  providerPaymentId: null,
  screenshot: null,
  account: '01700000000',
  recordedBy: 'staff:user-9',
  submittedBy: 'staff:user-9',
  recordedAt: new Date('2026-12-01T10:00:00.000Z'),
  status: 'PAID',
  verifiedBy: 'user-2',
  verifiedAt: '2026-12-01T11:00:00.000Z',
  verificationSource: 'manual',
  notes: null,
  feeAmount: '15.01',
  sourceOrderId: null,
  appliedCreditAmount: null,
  sourcePaymentId: null,
  journalEntryId: 'je-1',
  reversalJournalEntryId: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  order__displayId: 'ORD-260818-0013',
  verifier__id: 'user-2',
  verifier__firstName: 'Ayesha',
  verifier__lastName: 'Rahman',
};

describe('PaymentsService closure-flag selection', () => {
  it('flag off: Prisma path, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = makeService(prisma, database, makeFlags({}));
    await expect(inTenant(() => svc.findAll({}))).resolves.toEqual({
      data: [],
      meta: { total: 0, page: 1, perPage: 10, totalPages: 0 },
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.payment.findMany).toHaveBeenCalled();
    const where = prisma.payment.findMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ not: 'VOID' });
  });

  it('flag on: findAll page/count/refunds/recorder, money exact Decimal', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [PAYMENT_ROW],
      [{ total: '1' }],
      [
        {
          id: 'ref-1',
          amount: '200.25',
          status: 'completed',
          sourcePaymentId: 'pay-1',
        },
      ],
      [{ id: 'user-9', firstName: 'Karim', lastName: 'Uddin' }],
    ]);
    const svc = makeService(prisma, database, enabled());
    const result = await inTenant(() =>
      svc.findAll({ gatewayCode: 'bkash', page: 1, perPage: 10 }),
    );
    expect(prisma.payment.findMany).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(result.meta).toEqual({
      total: 1,
      page: 1,
      perPage: 10,
      totalPages: 1,
    });
    const row = result.data[0];
    expect(row.amount).toBeInstanceOf(Prisma.Decimal);
    expect(row.amount.toString()).toBe('1500.5');
    expect(row.feeAmount.toString()).toBe('15.01');
    expect(row.appliedCreditAmount).toBeNull();
    expect(row.status).toBe('PAID');
    expect(row.order).toEqual({ displayId: 'ORD-260818-0013' });
    expect(row.verifier).toEqual({
      id: 'user-2',
      firstName: 'Ayesha',
      lastName: 'Rahman',
    });
    expect(row.sourceRefunds).toHaveLength(1);
    expect(row.sourceRefunds[0].amount.toString()).toBe('200.25');
    expect(row.recorder).toEqual({
      id: 'user-9',
      firstName: 'Karim',
      lastName: 'Uddin',
    });
    expect(row.createdAt).toBeInstanceOf(Date);
    expect(Object.keys(row)).not.toContain('credentials');
    const [sql, params] = query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain('p.tenant_id = $1');
    expect(sql).toContain('o.tenant_id = $1');
    expect(sql).toContain('v.tenant_id = $1');
    expect(sql).toContain(`p.status <> 'VOID'::"PaymentStatus"`);
    expect(sql).toContain('p."amount"::text');
    expect(sql).not.toContain('credentials');
    expect(params).toEqual([TENANT_ID, 'bkash', 10, 0]);
    const [refundSql, refundParams] = query.mock.calls[2] as unknown as [
      string,
      unknown[],
    ];
    expect(refundSql).toContain('amount::text');
    expect(refundParams).toEqual([TENANT_ID, ['pay-1']]);
  });

  it('flag on: explicit status bound as enum cast; orderNumber resolves first', async () => {
    const { database, query } = makeDatabase([
      [{ id: 'ord-7' }],
      [],
      [{ total: '0' }],
    ]);
    const svc = makeService(makePrisma(), database, enabled());
    const result = await inTenant(() =>
      svc.findAll({ status: 'VOID', orderNumber: 'ORD-1', orderId: 'ignored' }),
    );
    expect(result.data).toEqual([]);
    const [lookupSql, lookupParams] = query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(lookupSql).toContain('"displayId" = $2');
    expect(lookupParams).toEqual([TENANT_ID, 'ORD-1']);
    const [sql, params] = query.mock.calls[1] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain('p.status = $2::"PaymentStatus"');
    expect(sql).toContain('p."orderId" = $3');
    expect(params).toEqual([TENANT_ID, 'VOID', 'ord-7', 10, 0]);
  });

  it('flag on: unknown orderNumber -> NotFound, same as Prisma', async () => {
    const { database } = makeDatabase([[]]);
    const svc = makeService(makePrisma(), database, enabled());
    await expect(
      inTenant(() => svc.findAll({ orderNumber: 'ORD-NOPE' })),
    ).rejects.toThrow(NotFoundException);
    await expect(
      inTenant(() => svc.findAll({ orderNumber: 'ORD-NOPE' })),
    ).rejects.toThrow('Order ORD-NOPE not found');
  });

  it('flag on: settings reads, credentials never selected', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [{ key: 'payments.staffAutoVerified', value: 'false' }],
      [
        { key: 'payments.editAllowed', value: 'true' },
        { key: 'payments.staffRefundsAllowed', value: 'false' },
      ],
      [
        {
          code: 'bkash',
          name: 'bKash',
          type: 'api',
          staffAutoVerifiedOverride: true,
          editAllowedOverride: null,
        },
      ],
    ]);
    const svc = makeService(prisma, database, enabled());
    await expect(inTenant(() => svc.getPaymentSettings())).resolves.toEqual({
      staffAutoVerified: false,
      editAllowed: false,
      staffRefundsAllowed: true,
    });
    const effective = await inTenant(() => svc.getEffectivePaymentSettings());
    expect(effective.global).toEqual({
      staffAutoVerified: true,
      editAllowed: true,
      staffRefundsAllowed: false,
    });
    expect(effective.gateways).toEqual([
      {
        code: 'bkash',
        name: 'bKash',
        type: 'api',
        staffAutoVerifiedOverride: true,
        editAllowedOverride: null,
        effective: { staffAutoVerified: true, editAllowed: true },
      },
    ]);
    expect(prisma.systemSetting.findMany).not.toHaveBeenCalled();
    expect(prisma.paymentGateway.findMany).not.toHaveBeenCalled();
    for (const call of query.mock.calls) {
      expect(call[0]).not.toContain('credentials');
      expect(call[0]).toContain('tenant_id = $1');
    }
    const [, keysParams] = query.mock.calls[1] as unknown as [
      string,
      unknown[],
    ];
    expect(keysParams).toEqual([
      TENANT_ID,
      [
        'payments.staffAutoVerified',
        'payments.editAllowed',
        'payments.staffRefundsAllowed',
      ],
    ]);
  });

  it('flag on but unwired database: throws, no silent Prisma', async () => {
    const svc = makeService(makePrisma(), undefined, enabled());
    await expect(inTenant(() => svc.findAll({}))).rejects.toThrow(/not wired/);
  });
});
