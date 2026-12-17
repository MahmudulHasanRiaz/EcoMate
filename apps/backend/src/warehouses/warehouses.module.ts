import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { WarehousesController } from './warehouses.controller';
import { WarehousesService } from './warehouses.service';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('warehouses.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_WAREHOUSES_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Reads only — every
 * warehouse/bin/stock-adjacent write stays on Prisma. Safe while
 * flags are off: DatabaseService construction never connects — the
 * pg pool is created lazily on the first withTenant call, which only
 * happens when the closure is enabled.
 * 'warehouses.reads' is registered in closure-flags.registry.ts
 * with DRIZZLE_CLOSURE_WAREHOUSES_READS(+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json (change-completeness rule);
 * defaults are off (fail-to-Prisma). Packet40-B also imports
 * ShadowModule: findAll/findOne dual-read shadow, companions OFF.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [WarehousesController],
  providers: [WarehousesService],
})
export class WarehousesModule {}
