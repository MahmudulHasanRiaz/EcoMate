import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for hr-schedule (packet15-D, dual-path
 * flag-off, tags pattern). Pure reads only: getSchedule
 * (employee existence + open WeeklyOff rows) and getHistory
 * (existence + EmploymentHistory page/count). setSchedule stays
 * on Prisma pinned, including its ensureEmployee load and the
 * $transaction — a write closure must never split across pools.
 *
 * Shape/PII pinned, no widening: WeeklyOff selects exactly the
 * Prisma select { dayOfWeek, note }; EmploymentHistory exactly
 * { id, field, oldValue, newValue, effectiveFrom,
 * changedBy { firstName, lastName } }; employee existence is a
 * bare SELECT 1 (narrower than Prisma's full-row load, whose
 * fields the read paths never use).
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1): $1 is
 * the tenant id in every query/join (explicit tenant_id = $1
 * defence in depth on top of withTenant RLS), effectiveFrom AT
 * TIME ZONE 'UTC' to reproduce Prisma's TIMESTAMP(3)
 * wall-time-as-UTC reading on any host TZ. changedBy is a LEFT
 * JOIN with its own tenant predicate: under RLS a cross-tenant
 * profile is invisible to Prisma's include (null), and the
 * explicit predicate narrows to the same rows.
 *
 * Ordering mirrors Prisma: WeeklyOff has no orderBy on either
 * path (note pick among multiple noted rows is unspecified in
 * both); history is effectiveFrom DESC with id ASC tiebreaker
 * only ordering Prisma-unspecified ties.
 *
 * Failure contract: errors surface; no silent Prisma fallback.
 * Selection lives in HrScheduleService via ClosureFlagsService
 * ('hr-schedule.reads'); this repository is flag-agnostic.
 * Returns null when the employee does not exist (service maps
 * to the same NotFoundException as the Prisma path).
 */

export interface WeeklyOffRow {
  dayOfWeek: number;
  note: string | null;
}

export interface EmploymentHistoryRow {
  id: string;
  field: string;
  oldValue: string | null;
  newValue: string | null;
  effectiveFrom: Date;
  changedBy: { firstName: string; lastName: string } | null;
}

type Row = Record<string, unknown>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class HrScheduleDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async employeeExists(
    tx: { query: (sql: string, params?: unknown[]) => Promise<Row[]> },
    tenantId: string,
    employeeId: string,
  ): Promise<boolean> {
    const rows = await tx.query(
      `SELECT 1 AS ok FROM "Employee" ` +
        `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
      [tenantId, employeeId],
    );
    return rows.length > 0;
  }

  /** Open WeeklyOff rows, or null when employee not found. */
  async getScheduleRows(
    tenantId: string,
    employeeId: string,
  ): Promise<WeeklyOffRow[] | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        if (!(await this.employeeExists(tx, tenantId, employeeId))) {
          return null;
        }
        const rows = await tx.query(
          `SELECT "dayOfWeek", note FROM "WeeklyOff" ` +
            `WHERE tenant_id = $1 AND "employeeId" = $2 ` +
            `AND "effectiveTo" IS NULL`,
          [tenantId, employeeId],
        );
        return rows.map((row) => ({
          dayOfWeek: row.dayOfWeek as number,
          note: row.note as string | null,
        }));
      },
      READ_OPTIONS,
    );
  }

  /** History page + count in one read-only tx, or null when
   * employee not found. Same skip/take arithmetic as Prisma. */
  async getHistoryPage(
    tenantId: string,
    employeeId: string,
    page: number,
    perPage: number,
  ): Promise<{ data: EmploymentHistoryRow[]; total: number } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        if (!(await this.employeeExists(tx, tenantId, employeeId))) {
          return null;
        }
        const rows = await tx.query(
          `SELECT h.id, h.field, h."oldValue", h."newValue", ` +
            `(h."effectiveFrom" AT TIME ZONE 'UTC') AS "effectiveFrom", ` +
            `u."firstName" AS "changedBy__firstName", ` +
            `u."lastName" AS "changedBy__lastName" ` +
            `FROM "EmploymentHistory" h ` +
            // UserProfile model is @@map("User"): physical table name.
            `LEFT JOIN "User" u ON u.id = h."changedById" ` +
            `AND u.tenant_id = $1 ` +
            `WHERE h.tenant_id = $1 AND h."employeeId" = $2 ` +
            `ORDER BY h."effectiveFrom" DESC, h.id ASC ` +
            `LIMIT $3 OFFSET $4`,
          [tenantId, employeeId, perPage, (page - 1) * perPage],
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "EmploymentHistory" ` +
            `WHERE tenant_id = $1 AND "employeeId" = $2`,
          [tenantId, employeeId],
        );
        return {
          data: rows.map((row) => ({
            id: row.id as string,
            field: row.field as string,
            oldValue: row.oldValue as string | null,
            newValue: row.newValue as string | null,
            effectiveFrom:
              row.effectiveFrom instanceof Date
                ? row.effectiveFrom
                : new Date(row.effectiveFrom as string),
            changedBy:
              row.changedBy__firstName === null ||
              row.changedBy__firstName === undefined
                ? null
                : {
                    firstName: row.changedBy__firstName as string,
                    lastName: row.changedBy__lastName as string,
                  },
          })),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }
}
