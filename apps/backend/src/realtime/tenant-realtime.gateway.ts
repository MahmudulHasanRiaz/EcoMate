import { Logger } from '@nestjs/common';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { sameHostOrigin } from '../inbox/inbox-realtime.gateway';
import {
  TENANT_NAMESPACE,
  TenantEventsService,
  tenantRoom,
  tenantTopicRoom,
} from './tenant-events.service';
import {
  verifyTenantSocketTicket,
  type TenantSocketTicket,
} from './tenant-socket-ticket';

type SocketData = {
  ticket: TenantSocketTicket;
  maxSessionTimer?: ReturnType<typeof setTimeout>;
};

const MAX_SOCKET_SESSION_MS = 15 * 60 * 1000;

/** Exported so the transport contract is unit-testable without
 * booting Nest. WebSocket ONLY (WS-first decision): no Engine.IO
 * polling fallback on either namespace. Clients must connect with
 * transports: ['websocket'] and mint a fresh ticket per (re)connect
 * via the auth callback. */
export const TENANT_GATEWAY_OPTIONS = {
  namespace: TENANT_NAMESPACE,
  path: '/api/socket.io',
  transports: ['websocket'] as string[],
  cors: { origin: true, credentials: true },
  // Server -> client invalidations only; no client message handlers.
  // Small cap so a client cannot use this socket as an upload path.
  maxHttpBufferSize: 16 * 1024,
  pingInterval: 25_000,
  pingTimeout: 20_000,
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
    skipMiddlewares: false,
  },
};

/**
 * Tenant-wide staff realtime gateway (/tenant).
 *
 * Auth: 60s signed ticket minted by POST /realtime/ticket behind the
 * full HTTP guard chain (tenant, subscription, role); topics are
 * resolved from effective permissions at mint time and signed into
 * the ticket. Rooms are derived only from the ticket, never from
 * client-supplied ids. Sockets are force-disconnected after 15
 * minutes so permission/feature changes cannot ride a forever
 * connection (same rule as the inbox gateway).
 */
@WebSocketGateway(TENANT_GATEWAY_OPTIONS)
export class TenantRealtimeGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(TenantRealtimeGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(private readonly events: TenantEventsService) {}

  afterInit(server: Server): void {
    this.events.attachServer(server);
    server.use((socket, next) => {
      try {
        if (!sameHostOrigin(socket)) return next(new Error('origin_not_allowed'));
        const auth = (socket.handshake.auth ?? {}) as Record<string, unknown>;
        const ticket = verifyTenantSocketTicket(
          typeof auth.ticket === 'string' ? auth.ticket : '',
        );
        if (!ticket) return next(new Error('invalid_ticket'));
        (socket.data as SocketData).ticket = ticket;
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
    await socket.join([
      tenantRoom(ticket.tenantId),
      ...ticket.topics.map((topic) => tenantTopicRoom(ticket.tenantId, topic)),
    ]);
    data.maxSessionTimer = setTimeout(() => {
      socket.emit('tenant.reauth', { reason: 'session_refresh' });
      socket.disconnect(true);
    }, MAX_SOCKET_SESSION_MS);
    data.maxSessionTimer.unref?.();
    socket.emit('tenant.ready', {
      topics: ticket.topics,
      recovered: Boolean((socket as unknown as { recovered?: boolean }).recovered),
      serverTime: new Date().toISOString(),
    });
  }

  handleDisconnect(socket: Socket): void {
    const data = socket.data as SocketData;
    if (data.maxSessionTimer) clearTimeout(data.maxSessionTimer);
  }
}
