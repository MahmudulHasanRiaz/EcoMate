import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { TenantMigrationController } from './tenant-migration.controller';
import { TenantMigrationService } from './tenant-migration.service';
import { MigrationDataPlaneService } from './migration-data-plane.service';
import { StorageService } from '../storage/storage.service';

/**
 * Store migration (Single <-> Multi). Feature-gated, superadmin-only,
 * default locked. See migration-protocol.ts + docs/store-migration.md.
 */
@Module({
  imports: [DatabaseModule],
  controllers: [TenantMigrationController],
  providers: [TenantMigrationService, MigrationDataPlaneService, StorageService],
  exports: [TenantMigrationService, MigrationDataPlaneService],
})
export class TenantMigrationModule {}
