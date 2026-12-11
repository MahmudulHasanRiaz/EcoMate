import { Module } from '@nestjs/common';
import {
  OwnTrackingSettingsController,
  PublicOwnTrackingController,
} from './own-tracking.controller';
import { OwnTrackingService } from './own-tracking.service';

// Prisma, encryption, audit, rate-limit and SettingsService are all
// global modules — nothing to import here.
@Module({
  controllers: [OwnTrackingSettingsController, PublicOwnTrackingController],
  providers: [OwnTrackingService],
  exports: [OwnTrackingService],
})
export class OwnTrackingModule {}
