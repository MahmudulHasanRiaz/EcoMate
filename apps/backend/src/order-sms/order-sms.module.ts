import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { PrismaModule } from '../prisma/prisma.module';
import { DatabaseModule } from '../database/database.module';
import { ClosureFlagsModule } from '../database/flags';
import { ShadowModule } from '../database/shadow';
import { processorsEnabled } from '../common/worker-mode';
import { OrderSmsController } from './order-sms.controller';
import { OrderSmsProcessor } from './order-sms.processor';
import { ORDER_SMS_QUEUE, OrderSmsService } from './order-sms.service';

/**
 * Order SMS queue + settings/log surface. The queue registration stays
 * in every worker mode (HTTP/order paths must still enqueue); the
 * processor runs only in worker/all modes — same split as email.
 * TenantFeatureFlagsService is global (FeatureFlagsModule).
 */
@Module({
  imports: [
    PrismaModule,
    DatabaseModule,
    ClosureFlagsModule,
    ShadowModule,
    BullModule.registerQueue({ name: ORDER_SMS_QUEUE }),
  ],
  controllers: [OrderSmsController],
  providers: [
    OrderSmsService,
    ...(processorsEnabled() ? [OrderSmsProcessor] : []),
  ],
  exports: [OrderSmsService],
})
export class OrderSmsModule {}
