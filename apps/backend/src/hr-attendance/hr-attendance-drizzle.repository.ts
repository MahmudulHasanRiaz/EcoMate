import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for HR attendance (packet8 batch C, dual-path
 * flag-off, hr-leave pattern). Covers ONLY the two bounded
 * paginated list reads: findAll (AttendanceDay page + count, with
 * employee select and sessions/breaks) and listAdjustments
 * (AttendanceAdjustment page + count, with employee select).
 *
 * Writes (packet18c, 'hr-attendance.writes'): createDay,
 * closeSession, adjust — one read-write withTenant tx each,
 * folding existence/validation legs + audit adjustment insert.
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - The runDayTx state machine: checkIn/breakStart/breakEnd/
 *   checkOut/ingestMachineEvent (FOR UPDATE day lock,
 *   exactly-once punch semantics, materializeDay overtime
 *   derivation with ShiftService resolution inside the tx,
 *   payroll-adjacent). A write closure must never split across
 *   pools.
 * - getSettings/effectiveMethod/getDayState: reads, but they gate
 *   the write paths (APP/MACHINE mode) — getSettings converted
 *   packet51-B ('hr-attendance.settings-mode'), getDayState
 *   packet52-B ('hr-attendance.day-state'); neither is served
 *   by 'hr-attendance.reads', and the writes they gate stay
 *   pinned Prisma.
 * - history: unbounded nested days/sessions/breaks for one
 *   employee — converted packet48-B as its own closure
 *   ('hr-attendance.history', see
 *   hr-attendance-history-drizzle.repository.ts); still NOT
 *   served by 'hr-attendance.reads'.
 * - dailyOverview (groupBy/aggregate tiles): converted
 *   packet46-B as its own closure
 *   ('hr-attendance.daily-overview', see
 *   hr-attendance-daily-overview-drizzle.repository.ts).
 *   report (overtime/late rollup over days + leave +
 *   weekly-offs, payroll-adjacent): converted packet47-B as
 *   its own closure ('hr-attendance.report', see
 *   hr-attendance-report-drizzle.repository.ts). No money
 *   column is read here at all: worked/
 *   overtime/late minutes are INTEGERs, copied verbatim, never
 *   recomputed on this path.
 * - The `employee.betterAuthUser.name` compatibility shape and
 *   the `missingCheckout` derivation are still assembled by
 *   HrAttendanceService (UserProfile via Prisma, sessions scan)
 *   on BOTH paths, unchanged — this closure moves the
 *   AttendanceDay/AttendanceAdjustment read, it does not make
 *   findAll/listAdjustments Prisma-free.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a future
 * Rust/SQLx service reuses verbatim, and it gives exact control
 * over the shape traps here: the tenant_id -> tenantId alias,
 * TIMESTAMP(3) without time zone (pg would otherwise parse in
 * the process time zone; `AT TIME ZONE 'UTC'` reproduces
 * Prisma's wall-time-as-UTC reading on any host TZ), the
 * DATE column (selected ::text and rebuilt as the UTC-midnight
 * Date Prisma returns for @db.Date, never pg's local-midnight
 * Date), and the nested employee/sessions/breaks include.
 * Sessions/breaks load parent-first with `= ANY($n::text[])`
 * (bounded by the page, max 100 days), never a relational deep
 * join. There is no database/schema/hr-attendance*.ts yet, so
 * the row types below are declared here in Prisma model order;
 * they must be checked against that schema file when the
 * integration packet adds it (golden proof, DEC-22).
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation
 * policy, migration 0002) AND every query — main, joins,
 * sessions, breaks, count, department EXISTS — carries an
 * explicit tenant_id = $1 predicate, so a cross-tenant FK
 * target can never surface through an include. The tenantId
 * argument must come from requireTenantId() (validated request
 * context), never from request input. Note the Prisma path has
 * no tenant filter in the query itself — it relies on RLS
 * alone; the explicit predicate here only narrows to the same
 * rows.
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'hr-attendance.reads' closure flag off is the rollback.
 * Selection lives in HrAttendanceService via
 * ClosureFlagsService; this repository is flag-agnostic.
 */

/** AttendanceBreak scalars in Prisma model order. */
export interface AttendanceBreakRow {
  tenantId: string;
  id: string;
  sessionId: string;
  startedAt: Date;
  endedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** AttendanceSession scalars in Prisma model order, then breaks. */
export interface AttendanceSessionRow {
  tenantId: string;
  id: string;
  dayId: string;
  source: string;
  deviceId: string | null;
  checkInAt: Date;
  checkOutAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  breaks: AttendanceBreakRow[];
}

/** Employee select of the findAll include, in select order. */
export interface AttendanceDayEmployeeRow {
  employeeId: string;
  status: string;
  department: { name: string } | null;
  designation: { name: string } | null;
  betterAuthUserId: string;
}

/**
 * AttendanceDay scalars in Prisma model order, then the include
 * relations in include-declaration order (employee, sessions,
 * _count). employee is nullable here only for the cross-tenant
 * FK corner: the tenant-predicated LEFT JOIN yields null where
 * Prisma-under-RLS would also hide the related row; with intact
 * same-tenant FKs (Cascade) it is always present. _count.sessions
 * is the length of the tenant-predicated sessions load — the
 * same rows Prisma counts under RLS.
 */
export interface AttendanceDayRow {
  tenantId: string;
  id: string;
  employeeId: string;
  date: Date;
  status: string;
  attendanceMethod: string;
  workedMinutes: number | null;
  breakMinutes: number | null;
  scheduledMinutes: number | null;
  overtimeMinutes: number | null;
  lateMinutes: number | null;
  earlyLeaveMinutes: number | null;
  outsideShift: boolean;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
  employee: AttendanceDayEmployeeRow | null;
  sessions: AttendanceSessionRow[];
  _count: { sessions: number };
}

/** Employee select of the listAdjustments include, in select order. */
export interface AttendanceAdjustmentEmployeeRow {
  employeeId: string;
  betterAuthUserId: string;
}

/**
 * AttendanceAdjustment scalars in Prisma model order, then the
 * employee include. employee nullable only for the cross-tenant
 * FK corner (see AttendanceDayRow).
 */
export interface AttendanceAdjustmentRow {
  tenantId: string;
  id: string;
  employeeId: string;
  dayId: string | null;
  field: string;
  originalValue: string | null;
  correctedValue: string | null;
  reason: string;
  adjustedById: string | null;
  adjustedAt: Date;
  createdAt: Date;
  employee: AttendanceAdjustmentEmployeeRow | null;
}

/** Date bounds already resolved by the service (stored convention). */
export interface AttendanceDayFilter {
  employeeId?: string;
  status?: string;
  departmentId?: string;
  /** Inclusive lower bound (from, or the single-date day start). */
  dateGte?: Date;
  /** Inclusive upper bound (to). */
  dateLte?: Date;
  /** Exclusive upper bound (single-date day start + 1 day). */
  dateLt?: Date;
}

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

function toNullableDate(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/**
 * @db.Date arrives as 'YYYY-MM-DD' text (selected ::text); rebuild
 * the UTC-midnight Date Prisma returns. A Date input (fake) is
 * re-anchored to its UTC calendar day.
 */
function toDayDate(value: unknown): Date {
  if (value instanceof Date) {
    return new Date(
      Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()),
    );
  }
  return new Date(`${value as string}T00:00:00.000Z`);
}

/** Bind a stored-convention Date as its 'YYYY-MM-DD' day for ::date. */
function dayParam(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/** Map one raw tx.query row to the exact Prisma AttendanceBreak shape. */
export function mapAttendanceBreakRow(
  row: Record<string, unknown>,
): AttendanceBreakRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    sessionId: row.sessionId as string,
    startedAt: toDate(row.startedAt),
    endedAt: toNullableDate(row.endedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Map one raw tx.query row to the session shape (breaks attached later). */
export function mapAttendanceSessionRow(
  row: Record<string, unknown>,
): AttendanceSessionRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    dayId: row.dayId as string,
    source: row.source as string,
    deviceId: row.deviceId as string | null,
    checkInAt: toDate(row.checkInAt),
    checkOutAt: toNullableDate(row.checkOutAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    breaks: [],
  };
}

/**
 * Map one raw joined row to the exact Prisma AttendanceDay +
 * include shape (sessions/_count attached by the loader).
 * Joined employee columns arrive prefixed (employee__/
 * department__/designation__) to avoid alias collisions.
 */
export function mapAttendanceDayRow(
  row: Record<string, unknown>,
): AttendanceDayRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    employeeId: row.employeeId as string,
    date: toDayDate(row.date),
    status: row.status as string,
    attendanceMethod: row.attendanceMethod as string,
    workedMinutes: row.workedMinutes as number | null,
    breakMinutes: row.breakMinutes as number | null,
    scheduledMinutes: row.scheduledMinutes as number | null,
    overtimeMinutes: row.overtimeMinutes as number | null,
    lateMinutes: row.lateMinutes as number | null,
    earlyLeaveMinutes: row.earlyLeaveMinutes as number | null,
    outsideShift: row.outsideShift as boolean,
    note: row.note as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    employee:
      row['employee__employeeId'] === null ||
      row['employee__employeeId'] === undefined
        ? null
        : {
            employeeId: row['employee__employeeId'] as string,
            status: row['employee__status'] as string,
            department:
              row['department__name'] === null ||
              row['department__name'] === undefined
                ? null
                : { name: row['department__name'] as string },
            designation:
              row['designation__name'] === null ||
              row['designation__name'] === undefined
                ? null
                : { name: row['designation__name'] as string },
            betterAuthUserId: row['employee__betterAuthUserId'] as string,
          },
    sessions: [],
    _count: { sessions: 0 },
  };
}

/** Map one raw joined row to the exact Prisma AttendanceAdjustment shape. */
export function mapAttendanceAdjustmentRow(
  row: Record<string, unknown>,
): AttendanceAdjustmentRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    employeeId: row.employeeId as string,
    dayId: row.dayId as string | null,
    field: row.field as string,
    originalValue: row.originalValue as string | null,
    correctedValue: row.correctedValue as string | null,
    reason: row.reason as string,
    adjustedById: row.adjustedById as string | null,
    adjustedAt: toDate(row.adjustedAt),
    createdAt: toDate(row.createdAt),
    employee:
      row['employee__employeeId'] === null ||
      row['employee__employeeId'] === undefined
        ? null
        : {
            employeeId: row['employee__employeeId'] as string,
            betterAuthUserId: row['employee__betterAuthUserId'] as string,
          },
  };
}

const DAY_COLUMNS = [
  'd.tenant_id AS "tenantId"',
  'd.id',
  'd."employeeId"',
  'd.date::text AS date',
  'd.status',
  'd."attendanceMethod"',
  'd."workedMinutes"',
  'd."breakMinutes"',
  'd."scheduledMinutes"',
  'd."overtimeMinutes"',
  'd."lateMinutes"',
  'd."earlyLeaveMinutes"',
  'd."outsideShift"',
  'd.note',
  `(d."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(d."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'e."employeeId" AS "employee__employeeId"',
  'e.status AS "employee__status"',
  'dep.name AS "department__name"',
  'des.name AS "designation__name"',
  'e."betterAuthUserId" AS "employee__betterAuthUserId"',
].join(', ');

const SESSION_COLUMNS = [
  's.tenant_id AS "tenantId"',
  's.id',
  's."dayId"',
  's.source',
  's."deviceId"',
  `(s."checkInAt" AT TIME ZONE 'UTC') AS "checkInAt"`,
  `(s."checkOutAt" AT TIME ZONE 'UTC') AS "checkOutAt"`,
  `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const BREAK_COLUMNS = [
  'b.tenant_id AS "tenantId"',
  'b.id',
  'b."sessionId"',
  `(b."startedAt" AT TIME ZONE 'UTC') AS "startedAt"`,
  `(b."endedAt" AT TIME ZONE 'UTC') AS "endedAt"`,
  `(b."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(b."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const ADJUSTMENT_COLUMNS = [
  'a.tenant_id AS "tenantId"',
  'a.id',
  'a."employeeId"',
  'a."dayId"',
  'a.field',
  'a."originalValue"',
  'a."correctedValue"',
  'a.reason',
  'a."adjustedById"',
  `(a."adjustedAt" AT TIME ZONE 'UTC') AS "adjustedAt"`,
  `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  'e."employeeId" AS "employee__employeeId"',
  'e."betterAuthUserId" AS "employee__betterAuthUserId"',
].join(', ');

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

/** AttendanceDay scalars only (createDay/closeSession shape). */
export type AttendanceDayScalarRow = Omit<
  AttendanceDayRow,
  'employee' | 'sessions' | '_count'
>;

/** AttendanceAdjustment scalars only (adjust create shape). */
export type AttendanceAdjustmentScalarRow = Omit<
  AttendanceAdjustmentRow,
  'employee'
>;

const DAY_SCALAR_COLUMNS = [
  'd.tenant_id AS "tenantId"',
  'd.id',
  'd."employeeId"',
  'd.date::text AS date',
  'd.status',
  'd."attendanceMethod"',
  'd."workedMinutes"',
  'd."breakMinutes"',
  'd."scheduledMinutes"',
  'd."overtimeMinutes"',
  'd."lateMinutes"',
  'd."earlyLeaveMinutes"',
  'd."outsideShift"',
  'd.note',
  `(d."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(d."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const ADJUSTMENT_SCALAR_COLUMNS = [
  'a.tenant_id AS "tenantId"',
  'a.id',
  'a."employeeId"',
  'a."dayId"',
  'a.field',
  'a."originalValue"',
  'a."correctedValue"',
  'a.reason',
  'a."adjustedById"',
  `(a."adjustedAt" AT TIME ZONE 'UTC') AS "adjustedAt"`,
  `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
].join(', ');

export function mapAttendanceDayScalarRow(
  row: Record<string, unknown>,
): AttendanceDayScalarRow {
  const { employee: _e, sessions: _s, _count: _c, ...rest } =
    mapAttendanceDayRow(row);
  return rest;
}

export function mapAttendanceAdjustmentScalarRow(
  row: Record<string, unknown>,
): AttendanceAdjustmentScalarRow {
  const { employee: _e, ...rest } = mapAttendanceAdjustmentRow(row);
  return rest;
}

/** adjust column whitelists: field -> fixed SQL identifier. */
const DAY_ADJUST_COLUMNS: Record<string, string> = {
  status: 'status',
  workedMinutes: '"workedMinutes"',
  breakMinutes: '"breakMinutes"',
};
const SESSION_ADJUST_COLUMNS: Record<string, string> = {
  checkInAt: '"checkInAt"',
  checkOutAt: '"checkOutAt"',
};
const BREAK_ADJUST_COLUMNS: Record<string, string> = {
  startedAt: '"startedAt"',
  endedAt: '"endedAt"',
};

/** Service serializeValue parity for audit originalValue. */
function serializeAdjustValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (attendance)', err);
  }
  if (code === '23503') {
    throw codedError(
      'P2003',
      'Foreign key constraint failed (attendance)',
      err,
    );
  }
  throw err;
}

export class HrAttendanceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Paginated attendance days in one read-only tenant
   * transaction. Mirrors the Prisma findAll exactly: same
   * optional employeeId/status/departmentId equality filters and
   * date bounds (falsy filter = no predicate, as the service's
   * `if (filter.x)` checks; bounds pre-resolved by the service
   * identically on both paths), same include (employee select
   * with department/designation name, sessions with breaks,
   * _count.sessions), same { data, meta } shape (page/perPage
   * already normalised by the service). The service then
   * attaches employee.betterAuthUser.name and missingCheckout
   * on both paths. Data + sessions + breaks + count run in one
   * transaction (Prisma runs them as pooled queries; one
   * snapshot can only be more consistent). Deliberate
   * deviations inside previously-unspecified order only: `id
   * DESC` tiebreaker on date ties (pagination stability),
   * sessions by checkInAt/id and breaks by startedAt/id
   * (Prisma findAll declares no nested orderBy).
   *
   * status is cast to the "AttendanceStatus" enum (hr-leave
   * precedent): an invalid status value errors in Postgres
   * (22P02) where Prisma raises its own validation error — the
   * error shape differs on that invalid-input corner, pinned
   * for the golden corpus. Filter values are bound parameters
   * only; the WHERE fragments are fixed strings with internally
   * generated placeholder numbers.
   */
  async findAll(
    tenantId: string,
    page: number,
    perPage: number,
    filter: AttendanceDayFilter = {},
  ): Promise<{
    data: AttendanceDayRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['d.tenant_id = $1'];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        if (filter.employeeId) {
          where.push(`d."employeeId" = ${bind(filter.employeeId)}`);
        }
        if (filter.status) {
          where.push(`d.status = ${bind(filter.status)}::"AttendanceStatus"`);
        }
        if (filter.dateGte) {
          where.push(`d.date >= ${bind(dayParam(filter.dateGte))}::date`);
        }
        if (filter.dateLte) {
          where.push(`d.date <= ${bind(dayParam(filter.dateLte))}::date`);
        }
        if (filter.dateLt) {
          where.push(`d.date < ${bind(dayParam(filter.dateLt))}::date`);
        }
        if (filter.departmentId) {
          where.push(
            'EXISTS (SELECT 1 FROM "Employee" e2 ' +
              'WHERE e2.id = d."employeeId" AND e2.tenant_id = $1 ' +
              `AND e2."departmentId" = ${bind(filter.departmentId)})`,
          );
        }
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          `SELECT ${DAY_COLUMNS} FROM "AttendanceDay" d ` +
            `LEFT JOIN "Employee" e ` +
            `ON e.id = d."employeeId" AND e.tenant_id = $1 ` +
            `LEFT JOIN "Department" dep ` +
            `ON dep.id = e."departmentId" AND dep.tenant_id = $1 ` +
            `LEFT JOIN "Designation" des ` +
            `ON des.id = e."designationId" AND des.tenant_id = $1 ` +
            `WHERE ${whereSql} ` +
            `ORDER BY d.date DESC, d.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );
        const data = rows.map(mapAttendanceDayRow);

        if (data.length > 0) {
          const sessionRows = await tx.query(
            `SELECT ${SESSION_COLUMNS} FROM "AttendanceSession" s ` +
              `WHERE s.tenant_id = $1 AND s."dayId" = ANY($2::text[]) ` +
              `ORDER BY s."checkInAt" ASC, s.id ASC`,
            [tenantId, data.map((d) => d.id)],
          );
          const sessions = sessionRows.map(mapAttendanceSessionRow);
          if (sessions.length > 0) {
            const breakRows = await tx.query(
              `SELECT ${BREAK_COLUMNS} FROM "AttendanceBreak" b ` +
                `WHERE b.tenant_id = $1 AND b."sessionId" = ANY($2::text[]) ` +
                `ORDER BY b."startedAt" ASC, b.id ASC`,
              [tenantId, sessions.map((s) => s.id)],
            );
            const breaksBySession = new Map<string, AttendanceBreakRow[]>();
            for (const brk of breakRows.map(mapAttendanceBreakRow)) {
              const list = breaksBySession.get(brk.sessionId) ?? [];
              list.push(brk);
              breaksBySession.set(brk.sessionId, list);
            }
            for (const session of sessions) {
              session.breaks = breaksBySession.get(session.id) ?? [];
            }
          }
          const sessionsByDay = new Map<string, AttendanceSessionRow[]>();
          for (const session of sessions) {
            const list = sessionsByDay.get(session.dayId) ?? [];
            list.push(session);
            sessionsByDay.set(session.dayId, list);
          }
          for (const day of data) {
            day.sessions = sessionsByDay.get(day.id) ?? [];
            day._count = { sessions: day.sessions.length };
          }
        }

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any attendance-day count). Count needs
        // no include joins: filters touch only AttendanceDay
        // columns plus the department EXISTS.
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "AttendanceDay" d ` +
            `WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data,
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Paginated attendance adjustments in one read-only tenant
   * transaction. Mirrors the Prisma listAdjustments exactly:
   * optional employeeId equality (falsy = no predicate), same
   * employee select include, same { data, meta } shape
   * (page/perPage already normalised by the service),
   * adjustedAt desc. The service then attaches
   * employee.betterAuthUser.name on both paths. One deliberate
   * deviation: `id DESC` tiebreaker inside previously-
   * unspecified adjustedAt-tie order, keeping pagination stable
   * across pages.
   */
  async listAdjustments(
    tenantId: string,
    page: number,
    perPage: number,
    employeeId?: string,
  ): Promise<{
    data: AttendanceAdjustmentRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['a.tenant_id = $1'];
        if (employeeId) {
          params.push(employeeId);
          where.push(`a."employeeId" = $${params.length}`);
        }
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          `SELECT ${ADJUSTMENT_COLUMNS} FROM "AttendanceAdjustment" a ` +
            `LEFT JOIN "Employee" e ` +
            `ON e.id = a."employeeId" AND e.tenant_id = $1 ` +
            `WHERE ${whereSql} ` +
            `ORDER BY a."adjustedAt" DESC, a.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );

        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "AttendanceAdjustment" a ` +
            `WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data: rows.map(mapAttendanceAdjustmentRow),
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  // ── Writes (packet18c, 'hr-attendance.writes') ─────────────────
  // Scope: createDay, closeSession, adjust — each one read-write
  // withTenant tx folding its existence/validation legs + audit
  // adjustment insert. PINNED on Prisma: the runDayTx state
  // machine (checkIn/breakStart/breakEnd/checkOut/
  // ingestMachineEvent) — FOR UPDATE day lock, exactly-once
  // punch semantics, materializeDay overtime derivation with
  // ShiftService resolution inside the tx (payroll-adjacent).

  /** Employee leg for write gates (no salary/PII columns). */
  async employeeForWrite(
    tenantId: string,
    id: string,
  ): Promise<{
    id: string;
    status: string;
    attendanceMethod: string;
  } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT e.id, e.status::text AS status, ` +
            `e."attendanceMethod"::text AS "attendanceMethod" ` +
            `FROM "Employee" AS e ` +
            `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        return {
          id: rows[0].id as string,
          status: rows[0].status as string,
          attendanceMethod: rows[0].attendanceMethod as string,
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * createDay: existing-day conflict leg + day insert + audit
   * adjustment insert, one tx (Prisma: check, then tx). Race on
   * the (employeeId,date) unique -> P2002 raw, as Prisma.
   */
  async createDay(
    tenantId: string,
    input: {
      employeeId: string;
      date: Date;
      status: string;
      attendanceMethod: string;
      note: string | null;
      reason: string;
      actorId?: string;
    },
  ): Promise<AttendanceDayScalarRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT d.id FROM "AttendanceDay" AS d ` +
            `WHERE d.tenant_id = $1 AND d."employeeId" = $2 ` +
            `AND d.date = $3::date LIMIT 1`,
          [tenantId, input.employeeId, dayParam(input.date)],
        );
        if (existing.length > 0) {
          throw new ConflictException(
            'An attendance day already exists for this date',
          );
        }
        try {
          const dayRows = await tx.query(
            `INSERT INTO "AttendanceDay" AS d ` +
              `(tenant_id, id, "employeeId", date, status, ` +
              `"attendanceMethod", "outsideShift", note, ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, ` +
              `${NOW_UTC}, ${NOW_UTC}) RETURNING ${DAY_SCALAR_COLUMNS}`,
            [
              tenantId,
              randomUUID(),
              input.employeeId,
              dayParam(input.date),
              input.status,
              input.attendanceMethod,
              false,
              input.note,
            ],
          );
          const day = mapAttendanceDayScalarRow(dayRows[0]);
          await tx.query(
            `INSERT INTO "AttendanceAdjustment" AS a ` +
              `(tenant_id, id, "employeeId", "dayId", field, ` +
              `"originalValue", "correctedValue", reason, ` +
              `"adjustedById", "adjustedAt", "createdAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ` +
              `${NOW_UTC}, ${NOW_UTC}) RETURNING a.id`,
            [
              tenantId,
              randomUUID(),
              input.employeeId,
              day.id,
              'status',
              null,
              input.status,
              input.reason,
              input.actorId ?? null,
            ],
          );
          return day;
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * closeSession: day+sessions+breaks load, open-session guard,
   * per-session checkout + audit row, worked/break recompute via
   * the service's pure computeMinutes callback, day update —
   * one tx (Prisma tx parity).
   */
  async closeSession(
    tenantId: string,
    dayId: string,
    reason: string,
    actorId: string | undefined,
    compute: (
      sessions: AttendanceSessionRow[],
      at: Date,
    ) => { workedMinutes: number; breakMinutes: number },
  ): Promise<{ dayId: string; sessionCount: number; checkOutAt: Date }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const dayRows = await tx.query(
          `SELECT ${DAY_SCALAR_COLUMNS} FROM "AttendanceDay" AS d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, dayId],
        );
        if (dayRows.length === 0) {
          throw new NotFoundException('Attendance day not found');
        }
        const day = mapAttendanceDayScalarRow(dayRows[0]);
        const sessionRows = await tx.query(
          `SELECT ${SESSION_COLUMNS} FROM "AttendanceSession" AS s ` +
            `WHERE s.tenant_id = $1 AND s."dayId" = $2 ` +
            `ORDER BY s."checkInAt" ASC, s.id ASC`,
          [tenantId, dayId],
        );
        const sessions = sessionRows.map(mapAttendanceSessionRow);
        if (sessions.length > 0) {
          const breakRows = await tx.query(
            `SELECT ${BREAK_COLUMNS} FROM "AttendanceBreak" AS b ` +
              `WHERE b.tenant_id = $1 AND b."sessionId" = ANY($2::text[]) ` +
              `ORDER BY b."startedAt" ASC, b.id ASC`,
            [tenantId, sessions.map((s) => s.id)],
          );
          const bySession = new Map<string, AttendanceBreakRow[]>();
          for (const breakRow of breakRows) {
            const brk = mapAttendanceBreakRow(breakRow);
            const list = bySession.get(brk.sessionId);
            if (list) list.push(brk);
            else bySession.set(brk.sessionId, [brk]);
          }
          for (const session of sessions) {
            session.breaks = bySession.get(session.id) ?? [];
          }
        }
        const open = sessions.filter((s) => !s.checkOutAt);
        if (open.length === 0) {
          throw new BadRequestException('No open session');
        }
        const at = new Date();
        for (const session of open) {
          await tx.query(
            `UPDATE "AttendanceSession" AS s SET ` +
              `"checkOutAt" = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING s.id`,
            [tenantId, session.id, at.toISOString()],
          );
          await tx.query(
            `INSERT INTO "AttendanceAdjustment" AS a ` +
              `(tenant_id, id, "employeeId", "dayId", field, ` +
              `"originalValue", "correctedValue", reason, ` +
              `"adjustedById", "adjustedAt", "createdAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ` +
              `${NOW_UTC}, ${NOW_UTC}) RETURNING a.id`,
            [
              tenantId,
              randomUUID(),
              day.employeeId,
              day.id,
              'checkOutAt',
              null,
              at.toISOString(),
              reason,
              actorId ?? null,
            ],
          );
        }
        const closedSessions = sessions.map((s) =>
          s.checkOutAt ? s : { ...s, checkOutAt: at },
        );
        const { workedMinutes, breakMinutes } = compute(
          closedSessions,
          at,
        );
        await tx.query(
          `UPDATE "AttendanceDay" AS d SET ` +
            `"workedMinutes" = $3, "breakMinutes" = $4, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 RETURNING d.id`,
          [tenantId, day.id, workedMinutes, breakMinutes],
        );
        return { dayId: day.id, sessionCount: open.length, checkOutAt: at };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * adjust: target load + field validations (exact messages) +
   * whitelisted-column UPDATE + audit adjustment insert, one tx
   * (Prisma: load/validate, then tx apply+create). Returns the
   * adjustment scalar row (Prisma create shape).
   */
  async adjust(
    tenantId: string,
    input: {
      employeeId: string;
      field: string;
      originalValue?: string;
      correctedValue: string;
      reason: string;
      dayId?: string;
      sessionId?: string;
      breakId?: string;
      actorId?: string;
      statusValues: string[];
    },
  ): Promise<AttendanceAdjustmentScalarRow> {
    const FIELD_DAY = ['status', 'workedMinutes', 'breakMinutes'];
    const FIELD_SESSION = ['checkInAt', 'checkOutAt'];
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        let originalValue: string | null;
        let applySql: string;
        let applyParams: unknown[];
        if (FIELD_DAY.includes(input.field)) {
          if (!input.dayId) {
            throw new BadRequestException(
              `dayId is required to adjust field '${input.field}'`,
            );
          }
          if (
            input.field === 'status' &&
            !input.statusValues.includes(input.correctedValue)
          ) {
            throw new BadRequestException(
              `Invalid status value '${input.correctedValue}'`,
            );
          }
          if (
            input.field === 'workedMinutes' ||
            input.field === 'breakMinutes'
          ) {
            const n = Number(input.correctedValue);
            if (!Number.isInteger(n) || n < 0) {
              throw new BadRequestException(
                `${input.field} must be a non-negative integer`,
              );
            }
          }
          const rows = await tx.query(
            `SELECT d.status::text AS status, d."workedMinutes", ` +
              `d."breakMinutes" FROM "AttendanceDay" AS d ` +
              `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
            [tenantId, input.dayId],
          );
          if (rows.length === 0) {
            throw new NotFoundException('Attendance day not found');
          }
          originalValue =
            input.originalValue ??
            serializeAdjustValue(rows[0][input.field]);
          const column = DAY_ADJUST_COLUMNS[input.field];
          applySql =
            `UPDATE "AttendanceDay" AS d SET ${column} = $3, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 RETURNING d.id`;
          applyParams = [
            tenantId,
            input.dayId,
            input.field === 'status'
              ? input.correctedValue
              : Number(input.correctedValue),
          ];
        } else if (FIELD_SESSION.includes(input.field)) {
          if (!input.sessionId) {
            throw new BadRequestException(
              `sessionId is required to adjust field '${input.field}'`,
            );
          }
          const corrected = new Date(input.correctedValue);
          if (Number.isNaN(corrected.getTime())) {
            throw new BadRequestException(
              'correctedValue must be a valid date',
            );
          }
          const rows = await tx.query(
            `SELECT (s."checkInAt" AT TIME ZONE 'UTC') AS "checkInAt", ` +
              `(s."checkOutAt" AT TIME ZONE 'UTC') AS "checkOutAt" ` +
              `FROM "AttendanceSession" AS s ` +
              `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
            [tenantId, input.sessionId],
          );
          if (rows.length === 0) {
            throw new NotFoundException('Attendance session not found');
          }
          if (
            input.field === 'checkOutAt' &&
            corrected < toDate(rows[0].checkInAt)
          ) {
            throw new BadRequestException(
              'checkOutAt must be on or after the session check-in',
            );
          }
          originalValue =
            input.originalValue ??
            serializeAdjustValue(
              rows[0][input.field] === null ||
                rows[0][input.field] === undefined
                ? null
                : toDate(rows[0][input.field]),
            );
          const column = SESSION_ADJUST_COLUMNS[input.field];
          applySql =
            `UPDATE "AttendanceSession" AS s SET ` +
            `${column} = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING s.id`;
          applyParams = [tenantId, input.sessionId, corrected.toISOString()];
        } else {
          if (!input.breakId) {
            throw new BadRequestException(
              `breakId is required to adjust field '${input.field}'`,
            );
          }
          const corrected = new Date(input.correctedValue);
          if (Number.isNaN(corrected.getTime())) {
            throw new BadRequestException(
              'correctedValue must be a valid date',
            );
          }
          const rows = await tx.query(
            `SELECT (b."startedAt" AT TIME ZONE 'UTC') AS "startedAt", ` +
              `(b."endedAt" AT TIME ZONE 'UTC') AS "endedAt" ` +
              `FROM "AttendanceBreak" AS b ` +
              `WHERE b.tenant_id = $1 AND b.id = $2 LIMIT 1`,
            [tenantId, input.breakId],
          );
          if (rows.length === 0) {
            throw new NotFoundException('Attendance break not found');
          }
          if (
            input.field === 'endedAt' &&
            toDate(rows[0].startedAt) > corrected
          ) {
            throw new BadRequestException(
              'endedAt must be on or after the break start',
            );
          }
          originalValue =
            input.originalValue ??
            serializeAdjustValue(
              rows[0][input.field] === null ||
                rows[0][input.field] === undefined
                ? null
                : toDate(rows[0][input.field]),
            );
          const column = BREAK_ADJUST_COLUMNS[input.field];
          applySql =
            `UPDATE "AttendanceBreak" AS b SET ` +
            `${column} = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE b.tenant_id = $1 AND b.id = $2 RETURNING b.id`;
          applyParams = [tenantId, input.breakId, corrected.toISOString()];
        }
        const applied = await tx.query(applySql, applyParams);
        if (applied.length === 0) {
          throw codedError(
            'P2025',
            'Record to update not found (attendance adjust)',
          );
        }
        try {
          const rows = await tx.query(
            `INSERT INTO "AttendanceAdjustment" AS a ` +
              `(tenant_id, id, "employeeId", "dayId", field, ` +
              `"originalValue", "correctedValue", reason, ` +
              `"adjustedById", "adjustedAt", "createdAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ` +
              `${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${ADJUSTMENT_SCALAR_COLUMNS}`,
            [
              tenantId,
              randomUUID(),
              input.employeeId,
              input.dayId ?? null,
              input.field,
              originalValue,
              input.correctedValue,
              input.reason,
              input.actorId ?? null,
            ],
          );
          return mapAttendanceAdjustmentScalarRow(rows[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}
