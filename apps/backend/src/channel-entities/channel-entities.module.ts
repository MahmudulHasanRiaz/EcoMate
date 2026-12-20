import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { ChannelEntitiesController } from './channel-entities.controller';
import { ChannelEntitiesService } from './channel-entities.service';
import { ChannelAppsClient } from '../inbox/channel-apps.client';
import { ChannelProfilePictureService } from '../inbox/channel-profile-picture.service';
import { EncryptionService } from '../common/utils/encryption';
@Module({
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [ChannelEntitiesController],
  providers: [
    ChannelEntitiesService,
    // Profile-picture backfill for already-connected accounts on the
    // Messaging list (same service InboxModule registers).
    ChannelAppsClient,
    ChannelProfilePictureService,
    EncryptionService,
  ],
  exports: [ChannelEntitiesService],
})
export class ChannelEntitiesModule {}
