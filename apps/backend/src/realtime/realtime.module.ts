import { Module } from '@nestjs/common';
import { TenantEventsService } from './tenant-events.service';
import { TenantRealtimeController } from './tenant-realtime.controller';
import { TenantRealtimeGateway } from './tenant-realtime.gateway';

/**
 * Tenant staff realtime (/tenant namespace). Imports nothing from
 * feature modules: publishers (OrdersModule today; packing /
 * payments / dispatch / inventory / dashboard / entitlements next)
 * import this module and call TenantEventsService.publish, so no
 * cycle can form. Registered once in AppModule; the gateway shares
 * the /api/socket.io endpoint + Redis adapter with the inbox
 * gateway (main.ts InboxRedisIoAdapter covers every namespace).
 */
@Module({
  controllers: [TenantRealtimeController],
  providers: [TenantEventsService, TenantRealtimeGateway],
  exports: [TenantEventsService],
})
export class RealtimeModule {}
