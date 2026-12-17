import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for expense categories (packet4, dual-path
 * flag-off, tags/suppliers pattern). Covers findAll + findOne reads
 * only; create/update/remove stay on Prisma (update/remove only
 * inherit the flipped findOne existence check — they were never
 * atomic with it on the Prisma path either, suppliers precedent).
 * Expense money writes/reads are NOT touched here: the only
 * "Expense" access is the _count.expenses row count, no amount
 * column is ever selected, so there is no Decimal surface in this
 * closure at all.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps
 * in this table: the @@map("expense_categories") table name (NOT
 * "ExpenseCategory"), the tenant_id -> tenantId alias, TIMESTAMP(3)
 * without time zone (pg would otherwise parse in the process time
 * zone; `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC
 * reading on any host TZ), accountId declared AFTER the timestamps
 * in the Prisma model (key order), and the include shape
 * { _count: { expenses }, account: { id, code, name } }.
 *
 * There is no database/schema/expense-category.ts yet, so the row
 * types below are declared here in Prisma model order; they must be
 * checked against that schema file when the integration packet adds
 * it (golden proof, DEC-22).
 *
 * _count.expenses counts "Expense" rows (the
 * ExpenseCategory.expenses relation is Expense[]). It is a
 * correlated count subquery in the same statement as the parent row
 * (brands/categories/tags precedent), never a LEFT JOIN + GROUP BY
 * (fan-out risk — the account LEFT JOIN below is to-one and cannot
 * fan out). The subquery carries its own tenant_id = $1 predicate:
 * Prisma's _count runs under RLS on "Expense", so a (corrupt)
 * cross-tenant expense pointing at this category is already
 * invisible there — the explicit predicate only narrows to the same
 * rows, defence-in-depth.
 *
 * account is a LEFT JOIN on "Account" with the tenant predicate in
 * the ON clause (employees precedent): accountId null, or pointing
 * at a cross-tenant account (invisible under RLS on the Prisma
 * path), both map to account: null — exactly Prisma's include
 * result. The FK is ON DELETE SET NULL, so a dangling accountId
 * should not exist; if one did, Prisma would also return null.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "expense_categories", "Expense" and "Account", migration
 * 0002_rls_and_tenant_guards) AND every query/subquery/join carries
 * an explicit tenant_id = $1 predicate. The tenantId argument must
 * come from requireTenantId() (validated request context), never
 * from request input. Note the Prisma path has NO tenant filter in
 * the query itself — it relies on RLS alone; the explicit
 * predicates here only narrow to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'expense-categories.reads' closure flag off is the rollback.
 * Selection lives in ExpenseCategoriesService via
 * ClosureFlagsService; this repository is flag-agnostic.
 */

/**
 * Row shape returned to callers. Identical to the Prisma
 * ExpenseCategory row: { tenantId, id, name, slug, description,
 * icon, color, expenseKind, isActive, sortOrder, createdAt: Date,
 * updatedAt: Date, accountId }. Reads additionally carry
 * _count.expenses and account (see ExpenseCategoryWithIncludeRow).
 */
export interface ExpenseCategoryRow {
  tenantId: string;
  id: string;
  name: string;
  slug: string;
  description: string | null;
  icon: string | null;
  color: string | null;
  expenseKind: string;
  isActive: boolean;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
  accountId: string | null;
}

/**
 * Column list in Prisma model order, aliased to Prisma field names
 * so the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 * accountId sits after the timestamps, as in the model.
 */
const EXPENSE_CATEGORY_COLUMNS = [
  'ec.tenant_id AS "tenantId"',
  'ec.id',
  'ec.name',
  'ec.slug',
  'ec.description',
  'ec.icon',
  'ec.color',
  'ec."expenseKind"',
  'ec."isActive"',
  'ec."sortOrder"',
  `(ec."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(ec."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'ec."accountId"',
].join(', ');

/**
 * _count.expenses as a correlated subquery over "Expense".
 * count(*) is bigint; ::text pins the wire type and Number()
 * restores the JS number Prisma's _count returns (exact to 2^53,
 * far beyond any expense count). $1 is the tenant id in every
 * query below.
 */
const EXPENSES_COUNT =
  `(SELECT count(*)::text FROM "Expense" e ` +
  `WHERE e.tenant_id = $1 AND e."categoryId" = ec.id) ` +
  `AS "expensesCount"`;

/**
 * account { id, code, name } select, aliased so it cannot collide
 * with the category's own id/name columns. All three are null when
 * the LEFT JOIN misses (accountId null or cross-tenant account).
 */
const ACCOUNT_COLUMNS = [
  'a.id AS "account__id"',
  'a.code AS "account__code"',
  'a.name AS "account__name"',
].join(', ');

const ACCOUNT_JOIN =
  `LEFT JOIN "Account" a ON a.id = ec."accountId" AND a.tenant_id = $1`;

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from
  // a fake or a future driver change — normalise so callers always
  // get the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma ExpenseCategory row. */
export function mapExpenseCategoryRow(
  row: Record<string, unknown>,
): ExpenseCategoryRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    description: (row.description ?? null) as string | null,
    icon: (row.icon ?? null) as string | null,
    color: (row.color ?? null) as string | null,
    expenseKind: row.expenseKind as string,
    isActive: row.isActive as boolean,
    sortOrder: row.sortOrder as number,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    accountId: (row.accountId ?? null) as string | null,
  };
}

/**
 * Read row: Prisma include { _count: { select: { expenses } },
 * account: { select: { id, code, name } } } — include key order
 * preserved (_count before account, as in the service's include).
 */
export type ExpenseCategoryWithIncludeRow = ExpenseCategoryRow & {
  _count: { expenses: number };
  account: { id: string; code: string; name: string } | null;
};

function mapExpenseCategoryWithIncludeRow(
  row: Record<string, unknown>,
): ExpenseCategoryWithIncludeRow {
  return {
    ...mapExpenseCategoryRow(row),
    _count: { expenses: Number(row.expensesCount ?? 0) },
    // a.id is a non-null PK when the join hits, so null = no account
    // (accountId null or cross-tenant), matching Prisma's null.
    account:
      row.account__id == null
        ? null
        : {
            id: row.account__id as string,
            code: row.account__code as string,
            name: row.account__name as string,
          },
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class ExpenseCategoriesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Full list in one read-only tenant transaction. Mirrors the
   * Prisma findAll exactly: no filter, no pagination/meta (the
   * service returns the bare array), _count.expenses + account
   * include, sortOrder asc. One deliberate deviation: `id ASC`
   * tiebreaker (skill: every list ordering gets a unique
   * tiebreaker) — sortOrder defaults to 0 and is NOT unique, so
   * ties are the common case and Prisma's order among them is
   * unspecified; the tiebreaker only pins what Prisma leaves
   * undefined. Golden comparison must therefore be tie-aware.
   */
  async findAll(tenantId: string): Promise<ExpenseCategoryWithIncludeRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${EXPENSE_CATEGORY_COLUMNS}, ${EXPENSES_COUNT}, ` +
            `${ACCOUNT_COLUMNS} ` +
            `FROM "expense_categories" ec ${ACCOUNT_JOIN} ` +
            `WHERE ec.tenant_id = $1 ` +
            `ORDER BY ec."sortOrder" ASC, ec.id ASC`,
          [tenantId],
        );
        return rows.map(mapExpenseCategoryWithIncludeRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single row by id within the tenant, with _count.expenses +
   * account — or null (service throws the identical 404).
   * Wrong-tenant id = null, never an existence leak.
   */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<ExpenseCategoryWithIncludeRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${EXPENSE_CATEGORY_COLUMNS}, ${EXPENSES_COUNT}, ` +
            `${ACCOUNT_COLUMNS} ` +
            `FROM "expense_categories" ec ${ACCOUNT_JOIN} ` +
            `WHERE ec.tenant_id = $1 AND ec.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0
          ? mapExpenseCategoryWithIncludeRow(rows[0])
          : null;
      },
      READ_OPTIONS,
    );
  }
}
