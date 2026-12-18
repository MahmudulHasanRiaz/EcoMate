import { Module } from '@nestjs/common';
import { SystemSettingsController } from './system-settings.controller';
import { SmsAvailabilityService } from './sms-availability.service';
import { PlatformOAuthProvidersService } from './platform-oauth-providers.service';
import { StorageService } from '../storage/storage.service';
import { MediaService } from '../media/media.service';
import { MediaResolverService } from '../media/media-resolver.service';
import { CachePurgeModule } from '../cache-purge/cache-purge.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle SAFE paths
 * ('system-settings.reads' + packet20i non-secret
 * 'system-settings.writes' via DRIZZLE_CLOSURES /
 * DRIZZLE_CLOSURE_SYSTEM_SETTINGS_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags
 * are off: DatabaseService construction never connects — the
 * pg pool is created lazily on the first withTenant call,
 * which only happens when the closure is enabled. Secret-
 * bearing reads never convert (see
 * system-settings-drizzle.repository.ts). The registry entry
 * + env companions land in the coordinator integration
 * packet; defaults are off (fail-to-Prisma).
 */
@Module({
  imports: [CachePurgeModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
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
