import { Module } from '@nestjs/common';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { LandingCacheController } from './landing-cache.controller';
import { LandingCacheService } from './landing-cache.service';
import { LandingContentController } from './landing-content.controller';
import { LandingContentService } from './landing-content.service';
import { PublicLandingContentController } from './public-landing-content.controller';

@Module({
  imports: [
    // landing-content.reads dual-path (flag OFF = Prisma; construction never
    // connects — the pool is lazy and closure flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [
    LandingContentController,
    PublicLandingContentController,
    LandingCacheController,
  ],
  providers: [LandingContentService, LandingCacheService],
  exports: [LandingContentService],
})
export class LandingContentModule {}
