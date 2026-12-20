jest.mock('../../prisma/prisma.module', () => {
  const { Global, Module } = require('@nestjs/common');
  const { PrismaService } = require('../../prisma/prisma.service');

  @Global()
  @Module({
    providers: [
      {
        provide: PrismaService,
        useFactory: () => (globalThis as any).__hrAttendancePrismaStub,
      },
    ],
    exports: [PrismaService],
  })
  class PrismaModule {}
  return { PrismaModule };
});

import { ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HrAttendanceModule } from '../hr-attendance.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrAttendanceService } from '../hr-attendance.service';
import {
  mapAttendanceAdjustmentRow,
  mapAttendanceDayRow,
} from '../hr-attendance-drizzle.repository';

/**
 * Dual-path read tests (packet8 batch C, hr-leave pattern).
 * Selection goes through the closure-flag system only
 * ('hr-attendance.reads'); these tests build a real
 * ClosureFlagsService from env objects so the matrix below is
 * the production selection logic, not a stub.
 *
 * Scope under test: ONLY findAll/listAdjustments flip. Writes +
 * internal checks stay on Prisma even with the closure
 * enabled — asserted below; dailyOverview (packet46-B),
 * report (packet47-B), history (packet48-B), getSettings
 * (packet51-B) and getDayState (packet52-B) likewise stay
 * Prisma because their own closures are not enabled here. The
 * employee name attach (loadProfileDisplays via Prisma) and
 * missingCheckout derivation run on both paths.
 *
 * 'hr-attendance.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key; there is
 * deliberately no real-shipped-registry test. Fakes only for
 * Prisma/DatabaseService: these prove flag selection,
 * SQL/parameter shape and row shape logic — they are NOT
 * golden/equivalence proof against a real DB (DEC-22), which
 * must pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawDayRow = {
  tenantId: TENANT_ID,
  id: 'day-1',
  employeeId: 'emp-1',
  date: '2026-12-16',
  status: 'LATE',
  attendanceMethod: 'APP',
  workedMinutes: 480,
  breakMinutes: 30,
  scheduledMinutes: 540,
  overtimeMinutes: 0,
  lateMinutes: 15,
  earlyLeaveMinutes: null,
  outsideShift: false,
  note: null,
  createdAt: new Date('2026-12-16T03:00:00.000Z'),
  updatedAt: new Date('2026-12-16T12:00:00.000Z'),
  employee__employeeId: 'EMP-001',
  employee__status: 'active',
  department__name: 'Operations',
  designation__name: null,
  employee__betterAuthUserId: 'user-1',
};

const rawSessionRow = {
  tenantId: TENANT_ID,
  id: 'sess-1',
  dayId: 'day-1',
  source: 'APP',
  deviceId: null,
  checkInAt: new Date('2026-12-16T03:15:00.000Z'),
  checkOutAt: null,
  createdAt: new Date('2026-12-16T03:15:00.000Z'),
  updatedAt: new Date('2026-12-16T03:15:00.000Z'),
};

const rawBreakRow = {
  tenantId: TENANT_ID,
  id: 'brk-1',
  sessionId: 'sess-1',
  startedAt: new Date('2026-12-16T07:00:00.000Z'),
  endedAt: new Date('2026-12-16T07:30:00.000Z'),
  createdAt: new Date('2026-12-16T07:00:00.000Z'),
  updatedAt: new Date('2026-12-16T07:30:00.000Z'),
};

const mappedDay = {
  tenantId: TENANT_ID,
  id: 'day-1',
  employeeId: 'emp-1',
  date: new Date('2026-12-16T00:00:00.000Z'),
  status: 'LATE',
  attendanceMethod: 'APP',
  workedMinutes: 480,
  breakMinutes: 30,
  scheduledMinutes: 540,
  overtimeMinutes: 0,
  lateMinutes: 15,
  earlyLeaveMinutes: null,
  outsideShift: false,
  note: null,
  createdAt: rawDayRow.createdAt,
  updatedAt: rawDayRow.updatedAt,
  employee: {
    employeeId: 'EMP-001',
    status: 'active',
    department: { name: 'Operations' },
    designation: null,
    betterAuthUserId: 'user-1',
  },
  sessions: [{ ...rawSessionRow, breaks: [rawBreakRow] }],
  _count: { sessions: 1 },
};

const rawAdjustmentRow = {
  tenantId: TENANT_ID,
  id: 'adj-1',
  employeeId: 'emp-1',
  dayId: 'day-1',
  field: 'status',
  originalValue: 'PRESENT',
  correctedValue: 'LATE',
  reason: 'manual fix',
  adjustedById: 'user-9',
  adjustedAt: new Date('2026-12-16T13:00:00.000Z'),
  createdAt: new Date('2026-12-16T13:00:00.000Z'),
  employee__employeeId: 'EMP-001',
  employee__betterAuthUserId: 'user-1',
};

const mappedAdjustment = {
  tenantId: TENANT_ID,
  id: 'adj-1',
  employeeId: 'emp-1',
  dayId: 'day-1',
  field: 'status',
  originalValue: 'PRESENT',
  correctedValue: 'LATE',
  reason: 'manual fix',
  adjustedById: 'user-9',
  adjustedAt: rawAdjustmentRow.adjustedAt,
  createdAt: rawAdjustmentRow.createdAt,
  employee: { employeeId: 'EMP-001', betterAuthUserId: 'user-1' },
};

function makePrisma() {
  return {
    attendanceDay: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'prisma-day',
          employee: { employeeId: 'EMP-001', betterAuthUserId: 'user-1' },
          sessions: [],
          _count: { sessions: 0 },
        },
      ]),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(41),
      groupBy: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({
        _sum: {
          overtimeMinutes: null,
          lateMinutes: null,
          workedMinutes: null,
          breakMinutes: null,
        },
      }),
    },
    attendanceSession: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    attendanceAdjustment: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'prisma-adj',
          employee: { employeeId: 'EMP-001', betterAuthUserId: 'user-1' },
        },
      ]),
      count: jest.fn().mockResolvedValue(7),
    },
    attendanceSettings: {
      findFirst: jest.fn().mockResolvedValue({ mode: 'APP' }),
    },
    employee: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'emp-1', status: 'active', attendanceMethod: 'APP' }),
    },
    leaveRequest: { findMany: jest.fn().mockResolvedValue([]) },
    weeklyOff: { findMany: jest.fn().mockResolvedValue([]) },
    userProfile: {
      findMany: jest.fn().mockResolvedValue([
        {
          betterAuthUserId: 'user-1',
          firstName: 'Test',
          lastName: 'User',
          email: 'a@b.com',
        },
      ]),
    },
  };
}

function makeShifts() {
  return {
    resolveFor: jest.fn().mockResolvedValue(null),
  };
}

function makeDatabase(responses: Record<string, unknown>[][] = [[rawDayRow]]) {
  const queue = [...responses];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const REGISTERED = {
  // Packet46-B key registered here (not enabled) so the
  // dailyOverview-stays-Prisma assertion exercises selection
  // instead of UnknownClosureError; shipped registry entry is
  // coordinator-owned at integration.
  'hr-attendance.daily-overview': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // Packet47-B/48-B keys, same reason: report/history stay
  // Prisma here because their own closures are not enabled.
  'hr-attendance.report': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'hr-attendance.history': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // Packet51-B key, same reason: getSettings stays Prisma
  // here because its own closure is not enabled.
  'hr-attendance.settings-mode': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // Packet52-B key, same reason: getDayState stays Prisma
  // here because its own closure is not enabled.
  'hr-attendance.day-state': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'hr-attendance.reads': {
    owner: 'drizzle-migration',
    description:
      'HR attendance module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the hr-attendance Prisma read path at L3.',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'hr-attendance.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): HrAttendanceService {
  return new HrAttendanceService(
    prisma as never,
    makeShifts() as never,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('Row mapping (exact Prisma shape, no widening)', () => {
  it('mapAttendanceDayRow: DATE text -> UTC-midnight Date, key order, nulls', () => {
    const mapped = mapAttendanceDayRow({ ...rawDayRow });
    expect(mapped).toEqual({ ...mappedDay, sessions: [], _count: { sessions: 0 } });
    expect(Object.keys(mapped)).toEqual([
      'tenantId', 'id', 'employeeId', 'date', 'status', 'attendanceMethod',
      'workedMinutes', 'breakMinutes', 'scheduledMinutes', 'overtimeMinutes',
      'lateMinutes', 'earlyLeaveMinutes', 'outsideShift', 'note',
      'createdAt', 'updatedAt', 'employee', 'sessions', '_count',
    ]);
    expect(Object.keys(mapped.employee!)).toEqual([
      'employeeId', 'status', 'department', 'designation', 'betterAuthUserId',
    ]);
    // Cross-tenant FK corner: tenant-predicated LEFT JOIN miss -> null.
    const nulled = mapAttendanceDayRow({
      ...rawDayRow,
      employee__employeeId: null,
      department__name: null,
    });
    expect(nulled.employee).toBeNull();
  });

  it('mapAttendanceAdjustmentRow: scalars then employee, key order', () => {
    const mapped = mapAttendanceAdjustmentRow({ ...rawAdjustmentRow });
    expect(mapped).toEqual(mappedAdjustment);
    expect(Object.keys(mapped)).toEqual([
      'tenantId', 'id', 'employeeId', 'dayId', 'field', 'originalValue',
      'correctedValue', 'reason', 'adjustedById', 'adjustedAt', 'createdAt',
      'employee',
    ]);
    expect(
      mapAttendanceAdjustmentRow({ ...rawAdjustmentRow, employee__employeeId: null })
        .employee,
    ).toBeNull();
  });
});

describe('HrAttendanceService closure-flag read selection', () => {
  it('default off: lists stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    const result = await service.findAll(
      {
        from: '2026-12-01',
        to: '2026-12-16',
        employeeId: 'emp-1',
        status: 'LATE',
        departmentId: 'dept-1',
      },
      2,
      20,
    );
    expect(prisma.attendanceDay.findMany).toHaveBeenCalledWith({
      where: {
        employeeId: 'emp-1',
        status: 'LATE',
        date: {
          gte: new Date('2026-12-01T00:00:00.000Z'),
          lte: new Date('2026-12-16T00:00:00.000Z'),
        },
        employee: { departmentId: 'dept-1' },
      },
      skip: 20,
      take: 20,
      orderBy: { date: 'desc' },
      include: {
        employee: {
          select: {
            employeeId: true,
            status: true,
            department: { select: { name: true } },
            designation: { select: { name: true } },
            betterAuthUserId: true,
          },
        },
        sessions: { include: { breaks: true } },
        _count: { select: { sessions: true } },
      },
    });
    expect(result.meta).toEqual({ total: 41, page: 2, perPage: 20, totalPages: 3 });
    expect(result.data[0].employee.betterAuthUser).toEqual({ name: 'Test User' });
    expect(result.data[0].missingCheckout).toBe(false);

    const adj = await service.listAdjustments('emp-1', 1, 20);
    expect(prisma.attendanceAdjustment.findMany).toHaveBeenCalledWith({
      where: { employeeId: 'emp-1' },
      skip: 0,
      take: 20,
      orderBy: { adjustedAt: 'desc' },
      include: {
        employee: { select: { employeeId: true, betterAuthUserId: true } },
      },
    });
    expect(adj.meta).toEqual({ total: 7, page: 1, perPage: 20, totalPages: 1 });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags/database unwired: Prisma path, single-date bounds + clamping unchanged', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma);
    const result = await service.findAll({ date: '2026-12-16' }, 0, 500);
    expect(result.meta).toMatchObject({ page: 1, perPage: 100 });
    expect(prisma.attendanceDay.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          date: {
            gte: new Date('2026-12-16T00:00:00.000Z'),
            lt: new Date('2026-12-17T00:00:00.000Z'),
          },
        },
        skip: 0,
        take: 100,
      }),
    );
    await expect(service.findAll({ date: '16-12-2026' })).rejects.toThrow(
      /Invalid date/,
    );
  });

  it('master off: list entry and override alone never enable Drizzle', async () => {
    for (const env of [
      { DRIZZLE_CLOSURES: 'hr-attendance.reads' },
      { DRIZZLE_CLOSURE_HR_ATTENDANCE_READS: 'true' },
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const service = makeService(prisma, database, makeFlags(env));
      await expect(inTenant(() => service.listAdjustments())).resolves.toMatchObject({
        meta: { total: 7 },
      });
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('list enable: findAll tenant-scoped pure SQL + parent-first sessions/breaks, exact data/meta', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawDayRow],
      [rawSessionRow],
      [rawBreakRow],
      [{ total: '41' }],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() =>
      service.findAll(
        {
          from: '2026-12-01',
          to: '2026-12-16',
          employeeId: 'emp-1',
          status: 'LATE',
          departmentId: 'dept-1',
        },
        2,
        20,
      ),
    );

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(4);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "AttendanceDay" d');
    expect(sql).toContain('d.tenant_id AS "tenantId"');
    expect(sql).toContain('d.date::text AS date');
    expect(sql).toContain(`(d."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(
      'LEFT JOIN "Employee" e ON e.id = d."employeeId" AND e.tenant_id = $1',
    );
    expect(sql).toContain(
      'LEFT JOIN "Department" dep ON dep.id = e."departmentId" AND dep.tenant_id = $1',
    );
    expect(sql).toContain(
      'LEFT JOIN "Designation" des ON des.id = e."designationId" AND des.tenant_id = $1',
    );
    expect(sql).toContain(
      'WHERE d.tenant_id = $1 AND d."employeeId" = $2 ' +
        'AND d.status = $3::"AttendanceStatus" AND d.date >= $4::date ' +
        'AND d.date <= $5::date AND EXISTS (SELECT 1 FROM "Employee" e2 ' +
        'WHERE e2.id = d."employeeId" AND e2.tenant_id = $1 ' +
        'AND e2."departmentId" = $6)',
    );
    expect(sql).toContain('ORDER BY d.date DESC, d.id DESC');
    expect(sql).toContain('LIMIT $7 OFFSET $8');
    expect(sql).not.toContain('LATE');
    expect(params).toEqual([
      TENANT_ID, 'emp-1', 'LATE', '2026-12-01', '2026-12-16', 'dept-1', 20, 20,
    ]);

    const [sessionSql, sessionParams] = query.mock.calls[1];
    expect(sessionSql).toContain('FROM "AttendanceSession" s');
    expect(sessionSql).toContain(
      'WHERE s.tenant_id = $1 AND s."dayId" = ANY($2::text[])',
    );
    expect(sessionSql).toContain('ORDER BY s."checkInAt" ASC, s.id ASC');
    expect(sessionParams).toEqual([TENANT_ID, ['day-1']]);

    const [breakSql, breakParams] = query.mock.calls[2];
    expect(breakSql).toContain('FROM "AttendanceBreak" b');
    expect(breakSql).toContain(
      'WHERE b.tenant_id = $1 AND b."sessionId" = ANY($2::text[])',
    );
    expect(breakParams).toEqual([TENANT_ID, ['sess-1']]);

    const [countSql, countParams] = query.mock.calls[3];
    expect(countSql).toContain(
      'SELECT count(*)::text AS total FROM "AttendanceDay" d',
    );
    expect(countSql).not.toContain('LEFT JOIN');
    expect(countParams).toEqual([
      TENANT_ID, 'emp-1', 'LATE', '2026-12-01', '2026-12-16', 'dept-1',
    ]);

    expect(result.meta).toEqual({ total: 41, page: 2, perPage: 20, totalPages: 3 });
    expect(result.data).toEqual([
      {
        ...mappedDay,
        employee: {
          ...mappedDay.employee,
          betterAuthUser: { name: 'Test User' },
        },
        missingCheckout: true,
      },
    ]);
    expect(prisma.attendanceDay.findMany).not.toHaveBeenCalled();
    expect(prisma.attendanceDay.count).not.toHaveBeenCalled();
    // Name attach still Prisma on the Drizzle path (both-paths rule).
    expect(prisma.userProfile.findMany).toHaveBeenCalledTimes(1);
  });

  it('list enable: single-date bounds, no-filter numbering, empty page skips nested loads', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[], [{ total: '0' }]]);
    const service = makeService(prisma, database, listEnabledFlags());

    const empty = await inTenant(() =>
      service.findAll({ date: '2026-12-16' }, 0, 500),
    );
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0]).toContain(
      'WHERE d.tenant_id = $1 AND d.date >= $2::date AND d.date < $3::date ORDER',
    );
    expect(query.mock.calls[0][1]).toEqual([
      TENANT_ID, '2026-12-16', '2026-12-17', 100, 0,
    ]);
    expect(empty).toEqual({
      data: [],
      meta: { total: 0, page: 1, perPage: 100, totalPages: 0 },
    });

    // from/to take precedence over date, exactly as the Prisma builder;
    // falsy filters are omitted.
    const { database: db2, query: q2 } = makeDatabase([[], [{ total: '0' }]]);
    const service2 = makeService(prisma, db2, listEnabledFlags());
    await inTenant(() =>
      service2.findAll(
        { date: '2026-12-16', from: '2026-12-01', employeeId: '', status: '' },
        1,
        20,
      ),
    );
    expect(q2.mock.calls[0][0]).toContain(
      'WHERE d.tenant_id = $1 AND d.date >= $2::date ORDER',
    );
    expect(q2.mock.calls[0][1]).toEqual([TENANT_ID, '2026-12-01', 20, 0]);

    // Invalid date throws before any query, identical to Prisma path.
    await expect(
      inTenant(() => service.findAll({ date: 'nope' })),
    ).rejects.toThrow(/Invalid date/);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('list enable: listAdjustments join + filter + pagination, exact data/meta', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawAdjustmentRow],
      [{ total: '7' }],
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.listAdjustments('emp-1', 1, 20));

    expect(withTenant).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "AttendanceAdjustment" a');
    expect(sql).toContain('a.tenant_id AS "tenantId"');
    expect(sql).toContain(`(a."adjustedAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(
      'LEFT JOIN "Employee" e ON e.id = a."employeeId" AND e.tenant_id = $1',
    );
    expect(sql).toContain('WHERE a.tenant_id = $1 AND a."employeeId" = $2');
    expect(sql).toContain('ORDER BY a."adjustedAt" DESC, a.id DESC');
    expect(sql).toContain('LIMIT $3 OFFSET $4');
    expect(params).toEqual([TENANT_ID, 'emp-1', 20, 0]);
    expect(query.mock.calls[1][0]).toContain(
      'SELECT count(*)::text AS total FROM "AttendanceAdjustment" a',
    );
    expect(query.mock.calls[1][1]).toEqual([TENANT_ID, 'emp-1']);
    expect(result.meta).toEqual({ total: 7, page: 1, perPage: 20, totalPages: 1 });
    expect(result.data).toEqual([
      {
        ...mappedAdjustment,
        employee: {
          ...mappedAdjustment.employee,
          betterAuthUser: { name: 'Test User' },
        },
      },
    ]);
    expect(prisma.attendanceAdjustment.findMany).not.toHaveBeenCalled();
    expect(prisma.attendanceAdjustment.count).not.toHaveBeenCalled();
  });

  it('override false beats list entry; cohort mismatch/no-context stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[rawAdjustmentRow], [{ total: '7' }]]);

    const rolledBack = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'hr-attendance.reads',
        DRIZZLE_CLOSURE_HR_ATTENDANCE_READS: 'false',
      }),
    );
    await expect(inTenant(() => rolledBack.listAdjustments())).resolves.toMatchObject({
      meta: { total: 7 },
    });

    const cohort = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'hr-attendance.reads',
        DRIZZLE_CLOSURE_HR_ATTENDANCE_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(inTenant(() => cohort.listAdjustments())).resolves.toMatchObject({
      meta: { total: 7 },
    });
    await expect(cohort.listAdjustments()).resolves.toMatchObject({
      meta: { total: 7 },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into HrAttendanceModule/,
    );
    await expect(inTenant(() => service.listAdjustments())).rejects.toThrow(
      /not wired into HrAttendanceModule/,
    );
    expect(prisma.attendanceDay.findMany).not.toHaveBeenCalled();
    expect(prisma.attendanceAdjustment.findMany).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces; no tenant context fails before any query', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());
    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.listAdjustments())).rejects.toBe(boom);
    expect(prisma.attendanceDay.findMany).not.toHaveBeenCalled();

    const { database: db2, withTenant } = makeDatabase();
    const service2 = makeService(prisma, db2, listEnabledFlags());
    const err = await service2.listAdjustments().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: settings/day-state/history/overview/report stay on Prisma (overview own closure not enabled)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.getSettings())).resolves.toEqual({
      mode: 'APP',
    });
    expect(prisma.attendanceSettings.findFirst).toHaveBeenCalled();

    prisma.attendanceDay.findFirst.mockResolvedValue(null);
    await expect(
      inTenant(() => service.getDayState('emp-1', '2026-12-16')),
    ).resolves.toMatchObject({ state: 'none', appAllowed: true });
    expect(prisma.attendanceDay.findFirst).toHaveBeenCalled();

    prisma.attendanceDay.findMany.mockResolvedValue([]);
    await expect(
      inTenant(() => service.history('emp-1', '2026-12-01', '2026-12-16')),
    ).resolves.toEqual([]);
    expect(prisma.attendanceDay.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { date: 'desc' } }),
    );

    await expect(
      inTenant(() => service.dailyOverview('2026-12-16')),
    ).resolves.toMatchObject({ total: 0, currentlyWorking: 0 });
    expect(prisma.attendanceDay.groupBy).toHaveBeenCalled();
    expect(prisma.attendanceDay.aggregate).toHaveBeenCalled();

    await expect(
      inTenant(() => service.report('emp-1', '2026-12-01', '2026-12-16')),
    ).resolves.toMatchObject({ daysInRange: 16, present: 0 });
    expect(prisma.leaveRequest.findMany).toHaveBeenCalled();
    expect(prisma.weeklyOff.findMany).toHaveBeenCalled();

    expect(withTenant).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
      delete (globalThis as any).__hrAttendancePrismaStub;
    });

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_HR_ATTENDANCE_READS;
      const prisma = makePrisma();
      (globalThis as any).__hrAttendancePrismaStub = prisma;
      // Flags overridden with the injected registry:
      // 'hr-attendance.reads' is not in the shipped registry until
      // the integration packet.
      const moduleRef = await Test.createTestingModule({
        imports: [HrAttendanceModule],
      })
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(makeFlags({}))
        .compile();
      try {
        const service = moduleRef.get(HrAttendanceService);
        await expect(service.listAdjustments()).resolves.toMatchObject({
          meta: { total: 7 },
        });
        expect(prisma.attendanceAdjustment.findMany).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      (globalThis as any).__hrAttendancePrismaStub = prisma;
      const { database, withTenant } = makeDatabase([
        [rawAdjustmentRow],
        [{ total: '7' }],
      ]);
      const moduleRef = await Test.createTestingModule({
        imports: [HrAttendanceModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(HrAttendanceService);
        await expect(
          inTenant(() => service.listAdjustments('emp-1')),
        ).resolves.toMatchObject({ meta: { total: 7 } });
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.attendanceAdjustment.findMany).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
