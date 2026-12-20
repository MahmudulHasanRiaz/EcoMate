import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { TenantMigrationController } from './tenant-migration.controller';
import { TenantMigrationService } from './tenant-migration.service';

/**
 * Store migration (Single <-> Multi). Feature-gated, superadmin-only,
 * default locked. See migration-protocol.ts + docs/store-migration.md.
 */
@Module({
  imports: [DatabaseModule],
  controllers: [TenantMigrationController],
  providers: [TenantMigrationService],
  exports: [TenantMigrationService],
})
export class TenantMigrationModule {}
