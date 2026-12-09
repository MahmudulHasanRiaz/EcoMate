import { Injectable, Logger } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { Subject, Observable, filter } from 'rxjs';
import { getTenantContext } from '../tenancy/tenant-context';

export interface OrderEvent {
  type: 'order.created' | 'order.status_changed' | 'order.trashed' | 'order.restored';
  data: any;
  /** Stamped at emit time from ALS tenant context; never caller-supplied. */
  tenantId?: string;
}

/**
 * Order realtime events.
 *
 * Launch-scale fixes (gorust-audit-c):
 *  1. TENANT ISOLATION: the previous implementation broadcast every
 *     tenant's order events to every staff SSE subscriber. Events are
 *     now stamped with the emitting tenant and subscribe() filters to
 *     exactly one tenant. Events emitted without a tenant context are
 *     dropped (fail closed) instead of broadcast.
 *  2. CROSS-REPLICA (dark): when REALTIME_FANOUT_URL +
 *     REALTIME_FANOUT_SECRET are set, each event is also published to
 *     the Go realtime-fanout sidecar (apps/realtime-fanout), which
 *     holds the idle SSE connections and fans out per tenant across
 *     replicas. Unset = today's in-process behaviour (still
 *     tenant-filtered). Publish is fire-and-forget with a short
 *     timeout: realtime must never slow or fail an order write.
 */
@Injectable()
export class OrdersEventService {
  private readonly logger = new Logger(OrdersEventService.name);
  private events = new Subject<OrderEvent>();

  emit(event: OrderEvent) {
    const tenantId = getTenantContext()?.tenantId;
    if (!tenantId) {
      this.logger.warn(
        `Dropping ${event.type} emitted without tenant context (fail closed)`,
      );
      return;
    }
    const stamped: OrderEvent = { ...event, tenantId };
    this.events.next(stamped);
    void this.publishToFanout(stamped).catch((err) => {
      this.logger.warn(`realtime-fanout publish failed: ${err?.message ?? err}`);
    });
  }

  subscribe(tenantId: string): Observable<OrderEvent> {
    return this.events
      .asObservable()
      .pipe(filter((event) => event.tenantId === tenantId));
  }

  private async publishToFanout(event: OrderEvent): Promise<void> {
    const url = process.env['REALTIME_FANOUT_URL'];
    const secret = process.env['REALTIME_FANOUT_SECRET'];
    if (!url || !secret) return; // dark: in-process only
    const body = JSON.stringify({
      tenantId: event.tenantId,
      type: event.type,
      data: event.data,
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', secret)
      .update(`${ts}.${body}`)
      .digest('hex');
    await fetch(`${url.replace(/\/+$/, '')}/internal/publish`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-fanout-timestamp': ts,
        'x-fanout-signature': signature,
      },
      body,
      signal: AbortSignal.timeout(2000),
    });
  }
}
