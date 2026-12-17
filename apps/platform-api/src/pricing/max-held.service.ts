import { Injectable, Optional } from '@nestjs/common';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
} from '../database';
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  runUsageBalance,
  upsertHeldLimitSnapshot,
  usageBalancesEnabled,
} from '../usage/usage.balances.drizzle';
import {
  PRICING_MONEY_CLOSURE,
  latestHeldRow,
  maxHeldForBillingRow,
  maxHeldInPeriodRow,
  pricingMoneyEnabled,
  runPricingMoneySystem,
  snapshotScanRows,
} from './pricing.money.drizzle';

/**
 * Max-held computation for priced limits (R-5, 2C).
 *
 * A priced limit (e.g. extra staff seats) bills on the MAXIMUM held in
 * the period: `fee = max(0, maxHeld − included) × unitPrice`. Holding
 * 6 seats for one day still bills the 6th seat for the period.
 *
 * The counts are gauges, not events, so billing snapshots them once a
 * day (Dhaka day) into HeldLimitSnapshot and takes the max over the
 * period window. A missing reading fails closed — the engine throws
 * rather than billing from a guessed number, so maxHeldInPeriod
 * returns null when no snapshot exists and the caller must not invent
 * one (the daily snapshot job is what fills the gaps).
 */
@Injectable()
export class MaxHeldService {
  constructor(
    private readonly prisma: PlatformPrismaService,
    // usage.balances dual-path (flag OFF = Prisma byte-identical).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  /** The Dhaka calendar day of a timestamp, as a UTC-midnight Date (matches @db.Date). */
  static dhakaDay(at: Date): Date {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Dhaka',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(at);
    const get = (type: string) =>
      Number(parts.find((p) => p.type === type)?.value ?? 0);
    return new Date(Date.UTC(get('year'), get('month') - 1, get('day')));
  }

  /** Record (upsert) today's held count for a limit key. */
  async recordSnapshot(
    tenantId: string,
    limitKey: string,
    held: number,
    at = new Date(),
  ) {
    if (!Number.isInteger(held) || held < 0) {
      throw new Error('held must be a non-negative integer');
    }
    const date = MaxHeldService.dhakaDay(at);
    // usage.balances: system-job upsert + audit in-tx (audit-count
    // gain vs Prisma leg — Boss call at flip). The live-count
    // fetch stays outside this write leg in snapshotPricedLimits.
    if (
      usageBalancesEnabled({
        platformDb: this.platformDb,
        closureFlags: this.closureFlags,
      })
    ) {
      return runUsageBalance(
        { platformDb: this.platformDb, closureFlags: this.closureFlags },
        { job: 'max-held-snapshot' },
        {
          tenantId,
          action: 'usage.max_held.snapshot',
          entity: 'HeldLimitSnapshot',
          entityId: tenantId,
          after: {
            date: date.toISOString().slice(0, 10),
            limitKey,
            held,
          },
        },
        (tx) =>
          upsertHeldLimitSnapshot(tx, tenantId, date, limitKey, held, new Date()),
      );
    }
    return this.prisma.heldLimitSnapshot.upsert({
      where: { tenantId_date_limitKey: { tenantId, date, limitKey } },
      create: { tenantId, date, limitKey, held },
      update: { held },
    });
  }

  /**
   * Max held in [start, end). Null when no snapshot exists in the
   * window — the caller fails closed (never guesses).
   */
  private moneyDeps() {
    return { platformDb: this.platformDb, closureFlags: this.closureFlags };
  }

  private moneyEnabled(): boolean {
    return pricingMoneyEnabled(this.moneyDeps(), PRICING_MONEY_CLOSURE);
  }

  private static dayText(at: Date): string {
    return MaxHeldService.dhakaDay(at).toISOString().slice(0, 10);
  }

  async maxHeldInPeriod(
    tenantId: string,
    limitKey: string,
    start: Date,
    end: Date,
  ): Promise<number | null> {
    // pricing.money P8-C read leg (sentinel rollback, no audit).
    if (this.moneyEnabled()) {
      return runPricingMoneySystem(
        this.moneyDeps(),
        'max-held-read',
        null,
        (tx) =>
          maxHeldInPeriodRow(
            tx,
            tenantId,
            limitKey,
            MaxHeldService.dayText(start),
            MaxHeldService.dayText(end),
          ),
      );
    }
    const rows = await this.prisma.heldLimitSnapshot.findMany({
      where: {
        tenantId,
        limitKey,
        date: {
          gte: MaxHeldService.dhakaDay(start),
          lt: MaxHeldService.dhakaDay(end),
        },
      },
      select: { held: true },
    });
    if (rows.length === 0) return null;
    return Math.max(...rows.map((row) => row.held));
  }

  /** Latest snapshot at or before `at` — the fallback when a period has no snapshots yet. */
  async latestHeldAt(
    tenantId: string,
    limitKey: string,
    at: Date,
  ): Promise<number | null> {
    if (this.moneyEnabled()) {
      return runPricingMoneySystem(
        this.moneyDeps(),
        'max-held-read',
        null,
        (tx) =>
          latestHeldRow(tx, tenantId, limitKey, MaxHeldService.dayText(at)),
      );
    }
    const rows = await this.prisma.heldLimitSnapshot.findMany({
      where: {
        tenantId,
        limitKey,
        date: { lte: MaxHeldService.dhakaDay(at) },
      },
      orderBy: { date: 'desc' },
      take: 1,
      select: { held: true },
    });
    return rows.length > 0 ? rows[0].held : null;
  }

  /**
   * Max held for a whole period, with the latest-snapshot fallback:
   * a period with no daily snapshots yet (e.g. the job has not run)
   * falls back to the latest snapshot at or before the period end, so
   * billing can proceed on a real reading. Still null when no reading
   * exists anywhere — the engine then throws, fail-closed.
   */
  async maxHeldForBilling(
    tenantId: string,
    limitKey: string,
    start: Date,
    end: Date,
  ): Promise<number | null> {
    // One read leg for max+fallback (Prisma ran two queries).
    if (this.moneyEnabled()) {
      return runPricingMoneySystem(
        this.moneyDeps(),
        'max-held-read',
        null,
        (tx) =>
          maxHeldForBillingRow(
            tx,
            tenantId,
            limitKey,
            MaxHeldService.dayText(start),
            MaxHeldService.dayText(end),
          ),
      );
    }
    const inPeriod = await this.maxHeldInPeriod(tenantId, limitKey, start, end);
    if (inPeriod !== null) return inPeriod;
    return this.latestHeldAt(tenantId, limitKey, end);
  }

  /**
   * Snapshot every tenant that has priced limits configured, using the
   * caller's live-count fetcher (the tenant backend's current held
   * counts, via PricingService.fetchPeriodUsage). Returns per-tenant
   * counts; a fetcher failure for one tenant is reported, never thrown
   * — the next daily tick retries it.
   */
  async snapshotPricedLimits(
    fetcher: (tenantId: string, slug: string) => Promise<Record<string, number>>,
    now = new Date(),
  ): Promise<{
    tenantsChecked: number;
    snapshotsRecorded: number;
    errors: string[];
  }> {
    // pricing.money P8-C: scan leg in tx; the live-count
    // fetcher stays outside, per-tenant recordSnapshot keeps
    // its own usage.balances gate (separate ops, no tx split).
    const subscriptions = this.moneyEnabled()
      ? (
          await runPricingMoneySystem(
            this.moneyDeps(),
            'max-held-snapshot-scan',
            null,
            (tx) => snapshotScanRows(tx),
          )
        ).map((row) => ({
          tenantId: row.tenantId,
          tenant: { slug: row.slug },
          planVersion: { pricing: row.pricing },
        }))
      : await this.prisma.subscription.findMany({
          where: { status: { in: ['ACTIVE', 'TRIAL', 'PAST_DUE'] } },
          select: {
            tenantId: true,
            tenant: { select: { slug: true } },
            planVersion: { select: { pricing: true } },
          },
        });
    let tenantsChecked = 0;
    let snapshotsRecorded = 0;
    const errors: string[] = [];
    for (const sub of subscriptions) {
      const pricing = (sub.planVersion?.pricing ?? {}) as {
        pricedLimits?: Array<{ limitKey: string }>;
      };
      const keys = (pricing.pricedLimits ?? []).map((entry) => entry.limitKey);
      if (keys.length === 0) continue;
      tenantsChecked += 1;
      try {
        const counts = await fetcher(sub.tenantId, sub.tenant.slug);
        for (const key of keys) {
          const held = counts[key];
          if (typeof held !== 'number' || !Number.isFinite(held) || held < 0) {
            continue;
          }
          await this.recordSnapshot(sub.tenantId, key, Math.floor(held), now);
          snapshotsRecorded += 1;
        }
      } catch (error) {
        errors.push(
          `${sub.tenantId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { tenantsChecked, snapshotsRecorded, errors };
  }
}
