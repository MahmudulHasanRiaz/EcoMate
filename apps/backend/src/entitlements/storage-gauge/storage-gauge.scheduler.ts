import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { schedulersEnabled } from '../../common/worker-mode';
import {
  STORAGE_GAUGE_CRON,
  STORAGE_GAUGE_JOB,
  STORAGE_GAUGE_QUEUE,
  STORAGE_GAUGE_TZ,
} from './storage-gauge.service';

/**
 * Daily storage-gauge scheduler — U4 counting point.
 *
 * Registers the idempotent BullMQ Job Scheduler `storage-gauge` (00:05
 * Asia/Dhaka) on the `metering` queue, following the repo convention
 * (retention-purge: schedulers owned by Redis, not the process). The
 * tick only enqueues; the gauge itself runs in `StorageGaugeProcessor`.
 * The tick carries `{ fanOut: true }` and NO tenantId — the processor
 * sweeps ACTIVE tenants inline via runPerTenant.
 */
@Injectable()
export class StorageGaugeScheduler implements OnModuleInit {
  private readonly logger = new Logger(StorageGaugeScheduler.name);

  constructor(
    @InjectQueue(STORAGE_GAUGE_QUEUE) private readonly meteringQ: Queue,
  ) {}

  async onModuleInit() {
    // Worker split (WORKER_MODE): scheduler registration is scheduler
    // work — the api process owns it. In `worker` mode this process only
    // consumes jobs.
    if (!schedulersEnabled()) {
      this.logger.log(
        'Storage gauge scheduler skipped (WORKER_MODE=worker — api owns scheduling)',
      );
      return;
    }
    try {
      // BullMQ 6 Job Scheduler (repeat removed in v6): upsert by the job
      // name as scheduler id — idempotent, no existence check needed.
      await this.meteringQ.upsertJobScheduler(
        STORAGE_GAUGE_JOB,
        { pattern: STORAGE_GAUGE_CRON, tz: STORAGE_GAUGE_TZ },
        {
          name: STORAGE_GAUGE_JOB,
          data: { fanOut: true },
          opts: { removeOnComplete: 20, removeOnFail: 1000 },
        },
      );
      this.logger.log(
        `registered daily ${STORAGE_GAUGE_JOB} (${STORAGE_GAUGE_CRON} ${STORAGE_GAUGE_TZ})`,
      );
    } catch (err) {
      // Redis unavailable in unit-test context — the gauge simply
      // doesn't tick.
      this.logger.warn(`storage gauge scheduler not registered: ${err}`);
    }
  }
}
