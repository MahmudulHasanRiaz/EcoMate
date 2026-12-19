import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrSelfServiceService } from '../hr-self-service.service';

/**
 * Dual-path read tests (packet13-D, tags pattern).
 * 'hr-self-service.reads' is NOT in the shipped registry yet
 * (integration packet); tests inject a registry containing it.
 * Fakes prove flag selection, SQL/params and shape — NOT golden
 * proof (packet13d golden spec covers real-DB equivalence).
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const LINK = 'central-user-1';

const employeeRow = {
  tenantId: TENANT_ID,
  id: 'emp-1',
  betterAuthUserId: LINK,
  employeeId: 'E-1',
  departmentId: 'dept-1',
  designationId: 'desig-1',
  accessPresetId: null,
  reportingToId: null,
  employmentType: 'full_time',
  status: 'active',
  joiningDate: new Date('2025-01-01T00:00:00.000Z'),
  exitDate: null,
  salary: '50000.00',
  bankAccountNo: null,
  bankName: null,
  profilePictureUrl: null,
  notes: null,
  dateOfBirth: null,
  gender: null,
  nationality: null,
  nidNumber: '1234567890',
  presentAddress: null,
  permanentAddress: null,
  emergencyContactName: null,
  emergencyContactPhone: null,
  emergencyContactRelation: null,
  confirmationDate: null,
  exitReason: null,
  attendanceMethod: 'APP',
  createdAt: new Date('2025-01-01T00:00:00.000Z'),
  updatedAt: new Date('2025-01-02T00:00:00.000Z'),
  dept__id: 'dept-1',
  dept__tenantId: TENANT_ID,
  dept__name: 'Ops',
  dept__slug: 'ops',
  dept__description: null,
  dept__isActive: true,
  dept__createdAt: new Date('2025-01-01T00:00:00.000Z'),
  dept__updatedAt: new Date('2025-01-01T00:00:00.000Z'),
  desig__id: 'desig-1',
  desig__tenantId: TENANT_ID,
  desig__name: 'Manager',
  desig__slug: 'manager',
  desig__level: 3,
  desig__isActive: true,
  desig__createdAt: new Date('2025-01-01T00:00:00.000Z'),
  desig__updatedAt: new Date('2025-01-01T00:00:00.000Z'),
  mgr__employeeId: null,
  mgr__betterAuthUserId: null,
};

const REGISTERED = {
  'hr-self-service.reads': {
    owner: 'drizzle-migration',
    description: 'HR self-service read closures served by Drizzle.',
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
    DRIZZLE_CLOSURES: 'hr-self-service.reads',
  });

function prismaEmployee() {
  return {
    ...employeeRow,
    salary: new Prisma.Decimal('50000.00'),
    department: { id: 'dept-1', name: 'Ops' },
    designation: { id: 'desig-1', name: 'Manager' },
    reportingTo: null,
    salaryStructures: [],
    bankAccounts: [],
    weeklyOffs: [],
    reports: [],
  };
}

function makePrisma() {
  return {
    employee: { findFirst: jest.fn().mockResolvedValue(prismaEmployee()) },
    userProfile: {
      findMany: jest.fn().mockResolvedValue([
        { betterAuthUserId: LINK, firstName: 'Ayesha', lastName: 'Rahman', email: 'a@example.com' },
      ]),
      findFirst: jest.fn().mockResolvedValue({ id: 'up-1', username: 'ayesha', phoneNumber: '017' }),
    },
    order: { findMany: jest.fn().mockResolvedValue([]) },
    checkoutLead: { count: jest.fn().mockResolvedValue(0) },
    task: { findMany: jest.fn().mockResolvedValue([]) },
    attendanceDay: { findMany: jest.fn().mockResolvedValue([]) },
    commissionEarning: { findMany: jest.fn().mockResolvedValue([]) },
    employeeEarning: { findMany: jest.fn().mockResolvedValue([]) },
    payslip: { findFirst: jest.fn().mockResolvedValue(null) },
    leaveRequest: { count: jest.fn().mockResolvedValue(0), findFirst: jest.fn() },
  };
}

function makeDatabase(rowSets: Record<string, unknown>[][]) {
  const queue = [...rowSets];
  const query = jest.fn(async () => queue.shift() ?? []);
  const withTenant = jest.fn(
    async (_t: string, fn: (tx: { query: typeof query }) => Promise<unknown>) =>
      fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const leave = { leaveBalances: jest.fn().mockResolvedValue([]) };
const attendance = { checkIn: jest.fn().mockResolvedValue({ ok: true }) };

function makeService(prisma: any, database: any, flags?: any) {
  return new HrSelfServiceService(
    prisma,
    {} as never,
    {} as never,
    {} as never,
    leave as never,
    {} as never,
    attendance as never,
    database,
    flags,
  );
}
const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const user = { betterAuthUserId: LINK };

/** resolveEmployee query row sets: employee, salary, bank, weekly, reports, profiles */
const resolveSets = () => [
  [employeeRow],
  [],
  [],
  [],
  [],
  [{ betterAuthUserId: LINK, firstName: 'Ayesha', lastName: 'Rahman', email: 'a@example.com' }],
];

describe('HrSelfServiceService closure-flag selection', () => {
  it('default off: resolveEmployee stays Prisma, DB untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const service = makeService(prisma, database, makeFlags({}));
    const got = await inTenant(() => service.resolveEmployee(user));
    expect(got.betterAuthUser).toEqual({
      name: 'Ayesha Rahman', email: 'a@example.com', image: null,
    });
    expect(prisma.employee.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { betterAuthUserId: LINK } }),
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: resolveEmployee exact shape, Decimal salary, displays', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase(resolveSets());
    const service = makeService(prisma, database, enabled());
    const got: any = await inTenant(() => service.resolveEmployee(user));
    expect(got.id).toBe('emp-1');
    expect(got.salary).toBeInstanceOf(Prisma.Decimal);
    expect(got.salary.toString()).toBe('50000');
    expect(got.department.name).toBe('Ops');
    expect(got.designation.level).toBe(3);
    expect(got.reportingTo).toBeNull();
    expect(got.salaryStructures).toEqual([]);
    expect(got.betterAuthUser).toEqual({
      name: 'Ayesha Rahman', email: 'a@example.com', image: null,
    });
    expect(withTenant).toHaveBeenCalledWith(
      TENANT_ID, expect.any(Function),
      { accessMode: 'read-only', operationClass: 'read' },
    );
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('e.tenant_id = $1');
    expect(params).toEqual([TENANT_ID, LINK]);
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: unlinked -> identical 404; no link id -> 404 without DB', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[]]);
    const service = makeService(prisma, database, enabled());
    await expect(inTenant(() => service.resolveEmployee(user))).rejects.toThrow(
      new NotFoundException('No employee record is linked to this account'),
    );
    await expect(
      inTenant(() => service.resolveEmployee({})),
    ).rejects.toThrow(NotFoundException);
    expect(withTenant).toHaveBeenCalledTimes(1);
  });

  it('enabled: getProfile userProfile select pinned (phoneNumber only extra)', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      ...resolveSets(),
      [{ id: 'up-1', username: 'ayesha', phoneNumber: '017' }],
    ]);
    const service = makeService(prisma, database, enabled());
    const got: any = await inTenant(() => service.getProfile(user));
    expect(got.userProfile).toEqual({
      id: 'up-1', username: 'ayesha', phoneNumber: '017',
    });
    const sqls = query.mock.calls.map((c) => c[0] as string);
    expect(sqls.some((s) => s.includes('SELECT id, username, "phoneNumber"'))).toBe(true);
  });

  it('enabled: getPerformance aggregation identical, task enum mapped', async () => {
    const prisma = makePrisma();
    const orderRow = {
      id: 'o-1', displayId: '1001', total: '1500.50', guestName: null,
      guestPhone: null, createdAt: new Date('2026-12-10T00:00:00.000Z'),
      status__id: 's-1', status__name: 'Delivered', status__color: '#0f0',
      customer__id: 'c-1', customer__name: 'Buyer', customer__phone: '018',
    };
    const { database } = makeDatabase([
      ...resolveSets(),
      [{ id: 'up-1', username: 'ayesha' }],
      [{ statusName: 'Delivered', count: '1', totalSum: '1500.50' }],
      [orderRow],
      [{ assigned: '4', converted: '1' }],
      [{
        id: 't-1', displayId: 'T-1', title: 'Call', status: 'in progress',
        priority: 'high', dueDate: null,
        createdAt: new Date('2026-12-09T00:00:00.000Z'),
      }],
      [{ status: 'PRESENT', workedMinutes: 480 }],
      [{ amount: '200.00', createdAt: new Date() }],
      [{ amount: '50.00' }],
      [{ periodKey: '2026-11', netPay: '48000.00', status: 'paid', paidAt: null }],
      [{ total: '2' }],
    ]);
    const service = makeService(prisma, database, enabled());
    const got: any = await inTenant(() => service.getPerformance(user));
    expect(got.orders.totalDeliveredAmount).toBe(1500.5);
    expect(got.orders.recentOrders[0].customerName).toBe('Buyer');
    expect(got.leads).toEqual({ assignedLeads: 4, convertedLeads: 1, conversionRate: 25 });
    expect(got.tasks.recentTasks[0].status).toBe('in_progress');
    expect(got.attendance.presentDays).toBe(1);
    expect(got.financial.totalCommission).toBe(200);
    expect(got.financial.totalBonuses).toBe(50);
    expect(got.financial.baseSalary).toBe(50000);
    expect(got.financial.latestPayslip.netPay).toBe(48000);
    expect(got.leaves.pendingCount).toBe(2);
    expect(prisma.order.findMany).not.toHaveBeenCalled();
  });

  it('enabled: clock write stays Prisma pinned incl. resolve', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const service = makeService(prisma, database, enabled());
    await inTenant(() => service.checkInSelf(user));
    expect(prisma.employee.findFirst).toHaveBeenCalled();
    expect(attendance.checkIn).toHaveBeenCalledWith('emp-1', expect.anything());
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService unwired: throws, no silent fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, enabled());
    await expect(inTenant(() => service.resolveEmployee(user))).rejects.toThrow(
      /not wired into HrSelfServiceModule/,
    );
    expect(prisma.employee.findFirst).not.toHaveBeenCalled();
  });
});
