import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for HR leave (packet7, dual-path flag-off,
 * notifications pattern). Covers ONLY the pure list reads:
 * listTypes + listRequests (data + count). There is no leave
 * detail read in HrLeaveService/controller, so none is added.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - createType/updateType/deleteType and createRequest/
 *   approveRequest/rejectRequest/cancelRequest: writes. Their
 *   internal existence/conflict checks (name/code findFirst,
 *   request count, loadPending, assertNoOverlap, employee/type
 *   lookups) stay Prisma too — a write closure must never split
 *   across pools, and this batch adds no single-row read for them
 *   to inherit.
 * - leaveBalances (aggregate per type) and leaveCalendar: reads,
 *   but outside this batch's enumerated scope; they stay Prisma
 *   until their own closure.
 * - The `employee.betterAuthUser.name` compatibility shape is
 *   still assembled by HrLeaveService via loadProfileDisplays
 *   (UserProfile via Prisma) on BOTH paths, unchanged (employees
 *   precedent) — this closure moves the LeaveType/LeaveRequest
 *   read, it does not make listRequests Prisma-free.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a future
 * Rust/SQLx service reuses verbatim, and it gives exact control
 * over the shape traps here: the tenant_id -> tenantId alias,
 * TIMESTAMP(3) without time zone (pg would otherwise parse in the
 * process time zone; `AT TIME ZONE 'UTC'` reproduces Prisma's
 * wall-time-as-UTC reading on any host TZ), and the nested
 * type/employee include. No Decimal column exists on either table
 * (daysPerYear/days are INTEGER), so no money mapping arises.
 * There is no database/schema/hr-leave*.ts yet, so the row types
 * below are declared here in Prisma model order; they must be
 * checked against that schema file when the integration packet
 * adds it (golden proof, DEC-22).
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation policy
 * on "LeaveType" and "LeaveRequest", migration 0002) AND every
 * query — main, joins, count — carries an explicit tenant_id = $1
 * predicate, so a cross-tenant FK target can never surface
 * through the type/employee include. The tenantId argument must
 * come from requireTenantId() (validated request context), never
 * from request input. Note the Prisma path has no tenant filter
 * in the query itself — it relies on RLS alone; the explicit
 * predicate here only narrows to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'hr-leave.reads' closure flag off is the rollback. Selection
 * lives in HrLeaveService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/** LeaveType scalars in Prisma model order. */
export interface LeaveTypeRow {
  tenantId: string;
  id: string;
  name: string;
  code: string;
  daysPerYear: number;
  isPaid: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Employee select of the listRequests include, in select order. */
export interface LeaveRequestEmployeeRow {
  id: string;
  employeeId: string;
  betterAuthUserId: string;
}

/**
 * LeaveRequest scalars in Prisma model order, then the include
 * relations in include-declaration order (type, employee).
 * type/employee are nullable here only for the cross-tenant-FK
 * corner: the tenant-predicated LEFT JOIN yields null where
 * Prisma-under-RLS would also hide the related row; with intact
 * same-tenant FKs (Restrict/Cascade) they are always present.
 */
export interface LeaveRequestRow {
  tenantId: string;
  id: string;
  employeeId: string;
  typeId: string;
  startDate: Date;
  endDate: Date;
  days: number;
  reason: string;
  status: string;
  decisionNote: string | null;
  approvedById: string | null;
  approvedAt: Date | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
  type: LeaveTypeRow | null;
  employee: LeaveRequestEmployeeRow | null;
}

/**
 * LeaveType column list for alias `t`, in Prisma model order,
 * aliased to Prisma field names so the mapped object (and its
 * JSON key order) matches a Prisma row exactly.
 */
function leaveTypeColumns(alias: string, prefix = ''): string[] {
  const col = (name: string, expr?: string): string =>
    `${expr ?? `${alias}.${name}`} AS "${prefix}${name.replace(/"/g, '')}"`;
  return [
    col('tenantId', `${alias}.tenant_id`),
    col('id'),
    col('name'),
    col('code'),
    col('"daysPerYear"'),
    col('"isPaid"'),
    col('"isActive"'),
    col('"createdAt"', `(${alias}."createdAt" AT TIME ZONE 'UTC')`),
    col('"updatedAt"', `(${alias}."updatedAt" AT TIME ZONE 'UTC')`),
  ];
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

/** Map prefixed raw columns to the exact Prisma LeaveType shape. */
function mapLeaveType(row: Record<string, unknown>, prefix = ''): LeaveTypeRow {
  const get = (name: string): unknown => row[`${prefix}${name}`];
  return {
    tenantId: get('tenantId') as string,
    id: get('id') as string,
    name: get('name') as string,
    code: get('code') as string,
    daysPerYear: get('daysPerYear') as number,
    isPaid: get('isPaid') as boolean,
    isActive: get('isActive') as boolean,
    createdAt: toDate(get('createdAt')),
    updatedAt: toDate(get('updatedAt')),
  };
}

/** Map one raw tx.query row to the exact Prisma LeaveType shape. */
export function mapLeaveTypeRow(row: Record<string, unknown>): LeaveTypeRow {
  return mapLeaveType(row);
}

/**
 * Map one raw joined row to the exact Prisma LeaveRequest +
 * include shape. Joined columns arrive prefixed (type__/employee__)
 * to avoid alias collisions with the request's own id/tenantId.
 */
export function mapLeaveRequestRow(
  row: Record<string, unknown>,
): LeaveRequestRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    employeeId: row.employeeId as string,
    typeId: row.typeId as string,
    startDate: toDate(row.startDate),
    endDate: toDate(row.endDate),
    days: row.days as number,
    reason: row.reason as string,
    status: row.status as string,
    decisionNote: row.decisionNote as string | null,
    approvedById: row.approvedById as string | null,
    approvedAt: toNullableDate(row.approvedAt),
    createdById: row.createdById as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    type:
      row['type__id'] === null || row['type__id'] === undefined
        ? null
        : mapLeaveType(row, 'type__'),
    employee:
      row['employee__id'] === null || row['employee__id'] === undefined
        ? null
        : {
            id: row['employee__id'] as string,
            employeeId: row['employee__employeeId'] as string,
            betterAuthUserId: row['employee__betterAuthUserId'] as string,
          },
  };
}

const REQUEST_COLUMNS = [
  'r.tenant_id AS "tenantId"',
  'r.id',
  'r."employeeId"',
  'r."typeId"',
  `(r."startDate" AT TIME ZONE 'UTC') AS "startDate"`,
  `(r."endDate" AT TIME ZONE 'UTC') AS "endDate"`,
  'r.days',
  'r.reason',
  'r.status',
  'r."decisionNote"',
  'r."approvedById"',
  `(r."approvedAt" AT TIME ZONE 'UTC') AS "approvedAt"`,
  'r."createdById"',
  `(r."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(r."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  ...leaveTypeColumns('t', 'type__'),
  'e.id AS "employee__id"',
  'e."employeeId" AS "employee__employeeId"',
  'e."betterAuthUserId" AS "employee__betterAuthUserId"',
].join(', ');

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class HrLeaveDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Leave types list in one read-only tenant transaction. Mirrors
   * the Prisma listTypes exactly: optional isActive equality
   * (undefined = no predicate, false still filters — the service's
   * `!== undefined` check), bare array, createdAt asc. One
   * deliberate deviation: `id ASC` tiebreaker inside
   * previously-unspecified createdAt-tie order.
   */
  async listTypes(
    tenantId: string,
    isActive?: boolean,
  ): Promise<LeaveTypeRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['t.tenant_id = $1'];
        if (isActive !== undefined) {
          params.push(isActive);
          where.push(`t."isActive" = $${params.length}`);
        }
        const rows = await tx.query(
          `SELECT ${leaveTypeColumns('t').join(', ')} FROM "LeaveType" t ` +
            `WHERE ${where.join(' AND ')} ` +
            `ORDER BY t."createdAt" ASC, t.id ASC`,
          params,
        );
        return rows.map(mapLeaveTypeRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Paginated leave requests in one read-only tenant transaction.
   * Mirrors the Prisma listRequests exactly: same optional
   * employeeId/status equality filters (falsy filter = no
   * predicate, as the service's `if (filter.employeeId)` /
   * `if (filter.status)`), same include (full type, employee
   * id/employeeId/betterAuthUserId select), same { data, meta }
   * shape (page/perPage already normalised by the service,
   * identically on both paths), createdAt desc. The service then
   * attaches employee.betterAuthUser.name via loadProfileDisplays
   * on both paths. Data + count run in one transaction (Prisma
   * runs them as two pooled queries; one snapshot can only be
   * more consistent). One deliberate deviation: `id DESC`
   * tiebreaker inside previously-unspecified createdAt-tie order,
   * keeping pagination stable across pages.
   *
   * status is cast to the "LeaveStatus" enum (employees
   * precedent): an invalid status value errors in Postgres
   * (22P02) where Prisma raises its own validation error — the
   * error shape differs on that invalid-input corner, pinned for
   * the golden corpus. Filter values are bound parameters only;
   * the WHERE fragments are fixed strings with internally
   * generated placeholder numbers.
   */
  async listRequests(
    tenantId: string,
    page: number,
    perPage: number,
    employeeId?: string,
    status?: string,
  ): Promise<{
    data: LeaveRequestRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['r.tenant_id = $1'];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        if (employeeId) where.push(`r."employeeId" = ${bind(employeeId)}`);
        if (status) {
          where.push(`r.status = ${bind(status)}::"LeaveStatus"`);
        }
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          `SELECT ${REQUEST_COLUMNS} FROM "LeaveRequest" r ` +
            `LEFT JOIN "LeaveType" t ` +
            `ON t.id = r."typeId" AND t.tenant_id = $1 ` +
            `LEFT JOIN "Employee" e ` +
            `ON e.id = r."employeeId" AND e.tenant_id = $1 ` +
            `WHERE ${whereSql} ` +
            `ORDER BY r."createdAt" DESC, r.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any leave-request count). Count needs no
        // join: filters touch only LeaveRequest columns.
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "LeaveRequest" r ` +
            `WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data: rows.map(mapLeaveRequestRow),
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
