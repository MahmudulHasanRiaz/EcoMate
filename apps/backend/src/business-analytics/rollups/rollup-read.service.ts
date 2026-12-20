/**
 * Analytics daily rollup — read service (Chunk 1, Piece E).
 *
 * The ONLY read path Pieces B (business-analytics) and C (dashboard)
 * need: per-day rollup rows and range sums over the precomputed table.
 * Range reads are small index scans on (tenantId, date[, channel/status])
 * — no order-history load, no computePnl re-run.
 *
 * Coverage contract: a (tenant, day) with no rows means "not yet rolled
 * up", NOT zero. Callers that need exact P&L for a day must check
 * coverage (see `coverage()`) and fall back to the live computePnl path
 * for uncovered days; silently treating missing days as zero would
 * under-report. The refresh service's backfill + 6h trailing refresh is
 * what closes coverage; the reader never invents rows.
 *
 * Money leaves here as plain numbers (Decimal → Number). All stored
 * values are 2dp Decimals; summation is done in integer cents and
 * rounded back to 2dp so a range sum foots exactly (see sumRollupRows).
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  BusinessAnalyticsDrizzleRepository,
  selectBusinessAnalyticsReads,
} from '../business-analytics-drizzle.repository';
import {
  dhakaDayDateFromKey,
  sumRollupRows,
  type DailyRollupRow,
  type RollupTotals,
} from './rollup-derive';

export interface RollupReadQuery {
  /** Inclusive Dhaka day 'YYYY-MM-DD'. */
  startDay: string;
  /** Inclusive Dhaka day 'YYYY-MM-DD'. */
  endDay: string;
  /** Current-status filter (snapshot semantics — see schema docblock). */
  status?: string;
  /** Resolved channel string filter. */
  channel?: string;
}

export interface RollupCoverage {
  startDay: string;
  endDay: string;
  /** Days in range with at least one rollup row. */
  coveredDays: string[];
  /** Days in range with no rollup rows at all. */
  missingDays: string[];
  covered: boolean;
}

@Injectable()
export class AnalyticsDailyRollupReadService {
  constructor(
    private readonly prisma: PrismaService,
    // Drizzle read path (packet12-A, 'business-analytics.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new BusinessAnalyticsDrizzleRepository(database)
      : undefined;
  }
  private readonly drizzleReads?: BusinessAnalyticsDrizzleRepository;
  private drizzleRead() {
    return selectBusinessAnalyticsReads(this.flags, this.drizzleReads);
  }

  /** Per-day rollup rows in range (one row per status × channel). */
  async getDailyRollups(query: RollupReadQuery): Promise<DailyRollupRow[]> {
    const d = this.drizzleRead();
    const rows = (await (d
      ? d.repository.dailyRollups(
          d.tenantId,
          dhakaDayDateFromKey(query.startDay),
          dhakaDayDateFromKey(query.endDay),
          query.status,
          query.channel,
        )
      : this.prisma.analyticsDailyRollup.findMany({
              where: {
                date: {
                  gte: dhakaDayDateFromKey(query.startDay),
                  lte: dhakaDayDateFromKey(query.endDay),
                },
                ...(query.status ? { status: query.status } : {}),
                ...(query.channel ? { channel: query.channel } : {}),
              },
              orderBy: [{ date: 'asc' }, { status: 'asc' }, { channel: 'asc' }],
            }))) as any;
    return rows.map((r: any): DailyRollupRow => {
      const out: any = {
        date: r.date,
        status: r.status,
        channel: r.channel,
      };
      for (const k of Object.keys(r)) {
        if (
          k === 'id' ||
          k === 'tenantId' ||
          k === 'createdAt' ||
          k === 'updatedAt'
        ) {
          continue;
        }
        const v = r[k];
        out[k] =
          v !== null &&
          typeof v === 'object' &&
          typeof v.toNumber === 'function'
            ? v.toNumber()
            : v;
      }
      return out as DailyRollupRow;
    });
  }

  /** Range totals: summed rollup primitives + derived net/gross profit. */
  async sumRange(query: RollupReadQuery): Promise<RollupTotals> {
    const rows = await this.getDailyRollups(query);
    return sumRollupRows(rows);
  }

  /**
   * Which days in the range have rollup rows. Exactness rule: only use
   * sumRange() as a P&L replacement for days in coveredDays; fall back
   * to the live path for missingDays.
   */
  async coverage(query: RollupReadQuery): Promise<RollupCoverage> {
    const d = this.drizzleRead();
    const rows = (await (d
      ? d.repository.rollupDates(
          d.tenantId,
          dhakaDayDateFromKey(query.startDay),
          dhakaDayDateFromKey(query.endDay),
        )
      : this.prisma.analyticsDailyRollup.findMany({
          where: {
            date: {
              gte: dhakaDayDateFromKey(query.startDay),
              lte: dhakaDayDateFromKey(query.endDay),
            },
          },
          select: { date: true },
          distinct: ['date'],
        }))) as any;
    const covered = new Set(
      rows.map((r: any) =>
        r.date instanceof Date
          ? r.date.toISOString().slice(0, 10)
          : String(r.date).slice(0, 10),
      ),
    );
    const missingDays: string[] = [];
    const coveredDays: string[] = [];
    let cur = dhakaDayDateFromKey(query.startDay);
    const end = dhakaDayDateFromKey(query.endDay);
    while (cur.getTime() <= end.getTime()) {
      // date is stored as UTC midnight of the Dhaka day; the ISO date
      // part IS the Dhaka day key by construction (see dhakaDayDate).
      const key = cur.toISOString().slice(0, 10);
      if (covered.has(key)) coveredDays.push(key);
      else missingDays.push(key);
      cur = new Date(cur.getTime() + 24 * 60 * 60 * 1000);
    }
    return {
      startDay: query.startDay,
      endDay: query.endDay,
      coveredDays,
      missingDays,
      covered: missingDays.length === 0,
    };
  }
}
