import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrAttendanceService } from '../hr-attendance.service';

/**
 * Packet48-B unit: 'hr-attendance.history' selector + service
 * dual-path (flag OFF = Prisma, context-less = Prisma,
 * enabled-but-unwired throws, full-row nested parity incl.
 * NULL minutes/note/deviceId + open session/break, explicit
 * tenant_id = $1 on every SQL leg, independently-optional
 * bounds, invalid-date BadRequest before any query on both
 * paths, empty short-circuits).
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const KEY = 'hr-attendance.history';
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

const DAY_LATE = {
  tenantId: TENANT,
  id: 'd2',
  employeeId: 'emp-1',
  date: new Date('2026-08-04T00:00:00.000Z'),
  status: 'PRESENT',
  attendanceMethod: 'MACHINE',
  workedMinutes: null,
  breakMinutes: null,
  scheduledMinutes: 480,
  overtimeMinutes: null,
  lateMinutes: 15,
  earlyLeaveMinutes: 20,
  outsideShift: true,
  note: null,
  createdAt: new Date('2026-08-04T03:15:00.000Z'),
  updatedAt: new Date('2026-08-04T03:15:00.000Z'),
};
const DAY_EARLY = {
  tenantId: TENANT,
  id: 'd1',
  employeeId: 'emp-1',
  date: new Date('2026-08-03T00:00:00.000Z'),
  status: 'LATE',
  attendanceMethod: 'APP',
  workedMinutes: 480,
  breakMinutes: 30,
  scheduledMinutes: 480,
  overtimeMinutes: 30,
  lateMinutes: 10,
  earlyLeaveMinutes: 0,
  outsideShift: false,
  note: 'দেরি হয়েছে',
  createdAt: new Date('2026-08-03T03:10:00.000Z'),
  updatedAt: new Date('2026-08-03T11:00:00.000Z'),
};
const SESSION_OPEN = {
  tenantId: TENANT,
  id: 's3',
  dayId: 'd2',
  source: 'MACHINE',
  deviceId: 'dev-1',
  checkInAt: new Date('2026-08-04T03:15:00.000Z'),
  checkOutAt: null,
  createdAt: new Date('2026-08-04T03:15:00.000Z'),
  updatedAt: new Date('2026-08-04T03:15:00.000Z'),
};
const SESSION_CLOSED = {
  tenantId: TENANT,
  id: 's1',
  dayId: 'd1',
  source: 'APP',
  deviceId: null,
  checkInAt: new Date('2026-08-03T03:10:00.000Z'),
  checkOutAt: new Date('2026-08-03T11:00:00.000Z'),
  createdAt: new Date('2026-08-03T03:10:00.000Z'),
  updatedAt: new Date('2026-08-03T11:00:00.000Z'),
};
const BREAK_OPEN = {
  tenantId: TENANT,
  id: 'b2',
  sessionId: 's3',
  startedAt: new Date('2026-08-04T07:00:00.000Z'),
  endedAt: null,
  createdAt: new Date('2026-08-04T07:00:00.000Z'),
  updatedAt: new Date('2026-08-04T07:00:00.000Z'),
};
const BREAK_CLOSED = {
  tenantId: TENANT,
  id: 'b1',
  sessionId: 's1',
  startedAt: new Date('2026-08-03T07:00:00.000Z'),
  endedAt: new Date('2026-08-03T07:30:00.000Z'),
  createdAt: new Date('2026-08-03T07:00:00.000Z'),
  updatedAt: new Date('2026-08-03T07:30:00.000Z'),
};

// Prisma shape: date DESC, sessions/breaks nested full rows.
const PRISMA_ROWS = [
  { ...DAY_LATE, sessions: [{ ...SESSION_OPEN, breaks: [BREAK_OPEN] }] },
  { ...DAY_EARLY, sessions: [{ ...SESSION_CLOSED, breaks: [BREAK_CLOSED] }] },
];
// SQL legs: days (date ::text), sessions checkInAt ASC, breaks
// startedAt ASC — parent-first assembly must rebuild PRISMA_ROWS.
const DRIZZLE_ANSWERS: unknown[][] = [
  [
    { ...DAY_LATE, date: '2026-08-04' },
    { ...DAY_EARLY, date: '2026-08-03' },
  ],
  [SESSION_CLOSED, SESSION_OPEN],
  [BREAK_CLOSED, BREAK_OPEN],
];

function service(opts: {
  on: boolean;
  answers?: unknown[][];
  wired?: boolean;
}) {
  const dayFindMany = jest
    .fn()
    .mockResolvedValue(structuredClone(PRISMA_ROWS));
  const prisma = { attendanceDay: { findMany: dayFindMany } } as never;
  const { db, calls } = fakeDb(opts.answers ?? []);
  const svc = new HrAttendanceService(
    prisma,
    {} as never,
    opts.wired === false ? undefined : db,
    flags(opts.on),
  );
  return { svc, dayFindMany, calls };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

describe('packet48-B hr-attendance.history', () => {
  it('flag OFF serves Prisma even inside tenant context, exact delegate shape', async () => {
    const { svc, dayFindMany, calls } = service({ on: false });
    const res = await inTenant(() =>
      svc.history('emp-1', '2026-08-01', '2026-08-09'),
    );
    expect(res).toHaveLength(2);
    expect(res[0].missingCheckout).toBe(true);
    expect(res[1].missingCheckout).toBe(false);
    expect(dayFindMany).toHaveBeenCalledTimes(1);
    expect(dayFindMany).toHaveBeenCalledWith({
      where: {
        employeeId: 'emp-1',
        date: {
          gte: new Date('2026-08-01T00:00:00.000Z'),
          lte: new Date('2026-08-09T00:00:00.000Z'),
        },
      },
      orderBy: { date: 'desc' },
      include: { sessions: { include: { breaks: true } } },
    });
    expect(calls).toHaveLength(0);
  });

  it('flag ON without tenant context stays Prisma (pinned)', async () => {
    const { svc, dayFindMany, calls } = service({ on: true });
    const res = await svc.history('emp-1', '2026-08-01', '2026-08-09');
    expect(res).toHaveLength(2);
    expect(dayFindMany).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('enabled but unwired throws, no silent Prisma fallback', async () => {
    const { svc, dayFindMany } = service({ on: true, wired: false });
    await expect(
      inTenant(() => svc.history('emp-1', '2026-08-01', '2026-08-09')),
    ).rejects.toThrow('hr-attendance.history');
    expect(dayFindMany).not.toHaveBeenCalled();
  });

  it('flag ON: one tx, tenant-predicated legs, nested parity, Prisma untouched', async () => {
    const off = service({ on: false });
    const expected = await inTenant(() =>
      off.svc.history('emp-1', '2026-08-01', '2026-08-09'),
    );
    const on = service({ on: true, answers: DRIZZLE_ANSWERS });
    const res = await inTenant(() =>
      on.svc.history('emp-1', '2026-08-01', '2026-08-09'),
    );
    expect(res).toEqual(expected);
    expect(res[0]).toMatchObject({
      id: 'd2',
      workedMinutes: null,
      note: null,
      missingCheckout: true,
    });
    expect(res[0].sessions[0]).toMatchObject({
      id: 's3',
      deviceId: 'dev-1',
      checkOutAt: null,
    });
    expect(res[0].sessions[0].breaks[0]).toMatchObject({
      id: 'b2',
      endedAt: null,
    });
    expect(res[1].note).toBe('দেরি হয়েছে');
    expect(res[1].sessions[0].deviceId).toBeNull();
    expect(on.dayFindMany).not.toHaveBeenCalled();
    expect(on.calls).toHaveLength(3);
    for (const call of on.calls) {
      expect(call.sql).toContain('tenant_id = $1');
      expect(call.params[0]).toBe(TENANT);
    }
    expect(on.calls[0].params).toEqual([
      TENANT,
      'emp-1',
      '2026-08-01',
      '2026-08-09',
    ]);
    expect(on.calls[0].sql).toContain('ORDER BY d.date DESC, d.id DESC');
    expect(on.calls[1].params).toEqual([TENANT, ['d2', 'd1']]);
    expect(on.calls[1].sql).toContain('= ANY($2::text[])');
    expect(on.calls[2].params).toEqual([TENANT, ['s1', 's3']]);
  });

  it('bounds independently optional: unbounded binds NULL, Prisma omits date', async () => {
    const on = service({ on: true, answers: [[]] });
    await expect(inTenant(() => on.svc.history('emp-1'))).resolves.toEqual(
      [],
    );
    expect(on.calls).toHaveLength(1);
    expect(on.calls[0].params).toEqual([TENANT, 'emp-1', null, null]);

    const onFrom = service({ on: true, answers: [[]] });
    await inTenant(() => onFrom.svc.history('emp-1', '2026-08-01'));
    expect(onFrom.calls[0].params).toEqual([
      TENANT,
      'emp-1',
      '2026-08-01',
      null,
    ]);

    const off = service({ on: false });
    await off.svc.history('emp-1');
    expect(off.dayFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { employeeId: 'emp-1' } }),
    );
    const offTo = service({ on: false });
    await offTo.svc.history('emp-1', undefined, '2026-08-09');
    expect(offTo.dayFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          employeeId: 'emp-1',
          date: { lte: new Date('2026-08-09T00:00:00.000Z') },
        },
      }),
    );
  });

  it('invalid date BadRequests before any query, both paths, from first', async () => {
    const on = service({ on: true, answers: DRIZZLE_ANSWERS });
    await expect(
      inTenant(() => on.svc.history('emp-1', 'not-a-date', '2026-08-09')),
    ).rejects.toThrow("Invalid date 'not-a-date'");
    await expect(
      inTenant(() => on.svc.history('emp-1', '2026-08-01', 'also-bad')),
    ).rejects.toThrow("Invalid date 'also-bad'");
    expect(on.calls).toHaveLength(0);
    const off = service({ on: false });
    await expect(off.svc.history('emp-1', 'not-a-date')).rejects.toThrow(
      "Invalid date 'not-a-date'",
    );
    expect(off.dayFindMany).not.toHaveBeenCalled();
  });

  it('flag ON days without sessions: break leg skipped, missingCheckout false', async () => {
    const { svc, calls } = service({
      on: true,
      answers: [[{ ...DAY_EARLY, date: '2026-08-03' }], []],
    });
    const res = await inTenant(() => svc.history('emp-1'));
    expect(res).toHaveLength(1);
    expect(res[0].sessions).toEqual([]);
    expect(res[0].missingCheckout).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it('flag ON unknown employee: [] with one leg (no existence check added)', async () => {
    const { svc, calls } = service({ on: true, answers: [[]] });
    await expect(
      inTenant(() => svc.history('missing', '2026-08-01', '2026-08-09')),
    ).resolves.toEqual([]);
    expect(calls).toHaveLength(1);
  });
});
