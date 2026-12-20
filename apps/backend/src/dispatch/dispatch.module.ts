import { Module } from '@nestjs/common';
import { DispatchController } from './dispatch.controller';
import { DispatchService } from './dispatch.service';
import { PrismaModule } from '../prisma/prisma.module';
import { CourierManagerModule } from '../courier-manager/courier-manager.module';
import { OrdersModule } from '../orders/orders.module';
import { DispatchCancelModule } from '../dispatch-cancel/dispatch-cancel.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { RealtimeModule } from '../realtime/realtime.module';

@Module({
  imports: [
    // WS-first topic publishers (ADR-010).
    RealtimeModule,
    PrismaModule,
    CourierManagerModule,
    OrdersModule,
    DispatchCancelModule,
    // Packet14-E: dual-path dispatch reads ('dispatch.reads').
    // Registration + env companions integrated by coordinator;
    // unknown closure key fails to Prisma until then. Lazy pool:
    // flag-off boot never connects.
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
  ],
  controllers: [DispatchController],
  providers: [DispatchService],
  exports: [DispatchService],
})
export class DispatchModule {}
