/**
 * Node consumer for the `inbox.events.v1` envelope (Round 2 Stage 4
 * prerequisite; SENDS.md "inbox.events.v1 envelope + Node consumer").
 *
 * Go publishes every inbox event as `{"version":1,"event":{...}}` on
 * Redis channel `inbox.events.v1`, alongside the Socket.IO emitter
 * frame. This consumer is the Node-side seam for audit / cost
 * metering and the V2 AI service boundary. It must NEVER re-publish
 * to Socket.IO rooms — the emitter frame already does that, and
 * re-publishing would double-deliver.
 *
 * Safety: validates envelope version + tenant, dedupes on event id
 * (short Redis SET NX window, so multiple replicas handle an event
 * once), reconnects with backoff via ioredis, and never throws into
 * the app. Without Redis configured it is a logged no-op. Disable
 * with `INBOX_EVENTS_CONSUMER_ENABLED=false`.
 */
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import type Redis from 'ioredis';
import { createInboxRedis, type InboxEvent } from './inbox-events.service';

export const INBOX_EVENTS_CHANNEL = 'inbox.events.v1';
export const INBOX_EVENTS_DEDUPE_PREFIX = 'inbox:events:seen:';
export const INBOX_EVENTS_DEDUPE_TTL_SECONDS = 300;

export type InboxLifecycleKind = 'received' | 'sent' | 'failed' | 'other';

export interface DecodedInboxEnvelope {
  version: 1;
  event: InboxEvent;
}

/** Decode + validate one envelope payload. Null = ignore (logged by caller). */
export function decodeInboxEnvelope(raw: string): DecodedInboxEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const envelope = parsed as Record<string, unknown>;
  if (envelope.version !== 1) return null;
  const event = envelope.event;
  if (!event || typeof event !== 'object') return null;
  const e = event as Record<string, unknown>;
  if (typeof e.id !== 'string' || !e.id) return null;
  if (typeof e.type !== 'string' || !e.type) return null;
  if (typeof e.tenantId !== 'string' || !e.tenantId) return null;
  return { version: 1, event: event as InboxEvent };
}

/** Message lifecycle mapping for consumers (SENDS.md). */
export function classifyInboxEvent(event: InboxEvent): InboxLifecycleKind {
  if (event.type !== 'inbox.message' || !event.message) return 'other';
  if (event.message.direction === 'INBOUND') return 'received';
  if (event.message.status === 'FAILED') return 'failed';
  if (
    event.message.direction === 'OUTBOUND' &&
    ['SENT', 'DELIVERED', 'READ'].includes(event.message.status)
  ) {
    return 'sent';
  }
  return 'other';
}

@Injectable()
export class InboxEventsConsumerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(InboxEventsConsumerService.name);
  private subscriber: Redis | null = null;
  private dedupeRedis: Redis | null = null;
  private readonly counts: Record<InboxLifecycleKind, number> = {
    received: 0,
    sent: 0,
    failed: 0,
    other: 0,
  };

  constructor(
    // Test seam only; production uses the shared inbox Redis config.
    @Optional()
    @Inject('INBOX_EVENTS_REDIS_FACTORY')
    private readonly redisFactory: () => Redis | null = createInboxRedis,
  ) {}

  onModuleInit(): void {
    if (process.env.INBOX_EVENTS_CONSUMER_ENABLED === 'false') {
      this.logger.log('inbox.events.v1 consumer disabled by config');
      return;
    }
    try {
      this.subscriber = this.redisFactory();
      this.dedupeRedis = this.redisFactory();
    } catch (error) {
      this.logger.warn(
        `inbox.events.v1 consumer unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    if (!this.subscriber) {
      this.logger.log(
        'inbox.events.v1 consumer idle: Redis not configured (REDIS_URL/REDIS_HOST)',
      );
      return;
    }
    this.subscriber.on('error', () => undefined);
    this.dedupeRedis?.on('error', () => undefined);
    this.subscriber.on('message', (channel: string, raw: string) => {
      if (channel !== INBOX_EVENTS_CHANNEL) return;
      void this.handleRaw(raw).catch(() => undefined);
    });
    // ioredis reconnects with backoff by default; subscribe is
    // re-issued on reconnect. Failure here must never crash boot.
    this.subscriber
      .subscribe(INBOX_EVENTS_CHANNEL)
      .catch((error: unknown) => {
        this.logger.warn(
          `inbox.events.v1 subscribe failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([
      this.closeClient(this.subscriber),
      this.closeClient(this.dedupeRedis),
    ]);
    this.subscriber = null;
    this.dedupeRedis = null;
  }

  /** Lifecycle counts since boot (audit/metering seam + tests). */
  getCounts(): Record<InboxLifecycleKind, number> {
    return { ...this.counts };
  }

  /**
   * Handle one raw envelope. Returns the lifecycle kind when handled,
   * null when ignored (invalid, wrong version/tenant, duplicate).
   * Never throws.
   */
  async handleRaw(raw: string): Promise<InboxLifecycleKind | null> {
    const decoded = decodeInboxEnvelope(raw);
    if (!decoded) {
      this.logger.debug('Ignoring invalid inbox.events.v1 envelope');
      return null;
    }
    const { event } = decoded;
    if (!(await this.claimEvent(event.id))) return null;
    const kind = classifyInboxEvent(event);
    this.onInboxEvent(event, kind);
    return kind;
  }

  /**
   * Dispatch seam: first consumers are audit/cost metering and the
   * V2 AI boundary. Default handler records counts + a structured
   * audit line for message lifecycle events. Must NOT re-publish to
   * Socket.IO rooms.
   */
  protected onInboxEvent(event: InboxEvent, kind: InboxLifecycleKind): void {
    this.counts[kind] += 1;
    if (kind === 'other') return;
    this.logger.log(
      `inbox event ${kind} tenant=${event.tenantId} conversation=${event.conversationId ?? '-'} message=${event.message?.id ?? '-'} status=${event.message?.status ?? '-'}`,
    );
  }

  /** Once-only claim across replicas; fail-open if dedupe Redis is down. */
  private async claimEvent(eventId: string): Promise<boolean> {
    if (!this.dedupeRedis) return true;
    try {
      const claimed = await this.dedupeRedis.set(
        `${INBOX_EVENTS_DEDUPE_PREFIX}${eventId}`,
        '1',
        'EX',
        INBOX_EVENTS_DEDUPE_TTL_SECONDS,
        'NX',
      );
      return claimed === 'OK';
    } catch {
      // Dedupe unavailable: handling twice is safer than dropping an
      // audit/metering event; the handler is count/log only today.
      return true;
    }
  }

  private async closeClient(redis: Redis | null): Promise<void> {
    if (!redis) return;
    try {
      await redis.quit();
    } catch {
      try {
        redis.disconnect();
      } catch {
        // already gone
      }
    }
  }
}
