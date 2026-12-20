import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { DesignationsController } from './designations.controller';
import { DesignationsService } from './designations.service';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle paths ('designations.reads' +
 * packet16-J 'designations.writes' via DRIZZLE_CLOSURES /
 * DRIZZLE_CLOSURE_DESIGNATIONS_READS / _WRITES, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * 'designations.reads' is registered in closure-flags.registry.ts
 * with env companions; the 'designations.writes' registry entry +
 * DRIZZLE_CLOSURE_DESIGNATIONS_WRITES(+_TENANTS) companions land in
 * the packet16 integration packet (change-completeness rule);
 * defaults are off (fail-to-Prisma).
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [DesignationsController],
  providers: [DesignationsService],
  exports: [DesignationsService],
})
export class DesignationsModule {}
