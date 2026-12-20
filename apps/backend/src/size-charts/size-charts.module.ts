import { Module } from '@nestjs/common';
import { SizeChartsController } from './size-charts.controller';
import { SizeChartsService } from './size-charts.service';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle paths ('size-charts.reads' +
 * packet16-J 'size-charts.writes' via DRIZZLE_CLOSURES /
 * DRIZZLE_CLOSURE_SIZE_CHARTS_READS / _WRITES, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags are off:
 * DatabaseService construction never connects — the pg pool is
 * created lazily on the first withTenant call, which only happens
 * when the closure is enabled.
 * The 'size-charts.writes' registry entry +
 * DRIZZLE_CLOSURE_SIZE_CHARTS_WRITES (+_TENANTS) companions land in
 * the packet16 integration packet (change-completeness rule);
 * defaults are
 * off (fail-to-Prisma). PrismaModule is @Global (imported by
 * AppModule), so it is not re-imported here — same as the other
 * converted modules; re-importing it would force tenant DB config at
 * module-boot time in tests.
 * Packet43-G imports ShadowModule: dual-read shadow companions OFF.
 */
@Module({
  imports: [DatabaseModule, ClosureFlagsModule, ShadowModule],
  controllers: [SizeChartsController],
  providers: [SizeChartsService],
  exports: [SizeChartsService],
})
export class SizeChartsModule {}
