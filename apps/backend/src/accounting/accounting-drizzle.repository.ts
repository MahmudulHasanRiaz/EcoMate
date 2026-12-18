import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  addMoney,
  money,
  moneyToString,
  roundMoney,
  type MoneyValue,
} from '../common/finance/money';
import { dhakaDateParts } from '../common/utils/dhaka-time';
import {
  COURIER_CLEARING_ACCOUNT_CODE,
  COURIER_CLEARING_ACCOUNT_NAME,
  SETTING_ACCOUNTING_ENABLED,
} from '../courier-settlement/courier-settlement.constants';
import {
  COD_SKIP_REASON,
  ORDER_PAYMENT_REFERENCE_PREFIX,
  PAYROLL_PAYMENT_REFERENCE_PREFIX,
  REFUND_REFERENCE_SUFFIX,
  REVERSAL_REFERENCE_SUFFIX,
  SALARY_EXPENSE_ACCOUNT_CODE,
  SALARY_EXPENSE_ACCOUNT_NAME,
  SUPPLIER_PAYABLE_ACCOUNT_CODE,
  SUPPLIER_PAYABLE_ACCOUNT_NAME,
  SUPPLIER_PAYMENT_REFERENCE_PREFIX,
} from './payment-journal.constants';
import { isCourierSettledCodReceipt } from './payment-journal.entry';
import type { CreateJournalEntryDto } from './dto/create-journal-entry.dto';

/**
 * Drizzle read path for accounting (packet11-E, dual-path
 * flag-off, stock pattern). READ-ONLY cluster ONLY — 8 sites:
 * findAllEntries data+count (2), getEntry (1), accountLedger
 * account+lines (2), trialBalance / profitAndLoss / balanceSheet
 * raw aggregates (3, previously raw-unsafe Prisma query with NO tenant
 * predicate — RLS only; here tenant_id = $1 explicit on account,
 * line and entry joins, period bound as $2).
 *
 * Packet22-B money closure ('accounting.journal-posting',
 * flag-off, below): createEntry/deleteEntry + payment-journal
 * posting. Packet34-A converts the exclusions: 'accounting.gate'
 * (guard + standalone isEnabled) and 'accounting.backfill-scan'. No 'accounting.writes'
 * coarse closure is created; the granular money key only.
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

  // ── Money closure methods (packet22-B) ──────────────────────

  async createEntry(
    tenantId: string,
    dto: CreateJournalEntryDto,
    userId?: string,
  ) {
    // Line-shape checks + exact balance, same precedence/messages
    // as AccountingService.createEntry's Prisma path.
    if (!dto.lines || dto.lines.length === 0) {
      throw new BadRequestException(
        'Journal entry must have at least one line',
      );
    }
    const legs: ExactLeg[] = dto.lines.map((line) => {
      if (line.debit > 0 && line.credit > 0) {
        throw new BadRequestException('Line cannot have both debit and credit');
      }
      if (line.debit === 0 && line.credit === 0) {
        throw new BadRequestException('Line must have either debit or credit');
      }
      return {
        accountId: line.accountId,
        debit: roundMoney(String(line.debit)),
        credit: roundMoney(String(line.credit)),
        description: line.description,
      };
    });
    const totalDebit = legs.reduce((s, l) => addMoney(s, l.debit), money('0'));
    const totalCredit = legs.reduce(
      (s, l) => addMoney(s, l.credit),
      money('0'),
    );
    if (!totalDebit.isEqualTo(totalCredit)) {
      throw new BadRequestException('Total debit must equal total credit');
    }
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          return await this.createEntryTx(tx, tenantId, {
            periodId: dto.periodId,
            entryDate: new Date(dto.entryDate),
            description: dto.description,
            referenceNo: dto.referenceNo ?? null,
            createdBy: userId ?? null,
            legs,
            totalDebit,
            totalCredit,
          });
        } catch (err) {
          rethrowMappedAcc(err);
        }
      },
      MONEY_OPTIONS,
    );
  }

  private async createEntryTx(
    tx: Tx,
    tenantId: string,
    input: {
      periodId: string;
      entryDate: Date;
      description: string;
      referenceNo: string | null;
      createdBy: string | null;
      legs: ExactLeg[];
      totalDebit: MoneyValue;
      totalCredit: MoneyValue;
    },
  ) {
    const periodRows = await tx.query(
      `SELECT ${cols('p', PERIOD)} FROM "FinancialPeriod" p ` +
        `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
      [tenantId, input.periodId],
    );
    const period = periodRows[0] ? mapRow(periodRows[0], PERIOD) : null;
    if (!period) {
      throw new NotFoundException(
        `Financial period with ID ${input.periodId} not found`,
      );
    }
    if (period.isClosed) {
      throw new BadRequestException(
        'Cannot post entry to a closed financial period',
      );
    }
    const accountIds = input.legs.map((l) => l.accountId);
    const accountRows = await tx.query(
      `SELECT ${cols('a', ACCOUNT)} FROM "Account" a ` +
        `WHERE a.tenant_id = $1 AND a.id = ANY($2)`,
      [tenantId, accountIds],
    );
    const accounts = accountRows.map((r) => mapRow(r, ACCOUNT));
    const foundIds = new Set(accounts.map((a) => a.id as string));
    for (const accountId of accountIds) {
      if (!foundIds.has(accountId)) {
        throw new NotFoundException(`Account with ID ${accountId} not found`);
      }
    }
    const groupAccount = accounts.find((a) => a.isGroup);
    if (groupAccount) {
      throw new BadRequestException(
        `Account "${groupAccount.name}" (${groupAccount.code}) is a group account and cannot be posted to directly`,
      );
    }
    if (
      input.entryDate < period.startDate ||
      input.entryDate > period.endDate
    ) {
      throw new BadRequestException(
        'Entry date must be within the financial period',
      );
    }
    const { year, month, day } = dhakaDateParts(input.entryDate);
    const dateStr = `${String(year).slice(2)}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
    const counterRows = await tx.query(
      `INSERT INTO "OrderCounter" (tenant_id, date, family, seq) ` +
        `VALUES ($1, $2, 'JE', 1) ` +
        `ON CONFLICT (tenant_id, date, family) ` +
        `DO UPDATE SET seq = "OrderCounter".seq + 1 ` +
        `RETURNING date, seq`,
      [tenantId, dateStr],
    );
    const entryNo = `JE-${counterRows[0].date as string}-${String(counterRows[0].seq as number).padStart(4, '0')}`;
    const entryRows = await tx.query(
      `INSERT INTO "JournalEntry" (tenant_id, id, "entryNo", "periodId", ` +
        `"entryDate", description, "totalDebit", "totalCredit", "isOpening", ` +
        `"referenceNo", "createdBy", "createdAt", "updatedAt") VALUES ` +
        `($1, gen_random_uuid(), $2, $3, ($4::timestamptz AT TIME ZONE 'UTC'), ` +
        `$5, $6::numeric, $7::numeric, false, $8, $9, ${NOW_UTC}, ${NOW_UTC}) ` +
        `RETURNING ${cols('e', ENTRY).replaceAll('e.', '"JournalEntry".')}`,
      [
        tenantId,
        entryNo,
        input.periodId,
        input.entryDate.toISOString(),
        input.description,
        moneyToString(input.totalDebit),
        moneyToString(input.totalCredit),
        input.referenceNo,
        input.createdBy,
      ],
    );
    const entry = mapRow(entryRows[0], ENTRY);
    const accountById = new Map(accounts.map((a) => [a.id as string, a]));
    const lines: unknown[] = [];
    for (const leg of input.legs) {
      const lineRows = await tx.query(
        `INSERT INTO "JournalEntryLine" (tenant_id, id, "entryId", ` +
          `"accountId", debit, credit, description, "createdAt", "updatedAt") ` +
          `VALUES ($1, gen_random_uuid(), $2, $3, $4::numeric, $5::numeric, ` +
          `$6, ${NOW_UTC}, ${NOW_UTC}) ` +
          `RETURNING ${cols('l', LINE).replaceAll('l.', '"JournalEntryLine".')}`,
        [
          tenantId,
          entry.id,
          leg.accountId,
          moneyToString(leg.debit),
          moneyToString(leg.credit),
          leg.description ?? null,
        ],
      );
      lines.push({
        ...mapRow(lineRows[0], LINE),
        account: accountById.get(leg.accountId) ?? null,
      });
    }
    return { ...entry, lines, period };
  }

  async deleteEntry(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `SELECT ${cols('e', ENTRY)} FROM "JournalEntry" e ` +
              `WHERE e.tenant_id = $1 AND e.id = $2 FOR UPDATE`,
            [tenantId, id],
          );
          if (!rows[0]) {
            throw new NotFoundException(
              `Journal entry with ID ${id} not found`,
            );
          }
          const linked = await tx.query(
            `SELECT description FROM "Expense" ` +
              `WHERE tenant_id = $1 AND "journalEntryId" = $2 LIMIT 1`,
            [tenantId, id],
          );
          if (linked[0]) {
            throw new BadRequestException(
              `Cannot delete journal entry linked to expense "${(linked[0].description as string).slice(0, 50)}". Delete the expense first.`,
            );
          }
          const deleted = await tx.query(
            `DELETE FROM "JournalEntry" WHERE tenant_id = $1 AND id = $2 ` +
              `RETURNING ${cols('e', ENTRY).replaceAll('e.', '"JournalEntry".')}`,
            [tenantId, id],
          );
          if (!deleted[0])
            throw codedErrorAcc(
              'P2025',
              'Record to delete not found (JournalEntry)',
            );
          return mapRow(deleted[0], ENTRY);
        } catch (err) {
          rethrowMappedAcc(err);
        }
      },
      MONEY_OPTIONS,
    );
  }

  // ── Payment-journal posting (same closure) ──────────────────

  private async journalEnabledTx(tx: Tx, tenantId: string): Promise<boolean> {
    const rows = await tx.query(
      `SELECT value FROM "SystemSetting" WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
      [tenantId, SETTING_ACCOUNTING_ENABLED],
    );
    return rows[0]?.value === 'true';
  }

  private async ensureAccountTx(
    tx: Tx,
    tenantId: string,
    code: string,
    name: string,
    type: string,
  ): Promise<string> {
    await tx.query(
      `INSERT INTO "Account" (tenant_id, id, code, name, type, "isGroup", ` +
        `"isSystem", "createdAt", "updatedAt") VALUES ($1, gen_random_uuid(), ` +
        `$2, $3, $4::"AccountType", false, true, ${NOW_UTC}, ${NOW_UTC}) ` +
        `ON CONFLICT (tenant_id, code) DO NOTHING`,
      [tenantId, code, name, type],
    );
    const rows = await tx.query(
      `SELECT id FROM "Account" WHERE tenant_id = $1 AND code = $2 LIMIT 1`,
      [tenantId, code],
    );
    return rows[0].id as string;
  }

  private async ensurePeriodTx(
    tx: Tx,
    tenantId: string,
    date: Date,
  ): Promise<{ id: string; name: string; isClosed: boolean } | null> {
    const findCovering = async () => {
      const rows = await tx.query(
        `SELECT id, name, "isClosed" FROM "FinancialPeriod" ` +
          `WHERE tenant_id = $1 ` +
          `AND "startDate" <= ($2::timestamptz AT TIME ZONE 'UTC') ` +
          `AND "endDate" >= ($2::timestamptz AT TIME ZONE 'UTC') ` +
          `ORDER BY "startDate" DESC LIMIT 1`,
        [tenantId, date.toISOString()],
      );
      return rows[0]
        ? {
            id: rows[0].id as string,
            name: rows[0].name as string,
            isClosed: rows[0].isClosed as boolean,
          }
        : null;
    };
    const covering = await findCovering();
    if (covering) return covering;
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth();
    const startDate = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
    const endDate = new Date(Date.UTC(year, month + 1, 0, 23, 59, 59, 999));
    // Replicate FinancialPeriodsService.create's overlap refusal:
    // an overlapping (non-covering) admin period blocks the lazy
    // month create and the fallback find returns null.
    const overlap = await tx.query(
      `SELECT id FROM "FinancialPeriod" WHERE tenant_id = $1 ` +
        `AND "startDate" <= ($2::timestamptz AT TIME ZONE 'UTC') ` +
        `AND "endDate" >= ($3::timestamptz AT TIME ZONE 'UTC') LIMIT 1`,
      [tenantId, endDate.toISOString(), startDate.toISOString()],
    );
    if (overlap[0]) return findCovering();
    const inserted = await tx.query(
      `INSERT INTO "FinancialPeriod" (tenant_id, id, name, "startDate", ` +
        `"endDate", "isClosed", "createdAt", "updatedAt") VALUES ` +
        `($1, gen_random_uuid(), $2, ($3::timestamptz AT TIME ZONE 'UTC'), ` +
        `($4::timestamptz AT TIME ZONE 'UTC'), false, ${NOW_UTC}, ${NOW_UTC}) ` +
        `ON CONFLICT (tenant_id, "startDate", "endDate") DO NOTHING ` +
        `RETURNING id, name, "isClosed"`,
      [
        tenantId,
        `${MONTH_NAMES[month]} ${year}`,
        startDate.toISOString(),
        endDate.toISOString(),
      ],
    );
    if (inserted[0]) {
      return {
        id: inserted[0].id as string,
        name: inserted[0].name as string,
        isClosed: inserted[0].isClosed as boolean,
      };
    }
    return findCovering();
  }

  private async writeJournalTx(
    tx: Tx,
    tenantId: string,
    input: {
      legs: ExactLeg[];
      entryDate: Date;
      referenceNo: string;
      description: string;
      actor?: string | null;
    },
  ): Promise<string> {
    const totalDebit = input.legs.reduce(
      (s, l) => addMoney(s, l.debit),
      money('0'),
    );
    const totalCredit = input.legs.reduce(
      (s, l) => addMoney(s, l.credit),
      money('0'),
    );
    if (input.legs.length === 0 || !totalDebit.isEqualTo(totalCredit)) {
      throw new Error('payment journal entry is unbalanced or empty');
    }
    const period = await this.ensurePeriodTx(tx, tenantId, input.entryDate);
    if (!period) {
      throw new Error(
        `no financial period covers ${input.entryDate.toISOString().slice(0, 10)}`,
      );
    }
    if (period.isClosed) {
      throw new Error(`financial period "${period.name}" is closed`);
    }
    const entry = await this.createEntryTx(tx, tenantId, {
      periodId: period.id,
      entryDate: input.entryDate,
      description: input.description,
      referenceNo: input.referenceNo,
      createdBy: input.actor ?? null,
      legs: input.legs.map((l) => ({
        ...l,
        description: `${input.referenceNo} leg`,
      })),
      totalDebit,
      totalCredit,
    });
    return entry.id as string;
  }

  private async resolveLegsTx(
    tx: Tx,
    tenantId: string,
    legs: { account: string; debit: MoneyValue; credit: MoneyValue }[],
    assetAccountId: string | null,
  ): Promise<ExactLeg[] | null> {
    const ids: Record<string, string> = {};
    const required = new Set(legs.map((l) => l.account));
    if (required.has('asset')) {
      if (!assetAccountId) return null;
      ids.asset = assetAccountId;
    }
    if (required.has('contra')) {
      ids.contra = await this.ensureAccountTx(
        tx,
        tenantId,
        COURIER_CLEARING_ACCOUNT_CODE,
        COURIER_CLEARING_ACCOUNT_NAME,
        'liability',
      );
    }
    if (required.has('expense')) {
      ids.expense = await this.ensureAccountTx(
        tx,
        tenantId,
        SALARY_EXPENSE_ACCOUNT_CODE,
        SALARY_EXPENSE_ACCOUNT_NAME,
        'expense',
      );
    }
    if (required.has('payable')) {
      ids.payable = await this.ensureAccountTx(
        tx,
        tenantId,
        SUPPLIER_PAYABLE_ACCOUNT_CODE,
        SUPPLIER_PAYABLE_ACCOUNT_NAME,
        'liability',
      );
    }
    return legs.map((l) => ({
      accountId: ids[l.account],
      debit: l.debit,
      credit: l.credit,
    }));
  }

  /**
   * One poster run. `load` reads+locks the anchor row (allowlist
   * table) and returns guard outcome or the draft to write.
   * Dry-run: read-only tx, no lock, guards only.
   */
  private async postAnchored(
    tenantId: string,
    table: AnchorKind,
    id: string,
    dryRun: boolean,
    load: (
      tx: Tx,
      anchor: Row,
    ) => Promise<
      | { outcome: JournalPostingOutcome }
      | {
          legs: { account: string; debit: MoneyValue; credit: MoneyValue }[];
          assetAccountId: string | null;
          entryDate: Date;
          referenceNo: string;
          description: string;
          actor: string | null;
        }
    >,
    anchorSelect: string,
  ): Promise<JournalPostingOutcome> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${anchorSelect} FROM ${ANCHOR_TABLES[table]} a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2${dryRun ? '' : ' FOR UPDATE OF a'}`,
          [tenantId, id],
        );
        // load() receives a sentinel row when missing so each
        // poster's not-found skip reason stays identical.
        const draft = await load(tx, rows[0] ?? { __missing: true });
        if ('outcome' in draft) return draft.outcome;
        if (dryRun) {
          return {
            status: 'would_post',
            journalEntryId: null,
            reason: 'dry_run',
          };
        }
        const resolved = await this.resolveLegsTx(
          tx,
          tenantId,
          draft.legs,
          draft.assetAccountId,
        );
        if (!resolved) return skipOutcome('no_mapped_account');
        const journalEntryId = await this.writeJournalTx(tx, tenantId, {
          legs: resolved,
          entryDate: draft.entryDate,
          referenceNo: draft.referenceNo,
          description: draft.description,
          actor: draft.actor,
        });
        const stamped = await tx.query(
          `UPDATE ${ANCHOR_TABLES[table]} SET "journalEntryId" = $3 ` +
            `WHERE tenant_id = $1 AND id = $2 AND "journalEntryId" IS NULL ` +
            `RETURNING id`,
          [tenantId, id, journalEntryId],
        );
        if (!stamped[0]) {
          throw new Error(
            `journal anchor ${table} ${id} was already stamped; rolling back duplicate entry`,
          );
        }
        return { status: 'posted', journalEntryId };
      },
      dryRun ? READ_OPTIONS : MONEY_OPTIONS,
    );
  }

  async postOrderPayment(
    tenantId: string,
    paymentId: string,
    opts: {
      dryRun?: boolean;
      refundMirror?: boolean;
      sourcePaymentId?: string | null;
    } = {},
  ): Promise<JournalPostingOutcome> {
    return this.postAnchored(
      tenantId,
      'Payment',
      paymentId,
      opts.dryRun === true,
      async (tx, p) => {
        if (p.__missing) return { outcome: skipOutcome('payment_not_found') };
        if (p.journalEntryId)
          return {
            outcome: {
              status: 'adopted',
              journalEntryId: p.journalEntryId as string,
            },
          };
        if (p.status !== 'PAID')
          return { outcome: skipOutcome('payment_not_recorded') };
        if (
          isCourierSettledCodReceipt(
            { gatewayCode: p.gatewayCode as string },
            { paymentOptionType: p.order__paymentOptionType as string | null },
          )
        ) {
          return { outcome: skipOutcome(COD_SKIP_REASON) };
        }
        let assetAccountId = (p.accountId as string | null) ?? null;
        let source: Row | null = null;
        if (opts.refundMirror && opts.sourcePaymentId) {
          const src = await tx.query(
            `SELECT id, "accountId" FROM "Payment" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
            [tenantId, opts.sourcePaymentId],
          );
          source = src[0] ?? null;
          assetAccountId =
            assetAccountId ?? (source?.accountId as string | null) ?? null;
        }
        if (!assetAccountId)
          return { outcome: skipOutcome('no_mapped_account') };
        if (!(await this.journalEnabledTx(tx, tenantId)))
          return { outcome: skipOutcome('accounting_disabled') };
        const legs = exactTwoLeg('asset', 'contra', p.amount as string);
        if (legs.length === 0) return { outcome: skipOutcome('zero_amount') };
        const recorded = (p.recordedAt as Date | null) ?? (p.createdAt as Date);
        return {
          legs,
          assetAccountId,
          entryDate: dhakaEntryDate(recorded),
          referenceNo: opts.refundMirror
            ? `${ORDER_PAYMENT_REFERENCE_PREFIX}-${paymentId}-${REFUND_REFERENCE_SUFFIX}`
            : `${ORDER_PAYMENT_REFERENCE_PREFIX}-${paymentId}`,
          description: opts.refundMirror
            ? `Refund paid${p.order__displayId ? ` — ${p.order__displayId as string}` : ''}${source ? ` (mirror of payment ${source.id as string})` : ''}`
            : `Order payment received${p.order__displayId ? ` — ${p.order__displayId as string}` : ''} (${p.gatewayCode as string})`,
          actor: actorIdFrom(p.recordedBy as string | null),
        };
      },
      `a.id, a."journalEntryId", a.status::text AS status, a."gatewayCode", ` +
        `a."accountId", a.amount::text AS amount, a."recordedBy", ` +
        `(a."recordedAt" AT TIME ZONE 'UTC') AS "recordedAt", ` +
        `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
        `(SELECT o."displayId" FROM "Order" o WHERE o.id = a."orderId" AND o.tenant_id = $1) AS "order__displayId", ` +
        `(SELECT o."paymentOptionType"::text FROM "Order" o WHERE o.id = a."orderId" AND o.tenant_id = $1) AS "order__paymentOptionType"`,
    );
  }

  async postPayrollPayment(
    tenantId: string,
    paymentId: string,
    opts: { dryRun?: boolean } = {},
  ): Promise<JournalPostingOutcome> {
    return this.postAnchored(
      tenantId,
      'PayrollPayment',
      paymentId,
      opts.dryRun === true,
      async (tx, p) => {
        if (p.__missing) return { outcome: skipOutcome('payment_not_found') };
        if (p.journalEntryId)
          return {
            outcome: {
              status: 'adopted',
              journalEntryId: p.journalEntryId as string,
            },
          };
        if (p.voidedAt) return { outcome: skipOutcome('payment_voided') };
        if (!p.accountId) return { outcome: skipOutcome('no_mapped_account') };
        if (!(await this.journalEnabledTx(tx, tenantId)))
          return { outcome: skipOutcome('accounting_disabled') };
        const legs = exactTwoLeg('expense', 'asset', p.amount as string);
        if (legs.length === 0) return { outcome: skipOutcome('zero_amount') };
        return {
          legs,
          assetAccountId: p.accountId as string,
          entryDate: dhakaEntryDate(p.paidAt as Date),
          referenceNo: `${PAYROLL_PAYMENT_REFERENCE_PREFIX}-${paymentId}`,
          description:
            `Salary payment — payslip ${(p.payslip__periodKey as string) ?? (p.payslipId as string)}` +
            `${p.method ? ` via ${p.method as string}` : ''}`,
          actor: (p.recordedById as string | null) ?? null,
        };
      },
      `a.id, a."journalEntryId", (a."voidedAt" AT TIME ZONE 'UTC') AS "voidedAt", ` +
        `a."accountId", a.amount::text AS amount, (a."paidAt" AT TIME ZONE 'UTC') AS "paidAt", ` +
        `a.method, a."recordedById", a."payslipId", ` +
        `(SELECT ps."periodKey" FROM "Payslip" ps WHERE ps.id = a."payslipId" AND ps.tenant_id = $1) AS "payslip__periodKey"`,
    );
  }

  async postSupplierPayment(
    tenantId: string,
    paymentId: string,
    opts: { dryRun?: boolean } = {},
  ): Promise<JournalPostingOutcome> {
    return this.postAnchored(
      tenantId,
      'SupplierPayment',
      paymentId,
      opts.dryRun === true,
      async (tx, p) => {
        if (p.__missing) return { outcome: skipOutcome('payment_not_found') };
        if (p.journalEntryId)
          return {
            outcome: {
              status: 'adopted',
              journalEntryId: p.journalEntryId as string,
            },
          };
        if (!p.accountId) return { outcome: skipOutcome('no_mapped_account') };
        if (!(await this.journalEnabledTx(tx, tenantId)))
          return { outcome: skipOutcome('accounting_disabled') };
        const legs = exactTwoLeg('payable', 'asset', p.amount as string);
        if (legs.length === 0) return { outcome: skipOutcome('zero_amount') };
        return {
          legs,
          assetAccountId: p.accountId as string,
          entryDate: dhakaEntryDate(p.paidAt as Date),
          referenceNo: `${SUPPLIER_PAYMENT_REFERENCE_PREFIX}-${paymentId}`,
          description:
            `Supplier payment — ${(p.supplier__name as string) ?? (p.supplierId as string)}` +
            `${p.paymentMethod ? ` via ${p.paymentMethod as string}` : ''}`,
          actor: null,
        };
      },
      `a.id, a."journalEntryId", a."accountId", a.amount::text AS amount, ` +
        `(a."paidAt" AT TIME ZONE 'UTC') AS "paidAt", a."paymentMethod", a."supplierId", ` +
        `(SELECT s.name FROM "Supplier" s WHERE s.id = a."supplierId" AND s.tenant_id = $1) AS "supplier__name"`,
    );
  }

  async reverseAnchored(
    tenantId: string,
    table: AnchorKind,
    id: string,
    referencePrefix: string,
    reason: string,
  ): Promise<JournalPostingOutcome> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id, "journalEntryId", "reversalJournalEntryId" ` +
            `FROM ${ANCHOR_TABLES[table]} WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
          [tenantId, id],
        );
        const row = rows[0];
        if (!row) return skipOutcome('payment_not_found');
        if (row.reversalJournalEntryId)
          return {
            status: 'adopted',
            journalEntryId: row.reversalJournalEntryId as string,
          };
        if (!row.journalEntryId) return skipOutcome('nothing_to_reverse');
        if (!(await this.journalEnabledTx(tx, tenantId)))
          return skipOutcome('accounting_disabled');
        const sourceRows = await tx.query(
          `SELECT id, "entryNo", "referenceNo" FROM "JournalEntry" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, row.journalEntryId],
        );
        if (!sourceRows[0]) return skipOutcome('journal_entry_not_found');
        const lineRows = await tx.query(
          `SELECT "accountId", debit::text AS debit, credit::text AS credit ` +
            `FROM "JournalEntryLine" WHERE tenant_id = $1 AND "entryId" = $2 ORDER BY id ASC`,
          [tenantId, row.journalEntryId],
        );
        const legs: ExactLeg[] = lineRows.map((l) => ({
          accountId: l.accountId as string,
          debit: money(l.credit as string),
          credit: money(l.debit as string),
        }));
        const journalEntryId = await this.writeJournalTx(tx, tenantId, {
          legs,
          entryDate: dhakaEntryDate(new Date()),
          referenceNo: `${referencePrefix}-${id}-${REVERSAL_REFERENCE_SUFFIX}`,
          description:
            `Reversal of ${sourceRows[0].entryNo as string}` +
            `${sourceRows[0].referenceNo ? ` (${sourceRows[0].referenceNo as string})` : ''} — ${reason}`,
          actor: null,
        });
        const stamped = await tx.query(
          `UPDATE ${ANCHOR_TABLES[table]} SET "reversalJournalEntryId" = $3 ` +
            `WHERE tenant_id = $1 AND id = $2 AND "reversalJournalEntryId" IS NULL ` +
            `RETURNING id`,
          [tenantId, id, journalEntryId],
        );
        if (!stamped[0]) {
          throw new Error(
            `journal reversal anchor ${table} ${id} was already stamped; rolling back duplicate entry`,
          );
        }
        return { status: 'reversed', journalEntryId };
      },
      MONEY_OPTIONS,
    );
  }

  /**
   * Packet34-A 'accounting.gate' (flag OFF; registry + env
   * companions coordinator-owned): standalone
   * SystemSetting.accounting_enabled gate read shared by
   * AccountingEnabledGuard + PaymentJournalService.isEnabled.
   * Exact key only, value never logged; tenant_id = $1 explicit
   * (Prisma relied on RLS alone). Context-less callers stay
   * Prisma via the selector below.
   */
  async accountingEnabled(tenantId: string): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT value FROM "SystemSetting" ` +
            `WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
          [tenantId, SETTING_ACCOUNTING_ENABLED],
        );
        return rows[0]?.value === 'true';
      },
      READ_OPTIONS,
    );
  }

  /**
   * Packet34-A 'accounting.backfill-scan' (flag OFF): the three
   * backfill candidate scans in ONE read-only snapshot (Prisma
   * issued three separate queries). Amounts pinned ::text ->
   * exact bignumber money(); the service's Number(...) shaping
   * at the report boundary is shared. Order pinned paidAt/
   * recordedAt desc + id desc tiebreaker (Prisma unspecified
   * within equal timestamps). Posters dual-path separately on
   * 'accounting.journal-posting'; scan writes nothing.
   */
  async backfillScan(tenantId: string, perKind: number) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const payroll = await tx.query(
          `SELECT id, amount::text AS amount FROM "PayrollPayment" ` +
            `WHERE tenant_id = $1 AND "journalEntryId" IS NULL ` +
            `AND "voidedAt" IS NULL AND "accountId" IS NOT NULL ` +
            `ORDER BY "paidAt" DESC, id DESC LIMIT $2`,
          [tenantId, perKind],
        );
        const supplier = await tx.query(
          `SELECT id, amount::text AS amount FROM "SupplierPayment" ` +
            `WHERE tenant_id = $1 AND "journalEntryId" IS NULL ` +
            `AND "accountId" IS NOT NULL ` +
            `ORDER BY "paidAt" DESC, id DESC LIMIT $2`,
          [tenantId, perKind],
        );
        const receipts = await tx.query(
          `SELECT id, amount::text AS amount FROM "Payment" ` +
            `WHERE tenant_id = $1 AND "journalEntryId" IS NULL ` +
            `AND status::text = 'PAID' AND "accountId" IS NOT NULL ` +
            `AND amount > 0 ` +
            `ORDER BY "recordedAt" DESC, id DESC LIMIT $2`,
          [tenantId, perKind],
        );
        const map = (rows: Row[]) =>
          rows.map((r) => ({
            id: r.id as string,
            amount: money(r.amount as string),
          }));
        return {
          payroll: map(payroll),
          supplier: map(supplier),
          receipts: map(receipts),
        };
      },
      READ_OPTIONS,
    );
  }
}

// ── Money closure (packet22-B, 'accounting.journal-posting') ──
//
// createEntry/deleteEntry + the whole payment-journal posting
// closure (anchor lock, system-account ensure, period ensure,
// entry write, anchor stamp) in ONE withTenant tx. Exact
// bignumber rounding-once: DTO line numbers enter via
// String(n) -> money(), each line is roundMoney() once at the
// persist boundary, totals are the exact sum of the persisted
// lines and balance is exact equality. Pinned divergences vs
// the Prisma float path: a line set whose rounded lines do not
// balance is rejected even when float Math.round(total*100)
// passed (Prisma persisted unbalanced lines under a balanced
// total); journal posting is atomic (Prisma committed the entry
// in createEntry's own tx BEFORE the anchor update committed,
// so a crash/retry could orphan + duplicate — here entry +
// anchor commit together and the anchor stamp is conditional
// on journalEntryId IS NULL under the anchor FOR UPDATE lock,
// with the unique anchor column as the exactly-once backstop);
// guard reads run in-tx; createdAt/updatedAt DB clock.
// Dynamic anchor table names come only from the fixed allowlist
// below (closed union -> fixed identifier, never user input);
// every statement carries tenant_id = $1, so a cross-tenant id
// locks/matches nothing. Backfill scan + standalone gate converted packet34-A.

const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

// Coordinator registers 'accounting.journal-posting' + env
// companions in the packet22 integration (cast goes away then).
const ACCOUNTING_JOURNAL_POSTING_KEY =
  'accounting.journal-posting' as ClosureKey;

export function selectAccountingJournalPosting(
  flags: ClosureFlagsService | undefined,
  repository: AccountingDrizzleRepository | undefined,
): { repository: AccountingDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(ACCOUNTING_JOURNAL_POSTING_KEY, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "accounting.journal-posting" is enabled but ' +
        'DatabaseService is not wired into AccountingModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export interface JournalPostingOutcome {
  status: 'posted' | 'adopted' | 'reversed' | 'skipped' | 'would_post';
  journalEntryId: string | null;
  reason?: string;
}

const skipOutcome = (reason: string): JournalPostingOutcome => ({
  status: 'skipped',
  journalEntryId: null,
  reason,
});

/** Closed allowlist: anchor kind -> fixed table identifier. */
const ANCHOR_TABLES = {
  Payment: '"Payment"',
  PayrollPayment: '"PayrollPayment"',
  SupplierPayment: '"SupplierPayment"',
} as const;
export type AnchorKind = keyof typeof ANCHOR_TABLES;

interface ExactLeg {
  accountId: string;
  debit: MoneyValue;
  credit: MoneyValue;
  description?: string;
}

function codedErrorAcc(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowMappedAcc(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedErrorAcc(
      'P2002',
      'Unique constraint failed (JournalEntry)',
      err,
    );
  if (code === '23503')
    throw codedErrorAcc(
      'P2003',
      'Foreign key constraint failed (JournalEntry)',
      err,
    );
  throw err;
}

/** Exact two-leg entry; |amount| <= 0.01 posts nothing (legacy epsilon). */
function exactTwoLeg(
  debitKey: string,
  creditKey: string,
  amountText: string,
): { account: string; debit: MoneyValue; credit: MoneyValue }[] {
  const value = roundMoney(amountText);
  if (value.abs().isLessThanOrEqualTo('0.01')) return [];
  const magnitude = value.abs();
  const dr = value.isGreaterThan(0) ? debitKey : creditKey;
  const cr = value.isGreaterThan(0) ? creditKey : debitKey;
  return [
    { account: dr, debit: magnitude, credit: money('0') },
    { account: cr, debit: money('0'), credit: magnitude },
  ];
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function dhakaEntryDate(d: Date): Date {
  const { year, month, day } = dhakaDateParts(d);
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
}

function actorIdFrom(tag: string | null | undefined): string | null {
  if (!tag) return null;
  return tag.startsWith('staff:') ? tag.slice('staff:'.length) : tag;
}

// Packet34-A proposed keys (flag OFF until coordinator registers
// them + env companions; ClosureKey casts go away then).
// Context-less callers stay Prisma (packet32-E pattern).
function selectAccountingPacket34(
  key: string,
  flags: ClosureFlagsService | undefined,
  repository: AccountingDrizzleRepository | undefined,
): { repository: AccountingDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(key as ClosureKey, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired ` +
        'into AccountingModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export const selectAccountingGate = (
  flags: ClosureFlagsService | undefined,
  repository: AccountingDrizzleRepository | undefined,
) => selectAccountingPacket34('accounting.gate', flags, repository);

export const selectAccountingBackfillScan = (
  flags: ClosureFlagsService | undefined,
  repository: AccountingDrizzleRepository | undefined,
) => selectAccountingPacket34('accounting.backfill-scan', flags, repository);
