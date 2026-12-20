import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  SecurityDashboardDrizzleRepository,
  selectSecurityAggregator,
} from './security-dashboard-drizzle.repository';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../../common/lane-d-pinned-drizzle.repository';

/**
 * Periodic aggregation recalculation and retention cleanup.
 *
 * Handles two concerns:
 *  1. Recalculate hourly/daily/block aggregates from raw events
 *     (runs as a fallback to ensure accuracy even if a processor missed an update)
 *  2. Clean up expired events per SecurityRetentionPolicy
 */
@Injectable()
export class EventAggregatorService {
  private readonly logger = new Logger(EventAggregatorService.name);

  private readonly drizzleRepo?: SecurityDashboardDrizzleRepository;

  private readonly db: LaneDPinnedClient;

  constructor(
    private readonly prisma: PrismaService,
    // Packet28 'security-dashboard.aggregator' (flag OFF):
    // optional so existing tests keep the Prisma path.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {

    this.db = laneDPinned(database, prisma);
    this.drizzleRepo = database
      ? new SecurityDashboardDrizzleRepository(database)
      : undefined;
  }

  private drizzle() {
    return selectSecurityAggregator(this.flags, this.drizzleRepo);
  }

  /**
   * Recalculate hourly aggregates for a given time range.
   * Idempotent — safe to call multiple times.
   */
  async recalculateHourly(from: Date, to: Date): Promise<number> {
    const drizzle = this.drizzle();
    {
      const count = await drizzle.repository.recalculateHourly(
        drizzle.tenantId,
        from,
        to,
      );
      this.logger.log(`Recalculated ${count} hourly aggregate rows`);
      return count;
    }
  }

  /**
   * Recalculate daily aggregates for a given date range.
   */
  async recalculateDaily(from: Date, to: Date): Promise<number> {
    const drizzle = this.drizzle();
    {
      const count = await drizzle.repository.recalculateDaily(
        drizzle.tenantId,
        from,
        to,
      );
      this.logger.log(`Recalculated ${count} daily aggregate rows`);
      return count;
    }
  }

  /**
   * Delete expired raw events per retention policy.
   * Uses batched DELETE with SKIP LOCKED to avoid long table locks.
   */
  async cleanExpiredEvents(): Promise<{ deleted: number }> {
    if (await this.db.isRestoreWriteBlocked!()) {
      return { deleted: 0 };
    }

    // Packet28: one flag evaluation for the whole sweep; the
    // restore-gate checks + batch/yield loop below are shared.
    const drizzle = this.drizzle();
    const policies: any[] = (await drizzle.repository.retentionPolicies(drizzle.tenantId));
    let totalDeleted = 0;

    // Application-level defaults when no DB policy row exists
    const defaultPolicies: Array<{
      category: string;
      severity: string;
      days: number;
      criticalDays: number | null;
    }> = [
      {
        category: 'RATE_LIMIT',
        severity: 'INFO',
        days: 30,
        criticalDays: null,
      },
      { category: 'RATE_LIMIT', severity: 'LOW', days: 30, criticalDays: null },
      {
        category: 'RATE_LIMIT',
        severity: 'MEDIUM',
        days: 30,
        criticalDays: null,
      },
      {
        category: 'RATE_LIMIT',
        severity: 'HIGH',
        days: 90,
        criticalDays: null,
      },
      {
        category: 'RATE_LIMIT',
        severity: 'CRITICAL',
        days: 180,
        criticalDays: 365,
      },
      { category: 'AUTH', severity: 'INFO', days: 30, criticalDays: null },
      { category: 'AUTH', severity: 'LOW', days: 90, criticalDays: null },
      { category: 'AUTH', severity: 'MEDIUM', days: 90, criticalDays: null },
      { category: 'AUTH', severity: 'HIGH', days: 180, criticalDays: null },
      { category: 'AUTH', severity: 'CRITICAL', days: 365, criticalDays: 730 },
      { category: 'BLOCK', severity: 'INFO', days: 90, criticalDays: null },
      { category: 'BLOCK', severity: 'LOW', days: 90, criticalDays: null },
      { category: 'BLOCK', severity: 'MEDIUM', days: 90, criticalDays: null },
      { category: 'BLOCK', severity: 'HIGH', days: 180, criticalDays: null },
      { category: 'BLOCK', severity: 'CRITICAL', days: 365, criticalDays: 730 },
      { category: 'SYSTEM', severity: 'INFO', days: 30, criticalDays: null },
      { category: 'SYSTEM', severity: 'LOW', days: 30, criticalDays: null },
      { category: 'SYSTEM', severity: 'MEDIUM', days: 30, criticalDays: null },
      { category: 'SYSTEM', severity: 'HIGH', days: 90, criticalDays: null },
      {
        category: 'SYSTEM',
        severity: 'CRITICAL',
        days: 180,
        criticalDays: 365,
      },
    ];

    const allPolicies = new Map<
      string,
      { days: number; criticalDays: number | null }
    >();

    for (const p of policies) {
      allPolicies.set(`${p.category}:${p.severity}`, {
        days: p.retentionDays,
        criticalDays: p.criticalRetentionDays,
      });
    }
    for (const p of defaultPolicies) {
      if (!allPolicies.has(`${p.category}:${p.severity}`)) {
        allPolicies.set(`${p.category}:${p.severity}`, {
          days: p.days,
          criticalDays: p.criticalDays,
        });
      }
    }

    for (const [key, policy] of allPolicies) {
      const [category, severity] = key.split(':');
      const cutoff = new Date(Date.now() - policy.days * 86400000);

      // Batch delete non-override events
      let batch: number;
      do {
        if (await this.db.isRestoreWriteBlocked!()) {
          return { deleted: totalDeleted };
        }

        batch = (await drizzle.repository.deleteExpiredBatch(
              drizzle.tenantId,
              cutoff,
              category,
              severity,
              false,
            ));
        totalDeleted += Number(batch);
        if (Number(batch) === 1000) {
          await new Promise((r) => setTimeout(r, 50)); // yield between batches
        }
      } while (Number(batch) === 1000);

      // Critical override: delete retentionOverride=true events past criticalDays
      if (policy.criticalDays) {
        const criticalCutoff = new Date(
          Date.now() - policy.criticalDays * 86400000,
        );
        do {
          if (await this.db.isRestoreWriteBlocked!()) {
            return { deleted: totalDeleted };
          }

          batch = (await drizzle.repository.deleteExpiredBatch(
                drizzle.tenantId,
                criticalCutoff,
                category,
                severity,
                true,
              ));
          totalDeleted += Number(batch);
          if (Number(batch) === 1000) {
            await new Promise((r) => setTimeout(r, 50));
          }
        } while (Number(batch) === 1000);
      }
    }

    // Clean stale aggregates older than 365 days
    if (await this.db.isRestoreWriteBlocked!()) {
      return { deleted: totalDeleted };
    }

    const aggCutoff = new Date(Date.now() - 365 * 86400000);
    {
      await drizzle.repository.deleteStaleAggregates(
        drizzle.tenantId,
        'hourly',
        aggCutoff,
      );
    }

    if (await this.db.isRestoreWriteBlocked!()) {
      return { deleted: totalDeleted };
    }

    {
      await drizzle.repository.deleteStaleAggregates(
        drizzle.tenantId,
        'daily',
        aggCutoff,
      );
    }

    if (await this.db.isRestoreWriteBlocked!()) {
      return { deleted: totalDeleted };
    }

    {
      await drizzle.repository.deleteStaleAggregates(
        drizzle.tenantId,
        'blockDaily',
        aggCutoff,
      );
    }

    if (totalDeleted > 0) {
      this.logger.log(
        `Retention cleanup: deleted ${totalDeleted} expired events`,
      );
    }
    return { deleted: totalDeleted };
  }
}
