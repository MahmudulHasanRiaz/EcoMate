import { Injectable, NestMiddleware, Logger, Inject, Optional } from '@nestjs/common';
import { IncomingMessage, ServerResponse } from 'node:http';
import { PrismaService } from '../../prisma/prisma.service';
import { resolveClientIp } from '../client-ip';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../lane-d-pinned-drizzle.repository';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';

@Injectable()
export class IpBlockMiddleware implements NestMiddleware {
  private readonly logger = new Logger(IpBlockMiddleware.name);
  private cache: { ips: Map<string, true>; timestamp: number } | null = null;
  private readonly TTL = 60_000;

  private readonly db: LaneDPinnedClient;

  constructor(private readonly prisma: PrismaService,

    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,

  ) {

    this.db = laneDPinned(database, prisma);}

  async use(req: IncomingMessage, res: ServerResponse, next: () => void) {
    // Raw middie request (no Fastify req.ip): resolve under the
    // trusted-proxy model — never the spoofable leftmost XFF entry,
    // or a blocked client could rotate identities at will.
    const ip = resolveClientIp(
      req.socket.remoteAddress,
      req.headers['x-forwarded-for'],
    );
    if (!ip) return next();

    const loopbacks = ['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'];
    if (loopbacks.includes(ip)) return next();

    const blocked = await this.isBlocked(ip);
    if (blocked) {
      this.logger.warn(`Full-blocked request from IP: ${ip}`);
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          statusCode: 403,
          code: 'IP_BLOCKED',
          message: 'Access denied. Your IP has been blocked.',
        }),
      );
      return;
    }

    next();
  }

  invalidateCache() {
    this.cache = null;
  }

  private async isBlocked(ip: string): Promise<boolean> {
    const now = Date.now();
    if (!this.cache || now - this.cache.timestamp > this.TTL) {
      try {
        const entries = await this.db.blockedIp.findMany({
          where: {
            isActive: true,
            whitelisted: false,
            blockType: 'full',
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
          select: { ip: true },
        });
        const ips = new Map<string, true>();
        for (const e of entries) ips.set(e.ip, true);
        this.cache = { ips, timestamp: now };
      } catch (error) {
        this.logger.error(
          `Failed to fetch blocked IPs, allowing traffic through: ${error instanceof Error ? error.message : error}`,
        );
        this.cache = { ips: new Map(), timestamp: now };
      }
    }
    return this.cache.ips.has(ip);
  }
}
