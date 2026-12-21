import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectPlatformDatabase, PlatformDatabaseService } from '../database';
import { hasActivePostpaidGrant } from '../billing/billing.drizzle';
import { advisoryXactLockRow, ceilingBreachRecordedRow, ceilingSubscriptionRow, existingMidCycleInvoiceRow, lastNonMidCycleInvoiceTotalRow, maxHeldForBillingRow, mintInvoiceRow, pricingMoneyTextFromNumber, resolveSubscriptionPricingRow, runPricingMoneySystem, superadminEmailsRow } from './pricing.money.drizzle';
import { AuditService } from '../common/audit.service';
import { PlatformMailService } from '../common/platform-mail.service';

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
    
    private readonly audit: AuditService,
    private readonly mail: PlatformMailService,
    private readonly pricing: PricingService,
    private readonly invoices: InvoiceService,
    private readonly billingMode: BillingModeService,
    private readonly maxHeld: MaxHeldService,
    // pricing.money P8-C dual-path (flag OFF = Prisma
    // byte-identical). Optional for direct-construction specs.
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  private moneyDeps() {
    return { platformDb: this.platformDb,  };
  }

  async checkTenant(tenantId: string): Promise<CeilingCheckResult> {
    return this.checkTenantSql(tenantId);
  }

  /**
   * pricing.money P8-C: DB legs in tx, external usage fetch
   * OUTSIDE any tx, mail post-commit. Leg 1 (read snapshot,
   * sentinel rollback, no audit): subscription + resolved
   * pricing + held limits + run-rate anchor + postpaid grant +
   * superadmin emails. Leg 2 (only on breach, D1 audit in-tx):
   * breach audit + advisory-locked once-per-period mid-cycle
   * mint. Prisma wrote breach + billing.invoice.create as two
   * audit rows; here one D1 row carries the breach action with
   * the invoice in `after` (audit-count divergence, Boss call).
   * State is decided from leg-1 snapshot + live usage exactly
   * as Prisma; leg 2 re-checks only the mid-cycle existence
   * under the advisory lock, as Prisma did.
   */
  private async checkTenantSql(
    tenantId: string,
  ): Promise<CeilingCheckResult> {
    const now = new Date();
    const leg = await runPricingMoneySystem(
      this.moneyDeps(),
      'ceiling-check',
      null,
      async (tx) => {
        const subscription = await ceilingSubscriptionRow(tx, tenantId);
        if (!subscription) return null;
        const resolved = await resolveSubscriptionPricingRow(
          tx,
          subscription.id,
          subscription.planVersion,
          now,
        );
        if (!resolved) return null;
        const metric = resolved.pricing.metering?.metric ?? null;
        const heldLimits: Record<string, number> = {};
        const pricedLimits =
          parsePricingDocument(subscription.planVersion.pricing)
            .pricedLimits ?? [];
        for (const limit of pricedLimits) {
          const held = await maxHeldForBillingRow(
            tx,
            tenantId,
            limit.limitKey,
            MaxHeldService.dhakaDay(subscription.currentPeriodStart)
              .toISOString()
              .slice(0, 10),
            MaxHeldService.dhakaDay(subscription.currentPeriodEnd)
              .toISOString()
              .slice(0, 10),
          );
          if (held === null) {
            throw new Error(
              `No held reading for priced limit "${limit.limitKey}" — refusing to assess ceilings from a guessed number`,
            );
          }
          heldLimits[limit.limitKey] = held;
        }
        const lastTotal = metric
          ? await lastNonMidCycleInvoiceTotalRow(tx, subscription.id)
          : null;
        const postpaid = metric
          ? await hasActivePostpaidGrant(tx, tenantId, metric)
          : false;
        const adminEmails = await superadminEmailsRow(tx);
        // One hard-breach record + operator alert per period: a
        // tenant parked over the ceiling must not re-mail every
        // operator on every job tick.
        const hardBreachRecorded = await ceilingBreachRecordedRow(
          tx,
          tenantId,
          'billing.ceiling.hard-breach',
          subscription.currentPeriodStart,
        );
        return {
          subscription,
          resolved,
          metric,
          heldLimits,
          lastTotal,
          postpaid,
          adminEmails,
          hardBreachRecorded: hardBreachRecorded !== null,
        };
      },
    );
    if (!leg) {
      throw new NotFoundException('Tenant has no subscription');
    }
    const { subscription, resolved, metric } = leg;
    const periodStart = subscription.currentPeriodStart;
    const periodEnd = subscription.currentPeriodEnd;
    if (!metric || !resolved.pricing.metering) {
      const baseFee = resolved.pricing.baseFee?.amount ?? 0;
      const ceilings = computeFinancialCeilings(baseFee, baseFee);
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
    // External usage fetch: outside any tx (never guessed).
    const usage = await this.pricing.fetchPeriodUsage(
      tenantId,
      subscription.tenant.slug,
      periodStart,
      now,
    );
    const computed = PricingEngine.compute({
      pricing: resolved.pricing,
      sources: resolved.sources,
      addOns: resolved.addOns,
      usage,
      heldLimits: leg.heldLimits,
      period: { start: periodStart, end: periodEnd },
      planName: subscription.planVersion.planName,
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
    const runRate =
      leg.lastTotal !== null
        ? Number(leg.lastTotal)
        : (resolved.pricing.baseFee?.amount ?? 0);
    // Contracted fixed total = the same pricing at zero usage (plan
    // base fee + add-on fees + metered minimums; priced-limit excess
    // zeroed). Accrued includes it, so ceiling floors are headroom
    // above it — fixed charges alone can never breach, only
    // usage-driven accrual can. (A ৳0-coupon last invoice anchors the
    // run rate at ~0 while Advanced + all add-ons fix > ৳10,000.)
    const zeroUsage: Record<string, number> = {};
    for (const key of Object.keys(usage)) zeroUsage[key] = 0;
    const zeroHeld: Record<string, number> = {};
    for (const key of Object.keys(leg.heldLimits)) zeroHeld[key] = 0;
    const fixedTotal = PricingEngine.compute({
      pricing: resolved.pricing,
      sources: resolved.sources,
      addOns: resolved.addOns,
      usage: zeroUsage,
      heldLimits: zeroHeld,
      period: { start: periodStart, end: periodEnd },
      planName: subscription.planVersion.planName,
      intervalLabel:
        subscription.planVersion.interval === 'ONE_TIME'
          ? 'one-time'
          : subscription.planVersion.interval === 'YEARLY'
            ? 'yearly'
            : subscription.planVersion.interval === 'CUSTOM'
              ? `${subscription.planVersion.intervalDays ?? 30}-day`
              : 'monthly',
      periodLabel: `${formatDhakaDate(periodStart)} to ${formatDhakaDate(periodEnd)}`,
    }).total;
    const ceilings = computeFinancialCeilings(runRate, fixedTotal);
    const state = checkFinancialCeiling(accrued, ceilings);
    const postpaid = leg.postpaid;
    let midCycleInvoiceId: string | null = null;
    let midCycleInvoiceSkipped = false;
    // Hard breach already recorded this period: no fresh audit
    // row, no repeat operator mail. Soft still runs (its mid-cycle
    // mint is separately once-per-period).
    const hardAlreadyRecorded = state === 'hard' && leg.hardBreachRecorded;
    if (state !== 'ok' && !hardAlreadyRecorded) {
      const graceDays = subscription.planVersion.graceDays ?? 7;
      const writeLeg = await runPricingMoneySystem(
        this.moneyDeps(),
        'ceiling-check',
        ({ created, skipped }) => ({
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
            fixedTotalBdt: ceilings.fixedTotalBdt,
            softBdt: ceilings.softBdt,
            hardBdt: ceilings.hardBdt,
            postpaid,
            ...(created
              ? {
                  midCycleInvoiceId: created.id,
                  midCycleInvoiceNumber: created.number,
                  midCycleInvoiceTotal: Number(created.total),
                }
              : {}),
            ...(skipped ? { midCycleInvoiceSkipped: true } : {}),
          },
        }),
        async (tx) => {
          if (state !== 'soft' || !postpaid) {
            return { created: null, skipped: false };
          }
          await advisoryXactLockRow(
            tx,
            `ceiling-mid-cycle:${subscription.id}:${periodStart.toISOString()}`,
          );
          const existing = await existingMidCycleInvoiceRow(
            tx,
            subscription.id,
            periodStart,
          );
          if (existing) return { created: null, skipped: true };
          const created = await mintInvoiceRow(tx, {
            tenantId,
            subscriptionId: subscription.id,
            lines: computed.lines.map((line) => ({
              description: line.description,
              quantity: line.quantity,
              unitPriceText: pricingMoneyTextFromNumber(line.unitPrice),
            })),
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
            now,
          });
          return { created, skipped: false };
        },
      );
      if (writeLeg.skipped) {
        midCycleInvoiceSkipped = true;
      } else if (writeLeg.created) {
        const created = writeLeg.created;
        midCycleInvoiceId = created.id;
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
    if (state === 'hard' && !hardAlreadyRecorded) {
      await this.alertOperators({
        tenantName: subscription.tenant.name,
        accrued,
        ceilings,
        emails: leg.adminEmails,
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
    tenantName: string;
    accrued: number;
    ceilings: FinancialCeilings;
    /** Pre-read in the SQL leg; absent = Prisma read (flag OFF). */
    emails?: string[];
  }): Promise<void> {
    const admins = (input.emails ?? []).map((email) => ({ email }));
    for (const admin of admins as Array<{ email: string }>) {
      try {
        await this.mail.sendOpsAlert({
          to: admin.email,
          // Tenant by name only — no raw ids / metric keys in mail.
          subject: `Hard financial ceiling breached: ${input.tenantName}`,
          text:
            `${input.tenantName} has accrued ৳${input.accrued.toLocaleString('en-US')} ` +
            `against a hard financial ceiling of ৳${input.ceilings.hardBdt.toLocaleString('en-US')} ` +
            `(fixed ৳${input.ceilings.fixedTotalBdt.toLocaleString('en-US')}, ` +
            `run rate ৳${input.ceilings.runRateBdt.toLocaleString('en-US')}). ` +
            `Operator review required — this breach never pauses service by itself. ` +
            `This alert is sent once per billing period.`,
        });
      } catch (error) {
        this.logger.warn(
          `Hard-ceiling alert failed for ${admin.email}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
