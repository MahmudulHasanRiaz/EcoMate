import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for customer-credit (packet16-G, dual-path
 * flag-off, hr-schedule pattern). Pure reads only — 3 sites:
 * balance aggregate (1), getProfile aggregate (1) + entries
 * page (1).
 *
 * EXCLUSIONS — stay on Prisma pinned: grantFromOverpayment
 * (create inside the payment $transaction) and applyCredit
 * (order/customer row locks, order + balance re-reads feeding
 * the clamped spend — write pre-reads, exactly-once money).
 * The balance() read here is the standalone display read only;
 * it never feeds a write.
 *
 * Shape pinned: entries carry exactly the Prisma findMany
 * scalar set (schema order); amount is ::text ->
 * Prisma.Decimal exact. The aggregate sum is
 * COALESCE(SUM(amount), 0)::text — exact string; the service's
 * existing round2(Number(...)) shaping is shared verbatim on
 * both paths (Prisma _sum null on zero rows maps to the same
 * Number(0)). TIMESTAMP(3) AT TIME ZONE 'UTC'. Ordering mirrors
 * Prisma (createdAt DESC; id DESC only breaks
 * Prisma-unspecified ties).
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1): $1 is
 * the tenant id in every query (explicit tenant_id = $1 defence
 * in depth on top of withTenant RLS). Errors surface; no silent
 * Prisma fallback. Selection lives in CustomerCreditService via
 * ClosureFlagsService ('customer-credit.reads'); this
 * repository is flag-agnostic.
 */

type Col = [field: string, expr?: string, kind?: 'date' | 'dec'];
type Row = Record<string, unknown>;

function cols(alias: string, spec: Col[]): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql =
        k === 'date'
          ? `(${base} AT TIME ZONE 'UTC')`
          : k === 'dec'
            ? `${base}::text`
            : base;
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
          : k === 'dec'
            ? new Prisma.Decimal(v as string)
            : v;
  }
  return out;
}

/** CustomerCreditEntry scalars, schema order. */
const ENTRY: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['customerId'],
  ['orderId'],
  ['paymentId'],
  ['amount', undefined, 'dec'],
  ['reason'],
  ['createdBy'],
  ['createdAt', undefined, 'date'],
];

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

export class CustomerCreditDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async sumText(
    tx: Tx,
    tenantId: string,
    customerId: string,
  ): Promise<string> {
    const rows = await tx.query(
      `SELECT COALESCE(SUM(amount), 0)::text AS total ` +
        `FROM "CustomerCreditEntry" ` +
        `WHERE tenant_id = $1 AND "customerId" = $2`,
      [tenantId, customerId],
    );
    return (rows[0]?.total as string) ?? '0';
  }

  /** Exact balance sum as decimal text ('0' when no entries). */
  async balanceSumText(
    tenantId: string,
    customerId: string,
  ): Promise<string> {
    return this.database.withTenant(
      tenantId,
      (tx) => this.sumText(tx, tenantId, customerId),
      READ_OPTIONS,
    );
  }

  /** getProfile inputs: exact sum text + entries newest-first,
   * one read-only tx (Prisma path runs them concurrently). */
  async profile(
    tenantId: string,
    customerId: string,
  ): Promise<{ sumText: string; entries: any[] }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const sumText = await this.sumText(tx, tenantId, customerId);
        const rows = await tx.query(
          `SELECT ${cols('e', ENTRY)} FROM "CustomerCreditEntry" e ` +
            `WHERE e.tenant_id = $1 AND e."customerId" = $2 ` +
            `ORDER BY e."createdAt" DESC, e.id DESC`,
          [tenantId, customerId],
        );
        return { sumText, entries: rows.map((r) => mapRow(r, ENTRY)) };
      },
      READ_OPTIONS,
    );
  }
}
