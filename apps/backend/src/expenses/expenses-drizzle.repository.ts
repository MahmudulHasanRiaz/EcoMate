import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for expenses (packet15-I, dual-path flag-off,
 * coupons pattern). Covers ONLY the pure admin reads: findAll
 * (page+count), findOne, getSummary (groupBy + category names).
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma:
 * - create/update/remove and their journal-entry writes: money
 *   write transactions, never split across pools. update/remove
 *   only inherit the flipped findOne existence/effective-value
 *   read (coupons precedent; never atomic with it before either,
 *   Decimal read is exact). create's post-transaction re-read
 *   stays inside the write closure on Prisma.
 * - compensation-expense.service: system posting write path.
 * - isAccountingEnabled / category/account/period validation
 *   reads inside create/update: write-closure reads, pinned.
 *
 * Parameterized pure SQL on tx.query (SQL-first): $1 is the
 * tenant id in every query/join/subquery (explicit tenant_id=$1
 * defence in depth on top of withTenant RLS). Nested include
 * (category{account}, paymentAccount, journalEntry{lines{account},
 * period}) is parent-first + IN(...) loads in one read-only tx,
 * assembled in JS — no relational deep-OFFSET, no JOIN fan-out.
 * Cross-tenant (corrupt) relations are invisible under Prisma
 * RLS include; tenant predicates in every IN load narrow to the
 * same rows (category/paymentAccount/journalEntry -> null only
 * where Prisma could also yield null/absent; required category
 * falls back to null in that corrupt case rather than leaking).
 *
 * MONEY: amount/taxAmount DECIMAL(10,2), journal totals/lines
 * DECIMAL(14,2) pinned ::text and mapped via new Prisma.Decimal
 * (exact string, never float; coupons precedent). getSummary
 * keeps the service's existing Number(total)||0 API shape: the
 * SQL sum is ::text, converted once at the same point Prisma's
 * Decimal was Number()-converted — no new float path.
 * TIMESTAMP(3) via AT TIME ZONE 'UTC' (Prisma wall-time-as-UTC).
 * Ordering: expenseDate DESC + id DESC tiebreaker (Prisma ties
 * unspecified); journal lines keep Prisma's unspecified order
 * narrowed by createdAt/id for determinism only within ties.
 * Failure: errors surface, no silent Prisma fallback.
 */

type Row = Record<string, unknown>;
const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;

export function toDecimal(v: unknown): Prisma.Decimal {
  if (v instanceof Prisma.Decimal) return v;
  if (typeof v !== 'string')
    throw new Error(`Expected DECIMAL wire string, got ${typeof v}; refusing float money path`);
  return new Prisma.Decimal(v);
}
const toDate = (v: unknown): Date => (v instanceof Date ? v : new Date(v as string));

const EXPENSE_COLS = [
  'e.tenant_id AS "tenantId"', 'e.id', 'e.description', 'e."categoryId"',
  'e.amount::text AS amount', 'e."taxAmount"::text AS "taxAmount"',
  `(e."expenseDate" AT TIME ZONE 'UTC') AS "expenseDate"`,
  'e."paymentMethod"', 'e."paymentAccountId"', 'e."journalEntryId"',
  'e."referenceNo"', 'e.notes', 'e."receiptUrl"', 'e."sourceType"',
  'e."sourceId"', 'e."createdBy"', 'e."updatedBy"',
  `(e."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(e."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const CATEGORY_COLS = [
  'c.tenant_id AS "tenantId"', 'c.id', 'c.name', 'c.slug', 'c.description',
  'c.icon', 'c.color', 'c."expenseKind"', 'c."isActive"', 'c."sortOrder"',
  `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`, 'c."accountId"',
].join(', ');

function mapAccount(r: Row | undefined) {
  return r ? { id: r.id as string, code: r.code as string, name: r.name as string } : null;
}

export class ExpensesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async assemble(tx: any, tenantId: string, rows: Row[]) {
    if (rows.length === 0) return [];
    const uniq = (vals: unknown[]) => [...new Set(vals.filter(Boolean) as string[])];
    const categoryIds = uniq(rows.map((r) => r.categoryId));
    const paymentAccountIds = uniq(rows.map((r) => r.paymentAccountId));
    const journalIds = uniq(rows.map((r) => r.journalEntryId));

    const categories: Row[] = categoryIds.length
      ? await tx.query(
          `SELECT ${CATEGORY_COLS} FROM "expense_categories" c ` +
            `WHERE c.tenant_id = $1 AND c.id = ANY($2::text[])`,
          [tenantId, categoryIds],
        )
      : [];
    const accountIds = uniq([
      ...paymentAccountIds,
      ...categories.map((c) => c.accountId),
    ]);
    const journals: Row[] = journalIds.length
      ? await tx.query(
          `SELECT j.tenant_id AS "tenantId", j.id, j."entryNo", j."periodId", ` +
            `(j."entryDate" AT TIME ZONE 'UTC') AS "entryDate", j.description, ` +
            `j."totalDebit"::text AS "totalDebit", j."totalCredit"::text AS "totalCredit", ` +
            `j."isOpening", j."referenceNo", j."createdBy", j."updatedBy", ` +
            `(j."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(j."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            `FROM "JournalEntry" j WHERE j.tenant_id = $1 AND j.id = ANY($2::text[])`,
          [tenantId, journalIds],
        )
      : [];
    const lines: Row[] = journalIds.length
      ? await tx.query(
          `SELECT l.tenant_id AS "tenantId", l.id, l."entryId", l."accountId", ` +
            `l.debit::text AS debit, l.credit::text AS credit, l.description, ` +
            `(l."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(l."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            `FROM "JournalEntryLine" l WHERE l.tenant_id = $1 AND l."entryId" = ANY($2::text[]) ` +
            `ORDER BY l."createdAt" ASC, l.id ASC`,
          [tenantId, journalIds],
        )
      : [];
    const allAccountIds = uniq([...accountIds, ...lines.map((l) => l.accountId)]);
    const accounts: Row[] = allAccountIds.length
      ? await tx.query(
          `SELECT a.id, a.code, a.name FROM "Account" a ` +
            `WHERE a.tenant_id = $1 AND a.id = ANY($2::text[])`,
          [tenantId, allAccountIds],
        )
      : [];
    const periodIds = uniq(journals.map((j) => j.periodId));
    const periods: Row[] = periodIds.length
      ? await tx.query(
          `SELECT p.id, p.name FROM "FinancialPeriod" p ` +
            `WHERE p.tenant_id = $1 AND p.id = ANY($2::text[])`,
          [tenantId, periodIds],
        )
      : [];

    const accountById = new Map(accounts.map((a) => [a.id as string, a]));
    const periodById = new Map(periods.map((p) => [p.id as string, p]));
    const categoryById = new Map(categories.map((c) => [c.id as string, c]));
    const linesByEntry = new Map<string, Row[]>();
    for (const l of lines) {
      const list = linesByEntry.get(l.entryId as string) ?? [];
      list.push(l);
      linesByEntry.set(l.entryId as string, list);
    }
    const journalById = new Map(journals.map((j) => [j.id as string, j]));

    return rows.map((r) => {
      const cat = categoryById.get(r.categoryId as string);
      const je = r.journalEntryId
        ? journalById.get(r.journalEntryId as string)
        : undefined;
      return {
        tenantId: r.tenantId as string,
        id: r.id as string,
        description: r.description as string,
        categoryId: r.categoryId as string,
        amount: toDecimal(r.amount),
        taxAmount: toDecimal(r.taxAmount),
        expenseDate: toDate(r.expenseDate),
        paymentMethod: r.paymentMethod as string | null,
        paymentAccountId: r.paymentAccountId as string | null,
        journalEntryId: r.journalEntryId as string | null,
        referenceNo: r.referenceNo as string | null,
        notes: r.notes as string | null,
        receiptUrl: r.receiptUrl as string | null,
        sourceType: r.sourceType as string | null,
        sourceId: r.sourceId as string | null,
        createdBy: r.createdBy as string | null,
        updatedBy: r.updatedBy as string | null,
        createdAt: toDate(r.createdAt),
        updatedAt: toDate(r.updatedAt),
        category: cat
          ? {
              tenantId: cat.tenantId as string,
              id: cat.id as string,
              name: cat.name as string,
              slug: cat.slug as string,
              description: cat.description as string | null,
              icon: cat.icon as string | null,
              color: cat.color as string | null,
              expenseKind: cat.expenseKind as string,
              isActive: cat.isActive as boolean,
              sortOrder: cat.sortOrder as number,
              createdAt: toDate(cat.createdAt),
              updatedAt: toDate(cat.updatedAt),
              accountId: cat.accountId as string | null,
              account: cat.accountId
                ? mapAccount(accountById.get(cat.accountId as string))
                : null,
            }
          : null,
        paymentAccount: r.paymentAccountId
          ? mapAccount(accountById.get(r.paymentAccountId as string))
          : null,
        journalEntry: je
          ? {
              tenantId: je.tenantId as string,
              id: je.id as string,
              entryNo: je.entryNo as string,
              periodId: je.periodId as string,
              entryDate: toDate(je.entryDate),
              description: je.description as string,
              totalDebit: toDecimal(je.totalDebit),
              totalCredit: toDecimal(je.totalCredit),
              isOpening: je.isOpening as boolean,
              referenceNo: je.referenceNo as string | null,
              createdBy: je.createdBy as string | null,
              updatedBy: je.updatedBy as string | null,
              createdAt: toDate(je.createdAt),
              updatedAt: toDate(je.updatedAt),
              lines: (linesByEntry.get(je.id as string) ?? []).map((l) => ({
                tenantId: l.tenantId as string,
                id: l.id as string,
                entryId: l.entryId as string,
                accountId: l.accountId as string,
                debit: toDecimal(l.debit),
                credit: toDecimal(l.credit),
                description: l.description as string | null,
                createdAt: toDate(l.createdAt),
                updatedAt: toDate(l.updatedAt),
                account: mapAccount(accountById.get(l.accountId as string)),
              })),
              period: periodById.has(je.periodId as string)
                ? {
                    id: je.periodId as string,
                    name: periodById.get(je.periodId as string)!.name as string,
                  }
                : null,
            }
          : null,
      };
    });
  }

  async findAll(
    tenantId: string,
    page: number,
    perPage: number,
    categoryId?: string,
    from?: Date,
    to?: Date,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const conds = ['e.tenant_id = $1'];
        const params: unknown[] = [tenantId];
        if (categoryId) { params.push(categoryId); conds.push(`e."categoryId" = $${params.length}`); }
        if (from) { params.push(from.toISOString()); conds.push(`e."expenseDate" >= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`); }
        if (to) { params.push(to.toISOString()); conds.push(`e."expenseDate" <= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`); }
        const where = conds.join(' AND ');
        const rows = await tx.query(
          `SELECT ${EXPENSE_COLS} FROM "Expense" e WHERE ${where} ` +
            `ORDER BY e."expenseDate" DESC, e.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Expense" e WHERE ${where}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);
        return {
          data: await this.assemble(tx, tenantId, rows),
          meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
        };
      },
      READ_OPTIONS,
    );
  }

  async findOne(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${EXPENSE_COLS} FROM "Expense" e ` +
            `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        return (await this.assemble(tx, tenantId, rows))[0];
      },
      READ_OPTIONS,
    );
  }

  /** Mirrors getSummary: groupBy categoryId sum(amount)/count + names. */
  async getSummary(tenantId: string, from?: Date, to?: Date) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const conds = ['tenant_id = $1'];
        const params: unknown[] = [tenantId];
        if (from) { params.push(from.toISOString()); conds.push(`"expenseDate" >= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`); }
        if (to) { params.push(to.toISOString()); conds.push(`"expenseDate" <= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`); }
        const grouped = await tx.query(
          `SELECT "categoryId", sum(amount)::text AS "sumAmount", count(*)::text AS cnt ` +
            `FROM "Expense" WHERE ${conds.join(' AND ')} GROUP BY "categoryId"`,
          params,
        );
        const categoryIds = grouped.map((g: Row) => g.categoryId as string);
        const categories: Row[] = categoryIds.length
          ? await tx.query(
              `SELECT c.id, c.name, c.slug, c."accountId" FROM "expense_categories" c ` +
                `WHERE c.tenant_id = $1 AND c.id = ANY($2::text[])`,
              [tenantId, categoryIds],
            )
          : [];
        const accountIds = [...new Set(categories.map((c) => c.accountId).filter(Boolean) as string[])];
        const accounts: Row[] = accountIds.length
          ? await tx.query(
              `SELECT a.id, a.code, a.name FROM "Account" a ` +
                `WHERE a.tenant_id = $1 AND a.id = ANY($2::text[])`,
              [tenantId, accountIds],
            )
          : [];
        const accountById = new Map(accounts.map((a) => [a.id as string, a]));
        const catMap = new Map(
          categories.map((c) => [
            c.id as string,
            {
              id: c.id as string,
              name: c.name as string,
              slug: c.slug as string,
              account: c.accountId
                ? mapAccount(accountById.get(c.accountId as string))
                : null,
            },
          ]),
        );
        return grouped.map((g: Row) => ({
          category: catMap.get(g.categoryId as string) || {
            id: g.categoryId as string,
            name: (g.categoryId as string).slice(0, 8),
            slug: 'unknown',
          },
          // Same single Number() conversion point as the Prisma path.
          total: g.sumAmount === null ? 0 : Number(toDecimal(g.sumAmount)) || 0,
          count: Number(g.cnt ?? 0),
        }));
      },
      READ_OPTIONS,
    );
  }
}
