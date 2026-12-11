import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type { ServerOptions } from 'socket.io';
import { createInboxRedis } from './inbox-events.service';

/**
 * Socket.IO Redis adapter: rooms, presence (fetchSockets) and broadcasts
 * work across API replicas. Falls back to the in-memory adapter when
 * Redis is not configured (dev / single replica) instead of failing boot.
 */
export class InboxRedisIoAdapter extends IoAdapter {
  private adapterConstructor: ReturnType<typeof createAdapter> | null = null;

  async connectToRedis(): Promise<void> {
    const pub = createInboxRedis();
    if (!pub) return;
    const sub = pub.duplicate();
    pub.on('error', () => undefined);
    sub.on('error', () => undefined);
    await Promise.all([pub.connect(), sub.connect()]);
    this.adapterConstructor = createAdapter(pub, sub);
  }

  createIOServer(port: number, options?: ServerOptions) {
    const server = super.createIOServer(port, options);
    if (this.adapterConstructor) server.adapter(this.adapterConstructor);
    return server;
  }
}
