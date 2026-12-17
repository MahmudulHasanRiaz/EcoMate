import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ActivityLogsModule } from '../activity-logs/activity-logs.module';
import { StorageService } from '../storage/storage.service';
import { processorsEnabled } from '../common/worker-mode';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { TenantBackupController } from './tenant-backup.controller';
import { TenantBackupProcessor } from './tenant-backup.processor';
import {
  TENANT_BACKUP_QUEUE,
  TenantBackupService,
} from './tenant-backup.service';

/**
 * Tenant self-service backup (db_backup feature). Distinct from the
 * platform/ops BackupModule: this surface only ever touches the
 * requesting tenant's rows (RLS session) and files (tenant prefixes),
 * and legacy ops BackupJob rows are invisible to it.
 */
@Module({
  imports: [
    BullModule.registerQueue({ name: TENANT_BACKUP_QUEUE }),
    // Singleton module: importing here does not double-register the
    // activity interceptor; it only makes ActivityLogsService injectable.
    ActivityLogsModule,
    // 'backup.reads' dual-path list leg (packet15-H).
    DatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [TenantBackupController],
  providers: [
    TenantBackupService,
    StorageService,
    // Worker split: processor only in worker/all modes; the queue stays
    // registered so the API can enqueue.
    ...(processorsEnabled() ? [TenantBackupProcessor] : []),
  ],
  exports: [TenantBackupService],
})
export class TenantBackupModule {}
