import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { AttributesController } from './attributes.controller';
import { AttributesService } from './attributes.service';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('attributes.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_ATTRIBUTES_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * 'attributes.reads' is registered in closure-flags.registry.ts
 * with DRIZZLE_CLOSURE_ATTRIBUTES_READS(+_TENANTS) companions in
 * docker-compose.yml, .env.example, apps/backend/.env.example and
 * portainer/portainer-stack.json (change-completeness rule);
 * defaults are off (fail-to-Prisma).
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule],
  controllers: [AttributesController],
  providers: [AttributesService],
})
export class AttributesModule {}
