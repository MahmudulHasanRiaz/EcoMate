/**
 * Realtime Unified Inbox transport.
 *
 * Socket.IO is the primary bidirectional transport (WebSocket first,
 * Engine.IO polling only as its built-in fallback). The official Redis
 * adapter carries rooms/presence across API replicas; the Redis emitter
 * lets HTTP handlers and queue workers publish into those rooms without
 * owning a Socket.IO server. Without Redis, the local gateway server is
 * used (single-replica/dev behaviour). Clients additionally resume from
 * a durable message cursor after reconnect, so a missed ephemeral event
 * never means a missed message.
 */
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { Emitter } from '@socket.io/redis-emitter';
import type { Server } from 'socket.io';

export type InboxRealtimeType =
  | 'inbox.updated'
  | 'inbox.message'
  | 'inbox.typing'
  | 'inbox.presence'
  | 'inbox.read';

export interface InboxRealtimeMessage {
  id: string;
  conversationId: string;
  direction: string;
  body: string;
  status: string;
  senderUserId?: string | null;
  clientMessageId?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface InboxEvent {
  id: string;
  type: InboxRealtimeType;
  tenantId: string;
  conversationId?: string;
  channel?: string;
  message?: InboxRealtimeMessage;
  actor?: 'admin' | 'visitor';
  typing?: boolean;
  presence?: { admins: number; visitors: number };
  readThrough?: string;
  at: string;
}

export type InboxEventInput = Omit<InboxEvent, 'id' | 'at'> &
  Partial<Pick<InboxEvent, 'id' | 'at'>>;

export const INBOX_NAMESPACE = '/inbox';
export const inboxAdminRoom = (tenantId: string) => `tenant:${tenantId}:admin`;
export const inboxConversationRoom = (tenantId: string, conversationId: string) =>
  `tenant:${tenantId}:conversation:${conversationId}`;

export function createInboxRedis(): Redis | null {
  const url = process.env.REDIS_URL;
  const host = process.env.REDIS_HOST;
  if (!url && !host) return null;
  const opts = { lazyConnect: true, maxRetriesPerRequest: 1, enableReadyCheck: true };
  return url
    ? new Redis(url, opts)
    : new Redis({
        host,
        port: Number(process.env.REDIS_PORT) || 6379,
        password: process.env.REDIS_PASSWORD || undefined,
        ...opts,
      });
}

export function realtimeMessage(row: {
  id: string;
  conversationId: string;
  direction: string;
  body: string;
  status: string;
  senderUserId?: string | null;
  metadata?: unknown;
  createdAt: Date | string;
  updatedAt?: Date | string;
}): InboxRealtimeMessage {
  const metadata =
    row.metadata && typeof row.metadata === 'object'
      ? (row.metadata as Record<string, unknown>)
      : {};
  return {
    id: row.id,
    conversationId: row.conversationId,
    direction: row.direction,
    body: row.body,
    status: row.status,
    senderUserId: row.senderUserId ?? null,
    clientMessageId:
      typeof metadata.clientMessageId === 'string' ? metadata.clientMessageId : null,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    ...(row.updatedAt
      ? { updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt) }
      : {}),
  };
}

@Injectable()
export class InboxEventsService implements OnModuleDestroy {
  private readonly logger = new Logger(InboxEventsService.name);
  private server: Server | null = null;
  private emitter: Emitter | null = null;
  private emitterRedis: Redis | null = null;
  private emitterTried = false;

  attachServer(server: Server): void {
    this.server = server;
  }

  publish(input: InboxEventInput): void {
    const event: InboxEvent = {
      ...input,
      id: input.id ?? randomUUID(),
      at: input.at ?? new Date().toISOString(),
    };
    const rooms = this.roomsFor(event);
    if (rooms.length === 0) return;
    this.ensureEmitter();
    if (this.emitter) {
      try {
        this.emitter.of(INBOX_NAMESPACE).to(rooms).emit(event.type, event);
        return;
      } catch (error) {
        this.logger.warn(
          `Inbox Redis emitter failed, using local server: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.server?.to(rooms).emit(event.type, event);
  }

  publishMessage(input: {
    tenantId: string;
    channel?: string;
    message: Parameters<typeof realtimeMessage>[0];
  }): void {
    const message = realtimeMessage(input.message);
    this.publish({
      type: 'inbox.message',
      tenantId: input.tenantId,
      conversationId: message.conversationId,
      channel: input.channel,
      message,
    });
    this.publish({
      type: 'inbox.updated',
      tenantId: input.tenantId,
      conversationId: message.conversationId,
      channel: input.channel,
    });
  }

  private roomsFor(event: InboxEvent): string[] {
    if (!event.tenantId) return [];
    if (event.type === 'inbox.message') {
      if (!event.conversationId || event.message?.direction === 'INTERNAL_NOTE') {
        return [inboxAdminRoom(event.tenantId)];
      }
      return [inboxConversationRoom(event.tenantId, event.conversationId)];
    }
    if (
      (event.type === 'inbox.typing' ||
        event.type === 'inbox.presence' ||
        event.type === 'inbox.read') &&
      event.conversationId
    ) {
      return [inboxConversationRoom(event.tenantId, event.conversationId)];
    }
    return [inboxAdminRoom(event.tenantId)];
  }

  private ensureEmitter(): void {
    if (this.emitterTried) return;
    this.emitterTried = true;
    try {
      this.emitterRedis = createInboxRedis();
      if (!this.emitterRedis) return;
      this.emitterRedis.on('error', () => undefined);
      this.emitter = new Emitter(this.emitterRedis);
    } catch (error) {
      this.logger.warn(
        `Inbox Redis emitter unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.emitter = null;
      this.emitterRedis = null;
    }
  }

  onModuleDestroy(): void {
    this.emitterRedis?.disconnect();
    this.server = null;
  }
}
