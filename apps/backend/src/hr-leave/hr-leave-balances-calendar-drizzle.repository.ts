import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet45-B — 'hr-leave.balances-calendar' (flag OFF,
 * fail-to-Prisma).
 *
 * Whole closures: HrLeaveService.leaveBalances +
 * HrLeaveService.leaveCalendar — the two read legs pinned since
 * packet7 (see hr-leave-drizzle.repository.ts header: reads
 * outside that batch's enumerated scope, "until their own
 * closure"). Both now convert whole-op, one read-only
 * withTenant tx each: leaveBalances folds the employee-
 * existence check, the active-type list and the per-type
 * approved-days aggregate into one snapshot (Prisma ran them as
 * 2+N autocommit queries; one snapshot can only be more
 * consistent — employee/type deleted between legs can no longer
 * split the result), leaveCalendar folds the approved-request
 * list + type-name include into one tenant-predicated LEFT
 * JOIN. Standalone reads, no caller tx, no money/stock/secret
 * surface: Employee is probed by id only, type columns selected
 * are exactly the fields the service already returns, days are
 * INTEGER (SUM pinned ::text -> Number, exact, never float
 * arithmetic on a Decimal — there is none here).
 *
 * Semantics preserved: leaveBalances returns active types only,
 * createdAt ASC (id ASC tiebreaker only orders rows Prisma left
 * unspecified), used = SUM(days) of approved requests whose
 * startDate is within [yearStart, yearEnd] inclusive, 0 when
 * none, remaining = entitlement - used computed in JS exactly
 * as the Prisma leg; missing employee reported via null so the
 * service throws the identical 404. leaveCalendar returns
 * approved requests only, optional employeeId and startDate
 * window filters verbatim (service computes the same UTC
 * bounds for both legs), startDate ASC (id ASC tiebreaker
 * only), typeName from the joined type or null. Bounds bind as
 * ($n::timestamptz AT TIME ZONE 'UTC') against the naive
 * TIMESTAMP(3) wall-time-as-UTC columns, exact on any host TZ;
 * returned start/end dates read AT TIME ZONE 'UTC' so they are
 * the Date objects Prisma returns. One corrupt-row delta: a
 * request whose type belongs to another tenant (DEC-29 class)
 * yields typeName null via the tenant-predicated join instead
 * of surfacing through Prisma's id-only include; flag OFF
 * keeps today's behaviour.
 *
 * Context rule (hr-shifts.rotation-resolution pattern): engage
 * only with an ALS tenant context — the Prisma legs predicate
 * ids/filters only and rely on RLS. Context-less callers stay
 * Prisma, pinned. Enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate on every table + RLS, one shared
 * pool via withTenant.
 *
 * Golden: src/hr-leave/__tests__/
 * packet45b-balances-calendar.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'hr-leave.balances-calendar' as ClosureKey;

type Tx = Pick<TenantTx, 'query'>;

export interface LeaveBalanceRow {
  typeId: string;
  typeName: string;
  isPaid: boolean;
  entitlement: number;
  used: number;
  remaining: number;
}

export interface LeaveCalendarRow {
  id: string;
  employeeId: string;
  typeName: string | null;
  startDate: Date;
  endDate: Date;
}

export function selectHrLeaveBalancesCalendar(
  flags: ClosureFlagsService | undefined,
  repository: HrLeaveBalancesCalendarDrizzleRepository | undefined,
): {
  repository: HrLeaveBalancesCalendarDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "hr-leave.balances-calendar" is enabled but ' +
        'DatabaseService is not wired into HrLeaveModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

export class HrLeaveBalancesCalendarDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Null = employee not found (service throws the identical 404). */
  async leaveBalances(
    tenantId: string,
    employeeId: string,
    start: Date,
    end: Date,
  ): Promise<LeaveBalanceRow[] | null> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const employees = await tx.query(
          `SELECT e.id FROM "Employee" e ` +
            `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
          [tenantId, employeeId],
        );
        if (employees.length === 0) return null;
        const rows = await tx.query(
          `SELECT t.id AS "typeId", t.name AS "typeName", ` +
            `t."isPaid" AS "isPaid", ` +
            `t."daysPerYear" AS entitlement, ` +
            `COALESCE(SUM(r.days), 0)::text AS used ` +
            `FROM "LeaveType" t ` +
            `LEFT JOIN "LeaveRequest" r ` +
            `ON r.tenant_id = $1 AND r."typeId" = t.id ` +
            `AND r."employeeId" = $2 ` +
            `AND r.status::text = 'approved' ` +
            `AND r."startDate" >= ($3::timestamptz AT TIME ZONE 'UTC') ` +
            `AND r."startDate" <= ($4::timestamptz AT TIME ZONE 'UTC') ` +
            `WHERE t.tenant_id = $1 AND t."isActive" = true ` +
            `GROUP BY t.id, t.name, t."isPaid", t."daysPerYear", ` +
            `t."createdAt" ` +
            `ORDER BY t."createdAt" ASC, t.id ASC`,
          [tenantId, employeeId, start.toISOString(), end.toISOString()],
        );
        return (
          rows as Array<{
            typeId: string;
            typeName: string;
            isPaid: boolean;
            entitlement: number;
            used: string;
          }>
        ).map((r) => {
          const used = Number(r.used);
          return {
            typeId: r.typeId,
            typeName: r.typeName,
            isPaid: r.isPaid,
            entitlement: r.entitlement,
            used,
            remaining: r.entitlement - used,
          };
        });
      },
      READ_OPTIONS,
    );
  }

  async leaveCalendar(
    tenantId: string,
    filter: {
      employeeId?: string;
      start?: Date;
      endExclusive?: Date;
    },
  ): Promise<LeaveCalendarRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const params: unknown[] = [tenantId];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        let sql =
          `SELECT r.id AS id, r."employeeId" AS "employeeId", ` +
          `t.name AS "typeName", ` +
          `(r."startDate" AT TIME ZONE 'UTC') AS "startDate", ` +
          `(r."endDate" AT TIME ZONE 'UTC') AS "endDate" ` +
          `FROM "LeaveRequest" r ` +
          `LEFT JOIN "LeaveType" t ` +
          `ON t.id = r."typeId" AND t.tenant_id = $1 ` +
          `WHERE r.tenant_id = $1 AND r.status::text = 'approved'`;
        if (filter.employeeId) {
          sql += ` AND r."employeeId" = ${bind(filter.employeeId)}`;
        }
        if (filter.start && filter.endExclusive) {
          sql +=
            ` AND r."startDate" >= ` +
            `(${bind(filter.start.toISOString())}::timestamptz ` +
            `AT TIME ZONE 'UTC')` +
            ` AND r."startDate" < ` +
            `(${bind(filter.endExclusive.toISOString())}::timestamptz ` +
            `AT TIME ZONE 'UTC')`;
        }
        sql += ` ORDER BY r."startDate" ASC, r.id ASC`;
        const rows = await tx.query(sql, params);
        return (
          rows as Array<{
            id: string;
            employeeId: string;
            typeName: string | null;
            startDate: unknown;
            endDate: unknown;
          }>
        ).map((r) => ({
          id: r.id,
          employeeId: r.employeeId,
          typeName: r.typeName ?? null,
          startDate: toDate(r.startDate),
          endDate: toDate(r.endDate),
        }));
      },
      READ_OPTIONS,
    );
  }
}
