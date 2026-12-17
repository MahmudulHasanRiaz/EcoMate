import {
  BadRequestException, ConflictException, NotFoundException,
} from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { HrAttendanceService } from '../hr-attendance.service';

/**
 * Dual-path write tests (packet18c, 'hr-attendance.writes'):
 * createDay/closeSession/adjust. runDayTx state machine PINNED.
 * Golden: packet18c (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'hr-attendance.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'hr-attendance.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const dayRow = {
  tenantId: TENANT_ID, id: 'day-1', employeeId: 'emp-1',
  date: '2026-12-17', status: 'ABSENT', attendanceMethod: 'APP',
  workedMinutes: null, breakMinutes: null, scheduledMinutes: null,
  overtimeMinutes: null, lateMinutes: null, earlyLeaveMinutes: null,
  outsideShift: false, note: null,
  createdAt: new Date('2026-12-17T10:00:00Z'),
  updatedAt: new Date('2026-12-17T10:00:00Z'),
};
const adjustmentRow = {
  tenantId: TENANT_ID, id: 'adj-1', employeeId: 'emp-1', dayId: 'day-1',
  field: 'status', originalValue: 'PRESENT', correctedValue: 'ABSENT',
  reason: 'sick', adjustedById: 'hr-1',
  adjustedAt: new Date('2026-12-17T10:00:00Z'),
  createdAt: new Date('2026-12-17T10:00:00Z'),
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv, registry: REGISTRY as never,
    auditLog: () => {}, warnLog: () => {},
  });
}
const enabled = () => makeFlags({
  DRIZZLE_DATABASE_ENABLED: 'true',
  DRIZZLE_CLOSURES: 'hr-attendance.writes',
});
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params }); return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  const day = { ...dayRow, date: new Date('2026-12-17T00:00:00Z'), sessions: [] };
  return {
    employee: {
      findFirst: jest.fn().mockResolvedValue(
        { id: 'emp-1', status: 'active', attendanceMethod: 'APP' }),
    },
    attendanceDay: {
      findFirst: jest.fn().mockResolvedValueOnce(null).mockResolvedValue(day),
      create: jest.fn().mockResolvedValue(day),
      update: jest.fn().mockResolvedValue(day),
    },
    attendanceAdjustment: {
      create: jest.fn().mockResolvedValue(adjustmentRow),
    },
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        attendanceDay: {
          create: jest.fn().mockResolvedValue(day),
          findFirst: jest.fn().mockResolvedValue(day),
          update: jest.fn().mockResolvedValue(day),
        },
        attendanceAdjustment: {
          create: jest.fn().mockResolvedValue(adjustmentRow),
        },
        attendanceSession: { update: jest.fn().mockResolvedValue({}) },
      })),
  };
}
function makeService(prisma: unknown, database: unknown, flags: ClosureFlagsService) {
  return new HrAttendanceService(
    prisma as never, {} as never, database as never, flags,
  );
}
const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const employeeLeg: Handler = (text) =>
  text.includes('FROM "Employee" AS e')
    ? [{ id: 'emp-1', status: 'active', attendanceMethod: 'APP' }]
    : [];

describe('hr-attendance.writes closure', () => {
  it('default off: createDay/adjust stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(employeeLeg);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(async () => {
      await svc.createDay({
        employeeId: 'emp-1', date: '2026-12-17',
        status: 'ABSENT', reason: 'sick',
      }, 'hr-1');
      await svc.adjust('emp-1', {
        field: 'status', correctedValue: 'ABSENT',
        reason: 'sick', dayId: 'day-1',
      }, 'hr-1');
    });
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled createDay: employee leg + conflict check + day/adjustment inserts', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase((text, params) =>
      text.includes('FROM "Employee" AS e')
        ? employeeLeg(text, params)
        : text.startsWith('SELECT d.id') ? []
          : text.includes('INSERT INTO "AttendanceDay"') ? [dayRow]
            : [{ id: 'adj-1' }]);
    const svc = makeService(prisma, database, enabled());
    const out = await inTenant(() => svc.createDay({
      employeeId: 'emp-1', date: '2026-12-17',
      status: 'ABSENT', reason: 'sick',
    }, 'hr-1'));
    expect(out).toMatchObject({ id: 'day-1', status: 'ABSENT' });
    expect(out.date).toEqual(new Date('2026-12-17T00:00:00Z'));
    const inserts = calls.filter((c) => c.text.startsWith('INSERT'));
    expect(inserts).toHaveLength(2);
    expect(inserts[0].params?.[0]).toBe(TENANT_ID);
    expect(inserts[0].params).toContain('2026-12-17');
    expect(inserts[1].text).toContain('INSERT INTO "AttendanceAdjustment" AS a');
    expect(options).toContainEqual({ accessMode: 'read-write', operationClass: 'write' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('enabled createDay duplicate -> Conflict, no INSERT; missing employee -> 404', async () => {
    const dup = makeDatabase((text, params) =>
      text.includes('FROM "Employee" AS e')
        ? employeeLeg(text, params) : [{ id: 'day-1' }]);
    const svc = makeService(makePrisma(), dup.database, enabled());
    await expect(inTenant(() => svc.createDay({
      employeeId: 'emp-1', date: '2026-12-17',
      status: 'ABSENT', reason: 'sick',
    }))).rejects.toBeInstanceOf(ConflictException);
    expect(dup.calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
    const missing = makeDatabase(() => []);
    const svc2 = makeService(makePrisma(), missing.database, enabled());
    await expect(inTenant(() => svc2.createDay({
      employeeId: 'nope', date: '2026-12-17',
      status: 'ABSENT', reason: 'sick',
    }))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('enabled closeSession: open session checkout + audit + minutes update', async () => {
    const sessionRow = {
      tenantId: TENANT_ID, id: 'sess-1', dayId: 'day-1', source: 'APP',
      deviceId: null, checkInAt: new Date(Date.now() - 3600_000),
      checkOutAt: null,
      createdAt: new Date(), updatedAt: new Date(),
    };
    const { database, calls } = makeDatabase((text) =>
      text.includes('FROM "AttendanceDay" AS d') ? [dayRow]
        : text.includes('FROM "AttendanceSession" AS s') ? [sessionRow]
          : text.includes('FROM "AttendanceBreak" AS b') ? []
            : [{ id: 'x' }]);
    const svc = makeService(makePrisma(), database, enabled());
    const out = await inTenant(() =>
      svc.closeSession({ dayId: 'day-1', reason: 'forgot' }, 'hr-1'));
    expect(out).toMatchObject({ dayId: 'day-1', sessionCount: 1 });
    const dayUpdate = calls.find((c) =>
      c.text.startsWith('UPDATE "AttendanceDay"'));
    expect(dayUpdate?.params?.[0]).toBe(TENANT_ID);
    expect(dayUpdate?.params?.[2]).toBeGreaterThanOrEqual(59);
    expect(calls.some((c) =>
      c.text.includes('INSERT INTO "AttendanceAdjustment"'))).toBe(true);

    const closed = makeDatabase((text) =>
      text.includes('FROM "AttendanceDay" AS d') ? [dayRow]
        : text.includes('FROM "AttendanceSession" AS s')
          ? [{ ...sessionRow, checkOutAt: new Date() }]
          : []);
    const svc2 = makeService(makePrisma(), closed.database, enabled());
    await expect(inTenant(() =>
      svc2.closeSession({ dayId: 'day-1', reason: 'x' })))
      .rejects.toThrow('No open session');
  });

  it('enabled adjust day/session/break: whitelist UPDATE + audit insert', async () => {
    const { database, calls } = makeDatabase((text, params) =>
      text.includes('FROM "Employee" AS e') ? employeeLeg(text, params)
        : text.startsWith('SELECT d.status')
          ? [{ status: 'PRESENT', workedMinutes: 400, breakMinutes: 30 }]
          : text.startsWith('SELECT (s.')
            ? [{
                checkInAt: new Date('2026-12-17T03:00:00Z'),
                checkOutAt: null,
              }]
            : text.startsWith('SELECT (b.')
              ? [{
                  startedAt: new Date('2026-12-17T06:00:00Z'),
                  endedAt: null,
                }]
              : text.includes('INSERT INTO "AttendanceAdjustment"')
                ? [adjustmentRow]
                : [{ id: 'x' }]);
    const svc = makeService(makePrisma(), database, enabled());
    const out = await inTenant(() => svc.adjust('emp-1', {
      field: 'status', correctedValue: 'ABSENT',
      reason: 'sick', dayId: 'day-1',
    }, 'hr-1'));
    expect(out).toMatchObject({ id: 'adj-1', originalValue: 'PRESENT' });
    await inTenant(() => svc.adjust('emp-1', {
      field: 'checkOutAt', correctedValue: '2026-12-17T12:00:00Z',
      reason: 'fix', sessionId: 'sess-1',
    }));
    await inTenant(() => svc.adjust('emp-1', {
      field: 'endedAt', correctedValue: '2026-12-17T06:30:00Z',
      reason: 'fix', breakId: 'brk-1',
    }));
    const updates = calls.filter((c) => c.text.startsWith('UPDATE'));
    expect(updates[0].text).toContain('SET status = $3');
    expect(updates[1].text).toContain('"checkOutAt" = ($3::timestamptz');
    expect(updates[2].text).toContain('"endedAt" = ($3::timestamptz');
    // Invalid order + invalid status rejected before any UPDATE.
    await expect(inTenant(() => svc.adjust('emp-1', {
      field: 'checkOutAt', correctedValue: '2026-12-17T01:00:00Z',
      reason: 'fix', sessionId: 'sess-1',
    }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(inTenant(() => svc.adjust('emp-1', {
      field: 'status', correctedValue: 'NOPE',
      reason: 'fix', dayId: 'day-1',
    }))).rejects.toThrow("Invalid status value 'NOPE'");
  });
});
