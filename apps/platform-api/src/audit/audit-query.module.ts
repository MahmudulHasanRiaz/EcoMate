import { Module } from '@nestjs/common';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { AuditQueryService } from './audit-query.service';
import { AuditController } from './audit.controller';

// Read side only. Writes live in common/AuditService (fail-open record).
// Named AuditQuery* to avoid colliding with the global AuditModule.
@Module({
  imports: [
    // audit.reads dual-path (flag OFF = Prisma; construction never
    // connects — the pool is lazy and closure flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [AuditController],
  providers: [AuditQueryService],
  exports: [AuditQueryService],
})
export class AuditQueryModule {}
