import {
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { PlatformMailService } from '../common/platform-mail.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { InvoiceService } from '../billing/invoice.service';
import { BillingModeService } from '../billing/billing-mode.service';
import {
  checkFinancialCeiling,
  computeFinancialCeilings,
  type CeilingState,
  type FinancialCeilings,
} from './ceilings';
import { MaxHeldService } from './max-held.service';
import { PricingEngine } from './pricing-engine';
import { parsePricingDocument } from './pricing-document';
import { PricingService } from './pricing.service';
import { formatDhakaDate } from '../usage/usage.limits';

export interface CeilingCheckResult {
  tenantId: string;
  metric: string | null;
  state: CeilingState;
  runRateBdt: number;
  accruedBdt: number;
  ceilings: FinancialCeilings;
  postpaid: boolean;
  midCycleInvoiceId: string | null;
  midCycleInvoiceSkipped: boolean;
}

/**
 * Financial-ceiling enforcement (record §1.2.5; E4; C46).
 *
 * Soft breach (postpaid-exception tenants ONLY): a mid-cycle METERED
 * invoice for the period-to-date usage, once per period. Prepaid
 * tenants cannot accrue unpaid usage, so they never get one.
 *
 * Hard breach: operator review — an audit row + an ops alert to every
 * ACTIVE superadmin. It NEVER pauses service (Never Pause, G13); the
 * only automated block in the system is the C2b prepaid quota-end
 * pause, which is quota exhaustion, not a ceiling.
 *
 * A usage-fetch or max-held failure throws: a ceiling decision is
 * never made from a guessed number, and the job records the error and
 * retries on the next tick.
 */
@Injectable()
export class CeilingService {
  private readonly logger = new Logger(CeilingService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    private readonly mail: PlatformMailService,
    private readonly pricing: PricingService,
    private readonly invoices: InvoiceService,
    private readonly billingMode: BillingModeService,
    private readonly maxHeld: MaxHeldService,
  ) {}

  async checkTenant(tenantId: string): Promise<CeilingCheckResult> {
    const subscription = await this.prisma.subscription.findUnique({
      where: { tenantId },
      include: {
        tenant: { select: { id: true, name: true, slug: true, ownerEmail: true } },
        planVersion: { include: { plan: { select: { name: true } } } },
      },
    });
    if (!subscription) {
      throw new NotFoundException('Tenant has no subscription');
    }
    const now = new Date();
    const resolved = await this.pricing.resolveForSubscription(
      subscription.id,
      subscription.planVersion,
    );
    const metric = resolved.pricing.metering?.metric ?? null;
    const periodStart = subscription.currentPeriodStart;
    const periodEnd = subscription.currentPeriodEnd;

    // Fixed plans cannot breach a financial ceiling: accrued == base
    // fee == run rate, and soft = max(2000, runRate) >= accrued.
    if (!metric || !resolved.pricing.metering) {
      const baseFee = resolved.pricing.baseFee?.amount ?? 0;
      const ceilings = computeFinancialCeilings(baseFee);
      return {
        tenantId,
        metric,
        state: 'ok',
        runRateBdt: baseFee,
        accruedBdt: baseFee,
        ceilings,
        postpaid: false,
        midCycleInvoiceId: null,
        midCycleInvoiceSkipped: false,
      };
    }

    const usage = await this.pricing.fetchPeriodUsage(
      tenantId,
      subscription.tenant.slug,
      periodStart,
      now,
    );
    const heldLimits: Record<string, number> = {};
    const pricedLimits =
      parsePricingDocument(subscription.planVersion.pricing).pricedLimits ??
      [];
    for (const limit of pricedLimits) {
      const held = await this.maxHeld.maxHeldForBilling(
        tenantId,
        limit.limitKey,
        periodStart,
        periodEnd,
      );
      if (held === null) {
        throw new Error(
          `No held reading for priced limit "${limit.limitKey}" — refusing to assess ceilings from a guessed number`,
        );
      }
      heldLimits[limit.limitKey] = held;
    }
    const computed = PricingEngine.compute({
      pricing: resolved.pricing,
      sources: resolved.sources,
      addOns: resolved.addOns,
      usage,
      heldLimits,
      period: { start: periodStart, end: periodEnd },
      planName: subscription.planVersion.plan.name,
      intervalLabel:
        subscription.planVersion.interval === 'ONE_TIME'
          ? 'one-time'
          : subscription.planVersion.interval === 'YEARLY'
            ? 'yearly'
            : subscription.planVersion.interval === 'CUSTOM'
              ? `${subscription.planVersion.intervalDays ?? 30}-day`
              : 'monthly',
      periodLabel: `${formatDhakaDate(periodStart)} to ${formatDhakaDate(periodEnd)}`,
    });
    const accrued = computed.total;
    // Run rate = the tenant's ESTABLISHED expected monthly bill: the
    // last non-mid-cycle invoice total (a mid-cycle invoice from this
    // period must not inflate the anchor), falling back to the base
    // fee for a tenant with no invoice history. Deliberately NOT
    // max(last, accrued): if the run rate followed this period's
    // accrued amount, the soft ceiling could never bind — every spike
    // would re-anchor its own ceiling.
    const lastInvoice = await this.prisma.invoice.findFirst({
      where: {
        subscriptionId: subscription.id,
        NOT: { metadata: { path: ['midCycle'], equals: true } },
      },
      orderBy: { createdAt: 'desc' },
      select: { total: true },
    });
    const runRate =
      lastInvoice !== null
        ? Number(lastInvoice.total)
        : (resolved.pricing.baseFee?.amount ?? 0);
    const ceilings = computeFinancialCeilings(runRate);
    const state = checkFinancialCeiling(accrued, ceilings);
    const postpaid = await this.billingMode.isPostpaid(tenantId, metric);

    let midCycleInvoiceId: string | null = null;
    let midCycleInvoiceSkipped = false;
    if (state !== 'ok') {
      await this.audit.record({
        tenantId,
        action:
          state === 'hard'
            ? 'billing.ceiling.hard-breach'
            : 'billing.ceiling.soft-breach',
        entity: 'Subscription',
        entityId: subscription.id,
        after: {
          metric,
          state,
          accruedBdt: accrued,
          runRateBdt: runRate,
          softBdt: ceilings.softBdt,
          hardBdt: ceilings.hardBdt,
          postpaid,
        },
      });
    }
    if (state === 'soft' && postpaid) {
      // Idempotency (money-integrity): the mid-cycle invoice is ONCE per
      // period. The old guard only skipped an OPEN invoice, so once the
      // tenant PAID it the next ceiling tick re-billed the full
      // period-to-date accrual a second time; and two concurrent ticks
      // could both pass the existence check and both create. Now the
      // check + create run in one transaction serialised by an advisory
      // lock keyed on (subscription, period), and ANY non-VOID mid-cycle
      // invoice for the period (OPEN, PAID, DRAFT, UNCOLLECTIBLE) counts
      // as already billed — only a VOIDed one may be re-issued.
      const graceDays = subscription.planVersion.graceDays ?? 7;
      const created = await this.prisma.$transaction(async (tx) => {
        if (typeof (tx as any)?.$executeRaw === 'function') {
          const lockKey = `ceiling-mid-cycle:${subscription.id}:${periodStart.toISOString()}`;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
        }
        const existing = await tx.invoice.findFirst({
          where: {
            subscriptionId: subscription.id,
            status: { not: 'VOID' },
            kind: 'METERED',
            periodStart,
            metadata: { path: ['midCycle'], equals: true },
          },
          select: { id: true },
        });
        if (existing) return null;
        return this.invoices.createInvoice(
          {
            tenantId,
            subscriptionId: subscription.id,
            lines: computed.lines,
            kind: 'METERED',
            metadata: {
              ...(computed.trace as unknown as Record<string, unknown>),
              midCycle: true,
              ceilingState: state,
              idempotencyKey: `ceiling-mid-cycle:${subscription.id}:${periodStart.toISOString()}`,
            },
            periodStart,
            periodEnd,
            dueAt: new Date(now.getTime() + graceDays * 86_400_000),
            notes: 'Mid-cycle invoice — soft financial ceiling reached (E4).',
          },
          undefined,
          tx as any,
        );
      });
      if (!created) {
        midCycleInvoiceSkipped = true;
      } else {
        midCycleInvoiceId = created.id;
        // createInvoice-in-tx defers its audit to the caller (post-commit).
        await this.audit.record({
          tenantId,
          action: 'billing.invoice.create',
          entity: 'Invoice',
          entityId: created.id,
          after: {
            number: created.number,
            total: Number(created.total),
            status: created.status,
            kind: created.kind,
            midCycle: true,
          },
        });
        try {
          await this.mail.sendInvoice({
            to: subscription.tenant.ownerEmail,
            tenantName: subscription.tenant.name,
            invoiceNumber: created.number,
            total: Number(created.total),
            currency: created.currency,
            dueAt: created.dueAt,
            periodLabel: `${formatDhakaDate(periodStart)} to ${formatDhakaDate(periodEnd)}`,
          });
        } catch (error) {
          this.logger.warn(
            `Mid-cycle invoice email failed for ${created.number}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    if (state === 'hard') {
      await this.alertOperators({
        tenantId,
        tenantName: subscription.tenant.name,
        metric,
        accrued,
        ceilings,
      });
    }
    return {
      tenantId,
      metric,
      state,
      runRateBdt: runRate,
      accruedBdt: accrued,
      ceilings,
      postpaid,
      midCycleInvoiceId,
      midCycleInvoiceSkipped,
    };
  }

  /**
   * Hard-ceiling operator alert: one ops mail per ACTIVE superadmin.
   * Per-recipient failures are reported, never silently dropped; a
   * mail failure never turns a hard breach into a service pause.
   */
  private async alertOperators(input: {
    tenantId: string;
    tenantName: string;
    metric: string | null;
    accrued: number;
    ceilings: FinancialCeilings;
  }): Promise<void> {
    const admins = await this.prisma.platformUser.findMany({
      where: { role: 'SUPERADMIN', status: 'ACTIVE' },
      select: { email: true },
    });
    for (const admin of admins as Array<{ email: string }>) {
      try {
        await this.mail.sendOpsAlert({
          to: admin.email,
          subject: `Hard financial ceiling breached: ${input.tenantName} (${input.metric ?? 'fixed'})`,
          text:
            `Tenant ${input.tenantName} (${input.tenantId}) has accrued ৳${input.accrued.toLocaleString('en-US')} ` +
            `against a hard financial ceiling of ৳${input.ceilings.hardBdt.toLocaleString('en-US')} ` +
            `(run rate ৳${input.ceilings.runRateBdt.toLocaleString('en-US')}). ` +
            `Operator review required — this breach never pauses service by itself (Never Pause, G13).`,
        });
      } catch (error) {
        this.logger.warn(
          `Hard-ceiling alert failed for ${admin.email}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
