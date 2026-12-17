import { Module } from '@nestjs/common';
import { CouponsController } from './coupons.controller';
import { CouponsService } from './coupons.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('coupons.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_COUPONS_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * The 'coupons.reads' registry entry + DRIZZLE_CLOSURE_COUPONS_READS
 * (+_TENANTS) companions in docker-compose.yml, .env.example,
 * apps/backend/.env.example and portainer/portainer-stack.json land
 * in the integration packet (change-completeness rule); defaults are
 * off (fail-to-Prisma). PrismaModule is @Global (imported by
 * AppModule), so it is not re-imported here — same as the other
 * converted modules; re-importing it would force tenant DB config at
 * module-boot time in tests.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [CouponsController],
  providers: [CouponsService],
  exports: [CouponsService],
})
export class CouponsModule {}
