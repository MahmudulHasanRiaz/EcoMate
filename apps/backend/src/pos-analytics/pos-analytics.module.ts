import { Module } from '@nestjs/common';
import { PosAnalyticsController } from './pos-analytics.controller';
import { PosAnalyticsService } from './pos-analytics.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule imported for the
 * closure-flag-gated Drizzle read path ('pos-analytics.reads',
 * packet16-D). Safe while off: lazy pool, fail-to-Prisma.
 * (PrismaService comes from the global PrismaModule, as before.)
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [PosAnalyticsController],
  providers: [PosAnalyticsService],
})
export class PosAnalyticsModule {}
