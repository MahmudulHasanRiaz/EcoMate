import { ConflictException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { EmployeesService } from '../employees.service';

/**
 * Dual-path write tests (packet19c, 'employees.writes'). Real
 * flags + injected registry; fakes for Prisma/db/central-auth.
 * Salary/bank/custom-access updates and bank-account mutations
 * stay Prisma even when enabled (asserted). Golden embedded-PG
 * proof: packet19c (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const NOW = new Date('2026-12-02T11:30:00.000Z');
const REGISTRY = {
  'employees.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'employees.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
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
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'employees.writes' });
const disabled = () => makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true' });

const current = {
  id: 'emp-1', betterAuthUserId: 'ba-1', status: 'active',
  employmentType: 'full_time', departmentId: 'dept-1', designationId: 'desig-1',
  accessPresetId: 'preset-1', reportingToId: null,
  joiningDate: new Date('2025-01-15T00:00:00.000Z'), exitDate: null,
  exitReason: null, confirmationDate: null, dateOfBirth: null, gender: 'MALE',
  nationality: null, nidNumber: null, presentAddress: null,
  permanentAddress: null, emergencyContactName: null,
  emergencyContactPhone: null, emergencyContactRelation: null,
  attendanceMethod: 'APP', salary: null, bankAccountNo: null, bankName: null,
  department: { id: 'dept-1', name: 'Ops' },
  designation: { id: 'desig-1', name: 'Manager' },
  reportingTo: null,
};
const rawRow: Record<string, unknown> = {
  tenantId: TENANT_ID, id: 'emp-1', betterAuthUserId: 'ba-1',
  employeeId: 'EMP-001', departmentId: 'dept-1', designationId: 'desig-1',
  accessPresetId: 'preset-1', reportingToId: null, employmentType: 'full_time',
  status: 'inactive', joiningDate: current.joiningDate, exitDate: null,
  salary: '50000.00', bankAccountNo: null, bankName: null,
  profilePictureUrl: null, notes: 'n', dateOfBirth: null, gender: 'MALE',
  nationality: null, nidNumber: null, presentAddress: null,
  permanentAddress: null, emergencyContactName: null,
  emergencyContactPhone: null, emergencyContactRelation: null,
  confirmationDate: null, exitReason: null, attendanceMethod: 'APP',
  createdAt: NOW, updatedAt: NOW,
  department__id: 'dept-1', department__name: 'Ops', department__slug: 'ops',
  designation__id: 'desig-1', designation__name: 'Manager',
  designation__slug: 'manager', designation__level: 2,
  accessPreset__id: 'preset-1', accessPreset__name: 'Staff',
  accessPreset__permissions: [], reportingTo__id: null,
  reportingTo__employeeId: null, reportingTo__betterAuthUserId: null,
};

type Handler = (sql: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const query = jest.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    return handler(sql, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }));
  return { database: { withTenant }, withTenant, calls };
}
const happy: Handler = (sql) => {
  if (sql.includes('AS blocked')) return [{ blocked: false }];
  if (sql.includes('"EmployeeBankAccount"') && sql.startsWith('SELECT')) return [];
  return [rawRow];
};

function makePrisma() {
  const tx = {
    employee: {
      update: jest.fn().mockResolvedValue({ ...current, bankAccounts: [] }),
      delete: jest.fn().mockResolvedValue(current),
    },
    shiftPreset: { findFirst: jest.fn() },
    shiftAssignment: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
    employmentHistory: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const guardCount = () => ({ count: jest.fn().mockResolvedValue(0) });
  return {
    tx,
    employee: {
      findFirst: jest.fn().mockResolvedValue(current),
      update: jest.fn(),
    },
    department: { findFirst: jest.fn() },
    designation: { findFirst: jest.fn() },
    accessPreset: { findFirst: jest.fn() },
    attendanceSettings: { findFirst: jest.fn().mockResolvedValue(null) },
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
    userPermissionOverride: {
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn().mockResolvedValue({}),
    },
    payslip: guardCount(), salaryStructure: guardCount(),
    employeeEarning: guardCount(), employeeDeduction: guardCount(),
    commissionRule: guardCount(), commissionEarning: guardCount(),
    leaveRequest: guardCount(), attendanceDay: guardCount(),
    employeeBankAccount: guardCount(), employmentHistory: guardCount(),
    weeklyOff: guardCount(),
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
}
function makeCentral() {
  return {
    listOrganizationMembersInternal: jest.fn().mockResolvedValue([]),
    resolveTenantIdForOrg: jest.fn(() => TENANT_ID),
    getMemberRoleInternal: jest.fn().mockResolvedValue('employee'),
    updateCentralUser: jest.fn().mockResolvedValue({}),
  };
}
const makeService = (prisma: unknown, database: unknown, flags: ClosureFlagsService) =>
  new EmployeesService(prisma as never, makeCentral() as never, database as never, flags);
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('EmployeesService writes closure (packet19c)', () => {
  it('default off: update stays Prisma tx, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, disabled());
    await inTenant(() => svc.update('emp-1', { notes: 'n' } as never));
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: non-salary update via SQL, history in same tx, salary Decimal shape kept', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    const out = await inTenant(() =>
      svc.update('emp-1', { status: 'inactive', notes: 'n' } as never, 'actor-1'));
    expect(out.status).toBe('inactive');
    expect(String(out.salary)).toBe('50000');
    const sql = calls.map((c) => c.sql).join('\n');
    expect(sql).toContain('UPDATE "Employee" AS e');
    expect(sql).toContain('INSERT INTO "EmploymentHistory" AS eh');
    expect(sql).not.toMatch(/SET[^;]*salary\s*=/);
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('enabled but salary/bank/custom-access present: pinned to Prisma', async () => {
    for (const dto of [
      { salary: 60000 },
      { bankAccountNo: '123' },
      { bankName: 'BRAC' },
      { customAccessAdds: ['view_hr'] },
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase(happy);
      const svc = makeService(prisma, database, enabled());
      await inTenant(() => svc.update('emp-1', dto as never, 'actor-1', ['view_hr']));
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('enabled remove: guard EXISTS + DELETE AS e; blocked -> Conflict before central call', async () => {
    const prisma = makePrisma();
    jest.spyOn(EmployeesService.prototype as never, 'findOne' as never)
      .mockResolvedValue({ ...current } as never);
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    const out = await inTenant(() => svc.remove('emp-1'));
    expect(out.id).toBe('emp-1');
    const sql = calls.map((c) => c.sql).join('\n');
    expect(sql).toContain('DELETE FROM "Employee" AS e');
    expect(sql).toContain('"Payslip"');
    expect(prisma.$transaction).not.toHaveBeenCalled();

    const blockedDb = makeDatabase((sql) =>
      sql.includes('AS blocked') ? [{ blocked: true }] : [rawRow]);
    const svc2 = makeService(makePrisma(), blockedDb.database, enabled());
    await expect(inTenant(() => svc2.remove('emp-1')))
      .rejects.toBeInstanceOf(ConflictException);
    expect(blockedDb.calls.some((c) => c.sql.startsWith('DELETE'))).toBe(false);
    jest.restoreAllMocks();
  });

  it('enabled update 23503 -> P2003 raw parity', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase(() => {
      throw Object.assign(new Error('fk'), { code: '23503' });
    });
    const svc = makeService(prisma, database, enabled());
    await expect(inTenant(() =>
      svc.update('emp-1', { notes: 'x' } as never)))
      .rejects.toMatchObject({ code: 'P2003' });
  });
});
