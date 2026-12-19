import { Module } from '@nestjs/common';
import { TenantSubscriptionController } from './tenant-subscription.controller';
import { TenantSubscriptionService } from './tenant-subscription.service';
import { RealtimeModule } from '../realtime/realtime.module';

/**
 * Tenant self-service subscription hub (plan catalogue + plan-change
 * requests, proxied to the platform API).
 *
 * Wiring: add TenantSubscriptionModule to AppModule imports.
 */
@Module({
  imports: [RealtimeModule],
  controllers: [TenantSubscriptionController],
  providers: [TenantSubscriptionService],
  exports: [TenantSubscriptionService],
})
export class TenantSubscriptionModule {}
