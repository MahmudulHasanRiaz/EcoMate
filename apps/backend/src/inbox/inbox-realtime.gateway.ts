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

const MAX_SOCKET_SESSION_MS = 15 * 60 * 1000;
const MAX_SENDS_PER_MINUTE = 60;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function sameHostOrigin(socket: Socket): boolean {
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
  transports: ['websocket', 'polling'],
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
      await this.emitPresence(data.ticket.tenantId, data.joinedConversationId);
    }
  }

  @SubscribeMessage('conversation:join')
  async joinConversation(
    @ConnectedSocket() socket: Socket,
    @MessageBody() body: unknown,
  ): Promise<{ ok: boolean; error?: string }> {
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
    if (data.joinedConversationId && data.joinedConversationId !== conversationId) {
      await socket.leave(inboxConversationRoom(ticket.tenantId, data.joinedConversationId));
      await this.emitPresence(ticket.tenantId, data.joinedConversationId);
    }
    data.joinedConversationId = conversationId;
    await socket.join(inboxConversationRoom(ticket.tenantId, conversationId));
    await this.emitPresence(ticket.tenantId, conversationId);
    return { ok: true };
  }

  @SubscribeMessage('conversation:leave')
  async leaveConversation(@ConnectedSocket() socket: Socket): Promise<{ ok: boolean }> {
    const data = socket.data as SocketData;
    if (data.joinedConversationId) {
      const conversationId = data.joinedConversationId;
      data.joinedConversationId = undefined;
      await socket.leave(inboxConversationRoom(data.ticket.tenantId, conversationId));
      await this.emitPresence(data.ticket.tenantId, conversationId);
    }
    return { ok: true };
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
    if (!text) return { ok: false, error: 'empty_message' };
    try {
      const message = await this.inTenant(ticket, async () => {
        if (ticket.actor === 'visitor') {
          if (!ticket.conversationId) throw new Error('forbidden');
          return this.channels.visitorSendByTicket(
            ticket.conversationId,
            text,
            clientMessageId,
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
          { body: text, direction, clientMessageId },
          ticket.userId,
        );
      });
      return { ok: true, message: realtimeMessage(message as never) };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'send_failed';
      return { ok: false, error: message.slice(0, 160) };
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
