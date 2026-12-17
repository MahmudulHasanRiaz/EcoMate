import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PayrollService } from '../payroll.service';

/** Packet20f 'payroll.writes': ONLY setStatus reviewed leg. */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');
const REGISTRY = {
  'payroll.writes': { owner: 't', description: 't', expiry: 't' },
  // packet22-C granular money keys (checked on approved/cancelled).
  'payroll.finalize': { owner: 't', description: 't', expiry: 't' },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'payroll.writes',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const fullRow = {
  tenantId: TENANT_ID,
  id: 'ps-1',
  employeeId: 'emp-1',
  periodStart: CREATED,
  periodEnd: CREATED,
  totalEarnings: '50000.00',
  totalDeductions: '0.00',
  netPay: '50000.00',
  status: 'reviewed',
  generatedAt: CREATED,
  paidAt: null,
  reviewedAt: CREATED,
  approvedAt: null,
  reviewedById: 'u1',
  approvedById: null,
  periodKey: '2026-12',
  notes: null,
  createdAt: CREATED,
  updatedAt: CREATED,
  emp__tenantId: TENANT_ID,
  emp__id: 'emp-1',
  emp__betterAuthUserId: 'ba-1',
  emp__employeeId: 'E-001',
  emp__departmentId: null,
  emp__designationId: null,
  emp__accessPresetId: null,
  emp__reportingToId: null,
  emp__employmentType: 'full_time',
  emp__status: 'active',
  emp__joiningDate: CREATED,
  emp__exitDate: null,
  emp__salary: '50000.00',
  emp__bankAccountNo: null,
  emp__bankName: null,
  emp__profilePictureUrl: null,
  emp__notes: null,
  emp__dateOfBirth: null,
  emp__gender: null,
  emp__nationality: null,
  emp__nidNumber: null,
  emp__presentAddress: null,
  emp__permanentAddress: null,
  emp__emergencyContactName: null,
  emp__emergencyContactPhone: null,
  emp__emergencyContactRelation: null,
  emp__confirmationDate: null,
  emp__exitReason: null,
  emp__attendanceMethod: 'APP',
  emp__createdAt: CREATED,
  emp__updatedAt: CREATED,
};

function makeDatabase(status: string | null) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    if (text.startsWith('UPDATE')) return [{ id: 'ps-1' }];
    if (text.includes('"PayslipItem"')) return [];
    if (text.includes('LEFT JOIN "Employee"')) return [fullRow];
    return status === null ? [] : [{ status }];
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    payslip: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'ps-1',
        status: 'reviewed',
        periodKey: '2026-12',
      }),
      update: jest.fn(),
    },
    $transaction: jest.fn(async (fn: never) =>
      (fn as (tx: unknown) => Promise<unknown>)({
        payslip: {
          update: jest.fn().mockResolvedValue({
            id: 'ps-1',
            status: 'approved',
            periodKey: '2026-12',
            totalEarnings: 0,
            items: [],
          }),
        },
      }),
    ),
  };
}

describe('payroll.writes packet20f', () => {
  it('flag off: reviewed stays Prisma, db untouched', async () => {
    const prisma = makePrisma();
    prisma.payslip.findFirst.mockResolvedValue({ id: 'ps-1', status: 'draft' });
    const { database, withTenant } = makeDatabase('draft');
    const svc = new PayrollService(
      prisma as never,
      {} as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(() => svc.setStatus('ps-1', 'reviewed', 'u1'));
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('flag on reviewed: one read-write tx, tenant $1, conditional update', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase('draft');
    const svc = new PayrollService(
      prisma as never,
      {} as never,
      database as never,
      enabled(),
    );
    const out: any = await inTenant(() =>
      svc.setStatus('ps-1', 'reviewed', 'u1'),
    );
    expect(out.status).toBe('reviewed');
    expect(out.reviewedById).toBe('u1');
    expect(out.employee.employeeId).toBe('E-001');
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
    const upd = calls.find((c) => c.text.startsWith('UPDATE'))!;
    expect(upd.text).toContain("status = 'draft'");
    expect(upd.text).not.toContain('netPay');
    expect(prisma.payslip.findFirst).not.toHaveBeenCalled();
  });

  it('flag on approved/cancelled: pinned Prisma (expense leg)', async () => {
    const prisma = makePrisma();
    const compensation = {
      postCompensationExpense: jest.fn(),
      reverseCompensationExpense: jest.fn(),
    };
    const { database, withTenant } = makeDatabase('reviewed');
    const svc = new PayrollService(
      prisma as never,
      compensation as never,
      database as never,
      enabled(),
    );
    await inTenant(() => svc.setStatus('ps-1', 'approved', 'u1'));
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('guard errors exact: missing + wrong status', async () => {
    const missing = makeDatabase(null);
    const svc1 = new PayrollService(
      makePrisma() as never,
      {} as never,
      missing.database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc1.setStatus('nope', 'reviewed')),
    ).rejects.toThrow(new NotFoundException('Payslip with ID nope not found'));
    const wrong = makeDatabase('approved');
    const svc2 = new PayrollService(
      makePrisma() as never,
      {} as never,
      wrong.database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc2.setStatus('ps-1', 'reviewed')),
    ).rejects.toThrow(
      new BadRequestException(
        'Invalid transition from "approved" to "reviewed"',
      ),
    );
  });
});
