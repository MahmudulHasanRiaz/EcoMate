import { Module } from '@nestjs/common';
import { DomainConfigModule } from '../config/domain-config.module';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

// AuditService + PlatformMailService come from @Global() modules.
@Module({
  imports: [
    DomainConfigModule,
    // users.reads dual-path (flag OFF = Prisma; construction never
    // connects — the pool is lazy and closure flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
