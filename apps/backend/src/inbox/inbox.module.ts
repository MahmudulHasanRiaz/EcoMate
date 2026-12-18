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
import { InboxStuckSendSweepService } from './inbox-stuck-send-sweep.service';
import { ObservabilityModule } from '../observability/observability.module';
import { InboxEventsConsumerService } from './inbox-events-consumer.service';
import { EncryptionService } from '../common/utils/encryption';
import { processorsEnabled } from '../common/worker-mode';
import { OrdersModule } from '../orders/orders.module';
import { MediaModule } from '../media/media.module';
import { StorageService } from '../storage/storage.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('inbox.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_INBOX_READS, gated by
 * the DRIZZLE_DATABASE_ENABLED master switch). Safe while
 * flags are off: DatabaseService construction never
 * connects — the pg pool is created lazily on the first
 * withTenant call, which only happens when the closure is
 * enabled. The 'inbox.reads' registry entry +
 * DRIZZLE_CLOSURE_INBOX_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example
 * and portainer/portainer-stack.json land in the packet10
 * integration packet (change-completeness rule); defaults
 * are off (fail-to-Prisma).
 */
@Module({
  imports: [
    BullModule.registerQueue({ name: 'inbox-send' }),
    OrdersModule,
    MediaModule,
    DatabaseModule,
    ClosureFlagsModule,
    // Packet40-B: overview dual-read shadow, companions OFF.
    ShadowModule,
    // Packet37-B D4 sweep alert (OpsAlertsService, throttled
    // per kind; BackupModule imports it the same way).
    ObservabilityModule,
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
    // Packet37-B D4: stuck-QUEUED relay+alert, gated by the
    // 'inbox.claim-outbox' closure (flag OFF = no-op tick).
    InboxStuckSendSweepService,
    InboxEventsConsumerService,
    EncryptionService,
    // Registered like StoresModule/ProvisioningModule do — the
    // internal controller's guard resolves from here.
    PlatformServiceTokenGuard,
    ...(processorsEnabled() ? [InboxSendProcessor] : []),
  ],
})
export class InboxModule {}
