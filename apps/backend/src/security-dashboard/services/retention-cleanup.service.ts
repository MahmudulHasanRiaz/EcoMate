import { Injectable, Logger, OnModuleInit, Optional, Inject } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { schedulersEnabled } from '../../common/worker-mode';
import { EventAggregatorService } from './event-aggregator.service';
import { runPerTenant } from '../../tenancy/tenant-job';
import { TenantRegistryService } from '../../tenancy/tenant-registry.service';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../../common/lane-d-pinned-drizzle.repository';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';

/**
 * Periodic retention cleanup job.
 * Runs every 6 hours via OnModuleInit interval.
 * Cleans expired SecurityEvent rows and stale aggregates per
 * SecurityRetentionPolicy configuration.
 */
@Injectable()
export class RetentionCleanupService implements OnModuleInit {
  private readonly logger = new Logger(RetentionCleanupService.name);
  private readonly CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000; // every 6 hours

  private readonly db: LaneDPinnedClient;

  constructor(
    private readonly aggregator: EventAggregatorService,
    private readonly prisma: PrismaService,
    @Optional()
    private readonly tenantRegistry?: TenantRegistryService,

    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,

  ) {

    this.db = laneDPinned(database, prisma);}

  onModuleInit() {
    // Worker split (WORKER_MODE): the retention cleanup sweep is scheduler
    // work — the api process owns it. In `worker` mode this process only
    // consumes jobs. (The sweep is idempotent, so this is about single
    // ownership, not correctness.)
    if (!schedulersEnabled()) {
      this.logger.log(
        'Security retention cleanup skipped (WORKER_MODE=worker — api owns scheduling)',
      );
      return;
    }
    // Run first cleanup after 1 hour (gives system time to start)
    setTimeout(() => this.runCleanup(), 3600_000);
    // Then repeat every 6 hours
    setInterval(() => this.runCleanup(), this.CLEANUP_INTERVAL_MS);
    this.logger.log('Retention cleanup scheduled: every 6 hours');
  }

  private async runCleanup() {
    this.logger.log('Starting periodic retention cleanup...');
    try {
      if (await this.db.isRestoreWriteBlocked!()) {
        this.logger.debug(
          'Retention cleanup deferred while a restore owns the database',
        );
        return;
      }

      let deleted = 0;
      await runPerTenant(this.tenantRegistry, async () => {
        const result = await this.aggregator.cleanExpiredEvents();
        deleted += result.deleted;
      });
      if (deleted > 0) {
        this.logger.log(`Retention cleanup: ${deleted} events removed`);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      this.logger.error(`Retention cleanup failed: ${message}`);
    }
  }

  /**
   * One-shot cleanup (for manual trigger or first deployment).
   */
  async runOnce(): Promise<{ deleted: number }> {
    let deleted = 0;
    await runPerTenant(this.tenantRegistry, async () => {
      const result = await this.aggregator.cleanExpiredEvents();
      deleted += result.deleted;
    });
    return { deleted };
  }
}
