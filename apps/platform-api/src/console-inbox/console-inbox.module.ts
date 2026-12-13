import { Module } from '@nestjs/common';
import { ConsoleInboxController } from './console-inbox.controller';
import { ConsoleInboxService } from './console-inbox.service';
import { PublicLiveChatController } from './public-live-chat.controller';

// Prisma, the rate limiter, TenantRefreshService and the auth guards
// are all global modules, so nothing needs importing here.
@Module({
  controllers: [ConsoleInboxController, PublicLiveChatController],
  providers: [ConsoleInboxService],
  exports: [ConsoleInboxService],
})
export class ConsoleInboxModule {}
