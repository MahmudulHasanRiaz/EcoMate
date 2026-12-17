import { Module, forwardRef } from '@nestjs/common';
import { PackingController } from './packing.controller';
import { PackingService } from './packing.service';
import { OrdersModule } from '../orders/orders.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';

@Module({
  controllers: [PackingController],
  providers: [PackingService],
  imports: [
    forwardRef(() => OrdersModule),
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
  ],
})
export class PackingModule {}
