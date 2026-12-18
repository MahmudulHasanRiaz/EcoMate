import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  mapAttendanceBreakRow,
  mapAttendanceDayScalarRow,
  mapAttendanceSessionRow,
  type AttendanceDayScalarRow,
  type AttendanceSessionRow,
} from './hr-attendance-drizzle.repository';

/**
 * Packet48-B — 'hr-attendance.history' (flag OFF, fail-to-Prisma;
 * registry + env/shadow companions coordinator-owned, NOT edited
 * here — the ClosureKey cast goes away at integration, packet45-B
 * pattern; unknown key fails to Prisma until registered).
 *
 * Whole closure: HrAttendanceService.history — the per-employee
 * day list with nested sessions/breaks, pinned since packet8
 * ("history (unbounded nested days/sessions/breaks for one
 * employee) — no page bound, outside this batch",
 * hr-attendance-drizzle.repository header; packet46-B/47-B
 * converted dailyOverview/report the same way). This converts
 * history ONLY, whole-op, one read-only withTenant tx folding
 * the single Prisma delegate (attendanceDay.findMany with
 * sessions{breaks} include) into parent-first loads: days, then
 * sessions `= ANY($2::text[])`, then breaks `= ANY($2::text[])`
 * (findAll precedent — never a relational deep join, so the
 * unbounded day list builds no JSON for skipped rows; there is
 * no skip). The unbounded shape itself is preserved exactly:
 * no LIMIT is added on either path. The missingCheckout
 * derivation stays single-sourced in the service and runs
 * unchanged on both paths. Standalone read, no caller tx, no
 * money/stock/secret surface: status/method/source labels,
 * INTEGER minute columns, dates/timestamps and the free-text
 * note/deviceId are selected full-row exactly as Prisma's
 * include returns them, copied verbatim, never recomputed.
 *
 * Semantics preserved: no employee-existence leg exists on the
 * Prisma path (unknown/other-tenant employee -> []), and none
 * is added here. from/to are independently optional inclusive
 * @db.Date bounds; the service resolves them (from before to)
 * BEFORE selection, so an invalid date throws the identical
 * BadRequest on both paths (dailyOverview precedent), and the
 * resolved bounds bind 'YYYY-MM-DD' ::date, NULL = unbounded.
 * Day order date DESC + id DESC tiebreaker (unique
 * [employeeId, date] makes ties impossible in practice; Prisma
 * left them unspecified). Session/break order was unspecified
 * under Prisma (history declares no nested orderBy, unlike
 * DAY_INCLUDE); checkInAt/id and startedAt/id ASC only order
 * what Prisma left unspecified (findAll precedent).
 * Every table is tenant-predicated: a corrupt cross-tenant FK
 * row (DEC-29 class — e.g. a session of another tenant on this
 * day, or a break of another tenant on this session) is
 * excluded instead of surfacing through Prisma's id-only
 * relation filter; flag OFF keeps today's behaviour. Empty day
 * list short-circuits the child loads; empty session list
 * short-circuits the break load.
 *
 * REFUSED / still pinned Prisma: getSettings/effectiveMethod/
 * getDayState (write gates + shift metrics), runDayTx state
 * machine (exactly-once punches).
 *
 * Context rule (hr-attendance.report pattern): engage only
 * with an ALS tenant context — the Prisma leg predicates
 * employeeId/date only and relies on RLS. Context-less callers
 * stay Prisma, pinned. Enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate on every table + RLS, one shared
 * pool via withTenant. Row mapping reuses the packet8 mappers
 * (Prisma model order, @db.Date ::text -> UTC-midnight Date,
 * TIMESTAMP(3) AT TIME ZONE 'UTC') so the wire shape cannot
 * drift from findAll's.
 *
 * Golden: src/hr-attendance/__tests__/
 * packet48b-history.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'hr-attendance.history';

type Tx = Pick<TenantTx, 'query'>;

/** AttendanceDay scalars (Prisma model order), then sessions. */
export type HistoryDayRow = AttendanceDayScalarRow & {
  sessions: AttendanceSessionRow[];
};

export function selectHrAttendanceHistory(
  flags: ClosureFlagsService | undefined,
  repository: HrAttendanceHistoryDrizzleRepository | undefined,
): {
  repository: HrAttendanceHistoryDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "hr-attendance.history" is enabled but ' +
        'DatabaseService is not wired into HrAttendanceModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

/** Bind a stored-convention Date as its 'YYYY-MM-DD' day for ::date. */
function dayParam(value: Date | undefined): string | null {
  return value ? value.toISOString().slice(0, 10) : null;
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

export class HrAttendanceHistoryDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Full history rows for one employee in one read-only tx.
   * Bounds are already resolved by the service (stored
   * convention); undefined = unbounded on that side.
   */
  async history(
    tenantId: string,
    employeeId: string,
    fromDate: Date | undefined,
    toDate: Date | undefined,
  ): Promise<HistoryDayRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const dayRows = await tx.query(
          `SELECT ${DAY_COLUMNS} FROM "AttendanceDay" d ` +
            `WHERE d.tenant_id = $1 AND d."employeeId" = $2 ` +
            `AND ($3::date IS NULL OR d.date >= $3::date) ` +
            `AND ($4::date IS NULL OR d.date <= $4::date) ` +
            `ORDER BY d.date DESC, d.id DESC`,
          [tenantId, employeeId, dayParam(fromDate), dayParam(toDate)],
        );
        const days: HistoryDayRow[] = (
          dayRows as Array<Record<string, unknown>>
        ).map((row) => ({ ...mapAttendanceDayScalarRow(row), sessions: [] }));
        if (days.length === 0) return days;

        const sessionRows = await tx.query(
          `SELECT ${SESSION_COLUMNS} FROM "AttendanceSession" s ` +
            `WHERE s.tenant_id = $1 AND s."dayId" = ANY($2::text[]) ` +
            `ORDER BY s."checkInAt" ASC, s.id ASC`,
          [tenantId, days.map((d) => d.id)],
        );
        const sessions = (
          sessionRows as Array<Record<string, unknown>>
        ).map(mapAttendanceSessionRow);

        if (sessions.length > 0) {
          const breakRows = await tx.query(
            `SELECT ${BREAK_COLUMNS} FROM "AttendanceBreak" b ` +
              `WHERE b.tenant_id = $1 AND b."sessionId" = ANY($2::text[]) ` +
              `ORDER BY b."startedAt" ASC, b.id ASC`,
            [tenantId, sessions.map((s) => s.id)],
          );
          const breaksBySession = new Map<
            string,
            ReturnType<typeof mapAttendanceBreakRow>[]
          >();
          for (const row of breakRows as Array<Record<string, unknown>>) {
            const brk = mapAttendanceBreakRow(row);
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
        for (const day of days) {
          day.sessions = sessionsByDay.get(day.id) ?? [];
        }
        return days;
      },
      READ_OPTIONS,
    );
  }
}
