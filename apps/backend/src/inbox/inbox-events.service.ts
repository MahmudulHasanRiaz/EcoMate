/**
 * Realtime Unified Inbox transport.
 *
 * Socket.IO is the bidirectional transport, WebSocket ONLY
 * (no Engine.IO polling fallback on /inbox or /tenant). The official Redis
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
import type { ResponseTimeStats } from './response-time-stats';
import type { DatabaseService } from '../database/database.service';

export type { ResponseTimeStats } from './response-time-stats';

export type InboxRealtimeType =
  | 'inbox.updated'
  | 'inbox.message'
  | 'inbox.typing'
  | 'inbox.presence'
  | 'inbox.viewer'
  | 'inbox.viewer-request'
  | 'inbox.read'
  | 'inbox.reaction'
  | 'inbox.message-updated';

export interface ConversationViewer {
  userId: string;
  name: string;
  since: string;
}

/** Presence lock TTL: a viewer heartbeat refreshes every ~15s; a lock
 * older than this with no heartbeat is stale and may be taken. */
export const VIEWER_LOCK_TTL_MS = 45_000;

export interface InboxRealtimeReaction {
  emoji: string;
  actorType: string;
  actorKey: string;
  actorUserId?: string | null;
}

export interface InboxRealtimeMessage {
  id: string;
  conversationId: string;
  direction: string;
  body: string;
  status: string;
  /** Staff-visible failure reason for FAILED sends (e.g. 24h window). */
  lastError?: string | null;
  /**
   * Media retention (Slice 3): 'ACTIVE' until the cleanup job nulls the
   * attachment, then 'EXPIRED' (attachment is null, body stays). The
   * delivery `status` above is never overwritten by expiry.
   */
  mediaStatus?: 'ACTIVE' | 'EXPIRED' | string;
  mediaExpiredAt?: string | null;
  senderUserId?: string | null;
  /** Resolved display name of the author (staff name, or the customer). */
  senderName?: string | null;
  /** Staff role (e.g. owner/admin/employee), or 'customer' for inbound. */
  senderRole?: string | null;
  clientMessageId?: string | null;
  replyToMessageId?: string | null;
  quoted?: {
    messageId: string;
    body: string;
    direction: string;
    senderLabel: string;
  } | null;
  /** Edit/delete stamps (website channel); deleted => body '' + no attachment. */
  editedAt?: string | null;
  deletedAt?: string | null;
  reactions?: InboxRealtimeReaction[];
  quickReplies?: string[] | null;
  template?: { name: string; language: string; parameters?: string[] } | null;
  attachment?: {
    kind: string;
    url?: string;
    latitude?: number | null;
    longitude?: number | null;
    address?: string | null;
    contact?: {
      name: string;
      phone: string;
      email?: string | null;
      organization?: string | null;
    } | null;
    /** Raw WhatsApp contacts list on contact attachments (legacy rows
     * may also carry kind 'contacts'; clients normalise to 'contact'). */
    contacts?: unknown[] | null;
    mimeType?: string | null;
    sizeBytes?: number | null;
    durationSeconds?: number | null;
    name?: string | null;
    /** Media row id; readers use it to tell expired from live. */
    mediaId?: string | null;
    /** 'ok' (or absent) renders the media; 'expired' / 'blocked'
     * renders the clean placeholder, never the raw URL. */
    status?: 'ok' | 'expired' | 'blocked' | null;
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
  /** Internal-note events stay in the admin room, never the visitor room. */
  internal?: boolean;
  messageId?: string;
  reaction?: InboxRealtimeReaction & { removed?: boolean };
  reactions?: InboxRealtimeReaction[];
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
  lastError?: string | null;
  senderUserId?: string | null;
  senderName?: string | null;
  senderRole?: string | null;
  metadata?: unknown;
  mediaStatus?: string | null;
  mediaExpiredAt?: Date | string | null;
  editedAt?: Date | string | null;
  deletedAt?: Date | string | null;
  reactions?: Array<{
    emoji: string;
    actorType: string;
    actorKey: string;
    actorUserId?: string | null;
  }> | null;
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
  const deletedAt = row.deletedAt
    ? row.deletedAt instanceof Date
      ? row.deletedAt.toISOString()
      : String(row.deletedAt)
    : null;
  return {
    id: row.id,
    conversationId: row.conversationId,
    direction: row.direction,
    // A deleted message renders as a tombstone everywhere: no body,
    // no attachment, no quote payload leaks back through the wire.
    body: deletedAt ? '' : row.body,
    editedAt: row.editedAt
      ? row.editedAt instanceof Date
        ? row.editedAt.toISOString()
        : String(row.editedAt)
      : null,
    deletedAt,
    reactions: (row.reactions ?? []).map((r) => ({
      emoji: r.emoji,
      actorType: r.actorType,
      actorKey: r.actorKey,
      actorUserId: r.actorUserId ?? null,
    })),
    quickReplies: Array.isArray(metadata.quickReplies)
      ? (metadata.quickReplies as string[])
      : null,
    template:
      metadata.template && typeof metadata.template === 'object'
        ? (metadata.template as InboxRealtimeMessage['template'])
        : null,
    status: row.status,
    lastError: row.lastError ?? null,
    mediaStatus: row.mediaStatus ?? 'ACTIVE',
    mediaExpiredAt: row.mediaExpiredAt
      ? row.mediaExpiredAt instanceof Date
        ? row.mediaExpiredAt.toISOString()
        : String(row.mediaExpiredAt)
      : null,
    senderUserId: row.senderUserId ?? null,
    senderName: row.senderName ?? null,
    senderRole: row.senderRole ?? null,
    clientMessageId:
      typeof metadata.clientMessageId === 'string' ? metadata.clientMessageId : null,
    replyToMessageId: row.replyToMessageId ?? null,
    quoted:
      !deletedAt && row.replyToMessageId && row.quotedBody
        ? {
            messageId: row.replyToMessageId,
            body: row.quotedBody,
            direction: row.quotedDirection ?? '',
            senderLabel: row.quotedSenderLabel ?? '',
          }
        : null,
    attachment:
      !deletedAt && metadata.attachment && typeof metadata.attachment === 'object'
        ? (metadata.attachment as InboxRealtimeMessage['attachment'])
        : null,
    catalog:
      !deletedAt && metadata.catalog && typeof metadata.catalog === 'object'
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

/**
 * Resolve message authors to display names, batched per page: staff
 * (OUTBOUND / INTERNAL_NOTE) via UserProfile first+last name (identity
 * collapse: UserProfile stores no role — it lives on org membership,
 * so staff senderRole is null and the UI labels them 'Staff'),
 * the customer (INBOUND) via the conversation's customerName. Without
 * this every staff reply was anonymous in the thread — only a timestamp
 * showed. Returns new rows carrying senderName/senderRole, which
 * realtimeMessage passes through to the wire.
 */
export async function attachSenderNames<T extends {
  conversationId: string;
  direction: string;
  senderUserId?: string | null;
}>(
  database: Pick<DatabaseService, 'withTenant'>,
  tenantId: string,
  rows: T[],
): Promise<Array<T & { senderName: string | null; senderRole: string | null }>> {
  if (!rows.length) return [];
  const staffIds = [...new Set(rows.filter((r) => r.senderUserId).map((r) => r.senderUserId as string))];
  const conversationIds = [...new Set(rows.map((r) => r.conversationId))];
  const { staff, conversations } = await database.withTenant(
    tenantId,
    async (tx) => {
      const staff = staffIds.length
        ? await tx.query(
            'SELECT u.id, u."firstName", u."lastName" FROM "User" u ' +
              'WHERE u.tenant_id = $1 AND u.id = ANY($2::text[])',
            [tenantId, staffIds],
          )
        : [];
      // One IN query for the page's conversations. A missing/
      // other-tenant conversation simply has no entry and falls
      // back to 'Customer' below, as before.
      const conversations = await tx.query(
        'SELECT c.id, c."customerName" FROM "InboxConversation" c ' +
          'WHERE c.tenant_id = $1 AND c.id = ANY($2::text[])',
        [tenantId, conversationIds],
      );
      return { staff, conversations };
    },
    { accessMode: 'read-only', operationClass: 'read' },
  );
  const staffById = new Map(
    staff.map((u) => [
      u.id as string,
      {
        name:
          `${u.firstName as string} ${u.lastName as string}`.trim() ||
          'Staff',
      },
    ]),
  );
  const customerByConversation = new Map(
    conversations.map(
      (c) => [c.id as string, (c.customerName as string | null) ?? null] as const,
    ),
  );
  return rows.map((row) => {
    if (row.direction === 'INBOUND') {
      return {
        ...row,
        senderName: customerByConversation.get(row.conversationId) ?? 'Customer',
        senderRole: 'customer',
      };
    }
    const author = row.senderUserId ? staffById.get(row.senderUserId) : undefined;
    return {
      ...row,
      senderName: author?.name ?? 'Staff',
      senderRole: null,
    };
  });
}

/** Response-time insight for one conversation, from real timestamps:
 * customer message → first staff reply. A second customer message
 * while waiting does not restart the clock; the first unanswered
 * inbound message is what the customer has been waiting since.
 * Internal notes never count as replies. Null when no staff reply
 * has ever been measured yet. The shape is defined once in
 * response-time-stats.ts and shared with the SQL aggregate the
 * conversation list uses; this JS version remains for the thread
 * view, which already holds its 200 messages in memory. */
export function responseTimeStats(
  messages: Array<{ direction: string; createdAt: Date | string }>,
  now: Date = new Date(),
): ResponseTimeStats | null {
  const latencies: number[] = [];
  let waitingSince: number | null = null;
  for (const message of [...messages].sort(
    (a, b) =>
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  )) {
    const at = new Date(message.createdAt).getTime();
    if (Number.isNaN(at)) continue;
    if (message.direction === 'INBOUND') {
      waitingSince ??= at;
    } else if (message.direction === 'OUTBOUND' && waitingSince !== null) {
      latencies.push(Math.max(0, at - waitingSince));
      waitingSince = null;
    }
  }
  if (!latencies.length) return null;
  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    count: latencies.length,
    averageMs: Math.round(latencies.reduce((sum, v) => sum + v, 0) / latencies.length),
    fastestMs: sorted[0],
    slowestMs: sorted[sorted.length - 1],
    pendingMs: waitingSince !== null ? Math.max(0, now.getTime() - waitingSince) : null,
  };
}

@Injectable()
export class InboxEventsService implements OnModuleDestroy {
  private readonly logger = new Logger(InboxEventsService.name);
  private server: Server | null = null;
  private emitter: Emitter | null = null;
  private emitterRedis: Redis | null = null;
  /**
   * Earliest time the next emitter init attempt may run. A failed or
   * unconfigured first attempt must NOT latch forever (the old
   * `emitterTried` boolean did): one transient Redis/config failure at
   * first publish silently pinned every later event to the local
   * server for the life of the process, so other replicas (and the Go
   * gateway) never saw them. Retry on a bounded interval instead.
   */
  private emitterNextAttemptAt = 0;

  constructor(
    // Test seam only; production uses the shared inbox Redis config.
    @Optional()
    @Inject('INBOX_EMITTER_REDIS_FACTORY')
    private readonly redisFactory: () => Redis | null = createInboxRedis,
    @Optional()
    @Inject('INBOX_EMITTER_RETRY_MS')
    private readonly emitterRetryMs: number = 30_000,
  ) {}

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
    this.emitToRooms([inboxAdminRoom(tenantId)], 'inbox.viewer', payload);
  }

  /**
   * Emit via the Redis emitter when available, else the local server.
   * The emitter library discards the Redis publish promise, so a dead
   * connection would otherwise drop events silently with no fallback:
   * a closed/ended client is torn down here (scheduling a retry) and
   * the event goes to the local server instead.
   */
  private emitToRooms(rooms: string[], type: string, payload: unknown): void {
    this.ensureEmitter();
    if (this.emitter && this.emitterRedis) {
      const status = this.emitterRedis.status;
      if (status === 'end' || status === 'close') {
        this.logger.warn(
          `Inbox Redis emitter connection ${status}, using local server`,
        );
        this.dropEmitter();
      } else {
        try {
          this.emitter.of(INBOX_NAMESPACE).to(rooms).emit(type, payload);
          return;
        } catch (error) {
          this.logger.warn(
            `Inbox Redis emitter failed, using local server: ${error instanceof Error ? error.message : String(error)}`,
          );
          this.dropEmitter();
        }
      }
    }
    this.server?.to(rooms).emit(type, payload);
  }

  private dropEmitter(): void {
    const redis = this.emitterRedis;
    this.emitter = null;
    this.emitterRedis = null;
    this.emitterNextAttemptAt = Date.now() + this.emitterRetryMs;
    redis?.disconnect();
  }

  publish(input: InboxEventInput): void {
    const event: InboxEvent = {
      ...input,
      id: input.id ?? randomUUID(),
      at: input.at ?? new Date().toISOString(),
    };
    const rooms = this.roomsFor(event);
    if (rooms.length === 0) return;
    this.emitToRooms(rooms, event.type, event);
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
    if (event.internal) return [inboxAdminRoom(event.tenantId)];
    if (
      (event.type === 'inbox.typing' ||
        event.type === 'inbox.presence' ||
        event.type === 'inbox.read' ||
        event.type === 'inbox.reaction' ||
        event.type === 'inbox.message-updated') &&
      event.conversationId
    ) {
      return [inboxConversationRoom(event.tenantId, event.conversationId)];
    }
    return [inboxAdminRoom(event.tenantId)];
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
        // Never silent: a dead emitter connection drops cross-replica
        // events. Tear down so publish falls back to the local server
        // and a fresh client is attempted after the retry interval.
        if (this.emitterRedis !== redis) return;
        this.logger.warn(
          `Inbox Redis emitter connection error, using local server: ${error.message}`,
        );
        this.dropEmitter();
      });
      this.emitterRedis = redis;
      this.emitter = new Emitter(redis);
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
    this.emitter = null;
    this.emitterRedis = null;
    this.emitterNextAttemptAt = 0;
    this.server = null;
  }
}
