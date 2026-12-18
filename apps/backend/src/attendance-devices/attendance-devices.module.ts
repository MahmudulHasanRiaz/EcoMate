import { Injectable, Module, OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { PrismaModule } from '../prisma/prisma.module';
import { EncryptionService } from '../common/utils/encryption';
import { HrAttendanceModule } from '../hr-attendance/hr-attendance.module';
import { AttendanceSettingsController } from './attendance-settings.controller';
import { AttendanceDevicesController } from './attendance-devices.controller';
import { AttendanceSettingsService } from './attendance-settings.service';
import { AttendanceDevicesService } from './attendance-devices.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * Fastify has no built-in text/csv parser — without one every CSV push would
 * 415 before reaching the controller. Registered here (module-scoped) so no
 * main.ts changes are needed.
 */
@Injectable()
export class CsvBodyParser implements OnModuleInit {
  constructor(private readonly httpAdapterHost: HttpAdapterHost) {}

  onModuleInit() {
    const instance = (this.httpAdapterHost.httpAdapter as any)?.getInstance?.();
    if (!instance) return;
    for (const contentType of ['text/csv', 'application/csv']) {
      if (instance.hasContentTypeParser(contentType)) continue;
      instance.addContentTypeParser(
        contentType,
        (
          _req: any,
          payload: any,
          done: (err: Error | null, body?: string) => void,
        ) => {
          const chunks: Buffer[] = [];
          payload.on('data', (chunk: Buffer) => chunks.push(chunk));
          payload.on('end', () =>
            done(null, Buffer.concat(chunks).toString('utf8')),
          );
          payload.on('error', (err: Error) => done(err));
        },
      );
    }
  }
}

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle CRUD path ('attendance-devices.crud'
 * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_ATTENDANCE_DEVICES_CRUD,
 * gated by the DRIZZLE_DATABASE_ENABLED master switch). Safe while
 * flags are off: DatabaseService construction never connects — the
 * pg pool is created lazily on the first withTenant call, which
 * only happens when the closure is enabled. The
 * 'attendance-devices.crud' registry entry +
 * DRIZZLE_CLOSURE_ATTENDANCE_DEVICES_CRUD (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json land in the packet9 integration
 * packet (change-completeness rule); defaults are off
 * (fail-to-Prisma).
 */
@Module({
  imports: [
    PrismaModule,
    HrAttendanceModule,
    DatabaseModule,
    ClosureFlagsModule,
    // Packet58-G: shadow companions OFF (device-existence-presence).
    ShadowModule,
  ],
  controllers: [AttendanceSettingsController, AttendanceDevicesController],
  providers: [
    AttendanceSettingsService,
    AttendanceDevicesService,
    EncryptionService,
    CsvBodyParser,
  ],
  exports: [AttendanceSettingsService, AttendanceDevicesService],
})
export class AttendanceDevicesModule {}
