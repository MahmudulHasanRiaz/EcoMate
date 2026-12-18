import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrAttendanceService } from '../hr-attendance.service';
import {
  HrAttendanceDayStateDrizzleRepository,
  selectHrAttendanceDayState,
} from '../hr-attendance-day-state-drizzle.repository';

/**
 * Packet52-B unit: 'hr-attendance.day-state' selection +
 * SQL shape + getDayState parity. Flag OFF / context-less
 * = Prisma; enabled-but-unwired throws; employee leg
 * selects attendanceMethod only (salary/bank/NID/PII
 * never selected), day/sessions/breaks parent-first with
 * tenant_id = $1 on every table. Real-DB equivalence +
 * isolation is the packet52b golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEY = 'hr-attendance.day-state';
const SETTINGS_KEY = 'hr-attendance.settings-mode';
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
  [SETTINGS_KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: `${KEY},${SETTINGS_KEY}`,
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

const D = (iso: string) => new Date(iso);
const DAY_ROW = {
  tenantId: TENANT,
  id: 'day-1',
  employeeId: 'emp-1',
  date: '2026-08-28',
  status: 'PRESENT',
  attendanceMethod: 'APP',
  workedMinutes: 495,
  breakMinutes: 45,
  scheduledMinutes: 480,
  overtimeMinutes: 15,
  lateMinutes: 0,
  earlyLeaveMinutes: 0,
  outsideShift: false,
  note: null,
  createdAt: D('2026-08-28T03:00:00.000Z'),
  updatedAt: D('2026-08-28T12:00:00.000Z'),
};
const SESSION_ROW = {
  tenantId: TENANT,
  id: 'ses-1',
  dayId: 'day-1',
  source: 'APP',
  deviceId: null,
  checkInAt: D('2026-08-28T03:00:00.000Z'),
  checkOutAt: D('2026-08-28T12:00:00.000Z'),
  createdAt: D('2026-08-28T03:00:00.000Z'),
  updatedAt: D('2026-08-28T12:00:00.000Z'),
};
const BREAK_ROW = {
  tenantId: TENANT,
  id: 'brk-1',
  sessionId: 'ses-1',
  startedAt: D('2026-08-28T07:00:00.000Z'),
  endedAt: D('2026-08-28T07:45:00.000Z'),
  createdAt: D('2026-08-28T07:00:00.000Z'),
  updatedAt: D('2026-08-28T07:45:00.000Z'),
};

interface Scenario {
  employeeMethod: string | null;
  mode: string | null;
  day: typeof DAY_ROW | null;
  sessions: (typeof SESSION_ROW)[];
  breaks: (typeof BREAK_ROW)[];
}
const BASE: Scenario = {
  employeeMethod: 'APP',
  mode: 'APP',
  day: DAY_ROW,
  sessions: [SESSION_ROW],
  breaks: [BREAK_ROW],
};

function makeDatabase(sc: Scenario) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const options: unknown[] = [];
  const database = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: {
        query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          if (sql.includes('FROM "Employee"'))
            return sc.employeeMethod
              ? [{ attendanceMethod: sc.employeeMethod }]
              : [];
          if (sql.includes('FROM "AttendanceSettings"'))
            return sc.mode ? [{ mode: sc.mode }] : [];
          if (sql.includes('FROM "AttendanceDay"'))
            return sc.day ? [sc.day] : [];
          if (sql.includes('FROM "AttendanceSession"')) return sc.sessions;
          if (sql.includes('FROM "AttendanceBreak"')) return sc.breaks;
          throw new Error(`unexpected SQL: ${sql}`);
        },
      });
    },
  };
  return { database, calls, options };
}

const boomPrisma = new Proxy(
  {},
  {
    get: () => {
      throw new Error('Prisma must not be touched on the Drizzle path');
    },
  },
) as never;

function prismaFake(sc: Scenario) {
  const employeeFindFirst = jest.fn(async () =>
    sc.employeeMethod
      ? {
          tenantId: TENANT,
          id: 'emp-1',
          attendanceMethod: sc.employeeMethod,
          salary: '99999.00',
          bankAccountNo: 'secret-acct',
          nidNumber: 'secret-nid',
        }
      : null,
  );
  const settingsFindFirst = jest.fn(async () =>
    sc.mode ? { mode: sc.mode } : null,
  );
  const dayFindFirst = jest.fn(async () =>
    sc.day
      ? {
          ...sc.day,
          date: D('2026-08-28T00:00:00.000Z'),
          sessions: sc.sessions.map((s) => ({
            ...s,
            breaks: sc.breaks.filter((b) => b.sessionId === s.id),
          })),
        }
      : null,
  );
  return {
    prisma: {
      employee: { findFirst: employeeFindFirst },
      attendanceSettings: { findFirst: settingsFindFirst },
      attendanceDay: { findFirst: dayFindFirst },
    },
    employeeFindFirst,
    settingsFindFirst,
    dayFindFirst,
  };
}

const shiftsFake = { resolveFor: jest.fn(async () => null) };

function service(
  prisma: unknown,
  database: unknown,
  on: boolean,
): HrAttendanceService {
  return new HrAttendanceService(
    prisma as never,
    shiftsFake as never,
    database as never,
    flags(on),
  );
}

describe('packet52-B day-state selector', () => {
  it('flag OFF / unwired flags = Prisma (null), even in context', () => {
    const { database } = makeDatabase(BASE);
    const repo = new HrAttendanceDayStateDrizzleRepository(database as never);
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectHrAttendanceDayState(flags(false), repo)).toBeNull();
      expect(selectHrAttendanceDayState(undefined, repo)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { database } = makeDatabase(BASE);
    const repo = new HrAttendanceDayStateDrizzleRepository(database as never);
    expect(selectHrAttendanceDayState(flags(true), repo)).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { database } = makeDatabase(BASE);
    const repo = new HrAttendanceDayStateDrizzleRepository(database as never);
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectHrAttendanceDayState(flags(true), repo)).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() => selectHrAttendanceDayState(flags(true), undefined)).toThrow(
        /hr-attendance\.day-state.*not wired/,
      );
    });
  });
});

describe('packet52-B day-state SQL shape', () => {
  it('employee leg: attendanceMethod only, tenant_id=$1, read-only', async () => {
    const { database, calls, options } = makeDatabase(BASE);
    const repo = new HrAttendanceDayStateDrizzleRepository(database as never);
    await expect(
      repo.employeeAttendanceMethod(TENANT, 'emp-1'),
    ).resolves.toEqual({ attendanceMethod: 'APP' });
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT "attendanceMethod" FROM "Employee"');
    expect(calls[0].sql).toContain('WHERE tenant_id = $1 AND id = $2');
    for (const col of ['salary', 'bankAccountNo', 'nidNumber', 'dateOfBirth'])
      expect(calls[0].sql).not.toContain(col);
    expect(calls[0].params).toEqual([TENANT, 'emp-1']);
  });

  it('missing employee maps null', async () => {
    const { database } = makeDatabase({ ...BASE, employeeMethod: null });
    const repo = new HrAttendanceDayStateDrizzleRepository(database as never);
    await expect(
      repo.employeeAttendanceMethod(TENANT, 'emp-1'),
    ).resolves.toBeNull();
  });

  it('day leg: parent-first day/sessions/breaks, tenant_id=$1 each', async () => {
    const { database, calls, options } = makeDatabase(BASE);
    const repo = new HrAttendanceDayStateDrizzleRepository(database as never);
    const day = await repo.dayState(
      TENANT,
      'emp-1',
      D('2026-08-28T00:00:00.000Z'),
    );
    expect(day?.id).toBe('day-1');
    expect(day?.date).toEqual(D('2026-08-28T00:00:00.000Z'));
    expect(day?.sessions).toHaveLength(1);
    expect(day?.sessions[0].breaks).toHaveLength(1);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(3);
    expect(calls[0].sql).toContain('d.tenant_id = $1 AND d."employeeId" = $2');
    expect(calls[0].sql).toContain('d.date = $3::date');
    expect(calls[0].params).toEqual([TENANT, 'emp-1', '2026-08-28']);
    expect(calls[1].sql).toContain('s.tenant_id = $1 AND s."dayId" = $2');
    expect(calls[1].sql).toContain('ORDER BY s."checkInAt" ASC, s.id ASC');
    expect(calls[1].params).toEqual([TENANT, 'day-1']);
    expect(calls[2].sql).toContain(
      'b.tenant_id = $1 AND b."sessionId" = ANY($2::text[])',
    );
    expect(calls[2].params).toEqual([TENANT, ['ses-1']]);
  });

  it('missing day maps null, no session/break queries', async () => {
    const { database, calls } = makeDatabase({ ...BASE, day: null });
    const repo = new HrAttendanceDayStateDrizzleRepository(database as never);
    await expect(
      repo.dayState(TENANT, 'emp-1', D('2026-08-28T00:00:00.000Z')),
    ).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe('packet52-B getDayState parity', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: D('2026-08-28T06:00:00.000Z') });
    shiftsFake.resolveFor.mockClear();
  });
  afterEach(() => jest.useRealTimers());

  const scenarios: [string, Scenario][] = [
    ['checked_out stored metrics', BASE],
    [
      'checked_out scheduled null -> live metrics',
      { ...BASE, day: { ...DAY_ROW, scheduledMinutes: null } },
    ],
    ['no day', { ...BASE, day: null, sessions: [], breaks: [] }],
    ['day no sessions', { ...BASE, sessions: [], breaks: [] }],
    [
      'working open session',
      {
        ...BASE,
        sessions: [{ ...SESSION_ROW, checkOutAt: null }],
        breaks: [],
      },
    ],
    [
      'on_break open break',
      {
        ...BASE,
        sessions: [{ ...SESSION_ROW, checkOutAt: null }],
        breaks: [{ ...BREAK_ROW, endedAt: null }],
      },
    ],
    ['MACHINE mode gate', { ...BASE, mode: 'MACHINE' }],
    ['NONE employee gate', { ...BASE, employeeMethod: 'NONE' }],
    ['missing settings row', { ...BASE, mode: null }],
  ];

  it.each(scenarios)(
    '%s: Drizzle result equals Prisma result',
    async (_n, sc) => {
      const { prisma, employeeFindFirst, dayFindFirst } = prismaFake(sc);
      const off = service(prisma, undefined, false);
      const a = await inTenant(() => off.getDayState('emp-1', '2026-08-28'));
      expect(employeeFindFirst).toHaveBeenCalledWith({
        where: { id: 'emp-1' },
      });
      expect(dayFindFirst).toHaveBeenCalledWith({
        where: { employeeId: 'emp-1', date: D('2026-08-28T00:00:00.000Z') },
        include: {
          sessions: {
            include: { breaks: true },
            orderBy: { checkInAt: 'asc' },
          },
        },
      });

      const { database } = makeDatabase(sc);
      const on = service(boomPrisma, database, true);
      const b = await inTenant(() => on.getDayState('emp-1', '2026-08-28'));
      expect(b).toEqual(a);
    },
  );

  it('missing employee: identical 404 both paths, no day read', async () => {
    const sc = { ...BASE, employeeMethod: null };
    const { prisma, dayFindFirst } = prismaFake(sc);
    const off = service(prisma, undefined, false);
    await expect(
      inTenant(() => off.getDayState('emp-1', '2026-08-28')),
    ).rejects.toThrow('Employee not found');
    expect(dayFindFirst).not.toHaveBeenCalled();

    const { database, calls } = makeDatabase(sc);
    const on = service(boomPrisma, database, true);
    await expect(
      inTenant(() => on.getDayState('emp-1', '2026-08-28')),
    ).rejects.toThrow('Employee not found');
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('FROM "Employee"');
  });

  it('context-less flag ON stays Prisma', async () => {
    const { prisma, employeeFindFirst } = prismaFake(BASE);
    const svc = service(prisma, undefined, true);
    await expect(svc.getDayState('emp-1', '2026-08-28')).resolves.toMatchObject(
      { state: 'checked_out' },
    );
    expect(employeeFindFirst).toHaveBeenCalledTimes(1);
  });

  it('flag ON in context but unwired throws, Prisma untouched', async () => {
    const { prisma, employeeFindFirst } = prismaFake(BASE);
    const svc = service(prisma, undefined, true);
    await expect(
      inTenant(() => svc.getDayState('emp-1', '2026-08-28')),
    ).rejects.toThrow(/hr-attendance\.day-state.*not wired/);
    expect(employeeFindFirst).not.toHaveBeenCalled();
  });
});
