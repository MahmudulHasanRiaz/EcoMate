import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  dhakaDateString,
  startOfDhakaDay,
  startOfDhakaMonth,
} from '../../common/utils/dhaka-time';
import type { UsageWindow } from '../tenant-limits.service';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  EntitlementsDrizzleRepository,
  selectEntitlementsReads,
  selectEntitlementsWrites,
} from '../entitlements-drizzle.repository';

/**
 * Storage-period meter — U4 (v2.1 §4.5a).
 *
 * Unit: GB-month = the AVERAGE of daily gauges over the billing window.
 * A point-in-time `storage_mb` count cannot bill a period: a tenant who
 * holds 100 GB for one day and 1 GB for the rest must not pay for 100 GB
 * all month. One `StorageDailyGauge` row per tenant per Dhaka day,
 * written by the daily `storage-gauge` job (00:05 Dhaka, records the
 * completed day); the meter averages the gauges present in the window.
 *
 * Missing gauges are disclosed, never silently treated as zero:
 * - some gauges present → average over the gauged days only, with
 *   `gaugeDays`/`windowDays` so the caller can see the coverage;
 * - NO gauge at all → fall back to the live point-in-time count and say
 *   so (`fallbackUsed: true`). The fallback exists so the console can
 *   show a figure before the first gauge lands; billing must never
 *   silently price a fallback figure as if it were measured.
 *
 * `Media` has no deletedAt (hard deletes), so a past day's storage can
 * never be reconstructed — a missed gauge day stays missed. That is why
 * the job is daily and idempotent (upsert), not a month-end rollup.
 */
export const STORAGE_GAUGE_QUEUE = 'metering';
export const STORAGE_GAUGE_JOB = 'storage-gauge';
export const STORAGE_GAUGE_CRON = '5 0 * * *';
export const STORAGE_GAUGE_TZ = 'Asia/Dhaka';

export const BYTES_PER_GB = 1024 * 1024 * 1024;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface StorageGbMonths {
  /** Average GB held over the window (GB-months for the period). */
  gbMonths: number;
  /** Days in the window that have a gauge. */
  gaugeDays: number;
  /** Dhaka days in the window. */
  windowDays: number;
  /** True when no gauge existed and the live count was used instead. */
  fallbackUsed: boolean;
  from: Date;
  to: Date | null;
}

@Injectable()
export class StorageGaugeService {
  private readonly logger = new Logger(StorageGaugeService.name);
  private readonly drizzleReads?: EntitlementsDrizzleRepository;

  /**
   * Optional DatabaseService/ClosureFlagsService: flag-off and
   * existing specs keep the Prisma path (fail-to-Prisma).
   * recordDailyGauge is a write closure and stays Prisma-pinned;
   * only getStorageGbMonths reads are dual-path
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

  /**
   * Record (or re-record) one day's gauge: the tenant's total stored
   * bytes at call time. Idempotent — a re-run overwrites the same day
   * instead of double-counting, so a fix-up re-run corrects history.
   */
  async recordDailyGauge(
    tenantId: string,
    date: string = dhakaDateString(new Date(Date.now() - 86_400_000)),
  ): Promise<{ date: string; bytes: bigint }> {
    if (!tenantId || !DATE_RE.test(date)) {
      throw new Error(
        `recordDailyGauge requires a tenantId and a YYYY-MM-DD date, got ${date}`,
      );
    }
    const day = new Date(date);
    // packet20e 'entitlements.writes': media SUM + gauge upsert
    // as one withTenant tx; overwrite-idempotent either path.
    const writeRepo = selectEntitlementsWrites(
      this.flags,
      this.drizzleReads,
      tenantId,
    );
    const bytes = writeRepo
      ? await writeRepo.recordDailyGaugeWrite(tenantId, date)
      : await runWithTenant({ tenantId, slug: '' }, async () => {
          const aggregate = await this.prisma.media.aggregate({
            _sum: { size: true },
          });
          const total = aggregate._sum.size ?? 0;
          const bytes = BigInt(total);
          await this.prisma.storageDailyGauge.upsert({
            where: { tenantId_date: { tenantId, date: day } },
            create: { tenantId, date: day, bytes },
            update: { bytes },
          });
          return bytes;
        });
    this.logger.debug(`storage gauge recorded for ${tenantId} on ${date}`);
    return { date, bytes };
  }

  /** Average stored GB over the window (default: current Dhaka month). */
  async getStorageGbMonths(window?: UsageWindow): Promise<StorageGbMonths> {
    const { from, to } = storageWindowRange(window);
    const drizzle = selectEntitlementsReads(this.flags, this.drizzleReads);
    if (drizzle) {
      const windowDays = Math.max(
        1,
        Math.round((to.getTime() - from.getTime()) / 86_400_000),
      );
      const aggregate = await drizzle.repository.storageGaugeAggregate(
        drizzle.tenantId,
        from,
        to,
      );
      if (aggregate.gaugeDays === 0) {
        const bytes = await drizzle.repository.mediaBytes(drizzle.tenantId);
        return {
          gbMonths: bytes / BYTES_PER_GB,
          gaugeDays: 0,
          windowDays,
          fallbackUsed: true,
          from,
          to,
        };
      }
      const avgBytes = Number(aggregate.totalBytes) / aggregate.gaugeDays;
      return {
        gbMonths: avgBytes / BYTES_PER_GB,
        gaugeDays: aggregate.gaugeDays,
        windowDays,
        fallbackUsed: false,
        from,
        to,
      };
    }
    const rows = await this.prisma.storageDailyGauge.findMany({
      where: { date: { gte: from, lt: to } },
      select: { bytes: true },
    });
    const windowDays = Math.max(
      1,
      Math.round((to.getTime() - from.getTime()) / 86_400_000),
    );
    if (rows.length === 0) {
      // No gauge has ever landed (new tenant, or the job has not run
      // yet). Fall back to the live count and SAY SO — never present a
      // point-in-time figure as a measured period average.
      const aggregate = await this.prisma.media.aggregate({
        _sum: { size: true },
      });
      const bytes = aggregate._sum.size ?? 0;
      return {
        gbMonths: bytes / BYTES_PER_GB,
        gaugeDays: 0,
        windowDays,
        fallbackUsed: true,
        from,
        to,
      };
    }
    const totalBytes = rows.reduce((sum, row) => sum + row.bytes, 0n);
    const avgBytes = Number(totalBytes) / rows.length;
    return {
      gbMonths: avgBytes / BYTES_PER_GB,
      gaugeDays: rows.length,
      windowDays,
      fallbackUsed: false,
      from,
      to,
    };
  }
}

/**
 * Window rule (same as the SWU daily-counter window): gauges are per
 * Dhaka day, so a window boundary mid-day cannot split a day. The range
 * covers every whole Dhaka day the window overlaps. Without a window,
 * the current Dhaka month to date (open-ended: up to tomorrow's start,
 * so today's gauge counts if it has landed).
 */
export function storageWindowRange(window?: UsageWindow): {
  from: Date;
  to: Date;
} {
  const from = window?.from
    ? startOfDhakaDay(window.from)
    : startOfDhakaMonth();
  if (!window?.to) {
    const tomorrow = startOfDhakaDay(new Date(Date.now() + 86_400_000));
    return { from, to: tomorrow };
  }
  const lastDay = startOfDhakaDay(new Date(window.to.getTime() - 1));
  return { from, to: new Date(lastDay.getTime() + 86_400_000) };
}
