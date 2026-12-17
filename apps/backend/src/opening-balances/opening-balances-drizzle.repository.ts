import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for opening-balances (packet16-H,
 * dual-path flag-off, hr-schedule pattern). Pure read only:
 * getBalances (1 Prisma site). EXCLUSION stays on Prisma
 * pinned (re-affirmed packet20i census: the module's only
 * write site): setBalance — debit/credit money upsert; its
 * account/financialPeriod existence + isClosed loads are
 * write-closure pre-reads feeding it; converting any leg
 * would split the closure across pools. No
 * 'opening-balances.writes' closure until the money gate.
 *
 * Shape pinned to Prisma's findMany + include: full
 * OpeningBalance row (tenantId, id, accountId, periodId,
 * debit, credit, createdAt, updatedAt) plus
 * account { id, name, code } exactly. Decimal(14,2) pinned
 * ::text -> Prisma.Decimal exact, never float; TIMESTAMP(3)
 * AT TIME ZONE 'UTC'. Parameterized pure SQL on tx.query
 * (SQL-first, DEC-1): $1 tenant id, explicit tenant_id = $1
 * on the balance row AND the account join (defence in depth
 * on top of withTenant RLS). Account is a LEFT JOIN so a
 * balance row is never dropped; an RLS-invisible/cross-tenant
 * account maps to null, matching Prisma's include under RLS.
 * Prisma has no orderBy here (unspecified); id ASC only
 * stabilises that unspecified order — golden must compare
 * as a set or accept the stabilisation.
 *
 * Failure contract: errors surface; no silent Prisma
 * fallback. Selection lives in OpeningBalancesService via
 * ClosureFlagsService ('opening-balances.reads'); this
 * repository is flag-agnostic.
 */

export interface OpeningBalanceRow {
  tenantId: string;
  id: string;
  accountId: string;
  periodId: string;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  createdAt: Date;
  updatedAt: Date;
  account: { id: string; name: string; code: string } | null;
}

type Row = Record<string, unknown>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const dec = (v: unknown) => new Prisma.Decimal(v as string);
const date = (v: unknown) =>
  v instanceof Date ? v : new Date(v as string);

export class OpeningBalancesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** All opening balances for a period, with account summary. */
  async getBalances(
    tenantId: string,
    periodId: string,
  ): Promise<OpeningBalanceRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT b.tenant_id AS "tenantId", b.id, b."accountId", ` +
            `b."periodId", b.debit::text AS debit, ` +
            `b.credit::text AS credit, ` +
            `(b."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(b."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
            `a.id AS "account__id", a.name AS "account__name", ` +
            `a.code AS "account__code" ` +
            `FROM "OpeningBalance" b ` +
            `LEFT JOIN "Account" a ON a.id = b."accountId" ` +
            `AND a.tenant_id = $1 ` +
            `WHERE b.tenant_id = $1 AND b."periodId" = $2 ` +
            `ORDER BY b.id ASC`,
          [tenantId, periodId],
        );
        return rows.map((row: Row) => ({
          tenantId: row.tenantId as string,
          id: row.id as string,
          accountId: row.accountId as string,
          periodId: row.periodId as string,
          debit: dec(row.debit),
          credit: dec(row.credit),
          createdAt: date(row.createdAt),
          updatedAt: date(row.updatedAt),
          account:
            row.account__id === null || row.account__id === undefined
              ? null
              : {
                  id: row.account__id as string,
                  name: row.account__name as string,
                  code: row.account__code as string,
                },
        }));
      },
      READ_OPTIONS,
    );
  }
}
