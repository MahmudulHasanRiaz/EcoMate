import { Injectable, Logger } from '@nestjs/common';
import { getTenantContext } from '../tenancy/tenant-context';
import { TenantEventsService } from '../realtime/tenant-events.service';

export interface OrderEvent {
  type: 'order.created' | 'order.status_changed' | 'order.trashed' | 'order.restored';
  data: any;
  /** Stamped at emit time from ALS tenant context; never caller-supplied. */
  tenantId?: string;
}

/**
 * Order realtime events (WS-first).
 *
 * Publishes to the /tenant Socket.IO namespace, topic room
 * `tenant:{tenantId}:topic:orders`, via TenantEventsService (Redis
 * emitter across replicas, local gateway server without Redis).
 * This replaces BOTH the in-process SSE stream
 * (GET /orders/stream/updates, deleted) and the dark Go
 * realtime-fanout dual-publish + stream-token mint
 * (GET /orders/stream/token, deleted): one transport, one ticket
 * (POST /realtime/ticket), no EventSource.
 *
 * Tenant isolation (gorust-audit-c, preserved): events are stamped
 * with the emitting tenant from ALS context, caller-supplied
 * tenantId is ignored, and events emitted without a tenant context
 * are dropped (fail closed) instead of broadcast. Room membership
 * is permission-gated at ticket mint (view_orders et al.), so an
 * order event can only reach staff of the emitting tenant who may
 * see orders.
 *
 * Publish is fire-and-forget and never throws: realtime must never
 * slow or fail an order write. Events are id/status invalidations;
 * clients refetch order detail over the guarded HTTP API.
 */
@Injectable()
export class OrdersEventService {
  private readonly logger = new Logger(OrdersEventService.name);

  constructor(private readonly tenantEvents: TenantEventsService) {}

  emit(event: OrderEvent) {
    const tenantId = getTenantContext()?.tenantId;
    if (!tenantId) {
      this.logger.warn(
        `Dropping ${event.type} emitted without tenant context (fail closed)`,
      );
      return;
    }
    try {
      this.tenantEvents.publish({
        tenantId,
        topic: 'orders',
        type: event.type,
        data: event.data,
      });
    } catch (err) {
      // TenantEventsService.publish already swallows its own errors;
      // this guard keeps the order-write path safe regardless.
      this.logger.warn(
        `order realtime publish failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
