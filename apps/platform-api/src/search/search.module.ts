import { Module } from '@nestjs/common';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { JobsModule } from '../jobs/jobs.module';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';

@Module({
  // JobsModule exports BillingJobsService (billing jobs are an in-memory
  // registry, so search reads their last-run state from the service).
  // PrismaModule is @Global(), so no import is needed for the Prisma client.
  imports: [
    JobsModule,
    // search.reads dual-path (flag OFF = Prisma; construction never
    // connects — the pool is lazy and closure flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [SearchController],
  providers: [SearchService],
  exports: [SearchService],
})
export class SearchModule {}
