import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, Optional } from '@nestjs/common';
import type { Job } from 'bullmq';
import { dhakaDateString } from '../../common/utils/dhaka-time';
import { runPerTenant } from '../../tenancy/tenant-job';
import { TenantRegistryService } from '../../tenancy/tenant-registry.service';
import {
  STORAGE_GAUGE_JOB,
  STORAGE_GAUGE_QUEUE,
  StorageGaugeService,
} from './storage-gauge.service';

/**
 * Storage-gauge worker — records yesterday's (completed) Dhaka day for
 * every ACTIVE tenant. A failure for one tenant never blocks the others
 * (runPerTenant isolates per tenant); a failed tenant is retried by the
 * next day's tick, and the missing day stays disclosed as a coverage gap
 * instead of being silently treated as zero.
 */
@Processor(STORAGE_GAUGE_QUEUE)
export class StorageGaugeProcessor extends WorkerHost {
  private readonly logger = new Logger(StorageGaugeProcessor.name);

  constructor(
    private readonly gauge: StorageGaugeService,
    @Optional()
    private readonly tenantRegistry?: TenantRegistryService,
  ) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name !== STORAGE_GAUGE_JOB) return;
    // 00:05 Dhaka tick: yesterday is the completed Dhaka day.
    const date = dhakaDateString(new Date(Date.now() - 86_400_000));
    const result = await runPerTenant(
      this.tenantRegistry,
      async (tenant) => {
        await this.gauge.recordDailyGauge(tenant.id, date);
      },
    );
    if (result.failed > 0) {
      this.logger.warn(
        `Storage gauge failed for ${result.failed} tenant(s) on ${date}`,
      );
    }
  }
}
