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
 *
 * HYBRID-BACKEND BOUNDARY (decided architecture, finalised by Boss): the wire contract here is plain
 * JSON events (inbox.message / typing / presence / read / viewer) with
 * rooms `tenant:{id}:admin` and `tenant:{id}:conversation:{id}` — a
 * future Go realtime service can take over this namespace using the
 * same event names, room keys and `realtimeMessage` payload shape.
 * The presence-lock registry in this file is the one piece that must
 * move with it (per-process Map today; Redis when multi-replica).
 *
 * V1/V2 AI BOUNDARY (decided): V2 brings an agentic AI flow in a
 * SEPARATE LangGraph (LangChain) service — it is not built here and
 * nothing in V1 auto-sends AI content. V1 is ready for it: every
 * inbound message is published as a versioned `inbox.message` event
 * (tenant-scoped, with the full rich payload) which the AI service
 * consumes; the AI service may only return draft suggestions through
 * a versioned API, never send. Guardrailed tools, human approval /
 * handover, audit trail, tenant isolation and cost metering live in
 * the AI service. Tenant-configured auto-reply rules in V1 stay
 * exactly that — tenant-configured, never AI-generated.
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
  | 'inbox.viewer'
  | 'inbox.viewer-request'
  | 'inbox.read';

export interface ConversationViewer {
  userId: string;
  name: string;
  since: string;
}

/** Presence lock TTL: a viewer heartbeat refreshes every ~15s; a lock
 * older than this with no heartbeat is stale and may be taken. */
export const VIEWER_LOCK_TTL_MS = 45_000;

export interface InboxRealtimeMessage {
  id: string;
  conversationId: string;
  direction: string;
  body: string;
  status: string;
  senderUserId?: string | null;
  clientMessageId?: string | null;
  replyToMessageId?: string | null;
  quoted?: {
    messageId: string;
    body: string;
    direction: string;
    senderLabel: string;
  } | null;
  attachment?: {
    kind: string;
    url: string;
    mimeType?: string | null;
    sizeBytes?: number | null;
    durationSeconds?: number | null;
    name?: string | null;
  } | null;
  catalog?: {
    products: Array<{
      productId: string;
      variantId?: string | null;
      variantName?: string | null;
      name: string;
      price: number;
      imageUrl?: string | null;
      url?: string | null;
    }>;
  } | null;
  catalogOrder?: {
    orderId: string;
    displayId?: string | null;
    total: number;
  } | null;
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
  replyToMessageId?: string | null;
  quotedBody?: string | null;
  quotedDirection?: string | null;
  quotedSenderLabel?: string | null;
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
    replyToMessageId: row.replyToMessageId ?? null,
    quoted:
      row.replyToMessageId && row.quotedBody
        ? {
            messageId: row.replyToMessageId,
            body: row.quotedBody,
            direction: row.quotedDirection ?? '',
            senderLabel: row.quotedSenderLabel ?? '',
          }
        : null,
    attachment:
      metadata.attachment && typeof metadata.attachment === 'object'
        ? (metadata.attachment as InboxRealtimeMessage['attachment'])
        : null,
    catalog:
      metadata.catalog && typeof metadata.catalog === 'object'
        ? (metadata.catalog as InboxRealtimeMessage['catalog'])
        : null,
    catalogOrder:
      metadata.catalogOrder && typeof metadata.catalogOrder === 'object'
        ? (metadata.catalogOrder as InboxRealtimeMessage['catalogOrder'])
        : null,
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

  /**
   * Conversation presence locks: one staff viewer per conversation.
   * In-memory per API process (staging runs one backend replica; a
   * multi-replica deploy needs this in Redis — the registry is isolated
   * here so that move is one method, not a rewrite).
   */
  private readonly viewers = new Map<
    string,
    { userId: string; name: string; since: number; lastSeenAt: number }
  >();

  private viewerKey(tenantId: string, conversationId: string): string {
    return `${tenantId}:${conversationId}`;
  }

  private freshViewer(
    entry: { lastSeenAt: number },
    now = Date.now(),
  ): boolean {
    return now - entry.lastSeenAt < VIEWER_LOCK_TTL_MS;
  }

  /** Current viewer, or null when free/stale (stale entries are pruned). */
  viewerFor(tenantId: string, conversationId: string): ConversationViewer | null {
    const entry = this.viewers.get(this.viewerKey(tenantId, conversationId));
    if (!entry) return null;
    if (!this.freshViewer(entry)) {
      this.viewers.delete(this.viewerKey(tenantId, conversationId));
      return null;
    }
    return {
      userId: entry.userId,
      name: entry.name,
      since: new Date(entry.since).toISOString(),
    };
  }

  viewersFor(
    tenantId: string,
    conversationIds: string[],
  ): Map<string, ConversationViewer> {
    const out = new Map<string, ConversationViewer>();
    for (const id of conversationIds) {
      const viewer = this.viewerFor(tenantId, id);
      if (viewer) out.set(id, viewer);
    }
    return out;
  }

  /**
   * Take the viewing lock. Same staff re-joining is fine; a different
   * staff member is refused while the lock is fresh. Returns the
   * blocking viewer when refused.
   */
  tryAcquireViewer(
    tenantId: string,
    conversationId: string,
    userId: string,
    name: string,
  ): { ok: true } | { ok: false; viewer: ConversationViewer } {
    const existing = this.viewerFor(tenantId, conversationId);
    if (existing && existing.userId !== userId) {
      return { ok: false, viewer: existing };
    }
    const now = Date.now();
    const key = this.viewerKey(tenantId, conversationId);
    const prev = this.viewers.get(key);
    this.viewers.set(key, {
      userId,
      name,
      since: prev?.userId === userId ? prev.since : now,
      lastSeenAt: now,
    });
    return { ok: true };
  }

  /** Force-take the lock (owner/admin override). Returns the evicted viewer, if any. */
  forceAcquireViewer(
    tenantId: string,
    conversationId: string,
    userId: string,
    name: string,
  ): ConversationViewer | null {
    const existing = this.viewerFor(tenantId, conversationId);
    const now = Date.now();
    this.viewers.set(this.viewerKey(tenantId, conversationId), {
      userId,
      name,
      since: now,
      lastSeenAt: now,
    });
    return existing && existing.userId !== userId ? existing : null;
  }

  heartbeatViewer(tenantId: string, conversationId: string, userId: string): boolean {
    const entry = this.viewers.get(this.viewerKey(tenantId, conversationId));
    if (!entry || entry.userId !== userId || !this.freshViewer(entry)) return false;
    entry.lastSeenAt = Date.now();
    return true;
  }

  releaseViewer(tenantId: string, conversationId: string, userId?: string): boolean {
    const key = this.viewerKey(tenantId, conversationId);
    const entry = this.viewers.get(key);
    if (!entry) return false;
    if (userId && entry.userId !== userId) return false;
    this.viewers.delete(key);
    return true;
  }

  /** Drop stale locks; returns the pruned tenant/conversation pairs. */
  pruneViewers(): Array<{ tenantId: string; conversationId: string }> {
    const now = Date.now();
    const pruned: Array<{ tenantId: string; conversationId: string }> = [];
    for (const [key, entry] of this.viewers) {
      if (!this.freshViewer(entry, now)) {
        this.viewers.delete(key);
        const sep = key.indexOf(':');
        pruned.push({
          tenantId: key.slice(0, sep),
          conversationId: key.slice(sep + 1),
        });
      }
    }
    return pruned;
  }

  attachServer(server: Server): void {
    this.server = server;
  }

  /** Tell every admin client who is viewing a conversation right now. */
  broadcastViewer(
    tenantId: string,
    conversationId: string,
    viewer: ConversationViewer | null,
  ): void {
    const payload = {
      id: randomUUID(),
      type: 'inbox.viewer' as const,
      tenantId,
      conversationId,
      viewer,
      at: new Date().toISOString(),
    };
    if (this.emitter) {
      try {
        this.emitter
          .of(INBOX_NAMESPACE)
          .to(inboxAdminRoom(tenantId))
          .emit('inbox.viewer', payload);
        return;
      } catch {
        // fall through to the local server
      }
    }
    this.server?.to(inboxAdminRoom(tenantId)).emit('inbox.viewer', payload);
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
