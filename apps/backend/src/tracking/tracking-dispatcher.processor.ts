import { Processor } from '@nestjs/bullmq';
import { Optional } from '@nestjs/common';
import { Job } from 'bullmq';
import {
  DispatchJob,
  TrackingDispatcherService,
} from './tracking-dispatcher.service';
import { TenantWorkerHost } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';

/**
 * BullMQ worker for the `tracking` queue. Each job is an outbox relay claim —
 * `{ snapshotId, outboxId, attemptCount }` — handed to the dispatcher, which
 * resolves the snapshot + context and drives every provider adapter independently.
 */
// Launch-volume (audit A): BullMQ default concurrency is 1 — one
// dispatch job at a time per worker process, each doing ~10 DB ops
// plus up to 4 provider sends (1.5s timeout). That caps a worker at
// single-digit events/sec. 25 concurrent jobs is IO-bound headroom;
// validate against the tenant DB pool size before raising further.
@Processor('tracking', { concurrency: 25 })
export class TrackingDispatcherProcessor extends TenantWorkerHost<DispatchJob> {
  constructor(
    private readonly dispatcher: TrackingDispatcherService,
    @Optional() tenantRegistry?: TenantRegistryService,
  ) {
    super(tenantRegistry);
  }

  protected async handle(job: Job<DispatchJob>): Promise<void> {
    await this.dispatcher.process(job.data, job.id?.toString());
  }
}
