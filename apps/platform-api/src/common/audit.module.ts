import { Global, Module } from '@nestjs/common';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { AuditService } from './audit.service';

/**
 * Packet33-C: imports the database/flags modules so AuditService
 * can dual-path under the proposed 'audit.writes' closure.
 * Same shared module instances every converted module imports;
 * construction connects nothing (lazy pool), and the service
 * guard keeps Prisma until coordinator registration + flag ON.
 */
@Global()
@Module({
  imports: [PlatformDatabaseModule, ClosureFlagsModule],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
