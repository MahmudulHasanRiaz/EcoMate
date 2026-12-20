import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { AttributesController } from './attributes.controller';
import { AttributesService } from './attributes.service';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle paths ('attributes.reads' +
 * packet17-D 'attributes.writes' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_ATTRIBUTES_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when a closure is enabled. The
 * 'attributes.writes' registry entry + DRIZZLE_CLOSURE_ATTRIBUTES_WRITES(+_TENANTS)
 * companions land in the packet17 integration packet; defaults off.
 * 'attributes.reads' is registered in closure-flags.registry.ts
 * with DRIZZLE_CLOSURE_ATTRIBUTES_READS(+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json (change-completeness rule);
 * defaults are off (fail-to-Prisma). Packet42-G imports ShadowModule: dual-read shadow companions OFF.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [AttributesController],
  providers: [AttributesService],
})
export class AttributesModule {}
