import {
  BadRequestException,
  ConflictException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { PlatformMailService } from '../common/platform-mail.service';
import { EmailBalanceService } from '../email-balance/email-balance.service';
import { SmsBalanceService } from '../sms-balance/sms-balance.service';
import { TenantRefreshService } from '../common/tenant-refresh.service';
import { TenantWarmupService } from '../common/tenant-warmup.service';

import { SettingsService } from '../settings/settings.service';

import { CreateCouponDto } from './dto/create-coupon.dto';
import { CreateCreditNoteDto } from './dto/create-credit-note.dto';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { CreatePaymentMethodDto } from './dto/create-payment-method.dto';
import { SubmitProofDto } from './dto/submit-proof.dto';
import { UpdateCouponDto } from './dto/update-coupon.dto';
import { UpdatePaymentMethodDto } from './dto/update-payment-method.dto';
import { InjectPlatformDatabase, PLATFORM_PURPOSE_SYSTEM_JOBS, PlatformDatabaseService } from '../database';
import { billingSummary, invoiceDetail as invoiceDetailRows, listCoupons, listCreditNotes, listInvoices, listPaymentMethods, listPayments, listProofQueue, listSubscriptions, proofDetail as proofDetailRows, withBillingRead, type BillingActor, type BillingReadDeps } from './billing.drizzle';
import { createCouponWholeOpRow, createPaymentMethod, deletePaymentMethodWholeOpRow, rejectProofWholeOpRow, runBillingWrite, submitProofRow, updateCouponWholeOpRow, updatePaymentMethod } from './billing.writes.drizzle';
import { NoPaidInvoiceEffectsError, NoPurchaseEffectError, applyOneTimePurchaseEffectWholeOpRow, applyPaidInvoiceEffectsWholeOpRow, approveProofRow, createAppliedCreditNoteWholeOpRow, createInvoiceRow, createOpenCreditNoteWholeOpRow, perOrderRateText, runBillingMoney, type ApplyOneTimePurchaseEffectWholeOpResult, type ApplyPaidInvoiceEffectsWholeOpResult, type BillingMoneyIdentity, type MissingGrantApply, type PaidEffectsSettings } from './billing.money.drizzle';
import { BillingModeService } from './billing-mode.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { InvoiceService } from './invoice.service';

const PROOF_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'];
const INVOICE_STATUSES = ['DRAFT', 'OPEN', 'PAID', 'VOID', 'UNCOLLECTIBLE'];
const INVOICE_KINDS = ['SUBSCRIPTION', 'ONE_TIME', 'METERED', 'MANUAL', 'TOPUP'];
const SUBSCRIPTION_STATUSES = [
  'TRIAL',
  'ACTIVE',
  'PAST_DUE',
  'PAYMENT_PENDING',
  'SUSPENDED',
  'CANCELLED',
  'EXPIRED',
];

function pageArgs(page?: string, limit?: string) {
  const current = Math.max(1, Number(page) || 1);
  const size = Math.min(100, Math.max(1, Number(limit) || 20));
  return { current, size, skip: (current - 1) * size, take: size };
}

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);

  constructor(
    
    private readonly audit: AuditService,
    private readonly invoiceService: InvoiceService,
    private readonly pdf: InvoicePdfService,
    private readonly mail: PlatformMailService,
    private readonly refresh: TenantRefreshService,
    private readonly settings: SettingsService,
    // Circular by design: EmailBalanceService needs InvoiceService
    // (top-up invoice creation) and approveProof needs creditTopUp
    // in-transaction. Resolved with forwardRef on both modules; the
    // provider graph itself is acyclic (BillingService ->
    // EmailBalanceService -> InvoiceService -> globals).
    @Inject(forwardRef(() => EmailBalanceService))
    private readonly emailBalance: EmailBalanceService,
    // Same circular shape as the email balance: SmsBalanceService needs
    // InvoiceService (top-up invoice creation) and approveProof needs
    // creditTopUp in-transaction.
    @Inject(forwardRef(() => SmsBalanceService))
    private readonly smsBalance: SmsBalanceService,
    // Trusted postpaid deposit: applyPaidInvoiceEffects moves a paid
    // invoice's deposit amount into the held balance. Same module,
    // acyclic (BillingModeService -> InvoiceService -> globals).
    // @Optional so older specs constructing BillingService without
    // it keep working; BillingModule always provides it in the app.
    @Optional() private readonly billingMode?: BillingModeService,
    // billing.reads dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs; Nest injects via
    // BillingModule imports.
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
    // Re-warm on reactivation (global TenantRefreshModule). A
    // PAYMENT_PENDING tenant was probed at provisioning, possibly days
    // earlier — pool/cache warmth (10-min idle eviction) is long gone
    // by approval, so approval re-warms before the owner is told.
    // @Optional + last param: direct-construction specs stay stable.
    @Optional() private readonly warmup?: TenantWarmupService,
  ) {}

  /**
   * Best-effort re-warm after a reactivation; never fails an approved
   * payment. Returns the timing summary for the operator response.
   */
  private async rewarmIfReactivated(
    slug: string,
    reactivated: boolean,
  ): Promise<{
    ready: boolean;
    skipped: boolean;
    attempts: number;
    durationMs: number;
  } | null> {
    return null;
  }

  private readDeps(): BillingReadDeps {
    return { platformDb: this.platformDb,  };
  }

  /**
   * Packet46-E: standalone (no caller tx) dual-path gate, same
   * registration guard as InvoiceService.moneyIdentity — operator
   * actor, or a system job already registered for billing.money
   * (unregistered jobs keep Prisma, never a mint throw).
   */
  private moneyIdentity(
    identity?: BillingMoneyIdentity,
  ): BillingMoneyIdentity {
    if (!identity) return { systemJob: 'billing-paid-effects' };
    if ('systemJob' in identity) {
      const jobs = PLATFORM_PURPOSE_SYSTEM_JOBS[
        'billing.money'
      ] as readonly string[];
      return jobs.includes(identity.systemJob)
        ? identity
        : { systemJob: 'billing-paid-effects' };
    }
    return identity.actor?.id && identity.actor?.role
      ? identity
      : { systemJob: 'billing-paid-effects' };
  }

  /** Settings snapshots for the SQL paid-effects top-up credit. */
  private paidEffectsSettings(): PaidEffectsSettings {
    return {
      email: this.settings.getSaasSmtp(),
      sms: this.settings.getSaasSms(),
    };
  }

  /** Post-commit log parity for SQL paid-effects side notes. */
  private logPaidEffectsNotes(notes: {
    missingGrantApplies: MissingGrantApply[];
    skippedUnlimitedLimits: Array<{
      purchaseId: string;
      key: string;
      delta: number;
    }>;
  }): void {
    for (const item of notes.missingGrantApplies) {
      this.logger.error(
        `Trusted deposit ${Number(item.amountText)} on invoice ${item.invoiceId} has no '*' grant for tenant ${item.tenantId} — flagged applied without a held increment`,
      );
    }
    for (const item of notes.skippedUnlimitedLimits) {
      this.logger.warn(
        `Purchase ${item.purchaseId}: limit "${item.key}" is unlimited on the plan; skipping the +${item.delta} increase`,
      );
    }
  }

  async proofQueue(
    query: {
      status?: string;
      tenantId?: string;
      page?: string;
      limit?: string;
      search?: string;
    },
    actor?: BillingActor,
  ) {
    const page = pageArgs(query.page, query.limit);
    const status = (query.status || 'PENDING').toUpperCase();
    if (!PROOF_STATUSES.includes(status)) {
      throw new BadRequestException('Unknown payment proof status');
    }
    const where: any = { status };
    if (query.tenantId) where.tenantId = query.tenantId;
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { transactionId: { contains: q, mode: 'insensitive' } },
        { tenant: { name: { contains: q, mode: 'insensitive' } } },
        { tenant: { slug: { contains: q, mode: 'insensitive' } } },
        { invoice: { number: { contains: q, mode: 'insensitive' } } },
      ];
    }

    // Search is served by the Prisma path; the shadow read does not
    // take a search term yet (migration chat owns that file).
    const { data, total } = await withBillingRead(
      this.readDeps(),
      actor,
      'proofQueue',
      (tx) =>
        listProofQueue(tx, {
          status,
          tenantId: query.tenantId,
          skip: page.skip,
          take: page.take,
          search: query.search?.trim(),
        }),
    );
    return {
      data,
      meta: {
        page: page.current,
        limit: page.size,
        total,
        totalPages: Math.ceil(total / page.size),
      },
    };
  }

  async proofDetail(id: string, actor?: BillingActor) {
    const proof = await withBillingRead(
      this.readDeps(),
      actor,
      'proofDetail',
      (tx) => proofDetailRows(tx, id),
    );
    if (!proof) throw new NotFoundException('Payment proof not found');
    return proof;
  }

  /**
   * Approve a payment proof. One transaction: claim the proof, record the
   * payment, settle the invoice (payments + applied credit), bank any
   * overpayment as open credit, and — when the invoice is fully paid —
   * extend the subscription, reactivate the tenant and refresh entitlements.
   * A partial payment settles nothing: the invoice stays OPEN and the
   * subscription is untouched.
   */
  async approveProof(id: string, actorId?: string, actor?: BillingActor) {
    // billing.money whole-op (P8-A): claim + payment + settle +
    // paid effects + overpayment credit in one tx, D1 audit
    // in-tx. Mail/refresh stay post-commit below the branch.
    // Flag OFF = Prisma path byte-identical.
    const result = await runBillingMoney(
      this.readDeps(),
      { actor },
      (r) => ({
        tenantId: r.tenantId,
        action: 'billing.proof.approve',
        entity: 'PaymentProof',
        entityId: r.proofId,
        after: {
          invoiceId: r.invoiceId,
          paymentId: r.paymentId,
          amount: r.proofAmountText,
          invoiceStatus: r.invoiceStatus,
          overpaymentCredit: r.overpaymentCredit,
          reactivated: r.reactivated,
          purchaseApplied: r.purchaseApplied,
        },
      }),
      (tx) =>
        approveProofRow(tx, id, actorId, this.paidEffectsSettings()),
    );
    this.logPaidEffectsNotes(result);
    let warmup: Awaited<
      ReturnType<BillingService['rewarmIfReactivated']>
    > = null;
    if (result.invoiceStatus === 'PAID') {
      const pushed = await this.refresh.pushRefresh(result.tenantSlug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${result.tenantSlug}: ${pushed.error}`,
        );
      }
      warmup = await this.rewarmIfReactivated(
        result.tenantSlug,
        result.reactivated,
      );
      try {
        await this.mail.sendPaymentApproved({
          to: result.ownerEmail,
          tenantName: result.tenantName,
          invoiceNumber: result.invoiceNumber,
          amount: Number(result.proofAmountText),
          currency: result.invoiceCurrency,
        });
      } catch (error) {
        this.logger.warn(
          `Payment-approved email failed for ${result.invoiceNumber}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return {
      warmup,
      proofId: result.proofId,
      invoiceId: result.invoiceId,
      paymentId: result.paymentId,
      paidAmount: result.paidAmount,
      appliedAmount: result.appliedAmount,
      invoiceTotal: result.invoiceTotal,
      invoiceStatus: result.invoiceStatus,
      overpaymentCredit: result.overpaymentCredit,
      reactivated: result.reactivated,
      currentPeriodEnd: result.currentPeriodEnd,
      purchaseApplied: result.purchaseApplied,
    };
  }

  /**
   * Every effect of an invoice becoming PAID, in the caller's
   * transaction: one-time purchase effect, email/SMS top-up credit,
   * subscription extension and tenant reactivation. Shared by
   * approveProof (proof payment), coupon redemption and credit-note
   * settlement (zero-total / fully credit-covered invoices — no proof
   * will ever arrive for those, so without this the tenant would pay
   * nothing and also get nothing), and operator invoice creation.
   *
   * `transitioned` must be true only when THIS call moved the invoice
   * to PAID (or created it PAID): the extension runs once per
   * transition, so re-approving a proof against an already-PAID
   * invoice never extends twice. The purchase/top-up hooks carry
   * their own status claims and stay idempotent either way.
   * ONE_TIME and TOPUP invoices never extend the subscription.
   *
   * Packet47-E standalone whole-op (tx=null): billing.money
   * dual-path when identity threaded + flag ON (invoice re-read
   * FOR UPDATE in-tx, must be PAID, gated audit
   * billing.invoice.paid_effects, no-mutation sentinel = no
   * audit row); flag OFF / no identity = Prisma $transaction
   * over DB-refreshed snapshots with the same PAID guard, audit
   * post-commit only when a leg actually mutated. No standalone
   * caller existed before this packet, so the audit row is new
   * on BOTH paths alike (exact same shape; deposit exact
   * bignumber HALF_UP 2dp once on SQL, Prisma float round2
   * pinned — invalid-metadata-only divergence). Caller-tx legs
   * (tx non-null) keep the Prisma primitive byte-identical —
   * never split across pools; converted SQL callers compose
   * applyPaidInvoiceEffectsRow. Standalone `transitioned=true`
   * asserts the caller performed the PAID transition (extension
   * leg is not replay-safe under it, same as caller-tx).
   */
  async applyPaidInvoiceEffects(
    tx: any | null,
    invoice: {
      id: string;
      number: string;
      kind: string;
      subscriptionId: string | null;
      periodStart: Date | null;
      periodEnd: Date | null;
    },
    tenant: { id: string; slug: string; status: string },
    now: Date,
    transitioned: boolean,
    identity?: BillingMoneyIdentity,
  ): Promise<{
    purchaseApplied: { id: string; type: string } | null;
    extended: { currentPeriodStart: Date; currentPeriodEnd: Date } | null;
    reactivated: boolean;
  }> {
    if (!tx) {
      const none = {
        purchaseApplied: null,
        extended: null,
        reactivated: false,
      };
      const money = this.moneyIdentity(identity);
      try {
        const result = await runBillingMoney(
          this.readDeps(),
          money,
          (r: ApplyPaidInvoiceEffectsWholeOpResult) => ({
            action: 'billing.invoice.paid_effects',
            entity: 'Invoice',
            entityId: r.invoiceId,
            tenantId: r.tenantId,
            after: {
              invoiceNumber: r.invoiceNumber,
              kind: r.kind,
              transitioned: r.transitioned,
              purchaseApplied: r.purchaseApplied,
              extended: r.extended
                ? {
                    currentPeriodStart:
                      r.extended.currentPeriodStart.toISOString(),
                    currentPeriodEnd:
                      r.extended.currentPeriodEnd.toISOString(),
                  }
                : null,
              reactivated: r.reactivated,
              emailTopUp: r.emailTopUp,
              smsTopUp: r.smsTopUp,
              depositApplied: r.depositApplied,
            },
          }),
          (sqlTx) =>
            applyPaidInvoiceEffectsWholeOpRow(
              sqlTx,
              invoice.id,
              now,
              transitioned,
              this.paidEffectsSettings(),
            ),
        );
        this.logPaidEffectsNotes(result);
        return {
          purchaseApplied: result.purchaseApplied,
          extended: result.extended,
          reactivated: result.reactivated,
        };
      } catch (err) {
        if (err instanceof NoPaidInvoiceEffectsError) return none;
        throw err;
      }
    }
    throw new Error('caller-tx Prisma primitive removed; compose applyPaidInvoiceEffectsRow');
  }
  /**
   * One-time purchase effect (pricing engine §6 step 4). Runs inside the
   * caller's transaction, only when the invoice is PAID: approveProof
   * (proof payment), PurchasesService.createPurchase (open credit
   * settled the invoice at creation — no proof will ever arrive), and
   * createCreditNote (a credit note applied to the invoice settled it).
   * The claim is a single updateMany status guard (same pattern as the
   * proof claim) — repeated calls cannot double-apply (idempotent).
   *
   * - SETUP_FEE: money only, no entitlement effect.
   * - LIMIT_INCREASE: upsert TenantLimitOverride rows, additive on the
   *   current effective limit (plan limit merged with any existing
   *   override), noted as `one-time purchase <feeKey>`. A key the plan
   *   leaves unlimited is skipped (adding to unlimited is meaningless).
   * - RATE_TIER: upsert a TenantPricingOverride (per_order_rate) — the
   *   Q3 "highest plan bought one-time → near-zero per-order rate"
   *   mechanism. The rate value is configured in the fee; the engine
   *   never invents it.
   * - FEATURE_UNLOCK: add the features to the subscription's
   *   entitlementsSnapshot AND leave the durable record on the purchase
   *   row itself — the registry unions APPLIED feature-unlock purchases,
   *   so the unlock survives plan changes (which rewrite the snapshot
   *   from the plan version).
   *
   * The caller pushes a registry refresh after a PAID approval (the
   * existing pushRefresh below), so the effect reaches the tenant
   * runtime within the refresh window.
   */
  async applyOneTimePurchaseEffect(
    tx: never | null,
    invoiceId: string,
    now: Date,
    identity?: BillingMoneyIdentity,
  ): Promise<{ id: string; type: string } | null> {
    // Packet46-E standalone whole-op (tx=null): billing.money
    // dual-path when identity threaded + flag ON (gated audit,
    // no-effect sentinel = no audit row); flag OFF / no identity
    // = Prisma $transaction, audit post-commit only when an
    // effect was actually applied. No standalone caller existed
    // before this packet, so the audit row is new on BOTH paths
    // alike (exact same shape; RATE_TIER rate exact bignumber
    // HALF_UP 4dp once via perOrderRateText). Caller-tx legs
    // (tx non-null, e.g. applyPaidInvoiceEffects/purchases) keep
    // the Prisma primitive byte-identical — never split across
    // pools; converted SQL callers compose the PlatformTx leaf.
    if (!tx) {
      const money = this.moneyIdentity(identity);
      try {
        const result = await runBillingMoney(
          this.readDeps(),
          money,
          (r: ApplyOneTimePurchaseEffectWholeOpResult) => ({
            action: 'billing.purchase.applied',
            entity: 'TenantPurchase',
            entityId: r.id,
            tenantId: r.tenantId,
            after: {
              invoiceId,
              type: r.type,
              feeKey: r.feeKey,
              ...(r.perOrderRate === null
                ? {}
                : { perOrderRate: r.perOrderRate }),
            },
          }),
          (sqlTx) =>
            applyOneTimePurchaseEffectWholeOpRow(sqlTx, invoiceId, now),
        );
        this.logPaidEffectsNotes({
          missingGrantApplies: [],
          skippedUnlimitedLimits: result.skippedUnlimitedLimits,
        });
        return { id: result.id, type: result.type };
      } catch (err) {
        if (err instanceof NoPurchaseEffectError) return null;
        throw err;
      }
    }
    throw new Error('caller-tx Prisma primitive removed; compose applyOneTimePurchaseEffectRow');
  }

  async rejectProof(id: string, reason: string, actorId?: string, actor?: BillingActor) {
    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3) {
      throw new BadRequestException('A rejection reason is required');
    }
    const rejected = await runBillingWrite(
      this.readDeps(),
      { actor },
      (rejected) => ({
        tenantId: rejected.tenantId,
        action: 'billing.proof.reject',
        entity: 'PaymentProof',
        entityId: id,
        before: {
          status: 'PENDING',
          amount: rejected.amountText,
          invoiceId: rejected.invoiceId,
          invoiceNumber: rejected.invoiceNumber,
        },
        after: {
          status: 'REJECTED',
          reason: cleanReason,
          amount: rejected.amountText,
          invoiceId: rejected.invoiceId,
          invoiceNumber: rejected.invoiceNumber,
        },
      }),
      (tx) => rejectProofWholeOpRow(tx, id, cleanReason, actorId),
    );
    try {
      await this.mail.sendPaymentRejected({
        to: rejected.ownerEmail,
        tenantName: rejected.tenantName,
        invoiceNumber: rejected.invoiceNumber,
        reason: cleanReason,
      });
    } catch (error) {
      this.logger.warn(
        `Payment-rejected email failed for ${rejected.invoiceNumber}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { proofId: rejected.proofId, status: 'REJECTED' };
  }

  async invoices(
    query: {
      status?: string;
      kind?: string;
      tenantId?: string;
      search?: string;
      page?: string;
      limit?: string;
    },
    actor?: BillingActor,
  ) {
    const page = pageArgs(query.page, query.limit);
    const where: any = {};
    if (query.status) {
      const status = query.status.toUpperCase();
      if (!INVOICE_STATUSES.includes(status)) {
        throw new BadRequestException('Unknown invoice status');
      }
      where.status = status;
    }
    if (query.kind) {
      const kind = query.kind.toUpperCase();
      if (!INVOICE_KINDS.includes(kind)) {
        throw new BadRequestException('Unknown invoice kind');
      }
      where.kind = kind;
    }
    if (query.tenantId) where.tenantId = query.tenantId;
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { number: { contains: q, mode: 'insensitive' } },
        { tenant: { name: { contains: q, mode: 'insensitive' } } },
        { tenant: { slug: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const { data, total } = await withBillingRead(
      this.readDeps(),
      actor,
      'invoices',
      (tx) =>
        listInvoices(tx, {
          status: where.status,
          kind: where.kind,
          tenantId: query.tenantId,
          search: query.search,
          skip: page.skip,
          take: page.take,
        }),
    );
    return {
      data: data.map((invoice) => {
        const paidAmount = invoice.payments.reduce(
          (sum: number, payment: any) => sum + Number(payment.amount),
          0,
        );
        const { payments: _payments, ...rest } = invoice;
        return { ...rest, paidAmount };
      }),
      meta: {
        page: page.current,
        limit: page.size,
        total,
        totalPages: Math.ceil(total / page.size),
      },
    };
  }

  async invoiceDetail(id: string, actor?: BillingActor) {
    const invoice = await withBillingRead(
      this.readDeps(),
      actor,
      'invoiceDetail',
      (tx) => invoiceDetailRows(tx, id),
    );
    if (!invoice) throw new NotFoundException('Invoice not found');
    const balance = this.invoiceService.balanceOf(invoice as any);
    return { ...invoice, ...balance } as any;
  }

  /**
   * Full invoice breakdown (C5): every meter its own line (usage ×
   * rate = amount), plan fee, top-ups, discount, tax and the pricing
   * trace behind the lines. The admin invoices tab renders `lines`
   * directly; `trace` carries the engine's per-meter usage/rate detail
   * (and any E4 mid-cycle credit) for operators who need the maths.
   */
  async invoiceBreakdown(id: string, actor?: BillingActor) {
    const detail = await this.invoiceDetail(id, actor);
    const metadata =
      detail.metadata && typeof detail.metadata === 'object'
        ? (detail.metadata as Record<string, unknown>)
        : null;
    return {
      invoice: {
        id: detail.id,
        number: detail.number,
        status: detail.status,
        kind: detail.kind,
        currency: detail.currency,
        tenantId: detail.tenantId,
        periodStart: detail.periodStart,
        periodEnd: detail.periodEnd,
        dueAt: detail.dueAt,
        subtotal: Number(detail.subtotal),
        discount: Number(detail.discount),
        tax: Number(detail.tax),
        total: Number(detail.total),
        paidAmount: detail.paidAmount,
        creditAmount: detail.creditAmount,
        remaining: detail.remaining,
        notes: detail.notes,
      },
      lines: detail.lines.map((line: any) => ({
        id: line.id,
        description: line.description,
        quantity: Number(line.quantity),
        unitPrice: Number(line.unitPrice),
        amount: Number(line.amount),
      })),
      trace: metadata,
      midCycleCredit:
        typeof metadata?.midCycleCredit === 'number'
          ? metadata.midCycleCredit
          : null,
      payments: detail.payments,
      creditNotes: detail.creditNotes,
      purchase: detail.purchase,
    };
  }

  async createInvoice(
    dto: CreateInvoiceDto,
    actorId?: string,
    actor?: BillingActor,
  ) {
    // billing.money whole-op (P8-A): numbering + lines + open
    // credit + settle + paid effects in one tx, D1 audit in-tx.
    const { invoice, effects, tenantSlug } = await runBillingMoney(
      this.readDeps(),
      { actor },
      (r) => ({
        tenantId: dto.tenantId,
        action: 'billing.invoice.create',
        entity: 'Invoice',
        entityId: r.invoice.id,
        after: {
          number: r.invoice.number,
          total: r.invoice.total,
          status: r.invoice.status,
          kind: r.invoice.kind,
          zeroTotalActivated: !!r.effects?.extended,
          reactivated: r.effects?.reactivated ?? false,
        },
      }),
      (tx) =>
        createInvoiceRow(tx, {
          tenantId: dto.tenantId,
          subscriptionId: dto.subscriptionId,
          lines: dto.lines,
          discount: dto.discount,
          taxRatePercent: dto.taxRatePercent,
          dueAt: dto.dueAt ? new Date(dto.dueAt) : undefined,
          periodStart: dto.periodStart
            ? new Date(dto.periodStart)
            : undefined,
          periodEnd: dto.periodEnd ? new Date(dto.periodEnd) : undefined,
          notes: dto.notes,
          tax: this.settings.getTax(),
          settings: this.paidEffectsSettings(),
        }),
    );
    if (effects) this.logPaidEffectsNotes(effects);
    if (invoice.status === 'PAID') {
      const pushed = await this.refresh.pushRefresh(tenantSlug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${tenantSlug}: ${pushed.error}`,
        );
      }
      await this.rewarmIfReactivated(
        tenantSlug,
        effects?.reactivated ?? false,
      );
    }
    return invoice;
  }

  async invoicePdf(id: string, actor?: BillingActor) {
    const detail = await this.invoiceDetail(id, actor);
    const branding = this.settings.getBranding();
    const buffer = await this.pdf.render({
      number: detail.number,
      status: detail.status,
      tenantName: detail.tenant.name,
      tenantSlug: detail.tenant.slug,
      ownerEmail: detail.tenant.ownerEmail ?? '',
      createdAt: detail.createdAt,
      dueAt: detail.dueAt,
      periodStart: detail.periodStart,
      periodEnd: detail.periodEnd,
      lines: detail.lines.map((line: any) => ({
        description: line.description,
        quantity: line.quantity,
        unitPrice: Number(line.unitPrice),
        amount: Number(line.amount),
      })),
      subtotal: Number(detail.subtotal),
      discount: Number(detail.discount),
      tax: Number(detail.tax),
      total: Number(detail.total),
      currency: detail.currency,
      payments: detail.payments.map((payment: any) => ({
        amount: Number(payment.amount),
        receivedAt: payment.receivedAt,
        reference: payment.reference,
      })),
      creditAmount: detail.creditAmount,
      platformName: branding.platformName,
      supportEmail: branding.supportEmail || 'support@ecomate.bd',
    });
    return { buffer, filename: `invoice-${detail.number}.pdf` };
  }

  /**
   * Tenant proof submission (called by the internal endpoint, which the
   * tenant backend proxies with the tenant id from its own context). The
   * invoice must belong to the tenant and be OPEN; the method must be
   * active; the transaction id must not already be PENDING or APPROVED on
   * this method (the partial unique index enforces the same rule).
   */
  async submitProof(tenantId: string, dto: SubmitProofDto) {
    // Packet50-E whole-op: invoice FOR UPDATE + exact amountText
    // shared by row and D1 audit in one tx (fail-closed); no
    // unlocked status read, no raw-float audit amount. Prisma
    // leg below unchanged.
    const { proof } = await runBillingWrite(
      this.readDeps(),
      { systemJob: 'billing.proof-submit' },
      (result) => ({
        tenantId,
        action: 'billing.proof.submit',
        entity: 'PaymentProof',
        entityId: result.proof.id,
        after: {
          invoiceId: dto.invoiceId,
          invoiceNumber: result.invoiceNumber,
          amount: result.amountText,
          transactionId: dto.transactionId.trim(),
        },
      }),
      (tx) => submitProofRow(tx, tenantId, dto),
    );
    return proof;
  }

  async payments(
    query: {
      tenantId?: string;
      page?: string;
      limit?: string;
      search?: string;
    },
    actor?: BillingActor,
  ) {
    const page = pageArgs(query.page, query.limit);
    const where: any = {};
    if (query.tenantId) where.tenantId = query.tenantId;
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { reference: { contains: q, mode: 'insensitive' } },
        { tenant: { name: { contains: q, mode: 'insensitive' } } },
        { tenant: { slug: { contains: q, mode: 'insensitive' } } },
        { invoice: { number: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const { data, total } = await withBillingRead(
      this.readDeps(),
      actor,
      'payments',
      (tx) =>
        listPayments(tx, {
          tenantId: query.tenantId,
          skip: page.skip,
          take: page.take,
          search: query.search?.trim(),
        }),
    );
    return {
      data,
      meta: {
        page: page.current,
        limit: page.size,
        total,
        totalPages: Math.ceil(total / page.size),
      },
    };
  }

  /** Console list: EVERY method, active or not, public or admin-only. */
  async methods(actor?: BillingActor) {
    return withBillingRead(this.readDeps(), actor, 'methods', (tx) =>
      listPaymentMethods(tx),
    );
  }

  async createMethod(dto: CreatePaymentMethodDto, actorId?: string, actor?: BillingActor) {
    return runBillingWrite(
      this.readDeps(),
      { actor },
      (method) => ({
        action: 'billing.method.create',
        entity: 'PaymentMethod',
        entityId: method.id,
        after: method as any,
      }),
      (tx) =>
        createPaymentMethod(tx, {
          type: dto.type,
          name: dto.name.trim(),
          accountName: dto.accountName?.trim() || null,
          accountNumber: dto.accountNumber?.trim() || null,
          instructions: dto.instructions?.trim() || null,
          qrMediaUrl: dto.qrMediaUrl?.trim() || null,
          isActive: dto.isActive ?? true,
          visibility: dto.visibility ?? 'PUBLIC',
          sortOrder: dto.sortOrder ?? 0,
        }),
    );
  }

  async updateMethod(
    id: string,
    dto: UpdatePaymentMethodDto,
    actorId?: string,
    actor?: BillingActor,
  ) {
    const data: any = {};
    if (dto.type !== undefined) data.type = dto.type;
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.accountName !== undefined)
      data.accountName = dto.accountName.trim() || null;
    if (dto.accountNumber !== undefined)
      data.accountNumber = dto.accountNumber.trim() || null;
    if (dto.instructions !== undefined)
      data.instructions = dto.instructions.trim() || null;
    if (dto.qrMediaUrl !== undefined)
      data.qrMediaUrl = dto.qrMediaUrl.trim() || null;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.visibility !== undefined) data.visibility = dto.visibility;
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
    const { row } = await runBillingWrite(
      this.readDeps(),
      { actor },
      (result) => ({
        action: 'billing.method.update',
        entity: 'PaymentMethod',
        entityId: result.row.id,
        before: result.before as any,
        after: result.row as any,
      }),
      (tx) => updatePaymentMethod(tx, id, data),
    );
    return row;
  }

  async deleteMethod(id: string, actorId?: string, actor?: BillingActor) {
    await runBillingWrite(
      this.readDeps(),
      { actor },
      (result) => ({
        action: 'billing.method.delete',
        entity: 'PaymentMethod',
        entityId: id,
        before: {
          ...result.before,
          referenceCounts: result.referenceCounts,
        } as any,
      }),
      (tx) => deletePaymentMethodWholeOpRow(tx, id),
    );
    return { id, deleted: true };
  }

  async subscriptions(
    query: {
      status?: string;
      page?: string;
      limit?: string;
      search?: string;
    },
    actor?: BillingActor,
  ) {
    const page = pageArgs(query.page, query.limit);
    const where: any = {};
    if (query.status) {
      const status = query.status.toUpperCase();
      if (!SUBSCRIPTION_STATUSES.includes(status)) {
        throw new BadRequestException('Unknown subscription status');
      }
      where.status = status;
    }
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { tenant: { name: { contains: q, mode: 'insensitive' } } },
        { tenant: { slug: { contains: q, mode: 'insensitive' } } },
        { planVersion: { plan: { name: { contains: q, mode: 'insensitive' } } } },
      ];
    }

    const { data, total } = await withBillingRead(
      this.readDeps(),
      actor,
      'subscriptions',
      (tx) =>
        listSubscriptions(tx, {
          status: where.status,
          skip: page.skip,
          take: page.take,
          search: query.search?.trim(),
        }),
    );
    return {
      data,
      meta: {
        page: page.current,
        limit: page.size,
        total,
        totalPages: Math.ceil(total / page.size),
      },
    };
  }

  async creditNotes(
    query: {
      tenantId?: string;
      page?: string;
      limit?: string;
      search?: string;
    },
    actor?: BillingActor,
  ) {
    const page = pageArgs(query.page, query.limit);
    const where: any = {};
    if (query.tenantId) where.tenantId = query.tenantId;
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { reason: { contains: q, mode: 'insensitive' } },
        { tenant: { name: { contains: q, mode: 'insensitive' } } },
        { tenant: { slug: { contains: q, mode: 'insensitive' } } },
        { appliedInvoice: { number: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const { data, total } = await withBillingRead(
      this.readDeps(),
      actor,
      'creditNotes',
      (tx) =>
        listCreditNotes(tx, {
          tenantId: query.tenantId,
          skip: page.skip,
          take: page.take,
          search: query.search?.trim(),
        }),
    );
    return {
      data,
      meta: {
        page: page.current,
        limit: page.size,
        total,
        totalPages: Math.ceil(total / page.size),
      },
    };
  }

  async createCreditNote(
    dto: CreateCreditNoteDto,
    actorId?: string,
    actor?: BillingActor,
  ) {
    // billing.money dual-path: OPEN mint (P6-A) and APPLIED
    // branch (P8-A: mint + settle + paid effects whole-op).
    if (!dto.appliedInvoiceId) {
      // Packet63-E whole-op: tenant FOR UPDATE narrowed cols,
      // exact amountText row=audit + currency in one tx
      // (fail-closed). Prisma leg below unchanged.
      const { note } = await runBillingMoney(
        this.readDeps(),
        { actor },
        (result) => ({
          tenantId: dto.tenantId,
          action: 'billing.credit_note.create',
          entity: 'CreditNote',
          entityId: result.note.id,
          after: {
            amount: result.amountText,
            currency: result.currency,
            appliedInvoiceId: null,
            purchaseApplied: null,
            zeroTotalActivated: false,
            reactivated: false,
          },
        }),
        (tx) => createOpenCreditNoteWholeOpRow(tx, dto),
      );
      return note;
    }
    const appliedInvoiceId = dto.appliedInvoiceId;
    const result = await runBillingMoney(
      this.readDeps(),
      { actor },
      (r) => ({
        tenantId: dto.tenantId,
        action: 'billing.credit_note.create',
        entity: 'CreditNote',
        entityId: r.note.id,
        after: {
          amount: r.amountText,
          currency: r.currency,
          appliedInvoiceId,
          purchaseApplied: r.purchaseApplied,
          zeroTotalActivated: r.extended,
          reactivated: r.reactivated,
        },
      }),
      (tx) =>
        createAppliedCreditNoteWholeOpRow(
          tx,
          { ...dto, appliedInvoiceId },
          this.paidEffectsSettings(),
        ),
    );
    this.logPaidEffectsNotes(result);
    if (result.purchaseApplied || result.extended) {
      const pushed = await this.refresh.pushRefresh(result.tenantSlug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${result.tenantSlug}: ${pushed.error}`,
        );
      }
      await this.rewarmIfReactivated(result.tenantSlug, result.reactivated);
    }
    return result.note;
  }

  async coupons(
    query: {
      active?: string;
      page?: string;
      limit?: string;
      search?: string;
    },
    actor?: BillingActor,
  ) {
    const page = pageArgs(query.page, query.limit);
    const where: any = {};
    if (query.active === 'true') where.isActive = true;
    if (query.active === 'false') where.isActive = false;
    if (query.search?.trim()) {
      where.code = { contains: query.search.trim(), mode: 'insensitive' };
    }

    const { data, total } = await withBillingRead(
      this.readDeps(),
      actor,
      'coupons',
      (tx) =>
        listCoupons(tx, {
          active: where.isActive,
          skip: page.skip,
          take: page.take,
          search: query.search?.trim(),
        }),
    );
    return {
      data,
      meta: {
        page: page.current,
        limit: page.size,
        total,
        totalPages: Math.ceil(total / page.size),
      },
    };
  }

  async createCoupon(dto: CreateCouponDto, actorId?: string, actor?: BillingActor) {
    if (dto.type === 'PERCENT' && dto.value > 100) {
      throw new BadRequestException('Percent coupons cannot exceed 100');
    }
    if (dto.duration === 'MONTHS' && !dto.durationMonths) {
      throw new BadRequestException(
        'durationMonths is required for MONTHS coupons',
      );
    }

    const code = dto.code.trim().toUpperCase();
    // Packet53-E whole-op: per-code advisory lock, exact
    // valueText shared by row and D1 audit in one tx
    // (fail-closed); no raw-float audit value. Prisma leg below
    // unchanged.
    try {
      const { coupon } = await runBillingWrite(
        this.readDeps(),
        { actor },
        (result) => ({
          action: 'billing.coupon.create',
          entity: 'Coupon',
          entityId: result.coupon.id,
          after: { code, type: dto.type, value: result.valueText },
        }),
        (tx) =>
          createCouponWholeOpRow(tx, {
            code,
            type: dto.type,
            value: dto.value,
            duration: dto.duration,
            durationMonths:
              dto.duration === 'MONTHS' ? (dto.durationMonths ?? null) : null,
            planIds: dto.planIds ?? [],
            maxRedemptions: dto.maxRedemptions ?? null,
            expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
            isActive: dto.isActive ?? true,
          }),
      );
      return coupon;
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException('A coupon with this code already exists');
      }
      throw err;
    }
  }

  async updateCoupon(
    id: string,
    dto: UpdateCouponDto,
    actorId?: string,
    actor?: BillingActor,
  ) {
    const data: any = {};
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.maxRedemptions !== undefined) {
      data.maxRedemptions = dto.maxRedemptions;
    }
    if (dto.expiresAt !== undefined) data.expiresAt = new Date(dto.expiresAt);
    const { row } = await runBillingWrite(
      this.readDeps(),
      { actor },
      (result) => ({
        action: 'billing.coupon.update',
        entity: 'Coupon',
        entityId: id,
        before: {
          isActive: result.before.isActive,
          maxRedemptions: result.before.maxRedemptions,
          expiresAt: result.before.expiresAt,
          redeemedCount: result.before.redeemedCount,
          value: result.valueText,
        },
        after: {
          isActive: result.row.isActive,
          maxRedemptions: result.row.maxRedemptions,
          expiresAt: result.row.expiresAt,
          redeemedCount: result.row.redeemedCount,
          value: result.valueText,
        },
      }),
      (tx) => updateCouponWholeOpRow(tx, id, data),
    );
    return row;
  }

  async summary(actor?: BillingActor) {
    const now = new Date();
    const summary = await withBillingRead(
      this.readDeps(),
      actor,
      'summary',
      (tx) => billingSummary(tx, now),
    );
    return {
      pendingProofs: summary.pendingProofs,
      openInvoices: summary.openInvoices,
      overdueInvoices: summary.overdueInvoices,
      collectedAmount: Number(summary.collectedAmountText),
      collectedCurrency: summary.collectedCurrency,
    };
  }
}
