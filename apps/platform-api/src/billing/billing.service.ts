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
import { Prisma } from '../generated/prisma/client';
import { TenantRefreshService } from '../common/tenant-refresh.service';
import { TenantWarmupService } from '../common/tenant-warmup.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { addInterval } from './billing-dates';
import { CreateCouponDto } from './dto/create-coupon.dto';
import { CreateCreditNoteDto } from './dto/create-credit-note.dto';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { CreatePaymentMethodDto } from './dto/create-payment-method.dto';
import { SubmitProofDto } from './dto/submit-proof.dto';
import { UpdateCouponDto } from './dto/update-coupon.dto';
import { UpdatePaymentMethodDto } from './dto/update-payment-method.dto';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_PURPOSE_SYSTEM_JOBS,
  PlatformDatabaseService,
} from '../database';
import {
  billingReadsEnabled,
  billingSummary,
  invoiceDetail as invoiceDetailRows,
  listCoupons,
  listCreditNotes,
  listInvoices,
  listPaymentMethods,
  listPayments,
  listProofQueue,
  listSubscriptions,
  proofDetail as proofDetailRows,
  withBillingRead,
  type BillingActor,
  type BillingReadDeps,
} from './billing.drizzle';
import {
  billingWritesEnabled,
  createCouponWholeOpRow,
  createPaymentMethod,
  deletePaymentMethodWholeOpRow,
  rejectProofWholeOpRow,
  runBillingWrite,
  submitProofRow,
  updateCouponWholeOpRow,
  updatePaymentMethod,
} from './billing.writes.drizzle';
import {
  NoPaidInvoiceEffectsError,
  NoPurchaseEffectError,
  applyOneTimePurchaseEffectWholeOpRow,
  applyPaidInvoiceEffectsWholeOpRow,
  approveProofRow,
  billingMoneyEnabled,
  createAppliedCreditNoteWholeOpRow,
  createInvoiceRow,
  createOpenCreditNoteWholeOpRow,
  perOrderRateText,
  runBillingMoney,
  type ApplyOneTimePurchaseEffectWholeOpResult,
  type ApplyPaidInvoiceEffectsWholeOpResult,
  type BillingMoneyIdentity,
  type MissingGrantApply,
  type PaidEffectsSettings,
} from './billing.money.drizzle';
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
    private readonly prisma: PlatformPrismaService,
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
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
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
    if (!reactivated || !this.warmup) return null;
    const r = await this.warmup.warmTenantBySlug(slug, {
      windowMs: 30_000,
    });
    if (!r.ready) {
      this.logger.warn(
        `Tenant ${slug} reactivated but warm-up did not pass: ${r.error ?? 'not ready'}`,
      );
    }
    return {
      ready: r.ready,
      skipped: r.skipped,
      attempts: r.attempts,
      durationMs: r.durationMs,
    };
  }

  private readDeps(): BillingReadDeps {
    return { platformDb: this.platformDb, closureFlags: this.closureFlags };
  }

  /**
   * Packet46-E: standalone (no caller tx) dual-path gate, same
   * registration guard as InvoiceService.moneyIdentity — operator
   * actor, or a system job already registered for billing.money
   * (unregistered jobs keep Prisma, never a mint throw).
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
    if (!query.search?.trim() && billingReadsEnabled(this.readDeps())) {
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
    const [data, total] = await this.prisma.$transaction([
      this.prisma.paymentProof.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        skip: page.skip,
        take: page.take,
        include: {
          tenant: { select: { id: true, name: true, slug: true } },
          invoice: {
            select: {
              id: true,
              number: true,
              status: true,
              kind: true,
              total: true,
              currency: true,
            },
          },
          method: {
            select: { id: true, type: true, name: true },
          },
        },
      }),
      this.prisma.paymentProof.count({ where }),
    ]);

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
    if (billingReadsEnabled(this.readDeps())) {
      const proof = await withBillingRead(
        this.readDeps(),
        actor,
        'proofDetail',
        (tx) => proofDetailRows(tx, id),
      );
      if (!proof) throw new NotFoundException('Payment proof not found');
      return proof;
    }
    const proof = await this.prisma.paymentProof.findUnique({
      where: { id },
      include: {
        tenant: { select: { id: true, name: true, slug: true } },
        invoice: {
          include: {
            payments: { include: { method: true } },
            proofs: { include: { method: true } },
          },
        },
        method: true,
        payments: true,
      },
    });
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
    if (billingMoneyEnabled(this.readDeps())) {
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
    const proof = await this.prisma.paymentProof.findUnique({
      where: { id },
      include: {
        invoice: {
          select: {
            id: true,
            number: true,
            total: true,
            currency: true,
            kind: true,
            subscriptionId: true,
            periodStart: true,
            periodEnd: true,
          },
        },
        tenant: {
          select: {
            id: true,
            name: true,
            slug: true,
            status: true,
            ownerEmail: true,
          },
        },
      },
    });
    if (!proof) throw new NotFoundException('Payment proof not found');
    if (proof.status !== 'PENDING') {
      throw new ConflictException('This payment proof was already reviewed');
    }
    // Duplicate transaction detection: the same transaction id on the same
    // method must never pay twice. The partial unique index is the backstop;
    // this query gives the friendly error.
    const duplicate = await this.prisma.paymentProof.findFirst({
      where: {
        id: { not: id },
        methodId: proof.methodId,
        transactionId: proof.transactionId,
        status: 'APPROVED',
      },
      select: { id: true, invoiceId: true },
    });
    if (duplicate) {
      throw new ConflictException(
        'This transaction id was already used for another approved payment',
      );
    }

    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.paymentProof.updateMany({
        where: { id, status: 'PENDING' },
        data: {
          status: 'APPROVED',
          reviewedBy: actorId ?? null,
          reviewedAt: now,
          rejectionReason: null,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('This payment proof was already reviewed');
      }

      // Money-integrity: cap this payment at the amount still DUE on the
      // invoice, computed atomically under the invoice row lock. Two
      // proofs approved concurrently for one invoice serialise here, so
      // the second sees the first's payment in the due figure. The old
      // code recorded the full proof amount and banked
      // (cumulative paid - total) as credit on EVERY approval — a second
      // proof re-banked the first proof's excess, and applied credit
      // notes were ignored in the excess figure. Now, in integer poisha:
      //   applied = min(proof, due)   -> the payment row
      //   excess  = proof - applied   -> open credit, exactly once
      // so applied + excess always equals the money actually received.
      if (typeof tx.$queryRawUnsafe === 'function') {
        await tx.$queryRawUnsafe(
          'SELECT id FROM "Invoice" WHERE id = $1 FOR UPDATE',
          proof.invoiceId,
        );
      }
      const invoiceRow = await tx.invoice.findUnique({
        where: { id: proof.invoiceId },
        include: {
          payments: { select: { amount: true } },
          creditNotes: { select: { amount: true } },
        },
      });
      if (!invoiceRow) throw new NotFoundException('Invoice not found');
      const toPoisha = (v: unknown) => Math.round(Number(v) * 100);
      const duePoisha = Math.max(
        0,
        toPoisha(invoiceRow.total) -
          (invoiceRow.payments ?? []).reduce(
            (sum: number, pay: any) => sum + toPoisha(pay.amount),
            0,
          ) -
          (invoiceRow.creditNotes ?? []).reduce(
            (sum: number, note: any) => sum + toPoisha(note.amount),
            0,
          ),
      );
      const proofPoisha = toPoisha(proof.amount);
      const appliedPoisha = Math.min(proofPoisha, duePoisha);
      const excessPoisha = proofPoisha - appliedPoisha;
      const invoiceWasPaid = invoiceRow.status === 'PAID';

      const payment = await tx.payment.create({
        data: {
          invoiceId: proof.invoiceId,
          tenantId: proof.tenantId,
          methodId: proof.methodId,
          proofId: proof.id,
          amount: appliedPoisha / 100,
          currency: proof.invoice.currency,
          reference: proof.transactionId,
          recordedBy: actorId ?? null,
        },
      });

      const settled = await this.invoiceService.settleInvoice(tx, proof.invoiceId, now);

      // Paid-invoice effects (purchase, top-ups, subscription
      // extension, reactivation) live in ONE place so a zero-total /
      // credit-covered / coupon-paid invoice activates exactly like a
      // proof-paid one. transitioned=false when the invoice was
      // already PAID before this proof — approving another proof
      // against it must not extend the subscription a second time.
      const effects =
        settled.status === 'PAID'
          ? await this.applyPaidInvoiceEffects(
              tx,
              {
                id: proof.invoiceId,
                number: proof.invoice.number,
                kind: proof.invoice.kind,
                subscriptionId: proof.invoice.subscriptionId,
                periodStart: proof.invoice.periodStart,
                periodEnd: proof.invoice.periodEnd,
              },
              proof.tenant,
              now,
              !invoiceWasPaid,
            )
          : { purchaseApplied: null, extended: null, reactivated: false };
      const { purchaseApplied, extended, reactivated } = effects;

      // Overpayment: only THIS proof's excess over the due amount (see
      // the cap above) becomes open credit — never the cumulative excess,
      // which a later proof would bank a second time.
      const overpaymentCredit = excessPoisha / 100;
      if (excessPoisha > 0) {
        await tx.creditNote.create({
          data: {
            tenantId: proof.tenantId,
            amount: overpaymentCredit,
            currency: proof.invoice.currency,
            reason: `Overpayment on invoice ${proof.invoice.number}`,
            appliedInvoiceId: null,
          },
        });
      }

      return {
        payment,
        settled,
        appliedAmount: appliedPoisha / 100,
        overpaymentCredit,
        extended,
        reactivated,
        purchaseApplied,
      };
    });

    await this.audit.record({
      actorId,
      tenantId: proof.tenantId,
      action: 'billing.proof.approve',
      entity: 'PaymentProof',
      entityId: proof.id,
      after: {
        invoiceId: proof.invoiceId,
        paymentId: result.payment.id,
        amount: String(proof.amount),
        invoiceStatus: result.settled.status,
        overpaymentCredit: result.overpaymentCredit,
        reactivated: result.reactivated,
        purchaseApplied: result.purchaseApplied,
      },
    });

    let warmup: Awaited<
      ReturnType<BillingService['rewarmIfReactivated']>
    > = null;
    if (result.settled.status === 'PAID') {
      // Best-effort: refresh + warm-up + mail must never fail an
      // approved payment. Refresh first (registry), then re-warm the
      // reactivated tenant, then tell the owner — so the first click
      // from the approval mail lands on a warm store.
      const pushed = await this.refresh.pushRefresh(proof.tenant.slug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${proof.tenant.slug}: ${pushed.error}`,
        );
      }
      warmup = await this.rewarmIfReactivated(
        proof.tenant.slug,
        result.reactivated,
      );
      try {
        await this.mail.sendPaymentApproved({
          to: proof.tenant.ownerEmail,
          tenantName: proof.tenant.name,
          invoiceNumber: proof.invoice.number,
          amount: Number(proof.amount),
          currency: proof.invoice.currency,
        });
      } catch (error) {
        this.logger.warn(
          `Payment-approved email failed for ${proof.invoice.number}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return {
      warmup,
      proofId: proof.id,
      invoiceId: proof.invoiceId,
      paymentId: result.payment.id,
      paidAmount: result.settled.paidAmount,
      appliedAmount: result.appliedAmount,
      invoiceTotal: result.settled.total,
      invoiceStatus: result.settled.status,
      overpaymentCredit: result.overpaymentCredit,
      reactivated: result.reactivated,
      currentPeriodEnd: result.extended?.currentPeriodEnd ?? null,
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
      if (money) {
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
      const fresh = await this.prisma.invoice.findUnique({
        where: { id: invoice.id },
        select: {
          id: true,
          tenantId: true,
          number: true,
          status: true,
          kind: true,
          subscriptionId: true,
          periodStart: true,
          periodEnd: true,
        },
      });
      if (!fresh || fresh.status !== 'PAID') return none;
      const freshTenant = await this.prisma.tenant.findUnique({
        where: { id: fresh.tenantId },
        select: { id: true, slug: true, status: true },
      });
      if (!freshTenant) return none;
      const applied = await this.prisma.$transaction((ptx) =>
        this.applyPaidInvoiceEffectsTx(
          ptx,
          fresh,
          freshTenant,
          now,
          transitioned,
        ),
      );
      const mutated =
        applied.purchaseApplied !== null ||
        applied.extended !== null ||
        applied.reactivated ||
        applied.emailTopUp !== null ||
        applied.smsTopUp !== null ||
        applied.depositApplied > 0;
      if (mutated) {
        await this.audit.record({
          actorId:
            identity && 'actor' in identity ? identity.actor?.id : undefined,
          tenantId: fresh.tenantId,
          action: 'billing.invoice.paid_effects',
          entity: 'Invoice',
          entityId: fresh.id,
          after: {
            invoiceNumber: fresh.number,
            kind: fresh.kind,
            transitioned,
            purchaseApplied: applied.purchaseApplied,
            extended: applied.extended
              ? {
                  currentPeriodStart:
                    applied.extended.currentPeriodStart.toISOString(),
                  currentPeriodEnd:
                    applied.extended.currentPeriodEnd.toISOString(),
                }
              : null,
            reactivated: applied.reactivated,
            emailTopUp: applied.emailTopUp,
            smsTopUp: applied.smsTopUp,
            depositApplied: applied.depositApplied,
          },
        });
      }
      return {
        purchaseApplied: applied.purchaseApplied,
        extended: applied.extended,
        reactivated: applied.reactivated,
      };
    }
    const applied = await this.applyPaidInvoiceEffectsTx(
      tx,
      invoice,
      tenant,
      now,
      transitioned,
    );
    return {
      purchaseApplied: applied.purchaseApplied,
      extended: applied.extended,
      reactivated: applied.reactivated,
    };
  }

  /** Caller-tx Prisma primitive; leg returns captured for audit gating. */
  private async applyPaidInvoiceEffectsTx(
    tx: any,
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
  ): Promise<{
    purchaseApplied: { id: string; type: string } | null;
    extended: { currentPeriodStart: Date; currentPeriodEnd: Date } | null;
    reactivated: boolean;
    emailTopUp: { topUpId: string; emailsGranted: number } | null;
    smsTopUp: { topUpId: string; smsGranted: number } | null;
    depositApplied: number;
  }> {
    const purchaseApplied = await this.applyOneTimePurchaseEffect(
      tx,
      invoice.id,
      now,
    );
    // Top-up hooks: credit a paid email/SMS top-up (no-op unless the
    // invoice backs a PENDING top-up). Same transaction, same
    // atomicity as the purchase effect above.
    const emailTopUp = await this.emailBalance.creditTopUp(tx, {
      id: invoice.id,
      status: 'PAID',
      number: invoice.number,
    });
    const smsTopUp = await this.smsBalance.creditTopUp(tx, {
      id: invoice.id,
      status: 'PAID',
      number: invoice.number,
    });
    // Trusted postpaid deposit: a paid initial-deposit or month-end
    // top-up invoice moves its deposit amount into the held balance,
    // in this same transaction. Only on the PAID transition;
    // applyPaidDeposit is itself idempotent (metadata flag), so a
    // replay can never double-hold. (billingMode absent in
    // direct-construction specs only; BillingModule always
    // provides it — SQL path always runs the leg, pinned.)
    let depositApplied = 0;
    if (transitioned && this.billingMode) {
      depositApplied = (
        await this.billingMode.applyPaidDeposit(tx, invoice.id)
      ).applied;
    }

    let extended: {
      currentPeriodStart: Date;
      currentPeriodEnd: Date;
    } | null = null;
    if (
      transitioned &&
      invoice.subscriptionId &&
      invoice.kind !== 'ONE_TIME' &&
      invoice.kind !== 'TOPUP'
    ) {
      const subscription = await tx.subscription.findUnique({
        where: { id: invoice.subscriptionId },
        include: { planVersion: true },
      });
      if (subscription) {
        // METERED invoices are post-paid: the invoice covers the period
        // just ended, so payment opens the NEXT period (from the
        // invoice's period end, never backwards). Fixed invoices carry
        // the next period already.
        let periodStart: Date;
        let periodEnd: Date;
        if (invoice.kind === 'METERED') {
          const anchor = invoice.periodEnd ?? subscription.currentPeriodEnd;
          periodStart =
            anchor > subscription.currentPeriodEnd
              ? anchor
              : subscription.currentPeriodEnd;
          periodEnd = addInterval(
            periodStart,
            subscription.planVersion.interval,
            subscription.planVersion.intervalDays,
          );
        } else {
          periodStart =
            invoice.periodStart ??
            (subscription.currentPeriodEnd > now
              ? subscription.currentPeriodEnd
              : now);
          periodEnd =
            invoice.periodEnd ??
            addInterval(
              periodStart,
              subscription.planVersion.interval,
              subscription.planVersion.intervalDays,
            );
        }
        await tx.subscription.update({
          where: { id: subscription.id },
          data: {
            status: 'ACTIVE',
            currentPeriodStart: periodStart,
            currentPeriodEnd: periodEnd,
            trialEndsAt: null,
            cancelAtPeriodEnd: false,
            canceledAt: null,
            endedAt: null,
            entitlementsSnapshot: {
              features: subscription.planVersion.features,
              limits: subscription.planVersion.limits,
              changedAt: now.toISOString(),
            } as any,
          },
        });
        extended = { currentPeriodStart: periodStart, currentPeriodEnd: periodEnd };
      }
    }
    // Reactivation only follows a subscription extension: paying a
    // manual invoice (setup fee, no subscription) must not flip a
    // TRIAL tenant to ACTIVE and strand the subscription in TRIAL.
    let reactivated = false;
    if (
      extended &&
      (tenant.status === 'PAST_DUE' ||
        tenant.status === 'PAYMENT_PENDING' ||
        tenant.status === 'SUSPENDED' ||
        tenant.status === 'TRIAL')
    ) {
      await tx.tenant.update({
        where: { id: tenant.id },
        data: {
          status: 'ACTIVE',
          graceEndsAt: null,
          suspendedAt: null,
          // Keep the tenant row's period mirror in step with the
          // subscription (direct-purchase tenants start PAYMENT_PENDING with
          // a zero-length pending period; payment opens the real one).
          trialEndsAt: null,
          currentPeriodStart: extended.currentPeriodStart,
          currentPeriodEnd: extended.currentPeriodEnd,
        },
      });
      reactivated = true;
    }
    return {
      purchaseApplied,
      extended,
      reactivated,
      emailTopUp,
      smsTopUp,
      depositApplied,
    };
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
    tx: Prisma.TransactionClient | null,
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
      if (money) {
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
      const applied = await this.prisma.$transaction((ptx) =>
        this.applyOneTimePurchaseEffect(ptx, invoiceId, now),
      );
      if (applied) {
        const purchase = await this.prisma.tenantPurchase.findUnique({
          where: { id: applied.id },
          select: { tenantId: true, feeKey: true, effect: true },
        });
        const rateText =
          applied.type === 'RATE_TIER'
            ? perOrderRateText(
                ((purchase?.effect ?? {}) as Record<string, unknown>)
                  .perOrderRate,
              )
            : null;
        await this.audit.record({
          actorId:
            identity && 'actor' in identity ? identity.actor?.id : undefined,
          tenantId: purchase?.tenantId,
          action: 'billing.purchase.applied',
          entity: 'TenantPurchase',
          entityId: applied.id,
          after: {
            invoiceId,
            type: applied.type,
            feeKey: purchase?.feeKey,
            ...(rateText === null
              ? {}
              : { perOrderRate: Number(rateText) }),
          },
        });
      }
      return applied;
    }
    const purchase = await tx.tenantPurchase.findUnique({
      where: { invoiceId },
    });
    if (!purchase) return null;
    if (purchase.status !== 'PENDING' && purchase.status !== 'PAID') {
      return null;
    }
    const claimed = await tx.tenantPurchase.updateMany({
      where: { id: purchase.id, status: { in: ['PENDING', 'PAID'] } },
      data: { status: 'APPLIED', appliedAt: now },
    });
    if (claimed.count === 0) return null;

    const effect = (purchase.effect ?? {}) as {
      limits?: Record<string, unknown>;
      perOrderRate?: unknown;
      features?: unknown;
    };
    const note = `one-time purchase ${purchase.feeKey}`;

    if (purchase.type === 'LIMIT_INCREASE' && purchase.subscriptionId) {
      const subscription = await tx.subscription.findUnique({
        where: { id: purchase.subscriptionId },
        include: { planVersion: true },
      });
      const planLimits = (subscription?.planVersion?.limits ?? {}) as Record<
        string,
        unknown
      >;
      const limits = effect.limits ?? {};
      for (const [key, deltaRaw] of Object.entries(limits)) {
        const delta =
          typeof deltaRaw === 'number' && Number.isInteger(deltaRaw)
            ? deltaRaw
            : 0;
        if (delta <= 0) continue;
        const existing = await tx.tenantLimitOverride.findUnique({
          where: {
            tenantId_key: { tenantId: purchase.tenantId, key },
          },
        });
        const planValue = planLimits[key];
        const effective =
          existing !== null
            ? existing.value
            : typeof planValue === 'number' && Number.isFinite(planValue)
              ? Math.floor(planValue)
              : null;
        if (effective === null) {
          this.logger.warn(
            `Purchase ${purchase.id}: limit "${key}" is unlimited on the plan; skipping the +${delta} increase`,
          );
          continue;
        }
        await tx.tenantLimitOverride.upsert({
          where: { tenantId_key: { tenantId: purchase.tenantId, key } },
          create: {
            tenantId: purchase.tenantId,
            key,
            value: effective + delta,
            note,
          },
          update: { value: effective + delta, note },
        });
      }
    }

    if (purchase.type === 'RATE_TIER') {
      const rate =
        typeof effect.perOrderRate === 'number' ? effect.perOrderRate : null;
      if (rate !== null && rate >= 0) {
        await tx.tenantPricingOverride.upsert({
          where: {
            tenantId_key: {
              tenantId: purchase.tenantId,
              key: 'per_order_rate',
            },
          },
          create: {
            tenantId: purchase.tenantId,
            key: 'per_order_rate',
            value: rate,
            note,
          },
          update: { value: rate, note },
        });
      }
    }

    if (purchase.type === 'FEATURE_UNLOCK' && purchase.subscriptionId) {
      const features = Array.isArray(effect.features)
        ? effect.features.filter(
            (feature): feature is string => typeof feature === 'string',
          )
        : [];
      if (features.length > 0) {
        const subscription = await tx.subscription.findUnique({
          where: { id: purchase.subscriptionId },
        });
        const snapshot = (subscription?.entitlementsSnapshot ?? {}) as {
          features?: unknown;
        };
        const current = Array.isArray(snapshot.features)
          ? snapshot.features.filter(
              (feature): feature is string => typeof feature === 'string',
            )
          : [];
        const merged = [...new Set([...current, ...features])];
        await tx.subscription.update({
          where: { id: purchase.subscriptionId },
          data: {
            entitlementsSnapshot: {
              ...(subscription?.entitlementsSnapshot as Record<
                string,
                unknown
              >),
              features: merged,
              changedAt: now.toISOString(),
            } as any,
          },
        });
      }
    }

    return { id: purchase.id, type: purchase.type };
  }

  async rejectProof(id: string, reason: string, actorId?: string, actor?: BillingActor) {
    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3) {
      throw new BadRequestException('A rejection reason is required');
    }
    if (billingWritesEnabled(this.readDeps())) {
      // Packet56-E whole-op: proof FOR UPDATE, exact amountText
      // from the locked row shared by row and D1 audit in one tx
      // (fail-closed); no transactionId/senderNumber selected.
      // Prisma leg below unchanged.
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
    const proof = await this.prisma.paymentProof.findUnique({
      where: { id },
      include: {
        invoice: { select: { id: true, number: true } },
        tenant: { select: { id: true, name: true, ownerEmail: true } },
      },
    });
    if (!proof) throw new NotFoundException('Payment proof not found');

    const reviewedAt = new Date();
    const result = await this.prisma.paymentProof.updateMany({
      where: { id, status: 'PENDING' },
      data: {
        status: 'REJECTED',
        reviewedBy: actorId ?? null,
        reviewedAt,
        rejectionReason: cleanReason,
      },
    });
    if (result.count === 0) {
      throw new ConflictException('This payment proof was already reviewed');
    }

    await this.audit.record({
      actorId,
      tenantId: proof.tenantId,
      action: 'billing.proof.reject',
      entity: 'PaymentProof',
      entityId: proof.id,
      after: { reason: cleanReason },
    });
    try {
      await this.mail.sendPaymentRejected({
        to: proof.tenant.ownerEmail,
        tenantName: proof.tenant.name,
        invoiceNumber: proof.invoice.number,
        reason: cleanReason,
      });
    } catch (error) {
      this.logger.warn(
        `Payment-rejected email failed for ${proof.invoice.number}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { proofId: proof.id, status: 'REJECTED' };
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

    if (billingReadsEnabled(this.readDeps())) {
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
    const [data, total] = await this.prisma.$transaction([
      this.prisma.invoice.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: page.skip,
        take: page.take,
        include: {
          tenant: { select: { id: true, name: true, slug: true } },
          payments: { select: { amount: true } },
          _count: { select: { lines: true, proofs: true } },
        },
      }),
      this.prisma.invoice.count({ where }),
    ]);

    return {
      data: data.map((invoice) => {
        const paidAmount = invoice.payments.reduce(
          (sum, payment) => sum + Number(payment.amount),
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
    if (billingReadsEnabled(this.readDeps())) {
      const invoice = await withBillingRead(
        this.readDeps(),
        actor,
        'invoiceDetail',
        (tx) => invoiceDetailRows(tx, id),
      );
      if (!invoice) throw new NotFoundException('Invoice not found');
      const balance = this.invoiceService.balanceOf(invoice as any);
      // BillingRow is Record<string, any>; cast keeps invoiceDetail's
      // inferred return the Prisma shape for breakdown/pdf callers.
      return { ...invoice, ...balance } as any;
    }
    const invoice = await this.prisma.invoice.findUnique({
      where: { id },
      include: {
        tenant: {
          select: { id: true, name: true, slug: true, ownerEmail: true },
        },
        lines: true,
        payments: { include: { method: true }, orderBy: { receivedAt: 'desc' } },
        proofs: { include: { method: true }, orderBy: { createdAt: 'desc' } },
        creditNotes: { orderBy: { createdAt: 'desc' } },
        purchase: {
          select: {
            id: true,
            feeKey: true,
            label: true,
            type: true,
            status: true,
            appliedAt: true,
          },
        },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    const balance = this.invoiceService.balanceOf(invoice);
    return { ...invoice, ...balance };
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
    if (billingMoneyEnabled(this.readDeps())) {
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
    // One transaction: invoice creation (open credit auto-applies and
    // a zero-total / fully credit-covered invoice settles PAID at
    // creation) plus the paid-invoice effects, so such an invoice
    // extends/reactivates exactly like a proof-paid one instead of
    // stranding the tenant paid-but-not-activated. The audit row is
    // written after commit (InvoiceService skips its own audit when a
    // caller transaction is supplied).
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: dto.tenantId },
      select: { id: true, slug: true, status: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    const now = new Date();
    const { invoice, effects } = await this.prisma.$transaction(
      async (tx) => {
        const invoice: any = await this.invoiceService.createInvoice(
          {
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
          },
          actorId,
          tx as never,
        );
        const effects =
          invoice.status === 'PAID'
            ? await this.applyPaidInvoiceEffects(
                tx,
                {
                  id: invoice.id,
                  number: invoice.number,
                  kind: invoice.kind,
                  subscriptionId: invoice.subscriptionId ?? null,
                  periodStart: invoice.periodStart ?? null,
                  periodEnd: invoice.periodEnd ?? null,
                },
                tenant,
                now,
                true,
              )
            : null;
        return { invoice, effects };
      },
    );
    await this.audit.record({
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
        zeroTotalActivated: !!effects?.extended,
        reactivated: effects?.reactivated ?? false,
      },
    });
    if (invoice.status === 'PAID') {
      const pushed = await this.refresh.pushRefresh(tenant.slug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${tenant.slug}: ${pushed.error}`,
        );
      }
      await this.rewarmIfReactivated(
        tenant.slug,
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
    if (billingWritesEnabled(this.readDeps())) {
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
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: dto.invoiceId },
      select: { id: true, tenantId: true, status: true, number: true },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (invoice.tenantId !== tenantId) {
      throw new BadRequestException('The invoice does not belong to this tenant');
    }
    if (invoice.status !== 'OPEN') {
      throw new ConflictException(
        `This invoice is ${invoice.status} and cannot take a payment proof`,
      );
    }
    const method = await this.prisma.paymentMethod.findUnique({
      where: { id: dto.methodId },
      select: { id: true, isActive: true, name: true, visibility: true },
    });
    if (!method) throw new NotFoundException('Payment method not found');
    if (!method.isActive) {
      throw new BadRequestException('This payment method is not active');
    }
    // ADMIN_ONLY methods are console-only: a tenant naming one (the id
    // is never listed to them) must not be able to pay through it.
    if (method.visibility === 'ADMIN_ONLY') {
      throw new BadRequestException('This payment method is not available');
    }
    const existing = await this.prisma.paymentProof.findFirst({
      where: {
        methodId: dto.methodId,
        transactionId: dto.transactionId.trim(),
        status: { in: ['PENDING', 'APPROVED'] },
      },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(
        'This transaction id was already submitted for this payment method',
      );
    }

    const proof = await this.prisma.paymentProof.create({
      data: {
        invoiceId: invoice.id,
        tenantId,
        methodId: dto.methodId,
        amount: dto.amount,
        transactionId: dto.transactionId.trim(),
        senderNumber: dto.senderNumber ?? null,
        note: dto.note ?? null,
        status: 'PENDING',
      },
      include: { method: { select: { id: true, name: true, type: true } } },
    });

    await this.audit.record({
      tenantId,
      action: 'billing.proof.submit',
      entity: 'PaymentProof',
      entityId: proof.id,
      after: {
        invoiceId: invoice.id,
        invoiceNumber: invoice.number,
        amount: String(dto.amount),
        transactionId: dto.transactionId.trim(),
      },
    });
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

    if (!query.search?.trim() && billingReadsEnabled(this.readDeps())) {
      const { data, total } = await withBillingRead(
        this.readDeps(),
        actor,
        'payments',
        (tx) =>
          listPayments(tx, {
            tenantId: query.tenantId,
            skip: page.skip,
            take: page.take,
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
    const [data, total] = await this.prisma.$transaction([
      this.prisma.payment.findMany({
        where,
        orderBy: { receivedAt: 'desc' },
        skip: page.skip,
        take: page.take,
        include: {
          tenant: { select: { id: true, name: true, slug: true } },
          invoice: { select: { id: true, number: true } },
          method: { select: { id: true, type: true, name: true } },
          proof: { select: { id: true, transactionId: true } },
        },
      }),
      this.prisma.payment.count({ where }),
    ]);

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
    if (billingReadsEnabled(this.readDeps())) {
      return withBillingRead(this.readDeps(), actor, 'methods', (tx) =>
        listPaymentMethods(tx),
      );
    }
    return this.prisma.paymentMethod.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
  }

  async createMethod(dto: CreatePaymentMethodDto, actorId?: string, actor?: BillingActor) {
    if (billingWritesEnabled(this.readDeps())) {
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
    const method = await this.prisma.paymentMethod.create({
      data: {
        type: dto.type as any,
        name: dto.name.trim(),
        accountName: dto.accountName?.trim() || null,
        accountNumber: dto.accountNumber?.trim() || null,
        instructions: dto.instructions?.trim() || null,
        qrMediaUrl: dto.qrMediaUrl?.trim() || null,
        isActive: dto.isActive ?? true,
        visibility: (dto.visibility as any) ?? 'PUBLIC',
        sortOrder: dto.sortOrder ?? 0,
      },
    });
    await this.audit.record({
      actorId,
      action: 'billing.method.create',
      entity: 'PaymentMethod',
      entityId: method.id,
      after: method as any,
    });
    return method;
  }

  async updateMethod(
    id: string,
    dto: UpdatePaymentMethodDto,
    actorId?: string,
    actor?: BillingActor,
  ) {
    if (billingWritesEnabled(this.readDeps())) {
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
    const before = await this.prisma.paymentMethod.findUnique({
      where: { id },
    });
    if (!before) throw new NotFoundException('Payment method not found');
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
    const method = await this.prisma.paymentMethod.update({
      where: { id },
      data,
    });
    await this.audit.record({
      actorId,
      action: 'billing.method.update',
      entity: 'PaymentMethod',
      entityId: method.id,
      before: before as any,
      after: method as any,
    });
    return method;
  }

  async deleteMethod(id: string, actorId?: string, actor?: BillingActor) {
    if (billingWritesEnabled(this.readDeps())) {
      // Packet55-E whole-op: method FOR UPDATE, proof/payment/
      // deposit reference counts, narrowed locked snapshot (no
      // accountNumber) + exact counts in the D1 audit in one tx
      // (fail-closed). Prisma leg below unchanged.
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
    const before = await this.prisma.paymentMethod.findUnique({
      where: { id },
    });
    if (!before) throw new NotFoundException('Payment method not found');
    const [proofCount, paymentCount] = await Promise.all([
      this.prisma.paymentProof.count({ where: { methodId: id } }),
      this.prisma.payment.count({ where: { methodId: id } }),
    ]);
    if (proofCount > 0 || paymentCount > 0) {
      throw new ConflictException(
        'Payment method is referenced by payment proofs or payments; deactivate it instead of deleting',
      );
    }
    await this.prisma.paymentMethod.delete({ where: { id } });
    await this.audit.record({
      actorId,
      action: 'billing.method.delete',
      entity: 'PaymentMethod',
      entityId: id,
      before: before as any,
    });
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

    if (!query.search?.trim() && billingReadsEnabled(this.readDeps())) {
      const { data, total } = await withBillingRead(
        this.readDeps(),
        actor,
        'subscriptions',
        (tx) =>
          listSubscriptions(tx, {
            status: where.status,
            skip: page.skip,
            take: page.take,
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
    const [data, total] = await this.prisma.$transaction([
      this.prisma.subscription.findMany({
        where,
        orderBy: { currentPeriodEnd: 'asc' },
        skip: page.skip,
        take: page.take,
        include: {
          tenant: { select: { id: true, name: true, slug: true } },
          planVersion: {
            include: { plan: { select: { id: true, name: true, slug: true } } },
          },
          addOns: { include: { addOn: true } },
        },
      }),
      this.prisma.subscription.count({ where }),
    ]);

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

    if (!query.search?.trim() && billingReadsEnabled(this.readDeps())) {
      const { data, total } = await withBillingRead(
        this.readDeps(),
        actor,
        'creditNotes',
        (tx) =>
          listCreditNotes(tx, {
            tenantId: query.tenantId,
            skip: page.skip,
            take: page.take,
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
    const [data, total] = await this.prisma.$transaction([
      this.prisma.creditNote.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: page.skip,
        take: page.take,
        include: {
          tenant: { select: { id: true, name: true, slug: true } },
          appliedInvoice: { select: { id: true, number: true } },
        },
      }),
      this.prisma.creditNote.count({ where }),
    ]);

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
    if (billingMoneyEnabled(this.readDeps())) {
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
      // Packet64-E whole-op: invoice FOR UPDATE narrowed cols,
      // exact amountText row=audit + currency in one tx
      // (fail-closed). Prisma leg below unchanged.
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
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: dto.tenantId },
      select: { id: true, name: true, slug: true, status: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');

    if (dto.appliedInvoiceId) {
      const invoice = await this.prisma.invoice.findUnique({
        where: { id: dto.appliedInvoiceId },
        select: {
          id: true,
          tenantId: true,
          number: true,
          status: true,
          kind: true,
          subscriptionId: true,
          periodStart: true,
          periodEnd: true,
        },
      });
      if (!invoice) throw new NotFoundException('Invoice not found');
      if (invoice.tenantId !== dto.tenantId) {
        throw new BadRequestException(
          'The invoice does not belong to this tenant',
        );
      }
    }

    let purchaseApplied: { id: string; type: string } | null = null;
    let creditEffects: Awaited<
      ReturnType<BillingService['applyPaidInvoiceEffects']>
    > | null = null;
    const appliedInvoice = dto.appliedInvoiceId
      ? await this.prisma.invoice.findUnique({
          where: { id: dto.appliedInvoiceId },
          select: {
            id: true,
            number: true,
            status: true,
            kind: true,
            subscriptionId: true,
            periodStart: true,
            periodEnd: true,
          },
        })
      : null;
    const note = await this.prisma.$transaction(async (tx) => {
      const created = await tx.creditNote.create({
        data: {
          tenantId: dto.tenantId,
          amount: dto.amount,
          currency: (dto.currency || 'BDT').toUpperCase(),
          reason: dto.reason.trim(),
          appliedInvoiceId: dto.appliedInvoiceId ?? null,
        },
        include: {
          tenant: { select: { id: true, name: true, slug: true } },
          appliedInvoice: { select: { id: true, number: true } },
        },
      });
      // A credit note applied to an invoice reduces what the tenant
      // owes: settle the invoice so a fully-covered invoice becomes
      // PAID, and run the full paid-invoice effects in this same
      // transaction (zero-total rule: a credit-covered subscription
      // invoice extends/reactivates like a proof-paid one — no proof
      // will ever arrive for it). transitioned only when the invoice
      // was OPEN before this note, so the extension cannot run twice.
      if (dto.appliedInvoiceId && appliedInvoice) {
        const settled = await this.invoiceService.settleInvoice(
          tx,
          dto.appliedInvoiceId,
          new Date(),
        );
        if (settled.status === 'PAID') {
          creditEffects = await this.applyPaidInvoiceEffects(
            tx,
            appliedInvoice,
            tenant,
            new Date(),
            appliedInvoice.status === 'OPEN',
          );
          purchaseApplied = creditEffects.purchaseApplied;
        }
      }
      return created;
    });

    // TS narrows the closure-assigned let to null; re-read it typed.
    const settledEffects = creditEffects as Awaited<
      ReturnType<BillingService['applyPaidInvoiceEffects']>
    > | null;
    await this.audit.record({
      actorId,
      tenantId: dto.tenantId,
      action: 'billing.credit_note.create',
      entity: 'CreditNote',
      entityId: note.id,
      after: {
        amount: String(dto.amount),
        appliedInvoiceId: dto.appliedInvoiceId ?? null,
        purchaseApplied,
        zeroTotalActivated: !!settledEffects?.extended,
        reactivated: settledEffects?.reactivated ?? false,
      },
    });
    if (purchaseApplied || settledEffects?.extended) {
      const pushed = await this.refresh.pushRefresh(note.tenant.slug);
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed for ${note.tenant.slug}: ${pushed.error}`,
        );
      }
      await this.rewarmIfReactivated(
        note.tenant.slug,
        settledEffects?.reactivated ?? false,
      );
    }
    return note;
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

    if (!query.search?.trim() && billingReadsEnabled(this.readDeps())) {
      const { data, total } = await withBillingRead(
        this.readDeps(),
        actor,
        'coupons',
        (tx) =>
          listCoupons(tx, {
            active: where.isActive,
            skip: page.skip,
            take: page.take,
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
    const [data, total] = await this.prisma.$transaction([
      this.prisma.coupon.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: page.skip,
        take: page.take,
        include: { _count: { select: { redemptions: true } } },
      }),
      this.prisma.coupon.count({ where }),
    ]);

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
    if (billingWritesEnabled(this.readDeps())) {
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
    try {
      const coupon = await this.prisma.coupon.create({
        data: {
          code,
          type: dto.type,
          value: dto.value,
          duration: dto.duration,
          durationMonths:
            dto.duration === 'MONTHS' ? dto.durationMonths : null,
          planIds: dto.planIds ?? [],
          maxRedemptions: dto.maxRedemptions ?? null,
          expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
          isActive: dto.isActive ?? true,
        },
      });
      await this.audit.record({
        actorId,
        action: 'billing.coupon.create',
        entity: 'Coupon',
        entityId: coupon.id,
        after: { code, type: dto.type, value: dto.value },
      });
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
    if (billingWritesEnabled(this.readDeps())) {
      const data: any = {};
      if (dto.isActive !== undefined) data.isActive = dto.isActive;
      if (dto.maxRedemptions !== undefined) {
        data.maxRedemptions = dto.maxRedemptions;
      }
      if (dto.expiresAt !== undefined) data.expiresAt = new Date(dto.expiresAt);
      // Packet54-E whole-op: coupon FOR UPDATE vs redemption,
      // exact valueText + locked before/stored after in the D1
      // audit in one tx (fail-closed). Prisma leg below unchanged.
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
    const coupon = await this.prisma.coupon.findUnique({ where: { id } });
    if (!coupon) throw new NotFoundException('Coupon not found');
    if (
      dto.maxRedemptions !== undefined &&
      dto.maxRedemptions < coupon.redeemedCount
    ) {
      throw new BadRequestException(
        'maxRedemptions cannot be below the redeemed count',
      );
    }

    const data: any = {};
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.maxRedemptions !== undefined) {
      data.maxRedemptions = dto.maxRedemptions;
    }
    if (dto.expiresAt !== undefined) data.expiresAt = new Date(dto.expiresAt);

    const updated = await this.prisma.coupon.update({ where: { id }, data });
    await this.audit.record({
      actorId,
      action: 'billing.coupon.update',
      entity: 'Coupon',
      entityId: id,
      before: {
        isActive: coupon.isActive,
        maxRedemptions: coupon.maxRedemptions,
        expiresAt: coupon.expiresAt,
      },
      after: data,
    });
    return updated;
  }

  async summary(actor?: BillingActor) {
    const now = new Date();
    if (billingReadsEnabled(this.readDeps())) {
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
    const [pendingProofs, openInvoices, overdueInvoices, collected] =
      await Promise.all([
        this.prisma.paymentProof.count({ where: { status: 'PENDING' } }),
        this.prisma.invoice.count({ where: { status: 'OPEN' } }),
        this.prisma.invoice.count({
          where: { status: 'OPEN', dueAt: { lt: now } },
        }),
        this.prisma.payment.groupBy({
          by: ['currency'],
          _sum: { amount: true },
        }),
      ]);

    return {
      pendingProofs,
      openInvoices,
      overdueInvoices,
      collectedAmount: collected.reduce(
        (sum, row) => sum + Number(row._sum.amount ?? 0),
        0,
      ),
      // Null when payments span currencies — never label a mixed sum BDT.
      collectedCurrency:
        collected.length === 1 ? collected[0].currency : null,
    };
  }
}
