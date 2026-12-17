import { Module } from '@nestjs/common';
import { SizeChartsController } from './size-charts.controller';
import { SizeChartsService } from './size-charts.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('size-charts.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_SIZE_CHARTS_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * The 'size-charts.reads' registry entry + DRIZZLE_CLOSURE_SIZE_CHARTS_READS
 * (+_TENANTS) companions in docker-compose.yml, .env.example,
 * apps/backend/.env.example and portainer/portainer-stack.json land
 * in the integration packet (change-completeness rule); defaults are
 * off (fail-to-Prisma). PrismaModule is @Global (imported by
 * AppModule), so it is not re-imported here — same as the other
 * converted modules; re-importing it would force tenant DB config at
 * module-boot time in tests.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule],
  controllers: [SizeChartsController],
  providers: [SizeChartsService],
  exports: [SizeChartsService],
})
export class SizeChartsModule {}
