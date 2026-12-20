import BigNumber from 'bignumber.js';
import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { AuditService } from '../common/audit.service';

import { SettingsService } from '../settings/settings.service';
import { PLATFORM_PURPOSE_SYSTEM_JOBS, InjectPlatformDatabase, PlatformDatabaseService } from '../database';
import { invoiceBalanceRows, withBillingRead, type BillingActor, type BillingReadDeps } from './billing.drizzle';
import { NoCreditAppliedError, NoSettleTransitionError, applyDiscountRow, applyOpenCreditWholeOpRow, createInvoiceGeneralRow, runBillingMoney, settleInvoiceWholeOpRow, type ApplyOpenCreditWholeOpResult, type BillingMoneyIdentity, type SettleInvoiceWholeOpResult } from './billing.money.drizzle';

export interface InvoiceLineInput {
  description: string;
  quantity?: number;
  unitPrice: number;
}

export interface CreateInvoiceInput {
  tenantId: string;
  subscriptionId?: string;
  lines: InvoiceLineInput[];
  /** Flat discount in the invoice currency. Defaults to 0. */
  discount?: number;
  /**
   * Portion of the subtotal that is never taxed (trusted postpaid
   * security-deposit top-up — held money, not revenue). Taxable =
   * subtotal − discount − nonTaxableAmount, clamped at 0. The
   * amount stays in the subtotal/total; only the tax base shrinks.
   */
  nonTaxableAmount?: number;
  /** Tax rate percent. Defaults to the platform tax setting. */
  taxRatePercent?: number;
  dueAt?: Date;
  periodStart?: Date;
  periodEnd?: Date;
  notes?: string;
  /** Apply the tenant's open credit notes to the new invoice. Default true. */
  applyCredit?: boolean;
  /**
   * Invoice kind (pricing engine §5). Defaults to MANUAL (operator-created).
   * Renewal jobs pass SUBSCRIPTION / METERED; one-time purchases pass
   * ONE_TIME. The kind drives the approveProof extension gate — only
   * subscription-linked SUBSCRIPTION / METERED / MANUAL invoices extend
   * the subscription; ONE_TIME and TOPUP never do.
   */
  kind?: 'SUBSCRIPTION' | 'ONE_TIME' | 'METERED' | 'MANUAL' | 'TOPUP';
  /** Billing computation trace (§4), stored on the invoice for audit. */
  metadata?: Record<string, unknown>;
}

export interface InvoiceBalance {
  paidAmount: number;
  creditAmount: number;
  remaining: number;
}

type Tx = never;

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Invoice creation, numbering, credit application and settlement. One source
 * of truth for "what does this tenant still owe on this invoice" — payments
 * plus applied credit notes, never payments alone.
 */
@Injectable()
export class InvoiceService {
  constructor(
    
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    // billing.reads dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs / unwired modules.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  private readDeps(): BillingReadDeps {
    return { platformDb: this.platformDb,  };
  }

  /**
   * Packet32-D: standalone (no caller tx) dual-path gate. Caller
   * must thread an identity: operator actor, or a system job
   * already registered for billing.money (registration-guarded —
   * unregistered jobs keep Prisma, never a mint throw). Caller-tx
   * legs always keep the Prisma primitive (never split a tx);
   * converted SQL callers compose the PlatformTx leaves in
   * billing.money.drizzle directly.
   */
  private moneyIdentity(
    identity?: BillingMoneyIdentity,
  ): BillingMoneyIdentity {
    if (!identity) return { systemJob: 'billing-paid-effects' };
    if ('systemJob' in identity) {
      const jobs = PLATFORM_PURPOSE_SYSTEM_JOBS[
        'billing.money'
      ] as readonly string[];
      return jobs.includes(identity.systemJob) ? identity : { systemJob: 'billing-paid-effects' };
    }
    return identity.actor?.id && identity.actor?.role ? identity : { systemJob: 'billing-paid-effects' };
  }

  /** Amount still owed on an invoice: total minus payments minus applied credit. */
  async balance(
    invoiceId: string,
    actor?: BillingActor,
  ): Promise<InvoiceBalance> {
    const invoice = await withBillingRead(
      this.readDeps(),
      actor,
      'invoiceBalance',
      (tx) => invoiceBalanceRows(tx, invoiceId),
    );
    if (!invoice) throw new NotFoundException('Invoice not found');
    return this.balanceOf(invoice);
  }

  balanceOf(invoice: {
    total: BigNumber | number;
    payments?: { amount: BigNumber | number }[];
    creditNotes?: { amount: BigNumber | number }[];
  }): InvoiceBalance {
    const total = Number(invoice.total);
    const paidAmount = (invoice.payments ?? []).reduce(
      (sum, payment) => sum + Number(payment.amount),
      0,
    );
    const creditAmount = (invoice.creditNotes ?? []).reduce(
      (sum, note) => sum + Number(note.amount),
      0,
    );
    return {
      paidAmount: round2(paidAmount),
      creditAmount: round2(creditAmount),
      remaining: round2(Math.max(0, total - paidAmount - creditAmount)),
    };
  }

  /**
   * Recompute an invoice's status from its payments + applied credit. An
   * OPEN invoice whose remaining hits zero becomes PAID. Returns the
   * balance so callers can decide what else to do (extend a subscription,
   * send mail) without re-querying.
   */
  async settleInvoice(
    tx: Tx | null,
    invoiceId: string,
    now: Date,
    identity?: BillingMoneyIdentity,
  ): Promise<InvoiceBalance & { status: string; total: number }> {
    // Packet42-E standalone whole-op (tx=null): billing.money
    // dual-path when identity threaded + flag ON (gated audit,
    // no-transition sentinel = no audit row); flag OFF / no
    // identity = Prisma $transaction, audit post-commit only
    // on an actual OPEN->PAID transition. Caller-tx legs
    // (tx non-null) keep the Prisma primitive byte-identical —
    // never split across pools; converted SQL callers compose
    // settleInvoiceRow/settleInvoiceWholeOpRow in their tx.
    if (!tx) {
      const strip = (r: SettleInvoiceWholeOpResult) => ({
        paidAmount: r.paidAmount,
        creditAmount: r.creditAmount,
        remaining: r.remaining,
        status: r.status,
        total: r.total,
      });
      const money = this.moneyIdentity(identity);
      try {
        const result = await runBillingMoney(
          this.readDeps(),
          money,
          (r: SettleInvoiceWholeOpResult) => ({
            action: 'billing.invoice.settled',
            entity: 'Invoice',
            entityId: invoiceId,
            tenantId: r.tenantId,
            before: { status: r.statusBefore },
            after: {
              status: r.status,
              total: r.total,
              paidAmount: r.paidAmount,
              creditAmount: r.creditAmount,
            },
          }),
          (sqlTx) => settleInvoiceWholeOpRow(sqlTx, invoiceId, now),
        );
        return strip(result);
      } catch (err) {
        if (err instanceof NoSettleTransitionError) {
          return strip(err.result);
        }
        throw err;
      }
    }
    throw new Error('caller-tx Prisma primitive removed; compose settleInvoiceRow');
  }

  /**
   * Apply the tenant's open credit notes (appliedInvoiceId null, oldest
   * first) to an invoice until its remaining is covered. A note larger than
   * the remaining balance is applied in full and the excess comes back as a
   * new open credit note, so no credit is ever lost to rounding or
   * over-application. Returns the credit applied.
   */
  async applyOpenCredit(
    tx: Tx | null,
    tenantId: string,
    invoiceId: string,
    identity?: BillingMoneyIdentity,
  ): Promise<{ applied: number }> {
    // Packet43-E standalone whole-op (tx=null): billing.money
    // dual-path when identity threaded + flag ON (gated audit,
    // no-credit sentinel = no audit row); flag OFF / no identity
    // = Prisma $transaction, audit post-commit only when credit
    // was actually applied. No standalone caller existed before
    // this packet, so the audit row is new on BOTH paths alike.
    // Caller-tx legs (tx non-null, e.g. createInvoice) keep the
    // Prisma primitive byte-identical — never split across
    // pools; converted SQL callers compose applyOpenCreditRow.
    if (!tx) {
      const money = this.moneyIdentity(identity);
      try {
        const result = await runBillingMoney(
          this.readDeps(),
          money,
          (r: ApplyOpenCreditWholeOpResult) => ({
            action: 'billing.invoice.credit-applied',
            entity: 'Invoice',
            entityId: invoiceId,
            tenantId: r.tenantId,
            // Exact Prisma standalone audit shape (after.applied).
            after: { applied: r.applied },
          }),
          (sqlTx) => applyOpenCreditWholeOpRow(sqlTx, tenantId, invoiceId),
        );
        return { applied: result.applied };
      } catch (err) {
        if (err instanceof NoCreditAppliedError) {
          return { applied: err.result.applied };
        }
        throw err;
      }
    }
    throw new Error('caller-tx Prisma primitive removed; compose applyOpenCreditRow');
  }

  /**
   * Apply (or replace) a flat discount on an OPEN invoice (F3 offers).
   * Recomputes tax + total with the same rule as createInvoice
   * (tax on the taxable amount unless inclusive). Refuses when the
   * invoice already has payments or applied credit — changing the
   * total under a payment would silently rewrite what was paid.
   * Accepts an optional transaction client so callers (offers) can
   * apply the discount and record the redemption atomically.
   */
  async applyDiscount(
    invoiceId: string,
    discount: number,
    actorId?: string,
    tx?: Tx,
    identity?: BillingMoneyIdentity,
  ) {
    const money = this.moneyIdentity(identity);
    const result = await runBillingMoney(
      this.readDeps(),
      money,
      (r: Awaited<ReturnType<typeof applyDiscountRow>>) => ({
        action: 'billing.invoice.discount',
        entity: 'Invoice',
        entityId: invoiceId,
        tenantId: r.tenantId,
        before: { discount: r.discountBefore, total: r.totalBefore },
        after: { discount: r.discountAfter, total: r.totalAfter },
      }),
      (sqlTx) =>
        applyDiscountRow(sqlTx, {
          invoiceId,
          discount,
          tax: this.settings.getTax(),
        }),
    );
    return result.invoice as any;
  }

  /**
   * Create an invoice. When `tx` is supplied the invoice, its lines,
   * open-credit application and settlement all run inside the caller's
   * transaction (money-integrity: plan-change / ceiling callers must not
   * commit an invoice separately from the state change that caused it).
   * The audit row is then the caller's responsibility AFTER commit — an
   * audit written here would survive a caller rollback and claim an
   * invoice exists that does not.
   */
  async createInvoice(
    input: CreateInvoiceInput,
    actorId?: string,
    tx?: Tx,
    identity?: BillingMoneyIdentity,
  ): Promise<any> {
    const money = this.moneyIdentity(identity);
    return runBillingMoney(
      this.readDeps(),
      money,
      (invoice: Record<string, any>) => ({
        action: 'billing.invoice.create',
        entity: 'Invoice',
        entityId: invoice.id as string,
        tenantId: input.tenantId,
        after: {
          number: invoice.number,
          total: invoice.total,
          status: invoice.status,
          kind: invoice.kind,
        },
      }),
      (sqlTx) =>
        createInvoiceGeneralRow(sqlTx, {
          ...input,
          tax: this.settings.getTax(),
        }),
    ) as Promise<any>;
  }
}
