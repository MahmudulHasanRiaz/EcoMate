import { Module } from '@nestjs/common';
import { TenantEventsService } from './tenant-events.service';
import { TenantRealtimeController } from './tenant-realtime.controller';
import { TenantRealtimeGateway } from './tenant-realtime.gateway';

/**
 * Tenant staff realtime (/tenant namespace). Imports nothing from
 * feature modules: publishers (orders, packing, payments+refunds, dispatch,
 * inventory, billing/subscription/registry-sync entitlements;
 * dashboard is co-published by those write sites) import this
 * module and publish via realtime/publish-tenant-topic, so no cycle
 * can form. Registered once in AppModule; the gateway shares the
 * /api/socket.io endpoint + Redis adapter with the inbox gateway.
 */
@Module({
  controllers: [TenantRealtimeController],
  providers: [TenantEventsService, TenantRealtimeGateway],
  exports: [TenantEventsService],
})
export class RealtimeModule {}
