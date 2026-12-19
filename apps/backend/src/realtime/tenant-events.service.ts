/**
 * Publish helper for the /tenant Socket.IO namespace (WS-first:
 * replaces the orders SSE stream + the dark Go realtime-fanout).
 *
 * Same transport contract as InboxEventsService: the official Redis
 * emitter carries events to every API replica's gateway (rooms are
 * fanned out by the Redis adapter installed in main.ts); without
 * Redis, the local gateway server is used (single-replica/dev).
 * Events are ephemeral invalidations, never a record: clients
 * refetch over HTTP after reconnect, so a missed event never means
 * missed data.
 *
 * Room model: every staff socket joins `tenant:{tenantId}` plus one
 * `tenant:{tenantId}:topic:{topic}` room per topic signed into its
 * ticket. publish() emits ONLY to the topic room — never to the
 * tenant room — so topic permission gates cannot be bypassed by a
 * tenant-wide broadcast. The tenant room exists for future
 * genuinely tenant-wide, non-sensitive signals; do not publish
 * topic data to it.
 */
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { Emitter } from '@socket.io/redis-emitter';
import type { Server } from 'socket.io';
// Shared Redis config (REDIS_URL / REDIS_HOST...). Named for inbox
// historically; rename to createRealtimeRedis in a follow-up that
// also touches inbox-events.service.ts + inbox-redis-io.adapter.ts.
import { createInboxRedis } from '../inbox/inbox-events.service';
import { TENANT_TOPICS, type TenantTopic } from './tenant-socket-ticket';

export type { TenantTopic } from './tenant-socket-ticket';

export const TENANT_NAMESPACE = '/tenant';
export const tenantRoom = (tenantId: string) => `tenant:${tenantId}`;
export const tenantTopicRoom = (tenantId: string, topic: TenantTopic) =>
  `tenant:${tenantId}:topic:${topic}`;

export interface TenantEventInput {
  tenantId: string;
  topic: TenantTopic;
  /** Wire event name, e.g. 'order.created'. Keep names stable/versioned
   * by payload shape, same convention as inbox.* events. */
  type: string;
  /** Invalidation payload only (ids/status), never full records/PII:
   * every topic-room member receives it; detail is refetched over
   * the permission-guarded HTTP API. */
  data?: unknown;
}

export interface TenantEvent extends TenantEventInput {
  id: string;
  at: string;
}

@Injectable()
export class TenantEventsService implements OnModuleDestroy {
  private readonly logger = new Logger(TenantEventsService.name);
  private server: Server | null = null;
  private emitter: Emitter | null = null;
  private emitterRedis: Redis | null = null;
  /** Bounded emitter-init retry, same rationale as InboxEventsService:
   * a transient Redis/config failure at first publish must not pin
   * every later event to the local server for the process lifetime. */
  private emitterNextAttemptAt = 0;

  constructor(
    // Test seam only; production uses the shared realtime Redis config.
    @Optional()
    @Inject('TENANT_EMITTER_REDIS_FACTORY')
    private readonly redisFactory: () => Redis | null = createInboxRedis,
    @Optional()
    @Inject('TENANT_EMITTER_RETRY_MS')
    private readonly emitterRetryMs: number = 30_000,
  ) {}

  attachServer(server: Server): void {
    this.server = server;
  }

  /**
   * Publish one tenant-topic event. Fail-closed and never throws:
   * realtime must never slow or fail the business write that
   * triggered it (the old OrdersEventService fanout rule).
   */
  publish(input: TenantEventInput): void {
    if (!input.tenantId) {
      this.logger.warn(
        `Dropping ${input.type} published without tenantId (fail closed)`,
      );
      return;
    }
    if (!TENANT_TOPICS.includes(input.topic)) {
      this.logger.warn(
        `Dropping ${input.type} for unknown topic ${String(input.topic)}`,
      );
      return;
    }
    const event: TenantEvent = {
      ...input,
      id: randomUUID(),
      at: new Date().toISOString(),
    };
    try {
      this.emitToRoom(tenantTopicRoom(input.tenantId, input.topic), event);
    } catch (error) {
      this.logger.warn(
        `Tenant realtime publish failed (${input.type}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Redis emitter when available, else the local gateway server.
   * Mirrors InboxEventsService.emitToRooms, including tearing down a
   * dead emitter connection instead of silently dropping events. */
  private emitToRoom(room: string, event: TenantEvent): void {
    this.ensureEmitter();
    if (this.emitter && this.emitterRedis) {
      const status = this.emitterRedis.status;
      if (status === 'end' || status === 'close') {
        this.logger.warn(
          `Tenant Redis emitter connection ${status}, using local server`,
        );
        this.dropEmitter();
      } else {
        try {
          this.emitter.of(TENANT_NAMESPACE).to(room).emit(event.type, event);
          this.emitter.of(TENANT_NAMESPACE).to(room).emit('tenant.invalidate', event);
          return;
        } catch (error) {
          this.logger.warn(
            `Tenant Redis emitter failed, using local server: ${error instanceof Error ? error.message : String(error)}`,
          );
          this.dropEmitter();
        }
      }
    }
    this.server?.to(room).emit(event.type, event);
    this.server?.to(room).emit('tenant.invalidate', event);
  }

  private dropEmitter(): void {
    const redis = this.emitterRedis;
    this.emitter = null;
    this.emitterRedis = null;
    this.emitterNextAttemptAt = Date.now() + this.emitterRetryMs;
    redis?.disconnect();
  }

  private ensureEmitter(): void {
    if (this.emitter) return;
    const now = Date.now();
    if (now < this.emitterNextAttemptAt) return;
    this.emitterNextAttemptAt = now + this.emitterRetryMs;
    try {
      const redis = this.redisFactory();
      if (!redis) return; // Redis unconfigured; retry after the interval
      redis.on('error', (error: Error) => {
        if (this.emitterRedis !== redis) return;
        this.logger.warn(
          `Tenant Redis emitter connection error, using local server: ${error.message}`,
        );
        this.dropEmitter();
      });
      this.emitterRedis = redis;
      this.emitter = new Emitter(redis);
    } catch (error) {
      this.logger.warn(
        `Tenant Redis emitter unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.emitter = null;
      this.emitterRedis = null;
    }
  }

  onModuleDestroy(): void {
    this.emitterRedis?.disconnect();
    this.emitter = null;
    this.emitterRedis = null;
    this.emitterNextAttemptAt = 0;
    this.server = null;
  }
}
