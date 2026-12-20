import { Module } from '@nestjs/common';
import { HrSelfServiceController } from './hr-self-service.controller';
import { HrSelfServiceService } from './hr-self-service.service';
import { PrismaModule } from '../prisma/prisma.module';
import { PayrollModule } from '../payroll/payroll.module';
import { HrLedgersModule } from '../hr-ledgers/hr-ledgers.module';
import { CommissionsModule } from '../commissions/commissions.module';
import { HrLeaveModule } from '../hr-leave/hr-leave.module';
import { HrScheduleModule } from '../hr-schedule/hr-schedule.module';
import { HrAttendanceModule } from '../hr-attendance/hr-attendance.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

@Module({
  imports: [
    PrismaModule,
    PayrollModule,
    HrLedgersModule,
    CommissionsModule,
    HrLeaveModule,
    HrScheduleModule,
    HrAttendanceModule,
    // Closure-flag-gated Drizzle read path ('hr-self-service.reads',
    // packet13-D). Safe while off: lazy pool, fail-to-Prisma. The
    // registry entry + env companions land in the integration packet.
    DatabaseModule,
    ClosureFlagsModule,
    // Packet53-G shadow companions (OFF).
    ShadowModule,
  ],
  controllers: [HrSelfServiceController],
  providers: [HrSelfServiceService],
})
export class HrSelfServiceModule {}
