import { Module } from '@nestjs/common';
import { BrandsService } from './brands.service';
import { BrandsController } from './brands.controller';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle paths ('brands.reads' +
 * packet17-D 'brands.writes' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_BRANDS_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when a closure is enabled. The
 * 'brands.writes' registry entry + DRIZZLE_CLOSURE_BRANDS_WRITES(+_TENANTS)
 * companions land in the packet17 integration packet; defaults off.
 * 'brands.reads' is registered in closure-flags.registry.ts
 * with DRIZZLE_CLOSURE_BRANDS_READS(+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json (change-completeness rule);
 * defaults are off (fail-to-Prisma). Packet42-G imports ShadowModule: dual-read shadow companions OFF. PrismaModule is @Global (imported
 * by AppModule), so it is not re-imported here — same as the other
 * converted modules; re-importing it would force tenant DB config at
 * module-boot time in tests.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [BrandsController],
  providers: [BrandsService],
  exports: [BrandsService],
})
export class BrandsModule {}
