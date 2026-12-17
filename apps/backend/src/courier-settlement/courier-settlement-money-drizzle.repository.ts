import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  addMoney,
  money,
  moneyToString,
  roundMoney,
  subMoney,
  type MoneyValue,
} from '../common/finance/money';
import { dhakaDateParts } from '../common/utils/dhaka-time';
import { AccountingDrizzleRepository } from '../accounting/accounting-drizzle.repository';
import {
  AccountingPostError,
  type AccountKey,
  type Counterpart,
} from './accounting/courier-accounting';
import {
  COURIER_CASH_ACCOUNT_CODE,
  COURIER_CASH_ACCOUNT_NAME,
  COURIER_CLEARING_ACCOUNT_CODE,
  COURIER_CLEARING_ACCOUNT_NAME,
  COURIER_EXPENSE_ACCOUNT_CODE,
  COURIER_EXPENSE_ACCOUNT_NAME,
  COURIER_VARIANCE_ACCOUNT_CODE,
  COURIER_VARIANCE_ACCOUNT_NAME,
  DEFAULT_REQUIRE_WARNING_ACK,
  DEFAULT_RESIDUAL_THRESHOLD,
  FINALIZING_STALE_MS,
  INVOICE_DISPLAY_PREFIX,
  SETTING_ACCOUNTING_ENABLED,
  SETTING_DEFAULT_CASH_ACCOUNT,
  SETTING_REQUIRE_WARNING_ACK,
  SETTING_RESIDUAL_THRESHOLD,
} from './courier-settlement.constants';
import { FINALIZED_INVOICE_STATES } from './cost-projection';

/**
 * Packet23-C courier-settlement money closures (flag OFF,
 * granular keys, never extending coarse 'courier-settlement
 * .writes'):
 *  - 'courier-settlement.adjustments'  create (cost/settlement
 *    classes) + reverse (all classes)
 *  - 'courier-settlement.finalize'     finalize / repairAccounting
 *    / discard / reclaimStale
 *  - 'courier-settlement.accounting-posting' postFinalization /
 *    postCorrection / markFailure (standalone service legs)
 * All three REQUIRE 'accounting.journal-posting' (registry
 * `requires`, coordinator registers): the journal leg joins the
 * caller's withTenant tx via nested same-tenant reuse in
 * AccountingDrizzleRepository.createEntry, so journal +
 * adjustment/invoice stamp commit atomically. Without that flag
 * these closures must stay off — the journal would split to
 * Prisma. No shared registry/env edit in this batch (P6
 * concurrent); keys are cast until integration registers them.
 *
 * Exact money (DEC-13 / Boss #32): every amount is decimal text /
 * bignumber, roundMoney HALF_UP once at the persist boundary;
 * entry builders below are exact twins of buildCorrectionEntry /
 * buildFinalizationEntry (same line omission |x| <= 0.01, same
 * rejection messages). Pinned exact divergences vs the Prisma
 * float path: 1.005-class adjusted values/differences round
 * exact HALF_UP (float round2 could land a cent low); residual
 * totals are exact sums (float accumulation could drift a cent
 * at scale); a correction whose exact rounded journal lines do
 * not balance is rejected by createEntry even when float
 * epsilon passed it. Atomicity hardening: Prisma ran journal,
 * adjustment, row, cost write-back and afterCascade as separate
 * autocommitted statements (orphan journal / half-applied
 * correction windows); here one money tx per closure, invoice /
 * row / original-adjustment / order rows locked FOR UPDATE with
 * explicit tenant_id = $1 (cross-tenant ids lock nothing and
 * 404), double-reverse and double-finalize lose deterministically
 * (CAS conditional update count asserted). Finalize keeps the
 * Prisma phase shape: claim+snapshot+cost+activity commit
 * first, accounting posts after with the honest
 * ACCOUNTING_FAILED + Repair state machine — only the claim is
 * folded into the snapshot tx (FINALIZING is never externally
 * visible on this path; a failed tx rolls back to claimable
 * instead of needing the release update). DB tx clock for
 * createdAt/updatedAt/finalizedAt/attemptedAt.
 *
 * PINNED Prisma (exactly-once / split-closure unsafe):
 * import analyze/commitOrSchedule/commit/ingest whole closure
 * (prepare() match-index reads + persistRows + settlement
 * payment booking + customer-credit grant inside one Prisma
 * $transaction; converting the write leg alone would split it
 * and still depend on Prisma prepare reads), source-class
 * adjustment create (rematchRow matching closure), settings
 * standalone reads, expected-cod, cost project() read. Preserved
 * bugs: reverse deltaN formula, cross-invoice rowId adjustment
 * target, finalize entryDate from pre-claim finalizedAt.
 */

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };
type Col = [field: string, expr?: string, kind?: 'date' | 'dec'];

const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
const PRE_FINALIZE_STATES = [
  'UPLOADED',
  'ANALYZED',
  'MAPPING_REQUIRED',
  'IMPORTING',
  'READY_FOR_REVIEW',
  'REVIEW_REQUIRED',
  'ISSUE_FOUND',
] as const;
const CLAIMABLE_STATES = ['READY_FOR_REVIEW', 'REVIEW_REQUIRED'] as const;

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

/** CourierSettlementAdjustment scalars, schema order. */
const ADJUSTMENT: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['invoiceId'],
  ['rowId'],
  ['orderId'],
  ['adjustmentClass'],
  ['field'],
  ['originalValue'],
  ['adjustedValue'],
  ['difference', undefined, 'dec'],
  ['reason'],
  ['counterpart'],
  ['userId'],
  ['journalEntryId'],
  ['createdAt', undefined, 'date'],
  ['reversalOfId'],
  ['reversedById'],
];

const ZERO = () => money('0');
const EPSILON = () => money('0.01');
const numOf = (v: MoneyValue): number => Number(moneyToString(v));

/** Exact twin of parseMoney: invalid/non-finite input is 0. */
function parseMoneyExact(v: string | number): MoneyValue {
  try {
    const raw = typeof v === 'number' ? String(v) : String(v).replace(/,/g, '');
    return roundMoney(money(raw.trim() === '' ? '0' : raw));
  } catch {
    return ZERO();
  }
}

export interface ExactLedgerLine {
  account: AccountKey;
  debit: MoneyValue;
  credit: MoneyValue;
}

export interface ExactEntryResult {
  lines: ExactLedgerLine[];
  residual: MoneyValue;
  totalDebit: MoneyValue;
  totalCredit: MoneyValue;
  balanced: boolean;
}

function exactLine(
  account: AccountKey,
  debit: MoneyValue,
  credit: MoneyValue,
): ExactLedgerLine {
  return { account, debit: roundMoney(debit), credit: roundMoney(credit) };
}

function pushSignedExact(
  lines: ExactLedgerLine[],
  account: AccountKey,
  value: MoneyValue,
  mode: 'DrOnPositive' | 'CrOnPositive',
): void {
  if (value.abs().isLessThanOrEqualTo(EPSILON())) return;
  const positive = value.isGreaterThan(0);
  const magnitude = value.abs();
  const isDr = mode === 'DrOnPositive' ? positive : !positive;
  lines.push(
    isDr ? exactLine(account, magnitude, ZERO()) : exactLine(account, ZERO(), magnitude),
  );
}

function finalizeExact(
  lines: ExactLedgerLine[],
  residual: MoneyValue,
): ExactEntryResult {
  const totalDebit = roundMoney(
    lines.reduce((s, l) => addMoney(s, l.debit), ZERO()),
  );
  const totalCredit = roundMoney(
    lines.reduce((s, l) => addMoney(s, l.credit), ZERO()),
  );
  return {
    lines,
    residual,
    totalDebit,
    totalCredit,
    balanced: subMoney(totalDebit, totalCredit)
      .abs()
      .isLessThanOrEqualTo(EPSILON()),
  };
}

/** Exact twin of buildFinalizationEntry (courier-accounting.ts). */
export function buildFinalizationEntryExact(input: {
  gross: MoneyValue;
  charges: MoneyValue;
  net: MoneyValue;
}): ExactEntryResult {
  const gross = roundMoney(input.gross);
  const charges = roundMoney(input.charges);
  const net = roundMoney(input.net);
  const residual = roundMoney(subMoney(subMoney(gross, charges), net));
  const lines: ExactLedgerLine[] = [];
  pushSignedExact(lines, 'cash', net, 'DrOnPositive');
  pushSignedExact(lines, 'expense', charges, 'DrOnPositive');
  pushSignedExact(lines, 'variance', residual, 'DrOnPositive');
  pushSignedExact(lines, 'clearing', gross, 'CrOnPositive');
  return finalizeExact(lines, residual);
}

export interface ExactCorrectionResult extends ExactEntryResult {
  deltaR: MoneyValue;
  counterpart: Counterpart | null;
  counterpartUsed: boolean;
  rejected: boolean;
  rejectionReason?: string;
  varianceOverThreshold: boolean;
}

/** Exact twin of buildCorrectionEntry (courier-accounting.ts). */
export function buildCorrectionEntryExact(input: {
  deltaG: MoneyValue;
  deltaC: MoneyValue;
  deltaN: MoneyValue;
  counterpart?: Counterpart | null;
  residualThreshold?: MoneyValue;
}): ExactCorrectionResult {
  const deltaG = roundMoney(input.deltaG);
  const deltaC = roundMoney(input.deltaC);
  const deltaN = roundMoney(input.deltaN);
  const deltaR = roundMoney(subMoney(subMoney(deltaG, deltaC), deltaN));
  const counterpart = input.counterpart ?? null;
  const threshold = input.residualThreshold ?? money('100');
  if (deltaR.abs().isGreaterThan(EPSILON()) && !counterpart) {
    return {
      ...finalizeExact([], deltaR),
      deltaR,
      counterpart: null,
      counterpartUsed: false,
      rejected: true,
      rejectionReason:
        `Correction residual delta ${deltaR.toFixed(2)} is unexplained; declare a counterpart ` +
        `(net | gross | variance).`,
      varianceOverThreshold: false,
    };
  }
  const lines: ExactLedgerLine[] = [];
  pushSignedExact(lines, 'cash', deltaN, 'DrOnPositive');
  pushSignedExact(lines, 'expense', deltaC, 'DrOnPositive');
  pushSignedExact(lines, 'variance', deltaR, 'DrOnPositive');
  pushSignedExact(lines, 'clearing', deltaG, 'CrOnPositive');
  return {
    ...finalizeExact(lines, deltaR),
    deltaR,
    counterpart,
    counterpartUsed: deltaR.abs().isGreaterThan(EPSILON()),
    rejected: false,
    varianceOverThreshold:
      counterpart === 'variance' && deltaR.abs().isGreaterThan(threshold),
  };
}

export interface CreateAdjustmentMoneyInput {
  invoiceId: string;
  rowId?: string | null;
  adjustmentClass: 'cost' | 'settlement';
  field: string;
  adjustedValue: string | number;
  reason?: string;
  counterpart?: Counterpart | null;
  actor?: string | null;
}

export interface PostFinalizationMoneyInput {
  invoiceId: string;
  gross: number;
  charges: number;
  net: number;
  entryDate: Date;
  referenceNo: string;
  description: string;
  actor?: string | null;
}

export interface PostCorrectionMoneyInput {
  invoiceId: string;
  deltaG: number;
  deltaC: number;
  deltaN: number;
  counterpart?: Counterpart | null;
  entryDate: Date;
  referenceNo: string;
  description: string;
  actor?: string | null;
}

interface InvoiceTotalsExact {
  collected: MoneyValue;
  charges: MoneyValue;
  net: MoneyValue;
  residual: MoneyValue;
  cashReceived: MoneyValue;
  cashDisbursed: MoneyValue;
}

function totalsToJson(t: InvoiceTotalsExact) {
  return {
    collected: numOf(t.collected),
    charges: numOf(t.charges),
    net: numOf(t.net),
    residual: numOf(t.residual),
    cashReceived: numOf(t.cashReceived),
    cashDisbursed: numOf(t.cashDisbursed),
  };
}

function dhakaEntryDate(d: Date = new Date()): Date {
  const { year, month, day } = dhakaDateParts(d);
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
}

export class CourierSettlementMoneyDrizzleRepository {
  private readonly logger = new Logger(
    CourierSettlementMoneyDrizzleRepository.name,
  );
  private readonly accountingRepo: AccountingDrizzleRepository;

  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {
    this.accountingRepo = new AccountingDrizzleRepository(database);
  }

  private moneyTx<T>(
    tenantId: string,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    return this.database.withTenant(tenantId, fn as never, MONEY_OPTIONS);
  }

  // ── Settings / accounts / journal legs (in-tx) ──────────────

  private async settingTx(
    tx: Tx,
    tenantId: string,
    key: string,
  ): Promise<string | null> {
    const rows = await tx.query(
      `SELECT value FROM "SystemSetting" WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
      [tenantId, key],
    );
    return (rows[0]?.value as string | undefined) ?? null;
  }

  private async thresholdTx(tx: Tx, tenantId: string): Promise<MoneyValue> {
    const raw = await this.settingTx(tx, tenantId, SETTING_RESIDUAL_THRESHOLD);
    try {
      const v = money(raw ?? '');
      return v.isGreaterThan(0) ? v : money(String(DEFAULT_RESIDUAL_THRESHOLD));
    } catch {
      return money(String(DEFAULT_RESIDUAL_THRESHOLD));
    }
  }

  private async ensureAccountTx(
    tx: Tx,
    tenantId: string,
    code: string,
    name: string,
    type: string,
  ): Promise<string> {
    await tx.query(
      `INSERT INTO "Account" (tenant_id, id, code, name, type, "isActive", ` +
        `"isGroup", "isSystem", "createdAt", "updatedAt") VALUES ` +
        `($1, gen_random_uuid(), $2, $3, $4::"AccountType", true, false, ` +
        `false, ${NOW_UTC}, ${NOW_UTC}) ON CONFLICT (tenant_id, code) DO NOTHING`,
      [tenantId, code, name, type],
    );
    const rows = await tx.query(
      `SELECT id FROM "Account" WHERE tenant_id = $1 AND code = $2 LIMIT 1`,
      [tenantId, code],
    );
    return rows[0].id as string;
  }

  private async cashAccountIdTx(tx: Tx, tenantId: string): Promise<string> {
    const configured = await this.settingTx(
      tx,
      tenantId,
      SETTING_DEFAULT_CASH_ACCOUNT,
    );
    if (configured) {
      const rows = await tx.query(
        `SELECT id, "isGroup" FROM "Account" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, configured],
      );
      if (rows[0] && !rows[0].isGroup) return rows[0].id as string;
    }
    return this.ensureAccountTx(
      tx,
      tenantId,
      COURIER_CASH_ACCOUNT_CODE,
      COURIER_CASH_ACCOUNT_NAME,
      'asset',
    );
  }

  /** writeEntry twin: period gate + lazy accounts + journal insert
   *  joining this tx via nested withTenant reuse. */
  private async writeEntryTx(
    tx: Tx,
    tenantId: string,
    lines: ExactLedgerLine[],
    entryDate: Date,
    referenceNo: string,
    description: string,
    actor: string | null | undefined,
    invoiceId: string,
  ): Promise<string> {
    const periods = await tx.query(
      `SELECT id, "isClosed" FROM "FinancialPeriod" WHERE tenant_id = $1 ` +
        `AND "startDate" <= ($2::timestamptz AT TIME ZONE 'UTC') ` +
        `AND "endDate" >= ($2::timestamptz AT TIME ZONE 'UTC') ` +
        `ORDER BY "startDate" DESC LIMIT 1`,
      [tenantId, entryDate.toISOString()],
    );
    const period = periods[0];
    if (!period || period.isClosed) {
      throw new AccountingPostError(
        `No open financial period for ${entryDate.toISOString().slice(0, 10)}`,
      );
    }
    const accountIds: Record<AccountKey, string> = {
      cash: await this.cashAccountIdTx(tx, tenantId),
      expense: await this.ensureAccountTx(
        tx,
        tenantId,
        COURIER_EXPENSE_ACCOUNT_CODE,
        COURIER_EXPENSE_ACCOUNT_NAME,
        'expense',
      ),
      clearing: await this.ensureAccountTx(
        tx,
        tenantId,
        COURIER_CLEARING_ACCOUNT_CODE,
        COURIER_CLEARING_ACCOUNT_NAME,
        'liability',
      ),
      variance: await this.ensureAccountTx(
        tx,
        tenantId,
        COURIER_VARIANCE_ACCOUNT_CODE,
        COURIER_VARIANCE_ACCOUNT_NAME,
        'expense',
      ),
    };
    try {
      const entry = await this.accountingRepo.createEntry(
        tenantId,
        {
          periodId: period.id as string,
          entryDate: entryDate.toISOString(),
          description,
          referenceNo,
          // 2dp lines within Decimal(14,2): Number -> String(n) in
          // createEntry round-trips the exact cent value.
          lines: lines.map((l) => ({
            accountId: accountIds[l.account],
            debit: numOf(l.debit),
            credit: numOf(l.credit),
            description: `${l.account} leg — ${referenceNo}`,
          })),
        },
        actor ?? undefined,
      );
      return entry.id as string;
    } catch (e) {
      this.logger.error(
        `Courier settlement journal failed for invoice ${invoiceId}: ${(e as Error).message}`,
      );
      throw new AccountingPostError((e as Error).message);
    }
  }

  private async postCorrectionTx(
    tx: Tx,
    tenantId: string,
    input: {
      invoiceId: string;
      deltaG: MoneyValue;
      deltaC: MoneyValue;
      deltaN: MoneyValue;
      counterpart?: Counterpart | null;
      entryDate: Date;
      referenceNo: string;
      description: string;
      actor?: string | null;
    },
  ): Promise<{ journalEntryId: string; adopted: boolean }> {
    const entry = buildCorrectionEntryExact({
      deltaG: input.deltaG,
      deltaC: input.deltaC,
      deltaN: input.deltaN,
      counterpart: input.counterpart ?? null,
      residualThreshold: await this.thresholdTx(tx, tenantId),
    });
    if (entry.rejected) {
      throw new AccountingPostError(
        entry.rejectionReason ?? 'Correction rejected',
      );
    }
    const journalEntryId = await this.writeEntryTx(
      tx,
      tenantId,
      entry.lines,
      input.entryDate,
      input.referenceNo,
      input.description,
      input.actor,
      input.invoiceId,
    );
    return { journalEntryId, adopted: false };
  }

  private async postFinalizationTx(
    tx: Tx,
    tenantId: string,
    input: {
      invoiceId: string;
      gross: MoneyValue;
      charges: MoneyValue;
      net: MoneyValue;
      entryDate: Date;
      referenceNo: string;
      description: string;
      actor?: string | null;
    },
  ): Promise<{ journalEntryId: string; adopted: boolean }> {
    const existing = await tx.query(
      `SELECT "journalEntryId" FROM "CourierSettlementInvoice" ` +
        `WHERE tenant_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
      [tenantId, input.invoiceId],
    );
    if (existing[0]?.journalEntryId) {
      return {
        journalEntryId: existing[0].journalEntryId as string,
        adopted: true,
      };
    }
    const entry = buildFinalizationEntryExact(input);
    if (!entry.balanced || entry.lines.length === 0) {
      throw new AccountingPostError(
        'Courier settlement entry is unbalanced or empty',
      );
    }
    const journalEntryId = await this.writeEntryTx(
      tx,
      tenantId,
      entry.lines,
      input.entryDate,
      input.referenceNo,
      input.description,
      input.actor,
      input.invoiceId,
    );
    await tx.query(
      `UPDATE "CourierSettlementInvoice" SET "journalEntryId" = $3, ` +
        `"accountingStatus" = 'POSTED'::"CourierSettlementAccountingStatus", ` +
        `"accountingError" = NULL, "accountingAttemptedAt" = ${NOW_UTC}, ` +
        `"accountingAttemptedBy" = $4, "updatedAt" = ${NOW_UTC} ` +
        `WHERE tenant_id = $1 AND id = $2`,
      [tenantId, input.invoiceId, journalEntryId, input.actor ?? null],
    );
    return { journalEntryId, adopted: false };
  }

  private async markFailureTx(
    tx: Tx,
    tenantId: string,
    invoiceId: string,
    message: string,
    actor?: string | null,
  ): Promise<void> {
    await tx.query(
      `UPDATE "CourierSettlementInvoice" SET ` +
        `"accountingStatus" = 'FAILED'::"CourierSettlementAccountingStatus", ` +
        `"accountingError" = $3, "accountingAttemptedAt" = ${NOW_UTC}, ` +
        `"accountingAttemptedBy" = $4, "updatedAt" = ${NOW_UTC} ` +
        `WHERE tenant_id = $1 AND id = $2`,
      [tenantId, invoiceId, message, actor ?? null],
    );
  }

  // ── Standalone accounting-posting closure legs ──────────────

  async postFinalization(
    tenantId: string,
    input: PostFinalizationMoneyInput,
  ) {
    return this.moneyTx(tenantId, (tx) =>
      this.postFinalizationTx(tx, tenantId, {
        ...input,
        gross: money(String(input.gross)),
        charges: money(String(input.charges)),
        net: money(String(input.net)),
      }),
    );
  }

  async postCorrection(tenantId: string, input: PostCorrectionMoneyInput) {
    return this.moneyTx(tenantId, (tx) =>
      this.postCorrectionTx(tx, tenantId, {
        ...input,
        deltaG: money(String(input.deltaG)),
        deltaC: money(String(input.deltaC)),
        deltaN: money(String(input.deltaN)),
      }),
    );
  }

  async markFailure(
    tenantId: string,
    invoiceId: string,
    message: string,
    actor?: string | null,
  ): Promise<void> {
    await this.moneyTx(tenantId, (tx) =>
      this.markFailureTx(tx, tenantId, invoiceId, message, actor),
    );
  }

  // ── Activity / cascade / cost write-back (in-tx) ────────────

  private async recordActivityTx(
    tx: Tx,
    tenantId: string,
    input: {
      invoiceId: string;
      action: string;
      actor?: string | null;
      detail?: Record<string, unknown>;
      dedupeKey?: string | null;
    },
  ): Promise<void> {
    // Dedupe unique (invoiceId, action, dedupeKey): replay is a
    // no-op, exactly the Prisma P2002 swallow in activity.record.
    await tx.query(
      `INSERT INTO "CourierSettlementActivity" (tenant_id, id, ` +
        `"invoiceId", action, actor, timestamp, detail, "dedupeKey") ` +
        `VALUES ($1, gen_random_uuid(), $2, ` +
        `$3::"CourierSettlementActivityAction", $4, ${NOW_UTC}, ` +
        `$5::jsonb, $6) ` +
        `ON CONFLICT ("invoiceId", action, "dedupeKey") DO NOTHING`,
      [
        tenantId,
        input.invoiceId,
        input.action,
        input.actor ?? null,
        JSON.stringify(input.detail ?? {}),
        input.dedupeKey ?? null,
      ],
    );
  }

  private async aggregateTotalsTx(
    tx: Tx,
    tenantId: string,
    invoiceId: string,
  ): Promise<InvoiceTotalsExact> {
    const rows = await tx.query(
      `SELECT COALESCE(SUM("effectiveCollected"), 0)::text AS collected, ` +
        `COALESCE(SUM("effectiveCharges"), 0)::text AS charges, ` +
        `COALESCE(SUM("effectiveNet"), 0)::text AS net, ` +
        `COALESCE(SUM("effectiveNet") FILTER (WHERE "effectiveNet" > 0), 0)::text AS "cashReceived", ` +
        `COALESCE(SUM("effectiveNet") FILTER (WHERE "effectiveNet" < 0), 0)::text AS "cashDisbursed" ` +
        `FROM "CourierSettlementRow" WHERE tenant_id = $1 ` +
        `AND "invoiceId" = $2 AND "rowClass"::text = 'DATA' ` +
        `AND "supersededByRowId" IS NULL`,
      [tenantId, invoiceId],
    );
    const collected = roundMoney(money(rows[0].collected as string));
    const charges = roundMoney(money(rows[0].charges as string));
    const net = roundMoney(money(rows[0].net as string));
    return {
      collected,
      charges,
      net,
      residual: roundMoney(subMoney(subMoney(collected, charges), net)),
      cashReceived: roundMoney(money(rows[0].cashReceived as string)),
      cashDisbursed: roundMoney(
        money(rows[0].cashDisbursed as string).negated(),
      ),
    };
  }

  /** afterCascade twin: refresh pre-finalize state from open
   *  exceptions, rewrite effectiveTotals, ADJUSTED activity. */
  private async afterCascadeTx(
    tx: Tx,
    tenantId: string,
    invoiceId: string,
    actor: string | null | undefined,
  ): Promise<void> {
    const counts = await tx.query(
      `SELECT count(*)::text AS n FROM "CourierSettlementAdjustment" ` +
        `WHERE tenant_id = $1 AND "invoiceId" = $2 AND "reversalOfId" IS NULL`,
      [tenantId, invoiceId],
    );
    const adjustmentCount = Number(counts[0].n);
    const current = await tx.query(
      `SELECT state::text AS state FROM "CourierSettlementInvoice" ` +
        `WHERE tenant_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
      [tenantId, invoiceId],
    );
    const state = current[0]?.state as string | undefined;
    const preFinalize =
      state !== undefined &&
      (PRE_FINALIZE_STATES as readonly string[]).includes(state);
    if (preFinalize) {
      const open = await tx.query(
        `SELECT count(*) FILTER (WHERE severity = 'red')::text AS red, ` +
          `count(*) FILTER (WHERE severity = 'yellow')::text AS yellow ` +
          `FROM "CourierSettlementException" WHERE tenant_id = $1 ` +
          `AND "invoiceId" = $2 AND status = 'open'`,
        [tenantId, invoiceId],
      );
      const next =
        Number(open[0].red) > 0
          ? 'ISSUE_FOUND'
          : Number(open[0].yellow) > 0
            ? 'REVIEW_REQUIRED'
            : 'READY_FOR_REVIEW';
      if (next !== state) {
        await tx.query(
          `UPDATE "CourierSettlementInvoice" SET ` +
            `state = $3::"CourierSettlementInvoiceState", ` +
            `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2`,
          [tenantId, invoiceId, next],
        );
        await this.recordActivityTx(tx, tenantId, {
          invoiceId,
          action: 'EFFECTIVE_STATE_CHANGED',
          actor: actor ?? null,
          detail: {
            from: state,
            to: next,
            reason: 'exception re-evaluation',
          },
          dedupeKey: `state-refresh:${invoiceId}:${state}:${next}`,
        });
      }
    }
    const totals = await this.aggregateTotalsTx(tx, tenantId, invoiceId);
    await tx.query(
      `UPDATE "CourierSettlementInvoice" SET "effectiveTotals" = $3::jsonb, ` +
        (preFinalize
          ? ''
          : `state = 'ADJUSTED'::"CourierSettlementInvoiceState", `) +
        `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2`,
      [tenantId, invoiceId, JSON.stringify(totalsToJson(totals))],
    );
    await this.recordActivityTx(tx, tenantId, {
      invoiceId,
      action: 'ADJUSTED',
      actor: actor ?? null,
      detail: { adjustmentCount },
    });
  }

  /** writeBackMany twin: absolute shippingCost recompute, exact. */
  private async writeBackManyTx(
    tx: Tx,
    tenantId: string,
    orderIds: string[],
    actor?: string | null,
  ) {
    if (orderIds.length === 0) return [];
    const rows = await tx.query(
      `SELECT r."invoiceId", i.state::text AS "invoiceState", ` +
        `r."rowClass"::text AS "rowClass", r."orderId", ` +
        `r."supersededByRowId", r."effectiveCharges"::text AS "effectiveCharges", ` +
        `r."declaredCharges"::text AS "declaredCharges" ` +
        `FROM "CourierSettlementRow" r JOIN "CourierSettlementInvoice" i ` +
        `ON i.id = r."invoiceId" AND i.tenant_id = $1 ` +
        `WHERE r.tenant_id = $1 AND r."orderId" = ANY($2)`,
      [tenantId, orderIds],
    );
    const orders = await tx.query(
      `SELECT id, "shippingCost"::text AS "shippingCost", ` +
        `"shippingCostSource", timeline FROM "Order" ` +
        `WHERE tenant_id = $1 AND id = ANY($2) ORDER BY id ASC FOR UPDATE`,
      [tenantId, orderIds],
    );
    const rowsByOrder = new Map<string, Row[]>();
    for (const r of rows) {
      const list = rowsByOrder.get(r.orderId as string);
      if (list) list.push(r);
      else rowsByOrder.set(r.orderId as string, [r]);
    }
    const orderById = new Map(orders.map((o) => [o.id as string, o]));
    const finalized = new Set<string>(FINALIZED_INVOICE_STATES);
    const results: {
      orderId: string;
      before: { value: number | null; source: string | null };
      after: { value: number; source: string };
      zeroCostReview: boolean;
    }[] = [];

    for (const orderId of orderIds) {
      const orderRows = rowsByOrder.get(orderId) ?? [];
      const contributing = orderRows.filter(
        (r) =>
          finalized.has(r.invoiceState as string) &&
          r.rowClass === 'DATA' &&
          r.supersededByRowId == null,
      );
      if (contributing.length === 0) continue;
      const projection = roundMoney(
        contributing.reduce(
          (s, r) => addMoney(s, money(r.effectiveCharges as string)),
          ZERO(),
        ),
      );
      const zeroDeclared = contributing.filter((r) =>
        money(r.declaredCharges as string)
          .abs()
          .isLessThanOrEqualTo(money('0.005')),
      ).length;
      const zeroCostReview = projection.isZero() && zeroDeclared > 0;
      const order = orderById.get(orderId);
      if (!order) continue;
      const before = {
        value:
          order.shippingCost == null
            ? null
            : numOf(money(order.shippingCost as string)),
        source: (order.shippingCostSource as string | null) ?? null,
      };
      const timeline = Array.isArray(order.timeline)
        ? [...(order.timeline as unknown[])]
        : [];
      timeline.push({
        status: 'Courier cost updated',
        timestamp: new Date().toISOString(),
        note:
          `Courier invoice: shipping cost ${before.value ?? '—'} (${before.source ?? 'none'}) → ` +
          `${numOf(projection)} (courier_invoice)`,
        actor: actor ?? null,
      });
      await tx.query(
        `UPDATE "Order" SET "shippingCost" = $3::numeric, ` +
          `"shippingCostSource" = 'courier_invoice', ` +
          `timeline = $4::jsonb, "updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [
          tenantId,
          orderId,
          moneyToString(projection),
          JSON.stringify(timeline),
        ],
      );
      if (zeroCostReview) {
        const source = orderRows.find(
          (r) =>
            r.supersededByRowId == null &&
            finalized.has(r.invoiceState as string),
        );
        if (source) {
          await tx.query(
            `INSERT INTO "CourierSettlementException" (tenant_id, id, ` +
              `"invoiceId", "orderId", "ruleId", severity, blocked, status, ` +
              `message, context, "createdAt", "updatedAt") VALUES ` +
              `($1, gen_random_uuid(), $2, $3, 'ZERO_COST_REVIEW', ` +
              `'yellow', false, 'open', $4, $5::jsonb, ${NOW_UTC}, ${NOW_UTC})`,
            [
              tenantId,
              source.invoiceId,
              orderId,
              'Invoice covers the order but declares no courier charge; the 0 projection is recorded.',
              JSON.stringify({ orderId, projection: numOf(projection) }),
            ],
          );
        }
      }
      results.push({
        orderId,
        before,
        after: { value: numOf(projection), source: 'courier_invoice' },
        zeroCostReview,
      });
    }
    return results;
  }

  // ── Adjustments closure ─────────────────────────────────────

  private async loadRowTx(tx: Tx, tenantId: string, rowId: string) {
    const rows = await tx.query(
      `SELECT id, "invoiceId", "orderId", ` +
        `"declaredCollected"::text AS "declaredCollected", ` +
        `"declaredCharges"::text AS "declaredCharges", ` +
        `"declaredNet"::text AS "declaredNet", ` +
        `"effectiveCollected"::text AS "effectiveCollected", ` +
        `"effectiveCharges"::text AS "effectiveCharges", ` +
        `"effectiveNet"::text AS "effectiveNet" ` +
        `FROM "CourierSettlementRow" WHERE tenant_id = $1 AND id = $2 ` +
        `LIMIT 1 FOR UPDATE`,
      [tenantId, rowId],
    );
    return rows[0] ?? null;
  }

  private readTargetExact(
    row: Row | null,
    field: string,
  ): MoneyValue {
    if (!row) return ZERO();
    const map: Record<string, unknown> = {
      collected: row.effectiveCollected,
      charges: row.effectiveCharges,
      net: row.effectiveNet,
      effectiveCollected: row.effectiveCollected,
      effectiveCharges: row.effectiveCharges,
      effectiveNet: row.effectiveNet,
      declaredCollected: row.declaredCollected,
      declaredCharges: row.declaredCharges,
      declaredNet: row.declaredNet,
    };
    const v = map[field];
    return v == null ? ZERO() : money(v as string);
  }

  private async insertAdjustmentTx(
    tx: Tx,
    tenantId: string,
    data: {
      invoiceId: string;
      rowId: string | null;
      adjustmentClass: string;
      field: string;
      originalValue: string | null;
      adjustedValue: string | null;
      difference: MoneyValue | null;
      reason: string | null;
      counterpart: string | null;
      userId: string | null;
      journalEntryId: string | null;
      reversalOfId?: string | null;
    },
  ) {
    const rows = await tx.query(
      `INSERT INTO "CourierSettlementAdjustment" AS a (tenant_id, id, ` +
        `"invoiceId", "rowId", "adjustmentClass", field, "originalValue", ` +
        `"adjustedValue", difference, reason, counterpart, "userId", ` +
        `"journalEntryId", "createdAt", "reversalOfId") VALUES ` +
        `($1, gen_random_uuid(), $2, $3, $4, $5, $6, $7, $8::numeric, ` +
        `$9, $10, $11, $12, ${NOW_UTC}, $13) ` +
        `RETURNING ${cols('a', ADJUSTMENT)}`,
      [
        tenantId,
        data.invoiceId,
        data.rowId,
        data.adjustmentClass,
        data.field,
        data.originalValue,
        data.adjustedValue,
        data.difference === null ? null : moneyToString(data.difference),
        data.reason,
        data.counterpart,
        data.userId,
        data.journalEntryId,
        data.reversalOfId ?? null,
      ],
    );
    return mapRow(rows[0], ADJUSTMENT);
  }

  async createAdjustment(
    tenantId: string,
    input: CreateAdjustmentMoneyInput,
  ) {
    return this.moneyTx(tenantId, async (tx) => {
      const invoices = await tx.query(
        `SELECT id, "displayId" FROM "CourierSettlementInvoice" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
        [tenantId, input.invoiceId],
      );
      if (!invoices[0]) throw new NotFoundException('Invoice not found');
      const invoice = invoices[0];
      const row = input.rowId
        ? await this.loadRowTx(tx, tenantId, input.rowId)
        : null;
      const before = this.readTargetExact(row, input.field);
      const adjusted = parseMoneyExact(input.adjustedValue);
      const difference = roundMoney(subMoney(adjusted, before));

      let counterpart: Counterpart | null;
      let deltaG = ZERO();
      let deltaC = ZERO();
      let deltaN = ZERO();
      const isNet = input.field === 'effectiveNet' || input.field === 'net';
      const isCollected =
        input.field === 'effectiveCollected' || input.field === 'collected';
      if (input.adjustmentClass === 'cost') {
        counterpart =
          input.counterpart ??
          (difference.abs().isGreaterThan(0) ? null : 'net');
        deltaC = difference;
        deltaN = counterpart === 'net' ? roundMoney(difference.negated()) : ZERO();
        deltaG = counterpart === 'gross' ? difference : ZERO();
      } else {
        counterpart = input.counterpart ?? (isCollected ? 'gross' : null);
        deltaN = isNet ? difference : ZERO();
        deltaG = isCollected ? difference : ZERO();
      }

      const validation = buildCorrectionEntryExact({
        deltaG,
        deltaC,
        deltaN,
        counterpart,
        residualThreshold: await this.thresholdTx(tx, tenantId),
      });
      if (validation.rejected) {
        throw new BadRequestException(validation.rejectionReason);
      }
      const posted = await this.postCorrectionTx(tx, tenantId, {
        invoiceId: input.invoiceId,
        deltaG,
        deltaC,
        deltaN,
        counterpart,
        entryDate: dhakaEntryDate(),
        referenceNo: `${INVOICE_DISPLAY_PREFIX}-${invoice.displayId}-adj`,
        description: `Correction of ${invoice.displayId} (${input.field}, counterpart=${counterpart ?? 'none'})`,
        actor: input.actor ?? null,
      });
      const record = await this.insertAdjustmentTx(tx, tenantId, {
        invoiceId: input.invoiceId,
        rowId: input.rowId ?? null,
        adjustmentClass: input.adjustmentClass,
        field: input.field,
        originalValue: moneyToString(before),
        adjustedValue: moneyToString(adjusted),
        difference,
        reason: input.reason ?? null,
        counterpart,
        userId: input.actor ?? null,
        journalEntryId: posted.journalEntryId,
      });

      if (row) {
        const effCollected = money(row.effectiveCollected as string);
        const effCharges = money(row.effectiveCharges as string);
        const effNet = money(row.effectiveNet as string);
        let residual: MoneyValue;
        if (input.adjustmentClass === 'cost') {
          residual = roundMoney(subMoney(subMoney(effCollected, adjusted), effNet));
          await tx.query(
            `UPDATE "CourierSettlementRow" SET "effectiveCharges" = $3::numeric, ` +
              `"effectiveResidual" = $4::numeric, "hasAdjustment" = true, ` +
              `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2`,
            [
              tenantId,
              row.id,
              moneyToString(adjusted),
              moneyToString(residual),
            ],
          );
          if (row.orderId) {
            await this.writeBackManyTx(
              tx,
              tenantId,
              [row.orderId as string],
              input.actor,
            );
          }
        } else {
          residual = roundMoney(
            subMoney(
              subMoney(isCollected ? adjusted : effCollected, effCharges),
              isNet ? adjusted : effNet,
            ),
          );
          await tx.query(
            `UPDATE "CourierSettlementRow" SET ` +
              (isNet ? `"effectiveNet" = $3::numeric, ` : '') +
              (isCollected ? `"effectiveCollected" = $3::numeric, ` : '') +
              `"effectiveResidual" = $4::numeric, "hasAdjustment" = true, ` +
              `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2`,
            [
              tenantId,
              row.id,
              moneyToString(adjusted),
              moneyToString(residual),
            ],
          );
        }
      }
      await this.afterCascadeTx(tx, tenantId, input.invoiceId, input.actor);
      return record;
    });
  }

  async reverseAdjustment(
    tenantId: string,
    adjustmentId: string,
    reason: string,
    actor?: string | null,
  ) {
    return this.moneyTx(tenantId, async (tx) => {
      const originals = await tx.query(
        `SELECT ${cols('a', ADJUSTMENT)} FROM "CourierSettlementAdjustment" a ` +
          `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1 FOR UPDATE OF a`,
        [tenantId, adjustmentId],
      );
      if (!originals[0]) throw new NotFoundException('Adjustment not found');
      const original = mapRow(originals[0], ADJUSTMENT);
      if (original.reversedById) {
        throw new BadRequestException('Adjustment already reversed');
      }
      const invoices = await tx.query(
        `SELECT id, "displayId" FROM "CourierSettlementInvoice" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, original.invoiceId],
      );
      const invoice = invoices[0];
      const difference =
        original.difference === null
          ? ZERO()
          : money(String(original.difference));
      const isNet =
        original.field === 'effectiveNet' || original.field === 'net';
      const isCollected =
        original.field === 'effectiveCollected' ||
        original.field === 'collected';
      const isCost = original.adjustmentClass === 'cost';

      let journalEntryId: string | null = null;
      if (original.journalEntryId) {
        const posted = await this.postCorrectionTx(tx, tenantId, {
          invoiceId: original.invoiceId,
          deltaG: isCollected ? difference.negated() : ZERO(),
          deltaC: isCost ? difference.negated() : ZERO(),
          // Preserved Prisma formula (see header).
          deltaN:
            isNet && original.counterpart === 'net' ? difference : ZERO(),
          counterpart: original.counterpart as Counterpart | null,
          entryDate: dhakaEntryDate(),
          referenceNo: `${INVOICE_DISPLAY_PREFIX}-${invoice?.displayId ?? original.invoiceId}-rev`,
          description: `Reversal of adjustment ${original.id} (${original.field})`,
          actor: actor ?? null,
        });
        journalEntryId = posted.journalEntryId;
      }
      const reversal = await this.insertAdjustmentTx(tx, tenantId, {
        invoiceId: original.invoiceId,
        rowId: original.rowId,
        adjustmentClass: original.adjustmentClass,
        field: original.field,
        originalValue: original.adjustedValue,
        adjustedValue: original.originalValue,
        difference: roundMoney(difference.negated()),
        reason,
        counterpart: original.counterpart,
        userId: actor ?? null,
        journalEntryId,
        reversalOfId: original.id,
      });
      await tx.query(
        `UPDATE "CourierSettlementAdjustment" SET "reversedById" = $3 ` +
          `WHERE tenant_id = $1 AND id = $2 AND "reversedById" IS NULL`,
        [tenantId, original.id, reversal.id],
      );

      if (original.rowId) {
        const row = await this.loadRowTx(tx, tenantId, original.rowId);
        if (row) {
          const column = isCost
            ? 'effectiveCharges'
            : isNet
              ? 'effectiveNet'
              : 'effectiveCollected';
          const restored = roundMoney(
            subMoney(money(row[column] as string), difference),
          );
          await tx.query(
            `UPDATE "CourierSettlementRow" SET "${column}" = $3::numeric, ` +
              `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2`,
            [tenantId, row.id, moneyToString(restored)],
          );
          if (isCost && row.orderId) {
            await this.writeBackManyTx(
              tx,
              tenantId,
              [row.orderId as string],
              actor,
            );
          }
        }
      }
      await this.afterCascadeTx(tx, tenantId, original.invoiceId, actor);
      return reversal;
    });
  }

  // ── Finalize closure ────────────────────────────────────────

  async reclaimStale(
    tenantId: string,
    invoiceId: string,
    actor?: string | null,
  ): Promise<boolean> {
    return this.moneyTx(tenantId, async (tx) => {
      const cutoff = new Date(Date.now() - FINALIZING_STALE_MS);
      const rows = await tx.query(
        `UPDATE "CourierSettlementInvoice" SET ` +
          `state = 'READY_FOR_REVIEW'::"CourierSettlementInvoiceState", ` +
          `"finalizingToken" = NULL, "finalizingStartedAt" = NULL, ` +
          `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2 ` +
          `AND state::text = 'FINALIZING' AND ("finalizingStartedAt" IS NULL ` +
          `OR "finalizingStartedAt" < ($3::timestamptz AT TIME ZONE 'UTC')) ` +
          `RETURNING id`,
        [tenantId, invoiceId, cutoff.toISOString()],
      );
      if (!rows[0]) return false;
      await this.recordActivityTx(tx, tenantId, {
        invoiceId,
        action: 'EFFECTIVE_STATE_CHANGED',
        actor: actor ?? null,
        detail: { reclaimedStaleFinalizing: true },
      });
      return true;
    });
  }

  async discard(tenantId: string, invoiceId: string) {
    return this.moneyTx(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT state::text AS state FROM "CourierSettlementInvoice" ` +
          `WHERE tenant_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
        [tenantId, invoiceId],
      );
      if (!rows[0]) throw new NotFoundException('Invoice not found');
      const state = rows[0].state as string;
      if (state === 'FINALIZING') {
        throw new ConflictException(
          'A finalization is in flight; reclaim it before discarding',
        );
      }
      if ((FINALIZED_INVOICE_STATES as readonly string[]).includes(state)) {
        throw new ConflictException(
          `Invoice in state ${state} is financially finalized and cannot be discarded`,
        );
      }
      await tx.query(
        `DELETE FROM "CourierSettlementInvoice" WHERE tenant_id = $1 AND id = $2`,
        [tenantId, invoiceId],
      );
      return { invoiceId, deleted: true };
    });
  }

  async finalize(tenantId: string, invoiceId: string, actor?: string | null) {
    const phase = await this.moneyTx(tenantId, async (tx) => {
      const invoices = await tx.query(
        `SELECT id, "displayId", courier, state::text AS state, version, ` +
          `("finalizedAt" AT TIME ZONE 'UTC') AS "finalizedAt" ` +
          `FROM "CourierSettlementInvoice" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, invoiceId],
      );
      if (!invoices[0]) throw new NotFoundException('Invoice not found');
      const invoice = invoices[0];
      if (invoice.state === 'FINALIZING') {
        throw new ConflictException('Invoice is already being finalized');
      }
      if (
        !(CLAIMABLE_STATES as readonly string[]).includes(
          invoice.state as string,
        )
      ) {
        throw new ConflictException(
          `Invoice in state ${invoice.state} cannot be finalized`,
        );
      }
      const redRows = await tx.query(
        `SELECT "ruleId" FROM "CourierSettlementException" ` +
          `WHERE tenant_id = $1 AND "invoiceId" = $2 AND severity = 'red' ` +
          `ORDER BY "createdAt" ASC, id ASC`,
        [tenantId, invoiceId],
      );
      const unackedRows = await tx.query(
        `SELECT "ruleId" FROM "CourierSettlementException" ` +
          `WHERE tenant_id = $1 AND "invoiceId" = $2 AND severity = 'yellow' ` +
          `AND status <> 'acknowledged' ORDER BY "createdAt" ASC, id ASC`,
        [tenantId, invoiceId],
      );
      const ackSetting = await this.settingTx(
        tx,
        tenantId,
        SETTING_REQUIRE_WARNING_ACK,
      );
      const requireAck =
        ackSetting == null
          ? DEFAULT_REQUIRE_WARNING_ACK
          : ackSetting === 'true';
      if (redRows.length > 0) {
        throw new BadRequestException(
          `Blocking issues must be resolved before finalizing: ${redRows.map((e) => e.ruleId).join(', ')}`,
        );
      }
      if (requireAck && unackedRows.length > 0) {
        throw new BadRequestException(
          `Acknowledge warnings before finalizing: ${unackedRows.map((e) => e.ruleId).join(', ')}`,
        );
      }

      // CAS claim (exactly-once), folded into the snapshot tx.
      const claim = await tx.query(
        `UPDATE "CourierSettlementInvoice" SET ` +
          `state = 'FINALIZING'::"CourierSettlementInvoiceState", ` +
          `"finalizingToken" = gen_random_uuid()::text, ` +
          `"finalizingStartedAt" = ${NOW_UTC}, "updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND id = $2 ` +
          `AND state::text = ANY($3) RETURNING id`,
        [tenantId, invoiceId, [...CLAIMABLE_STATES]],
      );
      if (claim.length !== 1) {
        throw new ConflictException(
          'Invoice was finalized by another request',
        );
      }

      const rows = await tx.query(
        `SELECT "rowNumber", "rowClass"::text AS "rowClass", ` +
          `"rowKind"::text AS "rowKind", "consignmentId", "orderId", ` +
          `"matchMethod", "supersededByRowId", "reviewState", ` +
          `"declaredCollected"::text AS "declaredCollected", ` +
          `"declaredCharges"::text AS "declaredCharges", ` +
          `"declaredNet"::text AS "declaredNet", ` +
          `"effectiveCollected"::text AS "effectiveCollected", ` +
          `"effectiveCharges"::text AS "effectiveCharges", ` +
          `"effectiveNet"::text AS "effectiveNet" ` +
          `FROM "CourierSettlementRow" WHERE tenant_id = $1 ` +
          `AND "invoiceId" = $2 ORDER BY "rowNumber" ASC`,
        [tenantId, invoiceId],
      );
      const data = rows.filter(
        (r) => r.rowClass === 'DATA' && r.supersededByRowId == null,
      );
      const sum = (key: string, pred?: (v: MoneyValue) => boolean) =>
        roundMoney(
          data.reduce((s, r) => {
            const v = money(r[key] as string);
            return pred && !pred(v) ? s : addMoney(s, v);
          }, ZERO()),
        );
      const collected = sum('effectiveCollected');
      const charges = sum('effectiveCharges');
      const net = sum('effectiveNet');
      const totals: InvoiceTotalsExact = {
        collected,
        charges,
        net,
        residual: roundMoney(subMoney(subMoney(collected, charges), net)),
        cashReceived: sum('effectiveNet', (v) => v.isGreaterThan(0)),
        cashDisbursed: roundMoney(
          sum('effectiveNet', (v) => v.isLessThan(0)).negated(),
        ),
      };
      const totalsJson = totalsToJson(totals);

      const versions = await tx.query(
        `SELECT count(*)::text AS n FROM "CourierSettlementFinalizationSnapshot" ` +
          `WHERE tenant_id = $1 AND "invoiceId" = $2`,
        [tenantId, invoiceId],
      );
      await tx.query(
        `INSERT INTO "CourierSettlementFinalizationSnapshot" (tenant_id, id, ` +
          `"invoiceId", version, "takenAt", "takenById", totals, rows) VALUES ` +
          `($1, gen_random_uuid(), $2, $3, ${NOW_UTC}, $4, $5::jsonb, $6::jsonb)`,
        [
          tenantId,
          invoiceId,
          Number(versions[0].n) + 1,
          actor ?? null,
          JSON.stringify(totalsJson),
          JSON.stringify(
            rows.map((r) => ({
              rowNumber: r.rowNumber,
              rowClass: r.rowClass,
              rowKind: r.rowKind,
              consignmentId: r.consignmentId,
              orderId: r.orderId,
              matchMethod: r.matchMethod,
              declaredCollected: numOf(money(r.declaredCollected as string)),
              declaredCharges: numOf(money(r.declaredCharges as string)),
              declaredNet: numOf(money(r.declaredNet as string)),
              effectiveCollected: numOf(money(r.effectiveCollected as string)),
              effectiveCharges: numOf(money(r.effectiveCharges as string)),
              effectiveNet: numOf(money(r.effectiveNet as string)),
              reviewState: r.reviewState,
            })),
          ),
        ],
      );
      await tx.query(
        `UPDATE "CourierSettlementInvoice" SET ` +
          `state = 'FINALIZED_PENDING_ACCOUNTING'::"CourierSettlementInvoiceState", ` +
          `"effectiveTotals" = $3::jsonb, "finalizedAt" = ${NOW_UTC}, ` +
          `"finalizedBy" = $4, "finalizingToken" = NULL, ` +
          `"finalizingStartedAt" = NULL, version = version + 1, ` +
          `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2`,
        [tenantId, invoiceId, JSON.stringify(totalsJson), actor ?? null],
      );
      const orderIds = [
        ...new Set(
          data.filter((r) => r.orderId).map((r) => r.orderId as string),
        ),
      ];
      const written = await this.writeBackManyTx(tx, tenantId, orderIds, actor);
      await this.recordActivityTx(tx, tenantId, {
        invoiceId,
        action: 'SNAPSHOT_TAKEN',
        actor: actor ?? null,
        detail: { totals: totalsJson },
        dedupeKey: `snapshot:${(invoice.version as number) + 1}`,
      });
      await this.recordActivityTx(tx, tenantId, {
        invoiceId,
        action: 'FINALIZED',
        actor: actor ?? null,
        detail: { totals: totalsJson, costWrites: written.length },
        dedupeKey: `finalized:${(invoice.version as number) + 1}`,
      });
      return {
        invoice,
        totals,
        totalsJson,
        costWrites: written.length,
      };
    });

    // Accounting post after commit; failure is honest, not fatal.
    const warnings: string[] = [];
    let journalEntryId: string | null = null;
    let accountingStatus = 'PENDING';
    let state = 'FINALIZED_PENDING_ACCOUNTING';
    let accountingEnabled = false;
    try {
      accountingEnabled = await this.moneyTx(tenantId, async (tx) => {
        const v = await this.settingTx(tx, tenantId, SETTING_ACCOUNTING_ENABLED);
        return v === 'true';
      });
    } catch {
      accountingEnabled = false;
    }

    if (!accountingEnabled) {
      accountingStatus = 'SKIPPED_ACCOUNTING_DISABLED';
      state = 'ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED';
      await this.moneyTx(tenantId, (tx) =>
        tx.query(
          `UPDATE "CourierSettlementInvoice" SET ` +
            `"accountingStatus" = 'SKIPPED_ACCOUNTING_DISABLED'::"CourierSettlementAccountingStatus", ` +
            `state = 'ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED'::"CourierSettlementInvoiceState", ` +
            `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2`,
          [tenantId, invoiceId],
        ),
      );
      warnings.push(
        'Accounting is disabled; the invoice is finalized but no journal was posted.',
      );
    } else {
      try {
        const posted = await this.moneyTx(tenantId, async (tx) => {
          const result = await this.postFinalizationTx(tx, tenantId, {
            invoiceId,
            gross: phase.totals.collected,
            charges: phase.totals.charges,
            net: phase.totals.net,
            // Preserved: pre-claim finalizedAt (usually null) ?? now.
            entryDate:
              (phase.invoice.finalizedAt as Date | null) ?? new Date(),
            referenceNo: `${INVOICE_DISPLAY_PREFIX}-${phase.invoice.displayId}`,
            description: `Courier settlement ${phase.invoice.displayId} (${phase.invoice.courier})`,
            actor,
          });
          await tx.query(
            `UPDATE "CourierSettlementInvoice" SET ` +
              `"accountingStatus" = 'POSTED'::"CourierSettlementAccountingStatus", ` +
              `state = 'ACCOUNTING_POSTED'::"CourierSettlementInvoiceState", ` +
              `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2`,
            [tenantId, invoiceId],
          );
          await this.recordActivityTx(tx, tenantId, {
            invoiceId,
            action: 'POSTED_ACCOUNTING',
            actor: actor ?? null,
            detail: {
              journalEntryId: result.journalEntryId,
              adopted: result.adopted,
            },
            dedupeKey: `posted:${result.journalEntryId}`,
          });
          return result;
        });
        journalEntryId = posted.journalEntryId;
        accountingStatus = 'POSTED';
        state = 'ACCOUNTING_POSTED';
      } catch (e) {
        const message = (e as Error).message;
        await this.moneyTx(tenantId, async (tx) => {
          await this.markFailureTx(tx, tenantId, invoiceId, message, actor);
          await tx.query(
            `UPDATE "CourierSettlementInvoice" SET ` +
              `state = 'ACCOUNTING_FAILED'::"CourierSettlementInvoiceState", ` +
              `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2`,
            [tenantId, invoiceId],
          );
        });
        accountingStatus = 'FAILED';
        state = 'ACCOUNTING_FAILED';
        warnings.push(
          `Accounting posting failed: ${message}. Use Repair to retry.`,
        );
      }
    }
    return {
      invoiceId,
      state,
      accountingStatus,
      journalEntryId,
      totals: phase.totalsJson,
      warnings,
      costWrites: phase.costWrites,
    };
  }

  async repairAccounting(
    tenantId: string,
    invoiceId: string,
    actor?: string | null,
  ) {
    return this.moneyTx(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT id, "displayId", courier, state::text AS state, ` +
          `"effectiveTotals", ("finalizedAt" AT TIME ZONE 'UTC') AS "finalizedAt" ` +
          `FROM "CourierSettlementInvoice" WHERE tenant_id = $1 AND id = $2 ` +
          `LIMIT 1 FOR UPDATE`,
        [tenantId, invoiceId],
      );
      if (!rows[0]) throw new NotFoundException('Invoice not found');
      const invoice = rows[0];
      if (invoice.state !== 'ACCOUNTING_FAILED') {
        throw new ConflictException(
          'Only an ACCOUNTING_FAILED invoice can be repaired',
        );
      }
      const raw = (invoice.effectiveTotals ?? {}) as Record<string, unknown>;
      const pick = (key: string): MoneyValue => {
        const v = raw[key];
        return typeof v === 'number' && Number.isFinite(v)
          ? money(String(v))
          : ZERO();
      };
      const totals: InvoiceTotalsExact = {
        collected: pick('collected'),
        charges: pick('charges'),
        net: pick('net'),
        residual: pick('residual'),
        cashReceived: pick('cashReceived'),
        cashDisbursed: pick('cashDisbursed'),
      };
      const posted = await this.postFinalizationTx(tx, tenantId, {
        invoiceId,
        gross: totals.collected,
        charges: totals.charges,
        net: totals.net,
        entryDate: (invoice.finalizedAt as Date | null) ?? new Date(),
        referenceNo: `${INVOICE_DISPLAY_PREFIX}-${invoice.displayId}`,
        description: `Courier settlement ${invoice.displayId} (${invoice.courier}) — repair`,
        actor,
      });
      await tx.query(
        `UPDATE "CourierSettlementInvoice" SET ` +
          `state = 'ACCOUNTING_POSTED'::"CourierSettlementInvoiceState", ` +
          `"accountingStatus" = 'POSTED'::"CourierSettlementAccountingStatus", ` +
          `"accountingError" = NULL, "updatedAt" = ${NOW_UTC} ` +
          `WHERE tenant_id = $1 AND id = $2`,
        [tenantId, invoiceId],
      );
      await this.recordActivityTx(tx, tenantId, {
        invoiceId,
        action: 'ACCOUNTING_REPAIRED',
        actor: actor ?? null,
        detail: {
          journalEntryId: posted.journalEntryId,
          adopted: posted.adopted,
        },
        dedupeKey: `repaired:${posted.journalEntryId}`,
      });
      return {
        invoiceId,
        state: 'ACCOUNTING_POSTED',
        accountingStatus: 'POSTED',
        journalEntryId: posted.journalEntryId,
        totals: totalsToJson(totals),
        warnings: [] as string[],
        costWrites: 0,
      };
    });
  }
}

// Packet23-C proposed granular keys (flag OFF until coordinator
// registers them + env companions, with `requires:
// ['accounting.journal-posting']` on all three; ClosureKey casts
// go away then).
const ADJUSTMENTS_KEY = 'courier-settlement.adjustments' as ClosureKey;
const FINALIZE_KEY = 'courier-settlement.finalize' as ClosureKey;
const ACCOUNTING_POSTING_KEY =
  'courier-settlement.accounting-posting' as ClosureKey;

function selectMoney(
  key: ClosureKey,
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: CourierSettlementMoneyDrizzleRepository;
  tenantId: string;
} | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(key, tenantId)) return null;
  if (!database) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired ` +
        'into CourierSettlementModule; refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new CourierSettlementMoneyDrizzleRepository(database),
    tenantId: requireTenantId(),
  };
}

export function courierSettlementAdjustmentsDrizzle(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
) {
  return selectMoney(ADJUSTMENTS_KEY, database, flags);
}

export function courierSettlementFinalizeDrizzle(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
) {
  return selectMoney(FINALIZE_KEY, database, flags);
}

export function courierSettlementAccountingPostingDrizzle(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
) {
  return selectMoney(ACCOUNTING_POSTING_KEY, database, flags);
}
