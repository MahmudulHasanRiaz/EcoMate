import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle path for financial-periods (packet16-G reads;
 * packet18-B writes, dual-path flag-off, categories pattern).
 * Reads ('financial-periods.reads'): findAll, findOne.
 * Writes ('financial-periods.writes', 8 sites): create (overlap
 * pre-read + INSERT, one tx), closePeriod (period + journal
 * count + flip, one tx), openPeriod (period + flip, one tx),
 * findCoveringPeriod (the write pre-read ensurePeriodCovering
 * feeds into create; each leg its own tx exactly as Prisma).
 * ensureYearPeriods/ensureCurrentYearPeriods/
 * ensurePeriodCovering orchestration stays in the service and
 * delegates to the dual-path create/findCoveringPeriod, so the
 * Conflict/P2002 existing-period handling is unchanged. No
 * money/stock/settlement surface (journalEntry count only).
 * 23505 (tenant/start/end unique race) -> coded P2002, exactly
 * what ensureYearPeriods/ensurePeriodCovering catch on Prisma;
 * update returning 0 -> coded P2025. id app-generated;
 * createdAt=updatedAt=(now() AT TIME ZONE 'UTC') on insert,
 * updatedAt bumped on close/open (@updatedAt parity).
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

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
/** Bound instant -> TIMESTAMP(3) wall-time-as-UTC (Prisma parity). */
const dateBind = (n: number) => `($${n}::timestamptz AT TIME ZONE 'UTC')`;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

export interface CreatePeriodInput {
  name: string;
  startDate: Date;
  endDate: Date;
}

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

  /** create leg: overlap pre-read + INSERT, one tx (Prisma order). */
  async createPeriod(tenantId: string, input: CreatePeriodInput): Promise<any> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const overlapping = await tx.query(
          `SELECT p.id FROM "FinancialPeriod" p ` +
            `WHERE p.tenant_id = $1 ` +
            `AND p."startDate" <= ${dateBind(2)} ` +
            `AND p."endDate" >= ${dateBind(3)} LIMIT 1`,
          [
            tenantId,
            input.endDate.toISOString(),
            input.startDate.toISOString(),
          ],
        );
        if (overlapping.length > 0) {
          throw new ConflictException(
            'A financial period already exists for this date range',
          );
        }
        try {
          const rows = await tx.query(
            `INSERT INTO "FinancialPeriod" AS p ` +
              `(tenant_id, id, name, "startDate", "endDate", "isClosed", ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, ${dateBind(4)}, ${dateBind(5)}, $6, ` +
              `${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${cols('p', PERIOD)}`,
            [
              tenantId,
              randomUUID(),
              input.name,
              input.startDate.toISOString(),
              input.endDate.toISOString(),
              false,
            ],
          );
          return mapRow(rows[0], PERIOD);
        } catch (err) {
          if ((err as { code?: string })?.code === '23505') {
            throw codedError(
              'P2002',
              'Unique constraint failed (FinancialPeriod tenant/start/end)',
              err,
            );
          }
          throw err;
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** close leg: period + journal count + flip, one tx. */
  async closePeriod(tenantId: string, id: string): Promise<any> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const periods = await tx.query(
          `SELECT ${cols('p', PERIOD)} FROM "FinancialPeriod" p ` +
            `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (periods.length === 0) {
          throw new NotFoundException(
            `Financial period with ID ${id} not found`,
          );
        }
        if (periods[0].isClosed) {
          throw new BadRequestException('Financial period is already closed');
        }
        const counts = await tx.query(
          `SELECT count(*)::text AS cnt FROM "JournalEntry" j ` +
            `WHERE j.tenant_id = $1 AND j."periodId" = $2`,
          [tenantId, id],
        );
        if (Number(counts[0]?.cnt ?? 0) === 0) {
          throw new BadRequestException(
            'Cannot close a financial period with no journal entries',
          );
        }
        return this.flip(tx, tenantId, id, true);
      },
      WRITE_OPTIONS,
    );
  }

  /** open leg: period + flip, one tx. */
  async openPeriod(tenantId: string, id: string): Promise<any> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const periods = await tx.query(
          `SELECT ${cols('p', PERIOD)} FROM "FinancialPeriod" p ` +
            `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (periods.length === 0) {
          throw new NotFoundException(
            `Financial period with ID ${id} not found`,
          );
        }
        if (!periods[0].isClosed) {
          throw new BadRequestException('Financial period is already open');
        }
        return this.flip(tx, tenantId, id, false);
      },
      WRITE_OPTIONS,
    );
  }

  private async flip(
    tx: { query: (t: string, p?: unknown[]) => Promise<Row[]> },
    tenantId: string,
    id: string,
    isClosed: boolean,
  ): Promise<any> {
    const rows = await tx.query(
      `UPDATE "FinancialPeriod" AS p SET "isClosed" = $3, ` +
        `"updatedAt" = ${NOW_UTC} ` +
        `WHERE p.tenant_id = $1 AND p.id = $2 ` +
        `RETURNING ${cols('p', PERIOD)}`,
      [tenantId, id, isClosed],
    );
    if (rows.length === 0) {
      throw codedError('P2025', 'Record to update not found (FinancialPeriod)');
    }
    return mapRow(rows[0], PERIOD);
  }

  /**
   * Covering-period write pre-read (ensurePeriodCovering): own
   * read-only tx, exactly the Prisma leg it replaces; the create
   * it may feed is the dual-path createPeriod above.
   */
  async findCoveringPeriod(tenantId: string, date: Date): Promise<any | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('p', PERIOD)} FROM "FinancialPeriod" p ` +
            `WHERE p.tenant_id = $1 ` +
            `AND p."startDate" <= ${dateBind(2)} ` +
            `AND p."endDate" >= ${dateBind(2)} ` +
            `ORDER BY p."startDate" DESC, p.id ASC LIMIT 1`,
          [tenantId, date.toISOString()],
        );
        return rows.length === 0 ? null : mapRow(rows[0], PERIOD);
      },
      READ_OPTIONS,
    );
  }
}
