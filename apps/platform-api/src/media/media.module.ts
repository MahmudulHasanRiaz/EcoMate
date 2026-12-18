import { Module } from '@nestjs/common';
import { AuditModule } from '../common/audit.module';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { PrismaModule } from '../prisma/prisma.module';
import { MediaController } from './media.controller';
import { MediaStorageService } from './media-storage.service';
import { MediaService } from './media.service';
import { PublicAvatarController } from './public-avatar.controller';
import { PublicMediaController } from './public-media.controller';
import { TenantMediaController } from './tenant-media.controller';
import { TenantMediaService } from './tenant-media.service';

@Module({
  imports: [
    PrismaModule,
    AuditModule,
    // media.reads dual-path (flag OFF = Prisma; pool is lazy).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [
    MediaController,
    TenantMediaController,
    PublicMediaController,
    PublicAvatarController,
  ],
  providers: [MediaService, MediaStorageService, TenantMediaService],
  exports: [MediaService, MediaStorageService, TenantMediaService],
})
export class MediaModule {}
