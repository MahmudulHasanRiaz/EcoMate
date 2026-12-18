import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  EMPTY_SWU_COUNTERS,
  SWU_WEIGHTS,
  SWU_WEIGHTS_VERSION,
  SwuCounters,
  computeSwu,
} from '@ecomate/shared-types';
import {
  dhakaDateString,
  startOfDhakaDay,
  startOfDhakaMonth,
} from '../../common/utils/dhaka-time';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PrismaService } from '../../prisma/prisma.service';
import { UsageWindow } from '../tenant-limits.service';
import { SwuCounterField } from './storefront-meter.classify';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  EntitlementsDrizzleRepository,
  selectEntitlementsReads,
  selectEntitlementsWrites,
} from '../entitlements-drizzle.repository';

/**
 * SWU meter service — the backend half of the SWU counting point
 * (pricing 2A; v2.1 §2.1 V2-S1, add. 1 §1.7.3).
 *
 * Two aggregate counters per tenant per day — renders (from the
 * storefront proxy) and misses by tier / API calls / enumeration
 * (classified at the backend by the interceptor) — are all the billing
 * formula needs: addition is commutative, so no per-render joining is
 * ever required. The binary R_u/R_c split is retired as a billing
 * input; the V13 cache-hit ratio (warm renders ÷ all renders) is a
 * reporting metric fed by a sampled trace, not by these counters.
 *
 * Hot-path cost: the interceptor only bumps an in-memory bucket
 * (nanoseconds). A 60s timer flushes deltas to `SwuDailyCounter` with
 * increment-upserts, so a crash loses at most 60s of counts — an
 * undercount, i.e. the safe direction for the tenant. The flush runs
 * outside any request scope, so each tenant's write is wrapped in
 * `runWithTenant` (the Prisma proxy routes by ALS tenant id, and the
 * per-tenant client carries `app.tenant_id` for RLS).
 *
 * Weights are the ASSUMPTION set from @ecomate/shared-types (single
 * source of truth with the platform-api rate card). The k6 benchmark
 * (MP-2) + 30 days of Tier-1 metering re-derive them; until then the
 * SWU rate stays assumption-grade / EXAMPLE (G5 — HOLD THE PRICES).
 */
export const SWU_FLUSH_INTERVAL_MS = 60_000;

export interface SwuUsage {
  /** Raw counters summed over the window. */
  counters: SwuCounters;
  /** Billable SWU for the window, at the weights in force. */
  swu: number;
  weightsVersion: string;
  from: Date;
  to: Date;
}

/**
 * Daily-counter window rule: counters are per Dhaka day, so a window
 * boundary mid-day cannot split a day. The window includes every Dhaka
 * day it overlaps — the whole boundary day, not a fraction of it. For
 * the normal case (Dhaka-month billing windows) this is exact; for a
 * mid-period close-out it counts the full boundary days. Documented
 * here so a future reviewer does not "fix" it into a silent undercount.
 */
export function dhakaDayRange(window?: UsageWindow): {
  from: Date;
  to?: Date;
} {
  const from = window?.from ?? startOfDhakaMonth();
  const fromDay = startOfDhakaDay(from);
  if (!window?.to) return { from: fromDay };
  // Last included day = the Dhaka day containing (to − 1ms); the
  // exclusive bound is the start of the next day.
  const lastDay = startOfDhakaDay(new Date(window.to.getTime() - 1));
  return {
    from: fromDay,
    to: new Date(lastDay.getTime() + 24 * 60 * 60 * 1000),
  };
}

type BucketKey = string;

function bucketKey(tenantId: string, date: string): BucketKey {
  return `${tenantId}|${date}`;
}

@Injectable()
export class StorefrontMeterService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StorefrontMeterService.name);
  /** In-memory buckets, keyed `${tenantId}|${YYYY-MM-DD Dhaka}`. */
  private readonly buckets = new Map<BucketKey, SwuCounters>();
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly drizzleReads?: EntitlementsDrizzleRepository;

  /**
   * Optional DatabaseService/ClosureFlagsService: flag-off and
   * existing specs keep the Prisma path (fail-to-Prisma). The
   * flush increment-upsert is a write closure and stays
   * Prisma-pinned; only getSwuUsage reads are dual-path
   * ('entitlements.reads', packet13-C).
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new EntitlementsDrizzleRepository(database)
      : undefined;
  }

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.flushTimer = setInterval(() => {
      void this.flush().catch((error) => {
        this.logger.error(
          `SWU flush failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, SWU_FLUSH_INTERVAL_MS);
    this.flushTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  /**
   * Record `units` of one counter for a tenant on a Dhaka day
   * (default: today). In-memory only — the flush timer persists.
   * Never throws: metering must never break a storefront request.
   */
  record(
    tenantId: string,
    field: SwuCounterField,
    units = 1,
    date: string = dhakaDateString(),
  ): void {
    try {
      if (!tenantId || !Number.isInteger(units) || units <= 0) return;
      const key = bucketKey(tenantId, date);
      const bucket = this.buckets.get(key) ?? { ...EMPTY_SWU_COUNTERS };
      bucket[field] += units;
      this.buckets.set(key, bucket);
    } catch {
      // Metering is best-effort on the hot path; a failure here must
      // never propagate into the request that triggered it.
    }
  }

  /** Record a whole counter batch (the storefront proxy flush). */
  recordBatch(
    tenantId: string,
    counters: Partial<SwuCounters>,
    date: string = dhakaDateString(),
  ): void {
    // Whitelist: an unknown key (typo, or a forged ingest body) must
    // never reach the Prisma upsert spread — an unknown field there
    // would fail every flush and wedge the bucket forever.
    const known: Array<keyof SwuCounters> = [
      'renders',
      'missHeavy',
      'missMedium',
      'missLight',
      'apiCalls',
      'enumUnits',
    ];
    for (const field of known) {
      const units = counters[field];
      if (typeof units !== 'number') continue;
      this.record(tenantId, field, Math.floor(units), date);
    }
  }

  /**
   * Flush all in-memory buckets to `SwuDailyCounter` (increment-upsert
   * per tenant-day). Buckets are drained first, so a retry after a
   * partial failure cannot double-count. Returns the flushed count.
   */
  async flush(): Promise<{ bucketsFlushed: number }> {
    const entries = [...this.buckets.entries()];
    this.buckets.clear();
    let flushed = 0;
    for (const [key, counters] of entries) {
      const separator = key.lastIndexOf('|');
      const tenantId = key.slice(0, separator);
      const date = key.slice(separator + 1);
      try {
        // packet20e 'entitlements.writes': atomic increment-
        // upsert; drain-first above + requeue below unchanged,
        // so exactly-once holds on either path.
        const writeRepo = selectEntitlementsWrites(
          this.flags,
          this.drizzleReads,
          tenantId,
        );
        if (writeRepo) {
          await writeRepo.flushSwuWrite(tenantId, date, counters);
        } else {
          await runWithTenant({ tenantId, slug: '' }, () =>
            this.prisma.swuDailyCounter.upsert({
              where: { tenantId_date: { tenantId, date: new Date(date) } },
              create: { tenantId, date: new Date(date), ...counters },
              update: {
                renders: { increment: counters.renders },
                missHeavy: { increment: counters.missHeavy },
                missMedium: { increment: counters.missMedium },
                missLight: { increment: counters.missLight },
                apiCalls: { increment: counters.apiCalls },
                enumUnits: { increment: counters.enumUnits },
              },
            }),
          );
        }
        flushed += 1;
      } catch (error) {
        // Re-queue the bucket: dropping counts silently would
        // under-bill without a trace. The next flush retries it.
        this.logger.error(
          `SWU flush failed for tenant ${tenantId} on ${date}: ${error instanceof Error ? error.message : String(error)}`,
        );
        const existing = this.buckets.get(key) ?? { ...EMPTY_SWU_COUNTERS };
        for (const field of Object.keys(counters) as Array<keyof SwuCounters>) {
          existing[field] += counters[field];
        }
        this.buckets.set(key, existing);
      }
    }
    return { bucketsFlushed: flushed };
  }

  /** Test/ops hook: how many buckets are waiting to flush. */
  pendingBuckets(): number {
    return this.buckets.size;
  }

  /**
   * Billable SWU for a window (default: the Dhaka calendar month).
   * Reads the persisted counters — the in-memory buckets are NOT
   * included, so a caller that needs the live count flushes first
   * (the billing path flushes before reading; the console snapshot
   * tolerates up to 60s of lag and says so in its note).
   */
  async getSwuUsage(window?: UsageWindow): Promise<SwuUsage> {
    // Same window rule as the D4 sync meter: an explicit window, else
    // the Dhaka calendar month to date — widened to whole overlapping
    // Dhaka days (dhakaDayRange), because daily counters cannot split
    // a day.
    const range = dhakaDayRange(window);
    const from = range.from;
    const to = range.to;
    const drizzle = selectEntitlementsReads(this.flags, this.drizzleReads);
    if (drizzle) {
      const counters: SwuCounters = {
        ...EMPTY_SWU_COUNTERS,
        ...(await drizzle.repository.swuCounterSums(
          drizzle.tenantId,
          from,
          to ?? null,
        )),
      };
      return {
        counters,
        swu: computeSwu(counters, SWU_WEIGHTS),
        weightsVersion: SWU_WEIGHTS_VERSION,
        from,
        to: window?.to ?? new Date(),
      };
    }
    const rows = await this.prisma.swuDailyCounter.findMany({
      where: {
        date: to ? { gte: from, lt: to } : { gte: from },
      },
      select: {
        renders: true,
        missHeavy: true,
        missMedium: true,
        missLight: true,
        apiCalls: true,
        enumUnits: true,
      },
    });
    const counters: SwuCounters = { ...EMPTY_SWU_COUNTERS };
    for (const row of rows) {
      counters.renders += row.renders;
      counters.missHeavy += row.missHeavy;
      counters.missMedium += row.missMedium;
      counters.missLight += row.missLight;
      counters.apiCalls += row.apiCalls;
      counters.enumUnits += row.enumUnits;
    }
    return {
      counters,
      swu: computeSwu(counters, SWU_WEIGHTS),
      weightsVersion: SWU_WEIGHTS_VERSION,
      from,
      to: window?.to ?? new Date(),
    };
  }
}
