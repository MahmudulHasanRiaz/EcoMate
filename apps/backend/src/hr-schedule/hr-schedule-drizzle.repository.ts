import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for hr-schedule (packet15-D, dual-path
 * flag-off, tags pattern). Pure reads only: getSchedule
 * (employee existence + open WeeklyOff rows) and getHistory
 * (existence + EmploymentHistory page/count). Writes
 * (packet17-F, 'hr-schedule.writes'): setSchedule, one
 * read-write withTenant tx (see write section below).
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

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** pg 23505->P2002, 23503->P2003; anything else rethrows raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505' || code === '23503') {
    const mapped = new Error(
      code === '23505'
        ? 'Unique constraint failed (hr-schedule)'
        : 'Foreign key constraint failed (hr-schedule)',
    ) as Error & { code: string; cause?: unknown };
    mapped.code = code === '23505' ? 'P2002' : 'P2003';
    mapped.cause = err;
    throw mapped;
  }
  throw err;
}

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

  // ── Writes (packet17-F, 'hr-schedule.writes') ──────────────────
  // setSchedule as ONE read-write withTenant tx folding
  // ensureEmployee in (designations.writes pattern). Validation
  // stays in the service (single source) via a pure callback
  // invoked after the employee check, preserving the Prisma
  // path's error order (missing employee 404 before invalid
  // days 400). Behaviour preserved exactly, including the quirk
  // that re-setting the SAME days closes the open rows without
  // recreating them or writing history, and clearing all days
  // writes no history. effectiveFrom/effectiveTo use tx now()
  // (one instant, as the Prisma path's single `now`); WeeklyOff
  // updatedAt bumped on close (@updatedAt client-side).

  async setSchedule(
    tenantId: string,
    employeeId: string,
    note: string | undefined,
    actorId: string | null | undefined,
    prepare: () => number[],
  ): Promise<{ days: number[] }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        if (!(await this.employeeExists(tx, tenantId, employeeId))) {
          throw new NotFoundException('Employee not found');
        }
        const newDays = prepare();
        const open = await tx.query(
          `SELECT "dayOfWeek" FROM "WeeklyOff" ` +
            `WHERE tenant_id = $1 AND "employeeId" = $2 ` +
            `AND "effectiveTo" IS NULL`,
          [tenantId, employeeId],
        );
        const oldDays = [
          ...new Set(open.map((r) => r.dayOfWeek as number)),
        ].sort((a, b) => a - b);

        if (open.length > 0) {
          await tx.query(
            `UPDATE "WeeklyOff" SET "effectiveTo" = ${NOW_UTC}, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE tenant_id = $1 AND "employeeId" = $2 ` +
              `AND "effectiveTo" IS NULL`,
            [tenantId, employeeId],
          );
        }

        if (
          newDays.length > 0 &&
          JSON.stringify(oldDays) !== JSON.stringify(newDays)
        ) {
          try {
            for (const day of newDays) {
              await tx.query(
                `INSERT INTO "WeeklyOff" ` +
                  `(tenant_id, id, "employeeId", "dayOfWeek", ` +
                  `"effectiveFrom", "effectiveTo", "createdById", note, ` +
                  `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, ` +
                  `${NOW_UTC}, NULL, $5, $6, ${NOW_UTC}, ${NOW_UTC})`,
                [
                  tenantId,
                  randomUUID(),
                  employeeId,
                  day,
                  actorId ?? null,
                  note ?? null,
                ],
              );
            }
            await tx.query(
              `INSERT INTO "EmploymentHistory" ` +
                `(tenant_id, id, "employeeId", field, "oldValue", ` +
                `"newValue", "effectiveFrom", "changedById", "createdAt") ` +
                `VALUES ($1, $2, $3, 'weekly_off'::"EmploymentHistoryField", ` +
                `$4, $5, ${NOW_UTC}, $6, ${NOW_UTC})`,
              [
                tenantId,
                randomUUID(),
                employeeId,
                JSON.stringify(oldDays),
                JSON.stringify(newDays),
                actorId ?? null,
              ],
            );
          } catch (err) {
            rethrowMapped(err);
          }
        }

        return { days: newDays };
      },
      WRITE_OPTIONS,
    );
  }
}
