import { Processor } from '@nestjs/bullmq';
import { Logger, Optional } from '@nestjs/common';
import { Job, UnrecoverableError } from 'bullmq';
import { ImportJob } from './import-queue.service';
import { TenantWorkerHost } from '../../tenancy/tenant-job';
import { TenantRegistryService } from '../../tenancy/tenant-registry.service';

/**
 * The `import` queue has NO real handler: the previous processor only
 * console.log'd and completed the job, so anything enqueued here was
 * silently dropped while looking successful (gorust-audit-c). Real
 * imports live on their own queues (store-product-import,
 * courier-settlement-import). Fail loudly and non-retryably until a
 * handler is implemented, so a future producer cannot lose data
 * silently.
 */
@Processor('import')
export class ImportQueueProcessor extends TenantWorkerHost<ImportJob> {
  private readonly logger = new Logger(ImportQueueProcessor.name);

  constructor(@Optional() tenantRegistry?: TenantRegistryService) {
    super(tenantRegistry);
  }

  protected async handle(job: Job<ImportJob>): Promise<void> {
    this.logger.error(
      `Import job ${job.id} (type=${job.data.type}) has no handler — failing loudly instead of silently dropping it`,
    );
    throw new UnrecoverableError(
      `import_not_implemented: no handler for import type ${job.data.type}`,
    );
  }
}
