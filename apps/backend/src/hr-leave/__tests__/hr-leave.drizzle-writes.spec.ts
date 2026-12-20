import { ConflictException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrLeaveService } from '../hr-leave.service';

/** Dual-path writes (packet17-F, 'hr-leave.writes'): selection,
 * SQL/param shape, error mapping. Real-DB proof is the golden. */
const typeRow = {
  tenantId: 'x',
  id: 'lt-1',
  name: 'Casual',
  code: 'CL',
  daysPerYear: 10,
  isPaid: true,
  isActive: true,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const reqRow = {
  tenantId: 'x',
  id: 'lr-1',
  employeeId: 'emp-1',
  typeId: 'lt-1',
  startDate: new Date('2026-12-20T00:00:00Z'),
  endDate: new Date('2026-12-21T00:00:00Z'),
  days: 2,
  reason: 'r',
  status: 'pending',
  decisionNote: null,
  approvedById: null,
  approvedAt: null,
  createdById: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};
function makePrisma() {
  return {
    leaveType: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(typeRow),
      update: jest.fn().mockResolvedValue(typeRow),
      delete: jest.fn().mockResolvedValue(typeRow),
    },
    leaveRequest: {
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue(reqRow),
      update: jest.fn().mockResolvedValue(reqRow),
    },
    employee: { findFirst: jest.fn().mockResolvedValue({ id: 'emp-1' }) },
  };
}

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
function makeFlags(closure: string, env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: {
      [closure]: {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
    },
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = (closure: string) =>
  makeFlags(closure, {
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: closure,
  });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({ query });
    },
  );
  return { database: { withTenant }, withTenant, calls, options };
}
function inTenant<T>(fn: () => Promise<T>, tenantId = TENANT_ID): Promise<T> {
  return runWithTenant({ tenantId, slug: 'test' }, fn);
}
const WRITE_OPTS = { accessMode: 'read-write', operationClass: 'write' };

describe('hr-leave.writes selection', () => {
  it('default off: writes stay Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new HrLeaveService(
      prisma as never,
      database as never,
      makeFlags('hr-leave.writes', {}),
    );
    await inTenant(() =>
      svc.createType({ name: 'Casual', code: 'CL', daysPerYear: 10 }),
    );
    expect(prisma.leaveType.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
  it('enabled: createType folds name/code checks + INSERT, tenant_id=$1, write opts', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase((t) =>
      t.startsWith('INSERT') ? [{ ...typeRow, tenantId: TENANT_ID }] : [],
    );
    const svc = new HrLeaveService(
      prisma as never,
      database as never,
      enabled('hr-leave.writes'),
    );
    const row = await inTenant(() =>
      svc.createType({ name: 'Casual', code: 'CL', daysPerYear: 10 }),
    );
    expect(row.name).toBe('Casual');
    expect(prisma.leaveType.create).not.toHaveBeenCalled();
    expect(options).toEqual([WRITE_OPTS]);
    expect(calls.every((c) => c.params?.[0] === TENANT_ID)).toBe(true);
    expect(calls.map((c) => c.text).join(' ')).toContain('tenant_id = $1');
  });
  it('enabled: name conflict + overlap + pending-state messages preserved', async () => {
    const conflict = makeDatabase(() => [{ id: 'lt-9' }]);
    const svc = new HrLeaveService(
      makePrisma() as never,
      conflict.database as never,
      enabled('hr-leave.writes'),
    );
    await expect(
      inTenant(() =>
        svc.createType({ name: 'Casual', code: 'CL', daysPerYear: 1 }),
      ),
    ).rejects.toThrow(
      new ConflictException('Leave type with this name already exists'),
    );
    const decided = makeDatabase(() => [
      {
        employeeId: 'emp-1',
        startDate: new Date(),
        endDate: new Date(),
        status: 'approved',
      },
    ]);
    const svc2 = new HrLeaveService(
      makePrisma() as never,
      decided.database as never,
      enabled('hr-leave.writes'),
    );
    await expect(
      inTenant(() => svc2.approveRequest('lr-1', {})),
    ).rejects.toThrow(/already approved/);
    const missing = makeDatabase(() => []);
    const svc3 = new HrLeaveService(
      makePrisma() as never,
      missing.database as never,
      enabled('hr-leave.writes'),
    );
    await expect(inTenant(() => svc3.deleteType('nope'))).rejects.toThrow(
      NotFoundException,
    );
  });
  it('enabled: createRequest binds ISO dates, pending status', async () => {
    const { database, calls } = makeDatabase((t) =>
      t.startsWith('INSERT')
        ? [{ ...reqRow, tenantId: TENANT_ID }]
        : t.includes('LeaveRequest') && t.includes('status::text')
          ? []
          : [{ id: 'x' }],
    );
    const svc = new HrLeaveService(
      makePrisma() as never,
      database as never,
      enabled('hr-leave.writes'),
    );
    await inTenant(() =>
      svc.createRequest({
        employeeId: 'emp-1',
        typeId: 'lt-1',
        startDate: '2026-12-20',
        endDate: '2026-12-21',
        reason: 'r',
      }),
    );
    const insert = calls.find((c) => c.text.startsWith('INSERT'))!;
    expect(insert.text).toContain(`'pending'::"LeaveStatus"`);
    expect(insert.params).toContain('2026-12-20T00:00:00.000Z');
  });
});
