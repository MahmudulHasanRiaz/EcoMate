import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { ChannelEntitiesController } from './channel-entities.controller';
import { ChannelEntitiesService } from './channel-entities.service';
import { ChannelAppsClient } from '../inbox/channel-apps.client';
import { ChannelProfilePictureService } from '../inbox/channel-profile-picture.service';
import { EncryptionService } from '../common/utils/encryption';
@Module({
  imports: [PrismaModule],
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
