import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PayrollService } from '../payroll.service';
import { PayrollDrizzleRepository } from '../payroll-drizzle.repository';
import { HrLedgersService } from '../../hr-ledgers/hr-ledgers.service';
import { HrPaymentsService } from '../../hr-payments/hr-payments.service';

/** Packet11-E dual-path tests, 'payroll.reads' incl. HR ledgers/payments. */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_t: string, _p?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) =>
    fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}
const REGISTERED = {
  'payroll.reads': {
    owner: 'drizzle-migration',
    description: 'Payroll/HR read closures served by Drizzle.',
    expiry: 'Remove with the payroll Prisma read path at L3.',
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
    DRIZZLE_CLOSURES: 'payroll.reads',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const payslipRow = {
  tenantId: TENANT_ID,
  id: 'ps-1',
  employeeId: 'emp-1',
  periodStart: CREATED,
  periodEnd: CREATED,
  totalEarnings: '50000.10',
  totalDeductions: '0.20',
  netPay: '49999.90',
  status: 'approved',
  generatedAt: CREATED,
  paidAt: null,
  reviewedAt: null,
  approvedAt: CREATED,
  reviewedById: null,
  approvedById: 'u1',
  periodKey: '2026-12',
  notes: null,
  createdAt: CREATED,
  updatedAt: CREATED,
  emp__id: 'emp-1',
  emp__employeeId: 'E-001',
  emp__betterAuthUserId: 'ba-1',
};

describe('payroll.reads selection', () => {
  it('flag off: Prisma serves getPayments', async () => {
    const prisma = {
      payrollPayment: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const { database, withTenant } = makeDatabase();
    const svc = new PayrollService(
      prisma as never,
      {} as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(() => svc.getPayments('ps-1'));
    expect(prisma.payrollPayment.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: listPayslips summary shaping from exact strings', async () => {
    const prisma = {
      userProfile: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const { database, query } = makeDatabase([
      [payslipRow],
      [
        {
          total: '1',
          employees: '1',
          earnings: '50000.10',
          deductions: '0.20',
          net: '49999.90',
        },
      ],
      [{ amount: '1000.00' }],
      [{ amount: '20000.00' }],
    ]);
    const svc = new PayrollService(
      prisma as never,
      {} as never,
      database as never,
      enabled(),
    );
    const r: any = await inTenant(() => svc.findAllPayslips(1, 20, '2026-12'));
    expect(r.data[0].netPay).toBeInstanceOf(Prisma.Decimal);
    expect(r.data[0].netPay.toString()).toBe('49999.9');
    expect(r.meta.total).toBe(1);
    expect(r.meta.summary).toEqual({
      employeeCount: 1,
      totalEarnings: 50000.1,
      totalDeductions: 0.2,
      totalCommission: 1000,
      netPay: 49999.9,
      totalPaid: 20000,
      outstanding: 29999.9,
    });
    for (const call of query.mock.calls) {
      expect(call[0]).toContain('tenant_id = $1');
      expect(call[1][0]).toBe(TENANT_ID);
    }
  });

  it('enabled but unwired: throws', async () => {
    const svc = new PayrollService(
      {} as never,
      {} as never,
      undefined,
      enabled(),
    );
    await expect(inTenant(() => svc.getPayments('ps-1'))).rejects.toThrow(
      /not wired/,
    );
  });
});

describe('HR ledgers/payments on payroll.reads', () => {
  it('findEarnings enabled: Decimal amount, meta shape', async () => {
    const row = {
      tenantId: TENANT_ID,
      id: 'earn-1',
      employeeId: 'emp-1',
      type: 'bonus',
      amount: '2500.75',
      reason: 'ঈদ বোনাস',
      applicableFrom: null,
      applicableTo: null,
      status: 'approved',
      payslipId: null,
      createdById: null,
      approvedById: null,
      approvedAt: null,
      createdAt: CREATED,
      updatedAt: CREATED,
    };
    const { database } = makeDatabase([[row], [{ total: '1' }]]);
    const svc = new HrLedgersService({} as never, database as never, enabled());
    const r: any = await inTenant(() => svc.findEarnings({}, 1, 20));
    expect(r.data[0].amount.toString()).toBe('2500.75');
    expect(r.meta).toEqual({ total: 1, page: 1, perPage: 20, totalPages: 1 });
  });

  it('findPayments enabled: missing payslip -> NotFound, no Prisma', async () => {
    const { database } = makeDatabase([[]]);
    const svc = new HrPaymentsService(
      {} as never,
      undefined,
      database as never,
      enabled(),
    );
    await expect(inTenant(() => svc.findPayments('nope'))).rejects.toThrow(
      /not found/,
    );
  });
});

describe('PayrollDrizzleRepository aggregates', () => {
  it('summary SQL: voided payments excluded, commission label pinned', async () => {
    const { database, query } = makeDatabase([
      [],
      [
        {
          total: '0',
          employees: '0',
          earnings: null,
          deductions: null,
          net: null,
        },
      ],
      [{ amount: null }],
      [{ amount: null }],
    ]);
    const repo = new PayrollDrizzleRepository(database as never);
    const r = await repo.listPayslips(TENANT_ID, 1, 20);
    expect(r.summaryRaw.totalEarnings).toBeNull();
    expect(query.mock.calls[2][0]).toContain("label = 'Commission'");
    expect(query.mock.calls[3][0]).toContain('"voidedAt" IS NULL');
  });
});
