import { Module } from '@nestjs/common';
import { HrAttendanceService } from './hr-attendance.service';
import { HrAttendanceController } from './hr-attendance.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { HrShiftsModule } from '../hr-shifts/hr-shifts.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle paths ('hr-attendance.reads' +
 * packet18c 'hr-attendance.writes'
 * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_HR_ATTENDANCE_READS,
 * gated by the DRIZZLE_DATABASE_ENABLED master switch). Safe
 * while flags are off: DatabaseService construction never
 * connects — the pg pool is created lazily on the first
 * withTenant call, which only happens when the closure is
 * enabled.
 * The 'hr-attendance.reads' registry entry +
 * DRIZZLE_CLOSURE_HR_ATTENDANCE_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example
 * and portainer/portainer-stack.json land in the integration
 * packet (change-completeness rule); defaults are off
 * (fail-to-Prisma).
 */
@Module({
  // HrShiftsModule owns ShiftService (shift resolution). It imports nothing but
  // PrismaModule, so there is no cycle.
  imports: [
    PrismaModule,
    HrShiftsModule,
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
  ],
  controllers: [HrAttendanceController],
  providers: [HrAttendanceService],
  exports: [HrAttendanceService],
})
export class HrAttendanceModule {}
