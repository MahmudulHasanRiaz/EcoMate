import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrLeaveService } from '../hr-leave.service';

/**
 * Packet45-B unit: 'hr-leave.balances-calendar' selector +
 * service dual-path (flag OFF = Prisma, context-less = Prisma,
 * enabled-but-unwired throws, leaveBalances 404/used/remaining
 * shaping, leaveCalendar filter/window params + typeName/date
 * shaping, explicit tenant_id predicates on every SQL leg).
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const KEY = 'hr-leave.balances-calendar';
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEY }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

function fakeDb(answers: unknown[][]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  let i = 0;
  const db = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: {
        query: (s: string, p: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string, params: unknown[]) => {
          calls.push({ sql, params });
          return answers[i++] ?? [];
        },
      }),
  };
  return { db: db as never, calls };
}

function service(opts: {
  on: boolean;
  answers?: unknown[][];
  wired?: boolean;
}) {
  const employeeFindFirst = jest.fn().mockResolvedValue({ id: 'emp-1' });
  const typeFindMany = jest
    .fn()
    .mockResolvedValue([
      { id: 'lt-1', name: 'Casual Leave', isPaid: true, daysPerYear: 10 },
    ]);
  const aggregate = jest.fn().mockResolvedValue({ _sum: { days: 4 } });
  const requestFindMany = jest.fn().mockResolvedValue([
    {
      id: 'lr-1',
      employeeId: 'emp-1',
      type: { name: 'Casual Leave' },
      startDate: new Date('2026-02-01T00:00:00.000Z'),
      endDate: new Date('2026-02-03T00:00:00.000Z'),
    },
  ]);
  const prisma = {
    employee: { findFirst: employeeFindFirst },
    leaveType: { findMany: typeFindMany },
    leaveRequest: { aggregate, findMany: requestFindMany },
  } as never;
  const { db, calls } = fakeDb(opts.answers ?? []);
  const svc = new HrLeaveService(
    prisma,
    opts.wired === false ? undefined : db,
    flags(opts.on),
  );
  return {
    svc,
    employeeFindFirst,
    typeFindMany,
    aggregate,
    requestFindMany,
    calls,
  };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

describe('packet45-B hr-leave.balances-calendar', () => {
  it('flag OFF serves Prisma even inside tenant context', async () => {
    const { svc, employeeFindFirst, aggregate, calls } = service({
      on: false,
    });
    const balances = await inTenant(() => svc.leaveBalances('emp-1'));
    expect(balances).toEqual([
      {
        typeId: 'lt-1',
        typeName: 'Casual Leave',
        isPaid: true,
        entitlement: 10,
        used: 4,
        remaining: 6,
      },
    ]);
    const calendar = await inTenant(() =>
      svc.leaveCalendar({ year: 2026, month: 2 }),
    );
    expect(calendar[0].typeName).toBe('Casual Leave');
    expect(employeeFindFirst).toHaveBeenCalledTimes(1);
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('flag ON without tenant context stays Prisma (pinned)', async () => {
    const { svc, employeeFindFirst, calls } = service({ on: true });
    const balances = await svc.leaveBalances('emp-1');
    expect(balances[0].used).toBe(4);
    const calendar = await svc.leaveCalendar({ employeeId: 'emp-1' });
    expect(calendar[0].id).toBe('lr-1');
    expect(employeeFindFirst).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('enabled but unwired throws, no silent Prisma fallback', async () => {
    const { svc } = service({ on: true, wired: false });
    await expect(inTenant(() => svc.leaveBalances('emp-1'))).rejects.toThrow(
      'hr-leave.balances-calendar',
    );
    await expect(inTenant(() => svc.leaveCalendar({}))).rejects.toThrow(
      'hr-leave.balances-calendar',
    );
  });

  it('flag ON leaveBalances: one tx, tenant-predicated, shaping, Prisma untouched', async () => {
    const { svc, employeeFindFirst, typeFindMany, aggregate, calls } = service({
      on: true,
      answers: [
        [{ id: 'emp-1' }],
        [
          {
            typeId: 'lt-1',
            typeName: 'Casual Leave',
            isPaid: true,
            entitlement: 10,
            used: '4',
          },
          {
            typeId: 'lt-2',
            typeName: 'Sick Leave',
            isPaid: false,
            entitlement: 14,
            used: '0',
          },
        ],
      ],
    });
    const year = new Date().getFullYear();
    const result = await inTenant(() => svc.leaveBalances('emp-1'));
    expect(result).toEqual([
      {
        typeId: 'lt-1',
        typeName: 'Casual Leave',
        isPaid: true,
        entitlement: 10,
        used: 4,
        remaining: 6,
      },
      {
        typeId: 'lt-2',
        typeName: 'Sick Leave',
        isPaid: false,
        entitlement: 14,
        used: 0,
        remaining: 14,
      },
    ]);
    expect(employeeFindFirst).not.toHaveBeenCalled();
    expect(typeFindMany).not.toHaveBeenCalled();
    expect(aggregate).not.toHaveBeenCalled();
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.sql).toContain('tenant_id = $1');
      expect(call.params[0]).toBe(TENANT);
    }
    expect(calls[0].params).toEqual([TENANT, 'emp-1']);
    expect(calls[1].sql).toContain(`r.status::text = 'approved'`);
    expect(calls[1].sql).toContain('t."isActive" = true');
    expect(calls[1].sql).toContain('ORDER BY t."createdAt" ASC, t.id ASC');
    expect(calls[1].params).toEqual([
      TENANT,
      'emp-1',
      `${year}-01-01T00:00:00.000Z`,
      `${year}-12-31T23:59:59.999Z`,
    ]);
  });

  it('flag ON leaveBalances: missing employee -> identical 404, no aggregate query', async () => {
    const { svc, calls } = service({ on: true, answers: [[]] });
    await expect(
      inTenant(() => svc.leaveBalances('nope')),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(inTenant(() => svc.leaveBalances('nope'))).rejects.toThrow(
      'Employee not found',
    );
    expect(calls).toHaveLength(2); // one probe per call, never the aggregate
  });

  it('flag ON leaveCalendar: employee+month window params and shaping', async () => {
    const { svc, requestFindMany, calls } = service({
      on: true,
      answers: [
        [
          {
            id: 'lr-1',
            employeeId: 'emp-1',
            typeName: 'Casual Leave',
            startDate: new Date('2026-02-01T00:00:00.000Z'),
            endDate: new Date('2026-02-03T00:00:00.000Z'),
          },
          {
            id: 'lr-2',
            employeeId: 'emp-1',
            typeName: null,
            startDate: '2026-02-10T00:00:00.000Z',
            endDate: '2026-02-11T00:00:00.000Z',
          },
        ],
      ],
    });
    const result = await inTenant(() =>
      svc.leaveCalendar({ employeeId: 'emp-1', year: 2026, month: 2 }),
    );
    expect(result).toEqual([
      {
        id: 'lr-1',
        employeeId: 'emp-1',
        typeName: 'Casual Leave',
        startDate: new Date('2026-02-01T00:00:00.000Z'),
        endDate: new Date('2026-02-03T00:00:00.000Z'),
      },
      {
        id: 'lr-2',
        employeeId: 'emp-1',
        typeName: null,
        startDate: new Date('2026-02-10T00:00:00.000Z'),
        endDate: new Date('2026-02-11T00:00:00.000Z'),
      },
    ]);
    expect(requestFindMany).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('tenant_id = $1');
    expect(calls[0].sql).toContain(`r.status::text = 'approved'`);
    expect(calls[0].sql).toContain('ORDER BY r."startDate" ASC, r.id ASC');
    expect(calls[0].params).toEqual([
      TENANT,
      'emp-1',
      '2026-02-01T00:00:00.000Z',
      '2026-03-01T00:00:00.000Z',
    ]);
  });

  it('flag ON leaveCalendar: no filter binds tenant only; year-only window', async () => {
    const { svc, calls } = service({ on: true, answers: [[], []] });
    await expect(inTenant(() => svc.leaveCalendar({}))).resolves.toEqual([]);
    await expect(
      inTenant(() => svc.leaveCalendar({ year: 2026 })),
    ).resolves.toEqual([]);
    expect(calls[0].params).toEqual([TENANT]);
    expect(calls[0].sql).not.toContain('"startDate" >=');
    expect(calls[1].params).toEqual([
      TENANT,
      '2026-01-01T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z',
    ]);
  });
});
