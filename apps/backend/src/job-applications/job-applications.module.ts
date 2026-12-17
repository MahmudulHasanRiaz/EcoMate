import { Module } from '@nestjs/common';
import { JobApplicationsController } from './job-applications.controller';
import { JobApplicationsService } from './job-applications.service';
import { StorageService } from '../storage/storage.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

/**
 * DatabaseModule + ClosureFlagsModule imported for the
 * closure-flag-gated Drizzle read path ('job-applications.reads',
 * packet13-D). Safe while off: lazy pool, fail-to-Prisma. The
 * registry entry + env companions land in the integration packet.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule],
  controllers: [JobApplicationsController],
  providers: [JobApplicationsService, StorageService],
  exports: [JobApplicationsService],
})
export class JobApplicationsModule {}
