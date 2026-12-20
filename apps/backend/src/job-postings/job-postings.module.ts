import { Module } from '@nestjs/common';
import { JobPostingsController, HrJobPostingsController } from './job-postings.controller';
import { JobPostingsService } from './job-postings.service';
import { JobApplicationsModule } from '../job-applications/job-applications.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('job-postings.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_JOB_POSTINGS_READS, gated by
 * the DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are
 * off: DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * The 'job-postings.reads' registry entry +
 * DRIZZLE_CLOSURE_JOB_POSTINGS_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the integration packet
 * (change-completeness rule); defaults are off (fail-to-Prisma).
 * PrismaModule is @Global (imported by AppModule), so it is not
 * re-imported here — same as the other converted modules;
 * re-importing it would force tenant DB config at module-boot time
 * in tests.
 *
 * PUBLIC-ROUTE CAVEAT (brands precedent): listPublic/
 * findPublicBySlug serve the @Public() /jobs routes. With the
 * closure enabled, a public request without tenant context throws
 * TENANT_CONTEXT_REQUIRED instead of serving rows — do not enable
 * until public /jobs traffic is proven to always carry tenant
 * context. See job-postings.service.ts / the repository header.
 * Packet43-G imports ShadowModule: dual-read shadow companions OFF.
 */
@Module({
  imports: [JobApplicationsModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [JobPostingsController, HrJobPostingsController],
  providers: [JobPostingsService],
  exports: [JobPostingsService],
})
export class JobPostingsModule {}
