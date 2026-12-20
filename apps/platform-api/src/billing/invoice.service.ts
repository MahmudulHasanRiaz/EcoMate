import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { AuditService } from '../common/audit.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import {
  PLATFORM_PURPOSE_SYSTEM_JOBS,
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
} from '../database';
import {
  billingReadsEnabled,
  invoiceBalanceRows,
  withBillingRead,
  type BillingActor,
  type BillingReadDeps,
} from './billing.drizzle';
import {
  NoCreditAppliedError,
  NoSettleTransitionError,
  applyDiscountRow,
  applyOpenCreditWholeOpRow,
  billingMoneyEnabled,
  createInvoiceGeneralRow,
  runBillingMoney,
  settleInvoiceWholeOpRow,
  type ApplyOpenCreditWholeOpResult,
  type BillingMoneyIdentity,
  type SettleInvoiceWholeOpResult,
} from './billing.money.drizzle';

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

type Tx = Prisma.TransactionClient;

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
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    // billing.reads dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs / unwired modules.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private readDeps(): BillingReadDeps {
    return { platformDb: this.platformDb, closureFlags: this.closureFlags };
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
  ): BillingMoneyIdentity | null {
    if (!identity || !billingMoneyEnabled(this.readDeps())) return null;
    if ('systemJob' in identity) {
      const jobs = PLATFORM_PURPOSE_SYSTEM_JOBS[
        'billing.money'
      ] as readonly string[];
      return jobs.includes(identity.systemJob) ? identity : null;
    }
    return identity.actor?.id && identity.actor?.role ? identity : null;
  }

  /** Amount still owed on an invoice: total minus payments minus applied credit. */
  async balance(
    invoiceId: string,
    actor?: BillingActor,
  ): Promise<InvoiceBalance> {
    if (billingReadsEnabled(this.readDeps())) {
      const invoice = await withBillingRead(
        this.readDeps(),
        actor,
        'invoiceBalance',
        (tx) => invoiceBalanceRows(tx, invoiceId),
      );
      if (!invoice) throw new NotFoundException('Invoice not found');
      return this.balanceOf(invoice);
    }
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        payments: { select: { amount: true } },
        creditNotes: { select: { amount: true } },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    return this.balanceOf(invoice);
  }

  balanceOf(invoice: {
    total: Prisma.Decimal | number;
    payments?: { amount: Prisma.Decimal | number }[];
    creditNotes?: { amount: Prisma.Decimal | number }[];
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
      if (money) {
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
      let statusBefore = '';
      let tenantId = '';
      const settled = await this.prisma.$transaction(async (ptx) => {
        const invoice = await ptx.invoice.findUnique({
          where: { id: invoiceId },
          select: { status: true, tenantId: true },
        });
        statusBefore = invoice?.status ?? '';
        tenantId = invoice?.tenantId ?? '';
        return this.settleInvoice(ptx as Tx, invoiceId, now);
      });
      if (statusBefore === 'OPEN' && settled.status === 'PAID') {
        await this.audit.record({
          actorId:
            identity && 'actor' in identity ? identity.actor?.id : undefined,
          tenantId,
          action: 'billing.invoice.settled',
          entity: 'Invoice',
          entityId: invoiceId,
          before: { status: statusBefore },
          after: {
            status: settled.status,
            total: settled.total,
            paidAmount: settled.paidAmount,
            creditAmount: settled.creditAmount,
          },
        });
      }
      return settled;
    }
    const invoice = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        payments: { select: { amount: true } },
        creditNotes: { select: { amount: true } },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    const balance = this.balanceOf(invoice);
    let status = invoice.status;
    if (status === 'OPEN' && balance.remaining <= 0) {
      await tx.invoice.update({
        where: { id: invoiceId },
        data: { status: 'PAID', paidAt: now },
      });
      status = 'PAID';
    }
    return { ...balance, status, total: Number(invoice.total) };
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
      if (money) {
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
      const applied = await this.prisma.$transaction(async (ptx) =>
        this.applyOpenCredit(ptx as Tx, tenantId, invoiceId),
      );
      if (applied.applied > 0) {
        await this.audit.record({
          actorId:
            identity && 'actor' in identity ? identity.actor?.id : undefined,
          tenantId,
          action: 'billing.invoice.credit-applied',
          entity: 'Invoice',
          entityId: invoiceId,
          after: { applied: applied.applied },
        });
      }
      return applied;
    }
    const invoice = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        payments: { select: { amount: true } },
        creditNotes: { select: { amount: true } },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    let remaining = this.balanceOf(invoice).remaining;
    if (remaining <= 0) return { applied: 0 };

    const openNotes = await tx.creditNote.findMany({
      where: { tenantId, appliedInvoiceId: null },
      orderBy: { createdAt: 'asc' },
    });
    let applied = 0;
    for (const note of openNotes) {
      if (remaining <= 0) break;
      const amount = Number(note.amount);
      // Claim the note conditionally: two invoices created at the same
      // moment both read the same open notes, and an unconditional
      // update would let both spend the same prepaid credit (the
      // second overwriting the first's appliedInvoiceId, plus a
      // duplicate split-excess note). Only the claim winner counts
      // the note; the loser skips it and moves to the next.
      const claimed = await tx.creditNote.updateMany({
        where: { id: note.id, appliedInvoiceId: null },
        data: { appliedInvoiceId: invoiceId },
      });
      if (claimed.count === 0) continue;
      if (amount <= remaining) {
        remaining = round2(remaining - amount);
        applied = round2(applied + amount);
      } else {
        // Split: the note covers the rest of the invoice, the excess
        // survives as a fresh open credit note.
        const excess = round2(amount - remaining);
        await tx.creditNote.create({
          data: {
            tenantId,
            amount: excess,
            currency: note.currency,
            reason: `Credit remainder from invoice ${invoice.number}`,
            appliedInvoiceId: null,
          },
        });
        applied = round2(applied + remaining);
        remaining = 0;
      }
    }
    return { applied };
  }

  /**
   * Next invoice number: INV-YYMM-NNNN, sequential within the month. The
   * unique constraint is the backstop — a collision (two invoices created
   * in the same instant) retries with the next sequence number.
   */
  async nextInvoiceNumber(tx: Tx, now: Date): Promise<string> {
    const prefix = `INV-${String(now.getFullYear()).slice(2)}${String(
      now.getMonth() + 1,
    ).padStart(2, '0')}-`;
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const count = await tx.invoice.count({
      where: { createdAt: { gte: monthStart, lt: monthEnd } },
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      const candidate = `${prefix}${String(count + 1 + attempt).padStart(4, '0')}`;
      const existing = await tx.invoice.findUnique({
        where: { number: candidate },
        select: { id: true },
      });
      if (!existing) return candidate;
    }
    // Extremely unlikely (three collisions in a row): fall back to a
    // timestamp suffix rather than failing the invoice.
    return `${prefix}${Date.now().toString().slice(-6)}`;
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
    const money = tx ? null : this.moneyIdentity(identity);
    if (money) {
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
    const client = tx ?? (this.prisma as unknown as Tx);
    const invoice = await client.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        payments: { select: { amount: true } },
        creditNotes: { select: { amount: true } },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (invoice.status !== 'OPEN') {
      throw new BadRequestException('Discounts apply only to OPEN invoices');
    }
    if (
      (invoice.payments ?? []).length > 0 ||
      (invoice.creditNotes ?? []).length > 0
    ) {
      throw new BadRequestException(
        'Invoice already has payments or applied credit — the discount cannot be changed',
      );
    }
    const amount = round2(discount);
    if (amount < 0 || amount > Number(invoice.subtotal)) {
      throw new BadRequestException(
        'Discount must be between 0 and the invoice subtotal',
      );
    }
    // A trusted-postpaid deposit top-up line is held money, never
    // taxed — keep it out of the tax base on discount recompute too
    // (createInvoice received it as nonTaxableAmount).
    const nonTaxable = round2(
      Math.max(
        0,
        Number(
          (invoice.metadata as Record<string, unknown> | null)
            ?.trustedDepositAmount ?? 0,
        ) || 0,
      ),
    );
    const taxable = round2(
      Math.max(0, Number(invoice.subtotal) - amount - nonTaxable),
    );
    const taxSettings = this.settings.getTax();
    const tax = taxSettings.inclusive
      ? 0
      : round2((taxable * taxSettings.ratePercent) / 100);
    const updated = await client.invoice.update({
      where: { id: invoiceId },
      // Total keeps the non-taxable portion; only the tax base shrinks.
      data: {
        discount: amount,
        tax,
        total: round2(Number(invoice.subtotal) - amount + tax),
      },
    });
    await this.audit.record({
      actorId,
      tenantId: invoice.tenantId,
      action: 'billing.invoice.discount',
      entity: 'Invoice',
      entityId: invoiceId,
      before: { discount: Number(invoice.discount), total: Number(invoice.total) },
      after: { discount: amount, total: Number(updated.total) },
    });
    return updated;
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
    const money = tx ? null : this.moneyIdentity(identity);
    if (money) {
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
    if (!input.lines?.length) {
      throw new BadRequestException('An invoice needs at least one line');
    }
    const tenant = await (tx ?? this.prisma).tenant.findUnique({
      where: { id: input.tenantId },
      select: { id: true, name: true, slug: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');

    const lines = input.lines.map((line) => {
      const quantity = Math.max(1, Math.floor(line.quantity ?? 1));
      const unitPrice = round2(line.unitPrice);
      if (unitPrice < 0) {
        throw new BadRequestException('Line prices cannot be negative');
      }
      return {
        description: line.description.trim(),
        quantity,
        unitPrice,
        amount: round2(quantity * unitPrice),
      };
    });
    const subtotal = round2(
      lines.reduce((sum, line) => sum + line.amount, 0),
    );
    const discount = round2(Math.max(0, input.discount ?? 0));
    if (discount > subtotal) {
      throw new BadRequestException('Discount cannot exceed the subtotal');
    }
    const nonTaxable = round2(Math.max(0, input.nonTaxableAmount ?? 0));
    const taxable = round2(Math.max(0, subtotal - discount - nonTaxable));
    const taxSettings = this.settings.getTax();
    const rate = input.taxRatePercent ?? taxSettings.ratePercent;
    const tax = taxSettings.inclusive ? 0 : round2((taxable * rate) / 100);
    // Total keeps the non-taxable portion; only the tax base shrinks.
    const total = round2(subtotal - discount + tax);
    if (total < 0) {
      throw new BadRequestException('Invoice total cannot be negative');
    }
    const now = new Date();
    const dueAt = input.dueAt ?? new Date(now.getTime() + 7 * 86_400_000);

    const run = async (tx: Tx) => {
      const number = await this.nextInvoiceNumber(tx, now);
      const created = await tx.invoice.create({
        data: {
          tenantId: tenant.id,
          subscriptionId: input.subscriptionId ?? null,
          number,
          status: 'OPEN',
          kind: input.kind ?? 'MANUAL',
          metadata: (input.metadata ?? {}) as any,
          subtotal,
          discount,
          tax,
          total,
          currency: 'BDT',
          dueAt,
          periodStart: input.periodStart ?? null,
          periodEnd: input.periodEnd ?? null,
          notes: input.notes ?? null,
          lines: { create: lines },
        },
        include: { lines: true },
      });
      if (input.applyCredit !== false && total > 0) {
        await this.applyOpenCredit(tx, tenant.id, created.id);
      }
      const settled = await this.settleInvoice(tx, created.id, now);
      return { ...created, ...settled };
    };
    const invoice = tx ? await run(tx) : await this.prisma.$transaction(run);

    if (!tx) await this.audit.record({
      actorId,
      tenantId: tenant.id,
      action: 'billing.invoice.create',
      entity: 'Invoice',
      entityId: invoice.id,
      after: {
        number: invoice.number,
        total: invoice.total,
        status: invoice.status,
        kind: invoice.kind,
      },
    });
    return invoice;
  }
}
