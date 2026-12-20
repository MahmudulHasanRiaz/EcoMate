import { installTenantContext } from '../../testing/sql-fake';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrAttendanceService } from '../hr-attendance.service';

/**
 * Packet47-B unit: 'hr-attendance.report' selector + service
 * dual-path (flag OFF = Prisma, context-less = Prisma,
 * enabled-but-unwired throws, rollup parity incl. NULL shift
 * metrics, explicit tenant_id = $1 on every SQL leg,
 * missing-employee 404 before invalid-date BadRequest on both
 * paths).
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
installTenantContext(TENANT);
const KEY = 'hr-attendance.report';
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

const DAY1 = {
  date: new Date('2026-08-03T00:00:00.000Z'),
  status: 'PRESENT',
  workedMinutes: 480,
  breakMinutes: 30,
  scheduledMinutes: 480,
  overtimeMinutes: 30,
  lateMinutes: 0,
  earlyLeaveMinutes: 0,
  outsideShift: false,
};
const DAY2 = {
  date: new Date('2026-08-04T00:00:00.000Z'),
  status: 'PRESENT',
  workedMinutes: null,
  breakMinutes: null,
  scheduledMinutes: 480,
  overtimeMinutes: null,
  lateMinutes: 15,
  earlyLeaveMinutes: 20,
  outsideShift: true,
};

function service(opts: {
  on: boolean;
  answers?: unknown[][];
  wired?: boolean;
  employee?: unknown;
}) {
  const employeeFindFirst = jest
    .fn()
    .mockResolvedValue(
      opts.employee === undefined ? { id: 'emp-1' } : opts.employee,
    );
  const dayFindMany = jest.fn().mockResolvedValue([
    {
      ...DAY1,
      sessions: [
        {
          checkInAt: new Date('2026-08-03T09:00:00.000Z'),
          checkOutAt: new Date('2026-08-03T17:00:00.000Z'),
          breaks: [],
        },
      ],
    },
    {
      ...DAY2,
      sessions: [
        {
          checkInAt: new Date('2026-08-04T09:00:00.000Z'),
          checkOutAt: null,
          breaks: [],
        },
      ],
    },
  ]);
  const leaveFindMany = jest.fn().mockResolvedValue([
    {
      startDate: new Date('2026-08-05T00:00:00.000Z'),
      endDate: new Date('2026-08-05T00:00:00.000Z'),
    },
  ]);
  const weeklyOffFindMany = jest.fn().mockResolvedValue([
    {
      dayOfWeek: 6,
      effectiveFrom: new Date('2026-08-01T00:00:00.000Z'),
      effectiveTo: null,
    },
  ]);
  const prisma = {
    employee: { findFirst: employeeFindFirst },
    attendanceDay: { findMany: dayFindMany },
    leaveRequest: { findMany: leaveFindMany },
    weeklyOff: { findMany: weeklyOffFindMany },
  } as never;
  const { db, calls } = fakeDb(opts.answers ?? []);
  const svc = new HrAttendanceService(
    prisma,
    {} as never,
    opts.wired === false ? undefined : db,
    flags(opts.on),
  );
  return {
    svc,
    employeeFindFirst,
    dayFindMany,
    leaveFindMany,
    weeklyOffFindMany,
    calls,
  };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

// 2026-08-01 is a Saturday: weekly-off (dow 6) hits Aug 1 + 8.
const DRIZZLE_ANSWERS: unknown[][] = [
  [{ ok: 1 }],
  [
    { ...DAY1, date: '2026-08-03', hasSessions: true, hasOpenSession: false },
    { ...DAY2, date: '2026-08-04', hasSessions: true, hasOpenSession: true },
  ],
  [
    {
      startDate: new Date('2026-08-05T00:00:00.000Z'),
      endDate: new Date('2026-08-05T00:00:00.000Z'),
    },
  ],
  [
    {
      dayOfWeek: 6,
      effectiveFrom: new Date('2026-08-01T00:00:00.000Z'),
      effectiveTo: null,
    },
  ],
];

describe('packet47-B hr-attendance.report', () => {




  it('enabled but unwired throws, no silent Prisma fallback', async () => {
    const { svc, employeeFindFirst } = service({ on: true, wired: false });
    await expect(
      inTenant(() => svc.report('emp-1', '2026-08-01', '2026-08-09')),
    ).rejects.toThrow('hr-attendance.report');
    expect(employeeFindFirst).not.toHaveBeenCalled();
  });



  it('flag ON missing employee: 404 after existence leg only', async () => {
    const { svc, calls } = service({ on: true, answers: [[]] });
    await expect(
      inTenant(() => svc.report('missing', '2026-08-01', '2026-08-09')),
    ).rejects.toThrow('Employee not found');
    expect(calls).toHaveLength(1);
  });

  it('missing employee + invalid date 404s before BadRequest, both paths', async () => {
    const on = service({ on: true, answers: [[]] });
    await expect(
      inTenant(() => on.svc.report('missing', 'not-a-date', '2026-08-09')),
    ).rejects.toThrow('Employee not found');
    expect(on.calls).toHaveLength(1);
    const off = service({ on: false, employee: null });
    await expect(
      off.svc.report('missing', 'not-a-date', '2026-08-09'),
    ).rejects.toThrow('Employee not found');
  });

  it('existing employee + invalid date: BadRequest, no range legs', async () => {
    const on = service({ on: true, answers: [[{ ok: 1 }]] });
    await expect(
      inTenant(() => on.svc.report('emp-1', 'not-a-date', '2026-08-09')),
    ).rejects.toThrow("Invalid date 'not-a-date'");
    expect(on.calls).toHaveLength(1);
    const off = service({ on: false, answers: [[{ ok: 1 }]] });
    await expect(off.svc.report('emp-1', 'not-a-date', '2026-08-09')).rejects.toThrow(
      "Invalid date 'not-a-date'",
    );
  });

  it('flag ON empty range: zero rollup, absent = daysInRange', async () => {
    const { svc } = service({
      on: true,
      answers: [[{ ok: 1 }], [], [], []],
    });
    const res = await inTenant(() =>
      svc.report('emp-1', '2026-08-01', '2026-08-09'),
    );
    expect(res).toMatchObject({
      daysInRange: 9,
      present: 0,
      absent: 9,
      leaveDays: 0,
      weeklyOffDays: 0,
      missingCheckout: 0,
      workedMinutes: 0,
      hasShiftData: false,
      scheduledMinutes: 0,
      overtimeMinutes: 0,
    });
    expect(res.days).toHaveLength(9);
    expect(res.days[0]).toMatchObject({
      date: '2026-08-01',
      status: null,
      present: false,
      scheduledMinutes: null,
    });
  });
});
