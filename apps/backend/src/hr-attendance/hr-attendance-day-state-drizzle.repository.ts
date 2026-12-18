import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import type { TenantTx } from '../database/database.types';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  mapAttendanceBreakRow,
  mapAttendanceDayScalarRow,
  mapAttendanceSessionRow,
  type AttendanceSessionRow,
} from './hr-attendance-drizzle.repository';
import type { HistoryDayRow } from './hr-attendance-history-drizzle.repository';

/**
 * Packet52-B backend residue — 'hr-attendance.day-state'
 * (flag OFF, fail-to-Prisma): HrAttendanceService.
 * getDayState, the last read leg pinned since packet8
 * ("getSettings/effectiveMethod/getDayState: reads, but
 * they gate the write paths", hr-attendance-drizzle
 * header; packet51-B converted the getSettings mode leg
 * and left getDayState pinned). Two delegate sites, in
 * the service's original statement order, each its own
 * read-only withTenant tx exactly as each Prisma leg was
 * its own pooled query (no caller tx exists to split):
 *   1. employee.findFirst({ where: { id } }) — existence
 *      + attendanceMethod for effectiveMethod;
 *   2. attendanceDay.findFirst({ where: { employeeId,
 *      date }, include: DAY_INCLUDE }) — day + sessions
 *      (checkInAt ASC) + breaks, parent-first in one tx.
 * Between them effectiveMethod -> getSettings runs
 * unchanged on both paths (its own packet51-B closure
 * decides that leg), and after them metricsFor ->
 * ShiftService.resolveFor (packet44-B closure) +
 * deriveDayMetrics/computeMinutes derivation is shared
 * service logic on both paths. The write paths this
 * state gates (runDayTx state machine, exactly-once
 * punches) stay pinned Prisma.
 *
 * Narrowing (flag-ON only, stricter than Prisma): the
 * employee leg selects only `attendanceMethod` — Prisma
 * loads the full Employee row incl. salary, bankAccountNo,
 * nidNumber, dateOfBirth and emergency-contact PII, none
 * of which getDayState/effectiveMethod ever reads.
 * Missing employee maps to null and the service throws
 * the identical NotFoundException('Employee not found')
 * on both paths, before any gate/day read. Day/session/
 * break rows keep the exact Prisma scalar shape/key
 * order via the shared mappers (history pattern);
 * TIMESTAMP(3) read AT TIME ZONE 'UTC', @db.Date ::text.
 * Sessions order checkInAt ASC + id ASC tiebreaker
 * (Prisma ties unspecified), breaks startedAt ASC +
 * id ASC (Prisma include unordered) — pinned hardening,
 * derivation is order-insensitive except first/last
 * session, which the checkInAt order already fixed.
 * (employeeId, date) is unique, so the day lookup is
 * deterministic. No money/stock column is read; minute
 * integers copied verbatim, never recomputed here.
 *
 * REFUSED / still pinned Prisma: runDayTx state machine
 * (checkIn/breaks/checkOut/machine ingest), createDay/
 * closeSession/adjust stay 'hr-attendance.writes', and
 * loadEmployee's other callers (write paths) keep the
 * full-row Prisma leg — only getDayState's call moves.
 *
 * Context rule (settings-mode pattern): engage only
 * with an ALS tenant context — the Prisma legs predicate
 * id/employeeId only and rely on RLS. Context-less
 * callers stay Prisma, pinned. Enabled-but-unwired
 * throws before any state/gate decision is made from a
 * fallback read.
 *
 * SQL-first: parameterized pure SQL on tx.query,
 * explicit tenant_id = $1 predicate on every table +
 * withTenant RLS, one shared pool, read-only txs.
 * Registry entry + DRIZZLE_CLOSURE_HR_ATTENDANCE_DAY_STATE
 * (+_TENANTS) companions OFF on all four surfaces.
 *
 * Golden: src/hr-attendance/__tests__/
 * packet52b-day-state.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'hr-attendance.day-state';

type Tx = Pick<TenantTx, 'query'>;

export type DayStateDayRow = HistoryDayRow;

export function selectHrAttendanceDayState(
  flags: ClosureFlagsService | undefined,
  repository: HrAttendanceDayStateDrizzleRepository | undefined,
): {
  repository: HrAttendanceDayStateDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "hr-attendance.day-state" is enabled but ' +
        'DatabaseService is not wired into HrAttendanceModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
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

export class HrAttendanceDayStateDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** attendanceMethod only; salary/bank/NID/PII never selected. */
  async employeeAttendanceMethod(
    tenantId: string,
    employeeId: string,
  ): Promise<{ attendanceMethod: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const rows = await tx.query(
          `SELECT "attendanceMethod" FROM "Employee" ` +
            `WHERE tenant_id = $1 AND id = $2 ` +
            `LIMIT 1`,
          [tenantId, employeeId],
        );
        return rows.length === 0
          ? null
          : {
              attendanceMethod: rows[0].attendanceMethod as string,
            };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Day + sessions + breaks for one employee/date in one
   * read-only tx, parent-first. `date` is the service-
   * resolved stored-convention day.
   */
  async dayState(
    tenantId: string,
    employeeId: string,
    date: Date,
  ): Promise<DayStateDayRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const dayRows = await tx.query(
          `SELECT ${DAY_COLUMNS} FROM "AttendanceDay" d ` +
            `WHERE d.tenant_id = $1 AND d."employeeId" = $2 ` +
            `AND d.date = $3::date ` +
            `LIMIT 1`,
          [tenantId, employeeId, date.toISOString().slice(0, 10)],
        );
        if (dayRows.length === 0) return null;
        const day: DayStateDayRow = {
          ...mapAttendanceDayScalarRow(dayRows[0] as Record<string, unknown>),
          sessions: [],
        };

        const sessionRows = await tx.query(
          `SELECT ${SESSION_COLUMNS} FROM "AttendanceSession" s ` +
            `WHERE s.tenant_id = $1 AND s."dayId" = $2 ` +
            `ORDER BY s."checkInAt" ASC, s.id ASC`,
          [tenantId, day.id],
        );
        const sessions: AttendanceSessionRow[] = (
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

        day.sessions = sessions;
        return day;
      },
      READ_OPTIONS,
    );
  }
}
