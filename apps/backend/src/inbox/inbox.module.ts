import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { InboxController } from './inbox.controller';
import { InboxInternalController } from './inbox-internal.controller';
import { PlatformServiceTokenGuard } from '../entitlements/platform-service-token.guard';
import { InboxService } from './inbox.service';
import { InboxChannelsService } from './inbox-channels.service';
import {
  InboxPublicController,
  InboxWebhooksController,
} from './inbox-webhooks.controller';
import { ChannelAppsClient } from './channel-apps.client';
import { ChannelProfilePictureService } from './channel-profile-picture.service';
import { InboxEventsService } from './inbox-events.service';
import { InboxMediaRetentionService } from './inbox-media-retention.service';
import { PlatformRetentionClient } from './platform-retention.client';
import { InboxRealtimeGateway } from './inbox-realtime.gateway';
import { InboxSendProcessor } from './inbox-send.processor';
import { InboxSendEnqueueService } from './inbox-send-enqueue';
import { InboxEventsConsumerService } from './inbox-events-consumer.service';
import { EncryptionService } from '../common/utils/encryption';
import { processorsEnabled } from '../common/worker-mode';
import { OrdersModule } from '../orders/orders.module';
import { MediaModule } from '../media/media.module';
import { StorageService } from '../storage/storage.service';

@Module({
  imports: [
    BullModule.registerQueue({ name: 'inbox-send' }),
    OrdersModule,
    MediaModule,
  ],
  controllers: [
    InboxController,
    InboxWebhooksController,
    InboxPublicController,
    // Console (sales & support) inbox on the hidden ecomate-support
    // system tenant; platform-api only, service-token guarded.
    InboxInternalController,
  ],
  providers: [
    InboxService,
    InboxChannelsService,
    ChannelAppsClient,
    ChannelProfilePictureService,
    InboxEventsService,
    InboxMediaRetentionService,
    PlatformRetentionClient,
    // Retention deletes expired chat-media objects through the same
    // storage service as the media library (per-module provider,
    // same pattern as MediaModule/UploadModule). No new route or
    // authorization surface: only the scheduled sweep uses it.
    StorageService,
    InboxRealtimeGateway,
    InboxSendEnqueueService,
    InboxEventsConsumerService,
    EncryptionService,
    // Registered like StoresModule/ProvisioningModule do — the
    // internal controller's guard resolves from here.
    PlatformServiceTokenGuard,
    ...(processorsEnabled() ? [InboxSendProcessor] : []),
  ],
})
export class InboxModule {}
