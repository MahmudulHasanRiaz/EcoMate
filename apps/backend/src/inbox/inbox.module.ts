import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { InboxController } from './inbox.controller';
import { InboxService } from './inbox.service';
import { InboxChannelsService } from './inbox-channels.service';
import {
  InboxPublicController,
  InboxWebhooksController,
} from './inbox-webhooks.controller';
import { ChannelAppsClient } from './channel-apps.client';
import { InboxEventsService } from './inbox-events.service';
import { InboxSendProcessor } from './inbox-send.processor';
import { EncryptionService } from '../common/utils/encryption';
import { processorsEnabled } from '../common/worker-mode';

@Module({
  imports: [BullModule.registerQueue({ name: 'inbox-send' })],
  controllers: [InboxController, InboxWebhooksController, InboxPublicController],
  providers: [
    InboxService,
    InboxChannelsService,
    ChannelAppsClient,
    InboxEventsService,
    EncryptionService,
    ...(processorsEnabled() ? [InboxSendProcessor] : []),
  ],
})
export class InboxModule {}
