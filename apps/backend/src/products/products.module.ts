import { Module } from '@nestjs/common';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { MediaModule } from '../media/media.module';
import { CustomizationService } from '../customization/customization.service';
import { StoresModule } from '../stores/stores.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('products.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_PRODUCTS_READS, gated by
 * the DRIZZLE_DATABASE_ENABLED master switch). Safe while flags
 * are off: DatabaseService construction never connects — the pg
 * pool is created lazily on the first withTenant call, which
 * only happens when the closure is enabled.
 * The 'products.reads' registry entry +
 * DRIZZLE_CLOSURE_PRODUCTS_READS (+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example
 * and portainer/portainer-stack.json land in the packet9
 * integration packet (change-completeness rule); defaults are
 * off (fail-to-Prisma).
 */
@Module({
  // P5: product writers notify StockStatusSyncService post-commit (acyclic:
  // StoresModule imports only PrismaModule + its own queues).
  imports: [MediaModule, StoresModule, RealtimeModule, DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [ProductsController],
  providers: [ProductsService, CustomizationService],
  // ImportModule injects ProductsService to refresh the persisted PLP
  // sort price (syncEffectivePrice) after CSV price writes.
  exports: [ProductsService],
})
export class ProductsModule {}
