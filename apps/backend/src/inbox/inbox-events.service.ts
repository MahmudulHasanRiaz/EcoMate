/**
 * Realtime Unified Inbox updates for the admin workspace.
 * In-process subscribers (SSE) + Redis pub/sub fan-out so an event
 * raised on any replica reaches admins connected to another replica.
 * Redis is best-effort: without it, same-replica delivery still works
 * and the admin client also refetches on focus/poll fallback.
 */
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Observable, Subject } from 'rxjs';
import Redis from 'ioredis';

export interface InboxEvent {
  type: 'inbox.updated';
  tenantId: string;
  conversationId?: string;
  channel?: string;
}

const REDIS_CHANNEL = 'ecomate:inbox:events';
const ORIGIN = Math.random().toString(36).slice(2);

@Injectable()
export class InboxEventsService implements OnModuleDestroy {
  private readonly logger = new Logger(InboxEventsService.name);
  private readonly subjects = new Map<string, Subject<InboxEvent>>();
  private pub: Redis | null = null;
  private sub: Redis | null = null;
  private redisTried = false;

  publish(event: InboxEvent): void {
    this.deliver(event);
    this.ensureRedis();
    this.pub
      ?.publish(REDIS_CHANNEL, JSON.stringify({ ...event, origin: ORIGIN }))
      .catch(() => undefined);
  }

  stream(tenantId: string): Observable<{ data: InboxEvent }> {
    let subject = this.subjects.get(tenantId);
    if (!subject) {
      subject = new Subject<InboxEvent>();
      this.subjects.set(tenantId, subject);
    }
    this.ensureRedis();
    return new Observable((subscriber) => {
      const sub = subject!.subscribe({
        next: (event) => subscriber.next({ data: event }),
      });
      return () => sub.unsubscribe();
    });
  }

  private deliver(event: InboxEvent): void {
    this.subjects.get(event.tenantId)?.next(event);
  }

  private ensureRedis(): void {
    if (this.redisTried) return;
    this.redisTried = true;
    const url = process.env.REDIS_URL;
    const host = process.env.REDIS_HOST;
    if (!url && !host) return;
    try {
      const opts = { lazyConnect: true, maxRetriesPerRequest: 1 };
      this.pub = url
        ? new Redis(url, opts)
        : new Redis({
            host,
            port: Number(process.env.REDIS_PORT) || 6379,
            password: process.env.REDIS_PASSWORD || undefined,
            ...opts,
          });
      this.sub = this.pub.duplicate();
      this.sub.on('message', (_channel, raw) => {
        try {
          const event = JSON.parse(raw) as InboxEvent & { origin?: string };
          if (event?.tenantId && event.origin !== ORIGIN) this.deliver(event);
        } catch {
          // Ignore malformed fan-out payloads.
        }
      });
      this.sub
        .subscribe(REDIS_CHANNEL)
        .catch((e) => this.logger.warn(`Inbox Redis subscribe failed: ${e}`));
      this.pub.on('error', () => undefined);
      this.sub.on('error', () => undefined);
    } catch (error) {
      this.logger.warn(
        `Inbox Redis fan-out unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.pub = null;
      this.sub = null;
    }
  }

  onModuleDestroy(): void {
    this.pub?.disconnect();
    this.sub?.disconnect();
    for (const subject of this.subjects.values()) subject.complete();
    this.subjects.clear();
  }
}
