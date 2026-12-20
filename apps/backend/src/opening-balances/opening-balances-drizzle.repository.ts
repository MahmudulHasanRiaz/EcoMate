import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import { moneyToString, roundMoney } from '../common/finance/money';

/**
 * Drizzle read path for opening-balances (packet16-H,
 * dual-path flag-off, hr-schedule pattern). Pure read:
 * getBalances (1 Prisma site).
 *
 * Packet22-A money closure 'opening-balances.set-balance'
 * (flag OFF, granular key — never a coarse '.writes'):
 * setBalance whole closure in ONE withTenant money tx —
 * account/financialPeriod existence + isClosed pre-reads and
 * the debit/credit upsert move together, never split across
 * pools. Exact money (DEC-13): DTO numbers enter via their
 * shortest decimal string, roundMoney HALF_UP once at the
 * persist boundary, bound as numeric text — never float
 * arithmetic. Exactly-once: the schema unique
 * (accountId, periodId) is the ON CONFLICT target (it is not
 * tenant-scoped in schema.prisma; account/period ids are
 * globally unique PKs and both pre-reads are tenant-scoped,
 * plus the DO UPDATE carries a tenant_id guard so a
 * cross-tenant conflict row can never be overwritten — it
 * surfaces as coded P2002 instead). updatedAt uses the DB
 * clock (Prisma @updatedAt used the app clock; same instant
 * class, documented divergence). 23505/23503 map to coded
 * P2002/P2003; guard messages mirror the Prisma path.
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

const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string; cause?: { code?: string } })?.code;
  const causeCode = (err as { cause?: { code?: string } })?.cause?.code;
  const sqlstate = code === '23505' || code === '23503' ? code : causeCode;
  if (sqlstate === '23505')
    throw codedError('P2002', 'Unique constraint failed', err);
  if (sqlstate === '23503')
    throw codedError('P2003', 'Foreign key constraint failed', err);
  throw err;
}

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

  /**
   * setBalance money closure (packet22-A). The both/zero
   * debit-credit guards stay in the service (shared by both
   * paths, evaluated before selection); everything from the
   * account/period pre-reads to the upsert runs here in one
   * money tx. Return shape = Prisma upsert scalar row.
   */
  async setBalance(
    tenantId: string,
    dto: { accountId: string; periodId: string; debit: number; credit: number },
  ): Promise<Omit<OpeningBalanceRow, 'account'>> {
    const debit = moneyToString(roundMoney(String(dto.debit)));
    const credit = moneyToString(roundMoney(String(dto.credit)));
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const accounts = await tx.query(
            `SELECT id FROM "Account" ` +
              `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, dto.accountId],
          );
          if (!accounts.length) {
            throw new NotFoundException(
              `Account with ID ${dto.accountId} not found`,
            );
          }
          const periods = await tx.query(
            `SELECT id, "isClosed" FROM "FinancialPeriod" ` +
              `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, dto.periodId],
          );
          if (!periods.length) {
            throw new NotFoundException(
              `Financial period with ID ${dto.periodId} not found`,
            );
          }
          if (periods[0].isClosed) {
            throw new BadRequestException(
              'Cannot modify opening balances for a closed period',
            );
          }
          const rows = await tx.query(
            `INSERT INTO "OpeningBalance" ` +
              `(tenant_id, id, "accountId", "periodId", debit, credit, ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric, ` +
              `${NOW_UTC}, ${NOW_UTC}) ` +
              `ON CONFLICT ("accountId", "periodId") DO UPDATE SET ` +
              `debit = EXCLUDED.debit, credit = EXCLUDED.credit, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE "OpeningBalance".tenant_id = $1 ` +
              `RETURNING tenant_id AS "tenantId", id, "accountId", ` +
              `"periodId", debit::text AS debit, credit::text AS credit, ` +
              `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
              `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
            [tenantId, randomUUID(), dto.accountId, dto.periodId, debit, credit],
          );
          if (!rows.length) {
            throw codedError(
              'P2002',
              'Unique constraint failed on the fields: (`accountId`,`periodId`)',
            );
          }
          const row = rows[0] as Row;
          return {
            tenantId: row.tenantId as string,
            id: row.id as string,
            accountId: row.accountId as string,
            periodId: row.periodId as string,
            debit: dec(row.debit),
            credit: dec(row.credit),
            createdAt: date(row.createdAt),
            updatedAt: date(row.updatedAt),
          };
        } catch (err) {
          rethrowMapped(err);
        }
      },
      MONEY_OPTIONS,
    );
  }
}
