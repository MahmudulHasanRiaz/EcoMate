import { Module } from '@nestjs/common';
import { ShippingController } from './shipping.controller';
import { ShippingService } from './shipping.service';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('shipping.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_SHIPPING_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled. PrismaModule import is pre-existing
 * and kept (employees precedent).
 * 'shipping.reads' is registered in closure-flags.registry.ts
 * with env companions (packet 3 integration); defaults off.
 */
@Module({
  imports: [PrismaModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [ShippingController],
  providers: [ShippingService],
  exports: [ShippingService],
})
export class ShippingModule {}
