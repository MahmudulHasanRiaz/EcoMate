// ── Phase 2 — auto-journal for RECORDED money movements.
//
// Invariants (non-negotiable, and mirrored in payment-journal.entry.ts):
//
//  1. Every RECORDED (PAID / verified) non-COD payment posts exactly ONE
//     balanced journal entry, through the same `AccountingService.createEntry`
//     the COD courier settlement uses — same service, same entry shape, same
//     append-only behaviour.
//  2. Courier-collected COD cash posts NOTHING here. The courier settlement
//     already posts that leg at finalization (Dr cash / Dr courier expense /
//     Cr COD clearing); posting it again would double count the same cash.
//     D15 (2026-10-24): the guard is payment-level — a DIRECT gateway receipt
//     on a COD order (bKash advance etc.) is not the courier's money and DOES
//     post here. See `isCourierSettledCodReceipt()` in
//     ./payment-journal.entry.ts — THE guard, called at each entry point.
//  3. Idempotent. The payment's own identity is the anchor: the unique
//     `journalEntryId` column on Payment/PayrollPayment/SupplierPayment is the
//     exactly-once constraint, an already-posted payment is ADOPTED (never
//     re-posted), and a row lock serializes concurrent posters for one payment.
//  4. Voiding/reversing writes a COMPENSATING entry (`reversalJournalEntryId`)
//     on the original entry's own accounts. Books stay append-only — nothing is
//     ever deleted.
//  5. Posting never breaks the money movement. Every entry point is called
//     AFTER the payment's own transaction has committed, and every one of them
//     returns an outcome instead of throwing.

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PaymentStatus } from '../database/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { AccountingService } from './accounting.service';
import {
  FinancialPeriodsService,
} from '../financial-periods/financial-periods.service';
import { dhakaDateParts } from '../common/utils/dhaka-time';

import {
  ORDER_PAYMENT_REFERENCE_PREFIX,
  PAYROLL_PAYMENT_REFERENCE_PREFIX,
  SUPPLIER_PAYMENT_REFERENCE_PREFIX,
} from './payment-journal.constants';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  AccountingDrizzleRepository,
  selectAccountingBackfillScan,
  selectAccountingGate,
  selectAccountingJournalPosting,
} from './accounting-drizzle.repository';
import {
  LedgerLeg,
  isBalanced,
  isCourierSettledCodReceipt,
  round2,
} from './payment-journal.entry';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';

export type PaymentJournalStatus =
  | 'posted'
  | 'adopted'
  | 'reversed'
  | 'skipped'
  | 'failed'
  /** Dry-run only: every guard passed, so a real run WOULD post an entry. */
  | 'would_post';

export interface PaymentJournalOutcome {
  status: PaymentJournalStatus;
  journalEntryId: string | null;
  /** Always set for `skipped`/`failed`/`would_post` — never a silent no-op. */
  reason?: string;
}

export interface PaymentJournalBackfillItem {
  kind: 'order' | 'payroll' | 'supplier';
  paymentId: string;
  amount: number;
  outcome: PaymentJournalOutcome;
}

export interface PaymentJournalBackfillResult {
  dryRun: boolean;
  scanned: number;
  posted: number;
  adopted: number;
  /** Dry-run only: candidates whose full guard chain passed. */
  wouldPost: number;
  skipped: number;
  failed: number;
  items: PaymentJournalBackfillItem[];
}

/** Scan cap per payment kind, so a bulk run is always bounded. */
const BACKFILL_MAX_PER_KIND = 2000;
const BACKFILL_DEFAULT_PER_KIND = 500;

/** The three payment tables that carry the journal identity anchor. */
type AnchorTable = 'Payment' | 'PayrollPayment' | 'SupplierPayment';

interface DraftLeg extends LedgerLeg {
  accountId: string;
}

interface AnchorDelegate {
  findUnique(args: any): Promise<any>;
  findFirst(args: any): Promise<any>;
  update(args: any): Promise<any>;
}

function skip(reason: string): PaymentJournalOutcome {
  return { status: 'skipped', journalEntryId: null, reason };
}

function adopted(journalEntryId: string): PaymentJournalOutcome {
  return { status: 'adopted', journalEntryId };
}

/** Dry-run verdict: the full guard chain passed, but nothing was written. */
function wouldPost(): PaymentJournalOutcome {
  return { status: 'would_post', journalEntryId: null, reason: 'dry_run' };
}

/** `Payment.recordedBy` may carry the admin's `staff:<userId>` tag. */
function actorIdFrom(tag: string | null | undefined): string | null {
  if (!tag) return null;
  return tag.startsWith('staff:') ? tag.slice('staff:'.length) : tag;
}

/** Dhaka-calendar-day attribution for the entry date (mirrors the settlement's
 * `dhakaEntryDate`). The UTC-midnight-of-the-Dhaka-day instant always falls
 * inside a UTC-boundary monthly period. */
function dhakaEntryDate(d: Date): Date {
  const { year, month, day } = dhakaDateParts(d);
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
}

@Injectable()
export class PaymentJournalService {
  private readonly logger = new Logger(PaymentJournalService.name);

  private readonly drizzleJournalRepo?: AccountingDrizzleRepository;

  private readonly db: LaneDPinnedClient;

  constructor(
    private readonly prisma: PrismaService,
    private readonly accounting: AccountingService,
    private readonly periods: FinancialPeriodsService,
    // Optional (appended last): 'accounting.journal-posting'
    // dual-path (packet22-B, flag-off). Unwired = Prisma.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {

    this.db = laneDPinned(database, prisma);
    this.drizzleJournalRepo = database
      ? new AccountingDrizzleRepository(database)
      : undefined;
  }

  private drizzleJournal() {
    return selectAccountingJournalPosting(this.flags, this.drizzleJournalRepo);
  }

  /**
   * Same gate the settlement uses: `SystemSetting.accounting_enabled`.
   * Packet34-A: standalone gate dual-paths on 'accounting.gate';
   * the Drizzle posters read the setting inside their own tx.
   */
  async isEnabled(): Promise<boolean> {
    try {
      // Packet34-A 'accounting.gate' (flag OFF; context-less
      // stays Prisma, failure still reads disabled).
      const gate = selectAccountingGate(this.flags, this.drizzleJournalRepo);
      return gate.repository.accountingEnabled(gate.tenantId);
    } catch {
      return false;
    }
  }

  // ── order payments (also the money-out mirror for refunds) ────────────────

  /**
   * Receipt for a recorded order payment: Dr the gateway's mapped asset leaf /
   * Cr the same clearing account the COD settlement credits. A negative amount
   * (a reversal/refund row) posts the mirror automatically.
   */
  async tryPostOrderPayment(
    paymentId: string,
    opts: { dryRun?: boolean } = {},
  ): Promise<PaymentJournalOutcome> {
    const dryRun = opts.dryRun === true;
    const drizzle = this.drizzleJournal();
    {
      return this.guard(`order payment ${paymentId}`, () =>
        drizzle.repository.postOrderPayment(drizzle.tenantId, paymentId, {
          dryRun,
        }),
      );
    }
  }

  /**
   * Refund mirror. The refund is booked by refunds.service.ts as a NEGATIVE
   * Payment row, so the signed receipt builder produces the reverse of the
   * original receipt on the original's contra account by construction.
   *
   * Account choice: Phase 1 gave refunds their own gateway + account select, so
   * that explicit selection wins; when it is absent the ORIGINAL payment's
   * `accountId` is the fallback of truth. In the normal case (refund through
   * the same gateway as the receipt) both are the same account, so the entry
   * sits on exactly the accounts the original used.
   */
  async tryPostRefundMirror(
    refundPaymentId: string,
    sourcePaymentId?: string | null,
  ): Promise<PaymentJournalOutcome> {
    const drizzle = this.drizzleJournal();
    {
      return this.guard(`refund mirror ${refundPaymentId}`, () =>
        drizzle.repository.postOrderPayment(drizzle.tenantId, refundPaymentId, {
          refundMirror: true,
          sourcePaymentId,
        }),
      );
    }
  }

  // ── payroll payments ─────────────────────────────────────────────────────

  /** Dr the salary/compensation expense leaf / Cr the mapped asset leaf. */
  async tryPostPayrollPayment(
    paymentId: string,
    opts: { dryRun?: boolean } = {},
  ): Promise<PaymentJournalOutcome> {
    const dryRun = opts.dryRun === true;
    const drizzle = this.drizzleJournal();
    {
      return this.guard(`payroll payment ${paymentId}`, () =>
        drizzle.repository.postPayrollPayment(drizzle.tenantId, paymentId, {
          dryRun,
        }),
      );
    }
  }

  /** Reverse a payroll payment's journal (called on void). */
  async tryReversePayrollPayment(
    paymentId: string,
    reason: string,
  ): Promise<PaymentJournalOutcome> {
    return this.reverseAnchored(
      'PayrollPayment',
      paymentId,
      PAYROLL_PAYMENT_REFERENCE_PREFIX,
      reason,
    );
  }

  // ── supplier payments ────────────────────────────────────────────────────

  /** Dr the supplier payable leaf / Cr the mapped asset leaf. */
  async tryPostSupplierPayment(
    paymentId: string,
    opts: { dryRun?: boolean } = {},
  ): Promise<PaymentJournalOutcome> {
    const dryRun = opts.dryRun === true;
    const drizzle = this.drizzleJournal();
    {
      return this.guard(`supplier payment ${paymentId}`, () =>
        drizzle.repository.postSupplierPayment(drizzle.tenantId, paymentId, {
          dryRun,
        }),
      );
    }
  }

  /** Reverse a supplier payment's journal. */
  async tryReverseSupplierPayment(
    paymentId: string,
    reason: string,
  ): Promise<PaymentJournalOutcome> {
    return this.reverseAnchored(
      'SupplierPayment',
      paymentId,
      SUPPLIER_PAYMENT_REFERENCE_PREFIX,
      reason,
    );
  }

  // ── order payment reversal (a posted payment that stops being PAID) ───────

  /** Reverse an order payment's journal on the SAME accounts it used. */
  async tryReverseOrderPayment(
    paymentId: string,
    reason: string,
  ): Promise<PaymentJournalOutcome> {
    return this.reverseAnchored(
      'Payment',
      paymentId,
      ORDER_PAYMENT_REFERENCE_PREFIX,
      reason,
    );
  }

  // ── backfill for payments recorded BEFORE this feature shipped ────────────

  /**
   * Post journals for RECORDED payments that predate Phase 2 (or were recorded
   * while accounting was off). Additive and idempotent: every candidate is
   * filtered on `journalEntryId IS NULL`, and each poster re-checks under the
   * row lock, so a second run posts nothing new.
   *
   * Run it as `{ dryRun: true }` FIRST — the report runs every poster's real
   * guard chain per payment and reports `would_post` vs the actual skip reason
   * (COD, not recorded, accounting disabled, zero amount…), writing nothing —
   * then again with a bounded `limit`. COD receipts are scanned and reported,
   * never posted (the settlement owns that leg).
   *
   * Packet34-A: scan reads dual-path on
   * 'accounting.backfill-scan'; each poster dual-paths on
   * 'accounting.journal-posting'.
   *
   * Scope: payroll payments, supplier payments and RECEIPT rows (positive
   * amounts). Negative rows are refunds, whose mirror needs the original
   * payment's lineage that only the refund write path carries, so they are not
   * backfilled here.
   */
  async backfillRecordedPayments(
    opts: { dryRun?: boolean; limit?: number } = {},
  ): Promise<PaymentJournalBackfillResult> {
    const dryRun = opts.dryRun === true;
    const perKind = Math.min(
      Math.max(Math.trunc(opts.limit ?? BACKFILL_DEFAULT_PER_KIND), 1),
      BACKFILL_MAX_PER_KIND,
    );

    // Packet34-A 'accounting.backfill-scan' (flag OFF): one
    // read-only snapshot, exact bignumber amounts; Prisma
    // sequence below untouched when off/context-less.
    const scan = selectAccountingBackfillScan(
      this.flags,
      this.drizzleJournalRepo,
    );
    const scanned = (await scan.repository.backfillScan(scan.tenantId, perKind));
    // Packet61-G shadow (OFF): candidate scan rows only
    // (id + exact amount string) dual-read compare; journal
    // posters/posting money legs never dual-executed. Equal-
    // timestamp order is Prisma-unspecified vs Drizzle id
    // desc tiebreaker (repo header) — a tie diff is soak
    // evidence, hashed only.
    const project = (
      rows: Array<{ id: string; amount: unknown }>,
    ): Array<{ id: string; amount: string }> =>
      rows.map((r) => ({ id: r.id, amount: String(r.amount) }));
    const prismaLeg = async () => ({
      payroll: project(
        await this.db.payrollPayment.findMany({
          where: {
            journalEntryId: null,
            voidedAt: null,
            accountId: { not: null },
          },
          select: { id: true, amount: true },
          orderBy: { paidAt: 'desc' },
          take: perKind,
        }),
      ),
      supplier: project(
        await this.db.supplierPayment.findMany({
          where: { journalEntryId: null, accountId: { not: null } },
          select: { id: true, amount: true },
          orderBy: { paidAt: 'desc' },
          take: perKind,
        }),
      ),
      receipts: project(
        await this.db.payment.findMany({
          where: {
            journalEntryId: null,
            status: PaymentStatus.PAID,
            accountId: { not: null },
            amount: { gt: 0 },
          },
          select: { id: true, amount: true },
          orderBy: { recordedAt: 'desc' },
          take: perKind,
        }),
      ),
    });
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleJournalRepo;
    const shadowScanned = scanned
      ? {
          payroll: project(scanned.payroll),
          supplier: project(scanned.supplier),
          receipts: project(scanned.receipts),
        }
      : ((await (async () => {
                const rows = await repo!.backfillScan(tenantId!, perKind);
                return {
                  payroll: project(rows.payroll),
                  supplier: project(rows.supplier),
                  receipts: project(rows.receipts),
                };
              })()) ?? (await prismaLeg()));
    const payroll = shadowScanned.payroll;
    const supplier = shadowScanned.supplier;
    const receipts = shadowScanned.receipts;

    const items: PaymentJournalBackfillItem[] = [];
    const candidates: Array<{
      kind: 'order' | 'payroll' | 'supplier';
      paymentId: string;
      amount: number;
    }> = [
      ...payroll.map((p) => ({
        kind: 'payroll' as const,
        paymentId: p.id,
        amount: Number(p.amount),
      })),
      ...supplier.map((p) => ({
        kind: 'supplier' as const,
        paymentId: p.id,
        amount: Number(p.amount),
      })),
      ...receipts.map((p) => ({
        kind: 'order' as const,
        paymentId: p.id,
        amount: Number(p.amount),
      })),
    ];

    for (const candidate of candidates) {
      // Dry-run runs the SAME poster with `{ dryRun: true }` so the report
      // reflects the real guard chain (COD skip, already journaled, disabled,
      // zero amount…) instead of labelling every row `dry_run`. The poster
      // returns `would_post` for eligible rows and never locks/writes.
      const opts = { dryRun };
      const outcome: PaymentJournalOutcome =
        candidate.kind === 'payroll'
          ? await this.tryPostPayrollPayment(candidate.paymentId, opts)
          : candidate.kind === 'supplier'
            ? await this.tryPostSupplierPayment(candidate.paymentId, opts)
            : await this.tryPostOrderPayment(candidate.paymentId, opts);
      items.push({ ...candidate, outcome });
    }

    return {
      dryRun,
      scanned: items.length,
      posted: items.filter((i) => i.outcome.status === 'posted').length,
      adopted: items.filter((i) => i.outcome.status === 'adopted').length,
      wouldPost: items.filter((i) => i.outcome.status === 'would_post').length,
      skipped: items.filter((i) => i.outcome.status === 'skipped').length,
      failed: items.filter((i) => i.outcome.status === 'failed').length,
      items,
    };
  }

  // ── internals ────────────────────────────────────────────────────────────

  /** Never throws: a journal failure must not break a money movement. */
  private async guard(
    label: string,
    fn: () => Promise<PaymentJournalOutcome>,
  ): Promise<PaymentJournalOutcome> {
    try {
      return await fn();
    } catch (e) {
      const reason = (e as Error).message;
      this.logger.error(`Auto-journal failed for ${label}: ${reason}`);
      return { status: 'failed', journalEntryId: null, reason };
    }
  }

  /**
   * Serialize concurrent posters for ONE payment row (double-clicked verify,
   * racing retries) so the unique anchor can never be beaten into two entries.
   * Mirrors the `SELECT … FOR UPDATE` idiom used by payments.service.ts.
   */
  

  

  /** Compensating entry for an already-posted payment. */
  private async reverseAnchored(
    table: AnchorTable,
    id: string,
    referencePrefix: string,
    reason: string,
  ): Promise<PaymentJournalOutcome> {
    const drizzle = this.drizzleJournal();
    {
      return this.guard(`reversal of ${table} ${id}`, () =>
        drizzle.repository.reverseAnchored(
          drizzle.tenantId,
          table,
          id,
          referencePrefix,
          reason,
        ),
      );
    }
  }

  /** Map the logical legs onto real chart-of-accounts ids, creating the
   * Phase 2 system leaves lazily (this codebase seeds no chart of accounts). */
  

  

  /** The single writer. Mirrors the settlement's `writeEntry`: resolve the
   * covering OPEN period, then post through `AccountingService.createEntry`. */
  private async write(input: {
    legs: DraftLeg[];
    entryDate: Date;
    referenceNo: string;
    description: string;
    actor?: string | null;
  }): Promise<string> {
    if (!isBalanced(input.legs)) {
      throw new Error('payment journal entry is unbalanced or empty');
    }
    const period = await this.periods.ensurePeriodCovering(input.entryDate);
    if (!period) {
      throw new Error(
        `no financial period covers ${input.entryDate.toISOString().slice(0, 10)}`,
      );
    }
    if (period.isClosed) {
      throw new Error(`financial period "${period.name}" is closed`);
    }

    const entry = await this.accounting.createEntry(
      {
        periodId: period.id,
        entryDate: input.entryDate.toISOString(),
        description: input.description,
        referenceNo: input.referenceNo,
        lines: input.legs.map((l) => ({
          accountId: l.accountId,
          debit: l.debit,
          credit: l.credit,
          description: `${input.referenceNo} leg`,
        })),
      },
      input.actor ?? undefined,
    );
    return entry.id;
  }
}

/** Re-exported so callers can round the amount they hand in, if they need to. */
export { round2 };
