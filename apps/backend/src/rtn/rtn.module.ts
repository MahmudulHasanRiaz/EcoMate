import { Module } from '@nestjs/common';
import { RtnController } from './rtn.controller';
import { RtnService } from './rtn.service';
import { OrdersModule } from '../orders/orders.module';
import { DispatchModule } from '../dispatch/dispatch.module';
import { StockModule } from '../stock/stock.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule are imported for the
 * closure-flag-gated Drizzle read path ('rtn.reads' via
 * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_RTN_READS, gated by the
 * DRIZZLE_DATABASE_ENABLED master switch). Safe while flags
 * are off: DatabaseService construction never connects — the
 * pg pool is created lazily on the first withTenant call,
 * which only happens when the closure is enabled.
 * The 'rtn.reads' registry entry + env companions land in
 * the coordinator integration packet; defaults are off
 * (fail-to-Prisma). PrismaModule is @Global (imported by
 * AppModule), so it is not re-imported here.
 */
@Module({
  controllers: [RtnController],
  providers: [RtnService],
  exports: [RtnService],
  imports: [
    OrdersModule,
    DispatchModule,
    StockModule,
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
  ],
})
export class RtnModule {}
