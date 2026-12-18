import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrAttendanceService } from '../hr-attendance.service';

/**
 * Packet46-B unit: 'hr-attendance.daily-overview' selector +
 * service dual-path (flag OFF = Prisma, context-less = Prisma,
 * enabled-but-unwired throws, counts/sums/active/onBreak/
 * missingCheckout shaping, explicit tenant_id = $1 on every
 * SQL leg, invalid date identical on both paths).
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const KEY = 'hr-attendance.daily-overview';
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
  const groupBy = jest.fn().mockResolvedValue([
    { status: 'PRESENT', _count: { _all: 5 } },
    { status: 'LATE', _count: { _all: 2 } },
  ]);
  const aggregate = jest.fn().mockResolvedValue({
    _sum: {
      overtimeMinutes: 135,
      lateMinutes: 25,
      workedMinutes: 480,
      breakMinutes: 60,
    },
  });
  const sessionFindMany = jest
    .fn()
    .mockResolvedValue([{ breaks: [{ id: 'b1' }] }, { breaks: [] }]);
  const sessionCount = jest.fn().mockResolvedValue(3);
  const prisma = {
    attendanceDay: { groupBy, aggregate },
    attendanceSession: { findMany: sessionFindMany, count: sessionCount },
  } as never;
  const { db, calls } = fakeDb(opts.answers ?? []);
  const svc = new HrAttendanceService(
    prisma,
    {} as never,
    opts.wired === false ? undefined : db,
    flags(opts.on),
  );
  return { svc, groupBy, aggregate, sessionFindMany, sessionCount, calls };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

const EXPECTED = {
  date: new Date('2026-08-28T00:00:00.000Z'),
  total: 7,
  counts: {
    PRESENT: 5,
    ABSENT: 0,
    LATE: 2,
    HALF_DAY: 0,
    ON_LEAVE: 0,
    WEEKLY_OFF: 0,
  },
  currentlyWorking: 1,
  onBreak: 1,
  missingCheckout: 3,
  workedMinutes: 480,
  breakMinutes: 60,
  overtimeMinutes: 135,
  lateMinutes: 25,
};

describe('packet46-B hr-attendance.daily-overview', () => {
  it('flag OFF serves Prisma even inside tenant context', async () => {
    const { svc, groupBy, calls } = service({ on: false });
    await expect(
      inTenant(() => svc.dailyOverview('2026-08-28')),
    ).resolves.toEqual(EXPECTED);
    expect(groupBy).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('flag ON without tenant context stays Prisma (pinned)', async () => {
    const { svc, groupBy, calls } = service({ on: true });
    await expect(svc.dailyOverview('2026-08-28')).resolves.toEqual(EXPECTED);
    expect(groupBy).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('enabled but unwired throws, no silent Prisma fallback', async () => {
    const { svc, groupBy } = service({ on: true, wired: false });
    await expect(
      inTenant(() => svc.dailyOverview('2026-08-28')),
    ).rejects.toThrow('hr-attendance.daily-overview');
    expect(groupBy).not.toHaveBeenCalled();
  });

  it('flag ON: one tx, tenant-predicated legs, shaping, Prisma untouched', async () => {
    const { svc, groupBy, aggregate, sessionFindMany, calls } = service({
      on: true,
      answers: [
        [
          { status: 'PRESENT', n: '5' },
          { status: 'LATE', n: '2' },
        ],
        [
          {
            workedMinutes: '480',
            breakMinutes: '60',
            overtimeMinutes: '135',
            lateMinutes: '25',
          },
        ],
        [{ active: '2', onBreak: '1' }],
        [{ n: '3' }],
      ],
    });
    await expect(
      inTenant(() => svc.dailyOverview('2026-08-28')),
    ).resolves.toEqual(EXPECTED);
    expect(groupBy).not.toHaveBeenCalled();
    expect(aggregate).not.toHaveBeenCalled();
    expect(sessionFindMany).not.toHaveBeenCalled();
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.sql).toContain('tenant_id = $1');
      expect(call.params[0]).toBe(TENANT);
    }
    expect(calls[0].params).toEqual([TENANT, '2026-08-28']);
    expect(calls[0].sql).toContain('GROUP BY d.status');
    expect(calls[2].sql).toContain('"checkOutAt" IS NULL');
    expect(calls[2].sql).toContain('"endedAt" IS NULL');
    // Previous-day leg binds date-1.
    expect(calls[3].params).toEqual([TENANT, '2026-08-27']);
  });

  it('flag ON empty day: zero-filled counts and sums', async () => {
    const { svc } = service({
      on: true,
      answers: [
        [],
        [
          {
            workedMinutes: '0',
            breakMinutes: '0',
            overtimeMinutes: '0',
            lateMinutes: '0',
          },
        ],
        [{ active: '0', onBreak: '0' }],
        [{ n: '0' }],
      ],
    });
    await expect(
      inTenant(() => svc.dailyOverview('2026-08-28')),
    ).resolves.toEqual({
      date: new Date('2026-08-28T00:00:00.000Z'),
      total: 0,
      counts: {
        PRESENT: 0,
        ABSENT: 0,
        LATE: 0,
        HALF_DAY: 0,
        ON_LEAVE: 0,
        WEEKLY_OFF: 0,
      },
      currentlyWorking: 0,
      onBreak: 0,
      missingCheckout: 0,
      workedMinutes: 0,
      breakMinutes: 0,
      overtimeMinutes: 0,
      lateMinutes: 0,
    });
  });

  it('invalid date throws identically on both paths, no SQL', async () => {
    const on = service({ on: true });
    await expect(
      inTenant(() => on.svc.dailyOverview('not-a-date')),
    ).rejects.toThrow("Invalid date 'not-a-date'");
    expect(on.calls).toHaveLength(0);
    const off = service({ on: false });
    await expect(off.svc.dailyOverview('not-a-date')).rejects.toThrow(
      "Invalid date 'not-a-date'",
    );
  });
});
