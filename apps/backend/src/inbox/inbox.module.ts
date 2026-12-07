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
import { InboxMediaRetentionService } from './inbox-media-retention.service';
import { PlatformRetentionClient } from './platform-retention.client';
import { InboxRealtimeGateway } from './inbox-realtime.gateway';
import { InboxSendProcessor } from './inbox-send.processor';
import { EncryptionService } from '../common/utils/encryption';
import { processorsEnabled } from '../common/worker-mode';
import { OrdersModule } from '../orders/orders.module';
import { MediaModule } from '../media/media.module';

@Module({
  imports: [
    BullModule.registerQueue({ name: 'inbox-send' }),
    OrdersModule,
    MediaModule,
  ],
  controllers: [InboxController, InboxWebhooksController, InboxPublicController],
  providers: [
    InboxService,
    InboxChannelsService,
    ChannelAppsClient,
    InboxEventsService,
    InboxMediaRetentionService,
    PlatformRetentionClient,
    InboxRealtimeGateway,
    EncryptionService,
    ...(processorsEnabled() ? [InboxSendProcessor] : []),
  ],
})
export class InboxModule {}
