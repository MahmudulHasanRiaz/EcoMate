import { randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle path for expenses (packet15-I reads; packet18-B
 * writes, dual-path flag-off, categories/combos pattern).
 * Reads ('expenses.reads'): findAll (page+count), findOne,
 * getSummary (groupBy + category names). Writes
 * ('expenses.writes', 13 sites): the NON-JOURNAL branches of
 * create (category/account/accounting-setting validation +
 * INSERT + assembled re-read, one tx) and update (existing +
 * category/account validation + UPDATE, one tx), and remove
 * (existing + unlink + journal DELETE + expense DELETE, one
 * tx; no computation). Money is Decimal(10,2) PASS-THROUGH
 * only: DTO numbers bind as exact decimal text ::numeric
 * (String(v), combos precedent), returned ::text ->
 * Prisma.Decimal; NO arithmetic anywhere in this closure
 * (the update journal-decision Number() comparisons mirror
 * the Prisma service's change detection only).
 *
 * PINNED to Prisma (test-pinned in the writes spec): every
 * journal leg — create with accounting on + category account
 * + payment account (period check, total = amount + taxAmount
 * computation, EXP-JE counter upsert, journal entry + lines,
 * journalEntryId link) and update that would recompute a
 * journal (newTotal arithmetic, entry + line rewrites). The
 * repository detects that branch inside its tx BEFORE any
 * write and returns the 'journal-pinned' marker; the service
 * then runs the untouched Prisma closure, which re-validates
 * authoritatively. No write ever splits across pools and no
 * Drizzle error falls back — the marker is a deterministic
 * pre-write route, not an error fallback. Also pinned:
 * compensation-expense.service (round2 computation,
 * exactly-once source unique, caller Prisma tx).
 * 23503 (category/payment-account FK race) -> coded P2003,
 * 23505 -> P2002, missing/other-tenant update/remove ->
 * service NotFound / coded P2025 as Prisma surfaced them.
 * Deviation: a SystemSetting read ERROR surfaces here (tx
 * abort) where Prisma isAccountingEnabled swallowed it to
 * false; a missing/false setting behaves identically.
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
const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** Exact decimal text for a DTO number (no arithmetic, see header). */
const decParam = (v: number | null | undefined): string | null =>
  v === null || v === undefined ? null : String(v);

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (Expense)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (Expense)', err);
  }
  throw err;
}

export interface CreateExpenseInput {
  description: string;
  categoryId: string;
  amount: number;
  taxAmount?: number;
  expenseDate: Date;
  paymentMethod?: string;
  paymentAccountId?: string;
  referenceNo?: string;
  notes?: string;
  receiptUrl?: string;
}

export type UpdateExpenseInput = Partial<CreateExpenseInput>;

export type CreateExpenseResult =
  { kind: 'created'; expense: unknown } | { kind: 'journal-pinned' };

export function toDecimal(v: unknown): Prisma.Decimal {
  if (v instanceof Prisma.Decimal) return v;
  if (typeof v !== 'string')
    throw new Error(
      `Expected DECIMAL wire string, got ${typeof v}; refusing float money path`,
    );
  return new Prisma.Decimal(v);
}
const toDate = (v: unknown): Date =>
  v instanceof Date ? v : new Date(v as string);

const EXPENSE_COLS = [
  'e.tenant_id AS "tenantId"',
  'e.id',
  'e.description',
  'e."categoryId"',
  'e.amount::text AS amount',
  'e."taxAmount"::text AS "taxAmount"',
  `(e."expenseDate" AT TIME ZONE 'UTC') AS "expenseDate"`,
  'e."paymentMethod"',
  'e."paymentAccountId"',
  'e."journalEntryId"',
  'e."referenceNo"',
  'e.notes',
  'e."receiptUrl"',
  'e."sourceType"',
  'e."sourceId"',
  'e."createdBy"',
  'e."updatedBy"',
  `(e."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(e."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const CATEGORY_COLS = [
  'c.tenant_id AS "tenantId"',
  'c.id',
  'c.name',
  'c.slug',
  'c.description',
  'c.icon',
  'c.color',
  'c."expenseKind"',
  'c."isActive"',
  'c."sortOrder"',
  `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'c."accountId"',
].join(', ');

function mapAccount(r: Row | undefined) {
  return r
    ? { id: r.id as string, code: r.code as string, name: r.name as string }
    : null;
}

export class ExpensesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async assemble(tx: any, tenantId: string, rows: Row[]) {
    if (rows.length === 0) return [];
    const uniq = (vals: unknown[]) => [
      ...new Set(vals.filter(Boolean) as string[]),
    ];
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
    const allAccountIds = uniq([
      ...accountIds,
      ...lines.map((l) => l.accountId),
    ]);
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
        if (categoryId) {
          params.push(categoryId);
          conds.push(`e."categoryId" = $${params.length}`);
        }
        if (from) {
          params.push(from.toISOString());
          conds.push(
            `e."expenseDate" >= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`,
          );
        }
        if (to) {
          params.push(to.toISOString());
          conds.push(
            `e."expenseDate" <= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`,
          );
        }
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
        if (from) {
          params.push(from.toISOString());
          conds.push(
            `"expenseDate" >= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`,
          );
        }
        if (to) {
          params.push(to.toISOString());
          conds.push(
            `"expenseDate" <= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`,
          );
        }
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
        const accountIds = [
          ...new Set(
            categories.map((c) => c.accountId).filter(Boolean) as string[],
          ),
        ];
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

  /** Category validation leg (Prisma order/messages). */
  private async requireCategory(
    tx: any,
    tenantId: string,
    categoryId: string,
  ): Promise<{ accountId: string | null }> {
    const rows = await tx.query(
      `SELECT c.id, c."accountId" FROM "expense_categories" c ` +
        `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
      [tenantId, categoryId],
    );
    if (rows.length === 0) {
      throw new NotFoundException(`Expense category ${categoryId} not found`);
    }
    return { accountId: rows[0].accountId as string | null };
  }

  /** Payment-account validation leg (asset-type, Prisma order). */
  private async requirePaymentAccount(
    tx: any,
    tenantId: string,
    paymentAccountId: string,
  ): Promise<void> {
    const rows = await tx.query(
      `SELECT a.id, a.type::text AS type FROM "Account" a ` +
        `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
      [tenantId, paymentAccountId],
    );
    if (rows.length === 0) {
      throw new NotFoundException(
        `Payment account ${paymentAccountId} not found`,
      );
    }
    if (rows[0].type !== 'asset') {
      throw new BadRequestException(
        'Payment account must be an Asset-type account (Cash/Bank)',
      );
    }
  }

  /**
   * create leg (non-journal branch): category -> payment
   * account -> accounting setting, in Prisma order; journal
   * branch returns the marker BEFORE any write (service runs
   * the pinned Prisma closure). Otherwise INSERT + assembled
   * re-read in the same tx (Prisma re-read was post-tx).
   */
  async createExpense(
    tenantId: string,
    input: CreateExpenseInput,
    userId?: string,
  ): Promise<CreateExpenseResult> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const cat = await this.requireCategory(tx, tenantId, input.categoryId);
        if (input.paymentAccountId) {
          await this.requirePaymentAccount(
            tx,
            tenantId,
            input.paymentAccountId,
          );
        }
        const settings = await tx.query(
          `SELECT s.value FROM "SystemSetting" s ` +
            `WHERE s.tenant_id = $1 AND s.key = $2 LIMIT 1`,
          [tenantId, 'accounting_enabled'],
        );
        const accountingEnabled = settings[0]?.value === 'true';
        if (accountingEnabled && cat.accountId && input.paymentAccountId) {
          return { kind: 'journal-pinned' } as const;
        }
        try {
          const rows = await tx.query(
            `INSERT INTO "Expense" AS e ` +
              `(tenant_id, id, description, "categoryId", amount, ` +
              `"taxAmount", "expenseDate", "paymentMethod", ` +
              `"paymentAccountId", "journalEntryId", "referenceNo", ` +
              `notes, "receiptUrl", "sourceType", "sourceId", ` +
              `"createdBy", "updatedBy", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric, ` +
              `($7::timestamptz AT TIME ZONE 'UTC'), $8, $9, NULL, ` +
              `$10, $11, $12, NULL, NULL, $13, NULL, ` +
              `${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${EXPENSE_COLS}`,
            [
              tenantId,
              randomUUID(),
              input.description,
              input.categoryId,
              decParam(input.amount),
              decParam(input.taxAmount ?? 0),
              new Date(input.expenseDate).toISOString(),
              input.paymentMethod ?? null,
              input.paymentAccountId ?? null,
              input.referenceNo ?? null,
              input.notes ?? null,
              input.receiptUrl ?? null,
              userId ?? null,
            ],
          );
          const expense = (await this.assemble(tx, tenantId, rows))[0];
          return { kind: 'created', expense } as const;
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * update leg (non-journal branch): existing (service
   * NotFound parity) -> category -> payment account, Prisma
   * order; journal-recompute branch returns the marker BEFORE
   * any write. Undefined fields stripped, explicit null binds
   * NULL, updatedAt always bumped (@updatedAt parity, incl.
   * empty data). Reload stays the service findOne (reads
   * closure), exactly as on the Prisma path.
   */
  async updateExpense(
    tenantId: string,
    id: string,
    input: UpdateExpenseInput,
    userId?: string,
  ): Promise<'updated' | 'journal-pinned'> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existingRows = await tx.query(
          `SELECT e.id, e.amount::text AS amount, ` +
            `e."taxAmount"::text AS "taxAmount", e."categoryId", ` +
            `e."paymentAccountId", e."journalEntryId", ` +
            `(e."expenseDate" AT TIME ZONE 'UTC') AS "expenseDate" ` +
            `FROM "Expense" e ` +
            `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (existingRows.length === 0) {
          throw new NotFoundException(`Expense with ID ${id} not found`);
        }
        const existing = existingRows[0];
        if (input.categoryId) {
          await this.requireCategory(tx, tenantId, input.categoryId);
        }
        if (input.paymentAccountId) {
          await this.requirePaymentAccount(
            tx,
            tenantId,
            input.paymentAccountId,
          );
        }
        // Journal-recompute decision: identical change detection
        // to the Prisma service (comparisons only, no write
        // arithmetic); a hit pins the whole update to Prisma.
        const amountChanged =
          input.amount != null &&
          Number(input.amount) !== Number(existing.amount);
        const taxChanged =
          input.taxAmount != null &&
          Number(input.taxAmount) !== Number(existing.taxAmount ?? 0);
        const categoryChanged =
          input.categoryId != null && input.categoryId !== existing.categoryId;
        const paymentAccountChanged =
          input.paymentAccountId != null &&
          input.paymentAccountId !== existing.paymentAccountId;
        const dateChanged =
          input.expenseDate != null &&
          new Date(input.expenseDate).getTime() !==
            toDate(existing.expenseDate).getTime();
        if (
          existing.journalEntryId &&
          (amountChanged ||
            taxChanged ||
            categoryChanged ||
            paymentAccountChanged ||
            dateChanged)
        ) {
          return 'journal-pinned' as const;
        }
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const bind = (value: unknown, cast = '') => {
          params.push(value);
          return `$${params.length}${cast}`;
        };
        if (input.description !== undefined)
          sets.push(`description = ${bind(input.description)}`);
        if (input.categoryId !== undefined)
          sets.push(`"categoryId" = ${bind(input.categoryId)}`);
        if (input.amount !== undefined)
          sets.push(`amount = ${bind(decParam(input.amount), '::numeric')}`);
        if (input.taxAmount !== undefined)
          sets.push(
            `"taxAmount" = ${bind(decParam(input.taxAmount), '::numeric')}`,
          );
        if (input.expenseDate !== undefined)
          sets.push(
            `"expenseDate" = (${bind(new Date(input.expenseDate).toISOString())}::timestamptz AT TIME ZONE 'UTC')`,
          );
        if (input.paymentMethod !== undefined)
          sets.push(`"paymentMethod" = ${bind(input.paymentMethod)}`);
        if (input.paymentAccountId !== undefined)
          sets.push(`"paymentAccountId" = ${bind(input.paymentAccountId)}`);
        if (input.referenceNo !== undefined)
          sets.push(`"referenceNo" = ${bind(input.referenceNo)}`);
        if (input.notes !== undefined)
          sets.push(`notes = ${bind(input.notes)}`);
        if (input.receiptUrl !== undefined)
          sets.push(`"receiptUrl" = ${bind(input.receiptUrl)}`);
        if (userId !== undefined) sets.push(`"updatedBy" = ${bind(userId)}`);
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "Expense" AS e SET ${sets.join(', ')} ` +
              `WHERE e.tenant_id = $1 AND e.id = $2 RETURNING e.id`,
            params,
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to update not found (Expense)');
          }
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowMapped(err);
        }
        return 'updated' as const;
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * remove leg: existing (service NotFound parity) -> unlink
   * -> journal DELETE (lines cascade; 0 rows -> P2025, Prisma
   * RLS-delete parity) -> expense DELETE, one tx. No money
   * computation; amounts are never read.
   */
  async removeExpense(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT e.id, e."journalEntryId" FROM "Expense" e ` +
            `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (existing.length === 0) {
          throw new NotFoundException(`Expense with ID ${id} not found`);
        }
        const journalEntryId = existing[0].journalEntryId as string | null;
        if (journalEntryId) {
          await tx.query(
            `UPDATE "Expense" AS e SET "journalEntryId" = NULL, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE e.tenant_id = $1 AND e.id = $2 RETURNING e.id`,
            [tenantId, id],
          );
          const deleted = await tx.query(
            `DELETE FROM "JournalEntry" AS j ` +
              `WHERE j.tenant_id = $1 AND j.id = $2 RETURNING j.id`,
            [tenantId, journalEntryId],
          );
          if (deleted.length === 0) {
            throw codedError(
              'P2025',
              'Record to delete not found (JournalEntry)',
            );
          }
        }
        const rows = await tx.query(
          `DELETE FROM "Expense" AS e ` +
            `WHERE e.tenant_id = $1 AND e.id = $2 RETURNING e.id`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to delete not found (Expense)');
        }
      },
      WRITE_OPTIONS,
    );
  }
}
