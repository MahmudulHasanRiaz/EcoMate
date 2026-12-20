import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PayrollService } from '../payroll.service';
import { HrPaymentsService } from '../../hr-payments/hr-payments.service';
import { HrLedgersService } from '../../hr-ledgers/hr-ledgers.service';
import { PAYROLL_MONEY_KEYS } from '../payroll-drizzle.repository';

/**
 * Packet22-C granular money keys (all flag OFF in prod until the
 * coordinator registers them). Exact bignumber rounding-once;
 * pinned divergences vs the legacy float path are asserted here
 * and in the golden spec.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = Object.fromEntries(
  PAYROLL_MONEY_KEYS.map((k) => [
    k,
    { owner: 't', description: 't', expiry: 't' },
  ]),
);
function makeFlags(keys: string[]) {
  return new ClosureFlagsService({
    env: {
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: keys.join(','),
    } as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

type Route = [string, unknown[] | ((p: unknown[]) => unknown[])];
function makeDatabase(routes: Route[]) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    for (const [match, rows] of routes) {
      if (text.includes(match)) {
        return typeof rows === 'function' ? rows(params ?? []) : rows;
      }
    }
    return [];
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
const D = new Date('2026-12-01T00:00:00.000Z');
const structureRow = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_ID,
  id: 'ss-1',
  employeeId: 'emp-1',
  basicSalary: '1.15',
  houseAllowance: '0.00',
  medicalAllowance: '0.00',
  transportAllowance: '0.00',
  otherAllowance: '0.00',
  taxDeduction: '0.00',
  insuranceDeduction: '0.00',
  otherDeduction: '0.00',
  totalEarnings: '1.15',
  totalDeductions: '0.00',
  netSalary: '1.15',
  effectiveFrom: D,
  effectiveTo: null,
  isActive: true,
  createdById: null,
  updatedById: null,
  createdAt: D,
  updatedAt: D,
  ...over,
});
const payslipRow = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_ID,
  id: 'ps-1',
  employeeId: 'emp-1',
  periodStart: D,
  periodEnd: D,
  totalEarnings: '0.30',
  totalDeductions: '0.00',
  netPay: '0.30',
  status: 'approved',
  generatedAt: D,
  paidAt: null,
  reviewedAt: null,
  approvedAt: D,
  reviewedById: null,
  approvedById: null,
  periodKey: '2026-12',
  notes: null,
  createdAt: D,
  updatedAt: D,
  ...over,
});
const paymentRow = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_ID,
  id: 'pay-1',
  payslipId: 'ps-1',
  amount: '0.20',
  paidAt: D,
  method: null,
  accountId: null,
  referenceNo: null,
  note: null,
  recordedById: null,
  voidedAt: null,
  voidedById: null,
  voidReason: null,
  journalEntryId: null,
  reversalJournalEntryId: null,
  createdAt: D,
  ...over,
});

describe('packet22-C payroll money dual-path', () => {
  it('flag off: payment stays Prisma, db untouched', async () => {
    const prisma = {
      payslip: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'ps-1', status: 'approved', netPay: 100 }),
      },
      payrollPayment: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
      $transaction: jest.fn(async (fn: never) =>
        (fn as (tx: unknown) => Promise<unknown>)({
          payrollPayment: { create: jest.fn().mockResolvedValue({ id: 'p' }) },
          payslip: { update: jest.fn().mockResolvedValue({ id: 'ps-1' }) },
        }),
      ),
    };
    const { database, withTenant } = makeDatabase([]);
    const svc = new HrPaymentsService(
      prisma as never,
      undefined,
      database as never,
      makeFlags([]),
    );
    await inTenant(() => svc.createPayment({ payslipId: 'ps-1', amount: 10 }));
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('salary-structure: components round once, totals exact sums', async () => {
    const { database, calls, options } = makeDatabase([
      [
        'FROM "Employee" e',
        [{ joiningDate: new Date('2026-01-01T00:00:00Z') }],
      ],
      ['INSERT INTO "SalaryStructure"', [structureRow()]],
    ]);
    const svc = new PayrollService(
      {} as never,
      {} as never,
      database as never,
      makeFlags(['payroll.salary-structure']),
    );
    await inTenant(() =>
      svc.setSalaryStructure(
        {
          employeeId: 'emp-1',
          effectiveFrom: '2026-12-01',
          basicSalary: 0.005,
          houseAllowance: 0.005,
        },
        'u1',
      ),
    );
    const ins = calls.find((c) =>
      c.text.includes('INSERT INTO "SalaryStructure"'),
    )!;
    // basic 0.01 + house 0.01 = total 0.02 (legacy float total: 0.01,
    // while PG stored each component as 0.01 — pinned divergence).
    expect(ins.params?.slice(3, 14)).toEqual([
      '0.01',
      '0.01',
      '0',
      '0',
      '0',
      '0',
      '0',
      '0',
      '0.02',
      '0',
      '0.02',
    ]);
    expect(calls[0].text).toContain('FOR UPDATE OF e');
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
  });

  it('generate-pay: exact pro-rata half-cent (legacy float 0.57, exact 0.58)', async () => {
    expect(Math.round(1.15 * 0.5 * 100) / 100).toBe(0.57);
    const emp = {
      tenantId: TENANT_ID,
      id: 'emp-1',
      betterAuthUserId: 'ba-1',
      employeeId: 'E-1',
      departmentId: null,
      designationId: null,
      accessPresetId: null,
      reportingToId: null,
      employmentType: 'full_time',
      status: 'active',
      joiningDate: new Date('2026-12-16T00:00:00Z'),
      exitDate: null,
      salary: null,
      bankAccountNo: null,
      bankName: null,
      profilePictureUrl: null,
      notes: null,
      dateOfBirth: null,
      gender: null,
      nationality: null,
      nidNumber: null,
      presentAddress: null,
      permanentAddress: null,
      emergencyContactName: null,
      emergencyContactPhone: null,
      emergencyContactRelation: null,
      confirmationDate: null,
      exitReason: null,
      attendanceMethod: 'APP',
      createdAt: D,
      updatedAt: D,
    };
    const { database, calls } = makeDatabase([
      ['FROM "Employee" e', [emp]],
      ['FROM "SalaryStructure" s', [structureRow()]],
      [
        'INSERT INTO "Payslip"',
        [
          payslipRow({
            status: 'draft',
            totalEarnings: '0.58',
            netPay: '0.58',
          }),
        ],
      ],
    ]);
    const svc = new PayrollService(
      {} as never,
      {} as never,
      database as never,
      makeFlags(['payroll.generate-pay']),
    );
    const out: any = await inTenant(() =>
      svc.generatePayslip(
        'emp-1',
        new Date('2026-12-01T00:00:00Z'),
        new Date('2026-12-31T00:00:00Z'),
      ),
    );
    // joining Dec16 (Dhaka dates shift both bounds equally): ratio 15/30.
    expect(out.items[0].amount.toString()).toBe('0.58');
    expect(out.totalEarnings.toString()).toBe('0.58');
    const claim = calls.filter((c) => c.text.includes('UPDATE "Commission'));
    expect(claim).toHaveLength(0);
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
  });

  it('generate-pay: duplicate guard exact Conflict, no insert', async () => {
    const { database, calls } = makeDatabase([
      ['FROM "Employee" e', [{ id: 'emp-1', joiningDate: D }]],
      ['FROM "SalaryStructure" s', [structureRow()]],
      ['FROM "Payslip" p', [{ id: 'ps-old' }]],
    ]);
    const svc = new PayrollService(
      {} as never,
      {} as never,
      database as never,
      makeFlags(['payroll.generate-pay']),
    );
    await expect(
      inTenant(() =>
        svc.generatePayslip(
          'emp-1',
          new Date('2026-12-01Z'),
          new Date('2026-12-31Z'),
        ),
      ),
    ).rejects.toThrow('Payslip already exists for this period');
    expect(calls.some((c) => c.text.includes('INSERT INTO "Payslip"'))).toBe(
      false,
    );
  });

  it('payment: exact full payment legacy float refused (0.10+0.20>0.30)', async () => {
    expect(0.1 + 0.2 > 0.3).toBe(true);
    const { database, calls } = makeDatabase([
      ['FROM "Payslip" p', [payslipRow()]],
      ['SUM(amount)', [{ amount: '0.10' }]],
      ['INSERT INTO "PayrollPayment"', [paymentRow()]],
      ['UPDATE "Payslip"', [payslipRow({ status: 'paid', paidAt: D })]],
    ]);
    const journal = { tryPostPayrollPayment: jest.fn() };
    const svc = new HrPaymentsService(
      {} as never,
      journal as never,
      database as never,
      makeFlags(['payroll.payment']),
    );
    const out: any = await inTenant(() =>
      svc.createPayment({ payslipId: 'ps-1', amount: 0.2 }),
    );
    expect(out.payslip.status).toBe('paid');
    expect(calls[0].text).toContain('FOR UPDATE OF p');
    expect(journal.tryPostPayrollPayment).toHaveBeenCalledWith('pay-1');
  });

  it('payment: exceeds / unknown gateway / ineligible account exact errors', async () => {
    const mk = (routes: Route[]) => {
      const { database } = makeDatabase(routes);
      return new HrPaymentsService(
        {} as never,
        undefined,
        database as never,
        makeFlags(['payroll.payment']),
      );
    };
    await expect(
      inTenant(() =>
        mk([
          ['FROM "Payslip" p', [payslipRow()]],
          ['SUM(amount)', [{ amount: '0.20' }]],
        ]).createPayment({ payslipId: 'ps-1', amount: 0.2 }),
      ),
    ).rejects.toThrow('Payment exceeds net pay');
    await expect(
      inTenant(() =>
        mk([
          ['FROM "Payslip" p', [payslipRow()]],
          ['SUM(amount)', [{ amount: '0' }]],
        ]).createPayment({ payslipId: 'ps-1', amount: 0.1, method: 'nope' }),
      ),
    ).rejects.toThrow('Unknown payment gateway "nope"');
    await expect(
      inTenant(() =>
        mk([
          ['FROM "Payslip" p', [payslipRow()]],
          ['SUM(amount)', [{ amount: '0' }]],
          [
            'FROM "Account"',
            [
              {
                id: 'a1',
                name: 'Sales',
                type: 'income',
                isGroup: false,
                isActive: true,
              },
            ],
          ],
        ]).createPayment({ payslipId: 'ps-1', amount: 0.1, accountId: 'a1' }),
      ),
    ).rejects.toThrow('is not an active, non-group Asset account');
  });

  it('void: recomputes to approved at zero, journal reversal post-commit', async () => {
    const { database } = makeDatabase([
      ['FROM "Payslip" p', [payslipRow({ status: 'paid', paidAt: D })]],
      ['FROM "PayrollPayment" pay', [paymentRow()]],
      [
        'UPDATE "PayrollPayment"',
        [paymentRow({ voidedAt: D, voidReason: 'oops' })],
      ],
      ['SUM(amount)', [{ amount: '0' }]],
      ['UPDATE "Payslip"', [payslipRow({ status: 'approved' })]],
    ]);
    const journal = { tryReversePayrollPayment: jest.fn() };
    const svc = new HrPaymentsService(
      {} as never,
      journal as never,
      database as never,
      makeFlags(['payroll.payment']),
    );
    const out: any = await inTenant(() =>
      svc.voidPayment('ps-1', 'pay-1', ' oops '),
    );
    expect(out.payslip.status).toBe('approved');
    expect(journal.tryReversePayrollPayment).toHaveBeenCalledWith(
      'pay-1',
      'payroll payment voided: oops',
    );
  });

  it('ledger: create rounds once; approve conditional + guard exact', async () => {
    const ledgerRow = {
      tenantId: TENANT_ID,
      id: 'led-1',
      employeeId: 'emp-1',
      type: 'bonus',
      amount: '10.01',
      reason: 'x',
      applicableFrom: null,
      applicableTo: null,
      status: 'draft',
      payslipId: null,
      createdById: null,
      approvedById: null,
      approvedAt: null,
      createdAt: D,
      updatedAt: D,
    };
    const { database, calls } = makeDatabase([
      ['FROM "Employee"', [{ id: 'emp-1' }]],
      ['INSERT INTO "EmployeeEarning"', [ledgerRow]],
    ]);
    const svc = new HrLedgersService(
      {} as never,
      database as never,
      makeFlags(['payroll.ledger']),
    );
    const out: any = await inTenant(() =>
      svc.createEarning({
        employeeId: 'emp-1',
        type: 'bonus' as never,
        amount: 10.005,
        reason: 'x',
      }),
    );
    expect(out.amount.toString()).toBe('10.01');
    const ins = calls.find((c) =>
      c.text.includes('INSERT INTO "EmployeeEarning"'),
    )!;
    expect(ins.params).toContain('10.01');

    const bad = makeDatabase([
      ['FROM "EmployeeDeduction"', [{ status: 'approved' }]],
    ]);
    const svc2 = new HrLedgersService(
      {} as never,
      bad.database as never,
      makeFlags(['payroll.ledger']),
    );
    await expect(
      inTenant(() => svc2.approveDeduction('led-1')),
    ).rejects.toThrow('Cannot approve deduction with status "approved"');
  });

  it('finalize: expense excludes Commission, ON CONFLICT exactly-once', async () => {
    const bundleSlip = {
      ...payslipRow({
        status: 'approved',
        totalEarnings: '1000.00',
        netPay: '1000.00',
      }),
    };
    const empCols = Object.fromEntries(
      Object.entries({
        tenantId: TENANT_ID,
        id: 'emp-1',
        betterAuthUserId: 'ba-1',
        employeeId: 'E-1',
        departmentId: null,
        designationId: null,
        accessPresetId: null,
        reportingToId: null,
        employmentType: 'full_time',
        status: 'active',
        joiningDate: D,
        exitDate: null,
        salary: null,
        bankAccountNo: null,
        bankName: null,
        profilePictureUrl: null,
        notes: null,
        dateOfBirth: null,
        gender: null,
        nationality: null,
        nidNumber: null,
        presentAddress: null,
        permanentAddress: null,
        emergencyContactName: null,
        emergencyContactPhone: null,
        emergencyContactRelation: null,
        confirmationDate: null,
        exitReason: null,
        attendanceMethod: 'APP',
        createdAt: D,
        updatedAt: D,
      }).map(([k, v]) => [`emp__${k}`, v]),
    );
    const { database, calls } = makeDatabase([
      [
        'SELECT status::text AS status FROM "Payslip"',
        [{ status: 'reviewed' }],
      ],
      ['LEFT JOIN "Employee"', [{ ...bundleSlip, ...empCols }]],
      [
        'FROM "PayslipItem"',
        [
          {
            tenantId: TENANT_ID,
            id: 'i1',
            payslipId: 'ps-1',
            type: 'earnings',
            label: 'Basic Salary',
            amount: '800.00',
          },
          {
            tenantId: TENANT_ID,
            id: 'i2',
            payslipId: 'ps-1',
            type: 'earnings',
            label: 'Commission',
            amount: '200.00',
          },
        ],
      ],
      ['expense_categories', [{ id: 'cat-1' }]],
    ]);
    const svc = new PayrollService(
      {} as never,
      {} as never,
      database as never,
      makeFlags(['payroll.finalize']),
    );
    const out: any = await inTenant(() =>
      svc.setStatus('ps-1', 'approved', 'u1'),
    );
    expect(out.status).toBe('approved');
    const exp = calls.find((c) => c.text.includes('INSERT INTO "Expense"'))!;
    expect(exp.text).toContain(
      'ON CONFLICT (tenant_id, "sourceType", "sourceId") DO NOTHING',
    );
    expect(exp.params).toContain('800');
    expect(exp.params).toContain('Salary — 2026-12');
  });
});
