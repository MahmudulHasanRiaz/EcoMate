import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for financial-periods (packet16-G,
 * dual-path flag-off, hr-schedule pattern). Pure reads only —
 * 2 sites: findAll (1), findOne (1).
 *
 * EXCLUSIONS — stay on Prisma pinned: create (overlap pre-read
 * inside its $transaction), closePeriod/openPeriod (period +
 * journal-count pre-reads feeding the state flip),
 * ensureYearPeriods/ensureCurrentYearPeriods/
 * ensurePeriodCovering and findCoveringPeriod (its read feeds
 * period creation on the journal-posting path — a write
 * pre-read, never split from the create it guards).
 *
 * Shape pinned: exactly the Prisma scalar set (schema order,
 * same PERIOD shape as accounting.reads). TIMESTAMP(3) AT TIME
 * ZONE 'UTC'. Ordering mirrors Prisma (startDate DESC; id ASC
 * only breaks Prisma-unspecified ties). No money columns.
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1): $1 is
 * the tenant id in every query (explicit tenant_id = $1 defence
 * in depth on top of withTenant RLS). Errors surface; no silent
 * Prisma fallback. Selection lives in FinancialPeriodsService
 * via ClosureFlagsService ('financial-periods.reads'); this
 * repository is flag-agnostic. findOne returns null when
 * missing (service maps to the same NotFoundException).
 */

type Col = [field: string, expr?: string, kind?: 'date'];
type Row = Record<string, unknown>;

const PERIOD: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['name'],
  ['startDate', undefined, 'date'],
  ['endDate', undefined, 'date'],
  ['isClosed'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

function cols(alias: string, spec: Col[]): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql = k === 'date' ? `(${base} AT TIME ZONE 'UTC')` : base;
      return `${sql} AS "${f}"`;
    })
    .join(', ');
}

function mapRow(row: Row, spec: Col[]): any {
  const out: Row = {};
  for (const [f, , k] of spec) {
    const v = row[f];
    out[f] =
      v === null || v === undefined
        ? null
        : k === 'date'
          ? v instanceof Date
            ? v
            : new Date(v as string)
          : v;
  }
  return out;
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class FinancialPeriodsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async listPeriods(tenantId: string): Promise<any[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('p', PERIOD)} FROM "FinancialPeriod" p ` +
            `WHERE p.tenant_id = $1 ` +
            `ORDER BY p."startDate" DESC, p.id ASC`,
          [tenantId],
        );
        return rows.map((r) => mapRow(r, PERIOD));
      },
      READ_OPTIONS,
    );
  }

  async findPeriod(tenantId: string, id: string): Promise<any | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('p', PERIOD)} FROM "FinancialPeriod" p ` +
            `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length === 0 ? null : mapRow(rows[0], PERIOD);
      },
      READ_OPTIONS,
    );
  }
}
