import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { CachePurgeController } from './cache-purge.controller';
import { CachePurgeService } from './cache-purge.service';

/**
 * "Purge all cache" module (P0 stale-bundle round, 2026-11-12).
 * CacheModule and PrismaModule are both @Global.
 * DatabaseModule + ClosureFlagsModule are imported for the
 * packet21-D dual-path write closure ('cache-purge.writes',
 * flag-off; construction never connects).
 * The service is exported so the SW-fix follow-up (or a future
 * deploy hook) can trigger a purge programmatically.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [CachePurgeController],
  providers: [CachePurgeService],
  exports: [CachePurgeService],
})
export class CachePurgeModule {}
