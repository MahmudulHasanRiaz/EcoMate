import { Module } from '@nestjs/common';
import { SystemSettingsController } from './system-settings.controller';
import { SmsAvailabilityService } from './sms-availability.service';
import { PlatformOAuthProvidersService } from './platform-oauth-providers.service';
import { StorageService } from '../storage/storage.service';
import { MediaService } from '../media/media.service';
import { MediaResolverService } from '../media/media-resolver.service';
import { CachePurgeModule } from '../cache-purge/cache-purge.module';

@Module({
  imports: [CachePurgeModule],
  controllers: [SystemSettingsController],
  providers: [
    StorageService,
    MediaService,
    MediaResolverService,
    SmsAvailabilityService,
    PlatformOAuthProvidersService,
  ],
})
export class SystemSettingsModule {}
