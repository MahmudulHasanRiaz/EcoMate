import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ActivityLogsController } from './activity-logs.controller';
import { ActivityLogsService } from './activity-logs.service';
import { ActivityLogInterceptor } from './activity-log.interceptor';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('activity-logs.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_ACTIVITY_LOGS_READS, gated by
 * the DRIZZLE_DATABASE_ENABLED master switch). Reads only
 * (list/actors/categories); record/flush/prune/recordSession stay on
 * Prisma. Safe while flags are off: DatabaseService construction
 * never connects — the pg pool is created lazily on the first
 * withTenant call, which only happens when the closure is enabled.
 * The 'activity-logs.reads' registry entry +
 * DRIZZLE_CLOSURE_ACTIVITY_LOGS_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the integration packet
 * (coordinator, change-completeness rule); defaults are off
 * (fail-to-Prisma). PrismaModule is @Global (imported by AppModule),
 * so it is not re-imported here — same as the other converted
 * modules; re-importing it would force tenant DB config at
 * module-boot time in tests.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [ActivityLogsController],
  providers: [
    ActivityLogsService,
    { provide: APP_INTERCEPTOR, useClass: ActivityLogInterceptor },
  ],
  exports: [ActivityLogsService],
})
export class ActivityLogsModule {}
