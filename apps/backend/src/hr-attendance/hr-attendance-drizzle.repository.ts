import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for HR attendance (packet8 batch C, dual-path
 * flag-off, hr-leave pattern). Covers ONLY the two bounded
 * paginated list reads: findAll (AttendanceDay page + count, with
 * employee select and sessions/breaks) and listAdjustments
 * (AttendanceAdjustment page + count, with employee select).
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - All writes and their internal checks: checkIn/breakStart/
 *   breakEnd/checkOut, createDay, closeSession, adjust,
 *   ingestMachineEvent (day lock, loadEmployee, mode enforcement,
 *   materializeDay). A write closure must never split across
 *   pools, and this batch adds no single-row read for them to
 *   inherit.
 * - getSettings/effectiveMethod/getDayState: reads, but they gate
 *   the write paths (APP/MACHINE mode) and getDayState derives
 *   live shift metrics via ShiftService (Prisma) — pinned with
 *   the writes they serve.
 * - history: unbounded nested days/sessions/breaks for one
 *   employee — no page bound, outside this batch.
 * - dailyOverview (groupBy/aggregate tiles) and report
 *   (overtime/late rollup over days + leave + weekly-offs,
 *   payroll-adjacent): aggregate/derived reads, stay Prisma
 *   until their own closure (hr-leave balances/calendar
 *   precedent). No money column is read here at all: worked/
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
}
