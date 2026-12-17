import { Module } from '@nestjs/common';
import { HrScheduleService } from './hr-schedule.service';
import { HrScheduleController } from './hr-schedule.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule imported for the
 * closure-flag-gated Drizzle read path ('hr-schedule.reads',
 * packet15-D). Safe while off: lazy pool, fail-to-Prisma.
 */
@Module({
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [HrScheduleController],
  providers: [HrScheduleService],
  exports: [HrScheduleService],
})
export class HrScheduleModule {}
