import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { PlatformMailService } from '../common/platform-mail.service';
import { TRIAL_PLAN_SLUG } from '../provisioning/provisioning.service';
import { addInterval } from '../billing/billing-dates';
import { BillingModeService } from '../billing/billing-mode.service';
import { InvoiceService } from '../billing/invoice.service';
import { OffersService } from '../billing/offers.service';
import { QuotesService } from '../billing/quotes.service';
import { EmailBalanceService } from '../email-balance/email-balance.service';
import { SmsBalanceService } from '../sms-balance/sms-balance.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_PURPOSE_SYSTEM_JOBS,
  PlatformDatabaseService,
} from '../database';
import {
  NoDepositApplyError,
  applyPaidDepositRow,
  billingMoneyEnabled,
  recordRedemptionRow,
  runBillingMoney,
  type MissingGrantApply,
} from '../billing/billing.money.drizzle';
import {
  ceilingSubscriptions,
  cancelDueSubscriptions,
  existingFixedInvoice,
  existingMeteredInvoice,
  existingTrialInvoice,
  expiredTrialSubscriptions,
  filedCouponCode,
  heldLimitSubscription,
  jobsReadsEnabled,
  meteredAddOnCount,
  midCycleCredit,
  openInvoicesForReminders,
  operatorEmails,
  reminderExists,
  renewalSubscriptions,
  runJobsRead,
  staleSuspendedTenants,
  tenantsPastGrace,
  trialEndingSubscriptions,
  type JobsDeps,
} from './jobs.reads.drizzle';
import {
  ReminderAlreadyClaimedError,
  applyPendingPlan,
  applySubscriptionTenantTransition,
  claimReminder,
  jobsSweepsEnabled,
  rollSubscriptionPeriod,
  runJobsSweep,
  type SubscriptionSweepFields,
  type TenantSweepFields,
} from './jobs.sweeps.drizzle';
import { CeilingService } from '../pricing/ceiling.service';
import { MarginService } from '../pricing/margin.service';
import { MaxHeldService } from '../pricing/max-held.service';
import {
  calendarMeterWindow,
  hasCalendarMeter,
  parsePricingDocument,
  renewalLeadDays,
} from '../pricing/pricing-document';
import { PricingEngine } from '../pricing/pricing-engine';
import { PricingService } from '../pricing/pricing.service';
import { RetentionService } from '../retention/retention.service';
import { SettingsService } from '../settings/settings.service';
import { TenantsService } from '../tenants/tenants.service';
import { formatDhakaDate } from '../usage/usage.limits';

export const JOB_NAMES = [
  'trial-expiry',
  'renewal-invoices',
  'reminders',
  'grace-suspend',
  'cancel-at-period-end',
  'email-balance-expiry',
  'email-balance-reconcile',
  'sms-balance-expiry',
  'sms-balance-reconcile',
  // 2C enforcement jobs: held-limit snapshots feed priced-limit fees
  // (R-5) and the margin dashboard; the ceiling check enforces the
  // financial ceilings (E4); margin-summary + margin-alerts deliver
  // D1/D2 on a schedule (the daily summary + immediate CRITICAL
  // alerts); quote-expiry closes stale SENT quotes.
  'held-limit-snapshots',
  'ceiling-check',
  'margin-summary',
  'margin-alerts',
  'quote-expiry',
  // Slice 3: platform-owned media (console media library) older than
  // the console-configured retention in months is deleted. Tenant
  // inbox media is expired by the tenant backend's own job, which
  // resolves each tenant's retention through the internal endpoint.
  'media-retention',
] as const;

export type JobName = (typeof JOB_NAMES)[number];

export interface JobResult {
  job: JobName;
  ranAt: string;
  /** Human-readable counts, e.g. { trialsExpired: 2, invoicesCreated: 2 }. */
  counts: Record<string, number>;
  errors: string[];
}

interface LastRun {
  lastRunAt: string;
  lastResult: JobResult | null;
  lastError: string | null;
}

const DAY_MS = 86_400_000;
const DEFAULT_INTERVAL_MS = 3_600_000; // 1 hour
/**
 * Renewal notice (E2/E3): the tenant is reminded 30 days before a
 * subscription period ends, and open invoices surface as due-soon
 * inside the same 30-day window. Was 3 days — too late for a tenant
 * to arrange a manual (proof-based) payment before renewal.
 */
export const RENEWAL_NOTICE_DAYS = 30;
const TRIAL_ENDING_NOTICE_DAYS = 3;
const DEFAULT_CANCEL_AFTER_DAYS = 30;
/**
 * Max rows a single job scan processes per tick. Every scan is bounded by
 * this (with an orderBy on the date column so the oldest-due rows go
 * first); when a scan hits the cap it logs a warning and the next hourly
 * tick picks up the rest — all jobs are idempotent, so a partial tick is
 * safe. Without the cap a large tenant base turns each hourly tick into
 * an unbounded memory load.
 */
export const BILLING_JOB_BATCH_SIZE = 500;

/**
 * Billing lifecycle jobs. No external scheduler: a setInterval runner ticks
 * through all five jobs (single platform-api instance). Every job is
 * idempotent — it only acts on rows in the expected state, so a double run
 * (or a manual re-run) is a no-op. Operators can also trigger each job
 * individually via POST /jobs/:name/run.
 *
 * State machine driven here:
 *   TRIAL --trial ends--> PAST_DUE (grace) --grace ends--> SUSPENDED
 *   --30d--> CANCELLED
 *   ACTIVE --period ends unpaid--> PAST_DUE (grace) --grace ends--> SUSPENDED
 *   A paid invoice (approve) moves PAST_DUE/SUSPENDED back to ACTIVE.
 *   Trial-plan trials end WITHOUT an invoice (trial-end design
 *   2026-11-22): the tenant has not chosen a plan or confirmed any
 *   add-on, so there is nothing to bill — they convert from the
 *   subscription hub instead (grace_then_suspend by default, or
 *   suspend_immediately per the trial-end policy setting).
 */
@Injectable()
export class BillingJobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BillingJobsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly lastRuns = new Map<JobName, LastRun>();
  /** Dhaka date (YYYY-MM-DD) the margin summary last ran — once a day. */
  private lastMarginSummaryDate: string | null = null;

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    private readonly invoices: InvoiceService,
    private readonly tenants: TenantsService,
    private readonly mail: PlatformMailService,
    private readonly settings: SettingsService,
    private readonly pricing: PricingService,
    private readonly emailBalance: EmailBalanceService,
    private readonly smsBalance: SmsBalanceService,
    private readonly maxHeld: MaxHeldService,
    private readonly ceilings: CeilingService,
    private readonly margins: MarginService,
    private readonly quotes: QuotesService,
    // @Optional: older specs construct this service without retention;
    // the media-retention job then reports itself as unavailable.
    @Optional() private readonly retention?: RetentionService,
    // @Optional: older specs construct without offers; a filed
    // plan-checkout coupon then simply does not discount the
    // trial-end invoice (BillingModule provides it in the app).
    @Optional() private readonly offers?: OffersService,
    // @Optional: older specs construct without billing mode; the
    // trusted-postpaid deposit top-up then simply does not run
    // (BillingModule provides it in the app).
    @Optional() private readonly billingMode?: BillingModeService,
    // Platform P9-A dual-path (jobs.reads + jobs.sweeps registered,
    // flags OFF = Prisma byte-identical; snapshot guards in
    // jobs.reads/jobs.sweeps fail to Prisma).
    // Optional for direct-construction specs; Nest injects via
    // JobsModule's PlatformDatabaseModule + ClosureFlagsModule.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private jobsDeps(): JobsDeps {
    return { platformDb: this.platformDb, closureFlags: this.closureFlags };
  }

  private readsEnabled(): boolean {
    return jobsReadsEnabled(this.jobsDeps());
  }

  private sweepsEnabled(): boolean {
    return jobsSweepsEnabled(this.jobsDeps());
  }

  /**
   * Packet34-D: standalone billing caller-tx legs that still ran
   * Prisma with every flag ON (renewal coupon redemption +
   * metered-roll paid-deposit apply). Both compose the packet32-D
   * PlatformTx leaves under billing.money with an already-
   * registered exact system job; registration-guarded so an
   * unregistered job keeps Prisma, never a mint throw. D1 audit
   * in-tx fail-closed (redemption: same action/fields as the
   * Prisma post-commit record, actor SYSTEM+NULL vs PLATFORM+NULL;
   * deposit: +1 audit row only when money actually applies —
   * a no-op rolls back via NoDepositApplyError, no audit).
   */
  private billingMoneyJobEnabled(job: string): boolean {
    return !!(
      billingMoneyEnabled(this.jobsDeps()) &&
      (
        PLATFORM_PURPOSE_SYSTEM_JOBS['billing.money'] as readonly string[]
      ).includes(job)
    );
  }

  private async recordRenewalRedemption(input: {
    couponId: string;
    couponCode: string;
    tenantId: string;
    invoiceId: string;
    discount: number;
    invoiceStatus?: string;
  }): Promise<void> {
    if (this.billingMoneyJobEnabled('billing-renewal-invoices')) {
      await runBillingMoney(
        this.jobsDeps(),
        { systemJob: 'billing-renewal-invoices' },
        {
          tenantId: input.tenantId,
          action: 'billing.offer.redeemed',
          entity: 'Coupon',
          entityId: input.couponId,
          after: {
            code: input.couponCode,
            invoiceId: input.invoiceId,
            discount: input.discount,
            invoiceStatus: input.invoiceStatus,
          },
        },
        (tx) =>
          recordRedemptionRow(tx, {
            couponId: input.couponId,
            tenantId: input.tenantId,
            invoiceId: input.invoiceId,
            now: new Date(),
          }),
      );
      return;
    }
    await this.prisma.$transaction(async (tx) => {
      await this.offers!.recordRedemption(
        tx,
        input.couponId,
        input.tenantId,
        input.invoiceId,
      );
    });
    await this.audit.record({
      tenantId: input.tenantId,
      action: 'billing.offer.redeemed',
      entity: 'Coupon',
      entityId: input.couponId,
      after: {
        code: input.couponCode,
        invoiceId: input.invoiceId,
        discount: input.discount,
        invoiceStatus: input.invoiceStatus,
      },
    });
  }

  private async applyPaidDepositStandalone(
    invoiceId: string,
    tenantId: string,
  ): Promise<void> {
    if (this.billingMoneyJobEnabled('billing.trusted-deposit-sweep')) {
      const missing: MissingGrantApply[] = [];
      try {
        await runBillingMoney(
          this.jobsDeps(),
          { systemJob: 'billing.trusted-deposit-sweep' },
          (r: { applied: number }) => ({
            tenantId,
            action: 'billing.trusted_postpaid.deposit_applied',
            entity: 'Invoice',
            entityId: invoiceId,
            after: { applied: r.applied },
          }),
          async (tx) => {
            const applied = await applyPaidDepositRow(tx, invoiceId, missing);
            if (applied <= 0) throw new NoDepositApplyError();
            return { applied };
          },
        );
      } catch (err) {
        if (!(err instanceof NoDepositApplyError)) throw err;
        return;
      }
      for (const item of missing) {
        this.logger.error(
          `Trusted deposit ${Number(item.amountText)} on invoice ${item.invoiceId} has no '*' grant for tenant ${item.tenantId} — flagged applied without a held increment`,
        );
      }
      return;
    }
    await this.prisma.$transaction((tx: any) =>
      this.billingMode!.applyPaidDeposit(tx, invoiceId),
    );
  }

  /** InvoiceReminder dedupe existence (jobs.reads / Prisma). */
  private async reminderSent(
    job: string,
    tenantId: string,
    kind: string,
    referenceId: string,
  ): Promise<boolean> {
    if (this.readsEnabled()) {
      return runJobsRead(this.jobsDeps(), job, (tx) =>
        reminderExists(tx, tenantId, kind, referenceId),
      );
    }
    const sent = await this.prisma.invoiceReminder.findUnique({
      where: {
        tenantId_kind_referenceId: { tenantId, kind, referenceId },
      },
    });
    return sent !== null;
  }

  /**
   * InvoiceReminder once-only claim after the mail went out.
   * SQL: ON CONFLICT DO NOTHING in one sweep tx + D1 audit;
   * already-claimed rolls back (no audit) and returns false.
   * Prisma: create (P2002 propagates, as before) returns true.
   */
  private async claimReminderRow(
    job: string,
    tenantId: string,
    kind: string,
    referenceId: string,
  ): Promise<boolean> {
    if (this.sweepsEnabled()) {
      try {
        return await runJobsSweep(
          this.jobsDeps(),
          job,
          {
            tenantId,
            action: 'billing.job.reminder',
            entity: 'InvoiceReminder',
            entityId: null,
            after: { kind, referenceId },
          },
          async (tx) => {
            const claimed = await claimReminder(tx, {
              tenantId,
              kind,
              referenceId,
              now: new Date(),
            });
            if (!claimed) throw new ReminderAlreadyClaimedError();
            return true;
          },
        );
      } catch (error) {
        if (error instanceof ReminderAlreadyClaimedError) return false;
        throw error;
      }
    }
    await this.prisma.invoiceReminder.create({
      data: { tenantId, kind, referenceId },
    });
    return true;
  }

  /**
   * Subscription+tenant transition pair. SQL: one sweep tx +
   * D1 audit in-tx (audit descriptor required — sites Prisma
   * left unaudited gain one SYSTEM row at flip). Prisma:
   * $transaction pair + post-commit audit.record when `audit`
   * is set and `prismaAudit` is not false, byte-identical.
   */
  private async transition(input: {
    job: string;
    subscriptionId: string;
    tenantId: string;
    subscription: SubscriptionSweepFields;
    tenant: TenantSweepFields;
    audit: {
      action: string;
      entity?: string;
      entityId?: string;
      before?: Record<string, unknown>;
      after?: Record<string, unknown>;
    };
    prismaAudit?: boolean;
  }): Promise<void> {
    if (this.sweepsEnabled()) {
      await runJobsSweep(
        this.jobsDeps(),
        input.job,
        {
          tenantId: input.tenantId,
          action: input.audit.action,
          entity: input.audit.entity ?? 'Subscription',
          entityId: input.audit.entityId ?? input.subscriptionId,
          before: input.audit.before,
          after: input.audit.after,
        },
        (tx) =>
          applySubscriptionTenantTransition(tx, {
            subscriptionId: input.subscriptionId,
            tenantId: input.tenantId,
            subscription: input.subscription,
            tenant: input.tenant,
            now: new Date(),
          }),
      );
      return;
    }
    await this.prisma.$transaction([
      this.prisma.subscription.update({
        where: { id: input.subscriptionId },
        data: input.subscription as never,
      }),
      this.prisma.tenant.update({
        where: { id: input.tenantId },
        data: input.tenant as never,
      }),
    ]);
    if (input.prismaAudit !== false) {
      await this.audit.record({
        tenantId: input.tenantId,
        action: input.audit.action,
        entity: input.audit.entity ?? 'Subscription',
        entityId: input.audit.entityId ?? input.subscriptionId,
        before: input.audit.before,
        after: input.audit.after,
      });
    }
  }

  /** Period roll, no invoice (free / zero-bill). See sweeps header. */
  private async rollPeriod(input: {
    job: string;
    subscriptionId: string;
    tenantId: string;
    currentPeriodStart: Date;
    currentPeriodEnd: Date;
    decrementFreePeriods?: boolean;
    reason: string;
  }): Promise<void> {
    if (this.sweepsEnabled()) {
      await runJobsSweep(
        this.jobsDeps(),
        input.job,
        {
          tenantId: input.tenantId,
          action: 'billing.job.period-rolled',
          entity: 'Subscription',
          entityId: input.subscriptionId,
          after: {
            reason: input.reason,
            currentPeriodStart: input.currentPeriodStart.toISOString(),
            currentPeriodEnd: input.currentPeriodEnd.toISOString(),
            decrementFreePeriods: input.decrementFreePeriods ?? false,
          },
        },
        (tx) =>
          rollSubscriptionPeriod(tx, {
            subscriptionId: input.subscriptionId,
            currentPeriodStart: input.currentPeriodStart,
            currentPeriodEnd: input.currentPeriodEnd,
            decrementFreePeriods: input.decrementFreePeriods,
            now: new Date(),
          }),
      );
      return;
    }
    await this.prisma.subscription.update({
      where: { id: input.subscriptionId },
      data: {
        currentPeriodStart: input.currentPeriodStart,
        currentPeriodEnd: input.currentPeriodEnd,
        ...(input.decrementFreePeriods
          ? { freePeriodsRemaining: { decrement: 1 } }
          : {}),
      },
    });
  }

  onModuleInit() {
    if (process.env.BILLING_JOBS_ENABLED === 'false') {
      this.logger.log('Billing jobs disabled (BILLING_JOBS_ENABLED=false)');
      return;
    }
    const interval = Number(process.env.BILLING_JOBS_INTERVAL_MS) || DEFAULT_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.runAll().catch((error) => {
        this.logger.error(
          `Billing jobs tick failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, interval);
    this.timer.unref?.();
    this.logger.log(`Billing jobs scheduled every ${interval}ms`);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  status(): { jobs: { name: JobName; lastRunAt: string | null; lastResult: JobResult | null; lastError: string | null }[] } {
    return {
      jobs: JOB_NAMES.map((name) => ({
        name,
        lastRunAt: this.lastRuns.get(name)?.lastRunAt ?? null,
        lastResult: this.lastRuns.get(name)?.lastResult ?? null,
        lastError: this.lastRuns.get(name)?.lastError ?? null,
      })),
    };
  }

  async runJob(name: JobName): Promise<JobResult> {
    const started = new Date();
    const result: JobResult = { job: name, ranAt: started.toISOString(), counts: {}, errors: [] };
    try {
      switch (name) {
        case 'trial-expiry':
          await this.trialExpiry(result);
          break;
        case 'renewal-invoices':
          await this.renewalInvoices(result);
          break;
        case 'reminders':
          await this.reminders(result);
          break;
        case 'grace-suspend':
          await this.graceSuspend(result);
          break;
        case 'cancel-at-period-end':
          await this.cancelAtPeriodEnd(result);
          break;
        case 'email-balance-expiry':
          await this.emailBalanceExpiry(result);
          break;
        case 'email-balance-reconcile':
          await this.emailBalanceReconcile(result);
          break;
        case 'sms-balance-expiry':
          await this.smsBalanceExpiry(result);
          break;
        case 'sms-balance-reconcile':
          await this.smsBalanceReconcile(result);
          break;
        case 'held-limit-snapshots':
          await this.heldLimitSnapshots(result);
          break;
        case 'ceiling-check':
          await this.ceilingCheck(result);
          break;
        case 'margin-summary':
          await this.marginSummary(result);
          break;
        case 'margin-alerts':
          await this.marginAlerts(result);
          break;
        case 'quote-expiry':
          await this.quoteExpiry(result);
          break;
        case 'media-retention':
          await this.mediaRetention(result);
          break;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push(message);
      this.logger.error(`Billing job ${name} failed: ${message}`);
    }
    this.lastRuns.set(name, {
      lastRunAt: started.toISOString(),
      lastResult: result,
      lastError: result.errors[0] ?? null,
    });
    return result;
  }

  async runAll(): Promise<JobResult[]> {
    if (this.running) {
      this.logger.warn('Billing jobs tick skipped: a run is already in progress');
      return [];
    }
    this.running = true;
    try {
      const results: JobResult[] = [];
      for (const name of JOB_NAMES) {
        results.push(await this.runJob(name));
      }
      return results;
    } finally {
      this.running = false;
    }
  }

  private graceDaysFor(planGraceDays?: number | null): number {
    if (typeof planGraceDays === 'number' && planGraceDays >= 0) {
      return planGraceDays;
    }
    return this.settings.getTrialDefaults().graceDays ?? 7;
  }

  private intervalLabel(
    interval: 'MONTHLY' | 'YEARLY' | 'CUSTOM' | 'ONE_TIME',
    intervalDays?: number | null,
  ): string {
    if (interval === 'ONE_TIME') return 'one-time';
    if (interval === 'YEARLY') return 'yearly';
    if (interval === 'CUSTOM') return `${intervalDays ?? 30}-day`;
    return 'monthly';
  }

  private async sendInvoiceMail(input: {
    to: string;
    tenantName: string;
    invoiceNumber: string;
    total: number;
    currency: string;
    dueAt: Date;
    periodStart?: Date | null;
    periodEnd?: Date | null;
  }): Promise<void> {
    const periodLabel =
      input.periodStart && input.periodEnd
        ? `${formatDhakaDate(input.periodStart)} to ${formatDhakaDate(input.periodEnd)}`
        : undefined;
    try {
      await this.mail.sendInvoice({ ...input, periodLabel });
    } catch (error) {
      this.logger.warn(
        `Invoice email failed for ${input.invoiceNumber}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async createRenewalInvoice(input: {
    tenant: { id: string; name: string; ownerEmail: string };
    subscriptionId: string;
    lines: Array<{ description: string; quantity: number; unitPrice: number }>;
    kind: 'SUBSCRIPTION' | 'METERED';
    /** Flat discount applied to the subtotal (E4 mid-cycle credit). */
    discount?: number;
    /** Subtotal portion never taxed (trusted deposit top-up line). */
    nonTaxableAmount?: number;
    metadata?: Record<string, unknown>;
    periodStart: Date;
    periodEnd: Date;
    dueAt: Date;
  }) {
    const invoice = await this.invoices.createInvoice({
      tenantId: input.tenant.id,
      subscriptionId: input.subscriptionId,
      lines: input.lines,
      kind: input.kind,
      discount: input.discount,
      nonTaxableAmount: input.nonTaxableAmount,
      metadata: input.metadata,
      dueAt: input.dueAt,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
    }, undefined, undefined, {
      // Packet32-D: standalone createInvoice dual-path identity;
      // registration-guarded until coordinator adds
      // 'billing-renewal-invoices' to billing.money system jobs.
      systemJob: 'billing-renewal-invoices',
    });
    await this.sendInvoiceMail({
      to: input.tenant.ownerEmail,
      tenantName: input.tenant.name,
      invoiceNumber: invoice.number,
      total: Number(invoice.total),
      currency: invoice.currency,
      dueAt: input.dueAt,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
    });
    return invoice;
  }

  /**
   * Max-held readings for a period-end metered invoice (R-5). Returns
   * undefined when the plan has no priced limits. Throws when a priced
   * limit has no snapshot — the caller records the error and retries
   * next tick; a priced-limit fee is never billed from a guessed
   * number.
   */
  private async heldLimitsForRenewal(
    subscription: { tenantId: string; currentPeriodStart: Date; currentPeriodEnd: Date },
    pricing: ReturnType<typeof parsePricingDocument>,
  ): Promise<Record<string, number> | undefined> {
    const keys = (pricing.pricedLimits ?? []).map((l) => l.limitKey);
    if (keys.length === 0) return undefined;
    const heldLimits: Record<string, number> = {};
    for (const key of keys) {
      const held = await this.maxHeld.maxHeldForBilling(
        subscription.tenantId,
        key,
        subscription.currentPeriodStart,
        subscription.currentPeriodEnd,
      );
      if (held === null) {
        // The renewal loop's catch records this; throwing skips the
        // invoice so the tenant is retried next tick.
        throw new Error(
          `No held reading for priced limit "${key}" — refusing to bill from a guessed number`,
        );
      }
      heldLimits[key] = held;
    }
    return heldLimits;
  }

  /**
   * Σ pre-tax subtotals of OPEN + PAID mid-cycle (E4) METERED invoices
   * for a period — the amount the final invoice credits. A mid-cycle
   * invoice is identified by metadata.midCycle = true (set by the
   * ceiling service); DRAFT/VOID invoices never count.
   */
  private async midCycleCreditForPeriod(
    subscriptionId: string,
    periodStart: Date,
  ): Promise<number> {
    if (this.readsEnabled()) {
      return runJobsRead(this.jobsDeps(), 'billing-renewal-invoices', (tx) =>
        midCycleCredit(tx, subscriptionId, periodStart),
      );
    }
    const midCycle = await this.prisma.invoice.findMany({
      where: {
        subscriptionId,
        kind: 'METERED',
        status: { in: ['OPEN', 'PAID'] },
        periodStart,
        metadata: { path: ['midCycle'], equals: true },
      },
      select: { subtotal: true },
    });
    return (
      Math.round(
        midCycle.reduce((sum, row) => sum + Number(row.subtotal), 0) * 100,
      ) / 100
    );
  }

  /**
   * A scan that returns exactly the batch size probably left rows behind.
   * The next hourly tick picks them up (jobs are idempotent), but the
   * operator should know the backlog is growing — a full batch every tick
   * means the cap, not the workload, is the bottleneck.
   */
  private warnIfCapped(job: string, scan: string, rows: unknown[]): void {
    if (rows.length >= BILLING_JOB_BATCH_SIZE) {
      this.logger.warn(
        `Billing job ${job}: ${scan} scan hit the ${BILLING_JOB_BATCH_SIZE}-row cap; remaining rows will be picked up on the next tick`,
      );
    }
  }

  private async trialExpiry(result: JobResult): Promise<void> {
    const now = new Date();
    const counts = {
      trialsExpired: 0,
      invoicesCreated: 0,
      trialEndingReminders: 0,
      trialExpiredReminders: 0,
      trialPlansExpired: 0,
      freePeriodsStarted: 0,
    };

    // Trial-ending reminders (3 days before expiry, once per subscription).
    const endingSoon = this.readsEnabled()
      ? await runJobsRead(this.jobsDeps(), 'billing-trial-expiry', (tx) =>
          trialEndingSubscriptions(
            tx,
            now,
            new Date(now.getTime() + TRIAL_ENDING_NOTICE_DAYS * DAY_MS),
            BILLING_JOB_BATCH_SIZE,
          ),
        )
      : await this.prisma.subscription.findMany({
          where: {
            // System tenant (console inbox) is never billed.
            tenant: { isSystem: false },
            status: 'TRIAL',
            trialEndsAt: {
              gt: now,
              lte: new Date(now.getTime() + TRIAL_ENDING_NOTICE_DAYS * DAY_MS),
            },
          },
          orderBy: { trialEndsAt: 'asc' },
          take: BILLING_JOB_BATCH_SIZE,
          include: {
            tenant: { select: { id: true, name: true, ownerEmail: true, status: true } },
            planVersion: { include: { plan: { select: { name: true } } } },
          },
        });
    this.warnIfCapped('trial-expiry', 'trial-ending reminders', endingSoon);
    for (const subscription of endingSoon) {
      if (subscription.tenant.status === 'DELETED') continue;
      const sent = await this.reminderSent(
        'billing-trial-expiry',
        subscription.tenantId,
        'TRIAL_ENDING',
        subscription.id,
      );
      if (sent) continue;
      try {
        await this.mail.sendTrialEnding({
          to: subscription.tenant.ownerEmail,
          tenantName: subscription.tenant.name,
          trialEndsAt: subscription.trialEndsAt!,
          planName: subscription.planVersion.plan.name,
        });
      } catch (error) {
        this.logger.warn(
          `Trial-ending email failed for ${subscription.tenantId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      const claimed = await this.claimReminderRow(
        'billing-trial-expiry',
        subscription.tenantId,
        'TRIAL_ENDING',
        subscription.id,
      );
      if (claimed) counts.trialEndingReminders += 1;
    }

    // Expired trials: trial-plan tenants get NO invoice (they have not
    // chosen a plan or an add-on yet — trial-end design 2026-11-22);
    // paid-plan trials get their first renewal invoice as before.
    const expired = this.readsEnabled()
      ? await runJobsRead(this.jobsDeps(), 'billing-trial-expiry', (tx) =>
          expiredTrialSubscriptions(tx, now, BILLING_JOB_BATCH_SIZE),
        )
      : await this.prisma.subscription.findMany({
          where: { status: 'TRIAL', trialEndsAt: { lte: now }, tenant: { isSystem: false } },
          orderBy: { trialEndsAt: 'asc' },
          take: BILLING_JOB_BATCH_SIZE,
          include: {
            tenant: { select: { id: true, name: true, ownerEmail: true, status: true } },
            planVersion: { include: { plan: { select: { id: true, name: true, slug: true, isFree: true } } } },
          },
        });
    this.warnIfCapped('trial-expiry', 'expired trials', expired);
    for (const subscription of expired) {
      if (subscription.tenant.status === 'DELETED') continue;
      const graceDays = this.graceDaysFor(subscription.planVersion.graceDays);
      const graceEndsAt = new Date(now.getTime() + graceDays * DAY_MS);
      try {
        // Trial is a normal free package: any free plan's trial ends
        // the same way (no invoice, grace, then choose a paid plan) —
        // not only the seeded 'trial' slug.
        if (
          subscription.planVersion.plan.slug === TRIAL_PLAN_SLUG ||
          subscription.planVersion.plan.isFree
        ) {
          await this.expireTrialPlanSubscription(subscription, {
            graceEndsAt,
            counts,
          });
          continue;
        }
        // First invoice covers the UPCOMING period: the pre-paid part
        // only (base fee + add-ons). Metering is post-paid and bills at
        // the end of that period, so it is stripped here — the trial
        // period itself is free and has no usage to bill. Priced-limit
        // fees are stripped for the same reason: they bill at period
        // end from max-held snapshots (R-5), never in a pre-paid
        // invoice for a period that has not started.
        const resolved = await this.pricing.resolveForSubscription(
          subscription.id,
          subscription.planVersion,
        );
        const periodStart = now;
        const periodEnd = addInterval(
          periodStart,
          subscription.planVersion.interval,
          subscription.planVersion.intervalDays,
        );
        const label = this.intervalLabel(
          subscription.planVersion.interval,
          subscription.planVersion.intervalDays,
        );
        const computed = PricingEngine.compute({
          pricing: {
            ...resolved.pricing,
            metering: undefined,
            pricedLimits: undefined,
          },
          sources: resolved.sources,
          addOns: resolved.addOns,
          usage: {},
          period: { start: periodStart, end: periodEnd },
          planName: subscription.planVersion.plan.name,
          intervalLabel: label,
          periodLabel: `${formatDhakaDate(periodStart)} to ${formatDhakaDate(periodEnd)}`,
        });
        if (computed.total <= 0) {
          // Free plan: no invoice, the tenant just keeps going.
          await this.transition({
            job: 'billing-trial-expiry',
            subscriptionId: subscription.id,
            tenantId: subscription.tenantId,
            subscription: {
              status: 'ACTIVE',
              trialEndsAt: null,
              currentPeriodStart: now,
              currentPeriodEnd: periodEnd,
            },
            tenant: { status: 'ACTIVE', trialEndsAt: null },
            audit: {
              action: 'billing.job.trial-expired',
              after: { freePlan: true },
            },
            prismaAudit: false,
          });
          counts.trialsExpired += 1;
          continue;
        }
        // Free months (§4.6): a trial ending on a version with freeMonths
        // rolls to ACTIVE with the counter set and no invoice. The
        // counter is normally set at provisioning; the version value is
        // the fallback (e.g. a version applied mid-trial). The roll does
        // NOT decrement — the period starting now IS the first free
        // period; the renewal job decrements at each period roll.
        const freeMonths =
          parsePricingDocument(subscription.planVersion.pricing).freeMonths ??
          0;
        const remaining = subscription.freePeriodsRemaining ?? 0;
        if (remaining > 0 || freeMonths > 0) {
          await this.transition({
            job: 'billing-trial-expiry',
            subscriptionId: subscription.id,
            tenantId: subscription.tenantId,
            subscription: {
              status: 'ACTIVE',
              trialEndsAt: null,
              currentPeriodStart: now,
              currentPeriodEnd: periodEnd,
              freePeriodsRemaining: Math.max(remaining, freeMonths),
            },
            tenant: { status: 'ACTIVE', trialEndsAt: null },
            audit: {
              action: 'billing.job.trial-expired',
              after: {
                freePeriodsRemaining: Math.max(remaining, freeMonths),
              },
            },
            prismaAudit: false,
          });
          counts.trialsExpired += 1;
          counts.freePeriodsStarted += 1;
          continue;
        }
        // Idempotency + prepaid: a prior tick may have created the
        // invoice and then failed before the status flip — reuse it
        // instead of billing the tenant twice. And when open prepaid
        // credit settles the invoice PAID at creation, no proof will
        // ever arrive to activate the subscription (approveProof is
        // the only other activator), so a PAID invoice activates here
        // instead of stranding a paid tenant in PAST_DUE/grace.
        const existingTrialInvoice = this.readsEnabled()
          ? await runJobsRead(this.jobsDeps(), 'billing-trial-expiry', (tx) =>
              existingTrialInvoice(
                tx,
                subscription.id,
                subscription.trialEndsAt ?? now,
              ),
            )
          : await this.prisma.invoice.findFirst({
              where: {
                subscriptionId: subscription.id,
                kind: 'SUBSCRIPTION',
                status: { in: ['OPEN', 'PAID'] },
                createdAt: { gte: subscription.trialEndsAt ?? now },
              },
              orderBy: { createdAt: 'asc' },
              select: { id: true, status: true, periodStart: true, periodEnd: true },
            });
        let trialInvoice: {
          id: string;
          status: string;
          periodStart: Date | null;
          periodEnd: Date | null;
        } | null = existingTrialInvoice;
        if (!trialInvoice) {
          // Plan-checkout coupon filed with the conversion request:
          // the trial switch created no invoice, so redeem it here
          // on the conversion invoice. A 100% coupon makes this a
          // zero-total PAID invoice and the PAID branch below
          // activates the subscription — no proof needed. Honoured
          // even if it expired while the trial ran (validated at
          // filing); a coupon that no longer validates at all is
          // logged and the invoice bills normally rather than
          // stranding the tenant.
          let couponDiscount = 0;
          let couponToRedeem: { id: string; code: string } | null = null;
          if (this.offers) {
            const filedCoupon = this.readsEnabled()
              ? await runJobsRead(this.jobsDeps(), 'billing-trial-expiry', (tx) =>
                  filedCouponCode(tx, subscription.tenantId),
                )
              : (
                  await this.prisma.planChangeRequest.findFirst({
                    where: {
                      tenantId: subscription.tenantId,
                      status: 'APPLIED',
                      couponCode: { not: null },
                    },
                    orderBy: { createdAt: 'desc' },
                    select: { couponCode: true },
                  })
                )?.couponCode ?? null;
            if (filedCoupon) {
              try {
                const coupon = await this.offers.validateCoupon(
                  filedCoupon,
                  subscription.tenantId,
                  subscription.planVersion.plan.id,
                  { allowExpired: true },
                );
                const subtotal = computed.lines.reduce(
                  (sum, line) => sum + line.quantity * line.unitPrice,
                  0,
                );
                couponDiscount = this.offers.discountFor(coupon, subtotal);
                couponToRedeem = { id: coupon.id, code: coupon.code };
              } catch (error) {
                this.logger.warn(
                  `Filed coupon ${filedCoupon} for tenant ${subscription.tenantId} no longer validates: ${error instanceof Error ? error.message : String(error)}`,
                );
              }
            }
          }
          const created = await this.createRenewalInvoice({
            tenant: subscription.tenant,
            subscriptionId: subscription.id,
            lines: computed.lines,
            kind: 'SUBSCRIPTION',
            discount: couponDiscount || undefined,
            metadata: {
              ...(computed.trace as unknown as Record<string, unknown>),
              ...(couponToRedeem
                ? { couponCode: couponToRedeem.code }
                : {}),
            },
            periodStart,
            periodEnd,
            dueAt: graceEndsAt,
          });
          if (couponToRedeem && this.offers) {
            await this.recordRenewalRedemption({
              couponId: couponToRedeem.id,
              couponCode: couponToRedeem.code,
              tenantId: subscription.tenantId,
              invoiceId: created.id,
              discount: couponDiscount,
              invoiceStatus: (created as { status?: string }).status,
            });
          }
          counts.invoicesCreated += 1;
          trialInvoice = {
            id: created.id,
            status: (created as { status?: string }).status ?? 'OPEN',
            periodStart,
            periodEnd,
          };
        }
        if (!trialInvoice) {
          throw new Error('Trial invoice was not created');
        }
        if (trialInvoice.status === 'PAID') {
          await this.transition({
            job: 'billing-trial-expiry',
            subscriptionId: subscription.id,
            tenantId: subscription.tenantId,
            subscription: {
              status: 'ACTIVE',
              trialEndsAt: null,
              currentPeriodStart: trialInvoice.periodStart ?? periodStart,
              currentPeriodEnd: trialInvoice.periodEnd ?? periodEnd,
            },
            tenant: { status: 'ACTIVE', trialEndsAt: null, graceEndsAt: null },
            audit: {
              action: 'billing.job.trial-expired',
              after: { paidByCredit: true, invoiceId: trialInvoice.id },
            },
          });
          counts.trialsExpired += 1;
          continue;
        }
        await this.transition({
          job: 'billing-trial-expiry',
          subscriptionId: subscription.id,
          tenantId: subscription.tenantId,
          subscription: { status: 'PAST_DUE' },
          tenant: { status: 'PAST_DUE', graceEndsAt },
          audit: {
            action: 'billing.job.trial-expired',
            after: { graceEndsAt: graceEndsAt.toISOString() },
          },
        });
        counts.trialsExpired += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push(`trial ${subscription.tenantId}: ${message}`);
        this.logger.error(`Trial expiry failed for ${subscription.tenantId}: ${message}`);
      }
    }
    result.counts = { ...result.counts, ...counts };
  }

  /**
   * Trial-plan trial end (trial-end design 2026-11-22). The trial plan
   * is price 0 and the tenant has not chosen a plan or confirmed any
   * add-on, so NO invoice is created — billing nothing the tenant did
   * not knowingly keep — and the trial plan NEVER auto-renews into
   * ACTIVE (no free-plan roll, no freeMonths roll: a trial-plan tenant
   * who never chooses a plan must not get the full product free
   * forever). The trial add-ons stay attached and keep granting their
   * features through grace, so the shop never breaks; the tenant
   * chooses a plan + add-ons from the subscription hub, and the
   * conversion invoice is built from that choice.
   *
   * grace_then_suspend (default): PAST_DUE + grace window; the
   * grace-suspend job suspends past grace and cancels after 30 days
   * if the tenant never converts. suspend_immediately: SUSPENDED at
   * once, no grace, no invoice — the hub still works from the
   * suspended state, so conversion remains possible.
   */
  private async expireTrialPlanSubscription(
    subscription: {
      id: string;
      tenantId: string;
      tenant: { id: string; name: string; ownerEmail: string; status: string };
    },
    input: {
      graceEndsAt: Date;
      counts: {
        trialsExpired: number;
        trialPlansExpired: number;
        trialExpiredReminders: number;
      };
    },
  ): Promise<void> {
    const { graceEndsAt, counts } = input;
    const policy =
      this.settings.getTrialDefaults().trialEndPolicy ??
      'grace_then_suspend';
    if (policy === 'suspend_immediately') {
      // P10-D: tenants.lifecycle Tx form; SYSTEM job identity.
      await this.tenants.updateStatus(
        subscription.tenantId,
        { status: 'SUSPENDED', reason: 'Trial ended' },
        undefined,
        undefined,
        'billing-trial-expiry',
      );
    } else {
      await this.transition({
        job: 'billing-trial-expiry',
        subscriptionId: subscription.id,
        tenantId: subscription.tenantId,
        subscription: { status: 'PAST_DUE' },
        tenant: { status: 'PAST_DUE', graceEndsAt },
        audit: {
          action: 'billing.job.trial-expired',
          after: {
            policy,
            graceEndsAt: graceEndsAt.toISOString(),
          },
        },
        // The shared audit.record below still runs on the Prisma
        // path (both policies); SQL carries it in-tx instead, so
        // suppress the post-commit copy only when sweeps ran.
        prismaAudit: false,
      });
    }
    counts.trialsExpired += 1;
    counts.trialPlansExpired += 1;

    // Trial-expired mail, once per subscription (same once-only
    // InvoiceReminder pattern as the trial-ending reminder). A failed
    // send leaves no reminder row, so the next tick retries.
    const sent = await this.reminderSent(
      'billing-trial-expiry',
      subscription.tenantId,
      'TRIAL_EXPIRED',
      subscription.id,
    );
    if (!sent) {
      let mailed = false;
      try {
        await this.mail.sendTrialExpired({
          to: subscription.tenant.ownerEmail,
          tenantName: subscription.tenant.name,
          graceEndsAt: policy === 'suspend_immediately' ? null : graceEndsAt,
        });
        mailed = true;
      } catch (error) {
        this.logger.warn(
          `Trial-expired email failed for ${subscription.tenantId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (mailed) {
        const claimed = await this.claimReminderRow(
          'billing-trial-expiry',
          subscription.tenantId,
          'TRIAL_EXPIRED',
          subscription.id,
        );
        if (claimed) counts.trialExpiredReminders += 1;
      }
    }
    if (!(this.sweepsEnabled() && policy !== 'suspend_immediately')) {
      await this.audit.record({
        tenantId: subscription.tenantId,
        action: 'billing.job.trial-expired',
        entity: 'Subscription',
        entityId: subscription.id,
        after: {
          policy,
          graceEndsAt:
            policy === 'suspend_immediately'
              ? null
              : graceEndsAt.toISOString(),
        },
      });
    }
  }

  private async renewalInvoices(result: JobResult): Promise<void> {
    const now = new Date();
    const counts = {
      invoicesCreated: 0,
      expiredToPastDue: 0,
      pendingApplied: 0,
      freePeriodsConsumed: 0,
      zeroBillRolls: 0,
      renewalReminders: 0,
    };
    const dueSoon = this.readsEnabled()
      ? await runJobsRead(this.jobsDeps(), 'billing-renewal-invoices', (tx) =>
          renewalSubscriptions(
            tx,
            new Date(now.getTime() + RENEWAL_NOTICE_DAYS * DAY_MS),
            BILLING_JOB_BATCH_SIZE,
          ),
        )
      : await this.prisma.subscription.findMany({
          where: {
            tenant: { isSystem: false },
            status: 'ACTIVE',
            currentPeriodEnd: {
              lte: new Date(now.getTime() + RENEWAL_NOTICE_DAYS * DAY_MS),
            },
          },
          orderBy: { currentPeriodEnd: 'asc' },
          take: BILLING_JOB_BATCH_SIZE,
          include: {
            tenant: {
              select: {
                id: true,
                name: true,
                slug: true,
                ownerEmail: true,
                status: true,
              },
            },
            planVersion: { include: { plan: { select: { name: true } } } },
            pendingPlanVersion: { include: { plan: { select: { name: true } } } },
          },
        });
    this.warnIfCapped('renewal-invoices', 'renewals due soon', dueSoon);
    for (const subscription of dueSoon) {
      if (subscription.tenant.status === 'DELETED') continue;
      const periodEnded = subscription.currentPeriodEnd <= now;
      // Renewal reminder (E2/E3): 30 days before the period ends, once
      // per period. The reference carries the period end so next
      // month's renewal gets its own reminder; a failed send leaves
      // no row, so the next tick retries.
      if (!periodEnded) {
        const reminderRef = `${subscription.id}:${subscription.currentPeriodEnd.toISOString().slice(0, 10)}`;
        const reminderSent = await this.reminderSent(
          'billing-renewal-invoices',
          subscription.tenantId,
          'RENEWAL_REMINDER',
          reminderRef,
        );
        if (!reminderSent) {
          try {
            await this.mail.sendRenewalReminder({
              to: subscription.tenant.ownerEmail,
              tenantName: subscription.tenant.name,
              planName: subscription.planVersion.plan.name,
              periodEndsAt: subscription.currentPeriodEnd,
            });
            const claimed = await this.claimReminderRow(
              'billing-renewal-invoices',
              subscription.tenantId,
              'RENEWAL_REMINDER',
              reminderRef,
            );
            if (claimed) {
              counts.renewalReminders = (counts.renewalReminders ?? 0) + 1;
            }
          } catch (error) {
            this.logger.warn(
              `Renewal reminder failed for ${subscription.tenantId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
      try {
        // Apply a pending next-period plan change before invoicing, so the
        // renewal invoice prices the new plan.
        let planVersion = subscription.planVersion;
        if (
          subscription.pendingPlanVersionId &&
          subscription.pendingPlanVersion &&
          subscription.pendingPlanEffectiveAt &&
          subscription.pendingPlanEffectiveAt <= subscription.currentPeriodEnd
        ) {
          if (this.sweepsEnabled()) {
            await runJobsSweep(
              this.jobsDeps(),
              'billing-renewal-invoices',
              {
                tenantId: subscription.tenantId,
                action: 'tenant.plan.change',
                entity: 'Tenant',
                entityId: subscription.tenantId,
                before: { planVersionId: subscription.planVersionId },
                after: {
                  planVersionId: subscription.pendingPlanVersionId,
                  source: 'pending-plan-change',
                },
              },
              (tx) =>
                applyPendingPlan(tx, {
                  subscriptionId: subscription.id,
                  tenantId: subscription.tenantId,
                  pendingPlanVersionId: subscription.pendingPlanVersionId!,
                  entitlementsSnapshot: {
                    features: subscription.pendingPlanVersion!.features,
                    limits: subscription.pendingPlanVersion!.limits,
                    changedAt: now.toISOString(),
                  },
                  now,
                }),
            );
          } else {
            await this.prisma.subscription.update({
              where: { id: subscription.id },
              data: {
                planVersionId: subscription.pendingPlanVersionId,
                pendingPlanVersionId: null,
                pendingPlanEffectiveAt: null,
                entitlementsSnapshot: {
                  features: subscription.pendingPlanVersion.features,
                  limits: subscription.pendingPlanVersion.limits,
                  changedAt: now.toISOString(),
                } as any,
              },
            });
            await this.prisma.tenant.update({
              where: { id: subscription.tenantId },
              data: { planVersionId: subscription.pendingPlanVersionId },
            });
            await this.audit.record({
              tenantId: subscription.tenantId,
              action: 'tenant.plan.change',
              entity: 'Tenant',
              entityId: subscription.tenantId,
              before: { planVersionId: subscription.planVersionId },
              after: {
                planVersionId: subscription.pendingPlanVersionId,
                source: 'pending-plan-change',
              },
            });
          }
          planVersion = subscription.pendingPlanVersion;
          counts.pendingApplied += 1;
        }

        // Timing (§4.3): fixed billing is pre-paid (invoice within the
        // lead window), metered billing is post-paid (invoice only when
        // the period has ended and usage is final). The lead is 3 days
        // for month-or-longer cycles, 1 day for short cycles (7-day).
        const pricing = parsePricingDocument(planVersion.pricing);
        let metered = !!pricing.metering || (pricing.meters?.length ?? 0) > 0;
        if (!metered) {
          // Add-on-only metering is postpaid too: a fixed plan with a
          // metered add-on must not go down the prepaid branch with no
          // usage reading (engine would throw every tick).
          const meteredAddOns = this.readsEnabled()
            ? await runJobsRead(
                this.jobsDeps(),
                'billing-renewal-invoices',
                (tx) => meteredAddOnCount(tx, subscription.id),
              )
            : await this.prisma.subscriptionAddOn.count({
                where: {
                  subscriptionId: subscription.id,
                  endedAt: null,
                  addOn: { metering: { not: null as never } },
                },
              });
          metered = meteredAddOns > 0;
        }
        const leadDays = renewalLeadDays(
          planVersion.interval,
          planVersion.intervalDays,
        );
        if (
          !metered &&
          !periodEnded &&
          subscription.currentPeriodEnd.getTime() >
            now.getTime() + leadDays * DAY_MS
        ) {
          continue;
        }
        if (metered && !periodEnded) continue;

        // Free months (§4.6): roll the period forward with no invoice
        // and decrement the counter. Checked BEFORE the usage fetch for
        // metered plans (a free period needs no usage read).
        const freeRemaining = subscription.freePeriodsRemaining ?? 0;
        if (metered && freeRemaining > 0) {
          const periodEnd = addInterval(
            subscription.currentPeriodEnd,
            planVersion.interval,
            planVersion.intervalDays,
          );
          await this.rollPeriod({
            job: 'billing-renewal-invoices',
            subscriptionId: subscription.id,
            tenantId: subscription.tenantId,
            currentPeriodStart: subscription.currentPeriodEnd,
            currentPeriodEnd: periodEnd,
            decrementFreePeriods: true,
            reason: 'metered-free-period',
          });
          counts.freePeriodsConsumed += 1;
          continue;
        }

        const resolved = await this.pricing.resolveForSubscription(
          subscription.id,
          planVersion,
        );
        // Set when the renewal invoice is already PAID (open prepaid
        // credit settled it at creation, or a prior tick created it
        // PAID and failed before rolling the period): the period
        // rolls here and the PAST_DUE transition below is skipped.
        // Without this, prepaid tenants were billed a fresh invoice
        // every tick (the guard only saw OPEN invoices) and then
        // suspended despite having paid.
        let paidRenewal = false;
        const label = this.intervalLabel(
          planVersion.interval,
          planVersion.intervalDays,
        );
        const graceDays = this.graceDaysFor(planVersion.graceDays);

        if (metered) {
          // Post-paid: bill the period just ended, from the LIVE usage
          // count (§4.4). A failed usage fetch records an error and the
          // tenant is retried on the next tick — a metered invoice is
          // never created from a guessed number.
          let usage: Record<string, number>;
          try {
            usage = await this.pricing.fetchPeriodUsage(
              subscription.tenantId,
              subscription.tenant.slug,
              subscription.currentPeriodStart,
              subscription.currentPeriodEnd,
            );
            // Calendar meters bill the last complete Asia/Dhaka
            // calendar month, independent of the subscription anchor.
            // Their readings replace the billing-period readings for
            // those keys only; other meters keep the period window.
            if (hasCalendarMeter(resolved.pricing)) {
              const window = calendarMeterWindow(
                subscription.currentPeriodEnd,
              );
              const calendarUsage = await this.pricing.fetchPeriodUsage(
                subscription.tenantId,
                subscription.tenant.slug,
                window.start,
                window.end,
              );
              const calendarKeys = [
                ...(resolved.pricing.metering?.window === 'CALENDAR_MONTH'
                  ? [resolved.pricing.metering.metric]
                  : []),
                ...(resolved.pricing.meters ?? [])
                  .filter((meter) => meter.window === 'CALENDAR_MONTH')
                  .map((meter) => meter.metric),
              ];
              for (const key of calendarKeys) {
                if (calendarUsage[key] !== undefined) {
                  usage[key] = calendarUsage[key];
                }
              }
            }
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            result.errors.push(
              `renewal ${subscription.tenantId}: usage unavailable — ${message}`,
            );
            this.logger.error(
              `Metered renewal skipped for ${subscription.tenantId} (usage fetch failed): ${message}`,
            );
            continue;
          }
          const computed = PricingEngine.compute({
            pricing: resolved.pricing,
            sources: resolved.sources,
            addOns: resolved.addOns,
            usage,
            heldLimits: await this.heldLimitsForRenewal(
              subscription,
              resolved.pricing,
            ),
            period: {
              start: subscription.currentPeriodStart,
              end: subscription.currentPeriodEnd,
            },
            planName: planVersion.plan.name,
            intervalLabel: label,
            periodLabel: `${formatDhakaDate(subscription.currentPeriodStart)} to ${formatDhakaDate(subscription.currentPeriodEnd)}`,
          });
          if (computed.total <= 0) {
            // Zero bill (no usage, no minimum, no base fee): roll the
            // period forward, no invoice. Continuous periods keep the
            // next usage window exact.
            const periodEnd = addInterval(
              subscription.currentPeriodEnd,
              planVersion.interval,
              planVersion.intervalDays,
            );
            await this.rollPeriod({
              job: 'billing-renewal-invoices',
              subscriptionId: subscription.id,
              tenantId: subscription.tenantId,
              currentPeriodStart: subscription.currentPeriodEnd,
              currentPeriodEnd: periodEnd,
              reason: 'metered-zero-bill',
            });
            counts.zeroBillRolls += 1;
            continue;
          }
          // Mid-cycle credit (E4): a soft financial ceiling already
          // billed part of this period mid-cycle (postpaid-exception
          // tenants). The final invoice charges only the REMAINDER —
          // the mid-cycle invoices' SUBTOTALS are credited in full
          // (capped at the total), so the tenant is never billed twice
          // for the same usage. The credit is pre-tax: the mid-cycle
          // invoice already charged tax on its own lines, and the
          // final invoice taxes only the remainder — so the sum of
          // both invoices equals exactly the period total + tax.
          // If the credit covers the whole bill, the period rolls
          // forward with no final invoice (a zero-bill roll).
          const midCycleCredit = await this.midCycleCreditForPeriod(
            subscription.id,
            subscription.currentPeriodStart,
          );
          const remainder = Math.max(
            0,
            Math.round((computed.total - midCycleCredit) * 100) / 100,
          );
          // Metered idempotency guard: an OPEN metered invoice already
          // covering this exact period (the fixed guard below keys on
          // the NEW period start and cannot see it). Mid-cycle
          // invoices are EXCLUDED — they are partial bills for this
          // same period, not the final invoice. The guard runs BEFORE
          // the zero-remainder roll and the trusted-deposit calc: a
          // retry that finds the final invoice must neither roll the
          // period past an OPEN invoice nor raise the deposit peak
          // from a recomputed bill with no invoice behind it.
          const existingMetered = this.readsEnabled()
            ? await runJobsRead(
                this.jobsDeps(),
                'billing-renewal-invoices',
                (tx) =>
                  existingMeteredInvoice(
                    tx,
                    subscription.id,
                    subscription.currentPeriodStart,
                  ),
              )
            : await this.prisma.invoice.findFirst({
                where: {
                  subscriptionId: subscription.id,
                  status: { in: ['OPEN', 'PAID'] },
                  kind: 'METERED',
                  periodStart: subscription.currentPeriodStart,
                  NOT: { metadata: { path: ['midCycle'], equals: true } },
                },
                select: { id: true, status: true },
              });
          if (existingMetered?.status === 'PAID') {
            // Deposit top-up on an already-paid final invoice: apply
            // it if the payment path somehow missed it (idempotent).
            if (this.billingMode) {
              await this.applyPaidDepositStandalone(
                existingMetered.id,
                subscription.tenantId,
              );
            }
            paidRenewal = true;
          } else if (!existingMetered) {
            // Trusted postpaid (Boss 2026-12-16): the security
            // deposit held must equal the highest monthly bill so
            // far. Calc on the FULL month bill (computed.total), not
            // the remainder — mid-cycle credit is usage already
            // billed, it does not shrink the month's bill. This call
            // also persists the new peak; it runs only on the
            // invoice-creation path, never on a retry.
            const trusted = this.billingMode
              ? await this.billingMode.monthEndTopUp(
                  subscription.tenantId,
                  computed.total,
                )
              : null;
            const depositTopUp = trusted?.depositTopUpDue ?? 0;
            if (remainder <= 0 && depositTopUp <= 0) {
              const periodEnd = addInterval(
                subscription.currentPeriodEnd,
                planVersion.interval,
                planVersion.intervalDays,
              );
              await this.rollPeriod({
                job: 'billing-renewal-invoices',
                subscriptionId: subscription.id,
                tenantId: subscription.tenantId,
                currentPeriodStart: subscription.currentPeriodEnd,
                currentPeriodEnd: periodEnd,
                reason: 'metered-mid-cycle-credit-covers',
              });
              counts.zeroBillRolls += 1;
              continue;
            }
            const createdMetered = await this.createRenewalInvoice({
              tenant: subscription.tenant,
              subscriptionId: subscription.id,
              lines: [
                ...computed.lines,
                ...(depositTopUp > 0
                  ? [
                      {
                        description:
                          'Security deposit top-up (held — equals your highest monthly bill)',
                        quantity: 1,
                        unitPrice: depositTopUp,
                      },
                    ]
                  : []),
              ],
              kind: 'METERED',
              // Mid-cycle credit discounts usage only, capped at the
              // usage total so it can never eat the deposit line
              // (remainder 0 + top-up due still invoices the top-up).
              discount:
                midCycleCredit > 0
                  ? Math.min(midCycleCredit, computed.total)
                  : undefined,
              // Held deposit money is never taxed.
              nonTaxableAmount: depositTopUp > 0 ? depositTopUp : undefined,
              metadata: {
                ...(computed.trace as unknown as Record<string, unknown>),
                ...(midCycleCredit > 0
                  ? { midCycleCredit, midCycleCreditNote: 'Mid-cycle invoice(s) for this period were credited in full (pre-tax subtotals, E4).' }
                  : {}),
                ...(trusted
                  ? {
                      ...(depositTopUp > 0
                        ? {
                            trustedDepositAmount: depositTopUp,
                            trustedDepositKind: 'topup',
                          }
                        : {}),
                      usageBill: computed.total,
                      requiredDeposit: trusted.requiredDeposit,
                    }
                  : {}),
              },
              periodStart: subscription.currentPeriodStart,
              periodEnd: subscription.currentPeriodEnd,
              dueAt: new Date(now.getTime() + graceDays * DAY_MS),
            });
            counts.invoicesCreated += 1;
            if ((createdMetered as { status?: string }).status === 'PAID') {
              // Settled at creation (open credit): held deposit rises
              // now, idempotently.
              if (this.billingMode && depositTopUp > 0) {
                await this.applyPaidDepositStandalone(
                  createdMetered.id,
                  subscription.tenantId,
                );
              }
              paidRenewal = true;
            }
          }
          if (paidRenewal) {
            // Post-paid period is settled: roll into the next period
            // (the same roll approveProof performs for proof payments).
            await this.transition({
              job: 'billing-renewal-invoices',
              subscriptionId: subscription.id,
              tenantId: subscription.tenantId,
              subscription: {
                status: 'ACTIVE',
                currentPeriodStart: subscription.currentPeriodEnd,
                currentPeriodEnd: addInterval(
                  subscription.currentPeriodEnd,
                  planVersion.interval,
                  planVersion.intervalDays,
                ),
              },
              tenant: { status: 'ACTIVE', graceEndsAt: null },
              audit: {
                action: 'billing.job.renewal-paid',
                after: { kind: 'METERED' },
              },
              prismaAudit: false,
            });
          }
        } else {
          const periodStart = subscription.currentPeriodEnd;
          const periodEnd = addInterval(
            periodStart,
            planVersion.interval,
            planVersion.intervalDays,
          );
          const computed = PricingEngine.compute({
            // Pre-paid fixed invoice for the UPCOMING period: priced
            // limits bill at period end from max-held snapshots (R-5),
            // never in a pre-paid invoice for a period not yet started.
            pricing: { ...resolved.pricing, pricedLimits: undefined },
            sources: resolved.sources,
            addOns: resolved.addOns,
            usage: {},
            period: { start: periodStart, end: periodEnd },
            planName: planVersion.plan.name,
            intervalLabel: label,
            periodLabel: `${formatDhakaDate(periodStart)} to ${formatDhakaDate(periodEnd)}`,
          });
          if (computed.total <= 0) {
            // Free plan: roll the period forward, no invoice.
            const rollEnd = addInterval(
              subscription.currentPeriodEnd > now
                ? subscription.currentPeriodEnd
                : now,
              planVersion.interval,
              planVersion.intervalDays,
            );
            await this.rollPeriod({
              job: 'billing-renewal-invoices',
              subscriptionId: subscription.id,
              tenantId: subscription.tenantId,
              currentPeriodStart: now,
              currentPeriodEnd: rollEnd,
              reason: 'fixed-free-plan',
            });
            continue;
          }
          if (freeRemaining > 0) {
            const rollEnd = addInterval(
              subscription.currentPeriodEnd > now
                ? subscription.currentPeriodEnd
                : now,
              planVersion.interval,
              planVersion.intervalDays,
            );
            await this.rollPeriod({
              job: 'billing-renewal-invoices',
              subscriptionId: subscription.id,
              tenantId: subscription.tenantId,
              currentPeriodStart: now,
              currentPeriodEnd: rollEnd,
              decrementFreePeriods: true,
              reason: 'fixed-free-period',
            });
            counts.freePeriodsConsumed += 1;
            continue;
          }
          const existing = this.readsEnabled()
            ? await runJobsRead(this.jobsDeps(), 'billing-renewal-invoices', (tx) =>
                existingFixedInvoice(tx, subscription.id, periodStart),
              )
            : await this.prisma.invoice.findFirst({
                where: {
                  subscriptionId: subscription.id,
                  status: { in: ['OPEN', 'PAID'] },
                  kind: 'SUBSCRIPTION',
                  periodStart: { gte: periodStart },
                },
                orderBy: { periodStart: 'asc' },
                select: { id: true, status: true, periodStart: true, periodEnd: true },
              });
          let paidPeriod: { start: Date; end: Date } | null =
            existing?.status === 'PAID'
              ? {
                  start: existing.periodStart ?? periodStart,
                  end: existing.periodEnd ?? periodEnd,
                }
              : null;
          if (!existing) {
            const createdFixed = await this.createRenewalInvoice({
              tenant: subscription.tenant,
              subscriptionId: subscription.id,
              lines: computed.lines,
              kind: 'SUBSCRIPTION',
              metadata: computed.trace as unknown as Record<string, unknown>,
              periodStart,
              periodEnd,
              dueAt: periodEnded
                ? new Date(now.getTime() + graceDays * DAY_MS)
                : periodStart,
            });
            counts.invoicesCreated += 1;
            if ((createdFixed as { status?: string }).status === 'PAID') {
              paidPeriod = { start: periodStart, end: periodEnd };
            }
          }
          if (paidPeriod) {
            paidRenewal = true;
            await this.transition({
              job: 'billing-renewal-invoices',
              subscriptionId: subscription.id,
              tenantId: subscription.tenantId,
              subscription: {
                status: 'ACTIVE',
                currentPeriodStart: paidPeriod.start,
                currentPeriodEnd: paidPeriod.end,
              },
              tenant: { status: 'ACTIVE', graceEndsAt: null },
              audit: {
                action: 'billing.job.renewal-paid',
                after: { kind: 'SUBSCRIPTION' },
              },
              prismaAudit: false,
            });
          }
        }
        if (periodEnded && !paidRenewal) {
          const graceEndsAt = new Date(now.getTime() + graceDays * DAY_MS);
          await this.transition({
            job: 'billing-renewal-invoices',
            subscriptionId: subscription.id,
            tenantId: subscription.tenantId,
            subscription: { status: 'PAST_DUE' },
            tenant: { status: 'PAST_DUE', graceEndsAt },
            audit: {
              action: 'billing.job.period-expired',
              after: { graceEndsAt: graceEndsAt.toISOString() },
            },
          });
          counts.expiredToPastDue += 1;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push(`renewal ${subscription.tenantId}: ${message}`);
        this.logger.error(`Renewal failed for ${subscription.tenantId}: ${message}`);
      }
    }
    result.counts = { ...result.counts, ...counts };
  }

  private async reminders(result: JobResult): Promise<void> {
    const now = new Date();
    const counts = { dueSoon: 0, overdue: 0 };
    // Push the dueAt window into the query: the old code loaded EVERY open
    // invoice and filtered in memory. The (status, dueAt) index serves this
    // shape. The in-memory classifier below still decides OVERDUE vs
    // DUE_SOON per invoice.
    const open = this.readsEnabled()
      ? await runJobsRead(this.jobsDeps(), 'billing-reminders', (tx) =>
          openInvoicesForReminders(
            tx,
            new Date(now.getTime() + RENEWAL_NOTICE_DAYS * DAY_MS),
            BILLING_JOB_BATCH_SIZE,
          ),
        )
      : await this.prisma.invoice.findMany({
          where: {
            tenant: { isSystem: false },
            status: 'OPEN',
            dueAt: { lte: new Date(now.getTime() + RENEWAL_NOTICE_DAYS * DAY_MS) },
          },
          orderBy: { dueAt: 'asc' },
          take: BILLING_JOB_BATCH_SIZE,
          include: {
            tenant: { select: { id: true, name: true, ownerEmail: true, status: true } },
          },
        });
    this.warnIfCapped('reminders', 'open invoices due soon/overdue', open);
    for (const invoice of open) {
      if (invoice.tenant.status === 'DELETED') continue;
      const kind =
        invoice.dueAt <= now
          ? 'OVERDUE'
          : invoice.dueAt.getTime() - now.getTime() <= RENEWAL_NOTICE_DAYS * DAY_MS
            ? 'DUE_SOON'
            : null;
      if (!kind) continue;
      const sent = await this.reminderSent(
        'billing-reminders',
        invoice.tenantId,
        kind,
        invoice.id,
      );
      if (sent) continue;
      try {
        await this.sendInvoiceMail({
          to: invoice.tenant.ownerEmail,
          tenantName: invoice.tenant.name,
          invoiceNumber: invoice.number,
          total: Number(invoice.total),
          currency: invoice.currency,
          dueAt: invoice.dueAt,
          periodStart: invoice.periodStart,
          periodEnd: invoice.periodEnd,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push(`reminder ${invoice.number}: ${message}`);
        continue;
      }
      const claimed = await this.claimReminderRow(
        'billing-reminders',
        invoice.tenantId,
        kind,
        invoice.id,
      );
      if (claimed) counts[kind === 'OVERDUE' ? 'overdue' : 'dueSoon'] += 1;
    }
    result.counts = { ...result.counts, ...counts };
  }

  private async graceSuspend(result: JobResult): Promise<void> {
    const now = new Date();
    const counts = { suspended: 0, cancelled: 0 };
    const cancelAfterDays =
      Number(process.env.BILLING_CANCEL_AFTER_DAYS) || DEFAULT_CANCEL_AFTER_DAYS;

    const pastGrace = this.readsEnabled()
      ? await runJobsRead(this.jobsDeps(), 'billing-grace-suspend', (tx) =>
          tenantsPastGrace(tx, now, BILLING_JOB_BATCH_SIZE),
        )
      : await this.prisma.tenant.findMany({
          where: {
            status: 'PAST_DUE',
            graceEndsAt: { lte: now },
            isSystem: false,
          },
          orderBy: { graceEndsAt: 'asc' },
          take: BILLING_JOB_BATCH_SIZE,
          select: { id: true, slug: true },
        });
    this.warnIfCapped('grace-suspend', 'tenants past grace', pastGrace);
    for (const tenant of pastGrace) {
      try {
        await this.tenants.updateStatus(
          tenant.id,
          { status: 'SUSPENDED', reason: 'Grace period ended with an unpaid invoice' } as any,
          undefined,
          undefined,
          'billing-grace-suspend',
        );
        counts.suspended += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push(`suspend ${tenant.id}: ${message}`);
      }
    }

    // No dedicated (status, suspendedAt) index: the existing
    // (status, createdAt) index narrows to the SUSPENDED subset (tiny by
    // nature), and the sort runs over that subset only. Revisit if
    // suspended tenants ever number in the thousands.
    const stale = this.readsEnabled()
      ? await runJobsRead(this.jobsDeps(), 'billing-grace-suspend', (tx) =>
          staleSuspendedTenants(
            tx,
            new Date(now.getTime() - cancelAfterDays * DAY_MS),
            BILLING_JOB_BATCH_SIZE,
          ),
        )
      : await this.prisma.tenant.findMany({
          where: {
            status: 'SUSPENDED',
            suspendedAt: { lte: new Date(now.getTime() - cancelAfterDays * DAY_MS) },
            isSystem: false,
          },
          orderBy: { suspendedAt: 'asc' },
          take: BILLING_JOB_BATCH_SIZE,
          select: { id: true },
        });
    this.warnIfCapped('grace-suspend', 'stale suspended tenants', stale);
    for (const tenant of stale) {
      try {
        await this.tenants.updateStatus(
          tenant.id,
          { status: 'CANCELLED', reason: `Suspended for ${cancelAfterDays} days without payment` } as any,
          undefined,
          undefined,
          'billing-grace-suspend',
        );
        counts.cancelled += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push(`cancel ${tenant.id}: ${message}`);
      }
    }
    result.counts = { ...result.counts, ...counts };
  }

  private async cancelAtPeriodEnd(result: JobResult): Promise<void> {
    const now = new Date();
    const counts = { cancelled: 0 };
    const due = this.readsEnabled()
      ? await runJobsRead(this.jobsDeps(), 'billing-cancel-at-period-end', (tx) =>
          cancelDueSubscriptions(tx, now, BILLING_JOB_BATCH_SIZE),
        )
      : await this.prisma.subscription.findMany({
          where: {
            cancelAtPeriodEnd: true,
            currentPeriodEnd: { lte: now },
            tenant: { isSystem: false },
          },
          orderBy: { currentPeriodEnd: 'asc' },
          take: BILLING_JOB_BATCH_SIZE,
          include: { tenant: { select: { id: true, status: true } } },
        });
    this.warnIfCapped('cancel-at-period-end', 'subscriptions due to cancel', due);
    for (const subscription of due) {
      if (subscription.tenant.status === 'DELETED') continue;
      await this.transition({
        job: 'billing-cancel-at-period-end',
        subscriptionId: subscription.id,
        tenantId: subscription.tenantId,
        subscription: {
          status: 'CANCELLED',
          cancelAtPeriodEnd: false,
          canceledAt: now,
          endedAt: now,
        },
        tenant: { status: 'CANCELLED' },
        audit: {
          action: 'billing.job.cancelled-at-period-end',
          after: { endedAt: now.toISOString() },
        },
      });
      counts.cancelled += 1;
    }
    result.counts = { ...result.counts, ...counts };
  }

  /**
   * Email-balance expiry (§14): expire lots past expiresAt (zero the
   * remaining, EXPIRE ledger rows, cache update, audit) and send the
   * once-per-lot expiry warning for lots inside the warn window. The
   * low-balance mail is NOT here — it is consume-time (§10.3). Both
   * halves are idempotent, so a double run is a no-op.
   */
  private async emailBalanceExpiry(result: JobResult): Promise<void> {
    const now = new Date();
    const expired = await this.emailBalance.expireLots(
      now,
      BILLING_JOB_BATCH_SIZE,
    );
    const warned = await this.emailBalance.warnExpiringLots(
      now,
      BILLING_JOB_BATCH_SIZE,
    );
    result.counts = {
      ...result.counts,
      lotsExpired: expired.lotsExpired,
      emailsExpired: expired.emailsExpired,
      tenantsAffected: expired.tenantsAffected,
      expiryWarningsSent: warned.warningsSent,
    };
  }

  /**
   * SMS-balance expiry: expire lots past expiresAt (zero the
   * remaining, EXPIRE ledger rows, cache update, audit). There is NO
   * expiry-warning half here — no SMS expiry-warning template exists;
   * the console overview surfaces expiring lots instead. Idempotent.
   */
  private async smsBalanceExpiry(result: JobResult): Promise<void> {
    const now = new Date();
    const expired = await this.smsBalance.expireLots(
      now,
      BILLING_JOB_BATCH_SIZE,
    );
    result.counts = {
      ...result.counts,
      lotsExpired: expired.lotsExpired,
      smsExpired: expired.smsExpired,
      tenantsAffected: expired.tenantsAffected,
    };
  }

  /**
   * SMS-balance reconcile: recompute Σ lots vs balanceCached for each
   * tenant; on drift the service fixes the cache, writes an
   * ADJUSTMENT ledger row and logs an error.
   */
  private async smsBalanceReconcile(result: JobResult): Promise<void> {
    const reconciled = await this.smsBalance.reconcile(
      BILLING_JOB_BATCH_SIZE,
    );
    result.counts = {
      ...result.counts,
      accountsChecked: reconciled.checked,
      accountsDrifted: reconciled.drifted,
    };
  }

  /**
   * Email-balance reconcile (§14): recompute Σ lots vs balanceCached
   * for each tenant; on drift the service fixes the cache, writes an
   * ADJUSTMENT ledger row and logs an error (drift indicates a bug —
   * this job is the safety net, not the mechanism).
   */
  private async emailBalanceReconcile(result: JobResult): Promise<void> {
    const reconciled = await this.emailBalance.reconcile(
      BILLING_JOB_BATCH_SIZE,
    );
    result.counts = {
      ...result.counts,
      accountsChecked: reconciled.checked,
      accountsDrifted: reconciled.drifted,
    };
  }

  /**
   * Held-limit snapshots (R-5): once an hour, record today's held
   * count for every priced limit on every live subscription, so the
   * period-end metered invoice can bill max-held and the margin
   * dashboard can include priced-limit fees. The fetcher reads the
   * tenant backend's current-period usage; per-tenant failures are
   * recorded, never thrown — a missing snapshot fails the invoice
   * closed at period end, it never invents a number.
   */
  private async heldLimitSnapshots(result: JobResult): Promise<void> {
    const now = new Date();
    const fetcher = async (tenantId: string, slug: string) => {
      const sub = this.readsEnabled()
        ? await runJobsRead(this.jobsDeps(), 'billing-held-limit-snapshots', (tx) =>
            heldLimitSubscription(tx, tenantId),
          )
        : await this.prisma.subscription.findFirst({
            where: {
              tenantId,
              status: { in: ['ACTIVE', 'TRIAL', 'PAST_DUE'] },
            },
            select: { currentPeriodStart: true, currentPeriodEnd: true },
          });
      if (!sub || !sub.currentPeriodStart || !sub.currentPeriodEnd) return {};
      return this.pricing.fetchPeriodUsage(
        tenantId,
        slug,
        sub.currentPeriodStart,
        sub.currentPeriodEnd,
      );
    };
    const outcome = await this.maxHeld.snapshotPricedLimits(fetcher, now);
    result.errors.push(...outcome.errors);
    result.counts = {
      ...result.counts,
      tenantsChecked: outcome.tenantsChecked,
      snapshotsRecorded: outcome.snapshotsRecorded,
      snapshotErrors: outcome.errors.length,
    };
  }

  /**
   * Financial ceiling check (E4): for every ACTIVE / PAST_DUE metered
   * subscription, compare accrued spend against the soft/hard
   * financial ceilings. A soft breach on a postpaid-exception tenant
   * creates a mid-cycle invoice (the ceiling service owns that); a
   * hard breach only alerts operators. Ceilings are financial limits
   * — a breach NEVER pauses service by itself (Never Pause Policy).
   */
  private async ceilingCheck(result: JobResult): Promise<void> {
    const counts = {
      checked: 0,
      softBreached: 0,
      midCycleInvoices: 0,
      hardBreached: 0,
    };
    const subs = this.readsEnabled()
      ? await runJobsRead(this.jobsDeps(), 'billing-ceiling-check', (tx) =>
          ceilingSubscriptions(tx, BILLING_JOB_BATCH_SIZE),
        )
      : await this.prisma.subscription.findMany({
          where: {
            status: { in: ['ACTIVE', 'PAST_DUE'] },
            tenant: { isSystem: false },
          },
          orderBy: { currentPeriodEnd: 'asc' },
          take: BILLING_JOB_BATCH_SIZE,
          include: {
            tenant: { select: { status: true } },
            planVersion: { select: { pricing: true } },
          },
        });
    this.warnIfCapped('ceiling-check', 'metered subscriptions', subs);
    for (const sub of subs) {
      if (sub.tenant.status === 'DELETED') continue;
      if (!parsePricingDocument(sub.planVersion.pricing).metering) continue;
      counts.checked += 1;
      try {
        const check = await this.ceilings.checkTenant(sub.tenantId);
        if (check.state === 'soft') {
          counts.softBreached += 1;
          if (check.midCycleInvoiceId) counts.midCycleInvoices += 1;
        } else if (check.state === 'hard') {
          counts.hardBreached += 1;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push(`ceiling ${sub.tenantId}: ${message}`);
        this.logger.error(`Ceiling check failed for ${sub.tenantId}: ${message}`);
      }
    }
    result.counts = { ...result.counts, ...counts };
  }

  /**
   * Daily margin summary (D1): once a day, mail the operators a fleet
   * summary (loss-makers, fleet margin, CRITICAL alerts). The date
   * guard is in-memory — a restart re-sends that day's summary once,
   * which is acceptable for an ops digest (and the summary is cheap
   * to re-read).
   */
  private async marginSummary(result: JobResult): Promise<void> {
    const today = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Asia/Dhaka',
    });
    if (this.lastMarginSummaryDate === today) {
      result.counts = { ...result.counts, skipped: 1 };
      return;
    }
    const dashboard = await this.margins.getDashboard(30);
    const { summary } = dashboard;
    const critical = dashboard.alerts.filter((a) => a.severity === 'CRITICAL');
    const lines = [
      `Fleet margin: ${summary.fleetMarginPct ?? '—'}% across ${summary.tenantCount} tenants (${summary.tenantsWithData} with data).`,
      `Loss-making tenants: ${summary.lossMakingCount}; margin breaches: ${summary.marginBreachCount}.`,
      `Revenue ৳${summary.totalRevenueBdt.toLocaleString('en-US')} · cost ৳${summary.totalCostBdt.toLocaleString('en-US')}.`,
    ];
    for (const alert of critical.slice(0, 20)) {
      lines.push(`CRITICAL: ${alert.message}`);
    }
    if (critical.length > 20) {
      lines.push(`…and ${critical.length - 20} more CRITICAL alerts — see the console margin dashboard.`);
    }
    await this.sendOpsAlert(
      'EcoMate daily margin summary',
      lines.join('\n'),
      result,
    );
    this.lastMarginSummaryDate = today;
    result.counts = {
      ...result.counts,
      summariesSent: 1,
      criticalAlerts: critical.length,
    };
  }

  /**
   * Immediate margin alerts (D2): CRITICAL alerts (loss-making,
   * margin breach, rate below floor) are mailed to operators as soon
   * as they appear — once per tenant per day, deduped via the
   * once-only InvoiceReminder pattern (kind MARGIN_CRITICAL,
   * referenceId tenantId:date).
   */
  private async marginAlerts(result: JobResult): Promise<void> {
    const today = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Asia/Dhaka',
    });
    const counts = { alertsSent: 0, alreadySent: 0 };
    const dashboard = await this.margins.getDashboard(30);
    const critical = dashboard.alerts.filter(
      (a) => a.severity === 'CRITICAL' && a.tenantId,
    );
    for (const alert of critical) {
      const referenceId = `${alert.tenantId}:${today}`;
      const sent = await this.reminderSent(
        'billing-margin-alerts',
        alert.tenantId!,
        'MARGIN_CRITICAL',
        referenceId,
      );
      if (sent) {
        counts.alreadySent += 1;
        continue;
      }
      await this.sendOpsAlert(
        `EcoMate margin alert: ${alert.tenantName ?? alert.tenantId}`,
        alert.message,
        result,
      );
      const claimed = await this.claimReminderRow(
        'billing-margin-alerts',
        alert.tenantId!,
        'MARGIN_CRITICAL',
        referenceId,
      );
      if (claimed) counts.alertsSent += 1;
    }
    result.counts = { ...result.counts, ...counts };
  }

  /** Expire SENT quotes past validUntil (F2). */
  private async quoteExpiry(result: JobResult): Promise<void> {
    const expired = await this.quotes.expireDue();
    result.counts = { ...result.counts, quotesExpired: expired };
  }

  /**
   * Slice 3: platform-owned media cleanup. One bounded run per tick
   * (max 100 assets); the next hourly tick picks up the rest. Counts
   * land in the job result so POST /jobs/media-retention/run and the
   * status endpoint show what was actually deleted.
   */
  private async mediaRetention(result: JobResult): Promise<void> {
    if (!this.retention) {
      result.errors.push('RetentionService is not wired up');
      return;
    }
    const summary = await this.retention.runPlatformMediaCleanup();
    result.counts = {
      ...result.counts,
      mediaAssetsDeleted: summary.deleted,
      mediaAssetsSkippedReferenced: summary.skippedReferenced,
      mediaRetentionMonths: summary.retentionMonths,
    };
    for (let i = 0; i < summary.errors; i += 1) {
      result.errors.push('A media asset could not be deleted (see logs)');
    }
  }

  /**
   * Ops alert: mail every ACTIVE SUPERADMIN. A per-recipient failure
   * is recorded, never thrown — one bad mailbox must not kill the job.
   */
  private async sendOpsAlert(
    subject: string,
    body: string,
    result: JobResult,
  ): Promise<void> {
    const operators = this.readsEnabled()
      ? await runJobsRead(this.jobsDeps(), 'billing-ops-alert', (tx) =>
          operatorEmails(tx),
        )
      : await this.prisma.platformUser.findMany({
          where: { role: 'SUPERADMIN', status: 'ACTIVE' },
          select: { email: true },
        });
    for (const operator of operators) {
      try {
        await this.mail.sendOpsAlert({
          to: operator.email,
          subject,
          text: body,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push(`ops alert to ${operator.email}: ${message}`);
        this.logger.warn(`Ops alert failed for ${operator.email}: ${message}`);
      }
    }
  }
}
