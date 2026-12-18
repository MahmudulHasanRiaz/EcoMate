import {
  Controller,
  Get,
  Headers,
  NotFoundException,
  Optional,
  Query,
} from '@nestjs/common';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
} from '../database';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { DomainProbeService } from './domain-probe.service';
import { probeDomainByHost } from './domains.drizzle';
import { DomainsReads } from './domains-reads';

/**
 * Edge probe endpoint. Caddy routes
 * /.well-known/ecomate-domain-probe on tenant hosts here (before any
 * redirect/auth handling, on both :80 and :443 so Cloudflare
 * Flexible/Full both reach it). It signs host+nonce only while that
 * exact host is a pending/failed CUSTOM domain — never an open
 * signing oracle for arbitrary hosts.
 */
@Controller('internal/domain-probe')
export class DomainProbeController {
  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly probe: DomainProbeService,
    // P2-D dual-path (domains.reads; flag OFF = Prisma). Optional:
    // coordinator wires database/flags modules (leads stance).
    @Optional()
    @InjectPlatformDatabase()
    platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    closureFlags?: ClosureFlagsService,
  ) {
    this.reads = new DomainsReads(platformDb, closureFlags);
  }

  private readonly reads: DomainsReads;

  @Get()
  async check(
    @Headers('host') rawHost: string | undefined,
    @Query('nonce') nonce: string | undefined,
  ) {
    const host = (rawHost ?? '')
      .trim()
      .toLowerCase()
      .replace(/:\d+$/, '')
      .replace(/\.$/, '');
    if (!host || !nonce) throw new NotFoundException('Unknown host');
    const domain = this.reads.enabled()
      ? await this.reads.systemRead('domain-probe', (tx) =>
          probeDomainByHost(tx, host),
        )
      : await this.prisma.tenantDomain.findUnique({
          where: { host },
          select: { type: true, status: true },
        });
    if (
      !domain ||
      domain.type !== 'CUSTOM' ||
      !['PENDING', 'FAILED'].includes(domain.status)
    ) {
      throw new NotFoundException('Unknown host');
    }
    const signature = this.probe.sign(host, nonce);
    if (!signature) throw new NotFoundException('Unknown host');
    return { host, nonce, signature };
  }
}
