import { Module } from '@nestjs/common';
import {
  OwnTrackingSettingsController,
  PublicOwnTrackingController,
} from './own-tracking.controller';
import { OwnTrackingService } from './own-tracking.service';

import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';

// Prisma, encryption, audit, rate-limit and SettingsService are all
// global modules. Database/flags import for the P12-C
// settings.secret dual-path (flag OFF = Prisma; lazy pool).
@Module({
  imports: [PlatformDatabaseModule, ClosureFlagsModule],
  controllers: [OwnTrackingSettingsController, PublicOwnTrackingController],
  providers: [OwnTrackingService],
  exports: [OwnTrackingService],
})
export class OwnTrackingModule {}
