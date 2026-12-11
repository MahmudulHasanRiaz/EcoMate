import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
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

  /**
   * Mint a short-lived realtime-fanout stream token for one staff user
   * of exactly one tenant (dark until REALTIME_FANOUT_URL +
   * REALTIME_FANOUT_SECRET >= 32 chars are set; fail-closed 503
   * otherwise, so the admin client keeps using the in-process SSE
   * endpoint). Tenant and user come from the authenticated request
   * context at the controller — never from client input — and both
   * are inside the signed payload, so a token cannot be replayed for
   * another tenant or user: sig = hex(HMAC-SHA256(secret,
   * "stream.<tenantId>.<userId>.<exp>")). Must stay byte-identical
   * to apps/realtime-fanout/server.go handleStream.
   */
  mintStreamToken(tenantId: string, userId: string) {
    const url = process.env['REALTIME_FANOUT_URL'];
    const secret = process.env['REALTIME_FANOUT_SECRET'];
    if (!url || !secret || secret.length < 32) {
      throw new ServiceUnavailableException(
        'realtime fanout is not configured',
      );
    }
    // Dots are the payload separator: an id containing one could
    // shift fields and forge another tenant/user binding.
    if (!/^[A-Za-z0-9_-]+$/.test(tenantId) || !/^[A-Za-z0-9_-]+$/.test(userId)) {
      throw new ServiceUnavailableException('invalid stream identity');
    }
    const exp = Math.floor(Date.now() / 1000) + 300; // 5 minutes
    const sig = createHmac('sha256', secret)
      .update(`stream.${tenantId}.${userId}.${exp}`)
      .digest('hex');
    const q = new URLSearchParams({
      tenantId,
      userId,
      exp: String(exp),
      sig,
    });
    return {
      enabled: true as const,
      // Same-origin edge path (portainer/Caddyfile @realtime_stream);
      // the fanout service itself has no published host port.
      streamPath: `/api/realtime/stream?${q.toString()}`,
      tenantId,
      userId,
      exp,
    };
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
