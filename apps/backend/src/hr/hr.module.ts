import { Module } from '@nestjs/common';
import { HrController } from './hr.controller';
import { HrService } from './hr.service';
import { OrdersModule } from '../orders/orders.module';
import { TasksModule } from '../tasks/tasks.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

/**
 * DatabaseModule + ClosureFlagsModule imported for the packet27-A
 * dual-path read closure ('hr.reads', flag-off; construction never
 * connects, Prisma serves everything while the flag is off).
 */
@Module({
  imports: [
    OrdersModule,
    TasksModule,
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
  ],
  controllers: [HrController],
  providers: [HrService],
})
export class HrModule {}
