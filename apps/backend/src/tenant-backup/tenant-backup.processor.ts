import { Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { TenantWorkerHost } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import {
  TENANT_BACKUP_QUEUE,
  TenantBackupService,
  type TenantBackupJobData,
} from './tenant-backup.service';

/**
 * Tenant backup/restore worker. Concurrency 2 across tenants; the
 * one-running-per-tenant rule is enforced in the service (advisory lock
 * + active-status check at enqueue, status claim at run).
 */
@Processor(TENANT_BACKUP_QUEUE, { concurrency: 2 })
export class TenantBackupProcessor extends TenantWorkerHost<TenantBackupJobData> {
  private readonly logger = new Logger(TenantBackupProcessor.name);

  constructor(
    private readonly service: TenantBackupService,
    tenantRegistry: TenantRegistryService,
  ) {
    super(tenantRegistry);
  }

  protected async handle(job: Job<TenantBackupJobData>): Promise<void> {
    const { operation, backupId } = job.data;
    this.logger.log(`tenant-backup ${operation} ${backupId} started`);
    if (operation === 'restore') {
      await this.service.runRestore(backupId);
    } else {
      await this.service.runBackup(backupId);
    }
    this.logger.log(`tenant-backup ${operation} ${backupId} finished`);
  }
}
