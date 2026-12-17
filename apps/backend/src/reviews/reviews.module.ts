import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { ReviewsController } from './reviews.controller';
import { ReviewsService } from './reviews.service';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle paths ('reviews.reads' +
 * packet17-D 'reviews.writes' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_REVIEWS_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when a closure is enabled. The
 * 'reviews.writes' registry entry + DRIZZLE_CLOSURE_REVIEWS_WRITES(+_TENANTS)
 * companions land in the packet17 integration packet; defaults off. 'reviews.reads' is registered in
 * closure-flags.registry.ts with DRIZZLE_CLOSURE_REVIEWS_READS
 * (+_TENANTS) companions in docker-compose.yml, .env.example,
 * apps/backend/.env.example and portainer/portainer-stack.json
 * (change-completeness rule); defaults are off (fail-to-Prisma). Packet42-G imports ShadowModule: dual-read shadow companions OFF.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [ReviewsController],
  providers: [ReviewsService],
})
export class ReviewsModule {}
