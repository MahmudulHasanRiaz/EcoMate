import { Module } from '@nestjs/common';
import { StoreLocationsController } from './store-locations.controller';
import { StoreLocationsService } from './store-locations.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule for closure-gated Drizzle reads
 * ('store-locations.reads' via DRIZZLE_CLOSURES /
 * DRIZZLE_CLOSURE_STORE_LOCATIONS_READS, gated by
 * DRIZZLE_DATABASE_ENABLED). Safe flag-off: lazy pool, never connects.
 * Registry entry + env companions land in integration packet;
 * defaults off (fail-to-Prisma). PrismaModule is @Global, not
 * re-imported (tags/brands pattern; avoids forcing tenant DB config
 * at test boot) — replaces previous explicit PrismaModule import.
 * Packet43-G imports ShadowModule: dual-read shadow companions OFF.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [StoreLocationsController],
  providers: [StoreLocationsService],
  exports: [StoreLocationsService],
})
export class StoreLocationsModule {}
