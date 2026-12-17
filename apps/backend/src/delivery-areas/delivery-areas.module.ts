import { Module } from '@nestjs/common';
import { DeliveryAreasController } from './delivery-areas.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule for the closure-flag-gated
 * Drizzle read path ('delivery-areas.reads', packet13e; registry/env
 * in the integration packet, defaults off fail-to-Prisma). Pool is
 * lazy — flag-off boot unchanged. PrismaModule import pre-exists.
 */
@Module({
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [DeliveryAreasController],
})
export class DeliveryAreasModule {}
