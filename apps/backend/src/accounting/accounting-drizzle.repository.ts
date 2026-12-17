import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for accounting (packet11-E, dual-path
 * flag-off, stock pattern). READ-ONLY cluster ONLY — 8 sites:
 * findAllEntries data+count (2), getEntry (1), accountLedger
 * account+lines (2), trialBalance / profitAndLoss / balanceSheet
 * raw aggregates (3, previously $queryRawUnsafe with NO tenant
 * predicate — RLS only; here tenant_id = $1 explicit on account,
 * line and entry joins, period bound as $2).
 *
 * EXCLUSIONS — stay on Prisma: createEntry/deleteEntry and their
 * guard reads (period/accounts/linked-expense), the whole
 * payment-journal posting service (reads feed journal writes;
 * incl. ensureAccount system-account create and anchor updates
 * — legs of the exactly-once journal posting closure, never
 * split out), AccountingEnabledGuard setting read (gate, own
 * closure). No money write, no secret column.
 * Packet20f census: accounting has NO safe config/status/notes
 * write — every write site is journal posting/amounts or an
 * anchor leg of it, all PINNED. No 'accounting.writes' closure
 * is created; do not register one until a non-money write
 * exists.
 *
 * SQL-first parameterized pure SQL, withTenant RLS + explicit
 * tenant_id = $1 everywhere. Decimal (entry totals, line
 * debit/credit, aggregate sums) pinned ::text -> Prisma.Decimal
 * exact string for row shapes; aggregate report rows keep the
 * exact legacy keys and the service's Number(...) shaping is
 * shared verbatim on both paths. TIMESTAMP(3) AT TIME ZONE
 * 'UTC', enums ::text, parent-first bounded child queries
 * (entries page -> lines+account by = ANY(ids), never deep
 * join pagination). Id tiebreakers inside previously
 * unspecified order (entryDate/createdAt desc, ledger entryDate
 * asc). Errors surface; flag-off is the rollback.
 */

type Kind = 'date' | 'date?' | 'dec' | 'dec?';
type Col = [field: string, expr?: string, kind?: Kind];
type Row = Record<string, unknown>;

function cols(alias: string, spec: Col[], prefix = ''): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql =
        k === 'date' || k === 'date?'
          ? `(${base} AT TIME ZONE 'UTC')`
          : k === 'dec' || k === 'dec?'
            ? `${base}::text`
            : base;
      return `${sql} AS "${prefix}${f}"`;
    })
    .join(', ');
}

function mapRow(row: Row, spec: Col[], prefix = ''): any {
  const out: Row = {};
  for (const [f, , k] of spec) {
    const v = row[`${prefix}${f}`];
    out[f] =
      v === null || v === undefined
        ? null
        : k === 'date' || k === 'date?'
          ? v instanceof Date
            ? v
            : new Date(v as string)
          : k === 'dec' || k === 'dec?'
            ? new Prisma.Decimal(v as string)
            : v;
  }
  return out;
}

const ACCOUNT: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['code'],
  ['name'],
  ['type', '@.type::text'],
  ['parentId'],
  ['description'],
  ['isActive'],
  ['isGroup'],
  ['isSystem'],
  ['createdBy'],
  ['updatedBy'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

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

const ENTRY: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['entryNo'],
  ['periodId'],
  ['entryDate', undefined, 'date'],
  ['description'],
  ['totalDebit', undefined, 'dec'],
  ['totalCredit', undefined, 'dec'],
  ['isOpening'],
  ['referenceNo'],
  ['createdBy'],
  ['updatedBy'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const LINE: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['entryId'],
  ['accountId'],
  ['debit', undefined, 'dec'],
  ['credit', undefined, 'dec'],
  ['description'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

export function selectAccountingReads(
  flags: ClosureFlagsService | undefined,
  repository: AccountingDrizzleRepository | undefined,
): { repository: AccountingDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('accounting.reads', tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "accounting.reads" is enabled but DatabaseService is not ' +
        'wired into AccountingModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export class AccountingDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Entries (page or single) with period + lines{account}, parent-first. */
  private async entriesWithLines(
    tx: Tx,
    tenantId: string,
    entryRows: Row[],
  ): Promise<any[]> {
    const entries = entryRows.map((r) => ({
      ...mapRow(r, ENTRY),
      lines: [] as any[],
      period: r['per__id'] == null ? null : mapRow(r, PERIOD, 'per__'),
    }));
    if (entries.length === 0) return entries;
    const lineRows = await tx.query(
      `SELECT ${cols('l', LINE)}, ${cols('a', ACCOUNT, 'acc__')} ` +
        `FROM "JournalEntryLine" l LEFT JOIN "Account" a ` +
        `ON a.id = l."accountId" AND a.tenant_id = $1 ` +
        `WHERE l.tenant_id = $1 AND l."entryId" = ANY($2) ` +
        `ORDER BY l.id ASC`,
      [tenantId, entries.map((e) => e.id)],
    );
    const byEntry = new Map(entries.map((e) => [e.id, e]));
    for (const r of lineRows) {
      const line = {
        ...mapRow(r, LINE),
        account: r['acc__id'] == null ? null : mapRow(r, ACCOUNT, 'acc__'),
      };
      byEntry.get(line.entryId)?.lines.push(line);
    }
    return entries;
  }

  private entrySelect(where: string): string {
    return (
      `SELECT ${cols('e', ENTRY)}, ${cols('p', PERIOD, 'per__')} ` +
      `FROM "JournalEntry" e LEFT JOIN "FinancialPeriod" p ` +
      `ON p.id = e."periodId" AND p.tenant_id = $1 WHERE ${where}`
    );
  }

  async listEntries(
    tenantId: string,
    page: number,
    perPage: number,
    periodId?: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let where = 'e.tenant_id = $1';
        if (periodId) {
          params.push(periodId);
          where += ` AND e."periodId" = $${params.length}`;
        }
        const rows = await tx.query(
          `${this.entrySelect(where)} ORDER BY e."entryDate" DESC, ` +
            `e."createdAt" DESC, e.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );
        const countWhere = where.replaceAll('e.', '');
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "JournalEntry" WHERE ${countWhere}`,
          params,
        );
        return {
          data: await this.entriesWithLines(tx, tenantId, rows),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  async getEntry(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `${this.entrySelect('e.tenant_id = $1 AND e.id = $2')} LIMIT 1`,
          [tenantId, id],
        );
        if (!rows[0]) return null;
        const [entry] = await this.entriesWithLines(tx, tenantId, rows);
        return entry;
      },
      READ_OPTIONS,
    );
  }

  async accountLedger(tenantId: string, accountId: string, periodId?: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const accRows = await tx.query(
          `SELECT ${cols('a', ACCOUNT)} FROM "Account" a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
          [tenantId, accountId],
        );
        if (!accRows[0]) return null;
        const params: unknown[] = [tenantId, accountId];
        let periodFilter = '';
        if (periodId) {
          params.push(periodId);
          periodFilter = ` AND e."periodId" = $${params.length}`;
        }
        const lineRows = await tx.query(
          `SELECT ${cols('l', LINE)}, e."entryNo" AS "ent__entryNo", ` +
            `(e."entryDate" AT TIME ZONE 'UTC') AS "ent__entryDate", ` +
            `e.description AS "ent__description" ` +
            `FROM "JournalEntryLine" l JOIN "JournalEntry" e ` +
            `ON e.id = l."entryId" AND e.tenant_id = $1 ` +
            `WHERE l.tenant_id = $1 AND l."accountId" = $2${periodFilter} ` +
            `ORDER BY e."entryDate" ASC, l.id ASC`,
          params,
        );
        return {
          account: mapRow(accRows[0], ACCOUNT),
          lines: lineRows.map((r) => ({
            ...mapRow(r, LINE),
            entry: {
              entryNo: r['ent__entryNo'] as string,
              entryDate:
                r['ent__entryDate'] instanceof Date
                  ? r['ent__entryDate']
                  : new Date(r['ent__entryDate'] as string),
              description: r['ent__description'] as string,
            },
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Legacy report aggregates, tenant-scoped; sums ::text exact. */
  private async reportRows(
    tenantId: string,
    periodId: string,
    kind: 'trial' | 'pnl' | 'bs',
  ): Promise<Row[]> {
    const typeFilter =
      kind === 'pnl'
        ? `AND a.type::text IN ('income', 'expense') `
        : kind === 'bs'
          ? `AND a.type::text IN ('asset', 'liability', 'equity') `
          : '';
    const sums =
      kind === 'trial'
        ? `COALESCE(SUM(CASE WHEN je.id IS NOT NULL AND je."periodId" = $2 THEN jel.debit ELSE 0 END), 0)::text AS total_debit, ` +
          `COALESCE(SUM(CASE WHEN je.id IS NOT NULL AND je."periodId" = $2 THEN jel.credit ELSE 0 END), 0)::text AS total_credit`
        : `COALESCE(SUM(CASE WHEN je.id IS NOT NULL AND je."periodId" = $2 THEN jel.debit - jel.credit ELSE 0 END), 0)::text AS balance`;
    return this.database.withTenant(
      tenantId,
      async (tx) =>
        tx.query(
          `SELECT a.type::text AS type, a.id AS account_id, ` +
            `a.code AS account_code, a.name AS account_name, ${sums} ` +
            `FROM "Account" a ` +
            `LEFT JOIN "JournalEntryLine" jel ON jel."accountId" = a.id AND jel.tenant_id = $1 ` +
            `LEFT JOIN "JournalEntry" je ON je.id = jel."entryId" AND je.tenant_id = $1 ` +
            `WHERE a.tenant_id = $1 AND a."isActive" = true ${typeFilter}` +
            `GROUP BY a.id, a.code, a.name, a.type ORDER BY a.code ASC, a.id ASC`,
          [tenantId, periodId],
        ),
      READ_OPTIONS,
    );
  }

  trialBalanceRows(tenantId: string, periodId: string) {
    return this.reportRows(tenantId, periodId, 'trial');
  }
  profitAndLossRows(tenantId: string, periodId: string) {
    return this.reportRows(tenantId, periodId, 'pnl');
  }
  balanceSheetRows(tenantId: string, periodId: string) {
    return this.reportRows(tenantId, periodId, 'bs');
  }
}
