import { Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { runWithTenant } from '../tenancy/tenant-context';
import { InboxChannelsService } from './inbox-channels.service';
import {
  INBOX_NAMESPACE,
  InboxEventsService,
  inboxAdminRoom,
  inboxConversationRoom,
  realtimeMessage,
} from './inbox-events.service';
import { InboxService } from './inbox.service';
import { verifyInboxSocketTicket, type InboxSocketTicket } from './inbox-state';

type Ack<T = unknown> = (response: T) => void;
type SocketData = {
  ticket: InboxSocketTicket;
  joinedConversationId?: string;
  lastTypingAt?: number;
  sendWindow: number[];
  maxSessionTimer?: ReturnType<typeof setTimeout>;
};

/**
 * Human-readable reason from a send failure. Nest HttpExceptions
 * built from an object ({ code, message }) carry the useful text in
 * getResponse(), while error.message is just 'Forbidden Exception' —
 * exactly the opaque ack that hid the 2026-12-15 reply failure.
 */
export function describeSendError(error: unknown): string {
  const response = (error as { getResponse?: () => unknown })?.getResponse?.();
  if (response && typeof response === 'object') {
    const record = response as Record<string, unknown>;
    const message = typeof record.message === 'string' ? record.message : '';
    const code = typeof record.code === 'string' ? record.code : '';
    if (message) return code ? `${code}: ${message}` : message;
  }
  if (typeof response === 'string' && response) return response;
  return error instanceof Error ? error.message : 'send_failed';
}

const MAX_SOCKET_SESSION_MS = 15 * 60 * 1000;
const MAX_SENDS_PER_MINUTE = 60;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
/** Shared with the /tenant gateway (realtime/tenant-realtime.gateway.ts)
 * so both namespaces enforce the identical origin rule. */
export function sameHostOrigin(socket: Socket): boolean {
  const origin = socket.handshake.headers.origin;
  const host = socket.handshake.headers.host;
  if (!origin || !host) return true; // non-browser clients still need a ticket
  try {
    return new URL(origin).host.toLowerCase() === String(host).toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Bidirectional Unified Inbox gateway.
 *
 * Auth: a 60s signed ticket minted by an already-guarded HTTP endpoint
 * (admin session/feature/permission or visitor token/conversation).
 * Reconnects mint a fresh ticket via the client auth callback; sockets
 * are force-disconnected after 15 minutes so permission/feature changes
 * cannot ride a forever connection. Tenant/conversation rooms are
 * derived only from the ticket, never from client-supplied ids.
 */
@WebSocketGateway({
  namespace: INBOX_NAMESPACE,
  path: '/api/socket.io',
  // WebSocket ONLY (WS-first decision): no Engine.IO polling fallback.
  // Clients must connect with transports: ['websocket'].
  transports: ['websocket'],
  cors: { origin: true, credentials: true },
  maxHttpBufferSize: 64 * 1024,
  pingInterval: 25_000,
  pingTimeout: 20_000,
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
    skipMiddlewares: false,
  },
})
export class InboxRealtimeGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(InboxRealtimeGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly events: InboxEventsService,
    private readonly inbox: InboxService,
    private readonly channels: InboxChannelsService,
  ) {}

  afterInit(server: Server): void {
    this.events.attachServer(server);
    // Sweep stale presence locks (idle/timeout release) every 15s.
    setInterval(() => {
      for (const pruned of this.events.pruneViewers()) {
        this.events.broadcastViewer(pruned.tenantId, pruned.conversationId, null);
      }
    }, 15_000).unref?.();
    server.use((socket, next) => {
      try {
        if (!sameHostOrigin(socket)) return next(new Error('origin_not_allowed'));
        const auth = asRecord(socket.handshake.auth);
        const ticket = verifyInboxSocketTicket(asString(auth.ticket));
        if (!ticket) return next(new Error('invalid_ticket'));
        (socket.data as SocketData).ticket = ticket;
        (socket.data as SocketData).sendWindow = [];
        return next();
      } catch {
        return next(new Error('invalid_ticket'));
      }
    });
  }

  async handleConnection(socket: Socket): Promise<void> {
    const data = socket.data as SocketData;
    const { ticket } = data;
    if (!ticket) {
      socket.disconnect(true);
      return;
    }
    if (ticket.actor === 'admin') {
      await socket.join(inboxAdminRoom(ticket.tenantId));
    } else if (ticket.conversationId) {
      data.joinedConversationId = ticket.conversationId;
      await socket.join(inboxConversationRoom(ticket.tenantId, ticket.conversationId));
      await this.emitPresence(ticket.tenantId, ticket.conversationId);
    }
    data.maxSessionTimer = setTimeout(() => {
      socket.emit('inbox.reauth', { reason: 'session_refresh' });
      socket.disconnect(true);
    }, MAX_SOCKET_SESSION_MS);
    data.maxSessionTimer.unref?.();
    socket.emit('inbox.ready', {
      actor: ticket.actor,
      conversationId: ticket.conversationId ?? null,
      recovered: Boolean((socket as unknown as { recovered?: boolean }).recovered),
      serverTime: new Date().toISOString(),
    });
  }

  async handleDisconnect(socket: Socket): Promise<void> {
    const data = socket.data as SocketData;
    if (data.maxSessionTimer) clearTimeout(data.maxSessionTimer);
    if (data.ticket && data.joinedConversationId) {
      this.releaseViewerLock(data, data.joinedConversationId);
      await this.emitPresence(data.ticket.tenantId, data.joinedConversationId);
    }
  }

  @SubscribeMessage('conversation:join')
  async joinConversation(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: unknown,
  ): Promise<{ ok: boolean; error?: string; viewer?: unknown }> {
    const data = socket.data as SocketData;
    const { ticket } = data;
    if (ticket.actor !== 'admin') return { ok: false, error: 'forbidden' };
    const conversationId = asString(asRecord(body).conversationId);
    if (!conversationId) return { ok: false, error: 'conversation_required' };
    try {
      await this.inTenant(ticket, () => this.inbox.assertConversation(conversationId));
    } catch {
      return { ok: false, error: 'not_found' };
    }
    const force = asRecord(body).force === true;
    const canForce = (ticket.permissions ?? []).includes('manage_channels_inbox');
    const name = await this.inTenant(ticket, () =>
      this.inbox.staffName(ticket.userId ?? ''),
    );
    // Presence lock: one staff viewer per conversation. A second staff
    // member is refused (with the viewer's name) instead of silently
    // colliding. Owner/admin may force-open; the evicted viewer is told.
    const acquired = this.events.tryAcquireViewer(
      ticket.tenantId,
      conversationId,
      ticket.userId ?? '',
      name,
    );
    if (!acquired.ok) {
      if (!force || !canForce) {
        return { ok: false, error: 'locked', viewer: acquired.viewer };
      }
      const evicted = this.events.forceAcquireViewer(
        ticket.tenantId,
        conversationId,
        ticket.userId ?? '',
        name,
      );
      this.logger.warn(
        `Inbox presence lock force-open: ${ticket.userId} took ${conversationId} from ${evicted?.userId ?? 'unknown'}`,
      );
      this.server
        ?.to(inboxConversationRoom(ticket.tenantId, conversationId))
        .emit('inbox.viewer-evicted', {
          id: `${Date.now()}`,
          type: 'inbox.viewer-evicted',
          tenantId: ticket.tenantId,
          conversationId,
          by: { userId: ticket.userId, name },
          at: new Date().toISOString(),
        });
    }
    if (data.joinedConversationId && data.joinedConversationId !== conversationId) {
      this.releaseViewerLock(data, data.joinedConversationId);
      await socket.leave(inboxConversationRoom(ticket.tenantId, data.joinedConversationId));
      await this.emitPresence(ticket.tenantId, data.joinedConversationId);
    }
    data.joinedConversationId = conversationId;
    await socket.join(inboxConversationRoom(ticket.tenantId, conversationId));
    await this.emitPresence(ticket.tenantId, conversationId);
    this.events.broadcastViewer(
      ticket.tenantId,
      conversationId,
      this.events.viewerFor(ticket.tenantId, conversationId),
    );
    return { ok: true };
  }

  @SubscribeMessage('conversation:leave')
  async leaveConversation(@ConnectedSocket() socket: Socket): Promise<{ ok: boolean }> {
    const data = socket.data as SocketData;
    if (data.joinedConversationId) {
      const conversationId = data.joinedConversationId;
      data.joinedConversationId = undefined;
      this.releaseViewerLock(data, conversationId);
      await socket.leave(inboxConversationRoom(data.ticket.tenantId, conversationId));
      await this.emitPresence(data.ticket.tenantId, conversationId);
    }
    return { ok: true };
  }

  /** Heartbeat while a staff member keeps a thread open (every ~15s). */
  @SubscribeMessage('presence:heartbeat')
  heartbeat(@ConnectedSocket() socket: Socket): { ok: boolean } {
    const data = socket.data as SocketData;
    const { ticket } = data;
    if (ticket.actor !== 'admin' || !data.joinedConversationId) return { ok: false };
    return {
      ok: this.events.heartbeatViewer(
        ticket.tenantId,
        data.joinedConversationId,
        ticket.userId ?? '',
      ),
    };
  }

  /** Ask the current viewer to hand a locked conversation over. */
  @SubscribeMessage('presence:request')
  async requestViewer(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: unknown,
  ): Promise<{ ok: boolean }> {
    const data = socket.data as SocketData;
    const { ticket } = data;
    if (ticket.actor !== 'admin') return { ok: false };
    const conversationId = asString(asRecord(body).conversationId);
    if (!conversationId) return { ok: false };
    const name = await this.inTenant(ticket, () =>
      this.inbox.staffName(ticket.userId ?? ''),
    );
    this.server
      ?.to(inboxConversationRoom(ticket.tenantId, conversationId))
      .emit('inbox.viewer-request', {
        id: `${Date.now()}`,
        type: 'inbox.viewer-request',
        tenantId: ticket.tenantId,
        conversationId,
        from: { userId: ticket.userId, name },
        at: new Date().toISOString(),
      });
    return { ok: true };
  }

  private releaseViewerLock(data: SocketData, conversationId: string): void {
    if (data.ticket.actor !== 'admin') return;
    const released = this.events.releaseViewer(
      data.ticket.tenantId,
      conversationId,
      data.ticket.userId,
    );
    if (released) {
      this.events.broadcastViewer(data.ticket.tenantId, conversationId, null);
    }
  }

  @SubscribeMessage('message:send')
  async sendMessage(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: unknown,
  ): Promise<{ ok: boolean; message?: unknown; error?: string }> {
    const data = socket.data as SocketData;
    const { ticket } = data;
    if (!this.allowSend(data)) return { ok: false, error: 'rate_limited' };
    const input = asRecord(body);
    const text = asString(input.body).trim();
    const clientMessageId = asString(input.clientMessageId) || undefined;
    const replyToMessageId = asString(input.replyToMessageId) || undefined;
    const attachment = asRecord(input.attachment);
    const attachmentInput =
      Object.keys(attachment).length > 0 ? attachment : undefined;
    const catalogProductIds = Array.isArray(input.catalogProductIds)
      ? (input.catalogProductIds as unknown[]).filter(
          (v): v is string => typeof v === 'string' && v.length > 0,
        )
      : undefined;
    // Match postMessage semantics: body, attachment OR catalog makes a
    // non-empty admin message (catalog-only sends are valid). Visitors
    // have no catalog path, so catalog ids alone stay empty for them.
    const hasCatalog =
      ticket.actor === 'admin' && (catalogProductIds?.length ?? 0) > 0;
    if (!text && !attachmentInput && !hasCatalog) {
      return { ok: false, error: 'empty_message' };
    }
    try {
      const message = await this.inTenant(ticket, async () => {
        if (ticket.actor === 'visitor') {
          if (!ticket.conversationId) throw new Error('forbidden');
          return this.channels.visitorSendByTicket(
            ticket.conversationId,
            text,
            clientMessageId,
            { replyToMessageId, attachment: attachmentInput },
          );
        }
        if (!(ticket.permissions ?? []).includes('create_inbox')) {
          throw new Error('forbidden');
        }
        const conversationId =
          asString(input.conversationId) || data.joinedConversationId || '';
        if (!conversationId) throw new Error('conversation_required');
        const direction = input.kind === 'note' ? 'INTERNAL_NOTE' : 'OUTBOUND';
        return this.inbox.postMessage(
          conversationId,
          {
            body: text,
            direction,
            clientMessageId,
            replyToMessageId,
            attachment: attachmentInput,
            catalogProductIds,
          },
          ticket.userId,
        );
      });
      return { ok: true, message: realtimeMessage(message as never) };
    } catch (error) {
      // Never swallow: socket sends bypass the HTTP access log, so
      // without this line a failed reply leaves NO server trace
      // (live bug 2026-12-15 — prod logs showed no send at all).
      // Log ids + reason only, never the message body.
      const detail = describeSendError(error);
      this.logger.warn(
        `Inbox socket send failed (tenant ${ticket.tenantId}, actor ${ticket.actor}, conversation ${asString(input.conversationId) || data.joinedConversationId || 'none'}): ${detail}`,
      );
      return { ok: false, error: detail.slice(0, 300) };
    }
  }

  @SubscribeMessage('typing')
  typing(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: unknown,
  ): { ok: boolean } {
    const data = socket.data as SocketData;
    const conversationId = data.joinedConversationId;
    if (!conversationId) return { ok: false };
    const now = Date.now();
    if (data.lastTypingAt && now - data.lastTypingAt < 1200) return { ok: true };
    data.lastTypingAt = now;
    socket
      .to(inboxConversationRoom(data.ticket.tenantId, conversationId))
      .emit('inbox.typing', {
        id: `${socket.id}:${now}`,
        type: 'inbox.typing',
        tenantId: data.ticket.tenantId,
        conversationId,
        actor: data.ticket.actor,
        typing: asRecord(body).typing !== false,
        at: new Date(now).toISOString(),
      });
    return { ok: true };
  }

  @SubscribeMessage('read')
  async read(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: unknown,
  ): Promise<{ ok: boolean; error?: string }> {
    const data = socket.data as SocketData;
    const { ticket } = data;
    const conversationId =
      ticket.actor === 'visitor'
        ? ticket.conversationId
        : asString(asRecord(body).conversationId) || data.joinedConversationId;
    if (!conversationId) return { ok: false, error: 'conversation_required' };
    try {
      await this.inTenant(ticket, async () => {
        if (ticket.actor === 'visitor') {
          await this.channels.visitorMarkRead(conversationId);
        } else {
          await this.inbox.updateConversation(conversationId, { markRead: true });
        }
      });
      return { ok: true };
    } catch {
      return { ok: false, error: 'read_failed' };
    }
  }

  /** Durable resume: every message after the client's cursor, oldest first. */
  @SubscribeMessage('resume')
  async resume(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: unknown,
  ): Promise<{ ok: boolean; messages: unknown[]; nextCursor: string | null }> {
    const data = socket.data as SocketData;
    const { ticket } = data;
    const input = asRecord(body);
    const cursor = asString(input.cursor) || undefined;
    const conversationId =
      ticket.actor === 'visitor'
        ? ticket.conversationId
        : asString(input.conversationId) || data.joinedConversationId || undefined;
    try {
      const result = await this.inTenant(ticket, () =>
        this.channels.messagesAfter({
          cursor,
          conversationId,
          publicOnly: ticket.actor === 'visitor',
          limit: 100,
        }),
      );
      return {
        ok: true,
        messages: result.items.map((m) => realtimeMessage(m as never)),
        nextCursor: result.nextCursor,
      };
    } catch (error) {
      this.logger.warn(`Inbox resume failed: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, messages: [], nextCursor: null };
    }
  }

  private allowSend(data: SocketData): boolean {
    const now = Date.now();
    data.sendWindow = data.sendWindow.filter((t) => now - t < 60_000);
    if (data.sendWindow.length >= MAX_SENDS_PER_MINUTE) return false;
    data.sendWindow.push(now);
    return true;
  }

  private async emitPresence(tenantId: string, conversationId: string): Promise<void> {
    try {
      const sockets = await this.server
        .in(inboxConversationRoom(tenantId, conversationId))
        .fetchSockets();
      let admins = 0;
      let visitors = 0;
      for (const remote of sockets) {
        const actor = (remote.data as SocketData | undefined)?.ticket?.actor;
        if (actor === 'admin') admins += 1;
        if (actor === 'visitor') visitors += 1;
      }
      this.events.publish({
        type: 'inbox.presence',
        tenantId,
        conversationId,
        presence: { admins, visitors },
      });
    } catch {
      // Presence is best-effort; message delivery/resume are the contract.
    }
  }

  private inTenant<T>(ticket: InboxSocketTicket, fn: () => Promise<T>): Promise<T> {
    return runWithTenant(
      { tenantId: ticket.tenantId, slug: 'inbox-realtime', status: 'ACTIVE' },
      fn,
    );
  }
}
