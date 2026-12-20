import { Module } from '@nestjs/common';
import { ConsoleInboxController } from './console-inbox.controller';
import { ConsoleInboxService } from './console-inbox.service';
import { PublicLiveChatController } from './public-live-chat.controller';

import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';

// Prisma, the rate limiter, TenantRefreshService and the auth guards
// are all global modules. Database/flags import for the P12-C
// console-inbox.writes dual-path (flag OFF = Prisma; lazy pool).
@Module({
  imports: [PlatformDatabaseModule, ClosureFlagsModule],
  controllers: [ConsoleInboxController, PublicLiveChatController],
  providers: [ConsoleInboxService],
  exports: [ConsoleInboxService],
})
export class ConsoleInboxModule {}
